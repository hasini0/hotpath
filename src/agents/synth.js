// Program synthesis from examples: works out how a supplier lays out its invoices by comparing
// verified readings with the original text, then writes the extraction code. No AI needed.
//
// It is the Builder's safety net when no model is available or a model's code keeps failing.
// Patterns are as narrow as the examples allow (least general generalisation), so a new
// counterexample from the Breaker widens exactly the part that was too narrow.
import { SCALARS, LINE_FIELDS } from "../domain/invoice.js";
import { occurrences } from "../engine/guards.js";

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
const literal = (s) => s.split(/(\s+)/).map((p) => (/^\s+$/.test(p) ? "\\s+" : esc(p))).join("");

/** Narrowest pattern that covers all the values seen for one field. */
export function patternFor(values, free = false) {
  if (!free) {
    const shape = (v) => v.replace(/\s+/g, " ").replace(/\d+/g, "9").replace(/[A-Z]+(?![a-z])/g, "A").replace(/[A-Z][a-z]+/g, "a").replace(/[a-z]{2,}/g, "a");
    if (values.every((v) => /^\d+$/.test(v))) return "\\d+";
    if (values.every((v) => /^-?[\d.,]+$/.test(v))) return "-?\\d[\\d.,]*";
    const shapes = new Set(values.map(shape));
    if (shapes.size === 1) {
      return [...shapes][0].split("").map((c) => (c === "9" ? "\\d+" : c === "A" ? "[A-Z]+" : c === "a" ? "[A-Za-z]+" : c === " " ? "\\s+" : esc(c))).join("");
    }
    return values.some((v) => /\s/.test(v)) ? "\\S.*?" : "\\S+";
  }
  const all = values.join("");
  const others = [...new Set(all.replace(/[\p{L}\d\s]/gu, ""))].map((c) => (/[\]\\^-]/.test(c) ? `\\${c}` : c === "/" ? "\\/" : c)).join("");
  return `[A-Za-z${/[^\x00-\x7f]/.test(all) ? "\\u00c0-\\u024f" : ""}${/\d/.test(all) ? "\\d" : ""} ${others}]+?`;
}

/** Finds how item rows are written: the literal text around each of the four values. */
function rowTemplates(examples) {
  const rows = [];
  for (const [e, { text, raw }] of examples.entries()) {
    const lines = text.split("\n");
    for (const [i, item] of raw.lines.entries()) {
      const options = new Map();
      for (const line of lines) {
        const spots = LINE_FIELDS.map((k) => occurrences(line, item[k]).map(([a, b]) => ({ k, a, b })));
        if (spots.some((s) => !s.length)) continue;
        for (const d of spots[0]) for (const q of spots[1]) for (const u of spots[2]) for (const m of spots[3]) {
          const order = [d, q, u, m].sort((x, y) => x.a - y.a);
          if (order.some((s, n) => n && s.a < order[n - 1].b)) continue;
          const gaps = [line.slice(0, order[0].a), ...order.map((s, n) => line.slice(s.b, order[n + 1]?.a ?? line.length))];
          // A bare number in front of the row is a position counter: it changes, so match any digits.
          const parts = gaps.map((g, n) => (n === 0 ? g.trim() : n === 4 ? g.trimEnd() : g)).map((g) => literal(g).replace(/\d+/g, "\\d+"));
          options.set(JSON.stringify([order.map((s) => s.k), parts]), { fields: order.map((s) => s.k), parts });
        }
      }
      rows.push({ e, i, options });
    }
  }
  const chosen = [];
  let open = rows;
  while (open.length) {
    const votes = new Map();
    for (const r of open) for (const key of r.options.keys()) votes.set(key, (votes.get(key) ?? 0) + 1);
    const best = [...votes].sort((a, b) => b[1] - a[1])[0];
    if (!best || chosen.length === 3) return null;
    chosen.push(open.find((r) => r.options.has(best[0])).options.get(best[0]));
    open = open.filter((r) => !r.options.has(best[0]));
  }
  return chosen;
}

/** Ways to locate one value: by the label in front of it, or by the label on the line above. */
function anchors({ text, raw }, field) {
  const lines = text.split("\n");
  const known = SCALARS.filter((k) => k !== field && raw[k]).map((k) => raw[k]).sort((a, b) => b.length - a.length);
  const blur = (s) => {
    let out = s;
    known.forEach((v, n) => { for (const [a, b] of occurrences(out, v).reverse()) out = `${out.slice(0, a)}\u0001${out.slice(b)}`; });
    return out;
  };
  const found = new Map();
  lines.forEach((line, n) => {
    for (const [a, b] of occurrences(line, raw[field])) {
      const before = blur(line.slice(0, a)).trimStart(), after = blur(line.slice(b)).trimEnd();
      if (/\p{L}/u.test(before.replace(/\u0001/g, "")) || /\p{L}/u.test(after.replace(/\u0001/g, ""))) found.set(JSON.stringify(["same", before, after]), { kind: "same", before, after });
      else if (n && !before && !after && /\p{L}/u.test(lines[n - 1])) found.set(JSON.stringify(["above", lines[n - 1].trim()]), { kind: "above", label: lines[n - 1].trim() });
    }
  });
  return found;
}

const loose = (s) => s.split("\u0001").map(literal).join(".+?");

/** examples: [{ text, raw }]. Returns JavaScript source, or throws saying what it could not find. */
export function synthesise(examples) {
  const templates = rowTemplates(examples);
  if (!templates) throw new Error("no consistent pattern for the item rows");
  const rules = SCALARS.map((field) => {
    const having = examples.filter((x) => x.raw[field]);
    if (!having.length) return { field };
    let shared = null;
    for (const x of having) {
      const here = anchors(x, field);
      shared = shared ? new Map([...shared].filter(([k]) => here.has(k))) : here;
    }
    const best = [...shared.values()].sort((a, b) => score(b) - score(a))[0];
    if (!best) throw new Error(`no consistent label for ${field}`);
    return { field, ...best, value: patternFor(having.map((x) => x.raw[field])) };
  });
  return write(examples, templates, rules);
}

const score = (r) => (r.kind === "above" ? 1 : r.before.replace(/\u0001/g, "").length * 2 - (r.before + r.after).split("\u0001").length * 3);

function write(examples, templates, rules) {
  const { number_format, date_order } = examples[0].raw;
  const values = (k) => examples.flatMap((x) => x.raw.lines.map((l) => l[k]));
  const rows = templates.map((t) => {
    const body = t.fields.map((k, n) => `(${patternFor(values(k), k === "description")})${t.parts[n + 1]}`).join("");
    return `  { match: /^\\s*${t.parts[0]}${t.parts[0] ? "\\s*" : ""}${body}\\s*$/, fields: ${JSON.stringify(t.fields)} },`;
  });
  const same = rules.filter((r) => r.kind === "same").map((r) => `  ${r.field}: /^\\s*${loose(r.before)}(${r.value})${loose(r.after)}\\s*$/,`);
  const above = rules.filter((r) => r.kind === "above").map((r) => `  ${r.field}: { label: ${JSON.stringify(r.label)}, value: /^\\s*(${r.value})\\s*$/ },`);
  return `// Item rows, and which value sits in which column.
const ROWS = [
${rows.join("\n")}
];

// Values found next to their label.
const SAME_LINE = {
${same.join("\n")}
};
${above.length ? `
// Values printed on the line below their label.
const NEXT_LINE = {
${above.join("\n")}
};
` : ""}
function extract(text) {
  const out = {
    number_format: ${JSON.stringify(number_format)}, date_order: ${JSON.stringify(date_order)},
    ${SCALARS.map((k) => `${k}: ""`).join(", ")},
    lines: [],
  };
  const lines = text.split("\\n");
  lines.forEach((line, n) => {
    for (const row of ROWS) {
      const m = row.match.exec(line);
      if (!m) continue;
      const item = {};
      row.fields.forEach((field, i) => { item[field] = m[i + 1]; });
      out.lines.push(item);
      return;
    }
    for (const field in SAME_LINE) {
      const m = SAME_LINE[field].exec(line);
      if (m && !out[field]) out[field] = m[1];
    }${above.length ? `
    for (const field in NEXT_LINE) {
      const m = NEXT_LINE[field].value.exec(line);
      if (m && n > 0 && lines[n - 1].trim() === NEXT_LINE[field].label) out[field] = m[1];
    }` : ""}
  });
  return out;
}
`;
}
