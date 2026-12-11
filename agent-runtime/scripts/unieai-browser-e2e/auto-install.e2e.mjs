// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * auto-install.e2e.mjs — the bridge set up with no terminal step, end to end,
 * with the real Rust CLI (UNIEAI_BROWSER_E2E_CLI, else the debug build in
 * codex-rs/target/debug/; the tests skip without one).
 *
 * The CLI's start-up check runs through `unieai browser on-start --wait`,
 * the same function a session start calls, in temporary homes only: the
 * manifests go to UNIEAI_BROWSER_MANIFEST_DIRS, HOME is a temporary folder
 * too, and node runs through a wrapper that counts its starts, to show that
 * a start with nothing to do starts none.
 *
 * Then Chrome for Testing loads the extension from a home registered only by
 * that check: the extension's first connection has the host run the CLI,
 * which adds the browser MCP server to config.toml, and a session the side
 * panel starts (on the fake app server) gets the browser tools from that
 * entry, run as the uac server would run it.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { uacSocketPath } from "../../src/unieai-browser/app-server-client.mjs";
import { startFakeAppServer } from "../../src/unieai-browser/fake-app-server.mjs";
import { EXTENSION_ID, findChrome, startHarness } from "./harness.mjs";

const IS_WINDOWS = process.platform === "win32";
const DEBUG_CLI = fileURLToPath(new URL(`../../../codex-rs/target/debug/${IS_WINDOWS ? "codex.exe" : "codex"}`, import.meta.url));
const CLI = process.env.UNIEAI_BROWSER_E2E_CLI || (existsSync(DEBUG_CLI) ? DEBUG_CLI : null);
const chrome = findChrome();
const noCli = !CLI ? "no UnieAI Code CLI build (set UNIEAI_BROWSER_E2E_CLI)" : false;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(fn, { timeoutMs = 10_000, what = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await fn().catch((error) => ({ error: error.message }));
    if (last && !last.error) return last;
    await sleep(100);
  }
  throw new Error(`${what} not met within ${timeoutMs} ms; last: ${JSON.stringify(last)?.slice(0, 500)}`);
}

/**
 * The CLI's environment for `home`: that home under both names, a temporary
 * HOME, the manifest directories given, node counted, and none of the
 * switches that turn the check off.
 */
function cliEnv({ home, userHome, manifestDir, nodeTrace = null }) {
  const env = { ...process.env, CODEX_HOME: home, UNIEAI_HOME: home, HOME: userHome, USERPROFILE: userHome, UNIEAI_BROWSER_MANIFEST_DIRS: manifestDir };
  if (nodeTrace) env.UNIEAI_NODE = nodeTrace;
  for (const name of ["CI", "CODEX_SANDBOX", "UNIEAI_BROWSER_AUTO_INSTALL", "UNIEAI_BROWSER_CLI", "UNIEAI_BROWSER_SCRIPT"]) delete env[name];
  return env;
}

/** A node that records each start in `log`, then runs the real one. */
function countingNode(dir, log) {
  if (IS_WINDOWS) {
    const file = path.join(dir, "node-trace.cmd");
    writeFileSync(file, `@echo off\r\necho %*>>"${log}"\r\n"${process.execPath}" %*\r\n`);
    return file;
  }
  const file = path.join(dir, "node-trace");
  writeFileSync(file, `#!/bin/sh\necho "$*" >> '${log}'\nexec '${process.execPath}' "$@"\n`);
  chmodSync(file, 0o755);
  return file;
}

const onStart = (env) => {
  const result = spawnSync(CLI, ["browser", "on-start", "--wait"], { env, encoding: "utf8", timeout: 120_000 });
  if (result.status !== 0) throw new Error(`on-start failed (${result.status}): ${result.stderr}`);
  return result.stderr.trim().split(/\r?\n/)[0];
};

const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
const lines = (file) => (existsSync(file) ? readFileSync(file, "utf8").trim().split(/\r?\n/).filter(Boolean) : []);
const mcpEntry = (env) => {
  const result = spawnSync(CLI, ["mcp", "get", "unieai_browser", "--json"], { env, encoding: "utf8" });
  return result.status === 0 ? JSON.parse(result.stdout) : null;
};

test("a session start registers the bridge, does nothing the next time, and leaves it off after uninstall until install", { skip: noCli, timeout: 180_000 }, (t) => {
  // Real path: the CLI resolves the home, and macOS temp folders sit behind /var -> /private/var.
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "ub-auto-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const userHome = path.join(root, "user");
  const manifestDir = path.join(root, "profile", "NativeMessagingHosts");
  mkdirSync(home, { recursive: true });
  mkdirSync(userHome, { recursive: true });
  const nodeLog = path.join(root, "node-starts");
  const env = cliEnv({ home, userHome, manifestDir, nodeTrace: countingNode(root, nodeLog) });
  const manifest = path.join(manifestDir, "com.unieai.code_browser.json");
  const record = path.join(home, "browser", "install.json");

  // A fresh home: registered, by a run that names this CLI and the manifest directory it was given.
  assert.equal(onStart(env), "Do(Plan { host: Some(NotInstalled), mcp: false })");
  assert.equal(readJson(manifest).path, path.join(home, "browser", IS_WINDOWS ? "native-host.bat" : "native-host"));
  const installed = readJson(record);
  assert.equal(installed.auto, true);
  assert.equal(installed.cliGiven, CLI);
  assert.deepEqual(installed.manifestDirs, [manifestDir]);
  assert.equal(existsSync(path.join(home, "browser", "extension", "manifest.json")), true);
  assert.equal(mcpEntry(env), null, "no MCP server before the extension has connected");
  const nodeStarts = lines(nodeLog).length;
  assert.ok(nodeStarts > 0);

  // The next start: nothing to do, and no node started for it.
  assert.equal(onStart(env), "UpToDate");
  assert.equal(lines(nodeLog).length, nodeStarts, "no node started");

  // Uninstall sticks: the next start leaves it off.
  execFileSync(CLI, ["browser", "uninstall"], { env, stdio: "ignore" });
  assert.equal(existsSync(manifest), false);
  assert.equal(onStart(env), "Skip(TurnedOffByUser)");
  assert.equal(existsSync(manifest), false);
  assert.equal(existsSync(record), false);

  // Install by hand turns it back on, with the MCP server at once.
  execFileSync(CLI, ["browser", "install"], { env, stdio: "ignore" });
  assert.equal(existsSync(manifest), true);
  assert.equal(readJson(record).auto, false);
  assert.deepEqual(mcpEntry(env).transport.args, ["browser", "mcp", "--home", home]);
  assert.equal(onStart(env), "UpToDate");

  // An update: the record names another release, and the next start brings it up to date.
  writeFileSync(record, JSON.stringify({ ...readJson(record), cliVersion: "0.0.1-older" }));
  assert.equal(onStart(env), "Do(Plan { host: Some(OtherRelease), mcp: false })");
  assert.notEqual(readJson(record).cliVersion, "0.0.1-older");
  assert.equal(onStart(env), "UpToDate");

  // The switch, and CI.
  assert.equal(onStart({ ...env, UNIEAI_BROWSER_AUTO_INSTALL: "0" }), "Skip(SwitchedOff)");
  assert.equal(onStart({ ...env, CI: "true" }), "Skip(Ci)");
});

test("starts at the same moment install once", { skip: noCli, timeout: 180_000 }, async (t) => {
  // Real path: the CLI resolves the home, and macOS temp folders sit behind /var -> /private/var.
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "ub-auto-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const userHome = path.join(root, "user");
  mkdirSync(home, { recursive: true });
  mkdirSync(userHome, { recursive: true });
  const env = cliEnv({ home, userHome, manifestDir: path.join(root, "profile") });
  const { spawn } = await import("node:child_process");
  const runs = await Promise.all(
    Array.from({ length: 5 }, () => new Promise((resolve) => {
      const child = spawn(CLI, ["browser", "on-start", "--wait"], { env, stdio: "ignore" });
      child.on("exit", resolve);
    })),
  );
  assert.deepEqual(runs, [0, 0, 0, 0, 0]);
  const log = lines(path.join(home, "browser", "logs", "auto-install.log"));
  assert.equal(log.filter((line) => line.includes("registering the browser bridge")).length, 1, log.join("\n"));
  assert.equal(readJson(path.join(home, "browser", "install.json")).auto, true);
  assert.equal(existsSync(path.join(home, "browser", "install.lock")), false, "the lock is released");
});

test("registered only by the start-up check, the extension connects, and the side panel's first session gets the browser tools", { skip: noCli || (!chrome && "no Chrome for Testing"), timeout: 240_000 }, async (t) => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "ub-e2e-")));
  const userHome = path.join(root, "user");
  mkdirSync(userHome, { recursive: true });
  // The relay's way to the server: `remote-control devices` answers once the fake server listens, as
  // ensure_uac_server would start one; `browser …` is the real CLI, as the host runs it.
  const fakeCli = path.join(root, "fake-cli.mjs");
  writeFileSync(
    fakeCli,
    `import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import net from "node:net";
const args = process.argv.slice(2);
appendFileSync(process.env.CODEX_HOME + "/cli-calls", args.join(" ") + "\\n");
if (args[0] === "browser") process.exit(spawnSync(${JSON.stringify(CLI)}, args, { stdio: "inherit" }).status ?? 1);
const socket = readFileSync(process.env.CODEX_HOME + "/fake-socket", "utf8");
const target = process.platform === "win32" ? (() => { try { return { port: JSON.parse(readFileSync(socket + ".json", "utf8")).port, host: "127.0.0.1" }; } catch { return null; } })() : { path: socket };
const live = await new Promise((resolve) => { if (!target) return resolve(false); const s = net.connect(target); s.once("connect", () => { s.destroy(); resolve(true); }); s.once("error", () => resolve(false)); });
process.exit(live ? 0 : 1);
`,
  );
  let socketPath = null;
  let env = null;
  let app = null;
  const browsed = [];
  const h = await startHarness({
    root,
    chrome,
    browserArgs: ["--enable-unsafe-extension-debugging"],
    // Reaches the host and the CLI it runs: the manifest stays in the profile, CI does not turn the CLI off.
    browserEnv: { UNIEAI_BROWSER_CLI: fakeCli, UNIEAI_BROWSER_MANIFEST_DIRS: path.join(root, "profile", "NativeMessagingHosts"), CI: undefined, CODEX_SANDBOX: undefined, UNIEAI_BROWSER_AUTO_INSTALL: undefined },
    prepareHome: (home) => {
      socketPath = uacSocketPath(home);
      writeFileSync(path.join(home, "unieai.json"), JSON.stringify({ gateway_base_url: "https://gateway.test/v1" }));
      writeFileSync(path.join(home, "fake-socket"), socketPath);
    },
    // No `unieai browser install`: only what a session start does.
    install: async ({ home, manifestDir }) => {
      env = cliEnv({ home, userHome, manifestDir });
      assert.equal(onStart(env), "Do(Plan { host: Some(NotInstalled), mcp: false })");
      assert.equal(mcpEntry(env), null, "no browser tools before the extension connects");
      return readJson(path.join(home, "browser", "install.json"));
    },
  });
  t.after(async () => {
    if (app) await app.close();
    const leftovers = await h.close();
    assert.deepEqual(leftovers, [], "no process outlived the run");
  });

  // The extension answered the harness, so it has said hello: the host recorded that and had the CLI add the server.
  await until(async () => (existsSync(path.join(h.home, "browser", "connected.json")) ? {} : null), { what: "connected.json" });
  const entry = await until(async () => mcpEntry(env), { what: "the MCP server in config.toml", timeoutMs: 30_000 });
  assert.deepEqual({ command: entry.transport.command, args: entry.transport.args }, { command: "unieai", args: ["browser", "mcp", "--home", h.home] });
  assert.equal(readJson(path.join(h.home, "browser", "mcp.json")).state, "added");
  assert.ok(lines(path.join(h.home, "cli-calls")).includes("browser install --auto"));
  assert.match(lines(path.join(h.home, "browser", "logs", "auto-install.log")).join("\n"), /Added MCP server `unieai_browser`/);

  // A session the side panel starts: the server reads config.toml as the thread opens and runs the entry
  // (`unieai` is this CLI, as PATH would find it), bound to the thread.
  mkdirSync(path.dirname(socketPath), { recursive: true });
  app = await startFakeAppServer({
    socketPath,
    browse: async (threadId, url) => {
      const configured = mcpEntry(env);
      if (!configured) return "no browser tools";
      const mcp = await h.startMcp({ command: CLI, argv: configured.transport.args, env: { UNIEAI_BROWSER_THREAD: threadId } });
      const tools = (await mcp.listTools()).map((tool) => tool.name);
      const opened = await mcp.call("navigate", { url });
      browsed.push({ threadId, tools, opened });
      return `browser tools: ${tools.length}; ${opened.isError ? `failed: ${opened.text}` : opened.text.split("\n")[0]}`;
    },
  });

  const panel = `chrome-extension://${EXTENSION_ID}/sidepanel.html`;
  const pe = (expression) => h.extensionPageEval("sidepanel.html", expression);
  const [tab] = (await h.devtools.send("Target.getTargets", { filter: [{ type: "tab" }] })).targetInfos;
  await h.devtools.send("Extensions.triggerAction", { id: EXTENSION_ID, targetId: tab.targetId });
  await until(async () => ((await h.targets()).some((target) => target.url === panel) ? {} : null), { what: "the side panel" });
  await until(async () => ((await pe(`Boolean(globalThis.panelApi) && document.body.dataset.view === "ready" && innerWidth > 0`)) ? {} : null), { what: "the ready view", timeoutMs: 20_000 });
  await until(async () => ((await pe(`(() => { const node = document.querySelector("#input"); node?.focus(); return document.activeElement === node; })()`)) ? {} : null), { what: "the message field" });
  await h.inPage("sidepanel.html", async (send) => {
    await send("Input.insertText", { text: `BROWSE ${h.url("/page.html")}` });
    await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, text: "\r" });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
  });
  const answer = await until(async () => (await pe(`[...document.querySelectorAll(".agent")].map((n) => n.textContent).find((text) => text.includes("browser tools:")) ?? null`)) ?? null, { what: "the session's answer", timeoutMs: 40_000 });
  assert.equal(browsed.length, 1);
  assert.ok(browsed[0].tools.includes("navigate") && browsed[0].tools.includes("snapshot"), browsed[0].tools.join(", "));
  assert.equal(browsed[0].opened.isError, false, browsed[0].opened.text);
  assert.match(answer, new RegExp(`browser tools: ${browsed[0].tools.length}`));
  assert.equal(app.threads.get(browsed[0].threadId) !== undefined, true, "the thread the panel started");
});
