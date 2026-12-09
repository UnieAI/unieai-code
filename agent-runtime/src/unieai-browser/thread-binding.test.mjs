// Copyright (c) 2026 UnieAI. All rights reserved.
// A browser session knows its agent thread, and a panel's thread reaches the browser that started it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { createThreadClients } from "../app-server/unieai-thread-clients.mjs";
import { isBrowserServer, withBrowserThread } from "../unieai-rabi/unieai-mcp-servers.mjs";
import { preferThreadHost } from "./bridge-client.mjs";
import { startHost } from "./host.mjs";
import { runMcpServer } from "./mcp-server.mjs";
import { BROWSER_VERSION, MCP_SERVER_NAME, PROTOCOL } from "./protocol.mjs";
import { fakeExtension, tempDir } from "./test-helpers.mjs";

test("the uac server tells the browser MCP server its thread, and only that server", () => {
  const servers = [
    { name: "unieai_studio", type: "http", url: "https://x", headers: [] },
    { name: MCP_SERVER_NAME, command: "/usr/bin/node", args: ["/a/unieai-browser.mjs", "mcp"], env: [{ name: "UNIEAI_HOME", value: "/h" }, { name: "UNIEAI_BROWSER_THREAD", value: "stale" }] },
    { name: "browser", command: "/usr/local/bin/unieai", args: ["browser", "mcp"], env: [] },
    { name: "other", command: "/bin/tool", args: ["mcp"], env: [] },
  ];
  const bound = withBrowserThread(servers, "t-123");
  assert.deepEqual(bound[1].env, [{ name: "UNIEAI_HOME", value: "/h" }, { name: "UNIEAI_BROWSER_THREAD", value: "t-123" }]);
  assert.deepEqual(bound[2].env, [{ name: "UNIEAI_BROWSER_THREAD", value: "t-123" }]);
  assert.equal(bound[0], servers[0]);
  assert.equal(bound[3], servers[3]);
  assert.equal(withBrowserThread(servers, null), servers);
  assert.equal(isBrowserServer({ name: "x", command: "/n", args: ["/p/unieai-browser.mjs", "install"] }), false);
});

test("an MCP server picks the host whose panel started its thread, else keeps the newest first", () => {
  const hosts = [{ pid: 3, threads: [] }, { pid: 2, threads: ["t-1"] }, { pid: 1 }];
  assert.deepEqual(preferThreadHost(hosts, "t-1").map((h) => h.pid), [2, 3, 1]);
  assert.deepEqual(preferThreadHost(hosts, "t-9").map((h) => h.pid), [3, 2, 1]);
  assert.deepEqual(preferThreadHost(hosts, null).map((h) => h.pid), [3, 2, 1]);
});

test("UNIEAI_BROWSER_THREAD travels from the MCP server through the host to the extension's session", { skip: process.platform === "win32" ? "unix sockets" : false }, async (t) => {
  const temp = tempDir();
  const ext = fakeExtension();
  // The MCP server only dials hosts whose pid is alive.
  const host = await startHost({ home: temp.dir, input: ext.input, output: ext.output, pid: process.pid });
  ext.send({ type: "hello", protocol: PROTOCOL, extension: { id: "pihcajjedfmkcahgjkkfjhjblhifehjj", version: BROWSER_VERSION, browser: null } });
  await ext.next((m) => m.type === "hello_ack");
  const input = new PassThrough();
  const output = new PassThrough();
  const done = runMcpServer({ input, output, env: { UNIEAI_BROWSER_THREAD: "019a-thread" }, home: temp.dir, cwd: temp.dir, log: () => {} });
  t.after(async () => {
    input.end();
    await done;
    await host.close("test over");
    temp.cleanup();
  });
  input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "tabs", arguments: { action: "list" } } })}\n`);
  const opened = await ext.next((m) => m.type === "session_open", 5000);
  assert.equal(opened.client.thread, "019a-thread");
  const request = await ext.next((m) => m.type === "request");
  ext.send({ type: "response", session: request.session, id: request.id, result: { tabs: [], currentTabId: null } });
});

test("a watch-only client never becomes a thread's driver, even when nobody drives it", () => {
  const clients = createThreadClients({ threadId: "t" });
  const watcher = { watchOnly: true, emit() {}, request: async () => ({ decision: "accept" }) };
  const tui = { emit() {}, request: async () => ({}) };
  clients.attach(watcher, { drive: true });
  assert.equal(clients.driver, null);
  clients.attach(watcher, { drive: "claim" });
  assert.equal(clients.driver, null);
  clients.attach(tui, { drive: true });
  assert.equal(clients.driver, tui);
  clients.detach(tui);
  clients.attach(watcher, { drive: true });
  assert.equal(clients.driver, null);
  assert.deepEqual(clients.subscribers(), [watcher]);
});
