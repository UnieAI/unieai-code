// Copyright (c) 2026 UnieAI. All rights reserved.
// The system folder dialog for the side panel's Browse: which program each platform runs, and what its answers mean. No real dialog is opened.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, writeFileSync } from "node:fs";
import path from "node:path";
import { dialogCommand, encodePowerShell, readDialogResult, runDialog, WINDOWS_SCRIPT } from "./folder-dialog.mjs";
import { tempDir } from "./test-helpers.mjs";

test("macOS: osascript brings its own dialog forward and opens at the starting folder, given as an argument", () => {
  const command = dialogCommand({ platform: "darwin", env: {}, start: "/Users/me/proj's" });
  assert.equal(command.command, "/usr/bin/osascript");
  assert.equal(command.kind, "osascript");
  const lines = command.args.filter((_, index) => index % 2 === 1 && command.args[index - 1] === "-e");
  assert.ok(lines.includes("activate"));
  assert.ok(lines.some((line) => line.startsWith("set chosen to choose folder default location")));
  // The folder is never spliced into the script.
  assert.equal(command.args.at(-1), "/Users/me/proj's");
  assert.ok(!lines.some((line) => line.includes("proj")));
  assert.equal(dialogCommand({ platform: "darwin", env: {} }).args.at(-1), "end run");
});

test("Windows: hidden PowerShell with the script encoded, the starting folder only in the environment", () => {
  const command = dialogCommand({ platform: "win32", env: { SystemRoot: "C:\\Windows" }, start: "C:\\Users\\me\\專案" });
  assert.equal(command.command, "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
  assert.deepEqual(command.args.slice(0, 8), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-STA", "-WindowStyle", "Hidden", "-EncodedCommand"]);
  assert.equal(Buffer.from(command.args[8], "base64").toString("utf16le"), WINDOWS_SCRIPT);
  assert.equal(command.args[8], encodePowerShell(WINDOWS_SCRIPT));
  assert.equal(command.env.UNIEAI_FOLDER_START, "C:\\Users\\me\\專案");
  assert.ok(!command.args.join(" ").includes("專案"));
  assert.match(WINDOWS_SCRIPT, /UTF8Encoding/);
  assert.match(WINDOWS_SCRIPT, /0x20 \| 0x40 \| 0x800/, "FOS_PICKFOLDERS, FOS_FORCEFILESYSTEM, FOS_PATHMUSTEXIST");
  assert.match(WINDOWS_SCRIPT, /FolderBrowserDialog/, "falls back to the older dialog");
  // No desktop (a service or SSH session): exit 2 before anything is shown, rather than wait unseen.
  assert.ok(WINDOWS_SCRIPT.indexOf("[Environment]::UserInteractive") < WINDOWS_SCRIPT.indexOf("Add-Type"));
  assert.match(WINDOWS_SCRIPT, /\$ProgressPreference = 'SilentlyContinue'/);
});

test("Linux: zenity, else kdialog, else no dialog at all", () => {
  const exists = (have) => (file) => have.includes(path.basename(file)) && file.startsWith("/usr/bin/");
  const zenity = dialogCommand({ platform: "linux", env: { PATH: "/usr/bin" }, start: "/home/me/app", exists: exists(["zenity", "kdialog"]) });
  assert.deepEqual(zenity, { command: "/usr/bin/zenity", args: ["--file-selection", "--directory", "--filename=/home/me/app/"], kind: "zenity" });
  const kdialog = dialogCommand({ platform: "linux", env: { PATH: "/usr/bin", HOME: "/home/me" }, exists: exists(["kdialog"]) });
  assert.deepEqual(kdialog, { command: "/usr/bin/kdialog", args: ["--getexistingdirectory", "/home/me"], kind: "kdialog" });
  assert.equal(dialogCommand({ platform: "linux", env: { PATH: "/usr/bin" }, exists: exists([]) }), null);
  assert.equal(dialogCommand({ platform: "darwin", env: { UNIEAI_BROWSER_FOLDER_DIALOG: "none" } }), null);
});

test("UNIEAI_BROWSER_FOLDER_DIALOG: a program run as is, a script with this node, nothing when it is not there", () => {
  const exists = (file) => file !== "/missing";
  const env = (file) => ({ UNIEAI_BROWSER_FOLDER_DIALOG: file });
  assert.deepEqual(dialogCommand({ platform: "linux", env: env("/bin/pick"), start: "/home/me/app", exists }), { command: "/bin/pick", args: ["/home/me/app"], kind: "custom" });
  assert.deepEqual(dialogCommand({ platform: "win32", env: env("C:\\t\\pick.mjs"), start: "C:\\work", exists, nodePath: "C:\\node\\node.exe" }), { command: "C:\\node\\node.exe", args: ["C:\\t\\pick.mjs", "C:\\work"], kind: "custom" });
  assert.deepEqual(dialogCommand({ platform: "darwin", env: env("/t/pick.js"), exists, nodePath: "/n" }), { command: "/n", args: ["/t/pick.js"], kind: "custom" });
  assert.equal(dialogCommand({ platform: "darwin", env: env("/missing"), exists }), null);
});

test("answers: a path, a cancel (each platform's way), a timeout, a failure", () => {
  assert.deepEqual(readDialogResult("osascript", { code: 0, stdout: "/Users/me/proj/\n", stderr: "" }), { path: "/Users/me/proj/" });
  assert.deepEqual(readDialogResult("osascript", { code: 1, stdout: "", stderr: "0:120: execution error: User canceled. (-128)\n" }), { cancelled: true });
  assert.deepEqual(readDialogResult("osascript", { code: 1, stdout: "", stderr: "0:120: execution error: 使用者已取消。 (-128)\n" }), { cancelled: true });
  assert.deepEqual(readDialogResult("powershell", { code: 0, stdout: "\uFEFFC:\\Users\\me\\專案", stderr: "" }), { path: "C:\\Users\\me\\專案" });
  assert.deepEqual(readDialogResult("powershell", { code: 0, stdout: "", stderr: "" }), { cancelled: true });
  assert.deepEqual(readDialogResult("zenity", { code: 1, stdout: "", stderr: "" }), { cancelled: true });
  assert.deepEqual(readDialogResult("kdialog", { code: 0, stdout: "/home/me/app\n", stderr: "" }), { path: "/home/me/app" });
  assert.deepEqual(readDialogResult("osascript", { code: null, stdout: "", stderr: "", timedOut: true }), { cancelled: true, timedOut: true });
  assert.deepEqual(readDialogResult("osascript", { code: null, stdout: "", stderr: "", signal: "SIGTERM" }), { cancelled: true });
  assert.deepEqual(readDialogResult("powershell", { code: 1, stdout: "", stderr: "Add-Type : something broke\n" }), { error: "Add-Type : something broke" });
  assert.deepEqual(readDialogResult("powershell", { code: 1, stdout: "", stderr: "#< CLIXML\r\nsomething broke\r\n#< CLIXML\r\n" }), { error: "something broke" });
  assert.deepEqual(readDialogResult("powershell", { code: 2, stdout: "", stderr: "#< CLIXML\r\nno desktop to show the folder dialog on\r\n" }), { unavailable: true });
});

test("runDialog runs the program, reads its UTF-8 answer, and kills it at the time limit", async () => {
  const temp = tempDir();
  try {
    const script = path.join(temp.dir, "dialog.mjs");
    writeFileSync(script, `process.stdout.write(process.env.UNIEAI_FOLDER_START + "/專案\\n");\n`);
    chmodSync(script, 0o755);
    const answered = await runDialog({ command: process.execPath, args: [script], env: { UNIEAI_FOLDER_START: "/start" } }, { env: {} });
    assert.deepEqual({ code: answered.code, stdout: answered.stdout }, { code: 0, stdout: "/start/專案\n" });
    const slow = path.join(temp.dir, "slow.mjs");
    writeFileSync(slow, "setTimeout(() => {}, 10000);\n");
    const timed = await runDialog({ command: process.execPath, args: [slow] }, { env: {}, timeoutMs: 200 });
    assert.equal(timed.timedOut, true);
    const missing = await runDialog({ command: path.join(temp.dir, "absent"), args: [] }, { env: {} });
    assert.equal(missing.code, null);
    const abort = new AbortController();
    const started = Date.now();
    const aborted = runDialog({ command: process.execPath, args: [slow] }, { env: {}, signal: abort.signal });
    setTimeout(() => abort.abort(), 100);
    assert.equal((await aborted).code, null);
    assert.ok(Date.now() - started < 5000, "the program is killed, not waited for");
  } finally {
    temp.cleanup();
  }
});
