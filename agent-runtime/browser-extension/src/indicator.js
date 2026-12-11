// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * indicator.js — what the page itself shows while an agent works in it: a
 * band around the viewport in ink or light grey as the page is light or dark,
 * a status tab at its bottom-left corner with one button (its caret blinks
 * while an action is in flight), and the agent's pointer where it clicks or
 * types (page/user-ui.js `agentUi.*`, in the isolated world, closed shadow
 * root, never a click target). The page decides its tone on every renewal,
 * so a page that switches theme is followed within a second.
 *
 * The button is Stop for a side-panel conversation (its running turn is
 * interrupted, as by the composer's Stop; nothing stays refused) and Pause
 * for a terminal's (the panel cannot interrupt a terminal's turn, so its
 * browser use is paused instead): sessions.isPanelConversation.
 *
 * Shown on a tab while a session that is not paused holds it and acted on it
 * in the last IDLE_MS; the page holds it on a short lease that this module
 * renews every KEEP_MS, so a worker that goes away, a debugger detached from
 * outside, or a session gone leaves nothing behind for long. Pause, taking the
 * tab back and closing the session take it down at once, before the debugger
 * detaches (sessions.onTabLeaving). A page the policy refuses never gets it.
 *
 * The pointer is moved before the input is sent (awaited, one page call) so
 * the tab never sits under the agent's own click: while the agent acts the
 * whole overlay lets every event through. Screenshots the agent takes hide it
 * for the capture (`conceal`), so the model sees the page as it is.
 *
 * The button answers through a CDP binding that exists in the
 * isolated world only; the page's own script cannot call it, and the button
 * takes only a real pointer click after it has been up for a moment.
 */
import * as cdp from "./cdp.js";
import { callPage, WORLD_NAME } from "./page-world.js";
import { loadBlockedHosts, refusal } from "./policy.js";
import * as sessions from "./sessions.js";

const BINDING = "__unieaiAgentUi";
export const IDLE_MS = 30_000;
const KEEP_MS = 1000;
const LEASE_MS = 3500;
const CALL_MS = 1500;
const POINT_MS = 400;
/** After the agent's turn ends the frame stays this long, so its last move can be seen. */
const DONE_LINGER_MS = 1500;
/** An action that never reported its end stops counting as in flight after this long. */
const IN_FLIGHT_MAX_MS = 20_000;

let enabled = true;
/** tabId -> { sessionId, lastAt, timer, busy, hideAt, inFlightAt } */
const shown = new Map();
/** Tabs whose debugger session has the binding. */
const bound = new Set();
const pressListeners = new Set();
/** For tests and the console: what the module did. */
const counters = { shows: 0, points: 0, hides: 0, conceals: 0 };

const msg = (key, ...subs) => {
  try {
    return chrome.i18n.getMessage(key, subs) || key;
  } catch {
    return key;
  }
};

const labels = (session) => {
  const stop = sessions.isPanelConversation(session);
  return { working: msg("agentWorking"), button: msg(stop ? "agentStop" : "panelStop"), kind: stop ? "stop" : "pause", pointer: "UnieAI" };
};

const inFlight = (entry) => Boolean(entry.inFlightAt) && Date.now() - entry.inFlightAt < IN_FLIGHT_MAX_MS;

/** Turn the indicator off and on (the latency test compares both). */
export function setEnabled(value) {
  enabled = Boolean(value);
  if (!enabled) for (const tabId of [...shown.keys()]) hide(tabId);
}

export const debugState = () => ({ enabled, tabs: [...shown.keys()], ...counters });

/** Call `listener(sessionId)` when the person presses the tab's button in a page (Stop or Pause). Returns the unsubscribe function. */
export function onPressed(listener) {
  pressListeners.add(listener);
  return () => pressListeners.delete(listener);
}

cdp.onDetach((tabId) => bound.delete(tabId));

cdp.on("Runtime.bindingCalled", (tabId, params) => {
  if (params?.name !== BINDING) return;
  let message;
  try {
    message = JSON.parse(params.payload);
  } catch {
    return;
  }
  const entry = shown.get(tabId);
  if (message?.kind !== "stop" || !entry) return;
  const session = sessions.getSession(entry.sessionId);
  if (!session || session.stopped) return;
  for (const listener of [...pressListeners]) {
    try {
      listener(session.id);
    } catch {}
  }
});

async function bind(tabId) {
  if (bound.has(tabId)) return;
  await cdp.send(tabId, "Runtime.addBinding", { name: BINDING, executionContextName: WORLD_NAME }, { timeoutMs: CALL_MS });
  bound.add(tabId);
}

/** The session holding `tabId`, when it is not paused. */
function holder(tabId, sessionId) {
  const session = sessions.getSession(sessionId);
  return session && !session.stopped && session.tabIds.has(tabId) ? session : null;
}

/** Whether the tab's page may carry the indicator: the same rule as acting on it. */
async function allowedPage(tabId) {
  try {
    const info = await chrome.tabs.get(tabId);
    return !refusal(info.url || info.pendingUrl || "", { blockedHosts: await loadBlockedHosts() });
  } catch {
    return false;
  }
}

function entryFor(session, tabId) {
  let entry = shown.get(tabId);
  if (!entry || entry.sessionId !== session.id) {
    if (entry) clearInterval(entry.timer);
    entry = { sessionId: session.id, lastAt: Date.now(), timer: null, busy: false, hideAt: null, inFlightAt: null };
    shown.set(tabId, entry);
    entry.timer = setInterval(() => keep(tabId), KEEP_MS);
  }
  return entry;
}

/** Renew the lease, or take the indicator down once the agent has been idle, paused or let go. */
async function keep(tabId) {
  const entry = shown.get(tabId);
  if (!entry || entry.busy) return;
  const now = Date.now();
  const session = holder(tabId, entry.sessionId);
  if (!session || now - entry.lastAt > IDLE_MS || (entry.hideAt && now >= entry.hideAt)) {
    hide(tabId);
    return;
  }
  if (sessions.dialogOf(tabId) || !cdp.isAttached(tabId)) return;
  entry.busy = true;
  try {
    // A new document (a navigation) gets the indicator again, unless the policy refuses its page.
    if (!(await allowedPage(tabId))) {
      await callPage(tabId, "agentUi.hide", {}, { timeoutMs: CALL_MS }).catch(() => {});
      return;
    }
    await bind(tabId);
    await callPage(tabId, "agentUi.keep", { labels: labels(session), leaseMs: LEASE_MS, active: inFlight(entry) }, { timeoutMs: CALL_MS });
  } catch {
  } finally {
    entry.busy = false;
  }
}

/**
 * The agent is about to act on `tab` (`active` true) or has acted (false):
 * show the indicator, or keep it. Never waits for the page; never fails the
 * action. A state lost to a page call still running is sent by the next keep.
 */
export function touch(session, tab, { active } = {}) {
  if (!enabled || !tab || session?.stopped) return;
  const entry = entryFor(session, tab.tabId);
  entry.lastAt = Date.now();
  entry.hideAt = null;
  if (active === true) entry.inFlightAt = Date.now();
  else if (active === false) entry.inFlightAt = null;
  if (entry.busy) return;
  entry.busy = true;
  (async () => {
    try {
      if (!(await allowedPage(tab.tabId))) return;
      await bind(tab.tabId);
      await callPage(tab.tabId, "agentUi.show", { labels: labels(session), leaseMs: LEASE_MS, active: inFlight(entry) }, { timeoutMs: CALL_MS });
      counters.shows++;
    } catch {
    } finally {
      entry.busy = false;
    }
  })();
}

/**
 * Move the agent's pointer to where it is about to act: `{ x, y }` (viewport
 * CSS pixels), `{ ref }` (an element's centre) or `{ focused: true }`; `kind`
 * "click", "type" or "hover". Waits for the page (POINT_MS at most) so the
 * overlay already lets clicks through when the input arrives.
 */
export async function point(session, tab, where = {}) {
  if (!enabled || !tab || session?.stopped || tab.dialog) return;
  const entry = entryFor(session, tab.tabId);
  entry.lastAt = Date.now();
  entry.hideAt = null;
  try {
    await bind(tab.tabId);
    await callPage(tab.tabId, "agentUi.point", { ...where, labels: labels(session), leaseMs: LEASE_MS, active: true }, { timeoutMs: POINT_MS });
    counters.points++;
  } catch {}
}

/** Take the indicator off `tabId` now. */
export async function hide(tabId) {
  const entry = shown.get(tabId);
  if (!entry) return;
  shown.delete(tabId);
  clearInterval(entry.timer);
  counters.hides++;
  // Never attach for this: a detached tab's indicator runs out on its own lease.
  if (cdp.isAttached(tabId)) await callPage(tabId, "agentUi.hide", {}, { timeoutMs: CALL_MS }).catch(() => {});
}

/** The agent's turn ended (or was stopped): take the session's indicators down after a moment. */
export function idle(sessionId) {
  const at = Date.now() + DONE_LINGER_MS;
  for (const entry of shown.values()) {
    if (entry.sessionId !== sessionId) continue;
    entry.hideAt = at;
    entry.inFlightAt = null;
  }
}

/**
 * Hide the indicator for a screenshot of `tabId`; resolves to the function
 * that shows it again. Nothing to do when it is not shown.
 */
export async function conceal(tabId) {
  if (!shown.has(tabId)) return () => {};
  try {
    // The first call into a new document builds its world first: allow for that.
    await callPage(tabId, "agentUi.conceal", {}, { timeoutMs: CALL_MS });
    counters.conceals++;
  } catch {
    return () => {};
  }
  return () => {
    callPage(tabId, "agentUi.reveal", {}, { timeoutMs: CALL_MS }).catch(() => {});
  };
}

sessions.onTabLeaving((tabId) => hide(tabId));

// Shown from the first action of each request on a tab, and kept after it (a navigation may have replaced the document).
sessions.registerActionHook({
  name: "indicator",
  before(session, tab) {
    touch(session, tab, { active: true });
  },
  after(session, tab) {
    if (tab.closed) {
      const entry = shown.get(tab.tabId);
      if (entry) entry.inFlightAt = null;
    } else touch(session, tab, { active: false });
  },
});
