// Background function (up to 15 minutes): asks the LLM for rates in one grid cell
// and stores the checked result in Netlify Blobs. Never throws, so Netlify doesn't
// retry it and spend the API key twice.
import { getStore } from "@netlify/blobs";
import { getSigningKey, workerToken, safeEqual } from "../lib/auth.mjs";
import { parseCell, extractJson, validateResult, mergeAreas, MODELS, DATA_VERSION, MAX_SPOTS_PER_CELL, todayKey } from "../lib/rates-core.mjs";
import * as anthropicProvider from "../lib/llm-anthropic.mjs";
import * as openrouterProvider from "../lib/openrouter.mjs";

// The model id picks the provider: "openrouter:..." goes to OpenRouter, the rest to Anthropic.
export function getProvider(env, model) {
  return openrouterProvider.isOpenRouterModel(model) ? openrouterProvider : anthropicProvider;
}

async function placeName(lat, lng, fetchImpl, zoom = 14) {
  try {
    const res = await fetchImpl(
      `https://nominatim.openstreetmap.org/reverse?format=json&zoom=${zoom}&accept-language=en&lat=${lat}&lon=${lng}`,
      { headers: { "user-agent": "live-rates-prop/1.0 (Netlify function)", accept: "application/json" }, signal: AbortSignal.timeout(8000) },
    );
    if (!res.ok) return "";
    const d = await res.json();
    return String(d.display_name || "").replace(/[<>]/g, "").slice(0, 160);
  } catch { return ""; }
}

export async function handleWorker(req, { env, store, now = () => Date.now(), fetchImpl = fetch, provider = null, client = null, orFetch = fetch }) {
  let body;
  try { body = await req.json(); } catch { return new Response(null, { status: 400 }); }
  const cell = body?.cell, center = parseCell(cell), model = body?.model;
  const signingKey = await getSigningKey(env);
  if (!center || !(MODELS[model] || openrouterProvider.isOpenRouterModel(model)) || !signingKey || !safeEqual(String(body?.token || ""), await workerToken(signingKey, cell, model))) {
    return new Response(null, { status: 403 });
  }
  const key = `cell/${cell}`;
  const pending = await store.get(key, { type: "json", consistency: "strong" });
  try {
    const place = await placeName(center.lat, center.lng, fetchImpl);
    // A pinned spot: name its neighbourhood (zoom 17) so the model looks that locality up first.
    const spot = pending?.spot && Number.isFinite(pending.spot.lat) ? pending.spot : null;
    const focus = spot ? { lat: spot.lat, lng: spot.lng, place: (await placeName(spot.lat, spot.lng, fetchImpl, 17)) || spot.name || "" } : null;
    const p = provider ?? getProvider(env, model);
    const isOR = openrouterProvider.isOpenRouterModel(model);
    let orModel = null;
    if (isOR) {
      const list = await openrouterProvider.getModelList(store, { fetchImpl: orFetch, now: now() }).catch(() => []);
      orModel = list.find(m => m.id === openrouterProvider.orId(model)) || null;
    }
    const { text, seenUrls, model: usedModel } = await p.research({ ...center, place, model, today: todayKey(now()), focus, maxOut: orModel?.maxOut }, env, isOR ? orFetch : client);
    const raw = extractJson(text);
    if (!raw) throw new Error("could not read the model's answer");
    const data = validateResult(raw, center, seenUrls, now());
    // A spot lookup adds to the saved areas instead of replacing them.
    const prev = pending?.previous?.status === "done" ? pending.previous : null;
    const keepPrev = spot && prev && (prev.data?.version || 1) >= DATA_VERSION;
    const areas = keepPrev ? mergeAreas(data.areas, prev.data?.areas) : data.areas;
    const spots = spot ? [...((keepPrev && prev.spots) || []), { lat: spot.lat, lng: spot.lng, at: now() }].slice(-MAX_SPOTS_PER_CELL) : [];
    await store.setJSON(key, {
      status: "done",
      fetchedAt: now(),
      requestedModel: model,
      spots,
      data: { version: DATA_VERSION, center, place, model: usedModel || model, modelName: MODELS[usedModel] || MODELS[model] || orModel?.name || usedModel, provider: isOR ? "openrouter" : "anthropic", summary: data.summary, areas },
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
