// Copyright (c) 2026 UnieAI. All rights reserved.
// The app-server client against the fake server (real wire format) and a raw socket that checks the frames.
import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import path from "node:path";
import { fnv1a64 } from "../app-server/unieai-local-endpoint.mjs";
import { acceptKey, decodeFrames, encodeFrame, parseUpgrade } from "../app-server/ws.mjs";
import { AppServerError, connectAppServer, dialTargetFor, encodeClientFrame, uacSocketPath } from "./app-server-client.mjs";
import { startFakeAppServer } from "./fake-app-server.mjs";
import { tempDir } from "./test-helpers.mjs";

const IS_WINDOWS = process.platform === "win32";

/** A loopback port nothing listens on. */
async function closedPort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test("the socket path is the TUI's: <home>/uac/app-server.sock, or a short per-home name when that is too long", () => {
  assert.equal(uacSocketPath("/home/ada/.unieai", { platform: "linux" }), "/home/ada/.unieai/uac/app-server.sock");
  const deep = `/home/ada/${"x".repeat(100)}/.unieai`;
  assert.equal(uacSocketPath(deep, { platform: "linux", tmp: "/tmp", env: { USER: "ada" } }), `/tmp/unieai-uac-ada/${fnv1a64(deep)}.sock`);
  assert.equal(uacSocketPath(deep, { platform: "linux", tmp: "/tmp", env: {} }), `/tmp/unieai-uac-user/${fnv1a64(deep)}.sock`);
});

test("on Windows the dial target comes from the stamp's port and token; without a stamp there is none", () => {
  const stamp = () => ({ port: 51234, token: "t0k" });
  assert.deepEqual(dialTargetFor("C:\\Users\\ada\\.unieai\\uac\\app-server.sock", { platform: "win32", readStamp: stamp }), { host: "127.0.0.1", port: 51234, token: "t0k" });
  assert.equal(dialTargetFor("C:\\x.sock", { platform: "win32", readStamp: () => null }), null);
  assert.deepEqual(dialTargetFor("/s.sock", { platform: "darwin" }), { path: "/s.sock" });
});

test("client frames are masked, and every length encoding round-trips", () => {
  for (const size of [0, 125, 126, 65_535, 65_536, 300_000]) {
    const text = "y".repeat(size);
    const frame = encodeClientFrame(text);
    assert.equal(frame[1] & 0x80, 0x80, `mask bit for ${size}`);
    const { frames, rest } = decodeFrames(frame);
    assert.equal(rest.length, 0);
    assert.equal(frames[0].data.toString(), text);
  }
});

test("handshake, requests, notifications and a server request over the fake server", async (t) => {
  const temp = tempDir();
  const socketPath = path.join(temp.dir, "s.sock");
  const server = await startFakeAppServer({ socketPath });
  const notes = [];
  const asked = [];
  const client = await connectAppServer({
    target: dialTargetFor(socketPath),
    clientInfo: { name: "panel-test", version: "1" },
    onNotification: (method, params) => notes.push({ method, params }),
    onRequest: (request) => asked.push(request),
  });
  t.after(async () => {
    client.close();
    await server.close();
    temp.cleanup();
  });
  assert.equal(client.initializeResult.userAgent, "fake-app-server/0.0.0");
  const init = server.received.find((entry) => entry.method === "initialize");
  assert.deepEqual(init.params.capabilities, { experimentalApi: true });
  for (let i = 0; i < 100 && !server.received.some((entry) => entry.method === "initialized"); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(server.received.some((entry) => entry.method === "initialized"));

  const started = await client.request("thread/start", { cwd: temp.dir });
  const turn = await client.request("turn/start", { threadId: started.thread.id, input: [{ type: "text", text: "APPROVE touch x", text_elements: [] }] });
  assert.ok(turn.turn.id);
  for (let i = 0; i < 100 && !asked.length; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(asked[0].method, "item/commandExecution/requestApproval");
  assert.ok(asked[0].id < 0, "server request ids are negative");
  client.respond(asked[0].id, { decision: "accept" });
  for (let i = 0; i < 200 && !notes.some((n) => n.method === "turn/completed"); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(notes.some((n) => n.method === "serverRequest/resolved" && n.params.requestId === asked[0].id));
  assert.ok(notes.some((n) => n.method === "item/agentMessage/delta"));
  assert.equal(server.threads.get(started.thread.id).turns[0].decisions[0], "accept");

  await assert.rejects(client.request("config/read", {}), (error) => error instanceof AppServerError && error.code === "server_error" && error.rpcCode === -32601);
});

test("a large answer arrives whole; a ping is answered with a pong", async (t) => {
  const temp = tempDir();
  const socketPath = path.join(temp.dir, "raw.sock");
  let pong = null;
  const big = "z".repeat(3 * 1024 * 1024);
  const raw = net.createServer((socket) => {
    let buffer = Buffer.alloc(0);
    let upgraded = false;
    let carry = { opcode: null, chunks: [] };
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (!upgraded) {
        const end = buffer.indexOf("\r\n\r\n");
        if (end < 0) return;
        const { key } = parseUpgrade(buffer.subarray(0, end).toString());
        buffer = buffer.subarray(end + 4);
        upgraded = true;
        socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acceptKey(key)}\r\n\r\n`);
      }
      // Every client frame must be masked.
      if (buffer.length >= 2) assert.equal(buffer[1] & 0x80, 0x80);
      const decoded = decodeFrames(buffer, carry);
      buffer = decoded.rest;
      carry = decoded.carry;
      for (const frame of decoded.frames) {
        if (frame.opcode === 0xa) pong = frame.data.toString();
        if (frame.opcode !== 0x1) continue;
        const message = JSON.parse(frame.data.toString());
        if (message.method === "initialize") socket.write(encodeFrame(JSON.stringify({ id: message.id, result: { userAgent: "raw/1" } })));
        if (message.method === "big") {
          socket.write(encodeFrame("hello", { opcode: 0x9 }));
          // Sent in two fragments, the way a server may.
          const body = Buffer.from(JSON.stringify({ id: message.id, result: { big } }));
          const half = Math.floor(body.length / 2);
          const first = encodeFrame(body.subarray(0, half), { opcode: 0x1 });
          first[0] &= 0x7f;
          socket.write(first);
          socket.write(encodeFrame(body.subarray(half), { opcode: 0x0 }));
        }
      }
    });
  });
  // Node on Windows cannot listen on a socket path (only named pipes), so the server there is on loopback, as the uac server is.
  await new Promise((resolve) => (IS_WINDOWS ? raw.listen(0, "127.0.0.1", resolve) : raw.listen(socketPath, resolve)));
  const target = IS_WINDOWS ? { host: "127.0.0.1", port: raw.address().port } : { path: socketPath };
  const client = await connectAppServer({ target, clientInfo: { name: "t", version: "1" } });
  t.after(() => {
    client.close();
    raw.close();
    temp.cleanup();
  });
  const result = await client.request("big", {});
  assert.equal(result.big.length, big.length);
  // The pong is written before the answer is handled, but reaches the server on its own schedule (over TCP, often after).
  for (let i = 0; i < 100 && pong === null; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(pong, "hello");
});

test("no server answers server_not_running; a closed connection fails what was in flight", async (t) => {
  const temp = tempDir();
  t.after(() => temp.cleanup());
  const nothing = IS_WINDOWS ? { host: "127.0.0.1", port: await closedPort() } : { path: path.join(temp.dir, "none.sock") };
  await assert.rejects(connectAppServer({ target: nothing, clientInfo: { name: "t", version: "1" } }), (error) => error.code === "server_not_running");
  await assert.rejects(connectAppServer({ target: null, clientInfo: { name: "t", version: "1" } }), (error) => error.code === "server_not_running");

  const socketPath = path.join(temp.dir, "s.sock");
  const server = await startFakeAppServer({ socketPath });
  let closedWith = null;
  const client = await connectAppServer({ target: dialTargetFor(socketPath), clientInfo: { name: "t", version: "1" }, onClose: (reason) => (closedWith = reason) });
  const started = await client.request("thread/start", { cwd: temp.dir });
  await client.request("turn/start", { threadId: started.thread.id, input: [{ type: "text", text: "SLOW 5000", text_elements: [] }] });
  const inFlight = client.request("thread/list", {}, { timeoutMs: 0 });
  server.dropConnections();
  await inFlight.then(() => {}, () => {});
  for (let i = 0; i < 100 && closedWith === null; i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(closedWith);
  assert.equal(client.open, false);
  await assert.rejects(client.request("thread/list", {}), (error) => error.code === "server_disconnected");
  await server.close();
});

test("over loopback the stamp's bearer token is sent; a wrong one is server_unauthorized", async (t) => {
  const temp = tempDir();
  const socketPath = path.join(temp.dir, "s.sock");
  const server = await startFakeAppServer({ socketPath, loopback: true });
  t.after(async () => {
    await server.close();
    temp.cleanup();
  });
  const target = dialTargetFor(socketPath, { platform: "win32" });
  assert.ok(target?.port > 0 && target.token, "the stamp names a port and a token");
  const client = await connectAppServer({ target, clientInfo: { name: "t", version: "1" } });
  assert.equal(client.initializeResult.userAgent, "fake-app-server/0.0.0");
  client.close();
  await assert.rejects(connectAppServer({ target: { ...target, token: "wrong" }, clientInfo: { name: "t", version: "1" } }), (error) => error.code === "server_unauthorized");
  await assert.rejects(connectAppServer({ target: { ...target, token: null }, clientInfo: { name: "t", version: "1" } }), (error) => error.code === "server_unauthorized");
});
