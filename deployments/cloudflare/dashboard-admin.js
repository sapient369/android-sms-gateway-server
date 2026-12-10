import { json } from "./dashboard-login.js";
import { gatewayBearer, gatewayClaims } from "./gateway-auth.js";

const verificationScopes = ["messages:send", "messages:read"];

export async function authorizeDashboardAdmin(request, env, forward) {
  const url = new URL(request.url);
  if (request.headers.has("Origin") && request.headers.get("Origin") !== url.origin) {
    return json({ error: "invalid_origin" }, 403);
  }
  const authorization = request.headers.get("Authorization");
  if (!authorization?.startsWith("Bearer ")) return json({ error: "login_required" }, 401);
  const owner = env.MCP_ADMIN_USER_ID;
  const claims = gatewayClaims(authorization);
  if (!owner || claims?.user_id !== owner || !Array.isArray(claims.scopes) || !claims.scopes.includes("mcp:keys")) {
    return json({ error: "admin_required" }, 403);
  }

  // Validate the exact JWT and its revocation state with the gateway.
  const verified = await forward(new Request(new URL("/api/3rdparty/v1/devices", url), {
    headers: { Authorization: authorization },
  }));
  await verified.body?.cancel();
  if (!verified.ok) return json({ error: "session_verification_failed" }, verified.status);
  if (!await env.DB.prepare("SELECT 1 FROM users WHERE id = ? AND deleted_at IS NULL").bind(owner).first()) {
    return json({ error: "admin_required" }, 403);
  }
  return owner;
}

export async function dashboardRestTokens(request, env, forward) {
  if (request.method !== "POST" && request.method !== "GET") {
    return new Response(null, { status: 405, headers: { Allow: "GET, POST", "Cache-Control": "no-store" } });
  }
  const owner = await authorizeDashboardAdmin(request, env, forward);
  if (owner instanceof Response) return owner;
  if (request.method === "GET") {
    return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
  }
  try {
    const internal = await gatewayBearer(env, owner, ["tokens:manage"]);
    const upstream = await forward(new Request(new URL("/api/3rdparty/v1/auth/token", request.url), {
      method: "POST",
      headers: { Authorization: internal, "Content-Type": "application/json" },
      body: JSON.stringify({ scopes: verificationScopes }),
    }));
    if (upstream.status !== 201) {
      await upstream.body?.cancel();
      return json({ error: "token_issuance_failed" }, 502);
    }
    const { access_token, refresh_token, expires_at } = await upstream.json();
    if (!access_token || !refresh_token || !Number.isFinite(Date.parse(expires_at))) {
      return json({ error: "token_issuance_failed" }, 502);
    }
    return json({ access_token, refresh_token, expires_at }, 201);
  } catch {
    return json({ error: "token_issuance_failed" }, 502);
  }
}
