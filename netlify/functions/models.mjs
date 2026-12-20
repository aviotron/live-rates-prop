// /api/models: which providers have a key, and the models the page may pick.
// GET /api/models                    -> providers + the Anthropic models (small)
// GET /api/models?provider=openrouter -> OpenRouter's whole list (cached a day in Blobs)
import { getStore } from "@netlify/blobs";
import { isAuthenticated } from "../lib/auth.mjs";
import { MODELS } from "../lib/rates-core.mjs";
import { getModelList } from "../lib/openrouter.mjs";

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { "content-type": "application/json", "cache-control": "no-store" },
});

export async function handleModels(req, { env, store, fetchImpl = fetch, now = Date.now() }) {
  if (req.method !== "GET") return json({ status: "bad_request" }, 405);
  if (!(await isAuthenticated(req, env))) return json({ status: "unauthorized" }, 401);
  const providers = { anthropic: Boolean(env.ANTHROPIC_API_KEY), openrouter: Boolean(env.OPENROUTER_API_KEY) };
  const anthropic = Object.entries(MODELS).map(([id, name]) => ({ id, name }));
  if (new URL(req.url).searchParams.get("provider") !== "openrouter") return json({ providers, anthropic });
  if (!providers.openrouter) return json({ providers, openrouter: [], message: "No OpenRouter key is set." });
  try {
    const list = await getModelList(store, { fetchImpl, now });
    return json({ providers, openrouter: list });
  } catch {
    return json({ providers, openrouter: [], message: "Couldn't load OpenRouter's model list. Try again shortly." }, 502);
  }
}

export default async (req) => handleModels(req, { env: process.env, store: getStore("rates") });

export const config = { path: "/api/models" };
