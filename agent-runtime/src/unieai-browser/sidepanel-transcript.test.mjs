// Copyright (c) 2026 UnieAI. All rights reserved.
// The side panel's transcript model (browser-extension/sidepanel/transcript.js): notifications into turns,
// and the browser's activity lines merged in the right place, live and from history.
import { test } from "node:test";
import assert from "node:assert/strict";
import { applyNotification, assignToTurns, diffCounts, groupRows, isBrowserCall, splitPointed, turnFromHistory, turnRows } from "../../browser-extension/sidepanel/transcript.js";

const entry = (seq, at, extra = {}) => ({ seq, at, method: "page.navigate", kind: "navigate", status: "ok", issues: { console: 0, exceptions: 0, requests: 0, other: 0, lines: [] }, ...extra });
const kinds = (rows) => rows.map((row) => row.key);

test("browser tool calls are recognised by the tool's server name", () => {
  assert.equal(isBrowserCall({ type: "commandExecution", command: "mcp__unieai_browser__navigate" }), true);
  assert.equal(isBrowserCall({ type: "commandExecution", command: "unieai_browser.navigate" }), true);
  assert.equal(isBrowserCall({ type: "mcpToolCall", server: "unieai_browser", tool: "click" }), true);
  assert.equal(isBrowserCall({ type: "commandExecution", command: "npm run dev" }), false);
  assert.equal(isBrowserCall({ type: "commandExecution", command: "grep unieai_browserish x" }), false);
});

test("live notifications build a turn; deltas append to the message they name", () => {
  const turns = [];
  applyNotification(turns, "turn/started", { turnId: "t1", turn: { id: "t1" } }, { now: 100 });
  applyNotification(turns, "item/started", { turnId: "t1", item: { type: "userMessage", id: "u", content: [{ type: "text", text: "hi" }] } }, { now: 101 });
  applyNotification(turns, "item/started", { turnId: "t1", item: { type: "agentMessage", id: "m", text: "" } }, { now: 102 });
  assert.equal(applyNotification(turns, "item/agentMessage/delta", { turnId: "t1", itemId: "m", delta: "Hel" }, { now: 103 }).kind, "delta");
  applyNotification(turns, "item/agentMessage/delta", { turnId: "t1", itemId: "m", delta: "lo" }, { now: 104 });
  // A completed message without text keeps what streamed.
  applyNotification(turns, "item/completed", { turnId: "t1", item: { type: "agentMessage", id: "m", text: "" } }, { now: 105 });
  assert.equal(turns[0].items[1].text, "Hello");
  assert.equal(turns[0].items[1].at, 102, "an item keeps the time it first arrived");
  applyNotification(turns, "turn/completed", { turn: { id: "t1", status: "completed" } }, { now: 106, stoppedByUser: true });
  assert.equal(turns[0].status, "completed");
  assert.equal(turns[0].stoppedByUser, true);
});

test("live: activity lines and items are merged by time; the browser call itself is not a row", () => {
  const turns = [];
  applyNotification(turns, "turn/started", { turnId: "t", turn: { id: "t" } }, { now: 1000 });
  applyNotification(turns, "item/completed", { turnId: "t", item: { type: "userMessage", id: "u", content: [{ type: "text", text: "go" }] } }, { now: 1001 });
  applyNotification(turns, "item/completed", { turnId: "t", item: { type: "agentMessage", id: "m1", text: "I'll open it." } }, { now: 1002 });
  applyNotification(turns, "item/started", { turnId: "t", item: { type: "commandExecution", id: "b1", command: "mcp__unieai_browser__navigate" } }, { now: 1003 });
  applyNotification(turns, "item/completed", { turnId: "t", item: { type: "commandExecution", id: "b1", command: "mcp__unieai_browser__navigate" } }, { now: 1010 });
  applyNotification(turns, "item/completed", { turnId: "t", item: { type: "agentMessage", id: "m2", text: "Fixing." } }, { now: 1011 });
  applyNotification(turns, "item/completed", { turnId: "t", item: { type: "fileChange", id: "f", changes: [{ path: "a.ts", kind: { type: "update" }, diff: "@@\n-a\n+b\n+c\n" }] } }, { now: 1012 });
  const lines = [entry(2, 1005, { issues: { console: 1, exceptions: 1, requests: 0, other: 0, lines: ["Console error: x"] } }), entry(1, 1004)];
  const rows = turnRows(turns[0], lines);
  assert.deepEqual(kinds(rows), ["u:u", "m:m1", "a:1", "a:2", "i:2", "m:m2", "f:f:0", "w:t"]);
  assert.equal(rows.find((row) => row.kind === "issue").count, 2);
  // Steps group into one block between the messages.
  assert.deepEqual(
    groupRows(rows).map((block) => (block.kind === "steps" ? block.rows.map((row) => row.key) : block.key)),
    ["u:u", "m:m1", ["a:1", "a:2", "i:2"], "m:m2", ["f:f:0", "w:t"]],
  );
});

test("live: a browser call still waiting for its first line shows as a running step; a running line needs no 'working' row", () => {
  const turns = [];
  applyNotification(turns, "turn/started", { turnId: "t", turn: { id: "t" } }, { now: 1 });
  applyNotification(turns, "item/started", { turnId: "t", item: { type: "commandExecution", id: "b", command: "unieai_browser.click" } }, { now: 2 });
  assert.deepEqual(kinds(turnRows(turns[0], [])), ["b:b"]);
  assert.deepEqual(kinds(turnRows(turns[0], [entry(1, 3, { status: "running" })])), ["a:1"]);
});

test("live: a finished browser call with no line of its own still shows, as the call", () => {
  const turns = [];
  applyNotification(turns, "turn/started", { turnId: "t", turn: { id: "t" } }, { now: 1 });
  applyNotification(turns, "item/completed", { turnId: "t", item: { type: "commandExecution", id: "b1", command: "unieai_browser.navigate" } }, { now: 2 });
  applyNotification(turns, "item/completed", { turnId: "t", item: { type: "commandExecution", id: "b2", command: "unieai_browser.click" } }, { now: 5 });
  applyNotification(turns, "item/completed", { turnId: "t", item: { type: "agentMessage", id: "m", text: "Done." } }, { now: 8 });
  applyNotification(turns, "turn/completed", { turnId: "t", turn: { id: "t", status: "completed" } }, { now: 9 });
  // No record at all (a session not tied to this thread): both calls show.
  assert.deepEqual(kinds(turnRows(turns[0], [])), ["b:b1", "b:b2", "m:m"]);
  // Only the first has lines: the second shows as itself, after them.
  assert.deepEqual(kinds(turnRows(turns[0], [entry(1, 3)])), ["a:1", "b:b2", "m:m"]);
});

test("history: lines fill the browser slots in order, the rest after the last slot", () => {
  const turn = turnFromHistory({
    id: "h",
    items: [
      { type: "userMessage", id: "u", content: [{ type: "text", text: "go" }] },
      { type: "commandExecution", id: "b1", command: "unieai_browser.navigate" },
      { type: "agentMessage", id: "m", text: "next" },
      { type: "commandExecution", id: "b2", command: "unieai_browser.click" },
      { type: "commandExecution", id: "c", command: "npm test" },
    ],
  });
  assert.deepEqual(kinds(turnRows(turn, [entry(1, 5), entry(2, 6), entry(3, 7)])), ["u:u", "a:1", "m:m", "a:2", "a:3", "c:c"]);
  // No lines recorded (an older browser): the calls still show, as calls.
  assert.deepEqual(kinds(turnRows(turn, [])), ["u:u", "b:b1", "m:m", "b:b2", "c:c"]);
});

test("lines go to the turn that started last before them; without times, newest lines to newest slots", () => {
  const a = { id: "a", startedAt: 100, items: [] };
  const b = { id: "b", startedAt: 200, items: [] };
  const split = assignToTurns([a, b], [entry(1, 50), entry(2, 150), entry(3, 250), entry(4, 199)]);
  assert.deepEqual(split.get("a").map((e) => e.seq), [2, 4]);
  assert.deepEqual(split.get("b").map((e) => e.seq), [3]);

  const slot = (id) => ({ type: "commandExecution", id, command: "unieai_browser.navigate" });
  const old = turnFromHistory({ id: "old", items: [slot("x")] });
  const mid = turnFromHistory({ id: "mid", items: [{ type: "agentMessage", id: "m", text: "no browser" }] });
  const recent = turnFromHistory({ id: "recent", items: [slot("y"), slot("z")] });
  const timeless = assignToTurns([old, mid, recent], [entry(1, 1), entry(2, 2), entry(3, 3), entry(4, 4)]);
  assert.deepEqual(timeless.get("recent").map((e) => e.seq), [3, 4]);
  assert.deepEqual(timeless.get("mid"), []);
  assert.deepEqual(timeless.get("old").map((e) => e.seq), [2]);
});

test("cards sit where they arrived; a waiting card replaces the 'working' row", () => {
  const turns = [];
  applyNotification(turns, "turn/started", { turnId: "t", turn: { id: "t" } }, { now: 10 });
  applyNotification(turns, "item/completed", { turnId: "t", item: { type: "agentMessage", id: "m", text: "asking" } }, { now: 11 });
  applyNotification(turns, "item/completed", { turnId: "t", item: { type: "agentMessage", id: "n", text: "after" } }, { now: 30 });
  const rows = turnRows(turns[0], [], { cards: [{ key: "card:1", at: 20, settled: false }] });
  assert.deepEqual(kinds(rows), ["m:m", "card:1", "m:n"]);
});

test("diff counts and the pointed-at prefix of a message", () => {
  assert.deepEqual(diffCounts({ kind: { type: "update" }, diff: "--- a\n+++ b\n@@ -1 +1,2 @@\n-x\n+y\n+z\n" }), { added: 2, removed: 1 });
  assert.deepEqual(diffCounts({ kind: { type: "add" }, diff: "a\nb\n" }), { added: 2, removed: 0 });
  assert.equal(diffCounts({ kind: { type: "update" } }), null);
  const split = splitPointed('The user pointed at button "Save" [ref=e5] and wrote: "make it red".\n\nfix this');
  assert.deepEqual(split, { refs: [{ description: 'button "Save"', said: "make it red", tabId: null, page: null }], text: "fix this" });
  // Lines name the tab by id and title, so picks from two tabs can be told apart.
  const two = splitPointed('The user pointed at span "通話" [ref=e3] in tab 12 ("Rabi") and wrote: "asd"\nThe user pointed at span [ref=e4] in tab 12 ("Rabi").\nThe user pointed at button "寫入 Space" [ref=e9] in tab 40 ("UnieAI Space") and wrote: "page2"\n\n這些是什麼');
  assert.deepEqual(two.refs, [
    { description: 'span "通話"', said: "asd", tabId: 12, page: "Rabi" },
    { description: "span", said: "", tabId: 12, page: "Rabi" },
    { description: 'button "寫入 Space"', said: "page2", tabId: 40, page: "UnieAI Space" },
  ]);
  assert.equal(two.text, "這些是什麼");
  // A line from before the title was added still reads.
  assert.equal(splitPointed('The user pointed at link "Help" [ref=e2] in tab 7.\n\nhi').refs[0].tabId, 7);
  assert.deepEqual(splitPointed("plain"), { refs: [], text: "plain" });
});
