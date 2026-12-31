// The four agents. Each has one job and returns { json, usage }, whichever model is behind it.
//   Reader   reads an invoice from scratch
//   Checker  compares that reading with the document and looks for mistakes
//   Builder  writes a program that does the reading without AI
//   Breaker  edits real invoices to make that program fail before it is trusted
import { PROMPTS } from "./prompts.js";
import { simulated } from "./simulated.js";

/** `pause` slows simulated agents down so a person can follow along. It never counts as model speed. */
export function createTeam({ gateway, prices, pause = 0 }) {
  const act = async (job, input) => {
    const request = PROMPTS[job](input);
    if (gateway) return gateway.ask(request);
    if (pause) await new Promise((r) => setTimeout(r, pause));
    const json = simulated[job](input);
    // Same prompts, counted at roughly four characters per token.
    const tokensIn = Math.ceil((request.system.length + request.user.length + JSON.stringify(request.schema).length) / 4);
    const tokensOut = Math.ceil(JSON.stringify(json).length / 4);
    return { json, model: "simulated", usage: { calls: 1, tokensIn, tokensOut, cost: (tokensIn * prices.priceIn + tokensOut * prices.priceOut) / 1e6 } };
  };
  return {
    live: Boolean(gateway),
    read: (input) => act("read", input),
    check: (input) => act("check", input),
    build: (input) => act("build", input),
    attack: (input) => act("attack", input),
  };
}
