// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * page/runtime.js — evaluated in each document's isolated world
 * (`unieai_code`), before the other page scripts src/page-world.js lists.
 * It sets up `globalThis.__unieai`:
 *
 *   define(name, fn)      add a page function; fn(args, api) may be async
 *   call(name, args)      what the extension invokes; never throws, answers
 *                         { ok: true, value, nextRef } or { ok: false, code, message, nextRef }
 *   refFor(element)       the element's ref (e12), the same for the life of the document
 *   peekRef(element)      its ref if it has one, else null
 *   elementFor(ref)       the element, or PageError stale_ref when it is gone
 *   fail(code, message)   throw a PageError the extension passes on as { code, message }
 *   describe(element)     short description: `button "Sign in"`
 *   lineFor(element)      its snapshot line: `button "Sign in" [ref=e6] [disabled]`
 *   isUi(node)            whether it belongs to the extension's own UI (`data-unieai-ui`)
 *   outline(root, opts)   the snapshot tree (see buildOutline)
 *
 * and the page functions the handlers call: snapshot, pageText,
 * resolveTarget, describeRef, clickPoint, elementAt, fillInfo, focusSelect,
 * readValue, selectOptions, setChecked, setNativeValue, rectFor, layoutInfo,
 * settledLayout, scrollPrepare, scrollByAmount, scrollMetrics, scrollIntoView, hasText, focusedInfo,
 * quietAge, changesBefore, changesAfter.
 *
 * Every page script is wrapped in its own function by page-world.js, so
 * top-level names here stay private. The world is shared with nothing on the
 * page: page scripts cannot see or change this object. Elements of same-origin
 * frames come from other realms, so checks use nodeType and localName rather
 * than instanceof.
 *
 * Ref numbers continue across documents of a tab (the extension passes
 * `refBase` to `init`), so a ref from an earlier page never names an element
 * of the current one and answers stale_ref instead.
 *
 * Anything under an element carrying `data-unieai-ui` (the extension's own
 * banner) is invisible to snapshots, text, targets, change detection and the
 * DOM-quiet observer.
 */
const REF_PATTERN = /^e(\d+)$/;
const UI_ATTR = "data-unieai-ui";

class PageError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "PageError";
    this.code = code;
  }
}

/** ref -> WeakRef(element): the registry never keeps a removed element alive. */
const refs = new Map();
/** element -> ref */
const refOf = new WeakMap();
const fns = Object.create(null);
let firstRef = 1;
let nextRef = 1;

const staleRef = (ref) =>
  new PageError("stale_ref", `Element ${ref} is not on the page any more (the page changed or navigated since it was read). Take a new snapshot and use the new ref.`);

function sweep() {
  for (const [ref, weak] of refs) if (!weak.deref()) refs.delete(ref);
}

function refFor(element) {
  let ref = refOf.get(element);
  if (ref) return ref;
  ref = `e${nextRef++}`;
  refOf.set(element, ref);
  refs.set(ref, new WeakRef(element));
  if (refs.size % 1000 === 0) sweep();
  return ref;
}

function peekRef(element) {
  return refOf.get(element) ?? null;
}

function elementFor(ref) {
  const match = typeof ref === "string" ? REF_PATTERN.exec(ref.trim()) : null;
  if (!match) throw new PageError("invalid_params", `"${ref}" is not an element ref. Refs look like e12 and come from snapshot.`);
  const element = refs.get(ref.trim())?.deref();
  if (!element) {
    refs.delete(ref.trim());
    throw staleRef(ref.trim());
  }
  if (!element.isConnected) throw staleRef(ref.trim());
  return element;
}

// ---------------------------------------------------------------------------
// DOM helpers (composed tree: open shadow roots, slots, same-origin frames)

const SKIP_TAGS = new Set(["script", "style", "noscript", "template", "head", "meta", "link", "title", "base", "datalist", "param", "source", "track"]);

function styleOf(el) {
  try {
    return (el.ownerDocument.defaultView ?? window).getComputedStyle(el);
  } catch {
    return getComputedStyle(el);
  }
}

/** The composed parent: slot for slotted nodes, host for shadow children, frame element for a frame's root. */
function parentOf(node) {
  if (node.assignedSlot) return node.assignedSlot;
  const parent = node.parentNode;
  if (!parent) return null;
  if (parent.nodeType === 11) return parent.host ?? null;
  if (parent.nodeType === 9) {
    try {
      return parent.defaultView?.frameElement ?? null;
    } catch {
      return null;
    }
  }
  return parent;
}

function containsComposed(ancestor, node) {
  for (let current = node; current; current = parentOf(current)) if (current === ancestor) return true;
  return false;
}

/** Whether `node` is (inside) the extension's own UI. */
function isUi(node) {
  for (let current = node; current; current = parentOf(current)) {
    if (current.nodeType === 1 && current.hasAttribute(UI_ATTR)) return true;
  }
  return false;
}

function frameDocument(frame) {
  try {
    const doc = frame.contentDocument;
    return doc && doc.documentElement ? doc : null;
  } catch {
    return null;
  }
}

/** Child nodes in render order. */
function childrenOf(el) {
  if (el.shadowRoot) return el.shadowRoot.childNodes;
  if (el.localName === "slot") {
    const assigned = el.assignedNodes();
    return assigned.length ? assigned : el.childNodes;
  }
  return el.childNodes;
}

/** Offset of `doc`'s viewport in the top document's viewport. */
function frameOffset(doc) {
  let x = 0;
  let y = 0;
  let win = doc.defaultView;
  try {
    while (win && win.frameElement) {
      const frame = win.frameElement;
      const rect = frame.getBoundingClientRect();
      const style = styleOf(frame);
      x += rect.left + frame.clientLeft + (parseFloat(style.paddingLeft) || 0);
      y += rect.top + frame.clientTop + (parseFloat(style.paddingTop) || 0);
      win = frame.ownerDocument.defaultView;
    }
  } catch {}
  return { x, y };
}

/** The element's box in top-level viewport coordinates. */
function topRect(el) {
  const rect = el.getBoundingClientRect();
  const offset = el.ownerDocument === document ? { x: 0, y: 0 } : frameOffset(el.ownerDocument);
  return { left: rect.left + offset.x, top: rect.top + offset.y, width: rect.width, height: rect.height, right: rect.right + offset.x, bottom: rect.bottom + offset.y };
}

function deepActiveElement() {
  let active = document.activeElement;
  for (let guard = 0; active && guard < 20; guard++) {
    if (active.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
    else if ((active.localName === "iframe" || active.localName === "frame") && frameDocument(active)?.activeElement) active = frameDocument(active).activeElement;
    else break;
  }
  return active;
}

/** The topmost element at a point of the top viewport, through open shadow roots and same-origin frames. */
/** The agent's own indicator (page/user-ui.js) lets the agent's input through: never what is at a point. */
const PASS_ATTR = "data-unieai-pass";

function deepElementFromPoint(x, y) {
  let hit = document.elementFromPoint(x, y);
  if (hit?.hasAttribute?.(PASS_ATTR)) hit = document.elementsFromPoint(x, y).find((el) => !el.hasAttribute(PASS_ATTR)) ?? null;
  let ox = 0;
  let oy = 0;
  for (let guard = 0; hit && guard < 30; guard++) {
    if (hit.shadowRoot) {
      const inner = hit.shadowRoot.elementFromPoint(x - ox, y - oy);
      if (inner && inner !== hit && containsComposed(hit, inner)) {
        hit = inner;
        continue;
      }
    }
    if (hit.localName === "iframe" || hit.localName === "frame") {
      const doc = frameDocument(hit);
      if (doc) {
        const rect = hit.getBoundingClientRect();
        const style = styleOf(hit);
        ox += rect.left + hit.clientLeft + (parseFloat(style.paddingLeft) || 0);
        oy += rect.top + hit.clientTop + (parseFloat(style.paddingTop) || 0);
        const inner = doc.elementFromPoint(x - ox, y - oy);
        if (inner) {
          hit = inner;
          continue;
        }
      }
    }
    break;
  }
  return hit;
}

const collapse = (text) => String(text ?? "").replace(/\s+/g, " ").trim();
const cut = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const quote = (text) => `"${String(text).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

// ---------------------------------------------------------------------------
// Roles, names, states

const TEXT_INPUTS = new Set(["text", "email", "tel", "url", "search", "password", "number", ""]);
const NATIVE_VALUE_INPUTS = new Set(["date", "time", "datetime-local", "month", "week", "color", "range"]);
const LANDMARKS = new Set(["navigation", "main", "banner", "contentinfo", "complementary", "region", "search", "form"]);
const GROUPS = new Set(["list", "table", "grid", "treegrid", "tablist", "menu", "menubar", "toolbar", "radiogroup", "tree", "group", "rowgroup"]);
const ALWAYS = new Set(["dialog", "alertdialog", "alert", "status", "log", "iframe", "heading"]);
const INTERACTIVE = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "combobox",
  "listbox",
  "option",
  "checkbox",
  "radio",
  "switch",
  "slider",
  "spinbutton",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "treeitem",
  "clickable",
  "date",
  "time",
  "datetime-local",
  "month",
  "week",
  "color",
  "file",
]);
const NAME_FROM_CONTENT = new Set([
  "button",
  "link",
  "heading",
  "option",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "treeitem",
  "cell",
  "columnheader",
  "rowheader",
  "row",
  "listitem",
  "clickable",
  "checkbox",
  "radio",
  "switch",
  "tooltip",
  "alert",
  "status",
  "log",
  "paragraph",
  "caption",
  "term",
  "definition",
  "blockquote",
  "code",
]);
/** Roles whose children are not listed (their value or name says it all). */
const LEAF_ROLES = new Set(["textbox", "searchbox", "combobox", "listbox", "slider", "spinbutton", "date", "time", "datetime-local", "month", "week", "color", "file", "img", "progressbar", "meter", "separator"]);
const VALID_ROLES = new Set([
  ...INTERACTIVE,
  ...LANDMARKS,
  ...GROUPS,
  ...ALWAYS,
  "img",
  "cell",
  "gridcell",
  "columnheader",
  "rowheader",
  "row",
  "listitem",
  "paragraph",
  "article",
  "progressbar",
  "meter",
  "separator",
  "tooltip",
  "tabpanel",
  "figure",
  "marquee",
  "timer",
  "feed",
  "note",
  "math",
  "term",
  "definition",
  "blockquote",
  "code",
  "caption",
]);

function isTopEditable(el) {
  if (!el.isContentEditable) return false;
  const parent = parentOf(el);
  return !(parent && parent.nodeType === 1 && parent.isContentEditable);
}

/** The element's role: explicit `role`, else implicit; "clickable" for elements that only look clickable; null for none. */
function roleOf(el, style, parentCursor) {
  const explicit = el.getAttribute("role");
  if (explicit) {
    for (const token of explicit.trim().toLowerCase().split(/\s+/)) {
      if (token === "none" || token === "presentation" || token === "generic") break;
      if (token === "gridcell") return "cell";
      if (VALID_ROLES.has(token)) return token;
    }
  }
  const tag = el.localName;
  switch (tag) {
    case "a":
    case "area":
      if (el.hasAttribute("href")) return "link";
      break;
    case "button":
      return "button";
    case "summary":
      return "button";
    case "input": {
      const type = (el.getAttribute("type") ?? "text").toLowerCase();
      if (type === "hidden") return null;
      if (["button", "submit", "reset", "image"].includes(type)) return "button";
      if (type === "checkbox") return "checkbox";
      if (type === "radio") return "radio";
      if (type === "range") return "slider";
      if (type === "number") return "spinbutton";
      if (type === "search") return el.hasAttribute("list") ? "combobox" : "searchbox";
      if (NATIVE_VALUE_INPUTS.has(type) || type === "file") return type;
      return el.hasAttribute("list") ? "combobox" : "textbox";
    }
    case "textarea":
      return "textbox";
    case "select":
      return el.multiple || el.size > 1 ? "listbox" : "combobox";
    case "h1":
    case "h2":
    case "h3":
    case "h4":
    case "h5":
    case "h6":
      return "heading";
    case "nav":
      return "navigation";
    case "main":
      return "main";
    case "aside":
      return "complementary";
    case "header":
      return el.closest("article, aside, main, nav, section") ? null : "banner";
    case "footer":
      return el.closest("article, aside, main, nav, section") ? null : "contentinfo";
    case "section":
      return el.hasAttribute("aria-label") || el.hasAttribute("aria-labelledby") ? "region" : null;
    case "search":
      return "search";
    case "form":
      return "form";
    case "dialog":
      return "dialog";
    case "ul":
    case "ol":
    case "menu":
      return "list";
    case "li":
      return "listitem";
    case "dl":
      return "list";
    case "dt":
      return "term";
    case "dd":
      return "definition";
    case "table":
      return "table";
    case "tr":
      return "row";
    case "td":
      return "cell";
    case "th":
      return el.getAttribute("scope") === "row" || (el.parentElement && el.parentElement.firstElementChild === el && el.parentElement.parentElement?.localName === "tbody") ? "rowheader" : "columnheader";
    case "caption":
      return "caption";
    case "img":
      return el.getAttribute("alt") === "" ? null : "img";
    case "svg":
      return el.hasAttribute("aria-label") ? "img" : null;
    case "p":
      return "paragraph";
    case "blockquote":
      return "blockquote";
    case "pre":
      return "code";
    case "iframe":
    case "frame":
      return "iframe";
    case "progress":
      return "progressbar";
    case "meter":
      return "meter";
    case "output":
      return "status";
    case "hr":
      return "separator";
    case "fieldset":
      return "group";
    case "details":
      return "group";
    case "article":
      return "article";
    case "figure":
      return "figure";
  }
  if (isTopEditable(el)) return "textbox";
  if (tag === "label" && el.control) return null;
  if (el.hasAttribute("onclick") || (style && style.cursor === "pointer" && parentCursor !== "pointer")) return "clickable";
  const tabindex = el.getAttribute("tabindex");
  if (tabindex !== null && Number(tabindex) >= 0 && !["body", "html"].includes(tag)) return "clickable";
  return null;
}

function idRefsText(el, attr) {
  const ids = (el.getAttribute(attr) ?? "").trim().split(/\s+/).filter(Boolean);
  if (!ids.length) return "";
  const root = el.getRootNode();
  const parts = [];
  for (const id of ids) {
    const target = root.getElementById ? root.getElementById(id) : el.ownerDocument.getElementById(id);
    if (target) parts.push(target.getAttribute("aria-label") || textOf(target, 200, { includeHidden: true }));
  }
  return collapse(parts.join(" "));
}

/**
 * Rendered text of `el` (img alt and aria-label of icon elements included),
 * cut near `budget`. `skip` is left out (a label's own control).
 */
function textOf(el, budget = 400, { includeHidden = false, skip = null } = {}) {
  let out = "";
  const visit = (node, depth) => {
    if (out.length > budget || depth > 40) return;
    if (node.nodeType === 3) {
      out += node.data;
      return;
    }
    if (node.nodeType !== 1 || node === skip) return;
    const tag = node.localName;
    if (SKIP_TAGS.has(tag) || node.hasAttribute(UI_ATTR)) return;
    if (!includeHidden) {
      if (node.getAttribute("aria-hidden") === "true") return;
      const style = styleOf(node);
      if (style.display === "none" || style.visibility === "hidden") return;
    }
    if (tag === "img" || (tag === "input" && node.type === "image")) {
      out += ` ${node.getAttribute("alt") ?? ""} `;
      return;
    }
    if (tag === "svg") {
      const label = node.getAttribute("aria-label") || node.querySelector("title")?.textContent || "";
      if (label) out += ` ${label} `;
      return;
    }
    if (tag === "select" || tag === "textarea" || tag === "input") return;
    if (node !== el && node.hasAttribute("aria-label") && !node.textContent.trim()) {
      out += ` ${node.getAttribute("aria-label")} `;
      return;
    }
    if (tag === "br") {
      out += " ";
      return;
    }
    const children = childrenOf(node);
    for (let index = 0; index < children.length; index++) visit(children[index], depth + 1);
    if (tag !== "span" && tag !== "a" && tag !== "b" && tag !== "i" && tag !== "em" && tag !== "strong") out += " ";
  };
  visit(el, 0);
  return collapse(out);
}

function labelText(el) {
  const labels = el.labels;
  if (!labels || !labels.length) return "";
  return collapse([...labels].map((label) => textOf(label, 200, { skip: el })).join(" "));
}

/** The accessible name, cut at `max` characters. */
function nameOf(el, role, max = 80) {
  let name = idRefsText(el, "aria-labelledby");
  if (!name) name = collapse(el.getAttribute("aria-label"));
  const tag = el.localName;
  if (!name) {
    if (tag === "input" || tag === "textarea" || tag === "select" || tag === "meter" || tag === "progress" || tag === "output") {
      const type = (el.getAttribute("type") ?? "").toLowerCase();
      if (tag === "input" && ["button", "submit", "reset"].includes(type)) name = collapse(el.value) || (type === "submit" ? "Submit" : type === "reset" ? "Reset" : "");
      else if (tag === "input" && type === "image") name = collapse(el.getAttribute("alt")) || collapse(el.value) || "Submit";
      else name = labelText(el);
    } else if (tag === "img" || tag === "area") {
      name = collapse(el.getAttribute("alt"));
    } else if (tag === "fieldset") {
      const legend = [...el.children].find((child) => child.localName === "legend");
      if (legend) name = textOf(legend, 200);
    } else if (tag === "table") {
      if (el.caption) name = textOf(el.caption, 200);
    } else if (tag === "iframe" || tag === "frame") {
      name = collapse(el.getAttribute("title"));
    } else if (tag === "svg") {
      name = collapse(el.querySelector("title")?.textContent);
    } else if (tag === "details") {
      const summary = [...el.children].find((child) => child.localName === "summary");
      if (summary) name = textOf(summary, 200);
    }
  }
  if (!name && (role === "dialog" || role === "alertdialog")) {
    const heading = el.querySelector("h1, h2, h3, h4, h5, h6, [role=heading]");
    name = heading ? textOf(heading, 200) : "";
  }
  if (!name && NAME_FROM_CONTENT.has(role) && !(tag === "input")) name = textOf(el, Math.max(200, max + 20));
  if (!name) name = collapse(el.getAttribute("title"));
  if (!name) name = collapse(el.getAttribute("placeholder") || el.getAttribute("aria-placeholder"));
  return cut(name, max);
}

const isPassword = (el) => el.localName === "input" && (el.getAttribute("type") ?? "").toLowerCase() === "password";

function statesOf(el, role) {
  const states = [];
  const tag = el.localName;
  const ariaChecked = el.getAttribute("aria-checked");
  if (tag === "input" && (el.type === "checkbox" || el.type === "radio")) {
    if (el.indeterminate) states.push("checked=mixed");
    else if (el.checked) states.push("checked");
  } else if (ariaChecked === "true") states.push("checked");
  else if (ariaChecked === "mixed") states.push("checked=mixed");
  if (el.getAttribute("aria-pressed") === "true") states.push("pressed");
  let disabled = false;
  try {
    disabled = el.matches(":disabled");
  } catch {}
  if (disabled || el.getAttribute("aria-disabled") === "true") states.push("disabled");
  const expanded = el.getAttribute("aria-expanded");
  if (tag === "summary" && el.parentElement?.localName === "details") states.push(el.parentElement.open ? "expanded" : "collapsed");
  else if (expanded === "true") states.push("expanded");
  else if (expanded === "false") states.push("collapsed");
  if (el.getAttribute("aria-selected") === "true" || (tag === "option" && el.selected)) states.push("selected");
  if (el.required || el.getAttribute("aria-required") === "true") states.push("required");
  if (((tag === "input" || tag === "textarea") && el.readOnly) || el.getAttribute("aria-readonly") === "true") states.push("readonly");
  let invalid = el.getAttribute("aria-invalid") === "true";
  if (!invalid) {
    try {
      invalid = el.matches(":user-invalid");
    } catch {}
  }
  if (invalid) states.push("invalid");
  if (role !== "dialog" && el === deepActiveElement() && el !== el.ownerDocument.body) states.push("focused");
  return states;
}

function optionLabel(option) {
  return collapse(option.label || option.textContent);
}

/** The value shown on the line (never a password's). */
function valueOf(el, role) {
  const tag = el.localName;
  if (isPassword(el)) return null;
  if (tag === "input") {
    const type = (el.getAttribute("type") ?? "text").toLowerCase();
    if (["checkbox", "radio", "button", "submit", "reset", "image", "hidden"].includes(type)) return null;
    if (type === "file") return el.files && el.files.length ? [...el.files].map((file) => file.name).join(", ") : null;
    return el.value ? cut(collapse(el.value), 80) : null;
  }
  if (tag === "textarea") return el.value ? cut(collapse(el.value), 80) : null;
  if (tag === "select") {
    const selected = [...el.selectedOptions].map(optionLabel).filter(Boolean);
    return selected.length ? cut(selected.join(", "), 80) : null;
  }
  if (role === "textbox" || role === "searchbox" || role === "combobox") {
    if (el.isContentEditable || el.getAttribute("role")) {
      const text = textOf(el, 120);
      return text ? cut(text, 80) : null;
    }
  }
  if (role === "slider" || role === "spinbutton" || role === "progressbar" || role === "meter") {
    const text = el.getAttribute("aria-valuetext") ?? el.getAttribute("aria-valuenow") ?? (tag === "progress" || tag === "meter" ? String(el.value) : null);
    return text ? cut(collapse(text), 80) : null;
  }
  return null;
}

function hrefOf(el) {
  const raw = el.getAttribute("href");
  if (!raw) return null;
  if (/^\s*javascript:/i.test(raw)) return null;
  let url;
  try {
    url = new URL(raw, el.baseURI);
  } catch {
    return cut(raw, 100);
  }
  if (url.origin === location.origin) return cut(`${url.pathname}${url.search}${url.hash}`, 100);
  return cut(url.href, 100);
}

function selectOptionsSummary(el) {
  const labels = [...el.options].map(optionLabel).filter(Boolean);
  if (!labels.length) return null;
  const shown = labels.slice(0, 10).map((label) => cut(label, 40));
  return labels.length > 10 ? `${shown.join(", ")}, … ${labels.length - 10} more` : shown.join(", ");
}

/** A node of the outline for an element. */
function makeNode(el, role, { nameMax = 80 } = {}) {
  const node = { el, role, name: "", children: [], kind: "element" };
  node.name = nameOf(el, role, nameMax);
  if (role === "heading") {
    const level = Number(el.getAttribute("aria-level")) || Number(/^h([1-6])$/.exec(el.localName)?.[1]) || 2;
    node.level = level;
  }
  node.states = statesOf(el, role);
  node.value = valueOf(el, role);
  if (role === "link") node.href = hrefOf(el);
  if (el.localName === "select") node.options = selectOptionsSummary(el);
  node.interactive = INTERACTIVE.has(role);
  return node;
}

function nodeLine(node, { ref = node.interactive || node.forceRef } = {}) {
  if (node.kind === "text") return `text ${quote(node.text)}`;
  let line = node.role;
  if (node.name) line += ` ${quote(node.name)}`;
  if (ref) line += ` [ref=${refFor(node.el)}]`;
  if (node.level) line += ` [level=${node.level}]`;
  for (const state of node.states ?? []) line += ` [${state}]`;
  if (node.value) line += ` value=${quote(node.value)}`;
  if (node.options) line += ` options: ${node.options}`;
  if (node.href) line += ` → ${node.href}`;
  if (node.src) line += ` src=${node.src}`;
  return line;
}

/** `button "Sign in"`: role and name, for messages. */
function describe(el) {
  if (!el || el.nodeType !== 1) return "element";
  const style = styleOf(el);
  const parent = parentOf(el);
  const role = roleOf(el, style, parent && parent.nodeType === 1 ? styleOf(parent).cursor : "auto") ?? el.localName;
  const name = nameOf(el, role, 80) || cut(textOf(el, 60), 40);
  return name ? `${role} ${quote(name)}` : role;
}

/** The element's snapshot line with its ref. */
function lineFor(el) {
  const style = styleOf(el);
  const parent = parentOf(el);
  const role = roleOf(el, style, parent && parent.nodeType === 1 ? styleOf(parent).cursor : "auto");
  if (!role) {
    const name = cut(textOf(el, 60), 40);
    return `${el.localName}${name ? ` ${quote(name)}` : ""} [ref=${refFor(el)}]`;
  }
  return nodeLine(makeNode(el, role), { ref: true });
}

// ---------------------------------------------------------------------------
// The outline

/**
 * The outline tree under `root` (an element; default the body, or the open
 * modal dialog): `{ children }` of nodes `{ el, role, name, states, value,
 * children, interactive }` and, with `text`, `{ kind: "text", text }`.
 * Only rendered elements: display:none, aria-hidden, inert, opacity:0,
 * zero-size, clipped-away and visibility:hidden ones are left out.
 */
function buildOutline(root, { text = false, textMax = 200 } = {}) {
  const top = { el: root, role: null, children: [], kind: "root" };
  const BREAK = { kind: "break" };
  let count = 0;

  const walk = (node, out, ctx) => {
    if (++count > 60_000) return;
    if (node.nodeType === 3) {
      if (!text || ctx.inName || ctx.hiddenText) return;
      const value = node.data;
      if (!value.trim()) {
        if (value.length) out.push({ kind: "space" });
        return;
      }
      out.push({ kind: "text", text: value });
      return;
    }
    if (node.nodeType !== 1) return;
    const el = node;
    const tag = el.localName;
    if (SKIP_TAGS.has(tag) || el.hasAttribute(UI_ATTR)) return;
    if (el.getAttribute("aria-hidden") === "true" || el.hasAttribute("inert")) return;
    const style = styleOf(el);
    const display = style.display;
    if (display === "none") return;
    const formControl = tag === "input" || tag === "select" || tag === "textarea";
    if (style.opacity === "0" && !formControl) return;
    let role = roleOf(el, style, ctx.cursor);
    const contents = display === "contents";
    let visible = style.visibility === "visible";
    let rect = null;
    if (!contents) {
      rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) {
        // Custom checkboxes and file inputs hide the input and show the label.
        const labelled = formControl && el.labels && el.labels.length;
        if (!labelled) visible = false;
      }
      const position = style.position;
      if (visible && ctx.clip && position !== "fixed" && position !== "absolute") {
        const clip = ctx.clip;
        if (rect.right <= clip.left || rect.left >= clip.right || rect.bottom <= clip.top || rect.top >= clip.bottom) {
          if (!(formControl && el.labels && el.labels.length)) {
            visible = false;
            // Wholly clipped away: nothing inside shows either (fixed descendants aside, which are rare).
            if (rect.width > 0 && rect.height > 0) return;
          }
        }
      }
    }
    let item = null;
    if (role && visible) {
      item = makeNode(el, role, { nameMax: text && (role === "paragraph" || role === "listitem" || role === "cell" || role === "blockquote" || role === "code") ? textMax : 80 });
      item.sig = `${role}|${tag}|${typeof el.className === "string" ? el.className.replace(/\d+/g, "") : ""}`;
      out.push(item);
    }
    if (role === "iframe") {
      if (item) {
        const doc = frameDocument(el);
        if (!doc) {
          const src = el.getAttribute("src");
          if (src) item.src = cut(new URL(src, el.baseURI).href, 120);
          item.crossOrigin = true;
          return;
        }
        if (doc.body) {
          observeRoot(doc);
          walk(doc.body, item.children, { cursor: "auto", clip: null, inName: false, hiddenText: false });
        }
      }
      return;
    }
    if (item && (LEAF_ROLES.has(role) || (role === "textbox" && el.isContentEditable))) return;
    if (tag === "svg" || tag === "canvas" || tag === "video" || tag === "audio" || tag === "img" || tag === "select" || tag === "textarea" || tag === "input" || tag === "iframe" || tag === "object" || tag === "embed") return;
    if (style.contentVisibility === "hidden") return;
    const childOut = item ? item.children : out;
    const block = !contents && display !== "inline" && !item;
    if (block && text) childOut.push(BREAK);
    let clip = ctx.clip;
    if (!contents && rect && (style.overflowX === "hidden" || style.overflowX === "clip" || style.overflowY === "hidden" || style.overflowY === "clip")) {
      const box = { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom };
      clip = clip ? { left: Math.max(clip.left, box.left), top: Math.max(clip.top, box.top), right: Math.min(clip.right, box.right), bottom: Math.min(clip.bottom, box.bottom) } : box;
    }
    const childCtx = {
      cursor: style.cursor,
      clip,
      inName: ctx.inName || Boolean(item && NAME_FROM_CONTENT.has(role)) || (tag === "label" && Boolean(el.control)),
      hiddenText: style.visibility !== "visible",
    };
    if (el.shadowRoot) observeRoot(el.shadowRoot);
    if (tag === "details" && !el.open) {
      for (const child of el.children) if (child.localName === "summary") walk(child, childOut, childCtx);
    } else {
      const children = childrenOf(el);
      for (let index = 0; index < children.length; index++) walk(children[index], childOut, childCtx);
    }
    if (block && text) childOut.push(BREAK);
  };

  walk(root, top.children, { cursor: "auto", clip: null, inName: false, hiddenText: false });
  tidy(top, { text, textMax });
  return top;
}

/** Roles that add nothing around a single element of the same name. */
const WRAPPERS = new Set(["listitem", "cell", "paragraph", "gridcell", "rowheader", "columnheader", "definition", "term"]);

/** Merge runs of text into lines, drop the markers, fold clickable wrappers around a single control. */
function tidy(node, opts) {
  if (!node.children || !node.children.length) return;
  const out = [];
  let pending = "";
  const flush = () => {
    const value = collapse(pending);
    if (value) out.push({ kind: "text", text: cut(value, opts.textMax), children: [] });
    pending = "";
  };
  for (const child of node.children) {
    if (child.kind === "text") pending += child.text;
    else if (child.kind === "space") pending += " ";
    else if (child.kind === "break") flush();
    else {
      flush();
      out.push(child);
    }
  }
  flush();
  node.children = [];
  for (const child of out) {
    tidy(child, opts);
    if (!child.interactive && child.children.length === 1 && WRAPPERS.has(child.role) && child.children[0].kind !== "text" && child.children[0].name === child.name) {
      node.children.push(child.children[0]);
      continue;
    }
    if (child.role === "clickable") {
      let controls = 0;
      const countControls = (item) => {
        for (const grand of item.children ?? []) {
          if (grand.interactive) controls++;
          countControls(grand);
        }
      };
      countControls(child);
      if (controls === 1) {
        node.children.push(...child.children);
        continue;
      }
    }
    node.children.push(child);
  }
}

/** Keep what the mode lists; the children of a dropped node move up to its parent. */
function prune(node, mode) {
  const kept = [];
  for (const child of node.children ?? []) {
    const children = prune(child, mode);
    child.children = children;
    let keep;
    if (mode === "full") keep = true;
    else if (child.kind === "text") keep = false;
    else if (child.interactive || child.role === "heading" || child.role === "iframe" || child.role === "dialog" || child.role === "alertdialog") keep = true;
    else if (child.role === "alert" || child.role === "status" || child.role === "log") keep = Boolean(child.name) || children.length > 0;
    else if (child.role === "listitem") keep = children.length >= 2;
    else if (LANDMARKS.has(child.role) || GROUPS.has(child.role) || child.role === "row" || child.role === "article" || child.role === "tabpanel") keep = children.length > 0;
    else keep = false;
    if (keep) kept.push(child);
    else kept.push(...children);
  }
  return kept;
}

function countNodes(nodes) {
  let total = 0;
  for (const node of nodes) total += 1 + countNodes(node.children ?? []);
  return total;
}

const RUN_MIN = 8;
const RUN_HEAD = 5;

/**
 * Render nodes as indented lines. Runs of RUN_MIN or more look-alike
 * siblings show the first RUN_HEAD and the last, with a line naming the ref
 * that lists them all (not under `noCollapse`, the element being expanded).
 */
function renderLines(nodes, { depth = 0, lines = [], noCollapse = null, collapseRuns = true, parentEl = null } = {}) {
  const pad = "  ".repeat(depth);
  const emit = (node) => {
    const children = node.children ?? [];
    lines.push({ text: `${pad}- ${nodeLine(node)}${children.length ? ":" : ""}`, node });
    if (children.length) renderLines(children, { depth: depth + 1, lines, noCollapse, collapseRuns, parentEl: node.el });
  };
  for (let index = 0; index < nodes.length; ) {
    const node = nodes[index];
    let end = index + 1;
    if (collapseRuns && node.sig) while (end < nodes.length && nodes[end].sig === node.sig) end++;
    const run = end - index;
    if (run >= RUN_MIN) {
      const first = nodes[index].el;
      const domParent = first.parentElement && nodes.slice(index, end).every((item) => item.el.parentElement === first.parentElement) ? first.parentElement : parentEl;
      if (domParent && domParent !== noCollapse) {
        for (let k = index; k < index + RUN_HEAD; k++) emit(nodes[k]);
        const hidden = run - RUN_HEAD - 1;
        lines.push({ text: `${pad}- … ${hidden} more ${node.role}${hidden === 1 ? "" : "s"} like these (snapshot with ref=${refFor(domParent)} lists them all)`, skipped: countNodes(nodes.slice(index + RUN_HEAD, end - 1)) });
        emit(nodes[end - 1]);
        index = end;
        continue;
      }
    }
    for (let k = index; k < end; k++) emit(nodes[k]);
    index = end;
  }
  return lines;
}

/** Join lines up to `maxChars`, ending with how many elements were left out. */
function joinWithin(lines, maxChars, total, advice) {
  const out = [];
  let used = 0;
  let shown = 0;
  let truncated = false;
  for (const line of lines) {
    if (used + line.text.length + 1 > maxChars && out.length) {
      truncated = true;
      break;
    }
    out.push(line.text);
    used += line.text.length + 1;
    if (line.node) shown++;
    if (line.skipped) shown += line.skipped;
  }
  if (truncated) out.push(`… ${Math.max(1, total - shown)} more elements not shown. ${advice}`);
  return { text: out.join("\n"), truncated };
}

function outlineRoot(ref) {
  if (ref) return elementFor(ref);
  const modal = document.querySelector("dialog:modal");
  if (modal) return modal;
  return document.body ?? document.documentElement;
}

/** Nodes of the outline for `root` as listed by `mode`; the root itself is included when it has a role. */
function outlineNodes(root, mode, opts = {}) {
  const tree = buildOutline(root, { text: mode === "full", ...opts });
  let nodes = tree.children;
  nodes = prune({ children: nodes }, mode);
  return nodes;
}

function flatten(nodes, out = [], depth = 0, parent = null) {
  for (const node of nodes) {
    out.push({ node, depth, parent });
    flatten(node.children ?? [], out, depth + 1, node);
  }
  return out;
}

function snapshotText({ ref, query, mode = "interactive", maxChars = 12_000 } = {}) {
  const root = outlineRoot(ref);
  const nodes = outlineNodes(root, mode === "full" ? "full" : "interactive");
  const total = countNodes(nodes);
  if (query && String(query).trim()) {
    const words = String(query).toLowerCase().split(/\s+/).filter(Boolean);
    const lines = [];
    const headings = [];
    const printed = new Set();
    let matches = 0;
    const matching = (node) => {
      if (node.kind === "text") return words.every((word) => node.text.toLowerCase().includes(word));
      const el = node.el;
      const hay = [node.role, node.name, node.value, el.getAttribute("placeholder"), el.id, el.getAttribute("name")].filter(Boolean).join(" ").toLowerCase();
      return words.every((word) => hay.includes(word));
    };
    const hit = new Set(flatten(nodes).map((entry) => entry.node).filter(matching));
    // A container that matches only through a matching child (a row named after its button) is left out.
    const childHit = (node) => (node.children ?? []).some((child) => hit.has(child) || childHit(child));
    for (const { node } of flatten(nodes)) {
      if (node.role === "heading") {
        while (headings.length && headings[headings.length - 1].level >= node.level) headings.pop();
        headings.push(node);
      }
      if (!hit.has(node) || (!node.interactive && childHit(node))) continue;
      matches++;
      for (const [index, heading] of headings.entries()) {
        if (heading === node || printed.has(heading)) continue;
        printed.add(heading);
        lines.push({ text: `${"  ".repeat(index)}- ${nodeLine(heading)}`, node: heading });
      }
      const indent = headings.includes(node) ? headings.indexOf(node) : headings.length;
      if (!printed.has(node)) {
        printed.add(node);
        lines.push({ text: `${"  ".repeat(indent)}- ${nodeLine(node)}`, node });
      }
    }
    if (!matches) {
      return {
        text: `Nothing ${mode === "full" ? "" : "interactive "}matched "${query}" (${total} elements looked at). Try fewer or other words${mode === "full" ? "" : ', mode "full" to search text too,'} or get_text to read the page.`,
        truncated: false,
        elementCount: 0,
      };
    }
    const joined = joinWithin(lines, maxChars, lines.length, "Use more words in query, or scope with ref.");
    return { text: joined.text, truncated: joined.truncated, elementCount: matches };
  }
  const lines = renderLines(nodes, { noCollapse: ref ? root : null });
  if (!lines.length) {
    const empty = mode === "full" ? "The page shows nothing readable." : 'Nothing interactive on this part of the page. Use mode "full" or get_text to read its text.';
    return { text: empty, truncated: false, elementCount: 0 };
  }
  const joined = joinWithin(lines, maxChars, total, "Scope with ref (a line above) or filter with query.");
  return { text: joined.text, truncated: joined.truncated, elementCount: total };
}

// ---------------------------------------------------------------------------
// Readable text as light Markdown

function markdownOf(root) {
  const lines = [];
  let buffer = "";
  let prefix = "";
  const flush = () => {
    const value = buffer.replace(/[ \t\r\n\f]+/g, " ").trim();
    if (value) lines.push(prefix + value);
    buffer = "";
  };
  const blank = () => {
    flush();
    if (lines.length && lines[lines.length - 1] !== "") lines.push("");
  };
  const hidden = (el, style) => {
    if (SKIP_TAGS.has(el.localName) || el.hasAttribute(UI_ATTR) || el.hasAttribute("inert") || el.getAttribute("aria-hidden") === "true") return true;
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0" || style.contentVisibility === "hidden") return true;
    if ((style.overflowY === "hidden" || style.overflowY === "clip") && style.display !== "contents") {
      const rect = el.getBoundingClientRect();
      if (rect.height === 0 || rect.width === 0) return true;
    }
    return false;
  };
  const inline = (el) => textOf(el, 2000);
  const visit = (node, depth) => {
    if (depth > 200) return;
    if (node.nodeType === 3) {
      buffer += node.data;
      return;
    }
    if (node.nodeType !== 1) return;
    const el = node;
    const tag = el.localName;
    if (SKIP_TAGS.has(tag) || el.hasAttribute(UI_ATTR)) return;
    const style = styleOf(el);
    if (hidden(el, style)) {
      return;
    }
    const heading = /^h([1-6])$/.exec(tag);
    if (heading || el.getAttribute("role") === "heading") {
      const level = Number(heading?.[1] ?? el.getAttribute("aria-level") ?? 2);
      const value = inline(el);
      if (value) {
        blank();
        lines.push(`${prefix}${"#".repeat(level)} ${value}`);
        blank();
      }
      return;
    }
    switch (tag) {
      case "br":
        flush();
        return;
      case "hr":
        blank();
        return;
      case "pre": {
        blank();
        lines.push("```");
        for (const line of String(el.innerText ?? el.textContent).replace(/\n+$/, "").split("\n")) lines.push(line);
        lines.push("```");
        blank();
        return;
      }
      case "code":
        buffer += `\`${collapse(el.textContent)}\``;
        return;
      case "a": {
        const href = el.getAttribute("href");
        const value = inline(el);
        if (href && !/^\s*(javascript:|#$)/i.test(href)) {
          let url = href;
          try {
            url = new URL(href, el.baseURI).href;
          } catch {}
          buffer += `[${value || url}](${url})`;
        } else {
          buffer += value;
        }
        return;
      }
      case "img":
        return;
      case "input":
      case "select":
      case "textarea":
        return;
      case "table": {
        blank();
        for (const row of el.rows ?? []) {
          const cells = [...row.cells].map((cell) => inline(cell).replace(/\t/g, " "));
          if (cells.some(Boolean)) lines.push(prefix + cells.join("\t"));
        }
        blank();
        return;
      }
      case "iframe":
      case "frame": {
        const doc = frameDocument(el);
        if (doc?.body) {
          blank();
          visit(doc.body, depth + 1);
          blank();
        }
        return;
      }
      case "ul":
      case "ol": {
        flush();
        const saved = prefix;
        let number = Number(el.getAttribute("start")) || 1;
        for (const item of el.children) {
          if (item.localName !== "li") {
            visit(item, depth + 1);
            continue;
          }
          const itemStyle = styleOf(item);
          if (hidden(item, itemStyle)) continue;
          const marker = tag === "ol" ? `${number++}. ` : "- ";
          const indent = saved.replace(/[^ >]/g, " ");
          prefix = `${indent}${marker}`;
          for (const child of childrenOf(item)) {
            visit(child, depth + 1);
            if (child.nodeType === 1 && (child.localName === "ul" || child.localName === "ol")) prefix = `${indent}${marker}`;
          }
          flush();
          prefix = saved;
        }
        if (!saved) blank();
        return;
      }
      case "blockquote": {
        blank();
        const saved = prefix;
        prefix = `${saved}> `;
        for (const child of childrenOf(el)) visit(child, depth + 1);
        flush();
        prefix = saved;
        blank();
        return;
      }
    }
    if (tag === "details" && !el.open) {
      flush();
      for (const child of el.children) if (child.localName === "summary") visit(child, depth + 1);
      flush();
      return;
    }
    const block = style.display !== "inline" && style.display !== "contents" && !style.display.startsWith("inline");
    if (block) {
      if (tag === "p") blank();
      else flush();
    }
    for (const child of childrenOf(el)) visit(child, depth + 1);
    if (block) {
      if (tag === "p") blank();
      else flush();
    } else if (style.display.startsWith("inline-")) buffer += " ";
  };
  visit(root, 0);
  flush();
  const text = lines.join("\n").replace(/\n{3,}/g, "\n\n").replace(/[ \t]+$/gm, "").trim();
  return text;
}

function readableRoot() {
  const candidates = [...document.querySelectorAll("main, [role=main]")].filter((el) => !isUi(el) && styleOf(el).display !== "none");
  if (candidates.length) return candidates[0];
  const articles = [...document.querySelectorAll("article")].filter((el) => !isUi(el) && styleOf(el).display !== "none");
  if (articles.length === 1) return articles[0];
  return document.body ?? document.documentElement;
}

// ---------------------------------------------------------------------------
// Targets

const ROLE_ALIASES = { button: ["button", "clickable"], textbox: ["textbox", "searchbox"], input: ["textbox", "searchbox", "combobox", "spinbutton"], select: ["combobox", "listbox"], dropdown: ["combobox", "listbox"], checkbox: ["checkbox", "switch"] };

function contextOf(el) {
  for (let current = parentOf(el); current; current = parentOf(current)) {
    if (current.nodeType !== 1) continue;
    const role = roleOf(current, styleOf(current), "auto");
    if (role === "row" || role === "listitem" || role === "dialog" || role === "alertdialog" || role === "form" || role === "navigation" || role === "article" || role === "region") {
      const name = nameOf(current, role, 50);
      if (name) return `${role} ${quote(name)}`;
    }
  }
  return "";
}

function insideOpenDialog(el) {
  for (let current = el; current; current = parentOf(current)) {
    if (current.nodeType !== 1) continue;
    if (current.localName === "dialog" && current.open) return true;
    const role = current.getAttribute("role");
    if ((role === "dialog" || role === "alertdialog") && current.getAttribute("aria-modal") === "true") return true;
  }
  return false;
}

/** textContent without the extension's own UI inside it. */
function pageTextOf(el) {
  if (!el.querySelector(`[${UI_ATTR}]`)) return el.textContent;
  const copy = el.cloneNode(true);
  for (const ui of copy.querySelectorAll(`[${UI_ATTR}]`)) ui.remove();
  return copy.textContent;
}

/** Visible elements whose text is `wanted` (lower case): exact matches win, then the innermost that contain it. */
function textHolders(wanted) {
  const exact = [];
  const partial = [];
  const seen = new Set();
  const walker = document.createTreeWalker(document.body ?? document.documentElement, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.nodeValue.trim()) continue;
    // Words split over inline children ("<b>First</b> item") belong to the nearest ancestor holding all of them.
    for (let el = node.parentElement, depth = 0; el && depth < 4; el = el.parentElement, depth += 1) {
      if (seen.has(el)) break;
      const own = collapse(pageTextOf(el)).toLowerCase();
      if (!own.includes(wanted)) continue;
      seen.add(el);
      if (isUi(el) || !el.getClientRects().length || styleOf(el).visibility === "hidden") break;
      if (el.localName === "script" || el.localName === "style" || el.localName === "noscript") break;
      (own === wanted ? exact : partial).push(el);
      break;
    }
  }
  const list = exact.length ? exact : partial;
  return list.filter((el) => !list.some((other) => other !== el && el.contains(other)));
}

/**
 * The element a target names: `ref`, or `text` (accessible name,
 * case-insensitive: an exact match wins, then a unique substring; failing a
 * named element, the element holding that visible text) with an optional `role`. Answers `{ ref, description }`, or fails stale_ref,
 * not_found or ambiguous (with the candidates' snapshot lines).
 */
function resolveTarget({ ref, text, role } = {}) {
  if (ref !== undefined && ref !== null && String(ref).trim()) {
    const el = elementFor(String(ref));
    if (isUi(el)) throw new PageError("not_found", `Element ${ref} is part of UnieAI Code's own banner, not the page.`);
    return { ref: refFor(el), description: describe(el) };
  }
  const wanted = collapse(text).toLowerCase();
  if (!wanted) throw new PageError("invalid_params", "Give the element's ref (from snapshot) or its text.");
  const roleWanted = role ? String(role).trim().toLowerCase() : "";
  const roles = roleWanted ? ROLE_ALIASES[roleWanted] ?? [roleWanted] : null;
  const root = outlineRoot(null);
  const all = flatten(outlineNodes(root, "full")).map((entry) => entry.node).filter((node) => node.kind !== "text");
  const pick = (pool) => {
    const exact = [];
    const partial = [];
    for (const node of pool) {
      if (roles && !roles.includes(node.role)) continue;
      const fullName = node.name.endsWith("…") ? nameOf(node.el, node.role, 400) : node.name;
      const name = fullName.toLowerCase();
      if (!name) continue;
      if (name === wanted) exact.push(node);
      else if (name.includes(wanted)) partial.push(node);
    }
    return { exact, partial };
  };
  const innermost = (list) => list.filter((node) => !list.some((other) => other !== node && containsComposed(node.el, other.el)));
  const interactive = all.filter((node) => node.interactive);
  let { exact, partial } = pick(interactive);
  if (!exact.length && !partial.length && !roles) ({ exact, partial } = pick(all.filter((node) => !node.interactive)));
  if (!exact.length && !partial.length && roles) ({ exact, partial } = pick(all));
  let candidates = exact.length ? innermost(exact) : innermost(partial);
  if (candidates.length > 1) {
    const inDialog = candidates.filter((node) => insideOpenDialog(node.el));
    if (inDialog.length === 1) candidates = inDialog;
  }
  if (!candidates.length && (!roles || roleWanted === "text")) {
    // Plain text that is no control and has no name of its own ("the price",
    // a label in a toolbar): the smallest visible element holding the words.
    const found = textHolders(wanted);
    if (found.length === 1) return { ref: refFor(found[0]), description: describe(found[0]) };
    if (found.length > 1) {
      const shown = found.slice(0, 10).map((el) => {
        const context = contextOf(el);
        return `- ${lineFor(el)}${context ? ` (in ${context})` : ""}`;
      });
      const more = found.length > 10 ? `\n… ${found.length - 10} more` : "";
      throw new PageError("ambiguous", `${found.length} elements hold the text "${collapse(text)}":\n${shown.join("\n")}${more}\nCall again with the ref of the one you mean.`);
    }
  }
  if (!candidates.length) {
    throw new PageError(
      "not_found",
      `Nothing on the page is named "${collapse(text)}"${roleWanted ? ` with role ${roleWanted}` : ""}. Take a snapshot (or snapshot with query) to see the names and refs.`,
    );
  }
  if (candidates.length > 1) {
    const shown = candidates.slice(0, 10).map((node) => {
      const context = contextOf(node.el);
      return `- ${nodeLine(node, { ref: true })}${context ? ` (in ${context})` : ""}`;
    });
    const more = candidates.length > 10 ? `\n… ${candidates.length - 10} more` : "";
    throw new PageError("ambiguous", `${candidates.length} elements match "${collapse(text)}":\n${shown.join("\n")}${more}\nCall again with the ref of the one you mean.`);
  }
  const el = candidates[0].el;
  return { ref: refFor(el), description: describe(el) };
}

// ---------------------------------------------------------------------------
// Acting: points, values

function isDisabled(el) {
  let disabled = false;
  try {
    disabled = el.matches(":disabled");
  } catch {}
  return disabled || el.getAttribute("aria-disabled") === "true";
}

function inViewport(rect) {
  return rect.bottom > 0 && rect.right > 0 && rect.top < window.innerHeight && rect.left < window.innerWidth;
}

function scrollIntoViewIfNeeded(el) {
  const rect = topRect(el);
  const vw = document.documentElement.clientWidth || window.innerWidth;
  const vh = document.documentElement.clientHeight || window.innerHeight;
  const fully = rect.top >= 0 && rect.left >= 0 && rect.bottom <= vh && rect.right <= vw;
  if (!fully) el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
}

/** Whether a click at the element's point reaches it: the element, something inside it, its label, or an ancestor it lets clicks through to. */
function reaches(el, hit) {
  if (!hit) return false;
  if (hit === el || containsComposed(el, hit)) return true;
  if (containsComposed(hit, el)) return true;
  const labels = el.labels ? [...el.labels] : [];
  if (labels.some((label) => label === hit || containsComposed(label, hit))) return true;
  return false;
}

function meaningful(el) {
  for (let current = el; current; current = parentOf(current)) {
    if (current.nodeType !== 1) continue;
    const role = roleOf(current, styleOf(current), "auto");
    if (role && role !== "paragraph") return current;
    if (current === document.body) break;
  }
  return el;
}

/** The point to click for `ref`, after scrolling it into view, checked with a hit test. */
function clickPoint({ ref, kind = "click" } = {}) {
  const el = elementFor(ref);
  const description = describe(el);
  const line = lineFor(el);
  if (kind !== "hover" && isDisabled(el)) throw new PageError("not_editable", `${line} is disabled, so clicking it does nothing. Check the page for what it needs first (snapshot), e.g. required fields.`);
  if (el.localName === "select") {
    throw new PageError("invalid_params", `${line} is a dropdown; set it with fill (value: the option's label). Options: ${selectOptionsSummary(el) ?? "none"}.`);
  }
  if (el.localName === "input" && el.type === "file") throw new PageError("invalid_params", `${line} is a file input; use fill with the file's path as value instead of clicking it.`);
  scrollIntoViewIfNeeded(el);
  const offset = el.ownerDocument === document ? { x: 0, y: 0 } : frameOffset(el.ownerDocument);
  let target = el;
  let rects = [...el.getClientRects()];
  if (!rects.length || rects.every((rect) => rect.width * rect.height === 0)) {
    // A hidden input that shows through its label.
    const label = el.labels && [...el.labels].find((item) => item.getClientRects().length);
    if (label) {
      target = label;
      rects = [...label.getClientRects()];
    }
  }
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  let best = null;
  for (const rect of rects) {
    const left = Math.max(rect.left + offset.x, 0);
    const top = Math.max(rect.top + offset.y, 0);
    const right = Math.min(rect.right + offset.x, vw);
    const bottom = Math.min(rect.bottom + offset.y, vh);
    const area = Math.max(0, right - left) * Math.max(0, bottom - top);
    if (!best || area > best.area) best = { area, x: (left + right) / 2, y: (top + bottom) / 2 };
  }
  if (!best || best.area <= 0) {
    throw new PageError("covered", `${line} is not visible on screen (it has no size or lies outside the page), so it cannot be clicked. Look for the control that shows it (a menu or tab), or use snapshot to find another way.`);
  }
  const x = Math.round(best.x * 100) / 100;
  const y = Math.round(best.y * 100) / 100;
  if (kind !== "hover") {
    const hit = deepElementFromPoint(x, y);
    if (!reaches(target, hit) && !reaches(el, hit)) {
      const over = hit ? meaningful(hit) : null;
      const what = over ? `${describe(over)} [ref=${refFor(over)}]` : "something";
      throw new PageError("covered", `${line} is covered by ${what} at (${Math.round(x)}, ${Math.round(y)}). Close or dismiss that first (for example its close button, or keyboard Escape), then try again.`);
    }
  }
  return { x, y, ref: refFor(el), description };
}

function elementAt({ x, y }) {
  const hit = deepElementFromPoint(x, y);
  if (!hit) return { description: null, ref: null };
  const el = meaningful(hit);
  return { description: describe(el), ref: refFor(el) };
}

/** What kind of control `ref` is, for fill. */
function fillInfo({ ref }) {
  const el = elementFor(ref);
  const tag = el.localName;
  const info = { ref: refFor(el), description: describe(el), password: isPassword(el) };
  const type = (el.getAttribute("type") ?? "text").toLowerCase();
  const role = el.getAttribute("role");
  if (tag === "input" && type === "file") info.kind = "file";
  else if (tag === "input" && (type === "checkbox" || type === "radio")) info.kind = type;
  else if (role === "checkbox" || role === "switch" || role === "radio" || role === "menuitemcheckbox") info.kind = role === "radio" ? "radio" : "checkbox";
  else if (tag === "select") info.kind = "select";
  else if (tag === "input" && NATIVE_VALUE_INPUTS.has(type)) info.kind = "native";
  else if (tag === "input" && (TEXT_INPUTS.has(type) || !["button", "submit", "reset", "image", "hidden"].includes(type))) info.kind = "text";
  else if (tag === "textarea") info.kind = "text";
  else if (el.isContentEditable) info.kind = "editable";
  else info.kind = "none";
  if (info.kind !== "none" && isDisabled(el)) info.disabled = true;
  if ((tag === "input" || tag === "textarea") && el.readOnly && info.kind !== "file" && info.kind !== "checkbox" && info.kind !== "radio") info.readonly = true;
  if (info.kind === "none") {
    // A wrapper (label, custom field) around exactly one control: fill that.
    const inner = el.querySelectorAll("input:not([type=hidden]), textarea, select, [contenteditable=''], [contenteditable=true]");
    if (inner.length === 1) return fillInfo({ ref: refFor(inner[0]) });
    if (tag === "label" && el.control) return fillInfo({ ref: refFor(el.control) });
  }
  return info;
}

/** Focus a text control and select its content, so the next insertText replaces it. */
function focusSelect({ ref }) {
  const el = elementFor(ref);
  scrollIntoViewIfNeeded(el);
  el.focus({ preventScroll: true });
  if (el.localName === "input" || el.localName === "textarea") {
    try {
      el.select();
    } catch {
      try {
        el.setSelectionRange(0, el.value.length);
      } catch {}
    }
  } else if (el.isContentEditable) {
    const doc = el.ownerDocument;
    const selection = doc.getSelection();
    const range = doc.createRange();
    range.selectNodeContents(el);
    selection.removeAllRanges();
    selection.addRange(range);
  }
  const active = deepActiveElement();
  const empty = el.localName === "input" || el.localName === "textarea" ? el.value === "" : !collapse(el.textContent);
  return { focused: active === el || containsComposed(el, active), empty };
}

function readValue({ ref }) {
  const el = elementFor(ref);
  if (isPassword(el)) return { value: null };
  if (el.localName === "input" || el.localName === "textarea") return { value: el.value };
  return { value: el.isContentEditable ? String(el.innerText ?? el.textContent).replace(/\n$/, "") : collapse(el.textContent) };
}

function fire(el, type) {
  const win = el.ownerDocument.defaultView ?? window;
  el.dispatchEvent(new win.Event(type, { bubbles: true, composed: type === "input" }));
}

/** Select options of a <select> by label or value; `values` is a list for a multiple select. */
function selectOptions({ ref, values }) {
  const el = elementFor(ref);
  const options = [...el.options];
  const wanted = (Array.isArray(values) ? values : [values]).map((value) => String(value));
  if (!el.multiple && wanted.length > 1) throw new PageError("not_editable", `${describe(el)} takes one option; give one value.`);
  const chosen = [];
  for (const value of wanted) {
    const lower = collapse(value).toLowerCase();
    let option = options.find((item) => optionLabel(item).toLowerCase() === lower) ?? options.find((item) => item.value === value) ?? options.find((item) => item.value.toLowerCase() === lower);
    if (!option) {
      const partial = options.filter((item) => optionLabel(item).toLowerCase().includes(lower));
      if (partial.length === 1) option = partial[0];
    }
    if (!option) throw new PageError("not_found", `${describe(el)} has no option "${value}". Options: ${selectOptionsSummary(el) ?? "none"}.`);
    if (option.disabled) throw new PageError("not_editable", `Option "${optionLabel(option)}" of ${describe(el)} is disabled.`);
    chosen.push(option);
  }
  el.focus({ preventScroll: true });
  if (el.multiple) for (const option of options) option.selected = chosen.includes(option);
  else el.selectedIndex = options.indexOf(chosen[0]);
  fire(el, "input");
  fire(el, "change");
  return { selected: chosen.map(optionLabel) };
}

/** Check or uncheck (checkbox, switch, radio) with a click, as the user would. */
function setChecked({ ref, value }) {
  const el = elementFor(ref);
  const read = () => (el.localName === "input" ? el.checked : el.getAttribute("aria-checked") === "true");
  if (read() === value) return { changed: false, checked: value };
  const isRadio = (el.localName === "input" && el.type === "radio") || el.getAttribute("role") === "radio";
  if (isRadio && !value) throw new PageError("not_editable", `${describe(el)} is a radio button: it cannot be unchecked. Choose another option of the group instead (value true).`);
  el.click();
  if (read() !== value) throw new PageError("not_editable", `${describe(el)} did not change when clicked (the page may control it). Try click on it or on its label.`);
  return { changed: true, checked: value };
}

/** Set an input's value through the prototype's setter (what frameworks track) and fire input and change. */
function setNativeValue({ ref, value }) {
  const el = elementFor(ref);
  let proto = Object.getPrototypeOf(el);
  let setter = null;
  while (proto && !setter) {
    setter = Object.getOwnPropertyDescriptor(proto, "value")?.set ?? null;
    proto = Object.getPrototypeOf(proto);
  }
  el.focus({ preventScroll: true });
  if (setter) setter.call(el, String(value));
  else el.value = String(value);
  fire(el, "input");
  fire(el, "change");
  if (el.value !== String(value)) {
    const hint = { date: "YYYY-MM-DD", time: "HH:MM", "datetime-local": "YYYY-MM-DDTHH:MM", month: "YYYY-MM", week: "YYYY-W05", color: "#rrggbb", range: "a number within its min and max" }[el.type] ?? "another format";
    throw new PageError("not_editable", `${describe(el)} did not take "${value}"${el.value ? ` (it shows "${el.value}")` : ""}. Use the format ${hint}.`);
  }
  return { value: el.value };
}

function rectFor({ ref }) {
  const el = elementFor(ref);
  const rect = topRect(el);
  return { x: rect.left, y: rect.top, width: rect.width, height: rect.height, description: describe(el) };
}

function layoutInfo() {
  const scroller = document.scrollingElement ?? document.documentElement;
  return {
    dpr: window.devicePixelRatio || 1,
    scrollX: window.scrollX,
    scrollY: window.scrollY,
    viewportWidth: document.documentElement.clientWidth || window.innerWidth,
    viewportHeight: document.documentElement.clientHeight || window.innerHeight,
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    contentWidth: Math.max(scroller.scrollWidth, document.body?.scrollWidth ?? 0),
    contentHeight: Math.max(scroller.scrollHeight, document.body?.scrollHeight ?? 0),
  };
}

/*
 * A tab brought forward has its viewport resized for a moment: the window's
 * infobars (the debugging notice among them) slide in over several frames,
 * more slowly on a busy machine. A capture sized from a layout read during
 * the slide is cut short and differs from the next one, so a screenshot takes
 * its layout once the size has held for VIEWPORT_QUIET_MS.
 */
const VIEWPORT_QUIET_MS = 200;
const VIEWPORT_SETTLE_MAX_MS = 2000;
let viewportChangedAt = -Infinity;
window.addEventListener("resize", () => (viewportChangedAt = performance.now()));
document.addEventListener("visibilitychange", () => (viewportChangedAt = performance.now()));

/** layoutInfo once the page is visible and its viewport has stopped changing; `shown` when the tab was just brought forward. */
async function settledLayout({ shown = false } = {}) {
  const started = performance.now();
  // The resize of a tab just shown may not have reached this page yet: count the quiet time from now.
  if (shown) viewportChangedAt = Math.max(viewportChangedAt, started);
  let size = `${window.innerWidth}x${window.innerHeight}`;
  for (;;) {
    const now = performance.now();
    const current = `${window.innerWidth}x${window.innerHeight}`;
    if (current !== size) {
      size = current;
      viewportChangedAt = now;
    }
    const quiet = document.visibilityState === "visible" && now - viewportChangedAt >= VIEWPORT_QUIET_MS;
    if (quiet || now - started >= VIEWPORT_SETTLE_MAX_MS) return layoutInfo();
    await new Promise((resolve) => setTimeout(resolve, 16));
  }
}

// ---------------------------------------------------------------------------
// Scrolling

let scroller = null;

function scrollable(el, axis) {
  const style = styleOf(el);
  const overflow = axis === "y" ? style.overflowY : style.overflowX;
  if (overflow !== "auto" && overflow !== "scroll" && overflow !== "overlay") return false;
  return axis === "y" ? el.scrollHeight > el.clientHeight + 1 : el.scrollWidth > el.clientWidth + 1;
}

function metricsOf(el) {
  const doc = el === null;
  const root = document.scrollingElement ?? document.documentElement;
  const node = doc ? root : el;
  const scrollX = doc ? window.scrollX : node.scrollLeft;
  const scrollY = doc ? window.scrollY : node.scrollTop;
  const viewportWidth = doc ? document.documentElement.clientWidth : node.clientWidth;
  const viewportHeight = doc ? document.documentElement.clientHeight : node.clientHeight;
  const scrollWidth = node.scrollWidth;
  const scrollHeight = node.scrollHeight;
  return {
    scrollX: Math.round(scrollX),
    scrollY: Math.round(scrollY),
    scrollWidth,
    scrollHeight,
    viewportWidth,
    viewportHeight,
    atTop: scrollY <= 1,
    atBottom: scrollY + viewportHeight >= scrollHeight - 2,
    atLeft: scrollX <= 1,
    atRight: scrollX + viewportWidth >= scrollWidth - 2,
    container: doc ? null : `${describe(el)} [ref=${refFor(el)}]`,
  };
}

/**
 * What scrolls: with a ref, the nearest scrollable ancestor of it along
 * `axis` (else the document); without one, the document. Remembered for
 * scrollBy and scrollMetrics.
 */
function scrollPrepare({ ref, axis = "y" } = {}) {
  let x = window.innerWidth / 2;
  let y = window.innerHeight / 2;
  let start = null;
  let description = null;
  if (ref) {
    const el = elementFor(ref);
    description = describe(el);
    const rect = topRect(el);
    if (!inViewport(rect)) el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    const now = topRect(el);
    x = Math.min(Math.max(now.left + now.width / 2, 1), window.innerWidth - 1);
    y = Math.min(Math.max(now.top + now.height / 2, 1), window.innerHeight - 1);
    start = el;
  }
  scroller = null;
  for (let current = start; current; current = parentOf(current)) {
    if (current.nodeType !== 1 || current === document.body || current === document.documentElement) continue;
    if (current.ownerDocument !== document) continue;
    if (scrollable(current, axis)) {
      scroller = current;
      break;
    }
  }
  return { x, y, description, ...metricsOf(scroller) };
}

/**
 * Scroll what scrollPrepare chose by (dx, dy), instantly. Scrolling the node
 * directly, rather than sending a wheel, never chains into another scrolling
 * element under the pointer once this one reaches its end, and is not left
 * animating after the call returns.
 */
function scrollByAmount({ dx = 0, dy = 0 }) {
  if (scroller && !scroller.isConnected) scroller = null;
  (scroller ?? window).scrollBy({ left: dx, top: dy, behavior: "instant" });
  return metricsOf(scroller);
}

function scrollMetrics() {
  if (scroller && !scroller.isConnected) scroller = null;
  return metricsOf(scroller);
}

function scrollIntoViewFn({ ref }) {
  const el = elementFor(ref);
  el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
  return { description: describe(el), ...metricsOf(null) };
}

// ---------------------------------------------------------------------------
// Waiting for text

function visibleText() {
  const parts = [document.body?.innerText ?? ""];
  const visit = (root, depth) => {
    if (depth > 10) return;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    for (let el = walker.nextNode(); el; el = walker.nextNode()) {
      if (el.hasAttribute(UI_ATTR)) continue;
      if (el.shadowRoot) {
        for (const child of el.shadowRoot.children) if (child.innerText !== undefined && !SKIP_TAGS.has(child.localName)) parts.push(child.innerText);
        visit(el.shadowRoot, depth + 1);
      }
      if (el.localName === "iframe" || el.localName === "frame") {
        const doc = frameDocument(el);
        if (doc?.body) {
          parts.push(doc.body.innerText ?? "");
          visit(doc.body, depth + 1);
        }
      }
    }
  };
  if (document.body) visit(document.body, 0);
  return collapse(parts.join(" ")).toLowerCase();
}

// ---------------------------------------------------------------------------
// DOM quiet: when the page last changed (the extension's own UI aside)

let lastMutation = performance.now();
const observed = new WeakSet();
const observer = new MutationObserver((records) => {
  for (const record of records) {
    const target = record.target;
    if (target && isUi(target)) continue;
    if (record.type === "childList") {
      const nodes = [...record.addedNodes, ...record.removedNodes];
      if (nodes.length && nodes.every((node) => node.nodeType === 1 && node.hasAttribute(UI_ATTR))) continue;
    }
    lastMutation = performance.now();
    return;
  }
});
const OBSERVE = { subtree: true, childList: true, attributes: true, characterData: true };

function observeRoot(root) {
  if (!root || observed.has(root)) return;
  observed.add(root);
  try {
    observer.observe(root, OBSERVE);
  } catch {}
}
observeRoot(document);

// ---------------------------------------------------------------------------
// Changes: the page outlined before an action and after it, compared

const OUTLINE_KEY = new WeakMap();
let outlineSeq = 0;
const keyOf = (el) => {
  let key = OUTLINE_KEY.get(el);
  if (!key) {
    key = `k${++outlineSeq}`;
    OUTLINE_KEY.set(el, key);
  }
  return key;
};

const CHANGE_BUDGET = 1500;
const PRIORITY_ROLES = new Set(["dialog", "alertdialog", "alert", "status", "log"]);
let before = null;

/** Flat entries `{ key, node, parentKey, sig }` of the page as change detection sees it. */
function changeEntries() {
  const root = outlineRoot(null);
  const nodes = outlineNodes(root, "full", { textMax: 160 });
  const entries = new Map();
  const visit = (list, parentKey) => {
    const seen = new Map();
    for (const node of list) {
      let key;
      if (node.kind === "text") {
        const base = `${parentKey}|t|${node.text}`;
        const index = (seen.get(base) ?? 0) + 1;
        seen.set(base, index);
        key = `${base}|${index}`;
      } else {
        key = keyOf(node.el);
      }
      const states = (node.states ?? []).filter((state) => state !== "focused");
      entries.set(key, { key, node, parentKey, states, sig: node.kind === "text" ? `text|${node.text}` : `${node.role}|${node.name}|${states.join(",")}|${node.value ?? ""}` });
      visit(node.children ?? [], key);
    }
  };
  visit(nodes, "root");
  return { entries, nodes, root };
}

function changesBefore() {
  before = { entries: changeEntries().entries, url: location.href };
  return { count: before.entries.size };
}

const describeStates = (states) => {
  const set = new Set(states);
  return set;
};

function stateChange(oldStates, newStates) {
  const was = describeStates(oldStates);
  const now = describeStates(newStates);
  const parts = [];
  const pairs = [
    ["checked", "unchecked", "checked"],
    ["checked=mixed", "not mixed", "mixed"],
    ["disabled", "enabled", "disabled"],
    ["expanded", "not expanded", "expanded"],
    ["collapsed", "not collapsed", "collapsed"],
    ["selected", "not selected", "selected"],
    ["pressed", "not pressed", "pressed"],
    ["invalid", "valid", "invalid"],
    ["required", "optional", "required"],
    ["readonly", "editable", "readonly"],
  ];
  for (const [state, off, on] of pairs) {
    if (state === "collapsed" && (was.has("expanded") || now.has("expanded"))) continue;
    if (was.has(state) !== now.has(state)) parts.push(was.has(state) ? `${on} → ${off}` : `${off} → ${on}`);
  }
  return parts;
}

function topOfOutline(budget) {
  const nodes = outlineNodes(outlineRoot(null), "interactive");
  const total = countNodes(nodes);
  const lines = renderLines(nodes);
  if (!lines.length) {
    const text = markdownOf(readableRoot());
    return text ? cut(text, budget) : "The page is empty.";
  }
  return joinWithin(lines, budget, total, "Take a snapshot to see the rest.").text;
}

/** The `changes` text for the action that began with changesBefore. */
function changesAfter({ kind = "action", budget = CHANGE_BUDGET } = {}) {
  const previous = before;
  before = null;
  if (kind !== "action" || !previous) return { text: topOfOutline(budget), mode: "outline" };
  const { entries } = changeEntries();
  const appeared = [];
  const gone = [];
  const changed = [];
  for (const [key, entry] of entries) {
    const old = previous.entries.get(key);
    if (!old) {
      appeared.push(entry);
      continue;
    }
    if (entry.node.kind === "text" || old.sig === entry.sig) continue;
    const parts = stateChange(old.states, entry.states);
    const oldNode = old.node;
    const node = entry.node;
    const leafish = node.interactive || ALWAYS.has(node.role) || !(node.children ?? []).length;
    if ((oldNode.value ?? "") !== (node.value ?? "")) parts.push(`value ${quote(oldNode.value ?? "")} → ${quote(node.value ?? "")}`);
    if (oldNode.name !== node.name && leafish) parts.push(`was ${quote(oldNode.name)}`);
    if (parts.length) changed.push({ entry, parts });
  }
  for (const [key, entry] of previous.entries) if (!entries.has(key)) gone.push(entry);

  // Re-rendered elements (same line, new element) are not changes.
  const goneBySig = new Map();
  for (const entry of gone) goneBySig.set(entry.sig, (goneBySig.get(entry.sig) ?? 0) + 1);
  const appearedKept = [];
  for (const entry of appeared) {
    const count = goneBySig.get(entry.sig) ?? 0;
    if (count > 0) {
      goneBySig.set(entry.sig, count - 1);
      entry.matched = true;
    } else appearedKept.push(entry);
  }
  const usedGone = new Map();
  const goneKept = [];
  for (const entry of gone) {
    const matchedCount = appeared.filter((item) => item.matched && item.sig === entry.sig).length;
    const used = usedGone.get(entry.sig) ?? 0;
    if (used < matchedCount) {
      usedGone.set(entry.sig, used + 1);
      continue;
    }
    goneKept.push(entry);
  }

  if (!appearedKept.length && !goneKept.length && !changed.length) return { text: "No change on the page.", mode: "none" };
  const totalBefore = previous.entries.size;
  const totalAfter = entries.size;
  const churn = appearedKept.length + goneKept.length;
  if (location.href !== previous.url && churn > 0.5 * Math.max(totalBefore, totalAfter)) return { text: topOfOutline(budget), mode: "outline" };
  if (churn > 0.7 * (totalBefore + totalAfter) && totalAfter > 6) return { text: topOfOutline(budget), mode: "outline" };

  const appearedKeys = new Set(appearedKept.map((entry) => entry.key));
  const goneKeys = new Set(goneKept.map((entry) => entry.key));
  const appearedTops = appearedKept.filter((entry) => !appearedKeys.has(entry.parentKey));
  const goneTops = goneKept.filter((entry) => !goneKeys.has(entry.parentKey));
  const subtreeHas = (node, test) => test(node) || (node.children ?? []).some((child) => subtreeHas(child, test));
  const priority = (entry) => {
    if (subtreeHas(entry.node, (node) => PRIORITY_ROLES.has(node.role))) return 0;
    if (subtreeHas(entry.node, (node) => node.interactive)) return 1;
    return 2;
  };
  const order = appearedTops.map((entry, index) => ({ entry, index, priority: priority(entry) })).sort((a, b) => a.priority - b.priority || a.index - b.index);

  // Only the parts of an appeared subtree that are new are shown under it.
  const onlyNew = (node) => ({ ...node, children: (node.children ?? []).filter((child) => child.kind === "text" || appearedKeys.has(keyOf(child.el)) || !child.el).map(onlyNew) });
  const out = [];
  let used = 0;
  const reserve = Math.min(changed.length * 70, 400) + Math.min(goneTops.length * 50, 250);
  const push = (text) => {
    out.push(text);
    used += text.length + 1;
  };
  let skippedAppeared = 0;
  if (order.length) {
    push("Appeared:");
    for (const { entry } of order) {
      const node = entry.node.kind === "text" ? entry.node : onlyNew(entry.node);
      const lines = renderLines([node], { depth: 0 }).map((line) => line.text);
      const room = budget - reserve - used;
      if (lines.join("\n").length + 1 <= room) {
        for (const line of lines) push(line);
      } else if (lines[0].length + 1 <= room) {
        let added = 0;
        for (const line of lines) {
          if (line.length + 1 > budget - reserve - used) break;
          push(line);
          added++;
        }
        skippedAppeared += lines.length - added;
      } else {
        skippedAppeared += lines.length;
      }
    }
    if (skippedAppeared) push(`… ${skippedAppeared} more new elements; take a snapshot to see them.`);
  }
  if (goneTops.length) {
    push("Gone:");
    let skipped = 0;
    for (const entry of goneTops) {
      const line = `- ${entry.node.kind === "text" ? `text ${quote(entry.node.text)}` : nodeLine(entry.node, { ref: false })}`;
      if (used + line.length + 1 > budget - Math.min(changed.length * 70, 400)) {
        skipped++;
        continue;
      }
      push(line);
    }
    if (skipped) push(`… ${skipped} more gone.`);
  }
  if (changed.length) {
    push("Changed:");
    let skipped = 0;
    for (const { entry, parts } of changed) {
      const node = entry.node;
      const line = `- ${node.role}${node.name ? ` ${quote(node.name)}` : ""}${node.interactive ? ` [ref=${refFor(node.el)}]` : ""}: ${parts.join("; ")}`;
      if (used + line.length + 1 > budget) {
        skipped++;
        continue;
      }
      push(line);
    }
    if (skipped) push(`… ${skipped} more changed.`);
  }
  return { text: out.join("\n"), mode: "diff" };
}

// ---------------------------------------------------------------------------

const api = {
  version: 1,
  /** Set by page-world.js after evaluation: which sources this world runs. */
  build: null,
  PageError,
  fail(code, message) {
    throw new PageError(code, message);
  },
  define(name, fn) {
    fns[name] = fn;
  },
  has(name) {
    return name in fns;
  },
  init({ refBase } = {}) {
    if (Number.isInteger(refBase) && refBase > nextRef && refs.size === 0) {
      firstRef = refBase;
      nextRef = refBase;
    }
  },
  refFor,
  peekRef,
  elementFor,
  describe,
  lineFor,
  isUi,
  outline: (root, opts) => buildOutline(root ?? outlineRoot(null), opts),
  get nextRef() {
    return nextRef;
  },
  get firstRef() {
    return firstRef;
  },
  async call(name, args) {
    const fn = fns[name];
    if (!fn) return { ok: false, code: "internal", message: `The page function ${name} is missing; reload the extension.`, nextRef };
    try {
      const value = await fn(args ?? {}, api);
      return { ok: true, value: value === undefined ? null : value, nextRef };
    } catch (error) {
      if (error instanceof PageError) return { ok: false, code: error.code, message: error.message, nextRef };
      return { ok: false, code: "internal", message: `The page script failed: ${error?.message ?? error}`, nextRef };
    }
  },
};

api.define("ping", () => ({ url: location.href, title: document.title, readyState: document.readyState }));
api.define("checkRef", ({ ref }) => {
  elementFor(ref);
  return true;
});
api.define("resolveTarget", resolveTarget);
api.define("describeRef", ({ ref }) => {
  const el = elementFor(ref);
  return { ref: refFor(el), description: describe(el), line: lineFor(el) };
});
api.define("snapshot", (args) => ({ url: location.href, title: document.title, ...snapshotText(args) }));
api.define("pageText", ({ ref, maxChars = 20_000, offset = 0 } = {}) => {
  const root = ref ? elementFor(ref) : readableRoot();
  const full = markdownOf(root);
  const start = Math.max(0, Math.min(Number(offset) || 0, full.length));
  let end = Math.min(full.length, start + Math.max(1, maxChars));
  if (end < full.length) {
    const newline = full.lastIndexOf("\n", end);
    if (newline > start + maxChars / 2) end = newline + 1;
  }
  return { url: location.href, title: document.title, text: full.slice(start, end), totalChars: full.length, offset: start, nextOffset: end, truncated: end < full.length };
});
api.define("clickPoint", clickPoint);
api.define("elementAt", elementAt);
api.define("fillInfo", fillInfo);
api.define("focusSelect", focusSelect);
api.define("focusRef", ({ ref }) => {
  const el = elementFor(ref);
  el.focus({ preventScroll: true });
  return { focused: deepActiveElement() === el };
});
api.define("readValue", readValue);
api.define("selectOptions", selectOptions);
api.define("setChecked", setChecked);
api.define("setNativeValue", setNativeValue);
api.define("rectFor", rectFor);
api.define("layoutInfo", layoutInfo);
api.define("settledLayout", settledLayout);
api.define("scrollPrepare", scrollPrepare);
api.define("scrollMetrics", scrollMetrics);
api.define("scrollIntoView", scrollIntoViewFn);
api.define("scrollByAmount", scrollByAmount);
api.define("scrollToPosition", async ({ x = 0, y = 0 }) => {
  window.scrollTo({ left: x, top: y, behavior: "instant" });
  // Two frames, so what is captured next is painted at the new position.
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 120);
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        clearTimeout(timer);
        resolve();
      }),
    );
  });
  return { scrollX: window.scrollX, scrollY: window.scrollY };
});
api.define("hasText", ({ text }) => visibleText().includes(collapse(text).toLowerCase()));
api.define("focusedInfo", () => {
  const el = deepActiveElement();
  if (!el || el === document.body || el === document.documentElement) return { description: null, ref: null };
  return { description: describe(el), ref: refFor(el) };
});
api.define("quietAge", () => ({ age: performance.now() - lastMutation, readyState: document.readyState }));
api.define("changesBefore", changesBefore);
api.define("changesAfter", changesAfter);

globalThis.__unieai = api;
