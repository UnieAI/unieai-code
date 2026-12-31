// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * The exit notice only reaches an agent that is still in the registry: a
 * disposed agent's session throws `cannot append outside a SessionStore` and
 * takes rabi down with it.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { apply, inject, name } from "./uac-plugins/unieai-exec-notify.mjs";
import { publishBackground } from "./uac-plugins/unieai-exec-state.mjs";

/** An agent whose handle exits 0 with output, plus the plugin installed on it. */
function harness({ live = () => true, stopWaitMs = 0 } = {}) {
  const handlers = new Map();
  const ctx = {
    logger: { info() {}, warn() {} },
    systemPrompt: { section() {}, getSectionOrder: () => 1000 },
    on: (event, fn) => handlers.set(event, fn),
    effect: () => () => {},
  };
  apply(ctx, { noticeOutputTokens: 100, stopWaitMs, idleDelivery: "inject" });
  const injected = [];
  const steered = [];
  const agent = {
    id: "agent-1",
    status: "running",
    inbox: { nextStep: [] },
    inject: (message) => injected.push(message),
    steer: (message) => steered.push(message),
    followup: (message) => injected.push(message),
  };
  // The registry answers for agents that are still alive; a disposed one has
  // no row any more.
  ctx.agents = {
    get: (id) => (live() && id === agent.id ? agent : undefined),
  };
  return { ctx, agent, injected, steered, handlers };
}

function handle() {
  let settled = false;
  let resolveExit;
  const exited = new Promise((resolve) => (resolveExit = resolve));
  return {
    id: 7,
    cmd: "sleep 1",
    tty: false,
    interrupted: false,
    backgroundedAt: 0,
    get running() {
      return !settled;
    },
    trigger: () => {
      settled = true;
      resolveExit(true);
    },
    whenExited: () => exited,
    take: async () => ({ id: 7, cmd: "sleep 1", wall_time_seconds: 1.2, exit_code: 0, output: "ok\n" }),
  };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

test("a live agent gets the exit notice", async () => {
  const h = harness();
  const session = handle();
  publishBackground(h.agent, session);
  session.trigger();
  await tick();
  assert.equal(h.injected.length, 1, "the live agent is told");
  assert.match(h.injected[0].content[0].text, /finished/);
});

test("a disposed agent gets nothing: injecting would take rabi down", async () => {
  let alive = true;
  const h = harness({ live: () => alive });
  const session = handle();
  publishBackground(h.agent, session);
  alive = false;
  session.trigger();
  await tick();
  assert.equal(h.injected.length, 0);
  assert.equal(h.steered.length, 0);
});

test("the turn-stopping notice is not steered into a disposed agent", async () => {
  let alive = true;
  const h = harness({ live: () => alive, stopWaitMs: 5_000 });
  const session = handle();
  publishBackground(h.agent, session);
  await h.handlers.get("agent/pre-step")({ agent: h.agent, turn: 1 }, async () => {});
  const stopping = h.handlers.get("agent/turn-stopping")({ agent: h.agent, turn: 1, signal: new AbortController().signal });
  await tick();
  alive = false;
  session.trigger();
  await tick();
  await tick();
  await stopping;
  assert.equal(h.steered.length, 0);
});

test("without an agents registry nothing is injected", async () => {
  const h = harness();
  h.ctx.agents = undefined;
  const session = handle();
  publishBackground(h.agent, session);
  session.trigger();
  await tick();
  // No registry: there is no agent row to match, so nothing is sent.
  assert.equal(h.injected.length, 0);
});

test("a registry whose get throws counts as not live", async () => {
  const h = harness();
  h.ctx.agents = {
    get: () => {
      throw new Error("disposed");
    },
  };
  const session = handle();
  publishBackground(h.agent, session);
  session.trigger();
  await tick();
  assert.equal(h.injected.length, 0);
});

test("a registry that cannot be read counts as not live", async () => {
  const h = harness();
  Object.defineProperty(h.ctx, "agents", {
    configurable: true,
    get() {
      throw new Error('cannot get required service "agents" in inactive context');
    },
  });
  const session = handle();
  publishBackground(h.agent, session);
  session.trigger();
  await tick();
  assert.equal(h.injected.length, 0);
});

test("an append that throws while the exit is in flight is not fatal", async () => {
  const h = harness();
  h.agent.inject = () => {
    throw new Error("cannot append outside a SessionStore");
  };
  const session = handle();
  publishBackground(h.agent, session);
  session.trigger();
  await tick();
  assert.equal(h.injected.length, 0);
});

test("the plugin is named and does not require the agents service to load", () => {
  assert.equal(name, "unieai-exec-notify");
  assert.deepEqual(inject, ["systemPrompt"]);
});

test("a ctx that exposes the registry only through get still reports liveness", async () => {
  const h = harness();
  const registry = h.ctx.agents;
  // A cordis plugin context has no own `agents` property: it reads the
  // service through `get`. The guard has to find the registry that way too.
  delete h.ctx.agents;
  h.ctx.get = (service) => (service === "agents" ? registry : undefined);
  const session = handle();
  publishBackground(h.agent, session);
  session.trigger();
  await tick();
  assert.equal(h.injected.length, 1, "the live agent is still told");
});
