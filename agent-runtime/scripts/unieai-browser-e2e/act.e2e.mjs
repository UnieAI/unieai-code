// Copyright (c) 2026 UnieAI. All rights reserved.
// Acting on the page in Chrome for Testing: click, fill, keyboard, scroll, wait_for, and the
// `changes` each action answers with (what appeared, went away or changed, after the page settled).
//
//   node --test --test-concurrency=1 agent-runtime/scripts/unieai-browser-e2e/act.e2e.mjs
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { findChrome, startHarness } from "./harness.mjs";

const chrome = findChrome();
const PASSWORD = "pw-Secret-4242";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The ref on the first line of `text` that matches `pattern`. */
function refOn(text, pattern) {
  const line = text.split("\n").find((item) => pattern.test(item));
  assert.ok(line, `no line matches ${pattern} in:\n${text}`);
  const ref = line.match(/\[ref=(e\d+)\]/)?.[1];
  assert.ok(ref, `no ref on: ${line}`);
  return ref;
}

const changesOf = (text) => text.split("\nChanges:\n")[1] ?? "";

describe("acting on the page", { skip: chrome ? false : "no Chrome for Testing found" }, () => {
  let h;
  let workspace;
  const outputs = [];
  /** Every tool call goes through here, so the password check can look at all output. */
  const call = async (tool, args, options) => {
    const result = await h.call(tool, args, options);
    outputs.push(result.text);
    return result;
  };
  /** Evaluate in the page's own (main) world, through the harness's DevTools connection. */
  const evalMain = async (urlPart, expression) => {
    const target = await h.pageTarget(urlPart);
    const { sessionId } = await h.devtools.send("Target.attachToTarget", { targetId: target.targetId, flatten: true });
    try {
      const { result } = await h.devtools.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId);
      return result.value;
    } finally {
      await h.devtools.send("Target.detachFromTarget", { sessionId }).catch(() => {});
    }
  };

  before(async () => {
    h = await startHarness({ chrome });
    workspace = path.join(path.dirname(h.home), "e2e-workspace");
  });
  after(async () => {
    if (!h) return;
    const leftovers = await h.close();
    assert.deepEqual(leftovers, [], "no Chrome or native host process outlives the tests");
  });

  test("tools/list has the acting tools, and the eight reading and acting tools stay small", async () => {
    const tools = await h.listTools();
    const mine = tools.filter((tool) => ["snapshot", "get_text", "screenshot", "click", "fill", "keyboard", "scroll", "wait_for"].includes(tool.name));
    assert.equal(mine.length, 8);
    assert.ok(JSON.stringify(mine).length < 4500, `${JSON.stringify(mine).length} bytes`);
    for (const tool of mine) assert.doesNotMatch(JSON.stringify(tool.inputSchema), /anyOf|oneOf|allOf/);
  });

  test("a login form end to end: validation errors, then fill and submit navigate to the new page", async () => {
    const opened = await call("navigate", { url: h.url("/act-login.html") });
    assert.equal(opened.isError, false, opened.text);
    assert.match(changesOf(opened.text), /- form "Login":\n\s+- textbox "Email" \[ref=e\d+\]/, "navigate's changes are the top of the outline");

    const empty = await call("click", { text: "Sign in", role: "button" });
    assert.equal(empty.isError, false, empty.text);
    assert.match(empty.text, /^Clicked button "Sign in" \[ref=e\d+\]\./);
    const changes = changesOf(empty.text);
    assert.match(changes, /^Appeared:\n- paragraph "Email is required\."\n- paragraph "Password is required\."/m);
    assert.match(changes, /Changed:\n- textbox "Email" \[ref=e\d+\]: valid → invalid/);

    const filled = await call("fill", {
      fields: [
        { text: "Email", value: "ada@example.com" },
        { text: "Password", value: PASSWORD },
        { text: "Remember me", value: true },
      ],
      submit: true,
    });
    assert.equal(filled.isError, false, filled.text);
    assert.match(filled.text, /^Filled 3 fields:\n- textbox "Email" \[ref=e\d+\]\n- textbox "Password" \[ref=e\d+\]\n- checkbox "Remember me" \[ref=e\d+\] → checked\nPressed Enter to submit\./);
    assert.match(filled.text, /^The page navigated\.$/m);
    assert.match(filled.text, /^Page: Welcome$/m);
    assert.match(changesOf(filled.text), /heading "Welcome back" \[level=1\]/);
    assert.match(changesOf(filled.text), /button "Start a project" \[ref=e\d+\]/);
  });

  test("a stale ref after navigation answers stale_ref", async () => {
    const snapshot = await call("snapshot", {});
    const start = refOn(snapshot.text, /button "Start a project"/);
    await call("navigate", { url: h.url("/act-modal.html") });
    const stale = await call("click", { ref: start });
    assert.equal(stale.code, "stale_ref", stale.text);
    assert.match(stale.text, /Take a new snapshot/);
  });

  test("a click that opens a modal lists its controls; closing it and a click that does nothing", async () => {
    const opened = await call("click", { text: "Open settings" });
    assert.equal(opened.isError, false, opened.text);
    const changes = changesOf(opened.text);
    assert.match(changes, /^Appeared:\n- dialog "Settings":\n\s+- heading "Settings" \[level=2\]\n\s+- textbox "Display name" \[ref=e\d+\] value="Ada"\n\s+- checkbox "Email me" \[ref=e\d+\]\n\s+- button "Close" \[ref=e\d+\]\n\s+- button "Save" \[ref=e\d+\]/);
    const close = refOn(changes, /button "Close"/);
    const closed = await call("click", { ref: close });
    assert.match(changesOf(closed.text), /^Gone:\n- dialog "Settings"$/m);
    const nothing = await call("click", { text: "Do nothing" });
    assert.equal(nothing.isError, false, nothing.text);
    assert.equal(changesOf(nothing.text), "No change on the page.");
  });

  test("a fetch that renders later is in the changes: settling waits for it", async () => {
    const started = Date.now();
    const loaded = await call("click", { text: "Load data" });
    assert.equal(loaded.isError, false, loaded.text);
    assert.ok(Date.now() - started >= 900, "the click waited for the request");
    const changes = changesOf(loaded.text);
    assert.match(changes, /^Appeared:\n- region "Results":\n\s+- status "Loaded 3 items"/);
    assert.match(changes, /link "Alpha" \[ref=e\d+\]/);
  });

  test("a disabled target is refused, a covered one names what is on top", async () => {
    const disabled = await call("click", { text: "Save draft" });
    assert.equal(disabled.code, "not_editable", disabled.text);
    assert.match(disabled.text, /button "Save draft" \[ref=e\d+\] \[disabled\] is disabled/);
    const covered = await call("click", { text: "Hidden behind banner" });
    assert.equal(covered.code, "covered", covered.text);
    assert.match(covered.text, /is covered by div "We use cookies\. Accept cookies" \[ref=e\d+\]/);
    const accept = await call("click", { text: "Accept cookies" });
    assert.match(changesOf(accept.text), /^Gone:\n- text "We use cookies\."\n- button "Accept cookies"$/m);
    const now = await call("click", { text: "Hidden behind banner" });
    assert.equal(now.isError, false, now.text);
    assert.match(now.text, /^Page: Under clicked$/m);
  });

  test("an ambiguous text lists the candidates with refs; a ref settles it", async () => {
    const ambiguous = await call("click", { text: "delete" });
    assert.equal(ambiguous.code, "ambiguous", ambiguous.text);
    assert.match(ambiguous.text, /^2 elements match "delete":$/m);
    assert.match(ambiguous.text, /^- button "Delete" \[ref=e\d+\] \(in row "Ada Lovelace Delete"\)$/m);
    const grace = refOn(ambiguous.text, /Grace Hopper/);
    const removed = await call("click", { ref: grace });
    assert.equal(removed.isError, false, removed.text);
    assert.match(changesOf(removed.text), /Gone:\n- row "Grace Hopper Delete"/);
    const missing = await call("click", { text: "Launch rockets" });
    assert.equal(missing.code, "not_found");
    assert.match(missing.text, /Take a snapshot/);
  });

  test("a div that only looks clickable; double, right, hover, modifiers and x, y", async () => {
    const card = await call("click", { text: "Open the card" });
    assert.match(card.text, /^Clicked clickable "Open the card" \[ref=e\d+\]\./);
    assert.match(changesOf(card.text), /clickable "Card opened" \[ref=e\d+\]: was "Open the card"/);
    const hover = await call("click", { text: "Press target", kind: "hover" });
    assert.match(hover.text, /^Moved the pointer over button "Press target"/);
    assert.match(changesOf(hover.text), /Pointer is over the target/);
    const shift = await call("click", { text: "Press target", modifiers: ["Shift"] });
    assert.match(changesOf(shift.text), /was "Press target"/);
    assert.match(changesOf(shift.text), /"Shift clicked"/);
    const double = await call("click", { text: "Shift clicked", kind: "double" });
    assert.match(double.text, /^Double-clicked/);
    assert.match(changesOf(double.text), /"Double clicked"/);
    const right = await call("click", { text: "Double clicked", kind: "right" });
    assert.match(changesOf(right.text), /"Right clicked"/);
    const point = await evalMain("/act-modal.html", `(() => { const r = document.getElementById("open").getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    const byPoint = await call("click", { x: point.x, y: point.y });
    assert.equal(byPoint.isError, false, byPoint.text);
    assert.match(byPoint.text, /^Clicked button "Open settings" \[ref=e\d+\] at \(\d+, \d+\)\./);
    assert.match(changesOf(byPoint.text), /dialog "Settings"/);
    const bad = await call("click", { text: "Open settings", kind: "triple" });
    assert.equal(bad.code, "invalid_params");
  });

  test("the highlight before a click leaves nothing on screen", async () => {
    await call("navigate", { url: h.url("/act-keys.html") });
    const before = await call("screenshot", {});
    const started = Date.now();
    const hover = await call("click", { text: "Keys", kind: "hover" });
    const took = Date.now() - started;
    assert.equal(hover.isError, false, hover.text);
    const afterShot = await call("screenshot", {});
    // The agent's tab is in the background: each capture brings it forward, and the window's infobars resize it meanwhile.
    const size = (shot) => shot.text.match(/^Screenshot (\d+×\d+)/m)?.[1];
    assert.equal(size(afterShot), size(before), "both captures are of the whole, settled viewport");
    assert.equal(afterShot.images[0].data, before.images[0].data, "the page looks as it did");
    assert.ok(took < 2000, `hover took ${took} ms`);
  });

  test("target=_blank opened by a click is adopted and reported", async () => {
    await call("navigate", { url: h.url("/links.html") });
    const clicked = await call("click", { text: "Open the second page in a new tab" });
    assert.equal(clicked.isError, false, clicked.text);
    assert.match(clicked.text, /New tab opened: \[\d+\] .*second\.html\?from=blank/);
  });

  test("fill sets every kind of control, the way the page's own scripts see it", async () => {
    writeFileSync(path.join(workspace, "upload.txt"), "hello upload");
    await call("navigate", { url: h.url("/act-form.html") });
    const result = await call("fill", {
      fields: [
        { text: "Note", value: "first note" },
        { text: "Count", value: "42" },
        { text: "Plan", value: "pro" },
        { text: "Toppings", value: ["Cheese", "Basil"] },
        { text: "I agree to the terms", value: true },
        { text: "Dark mode", value: "true" },
        { text: "Large", value: true },
        { text: "Start date", value: "2026-03-04" },
        { text: "Alarm", value: "07:30" },
        { text: "Volume", value: "7" },
        { text: "Colour", value: "#ff0000" },
        { text: "Attachment", value: "upload.txt" },
        { text: "Comment", value: "two\nlines" },
        { text: "Editor", value: "你好，世界" },
        { text: "Controlled name", value: "Grace" },
        { text: "Controlled day", value: "2026-01-02" },
      ],
    });
    assert.equal(result.isError, false, result.text);
    assert.match(result.text, /^Filled 16 fields:/);
    assert.match(result.text, /combobox "Plan" \[ref=e\d+\] → Pro plan/, "an option by its value");
    assert.match(result.text, /listbox "Toppings" \[ref=e\d+\] → Cheese, Basil/);
    assert.match(result.text, /file "Attachment" \[ref=e\d+\] → upload\.txt/);
    assert.match(changesOf(result.text), /Appeared:\n- paragraph "Got upload\.txt \(12 bytes\)"/, `the page saw the file's name and size:\n${result.text}`);

    const snapshot = await call("snapshot", {});
    const text = snapshot.text;
    assert.match(text, /textbox "Note" \[ref=e\d+\] value="first note"/);
    assert.match(text, /spinbutton "Count" \[ref=e\d+\] value="42"/);
    assert.match(text, /combobox "Plan" \[ref=e\d+\] value="Pro plan"/);
    assert.match(text, /listbox "Toppings" \[ref=e\d+\] value="Cheese, Basil"/);
    assert.match(text, /checkbox "I agree to the terms" \[ref=e\d+\] \[checked\]/);
    assert.match(text, /switch "Dark mode" \[ref=e\d+\] \[checked\]/);
    assert.match(text, /radio "Large" \[ref=e\d+\] \[checked\]/);
    assert.match(text, /date "Start date" \[ref=e\d+\] value="2026-03-04"/);
    assert.match(text, /time "Alarm" \[ref=e\d+\] value="07:30"/);
    assert.match(text, /slider "Volume" \[ref=e\d+\] value="7"/);
    assert.match(text, /color "Colour" \[ref=e\d+\] value="#ff0000"/);
    assert.match(text, /textbox "Comment" \[ref=e\d+\] value="two lines"/);
    assert.match(text, /textbox "Editor" \[ref=e\d+\] value="你好，世界"/, "IME text through insertText");
    const page = await call("get_text", {});
    assert.match(page.text, /State: Grace \/ 2026-01-02/, "controlled inputs took the values (real input events through the native setter)");

    // The controlled fixture really reverts a value that arrives without an input event.
    const reverted = await evalMain("/act-form.html", `(() => { const node = document.getElementById("controlled"); node.value = "Mallory"; node.dispatchEvent(new Event("blur")); return node.value; })()`);
    assert.equal(reverted, "Grace");
  });

  test("fill stops at the first failure and says what was filled; submit presses Enter", async () => {
    const missing = await call("fill", { fields: [{ text: "Note", value: "second" }, { text: "Attachment", value: "no-such-file.pdf" }, { text: "Comment", value: "never" }] });
    assert.equal(missing.code, "not_found", missing.text);
    assert.match(missing.text, /^Field 2 of 3: file "Attachment" \[ref=e\d+\] is a file input and no such file exists: .*no-such-file\.pdf/);
    assert.match(missing.text, /Filled before it stopped:\n- textbox "Note" \[ref=e\d+\]$/m);
    const option = await call("fill", { fields: [{ text: "Plan", value: "Enterprise" }] });
    assert.equal(option.code, "not_found");
    assert.match(option.text, /has no option "Enterprise"\. Options: Basic, Pro plan, Team\./);
    assert.match(option.text, /Nothing was filled\./);
    const radio = await call("fill", { fields: [{ text: "Large", value: false }] });
    assert.equal(radio.code, "not_editable");
    assert.match(radio.text, /cannot be unchecked/);
    const button = await call("fill", { fields: [{ text: "Send", value: "x" }] });
    assert.equal(button.code, "not_editable");
    assert.match(button.text, /is not a form field/);
    const submitted = await call("fill", { fields: [{ text: "Note", value: "ship it" }], submit: true });
    assert.equal(submitted.isError, false, submitted.text);
    assert.match(changesOf(submitted.text), /paragraph "Submitted ship it"/);
  });

  test("elements in a shadow root and a same-origin frame are acted on by ref", async () => {
    const snapshot = await call("snapshot", {});
    const shadow = refOn(snapshot.text, /button "Shadow action"/);
    const frameButton = refOn(snapshot.text, /button "Frame button"/);
    const frameField = refOn(snapshot.text, /textbox "Frame field"/);
    const clickedShadow = await call("click", { ref: shadow });
    assert.match(changesOf(clickedShadow.text), /Appeared:\n- text "Shadow clicked"/);
    const clickedFrame = await call("click", { ref: frameButton });
    assert.match(changesOf(clickedFrame.text), /button "Frame clicked" \[ref=e\d+\]: was "Frame button"/);
    const filled = await call("fill", { fields: [{ ref: frameField, value: "inside" }] });
    assert.equal(filled.isError, false, filled.text);
    assert.match(changesOf(filled.text), /textbox "Frame field" \[ref=e\d+\]: value "" → "inside"/);
    const select = await call("click", { text: "Plan" });
    assert.equal(select.code, "invalid_params");
    assert.match(select.text, /is a dropdown; set it with fill/);
  });

  test("keyboard: select all and type replaces, shortcuts reach the page, bad keys are refused", async () => {
    await call("navigate", { url: h.url("/act-keys.html") });
    await call("click", { text: "Title" });
    const selectAll = await call("keyboard", { press: "ControlOrMeta+a" });
    assert.equal(selectAll.isError, false, selectAll.text);
    assert.match(selectAll.text, /^Pressed ControlOrMeta\+a \(focus: textbox "Title" \[ref=e\d+\]\)\./);
    const typed = await call("keyboard", { type: "New title" });
    assert.match(changesOf(typed.text), /textbox "Title" \[ref=e\d+\]: value "Old title" → "New title"/);
    const palette = await call("keyboard", { press: "ControlOrMeta+k" });
    assert.match(changesOf(palette.text), /paragraph "Command palette opened": was "No shortcut yet"/);
    const both = await call("keyboard", { type: "!", press: "Escape" });
    assert.match(both.text, /^Typed 1 characters, then pressed Escape/);
    assert.match(changesOf(both.text), /"Escape pressed"/);
    assert.match(changesOf(both.text), /value "New title" → "New title!"/);
    const bad = await call("keyboard", { press: "Hyper+q" });
    assert.equal(bad.code, "invalid_params");
    assert.match(bad.text, /Unknown key "Hyper"/);
  });

  test("scroll: by a screen, to the end, an element into view, inside a scrolling element", async () => {
    await call("navigate", { url: h.url("/act-scroll.html") });
    const down = await call("scroll", { direction: "down" });
    assert.equal(down.isError, false, down.text);
    assert.match(down.text, /^Scrolled down\./);
    const y = Number(down.text.match(/Position: x 0, y (\d+);/)[1]);
    const viewport = Number(down.text.match(/viewport \d+×(\d+)/)[1]);
    assert.ok(Math.abs(y - Math.round(viewport * 0.8)) <= 2, `scrolled ${y} for a ${viewport}px viewport`);
    assert.match(down.text, /Neither at the top nor at the bottom\./);
    const end = await call("scroll", { direction: "down", amount: 100_000 });
    assert.match(end.text, /It is at the bottom\./);
    const again = await call("scroll", { direction: "down" });
    assert.match(again.text, /^Did not move: already at the bottom/);
    const top = await call("scroll", { direction: "up", amount: 100_000 });
    assert.match(top.text, /Position: x 0, y 0;/);
    assert.match(top.text, /It is at the top\./);
    const into = await call("scroll", { text: "Bottom button" });
    assert.match(into.text, /^Scrolled button "Bottom button" \[ref=e\d+\] into view\./);
    assert.match(into.text, /It is at the bottom\./);
    await call("scroll", { direction: "up", amount: 100_000 });
    const inner = await call("scroll", { text: "Inner button", direction: "down", amount: 300 });
    assert.match(inner.text, /^Scrolled down inside div "Inner button Inner content" \[ref=e\d+\]\./);
    assert.match(inner.text, /Position: x 0, y 300;/);
  });

  test("wait_for: text appears, text goes away, a timeout, and a cancelled wait", async () => {
    await call("navigate", { url: h.url("/act-wait.html") });
    await call("click", { text: "Start job" });
    const appeared = await call("wait_for", { text: "job finished" });
    assert.equal(appeared.isError, false, appeared.text);
    assert.match(appeared.text, /^"job finished" appeared after \d+(\.\d)? s\.$/);
    const gone = await call("wait_for", { text_gone: "Loading" });
    assert.match(gone.text, /^"Loading" went away after/);
    const started = Date.now();
    const timedOut = await call("wait_for", { text: "Never shown", timeout_ms: 600 });
    assert.match(timedOut.text, /^Timed out after 0\.\d s: not yet "Never shown" on the page/);
    assert.ok(Date.now() - started < 3000);
    const waited = await call("wait_for", { time_ms: 300 });
    assert.match(waited.text, /^Waited 0\.3 s\.$/);

    const { id, response } = h.mcp.request("tools/call", { name: "wait_for", arguments: { text: "Never shown", timeout_ms: 30_000 } });
    await sleep(400);
    h.mcp.notify("notifications/cancelled", { requestId: id, reason: "test" });
    const raced = await Promise.race([response.then(() => "answered"), sleep(1000).then(() => "silent")]);
    assert.equal(raced, "silent", "a cancelled request gets no response");
    const next = await call("snapshot", {}, { timeoutMs: 5000 });
    assert.equal(next.isError, false, next.text);
  });

  test("changes on a page with thousands of elements stay within the hook's time", async () => {
    const opened = await call("navigate", { url: h.url("/read-huge.html") });
    assert.equal(opened.isError, false, opened.text);
    const count = await h.pageWorldEval("/read-huge.html", "document.querySelectorAll('*').length");
    assert.ok(count > 8000, `${count} elements`);
    const timing = await h.pageWorldEval(
      "/read-huge.html",
      `(async () => {
        let t = performance.now(); await __unieai.call("changesBefore", {}); const before = performance.now() - t;
        t = performance.now(); await __unieai.call("changesAfter", { kind: "action" }); const after = performance.now() - t;
        return { before, after };
      })()`,
    );
    assert.ok(timing.before < 1000 && timing.after < 1000, JSON.stringify(timing));
    const toggled = await call("click", { text: "Toggle flag" });
    assert.equal(toggled.isError, false, toggled.text);
    assert.equal(changesOf(toggled.text), 'Appeared:\n- paragraph "Flag shown"');
  });

  test("the password is never in any output", async () => {
    assert.ok(outputs.length > 20);
    for (const text of outputs) assert.doesNotMatch(text, new RegExp(PASSWORD));
  });
});
