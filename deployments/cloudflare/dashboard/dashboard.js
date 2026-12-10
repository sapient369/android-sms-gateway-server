import { mcpKeyDialog } from "./mcp-keys.js";
import { restTokenDialog } from "./rest-tokens.js";

const api = "/api/3rdparty/v1";
const byId = id => document.getElementById(id);
const signInForm = byId("sign-in-form");
const signInButton = signInForm.querySelector("button[type=submit]");
const sendForm = byId("send-form");
const username = byId("username");
const password = byId("password");
const recipient = byId("recipient");
const message = byId("message");
const mcpKeys = mcpKeyDialog(authorized);
const restTokens = restTokenDialog(authorized);

let session;
let activityTimer;
let sessionIntervals = [];
let widgetId;
let challengeToken;
let loginPending = false;

function feedback(id, text, tone = "") {
  const element = byId(id);
  if (element.textContent !== text) element.textContent = text;
  element.dataset.tone = tone;
  element.hidden = !text;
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
  mcpKeys.reset();
  restTokens.reset();
  for (const timer of sessionIntervals) clearInterval(timer);
  sessionIntervals = [];
  clearTimeout(activityTimer);
  resetWorkspace();
  sendForm.reset();
  recipient.setCustomValidity("");
  message.setCustomValidity("");
  sendForm.querySelector("button").disabled = false;
  byId("account-name").textContent = "";
  byId("account").hidden = true;
  byId("workspace").hidden = true;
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
    byId("workspace").hidden = false;
    openWorkspace(account);
    mcpKeys.enable(account);
    restTokens.enable(account);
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


const timeFormat = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });
const activityFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const workspace = document.querySelector(".conversation-workspace");
const search = byId("number-search");
const transcript = byId("transcript");
const olderButton = byId("older-messages");
const sendButton = sendForm.querySelector("button[type=submit]");
const replies = new Map();
let selected;
let contactsKey = "";
let messagesKey = "";
let conversationRequest = 0;
let threadRequest = 0;
let generation = 0;
let rows = [];
let older = false;
let syncing = false;
let sending = false;
const unconfirmed = new Map();

function dateLabel(value) {
  const date = new Date(value);
  if (date.toDateString() === new Date().toDateString()) return "Today";
  return dateFormat.format(date);
}

function node(tag, className, text) {
  const element = document.createElement(tag);
  element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function deviceStatus(label, detail = "", tone = "neutral") {
  byId("device-status-label").textContent = label;
  byId("device-status-detail").textContent = detail;
  byId("device-status").dataset.tone = tone;
}

async function refreshDevice(account) {
  try {
    const response = await authorized(account, "/devices");
    if (!response?.ok) throw new Error();
    const devices = await response.json();
    if (session !== account) return;
    const active = devices.filter(device => device.state !== "Disabled");
    if (!active.length) {
      deviceStatus(devices.length ? "No Android is enabled" : "No Android is registered", "", "warning");
      return;
    }
    const newest = active.reduce((best, device) => Date.parse(device.lastSeen) > Date.parse(best.lastSeen) ? device : best);
    const timestamp = Date.parse(newest.lastSeen);
    if (!Number.isFinite(timestamp) || timestamp <= 0) {
      deviceStatus("Waiting for Android", "", "warning");
      return;
    }
    const recent = Date.now() - timestamp < 20 * 60_000;
    deviceStatus(recent ? "Android seen recently" : "No recent Android contact",
      `${newest.name || "Android"} · Last seen ${activityFormat.format(timestamp)}`, recent ? "success" : "warning");
  } catch {
    if (session === account) deviceStatus("Device status unavailable", "", "warning");
  }
}

async function syncInbox(account) {
  if (syncing) return;
  syncing = true;
  try {
    const response = await authorized(account, "/chat/sync", { dashboard: true, method: "POST" });
    if (!response?.ok) throw new Error();
    const state = await response.json();
    if (session !== account) return;
    feedback("sync-status", state.waitingForPhone ? "Inbox sync is waiting for Android." :
      state.syncing ? "Setting up automatic inbox sync…" : "");
  } catch {
    if (session === account) feedback("sync-status", "Inbox sync will retry automatically.", "error");
  } finally {
    if (session === account) syncing = false;
  }
}

function bodyLabel(item) {
  return item.body ?? (item.direction === "outgoing" ? "SMS sent through the API" : "Encrypted message");
}

function renderContacts(items) {
  const key = JSON.stringify([selected, items]);
  if (key === contactsKey) return;
  contactsKey = key;
  const previous = document.activeElement?.dataset.number;
  const list = items.map(item => {
    const line = node("li", "");
    const button = node("button", "contact");
    button.type = "button";
    button.dataset.number = item.number;
    if (item.number === selected) button.setAttribute("aria-current", "true");
    const icon = node("span", "contact-icon", item.number.replace(/[^A-Z0-9]/gi, "").slice(-2).toUpperCase() || "•");
    icon.setAttribute("aria-hidden", "true");
    const when = dateLabel(item.createdAt) === "Today" ? timeFormat.format(new Date(item.createdAt)) : dateLabel(item.createdAt);
    button.append(icon, node("span", "contact-number", item.number), node("span", "contact-time", when),
      node("span", "contact-preview", bodyLabel(item)));
    button.addEventListener("click", () => openThread(item.number));
    line.append(button);
    return line;
  });
  byId("conversations").replaceChildren(...list);
  if (previous) list.find(line => line.firstChild.dataset.number === previous)?.firstChild.focus();
}

async function loadConversations(account) {
  const requestId = ++conversationRequest;
  try {
    const params = new URLSearchParams({ q: search.value.trim() });
    const response = await authorized(account, `/chat/conversations?${params}`, { dashboard: true });
    if (!response?.ok) throw new Error();
    const items = await response.json();
    if (session !== account || requestId !== conversationRequest) return;
    feedback("conversations-status", items.length ? "" : search.value ? "No matching numbers." : "No SMS conversations yet.");
    renderContacts(items);
  } catch {
    if (session === account && requestId === conversationRequest) {
      feedback("conversations-status", "Conversations are temporarily unavailable.", "error");
    }
  }
}

function renderThread(prepend = false) {
  const key = JSON.stringify([older, rows]);
  if (key === messagesKey) return;
  messagesKey = key;
  const height = transcript.scrollHeight;
  const scroll = transcript.scrollTop;
  const atEnd = height - scroll - transcript.clientHeight < 70;
  const children = [];
  let previousDate;
  for (const item of rows) {
    const day = dateLabel(item.createdAt);
    if (day !== previousDate) {
      children.push(node("li", "date-line", day));
      previousDate = day;
    }
    const side = item.direction === "outgoing" ? "outgoing" : "incoming";
    const line = node("li", `message-row ${side}`);
    const direction = node("span", "sr-only", side === "outgoing" ? "Outgoing message" : "Incoming message");
    const time = timeFormat.format(new Date(item.createdAt));
    const state = item.state === "Pending" ? "Queued" : item.state;
    const meta = node("p", "message-meta", state ? `${time} · ${state}` : time);
    line.append(direction, node("p", "bubble", bodyLabel(item)), meta);
    children.push(line);
  }
  byId("thread-items").replaceChildren(...children);
  olderButton.hidden = !older;
  feedback("chat-status", rows.length ? "" : "No messages yet.");
  transcript.scrollTop = prepend ? scroll + transcript.scrollHeight - height : atEnd ? transcript.scrollHeight : scroll;
}

async function loadThread(account, prepend = false) {
  if (!selected || !account) return;
  const view = generation;
  const requestId = ++threadRequest;
  const params = new URLSearchParams({ number: selected });
  if (prepend && rows.length) {
    params.set("before", rows[0].createdAt);
    params.set("beforeId", rows[0].id);
    olderButton.disabled = true;
  }
  try {
    const response = await authorized(account, `/chat/messages?${params}`, { dashboard: true });
    if (!response?.ok) throw new Error();
    const page = await response.json();
    if (session !== account || view !== generation || requestId !== threadRequest) return;
    const ids = new Set(page.items.map(item => item.id));
    if (!prepend && (!page.older || !rows.some(item => ids.has(item.id)))) {
      // A large import can put a whole page between two polls.
      rows = page.items;
      older = page.older;
    } else {
      if (prepend || ids.has(rows[0]?.id)) older = page.older;
      const merged = new Map(rows.map(item => [item.id, item]));
      for (const item of page.items) merged.set(item.id, item);
      rows = [...merged.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id - b.id);
    }
    renderThread(prepend);
  } catch {
    if (session === account && view === generation && !rows.length) {
      feedback("chat-status", "Could not load this conversation. Retrying…", "error");
    }
  } finally {
    if (prepend && view === generation) olderButton.disabled = false;
  }
}

function openThread(number, focus = true) {
  if (selected !== undefined) replies.set(selected, message.value);
  selected = number;
  generation++;
  rows = [];
  older = false;
  messagesKey = "";
  byId("thread-items").replaceChildren();
  olderButton.hidden = true;
  olderButton.disabled = false;
  workspace.dataset.thread = "open";
  byId("chat-title").textContent = number || "New SMS";
  byId("new-recipient").hidden = Boolean(number);
  recipient.required = !number;
  recipient.value = "";
  recipient.setCustomValidity("");
  message.value = replies.get(number) ?? "";
  message.setCustomValidity("");
  sendForm.hidden = Boolean(number && !/^\+[1-9]\d{6,14}$/.test(number));
  sendButton.disabled = sending;
  feedback("chat-status", number ? "Loading messages…" : "Start a conversation by entering a phone number.");
  feedback("send-status", "");
  if (focus) (number ? byId("chat-title") : recipient).focus();
  if (session) {
    loadConversations(session);
    loadThread(session);
  }
}

function openWorkspace(account) {
  deviceStatus("Checking device…");
  feedback("sync-status", "Checking incoming SMS…");
  refreshDevice(account);
  syncInbox(account);
  loadConversations(account);
  sessionIntervals = [
    setInterval(() => { if (!document.hidden) refreshDevice(account); }, 30_000),
    setInterval(() => { if (!document.hidden) syncInbox(account); }, 20_000),
    setInterval(() => {
      if (!document.hidden) {
        loadConversations(account);
        if (!olderButton.disabled) loadThread(account);
      }
    }, 6_000),
  ];
  search.focus();
}

function resetWorkspace() {
  selected = undefined;
  unconfirmed.clear();
  syncing = false;
  sending = false;
  generation++;
  conversationRequest++;
  threadRequest++;
  rows = [];
  older = false;
  contactsKey = "";
  messagesKey = "";
  replies.clear();
  search.value = "";
  workspace.removeAttribute("data-thread");
  sendForm.hidden = true;
  byId("chat-title").textContent = "Conversations";
  feedback("chat-status", "Choose a conversation or start a new one.");
  feedback("conversations-status", "");
  feedback("send-status", "");
  byId("thread-items").replaceChildren();
  byId("conversations").replaceChildren();
  olderButton.hidden = true;
}

byId("new-conversation").addEventListener("click", () => openThread(""));
byId("conversation-back").addEventListener("click", () => {
  workspace.removeAttribute("data-thread");
  search.focus();
});
search.addEventListener("input", () => {
  clearTimeout(activityTimer);
  activityTimer = setTimeout(() => { if (session) loadConversations(session); }, 180);
});
olderButton.addEventListener("click", () => loadThread(session, true));

function composerNumber() {
  return selected || recipient.value.trim().replace(/[ ()-]/g, "").replace(/^00/, "+");
}

sendForm.addEventListener("submit", async event => {
  event.preventDefault();
  const account = session;
  if (!account || sending) return;
  const target = composerNumber();
  if (!/^\+[1-9]\d{6,14}$/.test(target)) {
    recipient.setCustomValidity("Enter a phone number starting with + and its country code.");
    recipient.reportValidity();
    return;
  }
  const draft = message.value;
  const text = draft.trim();
  if (!text) {
    message.setCustomValidity("Enter a message to send.");
    message.reportValidity();
    return;
  }
  const view = generation;
  const source = selected;
  // If the response was interrupted, repeat the submission with the same ID.
  const key = JSON.stringify([target, text]);
  const job = unconfirmed.get(key) ?? { id: crypto.randomUUID(), number: target, text };
  unconfirmed.set(key, job);
  sending = true;
  sendButton.disabled = true;
  feedback("send-status", "Submitting SMS…");
  try {
    const response = await authorized(account, "/chat/messages", { dashboard: true, method: "POST", body: job });
    if (session !== account) return;
    if (response?.status === 202) {
      unconfirmed.delete(key);
      if (replies.get(source) === draft) replies.delete(source);
      if (view === generation) {
        if (message.value === draft && composerNumber() === target) {
          message.value = "";
          if (!selected) openThread(target, false);
        }
        await Promise.all([loadThread(account), loadConversations(account)]);
        message.focus();
        feedback("send-status", "");
      }
    } else if (response && response.status < 500) {
      unconfirmed.delete(key);
      if (view === generation) feedback("send-status", "This SMS could not be queued. Check the number and try again.", "error");
    } else if (view === generation) {
      feedback("send-status", "Submission is unconfirmed. Press Send SMS again to check the same request.", "error");
    }
  } catch {
    if (session === account && view === generation) {
      feedback("send-status", "Submission is unconfirmed. Press Send SMS again to check the same request.", "error");
    }
  } finally {
    if (session === account) {
      sending = false;
      sendButton.disabled = false;
    }
  }
});
