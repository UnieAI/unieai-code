// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * popup.js — the toolbar popup: whether UnieAI Code is connected (and if
 * not, what to do), the sessions with Stop / Resume, handing the current tab
 * to a session or pointing at something in it, and the site and tab
 * requests still waiting for an answer (also when their window was closed).
 * Everything goes through the service worker (background.js).
 *
 * The state is polled every 2 s. A poll that returns the same state renders
 * nothing, so focus, a half-made choice and an open <select> survive it;
 * when something did change, focus is put back on the control with the same
 * data attributes.
 */
import { $, applyI18n, el, formatCode, hostOf, send, siteExtras, t } from "./ui-common.js";

const shortId = (id) => String(id ?? "").replace(/^s(?=\d+$)/, "").slice(-6);
const label = (session) => session?.label || t("popupUnnamed", shortId(session?.id));

// ---------------------------------------------------------------------------
// Errors, shown in the section whose action failed

function showError(where, error) {
  for (const node of document.querySelectorAll("[data-error-for]")) {
    const mine = node.dataset.errorFor === where && error;
    node.textContent = mine ? t("popupFailed", error.message ?? String(error)) : "";
    node.classList.toggle("hidden", !mine);
  }
}

/**
 * Run a popup action from `button`, then refresh. The button stays disabled
 * until the action resolves, so one press is one action.
 */
async function act(button, where, type, extra) {
  showError(null);
  if (button) button.disabled = true;
  try {
    const value = await send(type, extra);
    await refresh({ force: true });
    return value;
  } catch (error) {
    showError(where, error);
    return null;
  } finally {
    if (button?.isConnected) button.disabled = false;
  }
}

// ---------------------------------------------------------------------------
// Focus across renders

const FOCUS_KEYS = ["data-request", "data-choice", "data-expand", "data-session", "data-action"];

function focusKey(node) {
  if (!node || node === document.body) return null;
  if (node.id) return `#${CSS.escape(node.id)}`;
  const parts = FOCUS_KEYS.filter((name) => node.hasAttribute(name)).map((name) => `[${name}="${CSS.escape(node.getAttribute(name))}"]`);
  return parts.length ? `${node.tagName.toLowerCase()}${parts.join("")}` : null;
}

function restoreFocus(key) {
  if (!key || document.activeElement?.matches?.(key)) return;
  const node = document.querySelector(key);
  if (node && !node.closest(".hidden")) node.focus({ preventScroll: true });
}

// ---------------------------------------------------------------------------
// Rendering

function renderStatus(connection) {
  const ok = connection.state === "connected";
  const connecting = connection.state === "connecting";
  $("#status").className = `status ${ok ? "ok" : connecting ? "" : "problem"}`;
  $("#status-text").textContent = ok ? t("popupConnected") : connecting ? t("popupConnecting") : t("popupNotConnected");

  const explain = {
    host_missing: t("popupHostMissing"),
    forbidden: t("popupForbidden"),
    mismatch: t("popupMismatch"),
    disconnected: t("popupDisconnected", connection.error ?? ""),
  }[connection.state];
  $("#setup").classList.toggle("hidden", !explain);
  $("#setup-text").replaceChildren(...formatCode(explain ?? ""));
  const command = explain?.match(/`([^`]+)`/)?.[1] ?? "";
  $("#copy").dataset.command = command;
  $("#copy").classList.toggle("hidden", !command);
  return ok || connecting;
}

const requestText = (request) =>
  request.kind === "tab" ? t("popupTabRequest", label({ id: request.sessionId, label: request.label }), request.tab?.title || request.tab?.url || "") : t("popupSiteRequest", label({ id: request.sessionId, label: request.label }), request.host);

/** The line under a request: only what the question does not already say. */
function requestDetail(request) {
  const address = request.kind === "tab" ? request.tab?.url : request.origin;
  const extras = siteExtras(address ?? "");
  // The host only for a tab (a site request names it already); scheme and port in the warning colour for plain http.
  const parts = [request.kind === "tab" && el("span", { text: hostOf(address) }), extras.text && el("span", { class: extras.insecure ? "warn" : null, text: extras.text })].filter(Boolean);
  if (!parts.length) return null;
  return el("p", { class: "small muted ellipsis", title: request.kind === "tab" ? address : null }, parts.flatMap((part, index) => (index ? [" · ", part] : [part])));
}

const CHOICES = {
  tab: [
    ["yes", "permitTabYes", "primary"],
    ["no", "permitTabNo", "push"],
  ],
  site: [
    ["session", "permitAllowSession", "primary"],
    ["always", "permitAllowAlways", ""],
    ["deny", "permitDeny", "push"],
  ],
};

let expanded = null;

function renderPending(pending) {
  $("#pending-section").classList.toggle("hidden", !pending.length);
  $("#pending-heading").textContent = pending.length > 1 ? t("popupWaitingCount", pending.length) : t("popupWaiting");
  if (!pending.some((request) => request.id === expanded)) expanded = pending[0]?.id ?? null;
  const items = pending.map((request) => {
    const text = requestText(request);
    if (request.id !== expanded) {
      return el("li", { class: "request-row" }, [
        el("p", { class: "grow ellipsis", text, title: text }),
        el("button", {
          type: "button",
          class: "quiet",
          text: t("popupAnswer"),
          "aria-label": t("popupAnswerLabel", text),
          "data-expand": request.id,
          onclick: () => {
            expanded = request.id;
            renderPending(state.pending);
            restoreFocus(`button[data-request="${request.id}"][data-choice="${CHOICES[request.kind][0][0]}"]`);
          },
        }),
      ]);
    }
    const buttons = CHOICES[request.kind].map(([choice, key, cls]) =>
      el("button", {
        type: "button",
        class: cls,
        text: t(key),
        "data-request": request.id,
        "data-choice": choice,
        onclick: (event) => act(event.currentTarget, "pending", "ui.answer", { id: request.id, choice }),
      }),
    );
    return el("li", { class: "request" }, [el("p", { class: "question", text }), requestDetail(request), el("div", { class: "buttons split" }, buttons)]);
  });
  $("#pending").replaceChildren(...items);
}

function renderSessions(sessions) {
  $("#no-sessions").classList.toggle("hidden", sessions.length > 0);
  const rows = sessions.map((session) => {
    const count = session.tabCount === 1 ? t("popupTabOne") : t("popupTabMany", session.tabCount);
    const meta = session.stopped ? `${t("popupStopped")} · ${count}` : count;
    const name = label(session);
    const [action, key, ariaKey, type] = session.stopped ? ["resume", "popupResume", "popupResumeLabel", "ui.resume"] : ["stop", "popupStop", "popupStopLabel", "ui.stop"];
    return el("li", { class: "row", "data-session": session.id }, [
      el("p", { class: "grow ellipsis", text: name, title: name }),
      el("span", { class: "small muted meta", text: meta }),
      el("button", {
        type: "button",
        "data-session": session.id,
        "data-action": action,
        text: t(key),
        "aria-label": t(ariaKey, name),
        onclick: (event) => act(event.currentTarget, "sessions", type, { sessionId: session.id }),
      }),
    ]);
  });
  $("#sessions").replaceChildren(...rows);
}

let pickerKey = "";

function renderTab(tab, sessions, hasPending) {
  const section = $("#tab-section");
  section.classList.toggle("hidden", !tab);
  if (!tab) return;
  $("#tab-title").textContent = tab.title || tab.url;
  $("#tab-title").title = tab.title || tab.url;
  $("#tab-host").textContent = tab.host || tab.url;
  const owner = sessions.find((session) => session.id === tab.sessionId);
  const live = sessions.filter((session) => !session.stopped);
  let note = "";
  if (tab.blocked) note = t("popupTabBlocked");
  else if (tab.pointing) note = t("popupPointing");
  else if (owner) note = t("popupTabUsedBy", label(owner));
  else if (!sessions.length) note = t("popupNoTab");
  else if (!live.length) note = t("popupAllStopped");
  $("#tab-note").textContent = note;
  $("#tab-note").classList.toggle("hidden", !note);

  const canShare = !tab.blocked && !owner && live.length > 0;
  $("#share-row").classList.toggle("hidden", !canShare);
  // Replace the options only when the sessions changed: rebuilding them closes an open <select>.
  const picker = $("#share-session");
  const key = JSON.stringify(live.map((session) => [session.id, label(session)]));
  if (key !== pickerKey) {
    pickerKey = key;
    const chosen = picker.value;
    picker.replaceChildren(...live.map((session) => el("option", { value: session.id, text: label(session) })));
    if (live.some((session) => session.id === chosen)) picker.value = chosen;
  }
  $("#share-to").classList.toggle("hidden", live.length < 2);

  const canPoint = Boolean(owner) && !owner.stopped && !tab.blocked && !tab.pointing;
  $("#point-row").classList.toggle("hidden", !canPoint);
  // A tab nothing can be done with (the extension's own pages, chrome://) is not worth a section.
  section.classList.toggle("hidden", tab.blocked && !owner);
  // One primary button at a time: a waiting request takes it.
  $("#share").classList.toggle("primary", !hasPending);
  $("#point").classList.toggle("primary", !hasPending);
}

let state = null;
let shown = "";

async function refresh({ force = false } = {}) {
  let next;
  try {
    next = await send("ui.state");
  } catch (error) {
    showError("general", error);
    return;
  }
  const serialised = JSON.stringify(next);
  if (!force && serialised === shown) return;
  shown = serialised;
  state = next;
  const focused = focusKey(document.activeElement);
  const usable = renderStatus(state.connection);
  // Not connected: only what to do about it.
  renderPending(state.pending);
  // Nothing running and nothing asked: one line, not two empty sections.
  const idle = usable && !state.sessions.length && !state.pending.length;
  $("#idle").classList.toggle("hidden", !idle);
  $("#sessions-section").classList.toggle("hidden", !usable || idle);
  if (idle) {
    $("#tab-section").classList.add("hidden");
  } else if (usable) {
    renderSessions(state.sessions);
    renderTab(state.activeTab, state.sessions, state.pending.length > 0);
  } else {
    $("#tab-section").classList.add("hidden");
  }
  restoreFocus(focused);
}

$("#retry").addEventListener("click", (event) => act(event.currentTarget, "general", "ui.reconnect"));
$("#copy").addEventListener("click", async (event) => {
  const button = event.currentTarget;
  try {
    await navigator.clipboard.writeText(button.dataset.command);
    button.textContent = t("popupCopied");
    setTimeout(() => (button.textContent = t("popupCopy")), 1500);
  } catch (error) {
    showError("general", error);
  }
});
$("#share").addEventListener("click", (event) => {
  if (!state?.activeTab) return;
  const sessionId = $("#share-session").value || state.sessions.find((session) => !session.stopped)?.id;
  act(event.currentTarget, "tab", "ui.share", { sessionId, tabId: state.activeTab.tabId });
});
$("#point").addEventListener("click", async (event) => {
  if (!state?.activeTab) return;
  const started = await act(event.currentTarget, "tab", "ui.point", { tabId: state.activeTab.tabId });
  // The page needs the pointer now.
  if (started) window.close();
});
$("#settings").addEventListener("click", () => {
  chrome.runtime.openOptionsPage();
  window.close();
});

chrome.runtime.onMessage.addListener((message) => {
  if (message?.type === "ui.changed") refresh();
});

applyI18n();
refresh();
setInterval(refresh, 2000);
