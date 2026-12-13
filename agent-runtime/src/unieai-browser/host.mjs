// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * host.mjs — the native messaging host: a relay between the extension
 * (Chrome native messaging on stdio) and MCP servers (newline-delimited JSON
 * on a local socket). Chrome starts one per browser profile when the
 * extension calls `chrome.runtime.connectNative`, through the wrapper
 * `unieai browser install` wrote.
 *
 * Browser state lives in the extension; this process only assigns session
 * ids, routes requests and responses by session and id, and keeps the
 * registry file MCP servers find it by. It also carries the extension's side
 * panel to the uac app server (panel-relay.mjs): those frames come only from
 * stdin, never from the socket. It exits when stdin ends (the
 * extension or the browser went away) or on SIGTERM/SIGINT, and removes its
 * socket and registry file on the way out.
 *
 * Nothing but frames may be written to stdout: Chrome reads it.
 */
import { chmodSync, existsSync, lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { isPipeName } from "../app-server/unieai-local-endpoint.mjs";
import { FrameDecoder, LineDecoder, encodeFrame, encodeLine } from "./native-messaging.mjs";
import { ensureAppServer, findCli, runCli } from "./app-server-start.mjs";
import { createPanelRelay } from "./panel-relay.mjs";
import { connectedMarkerPath, disabledMarkerPath, hostsDir, mcpStatePath, registryFile, socketEndpoint } from "./paths.mjs";
import {
  BROWSER_VERSION,
  ERROR_CODES,
  MAX_CLIENT_LINE_BYTES,
  MAX_EXTENSION_TO_HOST_BYTES,
  MAX_HOST_TO_EXTENSION_BYTES,
  PROTOCOL,
  protocolMismatchMessage,
} from "./protocol.mjs";

/**
 * A directory only the user can enter. On a shared temp dir another user
 * could have created it first, so ownership and mode are checked, not assumed.
 */
/** What this host offers the extension beyond protocol 1's relay. */
export const HOST_FEATURES = Object.freeze(["panel"]);

export function ensurePrivateDir(dir, { platform = process.platform } = {}) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (platform === "win32") return;
  const stat = lstatSync(dir);
  if (!stat.isDirectory()) throw new Error(`${dir} is not a directory`);
  const uid = process.getuid?.();
  if (uid !== undefined && stat.uid !== uid) throw new Error(`${dir} belongs to another user`);
  if ((stat.mode & 0o777) !== 0o700) chmodSync(dir, 0o700);
}

const RENAME_RETRY_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);

/**
 * Write `data` as JSON through a temporary file, so readers never see half a
 * file. On Windows replacing a file fails while another process has it open
 * (an MCP server reading the hosts registry at that moment), so the rename is
 * retried briefly; the temporary file never outlives a failure.
 */
export function writeJsonAtomic(file, data, { mode = 0o600, rename = renameSync, attempts = 10 } = {}) {
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`, { mode });
  for (let attempt = 1; ; attempt++) {
    try {
      rename(temp, file);
      return;
    } catch (error) {
      if (attempt >= attempts || !RENAME_RETRY_CODES.has(error.code)) {
        rmSync(temp, { force: true });
        throw error;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 * attempt);
    }
  }
}

/**
 * Start the relay. `input` / `output` are the extension's stdio (streams of
 * native messaging frames). Resolves once the socket listens and the registry
 * file is written.
 * @returns {Promise<{ endpoint: string, registryPath: string, sessions: () => string[], close: (reason?: string) => Promise<void>, closed: Promise<string> }>}
 */
export async function startHost({
  home,
  origin = null,
  input = process.stdin,
  output = process.stdout,
  pid = process.pid,
  platform = process.platform,
  log = () => {},
  extensionGraceMs = 3000,
  env = process.env,
  panel = {},
  // Called once, at the extension's first hello on its protocol: `(extension) => Promise`.
  // The side panel's first server start waits for it (at most `setupWaitMs`).
  onExtension = null,
  setupWaitMs = SETUP_WAIT_MS,
}) {
  const startedAt = Date.now();
  /** What `onExtension` returned, until it settles; `setupStarted` keeps it to once per host. */
  let setup = null;
  let setupStarted = false;
  const dir = hostsDir(home, { platform });
  ensurePrivateDir(path.dirname(dir), { platform });
  ensurePrivateDir(dir, { platform });
  const socket = socketEndpoint(home, pid, { platform });
  if (socket.fallback) ensurePrivateDir(path.dirname(socket.path), { platform });
  if (socket.path) rmSync(socket.path, { force: true });
  const registryPath = registryFile(home, pid, { platform });

  /** @type {null | { id: string|null, version: string|null, browser: any, protocol: number|null, instance: string|null }} */
  let extension = null;
  const extensionWaiters = new Set();
  const clients = new Set();
  /** sessionId -> client */
  const sessions = new Map();
  let sessionSeq = 0;
  /** The side panel's relay (created below, once the frame writers exist). */
  let relay = null;
  let closing = null;
  let resolveClosed;
  const closed = new Promise((resolve) => (resolveClosed = resolve));

  const registry = () => ({
    pid,
    endpoint: socket.endpoint,
    protocol: PROTOCOL,
    hostVersion: BROWSER_VERSION,
    origin,
    startedAt: new Date(startedAt).toISOString(),
    ...(extension ? { extension: { id: extension.id, version: extension.version, browser: extension.browser, protocol: extension.protocol } } : {}),
    sessions: [...sessions.entries()].map(([id, client]) => ({ id, label: client.info?.label ?? null, name: client.info?.name ?? null, pid: client.info?.pid ?? null, ...(typeof client.info?.thread === "string" ? { thread: client.info.thread } : {}) })),
    // Threads this browser's side panel started: an MCP server serving one of
    // them picks this host (bridge-client.mjs).
    threads: relay ? relay.ownedThreads() : [],
  });
  const writeRegistry = () => {
    if (closing) return;
    try {
      writeJsonAtomic(registryPath, registry());
    } catch (error) {
      log(`registry write failed: ${error.message}`);
    }
  };

  const toExtension = (message) => {
    if (closing) return false;
    try {
      output.write(encodeFrame(message));
      return true;
    } catch (error) {
      log(`write to extension failed: ${error.message}`);
      return false;
    }
  };

  const extensionReady = () => Boolean(extension) && extension.protocol === PROTOCOL;

  /** Resolves true once the extension said hello, false when the grace period after start ran out. */
  const waitForExtension = () => {
    if (extension) return Promise.resolve(true);
    const left = extensionGraceMs - (Date.now() - startedAt);
    if (left <= 0) return Promise.resolve(false);
    return new Promise((resolve) => {
      const waiter = (ok) => {
        clearTimeout(timer);
        extensionWaiters.delete(waiter);
        resolve(ok);
      };
      const timer = setTimeout(() => waiter(Boolean(extension)), left);
      extensionWaiters.add(waiter);
    });
  };

  const send = (client, message) => {
    if (client.socket.destroyed) return;
    client.socket.write(encodeLine(message));
  };
  const respondError = (client, id, code, message) => send(client, { type: "response", id, error: { code, message } });

  const openSession = (client) => {
    const info = client.info ?? {};
    const allowOrigins = Array.isArray(info.allowOrigins) ? info.allowOrigins.filter((pattern) => typeof pattern === "string") : [];
    const thread = typeof info.thread === "string" && info.thread ? info.thread : null;
    toExtension({ type: "session_open", session: client.sessionId, client: { name: info.name ?? null, version: info.version ?? null, label: info.label ?? null, allowOrigins, ...(thread ? { thread } : {}) } });
  };

  const handleRequest = async (client, message) => {
    const { id } = message;
    if (!client.sessionId) return respondError(client, id ?? null, ERROR_CODES.invalidParams, "Send hello before any request.");
    if (typeof id !== "number" && typeof id !== "string") return respondError(client, null, ERROR_CODES.invalidParams, "A request needs an id.");
    if (typeof message.method !== "string" || !message.method) return respondError(client, id, ERROR_CODES.invalidParams, "A request needs a method.");
    if (client.protocol !== PROTOCOL) return respondError(client, id, ERROR_CODES.extensionUnavailable, protocolMismatchMessage("MCP server", client.protocol));
    // Pending from here on, so a cancel that arrives while waiting for the extension is honoured.
    const entry = { forwarded: false };
    client.pending.set(id, entry);
    const answer = (code, text) => {
      if (client.pending.get(id) !== entry) return;
      client.pending.delete(id);
      respondError(client, id, code, text);
    };
    if (!(await waitForExtension())) {
      return answer(ERROR_CODES.extensionUnavailable, "The Rabi for Chrome extension is not connected to this browser's host. Ask the user to check that the extension is turned on, then try again.");
    }
    if (extension.protocol !== PROTOCOL) return answer(ERROR_CODES.extensionUnavailable, protocolMismatchMessage("extension", extension.protocol));
    if (client.pending.get(id) !== entry || client.socket.destroyed || !sessions.has(client.sessionId)) return;
    let frame;
    try {
      frame = encodeFrame({ type: "request", session: client.sessionId, id, method: message.method, params: message.params ?? {} }, { maxBytes: MAX_HOST_TO_EXTENSION_BYTES });
    } catch (error) {
      if (error.code !== "frame_too_large") throw error;
      return answer(ERROR_CODES.invalidParams, `The request is too large for the browser (${error.message}). Send less data in one call.`);
    }
    try {
      output.write(frame);
      entry.forwarded = true;
    } catch (error) {
      answer(ERROR_CODES.extensionUnavailable, `Could not reach the extension: ${error.message}`);
    }
  };

  const handleClientMessage = (client, message) => {
    if (!message || typeof message !== "object") return;
    if (message.type === "hello") {
      client.protocol = message.protocol;
      if (!client.sessionId) {
        client.sessionId = `s${++sessionSeq}`;
        client.info = message.client && typeof message.client === "object" ? message.client : {};
        sessions.set(client.sessionId, client);
        if (extensionReady()) openSession(client);
        writeRegistry();
        log(`session ${client.sessionId} opened (${client.info?.label ?? "?"}, pid ${client.info?.pid ?? "?"})`);
      }
      send(client, {
        type: "hello_ack",
        protocol: PROTOCOL,
        sessionId: client.sessionId,
        host: { pid, version: BROWSER_VERSION },
        extension: extension ? { id: extension.id, version: extension.version, browser: extension.browser, protocol: extension.protocol } : null,
      });
      return;
    }
    if (message.type === "request") {
      handleRequest(client, message).catch((error) => {
        log(`request failed: ${error.stack ?? error}`);
        respondError(client, message.id ?? null, ERROR_CODES.internal, String(error.message ?? error));
      });
      return;
    }
    if (message.type === "cancel") {
      // Unknown or finished ids are ignored; the extension's late answer to a
      // cancelled request is dropped because it is no longer pending.
      const entry = client.pending.get(message.id);
      if (!entry) return;
      client.pending.delete(message.id);
      if (entry.forwarded) toExtension({ type: "cancel", session: client.sessionId, id: message.id });
      return;
    }
    log(`ignored client message of type ${message.type}`);
  };

  const dropClient = (client) => {
    if (!clients.delete(client)) return;
    if (client.sessionId && sessions.delete(client.sessionId)) {
      if (extensionReady()) toExtension({ type: "session_close", session: client.sessionId });
      writeRegistry();
      log(`session ${client.sessionId} closed`);
    }
  };

  const server = net.createServer((sock) => {
    if (closing) return sock.destroy();
    /** pending: request id -> { forwarded } until the extension answers or the client cancels. */
    const client = { socket: sock, sessionId: null, info: null, protocol: null, pending: new Map() };
    clients.add(client);
    const decoder = new LineDecoder({ maxBytes: MAX_CLIENT_LINE_BYTES, onInvalid: () => respondError(client, null, ERROR_CODES.invalidParams, "Each line must be one JSON object.") });
    sock.on("data", (chunk) => {
      let messages;
      try {
        messages = decoder.push(chunk);
      } catch (error) {
        log(`dropping client: ${error.message}`);
        sock.destroy();
        return;
      }
      for (const message of messages) handleClientMessage(client, message);
    });
    sock.on("error", () => {});
    sock.on("close", () => dropClient(client));
  });

  const handleExtensionMessage = (message) => {
    if (!message || typeof message !== "object") return;
    switch (message.type) {
      case "hello": {
        const info = message.extension ?? {};
        const instance = typeof info.instance === "string" && /^[\w-]{8,64}$/.test(info.instance) ? info.instance : null;
        extension = { id: info.id ?? null, version: info.version ?? null, browser: info.browser ?? null, protocol: message.protocol ?? null, instance };
        toExtension({ type: "hello_ack", protocol: PROTOCOL, host: { pid, version: BROWSER_VERSION }, features: HOST_FEATURES });
        if (extensionReady()) for (const client of sessions.values()) openSession(client);
        else log(`extension speaks protocol ${extension.protocol}, host ${PROTOCOL}`);
        for (const waiter of [...extensionWaiters]) waiter(true);
        writeRegistry();
        log(`extension ${extension.id} ${extension.version} said hello`);
        if (extensionReady() && onExtension && !setupStarted) {
          setupStarted = true;
          const said = extension;
          setup = Promise.resolve()
            .then(() => onExtension(said))
            .catch((error) => log(`setup after the extension's hello failed: ${error.message}`))
            .finally(() => (setup = null));
        }
        if (extensionReady()) relay.start();
        return;
      }
      case "panel_request":
        // The side panel's calls: only ever from stdin, the extension's port.
        if (extensionReady()) relay.handle(message);
        return;
      case "response": {
        const client = sessions.get(message.session);
        if (!client?.pending.get(message.id)?.forwarded) return;
        client.pending.delete(message.id);
        send(client, message.error ? { type: "response", id: message.id, error: message.error } : { type: "response", id: message.id, result: message.result ?? {} });
        return;
      }
      case "event": {
        const event = { type: "event", event: message.event, data: message.data ?? {} };
        if (message.session) {
          const client = sessions.get(message.session);
          if (client) send(client, event);
        } else {
          for (const client of sessions.values()) send(client, event);
        }
        return;
      }
      default:
        log(`ignored extension message of type ${message.type}`);
    }
  };

  const close = (reason = "closed") => {
    if (closing) return closing;
    relay.close();
    closing = new Promise((resolve) => {
      log(`host closing: ${reason}`);
      for (const waiter of [...extensionWaiters]) waiter(false);
      for (const client of clients) client.socket.destroy();
      server.close(() => resolve());
      setTimeout(resolve, 500).unref?.();
    }).then(() => {
      if (socket.path && !isPipeName(socket.endpoint)) rmSync(socket.path, { force: true });
      rmSync(registryPath, { force: true });
      resolveClosed(reason);
    });
    return closing;
  };

  relay = createPanelRelay({
    home,
    env,
    platform,
    log: (line) => log(`panel: ${line}`),
    instance: () => extension?.instance ?? null,
    onOwnedChange: writeRegistry,
    hostPid: pid,
    // A browser session the relay opened in this host (pointing before the thread existed) now serves `thread`.
    bindThread: (sessionId, thread, label) => {
      const client = sessions.get(sessionId);
      if (!client || client.info?.pid !== pid || client.info?.name !== "unieai-panel") return false;
      client.info = { ...client.info, thread, label: label ?? null };
      if (extensionReady()) openSession(client);
      writeRegistry();
      return true;
    },
    send: (message) => {
      if (closing) return false;
      try {
        output.write(encodeFrame(message, { maxBytes: MAX_HOST_TO_EXTENSION_BYTES }));
        return true;
      } catch (error) {
        log(`panel frame not sent: ${error.message}`);
        return false;
      }
    },
    ...panel,
    // A session the panel starts reads config.toml when it opens: let the
    // browser MCP server be added there first (afterExtensionHello).
    ensureServer: async (options) => {
      if (setup) {
        let timer;
        await Promise.race([setup, new Promise((resolve) => (timer = setTimeout(resolve, setupWaitMs)))]);
        clearTimeout(timer);
      }
      return (panel.ensureServer ?? ((opts) => ensureAppServer(opts)))(options);
    },
  });

  const frames = new FrameDecoder({ maxBytes: MAX_EXTENSION_TO_HOST_BYTES, onInvalid: (error) => log(`unreadable frame from the extension: ${error.message}`) });
  input.on("data", (chunk) => {
    let messages;
    try {
      messages = frames.push(chunk);
    } catch (error) {
      log(`extension stream broken: ${error.message}`);
      close("bad frame from the extension");
      return;
    }
    for (const message of messages) handleExtensionMessage(message);
  });
  input.on("end", () => close("stdin ended"));
  input.on("close", () => close("stdin closed"));
  input.on("error", (error) => close(`stdin error: ${error.message}`));
  output.on?.("error", (error) => close(`stdout error: ${error.message}`));

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    // The hosts dir is already 0700; the umask also keeps the socket from
    // being group/world accessible in the moment before the chmod below.
    const umask = platform === "win32" ? null : process.umask(0o177);
    try {
      server.listen(socket.endpoint, () => {
        server.off("error", reject);
        resolve();
      });
    } finally {
      if (umask !== null) process.umask(umask);
    }
  });
  if (socket.path) {
    try {
      chmodSync(socket.path, 0o600);
    } catch {}
  }
  writeRegistry();
  log(`host ${pid} listening on ${socket.endpoint}`);

  return {
    endpoint: socket.endpoint,
    registryPath,
    sessions: () => [...sessions.keys()],
    close,
    closed,
  };
}

/** How long the side panel's first server start waits for the setup after the extension's hello. */
export const SETUP_WAIT_MS = 20_000;
/** How long the CLI may take to add the browser MCP server. */
const SETUP_CLI_TIMEOUT_MS = 60_000;

/**
 * The extension connected: the moment the browser tools have a browser to
 * work in. Record it (`connected.json`, written once per home, never
 * overwritten), and while the CLI has not yet dealt with config.toml's browser
 * MCP server (no `mcp.json`) and the user has not turned the bridge off (no
 * `disabled.json`), have the CLI add it: `<cli> browser install --auto`,
 * which leaves an entry the user wrote alone. Until the extension first
 * connects, sessions carry no browser tools; afterwards, a session the side
 * panel starts finds the server in config.toml with no terminal step.
 * Resolves `{ ran, code?, stderr?, timedOut? }`.
 */
export async function afterExtensionHello({
  home,
  extension = null,
  env = process.env,
  platform = process.platform,
  nodePath = process.execPath,
  findCliFor = () => findCli({ home, env, nodePath, platform }),
  run = runCli,
  timeoutMs = SETUP_CLI_TIMEOUT_MS,
  log = () => {},
  now = () => new Date(),
}) {
  try {
    ensurePrivateDir(path.dirname(connectedMarkerPath(home, { platform })), { platform });
    writeFileSync(
      connectedMarkerPath(home, { platform }),
      `${JSON.stringify({ firstAt: now().toISOString(), extension: { id: extension?.id ?? null, version: extension?.version ?? null, browser: extension?.browser ?? null } }, null, 2)}\n`,
      { flag: "wx", mode: 0o600 },
    );
    log("recorded the extension's first connection on this machine");
  } catch (error) {
    if (error.code !== "EEXIST") log(`could not record the extension's connection: ${error.message}`);
  }
  if (existsSync(mcpStatePath(home, { platform })) || existsSync(disabledMarkerPath(home, { platform }))) return { ran: false };
  const cli = findCliFor();
  if (!cli) {
    log("no UnieAI Code CLI found to add the browser MCP server with");
    return { ran: false };
  }
  const result = await run({ cli, home, env, nodePath, timeoutMs, args: ["browser", "install", "--auto"] });
  const last = String(result.stderr ?? "").trim().split(/\r?\n/).at(-1) ?? "";
  log(`${[cli.command, ...cli.args].join(" ")} browser install --auto: exit ${result.code}${result.timedOut ? " (timed out)" : ""}${last ? `: ${last}` : ""}`);
  return { ran: true, ...result };
}

/** Parse what Chrome passes the host: the caller's origin, and on Windows `--parent-window=<hwnd>`. */
export function originFromArgs(args) {
  return args.find((arg) => /^chrome-extension:\/\//.test(arg)) ?? null;
}

/**
 * Run as the process Chrome started: stdio is the extension's port. Exits the
 * process when the relay closes.
 */
export async function runNativeHost({ home, args = [], log = () => {} }) {
  const host = await startHost({ home, origin: originFromArgs(args), log, onExtension: (extension) => afterExtensionHello({ home, extension, log }) });
  const stop = (reason) => host.close(reason);
  process.on("SIGTERM", () => stop("SIGTERM"));
  process.on("SIGINT", () => stop("SIGINT"));
  process.on("SIGHUP", () => stop("SIGHUP"));
  process.on("uncaughtException", (error) => {
    log(`uncaught: ${error.stack ?? error}`);
    host.close("crash").finally(() => process.exit(1));
  });
  await host.closed;
  process.exit(0);
}
