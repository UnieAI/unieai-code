// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * tools/act.mjs — click, fill, keyboard, scroll and wait_for. Browser side:
 * the extension's engine/src/handlers/act.js. Every action answers with what it
 * did to the page (`Changes:`), so the model rarely needs another snapshot.
 */
import { statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { BridgeError } from "../bridge-client.mjs";
import { ACTS, READ_ONLY, clampInt, formatActionResult, objectSchema, oneLine, pageHeader, param, textResult } from "../tool-format.mjs";

const tabId = param.integer();
const target = {
  ref: param.string("From snapshot, e.g. e12."),
  text: param.string("Or its visible name, e.g. Sign in."),
  role: param.string("With text: button, link…"),
};
const invalid = (message) => new BridgeError("invalid_params", message);
const WAIT_DEFAULT_MS = 10_000;
const WAIT_MAX_MS = 60_000;
const BRIDGE_MARGIN_MS = 15_000;

const click = {
  name: "click",
  description: "Click an element (ref or text) or the point x, y. Answers what changed on the page.",
  inputSchema: objectSchema({
    ...target,
    x: param.number(),
    y: param.number(),
    kind: param.enum(["click", "double", "right", "hover"]),
    modifiers: param.array(param.enum(["Alt", "Control", "Meta", "Shift", "ControlOrMeta"])),
    tab_id: tabId,
  }),
  annotations: { title: "Click", ...ACTS },
  async handler(args, { bridge }) {
    const hasPoint = args.x !== undefined && args.y !== undefined;
    if (!args.ref && !args.text && !hasPoint) throw invalid("click needs ref (from snapshot), text (the element's name), or x and y.");
    const result = await bridge.request("page.click", { ref: args.ref, text: args.text, role: args.role, x: args.x, y: args.y, kind: args.kind, modifiers: args.modifiers, tabId: args.tab_id });
    const verb = { double: "Double-clicked", right: "Right-clicked", hover: "Moved the pointer over" }[args.kind] ?? "Clicked";
    return textResult(formatActionResult(result, { lead: `${verb} ${result.target}.` }));
  },
};

/** For a value meant as file paths: the absolute paths that exist, or those that do not. */
function filePaths(value, cwd) {
  const items = (Array.isArray(value) ? value : String(value).split("\n")).map((item) => String(item).trim()).filter(Boolean);
  if (!items.length) return {};
  const resolved = items.map((item) => path.resolve(cwd, item.replace(/^~(?=[\\/])/, () => homedir())));
  const exists = resolved.map((file) => {
    try {
      return statSync(file).isFile();
    } catch {
      return false;
    }
  });
  if (exists.every(Boolean)) return { filePaths: resolved };
  const pathLike = items.some((item) => /[\\/]/.test(item) || /\.[A-Za-z0-9]{1,8}$/.test(item));
  return pathLike ? { missingPaths: resolved.filter((_, index) => !exists[index]) } : {};
}

const fill = {
  name: "fill",
  description:
    "Set form fields in order: text, dropdown (option label), checkbox or radio (true/false), date, file input (path). Stops at the first failure. submit presses Enter.",
  inputSchema: objectSchema(
    {
      fields: param.array(
        objectSchema({ ...target, value: param.string("Several options or files: one per line.") }, ["value"]),
        "Each: ref or text, and value.",
      ),
      submit: param.boolean(),
      tab_id: tabId,
    },
    ["fields"],
  ),
  annotations: { title: "Fill form", ...ACTS },
  async handler(args, { bridge, cwd }) {
    const fields = args.fields.map((field, index) => {
      if (!field || typeof field !== "object") throw invalid(`fields[${index}] must be an object with ref (or text) and value.`);
      const out = { ref: field.ref, text: field.text, role: field.role, value: field.value };
      if (field.value !== undefined && field.value !== null && typeof field.value !== "boolean") Object.assign(out, filePaths(field.value, cwd ?? process.cwd()));
      return out;
    });
    const result = await bridge.request("page.fill", { fields, submit: args.submit, tabId: args.tab_id });
    const filled = result.filled ?? [];
    const lead = [`Filled ${filled.length} field${filled.length === 1 ? "" : "s"}:`, ...filled.map((line) => `- ${line}`)];
    if (args.submit) lead.push("Pressed Enter to submit.");
    return textResult(formatActionResult(result, { lead: lead.join("\n") }));
  },
};

const keyboard = {
  name: "keyboard",
  description:
    'Press keys at the focus (press: "Enter", "Escape", "Control+a", "ControlOrMeta+k", "Shift+Tab"; spaces between several) or type text there. To set a field, use fill.',
  inputSchema: objectSchema({
    press: param.string(),
    type: param.string(),
    tab_id: tabId,
  }),
  annotations: { title: "Keyboard", ...ACTS },
  async handler(args, { bridge }) {
    if (!args.press && !args.type) throw invalid('keyboard needs press (e.g. "Enter") or type (text).');
    const result = await bridge.request("page.keyboard", { press: args.press, type: args.type, tabId: args.tab_id });
    const done = [args.type ? `Typed ${[...args.type].length} characters` : null, args.press ? `pressed ${args.press}` : null].filter(Boolean).join(", then ");
    const lead = `${done.charAt(0).toUpperCase()}${done.slice(1)}${result.target ? ` (focus: ${result.target})` : ""}.`;
    return textResult(formatActionResult(result, { lead }));
  },
};

function scrollStatus(result, args) {
  const lines = [];
  const where = result.container ? ` inside ${result.container}` : "";
  if (args.direction) {
    lines.push(result.moved ? `Scrolled ${args.direction}${where}.` : `Did not move${where}: already at the ${{ up: "top", down: "bottom", left: "left edge", right: "right edge" }[args.direction]}, or the page does not scroll there.`);
  } else if (result.target) {
    lines.push(`Scrolled ${result.target} into view.`);
  }
  lines.push(`Position: x ${result.scrollX}, y ${result.scrollY}; content ${result.scrollWidth}×${result.scrollHeight}, viewport ${result.viewportWidth}×${result.viewportHeight}.`);
  const ends = [result.atTop ? "at the top" : null, result.atBottom ? "at the bottom" : null].filter(Boolean);
  lines.push(ends.length ? `It is ${ends.join(" and ")}.` : "Neither at the top nor at the bottom.");
  return lines.join("\n");
}

const scroll = {
  name: "scroll",
  description: "Scroll the page (direction; amount in px, default most of a screen) or bring ref into view. Answers the position and whether the end is reached.",
  inputSchema: objectSchema({
    direction: param.enum(["up", "down", "left", "right"]),
    amount: param.integer(),
    ref: target.ref,
    text: target.text,
    tab_id: tabId,
  }),
  annotations: { title: "Scroll", ...ACTS },
  async handler(args, { bridge }) {
    if (!args.direction && !args.ref && !args.text) throw invalid("scroll needs a direction, or ref/text of an element to bring into view.");
    const result = await bridge.request("page.scroll", { direction: args.direction, amount: args.amount, ref: args.ref, text: args.text, role: args.role, tabId: args.tab_id });
    return textResult(scrollStatus(result, args));
  },
};

const waitFor = {
  name: "wait_for",
  description: "Wait for text to appear, text_gone to vanish, or time_ms. Gives up after timeout_ms (10000).",
  inputSchema: objectSchema({
    text: param.string(),
    text_gone: param.string(),
    time_ms: param.integer(),
    timeout_ms: param.integer(),
    tab_id: tabId,
  }),
  annotations: { title: "Wait", ...READ_ONLY },
  async handler(args, { bridge }) {
    if (!args.text && !args.text_gone && args.time_ms === undefined) throw invalid("wait_for needs text, text_gone or time_ms.");
    const timeoutMs = clampInt(args.timeout_ms, { min: 0, max: WAIT_MAX_MS, fallback: WAIT_DEFAULT_MS });
    const timeMs = clampInt(args.time_ms, { min: 0, max: WAIT_MAX_MS, fallback: undefined });
    const result = await bridge.request("page.waitFor", { text: args.text, textGone: args.text_gone, timeMs, timeoutMs, tabId: args.tab_id }, { timeoutMs: Math.max(timeoutMs, timeMs ?? 0) + BRIDGE_MARGIN_MS });
    const seconds = (ms) => `${Math.round(ms / 100) / 10} s`;
    const what = [args.text ? `"${oneLine(args.text, 100)}" appeared` : null, args.text_gone ? `"${oneLine(args.text_gone, 100)}" went away` : null].filter(Boolean).join(" and ");
    if (!args.text && !args.text_gone) return textResult(`Waited ${seconds(result.elapsedMs)}.`);
    if (result.matched) return textResult(`${what.charAt(0).toUpperCase()}${what.slice(1)} after ${seconds(result.elapsedMs)}.`);
    const lines = [`Timed out after ${seconds(result.elapsedMs)}: not yet ${what.replace("appeared", "on the page").replace("went away", "gone")}. Look at the page (snapshot) before waiting again.`];
    if (result.url) lines.push(pageHeader(result, { content: false }));
    return textResult(lines.join("\n"));
  },
};

export default [click, fill, keyboard, scroll, waitFor];
