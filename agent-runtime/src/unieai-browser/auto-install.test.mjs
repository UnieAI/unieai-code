// Copyright (c) 2026 UnieAI. All rights reserved.
// Setting the bridge up with no terminal step: install --auto, the markers, and the host's part.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { dialTargetFor } from "./app-server-client.mjs";
import { startFakeAppServer } from "./fake-app-server.mjs";
import { afterExtensionHello, startHost } from "./host.mjs";
import { install, status, uninstall } from "./install.mjs";
import { connectedMarkerPath, disabledMarkerPath, installRecordPath, manifestDirsFromEnv, mcpStatePath, MANIFEST_FILE } from "./paths.mjs";
import { BROWSER_VERSION, PROTOCOL } from "./protocol.mjs";
import { fakeExtension, tempDir } from "./test-helpers.mjs";

const OTHER_ID = "abcdefghijklmnopabcdefghijklmnop";
const MAC = { platform: "darwin" };

function fixture(t) {
  const temp = tempDir();
  t.after(temp.cleanup);
  const home = path.join(temp.dir, "home");
  const userHome = path.join(temp.dir, "user");
  mkdirSync(userHome, { recursive: true });
  return { root: temp.dir, home, userHome, manifestDir: path.join(temp.dir, "profile", "NativeMessagingHosts") };
}

const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));

test("UNIEAI_BROWSER_MANIFEST_DIRS stands in for --manifest-dir in install, uninstall and status", (t) => {
  const { root, home, userHome, manifestDir } = fixture(t);
  // A browser data directory that would get a manifest without the variable (on macOS; the
  // variable is read with this machine's path separator, so the test runs on its platform).
  const chrome = path.join(userHome, "Library", "Application Support", "Google", "Chrome");
  mkdirSync(chrome, { recursive: true });
  const second = path.join(root, "second");
  const env = { UNIEAI_BROWSER_MANIFEST_DIRS: [manifestDir, second].join(path.delimiter) };
  assert.deepEqual(manifestDirsFromEnv({ env }), [manifestDir, second]);
  const summary = install({ home, userHome, env });
  assert.deepEqual(summary.manifests.map((entry) => entry.path), [path.join(manifestDir, MANIFEST_FILE), path.join(second, MANIFEST_FILE)]);
  assert.equal(existsSync(path.join(chrome, "NativeMessagingHosts")), false, "the browser's own directory is left alone");
  const record = readJson(installRecordPath(home));
  assert.deepEqual(record.manifestDirs, [manifestDir, second]);
  assert.deepEqual(record.browserDirs, [], "no browser directories were looked at");

  const report = status({ home, userHome, env, isAlive: () => false });
  assert.deepEqual(report.manifests.filter((entry) => entry.exists && entry.pointsToWrapper).length, 2);
  assert.equal(report.problems.some((problem) => /native messaging manifest/.test(problem)), false, report.problems.join("\n"));

  uninstall({ home, userHome, env });
  assert.equal(existsSync(path.join(manifestDir, MANIFEST_FILE)), false);
  assert.equal(existsSync(path.join(second, MANIFEST_FILE)), false);
});

test("the record says what the CLI compares at its next start", (t) => {
  const { home, userHome } = fixture(t);
  const chrome = path.join(userHome, "Library", "Application Support", "Google", "Chrome");
  mkdirSync(chrome, { recursive: true });
  install({ home, userHome, ...MAC, auto: true, env: { UNIEAI_BROWSER_CLI_VERSION: "1.2.3", UNIEAI_BROWSER_CLI: "/opt/unieai/codex" }, findLauncher: () => "/opt/unieai/codex" });
  const record = readJson(installRecordPath(home, MAC));
  assert.equal(record.auto, true);
  assert.equal(record.cliVersion, "1.2.3");
  assert.equal(record.cliGiven, "/opt/unieai/codex");
  assert.deepEqual(record.manifestDirs, []);
  const byBrowser = Object.fromEntries(record.browserDirs.map((entry) => [entry.browser, entry]));
  assert.deepEqual(byBrowser.Chrome, { browser: "Chrome", dataDir: chrome, present: true });
  assert.equal(byBrowser.Edge.present, false);
  assert.deepEqual(record.manifests.map((entry) => entry.browser), ["Chrome"]);
});

test("an automatic install keeps the ids and directories an earlier install was given", (t) => {
  const { home, userHome, manifestDir } = fixture(t);
  install({ home, userHome, env: {}, ...MAC, manifestDirs: [manifestDir], extensionIds: [OTHER_ID] });
  install({ home, userHome, env: {}, ...MAC, auto: true });
  const record = readJson(installRecordPath(home, MAC));
  assert.ok(record.extensionIds.includes(OTHER_ID), record.extensionIds.join(", "));
  assert.deepEqual(record.manifestDirs, [manifestDir]);
  assert.deepEqual(readJson(path.join(manifestDir, MANIFEST_FILE)).allowed_origins.includes(`chrome-extension://${OTHER_ID}/`), true);
  assert.deepEqual(record.browserDirs, [], "a custom directory, so no browser directory was written");
});

test("uninstall sticks: an automatic install does nothing until one by hand", (t) => {
  const { home, userHome, manifestDir } = fixture(t);
  install({ home, userHome, env: {}, ...MAC, manifestDirs: [manifestDir] });
  mkdirSync(path.dirname(connectedMarkerPath(home, MAC)), { recursive: true });
  writeFileSync(connectedMarkerPath(home, MAC), "{}");
  writeFileSync(mcpStatePath(home, MAC), "{}");
  const removed = uninstall({ home, userHome, env: {}, ...MAC });
  assert.equal(removed.disabled, true);
  assert.ok(removed.removed.includes(connectedMarkerPath(home, MAC)));
  assert.ok(removed.removed.includes(mcpStatePath(home, MAC)));
  assert.equal(readJson(disabledMarkerPath(home, MAC)).by, "unieai browser uninstall");

  assert.deepEqual(install({ home, userHome, env: {}, ...MAC, auto: true, manifestDirs: [manifestDir] }), { home, skipped: "disabled" });
  assert.equal(existsSync(installRecordPath(home, MAC)), false);
  assert.equal(existsSync(path.join(manifestDir, MANIFEST_FILE)), false);
  const off = status({ home, userHome, env: {}, ...MAC, isAlive: () => false });
  assert.equal(off.autoSetup, "off");
  assert.ok(off.notes.some((note) => note.includes("`unieai browser install` turns it back on")));

  install({ home, userHome, env: {}, ...MAC, manifestDirs: [manifestDir] });
  assert.equal(existsSync(disabledMarkerPath(home, MAC)), false, "on again");
  assert.equal(status({ home, userHome, env: {}, ...MAC, isAlive: () => false }).autoSetup, "on");
});

test("the extension's first hello is recorded once, and the CLI adds the MCP server until that was dealt with", async (t) => {
  const { home } = fixture(t);
  const runs = [];
  const run = async (options) => {
    runs.push(options);
    return { code: 0, stderr: "", timedOut: false };
  };
  const cli = { command: "/opt/unieai/codex", args: [], source: "recorded" };
  const extension = { id: "pihcajjedfmkcahgjkkfjhjblhifehjj", version: BROWSER_VERSION, browser: { name: "Chrome" } };
  const first = await afterExtensionHello({ home, extension, findCliFor: () => cli, run, now: () => new Date("2026-01-02T03:04:05Z") });
  assert.equal(first.ran, true);
  assert.deepEqual(runs.map((options) => options.args), [["browser", "install", "--auto"]]);
  assert.equal(runs[0].home, home);
  assert.deepEqual(readJson(connectedMarkerPath(home)), { firstAt: "2026-01-02T03:04:05.000Z", extension: { id: extension.id, version: BROWSER_VERSION, browser: { name: "Chrome" } } });

  // A later hello keeps the first record and, with the CLI's mcp.json still missing (it failed), asks again.
  await afterExtensionHello({ home, extension: { ...extension, version: "9" }, findCliFor: () => cli, run, now: () => new Date() });
  assert.equal(readJson(connectedMarkerPath(home)).firstAt, "2026-01-02T03:04:05.000Z");
  assert.equal(runs.length, 2);

  writeFileSync(mcpStatePath(home), JSON.stringify({ state: "added" }));
  assert.deepEqual(await afterExtensionHello({ home, extension, findCliFor: () => cli, run }), { ran: false });
  assert.equal(runs.length, 2, "dealt with: never again");
});

test("after uninstall, or with no CLI, the hello only records the connection", async (t) => {
  const { home } = fixture(t);
  const runs = [];
  const run = async (options) => (runs.push(options), { code: 0, stderr: "", timedOut: false });
  assert.deepEqual(await afterExtensionHello({ home, findCliFor: () => null, run }), { ran: false });
  writeFileSync(disabledMarkerPath(home), "{}");
  assert.deepEqual(await afterExtensionHello({ home, findCliFor: () => ({ command: "x", args: [] }), run }), { ran: false });
  assert.equal(runs.length, 0);
  assert.equal(existsSync(connectedMarkerPath(home)), true);
});

test("the host runs the setup once per hello on its protocol, and the panel's first server start waits for it", async (t) => {
  const temp = tempDir();
  t.after(temp.cleanup);
  const socketPath = path.join(temp.dir, "app.sock");
  const app = await startFakeAppServer({ socketPath });
  t.after(() => app.close());
  const ext = fakeExtension();
  const order = [];
  let finishSetup;
  const setupDone = new Promise((resolve) => (finishSetup = resolve));
  const seen = [];
  const host = await startHost({
    home: temp.dir,
    input: ext.input,
    output: ext.output,
    pid: 4_200_000,
    onExtension: async (extension) => {
      seen.push(extension.version);
      order.push("setup started");
      await setupDone;
      order.push("setup done");
    },
    panel: {
      userHome: path.join(temp.dir, "userhome"),
      ensureServer: async () => {
        order.push("server ensured");
        return { socketPath, target: dialTargetFor(socketPath), via: "running" };
      },
      folderDialog: () => null,
    },
  });
  t.after(() => host.close("test over"));
  const hello = { type: "hello", protocol: PROTOCOL, extension: { id: "pihcajjedfmkcahgjkkfjhjblhifehjj", version: BROWSER_VERSION, browser: { name: "Chrome" } } };
  ext.send(hello);
  await ext.next((m) => m.type === "hello_ack");
  ext.send({ type: "panel_request", id: 1, method: "connect", params: {} });
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual(order, ["setup started"], "the server waits for the setup");
  finishSetup();
  const reply = await ext.next((m) => m.type === "panel_response" && m.id === 1, 5000);
  assert.equal(reply.error, undefined, JSON.stringify(reply.error));
  assert.deepEqual(order.slice(0, 3), ["setup started", "setup done", "server ensured"]);
  // A second hello (the worker restarted) does not run it again.
  ext.send(hello);
  await ext.next((m) => m.type === "hello_ack");
  assert.deepEqual(seen, [BROWSER_VERSION]);
});

test("a setup that hangs holds the panel's server start back only so long", async (t) => {
  const temp = tempDir();
  t.after(temp.cleanup);
  const socketPath = path.join(temp.dir, "app.sock");
  const app = await startFakeAppServer({ socketPath });
  t.after(() => app.close());
  const ext = fakeExtension();
  let ensured = 0;
  const host = await startHost({
    home: temp.dir,
    input: ext.input,
    output: ext.output,
    pid: 4_200_001,
    onExtension: () => new Promise(() => {}),
    setupWaitMs: 300,
    panel: {
      userHome: path.join(temp.dir, "userhome"),
      ensureServer: async () => {
        ensured++;
        return { socketPath, target: dialTargetFor(socketPath), via: "running" };
      },
      folderDialog: () => null,
    },
  });
  t.after(() => host.close("test over"));
  ext.send({ type: "hello", protocol: PROTOCOL, extension: { id: "pihcajjedfmkcahgjkkfjhjblhifehjj", version: BROWSER_VERSION, browser: { name: "Chrome" } } });
  await ext.next((m) => m.type === "hello_ack");
  ext.send({ type: "panel_request", id: 1, method: "connect", params: {} });
  const reply = await ext.next((m) => m.type === "panel_response" && m.id === 1, 5000);
  assert.equal(reply.error, undefined, JSON.stringify(reply.error));
  assert.equal(ensured >= 1, true);
});
