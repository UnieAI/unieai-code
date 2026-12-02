// Copyright (c) 2026 UnieAI. All rights reserved.
import { test } from "node:test";
import assert from "node:assert/strict";
import { liveItems, recordLiveItem } from "./unieai-live-turn.mjs";

test("the running turn is rebuilt from its notifications, in order", () => {
  const turn = { id: "u1" };
  recordLiveItem(turn, "item/started", { turnId: "u1", item: { type: "commandExecution", id: "c1", command: "ls", status: "inProgress" } });
  recordLiveItem(turn, "item/commandExecution/outputDelta", { turnId: "u1", itemId: "c1", delta: "a\n" });
  recordLiveItem(turn, "item/reasoning/textDelta", { turnId: "u1", itemId: "r1", delta: "hm", contentIndex: 1 });
  recordLiveItem(turn, "item/completed", { turnId: "u1", item: { type: "commandExecution", id: "c1", command: "ls", status: "completed", aggregatedOutput: null, exitCode: 0 } });
  recordLiveItem(turn, "item/agentMessage/delta", { turnId: "other", itemId: "x", delta: "not ours" });
  const items = liveItems(turn);
  assert.deepEqual(items.map((i) => i.id), ["c1", "r1"]);
  assert.equal(items[0].aggregatedOutput, "a\n", "a completed item that arrives empty keeps what streamed");
  assert.equal(items[0].exitCode, 0);
  assert.deepEqual(items[1].content, ["", "hm"]);
  assert.deepEqual(liveItems(null), []);
});
