// Copyright (c) 2026 UnieAI. All rights reserved.
// The side panel's reading of a refused sign-in, of shell-wrapped commands, and of steps that wait for an approval
// (browser-extension/sidepanel/transcript.js, words.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { applyNotification, innerCommand, isSignInFailure } from "../../browser-extension/sidepanel/transcript.js";

// words.js reads its wording through chrome.i18n: the message key stands for the words here.
globalThis.chrome ??= { i18n: { getMessage: (key, subs = []) => (subs.length ? `${key}(${subs.join(",")})` : key), getUILanguage: () => "en" } };
const { commandStep, fileStep } = await import("../../browser-extension/sidepanel/words.js");

// What the uac server (0.0.49) sent for a turn whose gateway key had been replaced by garbage of the same shape.
const CAPTURED_ERROR = { error: { message: "Internal error: turn failed: 401 terminated" }, willRetry: false, threadId: "t1", turnId: "u1" };
const CAPTURED_COMPLETED = { threadId: "t1", turn: { id: "u1", items: [], itemsView: "notLoaded", status: "failed", error: { message: "Internal error: turn failed: 401 terminated" }, startedAt: 1, completedAt: 6, durationMs: 5000 } };

test("a refused sign-in is told apart from other failures, by status and code rather than by wording", () => {
  // The captured shapes, through the transcript as the panel applies them.
  const turns = [];
  applyNotification(turns, "turn/started", { threadId: "t1", turnId: "u1", turn: { id: "u1", status: "inProgress" } });
  applyNotification(turns, "error", CAPTURED_ERROR);
  applyNotification(turns, "turn/completed", CAPTURED_COMPLETED);
  assert.equal(turns[0].status, "failed");
  assert.equal(isSignInFailure({ message: turns[0].error, codexErrorInfo: turns[0].errorInfo }), true);

  const yes = [
    { message: "Internal error: turn failed: 401 terminated" },
    { message: 'Internal error: turn failed: 401 "invalid_api_key"' },
    // The uac server's own rewording of a key the gateway named as refused.
    { message: "The UnieAI gateway at https://gw.test/v1 rejected this machine's key (401 invalid_api_key), so no model call can run." },
    { message: "upstream said invalid_token" },
    // The protocol's structured forms, as the codex engine sends them.
    { message: "anything", codexErrorInfo: "unauthorized" },
    { message: "anything", codexErrorInfo: { unauthorized: null } },
    { message: "stream closed", codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 401 } } },
  ];
  for (const failure of yes) assert.equal(isSignInFailure(failure), true, JSON.stringify(failure));
  const no = [
    { message: "Internal error: turn failed: 500 upstream exploded" },
    { message: "Internal error: turn failed: 429 rate limited" },
    { message: "You've reached your monthly wallet spending limit.", codexErrorInfo: "usageLimitExceeded" },
    // A structured code that says something else wins over a number in the text.
    { message: "turn failed: 401", codexErrorInfo: "usageLimitExceeded" },
    { message: "listening on 127.0.0.1:4010" },
    { message: "build 14015 failed" },
    { message: "" },
    {},
  ];
  for (const failure of no) assert.equal(isSignInFailure(failure), false, JSON.stringify(failure));
});

test("a shell wrapper shows the command inside it; anything unsure stays as given", () => {
  const cases = [
    ["bash -lc 'npm test'", "npm test"],
    ["/bin/bash -lc 'git status && git diff --stat'", "git status && git diff --stat"],
    ["sh -c \"ls -la\"", "ls -la"],
    ["zsh -lc 'echo '\\''hi'\\'''", "echo 'hi'"],
    ["bash -c 'touch made.txt'", "touch made.txt"],
    ["/usr/bin/zsh -ilc 'make test'", "make test"],
    ["cmd /c npm test", "npm test"],
    ['C:\\Windows\\system32\\cmd.exe /d /s /c "npm run build"', "npm run build"],
    ["powershell -Command 'Get-ChildItem'", "Get-ChildItem"],
    ["pwsh -NoProfile -NonInteractive -Command \"npm test\"", "npm test"],
    ["powershell.exe -NoProfile -c 'it''s here'", "it's here"],
    ["powershell -Command Get-Process", "Get-Process"],
    // Unsure: extra arguments, expansion inside double quotes, unknown flags, broken quoting, not a wrapper.
    ["bash -c 'echo $0' extra", "bash -c 'echo $0' extra"],
    ['bash -lc "echo $HOME"', 'bash -lc "echo $HOME"'],
    ["bash -x script.sh", "bash -x script.sh"],
    ["bash -lc 'unterminated", "bash -lc 'unterminated"],
    ["bash -lc $(evil)", "bash -lc $(evil)"],
    ['powershell -Command "a $b"', 'powershell -Command "a $b"'],
    ["npm test", "npm test"],
    ["bashful -c 'x'", "bashful -c 'x'"],
    ["", ""],
  ];
  for (const [given, shown] of cases) assert.equal(innerCommand(given), shown, given);
  assert.equal(innerCommand(null), "");
});

test("a step whose approval waits reads as waiting, then as running or as not run", () => {
  const item = { type: "commandExecution", id: "c1", command: "bash -lc 'touch made.txt'", status: "inProgress", done: false, at: 1000 };
  const waiting = commandStep(item, { approval: "waiting" });
  assert.deepEqual({ verb: waiting.verb, target: waiting.target, running: waiting.running, waiting: waiting.waiting, since: waiting.since, icon: waiting.icon, badge: waiting.badge }, { verb: "stepWaitingRun", target: "touch made.txt", running: false, waiting: true, since: null, icon: "pause", badge: undefined });
  // Allowed: it runs, with its clock.
  const running = commandStep(item, { approval: null });
  assert.deepEqual([running.verb, running.running, running.since, running.target], ["stepRunning", true, 1000, "touch made.txt"]);
  // Refused: not run at once, before the item itself ends, and after.
  const refused = commandStep(item, { approval: "declined" });
  assert.deepEqual([refused.verb, refused.running, refused.failed, refused.badge], ["stepNotRun", false, true, { text: "stepDenied", bad: false }]);
  const ended = commandStep({ ...item, status: "declined", done: true });
  assert.deepEqual([ended.verb, ended.badge], ["stepNotRun", { text: "stepDenied", bad: false }]);
  // A finished command is what it was, whatever the card said.
  assert.equal(commandStep({ ...item, status: "completed", done: true, exitCode: 0 }, { approval: "declined" }).verb, "stepRan");
  assert.equal(commandStep({ ...item, status: "completed", done: true, exitCode: 2 }).badge.text, "stepExitCode(2)");

  const change = { path: "src/a.ts", kind: { type: "update" }, diff: "@@\n-a\n+b\n" };
  const file = { type: "fileChange", id: "f1", status: "inProgress", done: false, at: 5 };
  const fileWaiting = fileStep(file, change, { approval: "waiting" });
  assert.deepEqual([fileWaiting.verb, fileWaiting.waiting, fileWaiting.running], ["stepWaitingEdit", true, false]);
  const fileRefused = fileStep(file, change, { approval: "declined" });
  assert.deepEqual([fileRefused.verb, fileRefused.delta, fileRefused.details, fileRefused.badge.text], ["stepNotChanged", undefined, undefined, "stepDenied"]);
  assert.equal(fileStep({ ...file, status: "completed", done: true }, change).verb, "stepEdited");
});

test("the new words are in both languages", () => {
  const keys = ["folderDialogTitle", "folderDialogButton", "stepWaitingRun", "stepWaitingEdit", "stepNotRun", "stepNotChanged", "setupSignInExpiredTitle", "setupSignInAgainBody", "readySignIn", "setupNotInstalledLead"];
  for (const locale of ["en", "zh_TW"]) {
    const messages = JSON.parse(readFileSync(new URL(`../../browser-extension/_locales/${locale}/messages.json`, import.meta.url), "utf8"));
    for (const key of keys) assert.ok(messages[key]?.message, `${locale} ${key}`);
  }
});

test("what the person pointed at reads as the thing, never as a tag name", async () => {
  const { spokenElement } = await import("../../browser-extension/sidepanel/words.js");
  assert.equal(spokenElement('button "寫入 Space"'), "bannerNounButton(寫入 Space)");
  assert.equal(spokenElement('link "Help"'), "bannerNounLink(Help)");
  assert.equal(spokenElement('textbox "Email"'), "pointNounField(Email)");
  assert.equal(spokenElement("textbox"), "bannerNounField");
  assert.equal(spokenElement('heading "Orders"'), "pointNounHeading(Orders)");
  assert.equal(spokenElement('span "通話"'), "quoted(通話)");
  assert.equal(spokenElement('clickable "Menu"'), "quoted(Menu)");
  assert.equal(spokenElement("span"), "<span>");
  assert.equal(spokenElement("img"), "bannerNounImage");
  assert.equal(spokenElement(""), "pointNounUnnamed");
  for (const description of ['span "通話"', 'div "x"', 'clickable "Menu"']) assert.doesNotMatch(spokenElement(description), /\b(span|div|clickable)\b/);
});

test("a command or change the person allowed says so on its step; an answered card is a step line", async () => {
  const { groupRows } = await import("../../browser-extension/sidepanel/transcript.js");
  const item = { id: "c1", type: "commandExecution", command: "npm test", status: "completed", exitCode: 0, done: true };
  assert.equal(commandStep(item, { approval: "allowed" }).badge.text, "stepAllowed");
  assert.equal(commandStep(item, { approval: "allowedSession" }).badge.text, "stepAllowedSession");
  assert.equal(commandStep({ ...item, exitCode: 1 }, { approval: "allowed" }).badge.text, "stepExitCode(1)", "a failure outranks the decision");
  assert.equal(fileStep({ id: "f", status: "completed", done: true }, { path: "a.js", kind: { type: "update" }, diff: "" }, { approval: "allowedSession" }).badge.text, "stepAllowedSession");
  const rows = [
    { kind: "activity", key: "a:1" },
    { kind: "card", key: "permit:1", card: { settled: true } },
    { kind: "activity", key: "a:2" },
    { kind: "card", key: "permit:2", card: { settled: false } },
  ];
  assert.deepEqual(groupRows(rows).map((block) => (block.kind === "steps" ? block.rows.map((row) => row.key) : block.key)), [["a:1", "permit:1", "a:2"], "permit:2"]);
});

test("a conversation that began by pointing is named by the person's words, not the lines the agent got", async () => {
  const { threadName } = await import("../../browser-extension/sidepanel/words.js");
  assert.equal(threadName({ preview: 'The user pointed at span "通話" [ref=e2] in tab 5 ("Rabi") and wrote: "asd"\n\n這些是什麼？' }), "這些是什麼？");
  assert.equal(threadName({ preview: 'The user pointed at button "Save" [ref=e2] in tab 5 ("Rabi").' }), "bannerNounButton(Save)");
  // Cut short inside the second line, as previews are.
  assert.equal(threadName({ preview: 'The user pointed at span "通話" [ref=e2] in tab 5 ("Rabi") and wrote: "asd"\nThe user pointed at span [ref=e3] in' }), "quoted(通話)");
  assert.equal(threadName({ preview: 'The user pointed at button "Save" [ref=e3] in' }), "bannerNounButton(Save)");
  assert.equal(threadName({ name: "Named", preview: "x" }), "Named");
  assert.equal(threadName({ preview: "" }), "panelUntitled");
});

test("a conversation's name is never a fragment the server's cut left of the person's words", async () => {
  const { threadName } = await import("../../browser-extension/sidepanel/words.js");
  const { browserContext, personFirstText, previewWords, SERVER_PREVIEW_MAX } = await import("./panel-relay.mjs");
  const context = browserContext({ state: "open", title: "訂單", url: "https://shop.example/orders" });
  // As the server keeps a first message: the raw text the relay sent, cut to its limit.
  const preview = (text) => previewWords(`${text}\n\n${context}`.slice(0, SERVER_PREVIEW_MAX));
  const line = (name, note) => `The user pointed at span "${name}" [ref=e12] in tab 5 ("訂單") and wrote: "${note}"`;
  // A pointed element with a note, then 「你好」: the cut leaves 「你」 of it.
  const prefix = 'The user pointed at span "" [ref=e12] in tab 5 ("訂單") and wrote: "看這裡"\n\n';
  const name = "x".repeat(SERVER_PREVIEW_MAX - 1 - prefix.length);
  const pointed = line(name, "看這裡");
  const message = `${pointed}\n\n你好`;
  const cut = preview(message);
  assert.equal(cut.text.endsWith("\n\n你"), true, "the case: the server's preview ends inside 「你好」");
  assert.equal(cut.cut, true);
  // A conversation the panel started has the person's first words, kept by the relay.
  assert.equal(personFirstText(message), "你好");
  assert.equal(threadName({ firstText: personFirstText(message), preview: cut.text, previewCut: cut.cut }), "你好");
  // One started elsewhere has only the preview: the fragment is passed over for what was pointed at.
  assert.equal(threadName({ preview: cut.text, previewCut: cut.cut }), `quoted(${name})`);
  // A pointing line so long the cut falls inside the element's name: as much of the name as is there.
  const long = preview(`${line("儲存並送出這張訂單".repeat(20), "按這個")}\n\n好`);
  assert.equal(long.cut, true);
  assert.equal(threadName({ preview: long.text, previewCut: long.cut }), `quoted(${"儲存並送出這張訂單".repeat(7).slice(0, 59)}…)`);
  const button = previewWords(`The user pointed at button "${"Save the order ".repeat(10)}`.slice(0, SERVER_PREVIEW_MAX));
  assert.equal(threadName({ preview: button.text, previewCut: button.cut }), `bannerNounButton(${"Save the order ".repeat(10).slice(0, 59).trim()}…)`);
  // 「你好」 alone is all there: the cut fell in the context block after it.
  const alone = preview("你好");
  assert.deepEqual(alone, { text: "你好", cut: false });
  assert.equal(threadName({ preview: alone.text, previewCut: alone.cut }), "你好");
  assert.equal(threadName({ firstText: personFirstText("你好"), preview: alone.text, previewCut: alone.cut }), "你好");
  // A cut inside the blank line or the block's tag still leaves all of the person's text.
  const text = "幫我看".padEnd(SERVER_PREVIEW_MAX - 2, "看");
  assert.deepEqual(previewWords(`${text}\n\n${context}`.slice(0, SERVER_PREVIEW_MAX)), { text, cut: false });
  assert.deepEqual(previewWords(`${text.slice(0, -5)}\n\n${context}`.slice(0, SERVER_PREVIEW_MAX)), { text: text.slice(0, -5), cut: false });
  // A long message of the person's own, cut: what is left is long enough to name it.
  const words = previewWords(`整理${"這週的會議紀錄".repeat(30)}`.slice(0, SERVER_PREVIEW_MAX));
  assert.equal(words.cut, true);
  assert.equal(threadName({ preview: words.text, previewCut: words.cut }), words.text);
  // Without a cut a short remainder is the whole message.
  assert.equal(threadName({ preview: `${line("通話", "x")}\n\n嗨`, previewCut: false }), "嗨");
  // A first text that names nothing gives way to the rest.
  assert.equal(threadName({ firstText: "", preview: `${line("通話", "x")}` }), "quoted(通話)");
  assert.equal(threadName({ name: "週報", firstText: "你好" }), "週報", "a name of its own comes first");
});
