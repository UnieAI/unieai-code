// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * native-messaging.mjs — Chrome's native messaging framing: a 4-byte
 * little-endian length, then that many bytes of UTF-8 JSON. Used on the
 * host's stdio with the extension.
 *
 * Chrome writes frames in whatever chunks the pipe gives, so the decoder
 * buffers across chunk boundaries and returns every complete frame a chunk
 * finishes (several may arrive in one chunk).
 */

export class FramingError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "FramingError";
    this.code = code;
  }
}

/** `message` as one frame. Throws `frame_too_large` when the JSON exceeds `maxBytes`. */
export function encodeFrame(message, { maxBytes = Infinity } = {}) {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  if (body.length > maxBytes) {
    throw new FramingError("frame_too_large", `message is ${body.length} bytes, the limit is ${maxBytes}`);
  }
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length, 0);
  return Buffer.concat([header, body]);
}

/** Byte length of `message` as a frame body, without building the frame. */
export function frameBodyLength(message) {
  return Buffer.byteLength(JSON.stringify(message), "utf8");
}

/**
 * Incremental decoder. `push(chunk)` returns the messages the chunk completed.
 * A frame announcing more than `maxBytes` throws `frame_too_large` and leaves
 * the decoder unusable: the stream cannot be resynchronised after a bad length.
 * A frame whose body is not JSON is skipped and handed to `onInvalid`.
 */
export class FrameDecoder {
  constructor({ maxBytes = Infinity, onInvalid = () => {} } = {}) {
    this.maxBytes = maxBytes;
    this.onInvalid = onInvalid;
    this.chunks = [];
    this.buffered = 0;
    this.failed = null;
  }

  push(chunk) {
    if (this.failed) throw this.failed;
    if (chunk.length) {
      this.chunks.push(chunk);
      this.buffered += chunk.length;
    }
    const messages = [];
    while (this.buffered >= 4) {
      const head = this.peek(4);
      const length = head.readUInt32LE(0);
      if (length > this.maxBytes) {
        this.failed = new FramingError("frame_too_large", `incoming frame is ${length} bytes, the limit is ${this.maxBytes}`);
        throw this.failed;
      }
      if (this.buffered < 4 + length) break;
      this.take(4);
      const body = this.take(length);
      try {
        messages.push(JSON.parse(body.toString("utf8")));
      } catch (error) {
        this.onInvalid(error);
      }
    }
    return messages;
  }

  /** The first `n` buffered bytes, without consuming them. */
  peek(n) {
    if (this.chunks[0].length >= n) return this.chunks[0].subarray(0, n);
    const joined = Buffer.concat(this.chunks);
    this.chunks = [joined];
    return joined.subarray(0, n);
  }

  /** Consume and return the first `n` buffered bytes. */
  take(n) {
    if (n === 0) return Buffer.alloc(0);
    let first = this.chunks[0];
    if (first.length < n) {
      first = Buffer.concat(this.chunks);
      this.chunks = [first];
    }
    const out = first.subarray(0, n);
    if (first.length === n) this.chunks.shift();
    else this.chunks[0] = first.subarray(n);
    this.buffered -= n;
    return out;
  }
}

/**
 * Newline-delimited JSON over a byte stream (the socket side). `push(chunk)`
 * returns the parsed lines; a line over `maxBytes` throws `line_too_large`
 * (the connection should be dropped). Unparseable lines go to `onInvalid`.
 */
export class LineDecoder {
  constructor({ maxBytes = Infinity, onInvalid = () => {} } = {}) {
    this.maxBytes = maxBytes;
    this.onInvalid = onInvalid;
    this.pending = [];
    this.pendingBytes = 0;
  }

  push(chunk) {
    const messages = [];
    let start = 0;
    for (;;) {
      const newline = chunk.indexOf(10, start);
      if (newline === -1) break;
      const piece = chunk.subarray(start, newline);
      const line = this.pendingBytes ? Buffer.concat([...this.pending, piece]) : piece;
      this.pending = [];
      this.pendingBytes = 0;
      start = newline + 1;
      if (line.length > this.maxBytes) throw new FramingError("line_too_large", `line is ${line.length} bytes, the limit is ${this.maxBytes}`);
      const text = line.toString("utf8").trim();
      if (!text) continue;
      try {
        messages.push(JSON.parse(text));
      } catch (error) {
        this.onInvalid(error, text);
      }
    }
    if (start < chunk.length) {
      const rest = chunk.subarray(start);
      this.pending.push(rest);
      this.pendingBytes += rest.length;
      if (this.pendingBytes > this.maxBytes) throw new FramingError("line_too_large", `line exceeds ${this.maxBytes} bytes`);
    }
    return messages;
  }
}

/** `message` as one socket line. */
export const encodeLine = (message) => `${JSON.stringify(message)}\n`;
