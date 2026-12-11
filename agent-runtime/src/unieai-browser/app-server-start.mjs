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
 * here would be a second copy of the release and account rules that drifts,
 * and the server needs UNIEAI_BIN (the native binary it forwards platform
 * methods to), which only the CLI knows. So the host runs the installed CLI's
 * `unieai remote-control devices`: it goes through `ensure_uac_server` (via
 * UacRemoteControl::connect), reads the paired-device list from the home
 * (no network, no TTY, nothing written but the CLI's usual state files),
 * prints it and exits. Its output is ignored; its exit status and stderr say
 * whether the server is up.
 *
 * Chrome starts the host with a minimal environment (on macOS PATH is
 * /usr/bin:/bin:/usr/sbin:/sbin), so the CLI is found by path. In order:
 *   UNIEAI_BROWSER_CLI ("none" turns starting off)
 *   the launcher `install` recorded (`cliLauncher` in install.json)
 *   the npm launcher beside this agent-runtime (`<package>/bin/codex.js`)
 *   `unieai` beside the node running the host (an npm prefix's bin/), and
 *   the usual global bin directories
 *   PATH
 *   the user's login shell's PATH (`$SHELL -lic 'command -v unieai'`), once
 * An npm shim or symlink is followed to the package's `bin/codex.js`, which
 * runs with this node: a shim's `#!/usr/bin/env node` finds no node on a
 * minimal PATH.
 */
import { spawn, spawnSync } from "node:child_process";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AppServerError, dialTargetFor, uacSocketPath } from "./app-server-client.mjs";
import { installRecordPath } from "./paths.mjs";

/** The npm launcher beside this agent-runtime: `<package>/bin/codex.js`. */
export const PACKAGE_LAUNCHER = fileURLToPath(new URL("../../../bin/codex.js", import.meta.url));

const CLI_TIMEOUT_MS = 40_000;
const SHELL_LOOKUP_TIMEOUT_MS = 5000;
const ONLY_UAC = /Rabi Harness engine only/i;
/** clap's words for a subcommand this CLI does not have. */
const NO_SUBCOMMAND = /unrecognized subcommand|unexpected argument 'remote-control'|invalid subcommand/i;
const CLI_NAME = "unieai";

const isFile = (file) => {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
};

/**
 * The file to run for a found launcher: an npm shim (`unieai`, `unieai.cmd`,
 * `unieai.ps1` in a global bin directory) or a symlink to the package's
 * launcher becomes that `bin/codex.js`; anything else (the native binary)
 * is run as is. Null when it is not there.
 */
export function resolveLauncher(file, { platform = process.platform, exists = isFile, realpath = realpathSync, isScript = startsWithShebang } = {}) {
  if (!file || !exists(file)) return null;
  const p = platform === "win32" ? path.win32 : path.posix;
  let real = file;
  try {
    real = realpath(file);
  } catch {}
  if (/\.(c|m)?js$/i.test(real)) return real;
  const shim = /\.(cmd|ps1|bat)$/i.test(real) || (!/\.exe$/i.test(real) && isScript(real));
  if (!shim) return real; // the native binary
  // npm puts its shims beside the packages: <prefix>/unieai(.cmd) with <prefix>/node_modules on
  // Windows, <prefix>/bin/unieai with <prefix>/lib/node_modules elsewhere.
  const dir = p.dirname(real);
  for (const candidate of [p.join(dir, "node_modules", "@unieai", "code", "bin", "codex.js"), p.join(dir, "..", "lib", "node_modules", "@unieai", "code", "bin", "codex.js")]) {
    if (exists(candidate)) return p.normalize(candidate);
  }
  // A script of the user's own: run it, its interpreter may well be found.
  return /\.(cmd|ps1|bat)$/i.test(real) ? null : real;
}

/** Whether `file` is a script (`#!` first), as npm's unix shims are. */
function startsWithShebang(file) {
  try {
    const head = readFileSync(file, { encoding: "latin1" }).slice(0, 2);
    return head === "#!";
  } catch {
    return false;
  }
}

/** `name` on `pathList` (PATHEXT on Windows), or null. */
export function searchPath(pathList, { name = CLI_NAME, platform = process.platform, env = process.env, exists = isFile } = {}) {
  const p = platform === "win32" ? path.win32 : path.posix;
  const sep = platform === "win32" ? ";" : ":";
  const exts = platform === "win32" ? ["", ...String(env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean).map((ext) => ext.toLowerCase()), ".ps1"] : [""];
  for (const dir of String(pathList ?? "").split(sep)) {
    if (!dir || !p.isAbsolute(dir)) continue;
    for (const ext of exts) {
      const file = p.join(dir, `${name}${ext}`);
      if (exists(file)) return file;
    }
  }
  return null;
}

/** Directories a global `unieai` usually lands in, beside the recorded node first. */
export function wellKnownDirs({ nodePath = process.execPath, platform = process.platform, env = process.env, userHome = homedir() } = {}) {
  const p = platform === "win32" ? path.win32 : path.posix;
  const dirs = [p.dirname(nodePath)];
  if (platform === "win32") {
    if (env.APPDATA) dirs.push(p.join(env.APPDATA, "npm"));
  } else {
    dirs.push(p.join(userHome, ".npm-global", "bin"), p.join(userHome, ".local", "bin"), p.join(userHome, ".local", "node", "bin"), p.join(userHome, ".volta", "bin"), p.join(userHome, "Library", "pnpm"), p.join(userHome, ".local", "share", "pnpm"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin");
  }
  return [...new Set(dirs)];
}

let shellCache;
/**
 * `unieai` as the user's login shell finds it, or null; asked once per
 * process. Interactive too (`-i`), because version managers such as nvm set
 * PATH in .zshrc / .bashrc, which a login shell alone does not read.
 */
export function loginShellLookup({ platform = process.platform, env = process.env, run = spawnSync, userHome = homedir() } = {}) {
  if (platform === "win32") return null;
  if (shellCache !== undefined) return shellCache;
  let shell = env.SHELL;
  try {
    shell ||= userInfo().shell;
  } catch {}
  shellCache = null;
  if (!shell || !path.isAbsolute(shell)) return null;
  const result = run(shell, ["-lic", `command -v ${CLI_NAME}`], {
    encoding: "utf8",
    timeout: SHELL_LOOKUP_TIMEOUT_MS,
    stdio: ["ignore", "pipe", "ignore"],
    env: { HOME: env.HOME || userHome, USER: env.USER || "", SHELL: shell, PATH: env.PATH || "/usr/bin:/bin:/usr/sbin:/sbin", TERM: "dumb" },
  });
  const found = String(result?.stdout ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("/"))
    .at(-1);
  shellCache = found || null;
  return shellCache;
}

/** For tests: forget the login shell's answer. */
export const resetShellLookup = () => {
  shellCache = undefined;
};

const asCommand = (file, nodePath) => (/\.(c|m)?js$/i.test(file) ? { command: nodePath, args: [file] } : { command: file, args: [] });

/**
 * What `install` records as `cliLauncher`: the CLI that ran install
 * (UNIEAI_BROWSER_CLI, or the npm package that launched it), else the
 * package beside this runtime, else `unieai` on PATH or beside node.
 * Resolved to the file to run; null when none is found.
 */
export function launcherToRecord({ env = process.env, platform = process.platform, nodePath = process.execPath, exists = isFile, launcher = PACKAGE_LAUNCHER, userHome = homedir(), realpath = realpathSync, isScript } = {}) {
  const p = platform === "win32" ? path.win32 : path.posix;
  const resolve = (file) => resolveLauncher(file, { platform, exists, realpath, ...(isScript ? { isScript } : {}) });
  if (env.UNIEAI_BROWSER_CLI === "none") return null;
  if (env.UNIEAI_BROWSER_CLI) return resolve(env.UNIEAI_BROWSER_CLI);
  // The npm launcher sets this for the native binary it runs, and the binary passes its environment on to `browser install`.
  if (env.CODEX_MANAGED_PACKAGE_ROOT) {
    const managed = resolve(p.join(env.CODEX_MANAGED_PACKAGE_ROOT, "bin", "codex.js"));
    if (managed) return managed;
  }
  if (exists(launcher)) return launcher;
  const onPath = searchPath(env.PATH ?? env.Path, { platform, env, exists });
  if (onPath) return resolve(onPath);
  const beside = searchPath(wellKnownDirs({ nodePath, platform, env, userHome }).join(platform === "win32" ? ";" : ":"), { platform, env, exists });
  return beside ? resolve(beside) : null;
}

/**
 * The CLI to run, as `{ command, args, source }` (args before the
 * subcommand), or null when there is none. `UNIEAI_BROWSER_CLI=none` turns
 * the CLI off.
 */
export function findCli({
  home,
  env = process.env,
  nodePath = process.execPath,
  exists = isFile,
  launcher = PACKAGE_LAUNCHER,
  platform = process.platform,
  userHome = homedir(),
  realpath = realpathSync,
  shellLookup = () => loginShellLookup({ platform, env, userHome }),
  isScript,
} = {}) {
  const resolve = (file) => resolveLauncher(file, { platform, exists, realpath, ...(isScript ? { isScript } : {}) });
  const found = (file, source) => (file ? { ...asCommand(file, nodePath), source } : null);
  const override = env.UNIEAI_BROWSER_CLI;
  if (override === "none") return null;
  if (override) return found(resolve(override), "env");
  let recorded = null;
  try {
    recorded = JSON.parse(readFileSync(installRecordPath(home, { platform }), "utf8"))?.cliLauncher ?? null;
  } catch {}
  if (typeof recorded === "string" && recorded) {
    const file = resolve(recorded);
    if (file) return found(file, "recorded");
  }
  if (exists(launcher)) return found(launcher, "package");
  const sep = platform === "win32" ? ";" : ":";
  const near = searchPath(wellKnownDirs({ nodePath, platform, env, userHome }).join(sep), { platform, env, exists });
  if (near && resolve(near)) return found(resolve(near), "beside-node");
  const onPath = searchPath(env.PATH ?? env.Path, { platform, env, exists });
  if (onPath && resolve(onPath)) return found(resolve(onPath), "path");
  const fromShell = shellLookup();
  if (fromShell && resolve(fromShell)) return found(resolve(fromShell), "login-shell");
  return null;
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

/** Run the CLI's ensure step (or the command `args` names); resolves `{ code, stderr, timedOut }`. */
export function runCli({ cli, home, env = process.env, nodePath = process.execPath, timeoutMs = CLI_TIMEOUT_MS, args = ["remote-control", "devices"] }) {
  return new Promise((resolve) => {
    let stderr = "";
    const child = spawn(cli.command, [...cli.args, ...args], {
      env: { ...env, UNIEAI_HOME: home, CODEX_HOME: home, UNIEAI_NODE: env.UNIEAI_NODE || nodePath },
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve({ code: null, stderr, timedOut: true });
    }, timeoutMs);
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-4000);
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ code: null, stderr: error.message, timedOut: false });
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve({ code, stderr, timedOut: false });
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

const readJson = (file) => {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
};

/**
 * What this home is signed in with, by the uac server's own rule
 * (`writeRabiAccount` in unieai-rabi/config.mjs): a UnieAI sign-in
 * (`unieai.json` naming a gateway; `account` is "rabi" for `unieai login
 * --rabi`, else "studio") or only a connected model API
 * (`unieai-self-hosted.json` with a provider that has an id and a URL,
 * `account` "api"). `{ signedIn: false, account: null }` when neither, which
 * the server refuses to start with. Only those fields are looked at; keys
 * and tokens are never read out.
 */
export function signInOf(home) {
  const signIn = readJson(path.join(home, "unieai.json"));
  if (typeof signIn?.gateway_base_url === "string" && signIn.gateway_base_url.trim()) return { signedIn: true, account: signIn.account === "rabi" ? "rabi" : "studio" };
  const apis = readJson(path.join(home, "unieai-self-hosted.json"))?.providers;
  if (Array.isArray(apis) && apis.some((provider) => provider?.id && provider?.base_url)) return { signedIn: true, account: "api" };
  return { signedIn: false, account: null };
}

/** Whether the uac server can start in this home (see signInOf). */
export const hasCredentials = (home) => signInOf(home).signedIn;

/**
 * Ensure the server, then say where to dial it. Failures carry a code the
 * panel turns into one sentence and one action:
 *   cli_not_found         no UnieAI Code CLI on this computer
 *   cli_too_old           the CLI has no `remote-control`
 *   not_signed_in         no credentials in the home (the server refuses to start without them)
 *   engine_not_uac        the home is set to the codex engine
 *   server_start_timeout  the CLI did not finish in time
 *   server_start_failed   anything else, with the CLI's last line
 *   server_not_running    starting is turned off (UNIEAI_BROWSER_CLI=none) and none runs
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
  signedIn = () => hasCredentials(home),
  socketPath = uacSocketPath(home, { env, platform }),
  log = () => {},
} = {}) {
  const target = () => dialTargetFor(socketPath, { platform });
  const running = async () => (await isLive(target())) ? { socketPath, target: target(), via: "running" } : null;
  if (!cli) {
    const live = await running();
    if (live) return live;
    if (env.UNIEAI_BROWSER_CLI === "none") throw new AppServerError("server_not_running", "UnieAI Code's app server is not running, and starting it is turned off here.");
    throw new AppServerError("cli_not_found", "UnieAI Code was not found on this computer. Install it with `npm install -g @unieai/code`.");
  }
  log(`ensuring the app server with ${cli.source ?? "a"} CLI: ${[cli.command, ...cli.args].join(" ")}`);
  const { code, stderr, timedOut } = await run({ cli, home, env, nodePath });
  if (code === 0) {
    const dial = target();
    if (dial) return { socketPath, target: dial, via: "cli" };
    throw new AppServerError("server_start_failed", "UnieAI Code reported the app server as started, but it left no address to dial.");
  }
  const why = lastLine(stderr);
  log(`cli ensure failed (${code}${timedOut ? ", timed out" : ""}): ${why}`);
  if (ONLY_UAC.test(stderr)) {
    throw new AppServerError("engine_not_uac", "UnieAI Code is set to the codex engine. The side panel works with the Rabi Harness engine: switch with /engine in the terminal.");
  }
  // A server that runs anyway (started by a terminal, or by a CLI without the subcommand) is still usable.
  const live = await running();
  if (live) return live;
  if (!signedIn()) throw new AppServerError("not_signed_in", "UnieAI Code is not signed in on this computer. Run `unieai login`.");
  if (timedOut) throw new AppServerError("server_start_timeout", `UnieAI Code did not start its app server within ${Math.round(CLI_TIMEOUT_MS / 1000)} s${why ? `: ${why}` : "."}`);
  if (NO_SUBCOMMAND.test(stderr)) throw new AppServerError("cli_too_old", "This UnieAI Code is too old to start the side panel's engine. Update it with `npm install -g @unieai/code`.");
  throw new AppServerError("server_start_failed", `UnieAI Code could not start its app server${why ? `: ${why}` : "."}`);
}
