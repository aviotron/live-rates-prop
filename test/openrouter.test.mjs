import test from "node:test";
import assert from "node:assert/strict";
import { slimModels, getModelList, research, collectCitations, LIST_KEY } from "../netlify/lib/openrouter.mjs";
import { handleRates } from "../netlify/functions/rates.mjs";
import { handleWorker, getProvider } from "../netlify/functions/rates-worker.mjs";
import { handleModels } from "../netlify/functions/models.mjs";
import { getSigningKey, createSessionValue, SESSION_COOKIE } from "../netlify/lib/auth.mjs";
import { cellFor } from "../netlify/lib/rates-core.mjs";
import { memoryStore, ENV } from "./helpers.mjs";

const RAW_LIST = { data: [
  { id: "google/gemini-2.5-pro", name: "Google: Gemini 2.5 Pro", created: 1750000000, context_length: 1048576,
    pricing: { prompt: "0.00000125", completion: "0.00001" }, top_provider: { max_completion_tokens: 65536 },
    architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] }, supported_parameters: ["tools", "structured_outputs"] },
  { id: "meta-llama/llama-3.3-70b-instruct:free", name: "Llama 3.3 70B (free)", created: 1730000000, context_length: 131072,
    pricing: { prompt: "0", completion: "0" }, top_provider: { max_completion_tokens: 4096 },
    architecture: { modality: "text->text" }, supported_parameters: [] },
  { id: "openai/gpt-image-1", name: "Image model", architecture: { input_modalities: ["text"], output_modalities: ["image"] }, pricing: {} },
  { id: "bad id <script>", name: "x", architecture: { modality: "text->text" }, pricing: {} },
] };
const OR_ENV = { ...ENV, OPENROUTER_API_KEY: "sk-or-test-not-real", DAILY_LOOKUP_LIMIT: "10" };
const LAT = 28.70684, LNG = 77.126;

async function authed(path, body, { env = OR_ENV, store, fetchImpl, now = Date.UTC(2026, 11, 20) } = {}) {
  const key = await getSigningKey(ENV);
  const headers = { cookie: `${SESSION_COOKIE}=${await createSessionValue(key)}` };
  const req = body === undefined
    ? new Request("https://example.netlify.app" + path, { headers })
    : new Request("https://example.netlify.app" + path, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) });
  return path.startsWith("/api/models") ? handleModels(req, { env, store, fetchImpl, now }) : handleRates(req, { env, store, fetchImpl, now });
}

test("model list: text models only, prices per million tokens, cached a day, stale copy if OpenRouter is down", async () => {
  const slim = slimModels(RAW_LIST);
  assert.deepEqual(slim.map(m => m.id), ["google/gemini-2.5-pro", "meta-llama/llama-3.3-70b-instruct:free"]);
  assert.equal(slim[0].in, 1.25);
  assert.equal(slim[0].out, 10);
  assert.equal(slim[0].tools, true);
  assert.equal(slim[0].maxOut, 65536);
  assert.equal(slim[1].in, 0);

  const store = memoryStore();
  let hits = 0;
  const up = async () => { hits++; return new Response(JSON.stringify(RAW_LIST)); };
  const t0 = Date.UTC(2026, 11, 20);
  await getModelList(store, { fetchImpl: up, now: t0 });
  await getModelList(store, { fetchImpl: up, now: t0 + 3600e3 });
  assert.equal(hits, 1, "second read within a day comes from Blobs");
  const down = async () => new Response("no", { status: 503 });
  const stale = await getModelList(store, { fetchImpl: down, now: t0 + 30 * 3600e3 });
  assert.equal(stale.length, 2, "a stale list beats none");
  await assert.rejects(getModelList(memoryStore(), { fetchImpl: down, now: t0 }));
});

test("OpenRouter request: web plugin, system prompt, capped max_tokens, citations become seen URLs", async () => {
  const sent = [];
  const fetchImpl = async (url, init) => {
    sent.push({ url: String(url), init, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ model: "google/gemini-2.5-pro", choices: [{ finish_reason: "stop", message: {
      content: '<json>{"summary":"s","areas":[]}</json>',
      annotations: [{ type: "url_citation", url_citation: { url: "https://www.99acres.com/x", title: "t" } }],
    } }] }));
  };
  const out = await research({ lat: LAT, lng: LNG, place: "Rohini", model: "openrouter:google/gemini-2.5-pro", today: "2026-12-20", maxOut: 4096 }, OR_ENV, fetchImpl);
  const { url, init, body } = sent[0];
  assert.equal(url, "https://openrouter.ai/api/v1/chat/completions");
  assert.equal(init.headers.authorization, "Bearer sk-or-test-not-real");
  assert.equal(body.model, "google/gemini-2.5-pro");
  assert.deepEqual(body.plugins, [{ id: "web", max_results: 25 }]);
  assert.equal(body.max_tokens, 4096);
  assert.equal(body.messages[0].role, "system");
  assert.match(body.messages[1].content, /Today is 2026-12-20/);
  assert.ok(out.seenUrls.has("https://www.99acres.com/x"));
  assert.equal(out.text, '<json>{"summary":"s","areas":[]}</json>');

  const failing = async () => new Response(JSON.stringify({ error: { message: "No endpoints found" } }), { status: 404 });
  await assert.rejects(research({ lat: 1, lng: 2, model: "openrouter:x/y" }, OR_ENV, failing), /No endpoints found/);
  await assert.rejects(research({ lat: 1, lng: 2, model: "openrouter:x/y" }, ENV, failing), /OPENROUTER_API_KEY/);
  assert.deepEqual([...collectCitations({ annotations: [{ url: "https://a.in" }, { foo: 1 }] })], ["https://a.in"]);
  assert.equal(getProvider({}, "openrouter:x/y").PREFIX, "openrouter:");
});

test("rates: OpenRouter models are checked against the list, share the daily cap, and the worker records provider and name", async () => {
  const store = memoryStore();
  const listFetch = async () => new Response(JSON.stringify(RAW_LIST));
  const calls = [];
  const fetchImpl = async (url, init) => {
    if (String(url).includes("openrouter.ai")) return listFetch();
    calls.push(JSON.parse(init.body)); return new Response(null, { status: 202 });
  };

  // GET tells the page which providers have keys.
  const g = await (await authed(`/api/rates?lat=${LAT}&lng=${LNG}`, undefined, { store, fetchImpl })).json();
  assert.deepEqual(g.providers, { anthropic: true, openrouter: true });

  const notListed = await authed("/api/rates", { lat: LAT, lng: LNG, model: "openrouter:made/up-model" }, { store, fetchImpl });
  assert.equal(notListed.status, 400);
  const noKey = await (await authed("/api/rates", { lat: LAT, lng: LNG, model: "openrouter:google/gemini-2.5-pro" }, { store, fetchImpl, env: { ...ENV } })).json();
  assert.equal(noKey.status, "disabled");
  // Only an OpenRouter key: Anthropic models are refused, OpenRouter ones work.
  const orOnly = { APP_PASSWORD: ENV.APP_PASSWORD, OPENROUTER_API_KEY: "k", DAILY_LOOKUP_LIMIT: "10" };
  const anth = await (await authed("/api/rates", { lat: 20, lng: 78, model: "claude-opus-5-5" }, { store, fetchImpl, env: orOnly })).json();
  assert.equal(anth.status, "disabled");
  assert.match(anth.message, /Pick an OpenRouter model/);

  const r = await authed("/api/rates", { lat: LAT, lng: LNG, model: "openrouter:google/gemini-2.5-pro" }, { store, fetchImpl });
  assert.equal(r.status, 202);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].model, "openrouter:google/gemini-2.5-pro");
  const usage = [...store.data.keys()].filter(k => k.startsWith("usage/")).map(k => JSON.parse(store.data.get(k)).count);
  assert.deepEqual(usage, [1], "one shared daily counter");

  // Worker with the real OpenRouter module and a fake OpenRouter.
  let orBody = null;
  const orFetch = async (url, init) => {
    if (String(url).endsWith("/models")) return new Response(JSON.stringify(RAW_LIST));
    orBody = JSON.parse(init.body);
    const text = `<json>${JSON.stringify({ summary: "s", areas: [{ name: "Sector 8, Rohini", lat: LAT, lng: LNG, min_per_gaj: 280000, max_per_gaj: 350000, kind: "plots", listings: 5, confidence: "medium", sources: ["https://www.99acres.com/x"], circle_rate: null, circle_rate_reason: "none" }] })}</json>`;
    return new Response(JSON.stringify({ model: "google/gemini-2.5-pro", choices: [{ message: { content: text, annotations: [{ type: "url_citation", url_citation: { url: "https://www.99acres.com/x" } }] } }] }));
  };
  await handleWorker(new Request("https://x/w", { method: "POST", body: JSON.stringify(calls[0]) }),
    { env: OR_ENV, store, orFetch, fetchImpl: async () => new Response("{}"), now: () => Date.UTC(2026, 11, 20) });
  assert.equal(orBody.max_tokens, 16000);
  const saved = JSON.parse(store.data.get(`cell/${cellFor(LAT, LNG)}`));
  assert.equal(saved.status, "done");
  assert.equal(saved.requestedModel, "openrouter:google/gemini-2.5-pro");
  assert.equal(saved.data.provider, "openrouter");
  assert.equal(saved.data.modelName, "Google: Gemini 2.5 Pro");
  assert.equal(saved.data.areas[0].name, "Sector 8, Rohini");
});

test("models endpoint: needs a session; small answer by default, OpenRouter list on request", async () => {
  const store = memoryStore();
  const fetchImpl = async () => new Response(JSON.stringify(RAW_LIST));
  const anon = await handleModels(new Request("https://example.netlify.app/api/models"), { env: OR_ENV, store, fetchImpl });
  assert.equal(anon.status, 401);
  const small = await (await authed("/api/models", undefined, { store, fetchImpl })).json();
  assert.deepEqual(small.providers, { anthropic: true, openrouter: true });
  assert.equal(small.anthropic.length, 3);
  assert.equal(small.openrouter, undefined);
  const full = await (await authed("/api/models?provider=openrouter", undefined, { store, fetchImpl })).json();
  assert.equal(full.openrouter.length, 2);
  assert.ok(store.data.has(LIST_KEY));
  const none = await (await authed("/api/models?provider=openrouter", undefined, { store, fetchImpl, env: ENV })).json();
  assert.deepEqual(none.openrouter, []);
});
