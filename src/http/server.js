// A small HTTP server with no framework: static files, a JSON API and a live event stream.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../config.js";
import { createGateway } from "../ai/gateway.js";
import { createSession, UserError } from "./session.js";
import { ATTACKS } from "../domain/samples.js";

const PUBLIC = new URL("../../public/", import.meta.url);
const FILES = { "/": ["index.html", "text/html"], "/app.js": ["app.js", "text/javascript"], "/style.css": ["style.css", "text/css"], "/icon.svg": ["icon.svg", "image/svg+xml"] };
const HEADERS = {
  "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "x-frame-options": "DENY",
  "content-security-policy": "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};
const IDLE = 60 * 60_000;

export function createApp(config = loadConfig()) {
  const gateway = config.providers.length ? createGateway(config) : null;
  const sessions = new Map();
  const hits = new Map();

  async function sessionFor(id, wantLive) {
    if (!/^[a-f0-9-]{36}$/.test(id ?? "")) throw new UserError("Bad session");
    if (!sessions.has(id)) {
      if (sessions.size >= config.maxSessions) {
        const [oldest] = [...sessions].filter(([, s]) => !s.value?.watchers()).sort((a, b) => a[1].at - b[1].at);
        if (!oldest) throw new UserError("Too many visitors right now. Please try again in a few minutes.");
        await drop(oldest[0]);
      }
      const entry = { at: Date.now() };
      entry.ready = createSession({ id, config, gateway, live: Boolean(gateway) && wantLive !== false }).then((s) => (entry.value = s));
      entry.ready.catch(() => sessions.delete(id));
      sessions.set(id, entry);
    }
    const entry = sessions.get(id);
    entry.at = Date.now();
    return entry.ready;
  }
  async function drop(id, erase) { const e = sessions.get(id); sessions.delete(id); await (await e?.ready)?.close(erase); }

  const sweep = setInterval(() => {
    hits.clear();
    for (const [id, e] of sessions) {
      if (e.value?.watchers()) e.value.retryWaiting();
      else if (Date.now() - e.at > IDLE) drop(id).catch(console.error);
    }
  }, 60_000);
  sweep.unref();

  const actions = {
    send: (s, b) => {
      s.send(b.supplier, b.attack || undefined);
      // A new layout only gets interesting when more invoices follow, so send enough to see it heal.
      if (b.attack === "layout") for (let i = 0; i < 5; i++) s.send(b.supplier);
    },
    custom: (s, b) => ({ id: s.sendCustom(b.supplier, b.text).id }),
    auto: (s, b) => s.setAuto(b.on === true),
    story: (s, b) => s.setStory(b.on === true),
    ai: (s, b) => s.setAI(b.on === true),
    review: (s, b) => s.review(b.id, b.approve === true),
  };

  async function body(req) {
    let text = "";
    for await (const chunk of req) { text += chunk; if (text.length > 20_000) throw new UserError("That is too long"); }
    try { return JSON.parse(text || "{}") ?? {}; } catch { throw new UserError("Bad request"); }
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://local");
    const json = (status, data) => { res.writeHead(status, { ...HEADERS, "content-type": "application/json", "cache-control": "no-store" }); res.end(JSON.stringify(data)); };
    try {
      const file = req.method === "GET" && FILES[url.pathname];
      if (file) {
        const content = await readFile(fileURLToPath(new URL(file[0], PUBLIC)));
        res.writeHead(200, { ...HEADERS, "content-type": `${file[1]}; charset=utf-8`, "cache-control": "no-cache" });
        return res.end(content);
      }
      if (url.pathname === "/healthz") return json(200, { ok: true });
      if (!url.pathname.startsWith("/api/")) return json(404, { error: "Not found" });

      const [, , name, key] = url.pathname.split("/");
      const sid = url.searchParams.get("s"), wantLive = url.searchParams.get("sim") !== "1";
      const n = (hits.get(sid) ?? 0) + 1;
      hits.set(sid, n);
      if (n > 600) return json(429, { error: "Slow down a little" });

      if (req.method === "POST" && name === "reset") {
        const { live } = await body(req);
        await sessionFor(sid, wantLive);
        const old = sessions.get(sid);
        await drop(sid, true);
        await sessionFor(sid, live !== false);
        for (const end of old.streams ?? []) end();
        return json(200, {});
      }
      const session = await sessionFor(sid, wantLive);
      if (req.method === "POST" && Object.hasOwn(actions, name)) return json(200, actions[name](session, await body(req)) ?? {});
      if (req.method !== "GET") return json(405, { error: "Not allowed" });
      if (name === "attacks") return json(200, ATTACKS);
      if (name === "invoice" || name === "program") {
        const found = session[name](key);
        return found ? json(200, found) : json(404, { error: "Not found" });
      }
      if (name === "stream") {
        res.writeHead(200, { ...HEADERS, "content-type": "text/event-stream", "cache-control": "no-store", "x-accel-buffering": "no" });
        const push = () => res.write(`data: ${JSON.stringify(session.view())}\n\n`);
        const stop = session.watch(push);
        const beat = setInterval(() => res.write(": still here\n\n"), 20_000);
        const entry = sessions.get(sid);
        const end = () => { stop(); clearInterval(beat); entry?.streams?.delete(end); res.end(); };
        if (entry) (entry.streams ??= new Set()).add(end);
        req.on("close", end);
        return push();
      }
      json(404, { error: "Not found" });
    } catch (e) {
      if (!(e instanceof UserError)) console.error(e);
      if (!res.headersSent) json(e instanceof UserError ? 400 : 500, { error: e instanceof UserError ? e.message : "Something went wrong" });
    }
  });
  server.on("close", () => clearInterval(sweep));
  return { server, async shutdown() { for (const id of [...sessions.keys()]) { for (const end of sessions.get(id).streams ?? []) end(); await drop(id); } await new Promise((r) => server.close(r)); } };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const config = loadConfig();
  const app = createApp(config);
  app.server.listen(config.port, () => console.log(`Hotpath is running at http://localhost:${config.port} (${config.providers.length ? `live AI: ${config.providers.map((p) => p.model).join(", then ")}` : "simulated AI, no key needed"})`));
  for (const sig of ["SIGINT", "SIGTERM"]) process.once(sig, () => app.shutdown().then(() => process.exit(0)));
}
