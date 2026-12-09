// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * app-server-start.mjs — make sure this home's uac app server is running
 * before the side-panel relay dials it.
 *
 * Starting it right is the CLI's job: `ensure_uac_server`
 * (codex-rs/tui/src/unieai_engine.rs) reuses a live server only when its
 * stamp names this release and this account, stops and replaces one that
 * does not, starts a detached `node unieai-uac-server.mjs` with the
 * environment the server needs (CODEX_HOME, UNIEAI_APP_SERVER_SOCKET,
 * UNIEAI_CLI_VERSION, UNIEAI_BIN) and waits for the socket. Doing that again
 * here would be a second copy of the release and account rules that drifts.
 * So the host runs the installed CLI's `unieai remote-control devices`: a
 * read-only command that goes through `ensure_uac_server` (via
 * UacRemoteControl::connect), lists paired devices and exits. Its output is
 * ignored; its exit status and stderr say whether the server is up.
 *
 * Chrome starts the host with a minimal environment, so the CLI is found by
 * path, not on PATH: UNIEAI_BROWSER_CLI, else the launcher `install`
 * recorded, else the launcher beside this agent-runtime in the npm package
 * (`<package>/bin/codex.js`). A `.js`/`.mjs` launcher runs with this node.
 * Without a CLI (a source checkout) a server that is already running is
 * used as is, and one that is not is reported as not running.
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AppServerError, dialTargetFor, uacSocketPath } from "./app-server-client.mjs";
import { installRecordPath } from "./paths.mjs";

/** The npm launcher beside this agent-runtime: `<package>/bin/codex.js`. */
export const PACKAGE_LAUNCHER = fileURLToPath(new URL("../../../bin/codex.js", import.meta.url));

const CLI_TIMEOUT_MS = 40_000;
const ONLY_UAC = /Rabi Harness engine only/i;

/**
 * The CLI to run, as `{ command, args }` (args before the subcommand), or
 * null. `UNIEAI_BROWSER_CLI=none` turns the CLI off.
 */
export function findCli({ home, env = process.env, nodePath = process.execPath, exists = existsSync, launcher = PACKAGE_LAUNCHER, platform = process.platform } = {}) {
  const asCommand = (file) => (/\.(c|m)?js$/i.test(file) ? { command: nodePath, args: [file] } : { command: file, args: [] });
  const override = env.UNIEAI_BROWSER_CLI;
  if (override === "none") return null;
  if (override) return exists(override) ? asCommand(override) : null;
  let recorded = null;
  try {
    recorded = JSON.parse(readFileSync(installRecordPath(home, { platform }), "utf8"))?.cliLauncher ?? null;
  } catch {}
  if (typeof recorded === "string" && recorded && exists(recorded)) return asCommand(recorded);
  return exists(launcher) ? asCommand(launcher) : null;
}

/** Whether something accepts connections at `target` (a unix socket path, or a loopback port). */
export function probe(target, { timeoutMs = 600 } = {}) {
  if (!target) return Promise.resolve(false);
  return new Promise((resolve) => {
    const socket = target.path ? net.connect(target.path) : net.connect(target.port, target.host ?? "127.0.0.1");
    const done = (live) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(live);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

/** Run the CLI's ensure step; resolves `{ code, stderr }`. */
export function runCli({ cli, home, env = process.env, nodePath = process.execPath, timeoutMs = CLI_TIMEOUT_MS }) {
  return new Promise((resolve) => {
    let stderr = "";
    const child = spawn(cli.command, [...cli.args, "remote-control", "devices"], {
      env: { ...env, UNIEAI_HOME: home, CODEX_HOME: home, UNIEAI_NODE: env.UNIEAI_NODE || nodePath },
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve({ code: null, stderr: `${stderr}\ntimed out after ${Math.round(timeoutMs / 1000)} s` });
    }, timeoutMs);
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-4000);
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ code: null, stderr: error.message });
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve({ code, stderr });
    });
  });
}

/** The last meaningful line of the CLI's stderr, for an error message. */
const lastLine = (text) =>
  String(text ?? "")
    .split(/\r?\n/)
    .map((line) => line.replace(/\x1b\[[0-9;]*m/g, "").trim())
    .filter(Boolean)
    .at(-1) ?? "";

/**
 * Ensure the server, then say where to dial it.
 * @returns {Promise<{ socketPath: string, target: object, via: "cli" | "running" }>}
 */
export async function ensureAppServer({
  home,
  env = process.env,
  platform = process.platform,
  nodePath = process.execPath,
  cli = findCli({ home, env, nodePath, platform }),
  run = runCli,
  isLive = probe,
  socketPath = uacSocketPath(home, { env, platform }),
  log = () => {},
} = {}) {
  const target = () => dialTargetFor(socketPath, { platform });
  if (cli) {
    const { code, stderr } = await run({ cli, home, env, nodePath });
    if (code === 0) {
      const dial = target();
      if (dial) return { socketPath, target: dial, via: "cli" };
      throw new AppServerError("server_start_failed", "UnieAI Code reported the app server as started, but it left no address to dial.");
    }
    const why = lastLine(stderr);
    log(`cli ensure failed (${code}): ${why}`);
    if (ONLY_UAC.test(stderr)) {
      throw new AppServerError("engine_not_uac", "UnieAI Code is set to the codex engine. The side panel works with the Rabi Harness engine: switch with /engine in the terminal.");
    }
    // A server that runs anyway (an older CLI without the subcommand) is still usable.
    if (await isLive(target())) return { socketPath, target: target(), via: "running" };
    throw new AppServerError("server_start_failed", `UnieAI Code could not start its app server${why ? `: ${why}` : "."}`);
  }
  if (await isLive(target())) return { socketPath, target: target(), via: "running" };
  throw new AppServerError("server_not_running", "UnieAI Code's app server is not running, and the host found no UnieAI Code CLI to start it. Run `unieai` once in a terminal, or `unieai browser install` again.");
}

/** Whether this home has UnieAI credentials at all (the file only; its contents are not read). */
export const hasCredentials = (home) => existsSync(path.join(home, "unieai.json"));
