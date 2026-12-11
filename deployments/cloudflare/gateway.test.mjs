import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { dashboardChat, expireConversations, readConversation } from "./dashboard-chat.js";

const mocks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "cloudflare:workers") return {
      shortCircuit: true,
      url: "data:text/javascript,export class DurableObject {} export class WorkerEntrypoint {}",
    };
    return next(specifier, context);
  },
});
const { GatewayContainer } = await import("./worker.js");
mocks.deregister();

test("concurrent callers wait for readiness and a stale exit cannot invalidate the next start", async () => {
  const instance = new GatewayContainer();
  let boots = 0, proxied = 0;
  const probes = [], exits = [];
  const container = {
    running: false, images: { base: "image" },
    async interceptOutboundHttp() {},
    start() { this.running = true; boots++; },
    monitor() { return new Promise(resolve => exits.push(resolve)); },
    getTcpPort() { return { fetch(request) {
      if (typeof request === "string") return new Promise(resolve => probes.push(resolve));
      proxied++;
      return new Response();
    } }; },
  };
  instance.ctx = { container, exports: { DatabaseBinding() {} }, waitUntil() {} };
  instance.env = { GATEWAY_PRIVATE_TOKEN: "fixture", JWT_SECRET: "fixture" };
  const fetch = () => instance.fetch(new Request("https://example.test/health/ready"));
  const tick = () => new Promise(resolve => setImmediate(resolve));
  const ready = () => new Response(null, { headers: { Link: "<catalog>; rel=api-catalog" } });
  const first = fetch();
  await tick();
  const second = fetch();
  await tick();
  assert.equal(proxied, 0);
  assert.equal(boots, 1);
  probes.shift()(ready());
  assert.deepEqual((await Promise.all([first, second])).map(r => r.status), [200, 200]);
  container.running = false;
  const restarted = fetch();
  await tick();
  exits.shift()();
  await tick();
  const waiting = fetch();
  await tick();
  assert.equal(boots, 2);
  assert.equal(proxied, 2);
  probes.shift()(ready());
  await Promise.all([restarted, waiting]);
  assert.equal(proxied, 4);
});

const archiveMigration = "0006_dashboard_api_sms_text.sql";

async function fixture(t, beforeArchive = false) {
  const sql = new DatabaseSync(":memory:");
  t.after(() => sql.close());
  sql.exec("PRAGMA foreign_keys=ON");
  const dir = new URL("./migrations/", import.meta.url);
  async function migrate(file) {
    sql.exec(await readFile(new URL(file, dir), "utf8"));
  }
  for (const file of (await readdir(dir)).sort()) {
    if (file !== archiveMigration || !beforeArchive) await migrate(file);
  }
  const env = {
    TURNSTILE_HOSTNAME: "example.test", CHAT_WEBHOOK_SECRET: "fixture",
    DB: { prepare(query) {
      const stmt = sql.prepare(query);
      return { bind(...args) { return {
        async first() { return stmt.get(...args); },
        async all() { return { results: stmt.all(...args) }; },
        async run() { return { meta: stmt.run(...args) }; },
      }; } };
    } },
  };
  sql.exec("INSERT INTO users(id,password_hash) VALUES ('owner','fixture')");
  sql.exec("INSERT INTO devices(id,auth_token,user_id) VALUES ('android','fixture','owner')");
  const scopes = ["messages:read", "messages:send", "inbox:read", "inbox:refresh", "webhooks:write"];
  const auth = "Bearer fixture." + Buffer.from(JSON.stringify({ scopes })).toString("base64url") + ".fixture";
  const devices = [{ id: "android", state: "Active" }];
  const forward = async req => {
    if (new URL(req.url).pathname.endsWith("/devices")) return Response.json(devices);
    return f.upstream(req);
  };
  const f = { sql, env, devices, migrate, post(path, data = {}) {
    return dashboardChat(new Request(new URL(path, "https://example.test/dashboard/chat/"), {
      method: "POST", headers: { Authorization: auth }, body: JSON.stringify(data),
    }), env, forward);
  }, enqueue(id, number, text) {
    const { lastInsertRowid } = sql.prepare("INSERT INTO messages(user_id,device_id,ext_id,content) VALUES ('owner','android',?,?)")
      .run(id, JSON.stringify({ text }));
    sql.prepare("INSERT INTO message_recipients(message_id,phone_number) VALUES (?,?)").run(lastInsertRowid, number);
  } };
  return f;
}

test("interrupted and concurrent sends have one queue entry and one transcript", async t => {
  const f = await fixture(t);
  const job = { id: crypto.randomUUID(), number: "+12025550123", text: "fixture" };
  let start, resume;
  const started = new Promise(resolve => { start = resolve; });
  const paused = new Promise(resolve => { resume = resolve; });
  let calls = 0;
  f.upstream = async req => {
    const body = await req.json();
    if (++calls === 1) {
      start();
      await paused;
      return new Response(null, { status: 409 });
    }
    f.enqueue(body.id, body.phoneNumbers[0], body.textMessage.text);
    throw new Error("connection interrupted after commit");
  };
  const first = f.post("messages", job);
  await started;
  assert.equal((await f.post("messages", { ...job, text: "changed" })).status, 409);
  await assert.rejects(f.post("messages", job), /interrupted/);
  resume();
  assert.equal((await first).status, 202);
  assert.equal((await f.post("messages", job)).status, 202);
  assert.equal((await f.post("messages", { ...job, number: "+12025550124" })).status, 409);
  assert.equal(calls, 2);
  assert.equal(f.sql.prepare("SELECT count(*) AS n FROM messages").get().n, 1);
  assert.equal(f.sql.prepare("SELECT body FROM dashboard_sms").get().body, job.text);
  assert.equal(f.sql.prepare("SELECT count(*) AS n FROM dashboard_send_requests").get().n, 0);
  const apiId = crypto.randomUUID();
  f.enqueue(apiId, job.number, job.text);
  assert.equal((await f.post("messages", { ...job, id: apiId })).status, 409);
  assert.equal(f.sql.prepare("SELECT body FROM dashboard_sms ORDER BY id DESC").get().body, job.text);
  await expireConversations(f.env.DB);
});

test("the archive keeps API text after queue hashing and recovers existing available text", async t => {
  const f = await fixture(t, true);
  const number = "+12025550123";
  const retained = "Existing API message";
  const fresh = "API test\nTasdiqlash kodi: 000000 ✅";
  const markHashed = f.sql.prepare("UPDATE messages SET content='fixture-hash', is_hashed=1 WHERE ext_id=?");
  f.enqueue("old-hashed", number, "Expired plaintext");
  markHashed.run("old-hashed");
  f.enqueue("old-pending", number, retained);
  await f.migrate(archiveMigration);
  f.enqueue("new", number, fresh);
  markHashed.run("new");
  f.sql.exec(`INSERT INTO messages(user_id,device_id,ext_id,content,is_encrypted)
    VALUES ('owner','android','encrypted','ciphertext',1)`);
  f.sql.prepare("INSERT INTO message_recipients(message_id,phone_number) SELECT id,? FROM messages WHERE ext_id='encrypted'")
    .run(number);
  const params = new URLSearchParams({ number });
  const read = async owner => (await (await readConversation(f.env.DB, owner, params)).json()).items;
  assert.deepEqual((await read("owner")).map(item => item.body), [null, retained, fresh]);
  assert.deepEqual(await read("other"), []);
});

test("sync restores a misconfigured webhook and ignores removed and disabled handsets", async t => {
  const f = await fixture(t);
  let url, installs = 0;
  f.upstream = async req => {
    assert.ok(req.url.endsWith("/webhooks"));
    assert.equal(req.method, "POST");
    const hook = await req.json();
    url = hook.url;
    installs++;
    f.sql.prepare("INSERT INTO webhooks(user_id,ext_id,url,event) VALUES ('owner',?,?,?)").run(hook.id, url, hook.event);
    return new Response(null, { status: 201 });
  };
  await f.post("sync");
  f.sql.exec("UPDATE webhooks SET device_id='android', event='sms:sent'");
  await f.post("sync");
  await f.post("sync");
  assert.equal(installs, 2);
  const event = { event: "sms:received", deviceId: "android", payload: {
    messageId: "sms", sender: "+12025550123", receivedAt: new Date().toISOString(), message: "fixture",
  } };
  assert.equal((await f.post(url, event)).status, 204);
  f.sql.exec("UPDATE devices SET state='Disabled'");
  assert.equal((await f.post(url, event)).status, 404);
  f.sql.exec("UPDATE devices SET state='Active', deleted_at=datetime('now')");
  f.sql.exec("UPDATE dashboard_sms_hooks SET ready_at=0");
  assert.deepEqual(await (await f.post("sync")).json(), { waitingForPhone: true });
  assert.equal((await f.post(url, event)).status, 404);
});
