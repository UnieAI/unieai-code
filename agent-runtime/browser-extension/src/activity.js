// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * activity.js — what each browser session did, as short lines the side
 * panel shows next to the agent's own output ("opened localhost:3000",
 * "clicked button "Sign in"", "2 console errors").
 *
 * On the uac engine a browser tool call reaches the panel only as a command
 * item with the tool's name, so the extension is the one place that knows
 * what was done: it records each request it executed for a session. The
 * record is taken around `dispatch` (method, params, final result or error,
 * time) and from an action hook (`registerActionHook`: which tab, where it
 * ended up, whether it navigated); tool behaviour is untouched.
 *
 * Nothing typed into the page is recorded: `fill` and `keyboard` lines say
 * how many fields or which key, never the text.
 *
 * Per session the newest MAX_ENTRIES entries are kept, and the records of
 * the last MAX_CLOSED closed sessions stay so the panel can show what a
 * finished task did. Records are mirrored to chrome.storage.session, which
 * outlives a service worker restart (sessions do not: a new one starts, and
 * the panel groups both by their thread).
 *
 * Entry: { seq, at, sessionId, threadId, method, kind, text, args, target?, url?,
 *          title?, tabId?, navigated?, issues: { console, exceptions,
 *          requests, other, lines }, status: "running" | "ok" | "error",
 *          error?: { code, message }, durationMs? }
 */
import { registerActionHook } from "./sessions.js";

const MAX_ENTRIES = 200;
const MAX_CLOSED = 20;
const MAX_LINE = 240;
const PERSIST_DELAY_MS = 500;
const STORAGE_KEY = "panelActivity";
/** Reads of the session's own state, not actions on a page. */
const UNRECORDED = new Set(["session.info", "tabs.list"]);

/** sessionId -> { sessionId, threadId, label, openedAt, closedAt, entries } */
const records = new Map();
/** sessionId -> what the last settled action reported (the action hook) */
const lastSettle = new Map();
const listeners = new Set();
let seq = 0;
let persistTimer = null;

const cut = (text, max = MAX_LINE) => {
  const flat = String(text ?? "").replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

/** `localhost:3000/login` for `http://localhost:3000/login?x=1`. */
export function shortUrl(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "about:") return url;
    const pathname = parsed.pathname === "/" ? "" : parsed.pathname;
    return cut(`${parsed.host}${pathname}`, 80);
  } catch {
    return cut(url, 80);
  }
}

/** `button "Sign in"` from `button "Sign in" [ref=e6]`. */
const targetName = (target) => cut(String(target ?? "").replace(/\s*\[ref=[^\]]*\]\s*$/, ""), 120);

/** Counts of the issue lines an action reported, by kind (issues.js wording). */
export function summarizeIssues(lines) {
  const summary = { console: 0, exceptions: 0, requests: 0, other: 0, lines: [] };
  for (const line of Array.isArray(lines) ? lines : []) {
    const text = String(line);
    const times = Number(text.match(/\(×(\d+)\)/)?.[1] ?? 1);
    if (/^Console error:/.test(text)) summary.console += times;
    else if (/^Request failed:/.test(text)) summary.requests += times;
    else if (/^Uncaught|Error\b/.test(text) && !/^\d+ more problem/.test(text)) summary.exceptions += times;
    else if (!/^\d+ more problem/.test(text)) summary.other += 1;
    if (summary.lines.length < 5) summary.lines.push(cut(text));
  }
  return summary;
}

/**
 * The line for one request: `{ kind, text, target?, args }`. Never includes
 * what was typed. `text` is the English line; `args` holds the same facts by
 * name (`action`, `where`, `verb`, `count`, `submitted`, `key`, `width`,
 * `height`, `accepted`, `message`), so the side panel can word the line in
 * the user's language.
 */
export function describeAction(method, params = {}, result = {}) {
  const url = result?.url ?? result?.tab?.url ?? params?.url ?? "";
  switch (method) {
    case "page.navigate": {
      const action = params?.action ?? "goto";
      if (action === "back") return { kind: "navigate", text: "went back", args: { action: "back" } };
      if (action === "forward") return { kind: "navigate", text: "went forward", args: { action: "forward" } };
      if (action === "reload") return { kind: "navigate", text: "reloaded the page", args: { action: "reload" } };
      return { kind: "navigate", text: `opened ${shortUrl(url)}`, args: { action: "open", where: shortUrl(url) } };
    }
    case "tabs.new":
      return { kind: "navigate", text: url ? `opened ${shortUrl(url)} in a new tab` : "opened a new tab", args: { action: "newTab", where: url ? shortUrl(url) : "" } };
    case "tabs.select":
      return { kind: "tab", text: "switched tabs", args: { action: "select" } };
    case "tabs.close":
      return { kind: "tab", text: "closed a tab", args: { action: "close" } };
    case "tabs.useActive":
      return { kind: "tab", text: "took over your tab", args: { action: "useActive" } };
    case "page.click": {
      const verb = ["hover", "double", "right"].includes(params?.kind) ? params.kind : "click";
      const words = { hover: "hovered over", double: "double-clicked", right: "right-clicked", click: "clicked" }[verb];
      const target = result?.target ? targetName(result.target) : params?.text ? `"${cut(params.text, 80)}"` : params?.ref ? params.ref : params?.x !== undefined ? `at ${params.x},${params.y}` : "";
      return { kind: "click", text: target ? `${words} ${target}` : words, ...(result?.target ? { target: targetName(result.target) } : {}), args: { verb, where: target } };
    }
    case "page.fill": {
      const count = Array.isArray(params?.fields) ? params.fields.length : 0;
      return { kind: "fill", text: `filled ${count} field${count === 1 ? "" : "s"}${params?.submit ? " and submitted" : ""}`, args: { count, submitted: Boolean(params?.submit) } };
    }
    case "page.keyboard":
      return params?.press ? { kind: "keyboard", text: `pressed ${cut(params.press, 40)}`, args: { key: cut(params.press, 40) } } : { kind: "keyboard", text: "typed text", args: {} };
    case "page.scroll":
      return { kind: "scroll", text: "scrolled", args: {} };
    case "page.waitFor":
      return { kind: "wait", text: "waited for the page", args: {} };
    case "page.snapshot":
    case "page.text":
      return { kind: "read", text: "read the page", args: { action: "read" } };
    case "page.screenshot":
      return { kind: "read", text: "took a screenshot", args: { action: "screenshot" } };
    case "page.inspect":
      return { kind: "read", text: "inspected an element", args: { action: "inspect" } };
    case "page.evaluate":
      return { kind: "script", text: "ran a script in the page", args: {} };
    case "page.console":
      return { kind: "read", text: "read the console", args: { action: "console" } };
    case "page.network":
      return { kind: "read", text: "read the network requests", args: { action: "network" } };
    case "page.handleDialog":
      return { kind: "dialog", text: params?.accept ? "accepted a dialog" : "dismissed a dialog", args: { accepted: Boolean(params?.accept) } };
    case "page.setViewport":
      return params?.reset ? { kind: "viewport", text: "reset the window size", args: { action: "reset" } } : { kind: "viewport", text: `set the window to ${params?.width ?? "?"}×${params?.height ?? "?"}`, args: { action: "set", width: params?.width ?? null, height: params?.height ?? null } };
    case "user.ask":
      return { kind: "ask", text: `asked you: ${cut(params?.message, 120)}`, args: { message: cut(params?.message, 120) } };
    default:
      return { kind: "other", text: method, args: {} };
  }
}

function changed(entry) {
  for (const listener of [...listeners]) {
    try {
      listener(entry);
    } catch {}
  }
  schedulePersist();
}

/** Call `listener(entry)` when an entry is added or finished. Returns the unsubscribe function. */
export function onActivity(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function recordFor(sessionId, session) {
  let record = records.get(sessionId);
  if (!record) {
    record = { sessionId, threadId: session?.client?.thread ?? null, label: session?.client?.label ?? null, openedAt: Date.now(), closedAt: null, entries: [] };
    records.set(sessionId, record);
  }
  return record;
}

/** A session opened: start its record (the host's client info names its thread). */
export function sessionOpened(sessionId, client = {}) {
  const record = recordFor(sessionId, { client });
  record.threadId = typeof client?.thread === "string" ? client.thread : record.threadId;
  record.label = client?.label ?? record.label;
  record.closedAt = null;
}

/** A session closed: keep its record among the last MAX_CLOSED. */
export function sessionClosed(sessionId) {
  const record = records.get(sessionId);
  lastSettle.delete(sessionId);
  if (!record) return;
  record.closedAt = Date.now();
  const closed = [...records.values()].filter((entry) => entry.closedAt).sort((a, b) => a.closedAt - b.closedAt);
  for (const old of closed.slice(0, Math.max(0, closed.length - MAX_CLOSED))) records.delete(old.sessionId);
  schedulePersist();
}

/**
 * `dispatch` with every request recorded. Same arguments, same result, same
 * errors: the record is a side effect.
 */
export function observe(dispatch, getSession) {
  return async (sessionId, method, params, ctx) => {
    if (UNRECORDED.has(method)) return dispatch(sessionId, method, params, ctx);
    const session = getSession(sessionId);
    const record = recordFor(sessionId, session);
    const started = Date.now();
    const entry = { seq: ++seq, at: started, sessionId, threadId: record.threadId, method, ...describeAction(method, params, {}), status: "running", issues: summarizeIssues([]) };
    record.entries.push(entry);
    if (record.entries.length > MAX_ENTRIES) record.entries.splice(0, record.entries.length - MAX_ENTRIES);
    lastSettle.delete(sessionId);
    changed(entry);
    try {
      const result = await dispatch(sessionId, method, params, ctx);
      const settle = lastSettle.get(sessionId);
      Object.assign(entry, describeAction(method, params, result), {
        status: "ok",
        durationMs: Date.now() - started,
        url: result?.url ?? result?.tab?.url ?? settle?.url ?? null,
        title: cut(result?.title ?? result?.tab?.title ?? settle?.title ?? "", 120) || null,
        tabId: settle?.tabId ?? result?.tab?.tabId ?? null,
        navigated: Boolean(result?.navigated ?? settle?.navigated),
        issues: summarizeIssues(result?.issues),
      });
      changed(entry);
      return result;
    } catch (error) {
      Object.assign(entry, { status: "error", durationMs: Date.now() - started, error: { code: error?.code ?? "internal", message: cut(error?.message, 200) } });
      changed(entry);
      throw error;
    }
  };
}

registerActionHook({
  name: "panel-activity",
  after(session, tab, result, info) {
    lastSettle.set(session.id, { tabId: tab.tabId, url: result.url ?? null, title: result.title ?? null, navigated: Boolean(result.navigated), kind: info?.kind ?? "action" });
  },
});

/**
 * Entries, oldest first: of one session, of every session serving a thread,
 * or all; only those after `sinceSeq` when given.
 */
export function list({ sessionId = null, threadId = null, sinceSeq = 0, limit = MAX_ENTRIES } = {}) {
  const out = [];
  for (const record of records.values()) {
    if (sessionId && record.sessionId !== sessionId) continue;
    if (threadId && record.threadId !== threadId) continue;
    for (const entry of record.entries) if (entry.seq > sinceSeq) out.push(entry);
  }
  out.sort((a, b) => a.at - b.at || a.seq - b.seq);
  return out.slice(-limit);
}

/** The records without their entries: which sessions served which thread. */
export const sessions = () => [...records.values()].map(({ entries, ...rest }) => ({ ...rest, count: entries.length }));

function schedulePersist() {
  if (persistTimer || !globalThis.chrome?.storage?.session) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    chrome.storage.session.set({ [STORAGE_KEY]: { seq, records: [...records.values()] } }).catch(() => {});
  }, PERSIST_DELAY_MS);
}

/** Load what an earlier service worker recorded; sessions it had are closed now. */
export async function restore() {
  try {
    const stored = (await chrome.storage.session.get(STORAGE_KEY))?.[STORAGE_KEY];
    if (!stored || !Array.isArray(stored.records)) return;
    seq = Math.max(seq, Number(stored.seq) || 0);
    for (const record of stored.records) {
      if (!record?.sessionId || records.has(record.sessionId)) continue;
      // Session ids restart with the host; keep the old record under its own key.
      const key = `old:${record.sessionId}:${record.openedAt}`;
      const entries = (record.entries ?? []).map((entry) => (entry.status === "running" ? { ...entry, status: "error", error: { code: "interrupted", message: "The extension restarted." } } : entry));
      records.set(key, { ...record, sessionId: key, closedAt: record.closedAt ?? Date.now(), entries });
    }
  } catch {}
}
