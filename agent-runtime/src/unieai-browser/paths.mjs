// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * paths.mjs — where the browser bridge keeps its files, per OS.
 *
 *   <home>/browser/native-host        wrapper Chrome runs (native-host.bat on Windows)
 *   <home>/browser/hosts/<pid>.json   live host registry
 *   <home>/browser/hosts/<pid>.sock   host socket (see socketEndpoint for long paths)
 *   <home>/browser/logs/              debug logs (UNIEAI_BROWSER_DEBUG=1)
 *
 * Everything takes the platform, user home and environment as arguments so
 * the per-OS answers can be tested on any machine.
 */
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { nodeSocketEndpoint } from "../app-server/unieai-local-endpoint.mjs";
import { HOST_NAME } from "./protocol.mjs";

/**
 * The UnieAI home. Same order as the uac server (bin/unieai-uac-server.mjs):
 * CODEX_HOME, then UNIEAI_HOME, then ~/.unieai.
 */
export function unieaiHome({ env = process.env, userHome = homedir() } = {}) {
  return env.CODEX_HOME || env.UNIEAI_HOME || path.join(userHome, ".unieai");
}

const pathFor = (platform) => (platform === "win32" ? path.win32 : path.posix);

export const browserHome = (home, { platform = process.platform } = {}) => pathFor(platform).join(home, "browser");
export const hostsDir = (home, opts) => pathFor(opts?.platform ?? process.platform).join(browserHome(home, opts), "hosts");
export const logsDir = (home, opts) => pathFor(opts?.platform ?? process.platform).join(browserHome(home, opts), "logs");
/** Where earlier versions copied an extension to load unpacked; install and uninstall remove it. */
export const leftoverExtensionDir = (home, opts) => pathFor(opts?.platform ?? process.platform).join(browserHome(home, opts), "extension");
export const installRecordPath = (home, opts) => pathFor(opts?.platform ?? process.platform).join(browserHome(home, opts), "install.json");
export const registryFile = (home, pid, opts) => pathFor(opts?.platform ?? process.platform).join(hostsDir(home, opts), `${pid}.json`);

/*
 * Setting the bridge up without a terminal step (the Rust CLI's
 * unieai_browser_auto.rs reads and writes the same names):
 *   disabled.json   `uninstall` wrote it: nothing registers the bridge again
 *                   until an explicit `install`
 *   connected.json  the host wrote it at the extension's first hello on this
 *                   machine: from then on the browser MCP server belongs in config.toml
 *   mcp.json        the CLI wrote it once it dealt with config.toml's entry,
 *                   so a removed entry is not added back
 *   install.lock    held while an install runs, so concurrent starts do it once
 */
export const disabledMarkerPath = (home, opts) => pathFor(opts?.platform ?? process.platform).join(browserHome(home, opts), "disabled.json");
export const connectedMarkerPath = (home, opts) => pathFor(opts?.platform ?? process.platform).join(browserHome(home, opts), "connected.json");
export const mcpStatePath = (home, opts) => pathFor(opts?.platform ?? process.platform).join(browserHome(home, opts), "mcp.json");

/**
 * UNIEAI_BROWSER_MANIFEST_DIRS: directories (separated as PATH is) to write
 * the manifest into instead of the browsers' own, as `--manifest-dir` does;
 * on Windows it also leaves the registry alone. For tests and the
 * end-to-end harness, which must never touch the real browsers.
 */
export function manifestDirsFromEnv({ env = process.env, platform = process.platform } = {}) {
  const p = pathFor(platform);
  return String(env.UNIEAI_BROWSER_MANIFEST_DIRS ?? "")
    .split(p.delimiter)
    .map((dir) => dir.trim())
    .filter(Boolean)
    .map((dir) => p.resolve(dir));
}

/** The wrapper Chrome starts: a shell script, or a batch file on Windows. */
export function wrapperPath(home, { platform = process.platform } = {}) {
  return pathFor(platform).join(browserHome(home, { platform }), platform === "win32" ? "native-host.bat" : "native-host");
}

/** File name of the native messaging manifest. */
export const MANIFEST_FILE = `${HOST_NAME}.json`;

/**
 * A unix socket path longer than this does not bind on macOS (sun_path is
 * 104 bytes there, 108 on Linux, both counting the terminating NUL).
 */
export const MAX_SOCKET_PATH_BYTES = 100;

/** The directory long socket paths fall back to: private to the user, under the OS temp dir. */
export function fallbackSocketDir({ tmp = tmpdir(), uid = process.getuid?.() ?? 0 } = {}) {
  return path.posix.join(tmp, `unieai-browser-${uid}`);
}

/**
 * Where host `pid` listens. `{ endpoint, path, fallback }`: `endpoint` is what
 * `net.listen` / `net.connect` take; `path` is the socket file to remove
 * afterwards (null for a Windows pipe); `fallback` says the temp-dir fallback
 * was used because `<home>/browser/hosts/<pid>.sock` is too long to bind.
 */
export function socketEndpoint(home, pid, { platform = process.platform, tmp = tmpdir(), uid = process.getuid?.() ?? 0 } = {}) {
  const preferred = pathFor(platform).join(hostsDir(home, { platform }), `${pid}.sock`);
  if (platform === "win32") return { endpoint: nodeSocketEndpoint(preferred, { windows: true }), path: null, fallback: false };
  if (Buffer.byteLength(preferred, "utf8") <= MAX_SOCKET_PATH_BYTES) return { endpoint: preferred, path: preferred, fallback: false };
  const fallback = path.posix.join(fallbackSocketDir({ tmp, uid }), `${pid}.sock`);
  return { endpoint: fallback, path: fallback, fallback: true };
}

/**
 * Per-browser user-level data directories, as `{ browser, dataDir }`. The
 * native messaging manifest goes in `<dataDir>/NativeMessagingHosts/`, and
 * only for browsers whose data directory exists. Windows uses the registry
 * instead (see `windowsRegistryKeys`), so it has none here.
 */
export function browserDataDirs({ platform = process.platform, userHome = homedir(), env = process.env } = {}) {
  if (platform === "darwin") {
    const base = path.posix.join(userHome, "Library", "Application Support");
    return [
      ["Chrome", "Google/Chrome"],
      ["Chrome Beta", "Google/Chrome Beta"],
      ["Chrome Dev", "Google/Chrome Dev"],
      ["Chrome Canary", "Google/Chrome Canary"],
      ["Chrome for Testing", "Google/Chrome for Testing"],
      ["Chromium", "Chromium"],
      ["Edge", "Microsoft Edge"],
      ["Brave", "BraveSoftware/Brave-Browser"],
      ["Arc", "Arc/User Data"],
      ["Vivaldi", "Vivaldi"],
    ].map(([browser, dir]) => ({ browser, dataDir: path.posix.join(base, dir) }));
  }
  if (platform === "linux" || platform === "freebsd" || platform === "openbsd") {
    const base = env.XDG_CONFIG_HOME || path.posix.join(userHome, ".config");
    return [
      ["Chrome", "google-chrome"],
      ["Chrome Beta", "google-chrome-beta"],
      ["Chrome Dev", "google-chrome-unstable"],
      ["Chrome for Testing", "google-chrome-for-testing"],
      ["Chromium", "chromium"],
      ["Edge", "microsoft-edge"],
      ["Brave", "BraveSoftware/Brave-Browser"],
      ["Vivaldi", "vivaldi"],
    ].map(([browser, dir]) => ({ browser, dataDir: path.posix.join(base, dir) }));
  }
  return [];
}

/** `<dir>/NativeMessagingHosts/` for a browser data dir or a `--user-data-dir` profile. */
export const nativeMessagingDir = (dataDir, { platform = process.platform } = {}) => pathFor(platform).join(dataDir, "NativeMessagingHosts");

/**
 * Registry keys whose default value names the manifest file, on Windows, with
 * the browser's own key (`vendorKey`), which exists once it has run for this user.
 */
export function windowsRegistryKeys() {
  return [
    ["Chrome", "Google\\Chrome"],
    ["Edge", "Microsoft\\Edge"],
    ["Brave", "BraveSoftware\\Brave-Browser"],
    ["Chromium", "Chromium"],
  ].map(([browser, vendor]) => ({ browser, vendorKey: `HKCU\\Software\\${vendor}`, key: `HKCU\\Software\\${vendor}\\NativeMessagingHosts\\${HOST_NAME}` }));
}

/** On Windows the manifest lives in the browser home, named by the registry. */
export const windowsManifestPath = (home) => path.win32.join(browserHome(home, { platform: "win32" }), MANIFEST_FILE);
