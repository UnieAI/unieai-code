// Copyright (c) 2026 UnieAI. All rights reserved.
// The native host relay against a fake extension on in-memory streams and real socket clients.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, renameSync, statSync } from "node:fs";
import path from "node:path";
import { startHost, originFromArgs, writeJsonAtomic } from "./host.mjs";
import { hostsDir, socketEndpoint } from "./paths.mjs";
import { BROWSER_VERSION, MAX_HOST_TO_EXTENSION_BYTES, PROTOCOL } from "./protocol.mjs";
import { fakeExtension, socketClient, tempDir } from "./test-helpers.mjs";

let nextPid = 4_100_000;
const EXT_HELLO = { type: "hello", protocol: PROTOCOL, extension: { id: "pihcajjedfmkcahgjkkfjhjblhifehjj", version: BROWSER_VERSION, browser: { name: "Chrome", version: "158" } } };

async function setup(t, { hello = true, home = null, grace = 3000 } = {}) {
  const temp = tempDir();
  const ext = fakeExtension();
  const host = await startHost({ home: home ?? temp.dir, origin: "chrome-extension://pihcajjedfmkcahgjkkfjhjblhifehjj/", input: ext.input, output: ext.output, pid: nextPid++, extensionGraceMs: grace });
  const clients = [];
  t.after(async () => {
    for (const client of clients) client.close();
    await host.close("test over");
    temp.cleanup();
  });
  if (hello) {
    ext.send(EXT_HELLO);
    assert.deepEqual(await ext.next((m) => m.type === "hello_ack"), { type: "hello_ack", protocol: PROTOCOL, host: { pid: nextPid - 1, version: BROWSER_VERSION }, features: ["panel"] });
  }
  const connect = async (info = { name: "test", version: "1", pid: 1, label: "repo" }) => {
    const client = socketClient(host.endpoint);
    clients.push(client);
    await client.connected;
    client.send({ type: "hello", protocol: PROTOCOL, client: info });
    client.ack = await client.next((m) => m.type === "hello_ack");
    return client;
  };
  return { home: home ?? temp.dir, ext, host, connect };
}

test("registry and socket are private, and hello goes both ways", async (t) => {
  const { home, ext, host, connect } = await setup(t);
  if (process.platform === "win32") {
    // No file modes there: the files sit in the user's profile, the endpoint is a named pipe.
    assert.match(host.endpoint, /^\\\\\.\\pipe\\unieai-[0-9a-f]{16}$/);
  } else {
    assert.equal(statSync(hostsDir(home)).mode & 0o777, 0o700);
    assert.equal(statSync(host.registryPath).mode & 0o777, 0o600);
    assert.equal(statSync(host.endpoint).mode & 0o777, 0o600);
  }
  const entry = JSON.parse(readFileSync(host.registryPath, "utf8"));
  assert.equal(entry.protocol, PROTOCOL);
  assert.equal(entry.hostVersion, BROWSER_VERSION);
  assert.equal(entry.endpoint, host.endpoint);
  assert.equal(entry.origin, "chrome-extension://pihcajjedfmkcahgjkkfjhjblhifehjj/");
  assert.deepEqual(entry.extension, { id: "pihcajjedfmkcahgjkkfjhjblhifehjj", version: BROWSER_VERSION, browser: { name: "Chrome", version: "158" }, protocol: PROTOCOL });
  assert.ok(Date.parse(entry.startedAt));

  const client = await connect({ name: "codex-mcp-client", version: "1", pid: 77, label: "my-repo", allowOrigins: ["https://example.com", "*.test"] });
  assert.equal(client.ack.sessionId, "s1");
  assert.equal(client.ack.protocol, PROTOCOL);
  assert.deepEqual(client.ack.extension, entry.extension);
  assert.deepEqual(await ext.next((m) => m.type === "session_open"), {
    type: "session_open",
    session: "s1",
    client: { name: "codex-mcp-client", version: "1", label: "my-repo", allowOrigins: ["https://example.com", "*.test"] },
  });
  assert.deepEqual(JSON.parse(readFileSync(host.registryPath, "utf8")).sessions, [{ id: "s1", label: "my-repo", name: "codex-mcp-client", pid: 77 }]);
  const second = await connect();
  assert.equal(second.ack.sessionId, "s2");
  assert.deepEqual((await ext.next((m) => m.type === "session_open")).client.allowOrigins, []);
});

test("sessions opened before the extension's hello are announced when it arrives", async (t) => {
  const { ext, connect } = await setup(t, { hello: false });
  const client = await connect();
  assert.equal(client.ack.extension, null);
  assert.ok(await ext.none((m) => m.type === "session_open"));
  ext.send(EXT_HELLO);
  assert.equal((await ext.next((m) => m.type === "session_open")).session, client.ack.sessionId);
});

test("requests route by session and id, and answers go back to the right client", async (t) => {
  const { ext, connect } = await setup(t);
  const a = await connect();
  const b = await connect();
  a.send({ type: "request", id: 1, method: "tabs.list", params: {} });
  b.send({ type: "request", id: 1, method: "page.navigate", params: { url: "https://example.com" } });
  const forA = await ext.next((m) => m.type === "request" && m.session === a.ack.sessionId);
  const forB = await ext.next((m) => m.type === "request" && m.session === b.ack.sessionId);
  assert.deepEqual(forA, { type: "request", session: "s1", id: 1, method: "tabs.list", params: {} });
  assert.deepEqual(forB, { type: "request", session: "s2", id: 1, method: "page.navigate", params: { url: "https://example.com" } });

  ext.send({ type: "response", session: "s2", id: 1, result: { url: "https://example.com/" } });
  ext.send({ type: "response", session: "s1", id: 1, error: { code: "no_tab", message: "No tab yet." } });
  ext.send({ type: "response", session: "s9", id: 1, result: { lost: true } });
  assert.deepEqual(await b.next((m) => m.type === "response"), { type: "response", id: 1, result: { url: "https://example.com/" } });
  assert.deepEqual(await a.next((m) => m.type === "response"), { type: "response", id: 1, error: { code: "no_tab", message: "No tab yet." } });
  assert.ok(await a.none((m) => m.type === "response"), "a second answer for a finished id is dropped");

  ext.send({ type: "event", session: "s1", event: "dialog", data: { type: "confirm" } });
  ext.send({ type: "event", session: null, event: "extension_stopping", data: {} });
  assert.deepEqual(await a.next((m) => m.type === "event" && m.event === "dialog"), { type: "event", event: "dialog", data: { type: "confirm" } });
  assert.ok(await b.none((m) => m.event === "dialog"));
  await a.next((m) => m.event === "extension_stopping");
  await b.next((m) => m.event === "extension_stopping");
});

test("a request before hello is refused, and one too large for Chrome is not forwarded", async (t) => {
  const { host, ext, connect } = await setup(t);
  const raw = socketClient(host.endpoint);
  t.after(() => raw.close());
  await raw.connected;
  raw.send({ type: "request", id: 1, method: "tabs.list" });
  assert.equal((await raw.next((m) => m.type === "response")).error.code, "invalid_params");

  const client = await connect();
  client.send({ type: "request", id: 2, method: "page.type", params: { text: "x".repeat(MAX_HOST_TO_EXTENSION_BYTES) } });
  const refused = await client.next((m) => m.type === "response");
  assert.equal(refused.id, 2);
  assert.equal(refused.error.code, "invalid_params");
  assert.match(refused.error.message, /too large/);
  assert.ok(await ext.none((m) => m.type === "request"));
  client.send({ type: "request", id: 3, method: "page.type", params: { text: "x".repeat(MAX_HOST_TO_EXTENSION_BYTES - 200) } });
  assert.equal((await ext.next((m) => m.type === "request")).id, 3, "just under the limit still goes through");
});

test("a cancel reaches the extension for a request in flight; unknown and finished ids are ignored", async (t) => {
  const { ext, connect } = await setup(t);
  const client = await connect();
  client.send({ type: "request", id: 5, method: "page.navigate", params: {} });
  await ext.next((m) => m.type === "request" && m.id === 5);
  client.send({ type: "cancel", id: 5 });
  assert.deepEqual(await ext.next((m) => m.type === "cancel"), { type: "cancel", session: "s1", id: 5 });
  client.send({ type: "cancel", id: 5 });
  client.send({ type: "cancel", id: 99 });
  assert.ok(await ext.none((m) => m.type === "cancel"));
  ext.send({ type: "response", session: "s1", id: 5, result: { late: true } });
  assert.ok(await client.none((m) => m.type === "response"), "the late answer to a cancelled request is dropped");

  client.send({ type: "request", id: 6, method: "tabs.list", params: {} });
  await ext.next((m) => m.type === "request" && m.id === 6);
  ext.send({ type: "response", session: "s1", id: 6, result: { tabs: [] } });
  await client.next((m) => m.type === "response" && m.id === 6);
  client.send({ type: "cancel", id: 6 });
  assert.ok(await ext.none((m) => m.type === "cancel"), "a cancel for a finished request is not forwarded");
});

test("a client that goes away closes its session in the extension", async (t) => {
  const { ext, host, connect } = await setup(t);
  const client = await connect();
  await ext.next((m) => m.type === "session_open");
  client.close();
  assert.deepEqual(await ext.next((m) => m.type === "session_close"), { type: "session_close", session: "s1" });
  assert.deepEqual(host.sessions(), []);
});

test("without the extension's hello, requests answer extension_unavailable after the grace period", async (t) => {
  const { connect } = await setup(t, { hello: false, grace: 100 });
  const client = await connect();
  client.send({ type: "request", id: 1, method: "tabs.list", params: {} });
  const answer = await client.next((m) => m.type === "response");
  assert.equal(answer.error.code, "extension_unavailable");
});

test("an extension on another protocol is reported, with what to do", async (t) => {
  const { ext, connect } = await setup(t, { hello: false });
  ext.send({ ...EXT_HELLO, protocol: PROTOCOL + 1 });
  await ext.next((m) => m.type === "hello_ack");
  const client = await connect();
  client.send({ type: "request", id: 1, method: "tabs.list", params: {} });
  const answer = await client.next((m) => m.type === "response");
  assert.equal(answer.error.code, "extension_unavailable");
  assert.match(answer.error.message, /Rabi for Chrome extension speaks browser protocol 2.*update whichever/s);
  assert.ok(await ext.none((m) => m.type === "request"));
});

test("when stdin ends the host closes and removes its socket and registry file", async (t) => {
  const { ext, host, connect } = await setup(t);
  const client = await connect();
  const closed = new Promise((resolve) => client.socket.on("close", resolve));
  ext.end();
  assert.equal(await host.closed, "stdin ended");
  await closed;
  assert.equal(existsSync(host.registryPath), false);
  assert.equal(existsSync(host.endpoint), false);
});

test("a home too deep for a socket path listens in the private temp fallback (on Windows a pipe, as always)", async (t) => {
  const temp = tempDir();
  t.after(temp.cleanup);
  const home = path.join(temp.dir, "a-rather-long-directory-name-for-the-home".repeat(2));
  const { host, connect } = await setup(t, { home });
  assert.equal(host.endpoint, socketEndpoint(home, nextPid - 1).endpoint);
  if (process.platform === "win32") {
    // A pipe name does not grow with the home, so there is nothing to fall back from.
    assert.equal(socketEndpoint(home, nextPid - 1).fallback, false);
  } else {
    assert.equal(socketEndpoint(home, nextPid - 1).fallback, true);
    assert.equal(statSync(path.dirname(host.endpoint)).mode & 0o777, 0o700);
  }
  const client = await connect();
  assert.equal(client.ack.sessionId, "s1");
});

test("the origin Chrome passes is picked out of the host's arguments", () => {
  assert.equal(originFromArgs(["chrome-extension://abc/", "--parent-window=12"]), "chrome-extension://abc/");
  assert.equal(originFromArgs([]), null);
});

test("a registry write retries a rename that a reader blocks, and leaves no temporary file when it gives up", (t) => {
  const temp = tempDir();
  t.after(temp.cleanup);
  const file = path.join(temp.dir, "1.json");
  const busy = (times) => {
    let left = times;
    return (from, to) => {
      if (left-- > 0) throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
      renameSync(from, to);
    };
  };
  writeJsonAtomic(file, { a: 1 }, { rename: busy(3) });
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { a: 1 });
  assert.throws(() => writeJsonAtomic(file, { a: 2 }, { rename: busy(99), attempts: 3 }), /operation not permitted/);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { a: 1 });
  assert.deepEqual(readdirSync(temp.dir), ["1.json"]);
});
