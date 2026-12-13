// Copyright (c) 2026 UnieAI. All rights reserved.
// The chain from MCP over stdio to the page in Chrome for Testing: tabs, navigation, dialogs,
// sessions, cancellation, and an MCP server with no browser at all.
//
//   node --test --test-concurrency=1 agent-runtime/scripts/unieai-browser-e2e/spine.e2e.mjs
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { e2eSkip, findChrome, startHarness, startMcp } from "./harness.mjs";

const chrome = findChrome();
const skip = e2eSkip();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const tabIdIn = (text) => Number(text.match(/tab (\d+)/)?.[1]);

describe("browser bridge spine", { skip }, () => {
  let h;
  before(async () => {
    h = await startHarness({ chrome });
  });
  after(async () => {
    if (!h) return;
    const leftovers = await h.close();
    assert.deepEqual(leftovers, [], "no Chrome or native host process outlives the tests");
  });

  test("tools/list starts with the tab tools", async () => {
    const tools = await h.listTools();
    assert.deepEqual(tools.map((tool) => tool.name).slice(0, 3), ["tabs", "navigate", "handle_dialog"]);
  });

  test("navigate opens a tab and reports title, URL and status 200", async () => {
    const result = await h.call("navigate", { url: h.url("/page.html") });
    assert.equal(result.isError, false, result.text);
    assert.match(result.text, /^Opened tab \d+ for it; it is now the current tab\./);
    assert.match(result.text, /\(HTTP 200\)/);
    assert.match(result.text, /^Page: Fixture page$/m);
    assert.match(result.text, new RegExp(`^URL: ${h.url("/page.html").replace(/[.?]/g, "\\$&")}$`, "m"));
    const tabId = tabIdIn(result.text);
    const list = await h.call("tabs", { action: "list" });
    assert.match(list.text, new RegExp(`\\[${tabId}\\] \\(current\\) Fixture page`));
    const target = await h.pageTarget("/page.html");
    assert.equal(target?.attached, true, "the debugger is attached to the tab");
    const groups = await h.extensionEval("chrome.tabGroups.query({}).then((groups) => groups.map((group) => group.title))");
    assert.deepEqual(groups, ["UnieAI"], "the tab sits in a group; one session alone needs no name on it");
  });

  test("a 404 page reports its status", async () => {
    const result = await h.call("navigate", { url: h.url("/status/404") });
    assert.equal(result.isError, false, result.text);
    assert.match(result.text, /\(HTTP 404\)/);
    assert.match(result.text, /Page: Status 404/);
  });

  test("tabs: list, new, select, close", async () => {
    const first = Number((await h.call("tabs", { action: "list" })).text.match(/\[(\d+)\] \(current\)/)[1]);
    const opened = await h.call("tabs", { action: "new", url: h.url("/second.html") });
    assert.equal(opened.isError, false, opened.text);
    const second = tabIdIn(opened.text);
    assert.notEqual(second, first);
    assert.match(opened.text, /Loaded .*second\.html \(HTTP 200\)/);
    assert.match(opened.text, /Page: Second page/);

    let list = await h.call("tabs", { action: "list" });
    assert.match(list.text, new RegExp(`tab ${second} is current`));
    assert.match(list.text, new RegExp(`\\[${first}\\] `));

    const selected = await h.call("tabs", { action: "select", tab_id: first });
    assert.match(selected.text, new RegExp(`Tab ${first} is now the current tab`));
    const blank = await h.call("tabs", { action: "new" });
    const third = tabIdIn(blank.text);
    assert.match(blank.text, /URL: about:blank/);

    const closed = await h.call("tabs", { action: "close", tab_id: second });
    assert.match(closed.text, new RegExp(`Closed tab ${second}\\.`));
    await h.call("tabs", { action: "close", tab_id: third });
    list = await h.call("tabs", { action: "list" });
    assert.doesNotMatch(list.text, new RegExp(`\\[(${second}|${third})\\]`));
    assert.match(list.text, new RegExp(`\\[${first}\\] \\(current\\)`));
    const gone = await h.call("tabs", { action: "select", tab_id: second });
    assert.equal(gone.code, "tab_not_found");
  });

  test("back, forward and reload", async () => {
    await h.call("navigate", { url: h.url("/page.html") });
    await h.call("navigate", { url: h.url("/second.html") });
    const back = await h.call("navigate", { action: "back" });
    assert.equal(back.isError, false, back.text);
    assert.match(back.text, /^Went back/);
    assert.match(back.text, /URL: .*\/page\.html$/m);
    const forward = await h.call("navigate", { action: "forward" });
    assert.match(forward.text, /^Went forward/);
    assert.match(forward.text, /URL: .*\/second\.html$/m);
    const reload = await h.call("navigate", { action: "reload" });
    assert.match(reload.text, /^Reloaded the page \(HTTP 200\)/);
    assert.match(reload.text, /Page: Second page/);
    const noFuture = await h.call("navigate", { action: "forward" });
    assert.equal(noFuture.code, "not_found");
  });

  test("a URL without a scheme gets http:// for loopback addresses", async () => {
    const port = h.server.port;
    const loopback = await h.call("navigate", { url: `127.0.0.1:${port}/page.html` });
    assert.equal(loopback.isError, false, loopback.text);
    assert.match(loopback.text, new RegExp(`^URL: http://127\\.0\\.0\\.1:${port}/page\\.html$`, "m"));
    const localhost = await h.call("navigate", { url: `localhost:${port}/second.html` });
    assert.equal(localhost.isError, false, localhost.text);
    assert.match(localhost.text, new RegExp(`^URL: http://localhost:${port}/second\\.html$`, "m"));
  });

  test("refused schemes and the sites set not to be read answer blocked_url", async () => {
    const before = (await h.call("tabs", { action: "list" })).text;
    for (const url of ["chrome://settings", "file:///etc/hosts", "javascript:alert(1)", "data:text/html,hi", `view-source:${h.url("/page.html")}`, "chrome-extension://pihcajjedfmkcahgjkkfjhjblhifehjj/manifest.json", "https://chromewebstore.google.com/"]) {
      const result = await h.call("navigate", { url });
      assert.equal(result.code, "blocked_url", `${url}: ${result.text}`);
    }
    const blockedNew = await h.call("tabs", { action: "new", url: "file:///etc/hosts" });
    assert.equal(blockedNew.code, "blocked_url");
    assert.equal((await h.call("tabs", { action: "list" })).text, before, "a refused URL opens no tab");

    const port = h.server.port;
    await h.call("navigate", { url: `http://localhost:${port}/page.html` });
    // The sites set not to be read live in the extension's settings (`rabi.settings`, `excludedSites`).
    const saved = await h.extensionEval(`chrome.storage.local.get("rabi.settings").then((s) => s["rabi.settings"] ?? null)`);
    await h.extensionEval(`chrome.storage.local.set({ "rabi.settings": { ...${JSON.stringify(saved ?? {})}, excludedSites: ["localhost"] } }).then(() => true)`);
    try {
      const blocked = await h.call("navigate", { url: `http://localhost:${port}/second.html` });
      assert.equal(blocked.code, "blocked_url");
      assert.match(blocked.text, /not to be read/);
      const reload = await h.call("navigate", { action: "reload" });
      assert.equal(reload.code, "blocked_url", "a tab already on a blocked host is not acted on");
      const away = await h.call("navigate", { url: h.url("/page.html") });
      assert.equal(away.isError, false, "leaving the blocked page is allowed");
    } finally {
      await h.extensionEval(saved ? `chrome.storage.local.set({ "rabi.settings": ${JSON.stringify(saved)} }).then(() => true)` : `chrome.storage.local.remove("rabi.settings").then(() => true)`);
    }
  });

  test("a page that alerts while loading does not hang, and the alert is reported", async () => {
    const started = Date.now();
    const result = await h.call("navigate", { url: h.url("/alert.html") });
    assert.equal(result.isError, false, result.text);
    assert.ok(Date.now() - started < 5000);
    assert.match(result.text, /The page showed an alert, dismissed: "Hello from the page"/);
    assert.match(result.text, /Page: Alert page/);
  });

  test("a confirm is held: other calls answer dialog_open until handle_dialog answers it", async () => {
    const shown = await h.call("navigate", { url: h.url("/confirm.html") });
    assert.equal(shown.isError, false, shown.text);
    assert.match(shown.text, /A confirm dialog is waiting: "Proceed with the test\?"/);
    const blocked = await h.call("navigate", { url: h.url("/page.html") });
    assert.equal(blocked.code, "dialog_open");
    assert.match(blocked.text, /Proceed with the test\?/);
    assert.equal((await h.call("tabs", { action: "list" })).isError, false, "listing tabs still works");
    const answered = await h.call("handle_dialog", { accept: true });
    assert.equal(answered.isError, false, answered.text);
    assert.match(answered.text, /^Accepted the confirm dialog "Proceed with the test\?"\./);
    assert.match(answered.text, /Page: Confirmed/);
    const none = await h.call("handle_dialog", { accept: true });
    assert.equal(none.code, "not_found");

    const prompt = await h.call("navigate", { url: h.url("/prompt.html") });
    assert.match(prompt.text, /A prompt dialog is waiting: "Your name\?" \(default answer: "Ada"\)/);
    const typed = await h.call("handle_dialog", { accept: true, prompt_text: "Grace" });
    assert.match(typed.text, /Page: Answer: Grace/);
  });

  test("tabs a session tab opens (target=_blank, window.open) are adopted and reported", async () => {
    const links = await h.call("navigate", { url: h.url("/links.html") });
    assert.equal(links.isError, false, links.text);
    // Clicking is not a tool yet; the harness clicks through its own DevTools session.
    await h.clickInPage("/links.html", "#blank");
    await h.clickInPage("/links.html", "#popup");
    await sleep(500);
    const next = await h.call("navigate", { action: "reload" });
    assert.equal(next.isError, false, next.text);
    assert.match(next.text, /New tab opened: \[\d+\] .*second\.html\?from=blank/);
    assert.match(next.text, /New tab opened: \[\d+\] .*page\.html\?from=window-open/);
    const list = await h.call("tabs", { action: "list" });
    assert.match(list.text, /second\.html\?from=blank/);
    assert.match(list.text, /page\.html\?from=window-open/);
    const again = await h.call("navigate", { action: "reload" });
    assert.doesNotMatch(again.text, /New tab opened/, "each new tab is reported once");
    const adopted = Number(list.text.match(/\[(\d+)\][^\n]*second\.html\?from=blank/)[1]);
    const selected = await h.call("tabs", { action: "select", tab_id: adopted });
    assert.equal(selected.isError, false, selected.text);
    const reloaded = await h.call("navigate", { action: "reload", tab_id: adopted });
    assert.match(reloaded.text, /Page: Second page/);
  });

  test("page runtime: one ref per element for the document's life, stale_ref when gone or after a navigation", async () => {
    await h.call("navigate", { url: h.url("/page.html?refs=1") });
    const first = await h.pageWorldEval(
      "refs=1",
      `(() => {
        const h1 = document.querySelector("h1"), link = document.querySelector("a");
        const a = __unieai.refFor(h1), again = __unieai.refFor(h1), b = __unieai.refFor(link);
        return { a, again, b, resolves: __unieai.elementFor(a) === h1, pageSees: typeof window.__unieai };
      })()`,
    );
    assert.match(first.a, /^e\d+$/);
    assert.equal(first.again, first.a, "the same element keeps its ref");
    assert.notEqual(first.b, first.a);
    assert.equal(first.resolves, true);
    assert.equal(first.pageSees, "object", "inside its own world the runtime is visible");
    const removed = await h.pageWorldEval(
      "refs=1",
      `(() => { __unieai.elementFor(${JSON.stringify(first.b)}).remove(); try { __unieai.elementFor(${JSON.stringify(first.b)}); return "found"; } catch (error) { return error.code; } })()`,
    );
    assert.equal(removed, "stale_ref");

    // A same-document navigation calls into the same document, which tells the extension how far its refs went.
    await h.call("navigate", { url: h.url("/page.html?refs=1#again") });
    await h.call("navigate", { url: h.url("/second.html?refs=2") });
    const second = await h.pageWorldEval(
      "refs=2",
      `(() => {
        const check = (ref) => { try { __unieai.elementFor(ref); return "found"; } catch (error) { return error.code; } };
        return { old: [check(${JSON.stringify(first.a)}), check(${JSON.stringify(first.b)})], fresh: __unieai.refFor(document.querySelector("h1")) };
      })()`,
    );
    assert.deepEqual(second.old, ["stale_ref", "stale_ref"]);
    assert.ok(Number(second.fresh.slice(1)) > Number(first.b.slice(1)), `ref numbers continue across documents (${second.fresh} after ${first.b})`);
  });

  test("the page cannot see the extension's runtime", async () => {
    const target = await h.pageTarget("refs=2");
    const { sessionId } = await h.devtools.send("Target.attachToTarget", { targetId: target.targetId, flatten: true });
    try {
      const { result } = await h.devtools.send("Runtime.evaluate", { expression: "typeof window.__unieai", returnByValue: true }, sessionId);
      assert.equal(result.value, "undefined");
    } finally {
      await h.devtools.send("Target.detachFromTarget", { sessionId });
    }
  });

  test("two MCP servers get separate sessions and cannot touch each other's tabs", async () => {
    const mine = await h.call("tabs", { action: "list" });
    const myTab = Number(mine.text.match(/\[(\d+)\]/)[1]);
    const other = await h.startMcp();
    try {
      assert.match((await other.call("tabs", { action: "list" })).text, /^No tabs in this session yet/);
      assert.equal((await other.call("tabs", { action: "select", tab_id: myTab })).code, "tab_not_found");
      assert.equal((await other.call("navigate", { url: h.url("/second.html"), tab_id: myTab })).code, "tab_not_found");
      assert.equal((await other.call("tabs", { action: "close", tab_id: myTab })).code, "tab_not_found");
      const theirs = await other.call("navigate", { url: h.url("/page.html?session=other") });
      assert.equal(theirs.isError, false, theirs.text);
      const theirTab = tabIdIn(theirs.text);
      assert.doesNotMatch((await h.call("tabs", { action: "list" })).text, new RegExp(`\\[${theirTab}\\]`));
      assert.equal((await h.call("tabs", { action: "select", tab_id: theirTab })).code, "tab_not_found");
    } finally {
      await other.close();
    }
  });

  test("killing an MCP server closes its session and detaches the debugger; the tab stays", async () => {
    const other = await h.startMcp();
    const opened = await other.call("navigate", { url: h.url("/page.html?session=killed") });
    assert.equal(opened.isError, false, opened.text);
    assert.equal((await h.pageTarget("session=killed"))?.attached, true);
    await other.kill("SIGKILL");
    let target = null;
    for (let attempt = 0; attempt < 50; attempt++) {
      target = await h.pageTarget("session=killed");
      if (target && !target.attached) break;
      await sleep(100);
    }
    assert.ok(target, "the tab is still open");
    assert.equal(target.attached, false, "the debugger was detached");
  });

  test("a cancelled call stops in the browser and the next call runs at once", async () => {
    const { id, response } = h.mcp.request("tools/call", { name: "navigate", arguments: { url: h.url("/slow?ms=20000") } });
    await sleep(500);
    const cancelledAt = Date.now();
    h.mcp.notify("notifications/cancelled", { requestId: id, reason: "test" });
    const raced = await Promise.race([response.then(() => "answered"), sleep(1000).then(() => "silent")]);
    assert.equal(raced, "silent", "a cancelled request gets no response");
    const next = await h.call("navigate", { url: h.url("/second.html") }, { timeoutMs: 10_000 });
    assert.equal(next.isError, false, next.text);
    assert.match(next.text, /Page: Second page/);
    assert.ok(Date.now() - cancelledAt < 6000, "the next call did not wait for the slow page");
  });
});

test("an MCP server with no browser answers tools/list at once and explains how to connect", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "ub-nobrowser-"));
  const client = await startMcp({ home });
  try {
    const started = Date.now();
    const tools = await client.listTools();
    assert.ok(Date.now() - started < 2000);
    assert.ok(tools.length >= 3);
    const result = await client.call("navigate", { url: "https://example.com/" });
    assert.equal(result.isError, true);
    assert.equal(result.code, "extension_unavailable");
    assert.match(result.text, /not connected to a browser/);
    assert.match(result.text, /unieai browser status/);
  } finally {
    await client.close();
    rmSync(home, { recursive: true, force: true });
  }
});
