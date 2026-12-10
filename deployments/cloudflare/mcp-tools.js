import { hookId, listConversations, readConversation, syncInbox } from "./dashboard-chat.js";
import { gatewayBearer } from "./gateway-auth.js";

const string = (maxLength, description) => ({ type: "string", minLength: 1, maxLength, description });
const integer = (minimum, maximum) => ({ type: "integer", minimum, maximum });
const choice = (...values) => ({ type: "string", enum: values });
const object = (properties, required = []) => ({ type: "object", properties, required, additionalProperties: false });
const accountId = { ...string(21, "Account ID from list_accounts."), pattern: "^[A-Za-z0-9_-]+$" };
const deviceId = { ...string(21, "Android device ID from list_devices."), pattern: "^[A-Za-z0-9_-]+$" };
const pathId = { ...string(36, "Gateway ID from the corresponding list tool."), pattern: "^(?!\\.{1,2}$)[^/%\\\\?#\\s]+$" };
const timestamp = { type: "string", format: "date-time" };
const bool = { type: "boolean" };
const page = { limit: integer(1, 100), offset: integer(0, 1_000_000) };
const range = { from: timestamp, to: timestamp };
const listFilter = { ...page, ...range, deviceId };
const settingsSchema = { type: "object", description: "SMSGate DeviceSettings object. Read get_settings for available settings." };
const prefix = "/api/3rdparty/v1";

function tool(name, description, properties, required, run, annotations = { readOnlyHint: true }) {
  return { definition: { name, description, inputSchema: object(properties, required), annotations }, run };
}

function onAccount(name, description, properties, required, run, annotations) {
  return tool(name, description, { accountId, ...properties }, ["accountId", ...required], run, annotations);
}

function params(args, defaults = {}) {
  return new URLSearchParams({ ...defaults, ...args });
}

async function unwrap(response) {
  if (response.status === 204) return { status: 204 };
  if (!response.ok) {
    const details = response.status < 500 ? await response.text() : "";
    if (response.status >= 500) await response.body?.cancel();
    throw new ToolError("Gateway returned HTTP " + response.status + (details ? ". " + details.slice(0, 400) : "."));
  }
  if (response.headers.get("Content-Type")?.includes("application/json")) return response.json();
  await response.body?.cancel();
  return { status: response.status };
}

class ToolError extends Error {}
const write = { readOnlyHint: false, destructiveHint: false, idempotentHint: true };
const destroy = { ...write, destructiveHint: true };
const external = { ...write, openWorldHint: true };

export const tools = [
  tool("gateway_health", "Check Cloudflare database access and the gateway container readiness.", {}, [],
    async ({ db, forward, origin }) => {
      const probe = await forward(new Request(new URL("/health/ready", origin)));
      await probe.body?.cancel();
      const databaseReady = Boolean(await db.prepare("SELECT 1 AS ready").bind().first());
      return { ready: probe.ok && databaseReady, gatewayStatus: probe.status, databaseReady };
    }),
  tool("list_accounts", "List registered gateway accounts and their registered device counts.", page, [],
    async ({ db }, { limit = 50, offset = 0 }) => {
      const { results } = await db.prepare(
        "SELECT u.id AS accountId, count(d.id) AS deviceCount, max(d.last_seen) AS lastSeen " +
        "FROM users u LEFT JOIN devices d ON d.user_id = u.id AND d.deleted_at IS NULL " +
        "WHERE u.deleted_at IS NULL GROUP BY u.id ORDER BY u.id LIMIT ? OFFSET ?"
      ).bind(limit, offset).all();
      return { accounts: results, nextOffset: results.length === limit ? offset + limit : null };
    }),
  onAccount("list_devices", "List Android devices, state, last contact, and SIM configuration.", {}, [],
    (ctx) => ctx.get("/devices", "devices:list")),
  onAccount("set_device_state", "Enable or disable an Android. A disabled phone cannot send queued messages.", {
    deviceId, state: choice("Active", "Disabled"),
  }, ["deviceId", "state"], (ctx, { deviceId, state }) =>
    ctx.api("PATCH", "/devices/" + encodeURIComponent(deviceId), ["devices:update"], { state }), destroy),
  onAccount("remove_device", "Remove a device from this gateway account. The phone must enroll again to use it.", {
    deviceId,
  }, ["deviceId"], (ctx, { deviceId }) => ctx.api("DELETE", "/devices/" + encodeURIComponent(deviceId), ["devices:delete"]), destroy),
  onAccount("send_message", "Queue a text SMS, data SMS, or MMS on a specific Android. Reuse the same message ID and device for retries. A 409 means it already exists; check get_message. Sending can incur carrier charges.", {
    deviceId, id: pathId,
    phoneNumbers: { type: "array", items: { ...string(16), pattern: "^\\+[1-9][0-9]{6,14}$" }, minItems: 1, maxItems: 100, uniqueItems: true },
    textMessage: object({ text: string(65_535) }, ["text"]),
    dataMessage: { type: "object", description: "SMSGate DataMessage object from the gateway OpenAPI schema." },
    mmsMessage: { type: "object", description: "SMSGate MmsMessage object from the gateway OpenAPI schema." },
    isEncrypted: bool, simNumber: integer(1, 3), withDeliveryReport: bool,
    priority: integer(-128, 127), ttl: integer(5, 2_147_483_647), validUntil: timestamp, scheduleAt: timestamp,
  }, ["deviceId", "id", "phoneNumbers"], (ctx, args) => {
    if ([args.textMessage, args.dataMessage, args.mmsMessage].filter(Boolean).length !== 1) {
      throw new ToolError("Set exactly one of textMessage, dataMessage, or mmsMessage.");
    }
    if (args.ttl && args.validUntil) throw new ToolError("Use one of ttl or validUntil.");
    return ctx.api("POST", "/messages", ["messages:send"], { withDeliveryReport: true, ...args });
  }, external),
  onAccount("list_messages", "List outbound messages and their delivery states. Use a small page when requesting message content.", {
    ...listFilter, includeContent: bool, sort: choice("created_at", "-created_at"),
    state: choice("Pending", "Cancelling", "Cancelled", "Processed", "Sent", "Delivered", "Failed"),
  }, [], (ctx, args) => ctx.get("/messages", "messages:list", params(args, { limit: 20 }))),
  onAccount("get_message", "Get recipients, timestamps, and delivery state for one outgoing message ID.", {
    id: pathId,
  }, ["id"], (ctx, { id }) => ctx.get("/messages/" + encodeURIComponent(id), "messages:read")),
  onAccount("cancel_message", "Cancel a pending outgoing message. The carrier may already have accepted a message in progress.", {
    id: pathId,
  }, ["id"], (ctx, { id }) => ctx.api("DELETE", "/messages/" + encodeURIComponent(id), ["messages:cancel"]), destroy),
  onAccount("list_conversations", "List recent dashboard conversations with their latest incoming or outgoing message.", {
    search: string(80),
  }, [], (ctx, { search = "" }) => listConversations(ctx.db, ctx.accountId, params({ q: search })).then(unwrap)),
  onAccount("read_conversation", "Read recent dashboard messages for a number or sender. Use the oldest item's createdAt and id for the previous page.", {
    number: string(80), before: timestamp, beforeId: integer(1, Number.MAX_SAFE_INTEGER),
  }, ["number"], (ctx, args) => readConversation(ctx.db, ctx.accountId, params(args)).then(unwrap)),
  onAccount("list_device_inbox", "List inbox records uploaded by Android. Encrypted content stays in its original encrypted envelope.", {
    ...page, ...range, type: choice("SMS", "DATA_SMS", "MMS", "MMS_DOWNLOADED"),
  }, [], (ctx, args) => ctx.get("/inbox", "inbox:list", params(args, { limit: 20 }))),
  onAccount("read_inbox_attachment", "Retrieve an encrypted inbox attachment as Base64. The device's private encryption keys are required to decrypt it.", {
    id: pathId, partId: integer(1, Number.MAX_SAFE_INTEGER),
  }, ["id", "partId"], async (ctx, { id, partId }) => {
    const response = await ctx.forwardApi("GET", "/inbox/" + encodeURIComponent(id) + "/attachments/" + partId, ["inbox:read"]);
    if (!response.ok) return unwrap(response);
    const bytes = new Uint8Array(await response.arrayBuffer());
    // Chunk the conversion to avoid exceeding the JavaScript argument limit.
    let binary = "";
    for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
    return { encoding: "base64", data: btoa(binary) };
  }),
  onAccount("refresh_device_inbox", "Ask an online Android to export a time range of SMS or MMS. Individual and Batch modes can replay account webhooks.", {
    deviceId, since: timestamp, until: timestamp, webhookDelivery: choice("Disabled", "Individual", "Batch"),
    messageTypes: { type: "array", items: choice("SMS", "MMS"), minItems: 1, maxItems: 2, uniqueItems: true },
  }, ["since", "until"], (ctx, args) => ctx.api("POST", "/inbox/refresh", ["inbox:refresh"], args), { ...external, idempotentHint: false }),
  onAccount("list_webhooks", "List Android webhook configuration. The dashboard-managed webhook is shown without its private callback URL.", {}, [],
    async (ctx) => (await ctx.get("/webhooks", "webhooks:list")).map(hook =>
      hook.id === hookId ? { id: hook.id, event: hook.event, managed: true } : hook)),
  onAccount("save_webhook", "Create or replace an Android webhook using an HTTPS callback URL and an SMSGate event name.", {
    id: pathId, deviceId, url: { ...string(2048), pattern: "^https://" }, event: string(80),
  }, ["id", "url", "event"], (ctx, args) => {
    if (args.id === hookId) throw new ToolError("Use repair_inbox for the dashboard-managed webhook.");
    const url = new URL(args.url);
    if (url.username || url.password) throw new ToolError("Webhook URLs cannot include username or password.");
    return ctx.api("POST", "/webhooks", ["webhooks:write"], args);
  }, external),
  onAccount("delete_webhook", "Delete a named custom Android webhook.", {
    id: pathId,
  }, ["id"], (ctx, { id }) => {
    if (id === hookId) throw new ToolError("Use repair_inbox for the dashboard-managed webhook.");
    return ctx.api("DELETE", "/webhooks/" + encodeURIComponent(id), ["webhooks:delete"]);
  }, destroy),
  onAccount("get_settings", "Read the account's current Android SMSGate settings.", {}, [],
    (ctx) => ctx.get("/settings", "settings:read")),
  onAccount("update_settings", "Patch the selected Android SMSGate settings. Read get_settings before editing.", {
    settings: settingsSchema,
  }, ["settings"], (ctx, { settings }) => ctx.api("PATCH", "/settings", ["settings:write"], settings), destroy),
  onAccount("replace_settings", "Replace the entire Android settings object. Omitted overrides are removed.", {
    settings: settingsSchema,
  }, ["settings"], (ctx, { settings }) => ctx.api("PUT", "/settings", ["settings:write"], settings), destroy),
  onAccount("diagnose_account", "Inspect Android check-in timestamps, recent delivery counts, and dashboard inbox setup.", {}, [],
    async (ctx) => {
      const devices = await ctx.get("/devices", "devices:list");
      const [messages, inbox] = await ctx.db.batch([
        ctx.db.prepare("SELECT state, count(*) AS count FROM messages WHERE user_id = ? AND deleted_at IS NULL " +
          "AND created_at >= strftime('%Y-%m-%d %H:%M:%S', 'now', '-1 day') GROUP BY state").bind(ctx.accountId),
        ctx.db.prepare("SELECT h.import_requested_at AS importRequestedAt, " +
          "EXISTS(SELECT 1 FROM webhooks w WHERE w.user_id = ? AND w.ext_id = ? AND w.deleted_at IS NULL " +
          "AND w.event = 'sms:received' AND w.device_id IS NULL) AS webhookInstalled, " +
          "(SELECT max(s.created_at) FROM dashboard_sms s WHERE s.user_id = ? AND s.direction = 'incoming') AS lastIncoming " +
          "FROM (SELECT 1) LEFT JOIN dashboard_sms_hooks h ON h.user_id = ?").bind(ctx.accountId, hookId, ctx.accountId, ctx.accountId),
      ]);
      return { devices: devices.map(device => ({
        id: device.id, name: device.name, state: device.state, lastSeen: device.lastSeen,
        seenRecently: device.state === "Active" && Date.now() - Date.parse(device.lastSeen) < 20 * 60_000,
      })), outgoingLast24Hours: messages.results, inbox: inbox.results[0] };
    }),
  onAccount("repair_inbox", "Restore a missing dashboard inbox webhook and request the last seven days of messages over SSE. Call again after 15 seconds if webhook setup is in progress. An offline Android must reconnect.", {}, [],
    async ({ env, forward, origin, accountId }) => {
      const auth = await gatewayBearer(env, accountId, ["webhooks:write", "inbox:refresh"]);
      return unwrap(await syncInbox(new Request(origin, { headers: { Authorization: auth } }), env, forward, accountId, true));
    }, external),
  tool("list_admin_activity", "Read recent MCP tool activity by key label and outcome. Arguments and SMS content are excluded.", page, [],
    async ({ db }, { limit = 50, offset = 0 }) => {
      const { results } = await db.prepare(
        "SELECT k.label AS keyLabel, a.account_id AS accountId, a.tool, a.succeeded, a.created_at AS createdAt " +
        "FROM mcp_activity a JOIN mcp_keys k ON k.id = a.key_id ORDER BY a.created_at DESC, a.id DESC LIMIT ? OFFSET ?"
      ).bind(limit, offset).all();
      return { activity: results, nextOffset: results.length === limit ? offset + limit : null };
    }),
];

export function valid(args, schema) {
  if (schema.type === "object") {
    return args !== null && typeof args === "object" && !Array.isArray(args) &&
      (schema.required ?? []).every(key => Object.hasOwn(args, key)) &&
      Object.entries(args).every(([key, value]) => Object.hasOwn(schema.properties ?? {}, key)
        ? valid(value, schema.properties[key]) : schema.additionalProperties !== false);
  }
  if (schema.type === "string") {
    return typeof args === "string" && args.length >= (schema.minLength ?? 0) && args.length <= (schema.maxLength ?? Infinity) &&
      (!schema.enum || schema.enum.includes(args)) && (!schema.pattern || new RegExp(schema.pattern, "u").test(args)) &&
      (!schema.format || (/[Tt].*(?:[Zz]|[+-]\d{2}:\d{2})$/.test(args) && Number.isFinite(Date.parse(args))));
  }
  if (schema.type === "array") {
    return Array.isArray(args) && args.length >= schema.minItems && args.length <= schema.maxItems &&
      args.every(value => valid(value, schema.items)) && (!schema.uniqueItems || args.length === new Set(args).size);
  }
  if (schema.type === "integer") return Number.isSafeInteger(args) && args >= schema.minimum && args <= schema.maximum;
  return typeof args === "boolean";
}

export async function callTool(tool, input, env, forward, origin) {
  const { accountId, ...args } = input;
  const db = env.DB;
  if (accountId && !await db.prepare("SELECT 1 FROM users WHERE id = ? AND deleted_at IS NULL").bind(accountId).first()) {
    throw new ToolError("Unknown account. Use list_accounts to find an active account ID.");
  }
  const forwardApi = async (method, path, scopes, body, query) => {
    const url = new URL(prefix + path, origin);
    if (query) url.search = query;
    const headers = { Authorization: await gatewayBearer(env, accountId, scopes) };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    return forward(new Request(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }));
  };
  const api = async (...request) => unwrap(await forwardApi(...request));
  const get = (path, scope, query) => api("GET", path, [scope], undefined, query);
  return tool.run({ accountId, api, db, env, forward, forwardApi, get, origin }, args);
}

export function toolError(error) {
  if (error instanceof ToolError) return error.message;
  console.error("MCP gateway tool failed", error?.name);
  return "The gateway could not complete the operation. Check gateway_health before retrying.";
}
