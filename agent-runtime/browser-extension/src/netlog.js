// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * netlog.js — per tab, from the moment the debugger attached: the newest 500
 * console entries (`Runtime.consoleAPICalled`, `Runtime.exceptionThrown`,
 * `Log.entryAdded`) and the newest 500 requests (`Network.*`), each with a
 * `dropped` count of what fell off. `page.console`, `page.network` and the
 * `issues` hook read them.
 *
 * Every entry carries `seq`, and a request also `doneSeq` once its outcome
 * (response status or failure) is known, from one counter per tab, so a mark
 * taken before an action tells what happened since.
 *
 * The stores subscribe through cdp.onEvent next to other listeners and only
 * read events. A store is dropped when its tab closes, and emptied when the
 * tab is handed to a new session (`storeFor` sees a different tab state).
 */
import * as cdp from "./cdp.js";

export const MAX_ENTRIES = 500;
const MAX_TEXT = 2000;
const MAX_FRAMES = 3;

/** tabId -> Store */
const stores = new Map();

function newStore() {
  return {
    seq: 0,
    console: [],
    consoleDropped: 0,
    /** requestId -> entry, in the order the requests started. */
    requests: new Map(),
    networkDropped: 0,
    nextShortId: 1,
    /** short id (n12) -> CDP requestId */
    byShortId: new Map(),
    owner: null,
  };
}

function storeOf(tabId) {
  let store = stores.get(tabId);
  if (!store) {
    store = newStore();
    stores.set(tabId, store);
  }
  return store;
}

/**
 * The store of `tab` (a sessions.js tab state). A tab state that is not the
 * one the store last saw means the tab was released and taken again: what
 * was recorded before belongs to the earlier session and is dropped.
 */
export function storeFor(tab) {
  const store = storeOf(tab.tabId);
  if (store.owner && store.owner !== tab) {
    const fresh = newStore();
    fresh.seq = store.seq;
    fresh.nextShortId = store.nextShortId;
    stores.set(tab.tabId, fresh);
    fresh.owner = tab;
    return fresh;
  }
  store.owner = tab;
  return store;
}

export function forgetStore(tabId) {
  stores.delete(tabId);
}

export function clearConsole(store) {
  store.console = [];
  store.consoleDropped = 0;
}

export function clearNetwork(store) {
  store.requests.clear();
  store.byShortId.clear();
  store.networkDropped = 0;
}

// ---------------------------------------------------------------------------
// Console

const cut = (text, max = MAX_TEXT) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** One remote object as console text, the way DevTools prints it on one line. */
export function remoteText(object) {
  if (!object) return "";
  if (object.type === "string") return object.value ?? "";
  if (object.unserializableValue) return object.unserializableValue;
  if (object.type === "undefined") return "undefined";
  if (object.subtype === "null") return "null";
  if ("value" in object && object.type !== "object") return String(object.value);
  if (object.preview) return previewText(object.preview);
  if (object.subtype === "error" && object.description) return object.description;
  return object.description ?? object.className ?? object.type ?? "";
}

function previewText(preview) {
  const props = (preview.properties ?? []).map((prop) => {
    const value = prop.type === "string" ? JSON.stringify(prop.value ?? "") : prop.value ?? prop.type;
    return preview.subtype === "array" ? String(value) : `${prop.name}: ${value}`;
  });
  const more = preview.overflow ? ", …" : "";
  if (preview.subtype === "error") return preview.description ?? "Error";
  if (preview.subtype === "array") return `[${props.join(", ")}${more}]`;
  if (preview.subtype === "node") return preview.description ?? "node";
  const name = preview.description && preview.description !== "Object" ? `${preview.description} ` : "";
  return `${name}{${props.join(", ")}${more}}`;
}

/** console.log's arguments as one text: printf-style substitutions in the first string, the rest joined by spaces. */
export function consoleArgsText(args = []) {
  if (!args.length) return "";
  const rest = [...args];
  let head = "";
  if (rest[0]?.type === "string" && /%[sdifoOc]/.test(rest[0].value ?? "")) {
    const format = rest.shift().value;
    head = format.replace(/%([sdifoOc%])/g, (whole, kind) => {
      if (kind === "%") return "%";
      if (kind === "c") {
        rest.shift();
        return "";
      }
      if (!rest.length) return whole;
      const arg = rest.shift();
      if (kind === "d" || kind === "i") return String(Math.trunc(Number(arg.value ?? arg.description)));
      if (kind === "f") return String(Number(arg.value ?? arg.description));
      return remoteText(arg);
    });
  }
  return [head, ...rest.map(remoteText)].filter((part, index) => index > 0 || part !== "").join(" ");
}

const frameOf = (frame) => ({ url: frame.url ?? "", line: (frame.lineNumber ?? 0) + 1, col: (frame.columnNumber ?? 0) + 1, fn: frame.functionName ?? "" });

function topFrames(stackTrace) {
  const frames = [];
  for (let trace = stackTrace; trace && frames.length < MAX_FRAMES; trace = trace.parent) {
    for (const frame of trace.callFrames ?? []) {
      if (frames.length >= MAX_FRAMES) break;
      frames.push(frameOf(frame));
    }
  }
  return frames;
}

const CONSOLE_LEVEL = { error: "error", assert: "error", warning: "warning", warn: "warning", debug: "debug", verbose: "debug" };

function pushConsole(tabId, entry) {
  const store = storeOf(tabId);
  entry.seq = ++store.seq;
  entry.ts ??= Date.now();
  entry.text = cut(entry.text ?? "");
  store.console.push(entry);
  if (store.console.length > MAX_ENTRIES) {
    store.console.splice(0, store.console.length - MAX_ENTRIES);
    store.consoleDropped++;
  }
}

function onConsoleApi(tabId, params) {
  let text = consoleArgsText(params.args);
  if (params.type === "assert") text = `Assertion failed${text ? `: ${text}` : ""}`;
  const frames = topFrames(params.stackTrace);
  pushConsole(tabId, {
    source: "console",
    level: CONSOLE_LEVEL[params.type] ?? "info",
    text,
    url: frames[0]?.url || undefined,
    line: frames[0]?.line,
    col: frames[0]?.col,
    frames,
    ts: params.timestamp ? Math.round(params.timestamp) : undefined,
  });
}

function onException(tabId, params) {
  const details = params.exceptionDetails ?? {};
  const exception = details.exception;
  let message;
  if (exception?.subtype === "error" || exception?.className) message = (exception.description ?? "").split("\n")[0];
  else if (exception) message = remoteText(exception);
  const lead = (details.text ?? "Uncaught").trim();
  const text = message ? (lead && !message.startsWith(lead) ? `${lead} ${message}` : message) : lead;
  const frames = topFrames(details.stackTrace);
  const url = details.url || frames[0]?.url;
  pushConsole(tabId, {
    source: "exception",
    level: "error",
    text,
    url: url || undefined,
    line: details.url ? (details.lineNumber ?? 0) + 1 : frames[0]?.line,
    col: details.url ? (details.columnNumber ?? 0) + 1 : frames[0]?.col,
    frames,
    ts: params.timestamp ? Math.round(params.timestamp) : undefined,
  });
}

function onLogEntry(tabId, params) {
  const entry = params.entry ?? {};
  const frames = topFrames(entry.stackTrace);
  pushConsole(tabId, {
    source: entry.source === "network" ? "network" : "log",
    level: CONSOLE_LEVEL[entry.level] ?? "info",
    text: entry.text ?? "",
    url: entry.url || frames[0]?.url || undefined,
    line: entry.lineNumber !== undefined ? entry.lineNumber + 1 : frames[0]?.line,
    col: frames[0]?.col,
    frames,
    ts: entry.timestamp ? Math.round(entry.timestamp) : undefined,
  });
}

// ---------------------------------------------------------------------------
// Network

function onRequest(tabId, params) {
  const store = storeOf(tabId);
  const known = store.requests.get(params.requestId);
  if (known && params.redirectResponse) {
    // A redirect reuses the requestId: the entry follows it to the new URL.
    known.redirects = (known.redirects ?? 0) + 1;
    known.url = params.request?.url ?? known.url;
    known.requestHeaders = params.request?.headers ?? known.requestHeaders;
    return;
  }
  if (known) return;
  const entry = {
    id: `n${store.nextShortId++}`,
    requestId: params.requestId,
    seq: ++store.seq,
    doneSeq: 0,
    method: params.request?.method ?? "GET",
    url: params.request?.url ?? "",
    type: params.type ?? "Other",
    frameId: params.frameId,
    loaderId: params.loaderId,
    ts: params.wallTime ? Math.round(params.wallTime * 1000) : Date.now(),
    start: params.timestamp,
    requestHeaders: params.request?.headers ?? {},
    hasPostData: Boolean(params.request?.hasPostData),
    postData: typeof params.request?.postData === "string" ? params.request.postData.slice(0, 2000) : undefined,
    failed: false,
  };
  store.requests.set(params.requestId, entry);
  store.byShortId.set(entry.id, params.requestId);
  if (store.requests.size > MAX_ENTRIES) {
    const [oldest, old] = store.requests.entries().next().value;
    store.requests.delete(oldest);
    store.byShortId.delete(old.id);
    store.networkDropped++;
  }
}

function onResponse(tabId, params) {
  const entry = stores.get(tabId)?.requests.get(params.requestId);
  if (!entry) return;
  const response = params.response ?? {};
  entry.status = response.status;
  entry.statusText = response.statusText ?? "";
  entry.mimeType = response.mimeType ?? "";
  entry.responseHeaders = response.headers ?? {};
  entry.fromCache = Boolean(response.fromDiskCache || response.fromServiceWorker || response.fromPrefetchCache);
  if (params.type) entry.type = params.type;
  entry.doneSeq = ++stores.get(tabId).seq;
}

function onFinished(tabId, params) {
  const entry = stores.get(tabId)?.requests.get(params.requestId);
  if (!entry) return;
  entry.sizeBytes = Math.round(params.encodedDataLength ?? 0);
  if (entry.start && params.timestamp) entry.durationMs = Math.round((params.timestamp - entry.start) * 1000);
  entry.finished = true;
}

function onFailed(tabId, params) {
  const store = stores.get(tabId);
  const entry = store?.requests.get(params.requestId);
  if (!entry) return;
  entry.failed = true;
  entry.errorText = params.errorText || (params.blockedReason ? `blocked: ${params.blockedReason}` : "failed");
  entry.canceled = Boolean(params.canceled);
  if (params.blockedReason) entry.blockedReason = params.blockedReason;
  if (params.type) entry.type = params.type;
  if (entry.start && params.timestamp) entry.durationMs = Math.round((params.timestamp - entry.start) * 1000);
  entry.doneSeq = ++store.seq;
}

cdp.onEvent((tabId, method, params) => {
  switch (method) {
    case "Runtime.consoleAPICalled":
      return onConsoleApi(tabId, params);
    case "Runtime.exceptionThrown":
      return onException(tabId, params);
    case "Log.entryAdded":
      return onLogEntry(tabId, params);
    case "Network.requestWillBeSent":
      return onRequest(tabId, params);
    case "Network.responseReceived":
      return onResponse(tabId, params);
    case "Network.loadingFinished":
      return onFinished(tabId, params);
    case "Network.loadingFailed":
      return onFailed(tabId, params);
  }
});

cdp.onDetach((tabId, reason) => {
  if (reason === "target_closed") forgetStore(tabId);
});

chrome.tabs.onRemoved.addListener((tabId) => forgetStore(tabId));
chrome.tabs.onReplaced.addListener((_added, removed) => forgetStore(removed));

/** The CDP requestId for a short id (`n12`) or a CDP id, or null. */
export function lookupRequest(store, id) {
  const requestId = store.byShortId.get(id) ?? (store.requests.has(id) ? id : null);
  return requestId ? store.requests.get(requestId) ?? null : null;
}
