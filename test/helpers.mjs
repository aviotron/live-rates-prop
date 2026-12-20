export function memoryStore() {
  const m = new Map();
  return {
    data: m,
    async get(key, opts = {}) { if (!m.has(key)) return null; const v = m.get(key); return opts.type === "json" ? JSON.parse(v) : v; },
    async setJSON(key, value) { m.set(key, JSON.stringify(value)); },
  };
}
export const ENV = { APP_PASSWORD: "correct horse battery", ANTHROPIC_API_KEY: "test-key-not-real", DAILY_LOOKUP_LIMIT: "3" };
