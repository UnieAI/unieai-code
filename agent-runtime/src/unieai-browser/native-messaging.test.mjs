// Copyright (c) 2026 UnieAI. All rights reserved.
// Native messaging framing and socket lines: split and coalesced chunks, size limits.
import { test } from "node:test";
import assert from "node:assert/strict";
import { FrameDecoder, LineDecoder, encodeFrame, encodeLine, frameBodyLength } from "./native-messaging.mjs";

test("a frame is a 4-byte little-endian length and UTF-8 JSON", () => {
  const frame = encodeFrame({ type: "hello", text: "中文" });
  const body = Buffer.from(JSON.stringify({ type: "hello", text: "中文" }), "utf8");
  assert.equal(frame.readUInt32LE(0), body.length);
  assert.deepEqual(frame.subarray(4), body);
  assert.equal(frameBodyLength({ type: "hello", text: "中文" }), body.length);
});

test("frames split across chunks, byte by byte, come out whole", () => {
  const messages = [{ a: 1 }, { b: "x".repeat(300) }, { c: [1, 2, 3] }];
  const bytes = Buffer.concat(messages.map((message) => encodeFrame(message)));
  const decoder = new FrameDecoder();
  const out = [];
  for (let index = 0; index < bytes.length; index++) out.push(...decoder.push(bytes.subarray(index, index + 1)));
  assert.deepEqual(out, messages);
});

test("several frames in one chunk all come out, and a partial tail waits", () => {
  const decoder = new FrameDecoder();
  const first = encodeFrame({ n: 1 });
  const second = encodeFrame({ n: 2 });
  const third = encodeFrame({ n: 3 });
  assert.deepEqual(decoder.push(Buffer.concat([first, second, third.subarray(0, 6)])), [{ n: 1 }, { n: 2 }]);
  assert.deepEqual(decoder.push(third.subarray(6)), [{ n: 3 }]);
});

test("an oversize frame is refused on both sides", () => {
  assert.throws(() => encodeFrame({ data: "x".repeat(100) }, { maxBytes: 50 }), { code: "frame_too_large" });
  const decoder = new FrameDecoder({ maxBytes: 10 });
  assert.throws(() => decoder.push(encodeFrame({ data: "too long for ten bytes" })), { code: "frame_too_large" });
  assert.throws(() => decoder.push(encodeFrame({ a: 1 })), { code: "frame_too_large" }, "the stream cannot be resynchronised");
});

test("a frame that is not JSON is skipped and reported", () => {
  const invalid = [];
  const decoder = new FrameDecoder({ onInvalid: (error) => invalid.push(error) });
  const bad = Buffer.from("{nope");
  const header = Buffer.alloc(4);
  header.writeUInt32LE(bad.length, 0);
  assert.deepEqual(decoder.push(Buffer.concat([header, bad, encodeFrame({ ok: true })])), [{ ok: true }]);
  assert.equal(invalid.length, 1);
});

test("socket lines: split, coalesced, blank and invalid lines", () => {
  const invalid = [];
  const decoder = new LineDecoder({ onInvalid: (_, text) => invalid.push(text) });
  const text = `${encodeLine({ a: 1 })}\n${encodeLine({ b: 2 })}not json\n${encodeLine({ c: "é" })}`;
  const bytes = Buffer.from(text, "utf8");
  const out = [];
  for (let index = 0; index < bytes.length; index += 3) out.push(...decoder.push(bytes.subarray(index, index + 3)));
  assert.deepEqual(out, [{ a: 1 }, { b: 2 }, { c: "é" }]);
  assert.deepEqual(invalid, ["not json"]);
});

test("a socket line over the limit is refused, even before its newline arrives", () => {
  const decoder = new LineDecoder({ maxBytes: 16 });
  assert.throws(() => decoder.push(Buffer.from("x".repeat(40))), { code: "line_too_large" });
  const other = new LineDecoder({ maxBytes: 16 });
  assert.throws(() => other.push(Buffer.from(`${"y".repeat(20)}\n`)), { code: "line_too_large" });
});
