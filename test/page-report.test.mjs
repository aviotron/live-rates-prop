// Runs index.html in jsdom with the real Leaflet and a fake server: the Report view and
// the deal price form.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { JSDOM } from "jsdom";

const require = createRequire(import.meta.url);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });

const AREA = { name: "Civil Lines", lat: 27.9025, lng: 78.0815, minRate: 50000, maxRate: 70000, kind: "plots", confidence: "high", sources: ["https://www.99acres.com/x"], circleRate: null, circleNote: "Not found." };
const REPORT = {
  version: 1, locality: "Civil Lines", summary: "Established area near AMU with high plot prices.",
  landRate: { minRate: 50000, maxRate: 70000, listings: 6, listedAt: "2026-11", note: "Plots near AMU", sources: ["https://www.99acres.com/x"], thin: false },
  circleRate: { minPerGaj: 43479, maxPerGaj: 50168, effective: "2025-08-01", year: 2025, locality: "Civil Lines", source: "https://aligarh.nic.in/c.pdf", official: true, original: { min: 52000, max: 60000, unit: "sqm" } },
  circleNote: "",
  trend: [{ text: "Rates rose about 10% in a year.", source: "https://www.99acres.com/x" }],
  infrastructure: [{ name: "Ganga Expressway link", kind: "expressway", status: "under construction", expected: "2027", text: "A link road is being built.", source: "https://timesofindia.indiatimes.com/y" }],
  flood: [], essentials: [], legal: [], news: [],
  pros: [{ text: "Near AMU and hospitals.", source: "https://www.99acres.com/x" }],
  cons: [{ text: "Old drains.", source: "https://www.amarujala.com/z" }],
  verify: [{ text: "Ask about the drain work.", source: null }],
  dropped: 2, spot: { lat: 27.9025, lng: 78.0815 },
};
const OSM = { radiusKm: 1.5, source: "https://www.openstreetmap.org/#map=15/27.9025/78.0815", groups: { schools: { count: 4, nearest: [{ name: "St Fidelis", km: 0.3 }] }, hospitals: { count: 1, nearest: [] }, markets: { count: 0, nearest: [] }, transit: { count: 0, nearest: [] } } };
const DEAL = { id: "d1", lat: 27.903, lng: 78.082, price: 3000000, gaj: 100, perGaj: 30000, kind: "plot", month: 9, year: 2026, note: "<img src=x onerror=alert(1)>corner", flags: [] };

function loadPage(server) {
  const leaflet = readFileSync(require.resolve("leaflet/dist/leaflet.js"), "utf8");
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8")
    .replace(/<script src="https:\/\/cdn\.tailwindcss\.com"><\/script>/, "")
    .replace(/<script src="https:\/\/unpkg\.com\/leaflet[^>]*><\/script>/, () => "<script>" + leaflet.replace(/<\/script>/g, "<\\/script>") + "</script>");
  const calls = [], copied = [];
  const dom = new JSDOM(html, {
    runScripts: "dangerously", pretendToBeVisual: true, url: "https://example.netlify.app/",
    beforeParse(w) {
      w.fetch = async (url, opts = {}) => { const c = { url: String(url), method: opts.method || "GET", body: opts.body ? JSON.parse(opts.body) : null }; calls.push(c); return server(c); };
      w.navigator.geolocation = { getCurrentPosition() {} };
      Object.defineProperty(w.navigator, "clipboard", { value: { writeText: async t => { copied.push(t); } } });
      Object.defineProperty(w.HTMLElement.prototype, "clientWidth", { get() { return 1000; } });
      Object.defineProperty(w.HTMLElement.prototype, "clientHeight", { get() { return 800; } });
      w.HTMLElement.prototype.getBoundingClientRect = () => ({ left: 0, top: 0, right: 1000, bottom: 800, width: 1000, height: 800, x: 0, y: 0 });
      w.console.error = () => {};
    },
  });
  const w = dom.window, $ = id => w.document.getElementById(id);
  const visible = id => !$(id).classList.contains("hidden");
  const click = el => el.dispatchEvent(new w.MouseEvent("click", { bubbles: true, cancelable: true }));
  return { w, $, calls, copied, visible, click, close: () => w.close() };
}

test("page: Report view and deal price form", { timeout: 40000 }, async () => {
  const state = { report: "none", deals: [DEAL] };
  const p = loadPage(async ({ url, method, body }) => {
    if (url.startsWith("/api/rates")) return json({ status: "ready", version: 2, live: true, providers: { anthropic: true, openrouter: false }, remaining: null, requestedModel: "claude-opus-5-5", areas: [AREA], spots: [] });
    if (url.startsWith("/api/deals")) {
      if (method === "POST") {
        const d = { id: "d2", lat: body.lat, lng: body.lng, price: body.price, gaj: body.gaj, perGaj: Math.round(body.price / body.gaj), kind: body.kind, month: body.month, year: body.year, note: body.note, flags: ["far_from_asking"] };
        return json({ status: "saved", deal: d }, 201);
      }
      return json({ status: "ok", deals: state.deals });
    }
    if (url.startsWith("/api/report")) {
      const deals = { count: 1, medianPerGaj: 30000, medianCount: 1, flagged: 0, km: 1 };
      if (method === "POST") { state.report = "pending"; return json({ status: "pending", deals }, 202); }
      if (state.report === "pending") { state.report = "ready"; return json({ status: "pending", deals }, 202); }
      if (state.report === "ready") return json({ status: "ready", report: REPORT, osm: OSM, model: "claude-opus-5-5", modelName: "Opus 5.5", fetchedAt: Date.UTC(2026, 11, 20), deals });
      return json({ status: "none", deals });
    }
    return json({}, 500);
  });
  try {
    await sleep(900);
    // A reported deal shows as its own marker style.
    const dealMarkers = () => p.w.document.querySelectorAll(".deal-marker");
    assert.equal(dealMarkers().length, 1);
    assert.match(dealMarkers()[0].textContent, /₹30k/);

    // Its popup escapes the note.
    p.click(dealMarkers()[0].parentElement);
    await sleep(50);
    const popup = p.w.document.querySelector(".leaflet-popup-content");
    assert.ok(popup, "popup opens");
    assert.doesNotMatch(popup.innerHTML, /<img/);
    assert.match(popup.textContent, /User-reported, not verified/);

    // Open the Civil Lines card: Report and ₹+ show, with the deals line.
    const pill = [...p.w.document.querySelectorAll(".rate-pill-marker")].find(e => e.textContent.includes("60k"));
    p.click(pill.parentElement);
    await sleep(300);
    assert.ok(p.visible("info-card"));
    assert.ok(p.visible("open-report-btn"));
    assert.ok(p.visible("add-deal-btn"));
    assert.ok(p.visible("deal-summary"));
    assert.equal(p.$("deal-summary-text").textContent, "1 reported deal · median ₹30k/gaj");

    // Report: nothing saved, so it offers to make one; the GET spends nothing.
    p.click(p.$("open-report-btn"));
    await sleep(100);
    assert.ok(p.visible("report-view"));
    assert.equal(p.calls.filter(c => c.url.startsWith("/api/report") && c.method === "POST").length, 0);
    const makeBtn = [...p.$("report-body").querySelectorAll("button")].find(b => /Make report with Opus 5\.5/.test(b.textContent));
    assert.ok(makeBtn, "offers to make the report with the picked model");
    p.click(makeBtn);
    await sleep(100);
    const post = p.calls.find(c => c.url === "/api/report" && c.method === "POST");
    assert.deepEqual(post.body, { lat: 27.9025, lng: 78.0815, model: "claude-opus-5-5" });
    assert.match(p.$("report-body").textContent, /Researching this spot/);

    // Polls (cache reads) until ready, then renders the sections.
    await sleep(17000);
    const text = p.$("report-body").textContent;
    assert.match(text, /Research, not advice/);
    assert.match(text, /Asking ₹50k–70k \/ gaj/);
    assert.match(text, /Circle rate ₹43k–50k \/ gaj \(2025\)/);
    assert.match(text, /1 reported deal · median ₹30k\/gaj/);
    assert.match(text, /Ganga Expressway link · under construction · 2027/);
    assert.match(text, /Schools and colleges: 4/);
    assert.match(text, /St Fidelis \(300 m\)/);
    assert.match(text, /Before you pay a token/);
    assert.match(text, /bhulekh/);
    assert.match(text, /Nothing with a source was found for: flooding and waterlogging, land records and legal, recent news/);
    assert.match(text, /2 lines were left out/);
    const links = [...p.$("report-body").querySelectorAll("a")].map(a => a.href);
    assert.ok(links.includes("https://aligarh.nic.in/c.pdf"));
    assert.ok(p.visible("report-share") && p.visible("report-print"));

    // Share falls back to copying plain text.
    p.click(p.$("report-share"));
    await sleep(50);
    assert.match(p.copied[0], /Should I buy here\? Civil Lines/);
    assert.match(p.copied[0], /Ganga Expressway link: A link road is being built\. \(https:\/\/timesofindia/);

    p.click(p.$("report-close"));
    assert.ok(!p.visible("report-view"));

    // Deal form: fills the size from the sheet, posts, adds a flagged marker.
    p.click(p.$("add-deal-btn"));
    assert.ok(p.visible("deal-modal"));
    assert.equal(p.$("deal-gaj").value, "100");
    p.$("deal-price").value = "900000";
    p.$("deal-price").dispatchEvent(new p.w.Event("input"));
    assert.match(p.$("deal-calc").textContent, /₹9,000 \/ gaj/);
    p.$("deal-note").value = "near the park";
    p.$("deal-form").dispatchEvent(new p.w.Event("submit", { cancelable: true }));
    await sleep(100);
    const dpost = p.calls.find(c => c.url === "/api/deals" && c.method === "POST");
    assert.equal(dpost.body.price, 900000);
    assert.equal(dpost.body.gaj, 100);
    assert.equal(dpost.body.kind, "plot");
    assert.equal(dpost.body.note, "near the park");
    assert.ok(dpost.body.month >= 1 && dpost.body.year >= 2026);
    assert.ok(!p.visible("deal-modal"));
    assert.equal(dealMarkers().length, 2);
    assert.ok(dealMarkers()[1].classList.contains("flagged"));
    assert.equal(p.$("deal-summary-text").textContent, "2 reported deals · median ₹30k/gaj (1 plot)");
  } finally { p.close(); }
});

test("page: no Report or deal buttons where there is no server (github.io)", { timeout: 15000 }, async () => {
  const p = loadPage(async () => json({}, 404));
  try {
    await sleep(900);
    const pill = p.w.document.querySelector(".rate-pill-marker");
    p.click(pill.parentElement);
    await sleep(200);
    assert.ok(p.visible("info-card"));
    assert.ok(!p.visible("open-report-btn"));
    assert.ok(!p.visible("add-deal-btn"));
  } finally { p.close(); }
});
