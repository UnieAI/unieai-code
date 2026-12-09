// Copyright (c) 2026 UnieAI. All rights reserved.
// ask_user and the user-facing parts of tabs (use_active, pending notes), against a fake bridge.
import { test } from "node:test";
import assert from "node:assert/strict";
import tabsTools from "./tools/tabs.mjs";
import userTools, { formatAskResult } from "./tools/user.mjs";

const tool = (list, name) => list.find((entry) => entry.name === name);

function fakeBridge(answers) {
  const calls = [];
  return {
    calls,
    async request(method, params, options) {
      calls.push({ method, params, options });
      return answers[method];
    },
  };
}

test("ask_user: params, the wait the bridge allows, and what the model reads", async () => {
  const ask = tool(userTools, "ask_user");
  assert.equal(ask.annotations.readOnlyHint, true);
  assert.deepEqual(ask.inputSchema.required, ["message"]);
  const bridge = fakeBridge({ "user.ask": { answer: "continue", url: "https://x.test/", title: "X" } });
  const result = await ask.handler({ message: "Sign in please", tab_id: 4 }, { bridge });
  assert.deepEqual(bridge.calls[0].params, { message: "Sign in please", expect: "continue", timeoutMs: 300_000, tabId: 4 });
  assert.equal(bridge.calls[0].options.timeoutMs, 300_000 + 60_000 + 15_000, "the site question and a margin come on top of the wait");
  assert.match(result.content[0].text, /^The user pressed Continue/);
  assert.match(result.content[0].text, /^URL: https:\/\/x\.test\/$/m);

  await ask.handler({ message: "m", timeout_ms: 5_000_000 }, { bridge });
  assert.equal(bridge.calls[1].params.timeoutMs, 900_000, "the wait is capped");
});

test("ask_user answers: text, element, cancelled, with notes", () => {
  assert.match(formatAskResult({ answer: "blue", url: "u", title: "t" }, "text"), /^The user answered: "blue"/);
  const element = formatAskResult({ answer: 'button "Save"', element: { ref: "e7", description: 'button "Save"' }, url: "u", title: "t", notes: ['The user pointed at link "Help" [ref=e9].'] }, "element");
  assert.match(element, /^The user pointed at button "Save" \[ref=e7\]\. Use that ref/);
  assert.match(element, /From the user:\n- The user pointed at link "Help" \[ref=e9\]\./);
  assert.match(formatAskResult({ answer: null, cancelled: true, url: "u", title: "t" }, "element"), /^The user closed the question without answering/);
});

test("tabs: use_active and the notes still waiting in the list", async () => {
  const tabs = tool(tabsTools, "tabs");
  assert.ok(tabs.inputSchema.properties.action.enum.includes("use_active"));
  const bridge = fakeBridge({
    "tabs.useActive": { tab: { tabId: 12, url: "https://mail.test/inbox", title: "Inbox", current: true, shared: true } },
    "tabs.list": { tabs: [{ tabId: 12, url: "https://mail.test/inbox", title: "Inbox", current: true, shared: true }], currentTabId: 12, notes: ['The user pointed at button "Send" [ref=e3] and wrote: "not this one"'] },
  });
  const handed = await tabs.handler({ action: "use_active" }, { bridge });
  assert.match(handed.content[0].text, /^The user handed over tab 12; it is now the current tab\.\nPage: Inbox\nURL: https:\/\/mail\.test\/inbox/);
  assert.equal(bridge.calls[0].options.timeoutMs, 75_000);
  const list = await tabs.handler({ action: "list" }, { bridge });
  assert.match(list.content[0].text, /\[12\] \(current, shared by the user\) Inbox/);
  assert.match(list.content[0].text, /From the user:\n- The user pointed at button "Send" \[ref=e3\] and wrote: "not this one"$/);
});
