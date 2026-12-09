// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * sidepanel.e2e.mjs — the side panel driving an agent session, end to end:
 * the real extension in Chrome for Testing, its side panel page (the
 * development scaffold, sidepanel.html), the real native host and relay, and
 * a fake app server that speaks the real wire format (a WebSocket on the
 * uac socket of the temporary home) with the real thread-client rules.
 *
 * Browser tool calls in a turn go through a real MCP server started with the
 * thread's id, as the uac server starts it, so the panel's activity lines
 * come from real tool calls.
 *
 * The panel is opened as the toolbar button opens it (Extensions.
 * triggerAction, which needs --enable-unsafe-extension-debugging) and closed
 * by closing its target.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { connectAppServer, uacSocketPath } from "../../src/unieai-browser/app-server-client.mjs";
import { startFakeAppServer } from "../../src/unieai-browser/fake-app-server.mjs";
import { EXTENSION_ID, findChrome, startHarness } from "./harness.mjs";

const chrome = findChrome();
const skip = !chrome ? "no Chrome for Testing" : process.platform === "win32" ? "the fake app server listens on a unix socket here" : false;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(fn, { timeoutMs = 10_000, what = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await fn().catch((error) => ({ error: error.message }));
    if (last && !last.error) return last;
    await sleep(100);
  }
  throw new Error(`${what} not met within ${timeoutMs} ms; last: ${JSON.stringify(last)?.slice(0, 500)}`);
}

test("the side panel starts, streams, approves, stops, survives being closed, and only watches a terminal's session", { skip, timeout: 180_000 }, async (t) => {
  const h = await startHarness({ chrome, browserArgs: ["--enable-unsafe-extension-debugging"], browserEnv: { UNIEAI_BROWSER_CLI: "none" } });
  t.after(async () => {
    const leftovers = await h.close();
    assert.deepEqual(leftovers, [], "no process outlived the run");
  });
  const socketPath = uacSocketPath(h.home);
  mkdirSync(path.dirname(socketPath), { recursive: true });
  const browsers = [];
  const app = await startFakeAppServer({
    socketPath,
    // A turn's browser calls run through an MCP server bound to its thread, as the uac server binds it.
    browse: async (threadId, url) => {
      const mcp = await h.startMcp({ env: { UNIEAI_BROWSER_THREAD: threadId } });
      browsers.push(mcp);
      const opened = await mcp.call("navigate", { url });
      if (opened.isError) throw new Error(opened.text);
      const clicked = await mcp.call("click", { text: "Sign in" });
      return `${opened.text.split("\n")[0]} / ${clicked.isError ? `click failed: ${clicked.text}` : "clicked"}`;
    },
  });
  t.after(() => app.close());
  const work = path.join(h.home, "..", "e2e-workspace");
  const cwd = realpathSync(work);

  const panelTarget = async () => (await h.targets()).find((target) => target.type === "page" && target.url === `chrome-extension://${EXTENSION_ID}/sidepanel.html`) ?? null;
  const openPanel = async () => {
    const [tab] = (await h.devtools.send("Target.getTargets", { filter: [{ type: "tab" }] })).targetInfos;
    await h.devtools.send("Extensions.triggerAction", { id: EXTENSION_ID, targetId: tab.targetId });
    await until(async () => ((await panelTarget()) ? {} : null), { what: "the side panel page" });
    await until(() => h.extensionPageEval("sidepanel.html", "Boolean(globalThis.panelApi)").then((ready) => (ready ? {} : null)), { what: "the scaffold" });
  };
  const closePanel = async () => {
    const target = await panelTarget();
    await h.devtools.send("Target.closeTarget", { targetId: target.targetId });
    await until(async () => ((await panelTarget()) ? null : {}), { what: "the side panel to close" });
  };
  const panel = (op, params = {}) => h.extensionPageEval("sidepanel.html", `panelApi.call(${JSON.stringify(op)}, ${JSON.stringify(params)}).then((value) => ({ value }), (error) => ({ error: { code: error.code, message: error.message } }))`);
  const ok = async (op, params) => {
    const reply = await panel(op, params);
    if (reply.error) throw new Error(`${op}: ${reply.error.code}: ${reply.error.message}`);
    return reply.value;
  };
  /** Events the page received since `from`, as { event, data }. */
  const events = (from = 0) => h.extensionPageEval("sidepanel.html", `panelApi.events.slice(${from})`);
  const waitEvent = (predicateSource, what) =>
    until(async () => {
      const found = await h.extensionPageEval("sidepanel.html", `panelApi.events.find(${predicateSource}) ?? null`);
      return found ?? null;
    }, { what, timeoutMs: 20_000 });
  const worker = (expression) => h.extensionEval(expression);

  await openPanel();
  const snapshot = await ok("snapshot");
  assert.equal(snapshot.host.connected, true);
  assert.equal(snapshot.host.panel, true);

  // A page that is not the side panel is refused a port.
  const refused = await worker(`new Promise((resolve) => { const p = chrome.runtime.connect({ name: "unieai-panel" }); p.onDisconnect.addListener(() => resolve("disconnected")); setTimeout(() => resolve("open"), 1000); })`);
  assert.equal(refused, "disconnected", "the worker's own connect is not a side panel");

  // Start from the scaffold: folder check, then thread.start with the fixed policy.
  const checked = await ok("folder.check", { path: cwd });
  assert.equal(checked.path, cwd);
  assert.equal((await panel("folder.check", { path: "/" })).error.code, "folder_refused");
  const started = await ok("thread.start", { cwd });
  assert.equal(started.sandbox, "workspace-write");
  assert.equal(started.approvalPolicy, "on-request");
  const threadId = started.thread.id;
  assert.equal(app.driverOf(threadId), "unieai-browser-panel");

  // Stream text, typed into the scaffold's textarea and sent with its button.
  await h.extensionPageEval("sidepanel.html", `(() => { const s = document.querySelector("#thread"); s.append(Object.assign(document.createElement("option"), { value: ${JSON.stringify(threadId)} })); s.value = ${JSON.stringify(threadId)}; document.querySelector("#text").value = "hello panel"; document.querySelector("#send").click(); })()`);
  await waitEvent(`(e) => e.event === "notification" && e.data.method === "turn/completed" && e.data.params.threadId === ${JSON.stringify(threadId)}`, "the first turn to complete");
  const streamed = (await events()).filter((e) => e.event === "notification" && e.data.method === "item/agentMessage/delta").map((e) => e.data.params.delta).join("");
  assert.match(streamed, /hello panel/);
  assert.match(await h.extensionPageEval("sidepanel.html", `document.querySelector("#log").textContent`), /hello panel/);

  // A real browser tool call: activity lines for this thread.
  const login = h.url("/act-login.html");
  const mark = (await events()).length;
  await ok("turn.send", { threadId, text: `BROWSE ${login}` });
  await waitEvent(`(e) => e.event === "notification" && e.data.method === "turn/completed" && e.data.params.threadId === ${JSON.stringify(threadId)} && panelApi.events.indexOf(e) >= ${mark}`, "the browsing turn");
  const lines = await ok("activity", { threadId });
  assert.ok(lines.some((line) => line.method === "page.navigate" && line.text.startsWith("opened 127.0.0.1") && line.status === "ok"), JSON.stringify(lines));
  assert.ok(lines.every((line) => line.threadId === threadId));
  const pushed = (await events(mark)).filter((e) => e.event === "activity");
  assert.ok(pushed.some((e) => e.data.method === "page.navigate" && e.data.status === "ok"));

  // Answer an approval from the panel.
  const approved = await ok("turn.send", { threadId, text: "APPROVE touch made.txt" });
  const asked = await waitEvent(`(e) => e.event === "approval" && e.data.action === "added"`, "an approval");
  assert.equal(asked.data.approval.command, "touch made.txt");
  assert.equal(await worker(`chrome.action.getBadgeText({})`), "1");
  assert.equal(await ok("approval.answer", { requestId: asked.data.approval.requestId, decision: "accept" }), true);
  await waitEvent(`(e) => e.event === "approval" && e.data.action === "resolved"`, "the approval to resolve");
  await waitEvent(`(e) => e.event === "notification" && e.data.method === "turn/completed" && e.data.params.turn.id === ${JSON.stringify(approved.turnId)}`, "the approved turn");
  assert.equal(app.threads.get(threadId).turns.at(-1).decisions[0], "accept");
  assert.equal(await worker(`chrome.action.getBadgeText({})`), "");

  // Stop a running turn.
  const slow = await ok("turn.send", { threadId, text: "SLOW 10000" });
  await waitEvent(`(e) => e.event === "notification" && e.data.method === "item/agentMessage/delta" && e.data.params.turnId === ${JSON.stringify(slow.turnId)}`, "the slow turn to stream");
  await ok("turn.stop", { threadId });
  const stopped = await waitEvent(`(e) => e.event === "notification" && e.data.method === "turn/completed" && e.data.params.turn.id === ${JSON.stringify(slow.turnId)}`, "the stopped turn");
  assert.equal(stopped.data.stoppedByUser, true);

  // Close the panel mid-turn: the turn goes on, and its later approval opens the prompt window.
  const late = await ok("turn.send", { threadId, text: "SLOW 1500 THEN APPROVE touch late.txt" });
  await closePanel();
  const waiting = await until(async () => {
    const state = await worker("unieai.panel.debugState()");
    return state.ports === 0 && state.approvals.length === 1 && state.approvals[0].windowOpen ? state : null;
  }, { what: "the approval's prompt window", timeoutMs: 20_000 });
  assert.equal(waiting.approvals[0].owned, true);
  assert.equal(await worker(`chrome.action.getBadgeText({})`), "1");
  const prompt = await until(async () => (await h.targets()).find((target) => target.type === "page" && target.url.includes("permit.html?approval=")) ?? null, { what: "permit.html" });
  assert.ok(prompt);
  await until(() => h.extensionPageEval("permit.html?approval=", `document.querySelector("#approval-command").textContent`).then((text) => (text === "touch late.txt" ? {} : null)), { what: "the prompt's command" });
  await sleep(900); // The prompt ignores clicks for its first 800 ms.
  await h.clickInPage("permit.html?approval=", 'button[data-decision="accept"]');
  await until(async () => (app.threads.get(threadId).turns.find((turn) => turn.id === late.turnId)?.status === "completed" ? {} : null), { what: "the late turn to finish", timeoutMs: 20_000 });
  assert.equal(app.threads.get(threadId).turns.find((turn) => turn.id === late.turnId).decisions[0], "accept");
  assert.equal(await worker(`chrome.action.getBadgeText({})`), "");
  assert.equal(app.driverOf(threadId), "unieai-browser-panel", "the host stayed connected while the panel was closed");

  // Reopen and resume: the history pages back, the thread is still the panel's.
  await openPanel();
  const listed = await ok("threads.list", {});
  assert.ok(listed.data.some((thread) => thread.id === threadId && thread.owned));
  assert.ok(listed.recentCwds.includes(cwd));
  const resumed = await ok("thread.watch", { threadId });
  assert.equal(resumed.owned, true);
  const history = await ok("history.page", { threadId, limit: 10 });
  assert.ok(history.data.length >= 5);
  assert.ok(history.data.some((turn) => turn.id === late.turnId));
  const again = await ok("turn.send", { threadId, text: "after reopening" });
  await waitEvent(`(e) => e.event === "notification" && e.data.method === "turn/completed" && e.data.params.turn.id === ${JSON.stringify(again.turnId)}`, "a turn after reopening");
  const againText = (await events()).filter((e) => e.event === "notification" && e.data.method === "item/agentMessage/delta" && e.data.params.turnId === again.turnId).map((e) => e.data.params.delta).join("");
  assert.match(againText, /after reopening/);

  // A terminal's session: watched, its approval answered, never driven by the panel.
  const tui = await connectAppServer({ target: { path: socketPath }, clientInfo: { name: "codex-tui", version: "1" } });
  t.after(() => tui.close());
  const terminal = await tui.request("thread/start", { cwd });
  const terminalId = terminal.thread.id;
  const watched = await ok("thread.watch", { threadId: terminalId });
  assert.equal(watched.owned, false);
  assert.equal(app.driverOf(terminalId), "codex-tui");
  for (const op of ["turn.send", "turn.steer", "turn.stop"]) {
    const reply = await panel(op, { threadId: terminalId, text: "x" });
    assert.equal(reply.error?.code, "not_panel_thread", op);
  }
  await tui.request("turn/start", { threadId: terminalId, input: [{ type: "text", text: "APPROVE make test", text_elements: [] }] });
  const terminalAsk = await waitEvent(`(e) => e.event === "approval" && e.data.action === "added" && e.data.approval.threadId === ${JSON.stringify(terminalId)}`, "the terminal's approval");
  assert.equal(terminalAsk.data.approval.owned, false);
  await ok("approval.answer", { requestId: terminalAsk.data.approval.requestId, decision: "decline" });
  await until(async () => (app.threads.get(terminalId).turns[0]?.status === "completed" ? {} : null), { what: "the terminal's turn" });
  assert.equal(app.threads.get(terminalId).turns[0].decisions[0], "decline");
  assert.equal(app.driverOf(terminalId), "codex-tui");
  assert.ok(!app.received.some((entry) => entry.client === "unieai-browser-panel" && entry.params?.threadId === terminalId && ["turn/start", "turn/steer", "turn/interrupt"].includes(entry.method)));
  const watchResume = app.received.find((entry) => entry.method === "thread/resume" && entry.params.threadId === terminalId);
  assert.equal(watchResume.watchOnly, true);

  // A terminal's approval with no panel open stays in the queue: no window for it.
  await closePanel();
  await until(async () => (app.subscribersOf(terminalId).includes("unieai-browser-panel") ? null : {}), { what: "the watch connection to close" });
  const windows = (await h.targets()).filter((target) => target.url.includes("permit.html?approval="));
  assert.deepEqual(windows, []);
  for (const mcp of browsers) await mcp.close();
});
