// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * page/devtools.js — page-side checks behind `issues` and `inspect`,
 * evaluated in the isolated world after runtime.js.
 *
 *   devtoolsHealth()        framework error overlay, images that did not
 *                           load, horizontal overflow of the document
 *   devtoolsInspect({ ref }) one element's box, visibility facts and the
 *                           computed styles that decide its layout and look
 *
 * Elements under `[data-unieai-ui]` are the extension's own UI and are left
 * out. Open shadow roots of other elements are readable from this world
 * (framework overlays use them); JavaScript properties the page sets on
 * nodes are not, so component lookup runs in the main world instead
 * (handlers/devtools.js).
 */
const api = globalThis.__unieai;

const MAX_SCAN = 5000;
const isOurs = (el) => Boolean(el?.closest?.("[data-unieai-ui]"));
const flat = (text, max = 300) => {
  const value = String(text ?? "").replace(/\s+/g, " ").trim();
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
};
const px = (value) => Math.round(value);

/**
 * An element as the snapshot names it (`button "Save"`), with its id and
 * classes, which are what the CSS that sizes it refers to, and its ref so
 * the model can inspect it.
 */
function describe(el) {
  if (!el) return "";
  const ref = api.refFor(el);
  const selector = selectorOf(el);
  let text = "";
  if (typeof api.describe === "function") {
    try {
      text = api.describe(el) ?? "";
    } catch {}
  }
  if (!text) return `${selector} [ref=${ref}]`;
  const extra = selector !== el.localName && !text.includes(selector) ? ` (${selector})` : "";
  return `${text}${extra} [ref=${ref}]`;
}

function selectorOf(el) {
  let text = el.localName || "element";
  if (el.id) text += `#${el.id}`;
  const classes = typeof el.className === "string" ? el.className.trim().split(/\s+/).filter(Boolean) : [];
  if (classes.length) text += `.${classes.slice(0, 3).join(".")}${classes.length > 3 ? "…" : ""}`;
  return text;
}

// ---------------------------------------------------------------------------
// Framework error overlays

/** The line of a code frame that marks the error (`>` in Babel/Vite frames), else the first non-empty one. */
function frameLine(text) {
  const lines = String(text ?? "").split("\n").map((line) => line.replace(/\s+$/, "")).filter((line) => line.trim());
  const marked = lines.find((line) => /^\s*>/.test(line));
  return flat(marked ?? lines[0] ?? "", 160);
}

function viteOverlay() {
  const host = document.querySelector("vite-error-overlay");
  const root = host?.shadowRoot;
  if (!root) return null;
  const text = (selector) => root.querySelector(selector)?.textContent ?? "";
  const plugin = flat(text(".plugin"), 80);
  const message = flat(text(".message-body") || text(".message"), 300);
  const file = flat(text(".file"), 200);
  const frame = frameLine(root.querySelector(".frame")?.innerText ?? text(".frame"));
  if (!message && !file) return { kind: "Vite", message: flat(root.textContent, 300) };
  return { kind: "Vite", message: [plugin, message].filter(Boolean).join(" "), file, frame };
}

function nextOverlay() {
  for (const portal of document.querySelectorAll("nextjs-portal")) {
    const root = portal.shadowRoot;
    if (!root) continue;
    const dialog = root.querySelector("[data-nextjs-dialog], [data-nextjs-dialog-content], #nextjs__container_errors_desc, #nextjs__container_build_error_label");
    if (!dialog) continue;
    const label = flat(root.querySelector("#nextjs__container_errors_label, #nextjs__container_build_error_label")?.textContent, 80);
    const message = flat(root.querySelector("#nextjs__container_errors_desc, #nextjs__container_build_error_desc")?.textContent, 300);
    const codeframe = root.querySelector("[data-nextjs-codeframe]");
    const file = flat(codeframe?.querySelector("[data-with-open-in-editor-link], [data-nextjs-codeframe-file], p, span")?.textContent, 200);
    const frame = codeframe ? frameLine(codeframe.querySelector("pre")?.innerText ?? codeframe.innerText) : "";
    return { kind: "Next.js", message: [label, message].filter(Boolean).join(": ") || flat(dialog.innerText ?? dialog.textContent, 300), file, frame };
  }
  return null;
}

/** webpack-dev-server's overlay iframe and CRA's react-error-overlay (a fixed full-page iframe on top of everything). */
function webpackOverlay() {
  for (const frame of document.querySelectorAll("iframe")) {
    if (isOurs(frame)) continue;
    const known = frame.id === "webpack-dev-server-client-overlay" || frame.id === "react-refresh-overlay";
    if (!known) {
      const style = getComputedStyle(frame);
      if (!(style.position === "fixed" && Number(style.zIndex) >= 2147483000 && !frame.getAttribute("src"))) continue;
    }
    let body = null;
    try {
      body = frame.contentDocument?.body ?? null;
    } catch {}
    const text = String(body?.innerText ?? body?.textContent ?? "").trim();
    if (!text) continue;
    const lines = text.split("\n").map((line) => line.trim()).filter(Boolean);
    // "Compiled with problems:" / "Uncaught runtime errors:" headings, then the first error.
    const heading = /:$/.test(lines[0] ?? "") ? lines.shift() : "";
    const fileLine = lines.find((line) => /^(ERROR|WARNING)\s+in\s+/i.test(line) || /\.[cm]?[jt]sx?(:\d+)?/.test(line)) ?? "";
    const message = flat([heading, ...lines.slice(0, 3)].filter(Boolean).join(" "), 300);
    return { kind: "webpack", message, file: flat(fileLine.replace(/^(ERROR|WARNING)\s+in\s+/i, ""), 200), frame: frameLine(lines.slice(3).join("\n")) };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Images and overflow

function brokenImages(limit = 5) {
  const out = [];
  for (const img of document.images) {
    if (out.length >= limit) break;
    const src = img.currentSrc || img.src;
    if (!src || !img.getAttribute("src") && !img.getAttribute("srcset")) continue;
    if (!img.complete || img.naturalWidth !== 0 || img.naturalHeight !== 0) continue;
    if (isOurs(img)) continue;
    const alt = img.getAttribute("alt");
    out.push({ src, alt: alt === null ? null : flat(alt, 60), ref: api.refFor(img) });
  }
  return out;
}

const CLIPS = new Set(["hidden", "clip", "auto", "scroll"]);

function horizontalOverflow() {
  const root = document.documentElement;
  const body = document.body;
  if (!root || !body) return null;
  const viewport = root.clientWidth;
  const width = Math.max(root.scrollWidth, body.scrollWidth);
  if (width <= viewport + 1) return null;
  // Content hidden on purpose (overflow-x on html or body) cannot be scrolled to; not reported.
  if (["hidden", "clip"].includes(getComputedStyle(root).overflowX) || ["hidden", "clip"].includes(getComputedStyle(body).overflowX)) return null;
  const clipping = new Map();
  const clippedInside = (el) => {
    const chain = [];
    let found = false;
    for (let node = el.parentElement; node && node !== body && node !== root; node = node.parentElement) {
      if (clipping.has(node)) {
        found = clipping.get(node);
        break;
      }
      chain.push(node);
      if (CLIPS.has(getComputedStyle(node).overflowX)) {
        found = true;
        break;
      }
    }
    for (const node of chain) clipping.set(node, found);
    return found;
  };
  const scrollX = window.scrollX;
  let widest = null;
  let scanned = 0;
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_ELEMENT);
  for (let el = walker.nextNode(); el && scanned < MAX_SCAN; el = walker.nextNode(), scanned++) {
    const rect = el.getBoundingClientRect();
    if (rect.right + scrollX <= viewport + 1 || rect.width <= 0) continue;
    if (widest && rect.width < widest.width) continue;
    if (isOurs(el)) continue;
    if (getComputedStyle(el).position === "fixed" || clippedInside(el)) continue;
    // Equal widths: the deeper element is the one that sets it.
    widest = { el, width: rect.width, right: rect.right + scrollX };
  }
  return {
    px: px(width - viewport),
    width: px(width),
    viewport,
    element: widest ? { description: describe(widest.el), width: px(widest.width), right: px(widest.right) } : null,
  };
}

api.define("devtoolsHealth", () => {
  let overlay = null;
  for (const find of [viteOverlay, nextOverlay, webpackOverlay]) {
    try {
      overlay = find();
    } catch {}
    if (overlay) break;
  }
  let images = [];
  let overflow = null;
  try {
    images = brokenImages();
  } catch {}
  try {
    overflow = horizontalOverflow();
  } catch {}
  return { overlay, images, overflow, url: location.href };
});

// ---------------------------------------------------------------------------
// Inspect

const MAX_ATTRS = 12;

function attributesOf(el) {
  const out = [];
  for (const attr of el.attributes) {
    if (out.length >= MAX_ATTRS) {
      out.push(`… ${el.attributes.length - MAX_ATTRS} more`);
      break;
    }
    if (attr.name === "type" && el.localName === "input" && el.type === "password") {
      out.push('type="password"');
      continue;
    }
    if (attr.name === "value" && el.type === "password") continue;
    out.push(attr.value === "" ? attr.name : `${attr.name}="${flat(attr.value, attr.name === "class" || attr.name === "style" ? 160 : 80)}"`);
  }
  return out;
}

const rectText = (rect) => `${px(rect.width)}×${px(rect.height)} at x ${px(rect.left)}, y ${px(rect.top)}`;

function intersect(a, b) {
  const left = Math.max(a.left, b.left);
  const top = Math.max(a.top, b.top);
  const right = Math.min(a.right, b.right);
  const bottom = Math.min(a.bottom, b.bottom);
  return { left, top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
}

/** The padding box of `el` in viewport coordinates: what its overflow clips to. */
function clipBox(el) {
  const rect = el.getBoundingClientRect();
  const left = rect.left + el.clientLeft;
  const top = rect.top + el.clientTop;
  return { left, top, right: left + el.clientWidth, bottom: top + el.clientHeight };
}

function visibilityFacts(el, rect, style) {
  const facts = [];
  if (style.display === "none") facts.push("display: none, so it is not rendered");
  else if (!el.getClientRects().length) {
    for (let node = el.parentElement; node; node = node.parentElement) {
      if (getComputedStyle(node).display === "none") {
        facts.push(`not rendered: ancestor ${describe(node)} has display: none`);
        break;
      }
    }
  }
  if (style.visibility !== "visible") facts.push(`visibility: ${style.visibility}`);
  for (let node = el; node && node.nodeType === 1; node = node.parentElement) {
    if (getComputedStyle(node).opacity === "0") {
      facts.push(node === el ? "opacity: 0 (invisible)" : `invisible: ancestor ${describe(node)} has opacity: 0`);
      break;
    }
  }
  if (rect.width === 0 || rect.height === 0) {
    if (el.getClientRects().length) facts.push(`zero size (${px(rect.width)}×${px(rect.height)})`);
    return facts;
  }
  const vw = document.documentElement.clientWidth;
  const vh = document.documentElement.clientHeight;
  if (rect.bottom <= 0) facts.push(`above the viewport by ${px(-rect.bottom)}px (scrolled past)`);
  else if (rect.top >= vh) facts.push(`below the viewport by ${px(rect.top - vh)}px (scroll down to see it)`);
  if (rect.right <= 0) facts.push(`left of the viewport by ${px(-rect.right)}px`);
  else if (rect.left >= vw) facts.push(`right of the viewport by ${px(rect.left - vw)}px`);

  // Clipped: the innermost ancestor whose overflow cuts part of the element away.
  let visible = { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom };
  for (let node = el.parentElement; node && node !== document.documentElement; node = node.parentElement) {
    const ns = getComputedStyle(node);
    const clipsX = ns.overflowX !== "visible";
    const clipsY = ns.overflowY !== "visible";
    if (!clipsX && !clipsY) continue;
    const box = clipBox(node);
    const area = { left: clipsX ? box.left : -Infinity, top: clipsY ? box.top : -Infinity, right: clipsX ? box.right : Infinity, bottom: clipsY ? box.bottom : Infinity };
    const inside = intersect(visible, area);
    const before = (visible.right - visible.left) * (visible.bottom - visible.top);
    if (inside.width * inside.height + 0.5 < before) {
      const overflow = ns.overflowX === ns.overflowY ? ns.overflowX : `${ns.overflowX} ${ns.overflowY}`;
      const shown = inside.width * inside.height <= 0 ? "none of it is visible" : `${px(inside.width)}×${px(inside.height)} of ${px(rect.width)}×${px(rect.height)} visible`;
      facts.push(`clipped by ${describe(node)} (overflow: ${overflow}): ${shown}`);
      break;
    }
  }

  // Covered: what is on top at the centre of the visible part.
  const area = intersect(rect, { left: 0, top: 0, right: vw, bottom: vh });
  if (area.width > 0 && area.height > 0 && style.visibility === "visible") {
    const x = area.left + area.width / 2;
    const y = area.top + area.height / 2;
    const stack = document.elementsFromPoint(x, y).filter((node) => !isOurs(node));
    const top = stack[0];
    if (top && top !== el && !el.contains(top)) {
      if (top.contains(el)) {
        if (style.pointerEvents === "none") facts.push("pointer-events: none (clicks go to what is behind it)");
      } else {
        facts.push(`covered at its centre by ${describe(top)}`);
      }
    }
  }

  // The element's own content overflowing its box.
  if (el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1) {
    if (el.clientWidth > 0 || el.clientHeight > 0) {
      const how = { visible: "it spills out", hidden: "the rest is cut off", clip: "the rest is cut off", auto: "it scrolls", scroll: "it scrolls" };
      const wide = el.scrollWidth > el.clientWidth + 1;
      const overflow = wide ? style.overflowX : style.overflowY;
      facts.push(`content overflows: ${el.scrollWidth}×${el.scrollHeight} content in a ${el.clientWidth}×${el.clientHeight} box (overflow ${overflow}: ${how[overflow] ?? overflow})`);
      if (wide && style.textOverflow === "ellipsis") facts.push("its text is cut off with an ellipsis");
    }
  }
  return facts;
}

const sides = (style, prefix, suffix = "") => {
  const values = ["top", "right", "bottom", "left"].map((side) => style.getPropertyValue(`${prefix}-${side}${suffix}`));
  if (values.every((value) => value === values[0])) return values[0];
  if (values[0] === values[2] && values[1] === values[3]) return `${values[0]} ${values[1]}`;
  return values.join(" ");
};

/** Lines of computed style: each `{ label, text, props }`; `props` are the properties whose winning rule is worth naming. */
function styleLines(el, style) {
  const lines = [];
  const add = (label, parts, props) => {
    const text = parts.filter(Boolean).join(", ");
    if (text) lines.push({ label, text, props: props.filter(Boolean) });
  };
  const get = (name) => style.getPropertyValue(name);
  const unless = (name, ...boring) => {
    const value = get(name);
    return boring.includes(value) ? "" : `${name} ${value}`;
  };

  const parent = el.parentElement ? getComputedStyle(el.parentElement) : null;
  const parentDisplay = parent?.display ?? "";
  const position = get("position");
  const offsets = position === "static" ? [] : ["top", "right", "bottom", "left"].map((side) => unless(side, "auto"));
  add("Layout", [`display ${get("display")}`, position !== "static" ? `position ${position}` : "", ...offsets, unless("float", "none"), unless("z-index", "auto"), unless("transform", "none")], ["display", position !== "static" ? "position" : "", get("z-index") !== "auto" ? "z-index" : ""]);

  const sizing = [`width ${get("width")}`, `height ${get("height")}`, unless("min-width", "auto", "0px"), unless("max-width", "none"), unless("min-height", "auto", "0px"), unless("max-height", "none")];
  if (get("box-sizing") !== "content-box") sizing.push(`box-sizing ${get("box-sizing")}`);
  add("Size", sizing, ["width", "height", get("min-width") !== "auto" && get("min-width") !== "0px" ? "min-width" : "", get("max-width") !== "none" ? "max-width" : ""]);

  const margin = sides(style, "margin");
  const padding = sides(style, "padding");
  const borderWidth = sides(style, "border", "-width");
  const border = borderWidth === "0px" ? "" : `border ${borderWidth} ${get("border-top-style")} ${get("border-top-color")}`;
  add("Spacing", [margin !== "0px" ? `margin ${margin}` : "", padding !== "0px" ? `padding ${padding}` : "", border, unless("border-radius", "0px")], [margin !== "0px" ? "margin" : "", padding !== "0px" ? "padding" : "", border ? "border" : ""]);

  const display = get("display");
  if (/flex/.test(display)) {
    add("Flex container", [`${get("flex-direction")} ${get("flex-wrap")}`, unless("justify-content", "normal"), unless("align-items", "normal"), unless("align-content", "normal"), unless("gap", "normal")], ["flex-direction", "justify-content", "align-items", "gap"]);
  } else if (/grid/.test(display)) {
    add("Grid container", [`columns ${get("grid-template-columns")}`, `rows ${get("grid-template-rows")}`, unless("gap", "normal"), unless("justify-items", "normal"), unless("align-items", "normal")], ["grid-template-columns", "grid-template-rows", "gap"]);
  }
  if (/flex/.test(parentDisplay)) {
    add("Flex item", [`flex ${get("flex-grow")} ${get("flex-shrink")} ${get("flex-basis")}`, unless("align-self", "auto"), unless("order", "0"), `min-width ${get("min-width")}`], ["flex-grow", "flex-shrink", "flex-basis"]);
  } else if (/grid/.test(parentDisplay)) {
    add("Grid item", [`column ${get("grid-column-start")} / ${get("grid-column-end")}`, `row ${get("grid-row-start")} / ${get("grid-row-end")}`, unless("justify-self", "auto"), unless("align-self", "auto")], ["grid-column-start", "grid-row-start"]);
  }

  const family = get("font-family");
  add("Text", [`${get("font-size")}/${get("line-height")} ${family.length > 60 ? `${family.slice(0, 59)}…` : family}`, `weight ${get("font-weight")}`, `color ${get("color")}`, unless("text-align", "start"), unless("white-space", "normal"), unless("text-overflow", "clip"), unless("text-transform", "none")], ["font-size", "color"]);

  const background = get("background-color");
  const image = get("background-image");
  const overflowX = get("overflow-x");
  const overflowY = get("overflow-y");
  add(
    "Look",
    [
      background !== "rgba(0, 0, 0, 0)" ? `background ${background}` : "",
      image !== "none" ? `background-image ${image.length > 80 ? `${image.slice(0, 79)}…` : image}` : "",
      unless("opacity", "1"),
      unless("visibility", "visible"),
      overflowX === overflowY ? (overflowX !== "visible" ? `overflow ${overflowX}` : "") : `overflow ${overflowX} ${overflowY}`,
      unless("pointer-events", "auto"),
      unless("cursor", "auto"),
      unless("box-shadow", "none"),
    ],
    [background !== "rgba(0, 0, 0, 0)" ? "background-color" : "", get("opacity") !== "1" ? "opacity" : "", overflowX !== "visible" ? "overflow-x" : ""],
  );
  return lines;
}

api.define("devtoolsInspect", ({ ref }) => {
  const el = api.elementFor(ref);
  const style = getComputedStyle(el);
  const rect = el.getBoundingClientRect();
  const text = flat(el.innerText ?? el.textContent ?? "", 80);
  return {
    ref: api.refFor(el),
    description: describe(el),
    tag: el.localName,
    attributes: attributesOf(el),
    text,
    box: rectText(rect),
    viewport: `${document.documentElement.clientWidth}×${document.documentElement.clientHeight}`,
    facts: visibilityFacts(el, rect, style),
    styles: styleLines(el, style),
  };
});
