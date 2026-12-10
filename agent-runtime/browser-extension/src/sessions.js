// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * sessions.js — sessions (one per MCP client connection) and the tabs each
 * may touch: tabs it opened, tabs those opened (adopted through
 * `openerTabId` and reported in the next action result), and tabs the user
 * shared from the side panel. A session never sees the user's other tabs.
 *
 * Per tab this module follows the main frame through CDP events (navigation
 * start, commit, load, HTTP status) and the page's JavaScript dialogs:
 * alert and beforeunload are accepted at once (alert texts are reported with
 * the next result), confirm and prompt are held for `page.handleDialog`, and
 * while one is held every other method on the tab answers `dialog_open`. A
 * held dialog blocks the page's renderer, so CDP commands that need it would
 * hang: `sendOrDialog` returns as soon as a dialog opens.
 *
 * `settle` is the rule after an action: when a main-frame navigation
 * started, wait for its load event (10 s at most); then until the DOM has
 * been quiet for 250 ms and no fetch/XHR the action started is in flight
 * (3 s at most, quiet.js); then report the ActionResult fields (url, title,
 * navigated, dialog, alerts, newTabs).
 * Other modules add to results through action hooks (`registerActionHook`):
 * handlers call `beginAction` before acting, which runs every hook's
 * `before`; `settle` runs every `after` once the page has settled.
 *
 * Every wait takes the request's AbortSignal and stops with `cancelled` when
 * it aborts (the request was cancelled or its session closed).
 */
import * as cdp from "./cdp.js";
import { fail } from "./errors.js";
import { callPage, forgetTab } from "./page-world.js";
import * as quiet from "./quiet.js";
import { loadBlockedHosts, refusal } from "./policy.js";
import { checkSite } from "./permissions.js";

const GROUP_COLOR = "blue";
/** Settled: the DOM quiet this long after the action, and no fetch/XHR it started in flight; QUIET_MAX_MS at most. */
const QUIET_MS = 250;
const QUIET_MAX_MS = 3000;
const SETTLE_MAX_MS = 10_000;
const MAX_ALERTS = 20;
const MAX_REMEMBERED_LOADERS = 20;
const HOOK_TIMEOUT_MS = 2000;

/** The session's tab group title: `UnieAI · <label>`, or `UnieAI Code` without a label. */
export function groupTitle(session) {
  const label = typeof session?.client?.label === "string" ? session.client.label.trim() : "";
  return label ? `UnieAI · ${label}` : "UnieAI Code";
}

/** sessionId -> Session */
const sessions = new Map();
/** tabId -> TabState; a tab belongs to at most one session. */
const tabs = new Map();
const changeListeners = new Set();

const cancelledError = () => fail("cancelled", "The request was cancelled.");

/** Throw `cancelled` when `signal` has aborted. */
export function throwIfAborted(signal) {
  if (signal?.aborted) throw cancelledError();
}

/** Wait `ms`; rejects with `cancelled` when `signal` aborts first. */
export function sleep(ms, { signal } = {}) {
  throwIfAborted(signal);
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(cancelledError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Tell listeners (the side panel) that sessions or their tabs changed. */
function changed() {
  for (const listener of [...changeListeners]) {
    try {
      listener();
    } catch {}
  }
}

/** Call `listener()` whenever sessions or their tabs change. Returns the unsubscribe function. */
export function onChange(listener) {
  changeListeners.add(listener);
  return () => changeListeners.delete(listener);
}

// ---------------------------------------------------------------------------
// Sessions

/**
 * The client as the host describes it; `allowOrigins` (from `--allow-origin`) is kept as given, not enforced here.
 * `thread` is the agent thread the session serves, when the engine says (the side panel groups activity by it).
 */
const sessionClient = (client) => ({
  name: client?.name ?? null,
  version: client?.version ?? null,
  label: client?.label ?? null,
  allowOrigins: Array.isArray(client?.allowOrigins) ? client.allowOrigins.filter((pattern) => typeof pattern === "string") : [],
  thread: typeof client?.thread === "string" ? client.thread : null,
});

export function openSession(id, client = {}) {
  const existing = sessions.get(id);
  if (existing) {
    // The host names the thread later for a session the side panel opened before its thread existed.
    existing.client = sessionClient(client);
    changed();
    return existing;
  }
  const session = {
    id,
    client: sessionClient(client),
    openedAt: Date.now(),
    /** Tab ids in the order the session got them. */
    tabIds: new Set(),
    currentTabId: null,
    /** windowId -> tab group id */
    groups: new Map(),
    stopped: false,
    /** Tabs adopted since the last action result. */
    newTabs: [],
    queue: Promise.resolve(),
    /** Aborted when the session closes or the user stops it, ending its running requests. */
    controller: new AbortController(),
  };
  sessions.set(id, session);
  changed();
  return session;
}

export const getSession = (id) => sessions.get(id) ?? null;

/** Close a session: detach the debugger from its tabs, which stay open. */
export async function closeSession(id) {
  const session = sessions.get(id);
  if (!session) return;
  sessions.delete(id);
  session.controller.abort();
  await Promise.all([...session.tabIds].map((tabId) => dropTab(tabId, { detach: true })));
  changed();
}

/** Close every session (the native host went away). */
export async function closeAllSessions() {
  await Promise.all([...sessions.keys()].map((id) => closeSession(id)));
}

/** For the side panel: the open sessions. */
export function listSessions() {
  return [...sessions.values()].map((session) => ({
    id: session.id,
    label: session.client?.label ?? null,
    name: session.client?.name ?? null,
    allowOrigins: [...(session.client?.allowOrigins ?? [])],
    thread: session.client?.thread ?? null,
    tabIds: [...session.tabIds],
    currentTabId: session.currentTabId,
    stopped: session.stopped,
    openedAt: session.openedAt,
  }));
}

export function stoppedError() {
  return fail("stopped_by_user", "The user stopped browser control for this session. Ask the user before trying again; they can resume it from the UnieAI Code extension's toolbar button.");
}

/** Stop a session (the user's stop): detach its tabs; every later request answers stopped_by_user. */
export async function stopSession(id) {
  const session = sessions.get(id);
  if (!session || session.stopped) return;
  session.stopped = true;
  session.controller.abort();
  await Promise.all([...session.tabIds].map(async (tabId) => {
    const tab = tabs.get(tabId);
    if (tab) tab.attached = false;
    await cdp.detach(tabId);
  }));
  changed();
}

/** Resume a stopped session. */
export function resumeSession(id) {
  const session = sessions.get(id);
  if (!session || !session.stopped) return;
  session.stopped = false;
  session.controller = new AbortController();
  changed();
}

/** Run `fn` after the session's earlier requests, so actions on its tabs never interleave. */
export function runExclusive(session, fn) {
  const run = session.queue.then(fn, fn);
  session.queue = run.catch(() => {});
  return run;
}

// ---------------------------------------------------------------------------
// Tabs

function newTabState(session, tabId, { shared }) {
  return {
    tabId,
    sessionId: session.id,
    shared: Boolean(shared),
    attached: false,
    closed: false,
    mainFrameId: null,
    loaderId: null,
    url: "",
    /** Main-frame navigations started (a document request went out). */
    navStartSeq: 0,
    /** Main-frame commits and same-document URL changes. */
    navSeq: 0,
    /** loaderId of a document request that has not committed yet. */
    pendingLoader: null,
    loading: false,
    loadedLoaders: new Set(),
    failedLoaders: new Map(),
    statusByLoader: new Map(),
    dialog: null,
    alerts: [],
    waiters: new Set(),
  };
}

function registerTab(session, tabId, { shared = false } = {}) {
  const existing = tabs.get(tabId);
  if (existing) return existing;
  const tab = newTabState(session, tabId, { shared });
  tabs.set(tabId, tab);
  session.tabIds.add(tabId);
  changed();
  return tab;
}

/** Forget a tab: out of its session, out of the maps; optionally detach. */
async function dropTab(tabId, { detach = false } = {}) {
  const tab = tabs.get(tabId);
  if (!tab) return;
  tabs.delete(tabId);
  tab.closed = true;
  notify(tab);
  forgetTab(tabId);
  const session = sessions.get(tab.sessionId);
  if (session) {
    session.tabIds.delete(tabId);
    session.newTabs = session.newTabs.filter((id) => id !== tabId);
    if (session.currentTabId === tabId) session.currentTabId = [...session.tabIds].pop() ?? null;
  }
  if (detach) await cdp.detach(tabId);
  changed();
}

function remember(map, key, value) {
  map.set(key, value);
  if (map.size > MAX_REMEMBERED_LOADERS) map.delete(map.keys().next().value);
}

async function lastFocusedNormalWindow() {
  try {
    return await chrome.windows.getLastFocused({ windowTypes: ["normal"] });
  } catch {
    return null;
  }
}

/** Put `tab` (a chrome.tabs.Tab) into the session's group in its window. Cosmetic: failures are ignored. */
async function addToGroup(session, tab) {
  try {
    const groupId = session.groups.get(tab.windowId);
    if (groupId !== undefined) {
      try {
        await chrome.tabs.group({ groupId, tabIds: [tab.id] });
        return;
      } catch {
        session.groups.delete(tab.windowId);
      }
    }
    const created = await chrome.tabs.group({ tabIds: [tab.id], createProperties: { windowId: tab.windowId } });
    await chrome.tabGroups.update(created, { title: groupTitle(session), color: GROUP_COLOR });
    session.groups.set(tab.windowId, created);
  } catch {}
}

/**
 * Open a tab for the session in the last focused normal window, in the
 * background so the user keeps the tab they are on, inside the session's
 * group, and make it current. It starts at about:blank;
 * navigate it afterwards, once the debugger is attached, so the dialog
 * handling is in place before the page runs.
 */
export async function createTab(session) {
  const window = await lastFocusedNormalWindow();
  let created;
  if (window) {
    created = await chrome.tabs.create({ windowId: window.id, url: "about:blank", active: false });
  } else {
    const opened = await chrome.windows.create({ url: "about:blank", focused: false });
    created = opened.tabs[0];
  }
  const tab = registerTab(session, created.id, { shared: false });
  session.currentTabId = created.id;
  await addToGroup(session, created);
  return tab;
}

/** For the side panel: hand one of the user's tabs to a session (Share this tab). It becomes current and is reported in the next result. */
export async function shareTab(sessionId, tabId) {
  const session = sessions.get(sessionId);
  if (!session) throw fail("internal", "That session is not open.");
  const owner = tabs.get(tabId);
  if (owner && owner.sessionId !== sessionId) throw fail("invalid_params", "That tab already belongs to another session.");
  const info = await chrome.tabs.get(tabId);
  const tab = registerTab(session, tabId, { shared: true });
  session.currentTabId = tabId;
  if (!session.newTabs.includes(tabId)) session.newTabs.push(tabId);
  await addToGroup(session, info);
  return tab;
}

/** The client name of the sessions the native host opens for side-panel conversations (panel-relay.mjs). */
export const PANEL_CLIENT = "unieai-panel";

/**
 * Whether the person may move `tabId` from the session holding it to another
 * by handing it over again (a card, or Point): only between their own
 * side-panel conversations; a terminal agent's tab stays its own.
 */
export function movableTab(tabId, toSessionId) {
  const owner = tabs.get(tabId);
  if (!owner || owner.sessionId === toSessionId) return false;
  return sessions.get(owner.sessionId)?.client?.name === PANEL_CLIENT;
}

/** Take `tabId` from the side-panel session holding it, for another one (movableTab). */
export async function takeFromPanelSession(tabId, toSessionId) {
  if (!movableTab(tabId, toSessionId)) return false;
  await releaseTab(sessions.get(tabs.get(tabId).sessionId), tabId);
  return true;
}

/** Give a tab back: detach, and take a shared tab out of the group. The tab stays open. */
export async function releaseTab(session, tabId) {
  const tab = tabs.get(tabId);
  if (!tab || tab.sessionId !== session.id) return;
  const shared = tab.shared;
  await dropTab(tabId, { detach: true });
  if (shared) await chrome.tabs.ungroup(tabId).catch(() => {});
}

/** Close one of the session's tabs; a shared tab is released instead. */
export async function closeTab(session, tabId) {
  const tab = tabs.get(tabId);
  if (!tab || tab.sessionId !== session.id) throw tabNotFound(tabId);
  if (tab.shared) {
    await releaseTab(session, tabId);
    return { released: true };
  }
  await dropTab(tabId, { detach: true });
  await chrome.tabs.remove(tabId).catch(() => {});
  return { released: false };
}

/** Make a tab current: the one tools act on. The user's own active tab is left alone. */
export async function selectTab(session, tabId) {
  const tab = tabs.get(tabId);
  if (!tab || tab.sessionId !== session.id) throw tabNotFound(tabId);
  session.currentTabId = tabId;
  changed();
  return tab;
}

export const currentTab = (session) => (session.currentTabId == null ? null : tabs.get(session.currentTabId) ?? null);

function tabNotFound(tabId) {
  return fail("tab_not_found", `Tab ${tabId} is not one of this session's tabs (it was closed, or it was never opened by this session). Use tabs with action "list" to see them.`);
}

export function dialogOpenError(dialog) {
  return fail(
    "dialog_open",
    `A ${dialog.type} dialog is open on this tab: "${dialog.message}". Answer it with handle_dialog (accept true or false) first.`,
    { dialog: publicDialog(dialog) },
  );
}

const publicDialog = (dialog) => ({ type: dialog.type, message: dialog.message, ...(dialog.type === "prompt" ? { defaultPrompt: dialog.defaultPrompt ?? "" } : {}) });

/** Why the tab's current URL may not be acted on, or null. */
async function tabRefusal(url) {
  return refusal(url, { blockedHosts: await loadBlockedHosts() });
}

/**
 * The tab a method acts on: `tabId`, or the session's current tab. Checks, in
 * order: the session is not stopped, there is a tab, it is this session's and
 * still open, its URL is allowed (`checkPolicy`: not on the never-list, and a
 * site the session may work on, which may ask the user and wait up to 60 s;
 * pass the request's `signal` so a cancelled request stops waiting), no
 * confirm/prompt is waiting (unless `allowDialog`), and attaches the debugger
 * (`attach`).
 */
export async function requireTab(session, tabId, { allowDialog = false, attach = true, checkPolicy = true, signal = session.controller.signal } = {}) {
  if (session.stopped) throw stoppedError();
  const id = tabId ?? session.currentTabId;
  if (id === null || id === undefined) throw fail("no_tab", "No tab is open in this session yet. Use navigate with a URL to open one.");
  const tab = tabs.get(id);
  if (!tab || tab.sessionId !== session.id) throw tabNotFound(id);
  let info;
  try {
    info = await chrome.tabs.get(id);
  } catch {
    await dropTab(id);
    throw tabNotFound(id);
  }
  if (checkPolicy) {
    const why = await tabRefusal(info.url || info.pendingUrl || "");
    if (why) throw fail("blocked_url", `This tab is on a page UnieAI Code may not act on. ${why}`);
    // A tab can reach a site no one allowed by a click or a redirect; it stops here until the user answers.
    await checkSite(session, info.url || info.pendingUrl || "", { signal });
  }
  if (tab.dialog && !allowDialog) throw dialogOpenError(tab.dialog);
  if (attach) await ensureAttached(tab);
  return tab;
}

/** Attach the debugger and learn the main frame's state. */
export async function ensureAttached(tab) {
  const fresh = await cdp.attach(tab.tabId);
  if (!fresh && tab.attached) return;
  tab.attached = true;
  try {
    const { frameTree } = await cdp.send(tab.tabId, "Page.getFrameTree", {}, { timeoutMs: 5000 });
    tab.mainFrameId = frameTree.frame.id;
    tab.loaderId = frameTree.frame.loaderId;
    tab.url = frameTree.frame.url;
  } catch {}
  try {
    const { result } = await cdp.send(tab.tabId, "Runtime.evaluate", { expression: "document.readyState", returnByValue: true }, { timeoutMs: 2000 });
    tab.loading = result?.value !== "complete";
  } catch {
    tab.loading = false;
  }
}

/** TabInfo `{ tabId, url, title, current, shared }`, or null when the tab is gone. */
export async function tabInfo(session, tabId) {
  const tab = tabs.get(tabId);
  if (!tab) return null;
  try {
    const info = await chrome.tabs.get(tabId);
    return { tabId, url: info.url || info.pendingUrl || "", title: info.title ?? "", current: session.currentTabId === tabId, shared: tab.shared };
  } catch {
    await dropTab(tabId);
    return null;
  }
}

/** TabInfo for each of the session's tabs. */
export async function listTabInfos(session) {
  const infos = await Promise.all([...session.tabIds].map((tabId) => tabInfo(session, tabId)));
  return infos.filter(Boolean);
}

// ---------------------------------------------------------------------------
// Waiting for the page

function notify(tab) {
  for (const waiter of [...tab.waiters]) waiter();
}

/**
 * Resolve true once `predicate()` holds (checked whenever the tab's state
 * changes), false after `timeoutMs`; reject with `cancelled` when `signal` aborts.
 */
export function waitUntil(tab, predicate, timeoutMs, { signal } = {}) {
  throwIfAborted(signal);
  if (predicate()) return Promise.resolve(true);
  if (timeoutMs <= 0) return Promise.resolve(false);
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      tab.waiters.delete(check);
      signal?.removeEventListener("abort", onAbort);
    };
    const check = () => {
      if (predicate()) {
        cleanup();
        resolve(true);
      }
    };
    const onAbort = () => {
      cleanup();
      reject(cancelledError());
    };
    const timer = setTimeout(() => {
      cleanup();
      resolve(false);
    }, timeoutMs);
    tab.waiters.add(check);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

const settled = (tab) => tab.closed || Boolean(tab.dialog) || (!tab.loading && !tab.pendingLoader);

/** Wait until the main frame finished loading (or a dialog blocks it). Resolves true when it did, false on timeout. */
export async function waitForLoad(tab, { timeoutMs = SETTLE_MAX_MS, signal } = {}) {
  return waitUntil(tab, () => settled(tab), timeoutMs, { signal });
}

/**
 * Wait for the document `loaderId` (from Page.navigate) to load. A redirect
 * by script before it loaded moves the wait to the new document.
 */
export async function waitForNavigationLoad(tab, loaderId, timeoutMs, { signal } = {}) {
  const deadline = Date.now() + timeoutMs;
  let current = loaderId;
  for (let hop = 0; hop < 5; hop++) {
    const done = await waitUntil(
      tab,
      () => tab.closed || Boolean(tab.dialog) || tab.loadedLoaders.has(current) || tab.failedLoaders.has(current) || (tab.pendingLoader && tab.pendingLoader !== current),
      deadline - Date.now(),
      { signal },
    );
    if (!done) return false;
    if (tab.pendingLoader && tab.pendingLoader !== current && !tab.dialog && !tab.closed) {
      current = tab.pendingLoader;
      continue;
    }
    return true;
  }
  return waitForLoad(tab, { timeoutMs: Math.max(0, deadline - Date.now()), signal });
}

/**
 * After a history navigation or reload (no loaderId to follow): wait for a
 * navigation to start or commit, then for the load.
 */
export async function waitForNavigation(tab, mark, timeoutMs, { signal } = {}) {
  const deadline = Date.now() + timeoutMs;
  const started = await waitUntil(tab, () => tab.closed || Boolean(tab.dialog) || tab.navStartSeq !== mark.navStart || tab.navSeq !== mark.navSeq, Math.min(timeoutMs, 5000), { signal });
  if (!started) return true;
  return waitForLoad(tab, { timeoutMs: Math.max(0, deadline - Date.now()), signal });
}

/** The status of the current document's main request, when known. */
export const documentStatus = (tab) => tab.statusByLoader.get(tab.loaderId);

/** Where navigation stands before an action, for `settle` to compare. */
export const actionMark = (tab) => ({ navStart: tab.navStartSeq, navSeq: tab.navSeq, netSeq: quiet.requestSeq(tab.tabId) });

/**
 * Send a CDP command that needs the page's renderer, returning early when a
 * confirm/prompt opens first (it blocks the renderer until handled). Resolves
 * to CDP's result, or to `{ interruptedByDialog: dialog }`. Takes cdp.send's
 * options (`timeoutMs`, `signal`).
 */
export async function sendOrDialog(tabId, method, params = {}, opts = {}) {
  throwIfAborted(opts.signal);
  const tab = tabs.get(tabId);
  if (tab?.dialog) return { interruptedByDialog: publicDialog(tab.dialog) };
  const command = cdp.send(tabId, method, params, opts);
  if (!tab) return command;
  let check = null;
  const dialog = new Promise((resolve) => {
    check = () => {
      if (tab.dialog) resolve({ interruptedByDialog: publicDialog(tab.dialog) });
    };
    tab.waiters.add(check);
  });
  try {
    return await Promise.race([command, dialog]);
  } finally {
    tab.waiters.delete(check);
  }
}

/** URL and title of the page as it is now. */
async function pageState(tab) {
  if (!tab.closed && !tab.dialog && tab.attached) {
    try {
      const page = await callPage(tab.tabId, "ping", {}, { timeoutMs: 3000 });
      return { url: page.url, title: page.title };
    } catch {}
  }
  try {
    const info = await chrome.tabs.get(tab.tabId);
    return { url: info.url || info.pendingUrl || "", title: info.title ?? "" };
  } catch {
    return { url: tab.url ?? "", title: "" };
  }
}

/** The tabs adopted since the last result, as TabInfo. */
async function takeNewTabs(session) {
  const ids = session.newTabs.splice(0);
  const infos = await Promise.all(ids.map((tabId) => tabInfo(session, tabId)));
  return infos.filter(Boolean);
}

/** The ActionResult fields for the tab as it is now, relative to `mark`. */
export async function describe(session, tab, mark = actionMark(tab)) {
  const { url, title } = await pageState(tab);
  const result = { url, title, navigated: tab.navSeq !== mark.navSeq };
  if (tab.closed) result.closed = true;
  if (tab.dialog) result.dialog = publicDialog(tab.dialog);
  const alerts = tab.alerts.splice(0);
  if (alerts.length) result.alerts = alerts;
  const newTabs = await takeNewTabs(session);
  if (newTabs.length) result.newTabs = newTabs;
  return result;
}

// ---------------------------------------------------------------------------
// Action hooks

const actionHooks = [];

/**
 * Add to every action's result without editing `settle`:
 * `{ name, before?(session, tab), after?(session, tab, result, info) }`.
 * `before` runs in `beginAction`, before the handler acts; `after` runs in
 * `settle` once the page has settled and may set `result.changes` (string),
 * `result.issues` (string[]) and `result.notes` (string[]), all rendered text.
 * `info` is `{ kind: "action" | "navigate" | "new_tab", navigated }`. A hook
 * that throws or takes longer than 2 s is skipped. Returns the unregister function.
 */
export function registerActionHook(hook) {
  if (!hook?.name) throw new Error("An action hook needs a name.");
  actionHooks.push(hook);
  return () => {
    const index = actionHooks.indexOf(hook);
    if (index >= 0) actionHooks.splice(index, 1);
  };
}

async function runHook(hook, phase, run) {
  let timer;
  try {
    await Promise.race([
      Promise.resolve().then(run),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`took longer than ${HOOK_TIMEOUT_MS} ms`)), HOOK_TIMEOUT_MS);
      }),
    ]);
  } catch (error) {
    console.warn(`action hook ${hook.name} (${phase}) skipped:`, error?.message ?? error);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Call before acting on `tab`: runs every hook's `before` and returns the
 * mark `settle` compares against.
 */
export async function beginAction(session, tab) {
  for (const hook of [...actionHooks]) {
    if (hook.before) await runHook(hook, "before", () => hook.before(session, tab));
  }
  return actionMark(tab);
}

/**
 * Milliseconds the DOM has been still, or null when the page cannot be asked
 * (a confirm/prompt opening meanwhile blocks the renderer, so that ends the wait too).
 */
async function domQuietAge(tab) {
  if (tab.closed || tab.dialog) return null;
  let stop;
  const blocked = new Promise((resolve) => {
    stop = () => tab.waiters.delete(check);
    const check = () => {
      if (tab.closed || tab.dialog) resolve(null);
    };
    tab.waiters.add(check);
  });
  try {
    return await Promise.race([quiet.domQuietAge(tab.tabId), blocked]);
  } finally {
    stop();
  }
}

/**
 * Wait until the page is quiet after an action: no change to its DOM for
 * `quietMs` counted from `since` (when the action was done), and no
 * fetch/XHR started since `mark` in flight; `maxMs` at most. A main-frame
 * navigation that starts meanwhile is waited for (load, 10 s at most), and
 * the quiet period then starts over.
 */
async function waitForQuiet(tab, mark, { since = Date.now(), quietMs = QUIET_MS, maxMs = QUIET_MAX_MS, signal } = {}) {
  let start = since;
  let deadline = Date.now() + maxMs;
  let loads = 0;
  let seen = { navStart: mark.navStart, navSeq: mark.navSeq };
  while (Date.now() < deadline) {
    if (tab.closed || tab.dialog) return;
    const navigated = tab.navStartSeq !== seen.navStart || tab.navSeq !== seen.navSeq;
    if (navigated && !settled(tab) && loads < 3) {
      loads++;
      await waitForLoad(tab, { timeoutMs: SETTLE_MAX_MS, signal });
      seen = { navStart: tab.navStartSeq, navSeq: tab.navSeq };
      start = Date.now();
      deadline = start + maxMs;
      continue;
    }
    let wait = 50;
    if (!quiet.requestsInFlight(tab.tabId, mark.netSeq ?? Infinity)) {
      const age = await domQuietAge(tab);
      if (age === null) return;
      const still = Math.min(age, Date.now() - start);
      if (still >= quietMs) return;
      wait = Math.max(30, quietMs - still);
    }
    await sleep(Math.min(wait, Math.max(0, deadline - Date.now())), { signal });
  }
}

/**
 * The after-action rule: when a main-frame navigation started since `mark`,
 * wait for its load (10 s at most); then until the DOM has been quiet for
 * 250 ms and no fetch/XHR the action started is in flight (3 s at most);
 * then the ActionResult fields, with every hook's `after` applied.
 * `delayMs` is an extra wait before that (none by default). `wait: false`
 * skips the waiting (the caller already waited, or gave up). `info.kind`
 * tells the hooks what happened: "action" (default), "navigate" or "new_tab".
 */
export async function settle(session, tab, mark, { delayMs = 0, maxWaitMs = SETTLE_MAX_MS, wait = true, info = {}, signal } = {}) {
  if (wait) {
    const since = Date.now();
    if (!tab.dialog && delayMs > 0) await sleep(delayMs, { signal });
    const navigationStarted = tab.navStartSeq !== mark.navStart || tab.navSeq !== mark.navSeq;
    if (navigationStarted && !settled(tab)) await waitForLoad(tab, { timeoutMs: maxWaitMs, signal });
    await waitForQuiet(tab, mark, { since, signal });
  }
  throwIfAborted(signal);
  const result = await describe(session, tab, mark);
  const hookInfo = { kind: info.kind ?? "action", navigated: result.navigated };
  for (const hook of [...actionHooks]) {
    if (hook.after) await runHook(hook, "after", () => hook.after(session, tab, result, hookInfo));
  }
  return result;
}

// ---------------------------------------------------------------------------
// Dialogs

function onDialogOpening(tab, params) {
  const { type, message = "" } = params;
  if (type === "alert" || type === "beforeunload") {
    if (type === "alert") {
      tab.alerts.push(message);
      if (tab.alerts.length > MAX_ALERTS) tab.alerts.shift();
    }
    cdp.send(tab.tabId, "Page.handleJavaScriptDialog", { accept: true }).catch(() => {});
    return;
  }
  tab.dialog = { type, message, defaultPrompt: params.defaultPrompt ?? "", url: params.url ?? "" };
  notify(tab);
  changed();
}

/** Answer the held confirm/prompt. Returns the dialog that was answered. */
export async function answerDialog(tab, { accept, promptText }) {
  const dialog = tab.dialog;
  if (!dialog) throw fail("not_found", "No dialog is open on this tab.");
  const params = { accept: Boolean(accept) };
  if (dialog.type === "prompt" && promptText !== undefined && promptText !== null) params.promptText = String(promptText);
  await cdp.send(tab.tabId, "Page.handleJavaScriptDialog", params);
  if (tab.dialog === dialog) tab.dialog = null;
  notify(tab);
  changed();
  return publicDialog(dialog);
}

// ---------------------------------------------------------------------------
// Following the main frame

const isMainFrame = (tab, frameId) => !tab.mainFrameId || frameId === tab.mainFrameId;

function markLoaded(tab, loaderId) {
  if (loaderId) tab.loadedLoaders.add(loaderId);
  if (tab.loadedLoaders.size > MAX_REMEMBERED_LOADERS) tab.loadedLoaders.delete(tab.loadedLoaders.values().next().value);
  if (!loaderId || loaderId === tab.loaderId) tab.loading = false;
  notify(tab);
}

cdp.onEvent((tabId, method, params) => {
  const tab = tabs.get(tabId);
  if (!tab) return;
  switch (method) {
    case "Network.requestWillBeSent":
      if (params.type === "Document" && params.loaderId && isMainFrame(tab, params.frameId) && params.loaderId !== tab.pendingLoader && params.loaderId !== tab.loaderId) {
        tab.navStartSeq++;
        tab.pendingLoader = params.loaderId;
        notify(tab);
      }
      return;
    case "Network.responseReceived":
      if (params.type === "Document" && params.loaderId && isMainFrame(tab, params.frameId)) remember(tab.statusByLoader, params.loaderId, params.response?.status);
      return;
    case "Network.loadingFailed":
      if (params.type === "Document" && params.loaderId && params.loaderId === tab.pendingLoader) {
        remember(tab.failedLoaders, params.loaderId, params.errorText ?? "failed");
        tab.pendingLoader = null;
        notify(tab);
      }
      return;
    case "Page.frameNavigated": {
      const frame = params.frame ?? {};
      if (frame.parentId) return;
      tab.mainFrameId = frame.id;
      tab.loaderId = frame.loaderId;
      tab.url = frame.url;
      tab.navSeq++;
      if (tab.pendingLoader === frame.loaderId) tab.pendingLoader = null;
      if (params.type === "BackForwardCacheRestore") {
        tab.loading = false;
        tab.loadedLoaders.add(frame.loaderId);
      } else {
        tab.loading = true;
      }
      notify(tab);
      return;
    }
    case "Page.navigatedWithinDocument":
      if (params.frameId === tab.mainFrameId) {
        tab.url = params.url;
        tab.navSeq++;
        notify(tab);
      }
      return;
    case "Page.lifecycleEvent":
      if (params.name === "load" && params.frameId === tab.mainFrameId) markLoaded(tab, params.loaderId);
      return;
    case "Page.loadEventFired":
      markLoaded(tab, tab.loaderId);
      return;
    case "Page.frameStoppedLoading":
      if (params.frameId === tab.mainFrameId && !tab.pendingLoader) {
        tab.loading = false;
        notify(tab);
      }
      return;
    case "Page.javascriptDialogOpening":
      onDialogOpening(tab, params);
      return;
    case "Page.javascriptDialogClosed":
      if (tab.dialog) {
        tab.dialog = null;
        notify(tab);
        changed();
      }
      return;
  }
});

cdp.onDetach((tabId, reason) => {
  const tab = tabs.get(tabId);
  if (!tab) return;
  tab.attached = false;
  if (reason === "target_closed") {
    dropTab(tabId);
    return;
  }
  // The user cancelled debugging from Chrome's infobar: their stop button.
  if (reason === "canceled_by_user") stopSession(tab.sessionId);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (tabs.has(tabId)) dropTab(tabId);
});

/**
 * Tabs a session tab opens (target=_blank, window.open) join the session.
 * Chrome names the opener in `openerTabId` only when the opener is the
 * window's active tab; a tab opened from a background tab names the active
 * tab instead. So the opener's own Page.windowOpen event is matched with the
 * tab that appears, whichever of the two is seen first.
 */
const OPEN_MATCH_MS = 2000;
/** { openerTabId, url, at } from Page.windowOpen, not yet matched with a tab */
const pendingOpens = [];
/** { tab, at } created tabs no session tab is known to have opened yet */
const unclaimedTabs = [];

const sameUrl = (opened, created) => {
  const shown = created.pendingUrl || created.url || "";
  return !shown || shown === "about:blank" || !opened || shown === opened;
};

function adopt(opener, created) {
  const session = sessions.get(opener.sessionId);
  if (!session || session.stopped || tabs.has(created.id)) return;
  registerTab(session, created.id, { shared: false });
  session.newTabs.push(created.id);
  addToGroup(session, created);
  // Chrome shows a tab a page opens. When the opener was in the background,
  // the user was on another tab: give it back.
  const before = created.openerTabId;
  if (created.active && before !== undefined && before !== opener.tabId && !tabs.has(before)) {
    chrome.tabs.update(before, { active: true }).catch(() => {});
  }
}

cdp.on("Page.windowOpen", (tabId, params) => {
  const opener = tabs.get(tabId);
  if (!opener) return;
  const now = Date.now();
  // A tab the session opened itself was unclaimed for a moment too; it is registered by now.
  const index = unclaimedTabs.findIndex((entry) => now - entry.at < OPEN_MATCH_MS && !tabs.has(entry.tab.id) && sameUrl(params?.url, entry.tab));
  if (index !== -1) {
    const [entry] = unclaimedTabs.splice(index, 1);
    adopt(opener, entry.tab);
    return;
  }
  pendingOpens.push({ openerTabId: tabId, url: params?.url, at: now });
});

chrome.tabs.onCreated.addListener((created) => {
  if (tabs.has(created.id)) return;
  const direct = created.openerTabId === undefined ? undefined : tabs.get(created.openerTabId);
  if (direct) {
    adopt(direct, created);
    return;
  }
  const now = Date.now();
  while (pendingOpens.length && now - pendingOpens[0].at >= OPEN_MATCH_MS) pendingOpens.shift();
  while (unclaimedTabs.length && now - unclaimedTabs[0].at >= OPEN_MATCH_MS) unclaimedTabs.shift();
  const index = pendingOpens.findIndex((entry) => sameUrl(entry.url, created));
  if (index !== -1) {
    const [entry] = pendingOpens.splice(index, 1);
    const opener = tabs.get(entry.openerTabId);
    if (opener) adopt(opener, created);
    return;
  }
  unclaimedTabs.push({ tab: created, at: now });
});

chrome.tabs.onReplaced.addListener((addedTabId, removedTabId) => {
  const old = tabs.get(removedTabId);
  if (!old) return;
  const session = sessions.get(old.sessionId);
  const wasCurrent = session?.currentTabId === removedTabId;
  dropTab(removedTabId);
  if (!session) return;
  registerTab(session, addedTabId, { shared: old.shared });
  if (wasCurrent || session.currentTabId === null) session.currentTabId = addedTabId;
});
