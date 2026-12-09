// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * background.js — the service worker. Every listener is registered while the
 * modules are first evaluated (MV3 only delivers events to listeners added at
 * the top level), and the worker connects to the native host once debugger
 * sessions left by an earlier worker are detached: sessions do not survive a
 * worker restart.
 *
 * It also answers the extension's own pages (popup, options, permit window)
 * over chrome.runtime messaging: `{ type, ... }` → `{ ok, value }` or
 * `{ ok: false, code, message }`, and tells them `{ type: "ui.changed" }`
 * when sessions, site requests or notes change. Messages from anything but
 * this extension's pages are ignored.
 */
import { cleanupLeftovers } from "./src/cdp.js";
import { fail, toWireError } from "./src/errors.js";
import { dispatch } from "./src/handlers/index.js";
import * as user from "./src/handlers/user.js";
import { connect, connectionState, PROTOCOL, RECONNECT_ALARM, startNativePort } from "./src/native-port.js";
import * as permissions from "./src/permissions.js";
import { loadBlockedHosts, refusal, siteOf } from "./src/policy.js";
import * as sessions from "./src/sessions.js";

const POINT_COMMAND = "point-at-element";

chrome.runtime.onStartup.addListener(() => connect());
chrome.runtime.onInstalled.addListener(() => connect());
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === RECONNECT_ALARM) connect();
});

chrome.commands.onCommand.addListener((command, tab) => {
  if (command !== POINT_COMMAND || !tab?.id) return;
  // Only a tab a session works in can take a note; elsewhere the shortcut does nothing.
  if (!user.sessionOfTab(tab.id) || user.isShowing(tab.id)) return;
  user.startPointing(tab.id).catch((error) => console.warn("pointing did not start:", error?.message ?? error));
});

// ---------------------------------------------------------------------------
// The extension's pages

let broadcastTimer = null;
function broadcast() {
  clearTimeout(broadcastTimer);
  broadcastTimer = setTimeout(() => chrome.runtime.sendMessage({ type: "ui.changed" }).catch(() => {}), 50);
}

sessions.onChange(() => {
  const isOpen = (id) => sessions.getSession(id) !== null;
  permissions.pruneSessions(isOpen);
  user.pruneNotes(isOpen);
  broadcast();
});
permissions.onChange(broadcast);
user.onNotes(broadcast);

/** Why the extension is or is not connected, for the popup. */
function connectionStatus(state) {
  const version = chrome.runtime.getManifest().version;
  if (state.connected && state.helloAcked) {
    if (state.protocolMismatch !== null || (state.host?.version && state.host.version !== version)) return { state: "mismatch" };
    return { state: "connected", host: state.host };
  }
  const error = state.lastError ?? "";
  if (/not found/i.test(error)) return { state: "host_missing" };
  if (/forbidden/i.test(error)) return { state: "forbidden" };
  if (state.connected || !error) return { state: "connecting" };
  return { state: "disconnected", error };
}

async function activeTab() {
  try {
    const window = await chrome.windows.getLastFocused({ windowTypes: ["normal"] });
    const [tab] = await chrome.tabs.query({ active: true, windowId: window.id });
    if (!tab) return null;
    const url = tab.url || tab.pendingUrl || "";
    const owner = user.sessionOfTab(tab.id);
    return {
      tabId: tab.id,
      title: tab.title ?? "",
      host: siteOf(url)?.hostname ?? "",
      url,
      sessionId: owner?.id ?? null,
      blocked: Boolean(refusal(url, { blockedHosts: await loadBlockedHosts() })),
      pointing: user.isShowing(tab.id),
    };
  } catch {
    return null;
  }
}

async function uiState() {
  return {
    version: chrome.runtime.getManifest().version,
    protocol: PROTOCOL,
    connection: connectionStatus(connectionState()),
    sessions: sessions.listSessions().map((session) => ({ id: session.id, label: session.label, tabCount: session.tabIds.length, stopped: session.stopped })),
    activeTab: await activeTab(),
    pending: permissions.listPending(),
  };
}

/** Hand the user's tab to a session from the popup; the session may then work on the tab's site. */
async function shareFromPopup(sessionId, tabId) {
  const tab = await chrome.tabs.get(tabId);
  const url = tab.url || tab.pendingUrl || "";
  const why = refusal(url, { blockedHosts: await loadBlockedHosts() });
  if (why) throw fail("blocked_url", why);
  const owner = user.sessionOfTab(tabId);
  if (owner && owner.id !== sessionId) throw fail("invalid_params", "That tab already belongs to another session.");
  await sessions.shareTab(sessionId, tabId);
  permissions.grantForSession(sessionId, siteOf(url)?.origin ?? null);
  return true;
}

const HANDLERS = {
  "ui.state": () => uiState(),
  "ui.reconnect": () => (connect(), true),
  "ui.stop": ({ sessionId }) => sessions.stopSession(sessionId).then(() => true),
  "ui.resume": ({ sessionId }) => (sessions.resumeSession(sessionId), true),
  "ui.share": ({ sessionId, tabId }) => shareFromPopup(sessionId, tabId),
  "ui.point": ({ tabId }) => user.startPointing(tabId),
  "ui.answer": ({ id, choice }) => permissions.answer(id, choice),
  "permit.get": ({ id }) => permissions.getRequest(id),
  "permit.answer": ({ id, choice }) => permissions.answer(id, choice),
};

const fromOwnPage = (sender) => sender?.id === chrome.runtime.id && typeof sender.url === "string" && sender.url.startsWith(chrome.runtime.getURL(""));

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const handler = HANDLERS[message?.type];
  if (!handler || !fromOwnPage(sender)) return false;
  Promise.resolve()
    .then(() => handler(message))
    .then(
      (value) => sendResponse({ ok: true, value: value ?? null }),
      (error) => sendResponse({ ok: false, ...toWireError(error) }),
    );
  return true;
});

// For the service worker's DevTools console and the end-to-end tests: the live modules.
globalThis.unieai = { sessions, permissions, user };

startNativePort({
  dispatch,
  toWireError,
  onSessionOpen: sessions.openSession,
  onSessionClose: sessions.closeSession,
  onDisconnect: sessions.closeAllSessions,
  whenReady: cleanupLeftovers(),
});
