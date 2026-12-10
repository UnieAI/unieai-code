// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * sidepanel.js — the side panel: start a task in a project folder, follow it
 * (the agent's text, the browser's own record of what it did, commands and
 * file changes), steer or stop it, answer what it asks, and see and run
 * every session that uses this browser.
 *
 * Everything goes through one port to the service worker (src/panel.js);
 * sidepanel/channel.js keeps it open across worker restarts and the page
 * fetches what it missed when it comes back. Views:
 *
 *   ready     a new conversation: recent sessions and the composer; a
 *             message being sent shows here until its session exists (the
 *             host may be starting UnieAI Code), and so does why it could
 *             not be sent
 *   thread    one session's conversation; a terminal's session is view-only
 *             (its cards are answered here, it can be stopped from using the
 *             browser, it is never typed into)
 *   sessions  what waits for an answer, the sessions using the browser,
 *             recent sessions, and the tab the user is on
 *   setup     the extension cannot reach its native host: what to do
 *
 * The host starts UnieAI Code's app server itself (app-server-start.mjs), so
 * a server that is not running is not shown: the panel tries quietly when it
 * opens and again on the first send, and only a send that fails says why,
 * once, under the message.
 *
 * Chrome's side panel already shows the extension's icon and name above the
 * page, so the page's own header carries only the view's title (a session or
 * "Sessions") and its buttons.
 *
 * Questions that decide what the agent may do (a site or a tab, a command, a
 * file change) are cards that take only a pointer click, and only once they
 * have been on screen for a moment; keys never answer them, as in the
 * extension's prompt window (permit.js). Questions the agent asks in a page
 * (sign in and continue, type an answer, point at something) are answered
 * here or in the page.
 *
 * Nothing from a page or from the model is inserted as markup: text goes in
 * with textContent, the agent's Markdown is built node by node
 * (sidepanel/markdown.js).
 */
import { $, applyI18n, el, siteExtras, t } from "./ui-common.js";
import { createChannel } from "./sidepanel/channel.js";
import { icon } from "./sidepanel/icons.js";
import { parseMarkdown, renderMarkdown } from "./sidepanel/markdown.js";
import { applyNotification, assignToTurns as assignWithoutTimes, groupRows, innerCommand, isSignInFailure, splitPointed, turnFromHistory, turnRows, toMs, userText } from "./sidepanel/transcript.js";
import { activityStep, browserCallStep, causeKey, commandStep, elapsed, fileStep, folderName, issueStep, relativeTime, shortUrl, spokenElement, threadName, tildePath, timeName } from "./sidepanel/words.js";

const ARM_DELAY_MS = 800;
const HISTORY_PAGE = 10;
const RECENT_ON_READY = 5;
const STICK_PX = 48;
const KEEP_GOING_KEY = "panelKeepGoingShown";
const FOLDER_KEY = "panelFolder";
const VIEW_KEY = "panelThread";
/** Where what the person points at before a conversation's first message waits (state.notes). */
const NEW_NOTES = "@new";
const NOTE_MS = 6000;

const channel = createChannel();
const call = channel.call;

const state = {
  host: null,
  server: null,
  /** The last failure of `connect` (the app server), `{ code, message }`; not shown on its own. */
  serverError: null,
  /** A first message on its way: `{ text, folder, phase: "starting" | "failed", error }` until its session exists. */
  pending: null,
  /** Whether the host can open the system's folder dialog. */
  folderDialog: false,
  view: "ready",
  /** Where Back from the sessions view goes. */
  back: "ready",
  threads: { list: [], loaded: false, loading: false, error: null, recentCwds: [] },
  /** threadId -> active turn id (null once it ended). */
  running: new Map(),
  browserSessions: [],
  /** key -> card; waiting and answered cards of this page's life. */
  cards: new Map(),
  /** threadId -> [{ sessionId, description, url, line }] picked in a page and not sent yet. */
  notes: new Map(),
  folder: null,
  /** The window this panel belongs to: "this page" is the tab in front of it. */
  windowId: null,
  activeTab: null,
  current: null,
  pointing: false,
  /** The browser session the host opened for pointing before the conversation's thread exists. */
  pointSession: null,
  reconnecting: false,
  /** Keys of the cards the sessions view has shown since it opened. */
  shownCards: new Set(),
};

// ---------------------------------------------------------------------------
// Small helpers

const debounce = (fn, ms) => {
  let timer = null;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
};

const UPDATE_COMMAND = "npm install -g @unieai/code";
/** The sign-in that fits this home: a Rabi account signs in with --rabi (the host says which, never anything secret). */
const signInCommand = () => (state.server?.account === "rabi" ? "unieai login --rabi" : "unieai login");
/**
 * Failures that make sending pointless until the user does something: said
 * on the ready view as soon as the panel knows, and Send is off meanwhile.
 * Others (a start that timed out, an engine that exited) are said only when a
 * send fails, since the next try may well work.
 */
const READY_BLOCKERS = new Set(["not_signed_in", "cli_not_found", "cli_too_old", "engine_not_uac"]);
const blocker = () => (!state.pending && READY_BLOCKERS.has(state.serverError?.code) ? state.serverError.code : null);
const errorText = (error) => String(error?.message ?? error ?? "");

/** Announce `text` politely, once (not every streamed word). */
let lastAnnounced = "";
function announce(text) {
  if (!text || text === lastAnnounced) return;
  lastAnnounced = text;
  $("#live").textContent = text;
  setTimeout(() => {
    if (lastAnnounced === text) lastAnnounced = "";
  }, 3000);
}

const threadById = (threadId) => state.threads.list.find((thread) => thread.id === threadId) ?? null;
const isRunning = (threadId) => Boolean(state.running.get(threadId));
const sessionsOfThread = (threadId) => state.browserSessions.filter((session) => session.thread && session.thread === threadId);

/** The thread a session serves, from the list or the conversation on screen. */
const threadOfSessionEntry = (session) => (session.thread ? threadById(session.thread) ?? (state.current?.threadId === session.thread ? state.current.thread : null) : null);

/**
 * A browser session's name: its conversation's (threadName, the same name
 * the tab group and the page's label carry); a terminal agent with no
 * conversation known goes by its folder, else by when it started.
 */
function sessionName(session) {
  const thread = threadOfSessionEntry(session);
  if (thread) return threadName(thread);
  return String(session.label ?? "").trim() || timeName(session.openedAt);
}

/**
 * The sessions "Using the browser" lists: those holding a tab, and those
 * paused (a paused one with no tab left still refuses its agent, so it stays
 * where it can be resumed).
 */
const listedSessions = () => state.browserSessions.filter((session) => session.tabIds.length > 0 || session.stopped);

/**
 * Whether a conversation's browser use has Pause: a terminal's only. A
 * side-panel conversation acts only after the person sends a message, and
 * Stop and Take this tab back cover it.
 */
const pausable = (session) => !(session.panel || threadOfSessionEntry(session)?.owned);

/** Tell the worker the conversations' names, so the tab groups and the page's label use the same ones. */
let namesKey = "";
function pushNames() {
  const names = {};
  for (const session of state.browserSessions) {
    const thread = threadOfSessionEntry(session);
    if (thread) names[session.thread] = threadName(thread);
  }
  const key = JSON.stringify(names);
  if (key === namesKey || key === "{}") return;
  namesKey = key;
  call("sessions.names", { names }).catch(() => {
    namesKey = "";
  });
}

/** Put a stored value; errors (no storage in tests) are ignored. */
const store = (area, values) => chrome.storage[area].set(values).catch(() => {});

// ---------------------------------------------------------------------------
// Focus kept across re-renders of lists

function focusKey() {
  const node = document.activeElement;
  if (!node || node === document.body) return null;
  if (node.id) return `#${CSS.escape(node.id)}`;
  if (node.dataset.focus) return `[data-focus="${CSS.escape(node.dataset.focus)}"]`;
  return null;
}

function restoreFocus(key) {
  if (!key || document.activeElement?.matches?.(key)) return;
  const node = document.querySelector(key);
  if (node && !node.closest(".hidden")) node.focus({ preventScroll: true });
}

// ---------------------------------------------------------------------------
// Header

function renderHeader() {
  const view = state.view;
  const current = state.current;
  const titled = view === "thread" && current;
  const back = view === "sessions" || (view === "thread" && current && !current.owned);
  $("#back").classList.toggle("hidden", !back);
  // Chrome's own title bar names the extension; the page names only what is open.
  const title = view === "sessions" ? t("panelSessions") : titled ? threadName(current.thread ?? threadById(current.threadId)) : "";
  $("#title").textContent = title;
  $("#title").title = title;
  const setup = view === "setup";
  const hostDown = setup && state.setupKind === "host";
  $("#open-sessions").classList.toggle("hidden", view === "sessions" || hostDown || (view === "thread" && current && !current.owned));
  $("#new").classList.toggle("hidden", hostDown || view === "ready");
  const waiting = [...state.cards.values()].filter((card) => !card.settled).length;
  $("#pending-count").textContent = waiting ? String(waiting) : "";
  $("#pending-count").classList.toggle("hidden", !waiting);
  $("#open-sessions").setAttribute("aria-label", waiting ? t("panelSessionsWaiting", waiting) : t("panelSessions"));
  document.title = titled ? `${title} · ${t("extensionName")}` : t("extensionName");
}

// ---------------------------------------------------------------------------
// Views

function setView(view) {
  if (view !== "sessions" || state.view !== "sessions") state.shownCards = new Set();
  if (state.view !== view && view === "sessions") state.back = state.view === "sessions" ? state.back : state.view;
  state.view = view;
  document.body.dataset.view = view;
  closeFolderMenu();
  render();
}

function render() {
  renderHeader();
  const view = state.view;
  $("#feed").classList.toggle("hidden", view !== "ready" && view !== "thread");
  $("#sessions").classList.toggle("hidden", view !== "sessions");
  $("#setup").classList.toggle("hidden", view !== "setup");
  $("#this-tab").classList.toggle("hidden", view !== "sessions");
  const readonly = view === "thread" && state.current && !state.current.owned;
  $("#composer-wrap").classList.toggle("hidden", !(view === "ready" || (view === "thread" && !readonly)));
  $("#readonly").classList.toggle("hidden", !readonly);
  if (view === "ready") renderReady();
  if (view === "thread") renderThread();
  if (view === "sessions") renderSessions();
  if (view === "setup") renderSetup();
  renderComposer();
  renderReadonly();
}

// --- ready ------------------------------------------------------------------

function sourceLabel(owned) {
  return el("span", { class: "src" }, [icon(owned ? "panel" : "terminal", 12), document.createTextNode(t(owned ? "panelSourcePanel" : "panelSourceTerminal"))]);
}

function subLine(parts) {
  const out = [];
  parts.filter(Boolean).forEach((part, index) => {
    if (index) out.push(el("span", { class: "sep", "aria-hidden": "true" }));
    out.push(typeof part === "string" ? el("span", { text: part }) : part);
  });
  return el("div", { class: "sub" }, out);
}

function spinner() {
  return el("span", { class: "spinner", "aria-hidden": "true" });
}

function threadRow(thread, { lead = true } = {}) {
  const running = isRunning(thread.id) || thread.status?.type === "active";
  const name = threadName(thread);
  const when = running ? t("panelRunning") : relativeTime(toMs(thread.updatedAt));
  return el(
    "button",
    { type: "button", class: "row row-button", "data-focus": `thread:${thread.id}`, "aria-label": t("panelOpenLabel", name), onclick: () => openThread(thread.id) },
    [
      lead ? el("span", { class: "lead-slot" }, [running ? spinner() : null]) : null,
      el("div", { class: "grow" }, [el("div", { class: "name ellipsis", text: name, title: name }), subLine([thread.cwd ? folderName(thread.cwd) : null, sourceLabel(thread.owned), when])]),
    ],
  );
}

function skeletonRows(count = 2) {
  return el(
    "div",
    { class: "list", "aria-busy": "true", "aria-label": t("panelLoading") },
    Array.from({ length: count }, () => el("div", { class: "row skeleton" }, [el("span", { class: "lead-slot" }), el("div", { class: "grow" }, [el("div", { class: "sk w60" }), el("div", { class: "sk w40" })])])),
  );
}

function listError(error, retry) {
  // A server that could not be started reads as its one-line reason, not the raw message.
  const known = SERVER_FAILURES.has(error?.code) ? failureFor("server", error.code, errorText(error)).title : null;
  return el("div", { class: "list-error" }, [el("p", { class: "error", text: known ?? t("panelListFailed", errorText(error)) }), el("button", { type: "button", text: t("panelRetry"), onclick: retry })]);
}

function renderReady() {
  const feed = $("#feed");
  const focus = focusKey();
  feed.classList.add("ready");
  if (state.pending) {
    feed.replaceChildren(pendingBlock(state.pending));
    restoreFocus(focus);
    return;
  }
  const recent = state.threads.list.slice(0, RECENT_ON_READY);
  const blocked = blocker();
  let block;
  if (blocked) {
    block = el("div", {}, [blockerBlock(blocked), state.threads.loaded && recent.length ? el("section", { class: "group" }, [el("h2", { id: "recent-heading", text: t("panelRecent") }), el("div", { class: "list", role: "list", "aria-labelledby": "recent-heading" }, recent.map((thread) => el("div", { role: "listitem" }, [threadRow(thread)])))]) : null]);
  } else if (!state.threads.loaded && state.threads.loading) {
    block = el("section", { class: "group" }, [el("h2", { text: t("panelRecent") }), skeletonRows(2)]);
  } else if (state.threads.loaded && recent.length) {
    block = el("section", { class: "group" }, [el("h2", { id: "recent-heading", text: t("panelRecent") }), el("div", { class: "list", role: "list", "aria-labelledby": "recent-heading" }, recent.map((thread) => el("div", { role: "listitem" }, [threadRow(thread)])))]);
  } else {
    // Nothing to list (or nothing reachable yet): one quiet line, the composer below says the rest.
    block = el("div", { class: "empty" }, [el("h2", { class: "lead", text: t("panelLead") })]);
  }
  feed.replaceChildren(block);
  restoreFocus(focus);
}

/**
 * What stops a send, on the ready view. Signed out: one line and the command;
 * the panel notices the sign-in by itself (recheckBlocker), so there is no
 * button. The others keep their Retry.
 */
function blockerBlock(code) {
  if (code === "not_signed_in") {
    return el("div", { class: "setup inline blocker", id: "blocker" }, [el("div", { class: "cardless", role: "status" }, [el("p", { class: "subtitle", id: "blocker-text", text: t("readySignIn") }), commandLine(signInCommand())])]);
  }
  return el("div", { class: "setup inline blocker", id: "blocker" }, [problemBlock(failureFor("server", code, state.serverError?.message), { big: false, role: "status" })]);
}

/** The first message while its session is being made, then either the session or why not. */
function pendingBlock(pending) {
  const parts = [userBlock({ text: pending.text })];
  if (pending.phase === "failed") {
    const failure = failureFor("server", pending.error?.code, pending.error?.message);
    parts.push(el("div", { class: "setup inline" }, [problemBlock(failure, { big: false })]));
  } else {
    const starting = state.server?.state !== "connected";
    parts.push(el("div", { class: "steps" }, [el("div", { class: "step running", role: "status" }, [spinner(), el("span", { class: "what", text: t(starting ? "stepStarting" : "stepWorking") })])]));
  }
  return el("section", { class: "turn pending" }, parts);
}

// --- setup (not connected) ----------------------------------------------------

/** What a failure means and the one thing that helps: `{ title, body, cause?, command?, action, reason? }`. */
function failureFor(kind, code, message) {
  const failure = baseFailure(kind, code, message);
  if (failure.reason === undefined) return failure;
  failure.cause = failure.cause === undefined ? causeKey(failure.reason) : failure.cause;
  // An install with files missing: reinstalling is the one thing that helps.
  if (failure.cause === "causeModule" && !failure.command) Object.assign(failure, { body: t("setupReinstallThenRetry"), command: UPDATE_COMMAND });
  return failure;
}

function baseFailure(kind, code, message) {
  const retryHost = { label: t("setupRetry"), run: () => reconnectHost() };
  // A message that could not be sent is sent again; otherwise the connection is tried again.
  const retryServer = { label: t("setupRetry"), run: () => (state.pending ? sendPending() : connectServer()) };
  const update = UPDATE_COMMAND;
  const reload = { label: t("setupReload"), run: () => chrome.runtime.reload() };
  const install = "unieai browser install";
  if (kind === "host") {
    switch (code) {
      case "host_missing":
        // Not installed and installed-but-never-started look the same from here: both commands, the install one as a footnote.
        return { title: t("setupHostMissingTitle"), body: t("setupHostMissingBody"), command: install, footnote: { lead: t("setupNotInstalledLead"), command: update }, action: retryHost, reason: message, cause: null };
      case "forbidden":
        return { title: t("setupForbiddenTitle"), body: t("setupRunThenReload"), command: install, action: reload, reason: message, cause: null };
      case "mismatch":
        return { title: t("setupMismatchTitle"), body: t("setupRunThenReloadHere"), command: install, action: reload, reason: message, cause: null };
      case "host_too_old":
        // The host runs from the installed package, so updating it is what helps; registering the same old copy again would not.
        return { title: t("setupHostOldTitle"), body: t("setupUpdateThenRetry"), command: update, action: retryHost };
      default:
        return { title: t("setupDisconnectedTitle"), body: t("setupPressRetry"), action: retryHost, reason: message };
    }
  }
  switch (code) {
    case "cli_not_found":
      return { title: t("setupCliMissingTitle"), body: t("setupInstallThenRetry"), command: update, action: retryServer };
    case "cli_too_old":
      return { title: t("setupCliOldTitle"), body: t("setupUpdateThenRetry"), command: update, action: retryServer };
    case "server_not_running":
      return { title: t("setupServerOffTitle"), body: t("setupPressRetry"), action: retryServer };
    case "engine_not_uac":
      return { title: t("setupEngineTitle"), body: t("setupEngineBody"), command: "/engine", action: retryServer };
    case "server_start_timeout":
      // The title says it all; a CLI that hangs prints nothing worth showing.
      return { title: t("setupStartTimeoutTitle"), body: t("setupPressRetry"), action: retryServer };
    case "server_start_failed":
      return { title: t("setupStartFailedTitle"), body: t("setupPressRetry"), action: retryServer, reason: message };
    case "server_unauthorized":
      return { title: t("setupUnauthorizedTitle"), body: t("setupRestartThenRetry"), action: retryServer };
    case "not_signed_in":
      return { title: t("setupSignInTitle"), body: t("setupSignInBody"), command: signInCommand(), action: retryServer };
    case "sign_in_expired":
      return { title: t("setupSignInExpiredTitle"), body: t("setupSignInAgainBody"), command: signInCommand(), action: retryServer };
    case "extension_too_old":
      return { title: t("setupExtensionOldTitle"), body: t("setupExtensionOldBody"), action: reload };
    case "timeout":
      return { title: t("setupTimeoutTitle"), body: t("setupPressRetry"), action: retryServer };
    case "host_too_old":
      return baseFailure("host", "host_too_old", message);
    default:
      return { title: t("setupDisconnectedTitle"), body: t("setupPressRetry"), action: retryServer, reason: message };
  }
}

/** A command to run, with a button that copies it; `lead`: a quiet footnote line, the command after a few words. */
function commandLine(command, { lead = null } = {}) {
  const copy = el("button", {
    type: "button",
    class: "icon",
    "aria-label": t("setupCopy"),
    title: t("setupCopy"),
    onclick: async (event) => {
      const button = event.currentTarget;
      try {
        await navigator.clipboard.writeText(command);
        button.title = t("setupCopied");
        button.setAttribute("aria-label", t("setupCopied"));
        button.replaceChildren(icon("check", 14));
        setTimeout(() => {
          button.replaceChildren(icon("copy", 14));
          button.title = t("setupCopy");
          button.setAttribute("aria-label", t("setupCopy"));
        }, 1500);
      } catch {}
    },
  }, [icon("copy", 14)]);
  return el("div", { class: `cmdline${lead ? " quiet" : ""}` }, [lead ? el("span", { class: "lead", text: lead }) : null, el("code", { text: command }), copy]);
}

function problemBlock(failure, { big = true, role = null } = {}) {
  let busy = false;
  const action = el("button", {
    type: "button",
    id: "setup-action",
    class: `primary${big ? " big" : ""}`,
    text: failure.action.label,
    onclick: async (event) => {
      if (busy) return;
      busy = true;
      event.currentTarget.disabled = true;
      try {
        await failure.action.run();
      } finally {
        busy = false;
        if (event.target.isConnected) event.target.disabled = false;
      }
    },
  });
  return el("div", { class: "cardless", role: role ?? (big ? "group" : "alert"), "aria-labelledby": "setup-title" }, [
    el("h2", { id: "setup-title", text: failure.title }),
    el("p", { class: "subtitle", text: failure.cause ? sentences(t(failure.cause), failure.body) : failure.body }),
    failure.command ? commandLine(failure.command) : null,
    failure.footnote ? commandLine(failure.footnote.command, { lead: failure.footnote.lead }) : null,
    action,
    failure.reason ? rawDetails(failure.reason) : null,
  ]);
}

/** Two sentences in the UI language: Chinese runs them together, others put a space between. */
const sentences = (first, second) => (/^zh/i.test(chrome.i18n.getUILanguage()) ? `${first}${second}` : `${first} ${second}`);

/** The raw message, collapsed: for someone who wants the exact words (selectable, wraps). */
function rawDetails(text) {
  return el("details", { class: "raw" }, [el("summary", {}, [el("span", { text: t("setupDetails") }), icon("down", 12, "chev")]), el("pre", { text })]);
}

function renderSetup() {
  const box = $("#setup");
  if (state.setupKind === "connecting") {
    // Usually over in a moment: the line fades in only if it is not (sidepanel.css).
    box.replaceChildren(el("div", { class: "cardless", role: "status" }, [el("p", { class: "subtitle connecting" }, [spinner(), document.createTextNode(t("setupConnecting"))])]));
    return;
  }
  const host = state.host ?? {};
  const code = state.setupCode ?? host.state;
  box.replaceChildren(problemBlock(failureFor("host", code, host.error)));
}

// --- sessions -----------------------------------------------------------------

/** Pause or Resume for a terminal conversation's browser use; the same words in the list, the tab area and the conversation. */
function pauseButton(session, name, { id = null, focus = null } = {}) {
  const action = session.stopped ? ["resume", "panelResume", "panelResumeLabel"] : ["stop", "panelStop", "panelStopLabel"];
  return el("button", {
    type: "button",
    ...(id ? { id } : {}),
    "data-focus": focus ?? `${action[0]}:${session.id}`,
    "data-action": action[0],
    text: t(action[1]),
    "aria-label": t(action[2], name),
    onclick: (event) => runButton(event.currentTarget, () => call(session.stopped ? "browser.resume" : "browser.stop", { sessionId: session.id })),
  });
}

function browserRow(session) {
  const name = sessionName(session);
  const thread = threadOfSessionEntry(session);
  const running = !session.stopped && (session.thread ? isRunning(session.thread) || thread?.status?.type === "active" : true);
  const count = session.tabIds.length;
  // The state goes last and never shrinks: a narrow panel cuts the folder first.
  const status = el("span", { class: "state", text: session.stopped ? t("panelStopped") : count === 1 ? t("panelTabOne") : t("panelTabMany", count) });
  // A terminal agent known only by its folder is already named by it.
  const folder = thread?.cwd ? folderName(thread.cwd) : null;
  const open = thread
    ? el("button", { type: "button", class: "row-open", "data-focus": `open:${session.id}`, "aria-label": t("panelOpenLabel", name), onclick: () => openThread(thread.id) }, [el("div", { class: "name ellipsis", text: name, title: name })])
    : el("div", { class: "name ellipsis", text: name, title: name });
  return el("div", { class: `row${session.stopped ? " paused" : ""}`, role: "listitem", "data-session": session.id }, [
    el("span", { class: "lead-slot" }, [running ? spinner() : null]),
    el("div", { class: "grow" }, [open, subLine([folder ? el("span", { class: "folder", text: folder, title: folder }) : null, sourceLabel(thread ? thread.owned : session.name === "unieai-panel"), status])]),
    // Resume stays wherever a session is paused, so nothing is ever left refused with no way back.
    pausable(session) || session.stopped ? pauseButton(session, name) : null,
  ]);
}

/** The sessions view's card elements, kept across redraws so a card keeps its armed state. */
const sessionCardNodes = new Map();

function renderSessions() {
  const box = $("#sessions");
  const focus = focusKey();
  // Cards answered while this view is up stay in place with their outcome until the view is left.
  const waiting = [...state.cards.values()].filter((card) => !card.settled || state.shownCards.has(card.key)).sort((a, b) => a.at - b.at);
  for (const card of waiting) state.shownCards.add(card.key);
  const groups = [];
  if (waiting.length) {
    groups.push(el("section", { class: "group" }, [el("h2", { text: t("sessionsWaiting") }), el("div", { class: "cards" }, waiting.map((card) => {
      const node = cardBlock(card, sessionCardNodes.get(card.key), { outside: true });
      sessionCardNodes.set(card.key, node);
      return node;
    }))]));
  }
  const browser = listedSessions();
  groups.push(
    el("section", { class: "group" }, [
      el("h2", { id: "browser-heading", text: t("sessionsBrowser") }),
      browser.length ? el("div", { class: "list", role: "list", "aria-labelledby": "browser-heading", ...(browser.some(pausable) ? { "aria-describedby": "browser-hint" } : {}) }, browser.map(browserRow)) : el("p", { class: "empty-line", text: t("sessionsNoBrowser") }),
      // What Pause does, once under the list, when a terminal's conversation is there to pause: it is not the composer's Stop, and the conversation stays.
      browser.some(pausable) ? el("p", { class: "group-hint", id: "browser-hint", text: t("panelStopHint") }) : null,
    ]),
  );
  let recent;
  if (!state.threads.loaded && state.threads.loading) recent = skeletonRows(3);
  else if (state.threads.error) recent = listError(state.threads.error, () => loadThreads());
  else if (!state.threads.list.length) recent = el("p", { class: "empty-line", text: t("sessionsNoRecent") });
  else recent = el("div", { class: "list", role: "list", "aria-labelledby": "recent-heading-s" }, state.threads.list.map((thread) => el("div", { role: "listitem" }, [threadRow(thread, { lead: false })])));
  groups.push(el("section", { class: "group" }, [el("h2", { id: "recent-heading-s", text: t("panelRecent") }), recent]));
  box.replaceChildren(...groups);
  renderThisTab();
  restoreFocus(focus);
}

/**
 * Who may be given the tab in front of the panel: the conversation the person
 * came from (a side-panel one gets a browser session if it has none), then the
 * others using the browser that are not paused.
 */
function giveCandidates() {
  const out = [];
  const current = state.back === "thread" && state.current?.owned ? state.current : null;
  if (current) {
    out.push({ value: `thread:${current.threadId}`, threadId: current.threadId, name: threadName(current.thread ?? threadById(current.threadId)) });
  }
  for (const session of listedSessions()) {
    if (session.stopped || (current && session.thread === current.threadId)) continue;
    out.push({ value: `session:${session.id}`, sessionId: session.id, name: sessionName(session) });
  }
  return out;
}

/**
 * The tab in front of the panel, in one sentence and the one or two things
 * that make sense for it: whose it is (Take this tab back; Resume when that
 * terminal conversation is paused), or that nobody has it (Give to …, a menu only when
 * there is more than one to choose from). Drawn from the same sessions as the
 * list above it, so the two always agree.
 */
let pickerKey = "";
function renderThisTab() {
  const section = $("#this-tab");
  const tab = state.activeTab;
  if (!tab || (tab.blocked && !tab.sessionId)) {
    section.classList.add("hidden");
    return;
  }
  section.classList.toggle("hidden", state.view !== "sessions");
  $("#tab-title").textContent = tab.title || tab.url;
  $("#tab-title").title = tab.title || tab.url;
  $("#tab-host").textContent = tab.host || shortUrl(tab.url);
  const owner = state.browserSessions.find((session) => session.id === tab.sessionId) ?? null;
  const candidates = !owner && !tab.blocked && !tab.pointing ? giveCandidates() : [];
  state.giveCandidates = candidates;
  let note;
  if (tab.pointing) note = t("thisTabPointing");
  else if (owner) note = t(owner.stopped ? "thisTabPaused" : "thisTabHeld", sessionName(owner));
  else if (tab.blocked) note = t("thisTabBlocked");
  else note = t("thisTabNobody");
  $("#tab-note").textContent = note;
  $("#tab-note").classList.toggle("hidden", !note);
  const resume = $("#tab-resume");
  const paused = Boolean(owner?.stopped) && !tab.pointing;
  resume.classList.toggle("hidden", !paused);
  if (paused) {
    resume.dataset.session = owner.id;
    resume.setAttribute("aria-label", t("panelResumeLabel", sessionName(owner)));
  }
  $("#take-back").classList.toggle("hidden", !owner || tab.pointing);
  const picker = $("#hand-session");
  const give = $("#hand-over");
  picker.classList.toggle("hidden", candidates.length < 2);
  give.classList.toggle("hidden", !candidates.length);
  if (candidates.length === 1) {
    give.textContent = t("thisTabGiveOne", candidates[0].name);
    give.title = candidates[0].name;
  } else {
    give.textContent = t("thisTabHandOver");
    give.removeAttribute("title");
  }
  const key = JSON.stringify(candidates.map((entry) => [entry.value, entry.name]));
  // Rebuilding the options closes an open <select>: only when they changed.
  if (key !== pickerKey) {
    pickerKey = key;
    const chosen = picker.value;
    picker.replaceChildren(...candidates.map((entry) => el("option", { value: entry.value, text: entry.name })));
    if (candidates.some((entry) => entry.value === chosen)) picker.value = chosen;
  }
  $("#hand").classList.toggle("hidden", !candidates.length && !owner);
  $("#tab-error").classList.add("hidden");
}

const refreshActiveTab = debounce(async () => {
  try {
    state.activeTab = await call("tab.active", state.windowId != null ? { windowId: state.windowId } : {});
  } catch {
    state.activeTab = null;
  }
  if (state.view === "sessions") renderThisTab();
  else if (state.view === "ready" || state.view === "thread") renderComposer();
}, 120);

// --- thread -------------------------------------------------------------------

/** One session's conversation, as shown. */
function newCurrent(threadId, { owned = true, thread = null } = {}) {
  return { threadId, owned, thread, turns: [], cursor: null, more: false, loadingOlder: false, loaded: false, error: null, entries: new Map(), expanded: new Set(), keepGoingTurn: null, pending: null };
}

async function openThread(threadId) {
  if (state.current?.threadId === threadId && state.view === "thread") return;
  const previous = state.current;
  const summary = threadById(threadId);
  state.current = newCurrent(threadId, { owned: summary?.owned ?? true, thread: summary });
  store("session", { [VIEW_KEY]: threadId });
  resetFeed();
  setView("thread");
  if (previous && previous.threadId !== threadId && !isRunning(previous.threadId)) call("thread.unwatch", { threadId: previous.threadId }).catch(() => {});
  await loadThread(state.current);
}

async function loadThread(current, { refresh = false } = {}) {
  try {
    const watched = await call("thread.watch", { threadId: current.threadId });
    if (state.current !== current) return;
    current.owned = Boolean(watched.owned);
    current.thread = watched.thread ?? current.thread;
    current.browserTools = watched.browserTools ?? current.browserTools ?? null;
    if (watched.activeTurnId) state.running.set(current.threadId, watched.activeTurnId);
    const [page, entries] = await Promise.all([call("history.page", { threadId: current.threadId, limit: refresh ? 5 : HISTORY_PAGE }), call("activity", { threadId: current.threadId }).catch(() => [])]);
    if (state.current !== current) return;
    const turns = page.data.map(turnFromHistory).reverse();
    for (const entry of entries) current.entries.set(entry.seq, entry);
    if (refresh) {
      // Back after a restart: what the server has now replaces the turns it returned; older ones stay as shown.
      for (const turn of turns) {
        const index = current.turns.findIndex((existing) => existing.id === turn.id);
        if (index >= 0) current.turns[index] = { ...turn, startedAt: turn.startedAt ?? current.turns[index].startedAt };
        else current.turns.push(turn);
        markDirty(turn.id);
      }
      current.turns = current.turns.filter((turn) => !turn.local);
    } else {
      current.turns = turns;
      current.cursor = page.nextCursor;
      current.more = Boolean(page.nextCursor);
    }
    const last = current.turns.at(-1);
    if (!current.owned && last?.status === "inProgress") state.running.set(current.threadId, last.id);
    if (!refresh && !last?.status?.startsWith?.("inProgress") && current.owned && !watched.activeTurnId) state.running.delete(current.threadId);
    current.loaded = true;
    current.error = null;
  } catch (error) {
    if (state.current !== current) return;
    current.error = error;
  }
  if (state.current === current && state.view === "thread") {
    if (refresh) flush();
    else render();
    if (!refresh) scrollToBottom();
  }
}

async function loadOlder() {
  const current = state.current;
  if (!current?.more || current.loadingOlder) return;
  current.loadingOlder = true;
  renderOlderButton();
  const feed = $("#feed");
  const before = feed.scrollHeight - feed.scrollTop;
  try {
    const page = await call("history.page", { threadId: current.threadId, cursor: current.cursor, limit: HISTORY_PAGE });
    if (state.current !== current) return;
    const older = page.data.map(turnFromHistory).reverse().filter((turn) => !current.turns.some((existing) => existing.id === turn.id));
    current.turns = [...older, ...current.turns];
    current.cursor = page.nextCursor;
    current.more = Boolean(page.nextCursor);
    for (const turn of older) markDirty(turn.id);
  } catch (error) {
    current.error = error;
  } finally {
    current.loadingOlder = false;
  }
  flush();
  // Keep what the user was looking at in place.
  feed.scrollTop = feed.scrollHeight - before;
}

// --- transcript rendering ----------------------------------------------------

const dirty = new Set();
let frame = 0;
let stick = true;

function markDirty(turnId) {
  if (turnId) dirty.add(turnId);
  if (!frame) frame = requestAnimationFrame(flush);
}

function resetFeed() {
  const feed = $("#feed");
  feed.replaceChildren();
  feed._turns = new Map();
  feed.classList.remove("ready");
  dirty.clear();
  stick = true;
}

function renderThread() {
  const current = state.current;
  const feed = $("#feed");
  feed.classList.remove("ready");
  if (!feed._turns) feed._turns = new Map();
  if (!current.loaded && !current.error) {
    feed.replaceChildren(el("div", { class: "loading-line", role: "status" }, [spinner(), document.createTextNode(t("panelLoading"))]));
    feed._turns = new Map();
    return;
  }
  if (current.error?.code === "watch_unsupported") {
    // The server would let watching take the terminal's place as the session's driver, so the relay does not watch.
    // The update that adds it may not be out yet, so the command is offered quietly, not as the fix.
    feed.replaceChildren(el("div", { class: "setup inline watch-notice" }, [el("div", { class: "cardless", role: "status" }, [el("p", { class: "subtitle", text: t("watchNeedsUpdate") }), commandLine(UPDATE_COMMAND, { lead: t("watchUpdateLater") })])]));
    feed._turns = new Map();
    return;
  }
  if (current.error && !current.turns.length) {
    feed.replaceChildren(listError(current.error, () => loadThread(current)));
    feed._turns = new Map();
    return;
  }
  feed.querySelector(".loading-line")?.remove();
  feed.querySelector(".list-error")?.remove();
  for (const turn of current.turns) dirty.add(turn.id);
  flush();
}

function renderOlderButton() {
  const feed = $("#feed");
  const current = state.current;
  let button = feed.querySelector("#older");
  if (!current?.more) {
    button?.remove();
    return;
  }
  if (!button) {
    button = el("button", { type: "button", id: "older", class: "ghost older", onclick: () => loadOlder() });
    feed.prepend(button);
    olderObserver.observe(button);
  }
  button.textContent = current.loadingOlder ? t("panelLoading") : t("panelLoadOlder");
  button.disabled = current.loadingOlder;
}

const olderObserver = new IntersectionObserver((entries) => {
  if (entries.some((entry) => entry.isIntersecting) && state.current?.loaded && !stick) loadOlder();
});

/** Activity entries and cards of the current thread, split among its turns. */
function placeForTurns(current) {
  const turns = current.turns;
  const perTurn = new Map(turns.map((turn) => [turn.id, { entries: [], cards: [] }]));
  if (!turns.length) return perTurn;
  const starts = turns.map((turn) => turn.startedAt);
  const timed = starts.every((value) => value != null);
  const ownerOf = (at) => {
    if (!timed) return turns.at(-1).id;
    let owner = null;
    for (const turn of turns) if (turn.startedAt <= at) owner = turn.id;
    return owner;
  };
  const entries = [...current.entries.values()];
  if (timed) {
    for (const entry of entries) {
      const owner = ownerOf(entry.at);
      if (owner) perTurn.get(owner).entries.push(entry);
    }
  } else {
    // History without times: the transcript module spreads them by browser calls.
    const split = assignWithoutTimes(turns, entries);
    for (const [turnId, list] of split) perTurn.get(turnId).entries.push(...list);
  }
  for (const card of state.cards.values()) {
    if (card.threadId !== current.threadId) continue;
    const owner = ownerOf(card.at) ?? turns.at(-1).id;
    perTurn.get(owner).cards.push(card);
  }
  return perTurn;
}


function flush() {
  frame = 0;
  const current = state.current;
  if (state.view !== "thread" || !current?.loaded) {
    dirty.clear();
    return;
  }
  const feed = $("#feed");
  const nearBottom = stick;
  renderOlderButton();
  const placed = placeForTurns(current);
  const sections = feed._turns;
  // What only the newest turn shows (the sign-in card) moves when a turn is added: the one before it is drawn again.
  const newest = current.turns.at(-1)?.id ?? null;
  if (feed._newest && feed._newest !== newest && sections.has(feed._newest)) dirty.add(feed._newest);
  feed._newest = newest;
  // Turns in order; a section is only rebuilt when its turn is dirty.
  let anchor = feed.querySelector("#older");
  for (const turn of current.turns) {
    let section = sections.get(turn.id);
    if (!section) {
      section = el("section", { class: "turn", "data-turn": turn.id });
      section._nodes = new Map();
      sections.set(turn.id, section);
      dirty.add(turn.id);
    }
    const expectedPrev = anchor;
    if (section.previousElementSibling !== expectedPrev || section.parentNode !== feed) {
      if (expectedPrev) expectedPrev.after(section);
      else feed.prepend(section);
    }
    anchor = section;
    if (dirty.has(turn.id)) {
      // One turn that cannot be drawn must not stop the others from updating.
      try {
        renderTurn(section, turn, placed.get(turn.id) ?? { entries: [], cards: [] });
      } catch (error) {
        console.error("turn not drawn", turn.id, error);
      }
    }
  }
  for (const [id, section] of sections) {
    if (!current.turns.some((turn) => turn.id === id)) {
      section.remove();
      sections.delete(id);
    }
  }
  dirty.clear();
  renderHeader();
  renderComposer();
  if (nearBottom) scrollToBottom();
}

function scrollToBottom() {
  const feed = $("#feed");
  feed.scrollTop = feed.scrollHeight;
  stick = true;
}

/**
 * An answered card whose step already says the decision: an allowed or
 * refused command or change (its step carries the badge), or a tab handed
 * over that the agent then took ("Took over your tab"). No line of
 * its own then; the step says it.
 */
function foldedInto(turn, entries, card) {
  if (!card.settled) return false;
  if (card.kind === "approval") return Boolean(card.outcome?.decision && card.data.itemId && turn.items.some((item) => item.id === card.data.itemId));
  if (card.kind === "permit" && card.data.kind === "tab" && card.outcome?.ok) return entries.some((entry) => entry.kind === "tab" && entry.args?.action === "useActive" && entry.status === "ok" && (entry.tabId == null || card.data.tab?.tabId == null || entry.tabId === card.data.tab.tabId));
  return false;
}

function renderTurn(section, turn, { entries, cards }) {
  const current = state.current;
  const rows = turnRows(turn, entries, { cards: cards.filter((card) => !foldedInto(turn, entries, card)) });
  const blocks = groupRows(rows);
  // The one-time line under the first task started here.
  if (current.keepGoingTurn === turn.id) {
    const index = blocks.findIndex((block) => block.kind === "user");
    blocks.splice(index + 1, 0, { kind: "meta", key: "keep-going", text: t("panelKeepGoing") });
  }
  if (turn.status !== "inProgress" && turn.stoppedByUser) blocks.push({ kind: "meta", key: "stopped", text: t("turnStopped") });
  if (turn.error && isSignInFailure({ message: turn.error, codexErrorInfo: turn.errorInfo }) && state.server?.account !== "api") {
    // The gateway refused the sign-in: signing in again is the fix. The card only under the newest turn; older ones say it in a line.
    if (current.turns.at(-1) === turn) blocks.push({ kind: "signin", key: "signin", turn });
    else blocks.push({ kind: "turn-error", key: "error", text: t("setupSignInExpiredTitle") });
  } else if (turn.error) blocks.push({ kind: "turn-error", key: "error", text: t("turnFailed", turn.error) });
  reconcile(section, blocks, renderBlock);
}

/** Make `container`'s children the elements for `blocks`, reusing those whose key and content did not change. */
function reconcile(container, blocks, build) {
  const nodes = container._nodes ?? (container._nodes = new Map());
  const seen = new Set();
  let previous = null;
  for (const block of blocks) {
    seen.add(block.key);
    const old = nodes.get(block.key);
    const node = build(block, old);
    if (old && old !== node) old.remove();
    nodes.set(block.key, node);
    const expected = previous ? previous.nextSibling : container.firstChild;
    if (expected !== node) {
      if (previous) previous.after(node);
      else container.prepend(node);
    }
    previous = node;
  }
  for (const [key, node] of nodes) {
    if (!seen.has(key)) {
      node.remove();
      nodes.delete(key);
    }
  }
}

function renderBlock(block, node) {
  switch (block.kind) {
    case "user":
      return userBlock(block, node);
    case "agent":
      return agentBlock(block, node);
    case "steps": {
      if (!node) node = el("div", { class: "steps" });
      reconcile(node, block.rows.flatMap(stepRowsFor), renderStepRow);
      return node;
    }
    case "card":
      return cardBlock(block.card, node);
    case "meta": {
      const sig = block.text;
      if (node?._sig === sig) return node;
      const fresh = el("p", { class: "meta-line", text: block.text });
      fresh._sig = sig;
      return fresh;
    }
    case "signin": {
      const sig = `${block.turn.id}:${signInCommand()}`;
      if (node?._sig === sig) return node;
      const failure = { ...failureFor("server", "sign_in_expired"), action: { label: t("setupRetry"), run: () => retryTurn(block.turn) } };
      const fresh = el("div", { class: "setup inline signin" }, [problemBlock(failure, { big: false })]);
      fresh._sig = sig;
      return fresh;
    }
    case "turn-error": {
      if (node?._sig === block.text) return node;
      const fresh = el("p", { class: "turn-error error", text: block.text });
      fresh._sig = block.text;
      return fresh;
    }
    default:
      return node ?? el("div");
  }
}

function userBlock(block, node) {
  const sig = `${block.text}`;
  if (node?._sig === sig) return node;
  const { refs, text } = splitPointed(block.text);
  const fresh = el("div", { class: "you" }, [refs.length ? el("div", { class: "refs" }, pointedRows(refs)) : null, el("div", { class: "you-text", text })]);
  fresh._sig = sig;
  return fresh;
}

/**
 * What the person pointed at, one row each: the thing in words, their note
 * under it, and the page's title when the picks come from more than one tab.
 */
function pointedRows(refs) {
  const tabs = new Set(refs.map((ref) => ref.tabId ?? ref.page ?? null));
  const showPage = tabs.size > 1;
  return refs.map((ref) => {
    const what = spokenElement(ref.description);
    const page = showPage && ref.page ? ref.page : "";
    return el("div", { class: "ref" }, [
      icon("point", 12),
      el("div", { class: "grow" }, [
        el("div", { class: "ref-what ellipsis", title: page ? `${what} · ${page}` : what }, [document.createTextNode(what), page ? el("span", { class: "ref-page", text: ` · ${page}` }) : null]),
        ref.said ? el("div", { class: "ref-said", text: ref.said }) : null,
      ]),
    ]);
  });
}

function agentBlock(block, node) {
  const text = block.item.text ?? "";
  const sig = `${text.length}:${text.slice(-64)}`;
  if (node?._sig === sig) return node;
  if (!node) node = el("div", { class: "agent md" });
  node.replaceChildren(renderMarkdown(parseMarkdown(text)));
  node._sig = sig;
  return node;
}

/**
 * How the approval of a command or file change stands: "waiting" while its
 * card waits, "declined" once the user said no, else null. The server names
 * the item an approval is for (`itemId`).
 */
function approvalOf(item) {
  for (const card of state.cards.values()) {
    if (card.kind !== "approval" || !item?.id || card.data.itemId !== item.id) continue;
    if (!card.settled) return "waiting";
    const decision = card.outcome?.decision;
    if (decision === "decline" || decision === "cancel") return "declined";
    return decision === "accept" ? "allowed" : decision === "acceptForSession" ? "allowedSession" : null;
  }
  return null;
}

/** A step row, and its output box under it when expanded. */
function stepRowsFor(row) {
  let step;
  if (row.kind === "activity") step = activityStep(row.entry);
  else if (row.kind === "issue") step = issueStep(row.entry, row.count);
  else if (row.kind === "command") step = commandStep(row.item, { approval: approvalOf(row.item) });
  else if (row.kind === "file") step = fileStep(row.item, row.change, { approval: approvalOf(row.item) });
  else if (row.kind === "browser") step = browserCallStep(row.item);
  else if (row.kind === "working") step = { icon: null, verb: t("stepWorking"), target: "", running: true, since: row.since };
  else if (row.kind === "card") step = settledStep(row.card);
  else return [];
  const expandable = Boolean(step.details && (step.details.text || step.details.lines?.length || step.details.diff));
  const open = expandable && state.current.expanded.has(row.key);
  const out = [{ key: row.key, step, expandable, open }];
  if (open) out.push({ key: `${row.key}:out`, output: step.details, failed: step.failed });
  return out;
}

function renderStepRow(row, node) {
  if (row.output) {
    const sig = JSON.stringify(row.output);
    if (node?._sig === sig) return node;
    const box = el("div", { class: "output", id: `out-${cssId(row.key)}` });
    if (row.output.card) box.classList.add("answered");
    if (row.output.lines) box.append(...row.output.lines.map((line, index) => el("div", { class: row.output.card && index === 0 ? "q" : null, text: line })));
    else if (row.output.diff) box.append(...diffLines(row.output.diff));
    else box.textContent = row.output.text;
    box._sig = sig;
    return box;
  }
  const { step } = row;
  const sig = JSON.stringify([step.icon, step.verb, step.target, step.mono, step.running, step.waiting, step.failed, step.badge, step.delta, row.expandable, row.open, step.running ? step.since : 0]);
  if (node?._sig === sig) return node;
  const lead = step.running ? spinner() : icon(step.icon ?? "globe", 14);
  const what = el("span", { class: "what" }, [document.createTextNode(step.verb), step.target ? el("span", { class: `t${step.mono ? " mono" : ""}`, text: `${/^「/.test(step.target) ? "" : " "}${step.target}` }) : null]);
  what.title = `${step.verb}${step.target ? ` ${step.target}` : ""}`;
  const parts = [lead, what];
  if (step.badge) parts.push(el("span", { class: `badge${step.badge.bad ? " bad" : ""}`, text: step.badge.text }));
  if (step.delta) parts.push(el("span", { class: "delta", "aria-label": `+${step.delta.added} −${step.delta.removed}` }, [el("span", { class: "add", text: `+${step.delta.added}` }), document.createTextNode(" "), el("span", { class: "del", text: `−${step.delta.removed}` })]));
  if (step.running && step.since) parts.push(el("span", { class: "time", "data-since": String(step.since), text: elapsed(Date.now() - step.since) }));
  let fresh;
  if (row.expandable) {
    parts.push(icon("right", 12, `chev${row.open ? " open" : ""}`));
    fresh = el("button", {
      type: "button",
      class: `step expandable${step.running ? " running" : ""}${step.waiting ? " waiting" : ""}${step.failed ? " failed" : ""}${step.answered ? " settled" : ""}`,
      "data-card": step.answered ? row.key : null,
      "aria-expanded": row.open ? "true" : "false",
      "aria-controls": row.open ? `out-${cssId(row.key)}` : null,
      "data-focus": `step:${row.key}`,
      title: t("stepDetails"),
      onclick: () => {
        const expanded = state.current.expanded;
        if (expanded.has(row.key)) expanded.delete(row.key);
        else expanded.add(row.key);
        const turnId = fresh.closest(".turn")?.dataset.turn;
        markDirty(turnId);
      },
    }, parts);
  } else {
    fresh = el("div", { class: `step${step.running ? " running" : ""}${step.waiting ? " waiting" : ""}${step.failed ? " failed" : ""}${step.answered ? " settled" : ""}`, "data-card": step.answered ? row.key : null }, parts);
  }
  fresh._sig = sig;
  if (node && document.activeElement === node) queueMicrotask(() => fresh.focus({ preventScroll: true }));
  return fresh;
}

const cssId = (key) => key.replace(/[^\w-]/g, "_");

function diffLines(diff) {
  return String(diff)
    .split("\n")
    .filter((line) => !line.startsWith("+++") && !line.startsWith("---"))
    .slice(0, 400)
    .map((line) => el("div", { class: line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : line.startsWith("@@") ? "dim" : null, text: line || " " }));
}

// Elapsed time of running steps, once a second.
setInterval(() => {
  const now = Date.now();
  for (const node of document.querySelectorAll("[data-since]")) node.textContent = elapsed(now - Number(node.dataset.since));
}, 1000);

// ---------------------------------------------------------------------------
// Cards

/**
 * A card for a site or tab request (`permit`), an app-server approval or
 * question (`approval`) or a question in a page (`ask`).
 */
function addCard(kind, id, data, threadId) {
  const key = `${kind}:${id}`;
  const existing = state.cards.get(key);
  if (existing) {
    existing.data = data;
    existing.threadId = threadId ?? existing.threadId;
    existing.version++;
    return existing;
  }
  const card = { key, kind, id, data, threadId: threadId ?? null, at: Date.now(), settled: false, outcome: null, busy: false, error: null, version: 0 };
  state.cards.set(key, card);
  announce(t("statusWaiting"));
  return card;
}

/** Settle a card from outside (an event); `own` when this page's answer settles it. */
function settleCard(key, outcome, { own = false } = {}) {
  const card = state.cards.get(key);
  if (!card || card.settled) return;
  // This page is answering it: its own reply says how, which the event may beat.
  if (card.busy && !own) return;
  card.settled = true;
  card.outcome = outcome;
  card.busy = false;
  card.version++;
  cardsChanged(card);
}

function cardsChanged(card) {
  renderHeader();
  if (state.view === "sessions") renderSessions();
  if (state.view === "thread" && card?.threadId && card.threadId === state.current?.threadId) {
    for (const turn of state.current.turns) markDirty(turn.id);
  }
}

const threadOfSession = (sessionId) => state.browserSessions.find((session) => session.id === sessionId)?.thread ?? null;

function cardBlock(card, node, { outside = false } = {}) {
  const sig = `${card.version}:${card.settled}:${card.busy}:${card.error ?? ""}`;
  if (node?._sig === sig && node._card === card) return node;
  const fresh = cardElement(card, { outside });
  fresh._sig = sig;
  fresh._card = card;
  // A card that was already on screen keeps its armed state.
  if (node?._armedAt) {
    fresh._armedAt = node._armedAt;
    if (node.classList.contains("armed")) fresh.classList.add("armed");
  }
  if (node && node.contains(document.activeElement)) {
    const focusKeyInside = document.activeElement.dataset.focus;
    if (focusKeyInside) queueMicrotask(() => fresh.querySelector(`[data-focus="${CSS.escape(focusKeyInside)}"]`)?.focus({ preventScroll: true }));
  }
  return fresh;
}

/** Arm a card's guarded buttons ARM_DELAY_MS after it appears. */
function arm(node) {
  node._armedAt ??= performance.now() + ARM_DELAY_MS;
  const left = node._armedAt - performance.now();
  if (left <= 0) node.classList.add("armed");
  else setTimeout(() => node.classList.add("armed"), left);
}

/** What a card was about, for its answered line and that line's details. */
function cardSubject(card) {
  const { kind, data } = card;
  if (kind === "permit" && data.kind === "site") {
    const site = data.host ?? data.origin ?? "";
    return { question: t("cardSiteTitle"), name: site, lines: [site, siteExtras(data.origin ?? "").text].filter(Boolean) };
  }
  if (kind === "permit") {
    const title = data.tab?.title || data.host || shortUrl(data.tab?.url ?? "");
    return { question: t("cardTabTitle"), name: title, lines: [data.tab?.title, data.host || shortUrl(data.tab?.url ?? "")].filter(Boolean) };
  }
  if (kind === "approval" && data.method !== "item/tool/requestUserInput") {
    const command = data.method === "item/commandExecution/requestApproval";
    const subject = command ? innerCommand(data.command ?? "") : tildePath(data.grantRoot ?? "");
    return { question: t(command ? "cardCommandTitle" : "cardFileTitle"), name: subject, lines: [command ? `$ ${subject}` : subject, data.cwd ? t("cardCommandIn", tildePath(data.cwd)) : ""].filter(Boolean) };
  }
  const question = kind === "approval" ? data.questions?.[0]?.question || data.questions?.[0]?.header || t("cardQuestionTitle") : data.message ?? "";
  return { question, name: question, lines: [] };
}

/** An answered card as a step: the decision and what it was about, with the question and its details when opened. */
function settledStep(card) {
  const subject = cardSubject(card);
  const outcome = card.outcome ?? {};
  const short = String(subject.name ?? "").replace(/\s+/g, " ").trim();
  let verb;
  if (outcome.how === "elsewhere") verb = t("doneElsewhere", short);
  else if (outcome.how === "gone") verb = t("doneGone", short);
  else if (card.kind === "permit" && card.data.kind === "site") verb = t({ session: "doneSiteSession", always: "doneSiteAlways", deny: "doneSiteNo" }[outcome.choice] ?? "doneSiteSession", short);
  else if (card.kind === "permit") verb = t(outcome.ok === false ? "doneTabNo" : "doneTabYes", short);
  else verb = outcome.text ?? t("outcomeElsewhere");
  return { icon: outcome.ok === false ? "x" : "check", verb, target: "", running: false, failed: false, answered: true, details: { card: true, lines: [subject.question, ...subject.lines] } };
}

const outcomeLine = (ok, text) => el("div", { class: "done" }, [icon(ok ? "check" : "x", 14), el("span", { class: "ellipsis", text, title: text })]);

function choiceButton(card, { label, choice, primary = false, push = false, guarded = true, run }) {
  return el("button", {
    type: "button",
    class: [primary ? "primary" : "", push ? "push" : ""].filter(Boolean).join(" ") || null,
    text: label,
    disabled: card.busy || null,
    "data-guarded": guarded ? "" : null,
    "data-choice": choice,
    "data-focus": `${card.key}:${choice}`,
    "aria-describedby": guarded ? `hint-${cssId(card.key)}` : null,
    onclick: () => answerCard(card, run),
  });
}

async function answerCard(card, run) {
  if (card.busy || card.settled) return;
  card.busy = true;
  card.error = null;
  card.version++;
  cardsChanged(card);
  try {
    const outcome = await run();
    if (outcome === false) throw new Error(t("outcomeGone"));
    settleCard(card.key, outcome, { own: true });
  } catch (error) {
    card.busy = false;
    card.error = errorText(error);
    card.version++;
    cardsChanged(card);
  }
}

function tabRef(card, tab) {
  if (!tab) return null;
  const title = tab.title || tab.url;
  return el("div", { class: "tabref" }, [
    el("span", { class: "fav" }, [icon("globe", 12)]),
    el("span", { class: "grow ellipsis", title: tab.url }, [document.createTextNode(title), tab.host ? el("span", { class: "muted", text: ` ${tab.host}` }) : null]),
    el("button", { type: "button", class: "ghost", text: t("cardSwitchTab"), "data-focus": `${card.key}:tab`, onclick: () => call("tab.focus", { tabId: card.data.tabId }).catch(() => {}) }),
  ]);
}

function cardElement(card, { outside = false } = {}) {
  const { kind, data } = card;
  const titleId = `title-${cssId(card.key)}${outside ? "-o" : ""}`;
  const parts = [];
  let title;
  let guarded = false;
  const from = outside ? sessionNameOfCard(card) : null;
  if (kind === "permit" && data.kind === "site") {
    title = outside ? t("permitSiteHeading", from) : t("cardSiteTitle");
  } else if (kind === "permit") {
    title = outside ? t("permitTabHeading", from) : t("cardTabTitle");
  } else if (kind === "approval" && data.method === "item/commandExecution/requestApproval") {
    title = t("cardCommandTitle");
  } else if (kind === "approval" && data.method === "item/fileChange/requestApproval") {
    title = t("cardFileTitle");
  } else if (kind === "approval") {
    title = data.questions?.[0]?.question || data.questions?.[0]?.header || t("cardQuestionTitle");
  } else {
    title = data.message;
  }
  parts.push(el("div", { class: "title", id: titleId, text: title }));
  if (outside && from && kind !== "permit") parts.push(el("p", { class: "from", text: t("cardFrom", from) }));

  if (card.settled) {
    // Answered: one quiet line that names what was decided; the question itself stays a hover away.
    const step = settledStep(card);
    return el("div", { class: "card settled", "data-card": card.key, title: step.details.lines.join("\n") }, [outcomeLine(card.outcome?.ok !== false, step.verb), from ? el("p", { class: "from", text: t("cardFrom", from) }) : null]);
  }

  if (kind === "permit" && data.kind === "site") {
    guarded = true;
    const extras = siteExtras(data.origin ?? "");
    parts.push(el("div", { class: "detail host" }, [el("div", { text: data.host ?? data.origin }), extras.text ? el("div", { class: extras.insecure ? "extra warn" : "extra muted", text: extras.text }) : null]));
    parts.push(el("p", { class: "reason", text: t("permitSiteBody") }));
    const answer = (choice, label) => () => call("permit.answer", { id: data.id, choice }).then((ok) => ok && { ok: choice !== "deny", choice, text: `${label} · ${data.host ?? data.origin}` });
    parts.push(
      el("div", { class: "actions" }, [
        choiceButton(card, { label: t("permitAllowSession"), choice: "session", primary: true, run: answer("session", t("permitAllowSession")) }),
        choiceButton(card, { label: t("permitAllowAlways"), choice: "always", run: answer("always", t("permitAllowAlways")) }),
        choiceButton(card, { label: t("permitDeny"), choice: "deny", push: true, run: answer("deny", t("permitDeny")) }),
      ]),
    );
  } else if (kind === "permit") {
    guarded = true;
    const url = data.tab?.url ?? "";
    const extras = siteExtras(url);
    let path = "";
    try {
      const parsed = new URL(url);
      path = `${parsed.pathname}${parsed.search}`.replace(/^\/$/, "");
    } catch {}
    parts.push(
      el("div", { class: "detail host" }, [
        el("div", { text: data.host || shortUrl(url) || url }),
        data.tab?.title ? el("div", { class: "page", text: data.tab.title }) : null,
        extras.text || path ? el("div", { class: "extra" }, [extras.text ? el("span", { class: extras.insecure ? "warn" : "muted", text: extras.text }) : null, extras.text && path ? document.createTextNode(" · ") : null, path ? el("span", { class: "muted", text: path }) : null]) : null,
      ]),
    );
    parts.push(el("p", { class: "reason", text: t("permitTabBody") }));
    const answer = (choice) => () => call("permit.answer", { id: data.id, choice }).then((ok) => ok && { ok: choice === "yes", choice, text: t(choice === "yes" ? "outcomeTabYes" : "outcomeTabNo") });
    parts.push(el("div", { class: "actions" }, [choiceButton(card, { label: t("permitTabYes"), choice: "yes", primary: true, run: answer("yes") }), choiceButton(card, { label: t("permitTabNo"), choice: "no", push: true, run: answer("no") })]));
  } else if (kind === "approval" && data.method !== "item/tool/requestUserInput") {
    guarded = true;
    const command = data.method === "item/commandExecution/requestApproval";
    // The command inside a shell wrapper, as the step line shows it.
    const subject = command ? innerCommand(data.command ?? "") : tildePath(data.grantRoot ?? "");
    const folder = data.cwd ? tildePath(data.cwd) : "";
    parts.push(el("div", { class: "detail" }, [el("div", { text: command ? `$ ${subject}` : subject }), command && folder ? el("div", { class: "dim", text: t("cardCommandIn", folder) }) : null]));
    if (data.reason && data.reason !== "needs your approval") parts.push(el("p", { class: "reason", text: data.reason }));
    const decide = (decision, label) => () => call("approval.answer", { requestId: data.requestId, decision }).then((ok) => ok && { ok: decision !== "decline", decision, text: `${label}${subject ? ` · ${subject}` : ""}` });
    const yes = command ? t("cardRun") : t("cardAllow");
    parts.push(
      el("div", { class: "actions" }, [
        choiceButton(card, { label: yes, choice: "accept", primary: true, run: decide("accept", yes) }),
        choiceButton(card, { label: t("cardAllowSession"), choice: "acceptForSession", run: decide("acceptForSession", t("cardAllowSession")) }),
        choiceButton(card, { label: t("cardDont"), choice: "decline", push: true, run: decide("decline", t("cardDont")) }),
      ]),
    );
  } else if (kind === "approval") {
    parts.push(...questionParts(card));
  } else {
    parts.push(...askParts(card));
  }
  if (card.error) parts.push(el("p", { class: "error", role: "alert", text: t("cardFailed", card.error) }));
  if (guarded) parts.push(el("p", { class: "key-hint hint", id: `hint-${cssId(card.key)}`, role: "status", text: t("cardMouseOnly") }));
  const node = el("div", { class: `card${guarded ? " guarded" : ""}`, role: "group", "aria-labelledby": titleId, "data-card": card.key }, parts);
  if (guarded) arm(node);
  return node;
}

function sessionNameOfCard(card) {
  if (card.kind === "permit") return card.data.label || t("sessionUnnamed");
  const thread = card.threadId ? threadById(card.threadId) : null;
  if (thread) return threadName(thread);
  const session = card.data.sessionId ? state.browserSessions.find((entry) => entry.id === card.data.sessionId) : null;
  return session ? sessionName(session) : t("sessionUnnamed");
}

function questionParts(card) {
  const questions = card.data.questions ?? [];
  const answers = {};
  const parts = [];
  const send = () => call("approval.answer", { requestId: card.data.requestId, answers }).then((ok) => ok && { ok: true, text: t("outcomeAnswered", Object.values(answers).map((entry) => entry.answers.join(", ")).join(" · ")) });
  questions.forEach((question, index) => {
    if (index > 0 || (question.header && question.question)) parts.push(el("p", { class: "reason", text: index > 0 ? question.question : question.header }));
    const options = (question.options ?? []).filter((option) => option.label);
    if (options.length) {
      parts.push(
        el(
          "div",
          { class: "actions options" },
          options.map((option) =>
            el("button", {
              type: "button",
              text: option.label,
              title: option.description ?? null,
              "data-focus": `${card.key}:opt:${index}:${option.label}`,
              disabled: card.busy || null,
              onclick: () => {
                answers[question.id] = { answers: [option.label] };
                if (questions.length === 1) answerCard(card, send);
              },
            }),
          ),
        ),
      );
    }
    if (question.isOther || !options.length) {
      const input = el("input", { type: "text", class: "answer", placeholder: t("bannerTextPlaceholder"), "aria-label": question.question || t("bannerTextPlaceholder"), "data-focus": `${card.key}:text:${index}` });
      input.addEventListener("input", () => (answers[question.id] = { answers: input.value.trim() ? [input.value.trim()] : [] }));
      input.addEventListener("keydown", (event) => {
        if (event.key === "Enter" && !event.isComposing && event.keyCode !== 229 && input.value.trim()) {
          event.preventDefault();
          answerCard(card, send);
        }
      });
      parts.push(el("div", { class: "answer-row" }, [input]));
    }
  });
  parts.push(
    el("div", { class: "actions" }, [
      el("button", { type: "button", class: "primary", text: t("bannerSend"), "data-focus": `${card.key}:send`, disabled: card.busy || null, onclick: () => answerCard(card, send) }),
      el("button", { type: "button", class: "push", text: t("cardSkip"), "data-focus": `${card.key}:skip`, disabled: card.busy || null, onclick: () => answerCard(card, () => call("approval.answer", { requestId: card.data.requestId, answers: {} }).then((ok) => ok && { ok: false, text: t("cardSkip") })) }),
    ]),
  );
  return parts;
}

function askParts(card) {
  const { data } = card;
  const parts = [];
  const answer = (payload, text, ok = true) => () => call("ask.answer", { id: data.id, ...payload }).then((done) => done && { ok, text });
  if (data.mode === "element") parts.push(el("p", { class: "reason", text: t("cardPickInPage") }));
  parts.push(tabRef(card, data.tab));
  const cannot = el("button", { type: "button", class: "push", text: t("bannerCannot"), "data-focus": `${card.key}:cancel`, disabled: card.busy || null, onclick: () => answerCard(card, answer({ kind: "cancel" }, t("bannerCannot"), false)) });
  if (data.mode === "continue") {
    parts.push(el("div", { class: "actions" }, [el("button", { type: "button", class: "primary", text: t("bannerContinue"), "data-focus": `${card.key}:continue`, disabled: card.busy || null, onclick: () => answerCard(card, answer({ kind: "continue" }, t("bannerContinue"))) }), cannot]));
  } else if (data.mode === "text") {
    const input = el("input", { type: "text", class: "answer", placeholder: t("bannerTextPlaceholder"), "aria-label": data.message, "data-focus": `${card.key}:text` });
    const send = () => {
      const text = input.value.trim();
      if (!text) return input.focus();
      answerCard(card, answer({ kind: "text", text }, t("outcomeAnswered", text)));
    };
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.isComposing && event.keyCode !== 229) {
        event.preventDefault();
        send();
      }
    });
    parts.push(el("div", { class: "answer-row" }, [input]));
    parts.push(el("div", { class: "actions" }, [el("button", { type: "button", class: "primary", text: t("bannerSend"), "data-focus": `${card.key}:send`, disabled: card.busy || null, onclick: send }), cannot]));
  } else {
    parts.push(el("div", { class: "actions" }, [cannot]));
  }
  return parts;
}

/** A click from a pointing device the person moved: not a script's, not the keyboard's. */
const pointerClick = (event) => event.isTrusted && (event.pointerType === "mouse" || event.pointerType === "pen" || event.pointerType === "touch" || event.detail > 0);

// Guarded buttons: a pointer click after the card armed, nothing else.
document.addEventListener(
  "click",
  (event) => {
    const button = event.target.closest?.("button[data-guarded]");
    if (!button) return;
    const card = button.closest(".card");
    const armed = card?._armedAt != null && performance.now() >= card._armedAt;
    if (pointerClick(event) && armed) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (!pointerClick(event)) emphasiseHint(card);
  },
  true,
);

// Keys never answer a guarded card: Enter or Space on a focused button would otherwise click it.
for (const type of ["keydown", "keypress", "keyup"]) {
  document.addEventListener(
    type,
    (event) => {
      if (!event.target.closest?.("button[data-guarded]")) return;
      if (event.key === "Enter" || event.key === " " || event.key === "Spacebar") {
        event.preventDefault();
        if (type === "keydown") emphasiseHint(event.target.closest(".card"));
      }
    },
    true,
  );
}

function emphasiseHint(card) {
  const hint = card?.querySelector(".key-hint");
  if (!hint) return;
  card.classList.add("hinted");
  hint.classList.add("alert");
  // Setting the text again makes screen readers announce it once more.
  hint.textContent = t("cardMouseOnly");
}

// ---------------------------------------------------------------------------
// Composer

const input = () => $("#input");

function composerMode() {
  const current = state.view === "thread" ? state.current : null;
  if (!current) return "new";
  if (!current.owned) return "readonly";
  return isRunning(current.threadId) ? "running" : "idle";
}

function renderComposer() {
  const mode = composerMode();
  if (mode === "readonly") return;
  const field = input();
  const running = mode === "running";
  field.placeholder = running ? t("composerMore") : mode === "new" ? t("composerNew") : t("composerAsk");
  field.setAttribute("aria-label", field.placeholder);
  // While it works, the same arrow adds the typed text to the running task (turn.steer); Stop sits before it.
  $("#send").setAttribute("aria-label", t(running ? "composerSteer" : "composerSend"));
  $("#send").title = t(running ? "composerSteer" : "composerSend");
  // Nothing can be sent while the ready view says why (blockerBlock); the line above Send says what to do.
  const blocked = mode === "new" && Boolean(blocker());
  $("#send").disabled = blocked;
  if (blocked) $("#send").setAttribute("aria-describedby", "blocker");
  else $("#send").removeAttribute("aria-describedby");
  $("#stop").classList.toggle("hidden", !running);
  // The folder: a menu before the session starts; after, its name, which says how to change it (the engine
  // keeps a thread's folder for its whole life).
  const cwd = mode === "new" ? state.folder : state.current?.thread?.cwd ?? threadById(state.current?.threadId)?.cwd ?? null;
  $("#folder").classList.toggle("hidden", mode !== "new");
  $("#folder-static").classList.toggle("hidden", mode === "new");
  $("#folder-label").textContent = cwd ? folderName(cwd) : t("composerNoFolder");
  $("#folder").title = cwd ? tildePath(cwd) : "";
  $("#folder").setAttribute("aria-label", cwd ? t("composerFolderLabel", tildePath(cwd)) : t("composerNoFolder"));
  $("#folder-static-label").textContent = cwd ? folderName(cwd) : t("composerNoFolder");
  $("#folder-static").title = cwd ? `${tildePath(cwd)}\n${t("folderFixed")}` : t("folderFixed");
  $("#folder-static").setAttribute("aria-label", cwd ? t("composerFolderLabel", tildePath(cwd)) : t("composerNoFolder"));
  const point = $("#point");
  const why = pointBlocker(mode);
  point.setAttribute("aria-disabled", why ? "true" : "false");
  point.title = state.pointing ? t("composerPointing") : why ?? t("composerPointHint");
  point.classList.toggle("on", state.pointing);
  renderAttachments();
}

/**
 * Why the person cannot point at something in the tab in front of the panel
 * now, in their words; null when they can. Pointing hands that tab to the
 * conversation, so a tab the extension may not act on, or another session's,
 * says so here (on hover, and when pressed) instead of doing nothing.
 */
function pointBlocker(mode) {
  const tab = state.activeTab;
  const reasons = { empty: "pointNoPage", browser: "pointBrowserPage", store: "pointStore", blocked: "pointBlocked" };
  if (!tab) return t("pointNoPage");
  if (tab.unreadable) return t(reasons[tab.unreadable] ?? "pointBrowserPage");
  const threadId = mode === "new" ? null : state.current?.threadId ?? null;
  if (tab.sessionId && !tab.movable && !(threadId ? tab.threadId === threadId : tab.sessionId === state.pointSession)) return t("pointTaken");
  // A thread whose browser tools come from config.toml has no session here until the agent opens a page.
  if (threadId && state.current?.browserTools !== "client" && !sessionsOfThread(threadId).length) return t("composerPointUnavailable");
  return null;
}

/**
 * A failure in the person's words. The worker's and the host's messages are
 * written for the agent or the log, so a code with a sentence of its own gets
 * that; only the rest falls back to "Not done: <message>".
 */
function personError(error) {
  const code = error?.code;
  const reasons = { empty: "pointNoPage", browser: "pointBrowserPage", store: "pointStore", blocked: "pointBlocked" };
  if (code === "tab_unreadable") return t(reasons[error.message] ?? "pointBrowserPage");
  const words = {
    stopped_by_user: "threadPaused",
    tab_taken: "pointTaken",
    blocked_url: "thisTabBlocked",
    browser_tools_elsewhere: "composerPointUnavailable",
    no_browser_session: "composerPointUnavailable",
    not_found: "sessionEnded",
    tab_not_found: "sessionEnded",
  }[code];
  if (words) return t(words);
  if (SERVER_FAILURES.has(code)) return failureFor("server", code, errorText(error)).title;
  return folderError(error) ?? t("errorLine", errorText(error));
}

let noteTimer = null;
/** One quiet line under the message field, gone after a few seconds or once the person types. */
function showNote(text) {
  const node = $("#composer-note");
  clearTimeout(noteTimer);
  node.textContent = text ?? "";
  node.classList.toggle("hidden", !text);
  if (text) noteTimer = setTimeout(() => showNote(null), NOTE_MS);
}

/** The key of the notes the composer shows: the conversation's, or a new one's. */
const notesKey = () => (composerMode() === "new" ? NEW_NOTES : state.current?.threadId ?? null);

function renderAttachments() {
  const box = $("#attachments");
  const key = state.view === "thread" || state.view === "ready" ? notesKey() : null;
  const notes = key ? state.notes.get(key) ?? [] : [];
  const manyTabs = new Set(notes.map((note) => note.tabId ?? note.url)).size > 1;
  box.replaceChildren(
    ...notes.map((note, index) =>
      el("div", { class: "attach" }, [
        icon("point", 14),
        el("div", { class: "grow" }, [
          el("div", { class: "t ellipsis", title: note.url || null }, [document.createTextNode(spokenElement(note.description)), manyTabs && (note.title || note.url) ? el("span", { class: "ref-page", text: ` · ${note.title || shortUrl(note.url)}` }) : null]),
          note.text ? el("div", { class: "said ellipsis", text: note.text, title: note.text }) : null,
        ]),
        el("button", {
          type: "button",
          class: "icon",
          title: t("composerRemoveAttachment"),
          "aria-label": t("composerRemoveAttachment"),
          onclick: () => {
            const list = state.notes.get(key) ?? [];
            list.splice(index, 1);
            call("notes.take", { sessionId: note.sessionId }).catch(() => {});
            renderAttachments();
            input().focus();
          },
        }, [icon("x", 14)]),
      ]),
    ),
  );
  box.classList.toggle("hidden", !notes.length);
}

function renderReadonly() {
  const bar = $("#readonly");
  const current = state.current;
  if (state.view !== "thread" || !current || current.owned) return;
  const sessions = sessionsOfThread(current.threadId);
  const button = $("#readonly-stop");
  const anyLive = sessions.some((session) => !session.stopped);
  button.classList.toggle("hidden", !sessions.length);
  button.textContent = anyLive ? t("panelStop") : t("panelResume");
  button.dataset.action = anyLive ? "stop" : "resume";
  const name = threadName(current.thread ?? threadById(current.threadId));
  button.setAttribute("aria-label", t(anyLive ? "panelStopLabel" : "panelResumeLabel", name));
  bar.querySelector(".readonly-text").textContent = t("terminalNote");
}

function autosize() {
  const field = input();
  field.style.height = "auto";
  field.style.height = `${Math.min(field.scrollHeight, 220)}px`;
}

function showComposerError(error) {
  const node = $("#composer-error");
  node.textContent = error ? personError(error) : "";
  node.classList.toggle("hidden", !error);
}

function folderError(error) {
  return (
    {
      folder_not_found: t("folderNotFound"),
      not_a_folder: t("folderNotAFolder"),
      folder_refused: t("folderRefused"),
      dialog_unavailable: t("folderDialogUnavailable"),
      dialog_failed: t("folderDialogFailed"),
      dialog_open: t("folderDialogOpen"),
    }[error?.code] ?? null
  );
}

/** Codes that mean the app server cannot be used at all (failureFor has their fix). */
const SERVER_FAILURES = new Set(["cli_not_found", "cli_too_old", "server_not_running", "engine_not_uac", "server_start_timeout", "server_start_failed", "server_unauthorized", "not_signed_in", "extension_too_old", "timeout", "server_disconnected", "host_unavailable"]);
const FOLDER_FAILURES = new Set(["folder_not_found", "folder_refused", "not_a_folder"]);

let sending = false;
async function submit() {
  if (sending) return;
  const field = input();
  const typed = field.value.replace(/\s+$/, "");
  const mode = composerMode();
  const current = state.current;
  const notes = state.notes.get(mode === "new" ? NEW_NOTES : current.threadId) ?? [];
  if (!typed.trim() && !notes.length) return;
  if (mode === "new" && blocker()) return;
  if (mode === "new") {
    // The message shows at once; the session (and, if need be, UnieAI Code) starts under it.
    state.pending = { text: withNotes(notes, typed), typed, notes, folder: state.folder, phase: "starting", error: null };
    field.value = "";
    autosize();
    showComposerError(null);
    closeFolderMenu();
    await sendPending();
    return;
  }
  sending = true;
  showComposerError(null);
  try {
    if (mode === "running") {
      const text = withNotes(notes, typed);
      await takeNotes(current, notes);
      addLocalUser(current, text, state.running.get(current.threadId));
      field.value = "";
      autosize();
      await call("turn.steer", { threadId: current.threadId, text, expectedTurnId: state.running.get(current.threadId) ?? undefined });
    } else {
      await sendTurn(current, typed, notes);
    }
  } catch (error) {
    // A server that cannot be reached is named in one line with its fix.
    showComposerError(SERVER_FAILURES.has(error.code) ? { message: failureFor("server", error.code, errorText(error)).title } : error);
    if (state.view === "thread" && current) dropLocal(state.current);
    if (!input().value) input().value = typed;
  } finally {
    sending = false;
    autosize();
  }
}

/** Start the session for the pending first message, then send it; a failure stays under the message. */
async function sendPending() {
  const pending = state.pending;
  if (!pending || sending) return;
  sending = true;
  pending.phase = "starting";
  pending.error = null;
  if (state.view === "ready") renderReady();
  try {
    const cwd = pending.folder ? (await call("folder.check", { path: pending.folder })).path : null;
    // A tab pointed at before this message stays with the conversation: its session becomes the thread's.
    const pointSession = state.pointSession;
    const started = await call("thread.start", { ...(cwd ? { cwd } : {}), ...(pointSession ? { pointSession } : {}) });
    if (state.pointSession === pointSession) state.pointSession = null;
    if (state.pending !== pending) return;
    const thread = { ...started.thread, cwd: started.cwd ?? null, owned: true, preview: started.thread?.preview || (pending.typed ?? pending.text).slice(0, 200) };
    state.threads.list = [thread, ...state.threads.list.filter((entry) => entry.id !== thread.id)];
    const fresh = newCurrent(thread.id, { owned: true, thread });
    fresh.browserTools = started.browserTools ?? null;
    fresh.loaded = true;
    state.current = fresh;
    state.pending = null;
    store("session", { [VIEW_KEY]: thread.id });
    resetFeed();
    setView("thread");
    try {
      const notes = pending.notes ?? [];
      if (notes.length) state.notes.delete(NEW_NOTES);
      await sendTurn(fresh, pending.typed ?? pending.text, notes, { first: true });
    } catch (error) {
      dropLocal(fresh);
      if (!input().value) input().value = pending.typed ?? pending.text;
      showComposerError(SERVER_FAILURES.has(error.code) ? { message: failureFor("server", error.code, errorText(error)).title } : error);
    }
  } catch (error) {
    if (state.pending !== pending) return;
    if (FOLDER_FAILURES.has(error.code)) {
      // The folder went away: back to the field with the message, and the menu to choose again.
      state.pending = null;
      if (state.view === "ready") renderReady();
      if (!input().value) input().value = pending.typed ?? pending.text;
      showComposerError(error);
      openFolderMenu();
    } else {
      pending.phase = "failed";
      pending.error = { code: error.code ?? "server_error", message: errorText(error) };
      if (state.view === "ready") renderReady();
      announce(failureFor("server", pending.error.code, pending.error.message).title);
    }
  } finally {
    sending = false;
    autosize();
  }
}

const withNotes = (notes, text) => (notes.length ? `${notes.map((note) => note.line).join("\n")}\n\n${text}` : text);

async function takeNotes(current, notes) {
  if (!notes.length) return;
  state.notes.delete(current.threadId);
  for (const sessionId of new Set(notes.map((note) => note.sessionId))) await call("notes.take", { sessionId }).catch(() => {});
  renderAttachments();
}

async function sendTurn(current, typed, notes, { first = false } = {}) {
  const text = withNotes(notes, typed);
  await takeNotes(current, notes);
  const local = addLocalUser(current, text, null);
  input().value = "";
  autosize();
  stick = true;
  const { turnId } = await call("turn.send", { threadId: current.threadId, text, ...(state.windowId != null ? { windowId: state.windowId } : {}) });
  if (turnId) {
    if (!state.running.get(current.threadId)) state.running.set(current.threadId, turnId);
    // The local turn becomes the real one unless the server's notifications already made it.
    const real = current.turns.find((turn) => turn.id === turnId);
    if (real) {
      current.turns = current.turns.filter((turn) => turn !== local);
      const user = local.items[0];
      if (!real.items.some((item) => item.type === "userMessage")) real.items.unshift(user);
    } else {
      local.id = turnId;
      local.local = false;
      const section = $("#feed")._turns.get(local.key);
      if (section) {
        $("#feed")._turns.delete(local.key);
        $("#feed")._turns.set(turnId, section);
        section.dataset.turn = turnId;
      }
    }
    if (first) await showKeepGoing(current, turnId);
    markDirty(turnId);
  }
  renderComposer();
  announce(t("statusWorking"));
}

async function showKeepGoing(current, turnId) {
  try {
    const stored = await chrome.storage.local.get(KEEP_GOING_KEY);
    if (stored[KEEP_GOING_KEY]) return;
    await chrome.storage.local.set({ [KEEP_GOING_KEY]: true });
  } catch {
    return;
  }
  current.keepGoingTurn = turnId;
}

let localSeq = 0;
/** The user's message at once, before the server echoes it. */
function addLocalUser(current, text, turnId) {
  const now = Date.now();
  const item = { type: "userMessage", id: `local-${++localSeq}`, content: [{ type: "text", text }], at: now, done: true, local: true };
  if (turnId) {
    const turn = current.turns.find((entry) => entry.id === turnId);
    if (turn) {
      turn.items.push(item);
      markDirty(turn.id);
      return turn;
    }
  }
  const key = `local-turn-${localSeq}`;
  const turn = { id: key, key, local: true, status: "inProgress", startedAt: now, completedAt: null, items: [item], stoppedByUser: false };
  current.turns.push(turn);
  markDirty(key);
  return turn;
}

function dropLocal(current) {
  if (!current) return;
  // A message that did not go out leaves the conversation (its text goes back into the field).
  current.turns = current.turns.filter((turn) => !turn.local);
  for (const turn of current.turns) {
    const kept = turn.items.filter((item) => !item.local);
    if (kept.length !== turn.items.length) {
      turn.items = kept;
      dirty.add(turn.id);
    }
  }
  flush();
}

async function stopTurn(button) {
  const current = state.current;
  if (!current) return;
  await runButton(button, () => call("turn.stop", { threadId: current.threadId, turnId: state.running.get(current.threadId) ?? undefined }));
}

/** Run `fn` from `button`: disabled until it settles, one press is one action; a failure shows by the composer or the tab section. */
async function runButton(button, fn, { where = "#composer-error" } = {}) {
  if (button?.disabled) return null;
  if (button) button.disabled = true;
  try {
    return await fn();
  } catch (error) {
    const node = state.view === "sessions" ? $("#tab-error") : $(where);
    node.textContent = personError(error);
    node.classList.remove("hidden");
    return null;
  } finally {
    if (button?.isConnected) button.disabled = false;
  }
}

/** Send a turn's message again (after signing in again). */
async function retryTurn(turn) {
  const current = state.current;
  if (!current || sending) return;
  // The card shows as soon as the turn's error arrives, a moment before the turn is reported complete; a press in between waits for that.
  for (let waited = 0; isRunning(current.threadId) && waited < 5000; waited += 50) await new Promise((resolve) => setTimeout(resolve, 50));
  if (state.current !== current || isRunning(current.threadId) || sending) return;
  const text = turn.items.filter((item) => item.type === "userMessage").map(userText).join("\n").trim();
  if (!text) return;
  sending = true;
  try {
    await sendTurn(current, text, []);
  } catch (error) {
    dropLocal(current);
    showComposerError(SERVER_FAILURES.has(error.code) ? { message: failureFor("server", error.code, errorText(error)).title } : error);
  } finally {
    sending = false;
  }
}

/**
 * Whether what stops a send still holds. Signed out: the host reads the home
 * again (`snapshot`, no process started) and only a sign-in found starts
 * UnieAI Code. The others are tried again only when the panel comes back
 * into view, since each try runs the CLI.
 */
let rechecking = false;
async function recheckBlocker({ poll = false } = {}) {
  const code = blocker();
  if (!code || rechecking || state.view !== "ready" || document.hidden) return;
  if (poll && code !== "not_signed_in") return;
  rechecking = true;
  try {
    if (code === "not_signed_in") {
      const snapshot = await call("snapshot").catch(() => null);
      if (snapshot?.server) state.server = { ...state.server, ...snapshot.server };
      if (!snapshot?.server?.signedIn) return;
    }
    await connectServer();
  } finally {
    rechecking = false;
  }
}
const RECHECK_MS = 3000;
setInterval(() => recheckBlocker({ poll: true }), RECHECK_MS);
addEventListener("focus", () => recheckBlocker());
document.addEventListener("visibilitychange", () => recheckBlocker());

// --- folder menu --------------------------------------------------------------

/** The menu's folders: the remembered one, then recent ones from the sessions list. */
function folderChoices() {
  const list = [...state.threads.recentCwds];
  if (state.folder && !list.includes(state.folder)) list.unshift(state.folder);
  return list.slice(0, 8);
}

function folderItem({ path = null, label, sub = null, iconName = "folder", on = false, onclick, focus }) {
  return el(
    "button",
    {
      type: "button",
      class: `item${on ? " on" : ""}`,
      role: on === null ? "menuitem" : "menuitemradio",
      "aria-checked": on === null ? null : on ? "true" : "false",
      "data-path": path,
      "data-focus": focus,
      onclick,
    },
    [icon(iconName, 14), el("div", { class: "grow" }, [el("div", { class: "ellipsis", text: label }), sub ? el("div", { class: "path ellipsis", text: sub, title: path }) : null]), on ? icon("check", 14, "tick") : null],
  );
}

let browsing = false;
async function browseFolder(button) {
  if (browsing) return;
  browsing = true;
  // The dialog is another program and takes a moment to appear: the row says it is on its way.
  const mark = button.firstElementChild;
  const wait = spinner();
  mark?.replaceWith(wait);
  button.classList.add("waiting");
  button.setAttribute("aria-busy", "true");
  button.setAttribute("aria-disabled", "true");
  const error = $("#folder-error");
  error.classList.add("hidden");
  try {
    // Only the last chosen folder; text typed in the field is not a choice until it is checked.
    const answer = await call("folder.browse", { ...(state.folder ? { start: state.folder } : {}), title: t("folderDialogTitle"), button: t("folderDialogButton") });
    // Chosen or cancelled, the dialog is over: the menu closes either way. Chosen moves on to the message; cancelled goes back to the folder button.
    if (answer?.path) chooseFolder(answer.path);
    else closeFolderMenu({ focus: true });
  } catch (failure) {
    error.textContent = folderError(failure) ?? t("errorLine", errorText(failure));
    error.classList.remove("hidden");
  } finally {
    browsing = false;
    if (mark && wait.isConnected) wait.replaceWith(mark);
    button.classList.remove("waiting");
    button.removeAttribute("aria-busy");
    button.removeAttribute("aria-disabled");
  }
}

function openFolderMenu() {
  const menu = $("#folder-menu");
  const items = [
    folderItem({ label: t("composerNoFolder"), iconName: "globe", on: !state.folder, focus: "folder:none", onclick: () => chooseFolder(null) }),
    ...folderChoices().map((path) => folderItem({ path, label: folderName(path), sub: tildePath(path), on: path === state.folder, focus: `folder:${path}`, onclick: () => chooseFolder(path) })),
  ];
  if (state.folderDialog) {
    const browse = folderItem({ label: t("folderBrowse"), iconName: "folder", on: null, focus: "folder:browse", onclick: (event) => browseFolder(event.currentTarget) });
    browse.id = "folder-browse";
    items.push(browse);
  }
  const field = el("input", { type: "text", id: "folder-path", class: "field", placeholder: t("folderPathPlaceholder"), "aria-label": t("folderPathPlaceholder"), spellcheck: "false", autocomplete: "off" });
  field.addEventListener("keydown", async (event) => {
    if (event.key !== "Enter" || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    const typed = field.value.trim();
    if (!typed) return;
    const error = $("#folder-error");
    error.classList.add("hidden");
    try {
      const { path } = await call("folder.check", { path: typed });
      chooseFolder(path);
    } catch (failure) {
      error.textContent = folderError(failure) ?? (failure.code === "invalid_params" ? t("folderNotAbsolute") : t("errorLine", errorText(failure)));
      error.classList.remove("hidden");
    }
  });
  menu.replaceChildren(
    el("div", { class: "items", role: "menu", "aria-label": t("folderMenuLabel") }, items),
    el("div", { class: "pathbox" }, [field, el("p", { id: "folder-error", class: "error hidden", role: "alert" })]),
    el("p", { class: "note", text: t("folderNote") }),
  );
  menu.classList.remove("hidden");
  $("#folder").setAttribute("aria-expanded", "true");
  $("#folder").classList.add("on");
  (menu.querySelector(".item.on") ?? menu.querySelector(".item") ?? field).focus();
}

function closeFolderMenu({ focus = false } = {}) {
  const menu = $("#folder-menu");
  if (menu.classList.contains("hidden")) return;
  menu.classList.add("hidden");
  $("#folder").setAttribute("aria-expanded", "false");
  $("#folder").classList.remove("on");
  if (focus) $("#folder").focus();
}

/** Choose `path` (null: no folder) and remember it for the next task. */
function chooseFolder(path) {
  state.folder = path || null;
  store("local", { [FOLDER_KEY]: state.folder ?? "" });
  closeFolderMenu();
  showComposerError(null);
  renderComposer();
  input().focus();
}

// ---------------------------------------------------------------------------
// Events from the worker

function onNotification(data) {
  const params = data?.params ?? {};
  const threadId = params.threadId;
  if (!threadId) return;
  if (data.method === "turn/started") {
    state.running.set(threadId, params.turn?.id ?? params.turnId ?? true);
    listsChanged();
  } else if (data.method === "turn/completed") {
    state.running.delete(threadId);
    const thread = threadById(threadId);
    if (thread) {
      thread.updatedAt = Math.floor(Date.now() / 1000);
      // The list's status was read when it loaded; a turn that ended is no longer running.
      thread.status = { type: "idle" };
    }
    listsChanged();
  } else if (data.method === "thread/name/updated" && threadById(threadId)) {
    threadById(threadId).name = params.name ?? params.threadName ?? null;
    listsChanged();
  }
  const current = state.current;
  if (!current || current.threadId !== threadId) return;
  if (data.method === "item/started" || data.method === "item/completed") {
    // The server's echo of a message shown at once replaces it.
    const item = params.item;
    if (item?.type === "userMessage") {
      for (const turn of current.turns) {
        const before = turn.items.length;
        turn.items = turn.items.filter((existing) => !(existing.local && existing.type === "userMessage" && splitPointed(existing.content?.[0]?.text).text.trim() === splitPointed(item.content?.map((part) => part.text ?? "").join("\n")).text.trim()));
        if (turn.local && turn.items.length < before) {
          current.turns = current.turns.filter((entry) => entry !== turn);
          const feed = $("#feed");
          feed._turns.get(turn.id)?.remove();
          feed._turns.delete(turn.id);
        }
      }
    }
  }
  const changed = applyNotification(current.turns, data.method, params, { stoppedByUser: Boolean(data.stoppedByUser) });
  if (data.method === "turn/started" && current.turns.at(-1)?.id === changed.turnId) {
    // A turn the panel started shows the message it sent until the server echoes it.
    const local = current.turns.find((turn) => turn.local);
    if (local) {
      const real = current.turns.find((turn) => turn.id === changed.turnId);
      real.items.unshift(...local.items);
      real.startedAt = Math.min(real.startedAt ?? Infinity, local.startedAt);
      current.turns = current.turns.filter((turn) => turn !== local);
      const feed = $("#feed");
      feed._turns.get(local.id)?.remove();
      feed._turns.delete(local.id);
    }
  }
  if (data.method === "turn/completed") announce(data.stoppedByUser ? t("statusStopped") : t("statusDone"));
  if (data.method === "turn/started" && !current.owned) announce(t("statusWorking"));
  if (changed.turnId) markDirty(changed.turnId);
  if (data.method === "turn/started" || data.method === "turn/completed") renderComposer();
}

const listsChanged = debounce(() => {
  if (state.view === "ready") {
    renderReady();
    renderComposer();
  }
  if (state.view === "sessions") renderSessions();
  if (state.view === "thread") {
    renderComposer();
    renderReadonly();
    }
  pushNames();
}, 80);

function onActivity(entry) {
  const current = state.current;
  if (!current || !entry?.threadId || entry.threadId !== current.threadId) return;
  current.entries.set(entry.seq, entry);
  // Lines go to the turn that was running when they happened.
  const owner = [...current.turns].reverse().find((turn) => turn.startedAt != null && turn.startedAt <= entry.at) ?? current.turns.at(-1);
  if (owner) markDirty(owner.id);
}

function onApproval(data) {
  if (data.action === "added") {
    const approval = data.approval;
    const card = addCard("approval", approval.requestId, approval, approval.threadId);
    cardsChanged(card);
  } else if (data.action === "resolved") {
    const key = `approval:${data.requestId}`;
    const card = state.cards.get(key);
    if (!card || card.settled) return;
    if (data.reason === "answered" && data.answer?.decision) {
      const decision = data.answer.decision;
      const label = { accept: card.data.method === "item/commandExecution/requestApproval" ? t("cardRun") : t("cardAllow"), acceptForSession: t("cardAllowSession"), decline: t("cardDont"), cancel: t("cardDont") }[decision];
      settleCard(key, { ok: decision.startsWith("accept"), decision, text: label });
    } else if (data.reason === "answered" && data.answer?.answers) settleCard(key, { ok: true, how: "elsewhere", text: t("outcomeElsewhere") });
    else settleCard(key, { ok: data.reason === "answered", how: data.reason === "answered" ? "elsewhere" : "gone", text: data.reason === "answered" ? t("outcomeElsewhere") : t("outcomeGone") });
  }
}

function permitChoiceText(request, choice) {
  if (request.kind === "tab") return { ok: choice === "yes", choice, text: t(choice === "yes" ? "outcomeTabYes" : "outcomeTabNo") };
  const label = { session: t("permitAllowSession"), always: t("permitAllowAlways"), deny: t("permitDeny") }[choice] ?? t("outcomeElsewhere");
  return { ok: choice !== "deny", choice, text: `${label} · ${request.host ?? request.origin}` };
}

function syncPermits(pending, answered = []) {
  const live = new Set();
  for (const request of pending) {
    live.add(`permit:${request.id}`);
    const card = addCard("permit", request.id, request, threadOfSession(request.sessionId));
    cardsChanged(card);
  }
  for (const card of state.cards.values()) {
    if (card.kind !== "permit" || card.settled || live.has(card.key)) continue;
    const choice = answered.find((entry) => entry.id === card.id)?.choice;
    settleCard(card.key, choice ? permitChoiceText(card.data, choice) : { ok: false, how: "gone", text: t("outcomeGone") });
  }
}

function onAsks(data) {
  if (data.action === "added") {
    const card = addCard("ask", data.ask.id, data.ask, data.ask.threadId ?? threadOfSession(data.ask.sessionId));
    cardsChanged(card);
  } else if (data.action === "resolved") {
    const key = `ask:${data.id}`;
    const card = state.cards.get(key);
    if (!card || card.settled) return;
    const outcome = data.outcome ?? {};
    const text =
      outcome.kind === "continue" ? t("bannerContinue") : outcome.kind === "text" ? t("outcomeAnswered", outcome.text ?? "") : outcome.kind === "picked" ? t("outcomePicked", spokenElement(outcome.description)) : outcome.kind === "cancel" ? t("bannerCannot") : t("outcomeGone");
    settleCard(key, { ok: ["continue", "text", "picked"].includes(outcome.kind), how: ["continue", "text", "picked", "cancel"].includes(outcome.kind) ? null : "gone", text });
  }
}

function syncAsks(asks) {
  const live = new Set(asks.map((ask) => `ask:${ask.id}`));
  for (const ask of asks) addCard("ask", ask.id, ask, ask.threadId ?? threadOfSession(ask.sessionId));
  for (const card of state.cards.values()) if (card.kind === "ask" && !card.settled && !live.has(card.key)) settleCard(card.key, { ok: false, how: "gone", text: t("outcomeGone") });
}

function syncApprovals(approvals) {
  const live = new Set(approvals.map((approval) => `approval:${approval.requestId}`));
  for (const approval of approvals) addCard("approval", approval.requestId, approval, approval.threadId);
  for (const card of state.cards.values()) if (card.kind === "approval" && !card.settled && !live.has(card.key)) settleCard(card.key, { ok: false, how: "gone", text: t("outcomeGone") });
}

function onNote(data) {
  // A pick before the conversation's first message comes from the session opened for it, with no thread yet.
  const key = data.threadId ?? (data.sessionId && data.sessionId === state.pointSession ? NEW_NOTES : null);
  if (data.action === "added") {
    if (!key) return;
    const list = state.notes.get(key) ?? [];
    list.push(data);
    state.notes.set(key, list);
    state.pointing = false;
  } else if (data.action === "taken" && key) {
    // Delivered with the agent's next action: no longer the user's to send.
    state.notes.set(key, (state.notes.get(key) ?? []).filter((note) => note.sessionId !== data.sessionId));
  }
  if (state.view === "thread" || state.view === "ready") renderComposer();
}

channel.onEvent((event, data) => {
  switch (event) {
    case "notification":
      onNotification(data);
      return;
    case "activity":
      onActivity(data);
      return;
    case "approval":
      onApproval(data);
      return;
    case "permits":
      syncPermits(data.pending ?? [], data.answered ?? []);
      renderHeader();
      if (state.view === "sessions") renderSessions();
      return;
    case "asks":
      onAsks(data);
      return;
    case "note":
      onNote(data);
      return;
    case "sessions":
      state.browserSessions = Array.isArray(data) ? data : [];
      for (const card of state.cards.values()) if (card.kind === "permit" && !card.threadId) card.threadId = threadOfSession(card.data.sessionId);
      listsChanged();
      refreshActiveTab();
      return;
    case "server":
      onServer(data);
      return;
    case "host":
      onHost(data);
      return;
  }
});

function onServer(server) {
  state.server = server;
  // Connection changes are not news: the host reconnects and starts UnieAI Code on its own.
  if (server?.state === "connected") {
    if (state.serverError || !state.threads.loaded) {
      state.serverError = null;
      loadThreads();
    }
  } else if (server?.state === "error" && server.error) {
    const was = blocker();
    state.serverError = server.error;
    if (state.view === "ready" && blocker() !== was) listsChanged();
  }
  if (state.view === "ready" && state.pending?.phase === "starting") renderReady();
}

function onHost(host) {
  const wasUp = state.host?.connected && state.host?.panel;
  state.host = host;
  const up = host?.connected && host?.panel;
  if (up && !wasUp) {
    // The host came (back): fetch everything again.
    resync();
  } else if (!up && wasUp) {
    showHostProblem();
  }
}

function showHostProblem() {
  const host = state.host ?? {};
  state.setupKind = "host";
  state.setupCode = host.connected && !host.panel ? "host_too_old" : host.state;
  if (host.state === "connecting" && !host.error) state.setupKind = "connecting";
  setView("setup");
}

// ---------------------------------------------------------------------------
// Starting, and coming back after the worker or the host restarted

let threadsLoad = null;
/** Load the sessions list; calls while one load runs share it. */
function loadThreads() {
  threadsLoad ??= fetchThreads().finally(() => {
    threadsLoad = null;
  });
  return threadsLoad;
}

async function fetchThreads() {
  state.threads.loading = true;
  if (state.threads.error) state.threads.error = null;
  if (state.view === "sessions") renderSessions();
  try {
    const listed = await call("threads.list", { limit: 30 });
    state.threads = { list: listed.data ?? [], loaded: true, loading: false, error: null, recentCwds: listed.recentCwds ?? [] };
    for (const thread of state.threads.list) if (thread.status?.type === "active" && !state.running.has(thread.id)) state.running.set(thread.id, true);
  } catch (error) {
    state.threads.loading = false;
    state.threads.error = error;
  }
  if (state.current) state.current.thread = threadById(state.current.threadId) ?? state.current.thread;
  listsChanged();
  if (state.view === "thread") renderHeader();
}

/** Reach UnieAI Code (the host starts it if need be). Quiet: a failure is only kept, and said when a send fails. */
async function connectServer() {
  try {
    const relay = await call("connect");
    state.serverError = null;
    state.folderDialog = Boolean(relay?.folderDialog);
    for (const thread of relay?.threads ?? []) if (thread.activeTurnId) state.running.set(thread.id, thread.activeTurnId);
  } catch (error) {
    state.serverError = { code: error.code ?? "server_error", message: errorText(error) };
    if (error.code === "host_too_old" || error.code === "host_unavailable") {
      showHostProblem();
      return;
    }
  }
  if (!state.serverError) await loadThreads();
  else listsChanged();
}

let syncing = null;
function resync() {
  syncing ??= (async () => {
    try {
      const snapshot = await call("hello");
      state.host = snapshot.host;
      state.server = snapshot.server;
      state.folderDialog = Boolean(snapshot.relay?.folderDialog);
      state.browserSessions = snapshot.browserSessions ?? [];
      syncApprovals(snapshot.approvals ?? []);
      syncPermits(snapshot.permits ?? []);
      syncAsks(snapshot.asks ?? []);
      for (const [threadId, info] of Object.entries(snapshot.threads ?? {})) if (info?.activeTurnId) state.running.set(threadId, info.activeTurnId);
      if (!(state.host?.connected && state.host?.panel)) {
        showHostProblem();
        return;
      }
      if (state.view === "setup") setView(state.current ? "thread" : "ready");
      refreshActiveTab();
      await connectServer();
      if (state.current?.loaded) await loadThread(state.current, { refresh: true });
      render();
    } catch (error) {
      console.warn("panel resync failed", error);
    } finally {
      syncing = null;
    }
  })();
  return syncing;
}

async function reconnectHost() {
  const host = await call("host.connect").catch(() => null);
  if (host) state.host = host;
  // The host answers its hello within a moment; the `host` event brings it.
  await new Promise((resolve) => setTimeout(resolve, 600));
  const snapshot = await call("snapshot").catch(() => null);
  if (snapshot?.host?.connected && snapshot.host.panel) {
    state.host = snapshot.host;
    await resync();
  } else if (snapshot) {
    state.host = snapshot.host;
    showHostProblem();
  }
}

channel.onState((status) => {
  state.reconnecting = status === "reconnecting";
  $("#reconnecting").classList.toggle("hidden", !state.reconnecting);
  if (status === "reconnected") resync();
});

// ---------------------------------------------------------------------------
// Wiring

function wire() {
  for (const node of document.querySelectorAll("[data-i18n-label]")) {
    node.setAttribute("aria-label", t(node.dataset.i18nLabel));
    node.title = t(node.dataset.i18nLabel);
  }
  for (const node of document.querySelectorAll("[data-icon]")) node.replaceWith(icon(node.dataset.icon, Number(node.dataset.size ?? 16), node.className));
  $("#back").addEventListener("click", () => {
    if (state.view === "sessions") {
      const back = state.back === "thread" && state.current ? "thread" : "ready";
      setView(back);
      if (back === "thread") renderThread();
    } else {
      newConversation();
    }
  });
  $("#open-sessions").addEventListener("click", (event) => {
    refreshActiveTab();
    // Conversations started elsewhere (a terminal) since the list was loaded show up; this also starts UnieAI Code if need be.
    loadThreads();
    setView("sessions");
    // The button pressed goes away with the view. From the keyboard, focus goes on to Back; a pointer press leaves it
    // where it falls, since a scripted focus would draw the keyboard ring for a mouse user.
    if (event.detail === 0) $("#back").focus();
  });
  $("#new").addEventListener("click", () => newConversation());
  $("#settings").addEventListener("click", () => chrome.runtime.openOptionsPage());
  $("#send").addEventListener("click", () => submit());
  $("#stop").addEventListener("click", (event) => stopTurn(event.currentTarget));
  $("#folder").addEventListener("click", () => ($("#folder-menu").classList.contains("hidden") ? openFolderMenu() : closeFolderMenu({ focus: true })));
  $("#point").addEventListener("click", async (event) => {
    const button = event.currentTarget;
    const mode = composerMode();
    if (mode === "readonly" || button.disabled) return;
    const why = pointBlocker(mode);
    if (why) {
      showNote(why);
      return;
    }
    showNote(null);
    showComposerError(null);
    state.pointing = true;
    renderComposer();
    button.disabled = true;
    try {
      const started = await call("point.start", { threadId: mode === "new" ? null : state.current.threadId, ...(state.windowId != null ? { windowId: state.windowId } : {}) });
      if (mode === "new" && started?.sessionId) state.pointSession = started.sessionId;
    } catch (error) {
      state.pointing = false;
      showNote(personError(error));
    } finally {
      if (button.isConnected) button.disabled = false;
    }
    renderComposer();
    refreshActiveTab();
  });
  $("#folder-static").addEventListener("click", () => showNote($("#composer-note").textContent === t("folderFixed") ? null : t("folderFixed")));
  $("#readonly-stop").addEventListener("click", (event) => {
    const button = event.currentTarget;
    const sessions = sessionsOfThread(state.current?.threadId);
    const stop = button.dataset.action === "stop";
    runButton(button, () => Promise.all(sessions.filter((session) => session.stopped !== stop).map((session) => call(stop ? "browser.stop" : "browser.resume", { sessionId: session.id }))), { where: "#readonly-error" });
  });
  $("#hand-over").addEventListener("click", (event) => {
    const tab = state.activeTab;
    const candidates = state.giveCandidates ?? [];
    if (!tab || !candidates.length) return;
    const chosen = candidates.length === 1 ? candidates[0] : candidates.find((entry) => entry.value === $("#hand-session").value) ?? candidates[0];
    runButton(event.currentTarget, () => call("tab.give", { tabId: tab.tabId, ...(chosen.sessionId ? { sessionId: chosen.sessionId } : { threadId: chosen.threadId }) })).then(refreshActiveTab);
  });
  $("#tab-resume").addEventListener("click", (event) => {
    const button = event.currentTarget;
    if (!button.dataset.session) return;
    runButton(button, () => call("browser.resume", { sessionId: button.dataset.session }), { where: "#tab-error" }).then(refreshActiveTab);
  });
  $("#take-back").addEventListener("click", (event) => {
    const tab = state.activeTab;
    if (!tab) return;
    runButton(event.currentTarget, () => call("tab.release", { tabId: tab.tabId })).then(refreshActiveTab);
  });

  const field = input();
  let composing = false;
  field.addEventListener("compositionstart", () => (composing = true));
  field.addEventListener("compositionend", () => setTimeout(() => (composing = false), 0));
  field.addEventListener("input", () => {
    autosize();
    if ($("#composer-error").textContent) showComposerError(null);
    if ($("#composer-note").textContent) showNote(null);
  });
  field.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return;
    // Enter that commits an input method's text (Chinese, Japanese, …) is not a send.
    if (event.isComposing || composing || event.keyCode === 229) return;
    event.preventDefault();
    submit();
  });

  const feed = $("#feed");
  feed.addEventListener("scroll", () => {
    stick = feed.scrollHeight - feed.scrollTop - feed.clientHeight < STICK_PX;
  });

  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    if (!$("#folder-menu").classList.contains("hidden")) {
      event.preventDefault();
      closeFolderMenu({ focus: true });
    }
  });
  // Arrow keys move through the folder menu's items.
  $("#folder-menu").addEventListener("keydown", (event) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const items = [...$("#folder-menu").querySelectorAll(".item, #folder-path")];
    const index = items.indexOf(document.activeElement);
    if (index < 0) return;
    event.preventDefault();
    items[(index + (event.key === "ArrowDown" ? 1 : items.length - 1)) % items.length].focus();
  });
  document.addEventListener("pointerdown", (event) => {
    if ($("#folder-menu").classList.contains("hidden")) return;
    if (!event.target.closest("#folder-menu, #folder")) closeFolderMenu();
  });

  // The user's tab, for the sessions view.
  chrome.tabs.onActivated.addListener(() => refreshActiveTab());
  chrome.tabs.onUpdated.addListener((_id, change) => {
    if (change.url || change.title || change.status === "complete") refreshActiveTab();
  });
  chrome.windows.onFocusChanged.addListener(() => refreshActiveTab());
}

function newConversation() {
  if (state.pending?.phase !== "starting") state.pending = null;
  loadThreads();
  if (state.current && !isRunning(state.current.threadId)) call("thread.unwatch", { threadId: state.current.threadId }).catch(() => {});
  state.current = null;
  store("session", { [VIEW_KEY]: null });
  resetFeed();
  showComposerError(null);
  setView("ready");
  input().focus();
}

async function start() {
  applyI18n();
  wire();
  try {
    state.windowId = (await chrome.windows.getCurrent()).id ?? null;
  } catch {}
  try {
    // The last choice, including "no folder" (stored as "").
    const stored = await chrome.storage.local.get(FOLDER_KEY);
    if (typeof stored[FOLDER_KEY] === "string") state.folder = stored[FOLDER_KEY] || null;
  } catch {}
  state.setupKind = "connecting";
  setView("setup");
  await resync();
  let resumeId = null;
  try {
    resumeId = (await chrome.storage.session.get(VIEW_KEY))[VIEW_KEY] ?? null;
  } catch {}
  if (state.view === "setup") return;
  // A message sent or a view opened while the stored view was read stays where it is.
  if (state.current || state.pending || state.view !== "ready") return;
  if (resumeId && threadById(resumeId)) await openThread(resumeId);
  else setView("ready");
}

// For the console and the end-to-end tests: the same calls the page makes, and what it received.
globalThis.panelApi = { call, events: channel.events, state };

start();
