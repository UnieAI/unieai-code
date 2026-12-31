// Copyright (c) 2026 UnieAI. All rights reserved.
// The person in the loop, end to end, as far as the host and the MCP server carry it: handing over
// the active tab, ask_user's banner, notes from pointing.
//
//   node --test --test-concurrency=1 agent-runtime/scripts/unieai-browser-e2e/user.e2e.mjs
//
// Sites other than loopback need a name that resolves to the fixture server without touching
// the system: Chrome is started with --host-resolver-rules="MAP *.test 127.0.0.1", so
// http://<name>.test:<port>/ reaches it.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { EXTENSION_ID, e2eSkip, findChrome, startHarness } from "./harness.mjs";

const chrome = findChrome();
const skip = e2eSkip();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const EXT = `chrome-extension://${EXTENSION_ID}/`;

async function waitFor(what, fn, { timeoutMs = 10_000, intervalMs = 100 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (last) return last;
    await sleep(intervalMs);
  }
  throw new Error(`timed out waiting for ${what} (last: ${JSON.stringify(last)})`);
}

describe("the person in the loop", { skip }, () => {
  let h;
  const site = (name, pathname = "/user-page.html") => `http://${name}.test:${h.server.port}${pathname}`;
  const origin = (name) => `http://${name}.test:${h.server.port}`;

  /**
   * At most `ms` of waiting for `promise`. A click that answers a permit window closes it at once, and
   * DevTools may then never reply to the last command sent to it.
   */
  const settle = (promise, ms = 3000) => Promise.race([promise.catch(() => {}), sleep(ms)]);

  /** Run `fn(send, sessionId)` on the target through the harness's own DevTools session. */
  async function withTarget(target, fn) {
    const { sessionId } = await h.devtools.send("Target.attachToTarget", { targetId: target.targetId, flatten: true });
    try {
      return await fn((method, params = {}) => h.devtools.send(method, params, sessionId), sessionId);
    } finally {
      await settle(h.devtools.send("Target.detachFromTarget", { sessionId }));
    }
  }

  // A permit window is named by its full URL (permit.html?id=1 is a prefix of ?id=12); other pages by a part of it.
  const targetBy = async (urlPart) =>
    (await h.targets()).find((target) => target.type === "page" && (urlPart.startsWith(EXT) ? target.url === urlPart : target.url.includes(urlPart))) ?? null;
  const permitTargets = async () => (await h.targets()).filter((target) => target.type === "page" && target.url.startsWith(`${EXT}permit.html`));

  /** Evaluate in the main world of the page whose URL contains `urlPart`. */
  async function evalIn(urlPart, expression) {
    const target = await targetBy(urlPart);
    if (!target) throw new Error(`no page with ${urlPart}`);
    return withTarget(target, async (send) => {
      const { result, exceptionDetails } = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
      return result.value;
    });
  }

  const pending = () => h.extensionEval("globalThis.unieai.permissions.listPending()");

  /**
   * The request for `originText` once its permit window is open (a terminal session has no side panel
   * to ask in). Answered through the extension's own `permissions.answer`: the window's controls are
   * the extension's, tested there.
   */
  async function permitFor(originText) {
    const request = await waitFor(`a request for ${originText}`, async () => (await pending()).find((entry) => entry.origin === originText || entry.tab?.url?.startsWith(originText)));
    await waitFor("the permit window", async () => (await permitTargets()).length > 0);
    return request;
  }

  const answerPermit = (request, choice) => h.extensionEval(`globalThis.unieai.permissions.answer(${JSON.stringify(request.id)}, ${JSON.stringify(choice)}).then(() => true)`);

  async function noPermitWindowFor(ms = 600) {
    await sleep(ms);
    assert.deepEqual(await permitTargets(), [], "no permit window is open");
    assert.deepEqual(await pending(), [], "nothing is pending");
  }

  // The banner lives in a closed shadow root; CDP pierces it.
  async function bannerControl(urlPart, action) {
    const target = await targetBy(urlPart);
    if (!target) return null;
    return withTarget(target, async (send) => {
      const { root } = await send("DOM.getDocument", { depth: -1, pierce: true });
      const stack = [root];
      while (stack.length) {
        const node = stack.pop();
        const attrs = node.attributes ?? [];
        const named = (name) => {
          const index = attrs.indexOf(name);
          return index >= 0 && index % 2 === 0 ? attrs[index + 1] : null;
        };
        if ((action === "input" && node.nodeName === "INPUT") || named("data-action") === action) {
          const { model } = await send("DOM.getBoxModel", { backendNodeId: node.backendNodeId }).catch(() => ({}));
          if (!model) return null;
          const [x1, y1, , , x3, y3] = model.content;
          return { x: (x1 + x3) / 2, y: (y1 + y3) / 2, backendNodeId: node.backendNodeId };
        }
        stack.push(...(node.children ?? []), ...(node.shadowRoots ?? []), ...(node.contentDocument ? [node.contentDocument] : []));
      }
      return null;
    });
  }

  const waitForControl = (urlPart, action) => waitFor(`the banner's ${action}`, () => bannerControl(urlPart, action).catch(() => null));

  async function realClick(urlPart, { x, y }) {
    const target = await targetBy(urlPart);
    await withTarget(target, async (send) => {
      await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
      await send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
      await settle(send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 }));
    });
  }

  async function typeText(urlPart, text) {
    const target = await targetBy(urlPart);
    await withTarget(target, (send) => send("Input.insertText", { text }));
  }

  // The banner's host; the agent-at-work overlay (data-unieai-pass) is extension UI too, and is not it.
  const BANNER_HOST = `"[data-unieai-ui]:not([data-unieai-pass])"`;
  const bannerPresent = (urlPart) => evalIn(urlPart, `Boolean(document.querySelector(${BANNER_HOST}))`).catch(() => null);

  before(async () => {
    h = await startHarness({ chrome, browserArgs: ["--host-resolver-rules=MAP *.test 127.0.0.1", "--enable-unsafe-extension-debugging"], browserEnv: { UNIEAI_BROWSER_CLI: "none" } });
  });
  after(async () => {
    if (h) {
      const leftovers = await h.close();
      assert.deepEqual(leftovers, [], "no Chrome or native host process outlives the tests");
    }
  });

  // -------------------------------------------------------------------------
  // Sites

  test("a loopback site needs no question", async () => {
    const result = await h.call("navigate", { url: h.url("/user-page.html") });
    assert.equal(result.isError, false, result.text);
    assert.match(result.text, /Page: User page/);
    const local = await h.call("navigate", { url: `http://localhost:${h.server.port}/user-second.html` });
    assert.equal(local.isError, false, local.text);
    await noPermitWindowFor(300);
  });

  const userOpens = (url) =>
    h.extensionEval(`chrome.windows.getLastFocused({ windowTypes: ["normal"] }).then((w) => chrome.tabs.create({ windowId: w.id, url: ${JSON.stringify(url)}, active: true })).then(() => true)`);

  test("use_active: the user hands over the tab they look at, or does not", async () => {
    const other = await h.startMcp();
    try {
      await userOpens(site("handover", "/user-second.html"));
      await waitFor("the user's tab", () => targetBy("handover.test"));
      const call = other.call("tabs", { action: "use_active" });
      await answerPermit(await permitFor(origin("handover")), "yes");
      const yes = await call;
      assert.equal(yes.isError, false, yes.text);
      assert.match(yes.text, /^The user handed over tab \d+; it is now the current tab\./);
      assert.match(yes.text, /Page: User second page/);
      const list = await other.call("tabs", { action: "list" });
      assert.match(list.text, /\(current, shared by the user\) User second page/);
      const acted = await other.call("navigate", { action: "reload" });
      assert.equal(acted.isError, false, "the tab's site came with it");
      assert.doesNotMatch(acted.text, /New tab opened/);

      await userOpens(site("keepmine", "/user-page.html"));
      await waitFor("the user's second tab", () => targetBy("keepmine.test"));
      const refused = other.call("tabs", { action: "use_active" });
      await answerPermit(await permitFor(origin("keepmine")), "no");
      const no = await refused;
      assert.equal(no.code, "origin_denied", no.text);
      assert.doesNotMatch(no.text, /keepmine|User page/, "the model learns nothing about a tab it did not get");

      await userOpens("chrome://version/");
      await waitFor("a browser page", () => targetBy("chrome://version"));
      const never = await other.call("tabs", { action: "use_active" });
      assert.equal(never.code, "blocked_url", never.text);
      assert.doesNotMatch(never.text, /version/);
      await noPermitWindowFor(200);
    } finally {
      await other.close();
    }
  });

  // -------------------------------------------------------------------------
  // ask_user

  test("ask_user continue: a real click on Continue answers, a script's click does not", async () => {
    await h.call("navigate", { url: h.url("/user-page.html?ask=continue") });
    const call = h.call("ask_user", { message: "Please sign in, then press Continue." });
    const button = await waitForControl("ask=continue", "continue");
    const host = await evalIn("ask=continue", `(() => { const host = document.querySelector(${BANNER_HOST}); return { attr: host.hasAttribute("data-unieai-ui"), open: host.shadowRoot !== null, z: getComputedStyle(host).zIndex, height: host.getBoundingClientRect().height, viewport: innerHeight }; })()`);
    assert.equal(host.attr, true);
    assert.equal(host.open, false, "the shadow root is closed");
    assert.equal(host.z, "2147483647");
    assert.ok(host.height > 20 && host.height <= host.viewport * 0.3, `a strip at the top (${host.height}px)`);

    // A script that got hold of the button (here through CDP, which the page cannot do) still cannot answer.
    const target = await targetBy("ask=continue");
    await withTarget(target, async (send) => {
      const { object } = await send("DOM.resolveNode", { backendNodeId: button.backendNodeId });
      await send("Runtime.callFunctionOn", { objectId: object.objectId, functionDeclaration: "function () { this.click(); this.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true, detail: 1 })); }" });
    });
    const early = await Promise.race([call.then(() => "answered"), sleep(700).then(() => "waiting")]);
    assert.equal(early, "waiting");

    await realClick("ask=continue", button);
    const result = await call;
    assert.equal(result.isError, false, result.text);
    assert.match(result.text, /^The user pressed Continue/);
    assert.match(result.text, /Page: User page/);
    assert.equal(await bannerPresent("ask=continue"), false, "the banner is gone");
  });

  test("ask_user text: the typed answer comes back", async () => {
    await h.call("navigate", { url: h.url("/user-page.html?ask=text") });
    const call = h.call("ask_user", { message: "Which colour?", expect: "text" });
    const input = await waitForControl("ask=text", "input");
    await realClick("ask=text", input);
    await typeText("ask=text", "blue, please");
    await realClick("ask=text", await bannerControl("ask=text", "send"));
    const result = await call;
    assert.equal(result.isError, false, result.text);
    assert.match(result.text, /^The user answered: "blue, please"/);
  });

  test("ask_user element: the user clicks an element and its ref resolves", async () => {
    await h.call("navigate", { url: h.url("/user-page.html?ask=element") });
    const call = h.call("ask_user", { message: "Which button do you mean?", expect: "element" });
    await waitForControl("ask=element", "cancel");
    await sleep(200);
    await h.clickInPage("ask=element", "#save");
    const result = await call;
    assert.equal(result.isError, false, result.text);
    const match = result.text.match(/^The user pointed at (.+) \[ref=(e\d+)\]/);
    assert.ok(match, result.text);
    assert.match(match[1], /button "Save"/);
    assert.equal(await h.pageWorldEval("ask=element", `__unieai.elementFor(${JSON.stringify(match[2])}).id`), "save");
    assert.equal(await evalIn("ask=element", "document.title"), "User page", "the pick did not click the page's button");
    assert.equal(await bannerPresent("ask=element"), false);
  });

  test("ask_user element with the page's own picker (when inspect mode is not available)", async () => {
    await h.extensionEval(`globalThis.unieai.user.setPicker("page")`);
    try {
      await h.call("navigate", { url: h.url("/user-page.html?ask=page-picker") });
      const call = h.call("ask_user", { message: "Which button?", expect: "element" });
      await waitForControl("ask=page-picker", "cancel");
      await evalIn("ask=page-picker", `document.getElementById("save").click(), true`);
      await sleep(300);
      assert.equal(await evalIn("ask=page-picker", "document.title"), "Saved", "a script's click goes to the page and picks nothing");
      await evalIn("ask=page-picker", `document.title = "User page", true`);
      await h.clickInPage("ask=page-picker", "#save");
      const result = await call;
      const ref = result.text.match(/^The user pointed at button "Save" \[ref=(e\d+)\]/)?.[1];
      assert.ok(ref, result.text);
      assert.equal(await h.pageWorldEval("ask=page-picker", `__unieai.elementFor(${JSON.stringify(ref)}).id`), "save");
      assert.equal(await evalIn("ask=page-picker", "document.title"), "User page", "the user's pick did not reach the page");
    } finally {
      await h.extensionEval(`globalThis.unieai.user.setPicker("browser")`);
    }
  });

  test("ask_user element: Esc from the page is ignored, the Cancel button cancels", async () => {
    await h.call("navigate", { url: h.url("/user-page.html?ask=cancel-button") });
    const call = h.call("ask_user", { message: "Point at something", expect: "element" });
    const cancel = await waitForControl("ask=cancel-button", "cancel");
    await evalIn("ask=cancel-button", `window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })), true`);
    await sleep(400);
    await realClick("ask=cancel-button", cancel);
    const result = await call;
    assert.equal(result.isError, false, result.text);
    assert.match(result.text, /^The user closed the question without answering/);
  });

  test("ask_user element: the user's own Esc cancels", async () => {
    await h.call("navigate", { url: h.url("/user-page.html?ask=escape") });
    const call = h.call("ask_user", { message: "Point at something", expect: "element" });
    await waitForControl("ask=escape", "cancel");
    const target = await targetBy("ask=escape");
    await withTarget(target, async (send) => {
      await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
      await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    });
    const result = await call;
    assert.match(result.text, /^The user closed the question without answering/);
    assert.equal(await bannerPresent("ask=escape"), false);
  });

  test("the banner goes when its session closes", async () => {
    const other = await h.startMcp();
    const opened = await other.call("navigate", { url: h.url("/user-page.html?ask=closing") });
    assert.equal(opened.isError, false);
    other.call("ask_user", { message: "Still there?" }).catch(() => {});
    await waitFor("the banner", () => bannerPresent("ask=closing"));
    await other.kill("SIGKILL");
    await waitFor("the banner to go", async () => (await bannerPresent("ask=closing")) === false, { timeoutMs: 8000 });
  });

  test("ask_user times out and removes the banner", async () => {
    await h.call("navigate", { url: h.url("/user-page.html?ask=timeout") });
    const result = await h.call("ask_user", { message: "Nobody is there", timeout_ms: 1500 });
    assert.equal(result.code, "timeout", result.text);
    assert.match(result.text, /did not answer within 2 s/);
    assert.equal(await bannerPresent("ask=timeout"), false);
  });

  test("a cancelled ask_user removes the banner and the session goes on", async () => {
    await h.call("navigate", { url: h.url("/user-page.html?ask=cancelled") });
    const { id, response } = h.mcp.request("tools/call", { name: "ask_user", arguments: { message: "Wait for me" } });
    await waitFor("the banner", () => bannerPresent("ask=cancelled"));
    h.mcp.notify("notifications/cancelled", { requestId: id, reason: "test" });
    await waitFor("the banner to go", async () => (await bannerPresent("ask=cancelled")) === false, { timeoutMs: 3000 });
    const raced = await Promise.race([response.then(() => "answered"), sleep(300).then(() => "silent")]);
    assert.equal(raced, "silent");
    const next = await h.call("navigate", { url: h.url("/user-second.html") }, { timeoutMs: 10_000 });
    assert.equal(next.isError, false, next.text);
  });

  test("ask_user continue survives a navigation: the banner comes back on the new page", async () => {
    await h.call("navigate", { url: h.url("/user-page.html?ask=navigate") });
    const call = h.call("ask_user", { message: "Sign in on the next page, then press Continue." });
    await waitForControl("ask=navigate", "continue");
    await h.clickInPage("ask=navigate", "#away");
    const second = h.url("/user-second.html");
    await waitFor("the second page", () => targetBy(second));
    const button = await waitForControl(second, "continue");
    await realClick(second, button);
    const result = await call;
    assert.equal(result.isError, false, result.text);
    assert.match(result.text, /URL: .*\/user-second\.html/);
  });

  test("ask_user continue: the banner's own cancel button answers cancelled", async () => {
    await h.call("navigate", { url: h.url("/user-page.html?ask=cannot") });
    const call = h.call("ask_user", { message: "Please approve the payment." });
    await waitForControl("ask=cannot", "continue");
    await realClick("ask=cannot", await bannerControl("ask=cannot", "cancel"));
    const result = await call;
    assert.equal(result.isError, false, result.text);
    assert.match(result.text, /^The user closed the question without answering/);
    assert.equal(await bannerPresent("ask=cannot"), false);
  });

  test("ask_user: the banner moves to the bottom and stays there after a navigation", async () => {
    await h.call("navigate", { url: h.url("/user-page.html?ask=move") });
    const call = h.call("ask_user", { message: "Sign in, then continue." });
    await waitForControl("ask=move", "continue");
    const edges = (urlPart) => evalIn(urlPart, `(() => { const r = document.querySelector(${BANNER_HOST}).getBoundingClientRect(); return { top: Math.round(r.top), bottom: Math.round(r.bottom), viewport: innerHeight }; })()`);
    assert.equal((await edges("ask=move")).top, 0, "it starts at the top");
    await realClick("ask=move", await bannerControl("ask=move", "move"));
    await waitFor("the banner at the bottom", async () => {
      const box = await edges("ask=move");
      return box.bottom === box.viewport && box.top > 0;
    });
    await h.clickInPage("ask=move", "#away");
    const second = h.url("/user-second.html");
    await waitFor("the second page", () => targetBy(second));
    const button = await waitForControl(second, "continue");
    const box = await edges(second);
    assert.equal(box.bottom, box.viewport, "the choice holds for the banner's lifetime");
    await realClick(second, button);
    const result = await call;
    assert.equal(result.isError, false, result.text);
  });

  // -------------------------------------------------------------------------
  // Notes

  test("a note made by pointing arrives once in the next result and shows in the tab list until then", async () => {
    const opened = await h.call("navigate", { url: h.url("/user-page.html?note=1") });
    const tabId = Number((await h.call("tabs", { action: "list" })).text.match(/\[(\d+)\] \(current/)[1]);
    assert.equal(opened.isError, false);
    const started = await h.extensionEval(`globalThis.unieai.user.startPointing(${tabId}).then((r) => r.started)`);
    assert.equal(started, true);
    await waitForControl("note=1", "cancel");
    await sleep(200);
    await h.clickInPage("note=1", "#save");
    const input = await waitForControl("note=1", "input");
    await realClick("note=1", input);
    await typeText("note=1", "make this red");
    await realClick("note=1", await bannerControl("note=1", "send"));
    await waitFor("the banner to go", async () => (await bannerPresent("note=1")) === false);
    assert.equal(await evalIn("note=1", "document.title"), "User page", "pointing did not press the button");

    const list = await h.call("tabs", { action: "list" });
    assert.match(list.text, /From the user:\n- The user pointed at button "Save" \[ref=e\d+\] in tab \d+ \("[^"]*"\) and wrote: "make this red"/);
    const next = await h.call("navigate", { action: "reload" });
    assert.match(next.text, /From the user:\n- The user pointed at button "Save" \[ref=e\d+\] in tab \d+ \("[^"]*"\) and wrote: "make this red"/);
    const after = await h.call("navigate", { action: "reload" });
    assert.doesNotMatch(after.text, /From the user/, "delivered once");
    assert.doesNotMatch((await h.call("tabs", { action: "list" })).text, /From the user/);
  });
});
