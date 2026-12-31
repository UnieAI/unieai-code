// Copyright (c) 2026 UnieAI. All rights reserved.
import assert from "node:assert/strict";
import test from "node:test";
import { createHandlers } from "../app-server/server.mjs";
import { createSandboxCheck, linuxSandboxProblem, windowsSandboxProblem } from "./unieai-setup-check.mjs";

test("Linux: one working sandbox is enough; otherwise the message says what to install", () => {
  const ask = (over) => linuxSandboxProblem({ installed: true, bwrap: () => "", landlock: () => false, ...over });
  assert.equal(ask({}), null);
  assert.equal(ask({ installed: false, landlock: () => true }), null);
  assert.equal(ask({ bwrap: () => "no userns", landlock: () => true }), null);
  assert.match(ask({ installed: false }), /尚未設定完成[\s\S]*apt-get install -y bubblewrap/);
  assert.match(ask({ bwrap: () => "bwrap: no userns" }), /does not work \(bwrap: no userns\)[\s\S]*apparmor_parser -r/);
});

test("Windows: WSL is required, and the message carries what the probe found", () => {
  assert.equal(windowsSandboxProblem(null), null);
  assert.equal(windowsSandboxProblem({ available: true }), null);
  assert.match(windowsSandboxProblem({ available: false, reason: "WSL is not installed" }), /WSL is not installed\.[\s\S]*wsl --install -d Ubuntu/);
});

test("the check: full access needs no Linux sandbox, a fix counts at once, macOS is never asked", () => {
  const answers = ["set it up", null];
  let asked = 0;
  const check = createSandboxCheck({ platform: "linux", linux: () => answers[asked++] });
  assert.equal(check(true), null);
  assert.equal(asked, 0);
  assert.equal(check(false), "set it up");
  assert.equal(check(false), null);
  assert.equal(check(false), null);
  assert.equal(asked, 2, "a sandbox that worked is not tried again");
  assert.equal(createSandboxCheck({ platform: "darwin", linux: () => "no" })(false), null);
  assert.match(createSandboxCheck({ platform: "win32", windowsSandbox: { available: false, reason: "no WSL" } })(true), /no WSL/);
});

test("without a sandbox no conversation starts and no turn runs, except with full access", async () => {
  const engine = { send: async () => ({ text: "ok" }), close: async () => {} };
  const handlers = createHandlers({
    createEngineFor: () => engine,
    codexHome: "/nonexistent",
    version: "0",
    sandboxProblem: (fullAccess) => (fullAccess ? null : "SET UP THE SANDBOX"),
  });
  const ctx = { emit() {}, request: async () => ({}) };
  await assert.rejects(handlers["thread/start"]({ cwd: "/" }, ctx), /SET UP THE SANDBOX/);
  await assert.rejects(handlers["thread/start"]({ cwd: "/", sandbox: "read-only" }, ctx), /SET UP THE SANDBOX/);
  // A title request runs no command.
  await handlers["thread/start"]({ cwd: "/", ephemeral: true, environments: [] }, ctx);
  const { thread } = await handlers["thread/start"]({ cwd: "/", sandbox: "danger-full-access" }, ctx);
  await assert.rejects(handlers["turn/start"]({ threadId: thread.id, input: [{ type: "text", text: "hi" }], sandboxPolicy: { type: "readOnly" } }, ctx), /SET UP THE SANDBOX/);
});
