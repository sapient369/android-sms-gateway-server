export function restTokenDialog(authorized) {
  const byId = id => document.getElementById(id);
  const open = byId("rest-tokens-open");
  const close = byId("rest-tokens-close");
  const dialog = byId("rest-tokens-dialog");
  const generate = byId("rest-tokens-generate");
  const reveal = byId("rest-tokens-reveal");
  const access = byId("rest-token-access");
  const refresh = byId("rest-token-refresh");
  const expiry = byId("rest-tokens-expiry");
  const status = byId("rest-tokens-feedback");
  const date = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
  let account;

  function feedback(text, tone = "") {
    status.textContent = text;
    status.dataset.tone = tone;
    status.hidden = !text;
  }

  function clear() {
    access.value = "";
    refresh.value = "";
    expiry.textContent = "";
    reveal.hidden = true;
    generate.hidden = false;
    feedback("");
  }

  function pending(value) {
    close.disabled = value;
    generate.disabled = value;
  }

  open.addEventListener("click", () => {
    clear();
    dialog.showModal();
  });
  close.addEventListener("click", () => {
    clear();
    dialog.close();
  });
  dialog.addEventListener("cancel", event => {
    if (generate.disabled) event.preventDefault();
    else clear();
  });

  generate.addEventListener("click", async () => {
    const current = account;
    if (!current || generate.disabled) return;
    pending(true);
    feedback("Generating REST tokens…");
    try {
      const response = await authorized(current, "/rest/tokens", { dashboard: true, method: "POST" });
      if (account !== current) return;
      if (response?.status !== 201) throw new Error();
      const tokens = await response.json();
      if (account !== current) return;
      access.value = tokens.access_token;
      refresh.value = tokens.refresh_token;
      expiry.textContent = "Access token expires " + date.format(new Date(tokens.expires_at)) + ".";
      reveal.hidden = false;
      generate.hidden = true;
      byId("rest-token-copy-access").focus();
      feedback("REST tokens generated.");
    } catch {
      if (account === current) feedback("Could not generate REST tokens. Try again.", "error");
    } finally {
      if (account === current) pending(false);
    }
  });

  for (const [kind, input] of [["access", access], ["refresh", refresh]]) {
    byId("rest-token-copy-" + kind).addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(input.value);
        feedback("Copied the " + kind + " token.");
      } catch {
        input.focus();
        input.select();
        feedback("Copy the selected " + kind + " token.");
      }
    });
  }

  return {
    async enable(current) {
      account = current;
      try {
        const response = await authorized(current, "/rest/tokens", { dashboard: true });
        if (account === current && response?.status === 204) open.hidden = false;
      } catch {
        // A later sign-in can retry the management permission check.
      }
    },
    reset() {
      account = undefined;
      open.hidden = true;
      pending(false);
      dialog.close();
      clear();
    },
  };
}
