// Copyright (c) 2026 UnieAI. All rights reserved.
// The MCP server against a fake bridge: negotiation, errors, tool results, cancellation, stdio.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { BridgeError } from "./bridge-client.mjs";
import { createMcpServer, negotiateVersion, runMcpServer, RPC } from "./mcp-server.mjs";
import { BROWSER_VERSION, MCP_PROTOCOL_VERSIONS } from "./protocol.mjs";
import { ERROR_CODE_META, PAGE_CONTENT_MARKER } from "./tool-format.mjs";
import { TOOLS } from "./tools/index.mjs";

/** A bridge that records requests and answers from `answers[method]` (a value, an error, or a function). */
function fakeBridge(answers = {}) {
  const calls = [];
  return {
    calls,
    async request(method, params, options = {}) {
      calls.push({ method, params, options });
      const answer = answers[method];
      if (typeof answer === "function") return answer(params, options);
      if (answer instanceof Error) throw answer;
      if (answer === undefined) throw new BridgeError("internal", `no fake answer for ${method}`);
      return answer;
    },
    close() {},
  };
}

const server = (bridge, extra = {}) => createMcpServer({ ctx: { bridge, cwd: "/work/repo", home: "/home/.unieai" }, ...extra });
const call = (mcp, name, args, id = 1) => mcp.handle({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
const text = (response) => response.result.content.map((block) => block.text).join("\n");

test("initialize answers the client's version when spoken, else the newest", async () => {
  const mcp = server(fakeBridge());
  for (const version of MCP_PROTOCOL_VERSIONS) {
    const response = await mcp.handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: version, capabilities: {}, clientInfo: { name: "x", version: "1" } } });
    assert.equal(response.result.protocolVersion, version);
  }
  const future = await mcp.handle({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "2099-01-01" } });
  assert.equal(future.result.protocolVersion, "2025-06-18");
  assert.deepEqual(future.result.capabilities, { tools: {} });
  assert.deepEqual(future.result.serverInfo, { name: "unieai-browser", version: BROWSER_VERSION });
  assert.match(future.result.instructions, /navigate.*snapshot or find.*refs.*new snapshot/s);
  assert.match(future.result.instructions, /name tabs by their title and elements by their visible text/);
  assert.equal(negotiateVersion(undefined), "2025-06-18");
});

test("the client's name becomes the session's name", async () => {
  const seen = [];
  const mcp = server(fakeBridge(), { onClientInfo: (info) => seen.push(info.name) });
  await mcp.handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", clientInfo: { name: "codex-mcp-client", version: "1" } } });
  assert.deepEqual(seen, ["codex-mcp-client"]);
});

test("unknown methods, bad requests and notifications", async () => {
  const mcp = server(fakeBridge());
  assert.deepEqual(await mcp.handle({ jsonrpc: "2.0", id: 7, method: "resources/list" }), { jsonrpc: "2.0", id: 7, error: { code: RPC.methodNotFound, message: "Method not found: resources/list" } });
  assert.equal((await mcp.handle({ id: 8, method: "ping" })).error.code, RPC.invalidRequest);
  assert.equal((await mcp.handle([{ jsonrpc: "2.0", id: 1, method: "ping" }])).error.code, RPC.invalidRequest);
  assert.equal(await mcp.handle({ jsonrpc: "2.0", method: "notifications/initialized" }), null);
  assert.equal(await mcp.handle({ jsonrpc: "2.0", method: "notifications/whatever" }), null);
  assert.equal(await mcp.handle({ jsonrpc: "2.0", id: 3, result: {} }), null, "a response from the client is not answered");
  assert.deepEqual(await mcp.handle({ jsonrpc: "2.0", id: 9, method: "ping" }), { jsonrpc: "2.0", id: 9, result: {} });
});

test("tools/list shows every tool with a flat schema, annotations and a short description, inside the size budget", async () => {
  const { result } = await server(fakeBridge()).handle({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.deepEqual(result.tools.map((tool) => tool.name), TOOLS.map((tool) => tool.name));
  assert.deepEqual(result.tools.map((tool) => tool.name).slice(0, 3), ["tabs", "navigate", "handle_dialog"]);
  assert.equal(new Set(result.tools.map((tool) => tool.name)).size, result.tools.length);
  for (const tool of result.tools) {
    assert.equal(tool.inputSchema.type, "object");
    assert.equal(JSON.stringify(tool.inputSchema).match(/anyOf|oneOf|allOf|\$ref/), null);
    assert.equal(typeof tool.annotations.readOnlyHint, "boolean");
    if (!tool.annotations.readOnlyHint) assert.equal(tool.annotations.openWorldHint, true);
    assert.ok(tool.description.length < 600);
  }
  // Every session carries this answer in its context whether or not it opens a browser.
  assert.ok(JSON.stringify(result).length < 10_240, `tools/list is ${JSON.stringify(result).length} bytes`);
});

test("an unknown tool is a protocol error; bad arguments and tool failures are isError results", async () => {
  const bridge = fakeBridge({ "page.navigate": new BridgeError("blocked_url", "chrome: pages cannot be opened or controlled; only http and https pages can.") });
  const mcp = server(bridge);
  const unknown = await call(mcp, "teleport", {});
  assert.equal(unknown.error.code, RPC.invalidParams);

  const bad = await call(mcp, "tabs", { action: "explode" });
  assert.equal(bad.result.isError, true);
  assert.equal(bad.result._meta[ERROR_CODE_META], "invalid_params");
  assert.match(text(bad), /"action" must be one of: list, new, select, close/);
  assert.equal((await call(mcp, "handle_dialog", {})).result.isError, true);
  assert.equal(bridge.calls.length, 0, "nothing reaches the browser with bad arguments");

  const blocked = await call(mcp, "navigate", { url: "chrome://settings" });
  assert.equal(blocked.result.isError, true);
  assert.equal(blocked.result._meta[ERROR_CODE_META], "blocked_url");
  assert.equal(text(blocked), "chrome: pages cannot be opened or controlled; only http and https pages can.");

  const thrown = server(fakeBridge({ "tabs.list": () => { throw new TypeError("boom"); } }), { log: Object.assign(() => {}, { warn: () => {} }) });
  const crashed = await call(thrown, "tabs", { action: "list" });
  assert.equal(crashed.result.isError, true);
  assert.equal(crashed.result._meta[ERROR_CODE_META], "internal");
});

test("navigate maps arguments to the extension's params and reports the page", async () => {
  const bridge = fakeBridge({
    "page.navigate": { tabId: 12, openedTab: true, url: "http://127.0.0.1:5000/a.html", title: "Alert\nfixture", status: 200, loading: false, navigated: true, alerts: ["Hello"] },
  });
  const mcp = server(bridge);
  const response = await call(mcp, "navigate", { url: "127.0.0.1:5000/a.html", tab_id: "12", timeout_ms: 999_999 });
  assert.deepEqual(bridge.calls[0].method, "page.navigate");
  assert.deepEqual(bridge.calls[0].params, { url: "127.0.0.1:5000/a.html", action: "goto", tabId: 12, timeoutMs: 120_000 });
  assert.equal(bridge.calls[0].options.timeoutMs, 195_000);
  assert.ok(bridge.calls[0].options.signal instanceof AbortSignal, "the call's signal reaches the bridge");
  assert.equal(
    text(response),
    [
      "Opened tab 12 for it; it is now the current tab.",
      "Loaded http://127.0.0.1:5000/a.html (HTTP 200).",
      "Page: Alert fixture",
      "URL: http://127.0.0.1:5000/a.html",
      'The page showed an alert, dismissed: "Hello"',
    ].join("\n"),
  );
  assert.ok(!text(response).includes(PAGE_CONTENT_MARKER), "no page content follows, so no content marker");
  const missing = await call(mcp, "navigate", {});
  assert.equal(missing.result.isError, true);
  assert.match(text(missing), /needs a url/);
  await call(mcp, "navigate", { action: "back" });
  assert.deepEqual(bridge.calls.at(-1).params, { action: "back", timeoutMs: 30_000 });
});

test("tabs and handle_dialog render what the extension answers", async () => {
  const bridge = fakeBridge({
    "tabs.list": { tabs: [{ tabId: 3, url: "https://a.test/", title: "A", current: true, shared: false }, { tabId: 4, url: "https://b.test/", title: "B", current: false, shared: true }], currentTabId: 3 },
    "tabs.close": { closed: true, released: false, currentTabId: 3 },
    "page.handleDialog": { handled: true, type: "confirm", message: "Proceed?", url: "https://a.test/", title: "yes", navigated: false },
  });
  const mcp = server(bridge);
  assert.equal(text(await call(mcp, "tabs", { action: "list" })), "2 tabs in this session; tab 3 is current:\n[3] (current) A — https://a.test/\n[4] (shared by the user) B — https://b.test/");
  assert.equal(text(await call(mcp, "tabs", { action: "close", tab_id: 4 })), "Closed tab 4.\nTab 3 is now the current tab.");
  assert.match(text(await call(mcp, "tabs", { action: "select" })), /needs tab_id/);
  const answered = await call(mcp, "handle_dialog", { accept: "true", prompt_text: "x" });
  assert.deepEqual(bridge.calls.at(-1).params, { accept: true, promptText: "x" });
  assert.equal(text(answered), 'Accepted the confirm dialog "Proceed?".\nPage: yes\nURL: https://a.test/');
});

test("a cancelled tools/call aborts the bridge request and gets no response", async () => {
  let seenSignal = null;
  const bridge = fakeBridge({
    "page.navigate": (params, { signal }) =>
      new Promise((_, reject) => {
        seenSignal = signal;
        signal.addEventListener("abort", () => reject(new BridgeError("cancelled", "The request was cancelled.")));
      }),
  });
  const mcp = server(bridge);
  const pending = call(mcp, "navigate", { url: "https://slow.test/" }, 41);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(await mcp.handle({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 41, reason: "user" } }), null);
  assert.equal(await pending, null);
  assert.equal(seenSignal.aborted, true);
  assert.equal(await mcp.handle({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 999 } }), null, "an unknown id is ignored");
});

test("over stdio: one JSON-RPC message per line, parse errors answered, exits when stdin ends", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const lines = [];
  let buffered = "";
  output.on("data", (chunk) => {
    buffered += chunk;
    const parts = buffered.split("\n");
    buffered = parts.pop();
    lines.push(...parts.filter(Boolean).map((line) => JSON.parse(line)));
  });
  const bridge = fakeBridge({ "tabs.list": { tabs: [], currentTabId: null } });
  const done = runMcpServer({ input, output, bridge, home: "/nowhere", cwd: "/work/repo", log: Object.assign(() => {}, { warn: () => {} }) });
  input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } })}\n{oops\n`);
  input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "tabs", arguments: { action: "list" } } })}\n`);
  await new Promise((resolve) => setTimeout(resolve, 50));
  input.end();
  await done;
  assert.equal(lines.find((m) => m.id === 1).result.protocolVersion, "2024-11-05");
  assert.equal(lines.find((m) => m.id === null).error.code, RPC.parseError);
  assert.equal(lines.find((m) => m.id === 2).result.content[0].text, "No tabs in this session yet. Use navigate with a URL to open one.");
});
