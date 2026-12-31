// Simulated mode: a rule-based stand-in for the language model, so the whole system can be tried
// with no key and no cost. It reads invoices with a dictionary of common labels in English and
// German. It is clearly labelled on screen. Everything downstream of it is the real thing.
import { synthesise } from "./synth.js";

const NUM = "-?\\d[\\d.,]*\\d|\\d";
const DATE = "\\d{4}-\\d{2}-\\d{2}|\\d{1,2}[./]\\d{1,2}[./]\\d{2,4}|\\d{1,2} [A-Z][a-z]+ \\d{4}|[A-Z][a-z]+ \\d{1,2}, \\d{4}";
const ID = "[A-Z]{1,5}[-/]?\\d[\\w/-]*";
const BANK = "[A-Z]{2} ?\\d{2}(?: ?[A-Z\\d]{2,4}){2,7}";

const LABELS = {
  invoice_number: ["invoice (?:no|number|id|nr|ref)", "invoice_id", "rechnungsnummer", "rechnung nr", "belegnummer", "bill (?:no|number)?", "document (?:no|number)", "our invoice", "reference", "ref", "invoice", "rechnung"],
  invoice_date: ["invoice date", "rechnungsdatum", "belegdatum", "billing date", "issue date", "issued on", "issued", "dated", "date", "datum"],
  due_date: ["due date", "payment due(?: by)?", "zahlbar bis", "faellig am", "f\u00e4llig am", "pay by", "payable by", "payment deadline", "payment is due by", "due by", "due on", "due"],
  subtotal: ["subtotal", "sub-total", "zwischensumme", "nettobetrag", "netto", "net amount", "net", "goods", "charges"],
  tax: ["sales tax", "mwst", "umsatzsteuer", "vat", "gst", "taxes", "tax"],
  total: ["total due", "total to pay", "grand total", "gesamtbetrag", "endbetrag", "zu zahlen", "amount due", "amount payable", "balance due", "balance", "total amount", "total"],
  bank_account: ["bank account", "iban", "remit to", "konto", "pay into", "pay to", "wire to", "account no", "account"],
};
const VALUE = { invoice_number: ID, invoice_date: DATE, due_date: DATE, bank_account: BANK, subtotal: NUM, tax: NUM, total: NUM };
const GAP = { subtotal: 1, tax: 1, total: 1 };

function find(lines, field) {
  for (const label of LABELS[field]) {
    const money = GAP[field];
    const re = new RegExp(`(?<![\\p{L}-])(?:${label})(?![\\p{L}])${money ? "(?:\\s*(?:at\\s*)?\\d+\\s*%)?[^\\d\\n-]{0,24}?" : "[\\s:=.#]*"}(?<![\\p{L}\\d])(${VALUE[field]})(?![\\p{L}\\d])`, "iu");
    for (const [n, line] of lines.entries()) {
      const same = re.exec(line);
      if (same) return { value: same[1], n };
      if (new RegExp(`^\\s*(?:${label})\\s*:?\\s*$`, "iu").test(line)) {
        const below = new RegExp(`^\\s*(${VALUE[field]})\\s*$`, "u").exec(lines[n + 1] ?? "");
        if (below) return { value: below[1], n: n + 1 };
      }
    }
  }
  return null;
}

const toNumber = (t, eu) => Number(eu ? t.replace(/\./g, "").replace(",", ".") : t.replace(/,/g, ""));

function readRows(lines, eu) {
  const heading = lines.map((l) => ({ q: l.search(/\b(qty|quantity|menge|units|anzahl)\b/i), u: l.search(/\b(unit price|price|einzelpreis|preis|each|rate)\b/i) })).find((h) => h.q >= 0 && h.u >= 0);
  const rows = [];
  for (const line of lines) {
    const nums = [...line.matchAll(new RegExp(`(?<![\\p{L}\\d.,])(${NUM})(?![\\p{L}\\d])`, "gu"))].map((m) => ({ t: m[1], a: m.index, v: toNumber(m[1], eu) }));
    if (nums.length < 3 || !/\p{L}{2}/u.test(line)) continue;
    let hit = null;
    const late = [...nums].reverse(); // numbers inside a description come first, so prefer later ones
    for (const amount of late) for (const x of late) for (const y of late) {
      if (hit || x === y || x === amount || y === amount || x.a > y.a) continue;
      if (!/[.,]\d{2}$/.test(amount.t) || Math.abs(x.v * y.v - amount.v) > 0.011) continue;
      hit = { x, y, amount };
    }
    if (!hit) continue;
    let [quantity, price] = [hit.x, hit.y];
    if (heading ? heading.u < heading.q : /[.,]\d{2}$/.test(hit.x.t) && !/[.,]\d{2}$/.test(hit.y.t)) [quantity, price] = [price, quantity];
    // The description is the longest stretch of text once the three numbers and separators are gone.
    let rest = line.split("");
    for (const n of [quantity, price, hit.amount]) rest.fill("\u0001", n.a, n.a + n.t.length);
    const description = rest.join("").replace(/^\s*(\d+\s*\||[*•-])\s*/, "").split(/\u0001|\s*[|;@=\[\]]\s*|\s+--\s+|:\s|\s{2,}|[£$€]/)
      .map((s) => s.trim().replace(/^x\s+/, "").replace(/\s+(x|at|ea|each,?)$/, "").trim())
      .filter((s) => !/^(x|at|ea|each,?)$/.test(s)).sort((a, b) => b.length - a.length)[0];
    rows.push({ description, quantity: quantity.t, unit_price: price.t, amount: hit.amount.t });
  }
  return rows;
}

export function readInvoice(text) {
  const lines = text.split("\n");
  const amounts = [...text.matchAll(/(?<![\d.,])\d[\d.,]*[.,]\d{2}(?![\d.,]*\d)/g)].map((m) => m[0]);
  const eu = amounts.filter((a) => a.at(-3) === ",").length > amounts.length / 2;
  const got = Object.fromEntries(Object.keys(LABELS).map((k) => [k, find(lines, k)]));
  const code = /\b(USD|EUR|GBP|INR)\b|[$£€₹]/;
  const currency = (code.exec(lines[got.total?.n] ?? "") ?? code.exec(text) ?? [""])[0];

  let adjustment = "";
  if (got.subtotal && got.tax) {
    for (let n = got.subtotal.n + 1; n < got.tax.n; n++) {
      const m = new RegExp(`\\p{L}[^\\d-]*?(${NUM})\\s*(?:USD|EUR|GBP)?\\s*$`, "u").exec(lines[n]);
      if (m) adjustment = m[1];
    }
  }
  const slashes = [got.invoice_date, got.due_date].map((d) => /^(\d{1,2})[/](\d{1,2})[/]/.exec(d?.value ?? "")).filter(Boolean);
  const order = /^\d{4}/.test(got.invoice_date?.value ?? "") ? "YMD"
    : slashes.some((s) => s[1] > 12) ? "DMY" : slashes.some((s) => s[2] > 12) || (slashes.length && /USD|\$/.test(currency)) ? "MDY" : "DMY";
  return {
    number_format: eu ? "1.234,56" : "1,234.56", date_order: order, currency, adjustment,
    ...Object.fromEntries(Object.entries(got).map(([k, v]) => [k, v?.value ?? ""])),
    lines: readRows(lines, eu),
  };
}

export const simulated = {
  read: ({ text }) => readInvoice(text),
  check: ({ text, raw }) => {
    const mine = readInvoice(text);
    const wrong = Object.keys(mine).filter((k) => k !== "lines" && mine[k] !== raw[k]);
    if (JSON.stringify(mine.lines) !== JSON.stringify(raw.lines)) wrong.push("lines");
    return { wrong: wrong.map((field) => ({ field, should_be: typeof mine[field] === "string" && field !== "number_format" ? mine[field] : "", why: "a second reading gave a different value" })) };
  },
  build: ({ examples }) => ({ program: synthesise(examples) }),
  attack: () => ({ edits: [] }),
};
