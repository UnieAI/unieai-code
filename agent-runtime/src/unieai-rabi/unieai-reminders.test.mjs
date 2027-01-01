// Copyright (c) 2026 UnieAI. All rights reserved.
// The reminders that keep a turn readable: they reach steps that only continue
// after tool results, and a turn they prolong still ends on a full answer.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as narrate from "./uac-plugins/unieai-narrate.mjs";
import * as todoGuard from "./uac-plugins/unieai-todo-guard.mjs";
import * as execNotify from "./uac-plugins/unieai-exec-notify.mjs";
import { FULL_ANSWER } from "./uac-plugins/unieai-loop-common.mjs";

function setup(plugin, config) {
  const events = [{ type: "turn/start", data: { turn: 1 } }];
  const session = { get seq() { return events.length; }, eventAt: (seq) => events[seq] };
  const agent = { id: "a1", session, inbox: { nextStep: [] }, steered: [], steer: (message) => agent.steered.push(message) };
  const hooks = {};
  // The stop reminders only steer an agent the registry still holds.
  const agents = { get: (id) => (id === agent.id ? agent : undefined) };
  plugin.apply({ get: (service) => (service === "agents" ? agents : undefined), on: (name, run) => { hooks[name] = run; }, logger: { info() {} } }, config);
  const say = (text) =>
    events.push({ type: "assistant/message", data: { turn: 1, message: { content: [...(text ? [{ type: "text", text }] : []), { type: "tool-call", name: "read" }] } } });
  // rabi passes no messages on a step that continues after tool results.
  const preStep = (step = 2, messages = []) => hooks["agent/pre-step"]({ agent, turn: 1, step }, async () => ({ kind: "enter", messages }));
  return { events, agent, hooks, say, preStep };
}

test("narrate: a step that continues after tool results is reminded", async () => {
  const { say, preStep } = setup(narrate);
  say("Reading the config.");
  say();
  say();
  assert.equal((await preStep()).messages.length, 0, "two silent steps are not a run");
  say();
  const { messages } = await preStep();
  assert.equal(messages.length, 1);
  assert.equal(messages[0].source.kind, "unieai-narrate");
});

test("narrate: an empty first step stays empty, so a turn with nothing to run still ends", async () => {
  const { say, preStep } = setup(narrate);
  say();
  say();
  assert.deepEqual((await preStep(1)).messages, []);
});

test("narrate: a long silent turn is reminded to its end, less often after the first few", async () => {
  const { say, preStep } = setup(narrate);
  const at = [];
  for (let step = 1; step <= 100; step += 1) {
    say();
    if ((await preStep(step + 1)).messages.length) at.push(step);
  }
  assert.deepEqual(at.slice(0, 6), [3, 6, 9, 17, 25, 33]);
  assert.ok(at.at(-1) > 85, `still reminding late in the turn: ${at.at(-1)}`);
});

test("todo-guard: a stale list is shown on a step that continues after tool results", async () => {
  const { events, say, preStep } = setup(todoGuard, { staleSteps: 3 });
  events.push({ type: "todo/write", data: { todos: [{ content: "Fix it", status: "in_progress" }] } });
  for (let i = 0; i < 3; i += 1) say();
  assert.equal((await preStep()).messages.length, 1);
  assert.equal((await preStep()).messages.length, 0, "once per list");
});

test("a reminder that keeps a turn from ending asks for the whole answer again", () => {
  const { events, agent, hooks } = setup(todoGuard);
  events.push({ type: "todo/write", data: { todos: [{ content: "Fix it", status: "pending" }] } });
  hooks["agent/turn-stopping"]({ agent, turn: 1 });
  assert.equal(agent.steered.length, 1);
  assert.ok(agent.steered[0].content[0].text.includes(FULL_ANSWER));
  assert.ok(execNotify.MESSAGES.finishedAtStop(["x"]).includes(FULL_ANSWER));
  assert.ok(!execNotify.MESSAGES.finished(["x"]).includes(FULL_ANSWER), "work goes on: no answer to repeat");
});
