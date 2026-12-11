// Copyright (c) 2026 UnieAI. All rights reserved.
// `install --open`: which commands open the extensions page and the folder (never run here).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "./cli.mjs";
import { formatInstall, install, openCommands, openForLoading } from "./install.mjs";
import { tempDir } from "./test-helpers.mjs";

test("the opener commands per platform", () => {
  const dir = "/home/me/.unieai/browser/extension";
  assert.deepEqual(openCommands({ extensionDir: dir, platform: "darwin" }), [
    { command: "open", args: ["-a", "Google Chrome", "chrome://extensions"] },
    { command: "open", args: [dir] },
  ]);
  assert.deepEqual(openCommands({ extensionDir: dir, platform: "linux" }), [{ command: "xdg-open", args: [dir] }]);
  const win = "C:\\Users\\Me Too\\.unieai\\browser\\extension";
  assert.deepEqual(openCommands({ extensionDir: win, platform: "win32" }), [
    { command: "cmd", args: ["/c", "start", "", "chrome", "chrome://extensions"] },
    { command: "cmd", args: ["/c", "start", "", win] },
  ]);
});

test("a command that fails to start is skipped, the rest still run", () => {
  const ran = [];
  const opened = openForLoading({
    extensionDir: "/x",
    platform: "darwin",
    runOpen: (entry) => {
      if (entry.args[0] === "-a") throw new Error("no Chrome");
      ran.push(entry);
    },
  });
  assert.deepEqual(opened, [["open", "/x"]]);
  assert.equal(ran.length, 1);
});

test("install --open runs the opener after installing, and the next steps say what to click", (t) => {
  const temp = tempDir();
  t.after(temp.cleanup);
  const home = path.join(temp.dir, "home");
  const userHome = path.join(temp.dir, "user");
  mkdirSync(userHome, { recursive: true });
  const manifestDir = path.join(temp.dir, "profile", "NativeMessagingHosts");
  const ran = [];
  const summary = install({ home, userHome, env: {}, platform: "darwin", manifestDirs: [manifestDir], open: true, runOpen: (entry) => ran.push([entry.command, ...entry.args]) });
  assert.deepEqual(ran, [
    ["open", "-a", "Google Chrome", "chrome://extensions"],
    ["open", summary.extensionDir],
  ]);
  assert.deepEqual(summary.opened, ran);
  assert.match(formatInstall(summary, { platform: "darwin" }), /On the extensions page that just opened, turn on Developer mode/);
  // The macOS file picker hides ~/.unieai, so the hint says how to get there; nowhere else.
  const dotted = { ...summary, extensionDir: "/Users/u/.unieai/browser/extension" };
  assert.match(formatInstall(dotted, { platform: "darwin" }), /press ⌘⇧G and paste the path/);
  assert.doesNotMatch(formatInstall(dotted, { platform: "linux" }), /⌘⇧G/);
  assert.doesNotMatch(formatInstall(summary, { platform: "darwin" }), /⌘⇧G/);

  const quiet = install({ home, userHome, env: {}, platform: "darwin", manifestDirs: [manifestDir], runOpen: () => assert.fail("not asked to open") });
  assert.deepEqual(quiet.opened, []);
  assert.match(formatInstall(quiet), /Open chrome:\/\/extensions, turn on Developer mode/);
});

test("--open is an install option only", () => {
  assert.equal(parseArgs(["install", "--open"]).open, true);
  assert.equal(parseArgs(["install"]).open, false);
  assert.throws(() => parseArgs(["status", "--open"]), /Unknown option for status/);
});
