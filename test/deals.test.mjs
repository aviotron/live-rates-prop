import test from "node:test";
import assert from "node:assert/strict";
import { handleDeals } from "../netlify/functions/deals.mjs";
import { getSigningKey, createSessionValue, SESSION_COOKIE } from "../netlify/lib/auth.mjs";
import { validateDeal, cleanNote, dealFlags, summariseDeals } from "../netlify/lib/deals-core.mjs";
import { cellFor } from "../netlify/lib/rates-core.mjs";
import { memoryStore, ENV } from "./helpers.mjs";

const LAT = 27.9025, LNG = 78.0815;
const NOW = Date.UTC(2026, 11, 20, 10, 0, 0);
const CTX = { now: NOW, today: "2026-12-20" };
async function cookieFor(ms = NOW) { return `${SESSION_COOKIE}=${await createSessionValue(await getSigningKey(ENV), ms)}`; }
async function req(method, body, cookie) {
  cookie = cookie ?? await cookieFor();
  if (method === "GET") return new Request(`https://example.netlify.app/api/deals?lat=${LAT}&lng=${LNG}`, { headers: { cookie } });
  return new Request("https://example.netlify.app/api/deals", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(body) });
}
const base = { lat: LAT, lng: LNG, price: 3_000_000, gaj: 100, month: 10, year: 2026, kind: "plot" };

test("validateDeal: ranges, kind, dates", () => {
  assert.equal(validateDeal(base, CTX).deal.perGaj, 30000);
  assert.match(validateDeal({ ...base, kind: "flat" }, CTX).error, /plot or built-up/);
  assert.match(validateDeal({ ...base, gaj: 2 }, CTX).error, /Plot size/);
  assert.match(validateDeal({ ...base, price: 900 }, CTX).error, /total price/);
  assert.match(validateDeal({ ...base, price: 900_000_000 }, CTX).error, /unlikely rate/);
  assert.match(validateDeal({ ...base, month: 1, year: 2027 }, CTX).error, /future/);
  assert.match(validateDeal({ ...base, year: 2010 }, CTX).error, /2015/);
  assert.match(validateDeal({ ...base, lat: 51.5, lng: -0.1 }, CTX).error, /India/);
  assert.equal(validateDeal({ ...base, kind: "built", price: 9_000_000 }, CTX).deal.kind, "built");
});

test("cleanNote drops contact details and links", () => {
  const n = cleanNote("Corner plot, call 98765 43210 or a@b.com, see https://x.in/1 <b>ok</b>");
  assert.doesNotMatch(n, /98765|a@b|https|</);
  assert.match(n, /Corner plot/);
});

test("dealFlags compares with nearby asking and circle rates", () => {
  const areas = [{ lat: LAT, lng: LNG, minRate: 25000, maxRate: 35000, circleRate: { minPerGaj: 20000, maxPerGaj: 22000 } }];
  assert.deepEqual(dealFlags({ lat: LAT, lng: LNG, perGaj: 30000, kind: "plot" }, areas), []);
  assert.deepEqual(dealFlags({ lat: LAT, lng: LNG, perGaj: 9000, kind: "plot" }, areas).sort(), ["below_circle", "far_from_asking"]);
  assert.deepEqual(dealFlags({ lat: LAT, lng: LNG, perGaj: 90000, kind: "plot" }, areas), ["far_from_asking"]);
  assert.deepEqual(dealFlags({ lat: LAT, lng: LNG, perGaj: 90000, kind: "built" }, areas), [], "built-up can be well above land rates");
  assert.deepEqual(dealFlags({ lat: 28.5, lng: 77.2, perGaj: 9000, kind: "plot" }, areas), [], "no nearby area, nothing to compare");
});

test("summariseDeals: median of unflagged plot deals within 1 km", () => {
  const d = [
    { lat: LAT, lng: LNG, perGaj: 20000, kind: "plot", flags: [] },
    { lat: LAT, lng: LNG, perGaj: 30000, kind: "plot", flags: [] },
    { lat: LAT, lng: LNG, perGaj: 5000, kind: "plot", flags: ["far_from_asking"] },
    { lat: LAT, lng: LNG, perGaj: 80000, kind: "built", flags: [] },
    { lat: 27.95, lng: 78.0815, perGaj: 99999, kind: "plot", flags: [] },
  ];
  const s = summariseDeals(d, LAT, LNG);
  assert.equal(s.count, 4);
  assert.equal(s.medianPerGaj, 25000);
  assert.equal(s.medianCount, 2);
  assert.equal(s.flagged, 1);
});

test("deals API: auth, save, read back without session ids, flags, limits", async () => {
  const store = memoryStore();
  assert.equal((await handleDeals(new Request(`https://example.netlify.app/api/deals?lat=${LAT}&lng=${LNG}`), { env: ENV, store, now: NOW })).status, 401);
  // A saved rates cell lets the server flag deals far from asking prices.
  await store.setJSON(`cell/${cellFor(LAT, LNG)}`, { status: "done", data: { areas: [{ lat: LAT, lng: LNG, minRate: 25000, maxRate: 35000, circleRate: null }] } });

  const bad = await handleDeals(await req("POST", { ...base, gaj: 1 }), { env: ENV, store, now: NOW });
  assert.equal(bad.status, 400);

  const r1 = await handleDeals(await req("POST", { ...base, note: "Ring 9876543210", name: "Ravi", phone: "9876543210" }), { env: ENV, store, now: NOW });
  assert.equal(r1.status, 201);
  const d1 = (await r1.json()).deal;
  assert.equal(d1.perGaj, 30000);
  assert.deepEqual(d1.flags, []);
  assert.equal(d1.sid, undefined);
  assert.doesNotMatch(JSON.stringify(d1), /Ravi|9876543210/);

  // Too soon, then a duplicate, then a flagged one.
  assert.equal((await handleDeals(await req("POST", { ...base, price: 2_000_000 }), { env: ENV, store, now: NOW + 5000 })).status, 429);
  assert.equal((await handleDeals(await req("POST", base), { env: ENV, store, now: NOW + 60_000 })).status, 409);
  const r3 = await handleDeals(await req("POST", { ...base, price: 800_000 }), { env: ENV, store, now: NOW + 120_000 });
  assert.deepEqual((await r3.json()).deal.flags, ["far_from_asking"]);

  const g = await (await handleDeals(await req("GET"), { env: ENV, store, now: NOW })).json();
  assert.equal(g.deals.length, 2);
  assert.ok(g.deals.every(d => d.sid === undefined));
  assert.equal(g.summary.medianPerGaj, 30000, "flagged deal stays out of the median");
  const saved = JSON.parse(store.data.get(`deals/${cellFor(LAT, LNG)}`));
  assert.ok(saved.deals.every(d => typeof d.sid === "string" && d.sid.length > 10 && !d.sid.includes(".")), "session kept only as a hash for duplicates");

  // Five a day per session.
  let t = NOW + 200_000;
  for (let i = 0; i < 3; i++) { t += 60_000; assert.equal((await handleDeals(await req("POST", { ...base, price: 2_600_000 + i * 10_000 }), { env: ENV, store, now: t })).status, 201); }
  t += 60_000;
  const over = await handleDeals(await req("POST", { ...base, price: 2_900_000 }), { env: ENV, store, now: t });
  assert.equal(over.status, 429);
  // Another session can still add.
  const other = await handleDeals(await req("POST", { ...base, price: 2_950_000 }, await cookieFor(NOW - 1000)), { env: ENV, store, now: t });
  assert.equal(other.status, 201);
});
