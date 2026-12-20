import test from "node:test";
import assert from "node:assert/strict";
import { handleRates } from "../netlify/functions/rates.mjs";
import { handleWorker } from "../netlify/functions/rates-worker.mjs";
import { getSigningKey, createSessionValue, workerToken, SESSION_COOKIE } from "../netlify/lib/auth.mjs";
import { cellFor, parseCell, extractJson, validateResult, collectUrls } from "../netlify/lib/rates-core.mjs";
import { research } from "../netlify/lib/llm-anthropic.mjs";
import { memoryStore, ENV } from "./helpers.mjs";

const LAT = 27.9025, LNG = 78.0815;
async function authedReq(path) {
  const key = await getSigningKey(ENV);
  return new Request("https://example.netlify.app" + path, { headers: { cookie: `${SESSION_COOKIE}=${await createSessionValue(key)}` } });
}

test("cells", () => {
  const c = cellFor(LAT, LNG);
  const centre = parseCell(c);
  assert.ok(Math.abs(centre.lat - LAT) < 0.025 && Math.abs(centre.lng - LNG) < 0.025);
  assert.equal(parseCell("1_2;drop"), null);
  assert.equal(parseCell("99999_1"), null);
});

test("extractJson handles tags, fences and stray text", () => {
  assert.deepEqual(extractJson('blah <json>{"a":1}</json>'), { a: 1 });
  assert.deepEqual(extractJson('x ```json\n{"a":2}\n``` y'), { a: 2 });
  assert.deepEqual(extractJson('Here: {"a":3} done'), { a: 3 });
  assert.equal(extractJson("no json"), null);
});

test("validateResult clamps and drops bad areas", () => {
  const centre = { lat: 27.9, lng: 78.09 };
  const seen = ["https://www.example-listings.in/aligarh/civil-lines-plots", "https://another.in/p"];
  const raw = {
    summary: "ok <script>",
    areas: [
      { name: "Civil Lines", lat: 27.9025, lng: 78.0815, min_per_gaj: 70000, max_per_gaj: 50000, kind: "plots", listings: 8, note: "near AMU", sources: ["https://www.example-listings.in/aligarh/civil-lines-plots#x"] },
      { name: "Far away", lat: 28.5, lng: 77.2, min_per_gaj: 30000, max_per_gaj: 40000, kind: "plots", sources: [seen[1]] },
      { name: "Made-up source", lat: 27.91, lng: 78.1, min_per_gaj: 30000, max_per_gaj: 40000, kind: "plots", sources: ["https://fake.example/x"] },
      { name: "Silly price", lat: 27.91, lng: 78.1, min_per_gaj: 5, max_per_gaj: 9, sources: [seen[1]] },
      { name: "Thin", lat: 27.905, lng: 78.095, min_per_gaj: 20000, kind: "weird", listings: 1, sources: [seen[1]] },
    ],
  };
  const out = validateResult(raw, centre, seen);
  assert.equal(out.summary, "ok script");
  assert.equal(out.areas.length, 2);
  assert.deepEqual([out.areas[0].minRate, out.areas[0].maxRate], [50000, 70000]);
  assert.equal(out.areas[0].kind, "plots");
  assert.equal(out.areas[1].kind, "estimate");
  assert.equal(out.areas[1].maxRate, 20000);
  assert.equal(out.areas[1].thin, true);
});

test("collectUrls walks search result blocks", () => {
  const urls = collectUrls([{ type: "web_search_tool_result", content: [{ type: "web_search_result", url: "https://a.in/1" }] },
    { type: "text", text: "x", citations: [{ url: "https://b.in/2" }] }]);
  assert.deepEqual([...urls].sort(), ["https://a.in/1", "https://b.in/2"]);
});

test("rates: needs a session, validates input", async () => {
  const store = memoryStore();
  const noCookie = await handleRates(new Request(`https://example.netlify.app/api/rates?lat=${LAT}&lng=${LNG}`), { env: ENV, store });
  assert.equal(noCookie.status, 401);
  const bad = await handleRates(await authedReq("/api/rates?lat=abc&lng=1"), { env: ENV, store });
  assert.equal(bad.status, 400);
});

test("rates: miss starts the worker, then pending, then cache hit; worker stores checked data", async () => {
  const store = memoryStore();
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push({ url: String(url), init }); return new Response(null, { status: 202 }); };
  const r1 = await handleRates(await authedReq(`/api/rates?lat=${LAT}&lng=${LNG}`), { env: ENV, store, fetchImpl });
  assert.equal(r1.status, 202);
  assert.equal((await r1.json()).status, "pending");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://example.netlify.app/.netlify/functions/rates-worker");

  const r2 = await handleRates(await authedReq(`/api/rates?lat=${LAT + 0.001}&lng=${LNG}`), { env: ENV, store, fetchImpl });
  assert.equal((await r2.json()).status, "pending");
  assert.equal(calls.length, 1, "second call in the same cell must not start another lookup");

  // Run the worker with a fake provider and the body the rates function sent.
  const body = JSON.parse(calls[0].init.body);
  const provider = {
    async research({ lat, lng }) {
      return {
        model: "fake",
        seenUrls: new Set(["https://listings.example.in/civil-lines"]),
        text: `Done.\n<json>${JSON.stringify({ summary: "Found one", areas: [{ name: "Civil Lines", lat: lat + 0.002, lng: lng - 0.002, min_per_gaj: 50000, max_per_gaj: 70000, kind: "plots", listings: 6, note: "near AMU", sources: ["https://listings.example.in/civil-lines"] }] })}</json>`,
      };
    },
  };
  const noGeo = async () => new Response("{}", { status: 500 });
  const w = await handleWorker(new Request("https://example.netlify.app/.netlify/functions/rates-worker", { method: "POST", body: JSON.stringify(body) }),
    { env: ENV, store, provider, fetchImpl: noGeo });
  assert.equal(w.status, 204);

  const r3 = await handleRates(await authedReq(`/api/rates?lat=${LAT}&lng=${LNG}`), { env: ENV, store, fetchImpl });
  const d3 = await r3.json();
  assert.equal(d3.status, "ready");
  assert.equal(d3.cached, true);
  assert.equal(d3.areas.length, 1);
  assert.equal(d3.areas[0].sources[0], "https://listings.example.in/civil-lines");
  assert.equal(calls.length, 1);
});

test("worker refuses a bad token and records failures without throwing", async () => {
  const store = memoryStore();
  const cell = cellFor(LAT, LNG);
  const forged = await handleWorker(new Request("https://x/api/rates-worker", { method: "POST", body: JSON.stringify({ cell, token: "nope" }) }),
    { env: ENV, store, provider: { research: async () => { throw new Error("should not run"); } } });
  assert.equal(forged.status, 403);
  assert.equal(store.data.size, 0);

  const key = await getSigningKey(ENV);
  const failing = { research: async () => { throw new Error("boom"); } };
  const r = await handleWorker(new Request("https://x/api/rates-worker", { method: "POST", body: JSON.stringify({ cell, token: await workerToken(key, cell) }) }),
    { env: ENV, store, provider: failing, fetchImpl: async () => new Response("{}") });
  assert.equal(r.status, 204);
  assert.equal(JSON.parse(store.data.get(`cell/${cell}`)).status, "error");
});

test("daily cap stops new lookups", async () => {
  const store = memoryStore();
  const fetchImpl = async () => new Response(null, { status: 202 });
  const statuses = [];
  for (let i = 0; i < 4; i++) {
    const r = await handleRates(await authedReq(`/api/rates?lat=${20 + i}&lng=${78}`), { env: ENV, store, fetchImpl });
    statuses.push(r.status);
  }
  assert.deepEqual(statuses, [202, 202, 202, 429]);
});

test("no API key means lookups are off, not an error", async () => {
  const store = memoryStore();
  const r = await handleRates(await authedReq(`/api/rates?lat=${LAT}&lng=${LNG}`), { env: { APP_PASSWORD: ENV.APP_PASSWORD }, store });
  assert.equal((await r.json()).status, "disabled");
});

test("anthropic provider: request shape, pause_turn resume, URL collection", async () => {
  const requests = [];
  const responses = [
    { stop_reason: "pause_turn", model: "claude-opus-5-5", container: { id: "c1" },
      content: [{ type: "server_tool_use", id: "s1", name: "web_search", input: { query: "q" } },
        { type: "web_search_tool_result", tool_use_id: "s1", content: [{ type: "web_search_result", url: "https://a.in/1", title: "t" }] }] },
    { stop_reason: "end_turn", model: "claude-opus-5-5", content: [{ type: "text", text: '<json>{"summary":"s","areas":[]}</json>' }] },
  ];
  const client = { beta: { messages: { create: async (p) => { requests.push(structuredClone(p)); return responses.shift(); } } } };
  const out = await research({ lat: 27.9, lng: 78.08, place: "Aligarh" }, { ANTHROPIC_API_KEY: "k" }, client);
  assert.equal(requests.length, 2);
  const p = requests[0];
  assert.equal(p.model, "claude-opus-5-5");
  assert.equal(p.tools[0].type, "web_search_20260318");
  assert.equal(p.fallbacks, "default");
  assert.deepEqual(p.betas, ["server-side-fallback-2026-07-01"]);
  assert.equal(p.thinking, undefined);
  assert.equal(requests[1].container, "c1");
  assert.equal(requests[1].messages.length, 2);
  assert.ok(out.seenUrls.has("https://a.in/1"));
  assert.deepEqual(extractJson(out.text), { summary: "s", areas: [] });

  const other = { beta: { messages: { create: async (p) => { requests.push(p); return { stop_reason: "end_turn", content: [] }; } } } };
  await research({ lat: 1, lng: 2 }, { ANTHROPIC_API_KEY: "k", ANTHROPIC_MODEL: "claude-haiku-5-5" }, other);
  assert.equal(requests.at(-1).fallbacks, undefined);

  const refusing = { beta: { messages: { create: async () => ({ stop_reason: "refusal", content: [] }) } } };
  await assert.rejects(research({ lat: 1, lng: 2 }, { ANTHROPIC_API_KEY: "k" }, refusing));
});
