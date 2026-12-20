// Claude with server-side web search. To use another provider, add a module with the
// same research() signature and pick it in getProvider() in rates-worker.mjs.
import Anthropic from "@anthropic-ai/sdk";
import { SYSTEM_PROMPT, userPrompt, collectUrls, DEFAULT_MODEL } from "./rates-core.mjs";

// Models that accept server-side refusal fallbacks.
const FALLBACK_MODELS = new Set(["claude-opus-5-5", "claude-opus-5", "claude-fable-5-2", "claude-fable-5-1", "claude-sonnet-5-5"]);
const MAX_RESUMES = 5;

/**
 * @returns {Promise<{text: string, seenUrls: Set<string>, model: string, stopReason: string}>}
 */
export async function research({ lat, lng, place, model: requestedModel, today, focus, system, prompt }, env, client = null) {
  if (!env.ANTHROPIC_API_KEY) throw new Error("ANTHROPIC_API_KEY is not set");
  const anthropic = client ?? new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, timeout: 8 * 60 * 1000 });
  const model = requestedModel || env.RATES_MODEL || DEFAULT_MODEL;
  const effort = ["low", "medium", "high"].includes(env.ANTHROPIC_EFFORT) ? env.ANTHROPIC_EFFORT : "medium";

  const params = {
    model,
    max_tokens: 16000,
    system: system || SYSTEM_PROMPT,
    output_config: { effort },
    tools: [{
      type: "web_search_20260318",
      name: "web_search",
      // No real limit on searches: this is only a ceiling against a runaway loop.
      max_uses: 25,
      user_location: { type: "approximate", country: "IN", timezone: "Asia/Kolkata" },
    }, {
      // Lets the model open listing pages and circle rate PDFs that came up in search
      // (it can only fetch URLs already in the conversation). Each page is capped so
      // one huge PDF can't run up the bill.
      type: "web_fetch_20260318",
      name: "web_fetch",
      max_uses: 10,
      max_content_tokens: 30000,
    }],
  };
  if (FALLBACK_MODELS.has(model)) {
    params.betas = ["server-side-fallback-2026-07-01"];
    params.fallbacks = "default";
  }

  const messages = [{ role: "user", content: prompt || userPrompt({ lat, lng, place, today, focus }) }];
  const seenUrls = new Set();
  let containerId = null;
  let response;
  for (let i = 0; i <= MAX_RESUMES; i++) {
    response = await anthropic.beta.messages.create({
      ...params,
      messages,
      ...(containerId ? { container: containerId } : {}),
    });
    collectUrls(response.content, seenUrls);
    if (response.container?.id) containerId = response.container.id;
    if (response.stop_reason !== "pause_turn") break;
    messages.push({ role: "assistant", content: response.content });
  }
  if (response.stop_reason === "pause_turn") throw new Error("lookup still paused after resumes");
  if (response.stop_reason === "refusal") throw new Error("the model declined this lookup");

  const text = response.content.filter(b => b.type === "text").map(b => b.text).join("\n");
  return { text, seenUrls, model: response.model || model, stopReason: response.stop_reason };
}
