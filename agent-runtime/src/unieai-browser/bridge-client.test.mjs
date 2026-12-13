// Copyright (c) 2026 UnieAI. All rights reserved.
// The MCP server's client of the native host: discovery, lazy connect, cancel, reconnect.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createBridge, listHosts, pidAlive } from "./bridge-client.mjs";
import { startHost } from "./host.mjs";
import { hostsDir } from "./paths.mjs";
import { BROWSER_VERSION, NO_HOST_MESSAGE, PROTOCOL } from "./protocol.mjs";
import { fakeExtension, tempDir } from "./test-helpers.mjs";

const EXT_HELLO = { type: "hello", protocol: PROTOCOL, extension: { id: "pihcajjedfmkcahgjkkfjhjblhifehjj", version: BROWSER_VERSION, browser: { name: "Chrome", version: "158" } } };

/** A host whose registry pid is a live process (the bridge skips dead ones). */
async function liveHost(t, home, pid = process.pid) {
  const ext = fakeExtension();
  const host = await startHost({ home, input: ext.input, output: ext.output, pid });
  t.after(() => host.close("test over"));
  ext.send(EXT_HELLO);
  await ext.next((m) => m.type === "hello_ack");
  return { ext, host };
}

/** Answer every request with `answer(request)` (undefined: no answer). */
function serve(ext, answer) {
  let stopped = false;
  (async () => {
    while (!stopped) {
      let request;
      try {
        // Short waits, so a stopped loop leaves no timer keeping the test process alive.
        request = await ext.next((m) => m.type === "request", 100);
      } catch {
        continue;
      }
      const result = answer(request);
      if (result !== undefined) ext.send({ type: "response", session: request.session, id: request.id, ...result });
    }
  })();
  return () => (stopped = true);
}

test("with no live host the error tells the model how to fix it", async (t) => {
  const temp = tempDir();
  t.after(temp.cleanup);
  const bridge = createBridge({ home: temp.dir });
  await assert.rejects(bridge.request("tabs.list"), (error) => error.code === "extension_unavailable" && error.message === NO_HOST_MESSAGE);
  assert.match(NO_HOST_MESSAGE, /Open Chrome/);
  assert.match(NO_HOST_MESSAGE, /unieai browser status/);
});

test("registry entries of dead hosts are dropped and their files deleted, but never a non-socket file", async (t) => {
  const temp = tempDir();
  t.after(temp.cleanup);
  const dir = hostsDir(temp.dir);
  mkdirSync(dir, { recursive: true });
  let deadPid = 4_190_000;
  while (pidAlive(deadPid)) deadPid++;
  const notASocket = path.join(temp.dir, "precious.txt");
  writeFileSync(notASocket, "keep me");
  writeFileSync(path.join(dir, `${deadPid}.json`), JSON.stringify({ pid: deadPid, endpoint: notASocket, startedAt: new Date().toISOString() }));
  writeFileSync(path.join(dir, "garbage.json"), "{");
  assert.deepEqual(listHosts({ home: temp.dir }), []);
  assert.equal(existsSync(path.join(dir, `${deadPid}.json`)), false);
  assert.equal(existsSync(notASocket), true);
});

test("the bridge connects on the first request, says hello, and matches answers by id", async (t) => {
  const temp = tempDir();
  t.after(temp.cleanup);
  const { ext } = await liveHost(t, temp.dir);
  const client = { name: "codex-mcp-client", version: "9", label: "repo", allowOrigins: ["https://a.test"] };
  const bridge = createBridge({ home: temp.dir, client });
  t.after(() => bridge.close());
  assert.equal(bridge.state, null, "nothing is dialled before the first request");
  const stop = serve(ext, (request) => ({ result: { echo: request.method, params: request.params } }));
  t.after(stop);
  const [one, two] = await Promise.all([bridge.request("tabs.list", { a: 1 }), bridge.request("session.info", { b: 2 })]);
  assert.deepEqual(one, { echo: "tabs.list", params: { a: 1 } });
  assert.deepEqual(two, { echo: "session.info", params: { b: 2 } });
  const opened = await ext.next((m) => m.type === "session_open");
  assert.deepEqual(opened.client, { name: "codex-mcp-client", version: "9", label: "repo", allowOrigins: ["https://a.test"] });
  assert.equal(bridge.state.sessionId, opened.session);
});

test("errors from the extension keep their code and message", async (t) => {
  const temp = tempDir();
  t.after(temp.cleanup);
  const { ext } = await liveHost(t, temp.dir);
  const bridge = createBridge({ home: temp.dir });
  t.after(() => bridge.close());
  t.after(serve(ext, () => ({ error: { code: "no_tab", message: "No tab is open in this session yet." } })));
  await assert.rejects(bridge.request("page.snapshot"), { code: "no_tab", message: "No tab is open in this session yet." });
});

test("an aborted request is cancelled in the browser, and the next one works", async (t) => {
  const temp = tempDir();
  t.after(temp.cleanup);
  const { ext } = await liveHost(t, temp.dir);
  const bridge = createBridge({ home: temp.dir });
  t.after(() => bridge.close());
  t.after(serve(ext, (request) => (request.method === "slow" ? undefined : { result: { ok: true } })));

  const controller = new AbortController();
  const slow = bridge.request("slow", {}, { signal: controller.signal });
  await new Promise((resolve) => setTimeout(resolve, 50));
  controller.abort();
  await assert.rejects(slow, { code: "cancelled" });
  const cancel = await ext.next((m) => m.type === "cancel");
  assert.equal(cancel.session, bridge.state.sessionId);
  assert.deepEqual(await bridge.request("fast"), { ok: true });

  const already = new AbortController();
  already.abort();
  await assert.rejects(bridge.request("fast", {}, { signal: already.signal }), { code: "cancelled" });
});

test("a request that times out is cancelled in the browser too", async (t) => {
  const temp = tempDir();
  t.after(temp.cleanup);
  const { ext } = await liveHost(t, temp.dir);
  const bridge = createBridge({ home: temp.dir });
  t.after(() => bridge.close());
  t.after(serve(ext, () => undefined));
  await assert.rejects(bridge.request("slow", {}, { timeoutMs: 100 }), (error) => error.code === "timeout" && /slow/.test(error.message));
  await ext.next((m) => m.type === "cancel");
});

test("after the host goes away, requests in flight fail and the next request finds the new host", async (t) => {
  const temp = tempDir();
  t.after(temp.cleanup);
  const first = await liveHost(t, temp.dir);
  const bridge = createBridge({ home: temp.dir });
  t.after(() => bridge.close());
  const stopFirst = serve(first.ext, (request) => (request.method === "hang" ? undefined : { result: { host: 1 } }));
  assert.deepEqual(await bridge.request("x"), { host: 1 });
  const hanging = bridge.request("hang");
  await first.ext.next((m) => m.type === "request" && m.method === "hang").catch(() => {});
  first.ext.end();
  await first.host.closed;
  stopFirst();
  await assert.rejects(hanging, { code: "extension_unavailable" });
  await assert.rejects(bridge.request("x"), { code: "extension_unavailable" }, "no host is running in between");

  const second = await liveHost(t, temp.dir);
  t.after(serve(second.ext, () => ({ result: { host: 2 } })));
  assert.deepEqual(await bridge.request("x"), { host: 2 });
});

test("the newest host is used, and UNIEAI_BROWSER_HOST pins one", async (t) => {
  const temp = tempDir();
  t.after(temp.cleanup);
  const older = await liveHost(t, temp.dir, process.ppid);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const newer = await liveHost(t, temp.dir, process.pid);
  t.after(serve(older.ext, () => ({ result: { host: "older" } })));
  t.after(serve(newer.ext, () => ({ result: { host: "newer" } })));
  assert.deepEqual(listHosts({ home: temp.dir }).map((entry) => entry.pid), [process.pid, process.ppid]);

  const plain = createBridge({ home: temp.dir });
  t.after(() => plain.close());
  assert.deepEqual(await plain.request("x"), { host: "newer" });
  const pinned = createBridge({ home: temp.dir, env: { UNIEAI_BROWSER_HOST: String(process.ppid) } });
  t.after(() => pinned.close());
  assert.deepEqual(await pinned.request("x"), { host: "older" });
  const missing = createBridge({ home: temp.dir, env: { UNIEAI_BROWSER_HOST: "1" } });
  await assert.rejects(missing.request("x"), (error) => error.code === "extension_unavailable" && /UNIEAI_BROWSER_HOST/.test(error.message));
});
