// Append-only event log on disk, one JSON object per line. A torn last line is ignored.
import { appendFile, mkdir, readFile, rm } from "node:fs/promises";
import { dirname } from "node:path";

export function createJournal(file) {
  let tail = Promise.resolve(), buffer = [];
  const flush = () => {
    if (!buffer.length) return tail;
    const chunk = buffer.join("");
    buffer = [];
    tail = tail.then(async () => { await mkdir(dirname(file), { recursive: true }); await appendFile(file, chunk); })
      .catch((e) => console.error(`journal: ${e.message}`));
    return tail;
  };
  return {
    append(event) { if (!buffer.length) setImmediate(flush); buffer.push(`${JSON.stringify(event)}\n`); },
    flush,
    async load() {
      let text;
      try { text = await readFile(file, "utf8"); } catch { return []; }
      const events = [];
      for (const line of text.split("\n")) { if (!line) continue; try { events.push(JSON.parse(line)); } catch { break; } }
      return events;
    },
    async clear() { await flush(); await rm(file, { force: true }); },
  };
}
