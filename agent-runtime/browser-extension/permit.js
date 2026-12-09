// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * permit.js — the window that asks whether a session may work on a site, or
 * take the tab the user is looking at (src/permissions.js opens it with
 * `?id=<request>`).
 *
 * It appears while the person may be typing in another window, so nothing
 * here answers from the keyboard: no button has focus, and only a trusted
 * pointer click counts, and not within the first 800 ms (a click that was
 * already on its way when the window appeared). Keyboard users answer from
 * the toolbar popup, which they open themselves; a swallowed Enter or Space
 * makes the hint saying so stand out.
 *
 * A page sets its own title, so for a tab the host is the headline and the
 * title only a line under it.
 */
import { $, applyI18n, el, hostOf, send as ask, siteExtras, t } from "./ui-common.js";

const ARM_DELAY_MS = 800;
const armedAt = performance.now() + ARM_DELAY_MS;
const id = new URLSearchParams(location.search).get("id");

// The buttons look inactive until they take clicks.
setTimeout(() => document.body.classList.add("armed"), ARM_DELAY_MS);

/**
 * Grow or shrink the window to its content (the size it opens with is a
 * guess). The window frame's height is not known up front and outerHeight
 * can read as innerHeight before the window is laid out, so this adjusts the
 * window's own height by what the viewport lacks and checks again after the
 * resize.
 */
async function fitWindow() {
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const lacking = Math.ceil(document.documentElement.getBoundingClientRect().height) - window.innerHeight;
      if (Math.abs(lacking) < 4) return;
      const current = await chrome.windows.getCurrent();
      const resized = new Promise((resolve) => {
        window.addEventListener("resize", resolve, { once: true });
        setTimeout(resolve, 250);
      });
      await chrome.windows.update(current.id, { height: current.height + lacking });
      await resized;
    }
  } catch {}
}

function setText(selector, text, { title = false } = {}) {
  const node = $(selector);
  node.textContent = text;
  if (title) node.title = text;
  node.classList.toggle("hidden", !text);
}

function showAnswered() {
  for (const view of ["#site-view", "#tab-view", "#hint", "#error"]) $(view).classList.add("hidden");
  $("#answered").classList.remove("hidden");
  fitWindow();
  setTimeout(() => window.close(), 1200);
}

function showFailed() {
  $("#error").classList.remove("hidden");
  fitWindow();
}

function render(request) {
  const label = request.label || t("sessionUnnamed");
  let heading;
  if (request.kind === "tab") {
    document.title = t("permitTabTitle");
    heading = t("permitTabHeading", label);
    const url = request.tab?.url ?? "";
    const extras = siteExtras(url);
    let path = "";
    try {
      const parsed = new URL(url);
      path = `${parsed.pathname}${parsed.search}`.replace(/^\/$/, "");
    } catch {}
    setText("#tab-host", hostOf(url) || url, { title: true });
    setText("#tab-title", request.tab?.title || "", { title: true });
    // Scheme and port in the warning colour for plain http; the path stays muted.
    const extra = $("#tab-extra");
    const parts = [extras.text && el("span", { class: extras.insecure ? "warn" : null, text: extras.text }), path && el("span", { text: path })].filter(Boolean);
    extra.replaceChildren(...parts.flatMap((part, index) => (index ? [" · ", part] : [part])));
    extra.title = [extras.text, path].filter(Boolean).join(" · ");
    extra.classList.toggle("hidden", !parts.length);
    $("#tab-view").classList.remove("hidden");
  } else {
    document.title = t("permitTitle");
    heading = t("permitSiteHeading", label);
    const extras = siteExtras(request.origin ?? "");
    setText("#site-host", request.host, { title: true });
    setText("#site-extra", extras.text);
    $("#site-extra").classList.toggle("warn", extras.insecure);
    $("#site-extra").classList.toggle("muted", !extras.insecure);
    $("#site-view").classList.remove("hidden");
  }
  $("#heading").textContent = heading;
  $("#heading").title = heading;
  $("#hint").classList.remove("hidden");
  fitWindow();
}

/** A click from a pointing device the person moved: not a script's, not the keyboard's. */
const pointerClick = (event) => event.isTrusted && (event.pointerType === "mouse" || event.pointerType === "pen" || event.pointerType === "touch" || event.detail > 0);

let answering = false;
document.addEventListener(
  "click",
  async (event) => {
    const button = event.target.closest?.("button[data-choice]");
    if (!button || answering) return;
    if (!pointerClick(event) || performance.now() < armedAt) return;
    answering = true;
    $("#error").classList.add("hidden");
    try {
      await ask("permit.answer", { id, choice: button.dataset.choice });
      showAnswered();
    } catch {
      answering = false;
      showFailed();
    }
  },
  true,
);

/** Say again, louder, that keys do not answer here. */
function emphasiseHint() {
  const hint = $("#hint");
  if (hint.classList.contains("hidden")) return;
  hint.classList.add("alert");
  // Setting the text again makes screen readers announce the status once more.
  hint.textContent = t("permitMouseOnly");
}

// Keys never answer: Enter or Space on a button reached with Tab would otherwise click it.
for (const type of ["keydown", "keypress", "keyup"]) {
  document.addEventListener(
    type,
    (event) => {
      if (event.key === "Enter" || event.key === " " || event.key === "Spacebar") {
        event.preventDefault();
        if (type === "keydown") emphasiseHint();
      }
    },
    true,
  );
}

chrome.runtime.onMessage.addListener((message) => {
  if (message?.type !== "ui.changed") return;
  ask("permit.get", { id })
    .then((request) => {
      if (!request) showAnswered();
    })
    .catch(() => {});
});

applyI18n();
ask("permit.get", { id })
  .then((request) => (request ? render(request) : showAnswered()))
  .catch(() => showFailed());
