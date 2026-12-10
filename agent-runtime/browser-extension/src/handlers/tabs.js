// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * handlers/tabs.js — session.info, tabs.*, page.navigate and
 * page.handleDialog. MCP side: src/unieai-browser/tools/tabs.mjs.
 */
import * as cdp from "../cdp.js";
import { fail, invalidParams } from "../errors.js";
import { browserInfo } from "../native-port.js";
import { askForTab, checkSite, grantForSession } from "../permissions.js";
import { loadBlockedHosts, normalizeUrl, refusal, siteOf } from "../policy.js";
import * as sessions from "../sessions.js";
import { pendingNotes } from "./user.js";

const DEFAULT_NAVIGATE_TIMEOUT_MS = 30_000;
/** Errors from Page.navigate that are not failures: a download or a 204 ends the navigation without a new page. */
const BENIGN_NAVIGATION_ERRORS = new Set(["net::ERR_ABORTED"]);

const clampTimeout = (value) => (Number.isFinite(value) ? Math.min(120_000, Math.max(1000, Math.round(value))) : DEFAULT_NAVIGATE_TIMEOUT_MS);

const requireTabId = (tabId, action) => {
  if (!Number.isInteger(tabId)) throw invalidParams(`${action} needs tabId (from tabs.list).`);
  return tabId;
};

/**
 * The URL to open, with a scheme; or blocked_url / invalid_params, or the
 * site check's origin_denied / permission_pending (it may ask the user first).
 */
async function allowedTarget(session, url, { signal }) {
  const normalized = normalizeUrl(url);
  if (!normalized) throw invalidParams("The url is empty.");
  const why = refusal(normalized, { blockedHosts: await loadBlockedHosts() });
  if (why) throw fail("blocked_url", why);
  if (session.stopped) throw sessions.stoppedError();
  await checkSite(session, normalized, { signal });
  return normalized;
}

const NOT_OFFERED =
  "The tab the user is looking at is a page UnieAI Code may not act on (a browser page, the Chrome Web Store or a site on their block list), so it was not offered to them. Ask the user to switch to the tab they mean, then try again.";

/** The user's active tab in the last focused normal window. */
async function usersActiveTab() {
  let window = null;
  try {
    window = await chrome.windows.getLastFocused({ windowTypes: ["normal"] });
  } catch {}
  if (!window) throw fail("not_found", "The user has no browser window open. Ask them to open the page they mean.");
  const [active] = await chrome.tabs.query({ active: true, windowId: window.id });
  if (!active) throw fail("not_found", "The user's browser window has no active tab. Ask them to open the page they mean.");
  return active;
}

/** Navigate `tab` to `url` and wait for it to load. Returns the navigate result fields. */
async function goto(session, tab, url, timeoutMs, { signal, kind = "navigate" }) {
  const mark = await sessions.beginAction(session, tab);
  const deadline = Date.now() + timeoutMs;
  const finish = async (loaded) => {
    const after = await sessions.settle(session, tab, mark, { wait: loaded, info: { kind }, signal });
    const status = sessions.documentStatus(tab);
    return { ...after, ...(status !== undefined ? { status } : {}), loading: !loaded && !tab.dialog };
  };
  let response;
  try {
    response = await sessions.sendOrDialog(tab.tabId, "Page.navigate", { url }, { timeoutMs, signal });
  } catch (error) {
    if (error?.code !== "timeout") throw error;
    return finish(false);
  }
  if (response.interruptedByDialog) return finish(false);
  const { loaderId, errorText } = response;
  if (errorText && !BENIGN_NAVIGATION_ERRORS.has(errorText) && !(loaderId && tab.statusByLoader.has(loaderId))) {
    throw fail("internal", `Could not open ${url}: ${errorText}. Check the address, or whether the site is reachable.`);
  }
  let loaded = true;
  if (loaderId && !errorText) loaded = await sessions.waitForNavigationLoad(tab, loaderId, Math.max(0, deadline - Date.now()), { signal });
  return finish(loaded);
}

/** Back, forward or reload. */
async function history(session, tab, action, timeoutMs, { signal }) {
  const mark = await sessions.beginAction(session, tab);
  if (action === "reload") {
    await cdp.send(tab.tabId, "Page.reload", {});
  } else {
    const { currentIndex, entries } = await cdp.send(tab.tabId, "Page.getNavigationHistory", {});
    const entry = entries[currentIndex + (action === "back" ? -1 : 1)];
    if (!entry) throw fail("not_found", action === "back" ? "There is no earlier page in this tab's history." : "There is no later page in this tab's history.");
    const why = refusal(entry.url, { blockedHosts: await loadBlockedHosts() });
    if (why) throw fail("blocked_url", why);
    await checkSite(session, entry.url, { signal });
    await cdp.send(tab.tabId, "Page.navigateToHistoryEntry", { entryId: entry.id });
  }
  const loaded = await sessions.waitForNavigation(tab, mark, timeoutMs, { signal });
  const after = await sessions.settle(session, tab, mark, { wait: loaded, info: { kind: "navigate" }, signal });
  const status = sessions.documentStatus(tab);
  return { ...after, ...(status !== undefined ? { status } : {}), loading: !loaded && !tab.dialog };
}

export default {
  async "session.info"(session) {
    return {
      sessionId: session.id,
      extensionVersion: chrome.runtime.getManifest().version,
      browser: await browserInfo(),
      tabs: await sessions.listTabInfos(session),
      currentTabId: session.currentTabId ?? null,
      stopped: session.stopped,
    };
  },

  async "tabs.list"(session) {
    const tabs = await sessions.listTabInfos(session);
    const notes = pendingNotes(session);
    return { tabs, currentTabId: session.currentTabId ?? null, ...(notes.length ? { notes } : {}) };
  },

  async "tabs.new"(session, { url }, { signal }) {
    const target = url ? await allowedTarget(session, url, { signal }) : null;
    const created = await sessions.createTab(session);
    const tab = await sessions.requireTab(session, created.tabId, { checkPolicy: false });
    let fields;
    if (target) {
      fields = await goto(session, tab, target, DEFAULT_NAVIGATE_TIMEOUT_MS, { signal, kind: "new_tab" });
    } else {
      const mark = await sessions.beginAction(session, tab);
      fields = await sessions.settle(session, tab, mark, { wait: false, info: { kind: "new_tab" }, signal });
    }
    // url and title are in `tab`; the rest (status, loading, alerts, dialog, newTabs, hook fields) beside it.
    const { url: _url, title: _title, navigated: _navigated, ...rest } = fields;
    return { tab: await sessions.tabInfo(session, created.tabId), ...rest };
  },

  async "tabs.select"(session, { tabId }) {
    await sessions.requireTab(session, requireTabId(tabId, "tabs.select"), { attach: false, checkPolicy: false, allowDialog: true });
    await sessions.selectTab(session, tabId);
    return { tab: await sessions.tabInfo(session, tabId) };
  },

  async "tabs.close"(session, { tabId }) {
    await sessions.requireTab(session, requireTabId(tabId, "tabs.close"), { attach: false, checkPolicy: false, allowDialog: true });
    const { released } = await sessions.closeTab(session, tabId);
    return { closed: true, released, currentTabId: session.currentTabId ?? null };
  },

  async "page.navigate"(session, { url, action = "goto", tabId, timeoutMs }, { signal }) {
    const timeout = clampTimeout(timeoutMs);
    if (!["goto", "back", "forward", "reload"].includes(action)) throw invalidParams('action must be "goto", "back", "forward" or "reload".');
    if (action === "goto") {
      if (!url) throw invalidParams("page.navigate needs a url.");
      const target = await allowedTarget(session, url, { signal });
      let openedTab = false;
      if (tabId === undefined && session.currentTabId == null) {
        if (session.stopped) throw sessions.stoppedError();
        await sessions.createTab(session);
        openedTab = true;
      }
      // Leaving a page is allowed even when the page itself may not be acted on.
      const tab = await sessions.requireTab(session, tabId, { checkPolicy: false });
      return { tabId: tab.tabId, openedTab, ...(await goto(session, tab, target, timeout, { signal })) };
    }
    const tab = await sessions.requireTab(session, tabId, { checkPolicy: action === "reload", signal });
    return { tabId: tab.tabId, openedTab: false, ...(await history(session, tab, action, timeout, { signal })) };
  },

  async "tabs.useActive"(session, _params, { signal }) {
    if (session.stopped) throw sessions.stoppedError();
    const active = await usersActiveTab();
    const url = active.url || active.pendingUrl || "";
    if (refusal(url, { blockedHosts: await loadBlockedHosts() })) throw fail("blocked_url", NOT_OFFERED);
    const owner = sessions.listSessions().find((entry) => entry.tabIds.includes(active.id));
    // Another of the person's side-panel conversations may have the tab: handing it over moves it here.
    const moving = Boolean(owner) && owner.id !== session.id && sessions.movableTab(active.id, session.id);
    if (owner && owner.id !== session.id && !moving) throw fail("invalid_params", "The tab the user is looking at belongs to another UnieAI Code session. Ask the user to pick another tab.");
    if (!owner || moving) {
      const yes = await askForTab(session, { tabId: active.id, title: active.title ?? "", url }, { signal });
      if (!yes) {
        throw fail("origin_denied", "The user chose not to hand over the tab they are looking at. Do not ask again right away; ask the user in the conversation what they want, or open the page yourself with navigate.");
      }
      try {
        if (moving) await sessions.takeFromPanelSession(active.id, session.id);
        await sessions.shareTab(session.id, active.id);
      } catch (error) {
        if (error?.code) throw error;
        throw fail("tab_not_found", "The tab the user agreed to hand over was closed in the meantime.");
      }
      // The caller learns about this tab from this answer, not as a new tab in the next result.
      session.newTabs = session.newTabs.filter((id) => id !== active.id);
      // The card said the session will read and act on this tab: that is the site's answer too, for this session
      // (as when the person gives the tab from the side panel), so reading it asks nothing more.
      grantForSession(session.id, siteOf(url)?.origin ?? null);
    }
    await sessions.selectTab(session, active.id);
    return { tab: await sessions.tabInfo(session, active.id) };
  },

  async "page.handleDialog"(session, { accept, promptText, tabId }, { signal }) {
    if (typeof accept !== "boolean") throw invalidParams("page.handleDialog needs accept (true or false).");
    const tab = await sessions.requireTab(session, tabId, { allowDialog: true, checkPolicy: false });
    if (!tab.dialog) throw fail("not_found", "No dialog is open on this tab.");
    const mark = await sessions.beginAction(session, tab);
    const dialog = await sessions.answerDialog(tab, { accept, promptText });
    const after = await sessions.settle(session, tab, mark, { signal });
    return { handled: true, type: dialog.type, message: dialog.message, ...after };
  },
};
