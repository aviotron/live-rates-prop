// OpenRouter: any model it lists, with its web search plugin so lookups still search.
// Same research() shape as llm-anthropic.mjs. Model ids on the page and in the cache are
// "openrouter:<OpenRouter model id>", e.g. "openrouter:google/gemini-2.5-pro".
import { SYSTEM_PROMPT, userPrompt } from "./rates-core.mjs";

export const PREFIX = "openrouter:";
export const API = "https://openrouter.ai/api/v1";
export const LIST_KEY = "models/openrouter";
export const LIST_HOURS = 24;
export const WEB_RESULTS = 25; // search results the web plugin adds per lookup (its ceiling, not a target)

export const isOpenRouterModel = m => typeof m === "string" && m.startsWith(PREFIX) && m.length > PREFIX.length && m.length < 160;
export const orId = m => m.slice(PREFIX.length);

const perMillion = v => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 1e6 * 1000) / 1000 : null; // $ per million tokens
};

/** Keep text-in, text-out models; trim each to what the page needs. */
export function slimModels(data) {
  const out = [];
  for (const m of (data && data.data) || []) {
    if (!m || typeof m.id !== "string" || !/^[\w.\-:/~]+$/.test(m.id) || m.id.length > 140) continue;
    const arch = m.architecture || {};
    const ins = arch.input_modalities || (arch.modality ? [String(arch.modality).split("->")[0]] : ["text"]);
    const outs = arch.output_modalities || (arch.modality ? [String(arch.modality).split("->")[1] || "text"] : ["text"]);
    if (!ins.join(",").includes("text") || !outs.join(",").includes("text")) continue;
    if (outs.some(o => /image|audio/.test(o)) && !outs.includes("text")) continue;
    const params = Array.isArray(m.supported_parameters) ? m.supported_parameters : [];
    out.push({
      id: m.id,
      name: String(m.name || m.id).replace(/[<>]/g, "").slice(0, 90),
      in: perMillion(m.pricing?.prompt),
      out: perMillion(m.pricing?.completion),
      context: Number(m.context_length) || null,
      maxOut: Number(m.top_provider?.max_completion_tokens) || null,
      tools: params.includes("tools"),
      structured: params.includes("structured_outputs") || params.includes("response_format"),
      created: Number(m.created) || 0,
    });
  }
  return out;
}

/** OpenRouter's model list, cached in Blobs for a day. Throws if it can't be had at all. */
export async function getModelList(store, { fetchImpl = fetch, now = Date.now(), force = false } = {}) {
  const cached = await store.get(LIST_KEY, { type: "json" });
  if (!force && cached && now - cached.at < LIST_HOURS * 3600e3 && Array.isArray(cached.models)) return cached.models;
  try {
    const res = await fetchImpl(`${API}/models`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`OpenRouter models answered ${res.status}`);
    const models = slimModels(await res.json());
    if (!models.length) throw new Error("OpenRouter returned no models");
    await store.setJSON(LIST_KEY, { at: now, models });
    return models;
  } catch (err) {
    if (cached && Array.isArray(cached.models)) return cached.models; // stale beats nothing
    throw err;
  }
}

/** URLs the web plugin actually returned (citations), so sources the model made up are dropped. */
export function collectCitations(message, acc = new Set()) {
  for (const a of (message && message.annotations) || []) {
    const u = a?.url_citation?.url || a?.url;
    if (typeof u === "string") acc.add(u);
  }
  return acc;
}

/**
 * @returns {Promise<{text: string, seenUrls: Set<string>, model: string, stopReason: string}>}
 */
export async function research({ lat, lng, place, model, today, focus, maxOut, system, prompt }, env, fetchImpl = fetch) {
  if (!env.OPENROUTER_API_KEY) throw new Error("OPENROUTER_API_KEY is not set");
  if (!isOpenRouterModel(model)) throw new Error("not an OpenRouter model");
  const id = orId(model);
  const body = {
    model: id,
    messages: [
      { role: "system", content: system || SYSTEM_PROMPT },
      { role: "user", content: prompt || userPrompt({ lat, lng, place, today, focus }) },
    ],
    // Web search for any model: native search where the provider has it, otherwise Exa.
    plugins: [{ id: "web", max_results: WEB_RESULTS }],
    max_tokens: Math.min(16000, maxOut || 16000),
  };
  const res = await fetchImpl(`${API}/chat/completions`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${env.OPENROUTER_API_KEY}`,
      "content-type": "application/json",
      "x-title": "live-rates-prop",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(8 * 60 * 1000),
  });
  let data = null;
  try { data = await res.json(); } catch { /* handled below */ }
  if (!res.ok || !data || data.error) {
    const msg = data?.error?.message ? String(data.error.message).slice(0, 200) : `status ${res.status}`;
    throw new Error(`OpenRouter request failed: ${msg}`);
  }
  const choice = data.choices?.[0];
  const message = choice?.message || {};
  const content = Array.isArray(message.content)
    ? message.content.map(c => (typeof c === "string" ? c : c?.text || "")).join("\n")
    : String(message.content || "");
  return {
    text: content,
    seenUrls: collectCitations(message),
    model: data.model || id,
    stopReason: choice?.finish_reason || "",
  };
}
