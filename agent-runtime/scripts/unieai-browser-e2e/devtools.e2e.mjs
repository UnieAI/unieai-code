// Copyright (c) 2026 UnieAI. All rights reserved.
// Developer tools through the real chain: the `issues` every action reports, console and network
// stores, request detail, evaluate, inspect and set_viewport.
//
//   node --test --test-concurrency=1 agent-runtime/scripts/unieai-browser-e2e/devtools.e2e.mjs
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { FIXTURES, findChrome, startHarness } from "./harness.mjs";

const chrome = findChrome();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const issuesOf = (text) => {
  const at = text.indexOf("\nIssues:\n");
  if (at < 0) return [];
  return text
    .slice(at + "\nIssues:\n".length)
    .split("\n")
    .filter((line) => line.startsWith("- "))
    .map((line) => line.slice(2));
};

const BIG = "y".repeat(20_000);
const routes = {
  "/devtools-api/500": { status: 500, body: "server exploded" },
  "/devtools-api/drop": (req) => req.socket.destroy(),
  "/devtools-api/secret": (req, res) => {
    res.writeHead(200, { "content-type": "application/json", "set-cookie": "session=abc123secret; HttpOnly", "x-trace": "t-1" });
    res.end(JSON.stringify({ password: "hunter2", items: BIG }));
  },
};

describe("developer tools", { skip: chrome ? false : "no Chrome for Testing found" }, () => {
  let h;
  before(async () => {
    h = await startHarness({ chrome, routes });
  });
  after(async () => {
    if (!h) return;
    const leftovers = await h.close();
    assert.deepEqual(leftovers, [], "no Chrome or native host process outlives the tests");
  });

  test("the five developer tools are listed with flat schemas, about 3 KB together", async () => {
    const tools = await h.listTools();
    const mine = tools.filter((tool) => ["inspect", "set_viewport", "evaluate", "console_messages", "network_requests"].includes(tool.name));
    assert.equal(mine.length, 5);
    assert.ok(JSON.stringify(mine).length < 3300, `developer tools take ${JSON.stringify(mine).length} bytes of tools/list`);
    for (const tool of mine) {
      for (const [name, spec] of Object.entries(tool.inputSchema.properties)) assert.ok(spec.type && !spec.anyOf && !spec.oneOf, `${tool.name}.${name} is flat`);
    }
    assert.equal(mine.find((tool) => tool.name === "evaluate").annotations.destructiveHint, true);
    assert.equal(mine.find((tool) => tool.name === "inspect").annotations.readOnlyHint, true);
  });

  test("navigate reports console errors, exceptions and failed requests once, deduplicated", async () => {
    const result = await h.call("navigate", { url: h.url("/devtools-errors.html") });
    assert.equal(result.isError, false, result.text);
    const issues = issuesOf(result.text);
    const port = h.server.port;
    assert.ok(issues.length >= 5 && issues.length <= 8, result.text);
    assert.match(issues[0], new RegExp(`^Uncaught TypeError: thrown on purpose at http://127\\.0\\.0\\.1:${port}/devtools-errors\\.js:13:9$`));
    assert.ok(issues.some((line) => /^Uncaught \(in promise\) Error: rejected on purpose at .*devtools-errors\.js:11:\d+$/.test(line)), result.text);
    assert.ok(issues.some((line) => /^Console error: Widget failed: boom \(×2\) at .*devtools-errors\.js:4:11$/.test(line)), result.text);
    assert.ok(issues.some((line) => /^Request failed: GET \/devtools-api\/500 → 500 Internal Server Error \[n\d+\]$/.test(line)), result.text);
    assert.ok(issues.some((line) => /^Request failed: GET \/devtools-api\/drop → net::ERR_EMPTY_RESPONSE \[n\d+\]$/.test(line)), result.text);
    assert.equal(result.text.match(/Widget failed/g).length, 1, "the repeated error is one line");
    assert.doesNotMatch(result.text, /just a log line|favicon|Failed to load resource/, "logs, favicon and Chrome's own resource errors are left out");

    const again = await h.call("navigate", { url: h.url("/devtools-errors.html#again") });
    assert.equal(again.isError, false, again.text);
    assert.doesNotMatch(again.text, /Issues:/, "an action that causes no new problem reports none");

    const fine = await h.call("navigate", { url: h.url("/page.html") });
    assert.doesNotMatch(fine.text, /Issues:/, "a healthy page reports nothing at all");
  });

  test("script locations are shown as workspace files when the server runs in that workspace", async () => {
    const inFixtures = await h.startMcp({ cwd: FIXTURES });
    try {
      const result = await inFixtures.call("navigate", { url: h.url("/devtools-errors.html?mapped=1") });
      assert.equal(result.isError, false, result.text);
      assert.match(result.text, /^- Uncaught TypeError: thrown on purpose at devtools-errors\.js:13:9$/m);
      assert.match(result.text, /^- Console error: Widget failed: boom \(×2\) at devtools-errors\.js:4:11$/m);
      const log = await inFixtures.call("console_messages", { level: "error", pattern: "Widget" });
      assert.match(log.text, /error: Widget failed: boom \(devtools-errors\.js:4:11\)/);
    } finally {
      await inFixtures.close();
    }
    const elsewhere = await h.call("navigate", { url: h.url("/devtools-errors.html?mapped=0") });
    assert.match(elsewhere.text, /thrown on purpose at http:\/\/127\.0\.0\.1:\d+\/devtools-errors\.js:13:9/, "outside that workspace the URL stays");
  });

  test("a framework overlay, a broken image and a too-wide element become issues, once per document", async () => {
    const result = await h.call("navigate", { url: h.url("/devtools-overlay.html") });
    assert.equal(result.isError, false, result.text);
    const issues = issuesOf(result.text);
    assert.match(issues[0], /^Vite error overlay: \[plugin:vite:react-babel\] \/src\/App\.tsx: Unexpected token, expected "," \(12:5\) in \/src\/App\.tsx:12:5 \| > 12 \| <div className="app"$/);
    assert.ok(issues.some((line) => /^Request failed: GET \/devtools-missing\.png → 404 Not Found — img "Company logo" \[ref=e\d+\] \[n\d+\]$/.test(line)), result.text);
    const overflow = issues.find((line) => line.startsWith("Page scrolls sideways"));
    // The layout viewport: the window less a classic scrollbar (Windows), the whole window with overlay scrollbars (macOS).
    const viewport = await h.pageEval("devtools-overlay.html", "document.documentElement.clientWidth");
    assert.match(overflow ?? "", new RegExp(`^Page scrolls sideways: content is 1600px wide in a ${viewport}px viewport \\(${1600 - viewport}px too wide\\); widest element: .*div#hero\\.hero-banner.* \\[ref=e\\d+\\], 1600px wide`));
    assert.doesNotMatch(result.text, /2000px|scrolls inside/, "content that scrolls inside its own box is not page overflow");
    assert.ok(issues.join("\n").length <= 1200 && issues.length <= 8);

    const again = await h.call("navigate", { url: h.url("/devtools-overlay.html#again") });
    assert.doesNotMatch(again.text, /Issues:/, "a state already reported for this document is not repeated");
  });

  test("set_viewport emulates a size, reports overflow there, and resets", async () => {
    await h.call("navigate", { url: h.url("/devtools-overlay.html?viewport=1") });
    const windowWidth = await h.pageEval("viewport=1", "innerWidth");
    const scaled = await h.call("set_viewport", { width: 390, height: 844, mobile: true });
    assert.match(scaled.text, /^The screen is now 390x844, emulating a phone\. The page has no usable <meta name="viewport">, so it is laid out \d+px wide/, scaled.text);
    const phone = await h.call("set_viewport", { width: 390, height: 844 });
    assert.equal(phone.isError, false, phone.text);
    assert.match(phone.text, /^The page is now 390x844\./);
    const phoneViewport = await h.pageEval("viewport=1", "document.documentElement.clientWidth");
    assert.match(phone.text, new RegExp(`Page scrolls sideways: content is 1600px wide in a ${phoneViewport}px viewport \\(${1600 - phoneViewport}px too wide\\)`));
    assert.equal((await h.call("evaluate", { expression: "innerWidth" })).text.split("\n").pop(), "390");
    const reset = await h.call("set_viewport", { reset: true });
    assert.match(reset.text, new RegExp(`^Back to the real window: the page is ${windowWidth}x\\d+\\.`));
    assert.equal((await h.call("evaluate", { expression: "innerWidth" })).text.split("\n").pop(), String(windowWidth));
    const bad = await h.call("set_viewport", { width: 20, height: 844 });
    assert.equal(bad.code, "invalid_params");
  });

  test("a viewport override ends when the session lets go of the tab", async () => {
    const other = await h.startMcp();
    const opened = await other.call("navigate", { url: h.url("/page.html?viewport=released") });
    assert.equal(opened.isError, false, opened.text);
    const width = async () => {
      const target = await h.pageTarget("viewport=released");
      const { sessionId } = await h.devtools.send("Target.attachToTarget", { targetId: target.targetId, flatten: true });
      try {
        return (await h.devtools.send("Runtime.evaluate", { expression: "innerWidth", returnByValue: true }, sessionId)).result.value;
      } finally {
        await h.devtools.send("Target.detachFromTarget", { sessionId });
      }
    };
    const windowWidth = await width();
    await other.call("set_viewport", { width: 500, height: 700 });
    assert.equal(await width(), 500);
    await other.close();
    let now = 500;
    for (let attempt = 0; attempt < 30 && now === 500; attempt++) {
      await sleep(100);
      now = await width();
    }
    assert.equal(now, windowWidth);
  });

  test("console_messages: level, pattern, limit, clear and dropped", async () => {
    await h.call("console_messages", { clear: true });
    await h.call("navigate", { url: h.url("/devtools-errors.html?console=1") });
    const errors = await h.call("console_messages", { level: "error" });
    assert.equal(errors.isError, false, errors.text);
    assert.match(errors.text, /error: Widget failed: boom/);
    assert.match(errors.text, /uncaught: Uncaught TypeError: thrown on purpose \(http:\/\/127\.0\.0\.1:\d+\/devtools-errors\.js:13:9\)/);
    assert.doesNotMatch(errors.text, /just a log line/);
    const all = await h.call("console_messages", {});
    assert.match(all.text, /info: just a log line/);
    const filtered = await h.call("console_messages", { pattern: "rejected|explode" });
    assert.match(filtered.text, /^1 console message:/);
    const limited = await h.call("console_messages", { limit: 2 });
    assert.match(limited.text, /^Newest 2 of \d+ console messages:/);
    const cleared = await h.call("console_messages", { clear: true, level: "error" });
    assert.match(cleared.text, /The list was cleared\./);
    assert.match((await h.call("console_messages", {})).text, /^No console messages\./);

    await h.call("navigate", { url: h.url("/devtools-flood.html?logs=600") });
    const flood = await h.call("console_messages", { pattern: "flood line", limit: 1 });
    assert.match(flood.text, /^Newest 1 of 500 console messages: (\d+) older messages were dropped/);
    assert.ok(Number(flood.text.match(/(\d+) older messages were dropped/)[1]) >= 100);
    assert.match(flood.text, /info: flood line 599/);
    await h.call("console_messages", { clear: true });
  });

  test("network_requests: pattern, only_failed, limit, clear and dropped", async () => {
    await h.call("network_requests", { clear: true });
    await h.call("navigate", { url: h.url("/devtools-errors.html?network=1") });
    const failed = await h.call("network_requests", { only_failed: true });
    assert.equal(failed.isError, false, failed.text);
    assert.match(failed.text, /\[n\d+\] GET http:\/\/127\.0\.0\.1:\d+\/devtools-api\/500 → 500 \(fetch, \d+ ms, \d+ B\)/);
    assert.match(failed.text, /\[n\d+\] GET http:\/\/127\.0\.0\.1:\d+\/devtools-api\/drop → net::ERR_EMPTY_RESPONSE \(fetch/);
    assert.doesNotMatch(failed.text, /devtools-errors\.js/);
    const all = await h.call("network_requests", { pattern: "devtools-errors" });
    assert.match(all.text, /GET http:\/\/127\.0\.0\.1:\d+\/devtools-errors\.html\?network=1 → 200 \(document/);
    assert.match(all.text, /devtools-errors\.js → 200 \(script/);
    const limited = await h.call("network_requests", { limit: 1 });
    assert.match(limited.text, /^Newest 1 of \d+ requests:/);
    await h.call("network_requests", { clear: true });
    assert.match((await h.call("network_requests", {})).text, /^No requests\./);

    await h.call("navigate", { url: h.url("/devtools-flood.html?fetches=600") });
    for (let attempt = 0; attempt < 100; attempt++) {
      if ((await h.call("evaluate", { expression: "window.fetched" })).text.endsWith("600")) break;
      await sleep(100);
    }
    const flood = await h.call("network_requests", { pattern: "api/echo", limit: 2 });
    assert.match(flood.text, /^Newest 2 of \d+ requests: (\d+) older requests were dropped/);
    assert.ok(Number(flood.text.match(/(\d+) older requests were dropped/)[1]) >= 100);
    assert.match(flood.text, /\/api\/echo\?i=599 → 200/);
    await h.call("network_requests", { clear: true });
  });

  test("request detail: headers redacted, body cut", async () => {
    await h.call("navigate", { url: h.url("/page.html?detail=1") });
    const fetched = await h.call("evaluate", { expression: "fetch('/devtools-api/secret', { headers: { Authorization: 'Bearer topsecret', 'X-Client': 'e2e' } }).then(async (r) => (await r.text(), r.status))" });
    assert.equal(fetched.text.split("\n").pop(), "200");
    const list = await h.call("network_requests", { pattern: "secret" });
    const id = list.text.match(/\[(n\d+)\] GET/)[1];
    const detail = await h.call("network_requests", { request_id: id });
    assert.equal(detail.isError, false, detail.text);
    assert.match(detail.text, new RegExp(`^\\[${id}\\] GET http://127\\.0\\.0\\.1:\\d+/devtools-api/secret → 200`));
    assert.match(detail.text, /^Request headers:$/m);
    assert.match(detail.text, /^ {2}Authorization: \[redacted\]$/im);
    assert.match(detail.text, /^ {2}X-Client: e2e$/im);
    assert.match(detail.text, /^ {2}x-trace: t-1$/m);
    assert.doesNotMatch(detail.text, /topsecret|abc123secret|hunter2/, "secrets never reach the model");
    assert.match(detail.text, /Response body \(first 8000 of \d+ characters\):/);
    assert.match(detail.text, /"password":"\[redacted\]"/);
    const missing = await h.call("network_requests", { request_id: "n999999" });
    assert.equal(missing.code, "not_found");
  });

  test("evaluate: values, promises, exceptions, timeouts and large values", async () => {
    await h.call("navigate", { url: h.url("/page.html?evaluate=1") });
    const last = (result) => result.text.split("\n").slice(1).join("\n");
    assert.equal(last(await h.call("evaluate", { expression: "1 + 1" })), "2");
    assert.equal(last(await h.call("evaluate", { expression: "document.title" })), '"Fixture page"');
    assert.equal(last(await h.call("evaluate", { expression: "undefined" })), "undefined");
    const promised = await h.call("evaluate", { expression: "new Promise((resolve) => setTimeout(() => resolve({ ok: true, list: [1, 2] }), 50))" });
    assert.deepEqual(JSON.parse(last(promised)), { ok: true, list: [1, 2] });
    const node = await h.call("evaluate", { expression: "({ heading: document.querySelector('h1'), self: null })" });
    assert.match(node.text, /"heading": "\[h1\]"/);
    const thrown = await h.call("evaluate", { expression: "(() => { throw new Error('bad input'); })()" });
    assert.equal(thrown.isError, true);
    assert.match(thrown.text, /^The expression threw:\nError: bad input/);
    const rejected = await h.call("evaluate", { expression: "Promise.reject(new TypeError('nope'))" });
    assert.equal(rejected.isError, true);
    assert.match(rejected.text, /TypeError: nope/);
    const started = Date.now();
    const slow = await h.call("evaluate", { expression: "new Promise(() => {})", timeout_ms: 500 });
    assert.equal(slow.code, "timeout", slow.text);
    assert.ok(Date.now() - started < 5000);
    const loop = await h.call("evaluate", { expression: "while (true) {}", timeout_ms: 300 });
    assert.equal(loop.code, "timeout", loop.text);
    assert.equal(last(await h.call("evaluate", { expression: "'still' + ' alive'" })), '"still alive"', "the page works after a stopped loop");
    const big = await h.call("evaluate", { expression: "'x'.repeat(20000)" });
    assert.match(big.text, /\(cut at 10000 characters; return a smaller value\)$/);
    assert.ok(big.text.length < 10_300);
  });

  test("inspect a flex child: computed layout and the rule from the linked stylesheet with file:line", async () => {
    await h.call("navigate", { url: h.url("/devtools-inspect.html?first=1") });
    const result = await h.call("inspect", { ref: await refOf("#first", "first=1") });
    assert.equal(result.isError, false, result.text);
    const port = h.server.port;
    assert.match(result.text, /^span "First item" \(span#first\.item\) \[ref=e\d+\]|^.*#first\.item.*\[ref=e\d+\]/m);
    assert.match(result.text, /^Attributes: class="item" id="first"$/m);
    const byText = await h.call("inspect", { text: "First item" });
    assert.equal(byText.isError, false, byText.text);
    assert.match(byText.text, /#first\.item/, "plain text with no role of its own can be named by its words");
    assert.match(result.text, new RegExp(`^Box: \\d+×\\d+ at x \\d+, y \\d+ in a ${await h.pageEval("first=1", "innerWidth")}×\\d+ viewport$`, "m"));
    assert.match(result.text, /^Flex item: flex 1 1 0(px|%)/m);
    assert.match(result.text, /^Spacing: padding 4px 8px$/m);
    assert.match(result.text, new RegExp(`^- flex: 1 1 0 ← \\.toolbar \\.item in http://127\\.0\\.0\\.1:${port}/devtools-inspect\\.css:9$`, "m"));
    assert.match(result.text, new RegExp(`^- padding: 4px 8px ← \\.toolbar \\.item in http://127\\.0\\.0\\.1:${port}/devtools-inspect\\.css:10$`, "m"));
    assert.match(result.text, /^- color: rgb\(200, 0, 0\) ← \.toolbar \.item in .*devtools-inspect\.css:11$/m);
    assert.ok(result.text.length < 1500, `inspect output is ${result.text.length} characters`);

    const toolbar = await h.call("inspect", { ref: await refOf("div.toolbar", "first=1") });
    assert.match(toolbar.text, /^Flex container: row nowrap, .*align-items center, gap 8px/m);
    assert.match(toolbar.text, /^- display: flex ← \.toolbar in .*devtools-inspect\.css:3$/m);

    const inFixtures = await h.startMcp({ cwd: FIXTURES });
    try {
      await inFixtures.call("navigate", { url: h.url("/devtools-inspect.html?mapped=1") });
      const mapped = await inFixtures.call("inspect", { ref: await refOf("#first", "inspect.html?mapped=1") });
      assert.match(mapped.text, /^- flex: 1 1 0 ← \.toolbar \.item in devtools-inspect\.css:9$/m);
    } finally {
      await inFixtures.close();
    }
  });

  /** The ref of the first element matching `selector` on the current fixture page. */
  async function refOf(selector, urlPart) {
    return h.pageWorldEval(urlPart, `__unieai.refFor(document.querySelector(${JSON.stringify(selector)}))`);
  }

  test("inspect: inline styles, clipped and covered elements", async () => {
    await h.call("navigate", { url: h.url("/devtools-inspect.html?second=1") });
    const inline = await h.call("inspect", { ref: await refOf("#inline", "second=1") });
    assert.match(inline.text, /^- color: rgb\(0, 128, 0\) ← inline style attribute$/m);
    assert.match(inline.text, /^- margin-top: 20px ← inline style attribute$/m);
    assert.match(inline.text, /^Visibility: in the viewport, not covered or clipped$/m);

    const clipped = await h.call("inspect", { ref: await refOf("#clipped", "second=1") });
    assert.match(clipped.text, /^Visibility: .*clipped by .*div\.clipper.* \[ref=e\d+\] \(overflow: hidden\): 50×\d+ of 300×\d+ visible/m);
    assert.match(clipped.text, /^- overflow: hidden|^Size: width 300px/m);

    const covered = await h.call("inspect", { text: "Hidden button", role: "button" });
    assert.match(covered.text, /^Visibility: covered at its centre by .*div#cover\.cover.* \[ref=e\d+\]/m);
    assert.match(covered.text, /^Layout: display block, position absolute, top 0px, right \d+px, bottom \d+px, left 0px/m);

    const gone = await h.call("inspect", { ref: "e999999" });
    assert.equal(gone.code, "stale_ref");
    const nothing = await h.call("inspect", { text: "No such element anywhere" });
    assert.equal(nothing.code, "not_found");
  });

  test("inspect names the component and its source file (React, Vue)", async () => {
    await h.call("navigate", { url: h.url("/devtools-react.html") });
    const result = await h.call("inspect", { text: "Save", role: "button" });
    assert.equal(result.isError, false, result.text);
    assert.match(result.text, /^Component: SaveButton \(React\), element written at src\/components\/SaveButton\.tsx:12:5$/m);
    const inner = await h.call("inspect", { ref: await refOf("#card p", "devtools-react.html") });
    assert.match(inner.text, /^Component: UserCard \(Vue\), source src\/components\/UserCard\.vue$/m, "found on the nearest ancestor that carries it");
    const plain = await h.call("inspect", { ref: await refOf("h1", "devtools-react.html") });
    assert.doesNotMatch(plain.text, /^Component:/m);
  });
});
