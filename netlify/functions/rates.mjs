// /api/rates: cached rates for the ~2.8 km grid cell around a point. Reading is free;
// a new lookup (which spends tokens) only starts on an explicit POST from the page,
// with one of the allowed models. A POST with another model refreshes the cell.
import { getStore } from "@netlify/blobs";
import { isAuthenticated, getSigningKey, workerToken, WORKER_PATH } from "../lib/auth.mjs";
import {
  cellFor, parseCell, parseLatLng, todayKey, pickModel, DATA_VERSION, parseSpot, coversSpot, distanceKm,
  CACHE_DAYS, PENDING_MINUTES, ERROR_RETRY_MINUTES,
} from "../lib/rates-core.mjs";
import { isOpenRouterModel, orId, getModelList } from "../lib/openrouter.mjs";

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { "content-type": "application/json", "cache-control": "no-store" },
});

// GET  /api/rates?lat=..&lng=..  -> only reads the cache (no tokens spent)
// POST /api/rates {lat, lng}      -> starts a lookup for that cell if it isn't cached
export async function handleRates(req, { env, store, now = Date.now(), fetchImpl = fetch }) {
  if (req.method !== "GET" && req.method !== "POST") return json({ status: "bad_request" }, 405);
  // The edge function already checks this; checking again keeps the function safe on its own.
  if (!(await isAuthenticated(req, env))) return json({ status: "unauthorized" }, 401);

  const url = new URL(req.url);
  let params = url.searchParams;
  let model = null, spotRaw = null;
  if (req.method === "POST") {
    let body = {};
    try { body = await req.json(); } catch { /* handled below */ }
    params = new URLSearchParams({ lat: String(body?.lat ?? ""), lng: String(body?.lng ?? "") });
    spotRaw = body?.spot ?? null;
    if (isOpenRouterModel(body?.model)) {
      // Any model on OpenRouter's current list (cached a day); nothing else.
      if (!env.OPENROUTER_API_KEY) return json({ status: "disabled", message: "OpenRouter lookups are off: no OpenRouter key is set.", live: Boolean(env.ANTHROPIC_API_KEY) }, 200);
      let list = [];
      try { list = await getModelList(store, { fetchImpl, now }); } catch { return json({ status: "error", message: "Couldn't load OpenRouter's model list. Try again shortly." }, 502); }
      if (!list.some(m => m.id === orId(body.model))) return json({ status: "bad_request", message: "That model isn't on OpenRouter's list." }, 400);
      model = body.model;
    } else {
      model = pickModel(body?.model, env);
    }
    if (!model) return json({ status: "bad_request", message: "That model isn't allowed." }, 400);
  }
  const point = parseLatLng(params);
  if (!point) return json({ status: "bad_request", message: "lat and lng are required" }, 400);
  const cell = cellFor(point.lat, point.lng);
  const center = parseCell(cell);
  if (!center) return json({ status: "bad_request" }, 400);
  const key = `cell/${cell}`;

  const providers = { anthropic: Boolean(env.ANTHROPIC_API_KEY), openrouter: Boolean(env.OPENROUTER_API_KEY) };
  const live = providers.anthropic || providers.openrouter;
  // No daily limit unless DAILY_LOOKUP_LIMIT is set. Lookups are still counted per day.
  const limitSet = env.DAILY_LOOKUP_LIMIT !== undefined && String(env.DAILY_LOOKUP_LIMIT).trim() !== "";
  const limit = limitSet ? Math.max(0, parseInt(env.DAILY_LOOKUP_LIMIT, 10) || 0) : Infinity;
  const usageKey = `usage/${todayKey(now)}`;
  const usage = (await store.get(usageKey, { type: "json", consistency: "strong" })) || { count: 0 };
  const remaining = limitSet ? Math.max(0, limit - usage.count) : null; // null = no limit

  const entry = await store.get(key, { type: "json", consistency: "strong" });
  const fresh = entry?.status === "done" && now - entry.fetchedAt < CACHE_DAYS * 86400e3;
  // A POST with a different model than the saved result looks the cell up again,
  // and so does a POST for a result saved before circle rates were added, and a POST
  // for a pinned spot that no saved area covers and that hasn't been tried before.
  const spot = req.method === "POST" ? parseSpot(spotRaw, center) : null;
  const current = fresh && (entry.data?.version || 1) >= DATA_VERSION;
  const spots = (fresh && Array.isArray(entry.spots)) ? entry.spots : [];
  const spotTried = spot && spots.some(t => distanceKm(t.lat, t.lng, spot.lat, spot.lng) < 0.3);
  const spotNeeded = Boolean(spot && fresh && !coversSpot(entry.data?.areas, spot) && !spotTried);
  if (fresh && (req.method === "GET" || (entry.requestedModel === model && current && !spotNeeded))) {
    return json({ status: "ready", cell, version: 1, ...entry.data, spots, requestedModel: entry.requestedModel || entry.data?.model, fetchedAt: entry.fetchedAt, cached: req.method === "GET", live, providers, remaining });
  }
  if (entry?.status === "pending" && now - entry.startedAt < PENDING_MINUTES * 60e3) {
    return json({ status: "pending", cell, startedAt: entry.startedAt, live, providers, remaining }, 202);
  }
  if (entry?.status === "error" && now - entry.at < ERROR_RETRY_MINUTES * 60e3) {
    return json({ status: "error", cell, message: entry.message, live, providers, remaining });
  }

  if (req.method === "GET") return json({ status: "none", cell, live, providers, remaining });

  if (!live) return json({ status: "disabled", cell, live, providers, remaining, message: "Live lookups are off: no API key is set." });
  if (!isOpenRouterModel(model) && !providers.anthropic) {
    return json({ status: "disabled", cell, live, providers, remaining, message: "Anthropic lookups are off: no Anthropic key is set. Pick an OpenRouter model instead." });
  }
  if (limitSet && remaining <= 0) {
    return json({ status: "limit", cell, live, providers, remaining: 0, message: `Today's limit of ${limit} new lookups is used up.` }, 429);
  }
  await store.setJSON(usageKey, { count: usage.count + 1 });
  await store.setJSON(key, { status: "pending", startedAt: now, requestedModel: model, previous: fresh ? entry : undefined, spot: spot || undefined });

  const signingKey = await getSigningKey(env);
  try {
    const res = await fetchImpl(new URL(WORKER_PATH, url.origin), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cell, model, token: await workerToken(signingKey, cell, model) }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok && res.status !== 202) throw new Error(`worker answered ${res.status}`);
  } catch (err) {
    console.error("could not start rates worker", err);
    await store.setJSON(key, fresh ? entry : { status: "error", at: now, message: "Could not start the lookup." });
    return json({ status: "error", cell, message: "Could not start the lookup.", live, providers, remaining: limitSet ? remaining - 1 : null }, 502);
  }
  return json({ status: "pending", cell, startedAt: now, live, providers, remaining: limitSet ? remaining - 1 : null }, 202);
}

export default async (req) => handleRates(req, { env: process.env, store: getStore("rates") });

export const config = { path: "/api/rates" };
