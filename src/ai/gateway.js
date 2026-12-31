// The only road to a real model. It paces calls, times them out, retries with backoff, checks
// every answer against its schema, skips a provider that keeps failing, and enforces a daily cap.
import { schemaProblems } from "../domain/invoice.js";
import { AIError, createProvider } from "./providers.js";

const TIMEOUT = 45_000, TRIES = 3, FAILURES_TO_OPEN = 3, OPEN_FOR = 30_000;

export class AIUnavailable extends Error {}

export function createGateway({ providers, dailyCalls, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now }) {
  const pool = providers.map((p) => ({ failures: 0, openUntil: 0, nextSlot: 0, ...(p.call ? p : createProvider(p)) }));
  let day = "", used = 0;

  async function pace(p) {
    const gap = 60_000 / p.rpm;
    const slot = Math.max(now(), p.nextSlot);
    p.nextSlot = slot + gap;
    if (slot > now()) await sleep(slot - now());
  }

  async function tryProvider(p, request, usage) {
    let note = "", last;
    for (let i = 0; i < TRIES; i++) {
      const today = new Date(now()).toISOString().slice(0, 10);
      if (today !== day) { day = today; used = 0; }
      if (used >= dailyCalls) throw new AIUnavailable("Today's AI budget is used up");
      await pace(p);
      used++;
      try {
        const r = await p.call({ ...request, user: request.user + note, signal: AbortSignal.timeout(TIMEOUT) });
        usage.calls++;
        usage.tokensIn += r.tokensIn;
        usage.tokensOut += r.tokensOut;
        usage.cost += (r.tokensIn * p.priceIn + r.tokensOut * p.priceOut) / 1e6;
        let json, problems;
        try { json = JSON.parse(r.text); problems = schemaProblems(request.schema, json); } catch { problems = ["the answer was not valid JSON"]; }
        if (!problems.length) { p.failures = 0; return json; }
        note = `\n\nYour last answer was rejected: ${problems.slice(0, 3).join("; ")}. Answer again, following the schema exactly.`;
        last = new AIError(`${p.kind} gave an unusable answer`);
      } catch (e) {
        if (!(e instanceof AIError)) throw e;
        last = e;
        if (!e.retry) break;
        if (i < TRIES - 1) await sleep(Math.min(20_000, Math.max(e.after, 600 * 2 ** i * (0.7 + Math.random() * 0.6))));
      }
    }
    if (++p.failures >= FAILURES_TO_OPEN) { p.openUntil = now() + OPEN_FOR; p.failures = 0; }
    throw last;
  }

  return {
    models: pool.map((p) => p.model),
    /** Returns { json, usage, model }. Throws AIUnavailable when no provider can answer. */
    async ask(request) {
      const usage = { calls: 0, tokensIn: 0, tokensOut: 0, cost: 0 };
      const reasons = [];
      for (const p of pool) {
        if (p.openUntil > now()) { reasons.push(`${p.kind} is cooling down after repeated failures`); continue; }
        try { return { json: await tryProvider(p, request, usage), usage, model: p.model }; } catch (e) {
          if (e instanceof AIUnavailable) throw e;
          reasons.push(e.message);
        }
      }
      throw new AIUnavailable(reasons.join("; ") || "No AI provider is set up");
    },
  };
}
