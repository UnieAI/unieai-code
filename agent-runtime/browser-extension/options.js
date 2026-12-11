// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * options.js — the settings the site check reads from chrome.storage.local:
 * `allowedSites` (origins the user chose to always allow; removable here),
 * `blockedHosts` (the block list, one pattern per line) and `allowAllSites`
 * (the switch). The extension reads them on every check, so a change
 * applies to the next navigation.
 *
 * The block list saves itself shortly after typing stops and when the field
 * loses focus. A storage change never replaces text being edited: while the
 * field has focus or holds unsaved text, the stored value is not loaded.
 */
import { $, applyI18n, el, t } from "./ui-common.js";

const SAVE_DELAY_MS = 600;
const SAVED_SHOWN_MS = 1500;

function renderAllowed(sites) {
  const items = sites.map((origin) =>
    el("li", { class: "row" }, [
      el("span", { class: "grow ellipsis site", text: origin, title: origin }),
      el("button", {
        type: "button",
        class: "ghost",
        text: t("optionsRemove"),
        "aria-label": t("optionsRemoveLabel", origin),
        "data-origin": origin,
        onclick: async (event) => {
          event.currentTarget.disabled = true;
          const { allowedSites = [] } = await chrome.storage.local.get("allowedSites");
          await chrome.storage.local.set({ allowedSites: allowedSites.filter((entry) => entry !== origin) });
        },
      }),
    ]),
  );
  $("#allowed").replaceChildren(...items);
  $("#allowed-empty").classList.toggle("hidden", sites.length > 0);
  $("#allowed-box").classList.toggle("hidden", sites.length === 0);
}

function renderAllowAll(on) {
  $("#allow-all").checked = on;
  $("#allow-all-hint").classList.toggle("warn", on);
  $("#allow-all-hint").classList.toggle("muted", !on);
}

// ---------------------------------------------------------------------------
// The block list

const blocked = $("#blocked");
let saveTimer = null;
let savedTimer = null;
/** The text last written to (or read from) storage. */
let savedText = "";

const dirty = () => blocked.value !== savedText;

async function saveBlocked() {
  clearTimeout(saveTimer);
  saveTimer = null;
  if (!dirty()) return;
  const text = blocked.value;
  await chrome.storage.local.set({ blockedHosts: text });
  savedText = text;
  const note = $("#saved");
  note.classList.remove("hidden");
  clearTimeout(savedTimer);
  savedTimer = setTimeout(() => note.classList.add("hidden"), SAVED_SHOWN_MS);
}

blocked.addEventListener("input", () => {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveBlocked, SAVE_DELAY_MS);
});
// After leaving the field, pick up what changed elsewhere meanwhile.
blocked.addEventListener("blur", () => saveBlocked().then(load));
// Closing the tab right after typing still saves.
window.addEventListener("pagehide", () => {
  if (dirty()) chrome.storage.local.set({ blockedHosts: blocked.value });
});

// ---------------------------------------------------------------------------

async function load() {
  const stored = await chrome.storage.local.get(["allowAllSites", "allowedSites", "blockedHosts"]);
  renderAllowAll(stored.allowAllSites === true);
  renderAllowed(Array.isArray(stored.allowedSites) ? stored.allowedSites : []);
  const text = typeof stored.blockedHosts === "string" ? stored.blockedHosts : "";
  if (document.activeElement !== blocked && !dirty()) {
    blocked.value = text;
    savedText = text;
  }
}

async function showShortcut() {
  const commands = await chrome.commands.getAll();
  const point = commands.find((command) => command.name === "point-at-element");
  const node = $("#shortcut");
  if (!point?.shortcut) {
    node.textContent = t("optionsNoShortcut");
    return;
  }
  // The key goes in a <kbd> wherever the sentence puts it.
  const MARK = "\u0001";
  const [before, after = ""] = t("optionsShortcutHint", MARK).split(MARK);
  node.replaceChildren(before, el("kbd", { text: point.shortcut }), after);
}

$("#allow-all").addEventListener("change", (event) => {
  renderAllowAll(event.target.checked);
  chrome.storage.local.set({ allowAllSites: event.target.checked });
});
$("#change-shortcut").addEventListener("click", () => chrome.tabs.create({ url: "chrome://extensions/shortcuts" }));

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local") load();
});

applyI18n();
document.title = t("optionsTitle");
load();
showShortcut();
