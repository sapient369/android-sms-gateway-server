import { json } from "./dashboard-login.js";
import { gatewayClaims } from "./gateway-auth.js";

const base = "/api/3rdparty/v1";
export const hookId = "smsgate-dashboard-incoming";
const incomingPrefix = "/dashboard/incoming/";
const day = 86_400_000;
const encoder = new TextEncoder();

const hex = bytes => Array.from(new Uint8Array(bytes), value => value.toString(16).padStart(2, "0")).join("");
const digest = async input => hex(await crypto.subtle.digest("SHA-256", encoder.encode(input)));

function normalizeNumber(value) {
  if (typeof value !== "string" || value.length > 80) return "";
  const trimmed = value.trim();
  const digits = trimmed.replace(/[ ()-]/g, "");
  if (/^00[1-9]\d{6,14}$/.test(digits)) return `+${digits.slice(2)}`;
  if (/^\+?\d+$/.test(digits)) return digits;
  return trimmed;
}

export async function readJSON(request, maxBytes) {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder();
  let length = 0;
  let data = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > maxBytes) {
      await reader.cancel();
      return null;
    }
    data += decoder.decode(value, { stream: true });
  }
  try { return JSON.parse(data + decoder.decode()); }
  catch { return null; }
}

function gatewayRequest(request, path, body) {
  return new Request(new URL(base + path, request.url), {
    method: body === undefined ? "GET" : "POST",
    headers: { Authorization: request.headers.get("Authorization"), "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function captureIncoming(request, db, capability) {
  if (request.method !== "POST" || !/^[a-f\d]{64}$/.test(capability)) return new Response(null, { status: 404 });
  const hook = await db.prepare("SELECT user_id FROM dashboard_sms_hooks WHERE capability_hash = ?")
    .bind(await digest(capability)).first();
  if (!hook) return new Response(null, { status: 404 });

  const envelope = await readJSON(request, 768_000);
  const payload = envelope?.payload;
  const number = normalizeNumber(payload?.sender);
  const received = Date.parse(payload?.receivedAt);
  if (envelope?.event !== "sms:received" || typeof envelope.deviceId !== "string" || !number ||
      typeof payload.message !== "string" || !Number.isFinite(received) || received > Date.now() + day ||
      typeof payload.messageId !== "string" || !payload.messageId || payload.messageId.length > 256) {
    return new Response(null, { status: 400 });
  }
  if (received < Date.now() - 30 * day) return new Response(null, { status: 204 });

  const device = await db.prepare("SELECT 1 FROM devices WHERE id = ? AND user_id = ?")
    .bind(envelope.deviceId, hook.user_id).first();
  if (!device) return new Response(null, { status: 404 });
  const date = new Date(received).toISOString();
  const key = await digest(JSON.stringify([envelope.deviceId, payload.messageId, number, date]));
  const body = envelope.encrypted || payload.isEncrypted || /^\$(?:rsa-oaep-aes|aes)/i.test(payload.message) ? null : payload.message;
  await db.prepare(`INSERT INTO dashboard_sms (user_id, number, direction, body, created_at, inbound_key)
    VALUES (?, ?, 'incoming', ?, ?, ?) ON CONFLICT (user_id, inbound_key) DO NOTHING`)
    .bind(hook.user_id, number, body, date, key).run();
  return new Response(null, { status: 204 });
}

export async function syncInbox(request, env, forward, userId, retry = false) {
  if (!env.CHAT_WEBHOOK_SECRET) return json({ error: "inbox_unavailable" }, 503);
  const db = env.DB;
  const hmacKey = await crypto.subtle.importKey("raw", encoder.encode(env.CHAT_WEBHOOK_SECRET),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const token = hex(await crypto.subtle.sign("HMAC", hmacKey, encoder.encode(`sms-inbox:${userId}`)));
  await db.prepare(`INSERT INTO dashboard_sms_hooks (user_id, capability_hash) VALUES (?, ?)
    ON CONFLICT (user_id) DO UPDATE SET capability_hash = excluded.capability_hash`)
    .bind(userId, await digest(token)).run();

  const endpoint = `https://${env.TURNSTILE_HOSTNAME}${incomingPrefix}${token}`;
  const installed = await db.prepare("SELECT url FROM webhooks WHERE user_id = ? AND ext_id = ? AND deleted_at IS NULL")
    .bind(userId, hookId).first();
  const now = Date.now();
  if (installed?.url !== endpoint) {
    const path = "/webhooks";
    if (installed) {
      const removed = await forward(new Request(new URL(`${base}${path}/${hookId}`, request.url), {
        method: "DELETE", headers: { Authorization: request.headers.get("Authorization") },
      }));
      if (!removed.ok) return removed;
    }
    const response = await forward(gatewayRequest(request, path, { id: hookId, url: endpoint, event: "sms:received" }));
    if (!response.ok) return json({ error: "inbox_setup_failed" }, 502);
    await response.body?.cancel();
    await db.prepare("UPDATE dashboard_sms_hooks SET ready_at = ?, import_requested_at = NULL WHERE user_id = ?")
      .bind(now, userId).run();
    return json({ syncing: true });
  }

  const hook = await db.prepare("SELECT ready_at, import_requested_at FROM dashboard_sms_hooks WHERE user_id = ?")
    .bind(userId).first();
  if (hook.ready_at && now - hook.ready_at < 15_000) return json({ syncing: true });
  const active = await db.prepare(`SELECT 1 FROM devices WHERE user_id = ? AND state = 'Active'
    AND last_seen > replace(?, 'T', ' ') LIMIT 1`)
    .bind(userId, new Date(now - 20 * 60_000).toISOString().slice(0, -1)).first();
  if (!active) return json({ waitingForPhone: true });

  const retryInterval = retry ? 60_000 : 60 * 60_000;
  const claimed = await db.prepare(`UPDATE dashboard_sms_hooks SET import_requested_at = ? WHERE user_id = ?
    AND (import_requested_at IS NULL OR import_requested_at < ?)`).bind(now, userId, now - retryInterval).run();
  if (!claimed.meta.changes) return json({ ready: true });
  const response = await forward(gatewayRequest(request, "/inbox/refresh", {
    since: new Date(now - 7 * day).toISOString(), until: new Date(now).toISOString(),
    webhookDelivery: "Individual", messageTypes: ["SMS"],
  }));
  if (!response.ok) {
    await db.prepare("UPDATE dashboard_sms_hooks SET import_requested_at = NULL WHERE user_id = ? AND import_requested_at = ?")
      .bind(userId, now).run();
    return response;
  }
  await response.body?.cancel();
  return json({ ready: true });
}

export async function listConversations(db, userId, query) {
  const search = normalizeNumber(query.get("q"));
  const { results } = await db.prepare(`WITH ranked AS (
    SELECT number, direction, body, created_at AS createdAt,
      row_number() OVER (PARTITION BY number ORDER BY created_at DESC, id DESC) AS position
    FROM dashboard_sms WHERE user_id = ? AND instr(lower(number), lower(?)) > 0
  ) SELECT number, direction, body, createdAt FROM ranked WHERE position = 1 ORDER BY createdAt DESC, number LIMIT 200`)
    .bind(userId, search).all();
  return json(results);
}

export async function readConversation(db, userId, query) {
  const number = normalizeNumber(query.get("number"));
  if (!number) return json({ error: "number_required" }, 400);
  const before = query.get("before") ?? "9999-12-31T00:00:00.000Z";
  const id = Number(query.get("beforeId") ?? 0);
  if (!Number.isFinite(Date.parse(before)) || !Number.isSafeInteger(id) || id < 0) return json({ error: "invalid_cursor" }, 400);
  const { results } = await db.prepare(`SELECT s.id, s.number, s.direction, s.body, s.created_at AS createdAt, m.state
    FROM dashboard_sms s LEFT JOIN messages m ON m.id = s.outbound_id
    WHERE s.user_id = ? AND s.number = ? AND (s.created_at, s.id) < (?, ?)
    ORDER BY s.created_at DESC, s.id DESC LIMIT 51`).bind(userId, number, before, id).all();
  const older = results.length === 51;
  if (older) results.pop();
  return json({ items: results.reverse(), older });
}

async function send(request, db, forward, userId, devices) {
  const data = await readJSON(request, 400_000);
  const number = normalizeNumber(data?.number);
  const text = data?.text;
  if (!/^\+[1-9]\d{6,14}$/.test(number) || typeof text !== "string" || !text.trim() || text.length > 65_535 ||
      typeof data.id !== "string" || !/^[a-f\d-]{36}$/.test(data.id)) return json({ error: "invalid_message" }, 400);
  const registered = await db.prepare("SELECT device_id FROM messages WHERE user_id = ? AND ext_id = ? LIMIT 1")
    .bind(userId, data.id).first();
  const deviceId = registered?.device_id ?? devices.filter(device => device.state !== "Disabled")
    .map(device => device.id).sort()[0];
  if (!deviceId) return json({ error: "android_required" }, 400);
  const response = registered ? json({ id: data.id, deviceId }, 202) :
    await forward(gatewayRequest(request, "/messages", {
      id: data.id, deviceId, phoneNumbers: [number], textMessage: { text }, withDeliveryReport: true,
    }));
  if (!registered && response.status === 202) {
    // A queue write has already committed. Never ask the client to send again
    // if the dashboard-only transcript update fails afterward.
    try {
      await db.prepare(`UPDATE dashboard_sms SET body = ? WHERE user_id = ? AND number = ? AND outbound_id =
        (SELECT id FROM messages WHERE user_id = ? AND ext_id = ? AND device_id = ?)`)
        .bind(text, userId, number, userId, data.id, deviceId).run();
    } catch { console.error("Could not save the dashboard transcript"); }
  }
  return response;
}

export async function dashboardChat(request, env, forward) {
  const url = new URL(request.url);
  if (url.pathname.startsWith(incomingPrefix)) {
    return captureIncoming(request, env.DB, url.pathname.slice(incomingPrefix.length));
  }
  if (request.headers.has("Origin") && request.headers.get("Origin") !== url.origin) return json({ error: "invalid_origin" }, 403);
  const authorization = request.headers.get("Authorization");
  if (!authorization?.startsWith("Bearer ")) return json({ error: "login_required" }, 401);
  const response = await forward(gatewayRequest(request, "/devices"));
  if (!response.ok) return response;

  // The gateway has verified the signature and expiry of this exact token.
  const scopes = new Set(gatewayClaims(authorization)?.scopes);
  if (!scopes.has("inbox:read") || !scopes.has("messages:read")) return json({ error: "scope_required" }, 403);
  const devices = await response.json();
  const [device] = devices;
  if (!device) return json({ error: "android_required" }, 409);
  const owner = await env.DB.prepare("SELECT user_id FROM devices WHERE id = ?").bind(device.id).first();
  if (!owner) return json({ error: "android_required" }, 409);

  const userId = owner.user_id;
  switch (`${request.method} ${url.pathname}`) {
    case "GET /dashboard/chat/conversations": return listConversations(env.DB, userId, url.searchParams);
    case "GET /dashboard/chat/messages": return readConversation(env.DB, userId, url.searchParams);
    case "POST /dashboard/chat/messages":
      if (!scopes.has("messages:send")) return json({ error: "scope_required" }, 403);
      return send(request, env.DB, forward, userId, devices);
    case "POST /dashboard/chat/sync":
      if (!scopes.has("inbox:refresh") || !scopes.has("webhooks:write")) return json({ error: "scope_required" }, 403);
      return syncInbox(request, env, forward, userId);
    default: return json({ error: "not_found" }, 404);
  }
}

export async function expireConversations(db) {
  await db.prepare("DELETE FROM dashboard_sms WHERE created_at < ?")
    .bind(new Date(Date.now() - 30 * day).toISOString()).run();
}
