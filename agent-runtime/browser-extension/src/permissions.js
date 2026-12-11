// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * permissions.js — asking the user whether a session may work on a site, or
 * take over the tab they are looking at.
 *
 * The decision itself is `siteDecision` in policy.js (pure). When it says
 * "ask", a small window of the extension's own (permit.html, a `popup`
 * window) names the session and the site. One window serves every request
 * for the same (session, origin); the answer comes back by chrome.runtime
 * messaging (background.js routes `permit.*` messages here). A waiting call
 * gives up after 60 s with `permission_pending`, leaving the request and its
 * window in place: the answer is kept and a later call uses it. A closed
 * window does not answer anything; the side panel lists the request, and the next
 * call opens the window again.
 *
 * While the side panel is open it asks instead (src/panel.js registers
 * `setPanelRouter`): no window opens and the panel shows the request as a
 * card. When the last panel closes, the requests still waiting get their
 * windows (`showWaitingWindows`).
 *
 * Answers: "session" (this session, this origin), "always" (also stored in
 * chrome.storage.local `allowedSites`), "deny" (`origin_denied` for the rest
 * of the session, never asked again). For the tab question: "yes" / "no".
 *
 * Nothing here imports sessions.js (which imports this module): sessions are
 * passed in, and background.js calls `forgetSession` when one closes.
 */
import { fail } from "./errors.js";
import { parseAllowedSites, parseBlockList, refusal, siteDecision, siteOf } from "./policy.js";

export const PERMISSION_WAIT_MS = 60_000;
const WINDOW_WIDTH = 440;
// A first guess: permit.js fits the window to its content once it has rendered.
const WINDOW_HEIGHT = 300;

let waitMs = PERMISSION_WAIT_MS;

/** How long a call waits for an answer before `permission_pending` (tests shorten it). */
export function setWaitMs(ms) {
  waitMs = Number.isFinite(ms) && ms > 0 ? ms : PERMISSION_WAIT_MS;
}

/** sessionId -> { granted: Set<origin>, denied: Set<origin>, tabAnswer: { tabId, answer } | null } */
const perSession = new Map();
/** id -> request; key `${sessionId}\n${kind}\n${origin}` -> id */
const requests = new Map();
const byKey = new Map();
const listeners = new Set();
let nextId = 1;
/** Whether an open side panel asks instead of a window (src/panel.js sets it). */
let panelAsks = () => false;
/** id -> choice of the last answered requests, so a panel can show how one was answered. */
const answered = new Map();
const MAX_ANSWERED = 50;

const sessionState = (sessionId) => {
  let state = perSession.get(sessionId);
  if (!state) {
    state = { granted: new Set(), denied: new Set(), tabAnswer: null };
    perSession.set(sessionId, state);
  }
  return state;
};

function changed() {
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {}
  }
}

/** Call `listener()` whenever the pending requests change. Returns the unsubscribe function. */
export function onChange(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The user's site settings from chrome.storage.local. */
export async function loadSiteSettings() {
  try {
    const stored = await chrome.storage.local.get(["blockedHosts", "allowedSites", "allowAllSites"]);
    return { blockedHosts: parseBlockList(stored.blockedHosts), allowedSites: parseAllowedSites(stored.allowedSites), allowAllSites: stored.allowAllSites === true };
  } catch {
    return { blockedHosts: [], allowedSites: [], allowAllSites: false };
  }
}

async function storeAllowedSite(origin) {
  const { allowedSites } = await chrome.storage.local.get("allowedSites");
  const list = parseAllowedSites(allowedSites);
  if (!list.includes(origin)) list.push(origin);
  await chrome.storage.local.set({ allowedSites: list });
}

/** Let `sessionId` work on `origin` (the user handed over a tab there). */
export function grantForSession(sessionId, origin) {
  if (!origin) return;
  const state = sessionState(sessionId);
  state.granted.add(origin);
  state.denied.delete(origin);
}

const sessionLabel = (session) => {
  const label = typeof session?.client?.label === "string" ? session.client.label.trim() : "";
  return label || null;
};

const hostOf = (origin) => siteOf(origin)?.hostname ?? origin;

/** Let `isOpen()` decide whether an open side panel asks instead of a window. */
export function setPanelRouter(isOpen) {
  panelAsks = typeof isOpen === "function" ? isOpen : () => false;
}

/** The choice request `id` was answered with, while it is among the last answered; else null. */
export const answerOf = (id) => answered.get(Number(id)) ?? null;

/** What the side panel and the permit window show of a request. */
const publicRequest = (request) => ({
  id: request.id,
  kind: request.kind,
  sessionId: request.sessionId,
  label: request.label,
  origin: request.origin,
  host: request.origin ? hostOf(request.origin) : null,
  tab: request.tab ? { ...request.tab } : null,
  createdAt: request.createdAt,
});

/** The requests waiting for the user, oldest first. */
export const listPending = () => [...requests.values()].map(publicRequest);

/** One request for the permit window, or null when it was answered or dropped. */
export function getRequest(id) {
  const request = requests.get(Number(id));
  return request ? publicRequest(request) : null;
}

function dropRequest(request) {
  requests.delete(request.id);
  if (byKey.get(request.key) === request.id) byKey.delete(request.key);
  if (request.windowId != null) chrome.windows.remove(request.windowId).catch(() => {});
  request.windowId = null;
  changed();
}

/**
 * The user's answer to request `id`: "session", "always" or "deny" for a
 * site; "yes" or "no" for a tab. Returns false when there is no such request.
 */
export async function answer(id, choice) {
  const request = requests.get(Number(id));
  if (!request) return false;
  const valid = request.kind === "site" ? ["session", "always", "deny"] : ["yes", "no"];
  if (!valid.includes(choice)) return false;
  const state = sessionState(request.sessionId);
  if (request.kind === "site") {
    if (choice === "deny") {
      state.denied.add(request.origin);
      state.granted.delete(request.origin);
    } else {
      state.granted.add(request.origin);
      state.denied.delete(request.origin);
      if (choice === "always") await storeAllowedSite(request.origin).catch(() => {});
    }
  } else {
    state.tabAnswer = { tabId: request.tab.tabId, answer: choice };
    if (choice === "yes") grantForSession(request.sessionId, request.origin);
  }
  request.answer = choice;
  answered.set(request.id, choice);
  if (answered.size > MAX_ANSWERED) answered.delete(answered.keys().next().value);
  dropRequest(request);
  for (const waiter of [...request.waiters]) waiter(choice);
  return true;
}

/** Forget a closed session: its answers, and its requests and their windows. */
export function forgetSession(sessionId) {
  perSession.delete(sessionId);
  for (const request of [...requests.values()]) {
    if (request.sessionId !== sessionId) continue;
    dropRequest(request);
    for (const waiter of [...request.waiters]) waiter(null);
  }
}

/** Forget every session but those `isOpen(id)` still names. */
export function pruneSessions(isOpen) {
  const ids = new Set([...perSession.keys(), ...[...requests.values()].map((request) => request.sessionId)]);
  for (const id of ids) if (!isOpen(id)) forgetSession(id);
}

async function windowPlacement() {
  try {
    const anchor = await chrome.windows.getLastFocused({ windowTypes: ["normal"] });
    if (Number.isFinite(anchor?.left) && Number.isFinite(anchor?.width)) {
      return {
        left: Math.max(0, Math.round(anchor.left + (anchor.width - WINDOW_WIDTH) / 2)),
        top: Math.max(0, Math.round(anchor.top + Math.min(120, Math.max(0, (anchor.height - WINDOW_HEIGHT) / 3)))),
      };
    }
  } catch {}
  return {};
}

/**
 * Open `entry`'s window (an extension page at `url`) unless it is open, and
 * keep its id in `entry.windowId`. `isLive()` says whether the entry still
 * wants it once the window exists. Also used by the side panel's approval
 * fallback (src/panel.js), which asks in this same kind of window.
 */
export async function openPromptWindow(entry, url, isLive) {
  if (entry.windowId != null) {
    try {
      await chrome.windows.update(entry.windowId, { focused: true, drawAttention: true });
      return;
    } catch {
      entry.windowId = null;
    }
  }
  if (entry.opening) return entry.opening;
  entry.opening = (async () => {
    try {
      const created = await chrome.windows.create({
        url,
        type: "popup",
        width: WINDOW_WIDTH,
        height: WINDOW_HEIGHT,
        focused: true,
        ...(await windowPlacement()),
      });
      if (isLive()) entry.windowId = created.id;
      else chrome.windows.remove(created.id).catch(() => {});
    } finally {
      entry.opening = null;
    }
  })();
  return entry.opening;
}

/** Open the request's window unless it is open, or leave it to an open side panel. */
function showWindow(request) {
  if (panelAsks()) return Promise.resolve();
  return openPromptWindow(request, chrome.runtime.getURL(`permit.html?id=${request.id}`), () => requests.has(request.id));
}

/** The last side panel closed: every request still waiting gets its window. */
export function showWaitingWindows() {
  for (const request of requests.values()) showWindow(request).catch((error) => console.warn("permission window did not open:", error?.message ?? error));
}

if (globalThis.chrome?.windows?.onRemoved) {
  chrome.windows.onRemoved.addListener((windowId) => {
    for (const request of requests.values()) if (request.windowId === windowId) request.windowId = null;
  });
}

function findOrCreate(session, kind, origin, tab = null) {
  const key = `${session.id}\n${kind}\n${kind === "tab" ? "" : origin}`;
  const existing = requests.get(byKey.get(key));
  if (existing) {
    if (kind === "tab" && tab) existing.tab = tab;
    return existing;
  }
  const request = { id: nextId++, key, kind, sessionId: session.id, label: sessionLabel(session), origin, tab, windowId: null, opening: null, answer: null, waiters: new Set(), createdAt: Date.now() };
  requests.set(request.id, request);
  byKey.set(key, request.id);
  changed();
  return request;
}

/** Wait for an answer to `request`: the choice, "timeout", or null when the request was dropped. */
function waitForAnswer(request, { signal }) {
  if (signal?.aborted) return Promise.reject(fail("cancelled", "The request was cancelled."));
  return new Promise((resolve, reject) => {
    const done = (value) => {
      clearTimeout(timer);
      request.waiters.delete(done);
      signal?.removeEventListener("abort", onAbort);
      resolve(value);
    };
    const onAbort = () => {
      clearTimeout(timer);
      request.waiters.delete(done);
      reject(fail("cancelled", "The request was cancelled."));
    };
    const timer = setTimeout(() => done("timeout"), waitMs);
    request.waiters.add(done);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

const pendingError = (what) =>
  fail(
    "permission_pending",
    `The user has not answered yet whether ${what}. The UnieAI Code extension is asking them in their browser. Tell the user it is waiting for them, and make the same call again after they answer; do not retry in a loop.`,
  );

const deniedError = (origin) =>
  fail(
    "origin_denied",
    `The user did not allow this session to work on ${origin}. Do not try to reach it another way. If you need it, ask the user in the conversation; they can allow it from the UnieAI Code extension's options or in a new session.`,
  );

/**
 * Whether `session` may work on `url`: resolves when it may, else throws
 * `blocked_url` (the never-list), `origin_denied` or `permission_pending`,
 * asking the user when nothing decided it yet. Honours `signal`.
 */
export async function checkSite(session, url, { signal } = {}) {
  const settings = await loadSiteSettings();
  const why = refusal(url, { blockedHosts: settings.blockedHosts });
  if (why) throw fail("blocked_url", why);
  const state = sessionState(session.id);
  const decide = () => siteDecision(url, { ...settings, allowOrigins: session.client?.allowOrigins ?? [], granted: state.granted, denied: state.denied });
  let decision = decide();
  if (decision.verdict === "allow") return decision;
  if (decision.verdict === "denied") throw deniedError(decision.origin);
  const request = findOrCreate(session, "site", decision.origin);
  await showWindow(request);
  const choice = await waitForAnswer(request, { signal });
  if (choice === "timeout") throw pendingError(`this session may work on ${decision.origin}`);
  if (choice === null) throw fail("cancelled", "The request was cancelled.");
  decision = decide();
  if (decision.verdict === "allow") return decision;
  throw deniedError(decision.origin);
}

/**
 * Ask whether to hand over `tab` (`{ tabId, title, url }`, the user's active
 * tab) to `session`. Resolves true (yes) or false (no); throws
 * `permission_pending` after the wait. An answer that came after an earlier
 * call gave up is used once, when it was about the same tab.
 */
export async function askForTab(session, tab, { signal } = {}) {
  const state = sessionState(session.id);
  const earlier = state.tabAnswer;
  if (earlier) {
    state.tabAnswer = null;
    if (earlier.tabId === tab.tabId) return earlier.answer === "yes";
  }
  const request = findOrCreate(session, "tab", siteOf(tab.url)?.origin ?? null, { tabId: tab.tabId, title: tab.title ?? "", url: tab.url ?? "" });
  await showWindow(request);
  const choice = await waitForAnswer(request, { signal });
  if (choice === "timeout") throw pendingError("they want to hand over the tab they are looking at");
  if (choice === null) throw fail("cancelled", "The request was cancelled.");
  state.tabAnswer = null;
  return choice === "yes";
}
