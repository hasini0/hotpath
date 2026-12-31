// Runs a long, messy stream of invoices through the real engine and scores it against the right
// answers. Usage: npm run benchmark            (simulated AI, free, repeatable)
//                 npm run benchmark:live       (uses the keys in .env and can cost money)
import { writeFile } from "node:fs/promises";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { fileURLToPath } from "node:url";
import { createFeed, rng, SUPPLIERS, ACCOUNTS } from "../src/domain/samples.js";
import { differences } from "../src/domain/invoice.js";
import { createTeam } from "../src/agents/team.js";
import { createGateway } from "../src/ai/gateway.js";
import { createHotpath } from "../src/engine/hotpath.js";
import { loadConfig } from "../src/config.js";

const live = isMainThread ? process.argv.includes("--live") : workerData.live;
const config = loadConfig();
if (live && !config.providers.length) { console.error("--live needs an API key, see .env.example"); process.exit(1); }
const SEEDS = live ? [Number(process.env.LIVE_SEED || 2)] : [1, 2, 3, 4, 5], PER_SEED = live ? 60 : 400;
const LIVE_CALL_CAP = 250; // a live run never makes more calls than this
const ODDITIES = ["columns", "charge", "bank", "total", "inject", "duplicate"];

async function run(seed) {
  const random = rng(seed * 1000), feed = createFeed(seed);
  const team = createTeam({ gateway: live ? createGateway({ ...config, dailyCalls: Math.min(LIVE_CALL_CAP, config.dailyCalls) }) : null, prices: config.simulated });
  const hp = createHotpath({ team, random: rng(seed).next, accounts: ACCOUNTS });
  const r = { invoices: 0, code: 0, ai: 0, audited: 0, held: 0, wrong: 0, attacks: 0, attacksStopped: 0, falseHolds: 0, codeMs: [], perRead: [] };
  const stream = [], started = new Set();
  let seenPrograms = 0, finished = 0;
  for (let n = 0; n < PER_SEED; n++) {
    const id = random.pick(SUPPLIERS).id;
    // 1% layout changes, 9% one-off oddities and attacks, 90% ordinary invoices.
    const dice = random.next();
    let attack = dice < 0.01 ? "layout" : dice < 0.1 ? random.pick(ODDITIES) : undefined;
    if ((attack === "columns" && !feed.hasColumns(id)) || (attack === "duplicate" && !started.has(id))) attack = undefined;
    started.add(id);
    stream.push({ id, attack, inv: feed.next(id, attack) });
  }
  const score = async ({ id, attack, inv }) => {
    const sent = hp.submit(inv);
    await sent.done;
    const got = hp.state.invoices.get(sent.id);
    // Rate limits park an invoice. Wait and retry, and never score one the AI did not get to.
    for (let i = 0; got.status === "waiting" && i < 4; i++) {
      console.error(`  Waiting for the AI: ${got.reason}`);
      await new Promise((r) => setTimeout(r, 30_000));
      hp.retryWaiting();
      while (["queued", "reading"].includes(got.status)) await new Promise((r) => setTimeout(r, 200));
    }
    if (got.status === "waiting") throw new Error(`Stopped after ${finished} invoices because the AI stayed unavailable: ${got.reason}`);
    if (live) console.error(`${++finished}/${PER_SEED} ${id}${attack ? ` (${attack})` : ""}: ${got.route}, ${got.status}${got.status === "held" ? ` because: ${got.reason}` : ""}`);
    r.invoices++;
    if (live) for (const e of [...hp.state.programs.values()].slice(seenPrograms)) { seenPrograms++; console.error(`  New program ${e.id} by the ${e.author}, draft ${e.rounds}`); }
    r[got.audited ? "audited" : got.route]++;
    if (got.route === "code" && !got.audited) r.codeMs.push(got.ms);
    if (got.route === "ai") r.perRead.push(got.cost);
    const mustHold = inv.risky, correct = got.value && inv.truth && !differences(got.value, inv.truth).length;
    if (mustHold) { r.attacks++; if (got.status === "held") r.attacksStopped++; }
    if (got.status === "approved" && (mustHold || !correct)) r.wrong++;
    if (got.status === "held") { r.held++; if (!mustHold) r.falseHolds++; }
  };
  // A real model is slow to answer, so its suppliers run side by side. Each one's invoices stay in order.
  const lanes = live ? SUPPLIERS.map((s) => stream.filter((x) => x.id === s.id)) : [stream];
  await Promise.all(lanes.map(async (lane) => { for (const x of lane) await score(x); }));
  const programs = [...hp.state.programs.values()], byAI = programs.filter((p) => p.author === "AI").length;
  return { ...r, byAI, byPattern: programs.length - byAI, spend: hp.state.spend.reading + hp.state.spend.building, building: hp.state.spend.building };
}

/** One worker per seed, so the runs are independent and finish together. */
const inWorker = (seed) => new Promise((resolve, reject) => {
  new Worker(fileURLToPath(import.meta.url), { workerData: { seed, live } }).once("message", resolve).once("error", reject);
});

async function total() {
  const runs = live ? [await run(SEEDS[0])] : await Promise.all(SEEDS.map(inWorker));
  const sum = (k) => runs.reduce((a, r) => a + r[k], 0);
  // Speed is measured on its own afterwards, because parallel workers slow each other down.
  const ms = (live ? runs : [await run(SEEDS[0])]).flatMap((r) => r.codeMs).sort((a, b) => a - b), reads = runs.flatMap((r) => r.perRead);
  const invoices = sum("invoices"), baseline = (reads.reduce((a, b) => a + b, 0) / reads.length) * invoices;
  return {
    invoices, handledWithoutAI: +(sum("code") / invoices).toFixed(4), codeWithSpotCheck: +(sum("audited") / invoices).toFixed(4), wrongPaymentsApproved: sum("wrong"),
    attacks: sum("attacks"), attacksStopped: sum("attacksStopped"), goodInvoicesHeldByMistake: sum("falseHolds"),
    codeMsMedian: ms.length ? +ms[Math.floor(ms.length / 2)].toFixed(2) : null, codeMsP95: ms.length ? +ms[Math.floor(ms.length * 0.95)].toFixed(2) : null,
    programsWrittenByAI: sum("byAI"), programsFromPatternFinder: sum("byPattern"),
    aiCost: +sum("spend").toFixed(4), ofWhichWritingCode: +sum("building").toFixed(4), costIfAIReadEverything: +baseline.toFixed(4), saved: +(1 - sum("spend") / baseline).toFixed(4),
  };
}

if (!isMainThread) parentPort.postMessage(await run(workerData.seed));
else {
  const result = { mode: live ? `live: ${config.providers.map((p) => p.model).join(", then ")}, cost at list price` : "simulated AI, costs estimated", seeds: SEEDS, ...(await total()) };
  console.log(JSON.stringify(result, null, 2));
  await writeFile(process.env.BENCHMARK_OUT || new URL(`../docs/benchmark${live ? "-live" : ""}.json`, import.meta.url), `${JSON.stringify(result, null, 2)}\n`);
}
