// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * app-server-client.mjs — a client of the uac app server, for the native
 * host's side-panel relay (panel-relay.mjs).
 *
 * The wire is the one the TUI speaks: a WebSocket over the server's unix
 * socket (on Windows a loopback port with a bearer token, both read from the
 * stamp beside the socket path), one JSON-RPC 2.0 message per text frame,
 * client frames masked. After the upgrade the client sends `initialize` and
 * the `initialized` notification. The server sends notifications, answers,
 * and requests of its own (approvals, with negative ids) that the client
 * answers with `respond`.
 *
 * Frame decoding and the accept-key check reuse ../app-server/ws.mjs, which
 * imports nothing but Node built-ins.
 */
import { randomBytes } from "node:crypto";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { appServerDialTarget, fnv1a64 } from "../app-server/unieai-local-endpoint.mjs";
import { acceptKey, decodeFrames, newClientKey } from "../app-server/ws.mjs";

/** Longest unix socket path that binds everywhere (same rule as the TUI's uac_socket_path). */
const MAX_SOCKET_PATH_BYTES = 100;
/** A single message larger than this ends the connection instead of growing the buffer forever. */
export const MAX_INCOMING_MESSAGE_BYTES = 256 * 1024 * 1024;

export class AppServerError extends Error {
  constructor(code, message, { rpcCode = null } = {}) {
    super(message);
    this.name = "AppServerError";
    this.code = code;
    this.rpcCode = rpcCode;
  }
}

/**
 * The uac server's socket path for `home`, as the TUI computes it
 * (codex-rs/tui/src/unieai_engine.rs `uac_socket_path`): `<home>/uac/app-server.sock`,
 * or, when that is longer than 100 bytes, `<tmp>/unieai-uac-<user>/<fnv1a(home)>.sock`.
 */
export function uacSocketPath(home, { env = process.env, tmp = tmpdir(), platform = process.platform } = {}) {
  const join = platform === "win32" ? path.win32.join : path.posix.join;
  const preferred = join(home, "uac", "app-server.sock");
  if (Buffer.byteLength(preferred, "utf8") <= MAX_SOCKET_PATH_BYTES) return preferred;
  const user = (platform === "win32" ? env.USERNAME || env.USER : env.USER) || "user";
  return join(tmp, `unieai-uac-${user}`, `${fnv1a64(home)}.sock`);
}

/**
 * Where to dial the server named by `socketPath`: `{ path }` on Unix,
 * `{ host, port, token }` from its stamp on Windows, null when a Windows
 * server has not stamped a port (it is not running).
 */
export function dialTargetFor(socketPath, { platform = process.platform, readStamp } = {}) {
  return appServerDialTarget(socketPath, { windows: platform === "win32", ...(readStamp ? { stamp: readStamp } : {}) });
}

/** One masked client text frame (RFC 6455 §5.3: a client always masks). */
export function encodeClientFrame(payload, { opcode = 0x1, mask = randomBytes(4) } = {}) {
  const body = Buffer.isBuffer(payload) ? Buffer.from(payload) : Buffer.from(String(payload), "utf8");
  const len = body.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[1] = 0x80 | len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 0x80 | 127;
    header.writeUInt32BE(Math.floor(len / 2 ** 32), 2);
    header.writeUInt32BE(len >>> 0, 6);
  }
  header[0] = 0x80 | opcode;
  for (let i = 0; i < len; i++) body[i] ^= mask[i % 4];
  return Buffer.concat([header, mask, body]);
}

/** The declared payload length of the frame at the head of `buffer`, or null when the header is incomplete. */
function headLength(buffer) {
  if (buffer.length < 2) return null;
  const len = buffer[1] & 0x7f;
  if (len < 126) return len;
  if (len === 126) return buffer.length < 4 ? null : buffer.readUInt16BE(2);
  return buffer.length < 10 ? null : buffer.readUInt32BE(2) * 2 ** 32 + buffer.readUInt32BE(6);
}

/**
 * Connect, upgrade, and run the `initialize` handshake.
 * @param {object} options
 * @param {{ path?: string, host?: string, port?: number, token?: string|null }} options.target where to dial
 * @param {{ name: string, title?: string, version: string }} options.clientInfo
 * @param {object} [options.capabilities] sent in `initialize` (experimentalApi is always on)
 * @param {(method: string, params: any) => void} [options.onNotification]
 * @param {(request: { id: number|string, method: string, params: any }) => void} [options.onRequest] server→client requests; answer with `respond`
 * @param {(reason: string) => void} [options.onClose]
 * @returns {Promise<{ initializeResult: any, request: Function, notify: Function, respond: Function, respondError: Function, close: Function, get open(): boolean }>}
 */
export function connectAppServer({
  target,
  clientInfo,
  capabilities = {},
  onNotification = () => {},
  onRequest = () => {},
  onClose = () => {},
  connectTimeoutMs = 5000,
  defaultTimeoutMs = 30_000,
  log = () => {},
}) {
  return new Promise((resolve, reject) => {
    if (!target) {
      reject(new AppServerError("server_not_running", "The UnieAI Code app server is not running."));
      return;
    }
    const socket = target.path ? net.connect(target.path) : net.connect(target.port, target.host ?? "127.0.0.1");
    const key = newClientKey();
    const pending = new Map();
    let nextId = 1;
    let buffer = Buffer.alloc(0);
    let carry = { opcode: null, chunks: [] };
    let upgraded = false;
    let ready = false;
    let closed = false;
    let closeReason = "closed";

    const fail = (error) => {
      if (ready) return;
      ready = true;
      clearTimeout(timer);
      socket.destroy();
      reject(error);
    };
    const timer = setTimeout(() => fail(new AppServerError("server_timeout", "The app server did not answer the handshake in time.")), connectTimeoutMs);

    const writeFrame = (payload, opcode = 0x1) => {
      if (closed || socket.destroyed) return false;
      socket.write(encodeClientFrame(payload, { opcode }));
      return true;
    };
    const sendJson = (message) => writeFrame(JSON.stringify(message));

    const request = (method, params = {}, { timeoutMs = defaultTimeoutMs } = {}) =>
      new Promise((resolveRequest, rejectRequest) => {
        if (closed) return rejectRequest(new AppServerError("server_disconnected", "The connection to the app server is closed."));
        const id = nextId++;
        const entry = {
          method,
          resolve: (value) => {
            clearTimeout(entry.timer);
            resolveRequest(value);
          },
          reject: (error) => {
            clearTimeout(entry.timer);
            rejectRequest(error);
          },
          timer: timeoutMs > 0 ? setTimeout(() => {
            pending.delete(id);
            rejectRequest(new AppServerError("server_timeout", `The app server did not answer ${method} within ${Math.round(timeoutMs / 1000)} s.`));
          }, timeoutMs) : null,
        };
        entry.timer?.unref?.();
        pending.set(id, entry);
        sendJson({ jsonrpc: "2.0", id, method, params });
      });

    const shutdown = (reason) => {
      if (closed) return;
      closed = true;
      closeReason = reason;
      for (const entry of pending.values()) entry.reject(new AppServerError("server_disconnected", `The app server connection closed (${reason}).`));
      pending.clear();
      if (ready) {
        try {
          onClose(reason);
        } catch (error) {
          log(`onClose failed: ${error.message}`);
        }
      }
    };

    const handleMessage = (message) => {
      if (!message || typeof message !== "object") return;
      if (typeof message.method === "string" && message.id !== undefined && message.id !== null) {
        try {
          onRequest({ id: message.id, method: message.method, params: message.params ?? {} });
        } catch (error) {
          log(`onRequest failed: ${error.message}`);
        }
        return;
      }
      if (typeof message.method === "string") {
        try {
          onNotification(message.method, message.params ?? {});
        } catch (error) {
          log(`onNotification failed: ${error.message}`);
        }
        return;
      }
      const entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id);
      if (message.error) entry.reject(new AppServerError("server_error", String(message.error.message ?? "the app server refused the request"), { rpcCode: message.error.code ?? null }));
      else entry.resolve(message.result ?? null);
    };

    socket.on("connect", () => {
      const headers = [
        "GET / HTTP/1.1",
        "Host: localhost",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Key: ${key}`,
        "Sec-WebSocket-Version: 13",
        ...(target.token ? [`Authorization: Bearer ${target.token}`] : []),
      ];
      socket.write(`${headers.join("\r\n")}\r\n\r\n`);
    });

    socket.on("data", (chunk) => {
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
      if (!upgraded) {
        const end = buffer.indexOf("\r\n\r\n");
        if (end < 0) {
          if (buffer.length > 16 * 1024) fail(new AppServerError("server_protocol", "The app server sent no upgrade answer."));
          return;
        }
        const head = buffer.subarray(0, end).toString("utf8");
        buffer = buffer.subarray(end + 4);
        if (!/^HTTP\/1\.1 101/.test(head)) {
          const status = head.split("\r\n")[0];
          fail(new AppServerError(/ 401 /.test(status) ? "server_unauthorized" : "server_protocol", `The app server refused the connection (${status}).`));
          return;
        }
        const accept = head.match(/^sec-websocket-accept:\s*(.+)$/im)?.[1]?.trim();
        if (accept !== acceptKey(key)) {
          fail(new AppServerError("server_protocol", "The app server's upgrade answer did not match the key."));
          return;
        }
        upgraded = true;
        afterUpgrade();
      }
      const declared = headLength(buffer);
      if (declared !== null && declared > MAX_INCOMING_MESSAGE_BYTES) {
        log(`dropping the app server connection: a ${declared}-byte frame`);
        socket.destroy();
        return;
      }
      const decoded = decodeFrames(buffer, carry);
      buffer = Buffer.from(decoded.rest);
      carry = decoded.carry;
      for (const frame of decoded.frames) {
        if (frame.opcode === 0x8) {
          writeFrame(Buffer.alloc(0), 0x8);
          socket.end();
          shutdown("the server closed the connection");
          return;
        }
        if (frame.opcode === 0x9) {
          writeFrame(frame.data, 0xa);
          continue;
        }
        if (frame.opcode !== 0x1) continue;
        let message;
        try {
          message = JSON.parse(frame.data.toString("utf8"));
        } catch {
          log("unreadable frame from the app server");
          continue;
        }
        handleMessage(message);
      }
    });

    socket.on("error", (error) => {
      const code = error.code === "ENOENT" || error.code === "ECONNREFUSED" ? "server_not_running" : "server_unreachable";
      fail(new AppServerError(code, `Could not reach the app server: ${error.code ?? error.message}.`));
      shutdown(`socket error ${error.code ?? error.message}`);
    });
    socket.on("close", () => {
      fail(new AppServerError("server_disconnected", "The app server closed the connection during the handshake."));
      shutdown(closeReason === "closed" ? "the socket closed" : closeReason);
    });

    const client = {
      request,
      notify: (method, params = {}) => sendJson({ jsonrpc: "2.0", method, params }),
      respond: (id, result) => sendJson({ jsonrpc: "2.0", id, result }),
      respondError: (id, code, message) => sendJson({ jsonrpc: "2.0", id, error: { code, message } }),
      close: (reason = "closed by the client") => {
        if (closed) return;
        writeFrame(Buffer.alloc(0), 0x8);
        shutdown(reason);
        socket.end();
        setTimeout(() => socket.destroy(), 500).unref?.();
      },
      get open() {
        return !closed;
      },
      initializeResult: null,
    };

    const afterUpgrade = () => {
      request(
        "initialize",
        { clientInfo: { name: clientInfo.name, title: clientInfo.title ?? null, version: clientInfo.version }, capabilities: { experimentalApi: true, ...capabilities } },
        { timeoutMs: connectTimeoutMs },
      ).then(
        (result) => {
          if (ready) return;
          client.notify("initialized", {});
          client.initializeResult = result;
          ready = true;
          clearTimeout(timer);
          resolve(client);
        },
        (error) => fail(error instanceof AppServerError ? error : new AppServerError("server_protocol", String(error?.message ?? error))),
      );
    };
  });
}
