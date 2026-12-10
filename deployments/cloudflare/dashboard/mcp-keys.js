export function mcpKeyDialog(authorized) {
  const byId = id => document.getElementById(id);
  const open = byId("mcp-open");
  const close = byId("mcp-close");
  const dialog = byId("mcp-dialog");
  const form = byId("mcp-create");
  const generate = form.querySelector("button[type=submit]");
  const label = byId("mcp-label");
  const expiry = byId("mcp-expiry");
  const secret = byId("mcp-secret");
  const reveal = byId("mcp-reveal");
  const list = byId("mcp-list");
  const status = byId("mcp-feedback");
  const date = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
  let account;
  let busy = false;

  byId("mcp-endpoint").value = new URL("/mcp", location.origin).href;
  const keys = (current, suffix = "", options = {}) =>
    authorized(current, "/mcp/keys" + suffix, { dashboard: true, ...options });

  function message(text, tone = "") {
    status.textContent = text;
    status.dataset.tone = tone;
    status.hidden = !text;
  }

  function render(items) {
    list.replaceChildren();
    byId("mcp-empty").hidden = items.length > 0;
    for (const key of items) {
      const item = document.createElement("li");
      const details = document.createElement("div");
      const title = document.createElement("strong");
      title.textContent = key.label;
      const metadata = document.createElement("p");
      const expired = key.expiresAt && key.expiresAt <= Date.now();
      const state = key.revokedAt ? "Revoked " + date.format(key.revokedAt) : expired ? "Expired " + date.format(key.expiresAt)
        : key.expiresAt ? "Expires " + date.format(key.expiresAt) : "No expiration";
      metadata.textContent = key.prefix + "… · " + state +
        (key.lastUsedAt ? " · Last used " + date.format(key.lastUsedAt) : "");
      details.append(title, metadata);
      item.append(details);
      if (!key.revokedAt && !expired) {
        const revoke = document.createElement("button");
        revoke.type = "button";
        revoke.className = "text-button";
        revoke.textContent = "Revoke";
        revoke.setAttribute("aria-label", "Revoke " + key.label);
        revoke.addEventListener("click", async () => {
          if (busy) return;
          const current = account;
          revoke.disabled = true;
          try {
            const response = await keys(current, "/" + key.id, { method: "DELETE" });
            if (!response?.ok) throw new Error();
            if (account === current) {
              if (secret.dataset.keyId === key.id) clearSecret();
              await refresh(current);
              message("API key revoked.");
            }
          } catch {
            if (account === current) message("Could not revoke the key. Try again.", "error");
          } finally {
            revoke.disabled = false;
          }
        });
        item.append(revoke);
      }
      list.append(item);
    }
  }

  async function refresh(current) {
    const response = await keys(current);
    if (!response?.ok) return false;
    const { keys: items } = await response.json();
    if (account !== current) return false;
    render(items);
    return true;
  }

  function clearSecret() {
    secret.value = "";
    delete secret.dataset.keyId;
    reveal.hidden = true;
  }

  open.addEventListener("click", async () => {
    dialog.showModal();
    try {
      if (!await refresh(account)) message("Could not load keys. Sign in again to retry.", "error");
    } catch {
      message("Could not load keys. Try again.", "error");
    }
  });
  close.addEventListener("click", () => dialog.close());
  dialog.addEventListener("cancel", event => { if (busy) event.preventDefault(); });
  dialog.addEventListener("close", () => {
    clearSecret();
    message("");
    form.reset();
  });
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (busy || !account || !label.value.trim()) return;
    const current = account;
    busy = close.disabled = generate.disabled = true;
    try {
      const response = await keys(current, "", { method: "POST",
        body: { label: label.value.trim(), expiresInDays: expiry.value ? Number(expiry.value) : null },
      });
      if (account !== current) return;
      if (response?.status !== 201) throw new Error();
      const created = await response.json();
      if (account !== current) return;
      secret.value = created.key;
      secret.dataset.keyId = created.id;
      reveal.hidden = false;
      secret.select();
      label.value = "";
      message("API key created.");
      await refresh(current);
    } catch {
      if (account === current) message("Could not refresh MCP keys. Check the key list before trying again.", "error");
    } finally {
      if (account === current) busy = close.disabled = generate.disabled = false;
    }
  });
  byId("mcp-copy").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(secret.value);
      message("API key copied.");
    } catch {
      secret.select();
      message("Select and copy the API key.");
    }
  });

  return {
    async enable(current) {
      account = current;
      try {
        if (await refresh(current) && account === current) open.hidden = false;
      } catch {
        // A later sign-in can retry the management permission check.
      }
    },
    reset() {
      account = undefined;
      open.hidden = true;
      busy = close.disabled = generate.disabled = false;
      dialog.close();
      clearSecret();
      list.replaceChildren();
    },
  };
}
