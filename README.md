# Plot rates map

A Leaflet map of residential plot **asking prices per gaj** (1 gaj = 9 sq ft). It starts with 16 Aligarh areas taken from December 2026 listings, and on Netlify it looks up current listings for wherever you move the map.

Figures are sellers' asking prices from listing sites, not deal prices. Deals usually close lower.

## How it works on Netlify

- **Password:** `netlify/edge-functions/auth.js` runs before every page and API call. Without a valid session cookie you get a small sign-in page. The password is checked on the server against the `APP_PASSWORD` environment variable, and the cookie is signed (HMAC-SHA256), httpOnly, and lasts 30 days. Changing `APP_PASSWORD` signs everyone out.
- **Live rates:** when you stop moving the map (zoom 12 or closer), the page asks `/api/rates` for the grid cell of about 2.8 km around the centre. If that cell isn't cached, `netlify/functions/rates.mjs` starts the background function `rates-worker`, which asks Claude (with web search) for plot asking prices nearby. The page checks back every few seconds and adds the new pills when the answer is ready, usually within a minute or two.
- **Checks on the answer:** the worker keeps only areas within about 6 km of the cell, with prices between ₹500 and ₹20 lakh per gaj, and only when their source URL actually came back from the web search. Sources show as links in the info card. Live pills have a small white dot.
- **Cache and spend limit:** results are stored in Netlify Blobs for 14 days per cell, so a cell costs one lookup per fortnight however often it's opened. `DAILY_LOOKUP_LIMIT` (default 20) caps new lookups per day (India time). A failed lookup is retried for that cell only after 30 minutes.
- **Keys stay on the server:** the API key is only read inside the worker function and never reaches the page.

On GitHub Pages (or any static host) the same `index.html` still works with the saved Aligarh rates; live lookups switch off by themselves because `/api/rates` isn't there.

## Setting it up on Netlify

1. In Netlify, choose **Add new project → Import an existing project → GitHub** and pick this repo. The build settings come from `netlify.toml`, so leave them as they are.
2. Before or after the first deploy, open **Project configuration → Environment variables** and add:

   | Variable | Needed | What it does |
   |---|---|---|
   | `APP_PASSWORD` | Yes | The password for the sign-in page. Use a long one. Until it's set, the site shows a "locked" message. |
   | `ANTHROPIC_API_KEY` | For live rates | Claude API key from the Claude Console. Without it the map works with the saved rates only. |
   | `DAILY_LOOKUP_LIMIT` | No | New lookups allowed per day. Default 20. |
   | `SESSION_SECRET` | No | Signs the cookie instead of a key derived from the password. Set any long random string if you want to change it separately. |
   | `ANTHROPIC_MODEL` | No | Default `claude-opus-5-5`. |
   | `ANTHROPIC_EFFORT` | No | `low`, `medium` (default) or `high`. Lower is cheaper and faster. |

   Make sure each variable's scope includes **Functions**, because the sign-in check and the lookups read them at run time.
3. Trigger a new deploy (**Deploys → Trigger deploy**) so the variables take effect, then open the site's netlify.app link and sign in.

Each new lookup is one Claude request that can run up to 6 web searches. Web searches are billed per search on top of tokens, so keep an eye on usage in the Claude Console for the first few days and lower `DAILY_LOOKUP_LIMIT` if needed.

### Making the repo private

Netlify can deploy from a private repo on its free plan, and no secrets live in the code, so this is safe either way. On a free GitHub plan, GitHub Pages doesn't serve private repos, so the `github.io` link stops working once the repo is private. The Netlify link replaces it.

## Files

- `index.html` — the map page (copied to `dist/` at build time).
- `netlify/edge-functions/auth.js` → `netlify/lib/gate.mjs`, `netlify/lib/auth.mjs` — sign-in and session cookie.
- `netlify/functions/rates.mjs` — `GET /api/rates?lat=&lng=`: cache, daily limit, starts the worker.
- `netlify/functions/rates-worker.mjs` — background lookup, validation, saves to Blobs.
- `netlify/lib/llm-anthropic.mjs` — the Claude call. To try another provider, add a module with the same `research()` function and select it with `LLM_PROVIDER` in `getProvider()`.
- `netlify/lib/rates-core.mjs` — grid cells, prompt, parsing and the checks above.

## Running locally

```sh
npm install
npm test                    # unit tests with a mocked LLM, no key needed
npx netlify-cli dev         # reads a local .env with APP_PASSWORD and ANTHROPIC_API_KEY
```
