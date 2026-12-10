import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { dashboardConfig, dashboardLogin } from "./dashboard-login.js";
import { dashboardRestTokens } from "./dashboard-admin.js";
import { dashboardChat, expireConversations } from "./dashboard-chat.js";
import { mcp } from "./mcp.js";
import { dashboardMcpKeys, expireMcpActivity } from "./mcp-keys.js";

const databaseHost = "smsgate-d1.internal";
const gatewayPort = 3000;

function parameter(value) {
  if (value !== null && typeof value === "object") {
    return Uint8Array.fromBase64(value.bytes).buffer;
  }
  return value;
}

function cell(value) {
  if (value instanceof ArrayBuffer) return Array.from(new Uint8Array(value));
  if (ArrayBuffer.isView(value)) return Array.from(value);
  return value;
}

// This entrypoint is available to the gateway container through its outbound
// intercept. The public Worker never dispatches requests to this entrypoint.
export class DatabaseBinding extends WorkerEntrypoint {
  async fetch(request) {
    if (request.method !== "POST" || new URL(request.url).hostname !== databaseHost) {
      return new Response(null, { status: 404 });
    }

    try {
      const statements = await request.json();
      const prepared = statements.map(({ sql, args = [] }) => this.env.DB.prepare(sql).bind(...args.map(parameter)));
      const results = await this.env.DB.batch(prepared);
      return Response.json(results.map(({ results: rows = [], meta }) => {
        const columns = rows.length > 0 ? Object.keys(rows[0]) : [];
        return {
          columns,
          rows: rows.map(row => columns.map(name => cell(row[name]))),
          changes: meta.changes ?? 0,
          lastId: meta.last_row_id ?? 0,
        };
      }));
    } catch (error) {
      if (String(error).includes("UNIQUE constraint failed")) {
        return new Response(null, { status: 409 });
      }
      console.error("D1 operation failed", String(error));
      return new Response(null, { status: 502 });
    }
  }
}

export class GatewayContainer extends DurableObject {
  startup;

  async fetch(request) {
    if (!this.startup || (this.startup.ready && !this.ctx.container.running)) {
      const startup = this.startup = { ready: false };
      startup.promise = this.startAndWait(startup).then(() => { startup.ready = true; });
    }
    const startup = this.startup;
    try {
      await startup.promise;
    } catch (error) {
      if (this.startup === startup) this.startup = undefined;
      console.error("SMSGate startup failed", String(error));
      return new Response("SMSGate is starting", { status: 503, headers: { "Retry-After": "5" } });
    }

    const url = new URL(request.url);
    url.protocol = "http:";
    url.hostname = "localhost";
    url.port = String(gatewayPort);
    const proxied = new Request(url, request);
    proxied.headers.delete("host");
    return this.ctx.container.getTcpPort(gatewayPort).fetch(proxied);
  }

  async startAndWait(startup) {
    const container = this.ctx.container;
    const image = container.images.base;
    if (container.running) {
      const info = await container.inspect();
      if (info?.image && info.image !== image) await container.destroy();
    }
    if (!container.running) {
      if (!this.env.GATEWAY_PRIVATE_TOKEN || !this.env.JWT_SECRET) {
        throw new Error("missing gateway credentials");
      }
      await container.interceptOutboundHttp(databaseHost, this.ctx.exports.DatabaseBinding({}));
      container.start({
        image,
        instance: "basic",
        enableInternet: true,
        env: {
          GATEWAY__MODE: "private",
          GATEWAY__PRIVATE_TOKEN: this.env.GATEWAY_PRIVATE_TOKEN,
          JWT__SECRET: this.env.JWT_SECRET,
          JWT__ISSUER: "sms.basar.uz",
          DATABASE__D1_ENDPOINT: `http://${databaseHost}/`,
          HTTP__LISTEN: ":3000",
          SSE__ONLY: "true",
          TZ: "UTC",
        },
      });
    }

    // Also track an existing container when the Durable Object wakes up.
    this.ctx.waitUntil(container.monitor().catch(() => {}).finally(() => {
      if (this.startup === startup) this.startup = undefined;
    }));
    const port = container.getTcpPort(gatewayPort);
    for (let attempt = 0; attempt < 100; attempt++) {
      if (this.startup !== startup) throw new Error("gateway exited during startup");
      try {
        const probe = await port.fetch("http://localhost:3000/health/ready");
        await probe.body?.cancel();
        if (probe.ok && probe.headers.get("link")?.includes("api-catalog")) return;
      } catch {
        // The process may not be listening yet.
      }
      await scheduler.wait(200);
    }
    throw new Error("gateway readiness probe timed out");
  }
}

export default {
  fetch(request, env, context) {
    const path = new URL(request.url).pathname;
    if (path === "/dashboard/config") return dashboardConfig(request, env);

    const gateway = env.GATEWAY.getByName("smsgate-production");
    if (path === "/dashboard/rest/tokens") return dashboardRestTokens(request, env, request => gateway.fetch(request));
    if (path === "/mcp") return mcp(request, env, request => gateway.fetch(request), context);
    if (path === "/dashboard/mcp/keys" || path.startsWith("/dashboard/mcp/keys/")) {
      return dashboardMcpKeys(request, env, request => gateway.fetch(request));
    }
    if (path === "/dashboard/login") return dashboardLogin(request, env, request => gateway.fetch(request));
    if (path.startsWith("/dashboard/chat/") || path.startsWith("/dashboard/incoming/")) {
      return dashboardChat(request, env, request => gateway.fetch(request));
    }
    return gateway.fetch(request);
  },
  async scheduled(_controller, env) {
    await Promise.all([expireConversations(env.DB), expireMcpActivity(env.DB)]);
  },
};
