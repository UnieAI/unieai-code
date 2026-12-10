// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * background.js — the service worker. Every listener is registered while the
 * modules are first evaluated (MV3 only delivers events to listeners added at
 * the top level), and the worker connects to the native host once debugger
 * sessions left by an earlier worker are detached: sessions do not survive a
 * worker restart.
 *
 * It also answers the permit window over chrome.runtime messaging:
 * `{ type, ... }` → `{ ok, value }` or `{ ok: false, code, message }`, and
 * tells the extension's pages `{ type: "ui.changed" }` when sessions, site
 * requests or notes change. Messages from anything but this extension's
 * pages are ignored.
 *
 * The toolbar button opens the side panel (sidepanel.html); its long-lived
 * port is handled in src/panel.js, which accepts only that page and runs
 * everything the panel does. Every request a session runs is recorded for
 * the panel (src/activity.js).
 */
import * as activity from "./src/activity.js";
import { cleanupLeftovers } from "./src/cdp.js";
import { toWireError } from "./src/errors.js";
import { dispatch } from "./src/handlers/index.js";
import * as user from "./src/handlers/user.js";
import * as indicator from "./src/indicator.js";
import { connect, RECONNECT_ALARM, startNativePort } from "./src/native-port.js";
import * as permissions from "./src/permissions.js";
import * as panel from "./src/panel.js";
import * as sessions from "./src/sessions.js";

const POINT_COMMAND = "point-at-element";

// The toolbar button opens the side panel. Set on every start: it is stored, but an update may reset it.
chrome.sidePanel?.setPanelBehavior({ openPanelOnActionClick: true }).catch((error) => console.warn("side panel behaviour not set:", error?.message ?? error));
chrome.runtime.onConnect.addListener((port) => {
  if (!panel.acceptPort(port)) port.disconnect();
});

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
  panel.sessionsChanged();
});
permissions.onChange(broadcast);
user.onNotes(broadcast);

const HANDLERS = {
  "permit.get": ({ id }) => permissions.getRequest(id),
  "permit.answer": ({ id, choice }) => permissions.answer(id, choice),
  // The prompt window standing in for a closed side panel (src/panel.js).
  "approval.get": ({ requestId }) => panel.getApproval(requestId),
  "approval.answer": ({ requestId, decision, answers }) => panel.answerApproval(requestId, { decision, answers }),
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
globalThis.unieai = { sessions, permissions, user, panel, activity, indicator };

startNativePort({
  dispatch: activity.observe(dispatch, sessions.getSession),
  toWireError,
  onSessionOpen: (id, client) => {
    activity.sessionOpened(id, client);
    return sessions.openSession(id, client);
  },
  onSessionClose: (id) => {
    activity.sessionClosed(id);
    return sessions.closeSession(id);
  },
  onDisconnect: () => {
    panel.onHostDisconnect();
    for (const session of sessions.listSessions()) activity.sessionClosed(session.id);
    return sessions.closeAllSessions();
  },
  onReady: panel.onHostReady,
  onPanel: panel.onHostMessage,
  whenReady: Promise.all([cleanupLeftovers(), activity.restore()]),
});
