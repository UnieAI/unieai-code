// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * changes.js — the `changes` field of action results, as an action hook.
 * `before` outlines the page (kept in the page's own world, so nothing large
 * crosses CDP); `after` outlines it again once it settled and compares the
 * two by element: what appeared (dialogs, alerts, status messages and
 * controls first), what went away, and states and values that changed, about
 * 1 500 characters at most. After a navigation (a new document has no
 * "before"), when most of the page changed, and for navigate and tabs.new
 * the text is the top of the new outline instead. "No change on the page."
 * is an answer too: it is how the model learns that a click did nothing.
 */
import { callPage } from "./page-world.js";
import { registerActionHook } from "./sessions.js";

const BEFORE_TIMEOUT_MS = 1800;
// Below the 2 s every hook gets, so a slow page still leaves time to say so.
const AFTER_TIMEOUT_MS = 1700;
const BUDGET = 1500;

const readable = (tab) => tab && !tab.closed && !tab.dialog && tab.attached;

registerActionHook({
  name: "changes",
  async before(_session, tab) {
    if (!readable(tab)) return;
    await callPage(tab.tabId, "changesBefore", {}, { timeoutMs: BEFORE_TIMEOUT_MS });
  },
  async after(_session, tab, result, info) {
    if (!readable(tab) || result.closed) return;
    const kind = info?.kind === "action" ? "action" : "outline";
    try {
      const { text } = await callPage(tab.tabId, "changesAfter", { kind, budget: BUDGET }, { timeoutMs: AFTER_TIMEOUT_MS });
      if (typeof text === "string" && text) result.changes = text;
    } catch (error) {
      // Say so rather than leave the field out: a missing field must not read as "nothing happened".
      if (tab.closed || tab.dialog || !tab.attached) return;
      result.changes = "The page could not be compared in time. Take a snapshot to see it now.";
      console.warn("changes skipped:", error?.message ?? error);
    }
  },
});
