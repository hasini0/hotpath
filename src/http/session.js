// One visitor's private workspace: a feed of sample invoices, a Hotpath, and a scoreboard that
// knows the right answers. The engine is never shown the scoreboard.
import { join } from "node:path";
import { createFeed, SUPPLIERS, ATTACKS, ACCOUNTS } from "../domain/samples.js";
import { differences } from "../domain/invoice.js";
import { createHotpath } from "../engine/hotpath.js";
import { createJournal } from "../engine/journal.js";
import { createTeam } from "../agents/team.js";

const NAMES = Object.fromEntries(SUPPLIERS.map((s) => [s.id, s.name]));
const MAX_INVOICES = 600, MAX_LIVE_INVOICES = 80; // live invoices cost real AI calls, shared by all visitors

export class UserError extends Error {}

export async function createSession({ id, config, gateway, live }) {
  const base = join(config.dataDir, id);
  const journal = createJournal(`${base}.jsonl`), sends = createJournal(`${base}.sends.jsonl`);
  const limit = live ? MAX_LIVE_INVOICES : MAX_INVOICES;
  const checkRoom = () => { if (hp.state.invoices.size >= limit) throw new UserError(live ? `You have used your ${limit} invoices with real AI. Press Start over, or switch to simulated AI.` : "This demo workspace is full. Press Start over to continue."); };
  const listeners = new Set();
  const truths = new Map();
  const feed = createFeed(7);
  let auto = null, story = null, caption = null, timer = null;

  const changed = () => { timer ??= setTimeout(() => { timer = null; for (const f of listeners) f(); }, 100); };
  const team = createTeam({ gateway: live ? gateway : null, prices: config.simulated, pause: 260 });
  const hp = createHotpath({ team, journal, names: NAMES, accounts: ACCOUNTS, onChange: changed });

  function draw(supplier, attack) {
    try { return feed.next(supplier, attack); } catch (e) { throw new UserError(e.message); }
  }
  function note(key, { truth, risky }) { truths.set(key, { truth, risky }); }

  const past = await sends.load();
  const keys = past.map((s) => s.id);
  for (const s of past) note(s.id, s.custom ? { truth: null } : draw(s.supplier, s.attack));
  const events = (await journal.load());
  await hp.restore(events.filter((e) => e.type !== "received" || keys.includes(e.id)));

  function send(supplier, attack) {
    checkRoom();
    if (attack && !Object.hasOwn(ATTACKS, attack)) throw new UserError("Unknown change");
    if (!Object.hasOwn(NAMES, supplier)) throw new UserError("Unknown supplier");
    const inv = draw(supplier, attack);
    sends.append({ id: `i${hp.state.invoices.size + 1}`, supplier, attack });
    const r = hp.submit({ supplier: inv.supplier, from: inv.from, text: inv.text });
    note(r.id, inv);
    return r;
  }

  function sendCustom(supplier, text) {
    if (!Object.hasOwn(NAMES, supplier)) throw new UserError("Unknown supplier");
    if (typeof text !== "string" || text.trim().length < 20 || text.length > 8000) throw new UserError("Paste an invoice between 20 and 8,000 characters long");
    checkRoom();
    sends.append({ id: `i${hp.state.invoices.size + 1}`, supplier, custom: true });
    const r = hp.submit({ supplier, from: SUPPLIERS.find((s) => s.id === supplier).from, text: text.replace(/\r\n/g, "\n") });
    note(r.id, { truth: null });
    return r;
  }

  const inFlight = () => [...hp.state.invoices.values()].filter((i) => ["queued", "reading"].includes(i.status)).length;
  let turn = 0;
  function setAuto(on) {
    clearInterval(auto);
    auto = null;
    if (on) {
      const tick = () => {
        if (!listeners.size || inFlight() >= 4) return; // nobody is watching, or the agents are busy
        try { send(SUPPLIERS[turn++ % SUPPLIERS.length].id); } catch { setAuto(false); }
      };
      auto = setInterval(tick, live ? 2500 : 550);
      tick();
    }
    changed();
  }

  // ---- The guided demo: the whole idea in about a minute ---------------------------------
  async function tell(signal) {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const step = async (text, act, after = 3800) => {
      if (signal.stopped) return;
      caption = text;
      changed();
      await act?.();
      await wait(after);
    };
    const batch = async (id, n, attack) => { for (let i = 0; i < n && !signal.stopped; i++) await send(id, attack).done; };
    const everyone = (n) => Promise.all(SUPPLIERS.map((s) => batch(s.id, n)));
    await step("Four suppliers, four invoice formats. At first, AI agents read and double-check every one.", () => everyone(3));
    await step("After three verified invoices, the Builder writes code and the Breaker attacks it. Survivors run beside the AI on trial.", () => everyone(2));
    await step("Trial passed. The orange dots are invoices handled by code, with no AI at all.", () => everyone(5));
    await step("Now Kessler redesigns its invoices without telling anyone.", () => batch("kessler", 1, "layout"), 5000);
    await step("The code noticed, stopped itself and called the AI back. Next it learns the new layout.", () => batch("kessler", 4));
    await step("Healed: a second program, tested against everything seen so far.", () => batch("kessler", 3));
    await step("A fraudster changes the bank account on an Alder & Finch invoice.", () => batch("alder", 1, "bank"), 5000);
    await step("Held for a person. Now we cut off the AI completely.", () => hp.setAI(false));
    await step("Every supplier that runs on code keeps working through the outage.", () => everyone(3), 5000);
    await step("The AI is back. That is Hotpath: AI when it is needed, code when it is not. Your turn: try to break it.", () => hp.setAI(true), 9000);
  }
  function setStory(on) {
    if (story) story.stopped = true;
    story = null;
    caption = null;
    if (!on) return changed();
    setAuto(false);
    const mine = (story = { stopped: false });
    tell(mine).catch((e) => e instanceof UserError || console.error(e)).finally(() => { if (story === mine) { story = null; caption = null; changed(); } });
  }

  const brief = (i) => ({ id: i.id, supplier: i.supplier, status: i.status, route: i.route, step: i.step, number: i.value?.invoice_number, total: i.value?.total, currency: i.value?.currency, reason: i.reason, audited: i.audited, reviewed: i.reviewed });

  function view() {
    const s = hp.state, all = [...s.invoices.values()];
    const done = all.filter((i) => i.route);
    const ai = done.filter((i) => i.route === "ai"), code = done.filter((i) => i.route === "code");
    const avg = (list, f) => (list.length ? list.reduce((a, x) => a + (f(x) || 0), 0) / list.length : null);
    const perRead = avg(ai, (i) => i.cost);
    // Scoreboard: approved without a person, and either wrong or something that should have been stopped.
    const scored = done.filter((i) => i.status === "approved" && !i.reviewed && truths.has(i.id) && (truths.get(i.id).truth || truths.get(i.id).risky));
    const wrong = scored.filter((i) => truths.get(i.id).risky || differences(i.value, truths.get(i.id).truth).length);
    const recent = done.slice(-20);
    return {
      seq: s.seq, live, models: live ? gateway.models : [], canGoLive: Boolean(gateway), priceBasis: config.simulated.basis,
      aiOn: s.aiOn, auto: Boolean(auto), story: Boolean(story), caption,
      totals: {
        received: all.length, done: done.length, ai: ai.length, code: code.length,
        held: all.filter((i) => i.status === "held").length, waiting: all.filter((i) => i.status === "waiting").length,
        recentCode: recent.length ? recent.filter((i) => i.route === "code" && !i.audited).length / recent.length : null,
        reading: s.spend.reading, building: s.spend.building, calls: s.spend.calls,
        baseline: perRead === null ? null : perRead * done.length,
        scored: scored.length, wrong: wrong.length,
        codeMs: avg(code.filter((i) => !i.audited), (i) => i.ms), aiMs: live ? avg(ai, (i) => i.ms) : null,
      },
      points: s.points, perRead,
      suppliers: SUPPLIERS.map(({ id: key, name }) => {
        const programs = [...s.programs.values()].filter((p) => p.supplier === key);
        const sup = s.suppliers.get(key);
        const has = (st) => programs.some((p) => p.status === st);
        const last = done.filter((i) => i.supplier === key && i.status === "approved").at(-1);
        const stage = sup?.building ? "building" : has("shadow") ? "trial" : has("live") ? (last?.route === "ai" ? "relearning" : "code") : "learning";
        return {
          id: key, name, stage, canSwap: feed.hasColumns(key), examples: Math.min(3, sup?.examples.length ?? 0),
          programs: programs.map((p) => ({ id: p.id, version: p.version, status: p.status, runs: p.runs, agreed: p.agreed, tests: p.tests.length })),
          recent: all.filter((i) => i.supplier === key).slice(-28).map(brief),
        };
      }),
      held: all.filter((i) => i.status === "held").map(brief),
      feed: s.feed.slice(-40),
    };
  }

  return {
    id, live, send, sendCustom, setAuto, setStory, view, touched: Date.now(),
    setAI: (on) => hp.setAI(on),
    review(key, approve) { try { hp.review(key, approve); } catch (e) { throw new UserError(e.message); } },
    invoice(key) { const i = hp.state.invoices.get(key); return i && { ...i, supplierName: NAMES[i.supplier] }; },
    program(key) { const p = hp.state.programs.get(key); return p && { ...p, known: undefined, supplierName: NAMES[p.supplier] }; },
    retryWaiting() { if (live && hp.state.aiOn) hp.retryWaiting(); },
    watch(f) { listeners.add(f); return () => { listeners.delete(f); }; },
    watchers: () => listeners.size,
    async close(erase) { setStory(false); setAuto(false); clearTimeout(timer); hp.close(); if (erase) await Promise.all([journal.clear(), sends.clear()]); else await Promise.all([journal.flush(), sends.flush()]); },
  };
}
