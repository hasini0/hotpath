// All state is a fold over an append-only list of events. The same function rebuilds a session
// from disk after a restart, so there is only one way for anything to change.
export const emptyState = () => ({
  seq: 0, aiOn: true, invoices: new Map(), programs: new Map(), suppliers: new Map(), feed: [], points: [],
  spend: { reading: 0, building: 0, calls: 0, tokens: 0 },
});

export function supplierOf(state, id) {
  if (!state.suppliers.has(id)) state.suppliers.set(id, { id, bankAccounts: [], seen: new Map(), examples: [], building: false, failures: 0, waitFor: 0 });
  return state.suppliers.get(id);
}

const FOLD = {
  account(s, e) { supplierOf(s, e.supplier).bankAccounts.push(e.account); },
  received(s, e) { s.invoices.set(e.id, { id: e.id, supplier: e.supplier, from: e.from, text: e.text, at: e.t, status: "queued" }); },
  working(s, e) { Object.assign(s.invoices.get(e.id), { status: "reading", step: e.step }); },
  parked(s, e) { Object.assign(s.invoices.get(e.id), { status: "waiting", reason: e.reason }); },
  decided(s, e) {
    const inv = s.invoices.get(e.id);
    const { type, t, seq, ...result } = e;
    Object.assign(inv, result, { step: undefined, decidedAt: e.t });
    if (!e.reviewed) s.points.push(s.spend.reading + s.spend.building);
    const sup = supplierOf(s, inv.supplier);
    if (e.value && e.status === "approved") sup.seen.set(e.value.invoice_number, e.id);
    // Only a person can put a new bank account on file.
    if (e.reviewed && e.status === "approved" && !sup.bankAccounts.includes(e.value.bank_account)) sup.bankAccounts.push(e.value.bank_account);
  },
  spent(s, e) {
    s.spend[e.on] += e.cost;
    s.spend.calls += e.calls;
    s.spend.tokens += e.tokens;
    const inv = s.invoices.get(e.id);
    if (inv && e.on === "reading") inv.cost = (inv.cost ?? 0) + e.cost;
  },
  verified(s, e) {
    const sup = supplierOf(s, e.supplier);
    sup.examples.push({ id: e.id, raw: e.raw, unread: e.unread, coveredBy: e.coveredBy ?? null });
    if (sup.examples.length > 40) sup.examples.shift();
    if (!e.coveredBy && sup.waitFor) sup.waitFor--;
  },
  building(s, e) { supplierOf(s, e.supplier).building = e.on; },
  gaveup(s, e) { const sup = supplierOf(s, e.supplier); sup.failures++; sup.waitFor = 2 ** sup.failures; },
  built(s, e) {
    Object.assign(supplierOf(s, e.supplier), { failures: 0, waitFor: 0 });
    const { type, t, seq, ...p } = e;
    s.programs.set(p.id, { ...p, at: e.t, status: "shadow", agreed: 0, runs: 0 });
    for (const x of supplierOf(s, p.supplier).examples) if (p.covers.includes(x.id)) x.coveredBy = p.id;
  },
  shadowed(s, e) { const p = s.programs.get(e.program); p.agreed++; if (e.live) p.status = "live"; },
  ran(s, e) { const p = s.programs.get(e.program); p.runs++; p.lastUsed = e.seq; },
  widened(s, e) { s.programs.get(e.program).known.push(...e.lines); },
  retired(s, e) { Object.assign(s.programs.get(e.program), { status: "retired", retiredWhy: e.why }); },
  power(s, e) { s.aiOn = e.on; },
  said(s, e) { s.feed.push({ seq: e.seq, t: e.t, who: e.who, text: e.text, tone: e.tone, supplier: e.supplier, id: e.id }); if (s.feed.length > 120) s.feed.shift(); },
};

export function apply(state, event) {
  state.seq = event.seq;
  FOLD[event.type](state, event);
  return state;
}
