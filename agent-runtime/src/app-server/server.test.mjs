// Copyright (c) 2026 UnieAI. All rights reserved.
// The engine is injected, so these exercise the protocol contract without a
// gateway: what the daemon probe needs from `initialize`, that a thread is owned
// here rather than in the Rust process, and that a turn reports progress through
// notifications while answering immediately.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHandlers, textOf, userAgent, startAppServer } from "./server.mjs";
import { resolveRabiEntitledModel } from "../unieai-rabi/config.mjs";
import { createDispatcher } from "./rpc.mjs";
import { validateAgainstSchema } from "./schema-check.mjs";

const fakeEngine = () => {
  const calls = [];
  return {
    calls,
    factory: ({ emit }) => ({
      send: async (text) => {
        calls.push(text);
        emit("item/started", { itemId: "i1" });
        emit("item/completed", { itemId: "i1", text: `handled: ${text}` });
        return { text: "done" };
      },
    }),
  };
};

test("initialize answers what the daemon probe parses", () => {
  // codex-rs/app-server-daemon/src/client.rs splits on '/' and takes the version;
  // a user agent it cannot parse makes the CLI reject the socket outright.
  const ua = userAgent("1.2.3");
  const [originator, rest] = ua.split("/");
  assert.ok(originator.length > 0);
  assert.equal(rest.split(/\s/)[0], "1.2.3");
});

test("initialize reports the platform and codex home", async () => {
  const h = createHandlers({ createEngineFor: () => ({}), codexHome: "/home/u/.unieai", version: "9.9.9" });
  const res = await h.initialize();
  assert.equal(res.codexHome, "/home/u/.unieai");
  assert.ok(["unix", "windows"].includes(res.platformFamily));
  assert.match(res.userAgent, /9\.9\.9/);
});

test("initialize says that thread/start config may override mcp_servers, and that client tool images reach the model", async () => {
  const h = createHandlers({ createEngineFor: () => ({}), codexHome: "/h", version: "9.9.9" });
  const res = await h.initialize({}, {});
  assert.deepEqual(res.unieaiThreadConfig, ["mcp_servers"]);
  assert.equal(res.unieaiClientToolImages, true);
});

test("thread/start's mcp_servers overrides reach the engine and survive a restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "uac-thread-config-"));
  try {
    const { createThreadStore } = await import("./unieai-thread-store.mjs");
    let seen = null;
    const factory = ({ mcpOverrides }) => ((seen = mcpOverrides), { send: async () => ({ text: "" }) });
    const h = createHandlers({ createEngineFor: factory, codexHome: "/h", threadStore: createThreadStore(join(dir, "threads.json")) });
    const ctx = { emit() {}, request: async () => ({}) };
    const { thread } = await h["thread/start"]({ cwd: "/repo", config: { "mcp_servers.unieai_browser.enabled": false, model_reasoning_effort: "low" } }, ctx);
    await h["turn/start"]({ threadId: thread.id, input: [{ type: "text", text: "hi" }] }, ctx);
    assert.deepEqual(seen(), { unieai_browser: { enabled: false } });
    const again = createHandlers({ createEngineFor: factory, codexHome: "/h", threadStore: createThreadStore(join(dir, "threads.json")) });
    await again["turn/start"]({ threadId: thread.id, input: [{ type: "text", text: "again" }] }, ctx);
    assert.deepEqual(seen(), { unieai_browser: { enabled: false } });
    const plain = await h["thread/start"]({ cwd: "/repo" }, ctx);
    await h["turn/start"]({ threadId: plain.thread.id, input: [{ type: "text", text: "x" }] }, ctx);
    assert.equal(seen(), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("initialize says whether the connection is watch-only", async () => {
  const h = createHandlers({ createEngineFor: () => ({}), codexHome: "/h", version: "9.9.9" });
  const plain = {};
  assert.equal((await h.initialize({}, plain)).unieaiWatchOnly, false);
  const watcher = {};
  assert.equal((await h.initialize({ capabilities: { unieaiWatchOnly: true } }, watcher)).unieaiWatchOnly, true);
  assert.equal(watcher.watchOnly, true);
  assert.equal((await h.initialize({ capabilities: { unieaiWatchOnly: "yes" } }, {})).unieaiWatchOnly, false);
});

test("a thread is created and readable here, not in the Rust process", async () => {
  const h = createHandlers({ createEngineFor: () => ({}), codexHome: "/h" });
  const started = await h["thread/start"]({ cwd: "/repo" });
  assert.equal(started.cwd, "/repo");
  assert.ok(started.thread.id);
  const read = await h["thread/read"]({ threadId: started.thread.id });
  assert.equal(read.thread.id, started.thread.id);
});

test("reading an unknown thread is an invalid-params error, not a crash", async () => {
  const h = createHandlers({ createEngineFor: () => ({}), codexHome: "/h" });
  await assert.rejects(() => h["thread/read"]({ threadId: "nope" }), /unknown thread/);
});

test("a turn answers immediately and reports progress as notifications", async () => {
  const engine = fakeEngine();
  const h = createHandlers({ createEngineFor: engine.factory, codexHome: "/h" });
  const emitted = [];
  const ctx = { emit: (m, p) => emitted.push([m, p]) };
  const { thread } = await h["thread/start"]({ cwd: "/repo" });
  const res = await h["turn/start"]({ threadId: thread.id, input: "fix the bug" }, ctx);
  // The protocol answers with a whole Turn; a bare id is a malformed response
  // and the client drops the connection over it.
  assert.ok(res.turn?.id, "turn/start returns a Turn");
  assert.equal(res.turn.status, "inProgress", "status is a bare string, not a tagged union");
  assert.equal(res.turn.itemsView, "notLoaded");
  assert.deepEqual(res.turn.items, []);
  await new Promise((r) => setTimeout(r, 10)); // let the detached turn run
  assert.deepEqual(engine.calls, ["fix the bug"]);
  const methods = emitted.map(([m]) => m);
  // The lifecycle the client watches, in the order the Rust server sends it.
  assert.deepEqual(methods.slice(0, 4), [
    "thread/status/changed", "turn/started", "item/started", "item/completed",
  ]);
  assert.ok(methods.includes("turn/completed"), "the turn reports it finished");
  assert.equal(methods.at(-1), "thread/status/changed", "and the thread goes back to idle");
});

test("a reused thread resolves a renamed gateway model before its next turn", async () => {
  const old = "UNAI-DeepSeek-V4.1-Flash-1017";
  const stable = "UNAI-DeepSeek-V4.1-Flash";
  let available = old;
  const used = [];
  const emitted = [];
  const h = createHandlers({
    codexHome: "/h",
    defaultModel: old,
    resolveModel: async (model) => model === old ? available : model,
    createEngineFor: ({ model }) => ({
      configure: async ({ model: changed }) => { if (changed) model = changed; },
      send: async () => { used.push(model); return { text: "OK" }; },
    }),
  });
  const ctx = { emit: (method, params) => emitted.push([method, params]) };
  const started = await h["thread/start"]({ model: old }, ctx);
  await h["turn/start"]({ threadId: started.thread.id, input: "first" }, ctx);
  await new Promise((resolve) => setTimeout(resolve, 10));
  available = stable;
  await h["turn/start"]({ threadId: started.thread.id, model: old, input: "second" }, ctx);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(used, [old, stable]);
  assert.equal(emitted.find(([method]) => method === "thread/settings/updated")?.[1].threadSettings.model, stable);
  const resumed = await h["thread/resume"]({ threadId: started.thread.id, excludeTurns: true }, ctx);
  assert.equal(resumed.model, stable);
  const next = await h["thread/start"]({}, ctx);
  assert.equal(next.model, stable, "a new window no longer inherits the daemon's retired default");
});

test("revoked selections do not silently start a different billed model", async () => {
  let listed = ["old", "other"];
  const calls = [];
  const emitted = [];
  const h = createHandlers({
    codexHome: "/h",
    defaultModel: "old",
    resolveModel: async (model, _provider, options) => resolveRabiEntitledModel(model, listed, options?.requireAvailable),
    createEngineFor: ({ model }) => ({
      configure: async ({ model: changed }) => { if (changed) model = changed; },
      send: async () => { calls.push(model); return { text: "OK" }; },
    }),
  });
  const ctx = { emit: (method, params) => emitted.push([method, params]) };
  const { thread } = await h["thread/start"]({ model: "old" }, ctx);
  listed = ["other"];
  await assert.rejects(h["turn/start"]({ threadId: thread.id, input: "hello" }, ctx), /Open \/model/);
  assert.deepEqual(calls, []);
  const resumed = await h["thread/resume"]({ threadId: thread.id, excludeTurns: true }, ctx);
  assert.equal(resumed.model, "old", "the conversation retains the user's choice until they select another");
  await h["turn/steer"]({ threadId: thread.id, input: "queued" }, ctx);
  assert.deepEqual(calls, [], "idle steer cannot bypass the entitlement check");
  assert.match(emitted.find(([method]) => method === "error")?.[1].error.message ?? "", /Open \/model/);
  await h["thread/settings/update"]({ threadId: thread.id, model: "other" }, ctx);
  await h["turn/start"]({ threadId: thread.id, input: "hello" }, ctx);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(calls, ["other"]);
});

test("a model selection failure remains retryable after ACP reload catches up", async () => {
  let listed = ["old"];
  let changedAttempts = 0;
  const calls = [];
  const h = createHandlers({
    codexHome: "/h",
    defaultModel: "old",
    resolveModel: async (model) => model === "old" ? listed[0] : model,
    createEngineFor: ({ model }) => ({
      configure: async ({ model: changed }) => {
        if (++changedAttempts === 1) throw new Error("ACP catalog is not ready");
        model = changed;
      },
      send: async () => { calls.push(model); return { text: "OK" }; },
    }),
  });
  const ctx = { emit() {} };
  const { thread } = await h["thread/start"]({ model: "old" }, ctx);
  await h["turn/start"]({ threadId: thread.id, input: "first" }, ctx);
  await new Promise((resolve) => setTimeout(resolve, 10));
  listed = ["new"];
  await assert.rejects(h["turn/start"]({ threadId: thread.id, input: "second" }, ctx), /ACP catalog is not ready/);
  assert.deepEqual(calls, ["old"]);
  await h["turn/start"]({ threadId: thread.id, input: "retry" }, ctx);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(changedAttempts, 2);
  assert.deepEqual(calls, ["old", "new"]);
});

test("the thread preview is the first thing the user asked", async () => {
  const engine = fakeEngine();
  const h = createHandlers({ createEngineFor: engine.factory, codexHome: "/h" });
  const { thread } = await h["thread/start"]({});
  await h["turn/start"]({ threadId: thread.id, input: "first request" }, { emit: () => {} });
  const read = await h["thread/read"]({ threadId: thread.id });
  assert.equal(read.thread.preview, "first request");
});

test("an engine failure surfaces as an error notification, not an unhandled rejection", async () => {
  const h = createHandlers({
    createEngineFor: () => ({ send: async () => { throw new Error("gateway down"); } }),
    codexHome: "/h",
  });
  const emitted = [];
  const { thread } = await h["thread/start"]({});
  await h["turn/start"]({ threadId: thread.id, input: "x" }, { emit: (m, p) => emitted.push([m, p]) });
  await new Promise((r) => setTimeout(r, 10));
  const error = emitted.find(([m]) => m === "error");
  assert.ok(error, "the failure is reported to the client");
  assert.match(error[1].error.message, /gateway down/);
  // Even a failed turn must close its lifecycle, or the client stays "running".
  assert.ok(emitted.some(([m]) => m === "turn/completed"));
});

test("a gateway billing refusal reads as what to do about it, as a usage limit", async () => {
  const home = mkdtempSync(join(tmpdir(), "uac-billing-"));
  const previous = process.env.UNIEAI_HOME;
  process.env.UNIEAI_HOME = home; // no unieai.json: the public Studio's plan page
  try {
    const h = createHandlers({
      createEngineFor: () => ({
        send: async () => {
          throw new Error('Internal error: 402 {"error":{"code":"insufficient_balance","message":"Insufficient balance"}}');
        },
      }),
      codexHome: home,
    });
    const emitted = [];
    const { thread } = await h["thread/start"]({});
    await h["turn/start"]({ threadId: thread.id, input: "x" }, { emit: (m, p) => emitted.push([m, p]) });
    await new Promise((r) => setTimeout(r, 10));
    const error = emitted.find(([m]) => m === "error");
    assert.deepEqual(error[1].error, {
      message: "Your UnieAI wallet is out of credits. Top up at https://studio.unieai.com/plan to continue.",
      codexErrorInfo: "usageLimitExceeded",
    });
    const completed = emitted.find(([m]) => m === "turn/completed");
    assert.equal(completed[1].turn.error.codexErrorInfo, "usageLimitExceeded");
  } finally {
    if (previous === undefined) delete process.env.UNIEAI_HOME;
    else process.env.UNIEAI_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  }
});

test("interrupting a turn aborts the engine's signal", async () => {
  let seenSignal = null;
  const h = createHandlers({
    createEngineFor: () => ({ send: async (_t, { abortSignal }) => { seenSignal = abortSignal; await new Promise(() => {}); } }),
    codexHome: "/h",
  });
  const { thread } = await h["thread/start"]({});
  await h["turn/start"]({ threadId: thread.id, input: "long job" }, { emit: () => {} });
  await h["turn/interrupt"]({ threadId: thread.id });
  assert.equal(seenSignal.aborted, true);
});

test("textOf accepts the shapes the protocol uses for input", () => {
  assert.equal(textOf("plain"), "plain");
  assert.equal(textOf({ text: "wrapped" }), "wrapped");
  assert.equal(textOf([{ text: "a" }, { text: "b" }]), "a\nb");
  assert.equal(textOf(["a", "b"]), "a\nb");
});

test("platform methods are forwarded, engine methods are not", async () => {
  const forwarded = [];
  const h = createHandlers({ createEngineFor: () => ({}), codexHome: "/h" });
  const dispatch = createDispatcher({
    handlers: h,
    fallback: async (method) => { forwarded.push(method); return { ok: true }; },
  });
  await dispatch({ method: "fs/readFile", id: 1, params: {} });
  await dispatch({ method: "account/read", id: 2, params: {} });
  await dispatch({ method: "initialize", id: 3, params: {} });
  assert.deepEqual(forwarded, ["fs/readFile", "account/read"]);
});

test("the server listens on the socket the CLI probes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "as-"));
  const socketPath = join(dir, "app-server-control.sock");
  const server = await startAppServer({
    socketPath,
    codexHome: dir,
    version: "0.1.0",
    createEngineFor: () => ({ send: async () => ({}) }),
  });
  try {
    const { existsSync } = await import("node:fs");
    assert.ok(existsSync(socketPath), "socket file exists for the CLI to find");
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a server-initiated request is answered by the client and routed back", async () => {
  const dir = mkdtempSync(join(tmpdir(), "as-req-"));
  const socketPath = join(dir, "s.sock");
  let capturedRequest = null;
  const server = await startAppServer({
    socketPath, codexHome: dir, version: "0.1.0",
    createEngineFor: ({ request }) => ({
      send: async () => { capturedRequest = await request("item/commandExecution/requestApproval", { callId: "c1" }); },
    }),
  });
  try {
    const { connect } = await import("node:net");
    const { decodeFrames, encodeFrame, newClientKey } = await import("./ws.mjs");
    await new Promise((resolve, reject) => {
      const socket = connect(socketPath);
      let buf = Buffer.alloc(0); let up = false; let carry = { opcode: null, chunks: [] };
      const mask = (text) => {
        const body = Buffer.from(text); const m = Buffer.from([9, 8, 7, 6]);
        const out = Buffer.from(body); for (let i = 0; i < out.length; i++) out[i] ^= m[i % 4];
        return Buffer.concat([Buffer.from([0x81, 0x80 | body.length]), m, out]);
      };
      socket.on("connect", () => socket.write(`GET / HTTP/1.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${newClientKey()}\r\n\r\n`));
      socket.on("data", (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        if (!up) {
          const end = buf.indexOf("\r\n\r\n"); if (end < 0) return;
          buf = buf.subarray(end + 4); up = true;
          socket.write(mask(JSON.stringify({ id: 1, method: "thread/start", params: { cwd: dir } })));
        }
        const d = decodeFrames(buf, carry); buf = d.rest; carry = d.carry;
        for (const f of d.frames) {
          const msg = JSON.parse(f.data.toString());
          if (msg.id === 1 && msg.result) {
            socket.write(mask(JSON.stringify({ id: 2, method: "turn/start", params: { threadId: msg.result.thread.id, input: "go" } })));
          } else if (msg.method === "item/commandExecution/requestApproval") {
            // The server asked us; answer with its own (negative) id.
            socket.write(mask(JSON.stringify({ id: msg.id, result: { decision: "approved" } })));
            setTimeout(() => { socket.destroy(); resolve(); }, 60);
          }
        }
      });
      socket.on("error", reject);
      setTimeout(() => reject(new Error("timed out")), 4000).unref?.();
    });
    assert.deepEqual(capturedRequest, { decision: "approved" });
  } finally { await server.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("a dropped connection releases a waiting approval instead of hanging the turn", async () => {
  const dir = mkdtempSync(join(tmpdir(), "as-drop-"));
  const socketPath = join(dir, "s.sock");
  let answer = null;
  const server = await startAppServer({
    socketPath, codexHome: dir, version: "0.1.0",
    createEngineFor: ({ request }) => ({
      send: async () => { answer = await request("item/commandExecution/requestApproval", { callId: "c1" }).catch((error) => ({ rejected: error.message })); },
    }),
  });
  try {
    const { connect } = await import("node:net");
    const { decodeFrames, newClientKey } = await import("./ws.mjs");
    await new Promise((resolve, reject) => {
      const socket = connect(socketPath);
      let buf = Buffer.alloc(0); let up = false; let carry = { opcode: null, chunks: [] };
      const mask = (text) => {
        const body = Buffer.from(text); const m = Buffer.from([1, 2, 3, 4]);
        const out = Buffer.from(body); for (let i = 0; i < out.length; i++) out[i] ^= m[i % 4];
        return Buffer.concat([Buffer.from([0x81, 0x80 | body.length]), m, out]);
      };
      socket.on("connect", () => socket.write(`GET / HTTP/1.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${newClientKey()}\r\n\r\n`));
      socket.on("data", (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        if (!up) { const e = buf.indexOf("\r\n\r\n"); if (e < 0) return; buf = buf.subarray(e + 4); up = true;
          socket.write(mask(JSON.stringify({ id: 1, method: "thread/start", params: { cwd: dir } }))); }
        const d = decodeFrames(buf, carry); buf = d.rest; carry = d.carry;
        for (const f of d.frames) {
          const msg = JSON.parse(f.data.toString());
          if (msg.id === 1 && msg.result) socket.write(mask(JSON.stringify({ id: 2, method: "turn/start", params: { threadId: msg.result.thread.id, input: "go" } })));
          else if (msg.method === "item/commandExecution/requestApproval") { socket.destroy(); setTimeout(resolve, 80); }
        }
      });
      socket.on("error", () => {});
      setTimeout(() => reject(new Error("timed out")), 4000).unref?.();
    });
    // The client that left answered nothing: the request fails, which the
    // approval bridge reads as a refusal (unieai-thread-clients.mjs: another
    // client watching the thread could still have answered it).
    assert.ok(answer?.rejected, "the waiter is released, and not as an approval");
  } finally { await server.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("handshake notifications are absorbed, not forwarded", async () => {
  // `initialized` belongs to the connection handshake. The stdio app-server has
  // no such method, so forwarding it logged a wall of "unknown variant" noise.
  const forwarded = [];
  const h = createHandlers({ createEngineFor: () => ({}), codexHome: "/h" });
  const dispatch = createDispatcher({ handlers: h, fallback: async (m) => { forwarded.push(m); return {}; } });
  assert.equal(await dispatch({ method: "initialized" }), null);
  assert.deepEqual(forwarded, []);
});

test("every turn and item notification carries the ids the client files them by", async () => {
  // Captured from a live session: the Rust server stamps threadId/turnId on every
  // item notification, and the client drops anything it cannot place. It also
  // sends `status` and `itemsView` as bare strings, not tagged unions — reading
  // the generated TypeScript as if they were objects is what broke the TUI twice.
  const engine = fakeEngine();
  const h = createHandlers({ createEngineFor: engine.factory, codexHome: "/h" });
  const emitted = [];
  const ctx = { emit: (m, p) => emitted.push([m, p]) };
  const { thread } = await h["thread/start"]({ cwd: "/repo" }, ctx);
  const { turn } = await h["turn/start"]({ threadId: thread.id, input: "go" }, ctx);
  await new Promise((r) => setTimeout(r, 10));

  for (const [method, params] of emitted) {
    if (!method.startsWith("item/")) continue;
    assert.equal(params.threadId, thread.id, `${method} names its thread`);
    assert.equal(params.turnId, turn.id, `${method} names its turn`);
  }
  const started = emitted.find(([m]) => m === "turn/started")[1];
  assert.equal(typeof started.turn.status, "string");
  assert.equal(typeof started.turn.itemsView, "string");
  assert.equal(typeof started.turn.startedAt, "number");

  const completed = emitted.find(([m]) => m === "turn/completed")[1];
  assert.equal(completed.turn.status, "completed");
  assert.equal(typeof completed.turn.completedAt, "number");
  assert.equal(typeof completed.turn.durationMs, "number");
});

test("streamed answer text names the item it belongs to", async () => {
  // Without `itemId` the client cannot attach a delta to a card and silently
  // drops it — the engine appears to produce nothing, which is what the TUI showed.
  const h = createHandlers({
    createEngineFor: ({ emit }) => ({
      send: async () => { emit("item/agentMessage/delta", { delta: "he" }); emit("item/agentMessage/delta", { delta: "llo" }); },
    }),
    codexHome: "/h",
  });
  const emitted = [];
  const ctx = { emit: (m, p) => emitted.push([m, p]) };
  const { thread } = await h["thread/start"]({}, ctx);
  const { turn } = await h["turn/start"]({ threadId: thread.id, input: "hi" }, ctx);
  await new Promise((r) => setTimeout(r, 10));

  const deltas = emitted.filter(([m]) => m === "item/agentMessage/delta");
  assert.equal(deltas.length, 2);
  for (const [, p] of deltas) {
    assert.ok(p.itemId, "every delta names its item");
    assert.equal(p.threadId, thread.id);
    assert.equal(p.turnId, turn.id);
  }
  // The card must be opened before text streams into it.
  const startedAgent = emitted.find(([m, p]) => m === "item/started" && p.item.type === "agentMessage");
  assert.ok(startedAgent, "an agentMessage item is opened for the answer");
  assert.equal(startedAgent[1].item.id, deltas[0][1].itemId);
  const done = emitted.find(([m, p]) => m === "item/completed" && p.item.type === "agentMessage");
  assert.equal(done[1].item.text, "hello", "the completed item carries the full answer");
});

test("text between tool calls is its own item, so it interleaves with the cards", async () => {
  const h = createHandlers({
    createEngineFor: ({ emit }) => ({
      send: async () => {
        emit("item/agentMessage/delta", { delta: "look first" });
        emit("item/started", { item: { type: "commandExecution", id: "c1" } });
        emit("item/completed", { item: { type: "commandExecution", id: "c1" } });
        emit("item/agentMessage/delta", { delta: "found it" });
      },
    }),
    codexHome: "/h",
  });
  const emitted = [];
  const ctx = { emit: (m, p) => emitted.push([m, p]) };
  const { thread } = await h["thread/start"]({}, ctx);
  await h["turn/start"]({ threadId: thread.id, input: "hi" }, ctx);
  await new Promise((r) => setTimeout(r, 10));

  const order = emitted
    .filter(([m]) => m === "item/started" || m === "item/completed")
    .map(([m, p]) => `${m.slice(5)}:${p.item.type}${p.item.text ? `=${p.item.text}` : ""}`)
    .filter((s) => !s.includes("userMessage"));
  assert.deepEqual(order, [
    "started:agentMessage",
    "completed:agentMessage=look first",
    "started:commandExecution",
    "completed:commandExecution",
    "started:agentMessage",
    "completed:agentMessage=found it",
  ]);
});

test("the reported sandbox is the one the engine actually runs under", async () => {
  // The first cut hardcoded readOnly while the engine executed with
  // workspace-write: the client's header promised a restriction that nothing
  // enforced, which is worse than reporting the weaker policy honestly.
  const write = createHandlers({ createEngineFor: () => ({}), codexHome: "/h" });
  const w = await write["thread/start"]({});
  assert.equal(w.sandbox.type, "workspaceWrite");
  assert.equal(w.activePermissionProfile.id, ":workspace-write");

  const ro = createHandlers({ createEngineFor: () => ({}), codexHome: "/h", sandboxMode: "readOnly" });
  const r = await ro["thread/start"]({});
  assert.equal(r.sandbox.type, "readOnly");
  assert.equal(r.sandbox.networkAccess, false);
});

// ── thread-scoped methods ────────────────────────────────────────────────────
// These were forwarded to the Rust child, which keeps threads in its OWN
// in-process map. Every one of them asked a different process about a thread it
// had never heard of.

test("thread-scoped methods are answered here, never forwarded", async () => {
  const forwarded = [];
  const h = createHandlers({ createEngineFor: () => ({}), codexHome: "/h" });
  const dispatch = createDispatcher({
    handlers: h,
    fallback: async (method) => { forwarded.push(method); return { ok: true }; },
  });
  for (const method of [
    "turn/steer", "thread/compact/start", "thread/items/list",
    "thread/turns/list", "thread/resume", "thread/fork", "thread/revert", "thread/revert/preview", "review/start",
    "thread/backgroundTerminals/list", "thread/backgroundTerminals/terminate", "unieai/exec/output",
    "thread/sample",
  ]) {
    await dispatch({ method, id: 1, params: { threadId: "nope" } });
  }
  assert.deepEqual(forwarded, [], "a thread-scoped method reached the wrong process");
});

test("an unimplemented thread method says so rather than answering wrongly", async () => {
  const h = createHandlers({ createEngineFor: () => ({ send: async () => {} }), codexHome: "/h" });
  const { thread } = await h["thread/start"]({});
  await assert.rejects(() => h["thread/resume"]({ threadId: "x" }), /not supported/);
  for (const method of ["thread/fork", "thread/revert", "thread/revert/preview", "review/start", "thread/sample"]) {
    await assert.rejects(() => h[method]({ threadId: thread.id, beforeTurnId: "t" }), /not supported/, method);
  }
});

/** A turn that stays running until `release()` is called. */
function heldEngine(extra = {}) {
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  return { engine: { send: () => held, ...extra }, release: () => release() };
}

test("steering answers with the running turn's id and echoes the message", async () => {
  let steered = null;
  const { engine, release } = heldEngine({ steer: (t) => { steered = t; return true; } });
  const h = createHandlers({ createEngineFor: () => engine, codexHome: "/h" });
  const { thread } = await h["thread/start"]({});
  const emitted = [];
  const { turn } = await h["turn/start"]({ threadId: thread.id, input: "go" }, { emit: (m, p) => emitted.push([m, p]) });
  const res = await h["turn/steer"]({ threadId: thread.id, input: "actually, do X", expectedTurnId: turn.id });
  assert.deepEqual(res, { turnId: turn.id });
  assert.equal(steered, "actually, do X");
  assert.ok(emitted.some(([m, p]) => m === "item/started" && p.item.type === "userMessage" && p.item.content[0].text === "actually, do X"));
  await assert.rejects(() => h["turn/steer"]({ threadId: thread.id, input: "x", expectedTurnId: "old" }), /no longer running/);
  release();
});

test("a message the running turn cannot take is sent in a turn of its own when it ends", async () => {
  // The engine refuses while what is running is a compaction. With nothing
  // running the message is not refused either: it goes straight into a turn
  // of its own, which is where a refused one ends up anyway.
  const sent = [];
  const { engine, release } = heldEngine({ steer: () => false });
  engine.send = (text) => {
    sent.push(text);
    return sent.length === 1 ? new Promise((resolve) => { engine.releaseFirst = resolve; }) : Promise.resolve();
  };
  const h = createHandlers({ createEngineFor: () => engine, codexHome: "/h" });
  const { thread } = await h["thread/start"]({});
  const emitted = [];
  // One client: every client watching the thread gets its notifications.
  const ctx = { emit: (method, params) => emitted.push([method, params]) };
  await h["turn/steer"]({ threadId: thread.id, input: "hello" }, ctx);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(sent, ["hello"], "steering with nothing running starts the turn itself");
  engine.releaseFirst();
  await new Promise((resolve) => setImmediate(resolve));
  sent.length = 0;
  emitted.length = 0;
  await h["turn/start"]({ threadId: thread.id, input: "go" }, ctx);
  await h["turn/steer"]({ threadId: thread.id, input: "while it works", clientUserMessageId: "c1" });
  await h["turn/steer"]({ threadId: thread.id, input: "and this", clientUserMessageId: "c2" });
  assert.deepEqual(sent, ["go"], "nothing is sent while the turn runs");
  engine.releaseFirst();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(sent, ["go", "while it works\n\nand this"]);
  const echoed = emitted
    .filter(([method, params]) => method === "item/completed" && params.item.type === "userMessage")
    .map(([, params]) => [params.item.content?.[0]?.text ?? params.item.text, params.item.clientId]);
  assert.deepEqual(echoed.slice(-2), [["while it works", "c1"], ["and this", "c2"]]);
  release();
});

test("compaction runs on an idle engine and is reported as a contextCompaction turn", async () => {
  const emitted = [];
  let compacted = false;
  const h = createHandlers({
    createEngineFor: () => ({ send: async () => {}, compact: async () => { compacted = true; return true; } }),
    codexHome: "/h",
  });
  const { thread } = await h["thread/start"]({});
  const res = await h["thread/compact/start"]({ threadId: thread.id }, { emit: (m, p) => emitted.push([m, p]) });
  assert.deepEqual(res, {});
  await new Promise((r) => setImmediate(r));
  assert.ok(compacted);
  assert.deepEqual(
    emitted.map(([m, p]) => `${m}${p.item ? `:${p.item.type}` : ""}`),
    ["thread/status/changed", "turn/started", "item/started:contextCompaction", "item/completed:contextCompaction", "turn/completed", "thread/status/changed"],
  );
});

test("a failed compaction fails its turn, not the request", async () => {
  const emitted = [];
  const h = createHandlers({
    createEngineFor: () => ({ send: async () => {}, compact: async () => { throw new Error("nothing to shrink"); } }),
    codexHome: "/h",
  });
  const { thread } = await h["thread/start"]({});
  assert.deepEqual(await h["thread/compact/start"]({ threadId: thread.id }, { emit: (m, p) => emitted.push([m, p]) }), {});
  await new Promise((r) => setImmediate(r));
  const error = emitted.find(([m]) => m === "error");
  assert.equal(error[1].error.message, "nothing to shrink");
  const done = emitted.find(([m]) => m === "turn/completed");
  assert.equal(done[1].turn.status, "failed");
  // The thread is usable again afterwards.
  await h["turn/start"]({ threadId: thread.id, input: "go" }, { emit: () => {} });
});

test("listing items returns protocol items, without the engine's synthetic wrappers", async () => {
  const h = createHandlers({
    createEngineFor: () => ({
      send: async () => {},
      messages: [
        { role: "system", content: "you are a coding agent" },
        { role: "user", content: "<project_instructions>AGENTS.md</project_instructions>" },
        { role: "user", content: "fix the bug" },
        { role: "assistant", content: "fixed it" },
      ],
    }),
    codexHome: "/h",
  });
  const { thread } = await h["thread/start"]({});
  await h["turn/start"]({ threadId: thread.id, input: "go" }, { emit: () => {} });
  await new Promise((r) => setImmediate(r));
  const { data } = await h["thread/items/list"]({ threadId: thread.id, sortDirection: "asc" });
  const items = data.map((entry) => entry.item);
  const types = items.map((i) => i.type);
  assert.ok(!types.includes("systemMessage"), "there is no such item type");
  // Two user-role messages in, one out: `<project_instructions>` is something
  // the engine injected, not something the user said.
  assert.equal(items.filter((i) => i.type === "userMessage").length, 1, "the injected instructions were shown as the user's words");
  assert.equal(items.find((i) => i.type === "userMessage").content[0].text, "fix the bug");
  assert.ok(items.some((i) => i.type === "agentMessage" && i.text === "fixed it"));
});

test("the client's dynamic tools reach the engine and survive a restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "uac-client-tools-"));
  try {
    const { createThreadStore } = await import("./unieai-thread-store.mjs");
    const tools = [{ type: "namespace", name: "codex_tui", description: "d", tools: [{ type: "function", name: "list_peers", description: "l", inputSchema: { type: "object" } }] }];
    let seen = null;
    const store = createThreadStore(join(dir, "threads.json"));
    const h = createHandlers({ createEngineFor: ({ clientTools }) => ((seen = clientTools), { send: async () => ({ text: "" }) }), codexHome: "/h", threadStore: store });
    const ctx = { emit() {}, request: async () => ({}) };
    const { thread } = await h["thread/start"]({ cwd: "/repo", dynamicTools: tools }, ctx);
    await h["turn/start"]({ threadId: thread.id, input: [{ type: "text", text: "hi" }] }, ctx);
    assert.deepEqual(seen(), tools);

    // A new server process reads the thread back with its tools.
    const again = createHandlers({ createEngineFor: ({ clientTools }) => ((seen = clientTools), { send: async () => ({ text: "" }) }), codexHome: "/h", threadStore: createThreadStore(join(dir, "threads.json")) });
    await again["turn/start"]({ threadId: thread.id, input: [{ type: "text", text: "again" }] }, ctx);
    assert.deepEqual(seen(), tools);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a read-only ephemeral thread is reported read-only and gets a one-shot engine with the schema", async () => {
  let built = null;
  let sentOptions = null;
  const h = createHandlers({
    createEngineFor: (opts) => ((built = opts), { send: async (_text, options) => ((sentOptions = options), { text: "{}" }) }),
    codexHome: "/h",
  });
  const ctx = { emit() {}, request: async () => ({}) };
  const started = await h["thread/start"]({ cwd: "/repo", sandbox: "read-only", ephemeral: true, approvalPolicy: "never" }, ctx);
  assert.equal(started.sandbox.type, "readOnly");
  const schema = { type: "object" };
  await h["turn/start"]({ threadId: started.thread.id, input: [{ type: "text", text: "title" }], outputSchema: schema }, ctx);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(built.oneShot, true);
  assert.deepEqual(sentOptions.outputSchema, schema);

  const normal = await h["thread/start"]({ cwd: "/repo" }, ctx);
  assert.equal(normal.sandbox.type, "workspaceWrite");
});

test("a title thread started with a named profile and no environments is a one-shot, and keeps its profile", async () => {
  let built = null;
  const h = createHandlers({ createEngineFor: (opts) => ((built = opts), { send: async () => ({ text: "{}" }) }), codexHome: "/h" });
  const ctx = { emit() {}, request: async () => ({}) };
  const started = await h["thread/start"]({ cwd: "/repo", permissions: ":workspace-write", ephemeral: true, environments: [], dynamicTools: [] }, ctx);
  assert.equal(started.activePermissionProfile.id, ":workspace-write");
  await h["turn/start"]({ threadId: started.thread.id, input: [{ type: "text", text: "title" }], outputSchema: { type: "object" } }, ctx);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(built.oneShot, true);
});

test("a thread keeps the mode it started in, and a fork inherits it", async () => {
  let mode = "ptc";
  const seen = [];
  const h = createHandlers({
    createEngineFor: ({ mode: m }) => {
      seen.push(m);
      return { send: async () => ({}), fork: async () => ({ state: {}, keptTurns: 0 }) };
    },
    codexHome: "/h",
    threadMode: () => mode,
  });
  const ctx = { emit: () => {} };
  const { thread } = await h["thread/start"]({}, ctx);
  mode = "minimal";
  await h["turn/start"]({ threadId: thread.id, input: "hi" }, ctx);
  assert.deepEqual(seen, ["ptc"], "the mode is the one at thread start");
  await new Promise((r) => setTimeout(r, 10));
  const forked = await h["thread/fork"]({ threadId: thread.id }, ctx);
  await h["turn/start"]({ threadId: forked.thread.id, input: "again" }, ctx);
  assert.deepEqual(seen, ["ptc", "ptc"]);
});

test("a turn the engine starts on its own becomes a client turn, after any open one", async () => {
  let hooks;
  let release;
  const h = createHandlers({
    createEngineFor: (callbacks) => {
      hooks = callbacks;
      return { send: () => new Promise((resolve) => (release = resolve)) };
    },
    codexHome: "/h",
  });
  const emitted = [];
  const ctx = { emit: (m, p) => emitted.push([m, p]) };
  const { thread } = await h["thread/start"]({}, ctx);
  await h["turn/start"]({ threadId: thread.id, input: "go" }, ctx);
  // rabi starts its next turn (a goal round) before the client's has closed.
  hooks.onEngineTurn({ phase: "start" });
  assert.equal(emitted.filter(([m]) => m === "turn/started").length, 1, "waits for the open turn");
  release();
  await new Promise((r) => setTimeout(r, 10));
  const started = emitted.filter(([m]) => m === "turn/started");
  assert.equal(started.length, 2, "then opens its own");
  hooks.emit("item/agentMessage/delta", { delta: "working on the goal" });
  hooks.onEngineTurn({ phase: "end", reason: "completed" });
  const second = started[1][1].turnId;
  const text = emitted.find(([m, p]) => m === "item/agentMessage/delta" && p.turnId === second);
  assert.equal(text[1].delta, "working on the goal", "its output is filed under that turn");
  const done = emitted.filter(([m]) => m === "turn/completed").map(([, p]) => p.turn.id);
  assert.deepEqual(done.slice(-1), [second]);
});

test("a scheduled turn shows its prompt as the user message, even when it arrives first", async () => {
  let hooks;
  const h = createHandlers({
    createEngineFor: (callbacks) => {
      hooks = callbacks;
      return { send: async () => ({}) };
    },
    codexHome: "/h",
  });
  const emitted = [];
  const ctx = { emit: (m, p) => emitted.push([m, p]) };
  const { thread } = await h["thread/start"]({}, ctx);
  await h["turn/start"]({ threadId: thread.id, input: "go" }, ctx);
  await new Promise((r) => setTimeout(r, 10));
  const userTexts = () =>
    emitted
      .filter(([m, p]) => m === "item/completed" && p.item?.type === "userMessage")
      .map(([, p]) => [p.turnId, p.item.content.map((c) => c.text).join("")]);

  hooks.onEngineTurn({ phase: "start" });
  hooks.onScheduledPrompt("[scheduled] check CI");
  const first = emitted.filter(([m]) => m === "turn/started").at(-1)[1].turn.id;
  hooks.onEngineTurn({ phase: "end", reason: "completed" });

  hooks.onScheduledPrompt("[scheduled] check CI again");
  hooks.onEngineTurn({ phase: "start" });
  const second = emitted.filter(([m]) => m === "turn/started").at(-1)[1].turn.id;
  hooks.onEngineTurn({ phase: "end", reason: "completed" });

  assert.deepEqual(userTexts().slice(-2), [
    [first, "[scheduled] check CI"],
    [second, "[scheduled] check CI again"],
  ]);
});

test("revert previews and restores files through the engine; a failed restore rewinds nothing", async () => {
  const reverts = [];
  let fail = false;
  const engine = {
    send: async () => {},
    revertPreview: async ({ keepTurns }) => ({ available: true, files: [{ path: `kept-${keepTurns}.txt`, change: "modify", extra: 1 }] }),
    revert: async (options) => {
      if (fail) throw Object.assign(new Error("could not restore a.txt (EACCES); the conversation was not rewound"), { code: "REWIND_FILES_FAILED" });
      reverts.push(options);
      return { restored: null };
    },
  };
  const h = createHandlers({ createEngineFor: () => engine, codexHome: "/h" });
  const ctx = { emit: () => {} };
  const { thread } = await h["thread/start"]({});
  const { turn: first } = await h["turn/start"]({ threadId: thread.id, input: "one" }, ctx);
  await new Promise((r) => setTimeout(r, 10));
  const { turn: { id: second } } = await h["turn/start"]({ threadId: thread.id, input: "two" }, ctx);
  await new Promise((r) => setTimeout(r, 10));

  const preview = await h["thread/revert/preview"]({ threadId: thread.id, beforeTurnId: second }, ctx);
  assert.deepEqual(preview, { available: true, unavailableReason: null, files: [{ path: "kept-1.txt", change: "modify" }] });
  const repoRoot = join(import.meta.dirname, "..", "..", "..");
  const checked = validateAgainstSchema("v2/ThreadRevertPreviewResponse", preview, { repoRoot });
  assert.equal(checked.ok, true, checked.problems?.join("\n"));
  await assert.rejects(() => h["thread/revert/preview"]({ threadId: thread.id, beforeTurnId: "gone" }, ctx), /unknown turn/);

  fail = true;
  await assert.rejects(() => h["thread/revert"]({ threadId: thread.id, beforeTurnId: second, restoreFiles: true }, ctx), (error) => error.rpcCode === -32600 && /a\.txt/.test(error.message));
  assert.deepEqual(reverts, [], "history is kept");

  fail = false;
  await h["thread/revert"]({ threadId: thread.id, beforeTurnId: second, restoreFiles: true }, ctx);
  await h["thread/revert"]({ threadId: thread.id, beforeTurnId: first.id }, ctx);
  assert.deepEqual(reverts, [{ keepTurns: 1, restoreFiles: true }, { keepTurns: 0, restoreFiles: false }]);
});

/** An engine with exec sessions: `sessions` is what unieai-control would list. */
function execEngine(sessions) {
  const killed = [];
  let hooks = null;
  const { engine, release } = heldEngine({
    execSessions: async ({ ownerSessionId = null } = {}) =>
      sessions.filter((session) => ownerSessionId === null || session.sessionId === ownerSessionId),
    execOutput: async (id) => ({ ...sessions.find((session) => session.id === id), output: "tick 1\ntick 2\n" }),
    execKill: async (id) => {
      const session = sessions.find((entry) => entry.id === id);
      if (!session?.running) return { killed: false };
      session.running = false;
      killed.push(id);
      return { killed: true };
    },
  });
  return {
    killed,
    release,
    hooks: () => hooks,
    factory: (options) => {
      hooks = options;
      return engine;
    },
  };
}

test("an exec session the model left running is a background terminal: items with a process id, list, output, stop", async () => {
  const repoRoot = join(import.meta.dirname, "..", "..", "..");
  const sessions = [
    { sessionId: "rabi-root", id: 1000, cmd: "sleep 120", cwd: "/repo", running: true, startedAt: Date.now() - 5_000, exitCode: null },
    { sessionId: "rabi-root", id: 1001, cmd: "make test", cwd: "/repo", running: false, startedAt: Date.now() - 9_000, exitCode: 0 },
  ];
  const fake = execEngine(sessions);
  const emitted = [];
  const ctx = { emit: (method, params) => emitted.push([method, params]), request: async () => ({}) };
  const h = createHandlers({ createEngineFor: fake.factory, codexHome: "/h" });
  const { thread } = await h["thread/start"]({ cwd: "/repo" }, ctx);
  await h["turn/start"]({ threadId: thread.id, input: "run it in the background" }, ctx);
  const turnId = h._threads.get(thread.id).activeTurn.id;

  fake.hooks().onExecSession({ phase: "start", ...sessions[0] });
  fake.hooks().onExecSession({ phase: "end", ...sessions[1], startedAt: Date.now() - 1_000 });
  const items = emitted.filter(([method, params]) => (method === "item/started" || method === "item/completed") && params.item.type === "commandExecution");
  for (const [method, params] of items) {
    const result = validateAgainstSchema("ServerNotification", { method, params }, { repoRoot });
    assert.equal(result.ok, true, `${method}\n  ${result.problems.join("\n  ")}`);
  }
  assert.deepEqual(
    items.map(([method, params]) => [method, params.threadId, params.turnId, params.item.processId, params.item.source, params.item.status, params.item.exitCode]),
    [
      ["item/started", thread.id, turnId, "1000", "unifiedExecStartup", "inProgress", null],
      ["item/completed", thread.id, turnId, "1001", "unifiedExecStartup", "completed", 0],
    ],
  );

  const listed = await h["thread/backgroundTerminals/list"]({ threadId: thread.id });
  // The ThreadBackgroundTerminal fields (the method is experimental: no generated schema).
  assert.deepEqual(Object.keys(listed.data[0]).sort(), ["command", "cpuPercent", "cwd", "itemId", "osPid", "processId", "rssKb"]);
  assert.deepEqual(listed.data.map((terminal) => [terminal.processId, terminal.command, terminal.itemId]), [["1000", "sleep 120", "exec-session-1000"]]);
  assert.equal(listed.nextCursor, null);

  const output = await h["unieai/exec/output"]({ threadId: thread.id, processId: "1000" });
  assert.deepEqual([output.processId, output.command, output.running, output.output], ["1000", "sleep 120", true, "tick 1\ntick 2\n"]);
  await assert.rejects(() => h["unieai/exec/output"]({ threadId: thread.id, processId: "42" }), /no background terminal 42/);

  assert.deepEqual(await h["thread/backgroundTerminals/terminate"]({ threadId: thread.id, processId: "42" }), { terminated: false });
  assert.deepEqual(await h["thread/backgroundTerminals/terminate"]({ threadId: thread.id, processId: "1000" }), { terminated: true });
  assert.deepEqual(fake.killed, [1000]);
  assert.deepEqual((await h["thread/backgroundTerminals/list"]({ threadId: thread.id })).data, []);
  fake.release();
});

test("cleaning background terminals stops every running exec session of the thread", async () => {
  const sessions = [
    { sessionId: "rabi-root", id: 7, cmd: "npm run dev", cwd: "/repo", running: true },
    { sessionId: "rabi-root", id: 8, cmd: "tail -f log", cwd: "/repo", running: true },
  ];
  const fake = execEngine(sessions);
  const ctx = { emit: () => {}, request: async () => ({}) };
  const h = createHandlers({ createEngineFor: fake.factory, codexHome: "/h" });
  const { thread } = await h["thread/start"]({ cwd: "/repo" }, ctx);
  await h["turn/start"]({ threadId: thread.id, input: "go" }, ctx);
  assert.deepEqual(await h["thread/backgroundTerminals/clean"]({ threadId: thread.id }), {});
  assert.deepEqual(fake.killed, [7, 8]);
  fake.release();
});

test("a thread whose engine has no exec sessions lists none and stops none", async () => {
  const h = createHandlers({ createEngineFor: () => ({ send: async () => ({}) }), codexHome: "/h" });
  const { thread } = await h["thread/start"]({ cwd: "/repo" });
  assert.deepEqual(await h["thread/backgroundTerminals/list"]({ threadId: thread.id }), { data: [], nextCursor: null });
  assert.deepEqual(await h["thread/backgroundTerminals/terminate"]({ threadId: thread.id, processId: "1" }), { terminated: false });
  assert.deepEqual(await h["thread/backgroundTerminals/clean"]({ threadId: thread.id }), {});
});

test("a client reading a thread mid-turn gets the running turn so far, not only finished ones", async () => {
  let release;
  const h = createHandlers({
    createEngineFor: ({ emit }) => ({
      // The engine writes a turn to history only when it ends.
      history: async () => [],
      send: async () => {
        emit("item/reasoning/textDelta", { delta: "**Looking** at it" });
        emit("item/agentMessage/delta", { delta: "Running the " });
        emit("item/agentMessage/delta", { delta: "tests." });
        await new Promise((resolve) => (release = resolve));
        return { text: "" };
      },
    }),
    codexHome: "/h",
  });
  const ctx = { emit() {}, request: async () => ({}) };
  const { thread } = await h["thread/start"]({ cwd: "/repo" }, ctx);
  await h["turn/start"]({ threadId: thread.id, input: [{ type: "text", text: "fix the dates" }] }, ctx);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const read = await h["thread/read"]({ threadId: thread.id, includeTurns: true }, null);
  const turn = read.thread.turns.at(-1);
  assert.equal(turn.status, "inProgress");
  const types = turn.items.map((item) => item.type);
  assert.ok(types.includes("userMessage"), `the user's message is there: ${types}`);
  assert.equal(turn.items.find((item) => item.type === "agentMessage")?.text, "Running the tests.");
  assert.match(turn.items.find((item) => item.type === "reasoning")?.summary.join("") ?? "", /Looking/);
  release();
});

test("a resumed thread reports the approval and effort it runs with, not the resuming window's", async () => {
  const h = createHandlers({ createEngineFor: () => ({ send: async () => ({}), configure: async () => {} }), codexHome: "/h" });
  const ctx = { emit() {}, request: async () => ({}) };
  const started = await h["thread/start"]({ cwd: "/repo", approvalPolicy: "on-request", sandbox: "workspace-write" }, ctx);
  assert.equal(started.approvalPolicy, "on-request");
  assert.equal(started.reasoningEffort, null, "no effort chosen yet: rabi's default");
  const id = started.thread.id;
  // Window A: /permissions → full access, never ask; /model → max effort.
  await h["thread/settings/update"]({ threadId: id, approvalPolicy: "never", sandboxPolicy: { type: "dangerFullAccess" }, effort: "max" }, ctx);
  // Window B resumes it with its own config's defaults.
  const resumed = await h["thread/resume"]({ threadId: id, excludeTurns: true }, ctx);
  assert.equal(resumed.approvalPolicy, "never", "it never asks, so it must not read on-request");
  assert.equal(resumed.reasoningEffort, "max");
  assert.equal(resumed.sandbox.type, "dangerFullAccess");
  // A resume that asks for asking again gets it, and says so.
  const again = await h["thread/resume"]({ threadId: id, excludeTurns: true, approvalPolicy: "untrusted" }, ctx);
  assert.equal(again.approvalPolicy, "untrusted");
});

test("thread/start takes config.toml's effort from the config override, and reports it", async () => {
  const configured = [];
  const h = createHandlers({ createEngineFor: () => ({ send: async () => ({}), configure: async (c) => configured.push(c) }), codexHome: "/h" });
  const ctx = { emit() {}, request: async () => ({}) };
  const started = await h["thread/start"]({ cwd: "/repo", config: { model_reasoning_effort: "xhigh" } }, ctx);
  assert.equal(started.reasoningEffort, "xhigh");
  const resumed = await h["thread/resume"]({ threadId: started.thread.id, excludeTurns: true }, ctx);
  assert.equal(resumed.reasoningEffort, "xhigh", "a resume that names none keeps the thread's");
  const raised = await h["thread/resume"]({ threadId: started.thread.id, excludeTurns: true, config: { model_reasoning_effort: "max" } }, ctx);
  assert.equal(raised.reasoningEffort, "max");
  const title = await h["thread/start"]({ cwd: "/repo", ephemeral: true, sandbox: "read-only", config: { model_reasoning_effort: "xhigh" } }, ctx);
  assert.equal(title.reasoningEffort, null, "a one-shot title thread does not think");
});

test("a resume that changes -s / -a names the profile in force and reaches a live engine", async () => {
  const configured = [];
  const h = createHandlers({
    createEngineFor: () => ({ send: async () => ({}), configure: async (c) => configured.push(c) }),
    codexHome: "/h",
  });
  const ctx = { emit() {}, request: async () => ({}) };
  const started = await h["thread/start"]({ cwd: "/repo", permissions: ":workspace", approvalPolicy: "on-request" }, ctx);
  const id = started.thread.id;
  await h["turn/start"]({ threadId: id, input: "hi" }, ctx);
  await new Promise((resolve) => setTimeout(resolve, 10));
  const resumed = await h["thread/resume"]({ threadId: id, excludeTurns: true, permissions: ":danger-full-access", approvalPolicy: "never", approvalsReviewer: "user" }, ctx);
  assert.equal(resumed.sandbox.type, "dangerFullAccess");
  assert.equal(resumed.approvalPolicy, "never");
  assert.equal(resumed.activePermissionProfile.id, ":danger-full-access", "the profile named is the one reported");
  assert.deepEqual(configured, [{ effort: null, permissions: true }], "a live engine is told to re-apply permissions");
});

test("a resumed profile survives a restart, even when the resume names only the profile", async () => {
  const { createThreadStore } = await import("./unieai-thread-store.mjs");
  const dir = mkdtempSync(join(tmpdir(), "uac-profile-"));
  const path = join(dir, "threads.json");
  const ctx = { emit() {}, request: async () => ({}) };
  const engine = () => ({ send: async () => ({}), configure: async () => {} });
  const h1 = createHandlers({ createEngineFor: engine, codexHome: "/h", threadStore: createThreadStore(path) });
  const started = await h1["thread/start"]({ cwd: "/repo", permissions: ":workspace", approvalPolicy: "on-request" }, ctx);
  const id = started.thread.id;
  await h1["turn/start"]({ threadId: id, input: "hi" }, ctx);
  await new Promise((r) => setTimeout(r, 10));
  await h1["thread/settings/update"]({ threadId: id, sandboxPolicy: { type: "dangerFullAccess" }, approvalPolicy: "never" }, ctx);
  // The profile alone, no -s / -a: nothing in `wanted`, still a change.
  const resumed = await h1["thread/resume"]({ threadId: id, excludeTurns: true, permissions: ":danger-full-access" }, ctx);
  assert.equal(resumed.activePermissionProfile.id, ":danger-full-access");
  const h2 = createHandlers({ createEngineFor: engine, codexHome: "/h", threadStore: createThreadStore(path) });
  const again = await h2["thread/resume"]({ threadId: id, excludeTurns: true }, ctx);
  assert.equal(again.activePermissionProfile.id, ":danger-full-access", "the profile it named is still its own after a restart");
  assert.equal(again.approvalPolicy, "never");
});

test("a resume that names only -s reports the profile that sandbox is", async () => {
  const h = createHandlers({ createEngineFor: () => ({ send: async () => ({}), configure: async () => {} }), codexHome: "/h" });
  const ctx = { emit() {}, request: async () => ({}) };
  const started = await h["thread/start"]({ cwd: "/repo", permissions: ":danger-full-access", approvalPolicy: "never" }, ctx);
  const resumed = await h["thread/resume"]({ threadId: started.thread.id, excludeTurns: true, sandbox: "read-only" }, ctx);
  assert.equal(resumed.sandbox.type, "readOnly");
  assert.equal(resumed.activePermissionProfile.id, ":read-only", "the sandbox in force is the one named");
});
