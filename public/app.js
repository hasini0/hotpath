// The dashboard. It holds no logic of its own: the server streams the current picture and this draws it.
const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...kids) => {
  const { data, ...rest } = props;
  const node = Object.assign(document.createElement(tag), rest);
  Object.assign(node.dataset, data);
  node.append(...kids.filter((k) => k !== null && k !== undefined && k !== false));
  return node;
};
const svg = (tag, attrs = {}, text) => {
  const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const k in attrs) node.setAttribute(k, attrs[k]);
  if (text !== undefined) node.textContent = text;
  return node;
};

const store = { get: (k) => { try { return localStorage.getItem(k); } catch { return null; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } } };
let sid = store.get("hotpath");
if (!sid) store.set("hotpath", (sid = crypto.randomUUID()));
// Real AI is slow and shared by all visitors, so the page opens in simulated mode and says so.
let sim = store.get("hotpath-sim") !== "0";
const url = (path) => `/api/${path}?s=${sid}${sim ? "&sim=1" : ""}`;

let view = null, target = "alder", attacks = {}, stream;

async function call(path, body) {
  try {
    const res = await fetch(url(path), body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error);
    return data;
  } catch (e) { toast(e.message || "The server did not answer"); return null; }
}
let toastTimer;
function toast(text) {
  $("toast").textContent = text;
  $("toast").hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $("toast").hidden = true; }, 5000);
}

const usd = (n) => (n === 0 ? "$0" : n < 0.1 ? `$${n.toFixed(4)}` : `$${n.toFixed(2)}`);
const money = (cents, currency) => new Intl.NumberFormat("en-US", { style: "currency", currency }).format(cents / 100);
const plural = (n, one) => `${n} ${one}${n === 1 ? "" : "s"}`;
const STATUS = { queued: "Queued", reading: "In progress", waiting: "Waiting for the AI", approved: "Approved", held: "Held for a person", rejected: "Rejected" };

// ---- Main picture --------------------------------------------------------------------------

function draw() {
  const t = view.totals;
  $("mode").textContent = view.live ? `Real AI: ${view.models[0]}` : view.canGoLive ? "Simulated AI · Try real AI" : "Simulated AI";
  $("ai").checked = view.aiOn;
  $("aiText").textContent = view.aiOn ? "AI is on" : "AI is cut off";
  $("share").textContent = `${Math.round((t.recentCode ?? 0) * 100)}%`;
  $("shareN").textContent = Math.min(20, t.done) || 20;
  $("wrong").textContent = t.scored ? `${t.wrong} of ${t.scored}` : "–";
  $("cost").textContent = t.baseline ? `${usd(t.reading + t.building)}${view.live ? "" : " est."}` : "–";
  $("speed").textContent = t.codeMs === null ? "–" : `${t.codeMs.toFixed(1)} ms${t.aiMs ? ` (AI: ${(t.aiMs / 1000).toFixed(1)} s)` : ""}`;
  $("story").textContent = view.story ? "Stop the demo" : "Watch the one-minute demo";
  $("auto").textContent = view.auto ? "Pause invoices" : "Send invoices myself";
  $("auto").disabled = view.story;
  if ($("caption").textContent !== (view.caption ?? "")) $("caption").textContent = view.caption ?? "";
  $("caption").hidden = !view.caption;
  drawLanes();
  drawTargets();
  drawFeed();
  drawChart();
}

function stageText(s) {
  const trial = s.programs.findLast((p) => p.status === "shadow");
  if (s.stage === "code") return "Runs on code";
  if (s.stage === "building") return "Writing and attacking new code";
  if (s.stage === "trial") return `On trial: matched the AI ${trial.agreed} of 2`;
  if (s.stage === "relearning") return "Something changed. AI is back in";
  return s.examples ? `Learning: ${s.examples} of 3 verified` : "AI has not read anything yet";
}

function dotFor(i) {
  const cls = i.status === "held" ? "held" : i.status === "rejected" ? "rejected" : i.status === "waiting" ? "waiting" : i.route && i.status === "approved" ? i.route : "busy";
  const label = `${i.number ?? "Invoice"}: ${i.step ?? STATUS[i.status]}${i.route && i.status === "approved" ? (i.route === "code" ? " by code" : ", read by AI") : ""}`;
  return el("button", { title: label, ariaLabel: label, data: { invoice: i.id } }, el("i", { className: `dot ${cls}`, textContent: cls === "held" ? "!" : "" }));
}

/** Rebuilds a container but keeps keyboard focus on the same item. */
function refill(box, kids, key) {
  const focused = box.contains(document.activeElement) ? document.activeElement.dataset[key] : null;
  box.replaceChildren(...kids);
  if (focused) box.querySelector(`[data-${key}="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
}

function drawLanes() {
  const box = $("lanes");
  if (!box.children.length) {
    box.append(...view.suppliers.map((s) => el("div", { className: "lane", id: `lane-${s.id}` },
      el("div", {}, el("h3", { textContent: s.name }), el("p", { className: "stage" })),
      el("div", {}, el("div", { className: "track-dots" }), el("div", { className: "programs" })))));
  }
  const fit = Math.max(8, Math.floor((box.querySelector(".track-dots").clientWidth || 400) / 20));
  for (const s of view.suppliers) {
    const lane = $(`lane-${s.id}`);
    lane.dataset.stage = s.stage;
    lane.querySelector(".stage").textContent = stageText(s);
    refill(lane.querySelector(".track-dots"), s.recent.length ? s.recent.slice(-fit).map(dotFor) : [el("span", { className: "empty", textContent: "No invoices yet" })], "invoice");
    refill(lane.querySelector(".programs"), s.programs.slice(-4).map((p) => el("button", {
      className: p.status, data: { program: p.id }, title: "See the code",
      textContent: `v${p.version} · ${p.status === "live" ? `used ${plural(p.runs, "time")}` : p.status === "shadow" ? "on trial" : "retired"}`,
    })), "program");
  }
}

function drawTargets() {
  refill($("targets"), view.suppliers.map((s) => el("button", { textContent: s.name.split(" ")[0], title: s.name, ariaPressed: String(s.id === target), data: { target: s.id } })), "target");
  const s = view.suppliers.find((x) => x.id === target);
  for (const b of $("attacks").children) {
    const off = (b.dataset.attack === "columns" && !s.canSwap) || (b.dataset.attack === "duplicate" && !s.recent.length);
    b.disabled = off;
  }
}

function drawFeed() {
  const list = $("feed");
  const newest = view.feed.at(-1)?.seq ?? 0;
  if (list.dataset.newest === String(newest)) return;
  list.dataset.newest = newest;
  list.replaceChildren(...(view.feed.length ? view.feed.toReversed().map((f) => el("li", { className: f.tone ?? "" }, el("b", { textContent: f.who }), f.text))
    : [el("li", { className: "none", textContent: "Nothing yet. Start the demo or send some invoices." })]));
}

// ---- Cost chart ----------------------------------------------------------------------------

let hoverAt = null;
function drawChart() {
  const box = $("plot"), actual = view.points, per = view.perRead;
  if (actual.length < 2 || per === null) {
    box.replaceChildren(el("div", { className: "none", textContent: "The two lines start together, then split once code takes over." }));
    $("chartNote").textContent = "";
    $("table").replaceChildren();
    return;
  }
  const n = actual.length, base = actual.map((_, i) => per * (i + 1));
  const W = box.clientWidth || 700, H = 230, L = 58, R = 70, T = 12, B = 30;
  const max = Math.max(base[n - 1], ...actual);
  const step = [1, 2, 2.5, 5, 10].map((m) => m * 10 ** Math.floor(Math.log10(max / 3))).find((s) => max / s <= 4) ?? max / 3;
  const top = Math.ceil(max / step) * step;
  const x = (i) => L + ((W - L - R) * i) / (n - 1), y = (v) => H - B - ((H - T - B) * v) / top;
  const path = (vals) => vals.map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(1)} ${y(v).toFixed(1)}`).join("");
  const root = svg("svg", { viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": `After ${n} invoices: AI for every invoice would cost ${usd(base[n - 1])}, Hotpath cost ${usd(actual[n - 1])}` });
  for (let v = 0; v <= top + step / 2; v += step) {
    root.append(svg("line", { x1: L, x2: W - R, y1: y(v), y2: y(v), stroke: "#e3e8ec" }), svg("text", { x: L - 8, y: y(v) + 4, "text-anchor": "end" }, v === 0 ? "$0" : `$${Number(v.toPrecision(2))}`));
  }
  root.append(svg("text", { x: L, y: H - 8 }, "Invoice 1"), svg("text", { x: W - R, y: H - 8, "text-anchor": "end" }, `Invoice ${n}`));
  for (const [vals, color] of [[base, "#257de0"], [actual, "#f47230"]]) root.append(svg("path", { d: path(vals), fill: "none", stroke: color, "stroke-width": 2, "stroke-linejoin": "round" }));
  if (Math.abs(y(base[n - 1]) - y(actual[n - 1])) > 16) {
    root.append(svg("text", { x: W - R + 8, y: y(base[n - 1]) + 4, class: "end" }, usd(base[n - 1])), svg("text", { x: W - R + 8, y: y(actual[n - 1]) + 4, class: "end" }, usd(actual[n - 1])));
  }
  const kids = [root];
  if (hoverAt !== null) {
    const i = Math.max(0, Math.min(n - 1, Math.round(((hoverAt - L) / (W - L - R)) * (n - 1))));
    root.append(svg("line", { x1: x(i), x2: x(i), y1: T, y2: H - B, stroke: "#53616e" }));
    for (const [v, c] of [[base[i], "#257de0"], [actual[i], "#f47230"]]) root.append(svg("circle", { cx: x(i), cy: y(v), r: 5, fill: c, stroke: "#fff", "stroke-width": 2 }));
    const tip = el("div", { className: "tip" }, `After invoice ${i + 1}`,
      el("div", {}, el("i", { className: "line ai" }), el("b", { textContent: usd(base[i]) }), "AI for every invoice"),
      el("div", {}, el("i", { className: "line code" }), el("b", { textContent: usd(actual[i]) }), "Hotpath"));
    tip.style.top = "8px";
    if (x(i) > W / 2) tip.style.right = `${W - x(i) + 12}px`; else tip.style.left = `${x(i) + 12}px`;
    kids.push(tip);
  }
  box.replaceChildren(...kids);
  $("chartNote").textContent = view.live ? "Measured from the tokens each call used. The blue line is the average cost of an AI-read invoice, times the number of invoices."
    : `Estimated: simulated mode counts the text of the real prompts and prices it at ${view.priceBasis} rates. The blue line is the average cost of an AI-read invoice, times the number of invoices.`;
  const every = Math.max(1, Math.ceil(n / 10));
  const rows = [...new Set([...Array.from({ length: Math.ceil(n / every) }, (_, i) => i * every), n - 1])];
  $("table").replaceChildren(el("table", {}, el("tr", {}, ...["After invoice", "AI for every invoice", "Hotpath"].map((h) => el("th", { textContent: h }))),
    ...rows.map((i) => el("tr", {}, ...[i + 1, usd(base[i]), usd(actual[i])].map((c) => el("td", { textContent: c }))))));
}
$("plot").addEventListener("pointermove", (e) => { hoverAt = e.clientX - $("plot").getBoundingClientRect().left; if (view) drawChart(); });
$("plot").addEventListener("pointerleave", () => { hoverAt = null; if (view) drawChart(); });

// ---- Detail sheets -------------------------------------------------------------------------

function openSheet(title, sub, ...content) {
  const close = el("button", { textContent: "Close" });
  close.onclick = () => $("sheet").close();
  $("sheetBody").replaceChildren(el("div", { className: "sheet-head" }, el("div", {}, el("h2", { id: "sheetTitle", textContent: title }), sub && el("p", { textContent: sub })), close), ...content);
  if (!$("sheet").open) $("sheet").showModal();
}
$("sheet").addEventListener("click", (e) => { if (e.target === $("sheet")) $("sheet").close(); });

/** The document with every value that was read highlighted. */
function paper(inv) {
  const box = el("pre", { className: `paper ${inv.route === "code" ? "code" : ""}`, tabIndex: 0 });
  const raw = inv.raw;
  if (!raw) { box.textContent = inv.text; return box; }
  const on = new Uint8Array(inv.text.length);
  const paint = (text, offset, value) => {
    if (!value || typeof value !== "string") return;
    for (let at = text.indexOf(value); at >= 0; at = text.indexOf(value, at + value.length)) {
      const before = text[at - 1] ?? " ", after = text[at + value.length] ?? " ";
      if (!(/[\p{L}\d]/u.test(before) && /[\p{L}\d]/u.test(value[0])) && !(/[\p{L}\d]/u.test(after) && /[\p{L}\d]/u.test(value.at(-1)))) on.fill(1, offset + at, offset + at + value.length);
    }
  };
  for (const k of ["invoice_number", "invoice_date", "due_date", "bank_account", "subtotal", "adjustment", "tax", "total", "currency"]) paint(inv.text, 0, raw[k]);
  let at = 0;
  for (const row of inv.text.split("\n")) {
    for (const l of raw.lines ?? []) if (l.description && row.includes(l.description) && row.includes(l.amount)) for (const v of Object.values(l)) paint(row, at, v);
    at += row.length + 1;
  }
  for (let i = 0; i < inv.text.length;) {
    let j = i;
    while (j < inv.text.length && on[j] === on[i]) j++;
    const part = inv.text.slice(i, j);
    box.append(on[i] ? el("mark", { textContent: part }) : part);
    i = j;
  }
  return box;
}

async function showInvoice(id) {
  const inv = await call(`invoice/${id}`);
  if (!inv) return;
  const how = inv.route === "code" ? `Handled by code in ${inv.audited ? "a spot check with the AI" : `${inv.ms.toFixed(1)} ms, no AI`}` : inv.route === "ai" ? "Read by one agent, checked by another" : STATUS[inv.status];
  const verdict = el("div", { className: `verdict ${inv.status}` }, el("strong", { textContent: STATUS[inv.status] }), inv.value ? ` · ${money(inv.value.total, inv.value.currency)}` : "", inv.reason && inv.status !== "approved" ? el("p", { textContent: `${inv.reason}.` }) : null);
  if (inv.status === "held") {
    const readable = inv.value && !inv.checks.some((c) => !c.ok && !["bank", "duplicate", "instructions", "date_order"].includes(c.id));
    const act = (approve) => async () => { if (await call("review", { id, approve })) showInvoice(id); };
    const yes = el("button", { textContent: "Approve payment", disabled: !readable }), no = el("button", { textContent: "Reject" });
    yes.onclick = act(true); no.onclick = act(false);
    verdict.append(el("div", { className: "row" }, no, yes));
  }
  const again = el("button", { textContent: "Edit and send again" });
  again.onclick = () => editor(inv.supplier, inv.text);
  openSheet(inv.value?.invoice_number ?? "Invoice", `${inv.supplierName}. ${how}.`, el("div", { className: "two" }, paper(inv),
    el("div", {}, verdict, inv.checks && el("ul", { className: "checks" }, ...inv.checks.map((c) => el("li", { className: c.ok ? "ok" : "no" }, c.label, !c.ok && c.detail ? el("span", { textContent: c.detail }) : null))), el("p", { className: "row", style: "margin-top:14px" }, again))));
}

async function showProgram(id) {
  const p = await call(`program/${id}`);
  if (!p) return;
  const state = p.status === "live" ? "In use" : p.status === "shadow" ? "On trial beside the AI" : `Retired. ${p.retiredWhy}`;
  openSheet(`${p.supplierName}, version ${p.version}`, `${state}. Written by ${p.author === "AI" ? "the Builder agent" : "pattern finding, without a language model"}, accepted on draft ${p.rounds}.`,
    el("div", { className: "two" }, el("pre", { className: "paper", tabIndex: 0, textContent: p.source }),
      el("div", {}, el("h3", { textContent: `Passed ${p.tests.length} tests` }), el("ul", { className: "checks" }, ...p.tests.map((t) => el("li", { className: t.ok ? "ok" : "no", textContent: t.name }))))));
}

function editor(supplier, text) {
  const box = el("textarea", { className: "paper", id: "custom", value: text, spellcheck: false, maxLength: 8000 });
  box.style.whiteSpace = "pre";
  const go = el("button", { className: "primary", textContent: "Send it" });
  go.onclick = async () => {
    const r = await call("custom", { supplier, text: box.value });
    if (!r) return;
    go.disabled = true;
    go.textContent = "Reading…";
    for (let i = 0; i < 300 && $("sheet").open; i++) {
      const inv = await call(`invoice/${r.id}`);
      if (!inv || !["queued", "reading"].includes(inv.status)) break;
      await new Promise((f) => setTimeout(f, 200));
    }
    if ($("sheet").open) showInvoice(r.id);
  };
  openSheet("Edit an invoice", `It arrives as if ${view.suppliers.find((s) => s.id === supplier).name} sent it. Change anything you like.`, el("label", { className: "field", htmlFor: "custom", textContent: "Invoice text" }), box, el("div", { className: "row", style: "margin-top:14px" }, go));
}

$("mode").onclick = () => {
  const switcher = el("button", { textContent: view.live ? "Switch to simulated AI" : "Start again with real AI" });
  switcher.onclick = () => { $("sheet").close(); useAI(!view.live); };
  openSheet(view.live ? "Real AI" : "Simulated AI", null,
    el("p", { textContent: view.live ? `The agents are real language models (${view.models.join(", then ")}). Costs are measured from the tokens each call used.`
      : "The language model is replaced by simple reading rules, so anyone can try Hotpath for free. Costs are estimates, and each AI step pauses briefly so you can follow along. The code writing, tests, sandbox, guards, trials and healing are all real." }),
    view.canGoLive && el("p", { textContent: "With real AI each invoice takes about 10 to 20 seconds until its code is written, and longer when other visitors are using it. Your text goes to the AI provider, so never paste a real invoice." }),
    view.canGoLive ? el("div", { className: "row", style: "margin-top:14px" }, switcher) : null);
};

// ---- Buttons and live connection -----------------------------------------------------------

document.addEventListener("click", (e) => {
  const d = e.target.closest("button")?.dataset ?? {};
  if (d.invoice) showInvoice(d.invoice);
  if (d.program) showProgram(d.program);
  if (d.target) { target = d.target; drawTargets(); }
  if (d.attack) call("send", { supplier: target, attack: d.attack });
});
$("story").onclick = async () => {
  // The guided demo is timed for simulated AI. With a real model it would take many minutes.
  if (view.live) { await useAI(false); toast("The guided demo uses simulated AI, so it fits in a minute"); }
  call("story", { on: !view.story });
};
$("auto").onclick = () => call("auto", { on: !view.auto });
$("ai").onchange = (e) => call("ai", { on: e.target.checked });
$("reset").onclick = () => restart(!sim);
$("edit").onclick = async () => {
  const last = view.suppliers.find((s) => s.id === target).recent.at(-1);
  if (!last) return toast("Send this supplier at least one invoice first");
  const inv = await call(`invoice/${last.id}`);
  if (inv) editor(target, inv.text);
};
function useAI(real) { sim = !real; store.set("hotpath-sim", sim ? "1" : "0"); return restart(real); }
async function restart(live) { if (await call("reset", { live })) connect(); }

function connect() {
  stream?.close();
  stream = new EventSource(url("stream"));
  stream.onmessage = (e) => { view = JSON.parse(e.data); draw(); };
}
new ResizeObserver(() => view && draw()).observe($("plot"));
attacks = (await call("attacks")) ?? {};
$("attacks").append(...Object.entries(attacks).map(([id, a]) => el("button", { data: { attack: id } }, a.title, el("span", { textContent: a.blurb }))));
connect();
