import test from "node:test";
import assert from "node:assert/strict";
import {
  validateResult, validateCircleRate, isTrustedCircleSource, normaliseUnit, parseListingDate,
  userPrompt, SYSTEM_PROMPT, DATA_VERSION, cellFor,
} from "../netlify/lib/rates-core.mjs";
import { research } from "../netlify/lib/llm-anthropic.mjs";
import { handleRates } from "../netlify/functions/rates.mjs";
import { handleWorker } from "../netlify/functions/rates-worker.mjs";
import { getSigningKey, createSessionValue, SESSION_COOKIE } from "../netlify/lib/auth.mjs";
import { memoryStore, ENV } from "./helpers.mjs";

const NOW = Date.UTC(2026, 11, 20);
const centre = { lat: 27.9, lng: 78.09 };
const GOV = "https://aligarh.nic.in/document/circle-rate-list-2024/";
const NEWS = "https://www.amarujala.com/uttar-pradesh/aligarh/new-circle-rates";
const BLOG = "https://propertyblog.example.in/aligarh-circle-rate";
const LISTING = "https://listings.example.in/civil-lines";
const seen = [GOV, NEWS, BLOG, LISTING];
const isSeen = u => seen.includes(u);

function area(extra = {}) {
  return { name: "Civil Lines", lat: 27.9025, lng: 78.0815, min_per_gaj: 50000, max_per_gaj: 70000, kind: "plots", listings: 8,
    listing_date: "2026-11-02", confidence: "high", note: "near AMU", sources: [LISTING], ...extra };
}

test("trusted circle rate sources: gov.in, nic.in and listed news only", () => {
  assert.equal(isTrustedCircleSource(GOV), true);
  assert.equal(isTrustedCircleSource("https://igrsup.gov.in/igrsup/circleRate"), true);
  assert.equal(isTrustedCircleSource("https://cdnbbsr.s3waas.gov.in/x/2024/08/list.pdf"), true);
  assert.equal(isTrustedCircleSource(NEWS), true);
  assert.equal(isTrustedCircleSource("https://timesofindia.indiatimes.com/city/agra/x"), true);
  assert.equal(isTrustedCircleSource(BLOG), false);
  assert.equal(isTrustedCircleSource("https://gov.in.evil.example/x"), false);
  assert.equal(isTrustedCircleSource("https://notgov.in/x"), false);
  assert.equal(isTrustedCircleSource("https://fakeamarujala.com/x"), false);
});

test("units and listing dates", () => {
  assert.equal(normaliseUnit("per sq. m"), "sqm");
  assert.equal(normaliseUnit("Sq Mtr"), "sqm");
  assert.equal(normaliseUnit("sqyd"), "sqyd");
  assert.equal(normaliseUnit("gaj"), "sqyd");
  assert.equal(normaliseUnit("sq ft"), "sqft");
  assert.equal(normaliseUnit("hectare"), null);
  assert.equal(normaliseUnit(undefined), null);
  assert.equal(parseListingDate("2026-11").text, "2026-11");
  assert.equal(parseListingDate("2026-11-3").text, "2026-11-03");
  assert.equal(parseListingDate("last week"), null);
});

test("circle rate per sq m is converted to per gaj", () => {
  const { circleRate, circleNote } = validateCircleRate({ min: 26000, max: 32000, unit: "sqm", effective: "1 Aug 2024", source: GOV }, "", isSeen, NOW);
  assert.equal(circleNote, "");
  assert.equal(circleRate.minPerGaj, Math.round(26000 * 0.836127));
  assert.equal(circleRate.maxPerGaj, Math.round(32000 * 0.836127));
  assert.equal(circleRate.unit, "gaj");
  assert.deepEqual(circleRate.original, { min: 26000, max: 32000, unit: "sqm" });
  assert.equal(circleRate.year, 2024);
  assert.equal(circleRate.official, true);
  assert.equal(circleRate.source, GOV);
});

test("circle rate per sq ft is multiplied by 9; news source is accepted but not marked official", () => {
  const { circleRate } = validateCircleRate({ min: 2500, unit: "sq ft", effective: "2025", source: NEWS }, "", isSeen, NOW);
  assert.equal(circleRate.minPerGaj, 22500);
  assert.equal(circleRate.maxPerGaj, 22500);
  assert.equal(circleRate.official, false);
});

test("circle rates that can't be traced or trusted are dropped with a reason", () => {
  const cases = [
    [{ min: 20000, max: 20000, unit: "sqm", source: "https://aligarh.nic.in/made-up" }, /trace/],   // not in search results
    [{ min: 20000, max: 20000, unit: "sqm", source: BLOG }, /government or major news/],          // untrusted site
    [{ min: 20000, max: 20000, unit: "hectare", source: GOV }, /unit/],                           // agricultural unit
    [{ min: 20000, max: 20000, source: GOV }, /unit/],                                            // no unit
    [{ min: 5, max: 9, unit: "sqm", source: GOV }, /range/],                                      // silly figure
    [{ min: 20000, max: 20000, unit: "sqm", effective: "2031", source: GOV }, /future/],
  ];
  for (const [raw, re] of cases) {
    const { circleRate, circleNote } = validateCircleRate(raw, "", isSeen, NOW);
    assert.equal(circleRate, null, JSON.stringify(raw));
    assert.match(circleNote, re);
  }
  const notFound = validateCircleRate(null, "District list is a scanned PDF <b>", isSeen, NOW);
  assert.equal(notFound.circleRate, null);
  assert.equal(notFound.circleNote, "District list is a scanned PDF b");
  assert.equal(validateCircleRate(undefined, "", isSeen, NOW).circleNote, "Not found in this search.");
});

test("validateResult: confidence, listing date, stale listings dropped, circle rate attached", () => {
  const raw = { summary: "s", areas: [
    area({ circle_rate: { min: 26000, max: 26000, unit: "sqm", effective: "2024-08-01", locality: "Civil Lines (Ward 12)", source: GOV } }),
    area({ name: "Quarsi", lat: 27.9045, circle_rate: { min: 84000, max: 100000, unit: "sqm", effective: "2025", locality: "Aligarh city", source: NEWS } }),
    area({ name: "Stale", lat: 27.905, listing_date: "2026-03-01" }),                          // older than 6 months
    area({ name: "Month only", lat: 27.906, listing_date: "2026-06", confidence: "weird", circle_rate: null, circle_rate_reason: "No list online" }),
    area({ name: "Undated", lat: 27.907, listing_date: null, listings: 2, confidence: "high" }),
    area({ name: "Fake circle", lat: 27.908, circle_rate: { min: 9000, max: 9000, unit: "sqyd", source: BLOG } }),
  ] };
  const out = validateResult(raw, centre, seen, NOW);
  assert.deepEqual(out.areas.map(a => a.name), ["Civil Lines", "Quarsi", "Month only", "Undated", "Fake circle"]);
  const [cl, qu, mo, un, fake] = out.areas;
  assert.equal(qu.circleRate, null, "a city-wide figure isn't attached to Quarsi");
  assert.equal(qu.circleNote, "The figure found was for Aligarh city, not this area.");
  assert.equal(cl.circleRate.locality, "Civil Lines (Ward 12)");
  assert.equal(cl.confidence, "high");
  assert.equal(cl.listedAt, "2026-11-02");
  assert.equal(cl.circleRate.minPerGaj, 21739);
  assert.equal(mo.listedAt, "2026-06");
  assert.equal(mo.confidence, "low", "unknown confidence becomes low");
  assert.equal(mo.circleRate, null);
  assert.equal(mo.circleNote, "No list online");
  assert.equal(un.listedAt, null);
  assert.equal(un.thin, true);
  assert.equal(un.confidence, "low", "one or two listings is always low confidence");
  assert.equal(un.circleRate, null);
  assert.equal(fake.circleRate, null);
  assert.equal(fake.minRate, 50000, "a bad circle rate doesn't drop the asking figures");
});

test("prompt asks for circle rates, dates and confidence and forbids guessing", () => {
  const p = userPrompt({ lat: 27.9, lng: 78.08, place: "Aligarh", today: "2026-12-20" });
  assert.match(p, /Today is 2026-12-20/);
  assert.match(p, /circle_rate/);
  assert.match(p, /listing_date/);
  assert.match(p, /confidence/);
  assert.match(SYSTEM_PROMPT, /Never estimate, convert, average or guess a circle rate/);
});

test("anthropic provider sends web search and a capped web fetch, and keeps fetched URLs", async () => {
  const requests = [];
  const client = { beta: { messages: { create: async (p) => { requests.push(p); return {
    stop_reason: "end_turn", model: "claude-opus-5-5",
    content: [
      { type: "web_fetch_tool_result", tool_use_id: "f1", content: { type: "web_fetch_result", url: GOV, content: { type: "document" } } },
      { type: "text", text: "<json>{}</json>" },
    ] }; } } } };
  const out = await research({ lat: 27.9, lng: 78.08, today: "2026-12-20" }, { ANTHROPIC_API_KEY: "k" }, client);
  const tools = requests[0].tools;
  assert.equal(tools[0].type, "web_search_20260318");
  assert.equal(tools[0].max_uses, 25);
  assert.equal(tools[1].type, "web_fetch_20260318");
  assert.equal(tools[1].max_uses, 10);
  assert.equal(tools[1].max_content_tokens, 30000);
  assert.match(requests[0].messages[0].content, /Today is 2026-12-20/);
  assert.ok(out.seenUrls.has(GOV));
});

async function authedReq(path, body) {
  const key = await getSigningKey(ENV);
  const headers = { cookie: `${SESSION_COOKIE}=${await createSessionValue(key)}` };
  if (body === undefined) return new Request("https://example.netlify.app" + path, { headers });
  return new Request("https://example.netlify.app" + path, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) });
}

test("old cache entries still read, and a same-model POST refreshes them to get circle rates", async () => {
  const store = memoryStore();
  const LAT = 27.9025, LNG = 78.0815, cell = cellFor(LAT, LNG);
  const env = { ...ENV, DAILY_LOOKUP_LIMIT: "10" };
  // An entry saved before this change: no version, no circle rate fields.
  await store.setJSON(`cell/${cell}`, { status: "done", fetchedAt: NOW, requestedModel: "claude-opus-5-5",
    data: { center: centre, place: "Aligarh", model: "claude-opus-5-5", modelName: "Opus 5.5", summary: "old",
      areas: [{ name: "Civil Lines", lat: LAT, lng: LNG, minRate: 50000, maxRate: 70000, kind: "plots", thin: false, note: "", sources: [LISTING] }] } });
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push(JSON.parse(init.body)); return new Response(null, { status: 202 }); };
  const now = NOW + 3600e3;

  const g = await (await handleRates(await authedReq(`/api/rates?lat=${LAT}&lng=${LNG}`), { env, store, fetchImpl, now })).json();
  assert.equal(g.status, "ready");
  assert.equal(g.version, 1);
  assert.equal(g.areas[0].circleRate, undefined);

  const r = await handleRates(await authedReq(`/api/rates`, { lat: LAT, lng: LNG, model: "claude-opus-5-5" }), { env, store, fetchImpl, now });
  assert.equal(r.status, 202, "an old entry is looked up again with the same model");
  assert.equal(calls.length, 1);

  const provider = { async research({ lat, lng, today }) {
    assert.equal(today, "2026-12-20");
    return { model: "claude-opus-5-5", seenUrls: new Set([LISTING, GOV]),
      text: `<json>${JSON.stringify({ summary: "new", areas: [area({ lat, lng, circle_rate: { min: 26000, max: 26000, unit: "sqm", effective: "2024", locality: "Civil Lines", source: GOV } })] })}</json>` };
  } };
  await handleWorker(new Request("https://x/w", { method: "POST", body: JSON.stringify(calls[0]) }),
    { env, store, provider, fetchImpl: async () => new Response("{}"), now: () => now });

  const after = await (await handleRates(await authedReq(`/api/rates?lat=${LAT}&lng=${LNG}`), { env, store, fetchImpl, now })).json();
  assert.equal(after.version, DATA_VERSION);
  assert.equal(after.areas[0].circleRate.minPerGaj, 21739);
  assert.equal(after.areas[0].confidence, "high");

  const again = await handleRates(await authedReq(`/api/rates`, { lat: LAT, lng: LNG, model: "claude-opus-5-5" }), { env, store, fetchImpl, now });
  assert.equal(again.status, 200, "a current entry is not looked up again");
  assert.equal(calls.length, 1);
});

test("spot lookups: a pin no saved area covers gets its own lookup, merged into the cell, tried once", async () => {
  const { coversSpot, mergeAreas, parseSpot } = await import("../netlify/lib/rates-core.mjs");
  const store = memoryStore();
  const env = { ...ENV, DAILY_LOOKUP_LIMIT: "10" };
  const PIN = { lat: 28.70684, lng: 77.126, name: "Sector 8, Rohini, Delhi" };
  const S14 = { lat: 28.7195, lng: 77.1335 }; // ~1.6 km away
  const cell = cellFor(PIN.lat, PIN.lng);
  const centreOfCell = (await import("../netlify/lib/rates-core.mjs")).parseCell(cell);
  assert.equal(parseSpot({ lat: 40, lng: 77 }, centreOfCell), null, "a spot far from the cell is refused");
  const now = NOW + 3600e3;
  const LIST = "https://www.99acres.com/rohini-sector-14";
  await store.setJSON(`cell/${cell}`, { status: "done", fetchedAt: NOW, requestedModel: "claude-sonnet-5-5",
    data: { version: DATA_VERSION, center: centreOfCell, place: "Rohini", model: "claude-sonnet-5-5", summary: "",
      areas: [{ name: "Sector 14 Rohini", ...S14, minRate: 165600, maxRate: 166500, kind: "estimate", thin: false, confidence: "low", sources: [LIST], circleRate: null, circleNote: "" }] } });
  assert.equal(coversSpot([{ name: "x", ...S14 }], PIN), false);

  const calls = [];
  const fetchImpl = async (url, init) => { calls.push(JSON.parse(init.body)); return new Response(null, { status: 202 }); };
  const post = body => handleRates(new Request("https://example.netlify.app/api/rates", { method: "POST",
    headers: { cookie: "", "content-type": "application/json" }, body: JSON.stringify(body) }), { env, store, fetchImpl, now });
  const authed = async body => {
    const key = await getSigningKey(ENV);
    return handleRates(new Request("https://example.netlify.app/api/rates", { method: "POST",
      headers: { cookie: `${SESSION_COOKIE}=${await createSessionValue(key)}`, "content-type": "application/json" }, body: JSON.stringify(body) }), { env, store, fetchImpl, now });
  };
  assert.equal((await post({ lat: PIN.lat, lng: PIN.lng })).status, 401);

  // Same model, no spot: served from the cache.
  assert.equal((await authed({ lat: PIN.lat, lng: PIN.lng, model: "claude-sonnet-5-5" })).status, 200);
  assert.equal(calls.length, 0);
  // Same model with the pin: a lookup for that spot.
  const r = await authed({ lat: PIN.lat, lng: PIN.lng, model: "claude-sonnet-5-5", spot: PIN });
  assert.equal(r.status, 202);
  assert.equal(calls.length, 1);
  assert.deepEqual(JSON.parse(store.data.get(`cell/${cell}`)).spot, { lat: 28.70684, lng: 77.126, name: "Sector 8, Rohini, Delhi" });

  const S8 = "https://www.99acres.com/plots-in-rohini-sector-8";
  let seenFocus = null;
  const provider = { async research({ focus }) {
    seenFocus = focus;
    return { model: "claude-sonnet-5-5", seenUrls: new Set([S8]),
      text: `<json>${JSON.stringify({ summary: "s", areas: [{ name: "Sector 8, Rohini", lat: PIN.lat + 0.001, lng: PIN.lng, min_per_gaj: 280000, max_per_gaj: 350000, kind: "plots", listings: 6, listing_date: "2026-12", confidence: "medium", sources: [S8], circle_rate: null, circle_rate_reason: "not found" }] })}</json>` };
  } };
  const geo = async (url) => new Response(JSON.stringify({ display_name: String(url).includes("zoom=17") ? "Sector 8, Rohini, Delhi" : "Rohini, Delhi" }));
  await handleWorker(new Request("https://x/w", { method: "POST", body: JSON.stringify(calls[0]) }), { env, store, provider, fetchImpl: geo, now: () => now });
  assert.equal(seenFocus.place, "Sector 8, Rohini, Delhi");
  assert.equal(seenFocus.lat, PIN.lat);

  const saved = JSON.parse(store.data.get(`cell/${cell}`));
  assert.deepEqual(saved.data.areas.map(a => a.name), ["Sector 8, Rohini", "Sector 14 Rohini"], "the spot's area is added, the neighbour kept");
  assert.equal(saved.spots.length, 1);

  // The spot is covered now; and a spot that was tried isn't looked up again.
  assert.equal((await authed({ lat: PIN.lat, lng: PIN.lng, model: "claude-sonnet-5-5", spot: PIN })).status, 200);
  const OTHER = { lat: 28.72, lng: 77.11, name: "Sector 16" };
  await store.setJSON(`cell/${cell}`, { ...saved, spots: [...saved.spots, { lat: OTHER.lat, lng: OTHER.lng, at: now }] });
  const again = await authed({ lat: PIN.lat, lng: PIN.lng, model: "claude-sonnet-5-5", spot: OTHER });
  assert.equal(again.status, 200);
  assert.equal((await again.json()).spots.length, 2);
  assert.equal(calls.length, 1);

  assert.deepEqual(mergeAreas([{ name: "A", lat: 1, lng: 1 }], [{ name: "a", lat: 1.001, lng: 1 }, { name: "B", lat: 1.1, lng: 1 }]).map(a => a.name), ["A", "B"]);
});

test("confidence is low for flat-price estimates and suspiciously tight ranges; prompt names the pinned spot", () => {
  const out = validateResult({ areas: [
    area({ name: "Flats", kind: "estimate", confidence: "high" }),
    area({ name: "Tight", lat: 27.905, min_per_gaj: 165600, max_per_gaj: 166500, listings: undefined, confidence: "high" }),
    area({ name: "Tight but many", lat: 27.906, min_per_gaj: 165600, max_per_gaj: 166500, listings: 7, confidence: "high" }),
  ] }, centre, seen, NOW);
  assert.deepEqual(out.areas.map(a => a.confidence), ["low", "low", "high"]);
  const p = userPrompt({ lat: 28.7, lng: 77.1, today: "2026-12-20", focus: { lat: 28.70684, lng: 77.126, place: "Sector 8, Rohini" } });
  assert.match(p, /user pinned latitude 28\.70684, longitude 77\.126 \(Sector 8, Rohini\)/);
  assert.match(SYSTEM_PROMPT, /builder floors/);
});

test("no daily limit unless DAILY_LOOKUP_LIMIT is set; searches have only a high ceiling", async () => {
  const store = memoryStore();
  const env = { APP_PASSWORD: ENV.APP_PASSWORD, ANTHROPIC_API_KEY: "k" };
  const fetchImpl = async () => new Response(null, { status: 202 });
  const key = await getSigningKey(ENV);
  const cookie = `${SESSION_COOKIE}=${await createSessionValue(key)}`;
  const statuses = [];
  let last = null;
  for (let i = 0; i < 25; i++) {
    const r = await handleRates(new Request("https://example.netlify.app/api/rates", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ lat: 10 + i, lng: 78 }) }), { env, store, fetchImpl });
    statuses.push(r.status); last = await r.json();
  }
  assert.ok(statuses.every(s => s === 202), "25 lookups in a day all start");
  assert.equal(last.remaining, null);
  const requests = [];
  const client = { beta: { messages: { create: async (p) => { requests.push(p); return { stop_reason: "end_turn", content: [] }; } } } };
  await research({ lat: 1, lng: 2 }, { ANTHROPIC_API_KEY: "k" }, client);
  assert.equal(requests[0].tools[0].max_uses, 25);
  assert.equal(requests[0].tools[1].max_uses, 10);
});

test("a circle rate's locality must name the area", async () => {
  const { localityMatches } = await import("../netlify/lib/rates-core.mjs");
  assert.equal(localityMatches("Quarsi (Kuwarsi)", "Quarsi"), true);
  assert.equal(localityMatches("Sector 8, Rohini", "Rohini Sector-8"), true);
  assert.equal(localityMatches("Sector 8, Rohini", "Rohini Sector 14"), false, "sector numbers must agree");
  assert.equal(localityMatches("Quarsi", "Aligarh city"), false);
  assert.equal(localityMatches("Ramghat Road", "GT Road"), false, "a shared generic word isn't enough");
  assert.equal(localityMatches("Swarna Jayanti Nagar", "स्वर्ण जयंती नगर / Swarna Jayanti Nagar"), true);
  assert.equal(localityMatches("Civil Lines", ""), false);
});
