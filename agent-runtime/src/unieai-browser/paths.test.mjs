// Copyright (c) 2026 UnieAI. All rights reserved.
// Where the browser bridge keeps its files, per OS (platform, home and env injected).
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import {
  MANIFEST_FILE,
  MAX_SOCKET_PATH_BYTES,
  browserDataDirs,
  leftoverExtensionDir,
  hostsDir,
  nativeMessagingDir,
  registryFile,
  socketEndpoint,
  unieaiHome,
  windowsManifestPath,
  windowsRegistryKeys,
  wrapperPath,
} from "./paths.mjs";

test("home: CODEX_HOME, then UNIEAI_HOME, then ~/.unieai (the uac server's order)", () => {
  assert.equal(unieaiHome({ env: { CODEX_HOME: "/c", UNIEAI_HOME: "/u" }, userHome: "/h" }), "/c");
  assert.equal(unieaiHome({ env: { UNIEAI_HOME: "/u" }, userHome: "/h" }), "/u");
  assert.equal(unieaiHome({ env: { CODEX_HOME: "" , UNIEAI_HOME: "/u" }, userHome: "/h" }), "/u");
  assert.equal(unieaiHome({ env: {}, userHome: "/h" }), path.join("/h", ".unieai"));
});

test("browser files live under <home>/browser", () => {
  assert.equal(hostsDir("/h/.unieai", { platform: "darwin" }), "/h/.unieai/browser/hosts");
  assert.equal(registryFile("/h/.unieai", 42, { platform: "linux" }), "/h/.unieai/browser/hosts/42.json");
  assert.equal(leftoverExtensionDir("/h/.unieai", { platform: "darwin" }), "/h/.unieai/browser/extension");
  assert.equal(wrapperPath("/h/.unieai", { platform: "darwin" }), "/h/.unieai/browser/native-host");
  assert.equal(wrapperPath("C:\\Users\\a\\.unieai", { platform: "win32" }), "C:\\Users\\a\\.unieai\\browser\\native-host.bat");
  assert.equal(windowsManifestPath("C:\\Users\\a\\.unieai"), `C:\\Users\\a\\.unieai\\browser\\${MANIFEST_FILE}`);
});

test("a short socket path stays in the hosts dir", () => {
  const socket = socketEndpoint("/h/.unieai", 123, { platform: "darwin", tmp: "/tmp", uid: 501 });
  assert.deepEqual(socket, { endpoint: "/h/.unieai/browser/hosts/123.sock", path: "/h/.unieai/browser/hosts/123.sock", fallback: false });
});

test("a socket path too long to bind falls back to a private dir under the temp dir", () => {
  const home = `/Users/someone/${"deeply/nested/".repeat(6)}.unieai`;
  assert.ok(Buffer.byteLength(`${home}/browser/hosts/123.sock`) > MAX_SOCKET_PATH_BYTES);
  const socket = socketEndpoint(home, 123, { platform: "darwin", tmp: "/var/folders/xy/T", uid: 501 });
  assert.deepEqual(socket, { endpoint: "/var/folders/xy/T/unieai-browser-501/123.sock", path: "/var/folders/xy/T/unieai-browser-501/123.sock", fallback: true });
  // Counted in bytes, not characters: a non-ASCII home reaches the limit sooner.
  const wide = `/Users/${"使用者".repeat(10)}/.unieai`;
  assert.equal(socketEndpoint(wide, 1, { platform: "linux", tmp: "/tmp", uid: 1000 }).fallback, true);
});

test("on Windows the endpoint is the named pipe derived from the socket path", () => {
  const socket = socketEndpoint("C:\\Users\\a\\.unieai", 7, { platform: "win32" });
  assert.match(socket.endpoint, /^\\\\\.\\pipe\\unieai-[0-9a-f]{16}$/);
  assert.equal(socket.path, null);
  assert.equal(socketEndpoint("C:\\Users\\A\\.UNIEAI", 7, { platform: "win32" }).endpoint, socket.endpoint, "pipe names ignore case like Windows paths");
});

test("manifest directories per OS follow the browser table", () => {
  const mac = browserDataDirs({ platform: "darwin", userHome: "/Users/a" });
  const base = "/Users/a/Library/Application Support";
  assert.deepEqual(
    mac.map((entry) => entry.dataDir),
    [
      "Google/Chrome",
      "Google/Chrome Beta",
      "Google/Chrome Dev",
      "Google/Chrome Canary",
      "Google/Chrome for Testing",
      "Chromium",
      "Microsoft Edge",
      "BraveSoftware/Brave-Browser",
      "Arc/User Data",
      "Vivaldi",
    ].map((dir) => `${base}/${dir}`),
  );
  const linux = browserDataDirs({ platform: "linux", userHome: "/home/a", env: {} });
  assert.deepEqual(
    linux.map((entry) => entry.dataDir),
    ["google-chrome", "google-chrome-beta", "google-chrome-unstable", "google-chrome-for-testing", "chromium", "microsoft-edge", "BraveSoftware/Brave-Browser", "vivaldi"].map((dir) => `/home/a/.config/${dir}`),
  );
  assert.equal(browserDataDirs({ platform: "linux", userHome: "/home/a", env: { XDG_CONFIG_HOME: "/xdg" } })[0].dataDir, "/xdg/google-chrome");
  assert.deepEqual(browserDataDirs({ platform: "win32", userHome: "C:\\Users\\a" }), []);
  assert.equal(nativeMessagingDir(`${base}/Google/Chrome`, { platform: "darwin" }), `${base}/Google/Chrome/NativeMessagingHosts`);
});

test("Windows registry keys for Chrome, Edge, Brave and Chromium", () => {
  assert.deepEqual(
    windowsRegistryKeys().map((entry) => entry.key),
    [
      "HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\com.unieai.code_browser",
      "HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\com.unieai.code_browser",
      "HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\com.unieai.code_browser",
      "HKCU\\Software\\Chromium\\NativeMessagingHosts\\com.unieai.code_browser",
    ],
  );
});
