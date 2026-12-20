// The password gate used by the edge function. Kept here so it can be tested in Node.
import {
  SESSION_COOKIE, SESSION_DAYS, WORKER_PATH, REPORT_WORKER_PATH, getSigningKey, passwordMatches,
  createSessionValue, verifySessionValue, readCookie, sessionCookieHeader,
} from "./auth.mjs";

const sleep = ms => new Promise(r => setTimeout(r, ms));

/**
 * Returns a Response to send, or undefined to let the request through.
 * env: { APP_PASSWORD, SESSION_SECRET }
 */
export async function gate(request, env, opts = {}) {
  const url = new URL(request.url);
  const failDelayMs = opts.failDelayMs ?? 800;

  // The background workers check their own per-request token.
  if (url.pathname === WORKER_PATH || url.pathname === REPORT_WORKER_PATH) return undefined;

  if (!env.APP_PASSWORD) {
    return new Response("This site is locked. Set the APP_PASSWORD environment variable in Netlify and redeploy.", {
      status: 503, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
    });
  }
  const key = await getSigningKey(env);

  if (url.pathname === "/logout") {
    return new Response(null, {
      status: 303,
      headers: { location: "/login", "set-cookie": sessionCookieHeader("", 0), "cache-control": "no-store" },
    });
  }

  if (url.pathname === "/login") {
    if (request.method === "POST") {
      let typed = "";
      try { typed = String((await request.formData()).get("password") ?? ""); } catch { /* bad body */ }
      if (await passwordMatches(key, typed, env.APP_PASSWORD)) {
        return new Response(null, {
          status: 303,
          headers: {
            location: "/",
            "set-cookie": sessionCookieHeader(await createSessionValue(key), SESSION_DAYS * 86400),
            "cache-control": "no-store",
          },
        });
      }
      if (failDelayMs) await sleep(failDelayMs); // slows down guessing
      return loginPage(true, 401);
    }
    if (await verifySessionValue(key, readCookie(request.headers.get("cookie"), SESSION_COOKIE))) {
      return new Response(null, { status: 303, headers: { location: "/" } });
    }
    return loginPage(false, 200);
  }

  if (await verifySessionValue(key, readCookie(request.headers.get("cookie"), SESSION_COOKIE))) {
    return undefined;
  }
  if (url.pathname.startsWith("/api/")) {
    return new Response(JSON.stringify({ status: "unauthorized" }), {
      status: 401, headers: { "content-type": "application/json", "cache-control": "no-store" },
    });
  }
  return new Response(null, { status: 303, headers: { location: "/login", "cache-control": "no-store" } });
}

function loginPage(failed, status) {
  const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign in · Plot Rates Map</title>
<meta name="robots" content="noindex">
<style>
*{box-sizing:border-box}body{margin:0;min-height:100dvh;display:flex;align-items:center;justify-content:center;background:#f1f5f9;font-family:Inter,system-ui,-apple-system,sans-serif;color:#0f172a}
form{width:min(340px,90vw);background:#fff;border:1px solid #e2e8f0;border-radius:16px;padding:24px;box-shadow:0 10px 30px rgba(15,23,42,.08)}
h1{font-size:17px;margin:0 0 4px}p{font-size:13px;color:#64748b;margin:0 0 16px}
input{width:100%;font-size:16px;padding:10px 12px;border:1px solid #cbd5e1;border-radius:10px;outline:none}
input:focus{border-color:#2563eb;box-shadow:0 0 0 3px rgba(37,99,235,.2)}
button{margin-top:12px;width:100%;font-size:15px;font-weight:600;padding:10px;border:0;border-radius:10px;background:#2563eb;color:#fff;cursor:pointer}
.err{color:#e11d48;font-size:13px;margin:10px 0 0}
</style></head><body>
<form method="POST" action="/login">
<h1>Plot Rates Map</h1><p>Enter the password to open the map.</p>
<input type="password" name="password" autocomplete="current-password" autofocus required aria-label="Password">
${failed ? '<div class="err">That password didn\u2019t match.</div>' : ""}
<button type="submit">Open map</button>
</form></body></html>`;
  return new Response(html, {
    status,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex" },
  });
}
