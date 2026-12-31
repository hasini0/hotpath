import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.js";
import { createApp } from "../src/http/server.js";

test("the server runs a whole visit and turns bad requests away", async (t) => {
  const config = { ...loadConfig({}), dataDir: await mkdtemp(join(tmpdir(), "hotpath-web-")) };
  const app = createApp(config);
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  t.after(() => app.shutdown());
  const base = `http://127.0.0.1:${app.server.address().port}`, s = randomUUID();
  const post = (path, body, id = s) => fetch(`${base}/api/${path}?s=${id}`, { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) });

  const page = await fetch(base);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy"), /script-src 'self'/);
  assert.equal((await post("send", { supplier: "alder" })).status, 200);
  let inv;
  for (let i = 0; i < 50; i++) {
    inv = await (await fetch(`${base}/api/invoice/i1?s=${s}`)).json();
    if (inv.status === "approved") break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(inv.status, "approved");
  assert.equal((await fetch(`${base}/api/invoice/i1?s=${randomUUID()}`)).status, 404, "visitors cannot see each other's work");

  assert.equal((await post("send", { supplier: "__proto__" })).status, 400);
  assert.equal((await post("send", { supplier: "alder", attack: "constructor" })).status, 400);
  assert.equal((await post("send", "{oops")).status, 400);
  assert.equal((await post("custom", { supplier: "alder", text: "x".repeat(30_000) })).status, 400);
  assert.equal((await post("send", { supplier: "alder" }, "../../etc/passwd")).status, 400);
  assert.equal((await fetch(`${base}/src/config.js`)).status, 404);
  assert.equal((await post("reset", { live: false })).status, 200);
  assert.equal((await fetch(`${base}/api/invoice/i1?s=${s}`)).status, 404);
});
