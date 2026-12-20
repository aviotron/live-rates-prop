// Password session helpers. Runs in both Netlify Edge Functions (Deno) and
// Netlify Functions (Node 18+): only Web Crypto and TextEncoder are used.

export const SESSION_COOKIE = "lrp_session";
export const SESSION_DAYS = 30;
// Default URL of the background function (a custom path isn't used for it).
export const WORKER_PATH = "/.netlify/functions/rates-worker";

const enc = new TextEncoder();

function toB64Url(bytes) {
  let s = "";
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Constant-time string compare (length leak only). */
export function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const x = enc.encode(a), y = enc.encode(b);
  let diff = x.length ^ y.length;
  const n = Math.max(x.length, y.length);
  for (let i = 0; i < n; i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

/**
 * HMAC key for signing cookies and worker tokens. Uses SESSION_SECRET when set,
 * otherwise derives one from APP_PASSWORD (so changing the password logs everyone out).
 * Returns null when no password is configured.
 */
export async function getSigningKey(env) {
  const material = env.SESSION_SECRET
    ? "secret:" + env.SESSION_SECRET
    : env.APP_PASSWORD ? "password:" + env.APP_PASSWORD : null;
  if (!material) return null;
  const digest = await crypto.subtle.digest("SHA-256", enc.encode("live-rates-prop/v1/" + material));
  return crypto.subtle.importKey("raw", digest, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
}

export async function sign(key, message) {
  return toB64Url(await crypto.subtle.sign("HMAC", key, enc.encode(message)));
}

/** Compare the typed password with the configured one without a timing side channel. */
export async function passwordMatches(key, typed, actual) {
  if (typeof typed !== "string" || !actual) return false;
  const [a, b] = await Promise.all([sign(key, "pw:" + typed), sign(key, "pw:" + actual)]);
  return safeEqual(a, b);
}

export async function createSessionValue(key, nowMs = Date.now()) {
  const exp = Math.floor(nowMs / 1000) + SESSION_DAYS * 86400;
  return `${exp}.${await sign(key, "session:" + exp)}`;
}

export async function verifySessionValue(key, value, nowMs = Date.now()) {
  if (!key || typeof value !== "string") return false;
  const m = value.match(/^(\d{1,12})\.([A-Za-z0-9_-]{20,})$/);
  if (!m) return false;
  if (Number(m[1]) * 1000 < nowMs) return false;
  return safeEqual(m[2], await sign(key, "session:" + m[1]));
}

export function readCookie(header, name) {
  if (!header) return null;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

export function sessionCookieHeader(value, maxAgeSeconds) {
  return `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeSeconds}`;
}

/** True when the request carries a valid session cookie. */
export async function isAuthenticated(request, env) {
  const key = await getSigningKey(env);
  return verifySessionValue(key, readCookie(request.headers.get("cookie"), SESSION_COOKIE));
}

/** Token the rates function hands to the background worker for one grid cell and model. */
export async function workerToken(key, cell, model) {
  return sign(key, `worker:${cell}:${model}`);
}

// Default URL of the report background function.
export const REPORT_WORKER_PATH = "/.netlify/functions/report-worker";

/** Token the report function hands to its background worker for one report cell and model. */
export async function reportToken(key, cell, model) {
  return sign(key, `report:${cell}:${model}`);
}

/** A short, stable id for the browser's session (for rate limits), without storing the cookie itself. */
export async function sessionId(request, env) {
  const key = await getSigningKey(env);
  const value = readCookie(request.headers.get("cookie"), SESSION_COOKIE);
  if (!key || !value) return null;
  return (await sign(key, "sid:" + value)).slice(0, 22);
}
