// The test bench. New code has to survive this before it touches a real invoice.
// A trial never needs an answer key written by hand: each edit changes a verified invoice in a
// way whose effect is known, so the right answer is known too.
import { formatMoney, normalise, differences, toCents, parseNumber } from "../domain/invoice.js";
import { inspect, occurrences } from "./guards.js";
import { runProgram } from "./sandbox.js";

const swapAll = (text, from, to) => {
  let out = text;
  for (const [a, b] of occurrences(text, from).reverse()) out = out.slice(0, a) + to + out.slice(b);
  return out;
};
const rowOf = (text, item) => text.split("\n").find((l) => occurrences(l, item.description).length && occurrences(l, item.amount).length);
const once = (text, v) => occurrences(text, v).length === 1;

/** Edits of one verified invoice. `raw` is the new right answer; without it, the code must refuse. */
export function mutations({ text, raw }) {
  const out = [];
  const item = raw.lines[0], row = rowOf(text, item), f = raw.number_format;
  const longer = raw.invoice_number.replace(/\d+$/, (d) => String(Number(d.slice(-4)) + 3).padStart(d.length + 1, "7"));
  out.push({ name: "Longer invoice number", text: swapAll(text, raw.invoice_number, longer), raw: { ...raw, invoice_number: longer } });
  out.push({ name: "Stray spaces", text: text.split("\n").map((l) => (l ? `  ${l}  ` : l)).join("\n"), raw });
  if (row) {
    const odd = "Cable 2.5 mm, 10-pack (blue)";
    out.push({ name: "Awkward description", text: text.replace(row, () => swapAll(row, item.description, odd)), raw: { ...raw, lines: [{ ...item, description: odd }, ...raw.lines.slice(1)] } });
    if (raw.lines.length > 1) out.push({ name: "Missing item row", text: text.replace(`${row}\n`, "") });
    const unit = 1234567, amount = Math.round(parseNumber(item.quantity, f) * unit), extra = amount - toCents(item.amount, f);
    const big = { unit_price: formatMoney(unit, f), amount: formatMoney(amount, f) };
    const sub = formatMoney(toCents(raw.subtotal, f) + extra, f), total = formatMoney(toCents(raw.total, f) + extra, f);
    if (item.unit_price !== item.amount && once(row, item.unit_price) && once(row, item.amount) && raw.subtotal !== raw.total && ![raw.subtotal, raw.total].includes(item.amount)) {
      const grown = swapAll(swapAll(row, item.amount, big.amount), item.unit_price, big.unit_price);
      out.push({
        name: "Very large amounts",
        text: swapAll(swapAll(text.replace(row, () => grown), raw.subtotal, sub), raw.total, total),
        raw: { ...raw, subtotal: sub, total, lines: [{ ...item, ...big }, ...raw.lines.slice(1)] },
      });
    }
  }
  out.push({ name: "Wrong total", text: swapAll(text, raw.total, formatMoney(toCents(raw.total, f) + 10000, f)) });
  const at = text.split("\n").findIndex((l) => occurrences(l, raw.total).length);
  const lines = text.split("\n");
  lines.splice(at, 0, `Express handling ${formatMoney(3500, f)}`);
  out.push({ name: "Unknown extra charge", text: lines.join("\n") });
  return out;
}

/** Runs a program on one document. Never throws: a crash is just a failed reading. */
export function attempt(source, text, known) {
  const start = performance.now();
  let raw, result;
  try {
    raw = runProgram(source, text);
    result = inspect(text, raw, known);
  } catch (e) {
    result = { ok: false, checks: [{ id: "runs", label: "The program ran", ok: false, detail: e.message }] };
  }
  return { ...result, raw, ms: performance.now() - start, why: result.checks.find((c) => !c.ok)?.detail ?? "" };
}

/**
 * Every verified example must come out right; every edit must come out right or be refused as
 * expected; every other verified invoice of this supplier must be right or refused, never wrong.
 */
export function judge(source, { examples, others, known }) {
  const tests = [], failures = [], counterexamples = [];
  const expectRight = (name, text, raw, optional) => {
    const got = attempt(source, text, optional === "edit" ? undefined : known);
    const wrong = got.ok ? differences(got.value, normalise(raw)) : [];
    const ok = got.ok ? !wrong.length : optional === "other";
    tests.push({ name, ok });
    if (ok) return;
    counterexamples.push({ text, raw });
    failures.push(`${name}: ${got.ok ? `wrong ${wrong.join(", ")}` : got.why}. The document was:\n${text}\nThe correct result is ${JSON.stringify(raw)}`);
  };
  examples.forEach((x, i) => expectRight(`Verified invoice ${i + 1}`, x.text, x.raw));
  others.forEach((x, i) => expectRight(`Other layout ${i + 1}`, x.text, x.raw, "other"));
  for (const m of mutations(examples.at(-1))) {
    if (m.raw) { expectRight(m.name, m.text, m.raw, "edit"); continue; }
    const got = attempt(source, m.text, known);
    tests.push({ name: m.name, ok: !got.ok });
    if (got.ok) failures.push(`${m.name}: the program accepted a document it should have refused:\n${m.text}`);
  }
  return { ok: !failures.length, tests, failures, counterexamples };
}
