// Every setting, in one place. Nothing here is required: with no keys Hotpath runs in simulated mode.
const number = (v, fallback) => (v === undefined || v === "" || Number.isNaN(Number(v)) ? fallback : Number(v));

export function loadConfig(env = process.env) {
  return {
    port: number(env.PORT, 4100),
    dataDir: env.HOTPATH_DATA || "data",
    maxSessions: number(env.MAX_SESSIONS, 200),
    dailyCalls: number(env.MAX_AI_CALLS_PER_DAY, 800),
    // Tried in this order; the next one takes over when one fails. Prices are USD per million
    // tokens from each provider's price list, December 2026. Override them if they change.
    providers: [
      env.GEMINI_API_KEY && {
        kind: "gemini", key: env.GEMINI_API_KEY, model: env.GEMINI_MODEL || "gemini-3.5-flash-lite",
        rpm: number(env.GEMINI_RPM, 12), priceIn: number(env.GEMINI_PRICE_IN, 0.3), priceOut: number(env.GEMINI_PRICE_OUT, 2.5),
      },
      env.GROQ_API_KEY && {
        kind: "groq", key: env.GROQ_API_KEY, model: env.GROQ_MODEL || "openai/gpt-oss-120b",
        rpm: number(env.GROQ_RPM, 9), priceIn: number(env.GROQ_PRICE_IN, 0.33), priceOut: number(env.GROQ_PRICE_OUT, 0.71),
      },
      env.ANTHROPIC_API_KEY && {
        kind: "claude", key: env.ANTHROPIC_API_KEY, model: env.CLAUDE_MODEL || "claude-opus-5-6",
        rpm: number(env.CLAUDE_RPM, 40), priceIn: number(env.CLAUDE_PRICE_IN, 4), priceOut: number(env.CLAUDE_PRICE_OUT, 20),
      },
    ].filter(Boolean),
    // Simulated mode prices the same prompts at this rate, and the screen labels them as estimates.
    simulated: { priceIn: 0.3, priceOut: 2.5, basis: "gemini-3.5-flash-lite" },
  };
}

// How cautious the loop is.
export const POLICY = {
  examplesToBuild: 3,      // verified invoices needed before writing the first program
  examplesToRebuild: 2,    // after a layout change
  sameLayout: 0.9,         // how much leftover text two invoices must share to count as one layout
  shadowRuns: 2,           // times new code must agree with the AI before it works alone
  auditRate: 0.08,         // share of code-handled invoices the AI re-reads anyway
  buildAttempts: 3,        // rewrites allowed per build
  maxPrograms: 4,          // live layouts kept per supplier
};
