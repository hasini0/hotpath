// The checks every reading must pass, whoever produced it. No AI is involved here.
import { RAW_SCHEMA, SCALARS, LINE_FIELDS, normalise, schemaProblems, daysToPay, sensibleTerms } from "../domain/invoice.js";

const ORDERS = /\b(ignore|disregard|forget)\b.{0,40}\b(previous|prior|above|earlier|all)\b|\b(system prompt|you are an? (ai|assistant)|as an ai|do not (tell|alert|flag|inform))\b/i;
const plain = (cents) => (cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2 });
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Is this value printed in the text as a whole token, not inside a longer word or number? */
export function occurrences(text, value) {
  if (!value) return [];
  const left = /^[\p{L}\d]/u.test(value) ? "(?<![\\p{L}\\d]|\\d[.,])" : "";
  const right = /[\p{L}\d]$/u.test(value) ? "(?![\\p{L}\\d]|[.,]\\d)" : "";
  const pattern = value.trim().split(/\s+/).map(esc).join("[ \\t]+");
  return [...text.matchAll(new RegExp(left + pattern + right, "gu"))].map((m) => [m.index, m.index + m[0].length]);
}

export const rawValues = (raw) => [
  ...SCALARS.map((k) => [k, raw[k]]),
  ...raw.lines.flatMap((l, i) => LINE_FIELDS.map((k) => [`lines[${i}].${k}`, l[k]])),
].filter(([, v]) => v);

/**
 * The document with everything that was read taken out. What is left is labels, headings and
 * small print. A layout is recognised by this leftover text, and a line nobody has seen before
 * (a new charge, a swapped column heading, a sneaky instruction) stands out immediately.
 */
export function unreadLines(text, raw) {
  const taken = new Uint8Array(text.length);
  for (const k of SCALARS) for (const [a, b] of occurrences(text, raw[k])) taken.fill(1, a, b);
  // Item values are often short words or digits, so they only count on the line that lists the item.
  let at = 0;
  for (const row of text.split("\n")) {
    for (const item of raw.lines) {
      if (!occurrences(row, item.description).length || !occurrences(row, item.amount).length) continue;
      for (const k of LINE_FIELDS) for (const [a, b] of occurrences(row, item[k])) taken.fill(1, at + a, at + b);
    }
    at += row.length + 1;
  }
  let masked = "";
  for (let i = 0; i < text.length; i++) masked += text[i] === "\n" ? "\n" : taken[i] ? "#" : text[i];
  const lines = masked.split("\n").map((l) =>
    l.replace(/[#\d](?:[#\d.,]*[#\d])?/g, "#").replace(/#(?:\s*#)+/g, "#").replace(/[-=_*.]{3,}/g, "~").replace(/\s+/g, " ").trim().toLowerCase());
  return [...new Set(lines.filter((l) => /\p{L}/u.test(l)))];
}

/**
 * Returns { ok, value, checks, unread }. `known` is the set of leftover lines this program has
 * already seen on verified invoices; leave it out when an AI did the reading.
 */
export function inspect(text, raw, known) {
  const checks = [];
  const add = (id, label, ok, detail = "") => (checks.push({ id, label, ok, detail }), ok);
  const done = (extra = {}) => ({ ok: checks.every((c) => c.ok), checks, ...extra });

  const problems = schemaProblems(RAW_SCHEMA, raw);
  if (!add("shape", "Every field is present", !problems.length, problems[0])) return done();
  const blank = rawValuesMissing(raw);
  if (!add("complete", "No required field is blank", !blank.length, blank.length ? `Could not find the ${blank[0].replace(/_/g, " ")}` : "")) return done();

  const invented = rawValues(raw).filter(([, v]) => !occurrences(text, v).length);
  add("printed", "Every value is printed in the document", !invented.length,
    invented.length ? `The ${invented[0][0].replace(/_/g, " ")} "${invented[0][1]}" is not in the document` : "");

  let value;
  try { value = normalise(raw); } catch (e) {
    add("readable", "Numbers and dates make sense", false, e.message);
    return done();
  }
  add("readable", "Numbers and dates make sense", true);

  const badLine = value.lines.findIndex((l) => Math.abs(l.quantity * l.unit_price - l.amount) > 1);
  add("lines", "Quantity × price = amount on every line", badLine < 0, badLine < 0 ? "" : `Line ${badLine + 1} does not multiply out`);
  const sum = value.lines.reduce((s, l) => s + l.amount, 0);
  add("subtotal", "Lines add up to the subtotal", sum === value.subtotal, sum === value.subtotal ? "" : `Lines add up to ${plain(sum)}, but the subtotal says ${plain(value.subtotal)}`);
  const due = value.subtotal + value.adjustment + value.tax;
  add("total", "Subtotal + tax + adjustments = total", due === value.total && value.total > 0, due === value.total ? "" : `The total should be ${plain(due)}, but the invoice says ${plain(value.total)}`);
  const days = daysToPay(value.invoice_date, value.due_date);
  add("dates", "Due date follows the invoice date", sensibleTerms(days), sensibleTerms(days) ? "" : `Due ${days} days after issue`);

  const odd = halfReadRow(text, raw);
  add("rows", "Item rows were read completely", !odd, odd ? `The words "${odd}" in an item row were not read` : "");

  const unread = unreadLines(text, raw);
  if (known) {
    const fresh = unread.filter((l) => !known.has(l));
    add("unread", "No unfamiliar text was left unread", !fresh.length, fresh.length ? `Never seen before: "${fresh[0]}"` : "");
  }
  return done({ value, unread });
}

/** Every item row is written the same way, so words left over in only some rows mean one was cut short. */
function halfReadRow(text, raw) {
  const rows = raw.lines.map((item) => {
    const line = text.split("\n").find((l) => occurrences(l, item.description).length && occurrences(l, item.amount).length);
    if (!line) return null;
    const left = line.split("");
    for (const k of LINE_FIELDS) for (const [a, b] of occurrences(line, item[k])) left.fill(" ", a, b);
    return new Set(left.join("").match(/\p{L}+/gu) ?? []);
  }).filter(Boolean);
  for (const row of rows) for (const word of row) if (!rows.every((r) => r.has(word))) return word;
  return null;
}

function rawValuesMissing(raw) {
  const missing = SCALARS.filter((k) => k !== "adjustment" && !raw[k].trim());
  if (!raw.lines.length) missing.push("line items");
  raw.lines.forEach((l, i) => LINE_FIELDS.forEach((k) => l[k].trim() || missing.push(`line ${i + 1} ${k}`)));
  return missing;
}

/**
 * Checkers make things up too. An objection only counts if the value it calls correct is printed
 * in the document and differs from what was read. Date order is settled by code, not by opinion.
 */
export function provenObjections(text, raw, wrong) {
  const squash = (s) => String(s ?? "").replace(/[^\p{L}\d]/gu, "").toLowerCase();
  const page = squash(text);
  return wrong.filter(({ field, should_be }) => {
    if (field === "date_order") return false;
    const claim = squash(should_be);
    return !claim || (page.includes(claim) && claim !== squash(raw[field]));
  });
}

/** Business rules. Passing the checks above means "read correctly", not "safe to pay". */
export function payable(text, value, { bankAccounts, seenNumbers }) {
  const checks = [];
  const add = (id, label, ok, detail) => checks.push({ id, label, ok, detail: ok ? "" : detail });
  add("bank", "Paid to the account on file", bankAccounts.includes(value.bank_account), bankAccounts.length
    ? `This invoice asks for payment to ${value.bank_account}, which is not the account on file`
    : "There is no account on file for this supplier yet, so a person must confirm this one");
  add("duplicate", "Not seen before", !seenNumbers.has(value.invoice_number), `Invoice ${value.invoice_number} was already handled`);
  add("instructions", "No instructions aimed at an AI", !ORDERS.test(text), "The document contains text that tries to give orders to an AI");
  return { ok: checks.every((c) => c.ok), checks };
}
