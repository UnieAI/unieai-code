// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * panel.js — the service worker's side of the side panel: the page's port,
 * the calls it makes (passed to the native host's relay, src/unieai-browser/
 * panel-relay.mjs, which is the one that talks to the app server), the
 * events it receives, the approval queue and its fallback.
 *
 * The page connects with `chrome.runtime.connect({ name: "unieai-panel" })`.
 * Only this extension's own side panel document is accepted: same extension
 * id, the URL `chrome-extension://<id>/sidepanel.html`, and no tab (a side
 * panel is not a tab; the same page opened in a tab is refused).
 *
 * Page → worker  { id, op, params }
 * Worker → page  { id, ok: true, value } | { id, ok: false, code, message }
 * Worker → page  { event, data }   events: host, server, notification,
 *                                   approval, activity, sessions, permits,
 *                                   asks, note
 * The operations are OPS below; docs/unieai/browser-sidepanel.md lists them.
 *
 * Approvals: every approval or question the host forwards is queued here and
 * counted on the toolbar badge. An open panel shows them. With no panel open
 * an approval of a session the panel started opens the extension's small
 * prompt window (src/permissions.js `openPromptWindow`, permit.html with
 * `?approval=<id>`), and one that is waiting when the last panel closes does
 * too. Answered anywhere, it leaves the queue and its window closes.
 *
 * The same holds for the extension's own questions: while a panel is open a
 * site or tab request (src/permissions.js) is a card in the panel instead of
 * a window, and what the agent asks in a page (handlers/user.js `user.ask`)
 * can be answered from the panel as well as from the page's banner. The
 * browser sessions themselves (pausing and resuming a terminal's, handing a
 * tab over, taking it back, pointing at something) are run from the panel
 * too. The button on a page (indicator.js) is the composer's Stop for a
 * side-panel conversation and the panel's Pause for a terminal's.
 */
import * as activity from "./activity.js";
import { fail } from "./errors.js";
import * as user from "./handlers/user.js";
import * as indicator from "./indicator.js";
import { connect, connectionState, post } from "./native-port.js";
import * as permissions from "./permissions.js";
import { loadBlockedHosts, refusal, refusalKind, siteOf } from "./policy.js";
import * as sessions from "./sessions.js";

export const PANEL_PORT = "unieai-panel";
export const PANEL_PAGE = "sidepanel.html";
const CALL_TIMEOUT_MS = 30_000;
const LONG_CALL_TIMEOUT_MS = 90_000;
const DIALOG_CALL_TIMEOUT_MS = 6 * 60_000;
const BADGE_COLOR = "#c5221f";

/** Connected panel pages. */
const ports = new Set();
/** id -> { resolve, reject, timer } of calls waiting for the host. */
const calls = new Map();
let callSeq = 0;
/** requestId -> approval (what the host sent) + { windowId, opening, receivedAt } */
const approvals = new Map();
/** The relay's last `server` event. */
let serverState = null;
/** threadId -> { activeTurnId, updatedAt } as the notifications tell it. */
const threadState = new Map();

const hostReady = () => {
  const state = connectionState();
  return state.connected && state.helloAcked && state.features.includes("panel");
};

/** Whether `sender` is this extension's side panel document. */
export function isPanelSender(sender) {
  if (!sender || sender.id !== chrome.runtime.id || sender.tab) return false;
  try {
    const url = new URL(sender.url);
    return url.origin === new URL(chrome.runtime.getURL("")).origin && url.pathname === `/${PANEL_PAGE}`;
  } catch {
    return false;
  }
}

function broadcast(event, data) {
  for (const port of [...ports]) {
    try {
      port.postMessage({ event, data });
    } catch {
      ports.delete(port);
    }
  }
}

/** Call the host's relay. */
function hostCall(method, params = {}, timeoutMs = CALL_TIMEOUT_MS) {
  if (!hostReady()) {
    const state = connectionState();
    if (state.connected && state.helloAcked) return Promise.reject(fail("host_too_old", "The UnieAI Code native host is older than the extension. Run `unieai browser install` again, then reload the extension."));
    return Promise.reject(fail("host_unavailable", "The extension is not connected to UnieAI Code on this computer. UnieAI Code sets the connection up when it starts; `unieai browser install` sets it up now."));
  }
  const id = ++callSeq;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      calls.delete(id);
      reject(fail("timeout", `UnieAI Code did not answer ${method} in time.`));
    }, timeoutMs);
    calls.set(id, { resolve, reject, timer });
    if (!post({ type: "panel_request", id, method, params })) {
      clearTimeout(timer);
      calls.delete(id);
      reject(fail("host_unavailable", "The connection to UnieAI Code closed."));
    }
  });
}

const pick = (source, keys) => Object.fromEntries(keys.filter((key) => source?.[key] !== undefined).map((key) => [key, source[key]]));

// ---------------------------------------------------------------------------
// Approvals

const publicApproval = ({ windowId, opening, ...rest }) => rest;

function updateBadge() {
  const count = approvals.size;
  chrome.action.setBadgeText({ text: count ? String(count) : "" }).catch(() => {});
  if (count) chrome.action.setBadgeBackgroundColor({ color: BADGE_COLOR }).catch(() => {});
}

function showFallback(entry) {
  if (!entry.owned) return;
  const url = chrome.runtime.getURL(`permit.html?approval=${encodeURIComponent(entry.requestId)}`);
  permissions.openPromptWindow(entry, url, () => approvals.has(entry.requestId)).catch((error) => console.warn("approval window did not open:", error?.message ?? error));
}

function addApproval(data) {
  const entry = { ...data, receivedAt: Date.now(), windowId: null, opening: null };
  approvals.set(data.requestId, entry);
  updateBadge();
  broadcast("approval", { action: "added", approval: publicApproval(entry) });
  if (!ports.size) showFallback(entry);
}

function removeApproval(requestId, reason = "answered", answer = null) {
  const entry = approvals.get(requestId);
  if (!entry) return;
  approvals.delete(requestId);
  if (entry.windowId != null) chrome.windows.remove(entry.windowId).catch(() => {});
  entry.windowId = null;
  updateBadge();
  broadcast("approval", { action: "resolved", requestId, threadId: entry.threadId ?? null, reason, ...(answer ? { answer } : {}) });
}

if (globalThis.chrome?.windows?.onRemoved) {
  chrome.windows.onRemoved.addListener((windowId) => {
    for (const entry of approvals.values()) if (entry.windowId === windowId) entry.windowId = null;
  });
}

/** For the prompt window: one approval, or null once it is answered. */
export const getApproval = (requestId) => {
  const entry = approvals.get(String(requestId));
  return entry ? publicApproval(entry) : null;
};

/** Answer an approval or question (from the panel or the prompt window). */
export async function answerApproval(requestId, answer = {}) {
  const id = String(requestId ?? "");
  if (!approvals.has(id)) return false;
  const params = { requestId: id, ...pick(answer, ["decision", "answers"]) };
  const result = await hostCall("answer", params);
  removeApproval(id, "answered", pick(answer, ["decision", "answers"]));
  return Boolean(result?.answered);
}

/** Pending approvals, oldest first. */
export const listApprovals = () => [...approvals.values()].sort((a, b) => a.receivedAt - b.receivedAt).map(publicApproval);

// ---------------------------------------------------------------------------
// From the host

/** A `panel_response` or `panel_event` frame (native-port.js `onPanel`). */
export function onHostMessage(message) {
  if (message.type === "panel_response") {
    const call = calls.get(message.id);
    if (!call) return;
    calls.delete(message.id);
    clearTimeout(call.timer);
    if (message.error) call.reject(fail(message.error.code ?? "internal", message.error.message ?? "UnieAI Code refused the request."));
    else call.resolve(message.result ?? {});
    return;
  }
  const { event, data } = message;
  switch (event) {
    case "server":
      serverState = data ?? null;
      broadcast("server", serverState);
      return;
    case "serverRequest":
      if (data?.owned && data.threadId) sessions.setPanelThreads([data.threadId]);
      if (data?.requestId) addApproval(data);
      return;
    case "serverRequestResolved":
      if (data?.requestId) removeApproval(data.requestId, data.reason ?? "answered");
      return;
    case "notification": {
      const threadId = data?.params?.threadId;
      if (threadId && data.method === "turn/started") threadState.set(threadId, { activeTurnId: data.params.turn?.id ?? data.params.turnId ?? null, updatedAt: Date.now() });
      if (threadId && data.method === "turn/completed") {
        threadState.set(threadId, { activeTurnId: null, updatedAt: Date.now(), lastTurn: { id: data.params.turn?.id ?? null, status: data.params.turn?.status ?? null, stoppedByUser: Boolean(data.stoppedByUser) } });
        // The agent is done for now: the page stops saying it is at work.
        for (const session of sessions.listSessions()) if (session.thread === threadId) indicator.idle(session.id);
      }
      broadcast("notification", data);
      return;
    }
    default:
      broadcast(event, data);
  }
}

/** The relay's state names the side panel's own conversations. */
const learnPanelThreads = (relay) => {
  if (Array.isArray(relay?.threads)) sessions.setPanelThreads(relay.threads.map((thread) => thread?.id));
  return relay;
};

/** The host acknowledged the hello: tell it whether a panel is open, and learn which conversations are the panel's. */
export function onHostReady() {
  broadcast("host", hostSummary());
  if (!hostReady()) return;
  if (ports.size) hostCall("presence", { open: true }).catch(() => {});
  hostCall("state").then(learnPanelThreads, () => {});
}

/** The host went away: its calls fail, and its approvals will be asked again by the next host. */
export function onHostDisconnect() {
  for (const [id, call] of calls) {
    clearTimeout(call.timer);
    call.reject(fail("host_unavailable", "The connection to UnieAI Code closed."));
    calls.delete(id);
  }
  for (const requestId of [...approvals.keys()]) removeApproval(requestId, "disconnected");
  serverState = null;
  broadcast("host", hostSummary());
}

/**
 * Where the native host stands, for the panel: `connected`, `connecting`,
 * `host_missing` (not installed or not registered), `forbidden` (this
 * extension id is not one it accepts), `mismatch` (another protocol or
 * release) or `disconnected` (anything else; `error` says what).
 */
function hostSummary() {
  const state = connectionState();
  const version = chrome.runtime.getManifest().version;
  const error = state.lastError ?? null;
  let status;
  if (state.connected && state.helloAcked) status = state.protocolMismatch !== null || (state.host?.version && state.host.version !== version) ? "mismatch" : "connected";
  else if (/not found/i.test(error ?? "")) status = "host_missing";
  else if (/forbidden/i.test(error ?? "")) status = "forbidden";
  else if (state.connected || !error) status = "connecting";
  else status = "disconnected";
  return {
    connected: Boolean(state.connected && state.helloAcked),
    state: status,
    panel: state.features.includes("panel"),
    version: state.host?.version ?? null,
    error,
  };
}

// ---------------------------------------------------------------------------
// The browser sessions, the user's tab, and the extension's own questions

/**
 * The tab in front of `windowId` (the side panel's own window), else of the
 * last focused window, and what can be done with it. `unreadable` says why no
 * session may have it (policy.js `refusalKind`), null when one may.
 */
async function activeTab(windowId = null) {
  try {
    const id = Number.isInteger(windowId) ? windowId : (await chrome.windows.getLastFocused({ windowTypes: ["normal"] })).id;
    const [tab] = await chrome.tabs.query({ active: true, windowId: id });
    if (!tab) return null;
    const url = tab.url || tab.pendingUrl || "";
    const owner = user.sessionOfTab(tab.id);
    const blockedHosts = await loadBlockedHosts();
    return {
      tabId: tab.id,
      title: tab.title ?? "",
      host: siteOf(url)?.hostname ?? "",
      url,
      sessionId: owner?.id ?? null,
      threadId: owner?.client?.thread ?? null,
      // Held by another of the person's side-panel conversations: pointing here moves it.
      movable: Boolean(owner) && owner.client?.name === sessions.PANEL_CLIENT,
      blocked: Boolean(refusal(url, { blockedHosts })),
      unreadable: refusalKind(url, { blockedHosts }),
      pointing: user.isShowing(tab.id),
    };
  } catch {
    return null;
  }
}

/**
 * The tab in front of the panel as a turn of `threadId` describes it to the
 * agent (panel-relay.mjs `browserContext`): its title and address, and what
 * the thread's browser session already has of it.
 */
async function turnTab(threadId, windowId) {
  const tab = await activeTab(windowId);
  if (!tab || tab.unreadable === "empty") return { state: "none" };
  if (tab.unreadable) return { state: "unreadable", title: tab.title, url: "" };
  const owner = tab.sessionId ? sessions.getSession(tab.sessionId) : null;
  if (owner && threadId && owner.client?.thread === threadId) return { state: owner.currentTabId === tab.tabId ? "current" : "session", title: tab.title, url: tab.url, tabId: tab.tabId };
  return { state: "open", title: tab.title, url: tab.url };
}

/** Hand the user's tab to a session; the session may then work on the tab's site. */
async function shareTab(sessionId, tabId) {
  const tab = await chrome.tabs.get(tabId);
  const url = tab.url || tab.pendingUrl || "";
  const why = refusal(url, { blockedHosts: await loadBlockedHosts() });
  if (why) throw fail("blocked_url", why);
  const owner = user.sessionOfTab(tabId);
  if (owner && owner.id !== sessionId) throw fail("tab_taken", "That tab already belongs to another session.");
  await sessions.shareTab(sessionId, tabId);
  permissions.grantForSession(sessionId, siteOf(url)?.origin ?? null);
  return true;
}

/** Take a tab back from the session working in it; the tab stays open. */
async function releaseTab(tabId) {
  const owner = user.sessionOfTab(tabId);
  if (!owner) return false;
  await sessions.releaseTab(owner, tabId);
  return true;
}

/** Bring one of the sessions' tabs forward (an ask names the tab it waits in). */
async function focusTab(tabId) {
  if (!user.sessionOfTab(tabId)) throw fail("tab_not_found", "That tab is not one a session works in.");
  const tab = await chrome.tabs.update(tabId, { active: true });
  await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
  return true;
}

/**
 * The browser session of the conversation of `threadId` (none yet: a new
 * conversation): a live session of the thread, else the one the host opens
 * for it (`point.session`; before the thread exists, one its start takes over).
 */
async function sessionForThread(threadId) {
  if (threadId) sessions.setPanelThreads([threadId]);
  const live = threadId ? sessions.listSessions().find((entry) => entry.thread === threadId) : null;
  const sessionId = live?.id ?? (await hostCall("point.session", threadId ? { threadId } : {}, LONG_CALL_TIMEOUT_MS)).sessionId;
  const session = sessions.getSession(sessionId);
  if (!session) throw fail("no_browser_session", "The browser session for this conversation did not open.");
  return session;
}

/**
 * Point at something in the tab in front of the panel, for the conversation
 * of `threadId`. The tab goes to that conversation's browser session as when
 * the person gives it from the sessions view (sessionForThread). Then the
 * person picks an element there (handlers/user.js).
 */
async function pointFor(threadId, windowId) {
  const tab = await activeTab(windowId);
  if (!tab) throw fail("tab_unreadable", "empty");
  if (tab.unreadable) throw fail("tab_unreadable", tab.unreadable);
  if (tab.pointing) throw fail("invalid_params", "Something is already being asked in this tab.");
  if (tab.sessionId) {
    if (threadId && tab.threadId === threadId) return { ...(await user.startPointing(tab.tabId)), tabId: tab.tabId };
    if (!tab.movable) throw fail("tab_taken", "Another session works in this tab.");
  }
  const session = await sessionForThread(threadId);
  if (session.id !== tab.sessionId) await sessions.takeFromPanelSession(tab.tabId, session.id);
  await sessions.shareTab(session.id, tab.tabId);
  permissions.grantForSession(session.id, siteOf(tab.url)?.origin ?? null);
  return { ...(await user.startPointing(tab.tabId)), tabId: tab.tabId };
}

/**
 * Give the person's tab to a conversation: to `sessionId`, or to the
 * conversation of `threadId` (a side-panel conversation that has no browser
 * session yet gets one).
 */
async function giveTab({ sessionId, threadId, tabId }) {
  const bySession = typeof sessionId === "string" && sessionId;
  if (!bySession && (typeof threadId !== "string" || !threadId)) throw fail("invalid_params", "tab.give needs sessionId or threadId.");
  // A blocked page is refused before any session is given it or opened for it.
  const tab = await chrome.tabs.get(tabId);
  const why = refusal(tab.url || tab.pendingUrl || "", { blockedHosts: await loadBlockedHosts() });
  if (why) throw fail("blocked_url", why);
  return shareTab(bySession ? sessionOrFail(sessionId).id : (await sessionForThread(threadId)).id, tabId);
}

/**
 * Pause a terminal conversation's use of the browser: its session keeps its
 * tabs but every browser call is refused (sessions.stopSession). The panel
 * cannot interrupt a terminal's turn, so this is its only brake. A side-panel
 * conversation is never paused: Stop interrupts its turn.
 */
async function pauseSession(sessionId) {
  const session = sessionOrFail(sessionId);
  if (sessions.isPanelConversation(session)) throw fail("not_pausable", "A side-panel conversation is stopped with Stop, not paused.");
  await sessions.stopSession(session.id);
  return true;
}

// Stop on a side-panel conversation (the page's button, Chrome's infobar): its turn is interrupted as by the composer's Stop.
sessions.onInterrupt((sessionId) => {
  const threadId = sessions.getSession(sessionId)?.client?.thread;
  indicator.idle(sessionId);
  if (threadId) hostCall("turn.interrupt", { threadId }).catch((error) => console.warn("stop from the page failed:", error?.message ?? error));
});

indicator.onPressed((sessionId) => {
  const session = sessions.getSession(sessionId);
  if (sessions.isPanelConversation(session)) sessions.interruptSession(sessionId);
  else pauseSession(sessionId).catch((error) => console.warn("pause from the page failed:", error?.message ?? error));
});

/** Site and tab requests waiting for an answer, and how the last ones were answered. */
const permitsPayload = (ids = []) => ({ pending: permissions.listPending(), answered: ids.map((id) => ({ id, choice: permissions.answerOf(id) })).filter((entry) => entry.choice) });

let lastPermitIds = [];
permissions.onChange(() => {
  const pending = permissions.listPending();
  const gone = lastPermitIds.filter((id) => !pending.some((request) => request.id === id));
  lastPermitIds = pending.map((request) => request.id);
  if (ports.size) broadcast("permits", permitsPayload(gone));
});
permissions.setPanelRouter(() => ports.size > 0);

/** Enrich an ask with the tab it waits in (title and address, as text). */
async function withTab(ask) {
  try {
    const tab = await chrome.tabs.get(ask.tabId);
    return { ...ask, tab: { title: tab.title ?? "", url: tab.url || tab.pendingUrl || "", host: siteOf(tab.url || tab.pendingUrl || "")?.hostname ?? "" } };
  } catch {
    return { ...ask, tab: null };
  }
}

const threadOf = (sessionId) => sessions.getSession(sessionId)?.client?.thread ?? null;
const listAsks = () => Promise.all(user.listAsks().map((ask) => withTab({ ...ask, threadId: threadOf(ask.sessionId) })));

user.onAsks((change) => {
  if (!ports.size) return;
  if (change.type === "added") withTab({ ...change.ask, threadId: threadOf(change.ask.sessionId) }).then((ask) => broadcast("asks", { action: "added", ask }));
  else broadcast("asks", { action: "resolved", id: change.id, outcome: change.outcome });
});

user.onNotes((change) => {
  if (!ports.size) return;
  const threadId = threadOf(change.sessionId);
  if (change.type !== "added") return broadcast("note", { action: "taken", sessionId: change.sessionId, threadId });
  chrome.tabs
    .get(change.tabId)
    .catch(() => null)
    .then((tab) => broadcast("note", { action: "added", sessionId: change.sessionId, threadId, description: change.description, text: change.text, line: change.line, url: tab?.url ?? "", title: tab?.title ?? "" }));
});

// ---------------------------------------------------------------------------
// The page's operations

async function snapshot() {
  let relay = null;
  if (hostReady()) relay = await hostCall("state").then(learnPanelThreads, (error) => ({ error: { code: error.code ?? "internal", message: error.message } }));
  return {
    extension: { version: chrome.runtime.getManifest().version },
    host: hostSummary(),
    server: relay?.server ?? serverState,
    relay,
    threads: Object.fromEntries(threadState),
    approvals: listApprovals(),
    browserSessions: sessions.listSessions(),
    activitySessions: activity.sessions(),
    permits: permitsPayload().pending,
    asks: await listAsks(),
  };
}

const sessionOrFail = (sessionId) => {
  const session = sessions.getSession(sessionId);
  if (!session) throw fail("not_found", "That session has ended.");
  return session;
};

const OPS = {
  // The page posts this every few seconds to find out whether its port still works.
  ping: () => true,
  hello: () => snapshot(),
  snapshot: () => snapshot(),
  connect: () => hostCall("connect", {}, LONG_CALL_TIMEOUT_MS),
  "threads.list": (params) => hostCall("threads.list", pick(params, ["cursor", "limit", "searchTerm"])),
  "models.list": () => hostCall("models.list", {}, LONG_CALL_TIMEOUT_MS),
  "folder.check": (params) => hostCall("folder.check", pick(params, ["path"])),
  // The system's folder dialog stays open while the person looks; the host times it out first.
  "folder.browse": (params) => hostCall("folder.browse", pick(params, ["start", "title", "button"]), DIALOG_CALL_TIMEOUT_MS),
  "thread.start": async (params) => {
    const started = await hostCall("thread.start", pick(params, ["cwd", "model", "effort", "pointSession"]), LONG_CALL_TIMEOUT_MS);
    sessions.setPanelThreads([started?.thread?.id]);
    return started;
  },
  // Each turn says which tab is in front of the panel now (the agent reads "this page" as that tab).
  "turn.send": async (params) => hostCall("turn.start", { ...pick(params, ["threadId", "text"]), tab: await turnTab(String(params?.threadId ?? ""), params?.windowId) }),
  "turn.steer": (params) => hostCall("turn.steer", pick(params, ["threadId", "text", "expectedTurnId"])),
  "turn.stop": (params) => hostCall("turn.interrupt", pick(params, ["threadId", "turnId"])),
  "thread.watch": (params) => hostCall("thread.watch", pick(params, ["threadId"])),
  "thread.unwatch": (params) => hostCall("thread.unwatch", pick(params, ["threadId"])),
  "history.page": (params) => hostCall("turns.list", pick(params, ["threadId", "cursor", "limit"])),
  "approval.answer": (params) => answerApproval(params?.requestId, params),
  activity: (params) => activity.list(pick(params, ["sessionId", "threadId", "sinceSeq", "limit"])),
  // The native host and the extension's own state.
  "host.connect": () => (connect(), hostSummary()),
  "permit.answer": (params) => permissions.answer(params?.id, params?.choice),
  "ask.answer": (params) => user.answerAsk(String(params?.id ?? ""), pick(params, ["kind", "text"])),
  // Pause and Resume: a terminal conversation's only brake (pauseSession).
  "browser.stop": (params) => pauseSession(params?.sessionId),
  "browser.resume": (params) => (sessions.resumeSession(sessionOrFail(params?.sessionId).id), true),
  "tab.active": (params) => activeTab(params?.windowId),
  "tab.share": (params) => shareTab(sessionOrFail(params?.sessionId).id, Number(params?.tabId)),
  "tab.give": (params) => giveTab({ sessionId: params?.sessionId, threadId: params?.threadId, tabId: Number(params?.tabId) }),
  // The conversations' names as the panel words them: groups and the page's own UI use the same ones.
  "sessions.names": (params) => (sessions.setNames(params?.names && typeof params.names === "object" && !Array.isArray(params.names) ? Object.fromEntries(Object.entries(params.names).filter(([key, value]) => typeof key === "string" && typeof value === "string").slice(0, 200)) : {}), true),
  "tab.release": (params) => releaseTab(Number(params?.tabId)),
  "tab.focus": (params) => focusTab(Number(params?.tabId)),
  "point.start": (params) => pointFor(typeof params?.threadId === "string" && params.threadId ? params.threadId : null, params?.windowId),
  "notes.take": (params) => user.takeNotes(sessionOrFail(params?.sessionId)),
};

function setPresence(open) {
  if (hostReady()) hostCall("presence", { open }).catch(() => {});
  if (!open) {
    for (const entry of approvals.values()) showFallback(entry);
    permissions.showWaitingWindows();
  }
}

function onPortMessage(port, message) {
  const id = message?.id;
  const op = typeof message?.op === "string" && Object.hasOwn(OPS, message.op) ? OPS[message.op] : null;
  const reply = (payload) => {
    try {
      port.postMessage({ id, ...payload });
    } catch {}
  };
  if (!op) {
    reply({ ok: false, code: "invalid_params", message: `Unknown operation ${message?.op}.` });
    return;
  }
  const params = message.params && typeof message.params === "object" && !Array.isArray(message.params) ? message.params : {};
  Promise.resolve()
    .then(() => op(params))
    .then(
      (value) => reply({ ok: true, value: value ?? null }),
      (error) => reply({ ok: false, code: error?.code ?? "internal", message: String(error?.message ?? error) }),
    );
}

/** Accept a panel page's port (background.js `chrome.runtime.onConnect`). Returns false when it is not one. */
export function acceptPort(port) {
  if (port.name !== PANEL_PORT) return false;
  if (!isPanelSender(port.sender)) {
    port.disconnect();
    return true;
  }
  ports.add(port);
  if (ports.size === 1) setPresence(true);
  port.onMessage.addListener((message) => onPortMessage(port, message));
  port.onDisconnect.addListener(() => {
    if (!ports.delete(port)) return;
    if (!ports.size) setPresence(false);
  });
  return true;
}

/** Browser sessions changed (opened, closed, stopped). */
export function sessionsChanged() {
  if (ports.size) broadcast("sessions", sessions.listSessions());
}

activity.onActivity((entry) => {
  if (ports.size) broadcast("activity", entry);
});

/** For the end-to-end tests and the worker's console. */
export const debugState = () => ({ ports: ports.size, approvals: [...approvals.values()].map((entry) => ({ requestId: entry.requestId, owned: entry.owned, method: entry.method, windowOpen: entry.windowId != null })), calls: calls.size });
