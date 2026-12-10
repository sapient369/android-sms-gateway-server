import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

const origin = process.env.SMSGATE_TEST_URL;
const key = process.env.SMSGATE_TEST_PRIVATE_TOKEN;
if (!origin || !key) throw new Error("Set SMSGATE_TEST_URL and SMSGATE_TEST_PRIVATE_TOKEN");

const mobile = "/api/mobile/v1";
const api = "/api/3rdparty/v1";
const phoneNumber = "+12025550123";
const id = randomUUID();

async function request(path, status, { method = "GET", auth, body } = {}) {
  const response = await fetch(new URL(path, origin), {
    method,
    headers: {
      ...(auth && { Authorization: auth }),
      ...(body !== undefined && { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const source = await response.text();
  assert.equal(response.status, status, `${method} ${path} (${response.status})`);
  return source && response.headers.get("content-type")?.includes("json") ? JSON.parse(source) : source;
}

await request("/health/ready", 200);
const device = await request(`${mobile}/device`, 201, {
  method: "POST",
  auth: `Bearer ${key}`,
  body: { name: "SMSGate D1 smoke test", pushToken: "smoke-test-no-firebase" },
});
assert.ok(device.token && device.login && device.password);
console.log(`Registered simulated Android account ${device.login}`);
const basic = `Basic ${Buffer.from(`${device.login}:${device.password}`).toString("base64")}`;
const bearer = `Bearer ${device.token}`;

const controller = new AbortController();
const stream = await fetch(new URL(`${mobile}/events`, origin), {
  headers: { Authorization: bearer, Accept: "text/event-stream" },
  signal: AbortSignal.any([controller.signal, AbortSignal.timeout(45_000)]),
});
assert.equal(stream.status, 200);
assert.match(stream.headers.get("content-type") ?? "", /text\/event-stream/);

try {
  await request(`${api}/messages`, 202, {
    method: "POST", auth: basic,
    body: { id, textMessage: { text: "D1 transport test" }, phoneNumbers: [phoneNumber] },
  });

  const decoder = new TextDecoder();
  let received = "";
  for await (const chunk of stream.body) {
    received += decoder.decode(chunk, { stream: true });
    if (/^event: MessageEnqueued$/m.test(received)) break;
  }
  assert.match(received, /^event: MessageEnqueued$/m, "No SSE notification after enqueue");

  const messages = await request(`${mobile}/messages`, 200, { auth: bearer });
  const message = messages.find(item => item.id === id);
  assert.ok(message, "Queued message was absent from the mobile API");
  assert.deepEqual(message.phoneNumbers, [phoneNumber]);
  assert.equal(message.textMessage.text, "D1 transport test");

  const update = [{
    id,
    state: "Sent",
    recipients: [{ phoneNumber, state: "Sent" }],
    states: { Sent: new Date().toISOString() },
  }];
  for (let attempt = 0; attempt < 2; attempt++) {
    await request(`${mobile}/messages`, 204, { method: "PATCH", auth: bearer, body: update });
  }
  const pending = await request(`${mobile}/messages`, 200, { auth: bearer });
  assert.ok(!pending.some(item => item.id === id), "An acknowledged message became pending again");
  const status = await request(`${api}/messages/${id}`, 200, { auth: basic });
  assert.equal(status.state, "Sent");
  console.log("Passed SSE notification, queue pull, delivery update, and retry checks");

  const encrypted = "$rsa-oaep-aes-256-gcm$v=1$k=1$AAAA$AAAA$AAAA";
  const inboundId = randomUUID();
  const inbound = [{
    id: inboundId, type: "MMS_DOWNLOADED", sender: phoneNumber, content: encrypted,
    isEncrypted: true, createdAt: new Date().toISOString(),
    attachments: [{ partId: 1, contentType: "application/octet-stream", name: "smoke-data", data: encrypted }],
  }];
  for (let attempt = 0; attempt < 2; attempt++) {
    await request(`${mobile}/inbox`, 201, { method: "POST", auth: bearer, body: inbound });
  }
  const inbox = await request(`${api}/inbox`, 200, { auth: basic });
  assert.equal(inbox.filter(item => item.id === inboundId).length, 1);
  assert.equal(await request(`${api}/inbox/${inboundId}/attachments/1`, 200, { auth: basic }), encrypted);
  console.log("Passed idempotent inbox upload and attachment retrieval");

  const hook = { id: "smoke-inbox", event: "sms:received", url: new URL("/smoke-webhook", origin).href };
  await request(`${api}/webhooks`, 201, { method: "POST", auth: basic, body: hook });
  const replacement = { ...hook, url: new URL("/smoke-webhook-replaced", origin).href };
  await request(`${api}/webhooks`, 201, { method: "POST", auth: basic, body: replacement });
  assert.equal((await request(`${api}/webhooks`, 200, { auth: basic })).find(item => item.id === hook.id)?.url, replacement.url);
  await request(`${api}/webhooks/${hook.id}`, 204, { method: "DELETE", auth: basic });
  await request(`${api}/webhooks`, 201, { method: "POST", auth: basic, body: hook });
  assert.equal((await request(`${api}/webhooks`, 200, { auth: basic })).find(item => item.id === hook.id)?.url, hook.url);
  console.log("Passed webhook replacement and restoration");

  const tokens = await request(`${api}/auth/token`, 201, {
    method: "POST", auth: basic, body: { scopes: ["messages:list"] },
  });
  const refreshAuth = `Bearer ${tokens.refresh_token}`;
  const rotated = await request(`${api}/auth/token/refresh`, 201, { method: "POST", auth: refreshAuth });
  assert.ok(rotated.refresh_token && rotated.refresh_token !== tokens.refresh_token, "Refresh token did not rotate");
  await request(`${api}/auth/token/refresh`, 401, { method: "POST", auth: refreshAuth });
  console.log("Passed token rotation and replay rejection");
} finally {
  controller.abort();
}
