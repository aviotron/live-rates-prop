import test from "node:test";
import assert from "node:assert/strict";
import { gate } from "../netlify/lib/gate.mjs";
import { getSigningKey, createSessionValue, verifySessionValue, safeEqual, SESSION_COOKIE } from "../netlify/lib/auth.mjs";
import { ENV } from "./helpers.mjs";

const req = (path, init = {}) => new Request("https://example.netlify.app" + path, init);
const loginPost = pw => req("/login", { method: "POST", body: new URLSearchParams({ password: pw }), headers: { "content-type": "application/x-www-form-urlencoded" } });

test("safeEqual", () => {
  assert.equal(safeEqual("abc", "abc"), true);
  assert.equal(safeEqual("abc", "abd"), false);
  assert.equal(safeEqual("abc", "abcd"), false);
});

test("no password configured locks the site", async () => {
  const r = await gate(req("/"), {});
  assert.equal(r.status, 503);
});

test("pages redirect to login and APIs answer 401 without a cookie", async () => {
  const page = await gate(req("/"), ENV);
  assert.equal(page.status, 303);
  assert.equal(page.headers.get("location"), "/login");
  const api = await gate(req("/api/rates?lat=1&lng=2"), ENV);
  assert.equal(api.status, 401);
  const login = await gate(req("/login"), ENV);
  assert.equal(login.status, 200);
  assert.match(await login.text(), /type="password"/);
});

test("wrong password is refused, right one sets a working cookie", async () => {
  const bad = await gate(loginPost("nope"), ENV, { failDelayMs: 0 });
  assert.equal(bad.status, 401);
  assert.equal(bad.headers.get("set-cookie"), null);

  const ok = await gate(loginPost(ENV.APP_PASSWORD), ENV);
  assert.equal(ok.status, 303);
  const cookie = ok.headers.get("set-cookie");
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /Secure/);
  assert.match(cookie, /SameSite=Lax/);
  const value = cookie.split(";")[0];
  const through = await gate(req("/", { headers: { cookie: value } }), ENV);
  assert.equal(through, undefined);
  const api = await gate(req("/api/rates", { headers: { cookie: value } }), ENV);
  assert.equal(api, undefined);
});

test("tampered, expired or other-password cookies fail", async () => {
  const key = await getSigningKey(ENV);
  const v = await createSessionValue(key);
  assert.equal(await verifySessionValue(key, v), true);
  const [exp, sig] = v.split(".");
  assert.equal(await verifySessionValue(key, `${Number(exp) + 999}.${sig}`), false);
  assert.equal(await verifySessionValue(key, v, Date.now() + 31 * 86400e3), false);
  const otherKey = await getSigningKey({ APP_PASSWORD: "different" });
  assert.equal(await verifySessionValue(otherKey, v), false);
  const r = await gate(req("/", { headers: { cookie: `${SESSION_COOKIE}=${exp}.${sig}x` } }), ENV);
  assert.equal(r.status, 303);
});

test("SESSION_SECRET is used when set", async () => {
  const a = await getSigningKey({ APP_PASSWORD: "p", SESSION_SECRET: "s1" });
  const b = await getSigningKey({ APP_PASSWORD: "p", SESSION_SECRET: "s2" });
  const v = await createSessionValue(a);
  assert.equal(await verifySessionValue(b, v), false);
});

test("worker path passes the gate (it checks its own token)", async () => {
  assert.equal(await gate(req("/.netlify/functions/rates-worker", { method: "POST" }), ENV), undefined);
  assert.equal(await gate(req("/.netlify/functions/report-worker", { method: "POST" }), ENV), undefined);
  assert.notEqual(await gate(req("/api/report?lat=1&lng=1"), ENV), undefined, "the report API still needs a session");
  assert.notEqual(await gate(req("/api/deals?lat=1&lng=1"), ENV), undefined, "the deals API still needs a session");
});

test("logout clears the cookie", async () => {
  const r = await gate(req("/logout"), ENV);
  assert.match(r.headers.get("set-cookie"), /Max-Age=0/);
});
