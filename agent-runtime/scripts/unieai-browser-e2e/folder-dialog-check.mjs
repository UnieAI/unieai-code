// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * folder-dialog-check.mjs — a manual check, on a Mac with a desktop, that the
 * folder dialog the host opens for the side panel takes clicks. Not part of the e2e suite: it opens
 * a real window and takes the focus for about three seconds.
 *
 *   UNIEAI_BROWSER_E2E_EXTENSION=<Rabi for Chrome build> node agent-runtime/scripts/unieai-browser-e2e/folder-dialog-check.mjs
 *
 * The dialog is started the way the side panel starts it: Chrome for Testing
 * with the extension, its native host, `folder.browse` sent on a panel port
 * (`unieai-panel`) opened from the side panel page.
 * The host runs a stand-in that runs the real MAC_SCRIPT with a timer added
 * before `runModal`, which reports from inside the dialog's own run loop
 * whether the app is active and the panel key (a panel that is neither shows
 * but ignores every click), then closes the dialog. A real click cannot be
 * sent without the Accessibility permission, so active and key stand in for
 * it. Exit 0 when both held within 2 s.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { MAC_SCRIPT } from "../../src/unieai-browser/folder-dialog.mjs";
import { EXTENSION_ID, e2eSkip, findChrome, startHarness } from "./harness.mjs";

if (process.platform !== "darwin") {
  console.log("macOS only.");
  process.exit(0);
}
if (e2eSkip()) {
  console.log(`skipped: ${e2eSkip()}`);
  process.exit(0);
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const dir = mkdtempSync(path.join(tmpdir(), "ub-dialog-check-"));
const report = path.join(dir, "report.txt");
const probe = `
  var log = function (text) { $.NSFileHandle.fileHandleWithStandardError.writeData($(text + "\\n").dataUsingEncoding($.NSUTF8StringEncoding)); };
  var started = Date.now(), ticks = 0;
  var timer = $.NSTimer.timerWithTimeIntervalRepeatsBlock(0.25, true, function () {
    ticks++;
    log("t=" + (Date.now() - started) + " active=" + $.NSApp.isActive + " key=" + panel.isKeyWindow + " visible=" + panel.isVisible);
    if (ticks >= 12) $.NSApp.abortModal;
  });
  $.NSRunLoop.currentRunLoop.addTimerForMode(timer, $.NSModalPanelRunLoopMode);
  if (panel.runModal`;
const script = MAC_SCRIPT.replace("  if (panel.runModal", probe);
if (script === MAC_SCRIPT) throw new Error("MAC_SCRIPT no longer has the runModal line this check hooks into");
const scriptFile = path.join(dir, "dialog.js");
writeFileSync(scriptFile, script);
const standIn = path.join(dir, "dialog.mjs");
writeFileSync(
  standIn,
  `import { spawnSync } from "node:child_process";\nimport { writeFileSync } from "node:fs";\nconst run = spawnSync("/usr/bin/osascript", ["-l", "JavaScript", ${JSON.stringify(scriptFile)}, process.env.HOME, "Folder dialog check", "Choose this folder"], { encoding: "utf8", timeout: 15000 });\nwriteFileSync(${JSON.stringify(report)}, String(run.stderr));\n`,
);

const h = await startHarness({ chrome: findChrome(), browserArgs: ["--enable-unsafe-extension-debugging"], browserEnv: { UNIEAI_BROWSER_CLI: "none", UNIEAI_BROWSER_FOLDER_DIALOG: standIn } });
let ok = false;
try {
  const [tab] = (await h.devtools.send("Target.getTargets", { filter: [{ type: "tab" }] })).targetInfos;
  await h.devtools.send("Extensions.triggerAction", { id: EXTENSION_ID, targetId: tab.targetId });
  for (let i = 0; i < 100; i++) {
    if (await h.extensionPageEval("sidepanel.html", "document.readyState === 'complete'").catch(() => false)) break;
    await sleep(200);
  }
  // Resolves once the host answers, which is after the stand-in closed the dialog.
  await h.extensionPageEval(
    "sidepanel.html",
    `new Promise((resolve) => {
      const port = chrome.runtime.connect({ name: "unieai-panel" });
      port.onMessage.addListener((message) => { if (message?.id === "check") { port.disconnect(); resolve(true); } });
      port.postMessage({ id: "check", op: "folder.browse", params: {} });
    })`,
  );
  const lines = readFileSync(report, "utf8").trim().split("\n").filter(Boolean);
  console.log(lines.join("\n"));
  const first = lines.find((line) => line.includes("active=true") && line.includes("key=true"));
  ok = Boolean(first) && Number(/t=(\d+)/.exec(first)[1]) <= 2000;
} finally {
  await h.close();
  rmSync(dir, { recursive: true, force: true });
}
console.log(ok ? "ok: the dialog was active and key" : "FAILED: the dialog never became active and key; it would not take clicks");
process.exit(ok ? 0 : 1);
