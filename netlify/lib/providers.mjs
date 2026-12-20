// The model id picks the provider: "openrouter:..." goes to OpenRouter, the rest to Anthropic.
import * as anthropicProvider from "./llm-anthropic.mjs";
import * as openrouterProvider from "./openrouter.mjs";

export function getProvider(env, model) {
  return openrouterProvider.isOpenRouterModel(model) ? openrouterProvider : anthropicProvider;
}
