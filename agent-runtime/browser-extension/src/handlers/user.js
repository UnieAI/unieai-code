// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * handlers/user.js — the person in the loop: `user.ask` (the agent asks
 * them to do something in the page, type an answer or point at an element)
 * and notes (they point at something for the agent from the side panel or
 * the keyboard shortcut). MCP side: src/unieai-browser/tools/user.mjs.
 *
 * The banner is page/user-ui.js in the isolated world. Its answer comes back
 * through a CDP binding (`Runtime.addBinding` with `executionContextName`
 * set to the isolated world's name, so the page's own JavaScript has no such
 * function and cannot answer), delivered as `Runtime.bindingCalled`. While
 * it waits the extension calls `userUi.show` every 500 ms, which keeps the
 * banner up when the page navigates (signing in usually does) or removes it.
 *
 * Pointing uses the browser's own inspect mode (`Overlay.setInspectMode`,
 * answered by `Overlay.inspectNodeRequested`): the pick never reaches the
 * page as events. When the Overlay domain is not available the page script's
 * own capture-phase listeners pick instead.
 *
 * Notes wait per session and are delivered once, in `notes` of the session's
 * next action result (an action hook) or user.ask answer; tabs.list shows
 * them without delivering them.
 *
 * The side panel (src/panel.js) mirrors what is asked: `listAsks` and
 * `onAsks` tell it which questions wait, and `answerAsk` answers one from the
 * panel exactly as the banner would (the banner then goes away). It is told
 * of notes as they are added and taken, so it can attach a pick to the next
 * message the user sends.
 */
import * as cdp from "../cdp.js";
import { fail, invalidParams } from "../errors.js";
import { callPage, ensureWorld, WORLD_NAME } from "../page-world.js";
import * as sessions from "../sessions.js";

const BINDING = "__unieaiUserAnswer";
const DEFAULT_ASK_MS = 300_000;
const MAX_ASK_MS = 900_000;
const MIN_ASK_MS = 1000;
const NOTE_PICK_MS = 600_000;
const KEEP_SHOWN_MS = 500;
const MAX_NOTES = 20;
const MAX_TEXT = 2000;

const HIGHLIGHT = {
  showInfo: true,
  showStyles: false,
  contentColor: { r: 44, g: 85, b: 238, a: 0.16 },
  paddingColor: { r: 44, g: 85, b: 238, a: 0.08 },
  borderColor: { r: 44, g: 85, b: 238, a: 0.9 },
  marginColor: { r: 44, g: 85, b: 238, a: 0.04 },
};

/** "browser" (inspect mode, falling back to "page" when it fails) or "page" (the page script's own listeners). */
let preferredPicker = "browser";

/** Choose the picker; "page" exercises the fallback from the console and the tests. */
export function setPicker(kind) {
  preferredPicker = kind === "page" ? "page" : "browser";
}

/** tabId -> the banner shown on it now (one per tab). */
const shown = new Map();
/** sessionId -> notes (rendered text) not delivered yet. */
const notes = new Map();
const noteListeners = new Set();
const askListeners = new Set();

const msg = (key, ...subs) => {
  try {
    return chrome.i18n.getMessage(key, subs) || key;
  } catch {
    return key;
  }
};

const WHO_MAX = 24;
// Where the page puts the element's name in a noun template.
const NAME_MARK = "\u0001";

/** The session's own name for the banner ("UnieAI Code · <label>"), cut short; empty without one. */
function whoOf(session) {
  const label = typeof session?.client?.label === "string" ? session.client.label.replace(/\s+/g, " ").trim() : "";
  return label.length > WHO_MAX ? `${label.slice(0, WHO_MAX - 1)}…` : label;
}

const labels = (who = "") => ({
  brand: msg("extensionName"),
  who,
  continue: msg("bannerContinue"),
  cannot: msg("bannerCannot"),
  send: msg("bannerSend"),
  attach: msg("bannerAttach"),
  cancel: msg("bannerCancel"),
  pickHint: msg("bannerPickHint"),
  pointedAt: msg("bannerPointedAt"),
  textPlaceholder: msg("bannerTextPlaceholder"),
  notePlaceholder: msg("bannerNotePlaceholder"),
  showAll: msg("bannerShowAll"),
  showLess: msg("bannerShowLess"),
  moveDown: msg("bannerMoveDown"),
  moveUp: msg("bannerMoveUp"),
  nouns: {
    button: msg("bannerNounButton", NAME_MARK),
    link: msg("bannerNounLink", NAME_MARK),
    field: msg("bannerNounField"),
    image: msg("bannerNounImage"),
    text: msg("bannerNounText", NAME_MARK),
    other: msg("bannerNounOther"),
  },
});

const randomId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;

// ---------------------------------------------------------------------------
// Notes

/** The session's notes not delivered yet (not taken). */
export const pendingNotes = (session) => [...(notes.get(session.id) ?? [])];

function noteChanged(change) {
  for (const listener of [...noteListeners]) {
    try {
      listener(change);
    } catch {}
  }
}

/** Take the session's notes: they are delivered now. */
export function takeNotes(session) {
  const list = notes.get(session.id) ?? [];
  notes.delete(session.id);
  if (list.length) noteChanged({ type: "taken", sessionId: session.id });
  return list;
}

/**
 * Call `listener(change)` when notes are added (`{ type: "added", sessionId,
 * tabId, ref, description, text, line }`) or delivered (`{ type: "taken",
 * sessionId }`). Returns the unsubscribe function.
 */
export function onNotes(listener) {
  noteListeners.add(listener);
  return () => noteListeners.delete(listener);
}

/** Drop the notes of sessions that closed. */
export function pruneNotes(isOpen) {
  for (const id of [...notes.keys()]) if (!isOpen(id)) notes.delete(id);
}

const quote = (text) => `"${String(text).replace(/\s+/g, " ").trim().slice(0, MAX_TEXT)}"`;

/** A tab title inside the note line: one line, no double quotes (the line's own delimiter), cut short. */
const titleForLine = (title) => String(title ?? "").replace(/["\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);

/**
 * The note line names the tab (id for the tools, title for the person and
 * for talking about it), so picks from several tabs stay apart.
 */
async function addNote(session, tabId, { ref, description, text }) {
  const title = titleForLine(await chrome.tabs.get(tabId).then((tab) => tab.title, () => ""));
  const where = ` in tab ${tabId}${title ? ` ("${title}")` : ""}`;
  const said = String(text ?? "").trim();
  const line = `The user pointed at ${description || "an element"} [ref=${ref}]${where}${said ? ` and wrote: ${quote(said)}` : "."}`;
  const list = notes.get(session.id) ?? [];
  list.push(line);
  if (list.length > MAX_NOTES) list.shift();
  notes.set(session.id, list);
  noteChanged({ type: "added", sessionId: session.id, tabId, ref, description: description || "", text: said, line });
}

// ---------------------------------------------------------------------------
// What the side panel shows of the questions

const ASK_MODES = new Set(["continue", "text", "element"]);

function askChanged(change) {
  for (const listener of [...askListeners]) {
    try {
      listener(change);
    } catch {}
  }
}

/** Call `listener(change)` when a question is shown (`{ type: "added", ask }`) or settled (`{ type: "resolved", id, outcome }`). */
export function onAsks(listener) {
  askListeners.add(listener);
  return () => askListeners.delete(listener);
}

const publicAsk = (entry) => ({ id: entry.id, tabId: entry.tabId, sessionId: entry.sessionId, mode: entry.mode, message: entry.message, phase: entry.phase, createdAt: entry.createdAt });

/** The questions the agent is asking now (user.ask), oldest first. Pointing for a note is not one. */
export const listAsks = () => [...shown.values()].filter((entry) => ASK_MODES.has(entry.mode)).sort((a, b) => a.createdAt - b.createdAt).map(publicAsk);

/**
 * Answer question `id` from the side panel: `{ kind: "continue" }` (a
 * continue question), `{ kind: "text", text }` (a text question) or
 * `{ kind: "cancel" }` (any). Returns false when it no longer waits or the
 * answer does not fit the question.
 */
export function answerAsk(id, answer = {}) {
  const entry = [...shown.values()].find((candidate) => candidate.id === id && ASK_MODES.has(candidate.mode));
  if (!entry) return false;
  const kind = answer?.kind;
  if (kind === "cancel") entry.onMessage({ kind: "cancel" });
  else if (kind === "continue" && entry.mode === "continue") entry.onMessage({ kind: "continue" });
  else if (kind === "text" && entry.mode === "text" && typeof answer.text === "string" && answer.text.trim()) entry.onMessage({ kind: "text", text: answer.text.slice(0, MAX_TEXT) });
  else return false;
  return true;
}

sessions.registerActionHook({
  name: "user-notes",
  after(session, _tab, result) {
    const taken = takeNotes(session);
    if (taken.length) result.notes = [...(result.notes ?? []), ...taken];
  },
});

// ---------------------------------------------------------------------------
// The banner

cdp.on("Runtime.bindingCalled", (tabId, params) => {
  if (params.name !== BINDING) return;
  const entry = shown.get(tabId);
  if (!entry) return;
  let message;
  try {
    message = JSON.parse(params.payload);
  } catch {
    return;
  }
  if (message?.id !== entry.id) return;
  entry.onMessage(message);
});

cdp.on("Overlay.inspectNodeRequested", (tabId, params) => {
  const entry = shown.get(tabId);
  if (entry?.picker === "browser" && entry.phase === "picking") entry.onInspected(params.backendNodeId);
});

async function addBinding(tabId) {
  // Adding it again after a re-attach is needed (bindings live as long as the debugger session) and harmless otherwise.
  await cdp.send(tabId, "Runtime.addBinding", { name: BINDING, executionContextName: WORLD_NAME }, { timeoutMs: 5000 });
}

async function armInspect(tabId) {
  await cdp.send(tabId, "DOM.enable", {}, { timeoutMs: 5000 });
  await cdp.send(tabId, "Overlay.enable", {}, { timeoutMs: 5000 });
  await cdp.send(tabId, "Overlay.setInspectMode", { mode: "searchForNode", highlightConfig: HIGHLIGHT }, { timeoutMs: 5000 });
}

const disarmInspect = (tabId) => cdp.send(tabId, "Overlay.setInspectMode", { mode: "none", highlightConfig: {} }, { timeoutMs: 3000 }).catch(() => {});

/** Resolve the node the inspect mode picked in the isolated world and hand it to the page script. */
async function pickedByBrowser(tabId, backendNodeId) {
  const world = await ensureWorld(tabId);
  const { object } = await cdp.send(tabId, "DOM.resolveNode", { backendNodeId, executionContextId: world.contextId, objectGroup: "unieai-user" });
  try {
    const response = await cdp.send(tabId, "Runtime.callFunctionOn", {
      objectId: object.objectId,
      functionDeclaration: "function () { return globalThis.__unieai.call('userUi.picked', { element: this }); }",
      returnByValue: true,
      awaitPromise: true,
    });
    const envelope = response.result?.value;
    return envelope?.ok ? envelope.value : { ignored: true };
  } finally {
    await cdp.send(tabId, "Runtime.releaseObjectGroup", { objectGroup: "unieai-user" }).catch(() => {});
  }
}

/**
 * Show the banner on `tabId` and wait for the person: resolves with the
 * page's message (`{ kind, text?, ref?, description? }`), or `{ kind:
 * "timeout" }`. Rejects with `cancelled` when `signal` aborts, and with
 * tab_not_found when the tab closes. The banner is removed in every case.
 */
async function runBanner(tabId, { mode, message, who = "", sessionId = null, timeoutMs, signal, onShown }) {
  if (shown.has(tabId)) throw fail("invalid_params", "The user is already being asked something in this tab. Wait for that answer first.");
  const entry = { id: randomId(), tabId, sessionId, mode, message, createdAt: Date.now(), phase: mode === "element" || mode === "note" ? "picking" : "input", picker: mode === "element" || mode === "note" ? preferredPicker : "page", picked: null, position: "top" };
  shown.set(tabId, entry);
  let settle;
  let outcome = { kind: "gone" };
  const answered = new Promise((resolve) => (settle = (answer) => resolve((outcome = answer))));
  entry.onMessage = (answer) => {
    // Moving the banner is not an answer: remember it for when the banner is rebuilt.
    if (answer.kind === "position") {
      entry.position = answer.position === "bottom" ? "bottom" : "top";
      return;
    }
    if (answer.kind === "picked" && entry.picked) answer = { ...answer, ...entry.picked };
    settle(answer);
  };
  entry.onInspected = async (backendNodeId) => {
    try {
      const outcome = await pickedByBrowser(tabId, backendNodeId);
      if (outcome?.done === false) {
        // A note: the element is chosen, the sentence comes next through the banner.
        entry.phase = "input";
        entry.picked = { ref: outcome.ref, description: outcome.description };
        await disarmInspect(tabId);
        return;
      }
      if (outcome?.done) {
        settle({ kind: "picked", ref: outcome.ref, description: outcome.description });
        return;
      }
      if (outcome?.cancelled) return;
    } catch {}
    // A click on the banner itself, or a node that could not be resolved: keep picking.
    if (entry.phase === "picking") armInspect(tabId).catch(() => {});
  };

  const show = () => callPage(tabId, "userUi.show", { id: entry.id, mode, message, labels: labels(who), picker: entry.picker, position: entry.position }, { timeoutMs: 5000 });
  const keepShown = async () => {
    const state = await show();
    if (state?.phase) entry.phase = state.phase;
    if (state?.phase === "picking" && entry.picker === "browser" && state.fresh) {
      try {
        await armInspect(tabId);
      } catch {
        entry.picker = "page";
        await show();
      }
    }
  };

  let timer = null;
  let poller = null;
  let onAbort = null;
  let onClosed = null;
  try {
    await addBinding(tabId);
    await keepShown();
    onShown?.();
    if (ASK_MODES.has(mode)) askChanged({ type: "added", ask: publicAsk(entry) });
    const stopped = new Promise((resolve, reject) => {
      timer = setTimeout(() => resolve({ kind: "timeout" }), timeoutMs);
      onAbort = () => reject(fail("cancelled", "The request was cancelled."));
      if (signal?.aborted) onAbort();
      signal?.addEventListener("abort", onAbort, { once: true });
      onClosed = (closedId) => {
        if (closedId === tabId) reject(fail("tab_not_found", `Tab ${tabId} was closed while waiting for the user.`));
      };
      chrome.tabs.onRemoved.addListener(onClosed);
    });
    let busy = false;
    poller = setInterval(() => {
      if (busy) return;
      busy = true;
      // A navigation loses the banner with its document; a failure here is that navigation in progress.
      keepShown()
        .catch(() => {})
        .finally(() => (busy = false));
    }, KEEP_SHOWN_MS);
    return await Promise.race([answered, stopped]);
  } finally {
    clearTimeout(timer);
    clearInterval(poller);
    signal?.removeEventListener("abort", onAbort);
    if (onClosed) chrome.tabs.onRemoved.removeListener(onClosed);
    shown.delete(tabId);
    if (ASK_MODES.has(mode)) askChanged({ type: "resolved", id: entry.id, outcome: { kind: outcome.kind, ...(outcome.kind === "text" ? { text: String(outcome.text ?? "").slice(0, MAX_TEXT) } : {}), ...(outcome.kind === "picked" ? { description: String(outcome.description ?? "") } : {}) } });
    if (entry.picker === "browser") await disarmInspect(tabId);
    await callPage(tabId, "userUi.hide", { id: entry.id }, { timeoutMs: 3000 }).catch(() => {});
  }
}

/** Bring the tab forward: the person is needed there. */
async function bringForward(tabId) {
  try {
    const tab = await chrome.tabs.update(tabId, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
  } catch {}
}

// ---------------------------------------------------------------------------
// Pointing from the side panel or the shortcut

/** The session the tab belongs to, or null. */
export function sessionOfTab(tabId) {
  const entry = sessions.listSessions().find((candidate) => candidate.tabIds.includes(tabId));
  return entry ? sessions.getSession(entry.id) : null;
}

/** Whether a banner is up on the tab (asking, or pointing). */
export const isShowing = (tabId) => shown.has(tabId);

/**
 * Start pointing on `tabId` (a tab of some session): the person picks an
 * element and may add a sentence; that becomes a note on the session.
 * Resolves once the banner is up; the pick goes on without the caller.
 */
export async function startPointing(tabId) {
  const session = sessionOfTab(tabId);
  if (!session) throw fail("not_found", "This tab is not one an agent session works in.");
  if (session.stopped) throw sessions.stoppedError();
  if (shown.has(tabId)) throw fail("invalid_params", "Something is already being asked in this tab.");
  await sessions.requireTab(session, tabId, { checkPolicy: false });
  await bringForward(tabId);
  let shownNow;
  const up = new Promise((resolve) => (shownNow = resolve));
  const run = runBanner(tabId, { mode: "note", message: "", who: whoOf(session), sessionId: session.id, timeoutMs: NOTE_PICK_MS, signal: session.controller.signal, onShown: shownNow });
  run.then(
    (answer) => {
      if (answer.kind === "note" && answer.ref) return addNote(session, tabId, answer);
    },
    () => {},
  );
  // Resolve once the banner is on the page; a run that fails before that fails this call.
  await Promise.race([up, run.then(() => {})]);
  return { started: true, sessionId: session.id };
}

// ---------------------------------------------------------------------------
// Methods

const clampAsk = (value) => (Number.isFinite(value) ? Math.min(MAX_ASK_MS, Math.max(MIN_ASK_MS, Math.round(value))) : DEFAULT_ASK_MS);

export default {
  async "user.ask"(session, { message, expect = "continue", timeoutMs, tabId }, { signal }) {
    if (typeof message !== "string" || !message.trim()) throw invalidParams("user.ask needs a message saying what you need from the user.");
    if (!["continue", "text", "element"].includes(expect)) throw invalidParams('expect must be "continue", "text" or "element".');
    const timeout = clampAsk(timeoutMs);
    const tab = await sessions.requireTab(session, tabId, { signal });
    await bringForward(tab.tabId);
    const answer = await runBanner(tab.tabId, { mode: expect, message: message.trim().slice(0, MAX_TEXT), who: whoOf(session), sessionId: session.id, timeoutMs: timeout, signal });
    if (answer.kind === "timeout") {
      throw fail("timeout", `The user did not answer within ${Math.round(timeout / 1000)} s. The question is no longer shown. Ask in the conversation what they want, or ask again with a longer timeout_ms.`);
    }
    const page = await sessions.describe(session, tab).catch(() => ({}));
    const result = { url: page.url ?? "", title: page.title ?? "" };
    if (answer.kind === "cancel") Object.assign(result, { answer: null, cancelled: true });
    else if (answer.kind === "continue") result.answer = "continue";
    else if (answer.kind === "text") result.answer = String(answer.text ?? "").slice(0, MAX_TEXT);
    else if (answer.kind === "picked") Object.assign(result, { answer: answer.description ?? "", element: { ref: answer.ref, description: answer.description ?? "" } });
    if (page.newTabs?.length) result.newTabs = page.newTabs;
    if (page.alerts?.length) result.alerts = page.alerts;
    const taken = takeNotes(session);
    if (taken.length) result.notes = taken;
    return result;
  },
};
