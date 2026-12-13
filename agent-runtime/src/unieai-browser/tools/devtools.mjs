// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * tools/devtools.mjs — inspect, set_viewport, evaluate, console_messages and
 * network_requests: what a person reads off DevTools, as compact text.
 * Browser side: the extension's engine/src/handlers/devtools.js.
 *
 * Script and stylesheet locations in the output are shown as workspace files
 * when they are (source-paths.mjs), so the model can open them.
 */
import { ACTS, camelParams, clampInt, DESTRUCTIVE, hookBlocks, objectSchema, oneLine, PAGE_CONTENT_MARKER, param, READ_ONLY, textResult } from "../tool-format.mjs";
import { mapSourceLocations } from "../source-paths.mjs";

const BRIDGE_MARGIN_MS = 15_000;
const tabId = param.integer("Default: current tab.");

const clock = (ts) => {
  if (!Number.isFinite(ts)) return "";
  const date = new Date(ts);
  const pad = (value, width = 2) => String(value).padStart(width, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
};

const size = (bytes) => (!Number.isFinite(bytes) ? "" : bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} kB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);

const droppedNote = (dropped, what) => (dropped ? ` ${dropped} older ${what} were dropped (only the newest 500 are kept).` : "");

const inspect = {
  name: "inspect",
  description:
    "Why does an element look wrong? Its box, whether it is clipped, covered or overflowing, the layout and text styles with the CSS rule and file:line setting them, and its component file in dev builds.",
  inputSchema: objectSchema({
    ref: param.string("Element ref such as e12."),
    text: param.string("Or its text."),
    role: param.string("With text: role, e.g. button."),
    tab_id: tabId,
  }),
  annotations: { title: "Inspect element", ...READ_ONLY },
  async handler(args, { bridge, cwd }) {
    const result = await bridge.request("page.inspect", camelParams(args), { timeoutMs: 20_000 + BRIDGE_MARGIN_MS });
    return textResult(`${PAGE_CONTENT_MARKER}\n${mapSourceLocations(result.text ?? "", { cwd })}`);
  },
};

const setViewport = {
  name: "set_viewport",
  description:
    "Emulate a window size: 390x844 phone (mobile true), 768x1024 tablet, 1280x800 laptop. reset true restores the real window.",
  inputSchema: objectSchema({
    width: param.integer("CSS pixels."),
    height: param.integer("CSS pixels."),
    mobile: param.boolean("Phone: touch, mobile viewport."),
    reset: param.boolean("Restore the real size."),
    tab_id: tabId,
  }),
  annotations: { title: "Set viewport", ...ACTS },
  async handler(args, { bridge, cwd }) {
    const result = await bridge.request("page.setViewport", camelParams(args), { timeoutMs: 10_000 + BRIDGE_MARGIN_MS });
    let lead;
    if (result.reset) lead = `Back to the real window: the page is ${result.width}x${result.height}.`;
    else if (result.screenWidth && result.screenWidth !== result.width) {
      lead = `The screen is now ${result.screenWidth}x${result.screenHeight}, emulating a phone. The page has no usable <meta name="viewport">, so it is laid out ${result.width}px wide and shrunk to fit, as on a real phone.`;
    } else lead = `The page is now ${result.width}x${result.height}${result.mobile ? ", emulating a phone" : ""}.`;
    return textResult([lead, ...hookBlocks(result, { cwd })].join("\n"));
  },
};

const evaluate = {
  name: "evaluate",
  description:
    "Run a JavaScript expression in the page; returns its value as JSON (promises awaited), e.g. document.querySelectorAll('li').length. It can change the page.",
  inputSchema: objectSchema(
    {
      expression: param.string("JavaScript expression."),
      timeout_ms: param.integer("Default 10000."),
      tab_id: tabId,
    },
    ["expression"],
  ),
  annotations: { title: "Evaluate JavaScript", ...DESTRUCTIVE },
  async handler(args, { bridge }) {
    const timeoutMs = clampInt(args.timeout_ms, { min: 100, max: 60_000, fallback: 10_000 });
    const result = await bridge.request("page.evaluate", camelParams({ ...args, timeout_ms: timeoutMs }), { timeoutMs: timeoutMs + BRIDGE_MARGIN_MS });
    if (result.isError) return { content: [{ type: "text", text: `The expression threw:\n${result.text}` }], isError: true, _meta: { "unieai/errorCode": "evaluate_error" } };
    const note = result.truncated ? "\n(cut at 10000 characters; return a smaller value)" : "";
    return textResult(`${PAGE_CONTENT_MARKER}\n${result.text}${note}`);
  },
};

const consoleMessages = {
  name: "console_messages",
  description: "Console messages and uncaught errors since the tab was opened, newest last.",
  inputSchema: objectSchema({
    level: param.enum(["error", "warning", "info", "all"], "Minimum level; default all."),
    pattern: param.string("Text or regex to match."),
    limit: param.integer("Default 50."),
    clear: param.boolean("Empty after reading."),
    tab_id: tabId,
  }),
  annotations: { title: "Console messages", ...READ_ONLY },
  async handler(args, { bridge, cwd }) {
    const result = await bridge.request("page.console", camelParams(args), { timeoutMs: 10_000 + BRIDGE_MARGIN_MS });
    const { messages = [], total = 0, dropped = 0 } = result;
    const cleared = args.clear ? " The list was cleared." : "";
    if (!messages.length) return textResult(`No console messages${args.level && args.level !== "all" ? ` at level ${args.level} or above` : ""}${args.pattern ? ` matching "${args.pattern}"` : ""}.${droppedNote(dropped, "messages")}${cleared}`);
    const head = `${messages.length === total ? total : `Newest ${messages.length} of ${total}`} console message${total === 1 ? "" : "s"}:${droppedNote(dropped, "messages")}${cleared}`;
    const lines = messages.map((message) => {
      const where = message.url ? ` (${message.url}${message.line ? `:${message.line}${message.col ? `:${message.col}` : ""}` : ""})` : "";
      const level = message.uncaught ? "uncaught" : message.level;
      return `[${clock(message.ts)}] ${level}: ${oneLine(message.text, 500)}${where}`;
    });
    return textResult(mapSourceLocations([head, PAGE_CONTENT_MARKER, ...lines].join("\n"), { cwd }));
  },
};

function requestLine(request) {
  const outcome = request.failed ? request.errorText : request.status !== undefined ? String(request.status) : "pending";
  const facts = [request.type?.toLowerCase(), Number.isFinite(request.durationMs) ? `${request.durationMs} ms` : "", size(request.sizeBytes)].filter(Boolean).join(", ");
  return `[${request.id}] ${request.method} ${oneLine(request.url, 300)} → ${outcome}${facts ? ` (${facts})` : ""}`;
}

function headerLines(title, headers) {
  const entries = Object.entries(headers ?? {});
  if (!entries.length) return [];
  return [`${title}:`, ...entries.map(([name, value]) => `  ${name}: ${oneLine(value, 300)}`)];
}

function formatDetail({ request, responseHeaders, body }) {
  const status = request.statusText ? ` ${request.statusText}` : "";
  const lines = [`${requestLine(request)}${status && !request.failed ? status : ""}`];
  if (request.mimeType) lines.push(`Content type: ${request.mimeType}`);
  lines.push(...headerLines("Request headers", request.requestHeaders));
  if (request.postData) lines.push(`Request body: ${oneLine(request.postData, 2000)}`);
  lines.push(...headerLines("Response headers", responseHeaders));
  if (body?.note) lines.push(`Response body: ${body.note}.`);
  else if (body) {
    lines.push(body.truncated ? `Response body (first ${body.shownChars} of ${body.totalChars} characters):` : "Response body:");
    lines.push(PAGE_CONTENT_MARKER, body.text || "(empty)");
  }
  return lines.join("\n");
}

const networkRequests = {
  name: "network_requests",
  description:
    "Requests since the tab was opened, newest last. request_id (like n12) shows one request's headers and body.",
  inputSchema: objectSchema({
    pattern: param.string("Text or regex for the URL."),
    only_failed: param.boolean("Failures and 4xx/5xx only."),
    request_id: param.string("One request in detail."),
    limit: param.integer("Default 50."),
    clear: param.boolean("Empty after reading."),
    tab_id: tabId,
  }),
  annotations: { title: "Network requests", ...READ_ONLY },
  async handler(args, { bridge }) {
    const result = await bridge.request("page.network", camelParams(args), { timeoutMs: 10_000 + BRIDGE_MARGIN_MS });
    if (args.request_id) return textResult(formatDetail(result));
    const { requests = [], total = 0, dropped = 0 } = result;
    const cleared = args.clear ? " The list was cleared." : "";
    if (!requests.length) return textResult(`No ${args.only_failed ? "failed " : ""}requests${args.pattern ? ` matching "${args.pattern}"` : ""}.${droppedNote(dropped, "requests")}${cleared}`);
    const head = `${requests.length === total ? total : `Newest ${requests.length} of ${total}`} request${total === 1 ? "" : "s"}:${droppedNote(dropped, "requests")}${cleared} Pass request_id for headers and body.`;
    return textResult([head, ...requests.map(requestLine)].join("\n"));
  },
};

export default [inspect, setViewport, evaluate, consoleMessages, networkRequests];
