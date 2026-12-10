// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * fake-app-server.mjs — a stand-in for the uac app server, for the side
 * panel's unit and end-to-end tests. Not shipped behaviour: tests only.
 *
 * It speaks the real wire: the server half of ../app-server/ws.mjs (the
 * upgrade, unmasked server frames, masked client frames decoded), one
 * JSON-RPC message per text frame, `initialize` then `initialized`, negative
 * ids for its own requests, `serverRequest/resolved` after an answer. Who
 * drives a thread is decided by the real ../app-server/unieai-thread-clients.mjs,
 * with `capabilities.unieaiWatchOnly` honoured and confirmed in the
 * `initialize` result as server.mjs does. With `watchOnly: false` it is a
 * server from before that capability: the capability is ignored, the result
 * has no `unieaiWatchOnly`, and a resuming client becomes the driver of a
 * thread nobody drives.
 *
 * The engine is scripted by the turn's text:
 *   "APPROVE <command>"  asks item/commandExecution/requestApproval, then runs it or not; as
 *                        uac does, the item runs it as `bash -lc '<command>'`, the approval
 *                        names the command alone, and its itemId is the item's
 *   "AUTHFAIL"           the gateway refuses the sign-in: the `error` notification and a
 *                        failed turn, in the shape uac 0.0.49 sends for a 401
 *   "ASK"                asks item/tool/requestUserInput
 *   "SLOW <ms>"          streams a delta every 100 ms for <ms>, until interrupted
 *   "BIG"                a command whose output is 2 MB
 *   "BROWSE <url>"       calls the browser MCP server's navigate and get_text
 *                        through `browse(threadId, url)` (the test supplies it)
 *   "LOOK"               asks the driving client to run the thread's client tools
 *                        `mcp__unieai_browser__tabs` (use_active) and `…__get_text`
 *                        (`item/tool/call`, as uac asks for `dynamicTools`), and answers
 *                        with the start of the page text
 *   "TOOL <name> <json>" asks the driving client to run the client tool
 *                        `mcp__unieai_browser__<name>` with the JSON arguments (as LOOK does)
 *   "SAY <text>"         answers <text> as is ("\n" in it is a new line)
 *   "RUN <cmd> => <out>" a command that prints <out>; "FAILRUN" the same, exit code 1
 *   "EDIT <path> +a -b"  a file change adding a lines and removing b
 *   "HOLD <ms>"          waits <ms> (or until interrupted) with nothing to show
 *   anything else        answers "echo: <text>" in three deltas
 * A step may be chained with " THEN ": "SLOW 3000 THEN APPROVE touch x".
 * `scripts` maps a whole message to `{ name?, steps }`: the turn shows the
 * message as typed and runs `steps` (and names the thread), for pictures of
 * the panel that read like real use.
 *
 * As uac 0.0.49 does, the turn's whole input text is the user message (a
 * `<browser_context>` block after the person's text included); the script is
 * read from the text before that block, and the block is kept in
 * `turn.context`. `threadConfig: true` answers `unieaiThreadConfig` and
 * `unieaiClientToolImages` in `initialize` as a server that takes thread/start
 * `config` does; `mcpServers` is what `config/read` reports.
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createThreadClients } from "../app-server/unieai-thread-clients.mjs";
import { serveJsonOverUnixSocket } from "../app-server/ws.mjs";

const sleep = (ms, signal) =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });

/**
 * Start the fake on `socketPath` (on Windows a loopback port with a token,
 * stamped beside the path like the real server).
 * @param {{ socketPath: string, models?: object[], browse?: (threadId: string, url: string) => Promise<string>, scripts?: Record<string, { name?: string, steps: string }>, loopback?: boolean, watchOnly?: boolean }} options
 */
export async function startFakeAppServer({ socketPath, models = null, browse = null, scripts = {}, loopback = process.platform === "win32", watchOnly = true, threadConfig = false, mcpServers = {} } = {}) {
  mkdirSync(path.dirname(socketPath), { recursive: true });
  rmSync(socketPath, { force: true });
  const threads = new Map();
  const received = [];
  const contexts = new Set();
  const token = loopback ? randomUUID() : null;

  const notify = (thread, method, params) => thread.clients.emit(method, { threadId: thread.id, ...params });

  const runStep = async (thread, turn, step) => {
    const signal = turn.abort.signal;
    const item = (type, extra) => ({ type, id: randomUUID(), ...extra });
    const command = (text, output, status = "completed") => {
      const started = item("commandExecution", { command: text, cwd: thread.cwd, status: "inProgress", aggregatedOutput: null, exitCode: null });
      notify(thread, "item/started", { turnId: turn.id, item: started });
      const finish = (final = status) => {
        const done = { ...started, status: final === "failedExit" ? "completed" : final, aggregatedOutput: output, exitCode: final === "completed" ? 0 : 1 };
        turn.items.push(done);
        notify(thread, "item/completed", { turnId: turn.id, item: done });
      };
      finish.id = started.id;
      return finish;
    };
    const say = async (text) => {
      const message = item("agentMessage", { text: "" });
      notify(thread, "item/started", { turnId: turn.id, item: message });
      const parts = [text.slice(0, Math.ceil(text.length / 3)), text.slice(Math.ceil(text.length / 3), Math.ceil((2 * text.length) / 3)), text.slice(Math.ceil((2 * text.length) / 3))];
      for (const delta of parts) {
        if (signal.aborted) break;
        notify(thread, "item/agentMessage/delta", { turnId: turn.id, itemId: message.id, delta });
        await sleep(20, signal);
      }
      const done = { ...message, text };
      turn.items.push(done);
      notify(thread, "item/completed", { turnId: turn.id, item: done });
    };

    let match;
    if ((match = /^APPROVE (.+)$/s.exec(step))) {
      const finish = command(`bash -lc '${match[1].replace(/'/g, "'\\''")}'`, "");
      let answer;
      try {
        answer = await thread.clients.request("item/commandExecution/requestApproval", {
          threadId: thread.id,
          turnId: turn.id,
          itemId: finish.id,
          startedAtMs: Date.now(),
          approvalId: `call-${++thread.calls}`,
          reason: "needs your approval",
          command: match[1],
          cwd: thread.cwd,
          environmentId: null,
          parsedCmd: [],
        });
      } catch {
        answer = { decision: "decline" };
      }
      turn.decisions.push(answer?.decision ?? "decline");
      const ran = answer?.decision === "accept" || answer?.decision === "acceptForSession";
      finish(ran ? "completed" : "declined");
      await say(ran ? `ran ${match[1]}` : `did not run ${match[1]}`);
      return;
    }
    const tool = async (name, args) => {
      const finish = command(`mcp__unieai_browser__${name}`, null);
      let response;
      try {
        response = await thread.clients.request("item/tool/call", { threadId: thread.id, turnId: turn.id, callId: randomUUID(), namespace: null, tool: `mcp__unieai_browser__${name}`, arguments: args }, { signal });
      } catch (error) {
        response = { contentItems: [{ type: "inputText", text: `client refused: ${error.message}` }], success: false };
      }
      turn.toolCalls.push({ tool: name, arguments: args, response });
      finish();
      return response;
    };
    if ((match = /^TOOL (\w+)(?: (.+))?$/s.exec(step))) {
      await tool(match[1], match[2] ? JSON.parse(match[2]) : {});
      return;
    }
    if (step === "LOOK") {
      const handed = await tool("tabs", { action: "use_active" });
      const text = await tool("get_text", {});
      const words = (response) => (response?.contentItems ?? []).map((part) => part.text ?? "").join(" ").replace(/\s+/g, " ").trim();
      await say(handed?.success === false ? `could not look: ${words(handed).slice(0, 200)}` : `I see: ${words(text).slice(0, 300)}`);
      return;
    }
    if (step === "AUTHFAIL") {
      turn.error = { message: "Internal error: turn failed: 401 terminated" };
      notify(thread, "error", { error: turn.error, willRetry: false, turnId: turn.id });
      return;
    }
    if (step === "ASK") {
      let answer;
      try {
        answer = await thread.clients.request("item/tool/requestUserInput", {
          threadId: thread.id,
          turnId: turn.id,
          itemId: randomUUID(),
          questions: [{ id: "q1", header: "Pick", question: "Which colour?", isOther: true, options: [{ label: "red", description: null }, { label: "blue", description: null }] }],
          isBlocking: true,
          autoResolutionMs: null,
        });
      } catch {
        answer = null;
      }
      await say(`you said ${JSON.stringify(answer?.answers ?? null)}`);
      return;
    }
    if ((match = /^SLOW (\d+)$/.exec(step))) {
      const message = item("agentMessage", { text: "" });
      notify(thread, "item/started", { turnId: turn.id, item: message });
      const until = Date.now() + Number(match[1]);
      let text = "";
      while (Date.now() < until && !signal.aborted) {
        text += ".";
        notify(thread, "item/agentMessage/delta", { turnId: turn.id, itemId: message.id, delta: "." });
        await sleep(100, signal);
      }
      notify(thread, "item/completed", { turnId: turn.id, item: { ...message, text } });
      return;
    }
    if (step === "BIG") {
      command("cat big.txt", "x".repeat(2 * 1024 * 1024))();
      await say("printed a big file");
      return;
    }
    if ((match = /^BROWSE (\S+)$/.exec(step))) {
      const finish = command("unieai_browser.navigate", null);
      let summary;
      try {
        summary = browse ? await browse(thread.id, match[1]) : "no browser";
      } catch (error) {
        summary = `browser failed: ${error.message}`;
      }
      finish();
      // An empty summary says nothing, so a script's own SAY steps carry the text.
      if (summary) await say(summary);
      return;
    }
    if ((match = /^SAY (.+)$/s.exec(step))) {
      await say(match[1].replace(/\\n/g, "\n"));
      return;
    }
    if ((match = /^(FAIL)?RUN (.+?)(?: => (.*))?$/s.exec(step))) {
      const finish = command(match[2], (match[3] ?? "").replace(/\\n/g, "\n"));
      await sleep(30, signal);
      finish(match[1] ? "failedExit" : "completed");
      return;
    }
    if ((match = /^EDIT (\S+) \+(\d+) -(\d+)$/.exec(step))) {
      const lines = ["--- a/" + match[1], "+++ b/" + match[1], "@@ -1 +1 @@", ...Array.from({ length: Number(match[3]) }, (_, index) => `-old ${index + 1}`), ...Array.from({ length: Number(match[2]) }, (_, index) => `+new ${index + 1}`)];
      const change = item("fileChange", { changes: [{ path: match[1], kind: { type: "update", move_path: null }, diff: `${lines.join("\n")}\n` }], status: "inProgress" });
      notify(thread, "item/started", { turnId: turn.id, item: change });
      const done = { ...change, status: "completed" };
      turn.items.push(done);
      notify(thread, "item/completed", { turnId: turn.id, item: done });
      return;
    }
    if ((match = /^HOLD (\d+)$/.exec(step))) {
      await sleep(Number(match[1]), signal);
      return;
    }
    await say(`echo: ${step}`);
  };

  const runTurn = async (thread, turn, text) => {
    // The person's words, before the side panel's context block (which the model would read too).
    const at = text.indexOf("\n\n<browser_context>");
    const spoken = at === -1 ? text : text.slice(0, at);
    turn.context = at === -1 ? null : text.slice(at + 2);
    notify(thread, "thread/status/changed", { status: { type: "active", activeFlags: [] } });
    notify(thread, "turn/started", { turnId: turn.id, turn: { id: turn.id, items: [], itemsView: "notLoaded", status: "inProgress" } });
    const user = { type: "userMessage", id: randomUUID(), content: [{ type: "text", text, text_elements: [] }] };
    turn.items.push(user);
    notify(thread, "item/started", { turnId: turn.id, item: user });
    notify(thread, "item/completed", { turnId: turn.id, item: user });
    const script = Object.hasOwn(scripts, spoken) ? scripts[spoken] : null;
    if (script?.name && thread.name !== script.name) {
      thread.name = script.name;
      notify(thread, "thread/name/updated", { threadName: script.name });
    }
    for (const step of (script?.steps ?? spoken).split(" THEN ")) {
      if (turn.abort.signal.aborted || turn.error) break;
      await runStep(thread, turn, step.trim());
    }
    turn.status = turn.error ? "failed" : "completed";
    turn.completedAt = Math.floor(Date.now() / 1000);
    thread.active = null;
    // As uac does: an interrupted turn still completes with "completed".
    notify(thread, "turn/completed", { turn: { id: turn.id, items: [], itemsView: "notLoaded", status: turn.status, error: turn.error ?? null } });
    notify(thread, "thread/status/changed", { status: { type: "idle" } });
    turn.done();
  };

  const shape = (thread) => ({
    id: thread.id,
    preview: thread.preview,
    cwd: thread.cwd,
    model: thread.model,
    status: thread.active ? { type: "active", activeFlags: [] } : { type: "idle" },
    createdAt: thread.createdAt,
    updatedAt: thread.updatedAt,
    source: "vscode",
    name: thread.name ?? null,
    turns: [],
  });

  const getThread = (threadId) => {
    const thread = threads.get(threadId);
    if (!thread) throw Object.assign(new Error(`unknown thread: ${threadId}`), { rpcCode: -32602 });
    return thread;
  };

  const handlers = {
    initialize(params, ctx) {
      ctx.name = params?.clientInfo?.name ?? null;
      const result = { userAgent: "fake-app-server/0.0.0", codexHome: "/fake", platformFamily: "unix", platformOs: "macos" };
      const extra = threadConfig ? { unieaiThreadConfig: ["mcp_servers"], unieaiClientToolImages: true } : {};
      if (!watchOnly) return { ...result, ...extra };
      if (params?.capabilities?.unieaiWatchOnly === true) ctx.watchOnly = true;
      return { ...result, unieaiWatchOnly: Boolean(ctx.watchOnly), ...extra };
    },
    "config/read"() {
      return { config: { mcp_servers: mcpServers } };
    },
    initialized() {
      return null;
    },
    "thread/list"(params) {
      const all = [...threads.values()].sort((a, b) => b.updatedAt - a.updatedAt);
      const limit = Math.min(Number(params?.limit) || 25, 200);
      const offset = Number(params?.cursor ?? 0) || 0;
      return { data: all.slice(offset, offset + limit).map(shape), nextCursor: offset + limit < all.length ? String(offset + limit) : null, backwardsCursor: null };
    },
    "thread/start"(params, ctx) {
      const now = Math.floor(Date.now() / 1000);
      const thread = { id: randomUUID(), cwd: params?.cwd, model: params?.model ?? "fake-default", effort: params?.effort ?? null, sandbox: params?.sandbox ?? null, approvalPolicy: params?.approvalPolicy ?? null, dynamicTools: params?.dynamicTools ?? null, config: params?.config ?? null, preview: "", createdAt: now, updatedAt: now, turns: [], active: null, calls: 0 };
      thread.clients = createThreadClients({ threadId: thread.id });
      thread.clients.attach(ctx, { drive: "claim" });
      threads.set(thread.id, thread);
      ctx.emit("thread/started", { thread: shape(thread) });
      return { thread: shape(thread), model: thread.model, cwd: thread.cwd, approvalPolicy: thread.approvalPolicy, sandbox: { type: thread.sandbox }, reasoningEffort: thread.effort };
    },
    "thread/resume"(params, ctx) {
      const thread = getThread(params?.threadId);
      thread.clients.attach(ctx, { drive: true });
      return { thread: shape(thread), model: thread.model, cwd: thread.cwd, approvalPolicy: thread.approvalPolicy, sandbox: { type: thread.sandbox }, reasoningEffort: thread.effort };
    },
    "thread/unsubscribe"(params, ctx) {
      threads.get(params?.threadId)?.clients.detach(ctx);
      return { status: "unsubscribed" };
    },
    "turn/start"(params, ctx) {
      const thread = getThread(params?.threadId);
      if (thread.active) throw Object.assign(new Error("cannot start a turn while a turn is running"), { rpcCode: -32600 });
      thread.clients.attach(ctx, { drive: "claim" });
      const text = (params?.input ?? []).filter((part) => part?.type === "text").map((part) => part.text).join("\n");
      if (!thread.preview) thread.preview = text.slice(0, 120);
      thread.updatedAt = Math.floor(Date.now() / 1000);
      let done;
      const turn = { id: randomUUID(), items: [], status: "inProgress", startedAt: Math.floor(Date.now() / 1000), completedAt: null, abort: new AbortController(), decisions: [], toolCalls: [], context: null, finished: new Promise((resolve) => (done = resolve)) };
      turn.done = done;
      thread.turns.push(turn);
      thread.active = turn;
      setImmediate(() => runTurn(thread, turn, text));
      return { turn: { id: turn.id, items: [], itemsView: "notLoaded", status: "inProgress", error: null } };
    },
    "turn/steer"(params, ctx) {
      const thread = getThread(params?.threadId);
      thread.clients.attach(ctx, { drive: "claim" });
      const text = (params?.input ?? []).filter((part) => part?.type === "text").map((part) => part.text).join("\n");
      thread.steers = [...(thread.steers ?? []), text];
      return { turnId: thread.active?.id ?? null };
    },
    "turn/interrupt"(params) {
      const thread = getThread(params?.threadId);
      thread.active?.abort.abort();
      return {};
    },
    "thread/turns/list"(params) {
      const thread = getThread(params?.threadId);
      const turns = [...thread.turns].reverse();
      const limit = Math.min(Number(params?.limit) || 10, 50);
      const offset = Number(params?.cursor ?? 0) || 0;
      return { data: turns.slice(offset, offset + limit).map((turn) => ({ id: turn.id, status: turn.status, items: turn.items, startedAt: turn.startedAt, completedAt: turn.completedAt })), nextCursor: offset + limit < turns.length ? String(offset + limit) : null };
    },
    "model/list"() {
      return { data: models ?? [{ id: "fake-default", model: "fake-default", displayName: "Fake default", isDefault: true, hidden: false, supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }], defaultReasoningEffort: "low" }, { id: "fake-hidden", model: "fake-hidden", displayName: "Hidden", hidden: true }], nextCursor: null };
    },
  };

  const transport = serveJsonOverUnixSocket({
    socketPath,
    loopback,
    authToken: token,
    onConnection: (conn) => {
      const pending = new Map();
      let nextId = -1;
      const ctx = {
        name: null,
        closed: false,
        emit: (method, params) => conn.send({ method, params }),
        request: (method, params, { signal = null, onId = null } = {}) =>
          new Promise((resolve, reject) => {
            const id = nextId--;
            pending.set(id, { resolve, reject });
            signal?.addEventListener("abort", () => {
              if (pending.delete(id)) reject(new Error("answered by another client"));
            }, { once: true });
            onId?.(id);
            if (!conn.send({ id, method, params })) {
              pending.delete(id);
              resolve({ decision: "decline" });
            }
          }),
      };
      contexts.add(ctx);
      conn.onMessage(async (message) => {
        if (message?.id !== undefined && !message.method && pending.has(message.id)) {
          const waiter = pending.get(message.id);
          pending.delete(message.id);
          if (message.error) waiter.reject(new Error(message.error.message));
          else waiter.resolve(message.result ?? {});
          return;
        }
        if (typeof message?.method !== "string") return;
        received.push({ client: ctx.name, watchOnly: Boolean(ctx.watchOnly), method: message.method, params: message.params ?? {} });
        if (message.id === undefined) {
          handlers[message.method]?.(message.params ?? {}, ctx);
          return;
        }
        const handler = Object.hasOwn(handlers, message.method) ? handlers[message.method] : null;
        if (!handler) {
          conn.send({ id: message.id, error: { code: -32601, message: `unknown method: ${message.method}` } });
          return;
        }
        try {
          conn.send({ id: message.id, result: (await handler(message.params ?? {}, ctx)) ?? null });
        } catch (error) {
          conn.send({ id: message.id, error: { code: error.rpcCode ?? -32603, message: error.message } });
        }
      });
      conn.onClose(() => {
        ctx.closed = true;
        contexts.delete(ctx);
        for (const thread of threads.values()) thread.clients.detach(ctx);
        for (const { reject } of pending.values()) reject(new Error("the client disconnected"));
        pending.clear();
      });
    },
  });
  const sockets = new Set();
  transport.server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await transport.listen();
  if (loopback) writeFileSync(`${socketPath}.json`, JSON.stringify({ pid: process.pid, port: transport.port(), token }), { mode: 0o600 });

  return {
    socketPath,
    received,
    threads,
    /** Name (clientInfo.name) of the client driving `threadId`, or null. */
    driverOf: (threadId) => threads.get(threadId)?.clients.driver?.name ?? null,
    /** Names of the clients subscribed to `threadId`. */
    subscribersOf: (threadId) => (threads.get(threadId)?.clients.subscribers() ?? []).map((ctx) => ctx.name),
    /** Names of the connected clients. */
    clients: () => [...contexts].map((ctx) => ctx.name),
    /** Drop every connection, as a server that crashed or was replaced would. */
    dropConnections: () => {
      for (const socket of sockets) socket.destroy();
    },
    close: async () => {
      for (const thread of threads.values()) thread.active?.abort.abort();
      for (const socket of sockets) socket.destroy();
      await transport.close();
      rmSync(socketPath, { force: true });
      if (loopback) rmSync(`${socketPath}.json`, { force: true });
    },
  };
}
