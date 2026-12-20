// /api/report: the "Should I buy here?" report for the ~550 m cell around a pinned spot.
// GET only reads the saved report (free). POST {lat, lng, model} starts a lookup, which
// spends tokens, and only from the Report button. A POST with another model redoes it.
import { getStore } from "@netlify/blobs";
import { isAuthenticated, getSigningKey, reportToken, REPORT_WORKER_PATH } from "../lib/auth.mjs";
import { parseLatLng, pickModel, todayKey } from "../lib/rates-core.mjs";
import { reportCellFor, parseReportCell, REPORT_CACHE_DAYS, REPORT_PENDING_MINUTES, REPORT_ERROR_RETRY_MINUTES, REPORT_VERSION } from "../lib/report-core.mjs";
import { isOpenRouterModel, orId, getModelList } from "../lib/openrouter.mjs";
import { summariseDeals, readDeals } from "../lib/deals-core.mjs";

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { "content-type": "application/json", "cache-control": "no-store" },
});

async function resolveModel(requested, env, store, fetchImpl, now) {
  if (isOpenRouterModel(requested)) {
    if (!env.OPENROUTER_API_KEY) return { error: json({ status: "disabled", message: "OpenRouter lookups are off: no OpenRouter key is set." }) };
    let list = [];
    try { list = await getModelList(store, { fetchImpl, now }); } catch { return { error: json({ status: "error", message: "Couldn't load OpenRouter's model list. Try again shortly." }, 502) }; }
    if (!list.some(m => m.id === orId(requested))) return { error: json({ status: "bad_request", message: "That model isn't on OpenRouter's list." }, 400) };
    return { model: requested };
  }
  const model = pickModel(requested, env);
  if (!model) return { error: json({ status: "bad_request", message: "That model isn't allowed." }, 400) };
  if (!env.ANTHROPIC_API_KEY) return { error: json({ status: "disabled", message: "Anthropic lookups are off: no Anthropic key is set. Pick an OpenRouter model instead." }) };
  return { model };
}

export async function handleReport(req, { env, store, now = Date.now(), fetchImpl = fetch }) {
  if (req.method !== "GET" && req.method !== "POST") return json({ status: "bad_request" }, 405);
  if (!(await isAuthenticated(req, env))) return json({ status: "unauthorized" }, 401);

  const url = new URL(req.url);
  let params = url.searchParams, body = {};
  if (req.method === "POST") {
    try { body = await req.json(); } catch { /* checked below */ }
    params = new URLSearchParams({ lat: String(body?.lat ?? ""), lng: String(body?.lng ?? "") });
  }
  const point = parseLatLng(params);
  if (!point) return json({ status: "bad_request", message: "lat and lng are required" }, 400);
  const cell = reportCellFor(point.lat, point.lng);
  const center = parseReportCell(cell);
  if (!center) return json({ status: "bad_request" }, 400);
  const key = `report/${cell}`;
  const live = Boolean(env.ANTHROPIC_API_KEY || env.OPENROUTER_API_KEY);

  // Reported deals are read fresh each time, so a report shows deals added after it was made.
  const deals = summariseDeals(await readDeals(store, point.lat, point.lng), point.lat, point.lng);

  const entry = await store.get(key, { type: "json", consistency: "strong" });
  const fresh = entry?.status === "done" && now - entry.fetchedAt < REPORT_CACHE_DAYS * 86400e3 && (entry.report?.version || 0) >= REPORT_VERSION;
  let model = null;
  if (req.method === "POST") {
    const r = await resolveModel(body?.model, env, store, fetchImpl, now);
    if (r.error) return r.error;
    model = r.model;
  }
  if (fresh && (req.method === "GET" || entry.requestedModel === model)) {
    return json({ status: "ready", cell, report: entry.report, place: entry.place, osm: entry.osm || null, model: entry.requestedModel, modelName: entry.modelName, fetchedAt: entry.fetchedAt, deals, live });
  }
  if (entry?.status === "pending" && now - entry.startedAt < REPORT_PENDING_MINUTES * 60e3) {
    return json({ status: "pending", cell, startedAt: entry.startedAt, model: entry.requestedModel, deals, live }, 202);
  }
  if (entry?.status === "error" && now - entry.at < REPORT_ERROR_RETRY_MINUTES * 60e3 && (req.method === "GET" || entry.requestedModel === model)) {
    return json({ status: "error", cell, message: entry.message, deals, live });
  }
  if (req.method === "GET") return json({ status: "none", cell, deals, live });
  if (!live) return json({ status: "disabled", cell, message: "Live lookups are off: no API key is set." });

  // Counted with the rate lookups, so DAILY_LOOKUP_LIMIT (if set) covers both.
  const limitSet = env.DAILY_LOOKUP_LIMIT !== undefined && String(env.DAILY_LOOKUP_LIMIT).trim() !== "";
  const usageKey = `usage/${todayKey(now)}`;
  const usage = (await store.get(usageKey, { type: "json", consistency: "strong" })) || { count: 0 };
  if (limitSet && usage.count >= Math.max(0, parseInt(env.DAILY_LOOKUP_LIMIT, 10) || 0)) {
    return json({ status: "limit", cell, message: "Today's lookup limit is used up." }, 429);
  }
  await store.setJSON(usageKey, { count: usage.count + 1 });
  const spot = { lat: Math.round(point.lat * 1e5) / 1e5, lng: Math.round(point.lng * 1e5) / 1e5 };
  await store.setJSON(key, { status: "pending", startedAt: now, requestedModel: model, spot, previous: fresh ? entry : undefined });

  const signingKey = await getSigningKey(env);
  try {
    const res = await fetchImpl(new URL(REPORT_WORKER_PATH, url.origin), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cell, model, token: await reportToken(signingKey, cell, model) }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok && res.status !== 202) throw new Error(`worker answered ${res.status}`);
  } catch (err) {
    console.error("could not start report worker", err);
    await store.setJSON(key, fresh ? entry : { status: "error", at: now, requestedModel: model, message: "Could not start the report." });
    return json({ status: "error", cell, message: "Could not start the report.", deals, live }, 502);
  }
  return json({ status: "pending", cell, startedAt: now, model, deals, live }, 202);
}

export default async (req) => handleReport(req, { env: process.env, store: getStore("rates") });

export const config = { path: "/api/report" };
