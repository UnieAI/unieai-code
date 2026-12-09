// Copyright (c) 2026 UnieAI. All rights reserved.
// install / uninstall / status against a temporary home and manifest directories.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  BIN_PATH,
  allowedExtensionIds,
  configHint,
  formatInstall,
  formatStatus,
  hostManifest,
  install,
  parseWrapper,
  regAddArgs,
  regDeleteArgs,
  status,
  uninstall,
  UsageError,
  wrapperScript,
} from "./install.mjs";
import { registryFile } from "./paths.mjs";
import { BROWSER_VERSION, HOST_NAME, PROTOCOL } from "./protocol.mjs";
import { tempDir } from "./test-helpers.mjs";

const OUR_ID = "pihcajjedfmkcahgjkkfjhjblhifehjj";
const OTHER_ID = "abcdefghijklmnopabcdefghijklmnop";

function fixture(t) {
  const temp = tempDir();
  t.after(temp.cleanup);
  const home = path.join(temp.dir, "home");
  const userHome = path.join(temp.dir, "user");
  const profile = path.join(temp.dir, "profile");
  mkdirSync(userHome, { recursive: true });
  mkdirSync(profile, { recursive: true });
  return { home, userHome, manifestDir: path.join(profile, "NativeMessagingHosts"), env: {} };
}

test("install writes the wrapper, the extension copy and the manifest, nothing else", (t) => {
  const { home, userHome, manifestDir, env } = fixture(t);
  const summary = install({ home, userHome, env, platform: "darwin", manifestDirs: [manifestDir], extensionIds: [OTHER_ID] });
  const wrapper = path.join(home, "browser", "native-host");
  assert.equal(summary.wrapper, wrapper);
  assert.equal(statSync(wrapper).mode & 0o777, 0o755);
  const script = readFileSync(wrapper, "utf8");
  assert.ok(script.startsWith("#!/bin/sh\n"));
  assert.match(script, /"\$@"\n$/, "the caller's origin is passed through");
  assert.deepEqual(parseWrapper(script, { platform: "darwin" }), { nodePath: process.execPath, binPath: BIN_PATH, home });

  assert.equal(JSON.parse(readFileSync(path.join(home, "browser", "extension", "manifest.json"), "utf8")).version, BROWSER_VERSION);
  assert.equal(existsSync(path.join(home, "browser", "extension", "page", "runtime.js")), true);
  assert.equal(existsSync(path.join(home, "browser", "extension", ".gitignore")), false, "dotfiles stay behind");
  assert.equal(summary.extensionVersion, BROWSER_VERSION);

  const manifestPath = path.join(manifestDir, `${HOST_NAME}.json`);
  assert.deepEqual(summary.manifests, [{ browser: "custom", path: manifestPath, createdDir: true }]);
  assert.deepEqual(JSON.parse(readFileSync(manifestPath, "utf8")), {
    name: HOST_NAME,
    description: "UnieAI Code browser bridge",
    path: wrapper,
    type: "stdio",
    allowed_origins: [`chrome-extension://${OUR_ID}/`, `chrome-extension://${OTHER_ID}/`],
  });
  assert.equal(existsSync(path.join(userHome, "Library")), false, "with --manifest-dir no browser directory is touched");

  assert.match(summary.configHint, /\[mcp_servers\.unieai_browser\]/);
  assert.match(summary.configHint, new RegExp(`env = \\{ UNIEAI_HOME = ${JSON.stringify(home).replace(/[\\/.]/g, "\\$&")} \\}`));
  assert.match(formatInstall(summary), /Load unpacked/);
  assert.equal(install({ home, userHome, env: { UNIEAI_BROWSER_VIA_CLI: "1" }, platform: "darwin", manifestDirs: [manifestDir] }).configHint, null);
});

test("installing again gives the same files", (t) => {
  const { home, userHome, manifestDir, env } = fixture(t);
  install({ home, userHome, env, platform: "darwin", manifestDirs: [manifestDir] });
  const manifestPath = path.join(manifestDir, `${HOST_NAME}.json`);
  const first = { wrapper: readFileSync(path.join(home, "browser", "native-host"), "utf8"), manifest: readFileSync(manifestPath, "utf8") };
  const again = install({ home, userHome, env, platform: "darwin", manifestDirs: [manifestDir] });
  assert.equal(readFileSync(path.join(home, "browser", "native-host"), "utf8"), first.wrapper);
  assert.equal(readFileSync(manifestPath, "utf8"), first.manifest);
  assert.deepEqual(again.manifests, [{ browser: "custom", path: manifestPath, createdDir: true }], "the directory install created is still known as created");
  const record = JSON.parse(readFileSync(path.join(home, "browser", "install.json"), "utf8"));
  assert.deepEqual(record.manifests, again.manifests);
});

test("without --manifest-dir only browsers whose data directory exists get a manifest", (t) => {
  const { home, userHome, env } = fixture(t);
  const support = path.join(userHome, "Library", "Application Support");
  mkdirSync(path.join(support, "Google", "Chrome"), { recursive: true });
  mkdirSync(path.join(support, "Microsoft Edge", "NativeMessagingHosts"), { recursive: true });
  const summary = install({ home, userHome, env, platform: "darwin" });
  assert.deepEqual(summary.manifests, [
    { browser: "Chrome", path: path.join(support, "Google", "Chrome", "NativeMessagingHosts", `${HOST_NAME}.json`), createdDir: true },
    { browser: "Edge", path: path.join(support, "Microsoft Edge", "NativeMessagingHosts", `${HOST_NAME}.json`), createdDir: false },
  ]);
  assert.equal(existsSync(path.join(support, "Chromium")), false);

  const linuxHome = path.join(userHome, "linux");
  mkdirSync(path.join(linuxHome, ".config", "chromium"), { recursive: true });
  const linux = install({ home: path.join(userHome, "linux-unieai"), userHome: linuxHome, env, platform: "linux" });
  assert.deepEqual(linux.manifests.map((entry) => entry.browser), ["Chromium"]);
});

test("uninstall removes what install wrote and leaves everything else", (t) => {
  const { home, userHome, manifestDir, env } = fixture(t);
  const support = path.join(userHome, "Library", "Application Support");
  mkdirSync(path.join(support, "Google", "Chrome"), { recursive: true });
  install({ home, userHome, env, platform: "darwin", manifestDirs: [manifestDir] });
  install({ home, userHome, env, platform: "darwin" });
  writeFileSync(path.join(manifestDir, "com.other.host.json"), "{}");
  mkdirSync(path.join(home, "browser", "logs"), { recursive: true });
  writeFileSync(path.join(home, "browser", "logs", "mcp-1.log"), "kept");

  const result = uninstall({ home, userHome, env, platform: "darwin" });
  const chromeDir = path.join(support, "Google", "Chrome", "NativeMessagingHosts");
  assert.deepEqual(result.removed.sort(), [
    path.join(manifestDir, `${HOST_NAME}.json`),
    path.join(chromeDir, `${HOST_NAME}.json`),
    path.join(home, "browser", "native-host"),
    path.join(home, "browser", "extension"),
    path.join(home, "browser", "install.json"),
  ].sort(), "both installs' manifests are remembered");
  assert.equal(existsSync(chromeDir), false, "a directory install created and left empty goes too");
  assert.equal(existsSync(path.join(manifestDir, "com.other.host.json")), true);
  assert.equal(existsSync(path.join(home, "browser", "logs", "mcp-1.log")), true);
  assert.equal(existsSync(path.join(support, "Google", "Chrome")), true);
  assert.deepEqual(uninstall({ home, userHome, env, platform: "darwin" }).removed, [], "a second uninstall finds nothing");
});

test("status notices a wrapper whose node is gone, and hosts or extensions on another protocol", (t) => {
  const { home, userHome, manifestDir, env } = fixture(t);
  const before = status({ home, userHome, env, platform: "darwin" });
  assert.equal(before.ok, false);
  assert.ok(before.problems.some((problem) => /wrapper is missing/.test(problem)));

  install({ home, userHome, env, platform: "darwin", manifestDirs: [manifestDir] });
  const fine = status({ home, userHome, env, platform: "darwin" });
  assert.deepEqual(fine.problems, []);
  assert.equal(fine.ok, true);
  assert.equal(fine.wrapper.nodePath, process.execPath);
  assert.deepEqual(fine.manifests.map((entry) => [entry.exists, entry.pointsToWrapper]), [[true, true]]);
  assert.match(fine.notes.join("\n"), /No browser is connected/);

  const wrapper = path.join(home, "browser", "native-host");
  writeFileSync(wrapper, wrapperScript({ platform: "darwin", nodePath: "/opt/old-node/bin/node", binPath: BIN_PATH, home }));
  const moved = status({ home, userHome, env, platform: "darwin" });
  assert.equal(moved.wrapper.nodeExists, false);
  assert.ok(moved.problems.some((problem) => /\/opt\/old-node\/bin\/node, which no longer exists/.test(problem)));

  install({ home, userHome, env, platform: "darwin", manifestDirs: [manifestDir] });
  mkdirSync(path.join(home, "browser", "hosts"), { recursive: true });
  writeFileSync(
    registryFile(home, process.pid),
    JSON.stringify({ pid: process.pid, endpoint: "/nonexistent.sock", protocol: PROTOCOL + 1, hostVersion: "9.9.9", startedAt: new Date().toISOString(), extension: { id: OUR_ID, version: "0.0.1", browser: { name: "Chrome", version: "158" }, protocol: PROTOCOL + 1 }, sessions: [{ id: "s1", label: "repo", name: "codex", pid: 1 }] }),
  );
  const mismatch = status({ home, userHome, env, platform: "darwin" });
  assert.equal(mismatch.hosts.length, 1);
  assert.ok(mismatch.problems.some((problem) => /running host .* speaks protocol 2/.test(problem)));
  assert.ok(mismatch.problems.some((problem) => /extension in Chrome 158 speaks protocol 2/.test(problem)));
  assert.match(formatStatus(mismatch), /s1: repo/);
});

test("Windows: a batch wrapper and reg arguments, written carefully", () => {
  const script = wrapperScript({ platform: "win32", nodePath: "C:\\Program Files\\nodejs\\node.exe", binPath: "C:\\Users\\a\\100%\\unieai-browser.mjs", home: "C:\\Users\\a\\.unieai" });
  assert.ok(script.startsWith("@echo off\r\n"));
  assert.match(script, /"C:\\Program Files\\nodejs\\node\.exe" "C:\\Users\\a\\100%%\\unieai-browser\.mjs" native-host --home "C:\\Users\\a\\\.unieai" %\*\r\n$/);
  assert.deepEqual(parseWrapper(script, { platform: "win32" }), { nodePath: "C:\\Program Files\\nodejs\\node.exe", binPath: "C:\\Users\\a\\100%\\unieai-browser.mjs", home: "C:\\Users\\a\\.unieai" });
  const key = "HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\com.unieai.code_browser";
  assert.deepEqual(regAddArgs(key, "C:\\Users\\a b\\.unieai\\browser\\com.unieai.code_browser.json"), ["add", key, "/ve", "/t", "REG_SZ", "/d", "C:\\Users\\a b\\.unieai\\browser\\com.unieai.code_browser.json", "/f"]);
  assert.deepEqual(regDeleteArgs(key), ["delete", key, "/f"]);
});

test("a POSIX wrapper survives quotes in paths; extension ids are checked", () => {
  const script = wrapperScript({ platform: "linux", nodePath: "/home/o'brien/.nvm/node", binPath: "/opt/u code/bin.mjs", home: "/home/o'brien/.unieai" });
  assert.deepEqual(parseWrapper(script, { platform: "linux" }), { nodePath: "/home/o'brien/.nvm/node", binPath: "/opt/u code/bin.mjs", home: "/home/o'brien/.unieai" });
  assert.equal(parseWrapper("#!/bin/sh\nexec node something\n", { platform: "linux" }), null);
  assert.throws(() => allowedExtensionIds({ extensionIds: ["not-an-id"], env: {} }), UsageError);
  assert.deepEqual(allowedExtensionIds({ env: { UNIEAI_BROWSER_EXTENSION_IDS: `${OTHER_ID}, ${OUR_ID}` } }), [OUR_ID, OTHER_ID]);
  assert.deepEqual(hostManifest({ wrapper: "/w", extensionIds: [OUR_ID] }).allowed_origins, [`chrome-extension://${OUR_ID}/`]);
  assert.doesNotMatch(configHint({ home: "/u/.unieai", nodePath: "/n", binPath: "/b", userHome: "/u" }), /env =/, "the default home needs no env line");
});
