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
const ACCENT = "#2c55ee";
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

const STYLE = `
:host { all: initial; }
.bar {
  box-sizing: border-box; width: 100%;
  font: 14px/1.45 system-ui, -apple-system, "Segoe UI", "PingFang TC", "Microsoft JhengHei", "Noto Sans TC", sans-serif;
  color: #1b1f29; background: #ffffff; border-bottom: 1px solid #d5dae6;
  box-shadow: 0 2px 12px rgba(0, 0, 0, 0.18);
}
.bar.bottom { border-bottom: 0; border-top: 1px solid #d5dae6; box-shadow: 0 -2px 12px rgba(0, 0, 0, 0.18); }
.inner { box-sizing: border-box; max-width: 1120px; margin: 0 auto; padding: 8px 12px 8px 16px; display: flex; flex-wrap: wrap; align-items: flex-start; gap: 8px 14px; }
.who { display: inline-flex; align-items: center; gap: 6px; font-weight: 600; white-space: nowrap; flex: none; min-height: 32px; }
.who svg { width: 18px; height: 18px; flex: none; }
.who .label { font-weight: 500; color: #5b6275; }
/* Rows line up with the 32px controls; a long message grows downwards from the first line. */
.text { flex: 1 1 240px; min-width: 0; padding: 6px 0; display: flex; align-items: baseline; gap: 2px 10px; flex-wrap: wrap; }
.msg {
  flex: 1 1 200px; min-width: 0; white-space: pre-wrap; overflow-wrap: anywhere;
  display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden;
}
.msg.open { display: block; -webkit-line-clamp: unset; max-height: 40vh; overflow-y: auto; }
.hint { color: #5b6275; }
.hint strong { color: #1b1f29; font-weight: 600; }
.actions { display: flex; gap: 8px; align-items: center; margin-left: auto; flex: 0 1 auto; min-width: 0; }
.actions.wide { flex: 1 1 360px; }
button {
  font: inherit; font-weight: 500; line-height: 1.2; border-radius: 6px; padding: 7px 14px; cursor: pointer; white-space: nowrap; flex: none;
  border: 1px solid ${ACCENT}; background: ${ACCENT}; color: #ffffff;
  transition: background-color 120ms ease-out, border-color 120ms ease-out;
}
button:hover:not(:disabled) { background: #2248d6; border-color: #2248d6; }
button:active:not(:disabled) { background: #1c3cb8; border-color: #1c3cb8; }
button.secondary { background: #ffffff; color: #1b1f29; border-color: #c9cfdc; }
button.secondary:hover:not(:disabled) { background: #eef0f5; border-color: #8a91a5; }
button.secondary:active:not(:disabled) { background: #e3e7f0; }
button.link { background: transparent; border-color: transparent; color: ${ACCENT}; padding: 0; font-size: 13px; }
button.link:hover:not(:disabled), button.link:active:not(:disabled) { background: transparent; border-color: transparent; text-decoration: underline; }
button.icon { background: transparent; border-color: transparent; color: #5b6275; padding: 6px; display: inline-grid; place-items: center; }
button.icon:hover:not(:disabled) { background: #eef0f5; border-color: transparent; }
button.icon svg { width: 16px; height: 16px; }
button:disabled { opacity: 0.5; cursor: default; }
button:focus-visible, input:focus-visible { outline: 2px solid ${ACCENT}; outline-offset: 2px; }
input {
  font: inherit; box-sizing: border-box; flex: 1 1 180px; min-width: 180px; padding: 6px 9px;
  color: inherit; background: #ffffff; border: 1px solid #8a91a5; border-radius: 6px; caret-color: ${ACCENT};
}
input::placeholder { color: #6b7285; }
::selection { background: rgba(44, 85, 238, 0.25); }
.outline { position: fixed; pointer-events: none; border: 2px solid ${ACCENT}; background: rgba(44, 85, 238, 0.12); border-radius: 2px; display: none; }
@media (prefers-color-scheme: dark) {
  .bar { color: #e7eaf2; background: #161a24; border-color: #2c3346; box-shadow: 0 2px 12px rgba(0, 0, 0, 0.5); }
  .bar.bottom { box-shadow: 0 -2px 12px rgba(0, 0, 0, 0.5); }
  .who .label, .hint, button.icon { color: #a2a9bb; }
  .hint strong { color: #e7eaf2; }
  button { background: #3d63f0; border-color: #3d63f0; }
  button:hover:not(:disabled) { background: #5275f3; border-color: #5275f3; }
  button:active:not(:disabled) { background: #6684f5; border-color: #6684f5; }
  button.secondary { background: #161a24; color: #e7eaf2; border-color: #3a4560; }
  button.secondary:hover:not(:disabled) { background: #232a3a; border-color: #5a6480; }
  button.secondary:active:not(:disabled) { background: #2b3346; }
  button.link { background: transparent; border-color: transparent; color: #8ea6ff; }
  button.icon:hover:not(:disabled) { background: #232a3a; }
  input { background: #0f121a; border-color: #5a6480; }
  input::placeholder { color: #8b92a5; }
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
  "pointer-events: auto",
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
  return name ? fill(nouns.text, name) : nouns.other;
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
  const bar = el("div", { class: "bar", role: "region", "aria-label": name }, [inner]);
  shadow.append(bar);
  state.outline = el("div", { class: "outline" });
  shadow.append(state.outline);
  state.els = { bar };
  inner.append(el("span", { class: "who" }, [productIcon(), el("span", { text: labels.brand }), labels.who ? el("span", { class: "label", text: `· ${labels.who}` }) : null]));

  const text = el("div", { class: "text", "aria-live": "polite" });
  inner.append(text);
  if (state.phase === "picking") {
    text.append(el("span", { class: "hint", text: labels.pickHint }));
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
    const node = el("button", { type: "button", class: secondary ? "secondary" : null, "data-action": key, text: label });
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
    actions = [input(labels.notePlaceholder, submit), cancel(labels.cancel), button("send", labels.send, false, submit)];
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
  state.phase = "input";
  stopPagePicker();
  buildBar(state);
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
