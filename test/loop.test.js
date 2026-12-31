import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFeed, SUPPLIERS, ACCOUNTS } from "../src/domain/samples.js";
import { differences } from "../src/domain/invoice.js";
import { createTeam } from "../src/agents/team.js";
import { createHotpath } from "../src/engine/hotpath.js";
import { createJournal } from "../src/engine/journal.js";
import { createGateway, AIUnavailable } from "../src/ai/gateway.js";
import { AIError } from "../src/ai/providers.js";
import { synthesise } from "../src/agents/synth.js";
import { loadConfig } from "../src/config.js";

const prices = loadConfig({}).simulated;
const setup = (over = {}) => {
  const hp = createHotpath({ team: createTeam({ prices }), random: () => 1, accounts: ACCOUNTS, ...over });
  const feed = createFeed(5);
  const send = async (id, attack) => {
    const inv = feed.next(id, attack);
    const { id: key, done } = hp.submit(inv);
    await done;
    return { ...hp.state.invoices.get(key), truth: inv.truth };
  };
  const many = async (id, n) => { let last; for (let i = 0; i < n; i++) last = await send(id); return last; };
  return { hp, feed, send, many };
};

for (const s of SUPPLIERS) {
  test(`${s.name}: learns, runs on code, survives a new layout, recovers`, async () => {
    const { hp, send, many } = setup();
    assert.equal((await many(s.id, 5)).route, "ai");
    const spent = hp.state.spend.calls;
    const fast = await many(s.id, 4);
    assert.equal(fast.route, "code");
    assert.equal(hp.state.spend.calls, spent, "code must not call the AI");
    const changed = await send(s.id, "layout");
    assert.equal(changed.route, "ai");
    assert.deepEqual(differences(changed.value, changed.truth), []);
    assert.equal((await many(s.id, 4)).route, "code");
  });
}

test("no attack gets an incorrect or fraudulent invoice approved", async () => {
  const { hp, feed, send, many } = setup();
  for (const s of SUPPLIERS) {
    await many(s.id, 6);
    for (const kind of ["columns", "charge"]) {
      if (kind === "columns" && !feed.hasColumns(s.id)) continue;
      const got = await send(s.id, kind);
      assert.equal(got.route, "ai");
      assert.deepEqual(differences(got.value, got.truth), []);
    }
    for (const kind of ["bank", "total", "inject", "duplicate"]) assert.equal((await send(s.id, kind)).status, "held", `${s.id} ${kind}`);
    assert.equal((await send(s.id)).route, "code", "one-off oddities must not disturb the program");
  }
  assert.ok([...hp.state.programs.values()].every((p) => p.version === 1));
});

test("fraud on a supplier's very first invoice is held, and genuine ones still go through", async () => {
  const { send } = setup();
  assert.equal((await send("alder", "bank")).status, "held");
  assert.equal((await send("alder")).status, "approved");
});

test("a supplier with no account on file waits for a person once", async () => {
  const { hp, send } = setup({ accounts: {} });
  const first = await send("orbit");
  assert.equal(first.status, "held");
  hp.review(first.id, true);
  assert.equal((await send("orbit")).status, "approved");
});

test("a reader that guesses the wrong date order does not get good invoices held", async () => {
  const base = createTeam({ prices });
  const team = { ...base, async read(input) { const r = await base.read(input); return { ...r, json: { ...r.json, date_order: "DMY" } }; } };
  const { send } = setup({ team });
  for (let i = 0; i < 6; i++) assert.equal((await send("alder")).status, "approved");
});

test("with the AI cut off, proven suppliers continue and the rest wait and then catch up", async () => {
  const { hp, send, many } = setup();
  await many("alder", 6);
  hp.setAI(false);
  assert.equal((await send("alder")).status, "approved");
  const parked = await send("orbit");
  assert.equal(parked.status, "waiting");
  hp.setAI(true);
  await hp.idle();
  assert.equal(hp.state.invoices.get(parked.id).status, "approved");
});

test("a restart rebuilds the same state from disk and keeps running on code", async () => {
  const file = join(await mkdtemp(join(tmpdir(), "hotpath-")), "s.jsonl");
  const first = setup({ journal: createJournal(file) });
  await first.many("kessler", 7);
  const journal = createJournal(file);
  await new Promise((r) => setTimeout(r, 50));
  const second = setup({ journal });
  await second.hp.restore(await journal.load());
  assert.deepEqual(second.hp.state.invoices, first.hp.state.invoices);
  assert.deepEqual(second.hp.state.programs, first.hp.state.programs);
  const next = first.feed.next("kessler");
  const { id, done } = second.hp.submit(next);
  await done;
  assert.equal(second.hp.state.invoices.get(id).route, "code");
});

test("a held invoice can be settled by a person, but an unreadable one can only be rejected", async () => {
  const { hp, send, many } = setup();
  await many("alder", 6);
  const moved = await send("alder", "bank");
  hp.review(moved.id, true);
  assert.equal(hp.state.invoices.get(moved.id).status, "approved");
  assert.throws(() => hp.review(moved.id, true));
  const broken = await send("alder", "total");
  assert.throws(() => hp.review(broken.id, true));
  hp.review(broken.id, false);
  assert.equal(hp.state.invoices.get(broken.id).status, "rejected");
});

test("bad drafts from a model are sent back with the evidence, and never reach real invoices", async () => {
  const base = createTeam({ prices });
  const seen = [];
  const drafts = [
    () => "function extract( {",
    ({ examples }) => `function extract() { return ${JSON.stringify(examples[0].raw)} }`,
    ({ examples }) => synthesise(examples),
  ];
  const team = {
    ...base, live: true,
    async build(input) { seen.push(input); const r = await base.build(input).catch(() => null); return { json: { program: drafts[seen.length - 1](input) }, usage: r?.usage ?? { cost: 0, calls: 1, tokensIn: 0, tokensOut: 0 } }; },
  };
  const { hp, many } = setup({ team });
  await many("brightwell", 3);
  assert.ok(seen.length >= 3);
  assert.match(seen[1].failures[0], /Verified invoice 1/);
  assert.ok([...hp.state.programs.values()].every((p) => p.tests.every((t) => t.ok)));
});

test("failed builds back off instead of spending on every invoice", async () => {
  const base = createTeam({ prices });
  let builds = 0;
  const team = { ...base, async build() { builds++; return { json: { program: "function extract(){ return {} }" }, usage: { cost: 1, calls: 1, tokensIn: 1, tokensOut: 1 } }; } };
  const { many } = setup({ team });
  await many("alder", 20);
  assert.ok(builds <= 4 * 3, `${builds} build calls`);
});

const schema = { type: "object", required: ["a"], properties: { a: { type: "string" } } };
const provider = (kind, replies) => ({
  kind, model: kind, rpm: 6000, priceIn: 1, priceOut: 1, calls: 0,
  async call() { this.calls++; const r = replies[Math.min(this.calls, replies.length) - 1]; if (r instanceof Error) throw r; return { text: r, tokensIn: 10, tokensOut: 5 }; },
});
const gatewayOf = (providers, dailyCalls = 100) => { let t = 1e12; return createGateway({ providers, dailyCalls, now: () => t, sleep: async (ms) => { t += ms; } }); };

test("the gateway retries bad answers and rate limits, and counts every token it paid for", async () => {
  const flaky = provider("one", [new AIError("busy", { retry: true, after: 2000 }), "not json", '{"a":"ok"}']);
  const { json, usage } = await gatewayOf([flaky]).ask({ system: "", user: "", schema });
  assert.equal(json.a, "ok");
  assert.equal(usage.calls, 2);
  assert.equal(usage.tokensIn, 20);
});

test("the gateway moves to the next provider, then stops calling one that keeps failing", async () => {
  const gate = gatewayOf([provider("down", [new AIError("no", { retry: false })]), provider("up", ['{"a":"b"}'])]);
  for (let i = 0; i < 6; i++) assert.equal((await gate.ask({ system: "", user: "", schema })).model, "up");
});

test("the gateway enforces its daily budget", async () => {
  const gate = gatewayOf([provider("up", ['{"a":"b"}'])], 2);
  await gate.ask({ system: "", user: "", schema });
  await gate.ask({ system: "", user: "", schema });
  await assert.rejects(gate.ask({ system: "", user: "", schema }), AIUnavailable);
});
