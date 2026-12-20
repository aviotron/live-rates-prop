import test from "node:test";
import assert from "node:assert/strict";
import { handleReport } from "../netlify/functions/report.mjs";
import { handleReportWorker } from "../netlify/functions/report-worker.mjs";
import { getSigningKey, createSessionValue, reportToken, SESSION_COOKIE } from "../netlify/lib/auth.mjs";
import { validateReport, reportCellFor, parseReportCell, summariseOsm, overpassQuery } from "../netlify/lib/report-core.mjs";
import { cellFor } from "../netlify/lib/rates-core.mjs";
import { memoryStore, ENV } from "./helpers.mjs";

const LAT = 27.9025, LNG = 78.0815;
const NOW = Date.UTC(2026, 11, 20, 10, 0, 0);
const SEEN = ["https://www.99acres.com/plots-in-civil-lines-aligarh", "https://aligarh.nic.in/circle-rate-2025.pdf",
  "https://timesofindia.indiatimes.com/city/agra/ganga-expressway-link", "https://www.amarujala.com/aligarh/waterlogging-civil-lines"];

async function authed(method, body) {
  const cookie = `${SESSION_COOKIE}=${await createSessionValue(await getSigningKey(ENV))}`;
  if (method === "GET") return new Request(`https://example.netlify.app/api/report?lat=${LAT}&lng=${LNG}`, { headers: { cookie } });
  return new Request("https://example.netlify.app/api/report", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(body) });
}

const RAW = {
  locality: "Civil Lines",
  summary: "Established area near AMU.",
  land_rate: { min_per_gaj: 50000, max_per_gaj: 70000, listings: 6, listing_date: "2026-11", note: "Plots near AMU", sources: [SEEN[0], "https://made-up.example/x"] },
  circle_rate: { min: 52000, max: 60000, unit: "sqm", effective: "2025-08-01", locality: "Civil Lines", source: SEEN[1] },
  trend: [{ text: "Rates rose about 10% in a year.", source: SEEN[0] }, { text: "Doubled since 2020.", source: "https://nowhere.example/y" }],
  infrastructure: [{ name: "Ganga Expressway link", kind: "expressway", status: "Under construction", expected: "2027", text: "A link road to the Ganga Expressway is being built.", source: SEEN[2] },
    { name: "Metro", kind: "metro", status: "proposed", text: "A metro is planned.", source: "" }],
  flood: [{ text: "Some lanes waterlog in heavy rain.", source: SEEN[3] }],
  essentials: [], legal: [{ text: "No URL here", source: null }],
  news: [{ text: "New market opened.", date: "2026-10", source: SEEN[3] }],
  pros: [{ text: "Near AMU and hospitals.", source: SEEN[0] }],
  cons: [{ text: "Waterlogging in monsoon.", source: SEEN[3] }],
  verify: ["Check the khasra on UP Bhulekh", { text: "Ask about the drain work", source: SEEN[3] }],
};

test("report cells are ~550 m and round-trip", () => {
  const c = reportCellFor(LAT, LNG), p = parseReportCell(c);
  assert.ok(Math.abs(p.lat - LAT) < 0.005 && Math.abs(p.lng - LNG) < 0.005);
  assert.equal(parseReportCell("1_2;x"), null);
});

test("validateReport keeps only lines with a page that came back from search", () => {
  const r = validateReport(RAW, { lat: LAT, lng: LNG }, SEEN, NOW);
  assert.deepEqual([r.landRate.minRate, r.landRate.maxRate], [50000, 70000]);
  assert.deepEqual(r.landRate.sources, [SEEN[0]]);
  assert.equal(r.circleRate.minPerGaj, Math.round(52000 * 0.836127));
  assert.equal(r.circleRate.official, true);
  assert.equal(r.trend.length, 1);
  assert.equal(r.infrastructure.length, 1);
  assert.equal(r.infrastructure[0].status, "under construction");
  assert.equal(r.infrastructure[0].kind, "expressway");
  assert.equal(r.legal.length, 0);
  assert.equal(r.news[0].date, "2026-10");
  assert.equal(r.verify.length, 2);
  assert.equal(r.verify[0].source, null);
  assert.equal(r.verify[1].source, SEEN[3]);
  assert.equal(r.dropped, 3, "trend, metro and legal lines had no traceable page");
});

test("validateReport drops a stale or untraceable asking rate", () => {
  const stale = validateReport({ ...RAW, land_rate: { ...RAW.land_rate, listing_date: "2025-01" } }, { lat: LAT, lng: LNG }, SEEN, NOW);
  assert.equal(stale.landRate, null);
  const noSrc = validateReport({ ...RAW, land_rate: { ...RAW.land_rate, sources: ["https://made-up.example/x"] } }, { lat: LAT, lng: LNG }, SEEN, NOW);
  assert.equal(noSrc.landRate, null);
});

test("summariseOsm groups places and keeps the nearest named ones", () => {
  const els = [
    { type: "node", id: 1, lat: 27.903, lon: 78.082, tags: { amenity: "school", name: "St Fidelis" } },
    { type: "way", id: 2, center: { lat: 27.91, lon: 78.09 }, tags: { amenity: "hospital", name: "JN Medical College" } },
    { type: "node", id: 3, lat: 27.902, lon: 78.081, tags: { amenity: "school" } },
    { type: "node", id: 4, lat: 27.9, lon: 78.08, tags: { shop: "supermarket", name: "Vishal Mega Mart" } },
    { type: "node", id: 4, lat: 27.9, lon: 78.08, tags: { shop: "supermarket", name: "Vishal Mega Mart" } },
  ];
  const s = summariseOsm({ elements: els }, LAT, LNG);
  assert.equal(s.groups.schools.count, 2);
  assert.equal(s.groups.schools.nearest[0].name, "St Fidelis");
  assert.equal(s.groups.hospitals.count, 1);
  assert.equal(s.groups.markets.count, 1);
  assert.match(s.source, /openstreetmap\.org/);
  assert.match(overpassQuery(LAT, LNG), /around:1500,27\.9025,78\.0815/);
});

test("report API: GET reads, POST starts the worker, worker saves, deals attached", async () => {
  const store = memoryStore();
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push({ url: String(url), init }); return new Response(null, { status: 202 }); };
  const unauth = await handleReport(new Request(`https://example.netlify.app/api/report?lat=${LAT}&lng=${LNG}`), { env: ENV, store, now: NOW });
  assert.equal(unauth.status, 401);

  // A reported deal nearby shows on the report even before it exists.
  await store.setJSON(`deals/${cellFor(LAT, LNG)}`, { deals: [{ id: "a", lat: LAT, lng: LNG, price: 3e6, gaj: 100, perGaj: 30000, kind: "plot", month: 9, year: 2026, flags: [], sid: "secret" }] });
  const g0 = await (await handleReport(await authed("GET"), { env: ENV, store, now: NOW, fetchImpl })).json();
  assert.equal(g0.status, "none");
  assert.equal(g0.deals.count, 1);
  assert.equal(g0.deals.medianPerGaj, 30000);
  assert.equal(calls.length, 0, "a GET never starts a lookup");

  const bad = await handleReport(await authed("POST", { lat: LAT, lng: LNG, model: "gpt-x" }), { env: ENV, store, now: NOW, fetchImpl });
  assert.equal(bad.status, 400);

  const p = await handleReport(await authed("POST", { lat: LAT, lng: LNG, model: "claude-haiku-5-5" }), { env: ENV, store, now: NOW, fetchImpl });
  assert.equal(p.status, 202);
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/\.netlify\/functions\/report-worker$/);
  const workerBody = JSON.parse(calls[0].init.body);
  assert.equal(workerBody.token, await reportToken(await getSigningKey(ENV), reportCellFor(LAT, LNG), "claude-haiku-5-5"));

  // While pending, another POST doesn't start a second one.
  await handleReport(await authed("POST", { lat: LAT, lng: LNG, model: "claude-haiku-5-5" }), { env: ENV, store, now: NOW + 1000, fetchImpl });
  assert.equal(calls.length, 1);

  // Worker: a forged token is refused.
  const forged = await handleReportWorker(new Request("https://x/w", { method: "POST", body: JSON.stringify({ ...workerBody, token: "nope" }) }), { env: ENV, store });
  assert.equal(forged.status, 403);

  let asked = null;
  const provider = { research: async (args) => { asked = args; return { text: "ok <json>" + JSON.stringify(RAW) + "</json>", seenUrls: new Set(SEEN), model: "claude-haiku-5-5" }; } };
  const geoFetch = async (url) => {
    const u = String(url);
    if (u.includes("nominatim")) return new Response(JSON.stringify({ display_name: "Civil Lines, Aligarh, Uttar Pradesh, India" }));
    if (u.includes("overpass")) return new Response(JSON.stringify({ elements: [{ type: "node", id: 1, lat: 27.903, lon: 78.082, tags: { amenity: "school", name: "St Fidelis" } }] }));
    return new Response("", { status: 404 });
  };
  const w = await handleReportWorker(new Request("https://x/w", { method: "POST", body: JSON.stringify(workerBody) }), { env: ENV, store, now: () => NOW + 60_000, fetchImpl: geoFetch, provider });
  assert.equal(w.status, 204);
  assert.match(asked.system, /research brief, not advice/);
  assert.match(asked.prompt, /latitude 27\.9025, longitude 78\.0815 \(Civil Lines, Aligarh/);

  const g1 = await (await handleReport(await authed("GET"), { env: ENV, store, now: NOW + 90_000, fetchImpl })).json();
  assert.equal(g1.status, "ready");
  assert.equal(g1.modelName, "Haiku 5.5");
  assert.equal(g1.report.locality, "Civil Lines");
  assert.equal(g1.osm.groups.schools.count, 1);
  assert.equal(g1.deals.count, 1);
  assert.doesNotMatch(JSON.stringify(g1), /secret/);

  // Same model: cached. Another model: redone, keeping the old report if that fails.
  const same = await (await handleReport(await authed("POST", { lat: LAT, lng: LNG, model: "claude-haiku-5-5" }), { env: ENV, store, now: NOW + 100_000, fetchImpl })).json();
  assert.equal(same.status, "ready");
  assert.equal(calls.length, 1);
  const redo = await handleReport(await authed("POST", { lat: LAT, lng: LNG, model: "claude-sonnet-5-5" }), { env: ENV, store, now: NOW + 110_000, fetchImpl });
  assert.equal(redo.status, 202);
  const failing = { research: async () => { throw new Error("boom"); } };
  await handleReportWorker(new Request("https://x/w", { method: "POST", body: calls[1].init.body }), { env: ENV, store, now: () => NOW + 120_000, fetchImpl: geoFetch, provider: failing });
  const g2 = await (await handleReport(await authed("GET"), { env: ENV, store, now: NOW + 130_000, fetchImpl })).json();
  assert.equal(g2.status, "ready");
  assert.equal(g2.modelName, "Haiku 5.5");
});

test("report API: a failed first report shows an error, then can be retried", async () => {
  const store = memoryStore();
  const fetchImpl = async () => new Response(null, { status: 202 });
  await handleReport(await authed("POST", { lat: LAT, lng: LNG, model: "claude-opus-5-5" }), { env: ENV, store, now: NOW, fetchImpl });
  const key = `report/${reportCellFor(LAT, LNG)}`;
  const pending = JSON.parse(store.data.get(key));
  assert.equal(pending.status, "pending");
  const body = { cell: reportCellFor(LAT, LNG), model: "claude-opus-5-5", token: await reportToken(await getSigningKey(ENV), reportCellFor(LAT, LNG), "claude-opus-5-5") };
  await handleReportWorker(new Request("https://x/w", { method: "POST", body: JSON.stringify(body) }), { env: ENV, store, now: () => NOW + 1000, fetchImpl: async () => new Response("", { status: 500 }), provider: { research: async () => ({ text: "no json", seenUrls: new Set(), model: "x" }) } });
  const e = await (await handleReport(await authed("GET"), { env: ENV, store, now: NOW + 2000, fetchImpl })).json();
  assert.equal(e.status, "error");
  const retry = await handleReport(await authed("POST", { lat: LAT, lng: LNG, model: "claude-opus-5-5" }), { env: ENV, store, now: NOW + 11 * 60_000, fetchImpl });
  assert.equal(retry.status, 202);
});
