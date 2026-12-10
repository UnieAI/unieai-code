// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * page/user-ui.js — the banner the person sees when the agent needs them
 * (user.ask) or when they point at something for the agent (a note).
 * Evaluated in the isolated world after runtime.js.
 *
 * The banner's host element carries `data-unieai-ui` (snapshots, change
 * detection and settling skip it) and holds a closed shadow root, so the
 * page can neither read nor restyle what is inside. Only `isTrusted` events
 * count: the page cannot press a button or pick an element for the user.
 *
 * Answers leave through `__unieaiUserAnswer`, a CDP binding the extension
 * adds with `executionContextName: "unieai_code"`: it exists in this world
 * only, never in the page's own. Messages are JSON
 * `{ id, kind: "continue" | "text" | "picked" | "note" | "cancel", text?, ref?, description? }`,
 * plus `{ id, kind: "position", position: "top" | "bottom" }` when the person
 * moves the banner (not an answer).
 *
 * Page functions:
 *   userUi.show({ id, mode, message, labels, picker, position })   show (or keep) the banner; { fresh } tells whether it was (re)built
 *   userUi.hide({ id? })                                  remove it
 *   userUi.picked({ element })                            the browser's own picker chose `element`
 *
 * `mode` is "continue", "text", "element" or "note" (pick, then an optional
 * sentence). `picker` is "browser" when the extension runs the browser's
 * inspect mode (the page sees no events of the pick), or "page" for this
 * script's own capture-phase listeners.
 */
const api = globalThis.__unieai;
const BINDING = "__unieaiUserAnswer";
/**
 * The extension calls userUi.show every 500 ms while it waits. When the calls
 * stop (the session closed, the debugger was detached, the worker went away)
 * nothing could take the answer any more, so the banner removes itself.
 */
const ORPHAN_MS = 4000;

let ui = null;
let watchdog = null;

function send(message) {
  const answer = globalThis[BINDING];
  if (typeof answer === "function") answer(JSON.stringify(message));
}

const flat = (text, max = 80) => {
  const value = String(text ?? "").replace(/\s+/g, " ").trim();
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
};

/** A short description of an element: the snapshot's own when page/runtime.js has one, else tag and text. */
function describeElement(element) {
  if (typeof api.describe === "function") {
    try {
      const described = api.describe(element);
      if (described) return described;
    } catch {}
  }
  const tag = element.tagName.toLowerCase();
  const name = flat(element.getAttribute("aria-label") || element.getAttribute("alt") || element.getAttribute("title") || element.getAttribute("placeholder") || element.innerText || element.value || "");
  return name ? `${tag} "${name.replace(/"/g, "'")}"` : tag;
}

/*
 * Token values: the same as the token block of ui.css (the extension pages'
 * stylesheet), which a page's CSP and the shadow root keep this banner from
 * loading. A change to one goes to the other.
 */
const TOKENS = {
  light: {
    bg: "#ffffff",
    fg: "#171717",
    "fg-secondary": "#595959",
    hover: "#f2f2f2",
    border: "#e0e0e0",
    "border-strong": "#b8b8b8",
    "control-border": "#8c8c8c",
    "primary-bg": "#171717",
    "primary-fg": "#ffffff",
    "primary-hover": "#000000",
    shadow: "rgba(0, 0, 0, 0.14)",
  },
  dark: {
    bg: "#0a0a0a",
    fg: "#ededed",
    "fg-secondary": "#a1a1a1",
    hover: "#1a1a1a",
    border: "#2e2e2e",
    "border-strong": "#444444",
    "control-border": "#636363",
    "primary-bg": "#ededed",
    "primary-fg": "#0a0a0a",
    "primary-hover": "#ffffff",
    shadow: "rgba(0, 0, 0, 0.6)",
  },
  font: '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang TC", "Microsoft JhengHei", "Noto Sans TC", sans-serif',
  fs: "14px",
  "fs-1": "13px",
  radius: "6px",
};
const vars = (set) =>
  Object.entries(set)
    .map(([name, value]) => `--u-${name}: ${value};`)
    .join(" ");

/*
 * The variables are set on the banner's own elements, not on :host: the page
 * can style the host element (and custom properties inherit through it), but
 * not what is inside the closed shadow root.
 */
const STYLE = `
:host { all: initial; }
.bar, .outline { ${vars(TOKENS.light)} --u-font: ${TOKENS.font}; --u-fs: ${TOKENS.fs}; --u-fs-1: ${TOKENS["fs-1"]}; --u-radius: ${TOKENS.radius}; }
@media (prefers-color-scheme: dark) {
  .bar, .outline { ${vars(TOKENS.dark)} }
}
.bar {
  box-sizing: border-box; width: 100%;
  font: var(--u-fs)/1.45 var(--u-font); -webkit-font-smoothing: antialiased;
  color: var(--u-fg); background: var(--u-bg); caret-color: var(--u-fg);
  /* Browser-level UI on any page, light or dark: a firm edge and a shadow towards the page. */
  border-bottom: 1px solid var(--u-border-strong);
  box-shadow: 0 2px 12px var(--u-shadow);
  pointer-events: auto;
}
/*
 * While picking: a pill with the page showing around it, so what sits at the
 * top of a page (its own header, often what is meant) stays in reach. The
 * host lets clicks through; only the pill takes them.
 */
.bar.compact {
  width: auto; max-width: min(560px, calc(100vw - 16px)); margin: 8px auto 0;
  border: 1px solid var(--u-border-strong); border-radius: 10px;
}
.bar.compact.bottom { margin: 0 auto 8px; border: 1px solid var(--u-border-strong); }
.bar.compact .inner { padding: 6px 6px 6px 12px; flex-wrap: nowrap; }
.bar.compact .text { flex: 0 1 auto; }
.bar.bottom { border-bottom: 0; border-top: 1px solid var(--u-border-strong); box-shadow: 0 -2px 12px var(--u-shadow); }
.inner { box-sizing: border-box; padding: 8px 12px 8px 16px; display: flex; flex-wrap: wrap; align-items: flex-start; gap: 8px 14px; }
.who { display: inline-flex; align-items: center; gap: 6px; font-size: var(--u-fs-1); font-weight: 600; white-space: nowrap; flex: none; min-height: 30px; }
.who svg { width: 18px; height: 18px; flex: none; }
.who .label { font-weight: 400; color: var(--u-fg-secondary); }
/* The hairline between who is asking and what is asked. */
.who::after { content: ""; width: 1px; height: 18px; margin-left: 6px; background: var(--u-border); }
/* Rows line up with the 30px controls; a long message grows downwards from the first line. */
.text { flex: 1 1 240px; min-width: 0; padding: 5px 0; display: flex; align-items: baseline; gap: 2px 10px; flex-wrap: wrap; }
.msg {
  flex: 1 1 200px; min-width: 0; white-space: pre-wrap; overflow-wrap: anywhere; text-wrap: pretty;
  display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden;
}
.msg.open { display: block; -webkit-line-clamp: unset; max-height: 40vh; overflow-y: auto; scrollbar-color: var(--u-border-strong) transparent; }
.hint { color: var(--u-fg-secondary); }
.hint strong { color: var(--u-fg); font-weight: 600; }
/* While picking, the hint is the whole message. */
.hint.prompt { color: var(--u-fg); }
.actions { display: flex; gap: 6px; align-items: center; margin-left: auto; flex: 0 1 auto; min-width: 0; }
.actions.wide { flex: 1 1 360px; }
button {
  box-sizing: border-box; height: 30px; margin: 0;
  font: inherit; font-size: var(--u-fs-1); font-weight: 500; line-height: 1.3;
  border-radius: var(--u-radius); padding: 0 12px; cursor: pointer; white-space: nowrap; flex: none;
  border: 1px solid var(--u-border); background: transparent; color: var(--u-fg);
  transition: background-color 120ms ease-out, border-color 120ms ease-out;
}
button:hover:not(:disabled) { background: var(--u-hover); border-color: var(--u-border-strong); }
button:active:not(:disabled) { border-color: var(--u-control-border); }
button.primary { background: var(--u-primary-bg); border-color: transparent; color: var(--u-primary-fg); }
button.primary:hover:not(:disabled) { background: var(--u-primary-hover); border-color: transparent; }
button.link {
  height: auto; padding: 0; border: 0; background: transparent; color: var(--u-fg);
  text-decoration: underline; text-underline-offset: 2px; text-decoration-color: var(--u-border-strong);
}
button.link:hover:not(:disabled), button.link:active:not(:disabled) { background: transparent; text-decoration-color: currentColor; }
button.icon { width: 30px; padding: 0; border-color: transparent; color: var(--u-fg-secondary); display: inline-grid; place-items: center; }
button.icon:hover:not(:disabled) { color: var(--u-fg); border-color: transparent; }
button.icon svg { width: 14px; height: 14px; }
button:disabled { opacity: 0.4; cursor: default; }
button:focus-visible { outline: 2px solid var(--u-fg); outline-offset: 2px; }
input {
  font: inherit; font-size: var(--u-fs-1); box-sizing: border-box; height: 30px; margin: 0;
  flex: 1 1 180px; min-width: 180px; padding: 0 9px;
  color: var(--u-fg); background: var(--u-bg); border: 1px solid var(--u-control-border); border-radius: var(--u-radius);
}
input:focus { outline: none; border-color: var(--u-fg); box-shadow: 0 0 0 1px var(--u-fg); }
input::placeholder { color: var(--u-fg-secondary); opacity: 1; }
::selection { background: color-mix(in srgb, var(--u-fg) 18%, transparent); }
/* The page's own picker: a two-tone frame that shows on light and dark pages alike. */
.outline {
  position: fixed; pointer-events: none; display: none; box-sizing: border-box; border-radius: 2px;
  border: 2px solid #171717; box-shadow: 0 0 0 1px #ffffff, inset 0 0 0 1px #ffffff;
  background: rgba(23, 23, 23, 0.08);
}
@media (prefers-reduced-motion: reduce) {
  button { transition: none; }
}
`;

const HOST_RULES = [
  "all: initial",
  "display: block",
  "position: fixed",
  "left: 0",
  "right: 0",
  "z-index: 2147483647",
  "margin: 0",
  "padding: 0",
  "border: 0",
  "transform: none",
  "opacity: 1",
  "visibility: visible",
  "pointer-events: none",
];
const hostStyle = (position) => [...HOST_RULES, position === "bottom" ? "bottom: 0" : "top: 0"].map((rule) => `${rule} !important`).join("; ");

const SVG_NS = "http://www.w3.org/2000/svg";

function svg(viewBox, paths, { stroke = "currentColor", width = 2 } = {}) {
  const node = document.createElementNS(SVG_NS, "svg");
  node.setAttribute("viewBox", viewBox);
  node.setAttribute("aria-hidden", "true");
  node.setAttribute("fill", "none");
  node.setAttribute("stroke", stroke);
  node.setAttribute("stroke-width", String(width));
  node.setAttribute("stroke-linecap", "round");
  node.setAttribute("stroke-linejoin", "round");
  for (const d of paths) {
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("d", d);
    node.append(path);
  }
  return node;
}

/** The product mark, drawn on its pixel grid: a page cannot block it the way its CSP can block an image. */
const MARK = [
  ["#1f1e24", "M6 1h4v1h-4zM16 1h3v1h-3zM6 2h5v1h-5zM15 2h5v1h-5zM4 3h8v1h-8zM14 3h7v1h-7zM4 4h8v1h-8zM14 4h7v1h-7zM4 5h8v1h-8zM14 5h7v1h-7zM4 6h8v1h-8zM14 6h7v1h-7zM4 7h8v1h-8zM14 7h7v1h-7zM4 8h8v1h-8zM14 8h7v1h-7zM4 9h8v1h-8zM14 9h7v1h-7zM4 10h8v1h-8zM14 10h7v1h-7zM4 11h8v1h-8zM14 11h7v1h-7zM4 12h17v1h-17zM4 13h18v1h-18zM3 14h20v1h-20zM1 15h23v1h-23zM1 16h24v1h-24zM1 17h24v1h-24zM1 18h24v1h-24zM1 19h24v1h-24zM1 20h24v1h-24zM2 21h22v1h-22zM3 22h20v1h-20zM4 23h18v1h-18zM4 24h17v1h-17z"],
  ["#ffffff", "M7 2h2v1h-2zM17 2h1v1h-1zM7 3h3v1h-3zM16 3h3v1h-3zM5 4h6v1h-6zM15 4h5v1h-5zM5 5h6v1h-6zM15 5h5v1h-5zM5 6h6v1h-6zM15 6h5v1h-5zM5 7h6v1h-6zM15 7h5v1h-5zM5 8h6v1h-6zM15 8h5v1h-5zM5 9h6v1h-6zM15 9h5v1h-5zM5 10h6v1h-6zM15 10h5v1h-5zM5 11h6v1h-6zM15 11h5v1h-5zM5 12h6v1h-6zM15 12h5v1h-5zM5 13h15v1h-15zM5 14h16v1h-16zM4 15h18v1h-18zM2 16h21v1h-21zM2 17h22v1h-22zM2 18h22v1h-22zM2 19h22v1h-22zM3 20h20v1h-20zM4 21h18v1h-18zM5 22h16v1h-16zM5 23h15v1h-15z"],
  ["#1f1e24", "M9 15h1v1h-1zM16 15h1v1h-1zM8 16h2v1h-2zM16 16h2v1h-2zM8 17h2v1h-2zM16 17h2v1h-2zM8 18h2v1h-2zM16 18h2v1h-2zM9 19h1v1h-1zM12 19h2v1h-2zM12 20h2v1h-2z"],
];
function productIcon() {
  const node = document.createElementNS(SVG_NS, "svg");
  node.setAttribute("viewBox", "0 0 26 26");
  node.setAttribute("aria-hidden", "true");
  node.setAttribute("shape-rendering", "crispEdges");
  for (const [fill, d] of MARK) {
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("fill", fill);
    path.setAttribute("d", d);
    node.append(path);
  }
  return node;
}

/** An arrow towards where the banner would go. */
const moveIcon = (toBottom) => svg("0 0 16 16", toBottom ? ["M8 3v10", "M4 9l4 4 4-4"] : ["M8 13V3", "M4 7l4-4 4 4"], { width: 1.75 });

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null) continue;
    if (key === "text") node.textContent = value;
    else node.setAttribute(key, value);
  }
  for (const child of children) if (child) node.append(child);
  return node;
}

/** A click or key the person made: trusted, and for clicks from a pointer or a deliberate key on the focused control. */
const trusted = (event) => event.isTrusted === true;

function onTrusted(node, type, handler) {
  node.addEventListener(type, (event) => {
    if (!trusted(event)) return;
    handler(event);
  });
}

/**
 * The picked element in the person's words ("the “Save” button"), from the
 * description the agent gets (`button "Save"`), which stays as it is.
 */
function spokenElement(description, nouns = {}) {
  const match = /^(\S+)(?: "((?:[^"\\]|\\.)*)")?$/.exec(String(description ?? ""));
  const fill = (template, value) => String(template ?? "").split("\u0001").join(value);
  if (!match) return description ? fill(nouns.text, flat(description, 60)) : nouns.other;
  const [, role, raw] = match;
  const name = raw ? flat(raw.replace(/\\(.)/g, "$1"), 60) : "";
  if (role === "button" && name) return fill(nouns.button, name);
  if (role === "link" && name) return fill(nouns.link, name);
  if (["textbox", "searchbox", "combobox", "input", "textarea"].includes(role)) return nouns.field;
  if (role === "img" || role === "image") return nouns.image;
  return name ? fill(nouns.text, name) : `<${role}>`;
}

/** Show "Show all" only when the message is cut off. */
function fitMessage(state) {
  const msg = state.els.msg;
  const more = state.els.more;
  if (!msg || !more || !state.host.isConnected) return;
  if (msg.classList.contains("open")) {
    more.hidden = false;
    return;
  }
  more.hidden = msg.scrollHeight <= msg.clientHeight + 1;
}

function place(state) {
  state.host.setAttribute("style", hostStyle(state.position));
  state.els.bar?.classList.toggle("bottom", state.position === "bottom");
  const move = state.els.move;
  if (move) {
    const toBottom = state.position !== "bottom";
    const text = toBottom ? state.labels.moveDown : state.labels.moveUp;
    move.setAttribute("aria-label", text);
    move.setAttribute("title", text);
    move.replaceChildren(moveIcon(toBottom));
  }
}

/** Top to bottom or back. The extension keeps the choice while this banner lives (a navigation rebuilds it). */
function moveBar(state) {
  state.position = state.position === "bottom" ? "top" : "bottom";
  place(state);
  send({ id: state.id, kind: "position", position: state.position });
}

function buildBar(state) {
  const { labels } = state;
  const shadow = state.shadow;
  shadow.replaceChildren();
  shadow.append(el("style", { text: STYLE }));
  const inner = el("div", { class: "inner" });
  const name = labels.who ? `${labels.brand} · ${labels.who}` : labels.brand;
  const bar = el("div", { class: state.phase === "picking" ? "bar compact" : "bar", role: "region", "aria-label": name }, [inner]);
  shadow.append(bar);
  state.outline = el("div", { class: "outline" });
  shadow.append(state.outline);
  state.els = { bar };
  inner.append(el("span", { class: "who" }, [productIcon(), el("span", { text: labels.brand }), labels.who ? el("span", { class: "label", text: `· ${labels.who}` }) : null]));

  const text = el("div", { class: "text", "aria-live": "polite" });
  inner.append(text);
  if (state.phase === "picking") {
    text.append(el("span", { class: "hint prompt", text: labels.pickHint }));
  } else if (state.picked) {
    text.append(el("span", { class: "hint" }, [`${labels.pointedAt} `, el("strong", { text: spokenElement(state.picked.description, labels.nouns) })]));
  } else if (state.message) {
    const msg = el("span", { class: "msg", text: state.message });
    const more = el("button", { type: "button", class: "link", "data-action": "more", "aria-expanded": "false", text: labels.showAll });
    more.hidden = true;
    onTrusted(more, "click", () => {
      const open = !msg.classList.contains("open");
      msg.classList.toggle("open", open);
      more.textContent = open ? labels.showLess : labels.showAll;
      more.setAttribute("aria-expanded", String(open));
      fitMessage(state);
    });
    state.els.msg = msg;
    state.els.more = more;
    text.append(msg, more);
  }

  const button = (key, label, secondary, handler) => {
    const node = el("button", { type: "button", class: secondary ? null : "primary", "data-action": key, text: label });
    onTrusted(node, "click", handler);
    state.els[key] = node;
    return node;
  };
  const cancel = (label) => button("cancel", label, true, () => finish({ kind: "cancel" }));
  const input = (placeholder, onEnter) => {
    const node = el("input", { type: "text", "aria-label": placeholder, placeholder, autocomplete: "off" });
    onTrusted(node, "keydown", (event) => {
      if (event.key === "Enter" && !event.isComposing) {
        event.preventDefault();
        onEnter();
      }
    });
    state.els.input = node;
    return node;
  };

  const move = el("button", { type: "button", class: "icon", "data-action": "move" });
  onTrusted(move, "click", () => moveBar(state));
  state.els.move = move;

  let actions;
  if (state.mode === "continue") {
    actions = [cancel(labels.cannot), button("continue", labels.continue, false, () => finish({ kind: "continue" }))];
  } else if (state.mode === "text") {
    const submit = () => {
      if (field.value.trim()) finish({ kind: "text", text: field.value });
    };
    const field = input(labels.textPlaceholder, submit);
    const sendButton = button("send", labels.send, false, submit);
    sendButton.disabled = true;
    field.addEventListener("input", () => (sendButton.disabled = !field.value.trim()));
    actions = [field, cancel(labels.cannot), sendButton];
  } else if (state.phase === "picking") {
    actions = [cancel(labels.cancel)];
  } else {
    // A note: the element is picked, an optional sentence goes with it.
    const submit = () => finish({ kind: "note", text: state.els.input.value, ref: state.picked.ref, description: state.picked.description });
    // It goes with the person's next message, not to the agent now: "Attach", not "Send".
    actions = [input(labels.notePlaceholder, submit), cancel(labels.cancel), button("send", labels.attach || labels.send, false, submit)];
  }
  const wide = actions.some((node) => node.tagName === "INPUT");
  inner.append(el("div", { class: wide ? "actions wide" : "actions" }, [...actions, move]));
  place(state);
}

function finish(message) {
  if (!ui) return;
  const state = ui;
  send({ id: state.id, ...message });
  // The extension removes the banner once it has the answer; hide it now so nothing is pressed twice.
  teardown();
}

/** The element under the pointer for the page's own picker: not the banner. */
function targetOf(event) {
  if (!ui) return null;
  const path = event.composedPath();
  if (path.includes(ui.host)) return null;
  let node = path[0];
  if (node && node.nodeType !== 1) node = node.parentElement;
  return node && node.nodeType === 1 && node !== document.documentElement ? node : null;
}

function pick(element) {
  const state = ui;
  if (!state || state.phase !== "picking") return null;
  const picked = { ref: api.refFor(element), description: describeElement(element) };
  if (state.mode === "element") {
    finish({ kind: "picked", ...picked });
    return { done: true, ...picked };
  }
  state.picked = picked;
  state.pickedEl = element;
  state.phase = "input";
  stopPagePicker();
  buildBar(state);
  framePicked(state);
  // The person just clicked: the sentence is next.
  state.els.input?.focus();
  return { done: false, ...picked };
}

// The page's own picker, when the browser's inspect mode is not available.
const SWALLOWED = ["pointerdown", "pointerup", "mousedown", "mouseup", "click", "dblclick", "auxclick", "contextmenu"];

function startPagePicker() {
  const state = ui;
  if (!state || state.pagePicker) return;
  const onMove = (event) => {
    const target = trusted(event) ? targetOf(event) : null;
    if (!target) {
      state.outline.style.display = "none";
      return;
    }
    const rect = target.getBoundingClientRect();
    Object.assign(state.outline.style, { display: "block", left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: `${rect.height}px` });
  };
  const onPress = (event) => {
    if (!trusted(event)) return;
    const target = targetOf(event);
    if (!target) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.type === "click") pick(target);
  };
  window.addEventListener("pointermove", onMove, true);
  for (const type of SWALLOWED) window.addEventListener(type, onPress, true);
  state.pagePicker = () => {
    window.removeEventListener("pointermove", onMove, true);
    for (const type of SWALLOWED) window.removeEventListener(type, onPress, true);
    state.outline.style.display = "none";
  };
}

/** While the note is typed, the picked element keeps its frame, so the person sees what the note is about. */
function framePicked(state) {
  // A full-width bar over the picked element would hide it and lay the frame over the bar's buttons:
  // the bar goes to the other edge for this note (not kept as the person's choice).
  const covered = (bar, rect) => rect.bottom > bar.top && rect.top < bar.bottom;
  const element = state.pickedEl;
  const bar = state.els.bar?.getBoundingClientRect();
  if (bar && element?.isConnected && covered(bar, element.getBoundingClientRect())) {
    state.position = state.position === "bottom" ? "top" : "bottom";
    place(state);
  }
  const frame = () => {
    const element = state.pickedEl;
    if (!state.outline || !element?.isConnected) {
      if (state.outline) state.outline.style.display = "none";
      return;
    }
    const rect = element.getBoundingClientRect();
    Object.assign(state.outline.style, { display: "block", left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: `${rect.height}px` });
  };
  frame();
  window.addEventListener("scroll", frame, true);
  window.addEventListener("resize", frame);
  state.unframe = () => {
    window.removeEventListener("scroll", frame, true);
    window.removeEventListener("resize", frame);
  };
}

function stopPagePicker() {
  if (ui?.pagePicker) {
    ui.pagePicker();
    ui.pagePicker = null;
  }
}

function onKey(event) {
  if (!ui || !trusted(event) || event.key !== "Escape") return;
  // While picking, Esc anywhere cancels; otherwise only with focus in the banner, so the page keeps its own Esc.
  if (ui.mode === "element" || ui.mode === "note" || ui.shadow.activeElement) {
    event.preventDefault();
    event.stopImmediatePropagation();
    finish({ kind: "cancel" });
  }
}

function teardown() {
  clearInterval(watchdog);
  watchdog = null;
  if (!ui) return;
  stopPagePicker();
  ui.unframe?.();
  window.removeEventListener("keydown", onKey, true);
  ui.host.remove();
  ui = null;
}

api.define("userUi.show", ({ id, mode = "continue", message = "", labels = {}, picker = "page", position = "top" }) => {
  if (ui && ui.id !== id) teardown();
  if (ui) {
    ui.seenAt = Date.now();
    let fresh = false;
    if (!ui.host.isConnected) {
      (document.documentElement ?? document).append(ui.host);
      fitMessage(ui);
      fresh = true;
    }
    if (ui.phase === "picking" && picker !== ui.picker) {
      ui.picker = picker;
      if (picker === "page") startPagePicker();
      else stopPagePicker();
    }
    return { fresh, phase: ui.phase };
  }
  const host = document.createElement("div");
  host.setAttribute("data-unieai-ui", "");
  const shadow = host.attachShadow({ mode: "closed" });
  ui = { id, mode, message: String(message), labels, picker, position: position === "bottom" ? "bottom" : "top", host, shadow, phase: mode === "element" || mode === "note" ? "picking" : "input", picked: null, pagePicker: null, els: {}, outline: null };
  buildBar(ui);
  (document.documentElement ?? document).append(host);
  fitMessage(ui);
  window.addEventListener("keydown", onKey, true);
  ui.seenAt = Date.now();
  watchdog = setInterval(() => {
    if (ui && Date.now() - ui.seenAt > ORPHAN_MS) teardown();
  }, 1000);
  if (ui.phase === "picking" && picker === "page") startPagePicker();
  return { fresh: true, phase: ui.phase };
});

api.define("userUi.hide", ({ id } = {}) => {
  if (ui && (id === undefined || ui.id === id)) teardown();
  return true;
});

/**
 * The browser's inspect mode chose `element` (passed by object, not JSON).
 * A part of the banner is not a pick: its Cancel button cancels, its move
 * control moves it, the rest is ignored.
 */
api.define("userUi.picked", ({ element }) => {
  if (!ui) return { ignored: true };
  let node = element;
  if (node && node.nodeType !== 1) node = node.parentElement ?? node.host ?? null;
  if (!node) return { ignored: true };
  if (node === ui.host || ui.shadow.contains(node)) {
    if (node.closest?.("[data-action='cancel']") && ui.shadow.contains(node)) {
      finish({ kind: "cancel" });
      return { cancelled: true };
    }
    if (node.closest?.("[data-action='move']") && ui.shadow.contains(node)) moveBar(ui);
    return { own: true };
  }
  return pick(node) ?? { ignored: true };
});
