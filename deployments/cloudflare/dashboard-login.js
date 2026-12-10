const action = "smsgate_login";
const scopes = ["messages:send", "messages:read", "devices:list", "webhooks:write", "webhooks:delete", "inbox:read", "inbox:refresh", "mcp:keys"];
const verificationEndpoint = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const noStore = { "Cache-Control": "no-store" };

export function json(body, status = 200) {
  return Response.json(body, { status, headers: noStore });
}

export function dashboardConfig(request, env) {
  if (request.method !== "GET") return new Response(null, { status: 405, headers: { Allow: "GET" } });
  if (!env.TURNSTILE_SITE_KEY || !env.TURNSTILE_SECRET) return json({ error: "verification_unavailable" }, 503);
  return json({ siteKey: env.TURNSTILE_SITE_KEY, action });
}

export async function dashboardLogin(request, env, forward) {
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
  const url = new URL(request.url);
  if (request.headers.has("Origin") && request.headers.get("Origin") !== url.origin) {
    return json({ error: "invalid_origin" }, 403);
  }

  const token = request.headers.get("X-Turnstile-Token");
  if (!token || token.length > 2048) return json({ error: "verification_required" }, 403);
  const auth = request.headers.get("Authorization");
  if (!auth?.startsWith("Basic ") || auth.length > 4096) return json({ error: "invalid_credentials" }, 401);
  if (!env.TURNSTILE_SECRET || !env.TURNSTILE_HOSTNAME) return json({ error: "verification_unavailable" }, 503);

  const form = new URLSearchParams({ secret: env.TURNSTILE_SECRET, response: token });
  const ip = request.headers.get("CF-Connecting-IP");
  if (ip) form.set("remoteip", ip);
  try {
    const response = await fetch(verificationEndpoint, {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) return json({ error: "verification_unavailable" }, 503);
    const result = await response.json();
    if (result["error-codes"]?.some(code => code === "internal-error" || code === "invalid-input-secret")) {
      return json({ error: "verification_unavailable" }, 503);
    }
    if (!result.success || result.hostname !== env.TURNSTILE_HOSTNAME || result.action !== action) {
      return json({ error: "verification_failed" }, 403);
    }
  } catch {
    return json({ error: "verification_unavailable" }, 503);
  }

  const upstream = new Request(new URL("/api/3rdparty/v1/auth/token", url), {
    method: "POST",
    headers: { Authorization: auth, "Content-Type": "application/json" },
    body: JSON.stringify({ scopes }),
  });
  const response = await forward(upstream);
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "no-store");
  return new Response(response.body, { status: response.status, headers });
}
