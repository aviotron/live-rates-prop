// GET /api/rates?lat=..&lng=..
// Returns cached rates for the grid cell around the point, or starts a background
// lookup and answers {status: "pending"} so the page can check back.
import { getStore } from "@netlify/blobs";
import { isAuthenticated, getSigningKey, workerToken, WORKER_PATH } from "../lib/auth.mjs";
import {
  cellFor, parseCell, parseLatLng, todayKey,
  CACHE_DAYS, PENDING_MINUTES, ERROR_RETRY_MINUTES,
} from "../lib/rates-core.mjs";

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { "content-type": "application/json", "cache-control": "no-store" },
});

export async function handleRates(req, { env, store, now = Date.now(), fetchImpl = fetch }) {
  if (req.method !== "GET") return json({ status: "bad_request" }, 405);
  // The edge function already checks this; checking again keeps the function safe on its own.
  if (!(await isAuthenticated(req, env))) return json({ status: "unauthorized" }, 401);

  const url = new URL(req.url);
  const point = parseLatLng(url.searchParams);
  if (!point) return json({ status: "bad_request", message: "lat and lng are required" }, 400);
  const cell = cellFor(point.lat, point.lng);
  const center = parseCell(cell);
  if (!center) return json({ status: "bad_request" }, 400);
  const key = `cell/${cell}`;

  const entry = await store.get(key, { type: "json", consistency: "strong" });
  if (entry?.status === "done" && now - entry.fetchedAt < CACHE_DAYS * 86400e3) {
    return json({ status: "ready", cell, ...entry.data, fetchedAt: entry.fetchedAt, cached: true });
  }
  if (entry?.status === "pending" && now - entry.startedAt < PENDING_MINUTES * 60e3) {
    return json({ status: "pending", cell, startedAt: entry.startedAt }, 202);
  }
  if (entry?.status === "error" && now - entry.at < ERROR_RETRY_MINUTES * 60e3) {
    return json({ status: "error", cell, message: entry.message });
  }

  if (!env.ANTHROPIC_API_KEY) return json({ status: "disabled", cell, message: "Live lookups are off: no API key is set." });

  const limit = Math.max(0, parseInt(env.DAILY_LOOKUP_LIMIT || "20", 10) || 0);
  const usageKey = `usage/${todayKey(now)}`;
  const usage = (await store.get(usageKey, { type: "json", consistency: "strong" })) || { count: 0 };
  if (usage.count >= limit) {
    return json({ status: "limit", cell, message: `Today's limit of ${limit} new lookups is used up.` }, 429);
  }
  await store.setJSON(usageKey, { count: usage.count + 1 });
  await store.setJSON(key, { status: "pending", startedAt: now });

  const signingKey = await getSigningKey(env);
  try {
    const res = await fetchImpl(new URL(WORKER_PATH, url.origin), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cell, token: await workerToken(signingKey, cell) }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok && res.status !== 202) throw new Error(`worker answered ${res.status}`);
  } catch (err) {
    console.error("could not start rates worker", err);
    await store.setJSON(key, { status: "error", at: now, message: "Could not start the lookup." });
    return json({ status: "error", cell, message: "Could not start the lookup." }, 502);
  }
  return json({ status: "pending", cell, startedAt: now }, 202);
}

export default async (req) => handleRates(req, { env: process.env, store: getStore("rates") });

export const config = { path: "/api/rates" };
