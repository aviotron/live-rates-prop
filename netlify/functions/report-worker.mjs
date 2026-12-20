// Background function (up to 15 minutes): researches one pinned spot for the
// "Should I buy here?" report and stores the checked result. Never throws, so Netlify
// doesn't retry it and spend the API key twice.
import { getStore } from "@netlify/blobs";
import { getSigningKey, reportToken, safeEqual } from "../lib/auth.mjs";
import { extractJson, MODELS, todayKey } from "../lib/rates-core.mjs";
import { parseReportCell, validateReport, reportPrompt, REPORT_SYSTEM_PROMPT, fetchOsmEssentials } from "../lib/report-core.mjs";
import { placeName } from "../lib/geo.mjs";
import * as openrouterProvider from "../lib/openrouter.mjs";
import { getProvider } from "../lib/providers.mjs";

export async function handleReportWorker(req, { env, store, now = () => Date.now(), fetchImpl = fetch, provider = null, client = null, orFetch = fetch }) {
  let body;
  try { body = await req.json(); } catch { return new Response(null, { status: 400 }); }
  const cell = body?.cell, center = parseReportCell(cell), model = body?.model;
  const signingKey = await getSigningKey(env);
  if (!center || !(MODELS[model] || openrouterProvider.isOpenRouterModel(model)) || !signingKey || !safeEqual(String(body?.token || ""), await reportToken(signingKey, cell, model))) {
    return new Response(null, { status: 403 });
  }
  const key = `report/${cell}`;
  const pending = await store.get(key, { type: "json", consistency: "strong" });
  const spot = pending?.spot && Number.isFinite(pending.spot.lat) ? pending.spot : center;
  try {
    // Place name and OpenStreetMap essentials run alongside each other, before the long research.
    const [place, osm] = await Promise.all([
      placeName(spot.lat, spot.lng, fetchImpl, 17),
      fetchOsmEssentials(spot.lat, spot.lng, fetchImpl),
    ]);
    const isOR = openrouterProvider.isOpenRouterModel(model);
    let orModel = null;
    if (isOR) {
      const list = await openrouterProvider.getModelList(store, { fetchImpl: orFetch, now: now() }).catch(() => []);
      orModel = list.find(m => m.id === openrouterProvider.orId(model)) || null;
    }
    const p = provider ?? getProvider(env, model);
    const { text, seenUrls, model: usedModel } = await p.research({
      lat: spot.lat, lng: spot.lng, place, model, today: todayKey(now()), maxOut: orModel?.maxOut,
      system: REPORT_SYSTEM_PROMPT, prompt: reportPrompt({ lat: spot.lat, lng: spot.lng, place, today: todayKey(now()) }),
    }, env, isOR ? orFetch : client);
    const raw = extractJson(text);
    if (!raw) throw new Error("could not read the model's answer");
    const report = validateReport(raw, spot, seenUrls, now());
    await store.setJSON(key, {
      status: "done",
      fetchedAt: now(),
      requestedModel: model,
      modelName: MODELS[usedModel] || MODELS[model] || orModel?.name || usedModel || model,
      place,
      osm,
      report,
    });
  } catch (err) {
    console.error("report lookup failed", cell, err);
    await store.setJSON(key, pending?.previous?.status === "done"
      ? pending.previous
      : { status: "error", at: now(), requestedModel: model, message: "The report failed. You can try again in a few minutes." });
  }
  return new Response(null, { status: 204 });
}

export default async (req) => handleReportWorker(req, { env: process.env, store: getStore("rates") });

export const config = { background: true };
