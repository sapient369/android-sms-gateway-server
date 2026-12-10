const encoder = new TextEncoder();

export function base64url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
}

export function gatewayClaims(authorization) {
  try {
    const payload = authorization.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    const bytes = Uint8Array.from(atob(payload), character => character.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
}

// The Worker and Go container share the signing secret. These credentials
// are scoped to one operation and sent only over the private container binding.
export async function gatewayBearer(env, userId, scopes) {
  const header = base64url(encoder.encode(JSON.stringify({ alg: "HS256", typ: "JWT" })));
  const issued = Math.floor(Date.now() / 1000);
  const claims = base64url(encoder.encode(JSON.stringify({
    iss: env.TURNSTILE_HOSTNAME, sub: userId, user_id: userId,
    iat: issued, exp: issued + 45, jti: crypto.randomUUID(), scopes,
  })));
  const key = await crypto.subtle.importKey("raw", encoder.encode(env.JWT_SECRET),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const unsigned = `${header}.${claims}`;
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(unsigned));
  return `Bearer ${unsigned}.${base64url(new Uint8Array(signature))}`;
}
