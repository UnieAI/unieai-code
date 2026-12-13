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
  regTreeIsEmpty,
  status,
  uninstall,
  UsageError,
  wrapperScript,
} from "./install.mjs";
import { installRecordPath, leftoverExtensionDir, registryFile, windowsManifestPath, wrapperPath } from "./paths.mjs";
import { HOST_NAME, PROTOCOL } from "./protocol.mjs";
import { parseArgs } from "./cli.mjs";
import { tempDir } from "./test-helpers.mjs";

const IS_WINDOWS = process.platform === "win32";
// The macOS layout, on whatever machine runs the tests: on Windows these
// paths mix separators (the home is a Windows path), which the file system takes.
const MAC = { platform: "darwin" };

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

test("install writes the wrapper and the manifest, nothing else", (t) => {
  const { home, userHome, manifestDir, env } = fixture(t);
  const summary = install({ home, userHome, env, platform: "darwin", manifestDirs: [manifestDir], extensionIds: [OTHER_ID] });
  const wrapper = wrapperPath(home, MAC);
  assert.equal(summary.wrapper, wrapper);
  if (!IS_WINDOWS) assert.equal(statSync(wrapper).mode & 0o777, 0o755);
  const script = readFileSync(wrapper, "utf8");
  assert.ok(script.startsWith("#!/bin/sh\n"));
  assert.match(script, /"\$@"\n$/, "the caller's origin is passed through");
  assert.deepEqual(parseWrapper(script, { platform: "darwin" }), { nodePath: process.execPath, binPath: BIN_PATH, home });

  assert.equal(existsSync(leftoverExtensionDir(home, MAC)), false, "no extension is copied");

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
  const text = formatInstall(summary);
  assert.match(text, /Add the Rabi for Chrome extension to your browser/);
  assert.doesNotMatch(text, /Load unpacked|chrome:\/\/extensions/);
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

test("install and uninstall remove the extension copy earlier versions left", (t) => {
  const { home, userHome, manifestDir, env } = fixture(t);
  const leftover = leftoverExtensionDir(home, MAC);
  const plant = () => {
    mkdirSync(path.join(leftover, "page"), { recursive: true });
    writeFileSync(path.join(leftover, "manifest.json"), "{}");
  };
  plant();
  install({ home, userHome, env, platform: "darwin", manifestDirs: [manifestDir] });
  assert.equal(existsSync(leftover), false);
  plant();
  assert.ok(uninstall({ home, userHome, env, platform: "darwin" }).removed.includes(leftover));
  assert.equal(existsSync(leftover), false);
});

test("install takes no --open", () => {
  assert.throws(() => parseArgs(["install", "--open"]), /Unknown option for install/);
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
    wrapperPath(home, MAC),
    installRecordPath(home, MAC),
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
  assert.doesNotMatch(script, /chcp/, "an all-ASCII wrapper leaves the code page alone");
});

test("Windows: a wrapper naming a non-ASCII path switches its console to UTF-8 before that line", () => {
  const script = wrapperScript({ platform: "win32", nodePath: "C:\\Program Files\\nodejs\\node.exe", binPath: "C:\\Users\\王小明\\code\\unieai-browser.mjs", home: "C:\\Users\\王小明\\.unieai" });
  const lines = script.split("\r\n");
  const chcp = lines.findIndex((line) => /chcp\.com" 65001 >nul$/.test(line));
  const run = lines.findIndex((line) => line.includes("native-host --home"));
  assert.ok(chcp > 0 && chcp < run);
  assert.deepEqual(parseWrapper(script, { platform: "win32" }), { nodePath: "C:\\Program Files\\nodejs\\node.exe", binPath: "C:\\Users\\王小明\\code\\unieai-browser.mjs", home: "C:\\Users\\王小明\\.unieai" });
});

test("Windows: an emptied registry tree is recognised whatever the default value is called", () => {
  const top = "HKCU\\Software\\Chromium\\NativeMessagingHosts";
  const empty = "\r\nHKEY_CURRENT_USER\\Software\\Chromium\\NativeMessagingHosts\r\n";
  assert.equal(regTreeIsEmpty(empty, top, top), true);
  assert.equal(regTreeIsEmpty(`${empty}    (預設值)    REG_SZ    \r\n`, top, top), true, "an empty default value counts as empty");
  assert.equal(regTreeIsEmpty(`${empty}\r\nHKEY_CURRENT_USER\\Software\\Chromium\\NativeMessagingHosts\\com.other.host\r\n    (Default)    REG_SZ    C:\\other.json\r\n`, top, top), false);
  const vendor = "HKCU\\Software\\Google";
  const chain = "\r\nHKEY_CURRENT_USER\\Software\\Google\r\n\r\nHKEY_CURRENT_USER\\Software\\Google\\Chrome\r\n\r\nHKEY_CURRENT_USER\\Software\\Google\\Chrome\\NativeMessagingHosts\r\n";
  assert.equal(regTreeIsEmpty(chain, vendor, "HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts"), true);
  assert.equal(regTreeIsEmpty(`${chain}    lastrun    REG_SZ    1332\r\n`, vendor, "HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts"), false, "a browser that ran since keeps its key");
});

/** A registry in memory, driven by the same `reg` arguments install passes. */
function fakeRegistry(existing) {
  const keys = new Map([...existing].map((key) => [key.toLowerCase(), { name: key, value: null }]));
  const calls = [];
  const ancestors = (key) => key.split("\\").map((_, index, parts) => parts.slice(0, index + 1).join("\\")).slice(2);
  const runReg = (args) => {
    calls.push(args);
    const [verb, key] = args;
    const lower = key.toLowerCase();
    if (verb === "add") {
      for (const ancestor of ancestors(key)) if (!keys.has(ancestor.toLowerCase())) keys.set(ancestor.toLowerCase(), { name: ancestor, value: null });
      keys.get(lower).value = args[args.indexOf("/d") + 1];
      return "The operation completed successfully.\r\n";
    }
    if (!keys.has(lower)) throw new Error("ERROR: The system was unable to find the specified registry key or value.");
    if (verb === "delete") {
      for (const other of [...keys.keys()]) if (other === lower || other.startsWith(`${lower}\\`)) keys.delete(other);
      return "";
    }
    const below = [...keys.values()].filter((entry) => entry.name.toLowerCase() === lower || (args.includes("/s") && entry.name.toLowerCase().startsWith(`${lower}\\`)));
    return below.map((entry) => `\r\n${entry.name.replace(/^HKCU/, "HKEY_CURRENT_USER")}\r\n${entry.value === null ? "" : `    (Default)    REG_SZ    ${entry.value}\r\n`}`).join("");
  };
  return { runReg, calls, has: (key) => keys.has(key.toLowerCase()), keys: () => [...keys.values()].map((entry) => entry.name).sort() };
}

test("Windows: install registers the browsers that have run (and Chrome), uninstall removes exactly that", { skip: !IS_WINDOWS && "writes Windows paths" }, (t) => {
  const { home, userHome, env } = fixture(t);
  const existing = ["HKCU\\Software", "HKCU\\Software\\Microsoft", "HKCU\\Software\\Microsoft\\Edge", "HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts", "HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\com.webex.meeting", "HKCU\\Software\\Chromium"];
  const reg = fakeRegistry(existing);
  const summary = install({ home, userHome, env, platform: "win32", runReg: reg.runReg });
  const manifestPath = windowsManifestPath(home);
  assert.equal(summary.wrapper, path.join(home, "browser", "native-host.bat"));
  assert.ok(readFileSync(summary.wrapper, "utf8").startsWith("@echo off\r\n"));
  assert.deepEqual(summary.manifests, [{ browser: "all", path: manifestPath, createdDir: false }]);
  assert.equal(JSON.parse(readFileSync(manifestPath, "utf8")).path, summary.wrapper);
  assert.deepEqual(
    summary.registryKeys.map(({ browser, createdKey }) => [browser, createdKey]),
    [
      ["Chrome", "HKCU\\Software\\Google"],
      ["Edge", null],
      ["Chromium", "HKCU\\Software\\Chromium\\NativeMessagingHosts"],
    ],
    "Brave never ran, so it gets nothing; what install had to create is remembered",
  );
  const added = reg.calls.filter(([verb]) => verb === "add");
  assert.deepEqual(added.map((args) => args[1]), summary.registryKeys.map((entry) => entry.key));
  assert.ok(added.every((args) => args.at(-2) === manifestPath));

  const again = install({ home, userHome, env, platform: "win32", runReg: reg.runReg });
  assert.deepEqual(again.registryKeys, summary.registryKeys, "installing again still knows which keys it created");

  const fine = status({ home, userHome, env, platform: "win32", runReg: reg.runReg });
  assert.deepEqual(fine.problems, []);
  assert.deepEqual(fine.registryKeys.filter((entry) => entry.ok).map((entry) => entry.browser), ["Chrome", "Edge", "Chromium"]);

  const removed = uninstall({ home, userHome, env, platform: "win32", runReg: reg.runReg });
  assert.deepEqual(reg.keys(), [...existing].sort(), "the registry is as it was before install");
  assert.deepEqual(removed.registryKeys.sort(), [...summary.registryKeys.map((entry) => entry.key), "HKCU\\Software\\Google", "HKCU\\Software\\Chromium\\NativeMessagingHosts"].sort());
  assert.equal(existsSync(path.join(home, "browser", "native-host.bat")), false);
  assert.equal(existsSync(manifestPath), false);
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
