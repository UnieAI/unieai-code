// Copyright (c) 2026 UnieAI. All rights reserved.
// The uac engine against an in-memory ACP agent that speaks what rabi's
// `--profile acp` sends (packages/acp/acp/src/updates.ts in rabi-harness).
import { test } from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { createAcpConnection } from "./acp-client.mjs";
import {
  createRabiEngine,
  createRabiHost,
  approvalDetail,
  diffFromArgs,
  engineToolArgs,
  findModelOption,
  historyTurn,
  newSessionWhenRoutesReady,
} from "./engine.mjs";
import { configuredUacMode, parseUacMode, permissionMode, pickDefaultModel, replacementModel, renderCredentials, renderPatch, renderSettings, selectPlugins } from "./config.mjs";

/** A fake agent: `script(request, agent)` answers each client request. */
function fakeAgent(script) {
  const toAgent = new PassThrough();
  const toClient = new PassThrough();
  const client = createAcpConnection({ input: toClient, output: toAgent });
  const agent = createAcpConnection({ input: toAgent, output: toClient });
  const calls = [];
  for (const method of ["session/new", "session/resume", "session/prompt", "session/set_config_option", "session/close"]) {
    agent.onRequest(method, (params) => {
      calls.push({ method, params });
      return script({ method, params }, agent);
    });
  }
  agent.onNotification("session/cancel", (params) => calls.push({ method: "session/cancel", params }));
  return { client, agent, calls };
}

const MODEL_OPTIONS = [
  {
    id: "model",
    type: "select",
    currentValue: JSON.stringify(["unieai", "GLM-5.2"]),
    options: [
      { group: "unieai", name: "UnieAI", options: [
        { value: JSON.stringify(["unieai", "GLM-5.2"]), name: "GLM-5.2" },
        { value: JSON.stringify(["unieai", "MiniMax-M2"]), name: "MiniMax-M2" },
      ] },
    ],
  },
];

const update = (agent, sessionId, body) => agent.notify("session/update", { sessionId, update: body });

test("a turn streams text and thoughts and maps tool calls to engine events", async () => {
  const { client, calls } = fakeAgent(async ({ method, params }, agent) => {
    if (method === "session/new") return { sessionId: "s1", configOptions: MODEL_OPTIONS };
    if (method === "session/set_config_option") return { configOptions: MODEL_OPTIONS };
    if (method === "session/prompt") {
      update(agent, params.sessionId, { sessionUpdate: "agent_thought_chunk", messageId: "m", content: { type: "text", text: "thinking" } });
      update(agent, params.sessionId, { sessionUpdate: "tool_call", toolCallId: "c1", title: "bash", kind: "other", status: "in_progress", rawInput: { command: "ls" } });
      update(agent, params.sessionId, { sessionUpdate: "tool_call_update", toolCallId: "c1", status: "completed", content: [{ type: "content", content: { type: "text", text: "a.txt" } }] });
      update(agent, params.sessionId, { sessionUpdate: "tool_call", toolCallId: "c2", title: "edit", kind: "other", status: "in_progress", rawInput: { file_path: "a.txt", old_string: "x", new_string: "y" } });
      update(agent, params.sessionId, { sessionUpdate: "tool_call_update", toolCallId: "c2", status: "completed", content: [] });
      update(agent, params.sessionId, { sessionUpdate: "agent_message_chunk", messageId: "m", content: { type: "text", text: "done" } });
      return { stopReason: "end_turn" };
    }
    return {};
  });
  const host = createRabiHost({ connect: async () => client });
  const text = [];
  const reasoning = [];
  const events = [];
  const engine = createRabiEngine({
    host,
    workspace: "/w",
    model: "MiniMax-M2",
    onText: (t) => text.push(t),
    onReasoning: (t) => reasoning.push(t),
    onToolEvent: (e) => events.push(e),
  });

  const result = await engine.send("hello");

  assert.equal(result.stopReason, "end_turn");
  assert.deepEqual(text, ["done"]);
  assert.deepEqual(reasoning, ["thinking"]);
  assert.deepEqual(calls[0], { method: "session/new", params: { cwd: "/w", mcpServers: [] } });
  assert.deepEqual(calls[1].params, { sessionId: "s1", configId: "model", value: JSON.stringify(["unieai", "MiniMax-M2"]) });
  assert.deepEqual(
    events.map((e) => [e.type, e.tool_name]),
    [["tool_use_started", "bash"], ["tool_use_completed", "bash"], ["tool_use_started", "edit"], ["file_diff", "edit"]],
  );
  assert.equal(events[0].args.cmd, "bash -lc ls");
  assert.equal(events[1].output_preview, "a.txt");
  assert.equal(events[2].diff, events[3].diff, "the started card already carries the change");
  assert.equal(events[3].path, "a.txt");
  assert.match(events[3].diff, /^-x$/m);
  assert.match(events[3].diff, /^\+y$/m);
  assert.deepEqual(engine.messages, [{ role: "user", content: "hello" }, { role: "assistant", content: "done" }]);
});

const REASONING_OPTIONS = [
  ...MODEL_OPTIONS,
  {
    id: "reasoning_effort",
    type: "select",
    currentValue: "",
    options: [
      { value: "", name: "Provider default" },
      { value: "off", name: "Off" },
      { value: "low", name: "Low" },
      { value: "high", name: "High" },
    ],
  },
];

/** Run one turn with `effort`, returning the config calls and the log lines. */
async function runWithEffort(effort) {
  const { client, calls } = fakeAgent(async ({ method }) => {
    if (method === "session/new") return { sessionId: "s1", configOptions: REASONING_OPTIONS };
    if (method === "session/set_config_option") return { configOptions: REASONING_OPTIONS };
    if (method === "session/prompt") return { stopReason: "end_turn" };
    return {};
  });
  const logs = [];
  const host = createRabiHost({ connect: async () => client });
  await createRabiEngine({ host, workspace: "/w", model: "MiniMax-M2", effort, onLog: (line) => logs.push(line) }).send("hi");
  const efforts = calls
    .filter((call) => call.params?.configId === "reasoning_effort")
    .map((call) => call.params.value);
  return { efforts, logs };
}

test("the reasoning effort reaches rabi under rabi's own level name", async () => {
  // codex's `none` is rabi's `off`; a level rabi says the model lacks is
  // skipped rather than sent (rabi rejects an unknown one), and the user is
  // told which level stayed selected.
  assert.deepEqual((await runWithEffort("none")).efforts, ["off"]);
  assert.deepEqual((await runWithEffort("high")).efforts, ["high"]);
  const { efforts, logs } = await runWithEffort("ultra");
  assert.deepEqual(efforts, []);
  assert.match(logs.join("\n"), /offers no reasoning effort "ultra"; keeping/);
});

test("permission requests go through requestApproval and fail closed", async () => {
  const decisions = ["decline", "acceptForSession"];
  const asked = [];
  const outcomes = [];
  const { client } = fakeAgent(async ({ method, params }, agent) => {
    if (method === "session/new") return { sessionId: "s2", configOptions: [] };
    if (method === "session/prompt") {
      for (const id of ["c1", "c2", "c3"]) {
        update(agent, params.sessionId, { sessionUpdate: "tool_call", toolCallId: id, title: "bash", kind: "other", status: "in_progress", rawInput: { command: `rm ${id}` } });
        const { outcome } = await agent.request("session/request_permission", {
          sessionId: params.sessionId,
          toolCall: { toolCallId: id },
          options: [
            { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
            { optionId: "reject-once", name: "Reject", kind: "reject_once" },
          ],
        });
        outcomes.push(outcome.optionId);
      }
      return { stopReason: "end_turn" };
    }
    return {};
  });
  const host = createRabiHost({ connect: async () => client });
  const engine = createRabiEngine({
    host,
    workspace: "/w",
    requestApproval: async (request) => {
      asked.push(request.detail);
      assert.match(request.callId, /^c[12]$/);
      // The card shows reason ?? action as its reason; a tool name there reads as one.
      assert.equal(request.reason ?? request.action ?? null, null);
      return decisions.shift();
    },
  });

  await engine.send("clean up");

  // Declined, then approved for the session, then not asked again.
  assert.deepEqual(asked, ["rm c1", "rm c2"]);
  assert.deepEqual(outcomes, ["reject-once", "allow-once", "allow-once"]);
});

test("aborting a turn sends session/cancel", async () => {
  const controller = new AbortController();
  let release;
  const { client, calls } = fakeAgent(async ({ method }) => {
    if (method === "session/new") return { sessionId: "s3", configOptions: [] };
    if (method === "session/prompt") {
      controller.abort();
      await new Promise((resolve) => { release = resolve; setTimeout(resolve, 50); });
      return { stopReason: "cancelled" };
    }
    return {};
  });
  const host = createRabiHost({ connect: async () => client });
  const engine = createRabiEngine({ host, workspace: "/w" });

  const result = await engine.send("long job", { abortSignal: controller.signal });

  assert.equal(result.stopReason, "cancelled");
  assert.ok(calls.some((c) => c.method === "session/cancel" && c.params.sessionId === "s3"));
  release?.();
});

test("helpers: args, diffs, model options, config rendering", () => {
  assert.deepEqual(engineToolArgs("read", { file_path: "x.py", offset: 3 }), { file_path: "x.py", offset: 3, filePath: "x.py" });
  assert.deepEqual(engineToolArgs("bash", "raw"), { __raw: "raw" });
  assert.equal(engineToolArgs("exec_command", { cmd: "make test", yield_time_ms: 1000 }).cmd, "bash -lc 'make test'");
  assert.equal(engineToolArgs("write_stdin", { session_id: 7, chars: "" }).cmd, "poll session 7");
  assert.equal(engineToolArgs("write_stdin", { session_id: 7, chars: "\u0003" }).cmd, "interrupt session 7");
  assert.equal(engineToolArgs("bash", { command: "cd a && wc -l 'x y'" }).cmd, `bash -lc 'cd a && wc -l '\\''x y'\\'''`);

  const write = diffFromArgs("write", { file_path: "n.txt", content: "a\nb\n" });
  assert.equal(write.kind, "add");
  assert.equal(write.diff, "a\nb\n");
  const update = diffFromArgs("edit", { file_path: "m.txt", old_string: "a\nb", new_string: "c" });
  assert.equal(update.diff, "--- a/m.txt\n+++ b/m.txt\n@@ -1,2 +1,1 @@\n-a\n-b\n+c\n");
  assert.equal(diffFromArgs("bash", { command: "ls" }), null);

  assert.equal(findModelOption(MODEL_OPTIONS, "GLM-5.2"), JSON.stringify(["unieai", "GLM-5.2"]));
  assert.equal(findModelOption(MODEL_OPTIONS, "nope"), null);

  const settings = renderSettings({
    baseUrl: "https://gw/v1",
    models: ["A", { id: "B", context_window: 64000, input_modalities: ["text", "image", "video"] }],
    defaultModel: "A",
  });
  assert.match(settings, /- id: "A"\n {10}reasoningEfforts:\n(?: {12}.*\n)+ {8}- id: "B"\n {10}contextWindow: 64000\n {10}input: \[text, image\]/);
  assert.match(settings, /defaultContextWindow: 128000/);
  assert.match(settings, /retryableCodes: \[[^\]]*STREAM_CLOSED/);
  assert.match(settings, /shell:\n {2}timeoutMs: 300000/);
  assert.match(settings, /baseURL: "https:\/\/gw\/v1"/);
  assert.match(settings, /- id: "B"/);
  assert.match(settings, /agent-default-model:\n {2}provider: unieai\n {2}model: "A"/);
  // A gateway model's reasoning ladder, so rabi offers its effort option at
  // all: every gateway model gets the levels the gateway validates, and `off` maps to
  // the wire word `none` instead of sending nothing (which would think).
  const ladder = renderSettings({
    baseUrl: "https://gw/v1",
    models: [
      "DeepSeek-V4.1-Flash-1017",
      { id: "Qwen3.6-35B-A3B" },
      { id: "declared", reasoning_levels: ["None", "low", "3"] },
    ],
    defaultModel: "DeepSeek-V4.1-Flash-1017",
  });
  assert.match(
    ladder,
    new RegExp(
      [
        '- id: "DeepSeek-V4\\.1-Flash-1017"',
        " {10}reasoningEfforts:",
        ' {12}off: "none"',
        ' {12}minimal: "minimal"',
        ' {12}low: "low"',
        ' {12}medium: "medium"',
        ' {12}high: "high"',
        ' {12}xhigh: "xhigh"',
        ' {12}max: "max"',
      ].join("\n"),
    ),
    "a DeepSeek V4 gateway model offers the ladder the gateway accepts",
  );
  assert.match(
    ladder.split('- id: "Qwen3.6-35B-A3B"')[1].split('- id: "declared"')[0],
    / {10}reasoningEfforts:\n {12}off: "none"\n {12}minimal: "minimal"[\s\S]* {12}max: "max"/,
    "every gateway model offers the same dial, so it does not vanish when the model changes",
  );
  assert.match(
    ladder.split('- id: "declared"')[1],
    / {10}reasoningEfforts:\n {12}off: "none"\n {12}low: "low"\n {12}"3": "3"/,
    "what the gateway declares wins, and an integer budget passes through",
  );
  const base = renderPatch({ defaultModel: "A" });
  assert.ok(base.startsWith('- id: acp\n  config:\n    provider: unieai\n    model: "A"\n'));
  assert.match(base, /- id: system-prompt\n {2}config:\n {4}includeHarnessIdentity: false/);
  assert.match(base, /personaPrefix: \|\n {6}You are UnieAI Code/);
  assert.doesNotMatch(base.replace(/\{\{(model|cwd)\}\}/g, ""), /\{\{/, "rabi interpolates strictly");
  assert.doesNotMatch(renderPatch({ defaultModel: "A", acp: false }), /- id: acp\n/);
  assert.doesNotMatch(renderPatch({ defaultModel: "A", persona: false }), /system-prompt/);
  const withExec = renderPatch({
    defaultModel: "A",
    plugins: selectPlugins({ UNIEAI_RABI_PLUGINS: "unieai-exec" }),
  });
  assert.match(withExec, /- id: tool-bash\n {2}disabled: true/);
  assert.match(withExec, / {4}- id: unieai-exec\n {6}name: "file:\/\/.*uac-plugins\/unieai-exec\.mjs"/);
  assert.match(withExec, /exec_command/, "the persona teaches the tools that are loaded");
  assert.doesNotMatch(base, /exec_command/);
  assert.match(
    renderPatch({ defaultModel: "A", controlSocket: "/s/c.sock", pluginUrl: "file:///p/unieai-control.mjs" }),
    /- insert:\n {4}- id: unieai-control\n {6}name: "file:\/\/\/p\/unieai-control.mjs"\n {6}config:\n {8}socket: "\/s\/c.sock"/,
  );

  assert.equal(pickDefaultModel({ explicit: "X", configured: "A", listed: ["B"] }), "X");
  assert.equal(pickDefaultModel({ configured: "GLM-5.2", listed: ["B", "C"] }), "B");
  assert.equal(pickDefaultModel({ configured: "C", listed: ["B", "C"] }), "C");
  assert.equal(pickDefaultModel({ configured: "C", listed: [] }), "C");
  assert.equal(pickDefaultModel({
    configured: "UNAI-DeepSeek-V4.1-Flash-1017",
    listed: ["Qwen", "UNAI-DeepSeek-V4.1-Flash"],
  }), "UNAI-DeepSeek-V4.1-Flash");
  assert.equal(replacementModel("UNAI-DeepSeek-V4.1-Flash-1017", ["Qwen"]), null);
  assert.equal(replacementModel("UNAI-DeepSeek-V4.1-Flash-1017", ["UNAI-DeepSeek-V4.1-Flash-1017", "UNAI-DeepSeek-V4.1-Flash"]), "UNAI-DeepSeek-V4.1-Flash-1017");

  assert.equal(permissionMode("readOnly"), "read-only");
  assert.equal(permissionMode(undefined), "workspace-write");
});

test("a renamed gateway model is selected even when ACP initially advertises the retired model", async () => {
  const stable = "UNAI-DeepSeek-V4.1-Flash";
  const retired = `${stable}-1017`;
  const option = (id) => JSON.stringify(["unieai", id]);
  const options = (id) => [{ id: "model", type: "select", currentValue: option(id), options: [{ value: option(id), name: id }] }];
  let selected = retired;
  const { client } = fakeAgent(async ({ method, params }) => {
    if (method === "session/new") return { sessionId: "s1", configOptions: options(retired) };
    if (method === "session/set_config_option") {
      assert.equal(params.value, option(stable));
      selected = stable;
      return { configOptions: options(stable) };
    }
    if (method === "session/prompt") {
      assert.equal(selected, stable);
      return { stopReason: "end_turn" };
    }
    return {};
  });
  const engine = createRabiEngine({ host: createRabiHost({ connect: async () => client }), workspace: "/w", model: stable });
  await engine.send("hi");
  assert.equal(selected, stable);
});

test("a failed model selection after resume never starts a new conversation", async () => {
  let selected = "GLM-5.2";
  let attempts = 0;
  const selectedOptions = () => MODEL_OPTIONS.map((entry) => ({
    ...entry, currentValue: JSON.stringify(["unieai", selected]),
  }));
  const { client, calls } = fakeAgent(async ({ method, params }) => {
    if (method === "session/resume") return { sessionId: "previous", configOptions: selectedOptions() };
    if (method === "session/set_config_option") {
      if (++attempts === 1) throw new Error("model registration not ready");
      selected = JSON.parse(params.value)[1];
      return { configOptions: selectedOptions() };
    }
    if (method === "session/prompt") {
      assert.equal(params.sessionId, "previous");
      assert.equal(selected, "MiniMax-M2");
      return { stopReason: "end_turn" };
    }
    throw new Error(`unexpected ${method}`);
  });
  const engine = createRabiEngine({ host: createRabiHost({ connect: async () => client }), workspace: "/w", model: "MiniMax-M2", resumeState: { sessionId: "previous" } });
  await assert.rejects(engine.send("first"));
  await engine.send("retry");
  assert.equal(engine.sessionId, "previous");
  assert.equal(calls.filter(({ method }) => method === "session/new").length, 0);
  assert.equal(attempts, 2);
});

test("session/new is retried while rabi is still registering providers", async () => {
  let attempts = 0;
  const acp = {
    async request(method) {
      assert.equal(method, "session/new");
      attempts += 1;
      if (attempts < 3) {
        throw Object.assign(new Error("Internal error"), { data: { details: 'no adapter registered for provider "unieai"' } });
      }
      return { sessionId: "late" };
    },
  };
  const created = await newSessionWhenRoutesReady(acp, {}, { intervalMs: 1 });
  assert.equal(created.sessionId, "late");
  assert.equal(attempts, 3);

  const broken = { request: async () => { throw new Error("disk full"); } };
  await assert.rejects(newSessionWhenRoutesReady(broken, {}, { intervalMs: 1 }), /disk full/);
});

test("the gateway key goes to rabi's credential store, quoted", () => {
  assert.equal(renderCredentials({ apiKey: "sk-1:2" }), 'version: 1\n\nrefs:\n  UNIEAI_GATEWAY_API_KEY: "sk-1:2"\n  UNIEAI_LOCAL_API_KEY: "local"\n');
});

/** A host whose ACP side is the fake agent and whose control side is scripted. */
function scriptedHost(client, control) {
  const host = createRabiHost({ connect: async () => client, connectControl: async () => ({ request: control, close() {} }) });
  return host;
}

test("fork, revert and history go through the control channel; revert reopens the trimmed copy", async () => {
  const controlCalls = [];
  const acpCalls = [];
  const { client } = fakeAgent(async ({ method, params }) => {
    acpCalls.push([method, params.sessionId]);
    if (method === "session/new") return { sessionId: "s1", configOptions: [] };
    if (method === "session/prompt") return { stopReason: "end_turn" };
    return {};
  });
  const control = async (method, params) => {
    // Token usage is read after every turn; it is not what this test is about.
    if (method !== "usage") controlCalls.push([method, params]);
    if (method === "fork") return { sessionId: `child-of-${params.sessionId}`, keptTurns: params.keepTurns ?? 2 };
    if (method === "history") return { turns: [{ startedAt: 1, completedAt: 2, endSeq: 5, reason: "completed", items: [{ type: "user", text: "hi" }] }] };
    return {};
  };
  const host = scriptedHost(client, control);
  const states = [];
  const engine = createRabiEngine({ host, workspace: "/w", onState: (s) => states.push(s) });

  assert.deepEqual(await engine.history(), [], "no session yet, no history");
  assert.deepEqual(await engine.fork({ keepTurns: 1 }), { state: null, keptTurns: 0 });
  await engine.send("hi");
  assert.deepEqual(states, [{ sessionId: "s1" }]);

  assert.deepEqual(await engine.fork({ keepTurns: 1 }), { state: { sessionId: "child-of-s1" }, keptTurns: 1 });
  const history = await engine.history();
  assert.equal(history[0].status, "completed");
  assert.equal(history[0].items[0].type, "userMessage");

  await engine.revert({ keepTurns: 0 });
  assert.deepEqual(states.at(-1), { sessionId: "child-of-s1" });
  assert.ok(acpCalls.some(([m, id]) => m === "session/close" && id === "s1"), "the old session is closed first");
  assert.deepEqual(controlCalls.map(([m]) => m), ["fork", "history", "fork"]);
  await engine.send("after revert");
  assert.deepEqual(acpCalls.filter(([m]) => m === "session/resume"), [["session/resume", "child-of-s1"]]);
});

test("revert with restoreFiles puts the files back first, and a failed file stops the revert", async () => {
  const controlCalls = [];
  const { client } = fakeAgent(async ({ method }) => {
    if (method === "session/new") return { sessionId: "s1", configOptions: [] };
    if (method === "session/prompt") return { stopReason: "end_turn" };
    return {};
  });
  let failed = [{ path: "busy.txt", error: "EACCES" }];
  const control = async (method, params) => {
    if (method !== "usage") controlCalls.push([method, params]);
    if (method === "rewindPreview") return { available: true, files: [{ path: "a.txt", change: "modify" }] };
    if (method === "rewindRestore") return { files: [{ path: "a.txt", change: "modify" }], failed, undo: "refs/unieai-rewind/undo-1" };
    if (method === "fork") return { sessionId: `child-of-${params.sessionId}`, keptTurns: params.keepTurns };
    return {};
  };
  const engine = createRabiEngine({ host: scriptedHost(client, control), workspace: "/w", onState: () => {} });
  assert.deepEqual(await engine.revertPreview({ keepTurns: 0 }), { available: false, files: [] }, "no session yet");
  await engine.send("hi");
  assert.deepEqual(await engine.revertPreview({ keepTurns: 0 }), { available: true, files: [{ path: "a.txt", change: "modify" }] });

  await assert.rejects(() => engine.revert({ keepTurns: 0, restoreFiles: true }), (error) => error.code === "REWIND_FILES_FAILED" && /busy\.txt/.test(error.message));
  assert.ok(!controlCalls.some(([m]) => m === "fork"), "nothing is rewound when a file could not be restored");

  failed = [];
  const { restored } = await engine.revert({ keepTurns: 0, restoreFiles: true });
  assert.equal(restored.files.length, 1);
  assert.deepEqual(controlCalls.map(([m]) => m), ["rewindPreview", "rewindRestore", "rewindRestore", "fork"]);
  assert.deepEqual(controlCalls[1][1], { sessionId: "s1", keepTurns: 0, everyTurn: true });

  await engine.revert({ keepTurns: 0 });
  assert.equal(controlCalls.at(-1)[0], "fork", "conversation only: no restore");
});

test("a stored conversation is resumed, not recreated", async () => {
  const calls = [];
  const { client } = fakeAgent(async ({ method, params }) => {
    calls.push([method, params.sessionId]);
    if (method === "session/prompt") return { stopReason: "end_turn" };
    return {};
  });
  const host = createRabiHost({ connect: async () => client });
  const states = [];
  const engine = createRabiEngine({ host, workspace: "/w", resumeState: { sessionId: "old" }, onState: (s) => states.push(s) });
  await engine.send("again");
  assert.deepEqual(calls.map(([m]) => m), ["session/resume", "session/prompt"]);
  assert.equal(calls[1][1], "old");
  assert.deepEqual(states, [], "the conversation did not change identity");
});

test("steer only reaches rabi while a turn is running", async () => {
  const steers = [];
  let finish;
  const { client } = fakeAgent(async ({ method }) => {
    if (method === "session/new") return { sessionId: "s9", configOptions: [] };
    if (method === "session/prompt") return new Promise((resolve) => { finish = () => resolve({ stopReason: "end_turn" }); });
    return {};
  });
  const host = scriptedHost(client, async (method, params) => {
    if (method !== "usage") steers.push([method, params]);
    return { delivered: true };
  });
  const engine = createRabiEngine({ host, workspace: "/w" });
  assert.equal(await engine.steer("too early"), false);
  const turn = engine.send("work");
  while (!finish) await new Promise((r) => setTimeout(r, 5));
  assert.equal(await engine.steer("now"), true);
  finish();
  await turn;
  assert.deepEqual(steers, [
    ["steer", { sessionId: "s9", text: "now", content: [{ type: "text", text: "now" }], clientId: null }],
  ]);
});

test("history turns become protocol items with tool cards", () => {
  const turn = historyTurn({
    startedAt: 10,
    completedAt: 20,
    endSeq: 9,
    reason: "aborted",
    items: [
      { type: "user", text: "fix" },
      { type: "reasoning", text: "thinking" },
      { type: "tool", name: "bash", arguments: '{"command":"ls"}', status: "completed", output: "a" },
      { type: "tool", name: "write", arguments: '{"file_path":"n.txt","content":"x\\n"}', status: "completed", output: "" },
      { type: "tool", name: "bash", arguments: "not json", status: "failed", output: "boom" },
      { type: "assistant", text: "done" },
    ],
  });
  assert.equal(turn.status, "interrupted");
  assert.deepEqual(turn.items.map((i) => i.type), ["userMessage", "reasoning", "commandExecution", "fileChange", "commandExecution", "agentMessage"]);
  assert.equal(turn.items[2].command, "bash -lc ls");
  assert.equal(turn.items[2].aggregatedOutput, "a");
  assert.deepEqual(turn.items[3].changes[0].kind, { type: "add" });
  assert.equal(turn.items[4].status, "failed");
  assert.equal(historyTurn({ endSeq: null, items: [] }).status, "inProgress");
});

test("uac loads the vendored uac-plugins cli profile; UNIEAI_RABI_PLUGINS narrows it", () => {
  const ids = selectPlugins({}).map((p) => p.id);
  for (const id of ["unieai-exec", "unieai-toolcall-repair", "unieai-loop-guard", "unieai-loop-completion"]) assert.ok(ids.includes(id), id);
  assert.deepEqual(selectPlugins({ UNIEAI_RABI_PLUGINS: "off" }), []);
  assert.deepEqual(selectPlugins({ UNIEAI_RABI_PLUGINS: "unieai-missing" }), []);
  assert.deepEqual(selectPlugins({ UNIEAI_RABI_PLUGINS: "unieai-loop-guard" }).map((p) => p.id), ["unieai-loop-guard"]);
  // Budgets stay env-driven and the doom guard off in the CLI.
  const patch = renderPatch({ defaultModel: "A", plugins: selectPlugins({ UNIEAI_RABI_PLUGINS: "unieai-loop-guard" }) });
  assert.match(patch, / {4}- id: unieai-loop-guard\n {6}name: "file:[^"]+"\n {6}config:\n {8}doom: false/);
  assert.doesNotMatch(patch, /repeat-tool-reminder/);
});

test("auto mode's reviewer is the session's model unless a smaller one is configured", () => {
  const plugins = selectPlugins({ UNIEAI_RABI_PLUGINS: "unieai-auto-approval" });
  assert.match(renderPatch({ defaultModel: "A", plugins }), / {4}- id: unieai-auto-approval\n {6}name: "file:[^"]+unieai-auto-approval\.mjs"\n(?! {6}config)/);
  assert.match(renderPatch({ defaultModel: "A", plugins, autoApprovalModel: "S" }), / {4}- id: unieai-auto-approval\n {6}name: "file:[^"]+"\n {6}config:\n {8}model: "S"/);
  assert.ok(selectPlugins({}).some((plugin) => plugin.id === "unieai-auto-approval"), "installed by default (inert until chosen)");
});

test("a text-only default model gets a vision model of its own family", async () => {
  const { pickVisionModel } = await import("./config.mjs");
  const catalog = [
    { id: "DeepSeek-V4-Flash-0731", input_modalities: ["text"] },
    { id: "Qwen3.6-35B-A3B", input_modalities: ["text", "image"] },
    { id: "DeepSeek-V4-Flash-Vision-Exp", input_modalities: ["text", "image"] },
  ];
  assert.equal(pickVisionModel(catalog, "DeepSeek-V4-Flash-0731"), "DeepSeek-V4-Flash-Vision-Exp");
  assert.equal(pickVisionModel(catalog, "Qwen3.6-35B-A3B"), null, "it can see images itself");
  assert.equal(pickVisionModel([{ id: "t", input_modalities: ["text"] }], "t"), null);
  const patch = renderPatch({ defaultModel: "A", gatewayBaseUrl: "https://gw/v1", visionModel: "V", plugins: selectPlugins({ UNIEAI_RABI_PLUGINS: "unieai-vision-fallback" }) });
  assert.match(patch, / {4}- id: unieai-vision-fallback\n {6}name: "file:[^"]+"\n {6}config:\n {8}gatewayBaseUrl: "https:\/\/gw\/v1"\n {8}visionModel: "V"/);
});

test("AGENTS.md, skills and agent definitions come from the UnieAI home", () => {
  const patch = renderPatch({ defaultModel: "A", home: "/h/.unieai", plugins: selectPlugins({ UNIEAI_RABI_PLUGINS: "unieai-skills,unieai-agents" }) });
  assert.match(patch, /- id: agent-instructions\n {2}config:\n {4}maxBytes: 65536\n {4}rabiHome: "\/h\/\.unieai"/);
  assert.match(patch, /- id: skill-filesystem\n {2}disabled: true/);
  assert.match(patch, / {4}- id: unieai-skills\n {6}name: "file:[^"]+"\n {6}config:\n {8}home: "\/h\/\.unieai"/);
  assert.match(patch, / {4}- id: unieai-agents\n {6}name: "file:[^"]+"\n {6}config:\n {8}home: "\/h\/\.unieai"/);
});

test("delegation is one level deep, and the persona says when to delegate", () => {
  const patch = renderPatch({ defaultModel: "A", home: "/h/.unieai" });
  // A child read the same "delegate independent pieces" rule; it must not fan out again.
  assert.match(patch, /\n- id: subagent\n {2}config:\n {4}maxDepth: 1\n {4}maxActiveSubagents: 8\n/);
  const persona = patch.slice(patch.indexOf("personaPrefix: |"));
  assert.ok(persona.indexOf("      # Delegation\n") > persona.indexOf("      # Planning\n"));
  assert.ok(persona.includes("start one subagent per piece, all in one message"));
});

test("apply_patch calls render as a diff of the first file they change", async () => {
  const { diffFromApplyPatch } = await import("./engine.mjs");
  const update = diffFromApplyPatch("*** Begin Patch\n*** Update File: src/a.py\n@@ def f():\n-    return 1\n+    return 2\n*** Add File: b.txt\n+x\n*** End Patch");
  assert.equal(update.path, "src/a.py");
  assert.equal(update.kind, "update");
  assert.equal(update.diff, "--- a/src/a.py\n+++ b/src/a.py\n@@ -1,1 +1,1 @@\n-    return 1\n+    return 2\n");
  const add = diffFromApplyPatch("*** Begin Patch\n*** Add File: n.txt\n+hello\n+world\n*** End Patch");
  assert.deepEqual(add, { path: "n.txt", kind: "add", diff: "hello\nworld\n" });
  assert.equal(diffFromApplyPatch("nonsense"), null);
});

test("a dying agent's own error is what gets reported", async () => {
  const { agentFailureReason } = await import("./acp-client.mjs");
  assert.equal(
    agentFailureReason([
      "file:///x/profile-boot.js:1",
      "import { watchUserPatches } from '@unieai/rabi-app-boot';",
      "        ^",
      "SyntaxError: The requested module '@unieai/rabi-app-boot' does not provide an export named 'watchUserPatches'",
      "    at ModuleJob._instantiate (node:internal/modules/esm/module_job:226:21)",
      "Node.js v22.23.2",
    ]),
    "SyntaxError: The requested module '@unieai/rabi-app-boot' does not provide an export named 'watchUserPatches'",
  );
  assert.equal(agentFailureReason(["", "just stopped"]), "just stopped");
  assert.equal(agentFailureReason([]), null);
});

test("an agent that dies without a word is reported by its exit status", async () => {
  // macOS SIGKILLs a process whose native addon it refuses to load; nothing reaches
  // stderr, so "closed the connection" alone said nothing about why.
  const { spawnAcpAgent } = await import("./acp-client.mjs");
  for (const [script, expected] of [
    ["process.kill(process.pid, 'SIGKILL')", /killed by SIGKILL/],
    ["process.exit(3)", /exit code 3/],
  ]) {
    await assert.rejects(spawnAcpAgent({ command: process.execPath, args: ["-e", script] }), expected);
  }
});

test("terminal cards show the command's output and exit code, not the model-facing header", async () => {
  const { terminalView } = await import("./engine.mjs");
  const text = "Chunk ID: 926d2c\nWall time: 0.2580 seconds\nProcess exited with code 1\nOriginal token count: 40\nOutput:\nTraceback...\nAssertionError\n";
  assert.deepEqual(terminalView("exec_command", text), { output: "Traceback...\nAssertionError\n", exitCode: 1, running: false });
  const running = "Chunk ID: a\nWall time: 30.0 seconds\nProcess running with session ID 1000\nOriginal token count: 3\nOutput:\nbuilding\n";
  assert.deepEqual(terminalView("write_stdin", running), { output: "building\n", exitCode: null, running: true });
  assert.equal(terminalView("read", text), null, "other tools are left alone");
  assert.equal(terminalView("exec_command", "no header"), null);
});

test("rabi modes: each is a patch on the flat standard composition", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const plugins = selectPlugins({});
  const standard = renderPatch({ defaultModel: "A", plugins });
  assert.equal(renderPatch({ defaultModel: "A", plugins, mode: "standard" }), standard);
  assert.match(standard, /- id: worktree\n {6}name: '@unieai\/rabi-experimental-worktree'\n {4}- id: tool-worktree\n/, "create_worktree is on");

  const ptc = renderPatch({ defaultModel: "A", plugins, mode: "ptc" });
  // rabi 0.2.2: PTC is the deployment executor, not a `tools` mode.
  assert.match(ptc, /- id: tool-executor-native\n {2}disabled: true\n- id: tool-executor-ptc\n {2}disabled: false\n/);
  assert.doesNotMatch(ptc, /mode: ptc/);
  assert.match(ptc, /- id: tool-workflow\n {2}disabled: true/);

  const cordis = renderPatch({ defaultModel: "A", plugins, mode: "cordis" });
  assert.match(cordis, /- id: cordis-host-runner[\s\S]*- id: tool-cordis/, "tool-cordis waits on the host runner");

  const minimal = renderPatch({ defaultModel: "A", plugins, mode: "minimal" });
  for (const id of ["tool-bash", "tool-fs", "tool-subagent", "tool-agent-team", "plan-mode"]) assert.match(minimal, new RegExp(`- id: ${id}\\n {2}disabled: true`));
  assert.doesNotMatch(minimal, /tool-subagent-list-agents/, "a row rabi 0.2.2 no longer has");
  assert.match(minimal, /- id: persistent-bash/);
  assert.doesNotMatch(minimal, /tool-worktree/, "minimal keeps only its shell");
  assert.doesNotMatch(minimal, /unieai-exec|unieai-apply-patch|unieai-web-search/, "no tool plugins in minimal");
  assert.match(minimal, /unieai-loop-guard/, "the loop plugins stay");
  assert.match(minimal, /Your one tool/);
  assert.doesNotMatch(minimal, /todo_write/);

  assert.equal(parseUacMode(" PTC\n"), "ptc");
  assert.equal(parseUacMode("creator"), "cordis");
  assert.equal(parseUacMode("fast"), null);
  const home = mkdtempSync(join(tmpdir(), "uac-mode-"));
  assert.equal(configuredUacMode({ env: {}, home }), "standard");
  mkdirSync(join(home, "uac"));
  writeFileSync(join(home, "uac", "mode"), "minimal\n");
  assert.equal(configuredUacMode({ env: {}, home }), "minimal");
  assert.equal(configuredUacMode({ env: { UNIEAI_UAC_MODE: "ptc" }, home }), "ptc", "the environment wins");
});

test("images: inline for a vision model, a path and describe_image for a text-only one", async () => {
  const { promptContent } = await import("./engine.mjs");
  const { mkdtempSync, writeFileSync, readFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "uac-img-"));
  const png = join(dir, "shot.png");
  writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const dataUrl = "data:image/jpeg;base64,/9j/AA==";

  const vision = await promptContent("what is this?", [{ path: png }, { url: dataUrl }], { imageInput: true });
  assert.deepEqual(vision, [
    { type: "text", text: "what is this?" },
    { type: "image", mimeType: "image/png", data: "iVBORw==" },
    { type: "image", mimeType: "image/jpeg", data: "/9j/AA==" },
  ]);

  const textOnly = await promptContent("what is this?", [{ path: png }, { url: dataUrl }], { imageInput: false, tmp: dir });
  assert.equal(textOnly.length, 1);
  assert.match(textOnly[0].text, new RegExp(`Image #1 is the file ${png.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\. You cannot see images directly; look at it with describe_image`));
  const written = textOnly[0].text.match(/Image #2 is the file (\S+\.jpg)\./)[1];
  assert.deepEqual(readFileSync(written), Buffer.from("/9j/AA==", "base64"), "an inline image is saved for describe_image");

  const missing = await promptContent("x", [{ path: join(dir, "nope.png") }], { imageInput: true });
  assert.match(missing[0].text, /could not be read/);
});

test("local providers: settings declare them with a placeholder key, and their model is the one selected", async () => {
  const { renderSettings, localProviderBaseUrl, fetchLocalModels } = await import("./config.mjs");
  const yaml = renderSettings({ baseUrl: "https://gw/v1", models: [{ id: "A" }], defaultModel: "A", localProviders: [{ id: "ollama", baseUrl: "http://localhost:11434/v1", models: ["qwen3:8b"] }] });
  assert.match(yaml, /\n {4}ollama:\n {6}displayName: "Ollama \(local\)"\n {6}apiKeyEnv: UNIEAI_LOCAL_API_KEY\n {6}api: openai-completions\n {6}baseURL: "http:\/\/localhost:11434\/v1"/);
  assert.match(yaml.split("    ollama:")[1], /apiKeyEnv: UNIEAI_LOCAL_API_KEY/, "a placeholder key: rabi refuses a keyless provider");
  assert.equal(localProviderBaseUrl("lmstudio", {}), "http://localhost:1234/v1");
  assert.equal(localProviderBaseUrl("ollama", { CODEX_OSS_PORT: "9999" }), "http://localhost:9999/v1");
  assert.equal(localProviderBaseUrl("ollama", { CODEX_OSS_BASE_URL: "http://box:1/v1/" }), "http://box:1/v1");
  const models = await fetchLocalModels("http://x/v1", { fetchImpl: async () => ({ ok: true, json: async () => ({ data: [{ id: "qwen3:8b" }, { id: "llama3" }] }) }) });
  assert.deepEqual(models, ["qwen3:8b", "llama3"]);
  const value = (provider, id) => JSON.stringify([provider, id]);
  const options = [{ id: "model", options: [{ value: value("unieai", "qwen3:8b") }, { value: value("ollama", "qwen3:8b") }] }];
  assert.equal(findModelOption(options, "qwen3:8b", "ollama"), value("ollama", "qwen3:8b"));
  assert.equal(findModelOption(options, "qwen3:8b"), value("unieai", "qwen3:8b"));
  const gatewayOnly = [{ id: "model", options: [{ value: value("unieai", "qwen3:8b") }] }];
  assert.equal(findModelOption(gatewayOnly, "qwen3:8b", "ollama"), null, "a local thread never falls back to the gateway's same-named model");
});

test("todo_write becomes the client's plan checklist", async () => {
  const { planFromTodos } = await import("./engine.mjs");
  assert.deepEqual(planFromTodos({ todos: [{ content: "Read calc.py", status: "completed" }, { content: "Add mul", status: "in_progress" }, { content: "Run tests", status: "pending" }] }), [
    { step: "Read calc.py", status: "completed" },
    { step: "Add mul", status: "inProgress" },
    { step: "Run tests", status: "pending" },
  ]);
  assert.deepEqual(planFromTodos('{"todos":[{"content":"x","status":"done"}]}'), [{ step: "x", status: "completed" }]);
  assert.equal(planFromTodos({ other: 1 }), null);
});

test("a command in history shows its output and exit code, not the tool's text", () => {
  const tool = (output) => ({ type: "tool", name: "exec_command", arguments: '{"cmd":"wc -l calc.py"}', status: "completed", output });
  const turn = historyTurn({
    endSeq: 3,
    items: [
      tool("Chunk ID: 37894d\nWall time: 0.2710 seconds\nProcess exited with code 0\nOriginal token count: 4\nOutput:\n10 calc.py\n"),
      tool("Chunk ID: 1\nWall time: 0.1 seconds\nProcess exited with code 2\nOutput:\nno such file\n"),
    ],
  });
  assert.deepEqual(
    turn.items.map((item) => [item.status, item.exitCode, item.aggregatedOutput]),
    [
      ["completed", 0, "10 calc.py\n"],
      ["failed", 2, "no such file\n"],
    ],
  );
});

test("a session opens with its MCP servers, leaving out one that cannot start", async () => {
  const studio = { type: "http", name: "unieai_studio", url: "https://gw/mcp", headers: [] };
  const docs = { name: "docs", command: "/usr/bin/node", args: [], env: [] };
  const { client, calls } = fakeAgent(async ({ method, params }) => {
    if (method === "session/new") {
      if (params.mcpServers.some((server) => server.name === "unieai_studio")) {
        throw new Error("mcp-client(unieai_studio): initial connection or tool synchronization failed");
      }
      return { sessionId: "s1", configOptions: MODEL_OPTIONS };
    }
    if (method === "session/prompt") return { stopReason: "end_turn" };
    return { configOptions: MODEL_OPTIONS };
  });
  const logs = [];
  const engine = createRabiEngine({
    host: createRabiHost({ connect: async () => client }),
    workspace: "/w",
    model: "GLM-5.2",
    mcpServers: async () => [studio, docs],
    onLog: (line) => logs.push(line),
  });
  await engine.send("hi");
  assert.deepEqual(
    calls.filter((call) => call.method === "session/new").map((call) => call.params.mcpServers.map((server) => server.name)),
    [["unieai_studio", "docs"], ["docs"]],
  );
  assert.match(logs.join("\n"), /MCP server unieai_studio is unavailable/);
});

test("a result whose start never arrived is named from rabi's log, not shown as \"tool\"", async () => {
  const { client } = fakeAgent(async ({ method, params }, agent) => {
    if (method === "session/new") return { sessionId: "s1", configOptions: MODEL_OPTIONS };
    if (method === "session/prompt") {
      update(agent, params.sessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId: "lost",
        status: "completed",
        content: [{ type: "content", content: { type: "text", text: "Chunk ID: 1\nWall time: 0.1 seconds\nProcess exited with code 0\nOutput:\nhello\n" } }],
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      return { stopReason: "end_turn" };
    }
    return { configOptions: MODEL_OPTIONS };
  });
  const control = async (method, params) => {
    if (method === "toolCall") {
      assert.deepEqual(params, { sessionId: "s1", callId: "lost" });
      return { name: "exec_command", arguments: '{"cmd":"echo hello"}' };
    }
    return {};
  };
  const events = [];
  const engine = createRabiEngine({ host: scriptedHost(client, control), workspace: "/w", model: "GLM-5.2", onToolEvent: (event) => events.push(event) });
  await engine.send("go");
  assert.deepEqual(
    events.map((event) => [event.type, event.tool_name, event.args?.cmd ?? null, event.output_preview ?? null]),
    [
      ["tool_use_started", "bash", "bash -lc 'echo hello'", null],
      ["tool_use_completed", "bash", null, "hello\n"],
    ],
  );
});

test("the context meter is rabi's own measure of the context, from usage_update", async () => {
  const { client } = fakeAgent(async ({ method, params }, agent) => {
    if (method === "session/new") return { sessionId: "s1", configOptions: MODEL_OPTIONS };
    if (method === "session/prompt") {
      update(agent, params.sessionId, { sessionUpdate: "usage_update", used: 41000, size: 131072 });
      await new Promise((resolve) => setTimeout(resolve, 20));
      return { stopReason: "end_turn" };
    }
    return { configOptions: MODEL_OPTIONS };
  });
  const last = { totalTokens: 14000, inputTokens: 13800, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 200, reasoningOutputTokens: 0 };
  const control = async (method) => (method === "usage" ? { total: last, last, modelContextWindow: null } : {});
  const reported = [];
  const engine = createRabiEngine({ host: scriptedHost(client, control), workspace: "/w", model: "GLM-5.2", onUsage: (usage) => reported.push(usage) });
  await engine.send("go");
  assert.deepEqual(reported.at(-1), { total: last, last: { ...last, totalTokens: 41000 }, modelContextWindow: 131072 });
});

test("a steered message carries its image the way a prompt does: for a model that cannot see, its path", async () => {
  const { writeFile, mkdtemp } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "steer-image-"));
  const png = join(dir, "shot.png");
  await writeFile(png, Buffer.from("89504e470d0a1a0a", "hex"));
  let release = null;
  const { client } = fakeAgent(async ({ method }) => {
    if (method === "session/new") return { sessionId: "s1", configOptions: MODEL_OPTIONS, agentCapabilities: { promptCapabilities: { image: true } } };
    if (method === "session/prompt") return new Promise((resolve) => (release = () => resolve({ stopReason: "end_turn" })));
    return { configOptions: MODEL_OPTIONS };
  });
  const steers = [];
  const control = async (method, params) => {
    if (method === "steer") steers.push(params);
    return { delivered: true };
  };
  const engine = createRabiEngine({ host: scriptedHost(client, control), workspace: "/w", model: "GLM-5.2" });
  const turn = engine.send("look at this");
  while (!release) await new Promise((resolve) => setTimeout(resolve, 5));
  await engine.steer("what is this?", { images: [{ path: png }] });
  release();
  await turn;
  assert.equal(steers[0].text, "what is this?", "the client's text is what the delivered message is matched by");
  assert.deepEqual(steers[0].content, [
    { type: "text", text: `what is this?\n\n[Image #1 is the file ${png}. You cannot see images directly; look at it with describe_image.]` },
  ]);
});

test("rabi's \"Internal error\" carries the detail that says what went wrong", async () => {
  const { AcpError } = await import("./acp-client.mjs");
  const failed = new AcpError("Internal error", {
    code: -32603,
    data: { details: 'no adapter registered for provider "unieai"' },
  });
  assert.equal(failed.message, 'Internal error: no adapter registered for provider "unieai"');
  assert.equal(new AcpError("boom", { data: {} }).message, "boom");
});

test("/loop goes to unieai-schedule: a reply answers without the model, a prompt replaces the text", async () => {
  const prompts = [];
  const { client } = fakeAgent(async ({ method, params }) => {
    if (method === "session/new") return { sessionId: "s7", configOptions: [] };
    if (method === "session/prompt") {
      prompts.push(params.prompt.map((block) => block.text).join(""));
      return { stopReason: "end_turn" };
    }
    return {};
  });
  const loops = [];
  const host = scriptedHost(client, async (method, params) => {
    if (method !== "loopCommand") return {};
    loops.push(params);
    return params.text === "/loop" ? { handled: true, reply: "Nothing is scheduled in this session." } : { handled: true, prompt: "<loop>\ncheck CI" };
  });
  const texts = [];
  const engine = createRabiEngine({ host, workspace: "/w", onText: (text) => texts.push(text) });
  await engine.send("/loop");
  assert.deepEqual(prompts, [], "the list never reaches the model");
  assert.deepEqual(texts, ["Nothing is scheduled in this session."]);
  await engine.send("/loop 5m check CI");
  assert.deepEqual(prompts, ["<loop>\ncheck CI"]);
  assert.deepEqual(loops, [
    { sessionId: "s7", text: "/loop" },
    { sessionId: "s7", text: "/loop 5m check CI" },
  ]);
  await engine.send("/looping is a word");
  assert.equal(prompts.at(-1), "/looping is a word", "only the command itself is intercepted");
});

test("send names the rabi turn it opened; a /loop answered without the model opens none", async () => {
  const notes = {};
  const { client } = fakeAgent(async ({ method, params }) => {
    if (method === "session/new") return { sessionId: "s9", configOptions: [] };
    if (method === "session/prompt") {
      notes.turnBoundary({ sessionId: params.sessionId, phase: "start", turn: 4 });
      notes.turnBoundary({ sessionId: params.sessionId, phase: "end", turn: 4, reason: "completed" });
      return { stopReason: "end_turn" };
    }
    return {};
  });
  const controlCalls = [];
  const host = createRabiHost({
    connect: async () => client,
    connectControl: async () => ({
      request: async (method, params) => {
        controlCalls.push([method, params]);
        if (method === "loopCommand") return params.text === "/loop" ? { handled: true, reply: "Nothing is scheduled." } : { handled: true, prompt: "<loop>\ncheck" };
        if (method === "history") return { turns: [{ rabiTurn: 4, opener: "user", endSeq: 3, reason: "completed", items: [{ type: "user", text: "hi" }] }] };
        return {};
      },
      close() {},
      onNotification: (method, handler) => (notes[method] = handler),
      onRequest() {},
    }),
  });
  const engine = createRabiEngine({ host, workspace: "/w" });
  assert.equal(engine.turnAnchors, true);
  const seen = [];
  const listed = await engine.send("/loop", { onTurn: (turn) => seen.push(turn) });
  assert.equal(listed.reply, "Nothing is scheduled.");
  assert.deepEqual(seen, [], "no rabi turn");
  await engine.send("hi", { onTurn: (turn) => seen.push(turn) });
  await engine.send("/loop 5m check", { onTurn: (turn) => seen.push(turn) });
  assert.deepEqual(seen, [{ turn: 4, rewritten: false }, { turn: 4, rewritten: true }]);
  const history = await engine.history();
  assert.equal(history[0].anchor, 4);
  assert.equal(history[0].opener, "user");
  assert.deepEqual(controlCalls.find(([m]) => m === "history")[1], { sessionId: "s9", everyTurn: true });
});

test("a turn rabi starts on its own carries its rabi turn number", async () => {
  const { client } = fakeAgent(async ({ method }) => (method === "session/new" ? { sessionId: "s10", configOptions: [] } : { stopReason: "end_turn" }));
  const notes = {};
  const host = createRabiHost({
    connect: async () => client,
    connectControl: async () => ({ request: async () => ({}), close() {}, onNotification: (method, handler) => (notes[method] = handler), onRequest() {} }),
  });
  const turns = [];
  const engine = createRabiEngine({ host, workspace: "/w", onEngineTurn: (event) => turns.push(event) });
  await engine.send("hi");
  await engine.compact();
  notes.turnBoundary({ sessionId: "s10", phase: "start", turn: 7 });
  assert.deepEqual(turns, [{ phase: "start", turn: 7 }]);
});

test("a scheduled turn's prompt is handed on from the control channel", async () => {
  let channel;
  const { client } = fakeAgent(async ({ method }) => (method === "session/new" ? { sessionId: "s8", configOptions: [] } : { stopReason: "end_turn" }));
  const notes = {};
  const host = createRabiHost({
    connect: async () => client,
    connectControl: async () =>
      (channel = { request: async () => ({}), close() {}, onNotification: (method, handler) => (notes[method] = handler), onRequest() {} }),
  });
  const shown = [];
  const engine = createRabiEngine({ host, workspace: "/w", onScheduledPrompt: (text) => shown.push(text) });
  await engine.send("hi");
  await engine.compact();
  assert.ok(channel);
  notes.scheduledPrompt({ sessionId: "s8", text: "[scheduled] check CI" });
  notes.scheduledPrompt({ sessionId: "other", text: "not ours" });
  assert.deepEqual(shown, ["[scheduled] check CI"]);
});

test("a turn rabi starts on its own ends only after its last streamed text", async () => {
  const { client, agent } = fakeAgent(async ({ method }) => (method === "session/new" ? { sessionId: "s5", configOptions: [] } : { stopReason: "end_turn" }));
  const notes = {};
  const host = createRabiHost({
    connect: async () => client,
    connectControl: async () => ({ request: async () => ({}), close() {}, onNotification: (method, handler) => (notes[method] = handler), onRequest() {} }),
  });
  const log = [];
  const engine = createRabiEngine({
    host,
    workspace: "/w",
    onText: (text) => log.push(`text:${text}`),
    onEngineTurn: ({ phase }) => log.push(phase),
  });
  await engine.send("hi");
  await engine.compact();
  log.length = 0;
  notes.turnBoundary({ sessionId: "s5", phase: "start" });
  // The end note overtakes the answer, which comes over ACP.
  notes.turnBoundary({ sessionId: "s5", phase: "end", reason: "completed" });
  update(agent, "s5", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "WOKE" } });
  await new Promise((r) => setTimeout(r, 700));
  assert.deepEqual(log, ["start", "text:WOKE", "end"]);
});

test("rabi starts through the launcher, so a Node without import.meta.main still runs it", async () => {
  // rabi's bin.js runs only `if (import.meta.main)`; Node 23 never sets it and rabi
  // exited silently with status 0 (a Mac on Node 23.11 could not start uac at all).
  const { rabiCommand, RABI_LAUNCHER } = await import("./config.mjs");
  const { args } = rabiCommand({ UNIEAI_RABI_BIN: "/opt/rabi/lib/bin.js" });
  assert.deepEqual(args.slice(0, 2), [RABI_LAUNCHER, "/opt/rabi/lib/bin.js"]);
  assert.deepEqual(rabiCommand({ UNIEAI_RABI_BIN: "/usr/local/bin/rabi" }).args.slice(0, 1), ["--profile"]);
});

test("spill-policy is capped with the key rabi reads (maxInlineTokens)", () => {
  const plugins = selectPlugins({});
  const row = (patch) => /- id: spill-policy\n {2}config:\n((?: {4}.+\n)+)/.exec(patch)?.[1] ?? "";
  // rabi's spill-policy reads only maxInlineTokens; any other key leaves it off.
  assert.equal(row(renderPatch({ defaultModel: "A", plugins })), "    maxInlineTokens: 16384\n");
  assert.equal(row(renderPatch({ defaultModel: "A", plugins: [] })), "    maxInlineTokens: 6000\n");
});

test("the goal and ranged history of a stored conversation are read without opening it", async () => {
  const acpCalls = [];
  const controlCalls = [];
  const { client } = fakeAgent(async ({ method, params }) => {
    acpCalls.push([method, params.sessionId]);
    return {};
  });
  const control = async (method, params) => {
    controlCalls.push([method, params]);
    if (method === "goalGet") return { goal: { id: "g", objective: "ship", phase: "paused" }, supported: true, stored: true };
    if (method === "history") {
      return {
        version: "cold:1",
        turns: [
          { rabiTurn: 1, opener: "user", endSeq: 4, reason: "completed", startedAt: 1, completedAt: 2, itemCount: 2, summary: { firstUser: { index: 0, item: { type: "user", text: "hi" } }, lastAssistant: { index: 1, item: { type: "assistant", text: "yo" } } } },
          { rabiTurn: 2, opener: "user", endSeq: null, reason: null, startedAt: 3, itemCount: 1, summary: { firstUser: null, lastAssistant: null }, items: [{ type: "tool", callId: "c", name: "bash", arguments: "{}", status: "completed", output: "ok" }] },
        ],
      };
    }
    return {};
  };
  const engine = createRabiEngine({ host: scriptedHost(client, control), workspace: "/w", resumeState: { sessionId: "old" } });
  assert.equal(await createRabiEngine({ host: scriptedHost(client, control), workspace: "/w" }).goal(), null, "a new conversation has none");
  assert.deepEqual(await engine.goal(), { id: "g", objective: "ship", phase: "paused" });
  const { version, turns } = await engine.historyRange({ from: 1, to: 2 });
  assert.deepEqual(acpCalls, [], "no session/resume, no MCP servers");
  assert.deepEqual(controlCalls.at(-1), ["history", { sessionId: "old", everyTurn: true, from: 1, to: 2 }]);
  assert.equal(version, "cold:1");
  assert.deepEqual(turns.map((t) => [t.anchor, t.status, t.itemCount, t.items?.length ?? null]), [[1, "completed", 2, null], [2, "inProgress", 1, 1]]);
  assert.equal(turns[0].summary.firstUser.item.type, "userMessage");
  assert.equal(turns[0].summary.lastAgent.item.text, "yo");
  assert.equal(turns[1].items[0].status, "completed");
});

test("an approval card shows the line to run, not the call's JSON", () => {
  assert.equal(approvalDetail("exec_command", { cmd: "git push" }, { cmd: "git push" }), "git push");
  assert.equal(approvalDetail("bash", { command: "ls" }, { command: "ls" }), "ls");
  assert.equal(approvalDetail("write", { file_path: "a.txt" }, { file_path: "a.txt" }), "a.txt");
  const mcp = approvalDetail("mcp__space__create_rows", { db: "x", rows: [1] }, { db: "x", rows: [1] });
  assert.match(mcp, /^mcp__space__create_rows \{/);
  assert.match(mcp, /"db": "x"/);
  assert.equal(approvalDetail("ping", {}, {}), "ping");
});

test("each uac server writes its own patch, named by its control socket", async () => {
  // Two servers can share one rabi home (same ~/.unieai, two app-server
  // sockets); a shared uac.patch.yml let the later server overwrite the
  // earlier one's control socket, so a restarted rabi listened somewhere
  // nobody dialed and every turn/steer hung on ECONNREFUSED.
  const { patchName } = await import("./config.mjs");
  const a = patchName("/Users/pascal/.unieai/uac/app-server.64846.rabi.sock");
  const b = patchName("/Users/pascal/unieai/starhop-scratch/uac-games.62073.rabi.sock");
  assert.equal(a, "uac.app-server.64846.rabi.patch.yml");
  assert.equal(b, "uac.uac-games.62073.rabi.patch.yml");
  assert.notEqual(a, b);
  assert.equal(patchName(null), "uac.patch.yml");
  assert.equal(patchName("/x/app-server.5.rabi.sock", "minimal"), "uac.app-server.5.rabi.minimal.patch.yml");
  // A Windows named pipe is not a path.
  assert.equal(patchName("\\\\.\\pipe\\unieai-abc123"), "uac.unieai-abc123.patch.yml");
  assert.doesNotMatch(patchName("\\\\.\\pipe\\unieai-abc123"), /[\\/]/);
});

test("UNIEAI_RABI_PATCH is an extra layer over the generated patch", async () => {
  const { rabiCommand } = await import("./config.mjs");
  const env = { UNIEAI_RABI_BIN: "/usr/local/bin/rabi", UNIEAI_RABI_PATCH: "/tmp/extra.yml" };
  const { args } = rabiCommand(env, { patch: "/home/uac.app-server.1.rabi.patch.yml" });
  // `--patch` is repeatable and later layers win: the user's overlay comes last.
  assert.deepEqual(args, ["--profile", "acp", "--patch", "/home/uac.app-server.1.rabi.patch.yml", "--patch", "/tmp/extra.yml"]);
  assert.deepEqual(rabiCommand(env).args, ["--profile", "acp", "--patch", "/tmp/extra.yml"], "without a generated patch the user's is the only one");
  assert.deepEqual(rabiCommand({ UNIEAI_RABI_BIN: "/usr/local/bin/rabi" }, { patch: "/p.yml" }).args, ["--profile", "acp", "--patch", "/p.yml"]);
});

test("the generated patch is private, and a set UNIEAI_RABI_PATCH overlays it", async () => {
  const { prepareRabi, patchName } = await import("./config.mjs");
  const { mkdtempSync, statSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const home = mkdtempSync(join(tmpdir(), "uac-patch-"));
  writeFileSync(
    join(home, "unieai.json"),
    JSON.stringify({ studio_url: "https://studio.example", gateway_base_url: "https://gw.example/v1", gateway_api_key: "sk-gw", available_models: [{ id: "DeepSeek-V4-Flash" }] }),
  );
  const saved = process.env.UNIEAI_HOME;
  process.env.UNIEAI_HOME = home;
  try {
    const controlSocket = "/tmp/uac.4242.rabi.sock";
    const env = { RABI_HOME: join(home, "rabi-home"), UNIEAI_RABI_BIN: "/usr/local/bin/rabi", UNIEAI_RABI_PATCH: "/tmp/extra.yml" };
    const rabi = prepareRabi({ env, controlSocket });
    const patchPath = join(env.RABI_HOME, patchName(controlSocket));
    assert.equal(statSync(patchPath).mode & 0o777, 0o600, "the patch carries the control socket and is private");
    assert.deepEqual(rabi.args.slice(0, 5), ["--profile", "acp", "--patch", patchPath, "--patch"]);
    assert.equal(rabi.args[5], "/tmp/extra.yml");
    assert.equal(rabi.env.UNIEAI_RABI_PATCH, "/tmp/extra.yml");
  } finally {
    if (saved === undefined) delete process.env.UNIEAI_HOME;
    else process.env.UNIEAI_HOME = saved;
  }
});
