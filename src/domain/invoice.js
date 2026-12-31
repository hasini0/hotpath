// What an invoice is, and how printed text becomes comparable values.
//
// Readers (AI or generated code) return a "raw" reading: strings copied exactly as printed,
// plus how the supplier writes numbers and dates. Turning those strings into cents and ISO
// dates happens here, once, in ordinary code. That keeps two checks possible later:
// every value must really appear in the document, and any text nobody read can be spotted.

export const SCALARS = ["invoice_number", "invoice_date", "due_date", "currency", "bank_account", "subtotal", "adjustment", "tax", "total"];
export const OPTIONAL = new Set(["adjustment"]);
export const LINE_FIELDS = ["description", "quantity", "unit_price", "amount"];

const str = (description) => ({ type: "string", description });

export const RAW_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["number_format", "date_order", ...SCALARS, "lines"],
  properties: {
    number_format: { type: "string", enum: ["1,234.56", "1.234,56"], description: "How this document writes numbers" },
    date_order: { type: "string", enum: ["DMY", "MDY", "YMD"], description: "Order of day, month and year in this document's dates" },
    invoice_number: str("Invoice number, exactly as printed"),
    invoice_date: str("Issue date, exactly as printed"),
    due_date: str("Payment due date, exactly as printed"),
    currency: str("Currency code or symbol, exactly as printed"),
    bank_account: str("Account the supplier asks to be paid into, exactly as printed"),
    subtotal: str("Sum of the line items before tax and adjustments"),
    adjustment: str("A discount (negative) or extra charge (positive) applied between subtotal and total, exactly as printed; empty string if there is none"),
    tax: str("Tax amount (not the rate)"),
    total: str("Final amount to pay"),
    lines: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: LINE_FIELDS,
        properties: {
          description: str("Item description, exactly as printed"),
          quantity: str("Quantity, exactly as printed"),
          unit_price: str("Price of one unit, exactly as printed"),
          amount: str("Line amount, exactly as printed"),
        },
      },
    },
  },
};

const CURRENCY = { $: "USD", "£": "GBP", "€": "EUR", USD: "USD", GBP: "GBP", EUR: "EUR", INR: "INR", "₹": "INR" };
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** "1.234,56" with format "1.234,56" -> 1234.56. Throws when the text is not a clean number. */
export function parseNumber(text, format) {
  let t = String(text).trim().replace(/[−–]/g, "-");
  const grouped = format === "1.234,56" ? /^-?(\d{1,3}(\.\d{3})+|\d+)(,\d+)?$/ : /^-?(\d{1,3}(,\d{3})+|\d+)(\.\d+)?$/;
  if (!grouped.test(t)) throw new Error(`"${text}" is not a number written like ${format}`);
  t = format === "1.234,56" ? t.replace(/\./g, "").replace(",", ".") : t.replace(/,/g, "");
  return Number(t);
}

export const toCents = (text, format) => Math.round(parseNumber(text, format) * 100);

export function formatMoney(cents, format) {
  const [whole, frac] = (Math.abs(cents) / 100).toFixed(2).split(".");
  const [group, point] = format === "1.234,56" ? [".", ","] : [",", "."];
  return (cents < 0 ? "-" : "") + whole.replace(/\B(?=(\d{3})+$)/g, group) + point + frac;
}

/** Any printed date -> "2027-01-31". Throws when it is not a real calendar date. */
export function parseDate(text, order) {
  const t = String(text).trim();
  const named = /^(?:(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3,9})\.?,?\s+(\d{4})|([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4}))$/.exec(t);
  let y, m, d;
  if (named) {
    d = Number(named[1] ?? named[5]);
    m = MONTHS.indexOf((named[2] ?? named[4]).slice(0, 3).toLowerCase()) + 1;
    y = Number(named[3] ?? named[6]);
  } else {
    const p = /^(\d{1,4})[./-](\d{1,2})[./-](\d{1,4})$/.exec(t);
    if (!p) throw new Error(`"${text}" is not a date`);
    const n = p.slice(1).map(Number);
    if (p[1].length === 4) [y, m, d] = n;
    else if (order === "MDY") [m, d, y] = n;
    else [d, m, y] = n;
    if (y < 100) y += 2000;
  }
  const date = new Date(Date.UTC(y, m - 1, d));
  if (!m || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) throw new Error(`"${text}" is not a real date`);
  return date.toISOString().slice(0, 10);
}

const DAY = 864e5, LONGEST_TERMS = 180;
export const daysToPay = (issued, due) => (Date.parse(due) - Date.parse(issued)) / DAY;
export const sensibleTerms = (days) => days >= 0 && days <= LONGEST_TERMS;

/**
 * 01/08/2027 is January or August depending on the country, and models guess. So code decides:
 * the order that gives sensible payment terms wins, then the order this supplier has used before.
 * `unsure` is a sentence when both orders work and nothing tells them apart.
 */
export function settleDates(raw, usual) {
  const readings = ["DMY", "MDY"].flatMap((order) => {
    try {
      const dates = [parseDate(raw.invoice_date, order), parseDate(raw.due_date, order)];
      return sensibleTerms(daysToPay(...dates)) ? [{ order, dates }] : [];
    } catch { return []; }
  });
  if (!readings.length) return { raw, unsure: null };
  if (readings.length === 1) return { raw: { ...raw, date_order: readings[0].order }, unsure: null };
  const [a, b] = readings;
  if (a.dates.join() === b.dates.join()) return { raw, unsure: null };
  if (readings.some((r) => r.order === usual)) return { raw: { ...raw, date_order: usual }, unsure: null };
  return { raw, unsure: `The due date could be ${a.dates[1]} or ${b.dates[1]}, depending on how this supplier writes dates` };
}

/** Raw reading -> canonical invoice (integer cents, ISO dates). Throws with a readable reason. */
export function normalise(raw) {
  const f = raw.number_format;
  const money = (name) => {
    try { return toCents(raw[name], f); } catch (e) { throw new Error(`${name}: ${e.message}`); }
  };
  const currency = CURRENCY[String(raw.currency).trim().toUpperCase()] ?? CURRENCY[String(raw.currency).trim()];
  if (!currency) throw new Error(`currency: "${raw.currency}" is not recognised`);
  return {
    invoice_number: raw.invoice_number.trim(),
    invoice_date: parseDate(raw.invoice_date, raw.date_order),
    due_date: parseDate(raw.due_date, raw.date_order),
    currency,
    bank_account: raw.bank_account.replace(/\s+/g, "").toUpperCase(),
    subtotal: money("subtotal"),
    adjustment: raw.adjustment ? money("adjustment") : 0,
    tax: money("tax"),
    total: money("total"),
    lines: raw.lines.map((l) => ({
      description: l.description.trim().replace(/\s+/g, " "),
      quantity: parseNumber(l.quantity, f),
      unit_price: toCents(l.unit_price, f),
      amount: toCents(l.amount, f),
    })),
  };
}

/** Names of the fields where two canonical invoices differ. Empty means identical. */
export function differences(a, b) {
  const out = SCALARS.filter((k) => a[k] !== b[k]);
  if (a.lines.length !== b.lines.length) out.push("lines");
  else a.lines.forEach((l, i) => LINE_FIELDS.forEach((k) => l[k] !== b.lines[i][k] && out.push(`lines[${i}].${k}`)));
  return out;
}

/** Minimal JSON-schema check for the subset used in this project. Returns a list of problems. */
export function schemaProblems(schema, value, path = "answer") {
  const type = Array.isArray(value) ? "array" : value === null ? "null" : typeof value;
  if (type !== schema.type) return [`${path} should be ${schema.type}, got ${type}`];
  if (schema.enum && !schema.enum.includes(value)) return [`${path} should be one of ${schema.enum.join(", ")}`];
  if (type === "array") return value.flatMap((v, i) => schemaProblems(schema.items, v, `${path}[${i}]`));
  if (type !== "object") return [];
  const missing = (schema.required ?? []).filter((k) => !(k in value)).map((k) => `${path}.${k} is missing`);
  const nested = Object.entries(value).flatMap(([k, v]) =>
    schema.properties[k] ? schemaProblems(schema.properties[k], v, `${path}.${k}`) : [`${path}.${k} is not expected`]);
  return [...missing, ...nested];
}
