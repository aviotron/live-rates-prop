// Runs index.html in jsdom with the real Leaflet and fake search/rates servers.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { JSDOM } from "jsdom";

const require = createRequire(import.meta.url);
const sleep = ms => new Promise(r => setTimeout(r, ms));

function loadPage(server) {
  const leaflet = readFileSync(require.resolve("leaflet/dist/leaflet.js"), "utf8");
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8")
    .replace(/<script src="https:\/\/cdn\.tailwindcss\.com"><\/script>/, "")
    .replace(/<script src="https:\/\/unpkg\.com\/leaflet[^>]*><\/script>/, () => "<script>" + leaflet.replace(/<\/script>/g, "<\\/script>") + "</script>");
  const calls = [];
  const dom = new JSDOM(html, {
    runScripts: "dangerously", pretendToBeVisual: true, url: "https://example.netlify.app/",
    beforeParse(w) {
      w.fetch = async (url, opts = {}) => { calls.push({ url: String(url), at: Date.now(), method: opts.method || "GET" }); return server(String(url), opts); };
      w.navigator.geolocation = { getCurrentPosition() {} };
      Object.defineProperty(w.HTMLElement.prototype, "clientWidth", { get() { return 1000; } });
      Object.defineProperty(w.HTMLElement.prototype, "clientHeight", { get() { return 800; } });
      w.HTMLElement.prototype.getBoundingClientRect = () => ({ left: 0, top: 0, right: 1000, bottom: 800, width: 1000, height: 800, x: 0, y: 0 });
      w.console.error = () => {};
    },
  });
  const w = dom.window, $ = id => w.document.getElementById(id);
  return {
    w, $, calls,
    type(v) { $("search-input").value = v; $("search-input").dispatchEvent(new w.Event("input", { bubbles: true })); },
    rows: () => [...$("search-results").querySelectorAll("button")].map(b => b.textContent.replace(/\s+/g, " ").trim()),
    close: () => w.close(),
  };
}

const ok = body => ({ ok: true, status: 200, json: async () => body });
const PHOTON = [
  { geometry: { coordinates: [78.0, 27.18] }, properties: { name: "Achal Ganj", city: "Agra", state: "Uttar Pradesh", countrycode: "IN" } },
  { geometry: { coordinates: [77.2167, 28.6814] }, properties: { name: "Civil Lines", city: "Delhi", state: "Delhi", countrycode: "IN" } },
  { geometry: { coordinates: [78.081, 27.903] }, properties: { name: "Civil Lines", city: "Aligarh", state: "Uttar Pradesh", countrycode: "IN" } },
  { geometry: { coordinates: [78.0885, 27.8965] }, properties: { name: "Achal Taal", city: "Aligarh", state: "Uttar Pradesh", countrycode: "IN" } },
  { geometry: { coordinates: [78.1, 27.92] }, properties: { name: "Achal Road", city: "Aligarh", state: "Uttar Pradesh", countrycode: "IN" } },
  { geometry: { coordinates: [-0.12, 51.5] }, properties: { name: "Civil Lines Pub", city: "London", countrycode: "GB" } },
];
function makeServer(state) {
  return async (u) => {
    if (u.startsWith("/api/rates")) return { ok: false, status: 404, json: async () => ({}) };
    if (u.includes("photon.komoot.io")) {
      if (state.photon === "down") return { ok: false, status: 503, json: async () => ({}) };
      if (state.photon === "empty") return ok({ features: [] });
      const q = decodeURIComponent(u.match(/[?&]q=([^&]*)/)[1]).toLowerCase();
      await sleep(q.startsWith("achal") ? 30 : 250); // "Civil" answers slower than "Achal"
      return ok({ features: PHOTON.filter(f => f.properties.name.toLowerCase().split(" ").some(wd => q.split(" ").some(t => wd.startsWith(t)))) });
    }
    if (u.includes("nominatim.openstreetmap.org/search")) {
      if (state.nominatim === "down") return { ok: false, status: 429, json: async () => ({}) };
      if (u.includes("bounded=1")) return ok([]);
      return ok([{ lat: "27.95", lon: "78.10", name: "Harduaganj Road", display_name: "Harduaganj Road, Aligarh, Uttar Pradesh, India" }]);
    }
    return { ok: false, status: 500, json: async () => ({}) };
  };
}

test("page search: rate areas at once, Photon near the map, races, fallbacks, Enter", { timeout: 30000 }, async () => {
  const state = { photon: "ok", nominatim: "ok" };
  const p = loadPage(makeServer(state));
  try {
    await sleep(600);

    // Partial words match the rate area at once, before any server answers.
    p.type("civil line"); await sleep(370);
    assert.deepEqual(p.rows().map(r => r.split("₹")[0]), ["Civil Lines, Aligarh"]);
    await sleep(500);
    const rows = p.rows();
    assert.equal(rows.length, 2, "the Aligarh Photon hit repeats the rate area and is dropped; London is not in India");
    assert.match(rows[1], /Delhi/);
    const photonUrl = p.calls.filter(c => c.url.includes("photon")).pop().url;
    assert.match(photonUrl, /lat=27\.\d+&lon=78\.\d+/);
    assert.match(photonUrl, /bbox=68\.0,6\.5,97\.5,35\.7/);

    // A slow answer for an older query must not replace a newer one.
    p.type("Civil"); await sleep(360); p.type("Achal"); await sleep(700);
    // Nearby places come before far ones even when Photon ranks them lower (Agra was first).
    assert.deepEqual(p.rows().map(r => r.replace(/,.*/, "")), ["Achal TaalAchal Taal", "Achal RoadAchal Road", "Achal GanjAchal Ganj"]);

    // Photon finds nothing: Nominatim in India, around the view first, a second apart.
    state.photon = "empty"; p.calls.length = 0;
    p.type("Harduaganj"); await sleep(1800);
    assert.deepEqual(p.rows(), ["Harduaganj RoadHarduaganj Road, Aligarh, Uttar Pradesh, India"]);
    const nom = p.calls.filter(c => c.url.includes("nominatim"));
    assert.equal(nom.length, 2);
    assert.match(nom[0].url, /bounded=1/);
    assert.match(nom[1].url, /bounded=0/);
    assert.ok(nom.every(c => c.url.includes("countrycodes=in")));
    assert.ok(nom[1].at - nom[0].at >= 1000, "Nominatim is called at most once a second");

    // Everything down: rate areas still show; otherwise a clear message.
    state.photon = "down"; state.nominatim = "down";
    p.type("swarna"); await sleep(400);
    assert.match(p.rows()[0], /^Swarna Jayanti Nagar, Aligarh/);
    p.type("zzzz nowhere"); await sleep(2800);
    assert.match(p.$("search-results").textContent, /Search isn't working right now/);

    // Enter picks the first row.
    state.photon = "ok"; state.nominatim = "ok";
    p.type("sirsyed"); await sleep(400);
    p.$("search-input").dispatchEvent(new p.w.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await sleep(100);
    assert.equal(p.$("info-title").textContent, "Sir Syed Nagar, Aligarh");
    assert.equal(p.$("search-results").classList.contains("hidden"), true);

    // A pick while a search is still running keeps the list closed.
    p.type("civil"); await sleep(370);
    p.$("search-results").querySelector("button").click();
    await sleep(700);
    assert.equal(p.$("search-results").classList.contains("hidden"), true);

    // Coordinates still work.
    p.type("27.9, 78.08"); await sleep(400);
    assert.match(p.rows()[0], /Go to coordinates/);
  } finally { p.close(); }
});

test("pinned spot: a neighbour's rate is labelled as such, and the spot can be looked up", { timeout: 30000 }, async () => {
  const PIN = { lat: 28.70684, lng: 77.126 };
  const S14 = { name: "Sector 14 Rohini", lat: 28.7195, lng: 77.1335, minRate: 165600, maxRate: 166500, kind: "estimate", thin: false, confidence: "low", sources: ["https://www.99acres.com/a"], circleRate: null, circleNote: "" };
  const S8 = { name: "Sector 8, Rohini", lat: 28.7075, lng: 77.1262, minRate: 280000, maxRate: 350000, kind: "plots", thin: false, confidence: "medium", listedAt: "2026-12", sources: ["https://www.99acres.com/b"], circleRate: { minPerGaj: 100000, maxPerGaj: 120000, unit: "gaj", original: { min: 100000, max: 120000, unit: "sqyd" }, effective: "2023", source: "https://dm-north.delhi.gov.in/circle-rates", official: true }, circleNote: "" };
  const ready = areas => ({ status: "ready", version: 2, requestedModel: "claude-opus-5-5", fetchedAt: Date.now(), live: true, remaining: 5, spots: [], areas });
  let looked = false, postBody = null;
  const server = async (u, opts = {}) => {
    if (u.startsWith("/api/rates")) {
      if (opts.method === "POST") { postBody = JSON.parse(opts.body); looked = true; return ok(ready([S8, S14])); }
      return ok(looked ? ready([S8, S14]) : ready([S14]));
    }
    if (u.includes("photon.komoot.io")) return ok({ features: [{ geometry: { coordinates: [PIN.lng, PIN.lat] }, properties: { name: "Rohini", district: "Sector 8", city: "Delhi", state: "Delhi", countrycode: "IN" } }] });
    return { ok: false, status: 500, json: async () => ({}) };
  };
  const p = loadPage(server);
  try {
    await sleep(600);
    p.type("Rohini"); await sleep(800);
    // Rows: the saved "Sector 14 Rohini" rate area, then the place "Rohini" (Sector 8).
    const rows = [...p.$("search-results").querySelectorAll("button")];
    assert.match(rows[0].textContent, /Sector 14 Rohini/);
    rows.find(b => b.textContent.trim().startsWith("Rohini")).click();
    await sleep(1500);
    assert.equal(p.$("info-title").textContent, "Rohini");
    assert.match(p.$("rate-label").textContent, /^Neighbour · Sector 14 Rohini, 1\.\d km$/);
    assert.equal(p.$("rate-range-text").textContent, "₹1.66–1.67 L");
    // The explanation sits behind the (i) button.
    p.$("rate-details-box").querySelector(".info-i").click();
    assert.match(p.$("info-pop").textContent, /No rate has been found for this exact spot yet/);
    assert.match(p.$("info-pop").textContent, /not a land rate/);
    assert.equal(p.$("sheet-details").classList.contains("hidden"), true, "details start collapsed");
    assert.equal(p.$("plot-cost-row").classList.contains("hidden"), false, "the 100 gaj value shows, labelled as the neighbour's");
    assert.equal(p.$("plot-est-label").textContent, "at Sector 14 Rohini's rate");
    assert.equal(p.$("plot-gaj-input").value, "100");
    assert.equal(p.$("plot-est-cost").textContent, "₹1.66 Cr");
    assert.equal(p.$("plot-circle-line").classList.contains("hidden"), true, "no circle value without a circle rate");
    const btn = p.$("info-get-rates-btn");
    assert.equal(btn.classList.contains("hidden"), false);
    assert.equal(btn.textContent, "Rates for this spot");
    btn.click();
    await sleep(300);
    assert.equal(postBody.spot.lat, PIN.lat);
    assert.equal(postBody.spot.lng, PIN.lng);
    assert.equal(p.$("rate-label").textContent, "Sector 8, Rohini · plots · medium confidence");
    assert.equal(p.$("rate-range-text").textContent, "₹2.8–3.5 L");
    assert.equal(p.$("plot-cost-row").classList.contains("hidden"), false);
    assert.equal(p.$("plot-est-label").textContent, "");
    assert.equal(p.$("plot-est-cost").textContent, "₹3.15 Cr");
    assert.equal(p.$("plot-circle-line").classList.contains("hidden"), false);
    assert.equal(p.$("plot-circle-cost").textContent, "₹1.10 Cr for 100 gaj");
    p.$("sheet-toggle").click();
    assert.equal(p.$("sheet-details").classList.contains("hidden"), false);
    assert.equal(p.$("circle-rate-text").textContent, "₹1–1.2 L (2023)");
    p.$("plot-gaj-input").value = "200"; p.$("plot-gaj-input").dispatchEvent(new p.w.Event("input"));
    assert.equal(p.$("plot-est-cost").textContent, "₹6.30 Cr");
    assert.equal(p.$("plot-circle-cost").textContent, "₹2.20 Cr for 200 gaj");
    assert.equal(p.$("info-get-rates-btn").classList.contains("hidden"), true);
  } finally { p.close(); }
});

test("model picker: OpenRouter appears when its key is set; browse, search, pick, remembered, used for lookups", { timeout: 30000 }, async () => {
  const OR = [
    { id: "google/gemini-2.5-pro", name: "Google: Gemini 2.5 Pro", in: 1.25, out: 10, context: 1048576, tools: true, created: 3 },
    { id: "meta-llama/llama-3.3-70b-instruct:free", name: "Llama 3.3 70B (free)", in: 0, out: 0, context: 131072, tools: false, created: 2 },
    { id: "openai/gpt-5", name: "OpenAI: GPT-5", in: 1.25, out: 10, context: 400000, tools: true, created: 4 },
  ];
  let postBody = null;
  const server = async (u, opts = {}) => {
    if (u.startsWith("/api/models")) return ok({ providers: { anthropic: true, openrouter: true }, openrouter: OR });
    if (u.startsWith("/api/rates")) {
      if (opts.method === "POST") { postBody = JSON.parse(opts.body); return ok({ status: "pending", live: true, providers: { anthropic: true, openrouter: true }, remaining: 4 }); }
      return ok({ status: "none", live: true, providers: { anthropic: true, openrouter: true }, remaining: 5 });
    }
    return { ok: false, status: 500, json: async () => ({}) };
  };
  const p = loadPage(server);
  try {
    await sleep(900);
    const sel = p.$("model-select"), group = p.$("or-group");
    assert.equal(group.hidden, false, "OpenRouter shows once the server says it has a key");
    sel.value = "__or_browse"; sel.dispatchEvent(new p.w.Event("change", { bubbles: true }));
    await sleep(200);
    assert.equal(p.$("or-picker").classList.contains("hidden"), false);
    assert.equal(sel.value, "claude-opus-5-5", "the menu goes back to the current model while browsing");
    const names = () => [...p.$("or-list").querySelectorAll("button")].map(b => b.textContent);
    assert.match(names()[0], /GPT-5/, "newest first");
    p.$("or-sort").value = "cheap"; p.$("or-sort").dispatchEvent(new p.w.Event("change"));
    assert.match(names()[0], /Llama.*free\s*\/\s*free/);
    p.$("or-tools").checked = true; p.$("or-tools").dispatchEvent(new p.w.Event("change"));
    assert.equal(names().length, 2);
    p.$("or-search").value = "gemini"; p.$("or-search").dispatchEvent(new p.w.Event("input"));
    assert.equal(names().length, 1);
    assert.match(names()[0], /\$1\.25 \/ \$10/);
    p.$("or-list").querySelector("button").click();
    await sleep(50);
    assert.equal(p.$("or-picker").classList.contains("hidden"), true);
    assert.equal(sel.value, "openrouter:google/gemini-2.5-pro");
    assert.equal(sel.selectedOptions[0].textContent, "Google: Gemini 2.5 Pro");
    assert.equal(p.w.localStorage.getItem("rates-model"), "openrouter:google/gemini-2.5-pro");
    assert.match(p.w.localStorage.getItem("rates-or-recent"), /gemini-2\.5-pro/);
    // A lookup now sends the OpenRouter model.
    const btn = p.$("get-rates-btn");
    assert.equal(btn.classList.contains("hidden"), false);
    btn.click(); await sleep(100);
    assert.equal(postBody.model, "openrouter:google/gemini-2.5-pro");
  } finally { p.close(); }
});

test("search: a place named exactly what you typed beats a similar name near the map", { timeout: 20000 }, async () => {
  const server = async (u) => {
    if (u.startsWith("/api/rates")) return { ok: false, status: 404, json: async () => ({}) };
    if (u.includes("photon.komoot.io")) return ok({ features: [
      { geometry: { coordinates: [78.09, 27.9] }, properties: { name: "Rishi Kesh Medical Store", city: "Aligarh", countrycode: "IN" } },
      { geometry: { coordinates: [78.2676, 30.0869] }, properties: { name: "Rishikesh", state: "Uttarakhand", countrycode: "IN" } },
    ] });
    return { ok: false, status: 500, json: async () => ({}) };
  };
  const p = loadPage(server);
  try {
    await sleep(600);
    p.type("Rishikesh"); await sleep(700);
    assert.match(p.rows()[0], /^RishikeshRishikesh, Uttarakhand/);
    p.$("search-input").dispatchEvent(new p.w.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await sleep(100);
    assert.equal(p.$("info-title").textContent, "Rishikesh");
    assert.equal(p.$("info-address").textContent, "Uttarakhand", "the address line doesn't repeat the name");
  } finally { p.close(); }
});
