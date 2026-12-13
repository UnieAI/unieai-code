// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * bridge-client.mjs — how the MCP server reaches a native host: find the
 * live hosts in `<home>/browser/hosts/`, dial the one `UNIEAI_BROWSER_HOST`
 * pins, else the one whose side panel started this session's thread (the
 * thread comes from `UNIEAI_BROWSER_THREAD`, which the uac server sets per
 * thread), else the newest, on the first request, say hello, then send
 * requests and match responses by id. A dropped connection fails what was in
 * flight and is dialled again on the next request, so a browser restarted
 * between tool calls is picked up without restarting the MCP server.
 *
 * Every failure is a BridgeError with a `code` from the protocol's table and
 * a `message` written for the model.
 */
import { lstatSync, readdirSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { isPipeName } from "../app-server/unieai-local-endpoint.mjs";
import { LineDecoder, encodeLine } from "./native-messaging.mjs";
import { hostsDir } from "./paths.mjs";
import { BROWSER_VERSION, ERROR_CODES, MAX_HOST_LINE_BYTES, NO_HOST_MESSAGE, PROTOCOL, protocolMismatchMessage } from "./protocol.mjs";

export class BridgeError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "BridgeError";
    this.code = code;
  }
}

/** Whether a process with `pid` exists (EPERM means it does, owned by someone else). */
export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

/** Remove a dead host's registry file and its socket file (only a socket, never anything else). */
function removeHostFiles(file, entry) {
  rmSync(file, { force: true });
  const endpoint = entry?.endpoint;
  if (!endpoint || isPipeName(endpoint)) return;
  try {
    if (lstatSync(endpoint).isSocket()) rmSync(endpoint, { force: true });
  } catch {}
}

/**
 * Live hosts, newest first. Entries whose process is gone are dropped and,
 * with `prune`, their files deleted.
 */
export function listHosts({ home, platform = process.platform, isAlive = pidAlive, prune = true } = {}) {
  const dir = hostsDir(home, { platform });
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const hosts = [];
  for (const name of names) {
    if (!/^\d+\.json$/.test(name)) continue;
    const file = path.join(dir, name);
    let entry;
    try {
      entry = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      continue;
    }
    if (!isAlive(entry?.pid)) {
      if (prune) removeHostFiles(file, entry);
      continue;
    }
    if (typeof entry.endpoint !== "string" || !entry.endpoint) continue;
    hosts.push({ ...entry, file });
  }
  return hosts.sort((a, b) => (Date.parse(b.startedAt) || 0) - (Date.parse(a.startedAt) || 0) || b.pid - a.pid);
}

/**
 * `hosts` with those whose side panel started `thread` first (the browser
 * the user started it from), the rest in their order.
 */
export function preferThreadHost(hosts, thread) {
  if (!thread) return hosts;
  const own = hosts.filter((entry) => Array.isArray(entry.threads) && entry.threads.includes(thread));
  return own.length ? [...own, ...hosts.filter((entry) => !own.includes(entry))] : hosts;
}

const DROPPED_MESSAGE = "The connection to the browser closed before it answered. Try again; if it keeps failing, ask the user to check that Chrome is still running.";

/**
 * A lazily connected client of one host.
 * @param {object} options
 * @param {string} options.home
 * @param {{ name?: string, version?: string, label?: string, pid?: number, allowOrigins?: string[], thread?: string|null }} [options.client]
 *   what the host and the extension's side panel show for this session; `allowOrigins` travels to the extension's session as is;
 *   `thread` names the agent thread this session serves
 * @param {(event: string, data: object) => void} [options.onEvent]
 */
export function createBridge({
  home,
  client = {},
  env = process.env,
  platform = process.platform,
  log = () => {},
  connectTimeoutMs = 5000,
  defaultTimeoutMs = 60_000,
  onEvent = () => {},
} = {}) {
  let conn = null;
  let connecting = null;
  let seq = 0;
  let closed = false;
  // Read when dialling: the MCP client's name only arrives with `initialize`.
  const hello = () => ({
    name: client.name ?? "unieai-browser",
    version: client.version ?? BROWSER_VERSION,
    pid: client.pid ?? process.pid,
    label: client.label ?? null,
    allowOrigins: [...(client.allowOrigins ?? [])],
    ...(client.thread ? { thread: client.thread } : {}),
  });

  const dial = (entry) =>
    new Promise((resolve, reject) => {
      const socket = net.connect(entry.endpoint);
      const pending = new Map();
      const state = { socket, pending, entry, sessionId: null, host: null, extension: null, open: false };
      let settled = false;
      const fail = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        reject(error);
      };
      const timer = setTimeout(() => fail(new BridgeError(ERROR_CODES.extensionUnavailable, `The browser host (pid ${entry.pid}) did not answer. ${NO_HOST_MESSAGE}`)), connectTimeoutMs);
      const decoder = new LineDecoder({ maxBytes: MAX_HOST_LINE_BYTES, onInvalid: () => log("unreadable line from the host") });
      socket.on("connect", () => socket.write(encodeLine({ type: "hello", protocol: PROTOCOL, client: hello() })));
      socket.on("data", (chunk) => {
        let messages;
        try {
          messages = decoder.push(chunk);
        } catch (error) {
          log(`host stream broken: ${error.message}`);
          socket.destroy();
          return;
        }
        for (const message of messages) {
          if (message?.type === "hello_ack" && !settled) {
            if (message.protocol !== PROTOCOL) {
              fail(new BridgeError(ERROR_CODES.extensionUnavailable, protocolMismatchMessage("native host", message.protocol)));
              return;
            }
            settled = true;
            clearTimeout(timer);
            state.sessionId = message.sessionId;
            state.host = message.host ?? null;
            state.extension = message.extension ?? null;
            state.open = true;
            log(`connected to host ${entry.pid} as session ${state.sessionId}`);
            resolve(state);
          } else if (message?.type === "response") {
            const waiter = pending.get(message.id);
            if (!waiter) continue;
            pending.delete(message.id);
            clearTimeout(waiter.timer);
            if (message.error) waiter.reject(new BridgeError(message.error.code ?? ERROR_CODES.internal, message.error.message ?? "The browser reported an error."));
            else waiter.resolve(message.result ?? {});
          } else if (message?.type === "event") {
            try {
              onEvent(message.event, message.data ?? {});
            } catch (error) {
              log(`event handler failed: ${error.message}`);
            }
          }
        }
      });
      socket.on("error", (error) => {
        log(`host ${entry.pid} socket error: ${error.message}`);
        fail(new BridgeError(ERROR_CODES.extensionUnavailable, `Could not reach the browser host (pid ${entry.pid}): ${error.code ?? error.message}. ${NO_HOST_MESSAGE}`));
      });
      socket.on("close", () => {
        state.open = false;
        if (conn === state) conn = null;
        for (const waiter of pending.values()) {
          clearTimeout(waiter.timer);
          waiter.reject(new BridgeError(ERROR_CODES.extensionUnavailable, DROPPED_MESSAGE));
        }
        pending.clear();
        fail(new BridgeError(ERROR_CODES.extensionUnavailable, NO_HOST_MESSAGE));
      });
    });

  const connect = async () => {
    const pinned = env.UNIEAI_BROWSER_HOST ? Number(env.UNIEAI_BROWSER_HOST) : null;
    let hosts = listHosts({ home, platform });
    if (pinned) hosts = hosts.filter((entry) => entry.pid === pinned);
    else hosts = preferThreadHost(hosts, client.thread);
    if (!hosts.length) {
      throw new BridgeError(ERROR_CODES.extensionUnavailable, pinned ? `The browser host pinned by UNIEAI_BROWSER_HOST (pid ${pinned}) is not running. ${NO_HOST_MESSAGE}` : NO_HOST_MESSAGE);
    }
    let lastError = null;
    for (const entry of hosts) {
      try {
        return await dial(entry);
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError;
  };

  const ensureConnected = () => {
    if (closed) return Promise.reject(new BridgeError(ERROR_CODES.extensionUnavailable, "The browser bridge is shut down."));
    if (conn?.open) return Promise.resolve(conn);
    if (!connecting) {
      connecting = connect()
        .then((state) => {
          if (closed) {
            state.socket.destroy();
            throw new BridgeError(ERROR_CODES.extensionUnavailable, "The browser bridge is shut down.");
          }
          conn = state;
          return state;
        })
        .finally(() => {
          connecting = null;
        });
    }
    return connecting;
  };

  return {
    /**
     * Send `method` to the extension; resolves with its result or rejects
     * with a BridgeError. On timeout or when `signal` aborts, the request is
     * cancelled in the browser too (`{ type: "cancel", id }`) and rejects with
     * `timeout` / `cancelled`.
     */
    async request(method, params = {}, { timeoutMs = defaultTimeoutMs, signal } = {}) {
      if (signal?.aborted) throw new BridgeError(ERROR_CODES.cancelled, "The request was cancelled.");
      const state = await ensureConnected();
      if (signal?.aborted) throw new BridgeError(ERROR_CODES.cancelled, "The request was cancelled.");
      const id = ++seq;
      return new Promise((resolve, reject) => {
        const finish = () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          state.pending.delete(id);
        };
        const cancel = (error) => {
          if (!state.pending.has(id)) return;
          finish();
          if (state.open) state.socket.write(encodeLine({ type: "cancel", id }));
          reject(error);
        };
        const onAbort = () => cancel(new BridgeError(ERROR_CODES.cancelled, "The request was cancelled."));
        const timer = setTimeout(
          () => cancel(new BridgeError(ERROR_CODES.timeout, `The browser did not finish ${method} within ${Math.round(timeoutMs / 1000)} s. The page may still be busy; check it before trying again.`)),
          timeoutMs,
        );
        signal?.addEventListener("abort", onAbort, { once: true });
        state.pending.set(id, {
          resolve: (value) => {
            finish();
            resolve(value);
          },
          reject: (error) => {
            finish();
            reject(error);
          },
          timer,
        });
        state.socket.write(encodeLine({ type: "request", id, method, params }));
      });
    },
    /** What the last hello told us, or null before the first connection. */
    get state() {
      return conn ? { connected: conn.open, sessionId: conn.sessionId, host: conn.host, extension: conn.extension, pid: conn.entry.pid } : null;
    },
    close() {
      closed = true;
      conn?.socket.destroy();
      conn = null;
    },
  };
}
