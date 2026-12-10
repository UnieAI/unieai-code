// Copyright (c) 2026 UnieAI. All rights reserved.
// Whose tab it is, and what Chrome's tab strip says about it (browser-extension/src/sessions.js): a conversation's
// group carries its name, turns grey with "Paused" and back (a terminal's only: a side-panel conversation is stopped,
// never paused), and a tab taken back leaves it at once; and the one
// conversation name every surface uses (browser-extension/sidepanel/words.js threadName).
import { test } from "node:test";
import assert from "node:assert/strict";

// A small Chrome: tabs in one window, tab groups that go away with their last tab, a debugger that records attaches.
const tabsById = new Map();
const groups = new Map();
let nextGroup = 100;
const debuggerLog = [];
const attached = new Set();
const listeners = () => ({ addListener() {}, removeListener() {} });
const messages = { panelStopped: "已暫停" };
const dropEmptyGroups = () => {
  for (const id of [...groups.keys()]) if (![...tabsById.values()].some((tab) => tab.groupId === id)) groups.delete(id);
};
globalThis.chrome = {
  i18n: { getMessage: (key, subs = []) => messages[key] ?? (subs.length ? `${key}(${subs.join(",")})` : key), getUILanguage: () => "zh-TW" },
  runtime: { id: "x", getURL: (path) => `chrome-extension://x/${path}`, getManifest: () => ({ version: "0" }), onMessage: listeners() },
  storage: { local: { get: async () => ({}), set: async () => {} }, session: { get: async () => ({}), set: async () => {} }, onChanged: listeners() },
  windows: { getLastFocused: async () => ({ id: 1 }), onRemoved: listeners(), onFocusChanged: listeners(), create: async () => ({}), update: async () => ({}), remove: async () => {} },
  tabs: {
    get: async (id) => {
      const tab = tabsById.get(id);
      if (!tab) throw new Error(`No tab with id: ${id}`);
      return { ...tab };
    },
    query: async () => [...tabsById.values()],
    create: async ({ url }) => {
      const id = 1 + Math.max(0, ...tabsById.keys());
      tabsById.set(id, { id, windowId: 1, url, title: "", groupId: -1, active: false });
      return { ...tabsById.get(id) };
    },
    update: async (id) => ({ ...tabsById.get(id) }),
    remove: async (id) => {
      tabsById.delete(id);
      dropEmptyGroups();
    },
    group: async ({ groupId, tabIds }) => {
      const id = groupId ?? nextGroup++;
      if (groupId !== undefined && !groups.has(groupId)) throw new Error("No group with id");
      if (!groups.has(id)) groups.set(id, { id, title: "", color: "grey" });
      for (const tabId of tabIds) tabsById.get(tabId).groupId = id;
      dropEmptyGroups();
      return id;
    },
    ungroup: async (tabIds) => {
      for (const tabId of [tabIds].flat()) tabsById.get(tabId).groupId = -1;
      dropEmptyGroups();
    },
    onRemoved: listeners(),
    onCreated: listeners(),
    onReplaced: listeners(),
    onActivated: listeners(),
    onUpdated: listeners(),
  },
  tabGroups: {
    update: async (id, props) => {
      if (!groups.has(id)) throw new Error("No group with id");
      Object.assign(groups.get(id), props);
      return groups.get(id);
    },
    query: async () => [...groups.values()],
  },
  debugger: {
    attach: async ({ tabId }) => {
      attached.add(tabId);
      debuggerLog.push(["attach", tabId]);
    },
    detach: async ({ tabId }) => {
      attached.delete(tabId);
      debuggerLog.push(["detach", tabId]);
    },
    sendCommand: async () => ({}),
    getTargets: async () => [],
    onEvent: listeners(),
    onDetach: listeners(),
  },
  action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
};

const sessions = await import("../../browser-extension/src/sessions.js");
const { threadName, namesSomething, timeName } = await import("../../browser-extension/sidepanel/words.js");

const groupOf = async (tabId) => groups.get((await chrome.tabs.get(tabId)).groupId) ?? null;
const openTab = async (url = "https://crm.example/") => (await chrome.tabs.create({ url })).id;

test("a conversation's name: its own, else its first message, else when it started; never bare punctuation", () => {
  assert.equal(namesSomething("?"), false);
  assert.equal(namesSomething("…!"), false);
  assert.equal(namesSomething("a"), false);
  assert.equal(namesSomething("ok"), true);
  assert.equal(namesSomething("嗨"), true, "one Chinese character is a word");
  const at = new Date(2026, 11, 10, 14, 5).getTime();
  assert.equal(threadName({ preview: "?", createdAt: at / 1000 }, at + 60_000), "panelConversationAt(14:05)");
  assert.equal(threadName({ name: "?", preview: "整理這週的會議紀錄", createdAt: at / 1000 }, at), "整理這週的會議紀錄", "a name that names nothing is passed over too");
  assert.equal(threadName({ name: "週報", preview: "?" }), "週報");
  assert.equal(threadName({ preview: "  幫我\n看一下  " }), "幫我 看一下");
  assert.equal(threadName({ preview: "?", createdAt: at / 1000 }, at + 3 * 86_400_000), "panelConversationAt(12/10 14:05)", "another day says the day");
  assert.equal(timeName(NaN), "panelUntitled");
});

test("names are cut for the group title: 16 columns, a CJK character counting two", () => {
  assert.equal(sessions.cutName("整理這週的會議紀錄"), "整理這週的會議…");
  assert.equal(sessions.cutName("整理這週的會議"), "整理這週的會議");
  assert.equal(sessions.cutName("Tidy this week's meeting notes"), "Tidy this week'…");
  assert.equal(sessions.cutName("short"), "short");
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const look = async (tabId) => {
  const group = await groupOf(tabId);
  return group && { title: group.title, color: group.color };
};

const TERMINAL = "unieai-browser";

test("one conversation with tabs: plain UnieAI; several: each adds its name; back to plain when one is left; paused is grey", async () => {
  const first = sessions.openSession("s-1", { name: TERMINAL, thread: "t-1", label: "shop-frontend" });
  const firstTab = await openTab();
  await sessions.shareTab(first.id, firstTab);
  sessions.setNames({ "t-1": "16:37 的對話", "t-2": "整理這週的會議紀錄" });
  await settle();
  assert.deepEqual(await look(firstTab), { title: "UnieAI", color: "blue" }, "alone, no conversation text on the tab strip");
  assert.equal(sessions.displayName(first), "16:37 的對話");

  await sessions.stopSession(first.id);
  await settle();
  assert.deepEqual(await look(firstTab), { title: "UnieAI · 已暫停", color: "grey" });
  assert.equal(first.tabIds.has(firstTab), true, "a paused conversation keeps its tabs");
  sessions.resumeSession(first.id);
  await settle();
  assert.deepEqual(await look(firstTab), { title: "UnieAI", color: "blue" });

  // A second conversation takes a tab: both groups say whose they are.
  const second = sessions.openSession("s-2", { name: TERMINAL, thread: "t-2" });
  const secondTab = await openTab("https://notes.example/");
  await sessions.shareTab(second.id, secondTab);
  await settle();
  assert.deepEqual(await look(firstTab), { title: "UnieAI · 16:37 的對話", color: "blue" });
  assert.deepEqual(await look(secondTab), { title: "UnieAI · 整理這週的會議…", color: "blue" });
  await sessions.stopSession(second.id);
  await settle();
  assert.deepEqual(await look(secondTab), { title: "已暫停 · 整理這週的會議…", color: "grey" });
  sessions.setNames({ "t-1": "查一下 staging 的錯誤" });
  await settle();
  assert.equal((await look(firstTab)).title, "UnieAI · 查一下 staging…", "a new name shows at once");

  // The second lets go of its tab: the first goes back to plain UnieAI.
  await sessions.releaseTab(second, secondTab);
  await settle();
  assert.equal(await look(secondTab), null, "the tab left its group, and the group went with it");
  assert.deepEqual(await look(firstTab), { title: "UnieAI", color: "blue" });
  await sessions.closeSession(second.id);
  await sessions.closeSession(first.id);
});

test("a terminal agent without a conversation goes by its folder when names are needed", async () => {
  const session = sessions.openSession("s-term", { name: "unieai-browser", label: "shop-frontend" });
  assert.equal(sessions.groupTitle(session, false), "UnieAI");
  assert.equal(sessions.groupTitle(session, true), "UnieAI · shop-frontend");
  session.stopped = true;
  assert.equal(sessions.groupTitle(session, true), "已暫停 · shop-frontend");
  assert.equal(sessions.groupTitle(session, false), "UnieAI · 已暫停");
  await sessions.closeSession(session.id);
});

test("a tab taken back leaves the group at once, the page's own UI first; the group goes with its last tab", async () => {
  const session = sessions.openSession("s-2", { name: sessions.PANEL_CLIENT, thread: "t-2" });
  const mine = await openTab("https://mine.example/");
  const opened = (await sessions.createTab(session)).tabId;
  await sessions.shareTab(session.id, mine);
  const groupId = (await chrome.tabs.get(mine)).groupId;
  assert.equal((await chrome.tabs.get(opened)).groupId, groupId, "one group per window");

  const order = [];
  const stop = sessions.onTabLeaving((tabId) => order.push(["leaving", tabId, (debuggerLog.filter(([kind, id]) => id === tabId).at(-1) ?? [])[0] ?? "never"]));
  await sessions.releaseTab(session, opened);
  assert.equal((await chrome.tabs.get(opened)).groupId, -1, "a tab the agent opened leaves the group too");
  assert.equal(groups.has(groupId), true, "the group stays while a tab is in it");
  await sessions.releaseTab(session, mine);
  assert.equal((await chrome.tabs.get(mine)).groupId, -1);
  assert.equal(groups.has(groupId), false, "the last tab out takes the group with it");
  assert.deepEqual(order.map(([what, tabId]) => [what, tabId]), [["leaving", opened], ["leaving", mine]], "told before the debugger lets go");
  assert.equal(session.tabIds.size, 0);
  stop();
  await sessions.closeSession(session.id);
});

test("pause tells the page's UI to go before the debugger detaches; closing a conversation ungroups its tabs", async () => {
  const session = sessions.openSession("s-3", { name: TERMINAL, thread: "t-3" });
  const tabId = await openTab();
  await sessions.shareTab(session.id, tabId);
  const seen = [];
  const stop = sessions.onTabLeaving((id) => seen.push(id));
  await sessions.stopSession(session.id);
  assert.deepEqual(seen, [tabId]);
  stop();
  await sessions.closeSession(session.id);
  assert.equal((await chrome.tabs.get(tabId)).groupId, -1, "no group is left saying an agent has the tab");
  assert.equal(sessions.getSession(session.id), null);
});

test("a paused conversation's calls are refused with words that tell the agent to stop and say so", () => {
  const error = sessions.stoppedError();
  assert.equal(error.code, "stopped_by_user");
  assert.match(error.message, /paused/);
  assert.match(error.message, /Do not try again/);
  assert.doesNotMatch(error.message, /toolbar button/);
});

test("a side-panel conversation is never paused: Stop ends its running calls, interrupts its turn and refuses nothing after", async () => {
  const session = sessions.openSession("s-panel", { name: sessions.PANEL_CLIENT, thread: "t-panel" });
  const tabId = await openTab();
  await sessions.shareTab(session.id, tabId);
  await settle();
  assert.equal(sessions.isPanelConversation(session), true);
  await sessions.stopSession(session.id);
  await settle();
  assert.equal(session.stopped, false, "Pause does not apply to it");
  assert.deepEqual(await look(tabId), { title: "UnieAI", color: "blue" }, "never a grey group");

  const interrupted = [];
  const unsubscribe = sessions.onInterrupt((id) => interrupted.push(id));
  const running = session.controller.signal;
  assert.equal(sessions.interruptSession(session.id), true);
  assert.equal(running.aborted, true, "the call it was running ends");
  assert.equal(session.controller.signal.aborted, false, "the next call runs");
  assert.equal(session.stopped, false);
  assert.deepEqual(interrupted, [session.id], "its turn is interrupted");
  assert.equal(sessions.listSessions().find((entry) => entry.id === session.id).panel, true);
  unsubscribe();
  await sessions.closeSession(session.id);
});

test("a browser server from config.toml serving a side-panel conversation counts as the panel's; one paused before is resumed", async () => {
  const session = sessions.openSession("s-config", { name: TERMINAL, thread: "t-config" });
  const tabId = await openTab();
  await sessions.shareTab(session.id, tabId);
  assert.equal(sessions.isPanelConversation(session), false, "a terminal's until the relay says otherwise");
  await sessions.stopSession(session.id);
  assert.equal(session.stopped, true);
  sessions.setPanelThreads(["t-config"]);
  await settle();
  assert.equal(sessions.isPanelConversation(session), true);
  assert.equal(session.stopped, false, "no Resume is offered for it any more, so it is not left paused");
  assert.deepEqual(await look(tabId), { title: "UnieAI", color: "blue" });
  await sessions.closeSession(session.id);
});
