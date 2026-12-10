const api = "/api/3rdparty/v1";
const byId = id => document.getElementById(id);
const signInForm = byId("sign-in-form");
const sendForm = byId("send-form");
const username = byId("username");
const password = byId("password");
const recipient = byId("recipient");
const message = byId("message");
const checkStatus = byId("check-status");

let session;
let currentMessage;
let pollTimer;

function feedback(id, text, tone = "") {
  const element = byId(id);
  if (element.textContent !== text) element.textContent = text;
  element.dataset.tone = tone;
  element.hidden = !text;
}

function showResult(text, tone) {
  byId("result").hidden = false;
  feedback("send-status", text, tone);
}

function request(path, { auth, method = "GET", body } = {}) {
  const headers = { Accept: "application/json" };
  if (auth) headers.Authorization = auth;
  if (body) headers["Content-Type"] = "application/json";
  return fetch(`${api}${path}`, {
    method,
    headers,
    body: body && JSON.stringify(body),
    cache: "no-store",
    credentials: "omit",
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
}

function signOut(reason = "") {
  session = undefined;
  currentMessage = undefined;
  clearTimeout(pollTimer);
  sendForm.reset();
  recipient.setCustomValidity("");
  message.setCustomValidity("");
  sendForm.querySelector("button").disabled = false;
  byId("account-name").textContent = "";
  byId("account").hidden = true;
  byId("compose").hidden = true;
  byId("result").hidden = true;
  byId("sign-in").hidden = false;
  feedback("sign-in-status", reason, "error");
  username.focus();
}

function updateTokens(account, tokens) {
  const expires = Date.parse(tokens.expires_at);
  if (!tokens.access_token || !tokens.refresh_token || !Number.isFinite(expires)) {
    throw new Error("Invalid token response");
  }
  account.access = tokens.access_token;
  account.refresh = tokens.refresh_token;
  account.expires = expires;
}

async function authorized(account, path, options) {
  if (Date.now() + 5_000 >= account.expires) {
    account.refreshing ??= (async () => {
      const response = await request("/auth/token/refresh", {
        auth: `Bearer ${account.refresh}`,
        method: "POST",
      });
      if (response.status === 401 || response.status === 403) {
        if (session === account) signOut("Your session expired. Sign in again.");
        return;
      }
      if (!response.ok) throw new Error("Could not refresh the session");
      updateTokens(account, await response.json());
    })().finally(() => { account.refreshing = undefined; });
    await account.refreshing;
  }
  if (session !== account) return;

  const response = await request(path, { ...options, auth: `Bearer ${account.access}` });
  if (response.status === 401 && session === account) {
    signOut("Your session expired. Sign in again.");
    return;
  }
  return response;
}

signInForm.addEventListener("submit", async event => {
  event.preventDefault();
  const button = signInForm.querySelector("button");
  if (button.disabled) return;
  button.disabled = true;
  feedback("sign-in-status", "Signing in…");

  const name = username.value.trim();
  const encoded = new TextEncoder().encode(`${name}:${password.value}`);
  const auth = `Basic ${btoa(Array.from(encoded, byte => String.fromCharCode(byte)).join(""))}`;
  try {
    const response = await request("/auth/token", {
      auth,
      method: "POST",
      body: { scopes: ["messages:send", "messages:read"] },
    });
    if (response.status === 401 || response.status === 403) {
      feedback("sign-in-status", "Check your SMSGate username and password.", "error");
      password.focus();
      return;
    }
    if (!response.ok) throw new Error("Could not sign in");
    const account = {};
    updateTokens(account, await response.json());
    session = account;
    password.value = "";
    byId("account-name").textContent = name;
    byId("account").hidden = false;
    byId("sign-in").hidden = true;
    byId("compose").hidden = false;
    recipient.focus();
  } catch {
    feedback("sign-in-status", "The gateway is unavailable. Try signing in again.", "error");
  } finally {
    button.disabled = false;
  }
});

byId("sign-out").addEventListener("click", () => signOut());
recipient.addEventListener("input", () => recipient.setCustomValidity(""));
message.addEventListener("input", () => message.setCustomValidity(""));

const statuses = {
  Pending: ["Queued for your Android"],
  Processed: ["Picked up by your Android"],
  Sent: ["Sent by your Android. Waiting for a delivery report"],
  Delivered: ["Delivered", "success"],
  Failed: ["SMS failed to send", "error"],
  Cancelling: ["Cancelling"],
  Cancelled: ["Cancelled", "error"],
};

async function poll(account, job) {
  try {
    const response = await authorized(account, `/messages/${job.id}`);
    if (session !== account || currentMessage !== job) return;
    if (response?.ok) {
      const { state } = await response.json();
      if (session !== account || currentMessage !== job) return;
      if (job.unconfirmedDraft !== undefined) {
        if (message.value === job.unconfirmedDraft) message.value = "";
        delete job.unconfirmedDraft;
      }
      const [label, tone] = statuses[state] ?? ["Waiting for status"];
      job.state = state;
      showResult(`${label} · ${job.number}`, tone);
      if (tone) return;
    }
  } catch {
    // A disconnected browser can resume checking the same message ID.
  }
  if (session !== account || currentMessage !== job) return;
  if (Date.now() < job.deadline) {
    pollTimer = setTimeout(() => poll(account, job), 2_500);
    return;
  }
  if (!job.state) {
    showResult(`Couldn't confirm submission to ${job.number}. Check the status before sending again.`, "error");
  }
  checkStatus.hidden = false;
}

checkStatus.addEventListener("click", () => {
  if (!session || !currentMessage) return;
  checkStatus.hidden = true;
  currentMessage.deadline = Date.now() + 90_000;
  poll(session, currentMessage);
});

sendForm.addEventListener("submit", async event => {
  event.preventDefault();
  const button = sendForm.querySelector("button[type=submit]");
  const account = session;
  if (!account || button.disabled) return;

  const number = recipient.value.trim().replace(/[ ()-]/g, "");
  if (!/^\+[1-9][0-9]{6,14}$/.test(number)) {
    recipient.setCustomValidity("Enter a phone number starting with + and its country code.");
    recipient.reportValidity();
    return;
  }
  const original = message.value;
  const text = original.trim();
  if (!text) {
    message.setCustomValidity("Enter a message to send.");
    message.reportValidity();
    return;
  }

  const job = { id: crypto.randomUUID(), number, deadline: Date.now() + 90_000 };
  currentMessage = job;
  clearTimeout(pollTimer);
  checkStatus.hidden = true;
  button.disabled = true;
  let queued = false;
  showResult(`Submitting SMS to ${number}…`);
  try {
    const response = await authorized(account, "/messages", {
      method: "POST",
      body: { id: job.id, phoneNumbers: [number], textMessage: { text }, withDeliveryReport: true },
    });
    if (session !== account) return;
    if (response.status === 202) {
      queued = true;
      if (message.value === original) message.value = "";
      showResult(`Queued for your Android · ${number}`);
    } else if (response.status < 500 && response.status !== 409) {
      showResult(`The gateway rejected this SMS. Check the number and message, then try again (HTTP ${response.status}).`, "error");
      return;
    }
  } catch {
    if (session !== account) return;
  } finally {
    if (session === account) button.disabled = false;
  }
  if (!queued) {
    job.unconfirmedDraft = original;
    showResult(`Checking whether the gateway queued the SMS to ${number}…`);
  }
  // A failed response can hide a successful write. Check the original ID without sending again.
  poll(account, job);
});
