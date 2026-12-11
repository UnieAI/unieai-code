// Copyright (c) 2026 UnieAI. All rights reserved.
// The key table behind keyboard and click modifiers, and the MCP side of the reading and acting
// tools: their size in tools/list, file paths for fill, saved screenshots, wait_for's wording.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { KeyError, keyEvents, modifierBits, parseCombo, splitPresses } from "../../browser-extension/src/keys.js";
import act from "./tools/act.mjs";
import read from "./tools/read.mjs";
import { tempDir } from "./test-helpers.mjs";

const tool = (name) => [...read, ...act].find((item) => item.name === name);
/** A bridge that records requests and answers with `answer(method, params)`. */
function fakeBridge(answer) {
  const requests = [];
  return {
    requests,
    async request(method, params, options) {
      requests.push({ method, params, options });
      return answer(method, params);
    },
  };
}
/** A temporary directory removed after the test. */
function workDir(t) {
  const { dir, cleanup } = tempDir("ub-act-");
  t.after(cleanup);
  return dir;
}
const textOf = (result) => result.content.filter((part) => part.type === "text").map((part) => part.text).join("\n");

test("the eight reading and acting tools stay under 4.5 KB in tools/list, with flat schemas", () => {
  const listed = [...read, ...act].map(({ name, description, inputSchema, annotations }) => ({ name, description, inputSchema, annotations }));
  assert.deepEqual(listed.map((item) => item.name), ["snapshot", "get_text", "screenshot", "click", "fill", "keyboard", "scroll", "wait_for"]);
  const size = JSON.stringify(listed).length;
  assert.ok(size < 4500, `${size} bytes`);
  for (const item of listed) {
    assert.doesNotMatch(JSON.stringify(item.inputSchema), /anyOf|oneOf|allOf|\$ref/, item.name);
    assert.ok(item.description.length <= 200, `${item.name}: ${item.description.length} characters`);
  }
});

test("parseCombo: modifiers in a fixed order, aliases, ControlOrMeta by platform", () => {
  assert.deepEqual(parseCombo("shift+control+a").modifiers, ["Control", "Shift"]);
  assert.equal(parseCombo("ControlOrMeta+k", { mac: true }).modifiers[0], "Meta");
  assert.equal(parseCombo("ControlOrMeta+k", { mac: false }).modifiers[0], "Control");
  assert.equal(parseCombo("esc").key.key, "Escape");
  assert.equal(parseCombo("Control++").key.key, "+");
  assert.equal(parseCombo("F5").key.code, "F5");
  assert.equal(parseCombo("Shift").key.modifier, "Shift");
  assert.throws(() => parseCombo("Hyper+q"), KeyError);
  assert.throws(() => parseCombo("a+Control"), /only the last part/);
  assert.throws(() => parseCombo(""), KeyError);
});

test("keyEvents: modifiers down, the key, modifiers up; text only without a chord", () => {
  const plain = keyEvents("Shift+a");
  assert.deepEqual(plain.map((event) => [event.type, event.key]), [["rawKeyDown", "Shift"], ["keyDown", "A"], ["keyUp", "A"], ["keyUp", "Shift"]]);
  assert.equal(plain[1].text, "A");
  assert.equal(plain[1].modifiers, 8);
  assert.equal(plain[3].modifiers, 0);
  const chord = keyEvents("Control+a");
  assert.equal(chord[1].type, "rawKeyDown");
  assert.equal(chord[1].text, undefined);
  assert.equal(chord[1].modifiers, 2);
  const enter = keyEvents("Enter");
  assert.equal(enter[0].text, "\r");
  assert.equal(enter[0].windowsVirtualKeyCode, 13);
});

test("on macOS, editing shortcuts carry the editing command", () => {
  assert.deepEqual(keyEvents("ControlOrMeta+a", { mac: true })[1].commands, ["selectAll"]);
  assert.deepEqual(keyEvents("Meta+Shift+z", { mac: true }).find((event) => event.key === "z" || event.key === "Z").commands, ["redo"]);
  assert.deepEqual(keyEvents("Backspace", { mac: true })[0].commands, ["deleteBackward"]);
  assert.equal(keyEvents("ControlOrMeta+a", { mac: false })[1].commands, undefined, "elsewhere the browser maps the keys itself");
  assert.equal(keyEvents("Meta+k", { mac: true })[1].commands, undefined);
});

test("splitPresses and modifierBits", () => {
  assert.deepEqual(splitPresses(" Tab  Tab Enter "), ["Tab", "Tab", "Enter"]);
  assert.equal(modifierBits(["Shift", "ControlOrMeta"], { mac: true }), 8 | 4);
  assert.equal(modifierBits(["Alt", "Control"]), 1 | 2);
  assert.throws(() => modifierBits(["a"]), /not a modifier/);
});

test("fill resolves file paths against the session's directory and names missing ones", async (t) => {
  const cwd = workDir(t);
  writeFileSync(path.join(cwd, "cv.pdf"), "pdf");
  const bridge = fakeBridge(() => ({ filled: ['file "CV" [ref=e3] → cv.pdf', 'textbox "Name" [ref=e2]'] }));
  const result = await tool("fill").handler(
    { fields: [{ text: "CV", value: "cv.pdf" }, { text: "Gone", value: "nope/missing.pdf" }, { text: "Name", value: "Ada" }, { text: "Agree", value: true }] },
    { bridge, cwd },
  );
  const [cv, missing, name, agree] = bridge.requests[0].params.fields;
  assert.deepEqual(cv.filePaths, [path.join(cwd, "cv.pdf")]);
  assert.deepEqual(missing.missingPaths, [path.join(cwd, "nope", "missing.pdf")]);
  assert.equal(name.filePaths, undefined, "plain text is not taken for a path");
  assert.equal(name.missingPaths, undefined);
  assert.equal(agree.value, true);
  assert.match(textOf(result), /^Filled 2 fields:\n- file "CV" \[ref=e3\] → cv\.pdf\n- textbox "Name" \[ref=e2\]/);
});

test("screenshot saves relative to the session's directory and answers with the image", async (t) => {
  const cwd = workDir(t);
  const png = Buffer.from("89504e470d0a1a0a", "hex");
  const bridge = fakeBridge(() => ({ data: png.toString("base64"), mimeType: "image/png", width: 800, height: 600 }));
  const result = await tool("screenshot").handler({ path: "out/shot.png" }, { bridge, cwd });
  const file = path.join(cwd, "out", "shot.png");
  assert.ok(existsSync(file));
  assert.deepEqual(readFileSync(file), png);
  assert.equal(result.content.find((part) => part.type === "image").mimeType, "image/png");
  assert.match(textOf(result), /^Screenshot 800×600 \(CSS pixels\)\..*Saved to .*out[\\/]shot\.png\./s);
  await tool("screenshot").handler({ path: "photo.jpg" }, { bridge, cwd });
  assert.equal(bridge.requests[1].params.format, "jpeg", "a .jpg path asks for jpeg");
});

test("wait_for: wording for found, gone, timed out and plain waits; the bridge waits long enough", async () => {
  let answer = { matched: true, elapsedMs: 1240 };
  const bridge = fakeBridge(() => answer);
  const waitFor = tool("wait_for");
  assert.equal(textOf(await waitFor.handler({ text: "Saved" }, { bridge })), '"Saved" appeared after 1.2 s.');
  assert.equal(textOf(await waitFor.handler({ text_gone: "Loading" }, { bridge })), '"Loading" went away after 1.2 s.');
  answer = { matched: false, elapsedMs: 30_000, url: "https://example.com/", title: "Example" };
  assert.match(textOf(await waitFor.handler({ text: "Done", timeout_ms: 30_000 }, { bridge })), /^Timed out after 30 s: not yet "Done" on the page\./);
  assert.ok(bridge.requests.at(-1).options.timeoutMs > 30_000);
  answer = { matched: true, elapsedMs: 300 };
  assert.equal(textOf(await waitFor.handler({ time_ms: 300 }, { bridge })), "Waited 0.3 s.");
  await assert.rejects(waitFor.handler({}, { bridge }), (error) => error.code === "invalid_params");
});

test("click and keyboard refuse calls that name nothing to act on", async () => {
  const bridge = fakeBridge(() => ({}));
  await assert.rejects(tool("click").handler({}, { bridge }), (error) => error.code === "invalid_params");
  await assert.rejects(tool("click").handler({ x: 10 }, { bridge }), (error) => error.code === "invalid_params");
  await assert.rejects(tool("keyboard").handler({}, { bridge }), (error) => error.code === "invalid_params");
  await assert.rejects(tool("scroll").handler({}, { bridge }), (error) => error.code === "invalid_params");
  assert.equal(bridge.requests.length, 0);
});
