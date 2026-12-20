# Plot rates map

A Leaflet map of residential plot **asking prices per gaj** (1 gaj = 9 sq ft). It starts with 16 Aligarh areas taken from December 2026 listings, and on Netlify it can look up current listings for any area you ask for.

Figures are sellers' asking prices from listing sites, not deal prices. Deals usually close lower.

## How it works on Netlify

- **Password:** `netlify/edge-functions/auth.js` runs before every page and API call. Without a valid session cookie you get a small sign-in page. The password is checked on the server against the `APP_PASSWORD` environment variable, and the cookie is signed (HMAC-SHA256), httpOnly, and lasts 30 days. Changing `APP_PASSWORD` signs everyone out.
- **Live rates, on demand:** moving the map only reads rates already saved for the grid cell of about 2.8 km around the centre (`GET /api/rates`), which costs no tokens. A new lookup starts only when you press **Get rates for this area** (under the search box, at zoom 12 or closer) or **Get rates here** in a pinned place's card. That sends `POST /api/rates`, and `netlify/functions/rates.mjs` starts the background function `rates-worker`, which asks Claude (with web search) for plot asking prices nearby. The page checks back every few seconds and adds the new pills when the answer is ready, usually within a minute or two. If you set a daily limit, the button shows how many lookups are left today.
- **Model picker:** next to the button you pick which model does new lookups. Under **Anthropic** are Opus 5.5, Sonnet 5.5 and Haiku 5.5 (needs `ANTHROPIC_API_KEY`). Under **OpenRouter** (shown only when `OPENROUTER_API_KEY` is set), **Browse all OpenRouter models…** opens a searchable list of every text model OpenRouter offers, with input / output price per million tokens, context length and whether it supports tool use, sortable by newest, cheapest, name or context. The list comes from OpenRouter's models API through `/api/models` and is cached in Blobs for a day. Models you pick are kept in the menu, and the page remembers your pick. The server accepts only the three Claude models and models on OpenRouter's current list. OpenRouter lookups search the web through OpenRouter's web plugin (up to 25 results each), and go through the same checks as Claude's: sources must be pages the search returned, circle rates only from government or news pages. Each saved result records its provider and model, and the info card says which one found it. Choosing another model on an area that's already saved turns the button into **Refresh with …**, which looks that area up again and replaces the saved result (if the refresh fails, the earlier result stays).
- **Circle rates per locality:** a circle rate is attached to an area only when the page gives it for that locality by name (the model returns the locality the figure is for, and it must share a distinctive word with the area's name, with matching sector numbers). A city-wide or other area's figure is dropped with a note saying which place it was for.
- **Circle rates:** the same lookup also searches for each area's official circle rate (the government's minimum value per unit of land, used for stamp duty and registration; in Uttar Pradesh the district's published list, often a PDF on its nic.in site or reported through igrsup.gov.in). The model can open up to 2 such pages or PDFs that came up in its search. A circle rate is kept only when its page actually came back from the search or fetch, the page is on a `gov.in` or `nic.in` site or a listed major news site, and the unit is clear (per sq m, sq yd or sq ft). Per sq m figures are converted to per gaj on the server (1 gaj = 0.836 sq m), so the model never does the arithmetic. The info card shows it beside the asking rate with its effective year and source link, or "Not found" with the reason. Areas looked up before this change show "Not looked up", and the button offers **Refresh to add circle rates** (same model, one lookup).
- **Dates and confidence:** the model is asked for the date of the newest listing behind each asking range and to leave out figures older than about 6 months; the server also drops an area whose newest listing is older than that. Each area gets a confidence level (high, medium or low). Low confidence, or one or two listings, shows as a dashed pill.
- **Checks on the answer:** the worker keeps only areas within about 6 km of the cell, with prices between ₹500 and ₹20 lakh per gaj, and only when their source URL actually came back from the web search. Sources show as links in the info card. Live pills have a small white dot.
- **Cache and spend limit:** results are stored in Netlify Blobs for 14 days per cell, so a cell costs one lookup per fortnight however often it's opened. There is no daily limit on new lookups unless you set `DAILY_LOOKUP_LIMIT` (India time days, both providers counted together). A failed lookup is retried for that cell only after 30 minutes.
- **Keys stay on the server:** the API key is only read inside the worker function and never reaches the page.

**Place sheet:** tapping a pill or a place opens a compact sheet at the bottom: the name, the asking rate range with a tier dot, a one-line label (for example "Asking · plots · medium confidence" or "Neighbour · Quarsi, 1.2 km"), the value of a plot of the size you type (100 gaj to start), and buttons to look the spot up, open the **Report**, add a deal price (**₹+**), centre the map and show details. Drag the handle up, tap it or tap the chevron for details: circle rate with its year, source and the plot's value at that rate, the listing sources, and when and by which model the rate was found. Longer explanations sit behind the (i) buttons. The map buttons move up so the sheet doesn't cover them.

**Pinned spots:** when you pin a place (search result, tapped point, your location), its card shows an area's rate only if that area is the same place: within about 700 m, or nearby with the same locality name (numbers must match, so "Sector 14" is never shown as "Sector 8"). Otherwise it shows the nearest area within 2.5 km labelled **Not this spot · name, distance**, with a note that it is a neighbour's rate. The card then offers **Get rates for this spot**: the lookup names the pinned locality (reverse geocoded at street level) and asks the model to list that locality first under its own name. Its results are added to the cell's saved areas, and each spot is looked up only once per cell while the cache lasts.

**Land, not flats:** the model is told to report plot (land) listings only, and to fall back to flat or house prices per sq ft × 9 only when a locality has no plot listing. Such figures are labelled "Not a land rate", drawn as dashed pills and always get low confidence, as do ranges so tight (under 3% wide, two or fewer listings) that they are likely one listing.

**Search box:** while you type, rate areas whose names match show at once (partial words work, so "civil line" or "swarna" find their areas). Places come from [Photon](https://photon.komoot.io), an OpenStreetMap search made for search-as-you-type, limited to India and biased to the current map view; places within about 40 km of the view are listed first. If Photon fails or finds nothing, Nominatim is tried, first around the map view and then anywhere in India, at most once a second as its usage policy asks. Enter picks the first result. A late answer from an older search can't replace a newer one or reopen the list after you pick.

**"Should I buy here?" report:** the sheet's **Report** button opens a full-screen report for the spot. Opening it only reads what's saved (`GET /api/report`). If nothing is saved yet it says so and offers **Make report with …** (the model picked in the menu), which is one lookup: `POST /api/report` starts the background function `report-worker`. The worker names the spot's locality (Nominatim, street level), counts schools, hospitals, markets and stations within 1.5 km from OpenStreetMap (Overpass), and asks the model to research that locality: plot asking rate, circle rate, price trend, upcoming infrastructure with status and dates, flooding or waterlogging reports, notable places nearby, land-record and legal cautions, recent news, pros and cons, and specific things to check. Every line must carry the URL of a page that came back from the search; lines without one are dropped and counted at the foot of the report. The circle rate goes through the same checks as on the map. Reports are saved per cell of about 550 m for 14 days; picking another model offers **Redo with …**, and a failed redo keeps the earlier report. The report is marked as research, not advice, and ends with general checks before paying a token (bhulekh records, mutation, encumbrance, approved layout, RERA). **Share** uses the phone's share sheet or copies a plain-text summary with source links; **Print** prints only the report (or saves it as a PDF). It counts toward `DAILY_LOOKUP_LIMIT` if you set one.

**Reported deal prices:** the sheet's **₹+** button opens a short form for what a buyer actually paid at registration: plot or built-up, total price, size in gaj, month and year, and an optional note. No names or contact details are asked for, and the server strips emails, links and phone-like numbers from notes. `POST /api/deals` checks the ranges (₹300 to ₹20 lakh per gaj for plots, nothing in the future or before 2015, India only), allows 5 deals a day per signed-in browser and one every 20 seconds, ignores a double tap, and flags a deal that is far from the nearby asking rate or below the circle rate. Deals show as purple outlined markers (dashed when flagged), the sheet shows "N reported deals · median ₹X/gaj" for deals within 1 km (flagged and built-up deals stay out of the median), and the report includes the same line. Everything is labelled user-reported and unverified. They're kept in Blobs per 2.8 km cell.

On GitHub Pages (or any static host) the same `index.html` still works with the saved Aligarh rates; live lookups, reports and deal prices switch off by themselves because `/api/rates` isn't there.

## Setting it up on Netlify

1. In Netlify, choose **Add new project → Import an existing project → GitHub** and pick this repo. The build settings come from `netlify.toml`, so leave them as they are.
2. Before or after the first deploy, open **Project configuration → Environment variables** and add:

   | Variable | Needed | What it does |
   |---|---|---|
   | `APP_PASSWORD` | Yes | The password for the sign-in page. Use a long one. Until it's set, the site shows a "locked" message. |
   | `ANTHROPIC_API_KEY` | For Claude lookups | Claude API key from the Claude Console. |
   | `OPENROUTER_API_KEY` | For OpenRouter lookups | OpenRouter API key. Turns on the OpenRouter models in the picker. With neither key set, the map works with the saved rates only. |
   | `DAILY_LOOKUP_LIMIT` | No | New lookups allowed per day. Not set means no limit. |
   | `SESSION_SECRET` | No | Signs the cookie instead of a key derived from the password. Set any long random string if you want to change it separately. |
      | `ANTHROPIC_EFFORT` | No | `low`, `medium` (default) or `high`. Lower is cheaper and faster. |

   Make sure each variable's scope includes **Functions**, because the sign-in check and the lookups read them at run time.
3. Trigger a new deploy (**Deploys → Trigger deploy**) so the variables take effect, then open the site's netlify.app link and sign in.

Each new lookup is one Claude request. It searches as much as it needs, with a ceiling of 25 web searches and 10 opened pages (each page capped at 30,000 tokens) only to stop a runaway loop. Web searches are billed per search on top of tokens, so keep an eye on usage in the Claude Console for the first few days and set `DAILY_LOOKUP_LIMIT` if you want a cap.

**Model costs.** List prices per million tokens (input / output), as of December 2026: Claude Opus 5.5 $4 / $20, Claude Sonnet 5.5 $2 / $10, Claude Haiku 5.5 $0.10 / $0.50. So Sonnet costs about half of Opus per token and Haiku far less. Web search charges stay the same whichever model you pick. Cheaper models may find fewer listings or fewer traceable sources, so compare a few areas before settling. `ANTHROPIC_EFFORT=low` also cuts tokens.

**OpenRouter costs.** The picker shows each model's token prices. On top of tokens, OpenRouter bills its web search per result (each lookup asks for up to 10), at its own rates; check usage on openrouter.ai for the first few lookups. Models differ a lot in how well they follow the required JSON format and cite their pages; a model whose answer can't be read, or whose figures have no traceable source, produces an error or an empty result rather than guesses. The daily limit counts lookups from both providers together.

### Making the repo private

Netlify can deploy from a private repo on its free plan, and no secrets live in the code, so this is safe either way. On a free GitHub plan, GitHub Pages doesn't serve private repos, so the `github.io` link stops working once the repo is private. The Netlify link replaces it.

## Files

- `index.html` — the map page (copied to `dist/` at build time).
- `netlify/edge-functions/auth.js` → `netlify/lib/gate.mjs`, `netlify/lib/auth.mjs` — sign-in and session cookie.
- `netlify/functions/rates.mjs` — `GET /api/rates?lat=&lng=` reads the cache; `POST /api/rates` with `{lat, lng, model}` checks the model and the daily limit and starts the worker.
- `netlify/functions/rates-worker.mjs` — background lookup, validation, saves to Blobs.
- `netlify/lib/llm-anthropic.mjs` — the Claude call.
- `netlify/lib/openrouter.mjs` — the OpenRouter call (same `research()` shape) and its cached model list. `getProvider()` in the worker picks the provider from the model id (`openrouter:...` or a Claude model).
- `netlify/functions/models.mjs` — `GET /api/models` (which providers have keys) and `GET /api/models?provider=openrouter` (the model list).
- `netlify/lib/rates-core.mjs` — grid cells, prompt, parsing and the checks above, including the circle rate source and unit checks (`validateCircleRate`, `TRUSTED_NEWS_DOMAINS`).
- `netlify/functions/report.mjs`, `report-worker.mjs` — `GET`/`POST /api/report` and the background report lookup; `netlify/lib/report-core.mjs` has the report prompt, its checks (`validateReport`) and the OpenStreetMap counts.
- `netlify/functions/deals.mjs` — `GET`/`POST /api/deals`; `netlify/lib/deals-core.mjs` has the deal checks, flags and median.
- `netlify/lib/providers.mjs`, `netlify/lib/geo.mjs` — picks Anthropic or OpenRouter from the model id; reverse geocoding.

## Running locally

```sh
npm install
npm test                    # unit tests with a mocked LLM, plus the page's search, report and deal form in jsdom; no key needed
npx netlify-cli dev         # reads a local .env with APP_PASSWORD and ANTHROPIC_API_KEY
```
