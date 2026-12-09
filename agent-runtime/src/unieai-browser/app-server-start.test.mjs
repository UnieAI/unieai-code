// Copyright (c) 2026 UnieAI. All rights reserved.
// Starting the app server for the side panel: through the installed CLI, or the server already running.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ensureAppServer, findCli, runCli } from "./app-server-start.mjs";
import { installRecordPath } from "./paths.mjs";
import { tempDir } from "./test-helpers.mjs";

test("the CLI: UNIEAI_BROWSER_CLI, else the launcher install recorded, else the package's; a .js runs with this node", () => {
  const temp = tempDir();
  try {
    const launcher = path.join(temp.dir, "codex.js");
    const binary = path.join(temp.dir, "unieai");
    writeFileSync(launcher, "");
    writeFileSync(binary, "");
    assert.deepEqual(findCli({ home: temp.dir, env: { UNIEAI_BROWSER_CLI: binary }, nodePath: "/n" }), { command: binary, args: [] });
    assert.deepEqual(findCli({ home: temp.dir, env: { UNIEAI_BROWSER_CLI: launcher }, nodePath: "/n" }), { command: "/n", args: [launcher] });
    assert.equal(findCli({ home: temp.dir, env: { UNIEAI_BROWSER_CLI: "none" }, launcher }), null);
    assert.equal(findCli({ home: temp.dir, env: { UNIEAI_BROWSER_CLI: path.join(temp.dir, "missing") }, launcher }), null);
    mkdirSync(path.dirname(installRecordPath(temp.dir)), { recursive: true });
    writeFileSync(installRecordPath(temp.dir), JSON.stringify({ cliLauncher: binary }));
    assert.deepEqual(findCli({ home: temp.dir, env: {}, launcher }), { command: binary, args: [] });
    writeFileSync(installRecordPath(temp.dir), JSON.stringify({}));
    assert.deepEqual(findCli({ home: temp.dir, env: {}, launcher, nodePath: "/n" }), { command: "/n", args: [launcher] });
    assert.equal(findCli({ home: temp.dir, env: {}, launcher: path.join(temp.dir, "nope.js") }), null);
  } finally {
    temp.cleanup();
  }
});

test("ensure: the CLI's success means dial the socket; its refusal on the codex engine says so", async () => {
  const cli = { command: "/x", args: [] };
  const ok = await ensureAppServer({ home: "/h", cli, run: async () => ({ code: 0, stderr: "" }), socketPath: "/h/uac/app-server.sock", platform: "linux" });
  assert.deepEqual(ok, { socketPath: "/h/uac/app-server.sock", target: { path: "/h/uac/app-server.sock" }, via: "cli" });
  await assert.rejects(
    ensureAppServer({ home: "/h", cli, run: async () => ({ code: 1, stderr: "Error: Remote Control works on the Rabi Harness engine only. Switch with `/engine` in the TUI, then try again.\n" }), isLive: async () => true, platform: "linux" }),
    (error) => error.code === "engine_not_uac",
  );
  const running = await ensureAppServer({ home: "/h", cli, run: async () => ({ code: 2, stderr: "error: unrecognized subcommand 'remote-control'" }), isLive: async () => true, socketPath: "/s", platform: "linux" });
  assert.equal(running.via, "running");
  await assert.rejects(
    ensureAppServer({ home: "/h", cli, run: async () => ({ code: 1, stderr: "\u001b[31mError: the Rabi Harness server exited with 1; see /h/uac/server.log\u001b[0m\n" }), isLive: async () => false, platform: "linux" }),
    (error) => error.code === "server_start_failed" && /server exited with 1; see \/h\/uac\/server.log/.test(error.message),
  );
});

test("ensure without a CLI: a running server is used, none is reported", async () => {
  assert.equal((await ensureAppServer({ home: "/h", cli: null, isLive: async () => true, socketPath: "/s", platform: "linux" })).via, "running");
  await assert.rejects(ensureAppServer({ home: "/h", cli: null, isLive: async () => false, platform: "linux" }), (error) => error.code === "server_not_running");
});

test("runCli runs `remote-control devices` with the home and this node", { skip: process.platform === "win32" ? "shell script" : false }, async () => {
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
  } finally {
    temp.cleanup();
  }
});
