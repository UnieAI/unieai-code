// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * issues.js — the `issues` field of action, navigate and tabs.new results:
 * problems seen since the action began, one line each, most important
 * first, nothing at all when the page is fine.
 *
 * From the stores (netlog.js): uncaught exceptions and console errors
 * (deduplicated with a count, with the location of the first stack frame
 * that is not library code), requests that failed or answered 4xx/5xx.
 * From the page (page/devtools.js `devtoolsHealth`): a framework error
 * overlay, images that did not load, horizontal overflow of the document.
 * Those three describe the page's state rather than events, so each is
 * reported once per document and again only when it changes.
 *
 * Bounded to MAX_LINES lines and MAX_CHARS characters; the page check has
 * its own short timeout so the hook stays well inside the 2 s hook limit.
 */
import { callPage } from "./page-world.js";
import { registerActionHook } from "./sessions.js";
import { storeFor } from "./netlog.js";

const MAX_LINES = 8;
const MAX_CHARS = 1200;
const MAX_LINE = 240;
const PAGE_CHECK_TIMEOUT_MS = 800;

/** tab state -> { console, network } seq marks taken in `before` */
const marks = new WeakMap();
/** tab state -> { loaderId, keys: Set } state issues already reported for the document */
const reported = new WeakMap();

const cut = (text, max = MAX_LINE) => {
  const flat = String(text ?? "").replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

/** Script URLs of libraries: their frames are skipped when looking for the app's own location. */
const LIBRARY = /\/node_modules\/|\/\.vite\/deps\/|\/@vite\/client|\/@react-refresh|\/_next\/static\/chunks\/(?:framework|main|webpack|polyfills)|react-dom[.-]|\/react\.development|\/vue\.runtime|chunk-[A-Z0-9]{6,}\.js|^chrome-extension:|^extensions::|^node:|^<anonymous>/;

const isLibrary = (url) => !url || LIBRARY.test(url);

/** `url:line:col` of the first frame that is the app's own code, else of the first frame. */
export function locationOf(entry) {
  const frames = entry.frames ?? [];
  const own = frames.find((frame) => !isLibrary(frame.url)) ?? (entry.url && !isLibrary(entry.url) ? { url: entry.url, line: entry.line, col: entry.col } : null) ?? frames[0] ?? (entry.url ? { url: entry.url, line: entry.line, col: entry.col } : null);
  if (!own?.url) return "";
  return `${own.url}${own.line ? `:${own.line}${own.col ? `:${own.col}` : ""}` : ""}`;
}

export function markStores(tab) {
  const store = storeFor(tab);
  return { seq: store.seq };
}

const pathOf = (url, pageUrl) => {
  try {
    const parsed = new URL(url);
    const page = new URL(pageUrl);
    if (parsed.origin === page.origin) return `${parsed.pathname}${parsed.search}`;
  } catch {}
  return url;
};

const isFavicon = (url) => /\/favicon[^/]*\.(ico|png|svg)(\?|$)/i.test(url) || /\/apple-touch-icon/i.test(url);

/** Console and network lines since `mark`, as `{ rank, text, key }` (lower rank first). */
function eventIssues(tab, mark, { pageUrl, kind }) {
  const store = storeFor(tab);
  const out = [];
  const errors = new Map();
  for (const entry of store.console) {
    if (entry.seq <= mark.seq || entry.level !== "error") continue;
    // Chrome's own "Failed to load resource" lines repeat what the request lines say.
    if (entry.source === "network") continue;
    const where = locationOf(entry);
    const key = `${entry.source === "exception" ? "x" : "c"}|${entry.text}`;
    const known = errors.get(key);
    if (known) known.count++;
    else errors.set(key, { entry, where, count: 1 });
  }
  for (const { entry, where, count } of errors.values()) {
    const times = count > 1 ? ` (×${count})` : "";
    const label = entry.source === "exception" ? "" : "Console error: ";
    const message = cut(entry.text, 180);
    out.push({ rank: entry.source === "exception" ? 1 : 2, text: `${label}${message}${times}${where ? ` at ${where}` : ""}` });
  }

  const requests = new Map();
  for (const entry of store.requests.values()) {
    if (entry.doneSeq <= mark.seq) continue;
    const bad = entry.failed ? !entry.canceled && !/ERR_BLOCKED_BY_CLIENT|ERR_ABORTED/.test(entry.errorText ?? "") : entry.status >= 400;
    if (!bad || isFavicon(entry.url) || /^(data|blob):/.test(entry.url)) continue;
    // The document's own status is in the navigate result already.
    if (entry.type === "Document" && entry.loaderId && entry.loaderId === tab.loaderId && kind !== "action") continue;
    const outcome = entry.failed ? entry.errorText : `${entry.status}${entry.statusText ? ` ${entry.statusText}` : ""}`;
    const key = `${entry.method} ${entry.url} ${outcome}`;
    const known = requests.get(key);
    if (known) known.count++;
    else requests.set(key, { entry, outcome, count: 1 });
  }
  for (const { entry, outcome, count } of requests.values()) {
    const type = entry.type && !["XHR", "Fetch", "Document"].includes(entry.type) ? ` (${entry.type.toLowerCase()})` : "";
    const times = count > 1 ? ` (×${count})` : "";
    const rank = entry.failed || entry.status >= 500 ? 3 : 4;
    out.push({ rank, url: entry.url, text: `Request failed: ${entry.method} ${cut(pathOf(entry.url, pageUrl), 160)} → ${outcome}${type}${times} [${entry.id}]` });
  }
  return out;
}

/** State lines from the page check, as `{ rank, text, key }`. */
function stateIssues(health) {
  const out = [];
  const overlay = health?.overlay;
  if (overlay) {
    const parts = [overlay.message, overlay.file ? `in ${overlay.file}` : "", overlay.frame ? `| ${overlay.frame}` : ""].filter(Boolean);
    out.push({ rank: 0, key: `overlay|${overlay.message}|${overlay.file}`, text: `${overlay.kind} error overlay: ${parts.join(" ")}` });
  }
  for (const image of health?.images ?? []) {
    const name = image.alt ? ` "${image.alt}"` : "";
    out.push({ rank: 5, key: `img|${image.src}`, url: image.src, text: `Image did not load: img${name} [ref=${image.ref}] src ${image.src}` });
  }
  const overflow = health?.overflow;
  if (overflow) {
    const culprit = overflow.element ? `; widest element: ${overflow.element.description}, ${overflow.element.width}px wide, right edge at ${overflow.element.right}px` : "";
    out.push({ rank: 6, key: `overflow|${overflow.px}|${overflow.element?.description ?? ""}`, text: `Page scrolls sideways: content is ${overflow.width}px wide in a ${overflow.viewport}px viewport (${overflow.px}px too wide)${culprit}` });
  }
  return out;
}

/** Order, fold image lines into their failed request, and fit the budget. */
export function arrange(items) {
  const requestUrls = new Map(items.filter((item) => item.text.startsWith("Request failed:") && item.url).map((item) => [item.url, item]));
  const kept = [];
  for (const item of items) {
    if (item.key?.startsWith("img|") && requestUrls.has(item.url)) {
      const request = requestUrls.get(item.url);
      request.text = request.text.replace(/ \(image\)/, "").replace(/ \[n\d+\]$/, (id) => ` — ${item.text.replace(/^Image did not load: /, "").replace(/ src .*$/, "")}${id}`);
      continue;
    }
    kept.push(item);
  }
  kept.sort((a, b) => a.rank - b.rank);
  const lines = [];
  let used = 0;
  for (let index = 0; index < kept.length; index++) {
    const text = cut(kept[index].text);
    const left = kept.length - index;
    const lastSlot = lines.length === MAX_LINES - 1 && left > 1;
    if (lastSlot || used + text.length > MAX_CHARS) {
      lines.push(`${left} more problem${left === 1 ? "" : "s"}: see console_messages and network_requests.`);
      break;
    }
    lines.push(text);
    used += text.length;
  }
  return lines;
}

/** State items not yet reported for this document; remembers them. */
function newStateItems(tab, items) {
  let memory = reported.get(tab);
  if (!memory || memory.loaderId !== tab.loaderId) {
    memory = { loaderId: tab.loaderId, keys: new Set() };
    reported.set(tab, memory);
  }
  const fresh = items.filter((item) => !memory.keys.has(item.key));
  memory.keys = new Set(items.map((item) => item.key));
  return fresh;
}

/**
 * The issue lines for `tab` since `mark` (from `markStores`). `pageUrl` lets
 * same-origin request URLs be shown as paths; `kind` is the hook's info.kind.
 */
export async function collectIssues(tab, mark, { pageUrl = "", kind = "action" } = {}) {
  const items = eventIssues(tab, mark, { pageUrl, kind });
  if (!tab.closed && !tab.dialog && tab.attached) {
    try {
      const health = await callPage(tab.tabId, "devtoolsHealth", {}, { timeoutMs: PAGE_CHECK_TIMEOUT_MS });
      items.push(...newStateItems(tab, stateIssues(health)));
    } catch {}
  }
  return arrange(items);
}

registerActionHook({
  name: "issues",
  before(_session, tab) {
    marks.set(tab, markStores(tab));
  },
  async after(_session, tab, result, info) {
    const mark = marks.get(tab) ?? { seq: 0 };
    marks.delete(tab);
    const lines = await collectIssues(tab, mark, { pageUrl: result.url ?? "", kind: info?.kind ?? "action" });
    if (lines.length) result.issues = [...(result.issues ?? []), ...lines];
  },
});
