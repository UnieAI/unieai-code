// Copyright (c) 2026 UnieAI. All rights reserved.
// Starting the app server for the side panel: finding the CLI with Chrome's bare environment, running its ensure step, and saying why it failed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ensureAppServer, findCli, hasCredentials, launcherToRecord, loginShellLookup, resetShellLookup, resolveLauncher, runCli, searchPath } from "./app-server-start.mjs";
import { installRecordPath } from "./paths.mjs";
import { tempDir } from "./test-helpers.mjs";

const noShell = () => null;

test("the CLI: UNIEAI_BROWSER_CLI, else the launcher install recorded, else the package's; a .js runs with this node", () => {
  const temp = tempDir();
  try {
    const dir = realpathSync(temp.dir);
    const launcher = path.join(dir, "codex.js");
    const binary = path.join(dir, "unieai-native");
    writeFileSync(launcher, "");
    writeFileSync(binary, "\x7fELF");
    const exists = (file) => file.startsWith(dir) && existsSync(file) && statSync(file).isFile();
    const base = { home: temp.dir, nodePath: "/n", shellLookup: noShell, userHome: path.join(temp.dir, "nobody"), platform: "linux", exists };
    assert.deepEqual(findCli({ ...base, env: { UNIEAI_BROWSER_CLI: binary } }), { command: binary, args: [], source: "env" });
    assert.deepEqual(findCli({ ...base, env: { UNIEAI_BROWSER_CLI: launcher } }), { command: "/n", args: [launcher], source: "env" });
    assert.equal(findCli({ ...base, env: { UNIEAI_BROWSER_CLI: "none" }, launcher }), null);
    assert.equal(findCli({ ...base, env: { UNIEAI_BROWSER_CLI: path.join(temp.dir, "missing") }, launcher }), null);
    mkdirSync(path.dirname(installRecordPath(temp.dir)), { recursive: true });
    writeFileSync(installRecordPath(temp.dir), JSON.stringify({ cliLauncher: binary }));
    assert.deepEqual(findCli({ ...base, env: {}, launcher }), { command: binary, args: [], source: "recorded" });
    writeFileSync(installRecordPath(temp.dir), JSON.stringify({ cliLauncher: null }));
    assert.deepEqual(findCli({ ...base, env: {}, launcher }), { command: "/n", args: [launcher], source: "package" });
    assert.equal(findCli({ ...base, env: {}, launcher: path.join(temp.dir, "nope.js") }), null);
  } finally {
    temp.cleanup();
  }
});

test("nothing recorded (install run with node directly): `unieai` beside the recorded node, then PATH, then the login shell", () => {
  const temp = tempDir();
  try {
    const win = process.platform === "win32";
    const dir = realpathSync(temp.dir);
    // An npm install of the package with its shim: on Windows <dir>\unieai.cmd beside <dir>\node_modules,
    // elsewhere <dir>/bin/unieai -> ../lib/node_modules/@unieai/code/bin/codex.js.
    const npmInstall = (at) => {
      const pkgBin = win ? path.join(at, "node_modules", "@unieai", "code", "bin") : path.join(at, "lib", "node_modules", "@unieai", "code", "bin");
      const bin = win ? at : path.join(at, "bin");
      mkdirSync(pkgBin, { recursive: true });
      mkdirSync(bin, { recursive: true });
      writeFileSync(path.join(pkgBin, "codex.js"), "#!/usr/bin/env node\n");
      if (win) writeFileSync(path.join(bin, "unieai.cmd"), '@ECHO off\r\n"%~dp0\\node.exe" "%~dp0\\node_modules\\@unieai\\code\\bin\\codex.js" %*\r\n');
      else symlinkSync("../lib/node_modules/@unieai/code/bin/codex.js", path.join(bin, "unieai"));
      return { bin, codexJs: path.join(pkgBin, "codex.js"), shim: path.join(bin, win ? "unieai.cmd" : "unieai") };
    };
    const prefix = npmInstall(path.join(dir, "node"));
    const nodePath = path.join(prefix.bin, win ? "node.exe" : "node");
    writeFileSync(nodePath, "");
    const home = path.join(dir, "home");
    // Only this test's files count, whatever this machine has installed.
    const exists = (file) => file.startsWith(dir) && existsSync(file) && statSync(file).isFile();
    const systemPath = win ? "C:\\Windows\\System32" : "/usr/bin:/bin";
    const base = { home, env: { PATH: systemPath }, launcher: path.join(temp.dir, "absent.js"), userHome: path.join(temp.dir, "nobody"), platform: process.platform, exists };
    // Chrome's PATH has no node: the shim is run as codex.js with the recorded node.
    assert.deepEqual(findCli({ ...base, nodePath, shellLookup: noShell }), { command: nodePath, args: [prefix.codexJs], source: "beside-node" });

    // Somewhere only the user's PATH knows.
    const elsewhere = npmInstall(path.join(dir, "elsewhere"));
    const otherNode = path.join(dir, "other", "node");
    assert.deepEqual(findCli({ ...base, env: { PATH: `${systemPath}${path.delimiter}${elsewhere.bin}` }, nodePath: otherNode, shellLookup: noShell }), { command: otherNode, args: [elsewhere.codexJs], source: "path" });
    // Not on Chrome's PATH: the login shell finds it.
    let asked = 0;
    const shellLookup = () => {
      asked++;
      return elsewhere.shim;
    };
    assert.deepEqual(findCli({ ...base, nodePath: otherNode, shellLookup }), { command: otherNode, args: [elsewhere.codexJs], source: "login-shell" });
    assert.equal(asked, 1);
    assert.equal(findCli({ ...base, nodePath: otherNode, shellLookup: noShell }), null);
  } finally {
    temp.cleanup();
  }
});

test("npm shims resolve to the package's launcher: a copied unix script and the Windows .cmd", () => {
  const files = new Set(["/p/bin/unieai", "/p/lib/node_modules/@unieai/code/bin/codex.js", "C:\\npm\\unieai.cmd", "C:\\npm\\node_modules\\@unieai\\code\\bin\\codex.js", "C:\\tools\\unieai.exe", "/opt/x/unieai"]);
  const exists = (file) => files.has(file);
  const realpath = (file) => file;
  assert.equal(resolveLauncher("/p/bin/unieai", { platform: "linux", exists, realpath, isScript: () => true }), "/p/lib/node_modules/@unieai/code/bin/codex.js");
  assert.equal(resolveLauncher("C:\\npm\\unieai.cmd", { platform: "win32", exists, realpath }), "C:\\npm\\node_modules\\@unieai\\code\\bin\\codex.js");
  assert.equal(resolveLauncher("C:\\tools\\unieai.exe", { platform: "win32", exists, realpath }), "C:\\tools\\unieai.exe");
  // A native binary, and a script of the user's own with no package beside it, run as they are.
  assert.equal(resolveLauncher("/opt/x/unieai", { platform: "linux", exists, realpath, isScript: () => false }), "/opt/x/unieai");
  assert.equal(resolveLauncher("/opt/x/unieai", { platform: "linux", exists, realpath, isScript: () => true }), "/opt/x/unieai");
  assert.equal(resolveLauncher("/missing", { platform: "linux", exists, realpath }), null);
  // PATHEXT on Windows.
  assert.equal(searchPath("C:\\nothing;C:\\npm", { platform: "win32", env: { PATHEXT: ".EXE;.CMD" }, exists: (file) => file === "C:\\npm\\unieai.cmd" }), "C:\\npm\\unieai.cmd");
  assert.equal(searchPath("relative:/usr/bin", { platform: "linux", exists: (file) => file === "relative/unieai" }), null);
});

test("install records the CLI that ran it, else the package's, else the one on PATH or beside node", () => {
  const files = new Set(["/pkg/bin/codex.js", "/usr/local/bin/unieai", "/n/bin/unieai", "/opt/lib/node_modules/@unieai/code/bin/codex.js"]);
  const exists = (file) => files.has(file);
  const realpath = (file) => (file === "/usr/local/bin/unieai" ? "/opt/lib/node_modules/@unieai/code/bin/codex.js" : file);
  const base = { platform: "linux", exists, realpath, isScript: () => true, nodePath: "/n/bin/node", launcher: "/absent/codex.js", userHome: "/nobody" };
  assert.equal(launcherToRecord({ ...base, env: { UNIEAI_BROWSER_CLI: "/pkg/bin/codex.js" } }), "/pkg/bin/codex.js");
  assert.equal(launcherToRecord({ ...base, env: { UNIEAI_BROWSER_CLI: "none", PATH: "/usr/local/bin" } }), null, "none records nothing");
  assert.equal(launcherToRecord({ ...base, env: { CODEX_MANAGED_PACKAGE_ROOT: "/pkg", PATH: "/usr/local/bin" } }), "/pkg/bin/codex.js");
  assert.equal(launcherToRecord({ ...base, env: {}, launcher: "/pkg/bin/codex.js" }), "/pkg/bin/codex.js");
  assert.equal(launcherToRecord({ ...base, env: { PATH: "/usr/local/bin" } }), "/opt/lib/node_modules/@unieai/code/bin/codex.js");
  assert.equal(launcherToRecord({ ...base, env: { PATH: "/nowhere" } }), "/n/bin/unieai");
  assert.equal(launcherToRecord({ ...base, exists: (file) => file === "/usr/local/bin/unieai-other", nodePath: "/elsewhere/node", env: { PATH: "/nowhere" } }), null);
});

test("the login shell is asked once, interactively, and its last absolute line is the answer", () => {
  resetShellLookup();
  const calls = [];
  const run = (shell, args, options) => {
    calls.push({ shell, args, env: options.env });
    return { stdout: "Last login: today\n/Users/me/.nvm/versions/node/v22/bin/unieai\n" };
  };
  try {
    assert.equal(loginShellLookup({ platform: "darwin", env: { SHELL: "/bin/zsh", HOME: "/Users/me" }, run }), "/Users/me/.nvm/versions/node/v22/bin/unieai");
    assert.equal(loginShellLookup({ platform: "darwin", env: { SHELL: "/bin/zsh" }, run }), "/Users/me/.nvm/versions/node/v22/bin/unieai");
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].args, ["-lic", "command -v unieai"]);
    assert.equal(calls[0].env.HOME, "/Users/me");
    assert.equal(loginShellLookup({ platform: "win32", env: {}, run }), null);
  } finally {
    resetShellLookup();
  }
});

test("ensure: success means dial the socket; each failure says which", async () => {
  const cli = { command: "/x", args: [], source: "recorded" };
  const base = { home: "/h", cli, socketPath: "/h/uac/app-server.sock", platform: "linux", signedIn: () => true };
  const ok = await ensureAppServer({ ...base, run: async () => ({ code: 0, stderr: "" }) });
  assert.deepEqual(ok, { socketPath: "/h/uac/app-server.sock", target: { path: "/h/uac/app-server.sock" }, via: "cli" });
  const fails = (run, extra = {}) => ensureAppServer({ ...base, isLive: async () => false, run, ...extra }).then(() => null, (error) => error);
  assert.equal((await fails(async () => ({ code: 1, stderr: "Error: Remote Control works on the Rabi Harness engine only. Switch with `/engine` in the TUI, then try again.\n" }), { isLive: async () => true })).code, "engine_not_uac");
  assert.equal((await fails(async () => ({ code: 2, stderr: "error: unrecognized subcommand 'remote-control'" }))).code, "cli_too_old");
  assert.equal((await fails(async () => ({ code: null, stderr: "", timedOut: true }))).code, "server_start_timeout");
  assert.equal((await fails(async () => ({ code: 1, stderr: "Error: the Rabi Harness server exited with exit status: 1; see /h/uac/server.log" }), { signedIn: () => false })).code, "not_signed_in");
  const failed = await fails(async () => ({ code: 1, stderr: "\u001b[31mError: the Rabi Harness server exited with 1; see /h/uac/server.log\u001b[0m\n" }));
  assert.equal(failed.code, "server_start_failed");
  assert.match(failed.message, /server exited with 1; see \/h\/uac\/server.log/);
  // A server that runs anyway (an older CLI, or one a terminal started) is used.
  const running = await ensureAppServer({ ...base, run: async () => ({ code: 2, stderr: "error: unrecognized subcommand 'remote-control'" }), isLive: async () => true });
  assert.equal(running.via, "running");
});

test("signed in means what the uac server needs to start: a sign-in that names a gateway, or a connected model API", () => {
  const temp = tempDir();
  try {
    const home = temp.dir;
    const write = (name, value) => writeFileSync(path.join(home, name), typeof value === "string" ? value : JSON.stringify(value));
    // A home that never signed in has neither file.
    assert.equal(hasCredentials(home), false);
    write("unieai.json", "{}");
    assert.equal(hasCredentials(home), false, "a file without a gateway does not start the server");
    write("unieai.json", "{not json");
    assert.equal(hasCredentials(home), false);
    write("unieai.json", { account: "rabi", gateway_base_url: "  ", gateway_api_key: "k" });
    assert.equal(hasCredentials(home), false);
    write("unieai.json", { account: "rabi", access_token: "", refresh_token: "", gateway_base_url: "https://gateway.test/api/desktop/v1", gateway_api_key: "k" });
    assert.equal(hasCredentials(home), true);
    write("unieai.json", "{}");
    write("unieai-self-hosted.json", { providers: [{ id: "gpu" }] });
    assert.equal(hasCredentials(home), false, "a provider without a URL is not usable");
    write("unieai-self-hosted.json", { providers: [{ id: "gpu", base_url: "http://10.0.0.2:8000/v1", models: [{ id: "qwen" }] }] });
    assert.equal(hasCredentials(home), true, "`unieai login --api` alone is enough");
  } finally {
    temp.cleanup();
  }
});

test("ensure without a CLI: a running server is used; else not found, or not running when starting is off", async () => {
  assert.equal((await ensureAppServer({ home: "/h", cli: null, isLive: async () => true, socketPath: "/s", platform: "linux" })).via, "running");
  await assert.rejects(ensureAppServer({ home: "/h", cli: null, env: {}, isLive: async () => false, platform: "linux" }), (error) => error.code === "cli_not_found");
  await assert.rejects(ensureAppServer({ home: "/h", cli: null, env: { UNIEAI_BROWSER_CLI: "none" }, isLive: async () => false, platform: "linux" }), (error) => error.code === "server_not_running");
});

test("runCli runs `remote-control devices` with the home and this node", async () => {
  const temp = tempDir();
  try {
    const out = path.join(temp.dir, "out.json");
    const script = path.join(temp.dir, "fake-cli.mjs");
    writeFileSync(script, `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(out)}, JSON.stringify({ argv: process.argv.slice(2), home: process.env.CODEX_HOME, unieaiHome: process.env.UNIEAI_HOME, node: process.env.UNIEAI_NODE }));\nprocess.stderr.write("listed\\n");\n`);
    chmodSync(script, 0o755);
    const result = await runCli({ cli: { command: process.execPath, args: [script] }, home: "/my/home", env: { PATH: "/usr/bin:/bin" } });
    assert.equal(result.code, 0);
    assert.match(result.stderr, /listed/);
    assert.deepEqual(JSON.parse(readFileSync(out, "utf8")), { argv: ["remote-control", "devices"], home: "/my/home", unieaiHome: "/my/home", node: process.execPath });
    const missing = await runCli({ cli: { command: path.join(temp.dir, "absent"), args: [] }, home: "/h", env: {} });
    assert.equal(missing.code, null);
    const slow = path.join(temp.dir, "slow.mjs");
    writeFileSync(slow, "setTimeout(() => {}, 10000);\n");
    const timed = await runCli({ cli: { command: process.execPath, args: [slow] }, home: "/h", env: {}, timeoutMs: 200 });
    assert.equal(timed.timedOut, true);
  } finally {
    temp.cleanup();
  }
});
