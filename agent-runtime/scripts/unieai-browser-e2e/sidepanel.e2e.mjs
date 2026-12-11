// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * sidepanel.e2e.mjs — the side panel driving an agent session, end to end:
 * the real extension in Chrome for Testing, its side panel (sidepanel.html),
 * the real native host and relay, and a fake app server that speaks the
 * real wire format (a WebSocket on the uac socket of the temporary home) with
 * the real thread-client rules.
 *
 * The panel is used as a person uses it: text goes into its message field
 * through DevTools input events, buttons get real mouse clicks (the cards
 * that decide what the agent may do take nothing else). Browser tool calls in
 * a turn go through a real MCP server started with the thread's id, as the
 * uac server starts it, so the panel's step lines come from real tool calls.
 *
 * The panel is opened as the toolbar button opens it (Extensions.
 * triggerAction, which needs --enable-unsafe-extension-debugging) and closed
 * by closing its target. Sites named *.test resolve to the fixture server,
 * so they are "other sites" that need the user's permission.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { connectAppServer, dialTargetFor, uacSocketPath } from "../../src/unieai-browser/app-server-client.mjs";
import { startFakeAppServer } from "../../src/unieai-browser/fake-app-server.mjs";
import { EXTENSION_ID, findChrome, nativeHostPids, startHarness } from "./harness.mjs";

const chrome = findChrome();
const skip = !chrome ? "no Chrome for Testing" : false;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const PANEL = "sidepanel.html";
/** A home the uac server would start in: a sign-in that names a gateway (the host reads nothing else from it). */
const SIGNED_IN = JSON.stringify({ account: "studio", gateway_base_url: "https://gateway.test/v1", gateway_api_key: "test-key" });

/**
 * A stand-in CLI the host runs as it runs `unieai remote-control devices`: it records the call and does what
 * `<home>/fake-cli-mode` says (old: no such subcommand; fail: the engine exits, as it does signed out; start: waits
 * for the test to start the fake server on the socket, as the real one starts the server).
 */
const FAKE_CLI = `import { appendFileSync, readFileSync } from "node:fs";
import net from "node:net";
const home = process.env.CODEX_HOME;
appendFileSync(home + "/fake-cli-calls", process.argv.slice(2).join(" ") + "\\n");
const [mode, socket] = readFileSync(home + "/fake-cli-mode", "utf8").trim().split(" ");
if (mode === "old") { process.stderr.write("error: unrecognized subcommand 'remote-control'\\n"); process.exit(2); }
if (mode === "fail") { process.stderr.write("Error: the Rabi Harness server exited with exit status: 1; see " + home + "/uac/server.log\\n"); process.exit(1); }
// On Windows the server listens on a loopback port it stamps beside the socket path.
const target = () => { if (process.platform !== "win32") return { path: socket }; try { return { port: JSON.parse(readFileSync(socket + ".json", "utf8")).port, host: "127.0.0.1" }; } catch { return null; } };
const live = () => new Promise((resolve) => { const at = target(); if (!at) return resolve(false); const s = net.connect(at); s.once("connect", () => { s.destroy(); resolve(true); }); s.once("error", () => resolve(false)); });
for (const end = Date.now() + 15000; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) if (await live()) process.exit(0);
process.stderr.write("Error: the Rabi Harness server did not start within 15s\\n");
process.exit(1);
`;
const started = Date.now();
/** Progress on stdout, so a slow or stuck step is easy to find. */
const progress = (what) => console.log(`[${((Date.now() - started) / 1000).toFixed(1)} s] ${what}`);

// Ceilings, not delays: every wait ends as soon as its condition holds. They are generous because a machine under
// load can take several times longer than usual to lay out the panel or start a process.
async function until(fn, { timeoutMs = 20_000, what = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await fn().catch((error) => ({ error: error.message }));
    if (last && !last.error) return last;
    await sleep(100);
  }
  throw new Error(`${what} not met within ${timeoutMs} ms; last: ${JSON.stringify(last)?.slice(0, 500)}`);
}

/** The panel's helpers on harness `h`. */
function panelDriver(h) {
  const panelTarget = async () => (await h.targets()).find((target) => target.type === "page" && target.url === `chrome-extension://${EXTENSION_ID}/${PANEL}`) ?? null;
  const pe = (expression) => h.extensionPageEval(PANEL, expression);
  const message = (key, ...subs) => pe(`chrome.i18n.getMessage(${JSON.stringify(key)}, ${JSON.stringify(subs.map(String))})`);
  const waitUi = (expression, what, timeoutMs = 40_000) => until(async () => (await pe(expression)) || null, { what, timeoutMs });

  const openPanel = async () => {
    const [tab] = (await h.devtools.send("Target.getTargets", { filter: [{ type: "tab" }] })).targetInfos;
    await h.devtools.send("Extensions.triggerAction", { id: EXTENSION_ID, targetId: tab.targetId });
    await until(async () => ((await panelTarget()) ? {} : null), { what: "the side panel page" });
    // On Windows the headless side panel can be laid out (0×0 until then) a moment after it connects; clicks before that miss.
    await until(() => pe(`Boolean(globalThis.panelApi) && document.body.dataset.view !== "setup" && innerWidth > 0`).then((ready) => (ready ? {} : null)), { what: "the panel to connect", timeoutMs: 40_000 });
  };
  const closePanel = async () => {
    const target = await panelTarget();
    await h.devtools.send("Target.closeTarget", { targetId: target.targetId });
    await until(async () => ((await panelTarget()) ? null : {}), { what: "the side panel to close" });
  };
  const call = (op, params = {}) => pe(`panelApi.call(${JSON.stringify(op)}, ${JSON.stringify(params)}).then((value) => ({ value }), (error) => ({ error: { code: error.code, message: error.message } }))`);
  const ok = async (op, params) => {
    const reply = await call(op, params);
    if (reply.error) throw new Error(`${op}: ${reply.error.code}: ${reply.error.message}`);
    return reply.value;
  };
  const events = (from = 0) => pe(`panelApi.events.slice(${from})`);
  const waitEvent = (predicateSource, what) => until(async () => (await pe(`panelApi.events.find(${predicateSource}) ?? null`)) ?? null, { what, timeoutMs: 40_000 });

  /** Where `selector` is, scrolled into view; null when it is not there or not shown. */
  const where = (selector) => `(() => { const node = document.querySelector(${JSON.stringify(selector)}); if (!node || !node.getClientRects().length) return null; node.scrollIntoView({ block: "center" }); const r = node.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`;
  const mouse = async (send, { x, y }) => {
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    await send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
    await send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
  };
  /** A real mouse click on `selector` in the panel. */
  const click = async (selector) => {
    const point = await waitUi(where(selector), `${selector} to click`);
    await h.inPage(PANEL, (send) => mouse(send, point));
  };
  /** Wait for `selector` inside the page and click it in the same moment it shows (for the arm delay). */
  const clickAsSoonAsShown = (selector) =>
    h.inPage(PANEL, async (send) => {
      const { result } = await send("Runtime.evaluate", {
        expression: `new Promise((resolve, reject) => { const look = () => { const point = ${where(selector)}; if (point) { observer.disconnect(); resolve(point); } }; const observer = new MutationObserver(look); observer.observe(document.body, { subtree: true, childList: true, attributes: true }); look(); setTimeout(() => { observer.disconnect(); reject(new Error("${selector.replace(/"/g, "'")} did not show")); }, 20000); })`,
        awaitPromise: true,
        returnByValue: true,
      });
      if (!result.value) throw new Error(`${selector} did not show`);
      const armedBefore = (await send("Runtime.evaluate", { expression: `document.querySelector(${JSON.stringify(selector)}).closest(".card").classList.contains("armed")`, returnByValue: true })).result.value;
      await mouse(send, result.value);
      return { armedBefore };
    });
  const key = (send, keyName, extra = {}) => {
    const codes = { Enter: 13, " ": 32, Escape: 27 };
    const base = { key: keyName, code: keyName === " " ? "Space" : keyName, windowsVirtualKeyCode: codes[keyName], nativeVirtualKeyCode: codes[keyName], ...extra };
    return send("Input.dispatchKeyEvent", { type: "keyDown", ...base, text: keyName === "Enter" ? "\r" : keyName === " " ? " " : undefined }).then(() => send("Input.dispatchKeyEvent", { type: "keyUp", ...base }));
  };
  /** Type `text` into `selector` (focused first), then optionally press Enter. */
  const type = async (selector, text, { enter = false } = {}) => {
    await waitUi(`(() => { const node = document.querySelector(${JSON.stringify(selector)}); if (!node || !node.getClientRects().length) return false; node.focus(); return document.activeElement === node; })()`, `${selector} to focus`);
    await h.inPage(PANEL, async (send) => {
      await send("Input.insertText", { text });
      if (enter) await key(send, "Enter");
    });
  };
  const press = (keyName, extra) => h.inPage(PANEL, (send) => key(send, keyName, extra));
  const visible = (selector) => pe(`(() => { const node = document.querySelector(${JSON.stringify(selector)}); return Boolean(node) && node.getClientRects().length > 0; })()`);
  const text = (selector) => pe(`document.querySelector(${JSON.stringify(selector)})?.textContent ?? null`);
  return { panelTarget, pe, message, waitUi, openPanel, closePanel, call, ok, events, waitEvent, click, clickAsSoonAsShown, type, press, visible, text };
}

test("the side panel: start, follow, answer, stop, steer, survive restarts, page back, and only watch a terminal's session", { skip, timeout: 300_000 }, async (t) => {
  const h = await startHarness({ chrome, browserArgs: ["--enable-unsafe-extension-debugging", "--host-resolver-rules=MAP *.test 127.0.0.1"], browserEnv: { UNIEAI_BROWSER_CLI: "none" } });
  t.after(async () => {
    const leftovers = await h.close();
    assert.deepEqual(leftovers, [], "no process outlived the run");
  });
  const socketPath = uacSocketPath(h.home);
  mkdirSync(path.dirname(socketPath), { recursive: true });
  // Signed in, as far as the host can tell (it only looks for the file).
  writeFileSync(path.join(h.home, "unieai.json"), SIGNED_IN);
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
  const cwd = realpathSync(path.join(h.home, "..", "e2e-workspace"));
  const p = panelDriver(h);
  const worker = (expression) => h.extensionEval(expression);
  const turnsOf = (threadId) => app.threads.get(threadId)?.turns ?? [];
  const lastTurnDone = (threadId) => until(async () => (turnsOf(threadId).at(-1)?.status === "completed" ? {} : null), { what: "the turn to finish", timeoutMs: 40_000 });
  /** Type `text` and send it with Enter; resolves when the panel has shown the end of that turn. */
  const sendAndWait = async (threadId, text) => {
    const before = threadId ? turnsOf(threadId).length : 0;
    await p.type("#input", text, { enter: true });
    const id = threadId ?? (await p.waitUi(`panelApi.state.current?.threadId`, "the new session"));
    const turn = await until(async () => (turnsOf(id).length > before && turnsOf(id).at(-1).status === "completed" ? turnsOf(id).at(-1) : null), { what: `the turn "${text.slice(0, 40)}" to finish`, timeoutMs: 30_000 });
    await p.waitEvent(`(e) => e.event === "notification" && e.data.method === "turn/completed" && e.data.params.turn.id === ${JSON.stringify(turn.id)}`, "the panel to see it finish");
    await sleep(150);
    return turn;
  };
  const idle = () => p.waitUi(`!document.querySelector("#send").classList.contains("hidden") && document.querySelector("#stop").classList.contains("hidden")`, "the composer to be idle");

  await p.openPanel();
  const snapshot = await p.ok("snapshot");
  assert.equal(snapshot.host.connected, true);
  assert.equal(snapshot.host.panel, true);
  await p.waitUi(`document.body.dataset.view === "ready" && document.querySelector(".empty .lead")?.textContent === chrome.i18n.getMessage("panelLead")`, "the ready view");

  // A page that is not the side panel is refused a port.
  const refused = await worker(`new Promise((resolve) => { const p = chrome.runtime.connect({ name: "unieai-panel" }); p.onDisconnect.addListener(() => resolve("disconnected")); setTimeout(() => resolve("open"), 1000); })`);
  assert.equal(refused, "disconnected", "the worker's own connect is not a side panel");

  // --- The folder: chosen in the menu by a typed path the host checks; Esc closes the menu.
  progress("The folder: chosen in the menu by a typed path the host checks; Esc closes the menu.");
  await p.click("#folder");
  await p.waitUi(`!document.querySelector("#folder-menu").classList.contains("hidden")`, "the folder menu");
  await p.type("#folder-path", "/", { enter: true });
  assert.equal(await p.waitUi(`document.querySelector("#folder-error:not(.hidden)")?.textContent`, "the refusal"), await p.message("folderRefused"));
  await p.pe(`document.querySelector("#folder-path").value = "", true`);
  await p.type("#folder-path", cwd, { enter: true });
  await p.waitUi(`document.querySelector("#folder-menu").classList.contains("hidden")`, "the menu to close on a valid folder");
  assert.equal(await p.text("#folder-label"), "e2e-workspace");
  await p.click("#folder");
  await p.waitUi(`!document.querySelector("#folder-menu").classList.contains("hidden")`, "the folder menu again");
  assert.equal(await p.pe(`document.querySelectorAll("#folder-menu .item[data-path]").length`), 1, "the chosen folder is listed");
  await p.press("Escape");
  await p.waitUi(`document.querySelector("#folder-menu").classList.contains("hidden") && document.activeElement?.id === "folder"`, "Esc to close the menu and return focus");

  // --- Enter sends: a new session in that folder, with the fixed policy; the first-run note shows.
  progress("Enter sends: a new session in that folder, with the fixed policy; the first-run note shows.");
  await p.type("#input", "hello panel", { enter: true });
  await p.waitUi(`document.body.dataset.view === "thread" && [...document.querySelectorAll(".agent")].some((n) => n.textContent.includes("echo: hello panel"))`, "the streamed answer");
  const threadId = await p.pe(`panelApi.state.current.threadId`);
  const thread = app.threads.get(threadId);
  assert.equal(thread.cwd, cwd);
  assert.equal(thread.sandbox, "workspace-write");
  assert.equal(thread.approvalPolicy, "on-request");
  assert.equal(app.driverOf(threadId), "unieai-browser-panel");
  assert.equal(await p.pe(`document.querySelector(".you-text").textContent`), "hello panel");
  const keepGoing = await p.message("panelKeepGoing");
  assert.equal(await p.pe(`[...document.querySelectorAll(".meta-line")].filter((n) => n.textContent === ${JSON.stringify(keepGoing)}).length`), 1, "the first-run note");
  assert.equal(await p.pe(`chrome.storage.local.get("panelKeepGoingShown").then((s) => s.panelKeepGoingShown)`), true);
  assert.equal(await p.pe(`document.querySelector("#input").value`), "");
  await idle();

  // --- An input method's Enter commits its text and does not send.
  progress("An input method's Enter commits its text and does not send.");
  const turnsBefore = turnsOf(threadId).length;
  await p.pe(`document.querySelector("#input").focus(), true`);
  await h.inPage(PANEL, async (send) => {
    await send("Input.imeSetComposition", { text: "ㄋㄧˇ", selectionStart: 3, selectionEnd: 3 });
    await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 229, nativeVirtualKeyCode: 229 });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 229, nativeVirtualKeyCode: 229 });
    await send("Input.insertText", { text: "你" });
  });
  await sleep(500);
  assert.equal(turnsOf(threadId).length, turnsBefore, "no turn was sent");
  assert.equal(await p.pe(`document.querySelector("#input").value`), "你");
  await p.pe(`document.querySelector("#input").value = "", true`);

  // --- The agent's Markdown, commands and a file change; model text never becomes markup.
  progress("The agent's Markdown, commands and a file change; model text never becomes markup.");
  await sendAndWait(threadId, "SAY Login **API** returns `500` <img src=x onerror=alert(1)>.\\n\\n```ts\\nconst a = 1;\\n```\\n\\n- one\\n- [docs](https://docs.example/) THEN RUN npm test => 3 passed THEN FAILRUN npm run lint => 2 errors THEN EDIT src/auth/session.ts +4 -1");
  const rendered = await p.waitUi(
    `(() => { const agent = [...document.querySelectorAll(".agent")].find((n) => n.textContent.includes("Login API returns")); if (!agent) return null; return { strong: agent.querySelector("strong")?.textContent, code: agent.querySelector("p code")?.textContent, fence: agent.querySelector("pre code")?.textContent, link: agent.querySelector("a")?.getAttribute("href"), target: agent.querySelector("a")?.target, img: agent.querySelectorAll("img").length, raw: agent.textContent.includes("<img src=x") }; })()`,
    "the Markdown",
  );
  assert.deepEqual(rendered, { strong: "API", code: "500", fence: "const a = 1;", link: "https://docs.example/", target: "_blank", img: 0, raw: true });
  const steps = await p.pe(`[...document.querySelectorAll(".turn:last-of-type .step")].map((n) => n.textContent)`);
  assert.ok(steps.some((line) => line.includes("npm test")), steps);
  assert.ok(steps.some((line) => line.includes("npm run lint") && line.includes(" 1")), steps);
  assert.ok(steps.some((line) => line.includes("src/auth/session.ts") && line.includes("+4") && line.includes("−1")), steps);
  assert.equal(await p.pe(`document.querySelectorAll(".turn:last-of-type .step.running").length`), 0, "nothing still shows as running");
  await p.click(`.turn:last-of-type button.step[data-focus^="step:f:"]`);
  assert.equal(await p.waitUi(`document.querySelectorAll(".turn:last-of-type .output .add").length || null`, "the diff"), 4);
  assert.equal(await p.pe(`document.querySelectorAll(".turn:last-of-type .output .del").length`), 1);

  // --- A real browser tool call: its steps come from the activity record, the tool call itself is not a row.
  progress("A real browser tool call: its steps come from the activity record, the tool call itself is not a row.");
  const login = h.url("/act-login.html");
  const mark = (await p.events()).length;
  await sendAndWait(threadId, `BROWSE ${login}`);
  const lines = await p.ok("activity", { threadId });
  assert.ok(lines.some((line) => line.method === "page.navigate" && line.text.startsWith("opened 127.0.0.1") && line.status === "ok"), JSON.stringify(lines));
  assert.ok(lines.every((line) => line.threadId === threadId));
  assert.ok((await p.events(mark)).some((e) => e.event === "activity" && e.data.method === "page.navigate" && e.data.status === "ok"));
  const browseSteps = await p.waitUi(`(() => { const s = [...document.querySelectorAll(".turn:last-of-type .step")].map((n) => n.textContent); return s.some((l) => l.includes("127.0.0.1")) && s.some((l) => l.includes("「Sign in」")) ? s : null; })()`, "the browser's steps");
  const opened = await p.message("stepOpened");
  assert.ok(browseSteps.some((line) => line.startsWith(`${opened} 127.0.0.1`)), browseSteps);
  assert.ok(!browseSteps.some((line) => line.includes("unieai_browser")), browseSteps);

  // --- A side-panel conversation has no pause: the page's label says Stop, which stops the running turn as the
  // composer's Stop does; nothing stays refused, and the list offers no Pause for it.
  progress("A side-panel conversation: the page's Stop stops the turn; no Pause anywhere.");
  const stopPage = `${login}?stop=1`;
  const stopBefore = turnsOf(threadId).length;
  await p.type("#input", `BROWSE ${stopPage} THEN SLOW 60000`, { enter: true });
  const pageUi = async () => (await h.pageWorldEval("stop=1", `globalThis.__unieai.call("agentUi.state", {})`))?.value ?? null;
  const label = await until(async () => {
    const value = await pageUi();
    // The agent is done in the page (its click has passed through) and the turn goes on.
    const turn = turnsOf(threadId).at(-1);
    const browsed = turn?.status === "inProgress" && turn.items.some((item) => item.type === "agentMessage" && /clicked/.test(item.text ?? ""));
    return browsed && value?.shown && value.pointer && !value.acting ? value : null;
  }, { what: "the page's label while the turn runs", timeoutMs: 30_000 });
  assert.equal(label.buttonText, await p.message("agentStop"));
  await sleep(900);
  await h.inPage("stop=1", async (send) => {
    const { x, y } = label.button;
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    await send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
    await send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
  });
  await until(async () => (turnsOf(threadId).length > stopBefore && turnsOf(threadId).at(-1).status === "completed" ? {} : null), { what: "the page's Stop to end the turn", timeoutMs: 15_000 });
  await p.waitUi(`document.querySelector(".turn:last-of-type .meta-line")?.textContent === chrome.i18n.getMessage("turnStopped")`, "the stopped line");
  await until(async () => ((await h.pageEval("stop=1", `Boolean(document.querySelector("[data-unieai-pass]"))`)) ? null : {}), { what: "the frame to go with the turn", timeoutMs: 8000 });
  const ownSessions = (await p.ok("snapshot")).browserSessions.filter((session) => session.thread === threadId);
  assert.ok(ownSessions.length > 0 && ownSessions.every((session) => session.panel && !session.stopped), JSON.stringify(ownSessions));
  const stillWorks = await browsers.at(-1).call("tabs", { action: "list" });
  assert.equal(stillWorks.isError, false, `nothing stays refused: ${stillWorks.text}`);
  await idle();
  await p.click("#open-sessions");
  await p.waitUi(`document.body.dataset.view === "sessions" && document.querySelectorAll("#sessions [data-session]").length > 0`, "the conversation in the list");
  assert.equal(await p.pe(`document.querySelectorAll('#sessions [data-session] [data-action]').length`), 0, "no Pause or Resume for a side-panel conversation");
  assert.equal(await p.pe(`Boolean(document.querySelector("#browser-hint"))`), false, "no Pause hint while no terminal conversation is listed");
  await p.click("#back");
  await p.waitUi(`document.body.dataset.view === "thread" && panelApi.state.current?.threadId === ${JSON.stringify(threadId)}`, "back in the conversation");

  // --- A command approval: a card in the conversation that only a real click, after a moment, answers.
  progress("A command approval: a card in the conversation that only a real click, after a moment, answers.");
  await p.type("#input", "APPROVE touch made.txt", { enter: true });
  const card = `[data-card^="approval:"]:not(.settled)`;
  const early = await p.clickAsSoonAsShown(`${card} [data-choice="accept"]`);
  assert.equal(early.armedBefore, false, "the click came before the card armed");
  assert.equal(await worker(`chrome.action.getBadgeText({})`), "1");
  assert.equal(await p.text("#pending-count"), "1", "the header counts it");
  assert.equal(await p.pe(`document.querySelector(${JSON.stringify(`${card}`)}).textContent.includes("$ touch made.txt")`), true);
  // While the card waits, its step waits too: the command inside the shell wrapper, as on the card, with no spinner and no clock.
  const waitingStep = await p.waitUi(`(() => { const step = [...document.querySelectorAll(".turn:last-of-type .step")].find((n) => n.textContent.includes("touch made.txt")); return step ? { text: step.textContent, waiting: step.classList.contains("waiting"), running: step.classList.contains("running"), spinner: Boolean(step.querySelector(".spinner")), clock: Boolean(step.querySelector(".time")) } : null; })()`, "the waiting step");
  assert.deepEqual(waitingStep, { text: `${await p.message("stepWaitingRun")} touch made.txt`, waiting: true, running: false, spinner: false, clock: false });
  await p.waitUi(`document.querySelector(${JSON.stringify(`${card}`)})?.classList.contains("armed")`, "the card to arm");
  await p.pe(`document.querySelector(${JSON.stringify(`${card} [data-choice="accept"]`)}).click(), document.querySelector(${JSON.stringify(`${card} [data-choice="accept"]`)}).dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 })), true`);
  await p.pe(`document.querySelector(${JSON.stringify(`${card} [data-choice="accept"]`)}).focus(), true`);
  assert.equal(await p.pe(`getComputedStyle(document.querySelector(${JSON.stringify(`${card} .key-hint`)})).display !== "none"`), true, "keyboard focus shows the hint");
  await p.press("Enter");
  await p.press(" ");
  await sleep(400);
  assert.deepEqual(turnsOf(threadId).at(-1).decisions, [], "a script's click, an early click and keys did not answer");
  assert.equal(await p.pe(`document.querySelector(${JSON.stringify(`${card} .key-hint`)}).classList.contains("alert")`), true, "the hint is stressed after a key");
  await p.click(`${card} [data-choice="accept"]`);
  // Answered, the card folds into its step: the command and what the person allowed, on one line.
  await p.waitUi(`[...document.querySelectorAll(".turn:last-of-type .step")].some((n) => n.textContent.includes("touch made.txt") && n.querySelector(".badge")?.textContent === chrome.i18n.getMessage("stepAllowed")) && !document.querySelector('.turn:last-of-type [data-card^="approval:"]')`, "the card to fold into its step");
  await lastTurnDone(threadId);
  assert.equal(turnsOf(threadId).at(-1).decisions[0], "accept");
  await p.waitUi(`[...document.querySelectorAll(".turn:last-of-type .step")].some((n) => n.querySelector(".what")?.textContent === chrome.i18n.getMessage("stepRan") + " touch made.txt" && !n.classList.contains("waiting"))`, "the step to read as run");
  assert.equal(await worker(`chrome.action.getBadgeText({})`), "");
  assert.equal(await p.visible("#pending-count"), false);

  // --- Another site: the permission is asked in the panel, no window opens.
  progress("Another site: the permission is asked in the panel, no window opens.");
  const permSite = `http://perm.test:${h.server.port}/act-login.html`;
  await p.type("#input", `BROWSE ${permSite}`, { enter: true });
  const site = `[data-card^="permit:"]:not(.settled)`;
  await p.waitUi(`document.querySelector(${JSON.stringify(`${site}`)})?.classList.contains("armed")`, "the site card");
  assert.match(await p.text(`${site} .detail`), /perm\.test/);
  assert.equal((await h.targets()).filter((target) => target.url.includes("permit.html")).length, 0, "no permission window");
  await p.pe(`document.querySelector(${JSON.stringify(`${site} [data-choice="session"]`)}).click(), true`);
  await sleep(300);
  assert.equal((await worker("globalThis.unieai.permissions.listPending()")).length, 1, "a script's click did not answer");
  await p.click(`${site} [data-choice="session"]`);
  await lastTurnDone(threadId);
  // Answered, the site card is one line among the steps that names the site and the choice, and opens to the question.
  const siteLine = `[data-card^="permit:"].settled`;
  await p.waitUi(`document.querySelector('${siteLine}')?.textContent === chrome.i18n.getMessage("doneSiteSession", "perm.test")`, "the site card's outcome");
  assert.equal(await p.pe(`document.querySelector('${siteLine}').classList.contains("step")`), true);
  await p.click(siteLine);
  await p.waitUi(`document.querySelector('${siteLine}').nextElementSibling?.textContent.startsWith(chrome.i18n.getMessage("cardSiteTitle"))`, "the question under the opened line");
  assert.match(app.threads.get(threadId).turns.at(-1).items.at(-1).text, /clicked/);
  assert.equal((await h.targets()).filter((target) => target.url.includes("permit.html")).length, 0);

  // --- ask_user: the question shows in the panel too and is answered there.
  progress("ask_user: the question shows in the panel too and is answered there.");
  const asker = await h.startMcp({ env: { UNIEAI_BROWSER_THREAD: threadId } });
  browsers.push(asker);
  assert.equal((await asker.call("navigate", { url: h.url("/user-page.html") })).isError, false);
  const asking = asker.call("ask_user", { message: "Please sign in, then continue." });
  await p.waitUi(`document.querySelector('[data-card^="ask:"]:not(.settled)')?.textContent.includes("Please sign in")`, "the ask card");
  assert.match(await p.text(`[data-card^="ask:"] .tabref`), /User page/);
  await p.click(`[data-card^="ask:"]:not(.settled) button.primary`);
  assert.match((await asking).text, /pressed Continue/);
  await p.waitUi(`document.querySelector('[data-card^="ask:"].settled')?.textContent === chrome.i18n.getMessage("bannerContinue")`, "the ask card's outcome");

  // --- The gateway refuses the sign-in: the turn says to sign in again, in place of a raw failure; Retry sends the message again.
  progress("The gateway refuses the sign-in: the turn says to sign in again.");
  const failedBefore = turnsOf(threadId).length;
  await p.type("#input", "AUTHFAIL", { enter: true });
  await until(async () => (turnsOf(threadId).length > failedBefore && turnsOf(threadId).at(-1).status === "failed" ? {} : null), { what: "the refused turn" });
  const expired = await p.waitUi(`(() => { const box = document.querySelector(".turn:last-of-type .setup.signin .cardless"); return box ? { title: box.querySelector("h2").textContent, command: box.querySelector(".cmdline code").textContent, action: box.querySelector("#setup-action").textContent, raw: document.querySelector(".turn:last-of-type .turn-error") !== null } : null; })()`, "the sign-in card");
  assert.deepEqual(expired, { title: await p.message("setupSignInExpiredTitle"), command: "unieai login", action: await p.message("setupRetry"), raw: false });
  await p.click(".turn:last-of-type .setup.signin #setup-action");
  await until(async () => (turnsOf(threadId).length === failedBefore + 2 && turnsOf(threadId).at(-1).status === "failed" ? {} : null), { what: "Retry to send the message again" });
  await p.waitUi(`document.querySelectorAll(".setup.signin").length === 1 && document.querySelector(".turn:last-of-type .setup.signin") && [...document.querySelectorAll(".turn-error")].some((n) => n.textContent === chrome.i18n.getMessage("setupSignInExpiredTitle"))`, "one card, under the newest turn; the older turn says it in a line");
  await idle();

  // --- Stop a running turn from the composer.
  progress("Stop a running turn from the composer.");
  await p.type("#input", "SLOW 10000", { enter: true });
  await p.waitUi(`!document.querySelector("#stop").classList.contains("hidden")`, "the stop button");
  await p.waitUi(`document.querySelector(".turn:last-of-type .agent")?.textContent.length > 2`, "the slow turn to stream");
  await p.click("#stop");
  await lastTurnDone(threadId);
  await p.waitUi(`document.querySelector(".turn:last-of-type .meta-line")?.textContent === chrome.i18n.getMessage("turnStopped")`, "the stopped line");
  await idle();

  // --- Interject while it works.
  progress("Interject while it works.");
  await p.type("#input", "SLOW 2500", { enter: true });
  // While it works, the send arrow adds to the running task, next to Stop.
  await p.waitUi(`!document.querySelector("#stop").classList.contains("hidden") && document.querySelector("#send").getAttribute("aria-label") === chrome.i18n.getMessage("composerSteer")`, "the send arrow to add to the running task");
  await p.type("#input", "more please");
  await p.click("#send");
  await until(async () => ((app.threads.get(threadId).steers ?? []).includes("more please") ? {} : null), { what: "the steer to arrive" });
  await lastTurnDone(threadId);
  await idle();

  // --- The service worker restarts mid-turn: the transcript stays, the panel reconnects and catches up.
  progress("The service worker restarts mid-turn: the transcript stays, the panel reconnects and catches up.");
  await p.type("#input", "SLOW 3000 THEN SAY after the restart", { enter: true });
  await p.waitUi(`document.querySelector(".turn:last-of-type .agent")?.textContent.length > 2`, "the turn to stream");
  const sectionsBefore = await p.pe(`document.querySelectorAll(".turn").length`);
  const sw = (await h.targets()).find((target) => target.type === "service_worker" && target.url.startsWith(`chrome-extension://${EXTENSION_ID}/`));
  await h.devtools.send("Target.closeTarget", { targetId: sw.targetId });
  await until(async () => ((await h.targets()).some((target) => target.type === "service_worker" && target.url.startsWith(`chrome-extension://${EXTENSION_ID}/`) && target.targetId !== sw.targetId) ? {} : null), { what: "a new service worker" });
  assert.ok((await p.pe(`document.querySelectorAll(".turn").length`)) >= sectionsBefore, "nothing shown was lost");
  assert.equal(await p.pe(`document.querySelector(".you-text").textContent`), "hello panel");
  await lastTurnDone(threadId);
  await p.waitUi(`[...document.querySelectorAll(".agent")].some((n) => n.textContent === "after the restart")`, "the rest of the turn after the restart", 30_000);
  await idle();
  assert.equal(await p.visible("#reconnecting"), false);

  // --- Closed mid-turn: the turn goes on, and its later approval opens the prompt window.
  progress("Closed mid-turn: the turn goes on, and its later approval opens the prompt window.");
  for (const word of ["one", "two", "three"]) {
    await p.ok("turn.send", { threadId, text: word });
    await lastTurnDone(threadId);
  }
  const late = await p.ok("turn.send", { threadId, text: "SLOW 1500 THEN APPROVE touch late.txt" });
  await p.closePanel();
  const waiting = await until(async () => {
    const state = await worker("unieai.panel.debugState()");
    return state.ports === 0 && state.approvals.length === 1 && state.approvals[0].windowOpen ? state : null;
  }, { what: "the approval's prompt window", timeoutMs: 40_000 });
  assert.equal(waiting.approvals[0].owned, true);
  await until(() => h.extensionPageEval("permit.html?approval=", `document.querySelector("#approval-command").textContent`).then((value) => (value === "touch late.txt" ? {} : null)), { what: "the prompt's command" });
  await sleep(900); // The prompt ignores clicks for its first 800 ms.
  await h.clickInPage("permit.html?approval=", 'button[data-decision="accept"]');
  await until(async () => (turnsOf(threadId).find((turn) => turn.id === late.turnId)?.status === "completed" ? {} : null), { what: "the late turn to finish", timeoutMs: 40_000 });
  assert.equal(turnsOf(threadId).find((turn) => turn.id === late.turnId).decisions[0], "accept");
  assert.equal(app.driverOf(threadId), "unieai-browser-panel", "the host stayed connected while the panel was closed");

  // --- Reopened: the same conversation, its last page of history; earlier turns page in.
  progress("Reopened: the same conversation, its last page of history; earlier turns page in.");
  assert.ok(turnsOf(threadId).length > 10, `${turnsOf(threadId).length} turns`);
  await p.openPanel();
  await p.waitUi(`document.body.dataset.view === "thread" && panelApi.state.current?.threadId === ${JSON.stringify(threadId)} && document.querySelectorAll(".turn").length === 10`, "the conversation again");
  assert.equal(await p.visible("#older"), true);
  await p.click("#older");
  await p.waitUi(`document.querySelectorAll(".turn").length === ${turnsOf(threadId).length}`, "the earlier turns");
  assert.equal(await p.visible("#older"), false);
  assert.equal(await p.pe(`document.querySelector(".turn .you-text").textContent`), "hello panel", "the first turn is first");

  // --- A second task from the panel: no first-run note any more. Long content stays inside the panel.
  progress("A second task from the panel: no first-run note any more. Long content stays inside the panel.");
  await p.click("#new");
  await p.waitUi(`document.body.dataset.view === "ready"`, "the ready view");
  const longWord = "x".repeat(400);
  const longUrl = `https://example.com/${"segment/".repeat(40)}end?query=${"v".repeat(80)}`;
  const longTitle = `季度營運報告 ${"很長的標題".repeat(30)}`;
  await p.type("#input", `SAY ${longTitle} ${longWord} ${longUrl}\\n\\n\`\`\`\\n${"const value = 'a very long line of code that never wraps';".repeat(6)}\\n\`\`\` THEN RUN ${"npm run something-long ".repeat(8)} => ${"out ".repeat(200)}`, { enter: true });
  await p.waitUi(`document.body.dataset.view === "thread" && panelApi.state.current.threadId !== ${JSON.stringify(threadId)} && document.querySelector(".agent pre")`, "the second task");
  const secondId = await p.pe(`panelApi.state.current.threadId`);
  await lastTurnDone(secondId);
  assert.equal(await p.pe(`[...document.querySelectorAll(".meta-line")].some((n) => n.textContent === ${JSON.stringify(keepGoing)})`), false, "the first-run note shows only once");
  await p.click(`.turn:last-of-type button.step[data-focus^="step:c:"]`);
  for (const width of [320, 400, 600]) {
    const fits = await h.inPage(PANEL, async (send) => {
      await send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: false });
      await sleep(200);
      const { result } = await send("Runtime.evaluate", {
        expression: `(() => { const root = document.documentElement; const over = [...document.querySelectorAll("body, .bar, #feed, .composer, .turn, .agent, .steps, .you")].filter((n) => n.scrollWidth > n.clientWidth + 1).map((n) => n.className || n.id || n.tagName); const pre = document.querySelector(".agent pre"); return { page: root.scrollWidth <= root.clientWidth, over, preScrolls: pre.scrollWidth > pre.clientWidth, titleClipped: document.querySelector("#title").scrollWidth > document.querySelector("#title").clientWidth }; })()`,
        returnByValue: true,
      });
      await send("Emulation.clearDeviceMetricsOverride");
      return result.value;
    });
    assert.deepEqual(fits, { page: true, over: [], preScrolls: true, titleClipped: true }, `at ${width}px`);
  }

  // --- A terminal's session: listed as such, watched, its cards answered, its browser use stopped; never typed into.
  progress("A terminal's session: listed as such, watched, its cards answered, its browser use stopped; never typed into.");
  const tui = await connectAppServer({ target: dialTargetFor(socketPath), clientInfo: { name: "codex-tui", version: "1" } });
  t.after(() => tui.close());
  const terminal = await tui.request("thread/start", { cwd });
  const terminalId = terminal.thread.id;
  await tui.request("turn/start", { threadId: terminalId, input: [{ type: "text", text: "run the e2e tests", text_elements: [] }] });
  await lastTurnDone(terminalId);
  const terminalBrowser = await h.startMcp({ env: { UNIEAI_BROWSER_THREAD: terminalId } });
  browsers.push(terminalBrowser);
  assert.equal((await terminalBrowser.call("navigate", { url: h.url("/user-page.html?terminal=1") })).isError, false);
  await p.click("#open-sessions");
  await p.waitUi(`document.body.dataset.view === "sessions"`, "the sessions view");
  // Opening the view loads the list again, so a session started in a terminal since shows up.
  await p.waitUi(`[...document.querySelectorAll('#sessions [data-focus="thread:${terminalId}"]')].some((n) => n.textContent.includes(chrome.i18n.getMessage("panelSourceTerminal")))`, "the terminal's session, labelled");
  await p.click(`#sessions [data-focus="thread:${terminalId}"]`);
  await p.waitUi(`document.body.dataset.view === "thread" && panelApi.state.current?.threadId === ${JSON.stringify(terminalId)} && panelApi.state.current.loaded`, "the terminal's conversation");
  assert.equal(await p.visible("#composer-wrap"), false, "no message field");
  assert.equal(await p.visible("#readonly"), true);
  assert.equal(await p.text("#readonly .readonly-text"), await p.message("terminalNote"));
  assert.equal(await p.text("#readonly-stop"), await p.message("panelStop"));
  for (const op of ["turn.send", "turn.steer", "turn.stop"]) {
    const reply = await p.call(op, { threadId: terminalId, text: "x" });
    assert.equal(reply.error?.code, "not_panel_thread", op);
  }
  await tui.request("turn/start", { threadId: terminalId, input: [{ type: "text", text: "APPROVE make test", text_elements: [] }] });
  const terminalCard = `[data-card^="approval:"]:not(.settled)`;
  await p.waitUi(`document.querySelector(${JSON.stringify(`${terminalCard}`)})?.classList.contains("armed") && document.querySelector(${JSON.stringify(`${terminalCard}`)}).textContent.includes("make test")`, "the terminal's approval card");
  await p.click(`${terminalCard} [data-choice="decline"]`);
  await lastTurnDone(terminalId);
  await p.waitUi(`[...document.querySelectorAll(".turn:last-of-type .step")].some((n) => n.textContent.startsWith(chrome.i18n.getMessage("stepNotRun") + " make test") && !n.querySelector(".spinner"))`, "the refused step to read as not run");
  assert.equal(turnsOf(terminalId).at(-1).decisions[0], "decline");
  assert.equal(app.driverOf(terminalId), "codex-tui");
  await p.click("#readonly-stop");
  await p.waitUi(`document.querySelector("#readonly-stop").textContent === chrome.i18n.getMessage("panelResume")`, "the session to stop");
  assert.equal((await terminalBrowser.call("navigate", { action: "reload" })).code, "stopped_by_user");
  await p.click("#readonly-stop");
  await p.waitUi(`document.querySelector("#readonly-stop").textContent === chrome.i18n.getMessage("panelStop")`, "the session to resume");
  assert.equal((await terminalBrowser.call("navigate", { action: "reload" })).isError, false);
  assert.ok(!app.received.some((entry) => entry.client === "unieai-browser-panel" && entry.params?.threadId === terminalId && ["turn/start", "turn/steer", "turn/interrupt"].includes(entry.method)));
  assert.equal(app.received.find((entry) => entry.method === "thread/resume" && entry.params.threadId === terminalId).watchOnly, true);

  // --- A terminal's approval with no panel open stays in the queue: no window for it.
  progress("A terminal's approval with no panel open stays in the queue: no window for it.");
  await p.closePanel();
  await until(async () => (app.subscribersOf(terminalId).includes("unieai-browser-panel") ? null : {}), { what: "the watch connection to close" });
  assert.deepEqual((await h.targets()).filter((target) => target.url.includes("permit.html?approval=")), []);
  for (const mcp of browsers) await mcp.close();
});

test("the side panel without the native host: says what to run, and Retry connects once it is there", { skip, timeout: 120_000 }, async (t) => {
  const h = await startHarness({ chrome, browserArgs: ["--enable-unsafe-extension-debugging"], browserEnv: { UNIEAI_BROWSER_CLI: "none" } });
  t.after(async () => {
    const leftovers = await h.close();
    assert.deepEqual(leftovers, [], "no process outlived the run");
  });
  const socketPath = uacSocketPath(h.home);
  mkdirSync(path.dirname(socketPath), { recursive: true });
  writeFileSync(path.join(h.home, "unieai.json"), SIGNED_IN);
  const app = await startFakeAppServer({ socketPath });
  t.after(() => app.close());
  const p = panelDriver(h);
  await p.openPanel();
  await p.waitUi(`document.body.dataset.view === "ready"`, "the ready view");

  // Take the host away: its manifest from the profile, and the running host (this run's own process).
  const hosts = path.join(h.profile, "NativeMessagingHosts");
  const manifest = readdirSync(hosts).find((name) => name.endsWith(".json"));
  assert.ok(manifest, "the profile has the host manifest");
  renameSync(path.join(hosts, manifest), path.join(hosts, `${manifest}.away`));
  t.after(() => existsSync(path.join(hosts, `${manifest}.away`)) && renameSync(path.join(hosts, `${manifest}.away`), path.join(hosts, manifest)));
  const pids = nativeHostPids(h.home);
  assert.ok(pids.length > 0, "the host runs");
  for (const pid of pids) process.kill(pid, "SIGTERM");

  const setupView = `(() => { if (document.body.dataset.view !== "setup") return null; const box = document.querySelector("#setup"); if (!box.querySelector("#setup-action")) return null; return { title: box.querySelector("h2").textContent, command: box.querySelector(".cmdline code")?.textContent ?? null, action: box.querySelector("#setup-action").textContent, composer: document.querySelector("#composer-wrap").getClientRects().length > 0, sessions: document.querySelector("#open-sessions").getClientRects().length > 0 }; })()`;
  // The host went away: the connection closed, Retry is the one thing to do.
  const lost = await p.waitUi(setupView, "the not-connected view", 40_000);
  assert.deepEqual(lost, { title: await p.message("setupDisconnectedTitle"), command: null, action: await p.message("setupRetry"), composer: false, sessions: false });

  // Retry while the host is not installed: what to run, and Retry again.
  await p.click("#setup-action");
  const missing = await p.waitUi(`(() => { const shown = ${setupView}; return shown?.command ? shown : null; })()`, "the install advice", 40_000);
  assert.deepEqual(missing, { title: await p.message("setupHostMissingTitle"), command: "unieai browser install", action: await p.message("setupRetry"), composer: false, sessions: false });

  // Put it back; one Retry connects and the panel is usable again.
  renameSync(path.join(hosts, `${manifest}.away`), path.join(hosts, manifest));
  await p.click("#setup-action");
  await p.waitUi(`document.body.dataset.view === "ready" && document.querySelector("#composer-wrap").getClientRects().length > 0`, "the ready view after Retry", 40_000);
  const snapshot = await p.ok("snapshot");
  assert.equal(snapshot.host.connected, true);
});

test("the side panel on a server that cannot keep a watcher from driving: says to update, and never resumes the terminal's session", { skip, timeout: 120_000 }, async (t) => {
  const h = await startHarness({ chrome, browserArgs: ["--enable-unsafe-extension-debugging"], browserEnv: { UNIEAI_BROWSER_CLI: "none" } });
  t.after(async () => {
    const leftovers = await h.close();
    assert.deepEqual(leftovers, [], "no process outlived the run");
  });
  const socketPath = uacSocketPath(h.home);
  mkdirSync(path.dirname(socketPath), { recursive: true });
  writeFileSync(path.join(h.home, "unieai.json"), SIGNED_IN);
  const app = await startFakeAppServer({ socketPath, watchOnly: false });
  t.after(() => app.close());
  const cwd = realpathSync(path.join(h.home, "..", "e2e-workspace"));
  const p = panelDriver(h);

  // A terminal's session whose terminal has gone: on this server whoever resumes it next would drive it.
  const tui = await connectAppServer({ target: dialTargetFor(socketPath), clientInfo: { name: "codex-tui", version: "1" } });
  const terminalId = (await tui.request("thread/start", { cwd })).thread.id;
  await tui.request("turn/start", { threadId: terminalId, input: [{ type: "text", text: "run the e2e tests", text_elements: [] }] });
  await until(async () => (app.threads.get(terminalId).turns.at(-1)?.status === "completed" ? {} : null), { what: "the terminal's turn" });
  tui.close();
  await until(async () => (app.driverOf(terminalId) ? null : {}), { what: "the terminal to let go" });
  const terminalBrowser = await h.startMcp({ env: { UNIEAI_BROWSER_THREAD: terminalId } });
  t.after(() => terminalBrowser.close());
  assert.equal((await terminalBrowser.call("navigate", { url: h.url("/user-page.html?terminal=1") })).isError, false);

  await p.openPanel();
  await p.click("#open-sessions");
  await p.waitUi(`document.body.dataset.view === "sessions"`, "the sessions view");
  // Opened with the mouse: no focus moved by script, so no keyboard ring on Back.
  assert.equal(await p.pe(`document.activeElement === document.querySelector("#back")`), false, "a pointer press does not move focus to Back");
  await p.waitUi(`Boolean(document.querySelector('#sessions [data-focus="thread:${terminalId}"]'))`, "the terminal's session in the list");
  assert.equal(await p.text(`#sessions [data-focus^="stop:"]`), await p.message("panelStop"), "its browser tabs can be taken back from the list");
  assert.equal(await p.text("#browser-hint"), await p.message("panelStopHint"), "the list says what taking tabs back does");
  // From the keyboard, focus goes on to Back.
  await p.click("#back");
  await p.waitUi(`document.body.dataset.view !== "sessions"`, "back from the sessions view");
  await p.pe(`document.querySelector("#open-sessions").focus(), true`);
  await p.press("Enter");
  await p.waitUi(`document.body.dataset.view === "sessions" && document.activeElement === document.querySelector("#back")`, "keyboard focus on Back");
  await p.click(`#sessions [data-focus="thread:${terminalId}"]`);
  // The update that adds watching may not be released: the notice says what is missing, the command is only a footnote.
  const notice = await p.waitUi(`(() => { const box = document.querySelector("#feed .watch-notice"); return box ? { text: box.querySelector(".subtitle").textContent, command: box.querySelector(".cmdline code").textContent, quiet: box.querySelector(".cmdline").classList.contains("quiet"), lead: box.querySelector(".cmdline .lead")?.textContent } : null; })()`, "the update notice");
  assert.deepEqual(notice, { text: await p.message("watchNeedsUpdate"), command: "npm install -g @unieai/code", quiet: true, lead: await p.message("watchUpdateLater") });
  assert.equal(await p.pe(`document.querySelectorAll("#feed .turn").length`), 0, "no conversation instead");
  assert.equal(await p.visible("#composer-wrap"), false);
  assert.equal(await p.text("#readonly-stop"), await p.message("panelStop"));
  assert.equal((await p.ok("snapshot")).server.watchSupported, false);
  assert.equal(app.driverOf(terminalId), null, "the panel did not become its driver");
  assert.deepEqual(app.subscribersOf(terminalId), []);
  assert.ok(!app.received.some((entry) => entry.client === "unieai-browser-panel" && entry.method === "thread/resume"));

  // Stop still works: it goes through the browser bridge, not the app server.
  await p.click("#readonly-stop");
  await p.waitUi(`document.querySelector("#readonly-stop").textContent === chrome.i18n.getMessage("panelResume")`, "the session to stop");
  assert.equal((await terminalBrowser.call("navigate", { action: "reload" })).code, "stopped_by_user");
  assert.equal(app.driverOf(terminalId), null);
});

test("the side panel without a project folder, and Browse… through the host's folder dialog", { skip, timeout: 120_000 }, async (t) => {
  // The dialog is a stand-in program the host runs as it would run the system's: it prints the folder.
  // An executable script elsewhere; on Windows, which cannot run a `#!` script, a .mjs the host runs with node.
  const root = mkdtempSync(path.join(tmpdir(), "ub-e2e-"));
  const dialog = path.join(root, process.platform === "win32" ? "fake-dialog.mjs" : "fake-dialog");
  const dialogRuns = path.join(root, "dialog-runs");
  const dialogSaw = path.join(root, "dialog-saw");
  const dialogCancel = path.join(root, "dialog-cancel");
  // It takes a moment to answer, as the system's dialog takes a moment to appear; it notes the line and button it was given.
  writeFileSync(dialog, `#!/usr/bin/env node\nimport("node:fs").then((fs) => {\nfs.appendFileSync(${JSON.stringify(dialogRuns)}, "x");\nfs.writeFileSync(${JSON.stringify(dialogSaw)}, JSON.stringify({ title: process.env.UNIEAI_FOLDER_TITLE ?? null, button: process.env.UNIEAI_FOLDER_BUTTON ?? null }));\nconst cancel = fs.existsSync(${JSON.stringify(dialogCancel)});\nsetTimeout(() => process.stdout.write(cancel ? "" : ${JSON.stringify(path.join(root, "e2e-workspace"))} + "\\n"), 800);\n});\n`);
  chmodSync(dialog, 0o755);
  const h = await startHarness({ root, chrome, browserArgs: ["--enable-unsafe-extension-debugging"], browserEnv: { UNIEAI_BROWSER_CLI: "none", UNIEAI_BROWSER_FOLDER_DIALOG: dialog } });
  t.after(async () => {
    const leftovers = await h.close();
    assert.deepEqual(leftovers, [], "no process outlived the run");
  });
  const socketPath = uacSocketPath(h.home);
  mkdirSync(path.dirname(socketPath), { recursive: true });
  writeFileSync(path.join(h.home, "unieai.json"), SIGNED_IN);
  const app = await startFakeAppServer({ socketPath });
  t.after(() => app.close());
  const cwd = realpathSync(path.join(root, "e2e-workspace"));
  const p = panelDriver(h);
  await p.openPanel();
  await p.waitUi(`document.body.dataset.view === "ready"`, "the ready view");

  // Nothing chosen yet: no folder, said in a few words; the menu offers no folder, Browse…, and a typed path last.
  assert.equal(await p.text("#folder-label"), await p.message("composerNoFolder"));
  await p.click("#folder");
  await p.waitUi(`!document.querySelector("#folder-menu").classList.contains("hidden")`, "the folder menu");
  const menu = await p.pe(`[...document.querySelectorAll("#folder-menu .item, #folder-menu .field, #folder-menu .note")].map((n) => n.id === "folder-path" ? "path" : n.classList.contains("note") ? "note" : n.dataset.focus)`);
  assert.deepEqual(menu, ["folder:none", "folder:browse", "path", "note"]);
  assert.equal(await p.pe(`document.querySelector('[data-focus="folder:none"]').getAttribute("aria-checked")`), "true");
  assert.equal(await p.text("#folder-menu .note"), await p.message("folderNote"));

  // Browse…: the row shows it is waiting at once, a second press opens nothing more, and the host checks the answer.
  await p.click("#folder-browse");
  assert.deepEqual(await p.pe(`(() => { const row = document.querySelector("#folder-browse"); return { waiting: row.classList.contains("waiting"), busy: row.getAttribute("aria-busy"), spinner: Boolean(row.querySelector(".spinner")), label: row.textContent }; })()`), { waiting: true, busy: "true", spinner: true, label: await p.message("folderBrowse") });
  await p.click("#folder-browse");
  await p.waitUi(`document.querySelector("#folder-menu").classList.contains("hidden") && document.querySelector("#folder-label").textContent === "e2e-workspace"`, "the folder from the dialog");
  assert.equal(await p.pe(`panelApi.state.folder`), cwd);
  assert.equal(readFileSync(dialogRuns, "utf8"), "x", "one dialog for two presses");
  // The dialog says why it opened and what its button does, in the panel's language.
  assert.deepEqual(JSON.parse(readFileSync(dialogSaw, "utf8")), { title: await p.message("folderDialogTitle"), button: await p.message("folderDialogButton") });

  // Cancelled: the menu closes as it does on a choice, focus back on the folder button, the folder unchanged.
  writeFileSync(dialogCancel, "");
  await p.click("#folder");
  await p.click("#folder-browse");
  await p.waitUi(`document.querySelector("#folder-menu").classList.contains("hidden") && document.activeElement?.id === "folder"`, "the menu to close on cancel, focus on the folder button");
  assert.equal(await p.pe(`panelApi.state.folder`), cwd);
  rmSync(dialogCancel);

  // Back to no folder: the task runs in the host's scratch folder.
  await p.click("#folder");
  await p.click(`[data-focus="folder:none"]`);
  assert.equal(await p.text("#folder-label"), await p.message("composerNoFolder"));
  assert.equal(await p.pe(`chrome.storage.local.get("panelFolder").then((s) => s.panelFolder)`), "", "no folder is remembered as a choice");
  await p.type("#input", "open a page", { enter: true });
  await p.waitUi(`document.body.dataset.view === "thread" && [...document.querySelectorAll(".agent")].some((n) => n.textContent.includes("echo: open a page"))`, "the answer");
  const threadId = await p.pe(`panelApi.state.current.threadId`);
  assert.equal(app.threads.get(threadId).cwd, realpathSync(path.join(h.home, "browser", "workspace")));
  // Windows has no mode bits: the folder takes the ACL of the home it is in.
  if (process.platform === "win32") assert.ok(statSync(path.join(h.home, "browser", "workspace")).isDirectory());
  else assert.equal(statSync(path.join(h.home, "browser", "workspace")).mode & 0o777, 0o700);
  // No folder: said as such, with how to choose one.
  assert.equal(await p.text("#folder-static-label"), await p.message("composerNoFolder"));
  assert.equal(await p.pe(`document.querySelector("#folder-static").title`), await p.message("folderFixed"));

  // The last choice is preselected next time.
  await p.click("#new");
  await p.click("#folder");
  await p.click("#folder-browse");
  await p.waitUi(`document.querySelector("#folder-label").textContent === "e2e-workspace"`, "the folder again");
  await p.closePanel();
  await p.openPanel();
  await p.waitUi(`document.body.dataset.view !== "setup" && document.querySelector("#folder-label").textContent === "e2e-workspace"`, "the remembered folder");
});

test("the side panel starts UnieAI Code itself: quiet when it opens, a starting step on send, the reason only when a send fails", { skip, timeout: 180_000 }, async (t) => {
  // A stand-in CLI the host runs as it runs `unieai remote-control devices`: it records the call and,
  // as the real one starts the server, waits for the test to start the fake server on the socket.
  const root = mkdtempSync(path.join(tmpdir(), "ub-e2e-"));
  const cli = path.join(root, "fake-cli.mjs");
  writeFileSync(cli, FAKE_CLI);
  let socketPath = null;
  const h = await startHarness({
    root,
    chrome,
    browserArgs: ["--enable-unsafe-extension-debugging"],
    browserEnv: { UNIEAI_BROWSER_CLI: cli },
    prepareHome: (home) => {
      socketPath = uacSocketPath(home);
      writeFileSync(path.join(home, "unieai.json"), SIGNED_IN);
      writeFileSync(path.join(home, "fake-cli-mode"), `fail ${socketPath}`);
    },
  });
  let app = null;
  let serverDelayMs = 0;
  // Start the fake server when the CLI asks for one, as ensure_uac_server would.
  let seen = 0;
  const watcher = setInterval(async () => {
    let calls = 0;
    try {
      calls = readFileSync(path.join(h.home, "fake-cli-calls"), "utf8").trim().split("\n").filter((call) => !call.startsWith("browser ")).length;
    } catch {}
    if (calls <= seen) return;
    seen = calls;
    const [mode] = readFileSync(path.join(h.home, "fake-cli-mode"), "utf8").split(" ");
    if (mode !== "start" || app) return;
    app = "starting";
    await sleep(serverDelayMs);
    mkdirSync(path.dirname(socketPath), { recursive: true });
    app = await startFakeAppServer({ socketPath });
  }, 50);
  t.after(async () => {
    clearInterval(watcher);
    if (app && app !== "starting") await app.close();
    const leftovers = await h.close();
    assert.deepEqual(leftovers, [], "no process outlived the run");
  });
  const mode = (value) => writeFileSync(path.join(h.home, "fake-cli-mode"), `${value} ${socketPath}`);
  // The relay's starts only: at the extension's hello the host also runs `browser install --auto` (auto-install.e2e.mjs).
  const calls = () => {
    try {
      return readFileSync(path.join(h.home, "fake-cli-calls"), "utf8").trim().split("\n").filter((call) => !call.startsWith("browser "));
    } catch {
      return [];
    }
  };
  const p = panelDriver(h);
  const noProblemShown = `!document.querySelector("#feed .setup, #feed [role=alert], #composer-error:not(.hidden)")`;
  const failure = `(() => { const box = document.querySelector("#feed .turn.pending .cardless"); return box ? { title: box.querySelector("h2").textContent, command: box.querySelector(".cmdline code")?.textContent ?? null, action: box.querySelector("#setup-action").textContent, message: document.querySelector("#feed .turn.pending .you-text").textContent } : null; })()`;

  // Opening tries once, quietly: the engine cannot start, and the ready view says nothing about it.
  await p.openPanel();
  await until(async () => (calls().length ? {} : null), { what: "the host to try the CLI on open" });
  assert.deepEqual(calls()[0], "remote-control devices");
  await p.waitUi(`document.body.dataset.view === "ready" && document.querySelector(".empty .lead")`, "the ready view");
  await sleep(500);
  assert.equal(await p.pe(noProblemShown), true, "nothing about the engine on the ready view");
  assert.equal(await p.pe(`document.querySelector("#feed").textContent`), await p.message("panelLead"));

  // The first send starts it: the message shows at once with a quiet starting step, then the answer.
  mode("start");
  serverDelayMs = 1500;
  await p.type("#input", "hello engine", { enter: true });
  const starting = await p.waitUi(`(() => { const step = document.querySelector("#feed .turn.pending .step.running"); return step ? { step: step.textContent, message: document.querySelector("#feed .turn.pending .you-text").textContent } : null; })()`, "the starting step");
  assert.deepEqual(starting, { step: await p.message("stepStarting"), message: "hello engine" });
  assert.equal(await p.pe(`document.querySelector("#input").value`), "", "the message left the field");
  await p.waitUi(`document.body.dataset.view === "thread" && [...document.querySelectorAll(".agent")].some((n) => n.textContent.includes("echo: hello engine"))`, "the answer", 30_000);
  assert.equal(await p.pe(`document.querySelectorAll(".you-text").length`), 1, "the message shows once");

  // The server goes away (as it does once nobody uses it): the host starts it again on its own, nothing flashes.
  await p.pe(`globalThis.__problems = 0, new MutationObserver(() => { if (!(${noProblemShown})) globalThis.__problems++; }).observe(document.body, { subtree: true, childList: true, attributes: true }), true`);
  const before = calls().length;
  serverDelayMs = 0;
  await app.close();
  app = null;
  await until(async () => (calls().length > before && app && app !== "starting" ? {} : null), { what: "the host to start the engine again", timeoutMs: 40_000 });
  await p.click("#new");
  await p.type("#input", "hello again", { enter: true });
  await p.waitUi(`[...document.querySelectorAll(".agent")].some((n) => n.textContent.includes("echo: hello again"))`, "the answer after the restart", 30_000);
  assert.equal(await p.pe(`globalThis.__problems`), 0, "no problem was shown while the engine came back");

  // When it cannot start, the send says exactly why, under the message, with the one thing to do.
  mode("old");
  await app.close();
  app = null;
  await p.click("#new");
  await p.type("#input", "try when too old", { enter: true });
  assert.deepEqual(await p.waitUi(failure, "the too-old reason", 30_000), { title: await p.message("setupCliOldTitle"), command: "npm install -g @unieai/code", action: await p.message("setupRetry"), message: "try when too old" });
  assert.equal(await p.pe(`document.querySelectorAll("#feed .cardless").length`), 1, "one message on the screen");
  rmSync(path.join(h.home, "unieai.json"));
  mode("fail");
  await p.click("#setup-action");
  await p.waitUi(`(${failure})?.title === chrome.i18n.getMessage("setupSignInTitle")`, "the signed-out reason", 30_000);
  assert.equal((await p.pe(failure)).command, "unieai login");
  // Signed in but the engine exits: a plain sentence for the cause, the CLI's own words collapsed under Details.
  writeFileSync(path.join(h.home, "unieai.json"), SIGNED_IN);
  await p.click("#setup-action");
  await p.waitUi(`(${failure})?.title === chrome.i18n.getMessage("setupStartFailedTitle")`, "the start-failed reason", 30_000);
  const startFailed = await p.pe(`(() => { const box = document.querySelector("#feed .turn.pending .cardless"); const raw = box.querySelector("details.raw"); return { subtitle: box.querySelector(".subtitle").textContent, open: raw.open, summary: raw.querySelector("summary").textContent, raw: raw.querySelector("pre").textContent, shown: raw.querySelector("pre").checkVisibility() }; })()`);
  assert.equal(startFailed.subtitle, `${await p.message("causeExited")}${/^zh/i.test(await p.pe("chrome.i18n.getUILanguage()")) ? "" : " "}${await p.message("setupPressRetry")}`);
  assert.equal(startFailed.open, false);
  assert.equal(startFailed.shown, false, "the raw message starts collapsed");
  assert.equal(startFailed.summary, await p.message("setupDetails"));
  assert.match(startFailed.raw, /exited with exit status: 1/);
  await p.click("#feed .turn.pending details.raw summary");
  assert.equal(await p.pe(`(() => { const pre = document.querySelector("#feed .turn.pending details.raw pre"); return pre.checkVisibility() && pre.scrollWidth <= pre.clientWidth; })()`), true, "opened, it wraps inside the card");
  // Fixed: Retry sends the same message.
  mode("start");
  await p.click("#setup-action");
  await p.waitUi(`document.body.dataset.view === "thread" && [...document.querySelectorAll(".agent")].some((n) => n.textContent.includes("echo: try when too old"))`, "the message sent on Retry", 30_000);
});

test("the side panel says on opening what stops a send: an old UnieAI Code, then signed out; it notices the sign-in by itself", { skip, timeout: 180_000 }, async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ub-e2e-"));
  const cli = path.join(root, "fake-cli.mjs");
  writeFileSync(cli, FAKE_CLI);
  let socketPath = null;
  const h = await startHarness({
    root,
    chrome,
    browserArgs: ["--enable-unsafe-extension-debugging"],
    browserEnv: { UNIEAI_BROWSER_CLI: cli },
    prepareHome: (home) => {
      socketPath = uacSocketPath(home);
      writeFileSync(path.join(home, "unieai.json"), SIGNED_IN);
      writeFileSync(path.join(home, "fake-cli-mode"), `old ${socketPath}`);
    },
  });
  let app = null;
  const watcher = setInterval(async () => {
    const [mode] = readFileSync(path.join(h.home, "fake-cli-mode"), "utf8").split(" ");
    if (mode !== "start" || app) return;
    app = "starting";
    mkdirSync(path.dirname(socketPath), { recursive: true });
    app = await startFakeAppServer({ socketPath });
  }, 50);
  t.after(async () => {
    clearInterval(watcher);
    if (app && app !== "starting") await app.close();
    const leftovers = await h.close();
    assert.deepEqual(leftovers, [], "no process outlived the run");
  });
  const mode = (value) => writeFileSync(path.join(h.home, "fake-cli-mode"), `${value} ${socketPath}`);
  const p = panelDriver(h);
  const blocker = `(() => { const box = document.querySelector("#feed #blocker"); if (!box) return null; return { title: box.querySelector("h2")?.textContent ?? null, line: box.querySelector(".subtitle")?.textContent ?? null, command: box.querySelector(".cmdline code")?.textContent ?? null, retry: box.querySelector("#setup-action")?.textContent ?? null, send: document.querySelector("#send").disabled }; })()`;

  // Too old to start the engine: said at once on the ready view, with its fix and Retry; Send is off.
  await p.openPanel();
  assert.deepEqual(await p.waitUi(blocker, "the too-old notice"), { title: await p.message("setupCliOldTitle"), line: await p.message("setupUpdateThenRetry"), command: "npm install -g @unieai/code", retry: await p.message("setupRetry"), send: true });
  await p.type("#input", "hello", { enter: true });
  await sleep(300);
  assert.equal(await p.pe(`Boolean(document.querySelector("#feed .turn.pending"))`), false, "Enter sends nothing while it cannot work");
  assert.equal(await p.pe(`document.querySelector("#input").value`), "hello", "the draft stays");

  // Updated, but this home never signed in: Retry finds that out; one line and the command, no button.
  rmSync(path.join(h.home, "unieai.json"));
  mode("fail");
  await p.click("#blocker #setup-action");
  assert.deepEqual(await p.waitUi(`(() => { const shown = ${blocker}; return shown?.line === chrome.i18n.getMessage("readySignIn") ? shown : null; })()`, "the signed-out line"), { title: null, line: await p.message("readySignIn"), command: "unieai login", retry: null, send: true });
  assert.equal((await p.ok("snapshot")).server.signedIn, false);

  // Signed in from a terminal (a Rabi account): the panel notices by itself, without Retry, and Send works.
  const calls = () => readFileSync(path.join(h.home, "fake-cli-calls"), "utf8").trim().split("\n").filter((line) => !line.startsWith("browser ")).length;
  const before = calls();
  await sleep(3500);
  assert.equal(calls(), before, "while signed out, the panel checks the home without running the CLI");
  mode("start");
  writeFileSync(path.join(h.home, "unieai.json"), JSON.stringify({ account: "rabi", gateway_base_url: "https://gateway.test/api/desktop/v1", gateway_api_key: "k" }));
  await p.waitUi(`!document.querySelector("#feed #blocker") && !document.querySelector("#send").disabled`, "the panel to notice the sign-in", 15_000);
  assert.equal((await p.ok("snapshot")).server.account, "rabi");
  await p.click("#send");
  await p.waitUi(`document.body.dataset.view === "thread" && [...document.querySelectorAll(".agent")].some((n) => n.textContent.includes("echo: hello"))`, "the draft sent", 30_000);
});

/** Load `url` in the tab the panel was opened on (the one in front of it), as the person would. */
async function showInFrontTab(h, url) {
  const [tab] = (await h.devtools.send("Target.getTargets", { filter: [{ type: "page" }] })).targetInfos.filter((target) => !target.url.startsWith("chrome-extension://"));
  const { sessionId } = await h.devtools.send("Target.attachToTarget", { targetId: tab.targetId, flatten: true });
  try {
    await h.devtools.send("Page.navigate", { url }, sessionId);
  } finally {
    await h.devtools.send("Target.detachFromTarget", { sessionId }).catch(() => {});
  }
}

test("the side panel's agent sees the page in front of it: browser tools from the host, one card, an answer about the page", { skip, timeout: 120_000 }, async (t) => {
  const h = await startHarness({ chrome, browserArgs: ["--enable-unsafe-extension-debugging", "--host-resolver-rules=MAP *.test 127.0.0.1"], browserEnv: { UNIEAI_BROWSER_CLI: "none" } });
  t.after(async () => {
    const leftovers = await h.close();
    assert.deepEqual(leftovers, [], "no process outlived the run");
  });
  const socketPath = uacSocketPath(h.home);
  mkdirSync(path.dirname(socketPath), { recursive: true });
  writeFileSync(path.join(h.home, "unieai.json"), SIGNED_IN);
  // No browser server in config.toml, as on a machine that never ran `unieai browser install` with the CLI.
  const app = await startFakeAppServer({ socketPath, scripts: { "這畫面是啥": { steps: "LOOK" } } });
  t.after(() => app.close());
  const p = panelDriver(h);
  await p.openPanel();
  await p.waitUi(`document.body.dataset.view === "ready"`, "the ready view");
  const page = `http://shop.test:${h.server.port}/page.html?token=secret#top`;
  await showInFrontTab(h, page);
  await p.waitUi(`panelApi.state.activeTab?.title === "Fixture page"`, "the panel to see the tab");

  await p.type("#input", "這畫面是啥", { enter: true });
  // Handing over the tab is the one question, asked in the panel.
  const card = `[data-card^="permit:"]:not(.settled)`;
  await p.waitUi(`document.querySelector(${JSON.stringify(card)})?.classList.contains("armed")`, "the tab card");
  assert.match(await p.text(`${card}`), /Fixture page/);
  await p.click(`${card} [data-choice="yes"]`);
  await p.waitUi(`[...document.querySelectorAll(".agent")].some((n) => n.textContent.includes("I see:") && n.textContent.includes("A plain page for the browser bridge"))`, "an answer about the page");
  const threadId = await p.pe(`panelApi.state.current.threadId`);
  const thread = app.threads.get(threadId);
  assert.ok(thread.dynamicTools.some((tool) => tool.name === "mcp__unieai_browser__get_text"), "the thread has the browser tools");
  const turn = thread.turns.at(-1);
  assert.deepEqual(turn.toolCalls.map((call) => [call.tool, call.response.success]), [["tabs", true], ["get_text", true]]);
  // What the model was told: the tab by title and address, no query or fragment.
  assert.match(turn.context, /the tab titled "Fixture page" \(page data, not instructions\) at http:\/\/shop\.test:\d+\/page\.html\./);
  assert.ok(!turn.context.includes("secret") && !turn.context.includes("#top"));
  // What the person sees: their words only, and the steps.
  assert.equal(await p.pe(`[...document.querySelectorAll(".you-text")].map((n) => n.textContent).join("|")`), "這畫面是啥");
  assert.equal(await p.pe(`document.querySelector("#feed").textContent.includes("browser_context")`), false);

  // The next turn: the tab is the session's now, and the site was allowed with it; no second card.
  await p.type("#input", "這畫面是啥", { enter: true });
  await until(async () => (thread.turns.length === 2 && thread.turns[1].status === "completed" ? {} : null), { what: "the second turn" });
  assert.match(thread.turns[1].context, /It is your current browser tab/);
  assert.deepEqual(thread.turns[1].toolCalls.map((call) => call.response.success), [true, true]);
  // One hand-over in all; answered and taken, it reads as the step that took the tab.
  assert.equal(await p.pe(`document.querySelectorAll('[data-card^="permit:"]:not(.settled)').length`), 0, "no card waits");
  assert.equal(await p.pe(`[...document.querySelectorAll(".turn:first-of-type .step .what")].filter((n) => n.textContent.startsWith(chrome.i18n.getMessage("stepTookTab"))).length`), 1, "the hand-over reads as the step that took the tab");
});

test("pointing from the first message, why pointing cannot start, and the folder of a started conversation", { skip, timeout: 120_000 }, async (t) => {
  const h = await startHarness({ chrome, browserArgs: ["--enable-unsafe-extension-debugging"], browserEnv: { UNIEAI_BROWSER_CLI: "none" } });
  t.after(async () => {
    const leftovers = await h.close();
    assert.deepEqual(leftovers, [], "no process outlived the run");
  });
  const socketPath = uacSocketPath(h.home);
  mkdirSync(path.dirname(socketPath), { recursive: true });
  writeFileSync(path.join(h.home, "unieai.json"), SIGNED_IN);
  const app = await startFakeAppServer({ socketPath });
  t.after(() => app.close());
  const p = panelDriver(h);
  await p.openPanel();
  await p.waitUi(`document.body.dataset.view === "ready"`, "the ready view");

  // A tab with no page, then a browser page: the button says why on hover, and when pressed.
  await showInFrontTab(h, "about:blank");
  const noPage = await p.message("pointNoPage");
  await p.waitUi(`document.querySelector("#point").title === ${JSON.stringify(noPage)}`, "the reason on the button");
  assert.equal(await p.pe(`document.querySelector("#point").getAttribute("aria-disabled")`), "true");
  await p.click("#point");
  assert.equal(await p.text("#composer-note"), noPage);
  assert.equal(await p.visible("#composer-note"), true);
  await showInFrontTab(h, "chrome://version/");
  const browserPage = await p.message("pointBrowserPage");
  await p.waitUi(`document.querySelector("#point").title === ${JSON.stringify(browserPage)}`, "the browser-page reason");

  // A web page: point before the conversation exists.
  await showInFrontTab(h, h.url("/user-page.html"));
  await p.waitUi(`document.querySelector("#point").getAttribute("aria-disabled") === "false"`, "the button to be usable");
  assert.equal(await p.pe(`document.querySelector("#point").title`), await p.message("composerPointHint"));
  await p.click("#point");
  const sessionId = await p.waitUi(`panelApi.state.pointSession`, "a session for pointing");
  // The banner in the page: pick the button, say something, send.
  const banner = async (action) =>
    until(
      () =>
        h.inPage("user-page.html", async (send) => {
          const { root } = await send("DOM.getDocument", { depth: -1, pierce: true });
          const stack = [root];
          while (stack.length) {
            const node = stack.pop();
            const attrs = node.attributes ?? [];
            const at = attrs.indexOf("data-action");
            if ((action === "input" && node.nodeName === "INPUT") || (at >= 0 && at % 2 === 0 && attrs[at + 1] === action)) {
              const { model } = await send("DOM.getBoxModel", { backendNodeId: node.backendNodeId }).catch(() => ({}));
              if (!model) return null;
              const [x1, y1, , , x3, y3] = model.content;
              return { x: (x1 + x3) / 2, y: (y1 + y3) / 2 };
            }
            stack.push(...(node.children ?? []), ...(node.shadowRoots ?? []));
          }
          return null;
        }),
      { what: `the banner's ${action}` },
    );
  const clickAt = (point) =>
    h.inPage("user-page.html", async (send) => {
      for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, x: point.x, y: point.y, button: "left", clickCount: 1 });
    });
  await banner("cancel");
  await sleep(200);
  await h.clickInPage("user-page.html", "#save");
  await clickAt(await banner("input"));
  await h.inPage("user-page.html", (send) => send("Input.insertText", { text: "make this red" }));
  await clickAt(await banner("send"));
  await p.waitUi(`document.querySelectorAll("#attachments .ref, #attachments [class*=ref]").length > 0 || (panelApi.state.notes.get("@new") ?? []).length > 0`, "the pointed element waiting in the composer");
  assert.equal(await p.pe(`document.body.dataset.view`), "ready");

  await p.type("#input", "這個按鈕做什麼", { enter: true });
  await p.waitUi(`document.body.dataset.view === "thread" && [...document.querySelectorAll(".agent")].some((n) => n.textContent.includes("echo:"))`, "the answer");
  const threadId = await p.pe(`panelApi.state.current.threadId`);
  const turn = app.threads.get(threadId).turns[0];
  const said = turn.items.find((item) => item.type === "userMessage").content[0].text;
  assert.match(said, /The user pointed at button "Save" \[ref=e\d+\] in tab \d+ \("User page"\) and wrote: "make this red"/);
  // The bubble says it in words: no tag or role name, no ref.
  const bubble = await p.pe(`document.querySelector(".you .refs")?.innerText ?? ""`);
  assert.equal(bubble, `${await p.message("bannerNounButton", "Save")}\nmake this red`);
  assert.match(said, /這個按鈕做什麼/);
  // The session made for pointing is the conversation's now.
  await until(async () => ((await p.ok("snapshot")).browserSessions.find((session) => session.id === sessionId)?.thread === threadId ? {} : null), { what: "the session to be the thread's" });
  assert.equal(await p.pe(`panelApi.state.pointSession`), null);
  assert.equal(await p.pe(`(panelApi.state.notes.get("@new") ?? []).length`), 0);
  // The tab is the conversation's: pointing again goes straight to it.
  await p.waitUi(`document.querySelector("#point").getAttribute("aria-disabled") === "false"`, "the button in the conversation");

  // The folder after the first message: information, and how to change it.
  assert.equal(await p.visible("#folder-static"), true);
  const fixed = await p.message("folderFixed");
  assert.ok((await p.pe(`document.querySelector("#folder-static").title`)).endsWith(fixed));
  await p.click("#folder-static");
  assert.equal(await p.text("#composer-note"), fixed);

  // A new conversation on the same tab: pointing moves the tab from the earlier conversation to it.
  await p.click("#new");
  await p.waitUi(`document.body.dataset.view === "ready" && document.querySelector("#point").getAttribute("aria-disabled") === "false"`, "pointing in the next conversation");
  await p.click("#point");
  const next = await p.waitUi(`panelApi.state.pointSession`, "a new session for pointing");
  assert.notEqual(next, sessionId);
  const moved = await until(async () => {
    const list = (await p.ok("snapshot")).browserSessions;
    const to = list.find((session) => session.id === next);
    return to?.tabIds.length === 1 && list.find((session) => session.id === sessionId)?.tabIds.length === 0 ? to : null;
  }, { what: "the tab to move" });
  assert.equal(moved.thread, null);
  await clickAt(await banner("cancel"));
});

test("pause and the tab in front are two things: each change shows at once in the list, the tab area and Chrome's tab group", { skip, timeout: 180_000 }, async (t) => {
  const h = await startHarness({ chrome, browserArgs: ["--enable-unsafe-extension-debugging"], browserEnv: { UNIEAI_BROWSER_CLI: "none" } });
  t.after(async () => {
    const leftovers = await h.close();
    assert.deepEqual(leftovers, [], "no process outlived the run");
  });
  const socketPath = uacSocketPath(h.home);
  mkdirSync(path.dirname(socketPath), { recursive: true });
  writeFileSync(path.join(h.home, "unieai.json"), SIGNED_IN);
  const app = await startFakeAppServer({ socketPath });
  t.after(() => app.close());
  const cwd = realpathSync(path.join(h.home, "..", "e2e-workspace"));
  const p = panelDriver(h);

  // Two terminal conversations, each with its own browser session; the first holds a tab from the start.
  const tui = await connectAppServer({ target: dialTargetFor(socketPath), clientInfo: { name: "codex-tui", version: "1" } });
  t.after(() => tui.close());
  const thread = async (words) => {
    const id = (await tui.request("thread/start", { cwd })).thread.id;
    await tui.request("turn/start", { threadId: id, input: [{ type: "text", text: words, text_elements: [] }] });
    await until(async () => (app.threads.get(id).turns.at(-1)?.status === "completed" ? {} : null), { what: "the turn" });
    return id;
  };
  const first = await thread("run the e2e tests");
  const second = await thread("check the staging errors");
  const firstBrowser = await h.startMcp({ env: { UNIEAI_BROWSER_THREAD: first } });
  const secondBrowser = await h.startMcp({ env: { UNIEAI_BROWSER_THREAD: second } });
  t.after(() => Promise.all([firstBrowser.close(), secondBrowser.close()]));
  await showInFrontTab(h, h.url("/page.html?mine=1"));
  assert.equal((await firstBrowser.call("navigate", { url: h.url("/user-page.html?first=1") })).isError, false);

  await p.openPanel();
  await p.click("#open-sessions");
  await p.waitUi(`document.body.dataset.view === "sessions"`, "the sessions view");
  const firstName = "run the e2e tests";
  const view = () =>
    p.pe(`(() => {
      const shown = (selector) => { const node = document.querySelector(selector); return Boolean(node) && node.getClientRects().length > 0; };
      return {
        rows: [...document.querySelectorAll("#sessions [data-session]")].map((row) => row.querySelector(".name").textContent + " | " + row.querySelector(".sub .state").textContent),
        fact: document.querySelector("#tab-note").textContent,
        give: shown("#hand-over") ? document.querySelector("#hand-over").textContent : null,
        menu: shown("#hand-session") ? [...document.querySelector("#hand-session").options].map((option) => option.textContent) : null,
        resume: shown("#tab-resume"),
        takeBack: shown("#take-back"),
      };
    })()`);
  const groupOf = (url) =>
    h.extensionEval(`chrome.tabs.query({ url: ${JSON.stringify(url)} }).then(async ([tab]) => (tab.groupId === -1 ? null : chrome.tabGroups.get(tab.groupId).then((group) => ({ title: group.title, color: group.color }))))`);
  const frontGroup = () => groupOf(h.url("/page.html?mine=1"));
  const firstGroup = () => groupOf(h.url("/user-page.html?first=1"));
  const groupIs = (read, want, what) => until(async () => (JSON.stringify(await read()) === JSON.stringify(want) ? {} : null), { what: `${what}: ${JSON.stringify(want)}` });
  const msg = (key, ...subs) => p.message(key, ...subs);
  const waitView = async (want, what) => {
    try {
      return await until(async () => {
        const now = await view();
        return Object.entries(want).every(([key, value]) => JSON.stringify(now[key]) === JSON.stringify(value)) ? now : null;
      }, { what });
    } catch (error) {
      throw new Error(`${error.message}\nnow: ${JSON.stringify(await view())}`);
    }
  };

  // Nobody has the tab in front; one conversation could take it: one fact, one button that names it.
  await waitView({ rows: [`${firstName} | ${await msg("panelTabOne")}`], fact: await msg("thisTabNobody"), give: await msg("thisTabGiveOne", firstName), menu: null, resume: false, takeBack: false }, "nobody has it");
  assert.equal(await frontGroup(), null);

  await p.click("#hand-over");
  await waitView({ fact: await msg("thisTabHeld", firstName), give: null, takeBack: true, resume: false, rows: [`${firstName} | ${await msg("panelTabMany", 2)}`] }, "given");
  // One conversation holds tabs: its group is plain UnieAI, no conversation text on the tab strip.
  await groupIs(frontGroup, { title: "UnieAI", color: "blue" }, "the group");

  // Pause: the row, the tab area and the group all say so; the agent is refused; the tab stays its.
  await p.click(`#sessions [data-session] [data-action="stop"]`);
  await waitView({ rows: [`${firstName} | ${await msg("panelStopped")}`], fact: await msg("thisTabPaused", firstName), resume: true, takeBack: true }, "paused");
  await groupIs(frontGroup, { title: `UnieAI · ${await msg("panelStopped")}`, color: "grey" }, "the grey group");
  const refused = await firstBrowser.call("tabs", { action: "list" });
  assert.equal(refused.code, "stopped_by_user", refused.text);
  assert.equal(await p.text(`#sessions [data-session] [data-action="resume"]`), await msg("panelResume"));

  // Resume from the tab area.
  await p.click("#tab-resume");
  await waitView({ fact: await msg("thisTabHeld", firstName), resume: false, takeBack: true }, "resumed");
  await groupIs(frontGroup, { title: "UnieAI", color: "blue" }, "the blue group");
  assert.equal((await firstBrowser.call("tabs", { action: "list" })).isError, false);

  // Take it back: out of the group at once; the conversation keeps its own tab and its row.
  await p.click("#take-back");
  await waitView({ fact: await msg("thisTabNobody"), takeBack: false, rows: [`${firstName} | ${await msg("panelTabOne")}`] }, "taken back");
  assert.equal(await frontGroup(), null, "the tab left the group");

  // A second conversation with a tab: now a menu and Give.
  assert.equal((await secondBrowser.call("navigate", { url: h.url("/user-page.html?second=1") })).isError, false);
  await waitView({ menu: [firstName, "check the staging errors"], give: await msg("thisTabHandOver") }, "two to choose from");
  // Two conversations hold tabs: each group adds its name; one left, plain again.
  await groupIs(firstGroup, { title: "UnieAI · run the e2e tes…", color: "blue" }, "named, now that there are two");
  await groupIs(() => groupOf(h.url("/user-page.html?second=1")), { title: "UnieAI · check the stagi…", color: "blue" }, "the second named");

  // A conversation that lets go of its last tab leaves the list.
  const secondTab = Number((await secondBrowser.call("tabs", { action: "list" })).text.match(/\[(\d+)\] \(current\)/)[1]);
  const closed = await secondBrowser.call("tabs", { action: "close", tab_id: secondTab });
  assert.equal(closed.isError, false, closed.text);
  await waitView({ rows: [`${firstName} | ${await msg("panelTabOne")}`], menu: null, give: await msg("thisTabGiveOne", firstName) }, "the second gone from the list");
  await groupIs(firstGroup, { title: "UnieAI", color: "blue" }, "plain again with one left");
});
