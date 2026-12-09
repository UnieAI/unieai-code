// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * handlers/devtools.js — page.evaluate, page.console, page.network,
 * page.inspect and page.setViewport. MCP side: src/unieai-browser/tools/devtools.mjs.
 *
 * Importing this module also installs the console/network stores
 * (netlog.js) and the `issues` action hook (issues.js).
 *
 * `inspect` enables the DOM and CSS domains on a tab the first time it is
 * used there (CSS.getMatchedStylesForNode needs both). From then on Chrome
 * reports every stylesheet the page adds or changes to the extension for as
 * long as the debugger stays attached; that is cheap next to the Network and
 * Runtime events every tab already sends, so they are left enabled.
 */
import * as cdp from "../cdp.js";
import { cdpMessage, fail, invalidParams } from "../errors.js";
import { collectIssues, markStores } from "../issues.js";
import { clearConsole, clearNetwork, lookupRequest, MAX_ENTRIES, storeFor } from "../netlog.js";
import { callPage, refToObjectId, releaseObjects } from "../page-world.js";
import * as sessions from "../sessions.js";
import { resolveTarget } from "../targets.js";

const EVALUATE_TIMEOUT_MS = 10_000;
const MAX_VALUE_CHARS = 10_000;
const MAX_BODY_CHARS = 8000;
const DEFAULT_LIMIT = 50;
const OBJECT_GROUP = "unieai-devtools";
const REDACTED_HEADERS = /^(authorization|proxy-authorization|cookie|set-cookie)$/i;

const clampLimit = (value) => (Number.isInteger(value) ? Math.max(1, Math.min(MAX_ENTRIES, value)) : DEFAULT_LIMIT);

/** A case-insensitive matcher for `pattern`: a regular expression when it is one, else plain text. */
function matcher(pattern) {
  if (typeof pattern !== "string" || !pattern) return () => true;
  let regex = null;
  try {
    regex = new RegExp(pattern, "i");
  } catch {}
  const lower = pattern.toLowerCase();
  return (text) => (regex ? regex.test(text) : text.toLowerCase().includes(lower));
}

// ---------------------------------------------------------------------------
// evaluate

/** Serialises the value in the page itself, so DOM nodes, cycles, Maps and functions come back readable. */
const SERIALIZE = `function (limit) {
  const seen = new WeakSet();
  const nodeName = (node) => {
    if (node.nodeType !== 1) return node.nodeName;
    let text = node.localName;
    if (node.id) text += "#" + node.id;
    if (typeof node.className === "string" && node.className.trim()) text += "." + node.className.trim().split(/\\s+/).slice(0, 3).join(".");
    return text;
  };
  const replacer = function (key, value) {
    if (typeof value === "bigint") return value.toString() + "n";
    if (typeof value === "function") return "[function " + (value.name || "anonymous") + "]";
    if (typeof value === "symbol") return value.toString();
    if (value && typeof value === "object") {
      if (typeof Node !== "undefined" && value instanceof Node) return "[" + nodeName(value) + "]";
      if (typeof Window !== "undefined" && value instanceof Window) return "[Window]";
      if (seen.has(value)) return "[already shown]";
      seen.add(value);
      if (value instanceof Error) return { name: value.name, message: value.message, stack: String(value.stack || "").split("\\n").slice(0, 4).join("\\n") };
      if (value instanceof Map) return { "[Map]": Array.from(value.entries()).slice(0, 200) };
      if (value instanceof Set) return { "[Set]": Array.from(value).slice(0, 200) };
    }
    return value;
  };
  let text = JSON.stringify(this, replacer, 2);
  if (text === undefined) text = String(this);
  if (text.length > limit * 4) text = JSON.stringify(this, replacer);
  return text.length > limit ? text.slice(0, limit + 1) : text;
}`;

function primitiveText(result) {
  if (result.type === "undefined") return "undefined";
  if (result.unserializableValue) return result.unserializableValue;
  if (result.type === "string") return JSON.stringify(result.value);
  if (result.type === "bigint") return result.description ?? `${result.value}n`;
  if (result.type === "symbol" || result.type === "function") return result.description ?? result.type;
  if (result.subtype === "null") return "null";
  return JSON.stringify(result.value);
}

function exceptionText(details) {
  const description = details.exception?.description;
  if (description) return description.split("\n").slice(0, 6).join("\n");
  if (details.exception && "value" in details.exception) return `${details.text ?? "Uncaught"} ${JSON.stringify(details.exception.value)}`;
  return details.text ?? "The expression threw an exception.";
}

async function evaluate(session, { expression, timeoutMs, tabId }, { signal }) {
  if (typeof expression !== "string" || !expression.trim()) throw invalidParams("page.evaluate needs an expression, such as document.title.");
  const timeout = Number.isFinite(timeoutMs) ? Math.max(100, Math.min(60_000, Math.round(timeoutMs))) : EVALUATE_TIMEOUT_MS;
  const tab = await sessions.requireTab(session, tabId, { signal });
  const started = Date.now();
  let response;
  try {
    response = await sessions.sendOrDialog(
      tab.tabId,
      "Runtime.evaluate",
      { expression, awaitPromise: true, returnByValue: false, userGesture: true, replMode: false, allowUnsafeEvalBlockedByCSP: true, objectGroup: OBJECT_GROUP, timeout },
      { timeoutMs: timeout + 500, signal },
    );
  } catch (error) {
    // CDP answers a script stopped by `timeout` with a bare "Internal error".
    const stopped = !error?.code && Date.now() - started >= timeout * 0.9;
    if (error?.code === "timeout" || stopped) throw fail("timeout", `The expression did not finish within ${timeout / 1000} s (a promise that never settles, or a long loop). Make it shorter, or pass a larger timeout_ms.`);
    throw error;
  }
  try {
    if (response.interruptedByDialog) {
      throw sessions.dialogOpenError(response.interruptedByDialog);
    }
    if (response.exceptionDetails) {
      const text = exceptionText(response.exceptionDetails);
      if (/Execution was terminated/i.test(text)) throw fail("timeout", `The expression ran longer than ${timeout / 1000} s and was stopped. Make it shorter, or pass a larger timeout_ms.`);
      return { text, isError: true, truncated: false };
    }
    const result = response.result ?? {};
    let text;
    if (result.objectId && result.subtype !== "null") {
      const serialized = await cdp.send(tab.tabId, "Runtime.callFunctionOn", { objectId: result.objectId, functionDeclaration: SERIALIZE, arguments: [{ value: MAX_VALUE_CHARS }], returnByValue: true }, { timeoutMs: 5000, signal });
      text = serialized.exceptionDetails ? result.description ?? result.type : String(serialized.result?.value ?? result.description ?? "");
    } else {
      text = primitiveText(result);
    }
    const truncated = text.length > MAX_VALUE_CHARS;
    return { text: truncated ? text.slice(0, MAX_VALUE_CHARS) : text, isError: false, truncated };
  } finally {
    cdp.send(tab.tabId, "Runtime.releaseObjectGroup", { objectGroup: OBJECT_GROUP }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// console and network

const LEVEL_FILTER = {
  error: (level) => level === "error",
  warning: (level) => level === "error" || level === "warning",
  info: (level) => level !== "debug",
  all: () => true,
};

async function consoleMessages(session, { pattern, level = "all", limit, clear, tabId }, { signal }) {
  if (!LEVEL_FILTER[level]) throw invalidParams('level must be "error", "warning", "info" or "all".');
  const tab = await sessions.requireTab(session, tabId, { signal });
  const store = storeFor(tab);
  const match = matcher(pattern);
  const matching = store.console.filter((entry) => LEVEL_FILTER[level](entry.level) && match(`${entry.text} ${entry.url ?? ""}`));
  const messages = matching.slice(-clampLimit(limit)).map((entry) => ({
    level: entry.level,
    text: entry.text,
    ...(entry.source === "exception" ? { uncaught: true } : {}),
    ...(entry.url ? { url: entry.url, line: entry.line, col: entry.col } : {}),
    ts: entry.ts,
  }));
  const result = { messages, total: matching.length, dropped: store.consoleDropped };
  if (clear) clearConsole(store);
  return result;
}

const publicRequest = (entry) => ({
  id: entry.id,
  method: entry.method,
  url: entry.url,
  ...(entry.status !== undefined ? { status: entry.status } : {}),
  type: entry.type,
  failed: entry.failed,
  ...(entry.failed ? { errorText: entry.errorText } : {}),
  ...(entry.durationMs !== undefined ? { durationMs: entry.durationMs } : {}),
  ...(entry.sizeBytes !== undefined ? { sizeBytes: entry.sizeBytes } : {}),
  ts: entry.ts,
});

function redact(headers = {}) {
  const out = {};
  for (const [name, value] of Object.entries(headers)) out[name] = REDACTED_HEADERS.test(name) ? "[redacted]" : String(value).slice(0, 500);
  return out;
}

/** Password and token fields in a JSON or form body, masked. */
const redactBody = (text) =>
  text
    .replace(/("(?:password|passwd|pwd|secret|token|access_token|refresh_token)"\s*:\s*)"[^"]*"/gi, '$1"[redacted]"')
    .replace(/((?:^|&)(?:password|passwd|pwd|secret|token|access_token|refresh_token)=)[^&]*/gi, "$1[redacted]");

const TEXTUAL = /^(text\/|application\/(json|javascript|ecmascript|xml|xhtml\+xml|x-www-form-urlencoded|graphql|ld\+json|manifest\+json)|image\/svg\+xml)|\+json|\+xml/i;

async function requestDetail(tab, store, id, signal) {
  const entry = lookupRequest(store, id);
  if (!entry) throw fail("not_found", `No request ${id} is recorded for this tab (it may have been cleared, or dropped as older than the newest ${MAX_ENTRIES}). List them with network_requests first.`);
  const detail = {
    request: { ...publicRequest(entry), ...(entry.statusText ? { statusText: entry.statusText } : {}), ...(entry.mimeType ? { mimeType: entry.mimeType } : {}), requestHeaders: redact(entry.requestHeaders) },
  };
  if (entry.postData) detail.request.postData = redactBody(entry.postData);
  if (entry.responseHeaders) detail.responseHeaders = redact(entry.responseHeaders);
  if (entry.failed || entry.status === undefined) return detail;
  try {
    const { body = "", base64Encoded = false } = await cdp.send(tab.tabId, "Network.getResponseBody", { requestId: entry.requestId }, { timeoutMs: 5000, signal });
    let text = body;
    let encoded = base64Encoded;
    if (base64Encoded && TEXTUAL.test(entry.mimeType ?? "")) {
      try {
        text = new TextDecoder().decode(Uint8Array.from(atob(body), (ch) => ch.charCodeAt(0)));
        encoded = false;
      } catch {}
    }
    if (encoded) {
      detail.body = { text: "", base64Encoded: true, truncated: false, note: `binary ${entry.mimeType || "data"}, ${Math.round((body.length * 3) / 4)} bytes; not shown` };
    } else {
      const truncated = text.length > MAX_BODY_CHARS;
      const shown = truncated ? text.slice(0, MAX_BODY_CHARS) : text;
      detail.body = { text: redactBody(shown), base64Encoded: false, truncated, shownChars: shown.length, totalChars: text.length };
    }
  } catch (error) {
    detail.body = { text: "", base64Encoded: false, truncated: false, note: `the body is not available: ${cdpMessage(error)}` };
  }
  return detail;
}

async function networkRequests(session, { pattern, onlyFailed, limit, clear, requestId, tabId }, { signal }) {
  const tab = await sessions.requireTab(session, tabId, { signal });
  const store = storeFor(tab);
  if (requestId) return requestDetail(tab, store, String(requestId), signal);
  const match = matcher(pattern);
  const matching = [...store.requests.values()].filter((entry) => (!onlyFailed || entry.failed || entry.status >= 400) && match(entry.url));
  const result = { requests: matching.slice(-clampLimit(limit)).map(publicRequest), total: matching.length, dropped: store.networkDropped };
  if (clear) clearNetwork(store);
  return result;
}

// ---------------------------------------------------------------------------
// setViewport

const SIZE_MIN = 200;
const SIZE_MAX = 4000;

async function setViewport(session, { width, height, mobile, reset, tabId }, { signal }) {
  const tab = await sessions.requireTab(session, tabId, { signal });
  const mark = markStores(tab);
  const checkSize = (value, name) => {
    if (value === undefined) return undefined;
    if (!Number.isInteger(value) || value < SIZE_MIN || value > SIZE_MAX) throw invalidParams(`${name} must be a whole number of CSS pixels from ${SIZE_MIN} to ${SIZE_MAX}.`);
    return value;
  };
  const requested = {};
  if (reset) {
    await cdp.send(tab.tabId, "Emulation.clearDeviceMetricsOverride", {}, { signal });
    await cdp.send(tab.tabId, "Emulation.setTouchEmulationEnabled", { enabled: false }, { signal }).catch(() => {});
  } else {
    let w = checkSize(width, "width");
    let h = checkSize(height, "height");
    if (w === undefined && h === undefined && mobile === undefined) throw invalidParams("set_viewport needs width and height (for example 390 and 844), or reset true.");
    if (w === undefined || h === undefined) {
      const current = await cdp.send(tab.tabId, "Runtime.evaluate", { expression: "[innerWidth, innerHeight]", returnByValue: true }, { signal });
      const [cw, ch] = current.result?.value ?? [1280, 800];
      w ??= cw;
      h ??= ch;
    }
    const isMobile = Boolean(mobile);
    requested.width = w;
    requested.height = h;
    await cdp.send(tab.tabId, "Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 0, mobile: isMobile, screenWidth: w, screenHeight: h }, { signal });
    await cdp.send(tab.tabId, "Emulation.setTouchEmulationEnabled", isMobile ? { enabled: true, maxTouchPoints: 5 } : { enabled: false }, { signal }).catch(() => {});
  }
  // Let resize handlers and media queries run before measuring and checking.
  await sessions.sleep(150, { signal });
  const { result } = await cdp.send(tab.tabId, "Runtime.evaluate", { expression: "[innerWidth, innerHeight]", returnByValue: true }, { signal });
  const [actualWidth, actualHeight] = result?.value ?? [];
  const out = { width: actualWidth, height: actualHeight, mobile: reset ? false : Boolean(mobile), reset: Boolean(reset) };
  if (!reset) {
    // A phone lays a page without <meta name="viewport"> out on a wide canvas
    // and scales it down, so innerWidth is not the size that was asked for.
    out.screenWidth = requested.width;
    out.screenHeight = requested.height;
  }
  const issues = await collectIssues(tab, mark, { kind: "action" });
  if (issues.length) out.issues = issues;
  return out;
}

// ---------------------------------------------------------------------------
// inspect

/** tabId -> styleSheetId -> header (CSS.styleSheetAdded) */
const sheetHeaders = new Map();
/** styleSheetId -> file named by the owner <style> element (Vite's data-vite-dev-id), or null */
const ownerFiles = new Map();

cdp.on("CSS.styleSheetAdded", (tabId, { header }) => {
  if (!header) return;
  let sheets = sheetHeaders.get(tabId);
  if (!sheets) sheetHeaders.set(tabId, (sheets = new Map()));
  sheets.set(header.styleSheetId, header);
});
cdp.on("CSS.styleSheetRemoved", (tabId, { styleSheetId }) => sheetHeaders.get(tabId)?.delete(styleSheetId));
cdp.onDetach((tabId) => sheetHeaders.delete(tabId));
chrome.tabs.onRemoved.addListener((tabId) => sheetHeaders.delete(tabId));

async function enableCss(tabId, signal) {
  await cdp.send(tabId, "DOM.enable", {}, { timeoutMs: 5000, signal });
  await cdp.send(tabId, "CSS.enable", {}, { timeoutMs: 10_000, signal });
}

/** CSS.getMatchedStylesForNode for the element behind `objectId`, enabling DOM and CSS on first use. */
async function matchedStyles(tabId, objectId, signal) {
  const run = async () => {
    await cdp.send(tabId, "DOM.getDocument", { depth: 0 }, { timeoutMs: 5000, signal });
    const { nodeId } = await cdp.send(tabId, "DOM.requestNode", { objectId }, { timeoutMs: 5000, signal });
    return cdp.send(tabId, "CSS.getMatchedStylesForNode", { nodeId }, { timeoutMs: 5000, signal });
  };
  try {
    return await run();
  } catch (error) {
    if (!/not enabled|enable/i.test(cdpMessage(error))) throw error;
    await enableCss(tabId, signal);
    return run();
  }
}

/** Where a stylesheet comes from, for `file:line`: Vite's source id, the sheet's URL, or a label. */
async function sheetSource(tabId, styleSheetId, signal) {
  const header = sheetHeaders.get(tabId)?.get(styleSheetId);
  if (!header) return { file: null, offset: 0 };
  if (header.isInline && header.ownerNode && !ownerFiles.has(styleSheetId)) {
    let file = null;
    try {
      const { node } = await cdp.send(tabId, "DOM.describeNode", { backendNodeId: header.ownerNode }, { timeoutMs: 2000, signal });
      const attrs = node?.attributes ?? [];
      const index = attrs.indexOf("data-vite-dev-id");
      if (index >= 0) file = attrs[index + 1];
    } catch {}
    ownerFiles.set(styleSheetId, file);
  }
  const owner = ownerFiles.get(styleSheetId);
  if (owner) return { file: owner, offset: 0 };
  if (header.sourceURL) return { file: header.sourceURL, offset: header.isInline ? header.startLine ?? 0 : 0, inline: header.isInline };
  return { file: null, offset: 0, label: header.isConstructed ? "a stylesheet built by script" : "a <style> added by script" };
}

/** Shorthands that set a property besides itself. */
const SHORTHANDS = {
  "flex-grow": ["flex"],
  "flex-shrink": ["flex"],
  "flex-basis": ["flex"],
  "flex-direction": ["flex-flow"],
  "font-size": ["font"],
  "font-family": ["font"],
  "font-weight": ["font"],
  "line-height": ["font"],
  "background-color": ["background"],
  "overflow-x": ["overflow"],
  "overflow-y": ["overflow"],
  gap: ["grid-gap", "row-gap", "column-gap"],
  "grid-column-start": ["grid-column", "grid-area"],
  "grid-row-start": ["grid-row", "grid-area"],
  "grid-template-columns": ["grid-template", "grid"],
  "grid-template-rows": ["grid-template", "grid"],
};
/** Box sides: `margin` covers margin-top… and the logical margin-block/-inline ones. */
const BOX = /^(margin|padding)(-(top|right|bottom|left|block|inline)(-(start|end))?)?$|^border(-(top|right|bottom|left|block|inline)(-(start|end))?)?(-(width|style|color))?$/;

/** Whether a declaration of `name` sets the property `prop`. */
function sets(name, prop) {
  if (name === prop || SHORTHANDS[prop]?.includes(name)) return true;
  if (prop === "margin" || prop === "padding" || prop === "border") return BOX.test(name) && name.split("-")[0] === prop;
  return false;
}

/**
 * The declaration that wins for `prop` among `styles` (lowest precedence
 * first): later wins, !important beats normal. CDP lists a shorthand's
 * longhands next to it without a source range; when a style has ranged
 * declarations only those are what the author wrote.
 */
function winner(styles, prop) {
  let best = null;
  for (const source of styles) {
    const declared = source.style?.cssProperties ?? [];
    const authored = declared.some((decl) => decl.range);
    for (const decl of declared) {
      if (decl.disabled || decl.parsedOk === false || !decl.value || !sets(decl.name, prop)) continue;
      if (authored && !decl.range) continue;
      const important = Boolean(decl.important);
      if (!best || important || !best.important) best = { ...source, decl, important };
    }
  }
  return best;
}

function cascade(matched) {
  const styles = [];
  if (matched.attributesStyle) styles.push({ kind: "attribute", style: matched.attributesStyle });
  for (const match of matched.matchedCSSRules ?? []) {
    const rule = match.rule ?? {};
    const selectors = rule.selectorList?.selectors ?? [];
    const selector = selectors[match.matchingSelectors?.[0] ?? 0]?.text ?? rule.selectorList?.text ?? "";
    styles.push({ kind: rule.origin === "regular" ? "rule" : rule.origin, style: rule.style, selector, styleSheetId: rule.styleSheetId });
  }
  if (matched.inlineStyle) styles.push({ kind: "inline", style: matched.inlineStyle });
  return styles;
}

const UA_WORTH_NAMING = new Set(["display", "margin", "font-size", "font-weight"]);
const INHERITED = new Set(["color", "font-size", "font-family", "font-weight", "line-height", "visibility", "cursor", "text-align", "white-space"]);
const cutText = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

async function ruleLines(tabId, matched, props, signal) {
  const own = cascade(matched);
  const lines = [];
  for (const prop of props) {
    let found = winner(own, prop);
    let inherited = false;
    if (!found && INHERITED.has(prop)) {
      for (const ancestor of matched.inherited ?? []) {
        found = winner(cascade({ matchedCSSRules: ancestor.matchedCSSRules, inlineStyle: ancestor.inlineStyle }), prop);
        if (found) {
          inherited = true;
          break;
        }
      }
    }
    if (!found) continue;
    // Browser defaults are worth naming where they surprise (display, body/heading margins, heading
    // sizes); for colours, borders and padding of form controls they are noise.
    if (found.kind === "user-agent" && !UA_WORTH_NAMING.has(prop)) continue;
    const { decl } = found;
    const value = `${decl.name}: ${cutText(decl.value, 60)}${found.important ? " !important" : ""}`;
    let where;
    if (found.kind === "inline") where = "inline style attribute";
    else if (found.kind === "attribute") where = "an HTML attribute";
    else if (found.kind === "user-agent") where = "browser default (user-agent stylesheet)";
    else if (found.kind === "injected" || found.kind === "inspector") where = `${found.kind} stylesheet`;
    else {
      const source = await sheetSource(tabId, found.styleSheetId, signal);
      const line = (decl.range?.startLine ?? found.style?.range?.startLine ?? 0) + source.offset + 1;
      const place = source.file ? `${source.file}:${line}` : source.label ?? "an unknown stylesheet";
      where = `${cutText(found.selector, 80)} in ${place}`;
    }
    lines.push(`- ${value} ← ${inherited ? "inherited from " : ""}${where}`);
  }
  // Several properties often come from one declaration (a shorthand); list it once.
  return [...new Set(lines)].slice(0, 8);
}

/** Runs in the page's main world on the element, where frameworks keep their development expandos. */
const COMPONENT = `function () {
  const out = {};
  const nameOf = (type) => {
    if (!type) return "";
    if (typeof type === "string") return "";
    return type.displayName || type.name || (type.render && (type.render.displayName || type.render.name)) || (type.type && nameOf(type.type)) || "";
  };
  const fromStack = (stack) => {
    const lines = String(stack || "").split("\\n").slice(1);
    for (const line of lines) {
      const m = line.match(/\\(?((?:https?|webpack-internal|webpack|file):\\/\\/[^\\s)]+?):(\\d+):(\\d+)\\)?\\s*$/);
      if (m && !/node_modules|react-dom|react-jsx|\\.vite\\/deps|react-stack-top-frame/.test(m[1])) return { file: m[1], line: Number(m[2]), col: Number(m[3]) };
    }
    return null;
  };
  let el = this;
  for (let depth = 0; el && depth < 30; depth++, el = el.parentElement) {
    let keys = [];
    try { keys = Object.keys(el); } catch (e) {}
    const fiberKey = keys.find((k) => k.startsWith("__reactFiber$") || k.startsWith("__reactInternalInstance$"));
    if (fiberKey) {
      const host = el[fiberKey];
      out.framework = "React";
      if (depth) out.via = depth;
      let source = host && host._debugSource;
      let owner = host && host._debugOwner;
      for (let f = host && host.return, i = 0; f && i < 60; f = f.return, i++) {
        const name = nameOf(f.type);
        if (name) { out.component = name; if (!source && f._debugSource) source = f._debugSource; break; }
      }
      if (owner) out.owner = nameOf(owner.type);
      if (source) { out.file = source.fileName; out.line = source.lineNumber; out.col = source.columnNumber; }
      else if (host && host._debugStack) { const at = fromStack(host._debugStack.stack); if (at) { out.file = at.file; out.line = at.line; out.col = at.col; } }
      return out;
    }
    if (el.__vueParentComponent) {
      const type = el.__vueParentComponent.type || {};
      out.framework = "Vue";
      out.component = type.__name || type.name || "";
      out.file = type.__file || "";
      if (depth) out.via = depth;
      return out;
    }
    if (el.__vue__) {
      const options = el.__vue__.$options || {};
      out.framework = "Vue 2";
      out.component = options.name || options._componentTag || "";
      out.file = options.__file || "";
      return out;
    }
    if (el.__svelte_meta && el.__svelte_meta.loc) {
      const loc = el.__svelte_meta.loc;
      out.framework = "Svelte";
      out.file = loc.file;
      out.line = loc.line;
      out.col = loc.column;
      if (depth) out.via = depth;
      return out;
    }
  }
  return null;
}`;

async function componentOf(tabId, objectId, signal) {
  try {
    const { node } = await cdp.send(tabId, "DOM.describeNode", { objectId }, { timeoutMs: 2000, signal });
    const { object } = await cdp.send(tabId, "DOM.resolveNode", { backendNodeId: node.backendNodeId, objectGroup: OBJECT_GROUP }, { timeoutMs: 2000, signal });
    const { result } = await cdp.send(tabId, "Runtime.callFunctionOn", { objectId: object.objectId, functionDeclaration: COMPONENT, returnByValue: true }, { timeoutMs: 2000, signal });
    return result?.value ?? null;
  } catch {
    return null;
  } finally {
    cdp.send(tabId, "Runtime.releaseObjectGroup", { objectGroup: OBJECT_GROUP }).catch(() => {});
  }
}

function componentLine(info) {
  if (!info?.framework) return "";
  const where = info.file ? `${info.file}${info.line ? `:${info.line}${info.col ? `:${info.col}` : ""}` : ""}` : "";
  const name = info.component ? `${info.component} (${info.framework})` : info.framework;
  const parts = [`Component: ${name}`];
  if (info.owner && info.owner !== info.component) parts.push(`rendered by ${info.owner}`);
  if (where) parts.push(info.framework === "React" ? `element written at ${where}` : `source ${where}`);
  return parts.join(", ");
}

async function inspect(session, params, { signal }) {
  const tab = await sessions.requireTab(session, params.tabId, { signal });
  const { ref } = await resolveTarget(tab, params, { timeoutMs: 5000 });
  const page = await callPage(tab.tabId, "devtoolsInspect", { ref });
  const objectGroup = "unieai-inspect";
  const lines = [page.description + (page.text && !page.description.includes(page.text) ? ` "${page.text}"` : "")];
  if (page.attributes.length) lines.push(`Attributes: ${page.attributes.join(" ")}`);
  lines.push(`Box: ${page.box} in a ${page.viewport} viewport`);
  lines.push(page.facts.length ? `Visibility: ${page.facts.join("; ")}` : "Visibility: in the viewport, not covered or clipped");
  for (const style of page.styles) lines.push(`${style.label}: ${style.text}`);
  try {
    const objectId = await refToObjectId(tab.tabId, ref, { objectGroup });
    const [matched, component] = await Promise.all([
      matchedStyles(tab.tabId, objectId, signal).catch((error) => ({ error })),
      componentOf(tab.tabId, objectId, signal),
    ]);
    if (matched.error) {
      lines.push(`CSS rules: not available (${cdpMessage(matched.error)}).`);
    } else {
      const props = [...new Set(page.styles.flatMap((style) => style.props))];
      const rules = await ruleLines(tab.tabId, matched, props, signal);
      if (rules.length) lines.push("Set by:", ...rules);
    }
    const line = componentLine(component);
    if (line) lines.push(line);
  } finally {
    releaseObjects(tab.tabId, objectGroup);
  }
  return { text: lines.join("\n"), ref: page.ref };
}

export default {
  "page.evaluate": evaluate,
  "page.console": consoleMessages,
  "page.network": networkRequests,
  "page.setViewport": setViewport,
  "page.inspect": inspect,
};
