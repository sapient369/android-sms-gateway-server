import { readJSON } from "./dashboard-chat.js";
import { json } from "./dashboard-login.js";
import { base64url } from "./gateway-auth.js";
import { authorizeDashboardAdmin } from "./dashboard-admin.js";

const encoder = new TextEncoder();
const day = 86_400_000;
const keyPath = "/dashboard/mcp/keys";
const sha256 = async key => base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(key))));

export async function authenticateMcp(request, env) {
  const auth = request.headers.get("Authorization");
  if (!env.MCP_ADMIN_USER_ID || !/^Bearer smg_mcp_[A-Za-z0-9_-]{43}$/.test(auth ?? "")) return null;
  return env.DB.prepare(`SELECT k.id FROM mcp_keys k JOIN users u ON u.id = k.owner_id
    WHERE k.secret_hash = ? AND k.owner_id = ? AND k.revoked_at IS NULL
    AND u.deleted_at IS NULL AND (k.expires_at IS NULL OR k.expires_at > ?)`)
    .bind(await sha256(auth.slice(7)), env.MCP_ADMIN_USER_ID, Date.now()).first();
}

export async function dashboardMcpKeys(request, env, forward) {
  const url = new URL(request.url);
  const owner = await authorizeDashboardAdmin(request, env, forward);
  if (owner instanceof Response) return owner;

  const db = env.DB;
  const now = Date.now();
  if (url.pathname === keyPath && request.method === "GET") {
    const { results } = await db.prepare(`SELECT id, label, prefix, created_at AS createdAt,
      expires_at AS expiresAt, revoked_at AS revokedAt, (SELECT max(created_at)
        FROM mcp_activity WHERE key_id = mcp_keys.id) AS lastUsedAt
      FROM mcp_keys WHERE owner_id = ? ORDER BY (revoked_at IS NOT NULL), created_at DESC`).bind(owner).all();
    return json({ keys: results });
  }
  if (url.pathname === keyPath && request.method === "POST") {
    const data = await readJSON(request, 4096);
    const label = typeof data?.label === "string" ? data.label.trim() : "";
    const days = data?.expiresInDays;
    if (!label || label.length > 80 || ![null, 7, 30, 90].includes(days)) {
      return json({ error: "invalid_key_options" }, 400);
    }
    const id = crypto.randomUUID();
    const key = "smg_mcp_" + base64url(crypto.getRandomValues(new Uint8Array(32)));
    const prefix = key.slice(0, 16);
    const expiresAt = days === null ? null : now + days * day;
    await db.prepare(`INSERT INTO mcp_keys (id, owner_id, label, secret_hash, prefix, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).bind(id, owner, label, await sha256(key), prefix, now, expiresAt).run();
    return json({ id, key, prefix, label, expiresAt }, 201);
  }
  if (request.method === "DELETE" && /^\/dashboard\/mcp\/keys\/[a-f0-9-]{36}$/.test(url.pathname)) {
    const id = url.pathname.slice(keyPath.length + 1);
    await db.prepare(`UPDATE mcp_keys SET revoked_at = ? WHERE id = ? AND owner_id = ? AND revoked_at IS NULL`)
      .bind(now, id, owner).run();
    return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
  }
  return json({ error: "not_found" }, 404);
}

export async function expireMcpActivity(db) {
  await db.prepare("DELETE FROM mcp_activity WHERE created_at < ?").bind(Date.now() - 30 * day).run();
}
