// Background function (up to 15 minutes): asks the LLM for rates in one grid cell
// and stores the checked result in Netlify Blobs. Never throws, so Netlify doesn't
// retry it and spend the API key twice.
import { getStore } from "@netlify/blobs";
import { getSigningKey, workerToken, safeEqual } from "../lib/auth.mjs";
import { parseCell, extractJson, validateResult, MODELS, DATA_VERSION, todayKey } from "../lib/rates-core.mjs";
import * as anthropicProvider from "../lib/llm-anthropic.mjs";

export function getProvider(env) {
  switch ((env.LLM_PROVIDER || "anthropic").toLowerCase()) {
    case "anthropic": return anthropicProvider;
    default: throw new Error(`Unknown LLM_PROVIDER ${env.LLM_PROVIDER}`);
  }
}

async function placeName(lat, lng, fetchImpl) {
  try {
    const res = await fetchImpl(
      `https://nominatim.openstreetmap.org/reverse?format=json&zoom=14&lat=${lat}&lon=${lng}`,
      { headers: { "user-agent": "live-rates-prop/1.0 (Netlify function)", accept: "application/json" }, signal: AbortSignal.timeout(8000) },
    );
    if (!res.ok) return "";
    const d = await res.json();
    return String(d.display_name || "").replace(/[<>]/g, "").slice(0, 160);
  } catch { return ""; }
}

export async function handleWorker(req, { env, store, now = () => Date.now(), fetchImpl = fetch, provider = null, client = null }) {
  let body;
  try { body = await req.json(); } catch { return new Response(null, { status: 400 }); }
  const cell = body?.cell, center = parseCell(cell), model = body?.model;
  const signingKey = await getSigningKey(env);
  if (!center || !MODELS[model] || !signingKey || !safeEqual(String(body?.token || ""), await workerToken(signingKey, cell, model))) {
    return new Response(null, { status: 403 });
  }
  const key = `cell/${cell}`;
  const pending = await store.get(key, { type: "json", consistency: "strong" });
  try {
    const place = await placeName(center.lat, center.lng, fetchImpl);
    const p = provider ?? getProvider(env);
    const { text, seenUrls, model: usedModel } = await p.research({ ...center, place, model, today: todayKey(now()) }, env, client);
    const raw = extractJson(text);
    if (!raw) throw new Error("could not read the model's answer");
    const data = validateResult(raw, center, seenUrls, now());
    await store.setJSON(key, {
      status: "done",
      fetchedAt: now(),
      requestedModel: model,
      data: { version: DATA_VERSION, center, place, model: usedModel || model, modelName: MODELS[usedModel] || MODELS[model], summary: data.summary, areas: data.areas },
    });
  } catch (err) {
    console.error("rates lookup failed", cell, err);
    // If this was a refresh with another model, keep the earlier result.
    await store.setJSON(key, pending?.previous?.status === "done"
      ? pending.previous
      : { status: "error", at: now(), message: "The lookup failed. It will be retried later." });
  }
  return new Response(null, { status: 204 });
}

export default async (req) => handleWorker(req, { env: process.env, store: getStore("rates") });

export const config = { background: true };
