// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * handlers/act.js — page.click, page.fill, page.keyboard, page.scroll and
 * page.waitFor (MCP side: src/unieai-browser/tools/act.mjs).
 *
 * Input goes through CDP (Input.dispatchMouseEvent / dispatchKeyEvent /
 * insertText), so the page sees trusted events. Values that have no typing
 * path (select options, date/time/range/color, checkboxes) are set in the
 * page's isolated world with the events a user's change would fire; files
 * through DOM.setFileInputFiles. Before a click or fill the target is
 * outlined for an instant with the browser's own highlight
 * (Overlay.highlightNode), which adds nothing to the page's DOM, and the
 * agent's pointer in the page moves there first (indicator.js).
 */
import * as cdp from "../cdp.js";
import { BrowserError, fail, invalidParams } from "../errors.js";
import { keyEvents, KeyError, modifierBits, splitPresses } from "../keys.js";
import { callPage, refToObjectId, releaseObjects } from "../page-world.js";
import * as sessions from "../sessions.js";
import * as indicator from "../indicator.js";
import { hasTarget, resolveTarget } from "../targets.js";
import "../changes.js";

const HIGHLIGHT_MS = 90;
const HIGHLIGHT_GROUP = "unieai-highlight";
const WAIT_DEFAULT_MS = 10_000;
const WAIT_MAX_MS = 60_000;
const WAIT_POLL_MS = 150;
const KINDS = ["click", "double", "right", "hover"];

let platform = null;
async function isMac() {
  if (platform === null) {
    try {
      platform = (await chrome.runtime.getPlatformInfo()).os;
    } catch {
      platform = "";
    }
  }
  return platform === "mac";
}

// ---------------------------------------------------------------------------
// Highlight

/** tabId -> Promise<boolean>: whether DOM and Overlay are enabled on the tab. */
const overlays = new Map();
cdp.onDetach((tabId) => overlays.delete(tabId));

function overlayReady(tabId) {
  let ready = overlays.get(tabId);
  if (!ready) {
    ready = (async () => {
      try {
        await cdp.send(tabId, "DOM.enable", {}, { timeoutMs: 1000 });
        await cdp.send(tabId, "Overlay.enable", {}, { timeoutMs: 1000 });
        return true;
      } catch {
        return false;
      }
    })();
    overlays.set(tabId, ready);
  }
  return ready;
}

const HIGHLIGHT = {
  showInfo: false,
  showRulers: false,
  showExtensionLines: false,
  contentColor: { r: 59, g: 130, b: 246, a: 0.22 },
  paddingColor: { r: 59, g: 130, b: 246, a: 0.12 },
  borderColor: { r: 37, g: 99, b: 235, a: 0.9 },
};

/**
 * Outline `ref` for about `ms`, then resolve; the returned function removes
 * the outline (call it once the action is done). Never fails the action.
 */
async function flash(tab, ref, ms = HIGHLIGHT_MS) {
  const started = Date.now();
  let shown = false;
  try {
    if (tab.dialog || !(await overlayReady(tab.tabId))) return () => {};
    const objectId = await refToObjectId(tab.tabId, ref, { objectGroup: HIGHLIGHT_GROUP });
    await cdp.send(tab.tabId, "Overlay.highlightNode", { highlightConfig: HIGHLIGHT, objectId }, { timeoutMs: 500 });
    shown = true;
    const left = ms - (Date.now() - started);
    if (left > 0) await new Promise((resolve) => setTimeout(resolve, left));
  } catch {}
  return () => {
    if (shown) cdp.send(tab.tabId, "Overlay.hideHighlight", {}, { timeoutMs: 2000 }).catch(() => {});
    releaseObjects(tab.tabId, HIGHLIGHT_GROUP);
  };
}

// ---------------------------------------------------------------------------
// Input

/** Send an Input.* command; true when a confirm/prompt interrupted it (the page now waits for handle_dialog). */
async function input(tab, method, params, signal) {
  const result = await sessions.sendOrDialog(tab.tabId, method, params, { timeoutMs: 10_000, signal });
  return Boolean(result?.interruptedByDialog);
}

async function mouseAction(tab, { x, y, kind, bits }, signal) {
  if (await input(tab, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y, modifiers: bits, button: "none" }, signal)) return;
  if (kind === "hover") return;
  const button = kind === "right" ? "right" : "left";
  const buttons = kind === "right" ? 2 : 1;
  const counts = kind === "double" ? [1, 2] : [1];
  for (const clickCount of counts) {
    if (await input(tab, "Input.dispatchMouseEvent", { type: "mousePressed", x, y, button, buttons, clickCount, modifiers: bits }, signal)) return;
    if (await input(tab, "Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, buttons: 0, clickCount, modifiers: bits }, signal)) return;
  }
}

/** Press one combo (`Enter`, `Control+a`). False when a dialog interrupted it. */
async function pressCombo(tab, combo, signal) {
  let events;
  try {
    events = keyEvents(combo, { mac: await isMac() });
  } catch (error) {
    if (error instanceof KeyError) throw invalidParams(error.message);
    throw error;
  }
  for (const event of events) {
    if (await input(tab, "Input.dispatchKeyEvent", event, signal)) return false;
  }
  return true;
}

const flat = (text, max = 80) => {
  const value = String(text ?? "").replace(/\s+/g, " ").trim();
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
};

// ---------------------------------------------------------------------------
// Fill

function parseBoolean(value) {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  const text = String(value ?? "").trim().toLowerCase();
  if (["true", "yes", "on", "checked", "1", "check", "x"].includes(text)) return true;
  if (["false", "no", "off", "unchecked", "0", "uncheck", ""].includes(text)) return false;
  return null;
}

const valueList = (value) => (Array.isArray(value) ? value.map(String) : typeof value === "string" && value.includes("\n") ? value.split("\n").map((item) => item.trim()).filter(Boolean) : [String(value)]);

/** Fill one control; returns the line for `filled`. */
async function fillOne(tab, info, field, signal) {
  const label = `${info.description} [ref=${info.ref}]`;
  if (info.kind === "none") throw fail("not_editable", `${label} is not a form field, so it cannot take a value. Use click for buttons and links; take a snapshot to find the field.`);
  if (info.disabled) throw fail("not_editable", `${label} is disabled, so it cannot be filled.`);
  if (info.readonly) throw fail("not_editable", `${label} is read-only, so it cannot be filled.`);
  const value = field.value;
  switch (info.kind) {
    case "text":
    case "editable": {
      if (typeof value === "object" && value !== null) throw fail("not_editable", `${label} takes text; give value as a string.`);
      const text = String(value ?? "");
      let focus = await callPage(tab.tabId, "focusSelect", { ref: info.ref });
      if (!focus.focused) {
        const point = await callPage(tab.tabId, "clickPoint", { ref: info.ref });
        await mouseAction(tab, { x: point.x, y: point.y, kind: "click", bits: 0 }, signal);
        focus = await callPage(tab.tabId, "focusSelect", { ref: info.ref });
        if (!focus.focused) throw fail("not_editable", `${label} did not take the keyboard focus, so it cannot be typed into.`);
      }
      if (!focus.empty && !(await pressCombo(tab, "Backspace", signal))) return `${label} (interrupted by a dialog)`;
      if (text && (await input(tab, "Input.insertText", { text }, signal))) return `${label} (interrupted by a dialog)`;
      if (info.password) return label;
      const { value: shown } = await callPage(tab.tabId, "readValue", { ref: info.ref });
      const same = (a) => String(a ?? "").replace(/\s+/g, " ").trim();
      if (shown !== null && same(shown) !== same(text)) return `${label} (it shows "${flat(shown, 120)}")`;
      return label;
    }
    case "select": {
      const { selected } = await callPage(tab.tabId, "selectOptions", { ref: info.ref, values: valueList(value) });
      return `${label} → ${selected.join(", ")}`;
    }
    case "checkbox":
    case "radio": {
      const wanted = parseBoolean(value);
      if (wanted === null) throw fail("not_editable", `${label} is a ${info.kind}: give value true or false.`);
      await callPage(tab.tabId, "setChecked", { ref: info.ref, value: wanted });
      return `${label} → ${wanted ? "checked" : "unchecked"}`;
    }
    case "native": {
      const { value: shown } = await callPage(tab.tabId, "setNativeValue", { ref: info.ref, value: String(value) });
      return `${label} → ${shown}`;
    }
    case "file": {
      const files = Array.isArray(field.filePaths) && field.filePaths.length ? field.filePaths : valueList(value).filter((item) => item.startsWith("/") || /^[A-Za-z]:[\\/]/.test(item));
      if (!files.length) {
        const missing = Array.isArray(field.missingPaths) && field.missingPaths.length ? field.missingPaths.join(", ") : String(value);
        throw fail("not_found", `${label} is a file input and no such file exists: ${missing}. Give the path of an existing file (relative paths start at the working directory).`);
      }
      const objectId = await refToObjectId(tab.tabId, info.ref, { objectGroup: "unieai-files" });
      try {
        await cdp.send(tab.tabId, "DOM.setFileInputFiles", { files, objectId }, { timeoutMs: 10_000 });
      } finally {
        releaseObjects(tab.tabId, "unieai-files");
      }
      return `${label} → ${files.map((file) => file.split(/[\\/]/).pop()).join(", ")}`;
    }
    default:
      throw fail("not_editable", `${label} cannot be filled.`);
  }
}

function withFilled(error, filled, index, total) {
  const done = filled.length ? `Filled before it stopped:\n${filled.map((line) => `- ${line}`).join("\n")}` : "Nothing was filled.";
  const where = total > 1 ? `Field ${index + 1} of ${total}: ` : "";
  const code = error instanceof BrowserError ? error.code : "internal";
  const message = error?.message ?? String(error);
  return new BrowserError(code, `${where}${message}\n${done}`, { filled });
}

// ---------------------------------------------------------------------------
// Waiting

/** Run a page call, giving up with dialog_open when a confirm/prompt opens meanwhile. */
async function pageCallOrDialog(tab, name, args, timeoutMs) {
  if (tab.dialog) throw sessions.dialogOpenError(tab.dialog);
  let unwatch = () => {};
  const blocked = new Promise((_, reject) => {
    const check = () => {
      if (tab.dialog) reject(sessions.dialogOpenError(tab.dialog));
    };
    tab.waiters.add(check);
    unwatch = () => tab.waiters.delete(check);
  });
  blocked.catch(() => {});
  try {
    return await Promise.race([callPage(tab.tabId, name, args, { timeoutMs }), blocked]);
  } finally {
    unwatch();
  }
}

const clampInt = (value, min, max, fallback) => (Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : fallback);

// ---------------------------------------------------------------------------

export default {
  async "page.click"(session, params, { signal }) {
    const { tabId, x, y } = params;
    const kind = params.kind ?? "click";
    if (!KINDS.includes(kind)) throw invalidParams('kind must be "click", "double", "right" or "hover".');
    let bits;
    try {
      bits = modifierBits(params.modifiers ?? [], { mac: await isMac() });
    } catch (error) {
      throw invalidParams(error.message);
    }
    const byPoint = !hasTarget(params);
    if (byPoint && !(Number.isFinite(x) && Number.isFinite(y))) throw invalidParams("click needs ref (from snapshot), text (the element's name), or x and y.");
    const tab = await sessions.requireTab(session, tabId, { signal });
    let point;
    let target;
    let ref = null;
    if (!byPoint) {
      const resolved = await resolveTarget(tab, params);
      ref = resolved.ref;
      point = await callPage(tab.tabId, "clickPoint", { ref, kind });
      target = `${point.description} [ref=${ref}]`;
    } else {
      const at = await callPage(tab.tabId, "elementAt", { x, y });
      point = { x, y };
      ref = at.ref;
      target = at.description ? `${at.description} [ref=${at.ref}] at (${Math.round(x)}, ${Math.round(y)})` : `the point (${Math.round(x)}, ${Math.round(y)})`;
    }
    const mark = await sessions.beginAction(session, tab);
    await indicator.point(session, tab, { x: point.x, y: point.y, kind });
    const unflash = ref ? await flash(tab, ref) : () => {};
    try {
      await mouseAction(tab, { x: point.x, y: point.y, kind, bits }, signal);
    } finally {
      unflash();
    }
    const result = await sessions.settle(session, tab, mark, { signal });
    return { target, ...result };
  },

  async "page.fill"(session, { tabId, fields, submit }, { signal }) {
    if (!Array.isArray(fields) || !fields.length) throw invalidParams('fill needs fields: a list of { ref or text, value }, e.g. [{ "ref": "e3", "value": "ada@example.com" }].');
    for (const [index, field] of fields.entries()) {
      if (!field || typeof field !== "object") throw invalidParams(`fields[${index}] must be an object with ref (or text) and value.`);
      if (!hasTarget(field)) throw invalidParams(`fields[${index}] needs ref (from snapshot) or text (the field's label).`);
      if (field.value === undefined || field.value === null) throw invalidParams(`fields[${index}] needs a value.`);
    }
    const tab = await sessions.requireTab(session, tabId, { signal });
    const filled = [];
    const perField = Math.max(30, Math.round(HIGHLIGHT_MS / fields.length));
    let mark = null;
    let lastText = null;
    let last = null;
    for (const [index, field] of fields.entries()) {
      if (tab.dialog) break;
      try {
        const resolved = await resolveTarget(tab, field);
        const info = await callPage(tab.tabId, "fillInfo", { ref: resolved.ref });
        if (!mark) mark = await sessions.beginAction(session, tab);
        await indicator.point(session, tab, { ref: info.ref, kind: "type" });
        const unflash = await flash(tab, info.ref, perField);
        try {
          filled.push(await fillOne(tab, info, field, signal));
        } finally {
          unflash();
        }
        last = info;
        if (info.kind === "text") lastText = info;
      } catch (error) {
        if (error?.code === "cancelled") throw error;
        throw withFilled(error, filled, index, fields.length);
      }
    }
    if (submit && !tab.dialog) {
      const field = lastText ?? last;
      if (field) {
        await callPage(tab.tabId, "focusRef", { ref: field.ref }).catch(() => {});
        await pressCombo(tab, "Enter", signal);
      }
    }
    const result = await sessions.settle(session, tab, mark ?? sessions.actionMark(tab), { signal });
    return { ...result, filled, submitted: Boolean(submit) };
  },

  async "page.keyboard"(session, { tabId, press, type }, { signal }) {
    const combos = splitPresses(press);
    if (!combos.length && (typeof type !== "string" || !type)) throw invalidParams('keyboard needs press (a key such as "Enter" or "Control+a") or type (text).');
    const mac = await isMac();
    for (const combo of combos) {
      try {
        keyEvents(combo, { mac });
      } catch (error) {
        throw invalidParams(error.message);
      }
    }
    const tab = await sessions.requireTab(session, tabId, { signal });
    const mark = await sessions.beginAction(session, tab);
    await indicator.point(session, tab, { focused: true, kind: "type" });
    let interrupted = false;
    if (typeof type === "string" && type) interrupted = await input(tab, "Input.insertText", { text: type }, signal);
    for (const combo of combos) {
      if (interrupted) break;
      interrupted = !(await pressCombo(tab, combo, signal));
    }
    const result = await sessions.settle(session, tab, mark, { signal });
    let target = null;
    if (!tab.dialog && !tab.closed) {
      const focused = await callPage(tab.tabId, "focusedInfo", {}).catch(() => null);
      if (focused?.description) target = `${focused.description} [ref=${focused.ref}]`;
    }
    return { ...(target ? { target } : {}), ...result };
  },

  async "page.scroll"(session, params, { signal }) {
    const { tabId, direction, amount } = params;
    if (direction !== undefined && !["up", "down", "left", "right"].includes(direction)) throw invalidParams('direction must be "up", "down", "left" or "right".');
    const targeted = hasTarget(params);
    if (!targeted && direction === undefined) throw invalidParams("scroll needs a direction (up, down, left, right), or ref/text of an element to bring into view.");
    const tab = await sessions.requireTab(session, tabId, { signal });
    const ref = targeted ? (await resolveTarget(tab, params)).ref : undefined;
    indicator.touch(session, tab);
    if (ref && direction === undefined) {
      const done = await pageCallOrDialog(tab, "scrollIntoView", { ref }, 5000);
      return { target: `${done.description} [ref=${ref}]`, ...done };
    }
    const axis = direction === "left" || direction === "right" ? "x" : "y";
    const prep = await pageCallOrDialog(tab, "scrollPrepare", { ref, axis }, 5000);
    const span = axis === "y" ? prep.viewportHeight : prep.viewportWidth;
    const distance = Number.isFinite(amount) && amount > 0 ? Math.round(amount) : Math.max(40, Math.round(span * 0.8));
    const sign = direction === "up" || direction === "left" ? -1 : 1;
    const deltaX = axis === "x" ? sign * distance : 0;
    const deltaY = axis === "y" ? sign * distance : 0;
    await pageCallOrDialog(tab, "scrollByAmount", { dx: deltaX, dy: deltaY }, 3000);
    // Pages that load more on scroll get a moment, then the position is read again.
    await sessions.sleep(60, { signal });
    const metrics = await pageCallOrDialog(tab, "scrollMetrics", {}, 3000);
    return { ...metrics, moved: metrics.scrollX !== prep.scrollX || metrics.scrollY !== prep.scrollY, ...(prep.description ? { target: `${prep.description} [ref=${ref}]` } : {}) };
  },

  async "page.waitFor"(session, { tabId, text, textGone, timeMs, timeoutMs }, { signal }) {
    const started = Date.now();
    const wanted = typeof text === "string" && text.trim() ? text : null;
    const gone = typeof textGone === "string" && textGone.trim() ? textGone : null;
    if (!wanted && !gone) {
      if (!Number.isFinite(timeMs)) throw invalidParams("wait_for needs text, text_gone or time_ms.");
      await sessions.sleep(clampInt(timeMs, 0, WAIT_MAX_MS, 0), { signal });
      return { matched: true, elapsedMs: Date.now() - started };
    }
    const tab = await sessions.requireTab(session, tabId, { signal });
    const limit = clampInt(timeoutMs, 0, WAIT_MAX_MS, WAIT_DEFAULT_MS);
    for (;;) {
      let ok = false;
      try {
        const hasWanted = wanted ? await pageCallOrDialog(tab, "hasText", { text: wanted }, 3000) : true;
        const hasGone = gone ? await pageCallOrDialog(tab, "hasText", { text: gone }, 3000) : false;
        ok = hasWanted && !hasGone;
      } catch (error) {
        if (error?.code === "dialog_open" || error?.code === "cancelled" || error?.code === "stopped_by_user") throw error;
      }
      const elapsedMs = Date.now() - started;
      if (ok) return { matched: true, elapsedMs };
      if (elapsedMs >= limit) {
        const { url, title } = await callPage(tab.tabId, "ping", {}).catch(() => ({ url: "", title: "" }));
        return { matched: false, elapsedMs, url, title };
      }
      await sessions.sleep(Math.min(WAIT_POLL_MS, limit - elapsedMs), { signal });
    }
  },
};
