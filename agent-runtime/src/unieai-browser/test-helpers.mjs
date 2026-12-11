// Copyright (c) 2026 UnieAI. All rights reserved.
// Test helpers for the browser bridge: a fake extension on in-memory streams and a raw socket client.
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { FrameDecoder, LineDecoder, encodeFrame, encodeLine } from "./native-messaging.mjs";

/** A queue of received messages that tests wait on. */
function inbox() {
  const queue = [];
  const waiters = [];
  const deliver = (message) => {
    const index = waiters.findIndex((waiter) => waiter.predicate(message));
    if (index >= 0) {
      const [waiter] = waiters.splice(index, 1);
      clearTimeout(waiter.timer);
      waiter.resolve(message);
    } else {
      queue.push(message);
    }
  };
  /** The next message matching `predicate` (already received or yet to come). */
  const next = (predicate = () => true, timeoutMs = 2000) => {
    const index = queue.findIndex(predicate);
    if (index >= 0) return Promise.resolve(queue.splice(index, 1)[0]);
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve, timer: null };
      waiter.timer = setTimeout(() => {
        waiters.splice(waiters.indexOf(waiter), 1);
        reject(new Error(`no matching message within ${timeoutMs} ms; queued: ${JSON.stringify(queue)}`));
      }, timeoutMs);
      waiters.push(waiter);
    });
  };
  /** Resolves true when nothing matching arrives within `ms`. */
  const none = async (predicate = () => true, ms = 150) => {
    try {
      await next(predicate, ms);
      return false;
    } catch {
      return true;
    }
  };
  return { deliver, next, none, queue };
}

/** The extension's end of the host's stdio. */
export function fakeExtension() {
  const input = new PassThrough();
  const output = new PassThrough();
  const box = inbox();
  const decoder = new FrameDecoder();
  output.on("data", (chunk) => {
    for (const message of decoder.push(chunk)) box.deliver(message);
  });
  return {
    input,
    output,
    send: (message) => input.write(encodeFrame(message)),
    next: box.next,
    none: box.none,
    end: () => input.end(),
  };
}

/** A raw socket client of a host. */
export function socketClient(endpoint) {
  const socket = net.connect(endpoint);
  const box = inbox();
  const decoder = new LineDecoder();
  socket.on("data", (chunk) => {
    for (const message of decoder.push(chunk)) box.deliver(message);
  });
  const connected = new Promise((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  return {
    socket,
    connected,
    send: (message) => socket.write(encodeLine(message)),
    next: box.next,
    none: box.none,
    close: () => socket.destroy(),
  };
}

/** A temporary directory removed by `cleanup`. */
export function tempDir(prefix = "ub-") {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}
