// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * icons.js — the side panel's icon set: one authored family on a 24px grid,
 * 1.6 stroke, drawn with createElementNS (no markup strings). Every icon is
 * decorative (aria-hidden); the control around it carries the name.
 */
const NS = "http://www.w3.org/2000/svg";

const SHAPES = {
  folder: [["path", { d: "M3 7.5A2.5 2.5 0 0 1 5.5 5h3.6l2 2h7.4A2.5 2.5 0 0 1 21 9.5v7a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 16.5Z" }]],
  down: [["path", { d: "m7 10 5 5 5-5" }]],
  right: [["path", { d: "m10 7 5 5-5 5" }]],
  up: [["path", { d: "M12 19V5M6 11l6-6 6 6" }]],
  point: [["circle", { cx: 12, cy: 12, r: 7 }], ["circle", { cx: 12, cy: 12, r: 1.5 }], ["path", { d: "M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3" }]],
  globe: [["circle", { cx: 12, cy: 12, r: 9 }], ["path", { d: "M3 12h18M12 3c2.5 2.6 3.7 5.6 3.7 9s-1.2 6.4-3.7 9c-2.5-2.6-3.7-5.6-3.7-9S9.5 5.6 12 3Z" }]],
  click: [["path", { d: "M6 4l5.5 15 2.2-6.3L20 10.5Z" }]],
  eye: [["path", { d: "M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z" }], ["circle", { cx: 12, cy: 12, r: 2.8 }]],
  terminal: [["rect", { x: 3, y: 4.5, width: 18, height: 15, rx: 2.5 }], ["path", { d: "m7.5 9.5 2.5 2.5-2.5 2.5M12.5 14.5h4" }]],
  alert: [["path", { d: "M10.3 4.6 2.9 17.5A2 2 0 0 0 4.6 20.5h14.8a2 2 0 0 0 1.7-3L13.7 4.6a2 2 0 0 0-3.4 0Z" }], ["path", { d: "M12 9.5v4M12 17h.01" }]],
  file: [["path", { d: "M14 3.5H7A2.5 2.5 0 0 0 4.5 6v12A2.5 2.5 0 0 0 7 20.5h10a2.5 2.5 0 0 0 2.5-2.5V9Z" }], ["path", { d: "M14 3.5V9h5.5" }]],
  keyboard: [["rect", { x: 2.5, y: 6, width: 19, height: 12, rx: 2.5 }], ["path", { d: "M6.5 10h.01M10 10h.01M14 10h.01M17.5 10h.01M8 14h8" }]],
  check: [["path", { d: "m5 12.5 4.5 4.5L19 7.5" }]],
  x: [["path", { d: "M7 7l10 10M17 7 7 17" }]],
  back: [["path", { d: "M19 12H5M11 6l-6 6 6 6" }]],
  copy: [["rect", { x: 8.5, y: 8.5, width: 11, height: 11, rx: 2 }], ["path", { d: "M15.5 8.5V6.5a2 2 0 0 0-2-2h-7a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2" }]],
  reload: [["path", { d: "M20 12a8 8 0 1 1-2.6-5.9M20 4.5V10h-5.5" }]],
  panel: [["rect", { x: 3, y: 4.5, width: 18, height: 15, rx: 2.5 }], ["path", { d: "M14.5 4.5v15" }]],
  tab: [["rect", { x: 3, y: 4.5, width: 18, height: 15, rx: 2.5 }], ["path", { d: "M3 9.5h18" }]],
  user: [["circle", { cx: 12, cy: 8, r: 3.5 }], ["path", { d: "M5 20a7 7 0 0 1 14 0" }]],
  stop: [["rect", { x: 4, y: 4, width: 16, height: 16, rx: 3 }]],
  scroll: [["path", { d: "M12 4v16M7 15l5 5 5-5M7 9l5-5 5 5" }]],
  clock: [["circle", { cx: 12, cy: 12, r: 9 }], ["path", { d: "M12 7v5l3 2" }]],
  pause: [["circle", { cx: 12, cy: 12, r: 9 }], ["path", { d: "M10 9v6M14 9v6" }]],
  window: [["rect", { x: 3, y: 4.5, width: 18, height: 15, rx: 2.5 }], ["path", { d: "M7 8.5h.01M10 8.5h.01" }]],
};

/** An icon element: `icon("globe", 14)`. Sizes 12, 14 or 16. */
export function icon(name, size = 16, extraClass = "") {
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  svg.setAttribute("class", `i s${size}${name === "stop" ? " fill" : ""}${extraClass ? ` ${extraClass}` : ""}`);
  for (const [tag, attrs] of SHAPES[name] ?? SHAPES.globe) {
    const shape = document.createElementNS(NS, tag);
    for (const [key, value] of Object.entries(attrs)) shape.setAttribute(key, String(value));
    svg.append(shape);
  }
  return svg;
}
