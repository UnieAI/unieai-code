// Copyright (c) 2026 UnieAI. All rights reserved.
// The side panel's activity lines (browser-extension/src/activity.js): what they say, and that recording changes no result.
import { test } from "node:test";
import assert from "node:assert/strict";

// The module registers Chrome listeners when loaded; a stub that accepts any call stands in.
const stub = () => new Proxy(function () {}, { get: (target, key) => (key === "then" ? undefined : stub()), apply: () => stub() });
globalThis.chrome ??= stub();
const activity = await import("../../browser-extension/src/activity.js");

test("lines say what was done and never what was typed", () => {
  assert.equal(activity.describeAction("page.navigate", { url: "http://localhost:3000/login?next=/x" }, {}).text, "opened localhost:3000/login");
  assert.equal(activity.describeAction("page.navigate", { action: "reload" }).text, "reloaded the page");
  assert.equal(activity.describeAction("page.click", { ref: "e6" }, { target: 'button "Sign in" [ref=e6]' }).text, 'clicked button "Sign in"');
  assert.equal(activity.describeAction("page.click", { kind: "hover", text: "Menu" }, {}).text, 'hovered over "Menu"');
  const fill = activity.describeAction("page.fill", { fields: [{ ref: "e1", value: "hunter2" }, { ref: "e2", value: "me@example.com" }], submit: true });
  assert.equal(fill.text, "filled 2 fields and submitted");
  assert.doesNotMatch(JSON.stringify(fill), /hunter2|example\.com/);
  const typed = activity.describeAction("page.keyboard", { type: "secret text" });
  assert.equal(typed.text, "typed text");
  assert.equal(activity.describeAction("page.keyboard", { press: "Enter" }).text, "pressed Enter");
  assert.equal(activity.describeAction("weird.method").kind, "other");
});

test("issue lines are counted by kind", () => {
  const summary = activity.summarizeIssues(["Console error: boom (×3)", "Request failed: GET /api 500", "Uncaught TypeError: x is undefined", "2 more problems"]);
  assert.deepEqual({ ...summary, lines: summary.lines.length }, { console: 3, exceptions: 1, requests: 1, other: 0, lines: 4 });
});

test("observe records each request and passes results and errors through unchanged", async () => {
  const result = { url: "http://localhost:3000/", title: "Shop", issues: ["Console error: boom"] };
  const failure = Object.assign(new Error("no such ref"), { code: "ref_not_found" });
  const dispatch = async (session, method) => {
    if (method === "page.click") throw failure;
    return result;
  };
  activity.sessionOpened("s-obs", { thread: "t-obs", label: "shop" });
  const observed = activity.observe(dispatch, () => ({ client: { thread: "t-obs" } }));
  const seen = [];
  const stop = activity.onActivity((entry) => seen.push(entry.status));
  assert.equal(await observed("s-obs", "page.navigate", { url: "http://localhost:3000/" }, {}), result);
  await assert.rejects(observed("s-obs", "page.click", { ref: "e9" }, {}), (error) => error === failure);
  assert.deepEqual(await observed("s-obs", "tabs.list", {}, {}), result);
  stop();
  const entries = activity.list({ threadId: "t-obs" });
  assert.deepEqual(entries.map((entry) => [entry.method, entry.status]), [["page.navigate", "ok"], ["page.click", "error"]]);
  assert.equal(entries[0].issues.console, 1);
  assert.equal(entries[0].title, "Shop");
  assert.equal(entries[1].error.code, "ref_not_found");
  assert.deepEqual(seen, ["running", "ok", "running", "error"]);
  assert.deepEqual(activity.list({ threadId: "t-obs", sinceSeq: entries[0].seq }).length, 1);
  activity.sessionClosed("s-obs");
  assert.ok(activity.sessions().find((record) => record.sessionId === "s-obs").closedAt);
});
