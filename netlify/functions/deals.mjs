// /api/deals: buyer-reported deal prices.
// GET  /api/deals?lat=..&lng=..  -> deals in the ~2.8 km cell around the point and the eight around it
// POST /api/deals {lat, lng, price, gaj, month, year, kind, note, locality} -> saves one deal
// No names or contact details are stored. Each browser session may add a few a day.
import { getStore } from "@netlify/blobs";
import { isAuthenticated, sessionId } from "../lib/auth.mjs";
import { cellFor, parseLatLng, todayKey } from "../lib/rates-core.mjs";
import {
  validateDeal, dealFlags, publicDeal, summariseDeals, readDeals,
  DEALS_PER_SESSION_PER_DAY, DEAL_GAP_SECONDS, MAX_DEALS_PER_CELL,
} from "../lib/deals-core.mjs";

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { "content-type": "application/json", "cache-control": "no-store" },
});

export async function handleDeals(req, { env, store, now = Date.now() }) {
  if (req.method !== "GET" && req.method !== "POST") return json({ status: "bad_request" }, 405);
  if (!(await isAuthenticated(req, env))) return json({ status: "unauthorized" }, 401);

  if (req.method === "GET") {
    const p = parseLatLng(new URL(req.url).searchParams);
    if (!p) return json({ status: "bad_request", message: "lat and lng are required" }, 400);
    const deals = await readDeals(store, p.lat, p.lng);
    return json({ status: "ok", deals, summary: summariseDeals(deals, p.lat, p.lng) });
  }

  let body = null;
  try { body = await req.json(); } catch { /* handled by validateDeal */ }
  const today = todayKey(now);
  const { deal, error } = validateDeal(body, { now, today });
  if (error) return json({ status: "bad_request", message: error }, 400);

  // Rate limit per browser session.
  const sid = await sessionId(req, env);
  if (!sid) return json({ status: "unauthorized" }, 401);
  const rlKey = `dealrl/${sid}/${today}`;
  const rl = (await store.get(rlKey, { type: "json", consistency: "strong" })) || { count: 0, last: 0 };
  if (rl.count >= DEALS_PER_SESSION_PER_DAY) return json({ status: "limit", message: `You can add up to ${DEALS_PER_SESSION_PER_DAY} deals a day.` }, 429);
  if (now - rl.last < DEAL_GAP_SECONDS * 1000) return json({ status: "limit", message: "Please wait a few seconds before adding another deal." }, 429);

  const cell = cellFor(deal.lat, deal.lng);
  const key = `deals/${cell}`;
  const list = (await store.get(key, { type: "json", consistency: "strong" })) || { deals: [] };
  const deals = Array.isArray(list.deals) ? list.deals : [];
  // The same session posting the same deal twice (double tap) is kept once.
  if (deals.some(d => d.sid === sid && d.price === deal.price && d.gaj === deal.gaj && d.month === deal.month && d.year === deal.year && Math.abs(d.lat - deal.lat) < 0.001 && Math.abs(d.lng - deal.lng) < 0.001)) {
    return json({ status: "duplicate", message: "This deal is already on the map." }, 409);
  }
  if (deals.length >= MAX_DEALS_PER_CELL) return json({ status: "limit", message: "This area has too many reported deals to add more right now." }, 429);

  const rates = await store.get(`cell/${cell}`, { type: "json" });
  const flags = dealFlags(deal, rates?.status === "done" ? rates.data?.areas : []);
  const saved = { id: crypto.randomUUID().slice(0, 12), ...deal, flags, at: now, sid };
  await store.setJSON(key, { deals: [...deals, saved] });
  await store.setJSON(rlKey, { count: rl.count + 1, last: now });
  return json({ status: "saved", deal: publicDeal(saved) }, 201);
}

export default async (req) => handleDeals(req, { env: process.env, store: getStore("rates") });

export const config = { path: "/api/deals" };
