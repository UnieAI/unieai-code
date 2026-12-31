// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * harness.mjs — end-to-end harness for the browser bridge. Nothing in the
 * chain is stubbed: it runs the real `install` into a temporary home (with
 * the manifest only in the temporary profile's NativeMessagingHosts/),
 * starts Chrome for Testing on that profile with a build of the Rabi for
 * Chrome extension, serves the fixture pages on a loopback port, and talks to
 * `bin/unieai-browser.mjs mcp` over stdio exactly as an engine does.
 *
 *   const h = await startHarness({ routes: { "/x": (req, res) => res.end("x") } });
 *   const { text, isError, code } = await h.call("navigate", { url: h.url("/page.html") });
 *   await h.close();
 *
 * The browser is UNIEAI_BROWSER_E2E_CHROME, else the newest Chrome for
 * Testing in Playwright's cache (`findChrome()` returns null when there is
 * none, and the tests skip). Branded Chrome ignores --load-extension, and
 * the user's own Chrome and profile are never touched.
 * UNIEAI_BROWSER_E2E_HEADED=1 shows the browser.
 *
 * The extension is UNIEAI_BROWSER_E2E_EXTENSION: an unpacked build of the
 * Rabi for Chrome extension that carries the development key (so its id is
 * EXTENSION_ID) and reads every site without asking, which its
 * `npm run build:e2e` writes to `.output/e2e-chrome-mv3`. Without it the
 * suites skip (`e2eSkip()`).
 *
 * Windows: Chrome finds native messaging hosts only through the registry
 * (HKCU, then HKLM), never in the profile, so for the duration of a run the
 * harness also points HKCU\Software\Chromium\NativeMessagingHosts\
 * com.unieai.code_browser at the profile's manifest, and puts back what was
 * there (or removes it) on close or exit. Runs on one machine must not
 * overlap. Processes are found by command line through PowerShell and
 * killed as a tree with taskkill.
 *
 * The harness also keeps its own DevTools connection to the browser
 * (`--remote-debugging-port`), used only to observe (which targets have a
 * debugger attached) and for test-only steps the tools cannot do yet.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import http from "node:http";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { HOST_NAME } from "../../src/unieai-browser/protocol.mjs";

export const FIXTURES = fileURLToPath(new URL("./fixtures/", import.meta.url));
export const BIN = fileURLToPath(new URL("../../bin/unieai-browser.mjs", import.meta.url));
export const EXTENSION_ID = "pihcajjedfmkcahgjkkfjhjblhifehjj";

/** The extension build to load: UNIEAI_BROWSER_E2E_EXTENSION when it names an unpacked extension, else null. */
export function findExtension(env = process.env) {
  const dir = env.UNIEAI_BROWSER_E2E_EXTENSION;
  return dir && existsSync(path.join(dir, "manifest.json")) ? path.resolve(dir) : null;
}

/** Why a suite that needs the browser cannot run here, or false. */
export function e2eSkip(env = process.env) {
  if (!findChrome(env)) return "no Chrome for Testing found; set UNIEAI_BROWSER_E2E_CHROME or install one with Playwright";
  if (!findExtension(env)) {
    return env.UNIEAI_BROWSER_E2E_EXTENSION
      ? `UNIEAI_BROWSER_E2E_EXTENSION (${env.UNIEAI_BROWSER_E2E_EXTENSION}) has no manifest.json`
      : "UNIEAI_BROWSER_E2E_EXTENSION is not set: point it at a Rabi for Chrome build (`npm run build:e2e` there writes .output/e2e-chrome-mv3)";
  }
  return false;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const IS_WINDOWS = process.platform === "win32";

/** Chrome for Testing: UNIEAI_BROWSER_E2E_CHROME, else the newest in Playwright's cache, else null. */
export function findChrome(env = process.env) {
  if (env.UNIEAI_BROWSER_E2E_CHROME) return existsSync(env.UNIEAI_BROWSER_E2E_CHROME) ? env.UNIEAI_BROWSER_E2E_CHROME : null;
  const cache =
    process.platform === "darwin"
      ? path.join(homedir(), "Library", "Caches", "ms-playwright")
      : process.platform === "win32"
        ? path.join(env.LOCALAPPDATA ?? path.join(homedir(), "AppData", "Local"), "ms-playwright")
        : path.join(homedir(), ".cache", "ms-playwright");
  let dirs = [];
  try {
    dirs = readdirSync(cache).filter((name) => /^chromium-\d+$/.test(name));
  } catch {
    return null;
  }
  dirs.sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]));
  const candidates = {
    darwin: [
      "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
      "chrome-mac/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
      "chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
    ],
    linux: ["chrome-linux64/chrome", "chrome-linux/chrome"],
    win32: ["chrome-win64/chrome.exe", "chrome-win/chrome.exe"],
  }[process.platform] ?? [];
  for (const dir of dirs) {
    for (const candidate of candidates) {
      const file = path.join(cache, dir, candidate);
      if (existsSync(file)) return file;
    }
  }
  return null;
}

/** The environment child processes get: this home, and nothing that would point elsewhere. */
function childEnv(home, extra = {}) {
  const env = { ...process.env, UNIEAI_HOME: home, ...extra };
  delete env.CODEX_HOME;
  delete env.UNIEAI_BROWSER_HOST;
  for (const [key, value] of Object.entries(extra)) if (value === undefined) delete env[key];
  return env;
}

// ---------------------------------------------------------------------------
// Fixture server

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".png": "image/png", ".txt": "text/plain; charset=utf-8" };

const page = (title, body = "") => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body><h1>${title}</h1>${body}</body></html>`;

/**
 * Serve `fixtures/` plus built-in routes and `routes` (path -> handler
 * `(req, res, url)` or `{ status, headers, body }`). Built in:
 * `/status/<code>`, `/slow?ms=`, `/redirect?to=`, `/api/echo`.
 */
export async function startServer({ routes = {} } = {}) {
  const sockets = new Set();
  const builtIn = {
    "/api/echo": (req, res) => {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString("utf8") }));
      });
    },
    "/slow": (req, res, url) => {
      const ms = Math.min(Number(url.searchParams.get("ms")) || 1000, 120_000);
      const timer = setTimeout(() => {
        res.writeHead(200, { "content-type": MIME[".html"] });
        res.end(page("Slow page", `<p>Answered after ${ms} ms.</p>`));
      }, ms);
      req.on("close", () => clearTimeout(timer));
    },
    "/redirect": (req, res, url) => {
      res.writeHead(302, { location: url.searchParams.get("to") || "/page.html" });
      res.end();
    },
  };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const route = routes[url.pathname] ?? builtIn[url.pathname];
    if (typeof route === "function") return route(req, res, url);
    if (route) {
      res.writeHead(route.status ?? 200, { "content-type": MIME[".html"], ...route.headers });
      return res.end(route.body ?? "");
    }
    const status = url.pathname.match(/^\/status\/(\d{3})$/);
    if (status) {
      res.writeHead(Number(status[1]), { "content-type": MIME[".html"] });
      return res.end(page(`Status ${status[1]}`));
    }
    const file = path.join(FIXTURES, path.normalize(decodeURIComponent(url.pathname)).replace(/^([/\\])+/, ""));
    if (file.startsWith(FIXTURES) && existsSync(file) && statSync(file).isFile()) {
      res.writeHead(200, { "content-type": MIME[path.extname(file)] ?? "application/octet-stream" });
      return res.end(readFileSync(file));
    }
    res.writeHead(404, { "content-type": MIME[".html"] });
    res.end(page("Not found"));
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    port,
    url: (pathname = "/") => `http://127.0.0.1:${port}${pathname}`,
    close: () =>
      new Promise((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

// ---------------------------------------------------------------------------
// MCP client over stdio

/** What a tools/call result says, flattened for assertions. */
function toolOutcome(message) {
  if (message.error) return { text: message.error.message, images: [], isError: true, code: `rpc:${message.error.code}`, raw: message };
  const content = message.result?.content ?? [];
  return {
    text: content.filter((block) => block.type === "text").map((block) => block.text).join("\n"),
    images: content.filter((block) => block.type === "image"),
    isError: Boolean(message.result?.isError),
    code: message.result?._meta?.["unieai/errorCode"] ?? null,
    raw: message,
  };
}

/**
 * Start `bin/unieai-browser.mjs mcp` with `home` and initialize it; or
 * `command` with `argv`, such as the CLI's `browser mcp` as config.toml names it.
 * @returns {Promise<{ pid: number, rpc: Function, request: Function, notify: Function, call: Function, listTools: Function, kill: Function, close: Function, exited: Promise<number|null>, stderr: () => string }>}
 */
export async function startMcp({ home, cwd = home, args = [], env = {}, command = process.execPath, argv = [BIN, "mcp", ...args] } = {}) {
  const child = spawn(command, argv, { cwd, env: childEnv(home, env), stdio: ["pipe", "pipe", "pipe"] });
  const pending = new Map();
  let nextId = 1;
  let buffered = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffered += chunk;
    const lines = buffered.split("\n");
    buffered = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      const message = JSON.parse(line);
      const waiter = pending.get(message.id);
      if (waiter) {
        pending.delete(message.id);
        waiter(message);
      }
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const exited = new Promise((resolve) => child.on("exit", (code) => resolve(code)));
  exited.then(() => {
    for (const [id, waiter] of pending) waiter({ jsonrpc: "2.0", id, error: { code: -1, message: "the MCP server exited" } });
    pending.clear();
  });

  const write = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
  /** Send a request; `response` resolves with the raw JSON-RPC answer. */
  const request = (method, params = {}) => {
    const id = nextId++;
    const response = new Promise((resolve) => pending.set(id, resolve));
    write({ jsonrpc: "2.0", id, method, params });
    return { id, response };
  };
  const rpc = async (method, params = {}, { timeoutMs = 60_000 } = {}) => {
    const { id, response } = request(method, params);
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${method} (id ${id}) got no answer within ${timeoutMs} ms`)), timeoutMs);
    });
    try {
      return await Promise.race([response, timeout]);
    } finally {
      clearTimeout(timer);
    }
  };
  const notify = (method, params = {}) => write({ jsonrpc: "2.0", method, params });
  const client = {
    pid: child.pid,
    exited,
    stderr: () => stderr,
    request,
    rpc,
    notify,
    /** tools/call → `{ text, images, isError, code, raw }`. */
    call: async (tool, args = {}, options) => toolOutcome(await rpc("tools/call", { name: tool, arguments: args }, options)),
    listTools: async () => (await rpc("tools/list")).result.tools,
    kill: async (signal = "SIGKILL") => {
      child.kill(signal);
      return exited;
    },
    close: async () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.stdin.end();
      const done = await Promise.race([exited.then(() => true), sleep(3000).then(() => false)]);
      if (!done) {
        child.kill("SIGKILL");
        await exited;
      }
    },
  };
  const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "unieai-browser-e2e", version: "1" } }, { timeoutMs: 10_000 });
  if (init.error) throw new Error(`initialize failed: ${init.error.message}`);
  notify("notifications/initialized");
  return client;
}

// ---------------------------------------------------------------------------
// The harness's own DevTools connection

async function connectDevTools(profile, deadline) {
  const file = path.join(profile, "DevToolsActivePort");
  while (!existsSync(file) || !readFileSync(file, "utf8").includes("\n")) {
    if (Date.now() > deadline) throw new Error("Chrome did not open its DevTools port");
    await sleep(50);
  }
  const [port, browserPath] = readFileSync(file, "utf8").trim().split(/\r?\n/);
  const ws = new WebSocket(`ws://127.0.0.1:${port}${browserPath}`);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error("could not connect to Chrome's DevTools port"));
  });
  let nextId = 1;
  const pending = new Map();
  const listeners = new Set();
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (!message.id) {
      for (const listener of [...listeners]) listener(message);
      return;
    }
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    if (message.error) waiter.reject(new Error(`${waiter.method}: ${message.error.message}`));
    else waiter.resolve(message.result);
  };
  const send = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject, method });
      ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  /** Every event: `listener({ method, params, sessionId })`. Returns the unsubscribe function. */
  const on = (listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  return { send, on, close: () => ws.close() };
}

// ---------------------------------------------------------------------------
// Processes

/** Pids of processes whose command line contains `needle`. */
function processesMatching(needle) {
  const result = IS_WINDOWS
    ? // The needle travels in the environment, so no quoting can go wrong; PowerShell's own command line does not contain it.
      spawnSync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($env:UB_E2E_NEEDLE) } | ForEach-Object { $_.ProcessId }"],
        { encoding: "utf8", env: { ...process.env, UB_E2E_NEEDLE: needle }, windowsHide: true },
      )
    : spawnSync("pgrep", ["-f", needle], { encoding: "utf8" });
  return String(result.stdout ?? "")
    .split(/\r?\n/)
    .map((line) => Number(line.trim()))
    .filter((pid) => pid && pid !== process.pid);
}

/** Pids of the native hosts serving `home` (the wrapper quotes the home on Windows, not on POSIX). */
export const nativeHostPids = (home) => processesMatching(IS_WINDOWS ? `native-host --home "${home}"` : `native-host --home ${home}`);

/** Signal a process group (POSIX), or end a process tree (Windows has no signals to send: taskkill /t /f). */
function killGroup(pid, signal) {
  if (IS_WINDOWS) {
    spawnSync("taskkill", ["/pid", String(pid), "/t", "/f"], { stdio: "ignore", windowsHide: true });
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {}
  }
}

function killPid(pid) {
  if (IS_WINDOWS) return killGroup(pid);
  try {
    process.kill(pid, "SIGKILL");
  } catch {}
}

// ---------------------------------------------------------------------------
// Windows: the native messaging host in the registry

/**
 * Chromium's key: Chrome for Testing reads it (and Chrome's, not one of its
 * own), and so do Chromium builds, so a run needs no other.
 */
const WINDOWS_HOST_VENDORS = ["Chromium"];

const reg = (args) => spawnSync("reg", args, { encoding: "utf8", windowsHide: true });
const regKeyExists = (key) => reg(["query", key]).status === 0;

/**
 * Point every vendor's host key at `manifestPath`. Returns the function that
 * puts the registry back: earlier values restored, keys that did not exist
 * removed, with the parents that had to be created for them.
 */
function registerWindowsHost(manifestPath) {
  const saved = [];
  for (const vendor of WINDOWS_HOST_VENDORS) {
    const key = `HKCU\\Software\\${vendor}\\NativeMessagingHosts\\${HOST_NAME}`;
    const parts = key.split("\\");
    let created = null;
    for (let depth = 3; depth <= parts.length && !created; depth++) {
      const ancestor = parts.slice(0, depth).join("\\");
      if (!regKeyExists(ancestor)) created = ancestor;
    }
    const query = created ? null : reg(["query", key, "/ve"]);
    const previous = query?.status === 0 ? (query.stdout.match(/REG_SZ\s+(.*?)\s*$/m)?.[1] ?? "") : null;
    saved.push({ key, created, previous });
    const added = reg(["add", key, "/ve", "/t", "REG_SZ", "/d", manifestPath, "/f"]);
    if (added.status !== 0) throw new Error(`reg add ${key} failed: ${added.stderr}`);
  }
  let restored = false;
  return () => {
    if (restored) return;
    restored = true;
    for (const { key, created, previous } of saved.reverse()) {
      if (created) reg(["delete", created, "/f"]);
      else if (previous !== null) reg(["add", key, "/ve", "/t", "REG_SZ", "/d", previous, "/f"]);
      else reg(["delete", key, "/f"]);
    }
  };
}

/** Wait until no process mentions `needle`, killing stragglers at the end. Returns those that would not die. */
async function reap(needle, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!processesMatching(needle).length) return [];
    await sleep(100);
  }
  for (const pid of processesMatching(needle)) killPid(pid);
  await sleep(300);
  return processesMatching(needle);
}

// ---------------------------------------------------------------------------
// The harness

/**
 * Start everything. `routes` are added to the fixture server.
 * @returns the harness: `call(tool, args)`, `listTools()`, `rpc(method, params)`, `url(path)`,
 *   `mcp` (the first MCP client), `startMcp()` (another one on the same home), `devtools`,
 *   `targets()`, `pageTarget(urlPart)`, `pageEval(urlPart, expression)`, `clickInPage(urlPart, selector)`, `extensionEval(expression)`,
 *   `home`, `profile`, `close()` (resolves to the processes that outlived it, none expected).
 */
export async function startHarness({
  routes = {},
  chrome = findChrome(),
  extension = findExtension(),
  headed = process.env.UNIEAI_BROWSER_E2E_HEADED === "1",
  readyTimeoutMs = 30_000,
  browserArgs = [],
  browserEnv = {},
  // Where the run's home, profile and workspace go (removed on close); a new temp folder by default.
  root: givenRoot = null,
  // The install's environment: no CLI is recorded unless a test asks, so no test starts a real UnieAI Code.
  installEnv = { UNIEAI_BROWSER_CLI: "none" },
  // Run install some other way (`({ home, manifestDir, env }) => summary`), such as through the CLI.
  install: installWith = null,
  // Called with the home before install, to put files in it.
  prepareHome = null,
} = {}) {
  if (!chrome) throw new Error("No Chrome for Testing found; set UNIEAI_BROWSER_E2E_CHROME or install one with Playwright.");
  if (!extension) throw new Error("No extension to load; set UNIEAI_BROWSER_E2E_EXTENSION to a Rabi for Chrome build.");
  const root = givenRoot ?? mkdtempSync(path.join(tmpdir(), "ub-e2e-"));
  const home = path.join(root, "home");
  const profile = path.join(root, "profile");
  const work = path.join(root, "e2e-workspace");
  const resources = { server: null, browser: null, devtools: null, clients: [], unregister: null };
  let exitGuard = null;

  const close = async () => {
    process.off("exit", exitGuard ?? (() => {}));
    await Promise.all(resources.clients.map((client) => client.close().catch(() => {})));
    resources.devtools?.close();
    if (resources.browser && resources.browser.exitCode === null && resources.browser.signalCode === null) {
      const exited = new Promise((resolve) => resources.browser.once("exit", resolve));
      killGroup(resources.browser.pid, "SIGTERM");
      if (!(await Promise.race([exited.then(() => true), sleep(5000).then(() => false)]))) killGroup(resources.browser.pid, "SIGKILL");
    }
    await resources.server?.close();
    // Chrome's helpers and the native host (which exits when its stdin closes) carry these paths in their command lines.
    // On Windows the wrapper quotes the home, and cmd.exe runs it: the temp root names all of them.
    const leftovers = IS_WINDOWS ? await reap(root) : [...(await reap(profile)), ...(await reap(`native-host --home ${home}`))];
    resources.unregister?.();
    // Windows may hold a file of a process that just ended for a moment.
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    return leftovers;
  };

  try {
    mkdirSync(work, { recursive: true });
    mkdirSync(home, { recursive: true });
    await prepareHome?.(home);
    resources.server = await startServer({ routes });

    const manifestDir = path.join(profile, "NativeMessagingHosts");
    let summary;
    if (installWith) {
      summary = await installWith({ home, manifestDir, env: childEnv(home, installEnv) });
    } else {
      const installed = spawnSync(process.execPath, [BIN, "install", "--manifest-dir", manifestDir, "--json"], {
        env: childEnv(home, installEnv),
        encoding: "utf8",
      });
      if (installed.status !== 0) throw new Error(`install failed: ${installed.stderr}`);
      summary = JSON.parse(installed.stdout);
    }
    if (IS_WINDOWS) resources.unregister = registerWindowsHost(summary.manifests[0].path);

    const args = [
      ...(headed ? [] : ["--headless=new"]),
      `--user-data-dir=${profile}`,
      `--load-extension=${extension}`,
      `--disable-extensions-except=${extension}`,
      "--remote-debugging-port=0",
      "--no-first-run",
      "--no-default-browser-check",
      "--use-mock-keychain",
      "--password-store=basic",
      "--disable-sync",
      "--disable-background-networking",
      "--disable-component-update",
      "--window-size=1280,900",
      ...browserArgs,
      "about:blank",
    ];
    // `browserEnv` reaches the native host too: Chrome starts it with its own environment. The host
    // runs no CLI unless a test names one (at the extension's hello it would add the MCP server).
    resources.browser = spawn(chrome, args, { detached: true, windowsHide: true, stdio: ["ignore", "ignore", "pipe"], env: childEnv(home, { UNIEAI_BROWSER_CLI: "none", ...browserEnv }) });
    let browserLog = "";
    resources.browser.stderr.setEncoding("utf8");
    resources.browser.stderr.on("data", (chunk) => {
      browserLog = (browserLog + chunk).slice(-20_000);
    });
    // A test process that dies without close() must not leave Chrome behind.
    const browserPid = resources.browser.pid;
    exitGuard = () => {
      killGroup(browserPid, "SIGKILL");
      resources.unregister?.();
    };
    process.on("exit", exitGuard);

    const deadline = Date.now() + readyTimeoutMs;
    resources.devtools = await connectDevTools(profile, deadline);

    const first = await startMcp({ home, cwd: work });
    resources.clients.push(first);
    // Ready once a tool call reaches the extension (the worker has started and connected its host).
    let last = null;
    while (Date.now() < deadline) {
      last = await first.call("tabs", { action: "list" }, { timeoutMs: 10_000 });
      if (!last.isError) break;
      await sleep(250);
    }
    if (!last || last.isError) throw new Error(`the extension never answered: ${last?.text}\n--- MCP stderr ---\n${first.stderr()}\n--- browser stderr ---\n${browserLog}`);

    const devtools = resources.devtools;
    const targets = async () => (await devtools.send("Target.getTargets")).targetInfos;
    const pageTarget = async (urlPart) => (await targets()).find((target) => target.type === "page" && target.url.includes(urlPart)) ?? null;
    /** Run `fn(send)` on a page target through the harness's own DevTools session, then detach. */
    const withTarget = async (targetId, fn) => {
      const { sessionId } = await devtools.send("Target.attachToTarget", { targetId, flatten: true });
      try {
        return await fn((method, params) => devtools.send(method, params, sessionId), sessionId);
      } finally {
        await devtools.send("Target.detachFromTarget", { sessionId }).catch(() => {});
      }
    };

    return {
      home,
      profile,
      chrome,
      install: summary,
      server: resources.server,
      url: resources.server.url,
      mcp: first,
      call: first.call,
      listTools: first.listTools,
      rpc: first.rpc,
      devtools,
      targets,
      pageTarget,
      /** Another MCP server on the same home: a second agent session. */
      async startMcp(options = {}) {
        const client = await startMcp({ home, cwd: work, ...options });
        resources.clients.push(client);
        return client;
      },
      /**
       * Evaluate `expression` in the main world of the page whose URL contains
       * `urlPart`, outside the tools under test: for facts that differ by
       * platform, such as a classic scrollbar's width on Windows.
       */
      async pageEval(urlPart, expression) {
        const target = await pageTarget(urlPart);
        if (!target) throw new Error(`no page with ${urlPart}`);
        return withTarget(target.targetId, async (send) => (await send("Runtime.evaluate", { expression, returnByValue: true })).result.value);
      },
      /** A real mouse click on `selector` in the page whose URL contains `urlPart`, outside the tools under test. */
      /** Run `fn(send)` with DevTools commands on the page whose URL contains `urlPart` (input events, emulation). */
      async inPage(urlPart, fn) {
        const target = await pageTarget(urlPart);
        if (!target) throw new Error(`no page with ${urlPart}`);
        return withTarget(target.targetId, fn);
      },
      async clickInPage(urlPart, selector) {
        const target = await pageTarget(urlPart);
        if (!target) throw new Error(`no page with ${urlPart}`);
        return withTarget(target.targetId, async (send) => {
          const { result } = await send("Runtime.evaluate", {
            expression: `(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`,
            returnByValue: true,
          });
          const { x, y } = result.value;
          await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
          await send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
          await send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
        });
      },
      /**
       * Evaluate `expression` in the extension's isolated world (`unieai_code`)
       * of the page whose URL contains `urlPart`, to look at page/runtime.js
       * directly. The world exists once the extension has called into the page.
       */
      async pageWorldEval(urlPart, expression) {
        const target = await pageTarget(urlPart);
        if (!target) throw new Error(`no page with ${urlPart}`);
        return withTarget(target.targetId, async (send, sessionId) => {
          const contexts = [];
          const stop = devtools.on((message) => {
            if (message.sessionId === sessionId && message.method === "Runtime.executionContextCreated") contexts.push(message.params.context);
          });
          try {
            await send("Runtime.enable");
            const { frameTree } = await send("Page.getFrameTree");
            const world = contexts.find((context) => context.name === "unieai_code" && context.auxData?.frameId === frameTree.frame.id);
            if (!world) throw new Error(`no unieai_code world in ${target.url}; contexts: ${contexts.map((context) => context.name || "main").join(", ")}`);
            const { result, exceptionDetails } = await send("Runtime.evaluate", { expression, contextId: world.id, returnByValue: true, awaitPromise: true });
            if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
            return result.value;
          } finally {
            stop();
            await send("Runtime.disable").catch(() => {});
          }
        });
      },
      /** Evaluate `expression` in an extension page (the side panel, the prompt window) whose URL contains `urlPart`. */
      async extensionPageEval(urlPart, expression, { userGesture = false } = {}) {
        const target = (await targets()).find((entry) => entry.type === "page" && entry.url.startsWith(`chrome-extension://${EXTENSION_ID}/`) && entry.url.includes(urlPart));
        if (!target) throw new Error(`no extension page with ${urlPart}`);
        return withTarget(target.targetId, async (send) => {
          const { result, exceptionDetails } = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture });
          if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
          return result.value;
        });
      },
      /** Evaluate in the extension's service worker (for test setup such as the block list). */
      async extensionEval(expression) {
        const worker = (await targets()).find((target) => target.type === "service_worker" && target.url.startsWith(`chrome-extension://${EXTENSION_ID}/`));
        if (!worker) throw new Error("the extension's service worker is not running");
        return withTarget(worker.targetId, async (send) => {
          const { result, exceptionDetails } = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
          if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
          return result.value;
        });
      },
      browserLog: () => browserLog,
      close,
    };
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}
