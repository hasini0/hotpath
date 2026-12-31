// The loop. An invoice first tries the supplier's own programs. If none can prove its answer,
// agents read it, and what they verify becomes the material for the next program.
//
//   learn -> build -> shadow -> live -> (something changes) -> learn ...
import { POLICY } from "../config.js";
import { differences, normalise, settleDates } from "../domain/invoice.js";
import { AIUnavailable } from "../ai/gateway.js";
import { apply, emptyState, supplierOf } from "./state.js";
import { inspect, payable, provenObjections } from "./guards.js";
import { attempt, judge } from "./trials.js";
import { synthesise } from "../agents/synth.js";

const plural = (n, one) => `${n} ${one}${n === 1 ? "" : "s"}`;

export function createHotpath({ team, journal, random = Math.random, names = {}, accounts = {}, policy = POLICY, onChange = () => {}, now = Date.now }) {
  const state = emptyState();
  const chains = new Map();
  let closed = false;

  const emit = (type, data = {}) => {
    // Going through JSON makes memory and disk hold exactly the same thing.
    const event = JSON.parse(JSON.stringify({ seq: state.seq + 1, t: now(), type, ...data }));
    apply(state, event);
    journal?.append(event);
    onChange(event);
  };
  const say = (who, text, extra = {}) => emit("said", { who, text, ...extra });
  const nameOf = (id) => names[id] ?? id;

  /** Every agent call goes through here, so spending is always recorded and the outage switch works. */
  async function agent(job, input, bill) {
    if (!state.aiOn) throw new AIUnavailable("The AI is switched off");
    const { json, usage } = await team[job](input);
    emit("spent", { ...bill, cost: usage.cost, calls: usage.calls, tokens: usage.tokensIn + usage.tokensOut });
    return json;
  }

  const programsOf = (supplier, ...statuses) =>
    [...state.programs.values()].filter((p) => p.supplier === supplier && statuses.includes(p.status)).reverse();

  // ---- The fast path: no AI -------------------------------------------------------------

  function tryPrograms(inv) {
    const runs = programsOf(inv.supplier, "live").map((p) => ({ program: p, ...attempt(p.source, inv.text, new Set(p.known)) }));
    const passed = runs.filter((r) => r.ok);
    // Two layouts that both "work" but disagree means neither can be trusted with this document.
    if (passed.length > 1 && passed.some((r) => differences(r.value, passed[0].value).length)) return { runs, best: null };
    return { runs, best: passed[0] ?? null };
  }

  // ---- The careful path: agents ---------------------------------------------------------

  async function readWithAgents(inv) {
    let feedback, last;
    const bill = { on: "reading", id: inv.id };
    for (let round = 0; round < 2; round++) {
      emit("working", { id: inv.id, step: round ? "Reading again" : "AI is reading" });
      const usual = supplierOf(state, inv.supplier).examples.at(-1)?.raw.date_order;
      const { raw, unsure } = settleDates(await agent("read", { text: inv.text, feedback }, bill), usual);
      const seen = inspect(inv.text, raw);
      last = { raw, ...seen };
      const broken = seen.checks.filter((c) => !c.ok).map((c) => `${c.label}: ${c.detail}`);
      if (!broken.length) {
        emit("working", { id: inv.id, step: "AI is double-checking" });
        const answer = await agent("check", { text: inv.text, raw }, bill);
        const wrong = provenObjections(inv.text, raw, answer.wrong);
        if (!wrong.length && unsure) {
          // Reading again cannot help: the page really is ambiguous.
          last.checks.push({ id: "date_order", label: "Dates can only be read one way", ok: false, detail: unsure });
          return { ...last, ok: false, agreed: false };
        }
        if (!wrong.length) return { ...last, agreed: true };
        broken.push(...wrong.map((w) => `${w.field}: ${w.why}`));
        last.checks.push({ id: "second", label: "A second agent agrees", ok: false, detail: `${wrong[0].field}: ${wrong[0].why}` });
      }
      feedback = broken.slice(0, 5).join("; ");
    }
    return { ...last, ok: false, agreed: false };
  }

  // ---- One invoice, start to finish -----------------------------------------------------

  function decide(inv, { route, value, raw, checks, ms, program, ok, audited }) {
    const sup = supplierOf(state, inv.supplier);
    let status = "approved", all = checks, reason;
    if (!ok) { status = "held"; reason = checks.find((c) => !c.ok)?.detail || "The reading could not be confirmed"; } else {
      const rules = payable(inv.text, value, { bankAccounts: sup.bankAccounts, seenNumbers: sup.seen });
      all = [...checks, ...rules.checks];
      if (!rules.ok) { status = "held"; reason = rules.checks.find((c) => !c.ok).detail; }
    }
    emit("decided", { id: inv.id, status, route, value, raw, checks: all, ms, program, reason, audited });
    if (status === "held") say("Guard", `Held ${value?.invoice_number ?? "an invoice"} from ${nameOf(inv.supplier)}. ${reason}.`, { tone: "alert", supplier: inv.supplier, id: inv.id });
    return status;
  }

  async function handle(id) {
    const inv = state.invoices.get(id);
    const start = performance.now();
    const { runs, best } = tryPrograms(inv);

    if (best) {
      emit("ran", { program: best.program.id });
      const audit = state.aiOn && random() < policy.auditRate;
      if (!audit) return void decide(inv, { route: "code", ...best, program: best.program.id, ms: best.ms });
    } else if (runs.length) {
      const why = runs.find((r) => !r.ok)?.why || "Two programs disagree";
      say("Guard", `Stopped the code for ${nameOf(inv.supplier)}. ${why}. Handing over to the AI.`, { tone: "alert", supplier: inv.supplier, id });
    }

    let read;
    try { read = await readWithAgents(inv); } catch (e) {
      if (!(e instanceof AIUnavailable)) throw e;
      // A spot check is optional. Proven code does not have to wait for the AI to come back.
      if (best) return void decide(inv, { route: "code", ...best, program: best.program.id, ms: best.ms });
      return void emit("parked", { id, reason: e.message });
    }
    const ms = performance.now() - start;

    if (best && read.agreed) {
      const wrong = differences(read.value, best.value);
      if (wrong.length) {
        emit("retired", { program: best.program.id, why: `A spot check disagreed on ${wrong[0]}` });
        say("Checker", `A spot check disagreed with the code for ${nameOf(inv.supplier)} on ${wrong[0]}. That program is retired.`, { tone: "alert", supplier: inv.supplier, id });
        return void decide(inv, { ...read, route: "ai", ms, ok: false, checks: [...read.checks, { id: "audit", label: "Code and AI agree", ok: false, detail: `The code and the AI disagree on ${wrong[0]}` }] });
      }
      say("Checker", `Spot check passed: the code for ${nameOf(inv.supplier)} matches the AI.`, { supplier: inv.supplier, id });
      return void decide(inv, { ...read, route: "code", program: best.program.id, ms, audited: true });
    }
    const status = decide(inv, { ...read, route: "ai", ms, ok: read.agreed });
    // Suspicious or unconfirmed documents never become teaching material.
    if (status === "approved") await learn(inv, read, runs);
  }

  // ---- Learning from a verified reading -------------------------------------------------

  async function learn(inv, read, runs) {
    let coveredBy = null;
    // Code that got the right answer but stumbled over a harmless new line: remember that line.
    for (const r of runs) {
      const failed = r.checks.filter((c) => !c.ok);
      if (failed.length === 1 && failed[0].id === "unread" && !differences(r.value, read.value).length) {
        const fresh = r.unread.filter((l) => !r.program.known.includes(l));
        emit("widened", { program: r.program.id, lines: fresh });
        say("Checker", `The code was right after all. "${fresh[0]}" is now known text.`, { supplier: inv.supplier, id: inv.id });
        coveredBy = r.program.id;
      }
    }
    for (const p of programsOf(inv.supplier, "shadow")) {
      const got = attempt(p.source, inv.text, new Set(p.known));
      const wrong = got.ok ? differences(got.value, read.value) : [];
      if (got.ok && !wrong.length) {
        const live = p.agreed + 1 >= policy.shadowRuns;
        emit("shadowed", { program: p.id, live });
        coveredBy = p.id;
        if (live) say("Hotpath", `${nameOf(inv.supplier)} now runs on code. It matched the AI ${plural(p.agreed, "time")} in a row.`, { tone: "win", supplier: inv.supplier });
        const extra = live ? programsOf(inv.supplier, "live").slice(policy.maxPrograms) : [];
        for (const old of extra) emit("retired", { program: old.id, why: "Replaced by newer layouts" });
      } else if (wrong.length) {
        emit("retired", { program: p.id, why: `Disagreed with the AI on ${wrong[0]}` });
        say("Checker", `The trial program for ${nameOf(inv.supplier)} got ${wrong[0]} wrong. Back to the Builder.`, { tone: "alert", supplier: inv.supplier });
      }
    }
    emit("verified", { supplier: inv.supplier, id: inv.id, raw: read.raw, unread: read.unread, coveredBy });
    if (!coveredBy) await maybeBuild(inv.supplier);
  }

  const similar = (a, b) => {
    const both = a.filter((l) => b.includes(l)).length;
    return both / Math.max(1, new Set([...a, ...b]).size);
  };

  async function maybeBuild(supplier) {
    const sup = supplierOf(state, supplier);
    const alive = (x) => x.coveredBy && state.programs.get(x.coveredBy)?.status !== "retired";
    const newest = sup.examples.at(-1);
    // Only learn from invoices that look like the newest one, so a one-off never pollutes a program.
    const group = sup.examples.filter((x) => !alive(x) && similar(x.unread, newest.unread) >= policy.sameLayout).slice(-6);
    const rebuild = programsOf(supplier, "live", "shadow", "retired").length > 0;
    if (group.length < (rebuild ? policy.examplesToRebuild : policy.examplesToBuild)) return;
    if (sup.waitFor > 0) return; // backing off after a failed build

    const withText = (x) => ({ text: state.invoices.get(x.id).text, raw: x.raw });
    const examples = group.map(withText);
    const others = sup.examples.filter((x) => !group.includes(x)).slice(-8).map(withText);
    const known = [...new Set(group.flatMap((x) => x.unread))];
    emit("building", { supplier, on: true });
    say("Builder", `Writing code for ${nameOf(supplier)} from ${plural(examples.length, "verified invoice")}.`, { supplier });
    try { await build(supplier, { examples, others, known, covers: group.map((x) => x.id) }); } catch (e) {
      if (!(e instanceof AIUnavailable)) throw e;
      say("Builder", `Paused: ${e.message}. I will try again on the next invoice.`, { supplier });
    } finally { emit("building", { supplier, on: false }); }
  }

  async function build(supplier, { examples, others, known, covers }) {
    const bill = { on: "building" };
    const extra = [];
    let previous, failures = [];
    // With a real model there is one more round: if its drafts keep failing, plain pattern finding has a go.
    const rounds = policy.buildAttempts + (team.live ? 1 : 0);
    for (let round = 1; round <= rounds; round++) {
      const material = [...examples, ...extra], byAI = team.live && round <= policy.buildAttempts;
      let source;
      try {
        source = round <= policy.buildAttempts ? (await agent("build", { examples: material, previous, failures }, bill)).program : synthesise(material);
      } catch (e) {
        if (e instanceof AIUnavailable) throw e;
        return void giveUp(supplier, `Could not find a reliable pattern: ${e.message}`);
      }
      const verdict = judge(source, { examples, others, known: new Set(known) });
      if (verdict.ok) {
        const probe = await probeWithBreaker(source, examples.at(-1), new Set(known), bill);
        verdict.tests.push(...probe.tests);
        if (probe.failure) { verdict.ok = false; verdict.failures.push(probe.failure); }
      }
      if (verdict.ok) {
        const version = [...state.programs.values()].filter((p) => p.supplier === supplier).length + 1;
        emit("built", { id: `${supplier}-v${version}`, supplier, version, source, known, covers, rounds: round, author: byAI ? "AI" : "pattern finder", tests: verdict.tests });
        return void say("Breaker", `Version ${version} for ${nameOf(supplier)} survived ${plural(verdict.tests.length, "test")}. It now runs beside the AI on trial.`, { tone: "win", supplier });
      }
      const broken = verdict.tests.filter((t) => !t.ok).map((t) => t.name.toLowerCase());
      say("Breaker", `Broke draft ${round} for ${nameOf(supplier)} with: ${broken.slice(0, 3).join(", ") || "a surprise edit"}. Sending it back.`, { supplier });
      extra.push(...verdict.counterexamples.filter((c) => !examples.some((x) => x.text === c.text)).slice(0, 3));
      previous = source;
      failures = verdict.failures.slice(0, 3);
    }
    giveUp(supplier, `No draft passed after ${rounds} tries`);
  }

  /** Failed builds cost money, so each one doubles the number of invoices to wait before the next. */
  function giveUp(supplier, why) {
    emit("gaveup", { supplier });
    say("Builder", `${why}. The AI keeps reading ${nameOf(supplier)}, and I will try again after ${plural(supplierOf(state, supplier).waitFor, "more invoice")}.`, { supplier });
  }

  /** The Breaker agent's own ideas. Code that accepts an edited invoice must also have read it correctly. */
  async function probeWithBreaker(source, example, known, bill) {
    const tests = [];
    const { edits } = await agent("attack", { text: example.text, program: source }, bill);
    for (const { name, find, replace } of edits.slice(0, 2)) {
      if (!find || example.text.split(find).length !== 2 || find === replace) continue;
      const text = example.text.replace(find, () => replace);
      const got = attempt(source, text, known);
      if (!got.ok) { tests.push({ name: `Breaker: ${name}`, ok: true }); continue; }
      const wrong = provenObjections(text, got.raw, (await agent("check", { text, raw: got.raw }, bill)).wrong);
      tests.push({ name: `Breaker: ${name}`, ok: !wrong.length });
      if (wrong.length) return { tests, failure: `${name}: got ${wrong[0].field} wrong (${wrong[0].why}) on this document:\n${text}` };
    }
    return { tests };
  }

  // ---- Queueing: suppliers run side by side, each supplier's invoices stay in order ------

  function enqueue(id) {
    const { supplier } = state.invoices.get(id);
    const run = (chains.get(supplier) ?? Promise.resolve()).then(() => (closed ? undefined : handle(id))).catch((e) => {
      console.error(e);
      if (state.invoices.get(id).status !== "approved") {
        emit("decided", { id, status: "held", route: "ai", checks: [], reason: "Something went wrong inside Hotpath, so a person should look" });
      }
    });
    chains.set(supplier, run);
    return run;
  }

  /** Bank accounts come from the company's supplier records, never from an invoice. */
  function openAccounts() {
    for (const [supplier, account] of Object.entries(accounts)) {
      const clean = account.replace(/\s+/g, "").toUpperCase();
      if (!supplierOf(state, supplier).bankAccounts.includes(clean)) emit("account", { supplier, account: clean });
    }
  }

  return {
    state,
    submit({ supplier, from, text }) {
      if (!state.seq) openAccounts();
      const id = `i${state.invoices.size + 1}`;
      emit("received", { id, supplier, from, text });
      return { id, done: enqueue(id) };
    },
    setAI(on) {
      if (on === state.aiOn) return;
      emit("power", { on });
      const waiting = [...state.invoices.values()].filter((i) => i.status === "waiting");
      say("Hotpath", on ? `The AI is back.${waiting.length ? ` Catching up on ${plural(waiting.length, "waiting invoice")}.` : ""}` : "The AI is cut off. Suppliers that run on code carry on without it.", { tone: on ? "win" : "alert" });
      if (on) this.retryWaiting();
    },
    retryWaiting() { for (const i of state.invoices.values()) if (i.status === "waiting") { emit("working", { id: i.id, step: "Queued" }); enqueue(i.id); } },
    /** A person settles a held invoice. Approving one also accepts its bank account as genuine. */
    review(id, approve) {
      const inv = state.invoices.get(id);
      if (inv?.status !== "held") throw new Error("That invoice is not waiting for a decision");
      const readable = inv.value && !inv.checks.some((c) => !c.ok && !["bank", "duplicate", "instructions", "date_order"].includes(c.id));
      if (approve && !readable) throw new Error("This invoice could not be read reliably, so it can only be rejected");
      emit("decided", { id, status: approve ? "approved" : "rejected", route: inv.route, value: inv.value, raw: inv.raw, checks: inv.checks, ms: inv.ms, program: inv.program, reason: inv.reason, reviewed: true });
      say("You", `${approve ? "Approved" : "Rejected"} ${inv.value?.invoice_number ?? "an invoice"} from ${nameOf(inv.supplier)}.`, { supplier: inv.supplier, id });
    },
    async restore(events) {
      for (const e of events) apply(state, e);
      for (const sup of state.suppliers.values()) sup.building = false;
      for (const i of state.invoices.values()) if (["queued", "reading"].includes(i.status)) enqueue(i.id);
    },
    idle: async () => { let n; do { n = [...chains.values()]; await Promise.all(n); } while (n.some((p, i) => [...chains.values()][i] !== p)); },
    close() { closed = true; },
  };
}
