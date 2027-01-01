// Copyright (c) 2026 UnieAI. All rights reserved.
/** Remote Control when something on the way goes and comes back. */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startRemoteRelay } from "../remote-relay/unieai-remote-relay.mjs";
import { createRemoteBridge } from "./unieai-remote-bridge.mjs";
import { createRemoteClient, parsePairingLink } from "./unieai-remote-client.mjs";

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, what, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await wait(20);
  }
}

/** A network in front of the relay whose host or browser side can be cut. */
async function network(target) {
  const live = new Set();
  const net = { down: { host: false, client: false }, expire: null };
  const server = createServer((req, res) => {
    const side = req.url.includes("/host/") ? "host" : "client";
    if (net.down[side]) return req.socket.destroy();
    if (net.expire && req.url.endsWith(net.expire)) {
      net.expire = null;
      res.writeHead(401, { "content-type": "application/json" });
      return res.end('{"error":{"code":"invalid_token","message":"expired"}}');
    }
    const entry = { side, res };
    live.add(entry);
    const up = httpRequest(new URL(req.url, target), { method: req.method, headers: req.headers }, (answer) => {
      res.writeHead(answer.statusCode, answer.headers);
      answer.pipe(res);
      answer.on("error", () => res.destroy());
    });
    up.on("error", () => res.destroy());
    res.on("close", () => {
      live.delete(entry);
      up.destroy();
    });
    req.pipe(up);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  net.relayUrl = `http://127.0.0.1:${server.address().port}/api/remote`;
  net.cut = (side) => {
    for (const entry of [...live]) if (entry.side === side) entry.res.destroy();
  };
  net.close = () => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  };
  return net;
}

async function setup(t) {
  const home = mkdtempSync(join(tmpdir(), "remote-recovery-"));
  const signIn = (email) =>
    writeFileSync(join(home, "unieai.json"), JSON.stringify({ account: "rabi", studio_url: "https://rabi.example.test", access_token: "key", email }));
  signIn("a@example.test");
  const relay = await startRemoteRelay({ validateHost: async () => "rabi:u1" });
  const net = await network(relay.url);
  const bridges = [];
  const newBridge = (answers = {}) => {
    const attached = new Set();
    const handlers = {
      "thread/list": async () => ({ data: [{ id: "t1" }] }),
      "thread/read": async () => ({ thread: { id: "t1" } }),
      ...answers,
      _attach: (_id, ctx) => attached.add(ctx),
      _detach: (ctx) => attached.delete(ctx),
    };
    const bridge = createRemoteBridge({ handlers, codexHome: home, env: {} });
    bridges.push(bridge);
    return Object.assign(bridge, { tell: (method, params) => attached.forEach((ctx) => ctx.emit(method, params)) });
  };
  const phones = [];
  const pair = async (bridge) => {
    const { link } = await bridge.start({ relayUrl: net.relayUrl, webUrl: "http://web.test/remote" });
    const host = parsePairingLink(link);
    const phone = { states: [], notes: [] };
    phone.client = createRemoteClient({
      host,
      psk: host.psk,
      onState: (state, detail) => phone.states.push(typeof detail === "string" ? `${state}:${detail}` : state),
      onNotification: (method) => phone.notes.push(method),
    });
    phone.last = () => phone.states.at(-1);
    phones.push(phone);
    await phone.client.connect();
    return phone;
  };
  t.after(async () => {
    for (const phone of phones) await phone.client.close();
    for (const bridge of bridges) await bridge.close();
    await net.close();
    await relay.close();
    rmSync(home, { recursive: true, force: true });
  });
  return { home, net, newBridge, pair, signIn };
}

test("a browser says it is connected again once the computer's network is back", async (t) => {
  const { net, newBridge, pair } = await setup(t);
  const bridge = newBridge();
  const phone = await pair(bridge);
  await phone.client.request("thread/read", { threadId: "t1" });
  net.down.host = true;
  net.cut("host");
  await until(() => phone.last() === "host-offline", "the browser to see the computer offline");
  bridge.tell("turn/started", {});
  net.down.host = false;
  await until(() => phone.last() === "ready", "the browser to be ready again");
  await until(() => phone.notes.length === 1, "what it missed");
});

test("a browser says it is connected again once its own network is back", async (t) => {
  const { net, newBridge, pair } = await setup(t);
  const phone = await pair(newBridge());
  net.down.client = true;
  net.cut("client");
  await until(() => phone.last() === "connecting", "the browser to notice");
  net.down.client = false;
  await until(() => phone.last() === "ready", "the browser to be ready again");
});

test("a restarted server turns Remote Control back on, and browsers find it", async (t) => {
  const { newBridge, pair } = await setup(t);
  let answer;
  const first = newBridge({ "thread/list": () => new Promise((resolve) => (answer = resolve)) });
  const phone = await pair(first);
  const asked = phone.client.request("thread/list", {});
  asked.catch(() => {});
  await until(() => answer, "the request to reach the first server");
  await first.close();
  await until(() => phone.last() === "host-offline", "the browser to see the computer offline, not stopped");
  const second = newBridge();
  assert.equal(second.restore(), true);
  await until(() => phone.last() === "ready", "the browser to be ready again");
  await assert.rejects(asked, /try again/, "what the first server never answered is refused, not left waiting");
  assert.ok(phone.states.includes("reset"), "the page is told to read the thread again");
  assert.deepEqual((await phone.client.request("thread/list", {})).data, [{ id: "t1" }]);
});

test("stopping refuses requests at once and lasts across a restart; starting brings browsers back", async (t) => {
  const { home, net, newBridge, pair } = await setup(t);
  const bridge = newBridge();
  const phone = await pair(bridge);
  await bridge.stop();
  await until(() => phone.last() === "closed", "the browser to see it stopped");
  await assert.rejects(phone.client.request("thread/list", {}), /stopped on the computer/);
  assert.equal(JSON.parse(readFileSync(join(home, "remote-control/state.json"), "utf8")).enabled, false);
  assert.equal(newBridge().restore(), false);
  await bridge.start({ relayUrl: net.relayUrl, webUrl: "http://web.test/remote" });
  await until(() => phone.last() === "ready", "the browser to be ready again");
});

test("a browser whose relay session expired joins again", async (t) => {
  const { net, newBridge, pair } = await setup(t);
  const phone = await pair(newBridge());
  net.expire = "/client/stream";
  net.cut("client");
  await until(() => phone.states.includes("reset"), "the browser to notice");
  assert.deepEqual((await phone.client.request("thread/list", {})).data, [{ id: "t1" }]);
  assert.equal(phone.last(), "ready");
});

test("Remote Control is not turned back on for another account", async (t) => {
  const { newBridge, pair, signIn } = await setup(t);
  const first = newBridge();
  await pair(first);
  await first.close();
  signIn("b@example.test");
  assert.equal(newBridge().restore(), false);
});

test("a revoked browser's requests are refused", async (t) => {
  const { newBridge, pair } = await setup(t);
  const bridge = newBridge();
  const phone = await pair(bridge);
  bridge.revoke({ all: true });
  await until(() => phone.last() === "error:unknown_device", "the browser to be told");
  await assert.rejects(phone.client.request("thread/list", {}), /unknown_device/);
});

test("a phone moves a conversation by naming it, and nothing else gets through", async (t) => {
  const { newBridge, pair } = await setup(t);
  const asked = [];
  const answer = (name, result) => async (params) => (asked.push([name, params]), result);
  const phone = await pair(newBridge({
    "unieai/cloud/preview": answer("preview", { ok: true, name: "app" }),
    "unieai/cloud/send": answer("send", { state: "sending" }),
    "unieai/cloud/status": answer("status", { state: "ready" }),
    "unieai/cloud/run": answer("run", { lines: [] }),
  }));
  const { methods } = await phone.client.request("initialize");
  assert.ok(["preview", "send", "status"].every((name) => methods.includes(`unieai/cloud/${name}`)));
  const extra = { cwd: "/etc", account: "someone", text: "pull" };
  assert.deepEqual(await phone.client.request("unieai/cloud/preview", { threadId: "t1", ...extra }), { ok: true, name: "app" });
  assert.deepEqual(await phone.client.request("unieai/cloud/send", { threadId: "t1", prompt: "go on", ...extra }), { state: "sending" });
  assert.deepEqual(await phone.client.request("unieai/cloud/status", { threadId: "t1", ...extra }), { state: "ready" });
  assert.deepEqual(asked, [["preview", { threadId: "t1" }], ["send", { threadId: "t1", prompt: "go on" }], ["status", { threadId: "t1" }]]);
  await assert.rejects(phone.client.request("unieai/cloud/send", { threadId: "t1", prompt: { x: 1 } }), /prompt must be text/);
  await assert.rejects(phone.client.request("unieai/cloud/run", { text: "pull" }), /not available to remote clients/);
});
