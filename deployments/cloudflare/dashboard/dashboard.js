const api = "/api/3rdparty/v1";
const byId = id => document.getElementById(id);
const signInForm = byId("sign-in-form");
const signInButton = signInForm.querySelector("button[type=submit]");
const sendForm = byId("send-form");
const username = byId("username");
const password = byId("password");
const recipient = byId("recipient");
const message = byId("message");
const checkStatus = byId("check-status");

let session;
let currentMessage;
let pollTimer;
let activityTimer;
let historyOffset = 0;
let historyVersion = 0;
let widgetId;
let challengeToken;
let loginPending = false;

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

function request(path, { auth, method = "GET", body, dashboard = false, challenge } = {}) {
  const headers = { Accept: "application/json" };
  if (auth) headers.Authorization = auth;
  if (body) headers["Content-Type"] = "application/json";
  if (challenge) headers["X-Turnstile-Token"] = challenge;
  return fetch(`${dashboard ? "/dashboard" : api}${path}`, {
    method,
    headers,
    body: body && JSON.stringify(body),
    cache: "no-store",
    credentials: "omit",
    redirect: "error",
    signal: AbortSignal.timeout(dashboard ? 25_000 : 10_000),
  });
}

function setChallenge(token) {
  challengeToken = token;
  signInButton.disabled = !token || loginPending;
}

function resetChallenge() {
  setChallenge(undefined);
  if (widgetId !== undefined) window.turnstile.reset(widgetId);
}

async function renderChallenge() {
  const notice = byId("turnstile");
  notice.textContent = "Loading security check…";
  try {
    const config = await request("/config", { dashboard: true });
    if (!config.ok) throw new Error("Security check unavailable");
    const { siteKey, action } = await config.json();
    await new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
      script.onload = resolve;
      script.onerror = reject;
      document.head.append(script);
    });
    notice.textContent = "";
    widgetId = window.turnstile.render(notice, {
      sitekey: siteKey,
      action,
      theme: "light",
      size: "flexible",
      "response-field": false,
      callback: setChallenge,
      "expired-callback": () => setChallenge(undefined),
      "timeout-callback": resetChallenge,
      "error-callback": () => { setChallenge(undefined); },
    });
  } catch {
    notice.textContent = "The security check could not load. Refresh the page to try again.";
  }
}

function signOut(reason = "") {
  session = undefined;
  currentMessage = undefined;
  clearTimeout(pollTimer);
  clearInterval(activityTimer);
  historyVersion++;
  historyOffset = 0;
  sendForm.reset();
  recipient.setCustomValidity("");
  message.setCustomValidity("");
  sendForm.querySelector("button").disabled = false;
  byId("account-name").textContent = "";
  byId("account").hidden = true;
  byId("compose").hidden = true;
  byId("history").hidden = true;
  byId("history-items").replaceChildren();
  byId("history-controls").hidden = true;
  byId("result").hidden = true;
  byId("sign-in").hidden = false;
  resetChallenge();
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
  if (loginPending || !challengeToken) return;
  const challenge = challengeToken;
  loginPending = true;
  setChallenge(undefined);
  feedback("sign-in-status", "Signing in…");

  const name = username.value.trim();
  const encoded = new TextEncoder().encode(`${name}:${password.value}`);
  const auth = `Basic ${btoa(Array.from(encoded, byte => String.fromCharCode(byte)).join(""))}`;
  try {
    const response = await request("/login", {
      auth,
      method: "POST",
      dashboard: true,
      challenge,
    });
    if (response.status === 401) {
      feedback("sign-in-status", "Check your SMSGate username and password.", "error");
      password.focus();
      return;
    }
    if (response.status === 403) {
      feedback("sign-in-status", "Complete the security check and try again.", "error");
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
    byId("history").hidden = false;
    deviceStatus("Checking device…");
    refreshDevice(account);
    loadHistory(account, 0);
    activityTimer = setInterval(() => refreshDevice(account), 30_000);
    recipient.focus();
  } catch {
    feedback("sign-in-status", "The gateway is unavailable. Try signing in again.", "error");
  } finally {
    loginPending = false;
    if (!session) resetChallenge();
  }
});

renderChallenge();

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

const historySize = 20;
const timeFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

function deviceStatus(label, detail = "", tone = "neutral") {
  const title = byId("device-status-label");
  if (title.textContent !== label) title.textContent = label;
  byId("device-status-detail").textContent = detail;
  byId("device-status").dataset.tone = tone;
}

async function refreshDevice(account) {
  try {
    const response = await authorized(account, "/devices");
    if (!response?.ok) throw new Error("Device status unavailable");
    const devices = await response.json();
    if (session !== account) return;
    if (devices.length === 0) {
      deviceStatus("No Android is registered", "Open SMSGate on your phone and start the Cloud server service.", "warning");
      return;
    }
    const enabled = devices.filter(device => device.state !== "Disabled");
    if (enabled.length === 0) {
      deviceStatus("No Android is enabled", "", "warning");
      return;
    }
    const newest = enabled.reduce((best, device) => Date.parse(device.lastSeen) > Date.parse(best.lastSeen) ? device : best);
    const timestamp = Date.parse(newest.lastSeen);
    if (!Number.isFinite(timestamp) || timestamp <= 0) {
      deviceStatus("Waiting for Android", "No contact time is recorded yet.", "warning");
      return;
    }
    const recent = Date.now() - timestamp < 20 * 60_000;
    const name = newest.name || "Android";
    deviceStatus(recent ? "Android seen recently" : "No recent Android contact",
      `${name} · Last seen ${timeFormat.format(timestamp)}`, recent ? "success" : "warning");
  } catch {
    if (session === account) deviceStatus("Device status unavailable", "", "warning");
  }
}

function renderHistory(items) {
  const rows = items.map(item => {
    const row = document.createElement("li");
    const target = document.createElement("span");
    target.className = "history-recipient";
    target.textContent = item.isHashed || item.isEncrypted ? "Recipient hidden" :
      item.recipients?.map(entry => entry.phoneNumber).filter(Boolean).join(", ") || "Recipient unavailable";
    const state = document.createElement("span");
    state.className = "history-state";
    state.textContent = item.state === "Pending" ? "Queued" : item.state;
    state.dataset.tone = statuses[item.state]?.[1] ?? "";
    const date = document.createElement("time");
    date.className = "history-time";
    const timestamp = Date.parse(item.createdAt);
    if (Number.isFinite(timestamp)) {
      date.dateTime = item.createdAt;
      date.textContent = timeFormat.format(timestamp);
    }
    row.append(target, state, date);
    return row;
  });
  byId("history-items").replaceChildren(...rows);
}

async function loadHistory(account, offset) {
  const version = ++historyVersion;
  feedback("history-status", "Loading history…");
  try {
    const response = await authorized(account, `/messages?limit=${historySize}&offset=${offset}&sort=-created_at`);
    if (!response?.ok) throw new Error("History unavailable");
    const items = await response.json();
    if (session !== account || version !== historyVersion) return;
    historyOffset = offset;
    renderHistory(items);
    feedback("history-status", items.length ? "" : "No messages on this page.");
    const count = response.headers.get("X-Total-Count");
    const hasOlder = count === null ? items.length === historySize : offset + items.length < Number(count);
    byId("history-controls").hidden = offset === 0 && !hasOlder;
    byId("newer-history").disabled = offset === 0;
    byId("older-history").disabled = !hasOlder;
    byId("history-page").textContent = `Page ${1 + offset / historySize}`;
  } catch {
    if (session === account && version === historyVersion) {
      feedback("history-status", "Could not load the sent history. Try Refresh.", "error");
    }
  }
}

byId("refresh-history").addEventListener("click", () => { if (session) loadHistory(session, historyOffset); });
byId("newer-history").addEventListener("click", () => { if (session) loadHistory(session, Math.max(0, historyOffset - historySize)); });
byId("older-history").addEventListener("click", () => { if (session) loadHistory(session, historyOffset + historySize); });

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
      if (tone) {
        loadHistory(account, historyOffset);
        return;
      }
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
      loadHistory(account, 0);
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
