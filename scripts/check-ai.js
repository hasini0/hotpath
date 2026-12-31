// Asks each AI provider you have a key for to read one invoice, and scores the answer.
// Usage: npm run check-ai      Prints models, times and costs. Never prints a key.
import { createFeed } from "../src/domain/samples.js";
import { differences } from "../src/domain/invoice.js";
import { inspect } from "../src/engine/guards.js";
import { createTeam } from "../src/agents/team.js";
import { createGateway } from "../src/ai/gateway.js";
import { loadConfig } from "../src/config.js";

const HINTS = {
  400: "The key may be mistyped, or the model may have refused the request format.",
  401: "The key was not accepted. Copy it again.",
  403: "The key is not allowed to use this model.",
  404: "This model name was not found for your account.",
  429: "The limit for this key is used up for now, or the account has no credit.",
};
const { providers } = loadConfig();
if (!providers.length) {
  console.error("No key found. Paste one into .env, save the file and run this again.");
  process.exit(1);
}

let working = 0;
for (const p of providers) {
  const team = createTeam({ gateway: createGateway({ providers: [p], dailyCalls: 6 }) });
  const invoice = createFeed(7).next("kessler"), start = Date.now();
  try {
    const { json, usage } = await team.read({ text: invoice.text });
    const { value } = inspect(invoice.text, json);
    const wrong = value ? differences(value, invoice.truth) : ["everything"];
    const score = wrong.length ? `but got these wrong: ${wrong.join(", ")}` : "read every field correctly";
    console.log(`${p.model}: connected, ${score} (${((Date.now() - start) / 1000).toFixed(1)}s, ${usage.calls} call(s), $${usage.cost.toFixed(5)} at list price)`);
    working++;
  } catch (e) {
    console.log(`${p.model}: not working. ${e.message}. ${HINTS[e.message.match(/error (\d+)/)?.[1]] ?? ""}`);
  }
}
process.exit(working ? 0 : 1);
