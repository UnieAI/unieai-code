// Copyright (c) 2026 UnieAI. All rights reserved.
// The person in the loop, end to end: which sites a session may work on (the permit window),
// handing over the active tab, ask_user's banner, notes from pointing, the side panel and the options page.
//
//   node --test --test-concurrency=1 agent-runtime/scripts/unieai-browser-e2e/user.e2e.mjs
//
// Sites other than loopback need a name that resolves to the fixture server without touching
// the system: Chrome is started with --host-resolver-rules="MAP *.test 127.0.0.1", so
// http://<name>.test:<port>/ reaches it.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { EXTENSION_ID, findChrome, startHarness } from "./harness.mjs";

const chrome = findChrome();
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

describe("the person in the loop", { skip: chrome ? false : "no Chrome for Testing found" }, () => {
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

  /** The permit window of the request for `originText`, once it shows its buttons and takes clicks (800 ms after its script started; it marks the body "armed"). */
  async function permitFor(originText, { armed = true } = {}) {
    const request = await waitFor(`a request for ${originText}`, async () => (await pending()).find((entry) => entry.origin === originText || entry.tab?.url?.startsWith(originText)));
    const urlPart = `${EXT}permit.html?id=${request.id}`;
    await waitFor("the permit window", async () => {
      if (!(await targetBy(urlPart))) return false;
      return evalIn(urlPart, `[...document.querySelectorAll("button[data-choice]")].some((b) => b.getBoundingClientRect().width > 0)${armed ? ' && document.body.classList.contains("armed")' : ""}`).catch(() => false);
    });
    return { request, urlPart };
  }

  async function clickChoice(urlPart, choice) {
    const point = await evalIn(urlPart, `(() => { const r = document.querySelector('button[data-choice="${choice}"]').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    await realClick(urlPart, point);
  }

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

  test("another site asks; allowed for the session it proceeds and is not asked again", async () => {
    const call = h.call("navigate", { url: site("allow") });
    const { urlPart } = await permitFor(origin("allow"));
    const shown = await evalIn(urlPart, "document.body.innerText");
    assert.match(shown, /e2e-workspace/, "the window names the session");
    assert.match(shown, /allow\.test/, "and the site");
    await clickChoice(urlPart, "session");
    const result = await call;
    assert.equal(result.isError, false, result.text);
    assert.match(result.text, /Page: User page/);
    await waitFor("the window to close", async () => !(await targetBy(urlPart)));

    const again = await h.call("navigate", { url: site("allow", "/user-second.html") });
    assert.equal(again.isError, false, again.text);
    await noPermitWindowFor(300);
    const stored = await h.extensionEval(`chrome.storage.local.get("allowedSites").then((s) => s.allowedSites ?? [])`);
    assert.deepEqual(stored, [], "allowing for the session stores nothing");
  });

  test("always allow is stored and holds in a new session; removing it asks again", async () => {
    const first = await h.startMcp();
    const call = first.call("navigate", { url: site("always") });
    const { urlPart } = await permitFor(origin("always"));
    await clickChoice(urlPart, "always");
    assert.equal((await call).isError, false);
    assert.deepEqual(await h.extensionEval(`chrome.storage.local.get("allowedSites").then((s) => s.allowedSites)`), [origin("always")]);
    await first.close();

    const second = await h.startMcp();
    const result = await second.call("navigate", { url: site("always") });
    assert.equal(result.isError, false, result.text);
    await noPermitWindowFor(300);

    await h.extensionEval(`chrome.storage.local.set({ allowedSites: [] }).then(() => true)`);
    await h.extensionEval("globalThis.unieai.permissions.setWaitMs(1500)");
    try {
      const third = await h.startMcp();
      const asked = await third.call("navigate", { url: site("always") });
      assert.equal(asked.code, "permission_pending", asked.text);
      await third.close();
      await waitFor("the session's window to close with it", async () => (await permitTargets()).length === 0);
    } finally {
      await h.extensionEval("globalThis.unieai.permissions.setWaitMs(0)");
    }
    await second.close();
  });

  test("don't allow answers origin_denied for the rest of the session, without a second window", async () => {
    const other = await h.startMcp();
    try {
      const call = other.call("navigate", { url: site("deny") });
      const { urlPart } = await permitFor(origin("deny"));
      await clickChoice(urlPart, "deny");
      const denied = await call;
      assert.equal(denied.code, "origin_denied", denied.text);
      assert.match(denied.text, /did not allow this session to work on http:\/\/deny\.test/);
      assert.match(denied.text, /Do not try to reach it another way/);
      const again = await other.call("navigate", { url: site("deny", "/user-second.html") });
      assert.equal(again.code, "origin_denied");
      await noPermitWindowFor(300);
      const loopback = await other.call("navigate", { url: h.url("/user-page.html") });
      assert.equal(loopback.isError, false, "other sites still work");
    } finally {
      await other.close();
    }
  });

  test("no answer: permission_pending after the wait, the window stays, and the next call works once answered", async () => {
    await h.extensionEval("globalThis.unieai.permissions.setWaitMs(1500)");
    const other = await h.startMcp();
    try {
      const started = Date.now();
      const first = await other.call("navigate", { url: site("later") });
      assert.equal(first.code, "permission_pending", first.text);
      assert.match(first.text, /has not answered yet/);
      assert.match(first.text, /do not retry in a loop/);
      assert.ok(Date.now() - started >= 1400);
      const { urlPart } = await permitFor(origin("later"));
      await clickChoice(urlPart, "session");
      await waitFor("the answer", async () => (await pending()).length === 0);
      const second = await other.call("navigate", { url: site("later") });
      assert.equal(second.isError, false, second.text);
      await noPermitWindowFor(300);
    } finally {
      await h.extensionEval("globalThis.unieai.permissions.setWaitMs(0)");
      await other.close();
    }
  });

  test("--allow-origin patterns allow in advance; other sites still ask", async () => {
    await h.extensionEval("globalThis.unieai.permissions.setWaitMs(1000)");
    const configured = await h.startMcp({ args: ["--allow-origin", "*.granted.test", "--allow-origin", `http://exact.test:${h.server.port}`] });
    try {
      for (const name of ["a.granted", "granted", "exact"]) {
        const result = await configured.call("navigate", { url: site(name) });
        assert.equal(result.isError, false, `${name}: ${result.text}`);
      }
      await noPermitWindowFor(200);
      const elsewhere = await configured.call("navigate", { url: site("notgranted") });
      assert.equal(elsewhere.code, "permission_pending");
    } finally {
      await h.extensionEval("globalThis.unieai.permissions.setWaitMs(0)");
      await configured.close();
    }
    await waitFor("the closed session's window to go", async () => (await permitTargets()).length === 0 && (await pending()).length === 0);
  });

  test("keys and synthetic clicks do not answer the permit window", async () => {
    const other = await h.startMcp();
    try {
      const call = other.call("navigate", { url: site("keys") });
      const { urlPart } = await permitFor(origin("keys"), { armed: false });
      const target = await targetBy(urlPart);
      const press = (send, key, code, keyCode) =>
        send("Input.dispatchKeyEvent", { type: "keyDown", key, code, windowsVirtualKeyCode: keyCode }).then(() => send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: keyCode }));
      // Within the first 800 ms, then after it: Tab to a button and Enter / Space.
      for (const delay of [0, 1000]) {
        await sleep(delay);
        await withTarget(target, async (send) => {
          await press(send, "Tab", "Tab", 9);
          await press(send, "Enter", "Enter", 13);
          await press(send, " ", "Space", 32);
        });
      }
      await evalIn(urlPart, `document.querySelector('button[data-choice="session"]').click(), document.querySelector('button[data-choice="session"]').dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }))`);
      await sleep(400);
      assert.equal((await pending()).length, 1, "still waiting");
      assert.equal(await evalIn(urlPart, `document.querySelector("#hint").classList.contains("alert")`), true, "a swallowed key makes the mouse-only hint stand out");
      await clickChoice(urlPart, "session");
      const result = await call;
      assert.equal(result.isError, false, result.text);
    } finally {
      await other.close();
    }
  });

  test("a click that lands on a site not yet allowed stops the next method there", async () => {
    await h.extensionEval("globalThis.unieai.permissions.setWaitMs(1500)");
    const other = await h.startMcp();
    try {
      const start = await other.call("navigate", { url: h.url(`/user-page.html?jump=${encodeURIComponent(site("landed", "/user-second.html"))}`) });
      assert.equal(start.isError, false, start.text);
      await h.clickInPage("jump=", "#jump");
      await waitFor("the jump", () => targetBy("landed.test"));
      const reload = await other.call("navigate", { action: "reload" });
      assert.equal(reload.code, "permission_pending", reload.text);
      const { urlPart } = await permitFor(origin("landed"));
      await clickChoice(urlPart, "deny");
      await waitFor("the answer", async () => (await pending()).length === 0);
      const blocked = await other.call("ask_user", { message: "Anything?", timeout_ms: 2000 });
      assert.equal(blocked.code, "origin_denied", blocked.text);
      const away = await other.call("navigate", { url: h.url("/user-page.html") });
      assert.equal(away.isError, false, "leaving the page is allowed");
    } finally {
      await h.extensionEval("globalThis.unieai.permissions.setWaitMs(0)");
      await other.close();
    }
  });

  // -------------------------------------------------------------------------
  // Handing over the active tab

  // A tab the user opens has no opener (Target.createTarget would make the active tab its opener, and
  // a session adopts what its tabs open).
  const userOpens = (url) =>
    h.extensionEval(`chrome.windows.getLastFocused({ windowTypes: ["normal"] }).then((w) => chrome.tabs.create({ windowId: w.id, url: ${JSON.stringify(url)}, active: true })).then(() => true)`);

  test("use_active: the user hands over the tab they look at, or does not", async () => {
    const other = await h.startMcp();
    try {
      await userOpens(site("handover", "/user-second.html"));
      await waitFor("the user's tab", () => targetBy("handover.test"));
      const call = other.call("tabs", { action: "use_active" });
      const { urlPart } = await permitFor(origin("handover"));
      const shown = await evalIn(urlPart, "document.body.innerText");
      assert.match(shown, /User second page/, "the window shows the tab's title");
      assert.match(shown, /handover\.test/, "and its address");
      await clickChoice(urlPart, "yes");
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
      const second = await permitFor(origin("keepmine"));
      await clickChoice(second.urlPart, "no");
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

  // -------------------------------------------------------------------------
  // Side panel and options

  async function openExtensionPage(file) {
    const { targetId } = await h.devtools.send("Target.createTarget", { url: `${EXT}${file}` });
    await waitFor(file, async () => (await evalIn(file, "document.readyState === 'complete' && document.querySelectorAll('[data-i18n]').length > 0 && !document.querySelector('[data-i18n]:empty')").catch(() => false)));
    return targetId;
  }

  const PANEL = `${EXT}sidepanel.html`;
  const panelTarget = async () => (await h.targets()).find((target) => target.type === "page" && target.url === PANEL) ?? null;

  /** Open the side panel as the toolbar button does; close it when `fn` is done (other tests expect permit windows). */
  async function withPanel(fn) {
    const [tab] = (await h.devtools.send("Target.getTargets", { filter: [{ type: "tab" }] })).targetInfos;
    await h.devtools.send("Extensions.triggerAction", { id: EXTENSION_ID, targetId: tab.targetId });
    await waitFor("the side panel", async () => Boolean(await panelTarget()) && (await evalIn(PANEL, `Boolean(globalThis.panelApi) && document.body.dataset.view !== "setup"`).catch(() => false)));
    try {
      return await fn();
    } finally {
      const target = await panelTarget();
      if (target) await h.devtools.send("Target.closeTarget", { targetId: target.targetId });
      await waitFor("the side panel to close", async () => !(await panelTarget()));
    }
  }

  /** A real click on `selector` in the side panel, scrolled into view. */
  async function panelClick(selector) {
    const point = await waitFor(selector, () =>
      evalIn(PANEL, `(() => { const node = document.querySelector(${JSON.stringify(selector)}); if (!node || !node.getClientRects().length) return null; node.scrollIntoView({ block: "center" }); const r = node.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`).catch(() => null),
    );
    await realClick(PANEL, point);
  }

  const openSessionsView = () =>
    waitFor("the sessions view", async () => {
      if (await evalIn(PANEL, `document.body.dataset.view === "sessions"`)) return true;
      await panelClick("#open-sessions");
      await sleep(500);
      return evalIn(PANEL, `document.body.dataset.view === "sessions"`);
    }, { timeoutMs: 20_000 });

  test("side panel: sessions using the browser, stop and resume", async () => {
    const opened = await h.call("navigate", { url: h.url("/user-page.html?panel=1") });
    assert.equal(opened.isError, false);
    const sessionId = await h.extensionEval(`(async () => {
      const tabs = await chrome.tabs.query({});
      const tab = tabs.find((t) => t.url.includes("panel=1"));
      return globalThis.unieai.sessions.listSessions().find((s) => s.tabIds.includes(tab.id)).id;
    })()`);
    await withPanel(async () => {
      await openSessionsView();
      await waitFor("the session row", () => evalIn(PANEL, `Boolean(document.querySelector('[data-session="${sessionId}"] [data-action="stop"]'))`));
      assert.match(await evalIn(PANEL, `document.querySelector('[data-session="${sessionId}"]').textContent`), /e2e-workspace/);

      await panelClick(`[data-session="${sessionId}"] [data-action="stop"]`);
      await waitFor("stopped", () => evalIn(PANEL, `Boolean(document.querySelector('[data-session="${sessionId}"] [data-action="resume"]'))`));
      assert.match(await evalIn(PANEL, `document.querySelector('[data-session="${sessionId}"]').textContent`), new RegExp(await evalIn(PANEL, `chrome.i18n.getMessage("panelStopped")`)));
      const stopped = await h.call("navigate", { action: "reload" });
      assert.equal(stopped.code, "stopped_by_user", stopped.text);

      await panelClick(`[data-session="${sessionId}"] [data-action="resume"]`);
      await waitFor("resumed", () => evalIn(PANEL, `Boolean(document.querySelector('[data-session="${sessionId}"] [data-action="stop"]'))`));
      const resumed = await h.call("navigate", { url: h.url("/user-page.html?panel=2") });
      assert.equal(resumed.isError, false, resumed.text);
    });
  });

  test("side panel: the tab the user is on is handed to a session and taken back", async () => {
    const other = await h.startMcp();
    try {
      assert.equal((await other.call("navigate", { url: h.url("/user-page.html?owner=1") })).isError, false);
      // A tab the user opens: no opener, so no session adopts it (a tab opened
      // from a session's tab would be that session's).
      await h.extensionEval(`chrome.tabs.create({ url: ${JSON.stringify(h.url("/user-second.html?mine=1"))}, active: true }).then((tab) => chrome.windows.update(tab.windowId, { focused: true })).then(() => true)`);
      const { targetId } = await waitFor("the user's tab", () => targetBy("mine=1"));
      await withPanel(async () => {
        await openSessionsView();
        await waitFor("this tab", () => evalIn(PANEL, `document.querySelector("#tab-title").textContent === "User second page" && !document.querySelector("#hand").classList.contains("hidden")`).then((value) => value === true)).catch(async (error) => {
          console.log("this tab:", await evalIn(PANEL, `JSON.stringify({ active: panelApi.state.activeTab, sessions: panelApi.state.browserSessions.map((s) => [s.id, s.stopped, s.tabIds]), html: document.querySelector("#this-tab").outerHTML })`));
          throw error;
        });
        await panelClick("#hand-over");
        await waitFor("handed over", () => evalIn(PANEL, `!document.querySelector("#take-back").classList.contains("hidden")`));
        const owned = await h.extensionEval(`(async () => { const [tab] = await chrome.tabs.query({ url: "*://*/*mine=1*" }); return globalThis.unieai.sessions.listSessions().some((s) => s.tabIds.includes(tab.id)); })()`);
        assert.equal(owned, true, "the tab belongs to a session");
        await panelClick("#take-back");
        await waitFor("taken back", () => evalIn(PANEL, `document.querySelector("#take-back").classList.contains("hidden")`));
        const released = await h.extensionEval(`(async () => { const [tab] = await chrome.tabs.query({ url: "*://*/*mine=1*" }); return globalThis.unieai.sessions.listSessions().some((s) => s.tabIds.includes(tab.id)); })()`);
        assert.equal(released, false, "the tab is the user's again");
      });
      await h.devtools.send("Target.closeTarget", { targetId });
    } finally {
      await other.close();
    }
  });

  test("side panel: a request whose window was closed is answered there, with a real click only", async () => {
    const other = await h.startMcp();
    const call = other.call("navigate", { url: site("frompanel") });
    try {
      const { request, urlPart } = await permitFor(origin("frompanel"));
      await h.devtools.send("Target.closeTarget", { targetId: (await targetBy(urlPart)).targetId });
      assert.equal((await pending()).length, 1, "closing the window does not answer");
      await withPanel(async () => {
        await waitFor("the waiting count", () => evalIn(PANEL, `document.querySelector("#pending-count").textContent === "1"`));
        await openSessionsView();
        const button = `[data-card="permit:${request.id}"] [data-choice="session"]`;
        await waitFor("the request in the panel, armed", () => evalIn(PANEL, `Boolean(document.querySelector('${button}')?.closest(".card.armed"))`));
        assert.match(await evalIn(PANEL, `document.querySelector('[data-card="permit:${request.id}"]').textContent`), /frompanel\.test/);
        await evalIn(PANEL, `document.querySelector('${button}').click(), true`);
        await sleep(300);
        assert.equal((await pending()).length, 1, "a script's click does not answer");
        await panelClick(button);
        const result = await call;
        assert.equal(result.isError, false, result.text);
        await waitFor("the outcome in place", () => evalIn(PANEL, `Boolean(document.querySelector('[data-card="permit:${request.id}"].settled'))`));
      });
    } finally {
      await other.close();
    }
  });

  test("side panel: while it is open a new site is asked there, not in a window; closed, the window opens", async () => {
    const other = await h.startMcp();
    let call;
    try {
      await withPanel(async () => {
        call = other.call("navigate", { url: site("panelasks") });
        await waitFor("the request", async () => (await pending()).length === 1);
        await sleep(600);
        assert.deepEqual(await permitTargets(), [], "no window while the panel is open");
        await waitFor("the waiting count", () => evalIn(PANEL, `document.querySelector("#pending-count").textContent === "1"`));
      });
      // The panel closed with the question unanswered: the window shows it now.
      const { urlPart } = await permitFor(origin("panelasks"));
      await clickChoice(urlPart, "deny");
      const result = await call;
      assert.equal(result.code, "origin_denied", result.text);
    } finally {
      await other.close();
    }
  });

  test("side panel: a refresh with new state keeps focus on a waiting request's button", async () => {
    const first = await h.startMcp();
    const second = await h.startMcp();
    const calls = [first.call("navigate", { url: site("focusone") })];
    try {
      const { request, urlPart } = await permitFor(origin("focusone"));
      await h.devtools.send("Target.closeTarget", { targetId: (await targetBy(urlPart)).targetId });
      await withPanel(async () => {
        await openSessionsView();
        const button = `[data-card="permit:${request.id}"] [data-choice="always"]`;
        await waitFor("the request in the panel", () => evalIn(PANEL, `Boolean(document.querySelector('${button}'))`));
        await evalIn(PANEL, `document.querySelector('${button}').focus(), true`);
        // New state: a second request arrives and the list is drawn again.
        calls.push(second.call("navigate", { url: site("focustwo") }));
        await waitFor("the second request in the panel", () => evalIn(PANEL, `document.querySelectorAll("#sessions .cards > .card").length === 2`), { timeoutMs: 15_000 });
        await sleep(1500);
        assert.equal(await evalIn(PANEL, `document.activeElement?.matches('${button}') === true`), true, "focus stayed on the same button");
        assert.equal(await evalIn(PANEL, `document.querySelector("#pending-count").textContent`), "2");
        assert.equal(await evalIn(PANEL, `getComputedStyle(document.querySelector('[data-card="permit:${request.id}"] .key-hint')).display !== "none"`), true, "the keyboard hint shows");
      });
    } finally {
      await first.close();
      await second.close();
      await Promise.allSettled(calls);
      await waitFor("nothing pending", async () => (await pending()).length === 0 && (await permitTargets()).length === 0, { timeoutMs: 20_000 });
    }
  });

  test("permit window: an answer that cannot be sent shows the error and keeps the question", async () => {
    const other = await h.startMcp();
    const call = other.call("navigate", { url: site("failsend") });
    try {
      const { urlPart } = await permitFor(origin("failsend"));
      await evalIn(
        urlPart,
        `(() => {
          const real = chrome.runtime.sendMessage.bind(chrome.runtime);
          chrome.runtime.sendMessage = (message) => (message?.type === "permit.answer" && !globalThis.letThrough ? Promise.resolve({ ok: false, message: "test failure" }) : real(message));
          return true;
        })()`,
      );
      await clickChoice(urlPart, "session");
      await waitFor("the error", () => evalIn(urlPart, `!document.querySelector("#error").classList.contains("hidden")`));
      assert.equal(await evalIn(urlPart, `document.querySelector("#answered").classList.contains("hidden")`), true, "it does not claim the answer went through");
      assert.equal((await pending()).length, 1, "still waiting");
      await evalIn(urlPart, "globalThis.letThrough = true");
      await clickChoice(urlPart, "session");
      const result = await call;
      assert.equal(result.isError, false, result.text);
    } finally {
      await other.close();
    }
  });

  test("options: the block list saves by itself and a storage change does not overwrite what is being typed", async () => {
    const page = await openExtensionPage("options.html");
    try {
      assert.equal(await evalIn("options.html", `Boolean(document.querySelector("#save-blocked"))`), false, "no Save button");
      const target = await targetBy("options.html");
      await withTarget(target, async (send) => {
        await send("Runtime.evaluate", { expression: `document.querySelector("#blocked").focus()` });
        await send("Input.insertText", { text: "first.test" });
      });
      await waitFor("the autosave", () => h.extensionEval(`chrome.storage.local.get("blockedHosts").then((s) => s.blockedHosts === "first.test")`));
      assert.equal(await evalIn("options.html", `!document.querySelector("#saved").classList.contains("hidden")`), true, "the Saved note shows");

      // Typing on; meanwhile something else writes the setting.
      await withTarget(target, (send) => send("Input.insertText", { text: "\nsecond.test" }));
      await h.extensionEval(`chrome.storage.local.set({ blockedHosts: "elsewhere.test" }).then(() => true)`);
      await sleep(200);
      assert.equal(await evalIn("options.html", `document.querySelector("#blocked").value`), "first.test\nsecond.test", "the text being edited stays");
      await waitFor("the edit saved over it", () => h.extensionEval(`chrome.storage.local.get("blockedHosts").then((s) => s.blockedHosts === "first.test\\nsecond.test")`));

      // Out of the field, a change from elsewhere shows.
      await evalIn("options.html", `document.querySelector("#blocked").blur(), true`);
      await h.extensionEval(`chrome.storage.local.set({ blockedHosts: "later.test" }).then(() => true)`);
      await waitFor("the stored value shown", () => evalIn("options.html", `document.querySelector("#blocked").value === "later.test"`));
    } finally {
      await h.extensionEval(`chrome.storage.local.remove("blockedHosts").then(() => true)`);
      await h.devtools.send("Target.closeTarget", { targetId: page });
    }
  });

  test("options: the block list, the allow-every-site switch and stored sites apply to the next navigation", async () => {
    const page = await openExtensionPage("options.html");
    const other = await h.startMcp();
    try {
      // Block list.
      const target = await targetBy("options.html");
      await withTarget(target, async (send) => {
        await send("Runtime.evaluate", { expression: `document.querySelector("#blocked").focus()` });
        await send("Input.insertText", { text: "optblocked.test" });
      });
      await waitFor("saved by itself", () => h.extensionEval(`chrome.storage.local.get("blockedHosts").then((s) => s.blockedHosts === "optblocked.test")`));
      const blocked = await other.call("navigate", { url: site("optblocked") });
      assert.equal(blocked.code, "blocked_url", blocked.text);

      // The switch.
      await h.clickInPage("options.html", "#allow-all");
      await waitFor("the switch", () => h.extensionEval(`chrome.storage.local.get("allowAllSites").then((s) => s.allowAllSites === true)`));
      const anywhere = await other.call("navigate", { url: site("anywhere") });
      assert.equal(anywhere.isError, false, anywhere.text);
      await noPermitWindowFor(200);
      await h.clickInPage("options.html", "#allow-all");
      await waitFor("the switch off", () => h.extensionEval(`chrome.storage.local.get("allowAllSites").then((s) => s.allowAllSites === false)`));

      // A stored site, removed from the list.
      await h.extensionEval(`chrome.storage.local.set({ allowedSites: [${JSON.stringify(origin("stored"))}] }).then(() => true)`);
      await waitFor("the stored site listed", () => evalIn("options.html", `Boolean(document.querySelector('[data-origin="${origin("stored")}"]'))`));
      assert.equal((await other.call("navigate", { url: site("stored") })).isError, false);
      await h.clickInPage("options.html", `[data-origin="${origin("stored")}"]`);
      await waitFor("removed", () => h.extensionEval(`chrome.storage.local.get("allowedSites").then((s) => s.allowedSites.length === 0)`));
      await h.extensionEval("globalThis.unieai.permissions.setWaitMs(1000)");
      const fresh = await h.startMcp();
      try {
        assert.equal((await fresh.call("navigate", { url: site("stored") })).code, "permission_pending");
      } finally {
        await fresh.close();
      }
    } finally {
      await h.extensionEval("globalThis.unieai.permissions.setWaitMs(0)");
      await h.extensionEval(`chrome.storage.local.remove(["blockedHosts", "allowAllSites", "allowedSites"]).then(() => true)`);
      await other.close();
      await h.devtools.send("Target.closeTarget", { targetId: page });
    }
  });
});
