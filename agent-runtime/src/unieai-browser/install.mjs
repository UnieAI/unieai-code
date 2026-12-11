// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * install.mjs — `unieai browser install | uninstall | status`.
 *
 * install writes, under `<home>/browser/`:
 *   native-host (native-host.bat)  the wrapper Chrome runs; it names node by
 *                                  absolute path because Chrome starts hosts
 *                                  with a bare environment where a version
 *                                  manager's node is not on PATH, and it passes
 *                                  the home explicitly for the same reason
 *   extension/                     a copy of the extension to load unpacked
 *   install.json                   what was written, so uninstall removes
 *                                  exactly that, and the UnieAI Code CLI the
 *                                  host runs to start the app server for the
 *                                  side panel (`cliLauncher`: the CLI that ran
 *                                  install, else `unieai` on PATH or beside
 *                                  node; Chrome's bare environment has no
 *                                  PATH to find it on)
 * and the native messaging manifest for every Chromium browser whose data
 * directory exists (or only into the `--manifest-dir`s given). On Windows the
 * manifest stays in `<home>/browser/` and HKCU registry values point at it.
 *
 * Registering the MCP server in config.toml is the Rust command's part; run
 * on its own, install prints the lines to add (not when
 * UNIEAI_BROWSER_VIA_CLI=1, which the Rust command sets).
 *
 * The CLI also runs `install --auto` by itself when a session starts and the
 * record says the registration is missing or stale (unieai_browser_auto.rs).
 * That run does nothing after `uninstall` (disabled.json), and keeps what an
 * earlier install was told: its extra extension ids and its manifest
 * directories. The record carries what the CLI compares on the next start:
 * `cliVersion`, `cliGiven` (the UNIEAI_BROWSER_CLI it was handed) and
 * `browserDirs` (which browser data directories existed).
 */
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { launcherToRecord } from "./app-server-start.mjs";
import { listHosts, pidAlive } from "./bridge-client.mjs";
import { writeJsonAtomic } from "./host.mjs";
import {
  browserDataDirs,
  browserHome,
  connectedMarkerPath,
  disabledMarkerPath,
  extensionDir,
  installRecordPath,
  MANIFEST_FILE,
  manifestDirsFromEnv,
  mcpStatePath,
  nativeMessagingDir,
  unieaiHome,
  windowsManifestPath,
  windowsRegistryKeys,
  wrapperPath,
} from "./paths.mjs";
import { BROWSER_VERSION, EXTENSION_IDS, HOST_NAME, MCP_SERVER_NAME, PROTOCOL } from "./protocol.mjs";

export const EXTENSION_SOURCE = fileURLToPath(new URL("../../browser-extension/", import.meta.url));
export const BIN_PATH = fileURLToPath(new URL("../../bin/unieai-browser.mjs", import.meta.url));

const EXTENSION_ID = /^[a-p]{32}$/;

/** Single-quote for /bin/sh. */
const shQuote = (text) => `'${String(text).replace(/'/g, "'\\''")}'`;
const shUnquote = (text) => text.replace(/'\\''/g, "'");
/** Double-quote for a .bat line; `%` would expand, `"` cannot occur in a Windows path. */
const batQuote = (text) => `"${String(text).replace(/%/g, "%%")}"`;

/** The wrapper's text. */
export function wrapperScript({ platform = process.platform, nodePath, binPath, home }) {
  if (platform === "win32") {
    // cmd reads a batch file line by line in the console's code page (the
    // system OEM page, such as 437 or 950), while this file is UTF-8. Switching
    // the host's own console to UTF-8 first makes the following lines decode
    // as written. Only needed, and only done, when a path is not ASCII.
    const ascii = [nodePath, binPath, home].every((text) => /^[\x20-\x7e]*$/.test(String(text)));
    return [
      "@echo off",
      "rem UnieAI Code browser bridge: Chrome runs this to start the native host.",
      "rem Written by UnieAI Code, which rewrites it when Node or UnieAI Code moves; `unieai browser install` rewrites it at once.",
      ...(ascii ? [] : ['"%SystemRoot%\\System32\\chcp.com" 65001 >nul']),
      `${batQuote(nodePath)} ${batQuote(binPath)} native-host --home ${batQuote(home)} %*`,
      "",
    ].join("\r\n");
  }
  return [
    "#!/bin/sh",
    "# UnieAI Code browser bridge: Chrome runs this to start the native host.",
    "# Written by UnieAI Code, which rewrites it when Node or UnieAI Code moves; `unieai browser install` rewrites it at once.",
    // Chrome passes the calling extension's origin (and on Windows a window handle) as arguments.
    `exec ${shQuote(nodePath)} ${shQuote(binPath)} native-host --home ${shQuote(home)} "$@"`,
    "",
  ].join("\n");
}

/** What a wrapper runs: `{ nodePath, binPath, home }`, or null when it is not one of ours. */
export function parseWrapper(text, { platform = process.platform } = {}) {
  if (platform === "win32") {
    const match = text.match(/^"([^"]+)" "([^"]+)" native-host --home "([^"]+)"/m);
    return match ? { nodePath: match[1].replace(/%%/g, "%"), binPath: match[2].replace(/%%/g, "%"), home: match[3].replace(/%%/g, "%") } : null;
  }
  const quoted = "'((?:[^']|'\\\\'')*)'";
  const match = text.match(new RegExp(`^exec ${quoted} ${quoted} native-host --home ${quoted}`, "m"));
  return match ? { nodePath: shUnquote(match[1]), binPath: shUnquote(match[2]), home: shUnquote(match[3]) } : null;
}

/** The native messaging manifest. */
export function hostManifest({ wrapper, extensionIds }) {
  return {
    name: HOST_NAME,
    description: "UnieAI Code browser bridge",
    path: wrapper,
    type: "stdio",
    allowed_origins: extensionIds.map((id) => `chrome-extension://${id}/`),
  };
}

/** Built-in ids, then `--extension-id`s, then UNIEAI_BROWSER_EXTENSION_IDS; each once. */
export function allowedExtensionIds({ extensionIds = [], env = process.env } = {}) {
  const fromEnv = String(env.UNIEAI_BROWSER_EXTENSION_IDS ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
  const ids = [...new Set([...EXTENSION_IDS, ...extensionIds, ...fromEnv])];
  const bad = ids.filter((id) => !EXTENSION_ID.test(id));
  if (bad.length) throw new UsageError(`Not an extension id: ${bad.join(", ")} (an id is 32 letters a to p, as chrome://extensions shows it).`);
  return ids;
}

export class UsageError extends Error {}

const readJson = (file) => {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
};

/** `reg` arguments that point `key`'s default value at the manifest. */
export const regAddArgs = (key, manifestPath) => ["add", key, "/ve", "/t", "REG_SZ", "/d", manifestPath, "/f"];
export const regDeleteArgs = (key) => ["delete", key, "/f"];
export const regQueryArgs = (key) => ["query", key, "/ve"];
export const regQueryTreeArgs = (key) => ["query", key, "/s"];

/** Whether registry `key` exists (`reg query` fails when it does not). */
function regKeyExists(runReg, key) {
  try {
    runReg(["query", key]);
    return true;
  } catch {
    return false;
  }
}

/**
 * The outermost key above `key` that does not exist yet, so `reg add` will
 * create it (and everything below it), or null. Checked from the top:
 * `HKCU\Software\Vendor`, then each level down to the parent of `key`.
 */
function firstMissingAncestor(runReg, key) {
  const parts = key.split("\\");
  for (let depth = 3; depth < parts.length; depth++) {
    const ancestor = parts.slice(0, depth).join("\\");
    if (!regKeyExists(runReg, ancestor)) return ancestor;
  }
  return null;
}

const fullHive = (key) => key.replace(/^HKCU\\/i, "HKEY_CURRENT_USER\\").toLowerCase();

/**
 * Whether `top` holds nothing but the empty chain of keys leading down to
 * `below`: no values with data, no other subkeys. Value names are not
 * compared, since `reg` prints the default value's name in the system language.
 */
export function regTreeIsEmpty(queryOutput, top, below) {
  const chain = fullHive(below);
  for (const line of String(queryOutput).split(/\r?\n/)) {
    if (!line.trim()) continue;
    if (/^HKEY_/i.test(line)) {
      const key = line.trim().toLowerCase();
      if (!(chain === key || chain.startsWith(`${key}\\`))) return false;
      continue;
    }
    const [, , type, data] = line.split(/\s{4}/);
    if (!(type === "REG_SZ" && !data)) return false;
  }
  return fullHive(below) === fullHive(top) || fullHive(below).startsWith(`${fullHive(top)}\\`);
}

// execFileSync passes each argument separately, so paths with spaces need no quoting.
const defaultRunReg = (args) => execFileSync("reg", args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true }).toString();

export const EXTENSIONS_PAGE = "chrome://extensions";

/**
 * The commands `install --open` runs so that loading the extension unpacked
 * takes two clicks: the browser's extensions page, and the folder to choose
 * (or drag onto that page). Linux has no common way to open a chrome:// page
 * from outside, so only the folder is opened there.
 */
export function openCommands({ extensionDir, platform = process.platform }) {
  if (platform === "darwin") {
    return [
      { command: "open", args: ["-a", "Google Chrome", EXTENSIONS_PAGE] },
      { command: "open", args: [extensionDir] },
    ];
  }
  if (platform === "win32") {
    // `start` is built into cmd; the empty title keeps a quoted path from being read as one.
    return [
      { command: "cmd", args: ["/c", "start", "", "chrome", EXTENSIONS_PAGE] },
      { command: "cmd", args: ["/c", "start", "", extensionDir] },
    ];
  }
  return [{ command: "xdg-open", args: [extensionDir] }];
}

const defaultRunOpen = ({ command, args }) => {
  const child = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true });
  child.on("error", () => {});
  child.unref();
};

/** Run `openCommands`; a command that fails to start only means the person opens the page themselves. Returns what was run. */
export function openForLoading({ extensionDir, platform = process.platform, runOpen = defaultRunOpen }) {
  const commands = openCommands({ extensionDir, platform });
  const opened = [];
  for (const entry of commands) {
    try {
      runOpen(entry);
      opened.push([entry.command, ...entry.args]);
    } catch {}
  }
  return opened;
}

/** The default home (`~/.unieai`), to know whether the config hint needs an env line. */
const isDefaultHome = (home, userHome) => path.resolve(home) === path.resolve(path.join(userHome, ".unieai"));

/** The config.toml lines that register the MCP server. */
export function configHint({ home, nodePath, binPath, userHome = homedir() }) {
  const lines = [`[mcp_servers.${MCP_SERVER_NAME}]`, `command = ${JSON.stringify(nodePath)}`, `args = [${JSON.stringify(binPath)}, "mcp"]`];
  // Engines start MCP servers with a minimal environment, so a home other
  // than the default has to be passed explicitly.
  if (!isDefaultHome(home, userHome)) lines.push(`env = { UNIEAI_HOME = ${JSON.stringify(home)} }`);
  return lines.join("\n");
}

/**
 * Copy the extension to `extDir` through a sibling folder, so a browser that
 * has it loaded finds the old files or the new ones, not a half-copied folder,
 * for all but the moment between the removal and the rename.
 */
function replaceExtensionCopy(extensionSource, extDir) {
  const staging = `${extDir}.${process.pid}.tmp`;
  rmSync(staging, { recursive: true, force: true });
  try {
    cpSync(extensionSource, staging, { recursive: true, filter: (source) => !path.basename(source).startsWith(".") });
    rmSync(extDir, { recursive: true, force: true });
    renameSync(staging, extDir);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

/**
 * Install. Returns a summary (also what `--json` prints).
 * @param {object} options
 * @param {string[]} [options.manifestDirs] write the manifest only into these directories
 * @param {boolean} [options.auto] the CLI's own run at a session start: nothing after `uninstall`,
 *   and the extension ids and manifest directories an earlier install was given are kept
 */
export function install({
  home,
  userHome = homedir(),
  platform = process.platform,
  env = process.env,
  extensionIds = [],
  manifestDirs = [],
  nodePath = process.execPath,
  binPath = BIN_PATH,
  extensionSource = EXTENSION_SOURCE,
  runReg = defaultRunReg,
  now = () => new Date(),
  open = false,
  runOpen = defaultRunOpen,
  findLauncher = launcherToRecord,
  auto = false,
} = {}) {
  const disabledFile = disabledMarkerPath(home, { platform });
  if (auto && existsSync(disabledFile)) return { home, skipped: "disabled" };
  const previous = readJson(installRecordPath(home, { platform }));
  const keptIds = auto && Array.isArray(previous?.extensionIds) ? previous.extensionIds.filter((id) => typeof id === "string") : [];
  const ids = allowedExtensionIds({ extensionIds: [...keptIds, ...extensionIds], env });
  const keptDirs = auto && Array.isArray(previous?.manifestDirs) ? previous.manifestDirs.filter((dir) => typeof dir === "string") : [];
  const customDirs = manifestDirs.length ? manifestDirs : manifestDirsFromEnv({ env, platform }).length ? manifestDirsFromEnv({ env, platform }) : keptDirs;
  const root = browserHome(home, { platform });
  mkdirSync(root, { recursive: true, mode: 0o700 });

  const wrapper = wrapperPath(home, { platform });
  writeFileSync(wrapper, wrapperScript({ platform, nodePath, binPath, home }), { mode: 0o755 });
  if (platform !== "win32") chmodSync(wrapper, 0o755);

  const extDir = extensionDir(home, { platform });
  replaceExtensionCopy(extensionSource, extDir);
  const extensionVersion = readJson(path.join(extDir, "manifest.json"))?.version ?? null;

  const manifest = `${JSON.stringify(hostManifest({ wrapper, extensionIds: ids }), null, 2)}\n`;
  const manifests = [];
  const registryKeys = [];
  const writeManifest = (browser, dir) => {
    const createdDir = !existsSync(dir);
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, MANIFEST_FILE);
    writeFileSync(file, manifest);
    const before = previous?.manifests?.find((entry) => entry.path === file);
    manifests.push({ browser, path: file, createdDir: createdDir || Boolean(before?.createdDir) });
  };

  let browserDirs = [];
  if (customDirs.length) {
    for (const dir of customDirs) writeManifest("custom", path.resolve(dir));
  } else if (platform === "win32") {
    const file = windowsManifestPath(home);
    writeFileSync(file, manifest);
    manifests.push({ browser: "all", path: file, createdDir: false });
    for (const { browser, key, vendorKey } of windowsRegistryKeys()) {
      // As with the data directories elsewhere, only browsers that have run
      // for this user; Chrome always, so it finds the host on its first run.
      const before = previous?.registryKeys?.find((entry) => entry.key === key);
      if (!before && browser !== "Chrome" && !regKeyExists(runReg, vendorKey)) continue;
      const createdKey = before ? (before.createdKey ?? null) : firstMissingAncestor(runReg, key);
      runReg(regAddArgs(key, file));
      registryKeys.push({ browser, key, createdKey });
    }
  } else {
    browserDirs = browserDataDirs({ platform, userHome, env }).map(({ browser, dataDir }) => ({ browser, dataDir, present: existsSync(dataDir) }));
    for (const { browser, dataDir, present } of browserDirs) {
      if (present) writeManifest(browser, nativeMessagingDir(dataDir, { platform }));
    }
  }

  // Keep what an earlier install wrote elsewhere, so uninstall still finds it.
  const kept = (previous?.manifests ?? []).filter((entry) => !manifests.some((m) => m.path === entry.path) && existsSync(entry.path));
  const keptKeys = (previous?.registryKeys ?? []).filter((entry) => !registryKeys.some((k) => k.key === entry.key));
  const record = {
    version: BROWSER_VERSION,
    protocol: PROTOCOL,
    installedAt: now().toISOString(),
    nodePath,
    binPath,
    // Looked up now, from the user's terminal: Chrome later starts the host with no PATH to find it on.
    cliLauncher: findLauncher({ env, platform, nodePath }),
    wrapper,
    extensionDir: extDir,
    extensionIds: ids,
    manifests: [...manifests, ...kept],
    registryKeys: [...registryKeys, ...keptKeys],
    // What the CLI compares at each start to tell whether to run install again.
    auto,
    cliVersion: env.UNIEAI_BROWSER_CLI_VERSION || null,
    cliGiven: env.UNIEAI_BROWSER_CLI || null,
    manifestDirs: customDirs.map((dir) => path.resolve(dir)),
    browserDirs,
  };
  writeJsonAtomic(installRecordPath(home, { platform }), record);
  // An install by hand turns automatic setup back on.
  if (!auto) rmSync(disabledFile, { force: true });

  return {
    home,
    wrapper,
    extensionDir: extDir,
    extensionVersion,
    extensionIds: ids,
    manifests,
    registryKeys,
    configHint: env.UNIEAI_BROWSER_VIA_CLI === "1" ? null : configHint({ home, nodePath, binPath, userHome }),
    opened: open && !auto ? openForLoading({ extensionDir: extDir, platform, runOpen }) : [],
  };
}

/** Human-readable lines for an install summary. */
export function formatInstall(summary, { platform = process.platform } = {}) {
  const lines = [`Installed the UnieAI Code browser bridge in ${path.dirname(summary.wrapper)}.`, "UnieAI Code keeps it up to date by itself each time it starts; `unieai browser uninstall` turns that off."];
  if (summary.manifests.length) {
    lines.push("Native messaging manifest written for:");
    for (const entry of summary.manifests) lines.push(`  ${entry.browser}: ${entry.path}`);
  } else {
    lines.push("No Chromium browser was found, so no native messaging manifest was written. Install Chrome, then run this again.");
  }
  for (const entry of summary.registryKeys) lines.push(`  registry: ${entry.key}`);
  lines.push("", "Next:");
  if (summary.opened?.length) {
    lines.push(`  1. On the extensions page that just opened, turn on Developer mode, click "Load unpacked" and choose`);
    lines.push(`     the folder that opened beside it (or drag that folder onto the page):`);
  } else {
    lines.push(`  1. Open chrome://extensions, turn on Developer mode, click "Load unpacked" and choose:`);
  }
  lines.push(`       ${summary.extensionDir}`);
  // The macOS file picker hides dot folders such as ~/.unieai.
  if (platform === "darwin" && summary.extensionDir.split("/").some((part) => part.startsWith("."))) lines.push("     The file picker hides that folder: press ⌘⇧G and paste the path.");
  lines.push("     Already loaded? Click its reload button so it picks up this version.");
  if (summary.configHint) {
    lines.push("  2. Add the MCP server to config.toml in your UnieAI home:", "", ...summary.configHint.split("\n").map((line) => `       ${line}`), "");
    lines.push("  3. Check the connection with `unieai browser status`.");
  } else {
    lines.push("  2. Check the connection with `unieai browser status`.");
  }
  return lines.join("\n");
}

/**
 * Remove what install wrote. Logs and the hosts registry stay. Leaves
 * disabled.json behind, so the CLI does not register the bridge again at its
 * next start; an explicit `install` removes it.
 */
export function uninstall({ home, userHome = homedir(), platform = process.platform, env = process.env, manifestDirs = [], runReg = defaultRunReg, now = () => new Date() } = {}) {
  const recordFile = installRecordPath(home, { platform });
  const record = readJson(recordFile);
  const wrapper = wrapperPath(home, { platform });
  const removed = [];
  const candidates = new Map();
  for (const entry of record?.manifests ?? []) candidates.set(entry.path, entry);
  for (const dir of [...manifestDirs, ...manifestDirsFromEnv({ env, platform })]) {
    const file = path.join(path.resolve(dir), MANIFEST_FILE);
    if (!candidates.has(file)) candidates.set(file, { path: file, createdDir: false });
  }
  if (!record && !manifestDirs.length && !manifestDirsFromEnv({ env, platform }).length && platform !== "win32") {
    for (const { dataDir } of browserDataDirs({ platform, userHome, env })) {
      const file = path.join(nativeMessagingDir(dataDir, { platform }), MANIFEST_FILE);
      if (readJson(file)?.path === wrapper) candidates.set(file, { path: file, createdDir: false });
    }
  }
  for (const entry of candidates.values()) {
    const manifest = readJson(entry.path);
    if (manifest?.name !== HOST_NAME) continue;
    rmSync(entry.path, { force: true });
    removed.push(entry.path);
    if (entry.createdDir) {
      try {
        if (!readdirSync(path.dirname(entry.path)).length) rmdirSync(path.dirname(entry.path));
      } catch {}
    }
  }
  const registryKeys = [];
  for (const { key, createdKey } of record?.registryKeys ?? []) {
    try {
      runReg(regDeleteArgs(key));
      registryKeys.push(key);
    } catch {}
    // The keys install had to create above the value go too, unless
    // something else has been put in them since.
    if (!createdKey) continue;
    try {
      const parent = key.split("\\").slice(0, -1).join("\\");
      if (regTreeIsEmpty(runReg(regQueryTreeArgs(createdKey)), createdKey, parent)) {
        runReg(regDeleteArgs(createdKey));
        registryKeys.push(createdKey);
      }
    } catch {}
  }
  for (const file of [wrapper, extensionDir(home, { platform }), recordFile, connectedMarkerPath(home, { platform }), mcpStatePath(home, { platform })]) {
    if (existsSync(file)) {
      rmSync(file, { recursive: true, force: true });
      removed.push(file);
    }
  }
  const disabledFile = disabledMarkerPath(home, { platform });
  try {
    mkdirSync(browserHome(home, { platform }), { recursive: true, mode: 0o700 });
    writeJsonAtomic(disabledFile, { disabledAt: now().toISOString(), by: "unieai browser uninstall" });
  } catch {}
  return { home, removed, registryKeys, disabled: existsSync(disabledFile) };
}

/** The state of the installation and the live hosts. */
export function status({
  home,
  userHome = homedir(),
  platform = process.platform,
  env = process.env,
  runReg = defaultRunReg,
  isAlive = pidAlive,
  exists = existsSync,
} = {}) {
  const problems = [];
  const notes = [];
  const record = readJson(installRecordPath(home, { platform }));

  const wrapperFile = wrapperPath(home, { platform });
  const wrapper = { path: wrapperFile, exists: exists(wrapperFile), nodePath: null, nodeExists: false, binPath: null, binExists: false };
  if (!wrapper.exists) {
    problems.push("The native host wrapper is missing; run `unieai browser install`.");
  } else {
    const parsed = parseWrapper(readFileSync(wrapperFile, "utf8"), { platform });
    if (!parsed) {
      problems.push(`${wrapperFile} is not a wrapper this version wrote; run \`unieai browser install\` again.`);
    } else {
      Object.assign(wrapper, { nodePath: parsed.nodePath, binPath: parsed.binPath, nodeExists: exists(parsed.nodePath), binExists: exists(parsed.binPath) });
      if (!wrapper.nodeExists) problems.push(`The wrapper runs ${parsed.nodePath}, which no longer exists (Node was moved or upgraded); run \`unieai browser install\` again.`);
      if (!wrapper.binExists) problems.push(`The wrapper runs ${parsed.binPath}, which no longer exists; run \`unieai browser install\` again.`);
    }
  }

  const extDir = extensionDir(home, { platform });
  const extensionCopy = { dir: extDir, exists: exists(path.join(extDir, "manifest.json")), version: null };
  if (extensionCopy.exists) {
    extensionCopy.version = readJson(path.join(extDir, "manifest.json"))?.version ?? null;
    if (extensionCopy.version !== BROWSER_VERSION) problems.push(`The extension copy is version ${extensionCopy.version}, this UnieAI Code ships ${BROWSER_VERSION}; run \`unieai browser install\` and reload the extension.`);
  } else {
    problems.push("The extension copy is missing; run `unieai browser install`.");
  }

  const manifests = [];
  const registryKeys = [];
  const checkManifest = (browser, file) => {
    if (manifests.some((entry) => entry.path === file)) return;
    const manifest = exists(file) ? readJson(file) : null;
    const entry = { browser, path: file, exists: Boolean(manifest), pointsToWrapper: manifest?.path === wrapperFile, origins: manifest?.allowed_origins ?? [] };
    manifests.push(entry);
    if (manifest && !entry.pointsToWrapper) problems.push(`${file} starts ${manifest.path}, not ${wrapperFile}; run \`unieai browser install\` again.`);
  };
  for (const entry of record?.manifests ?? []) checkManifest(entry.browser, entry.path);
  const envDirs = manifestDirsFromEnv({ env, platform });
  if (envDirs.length) {
    for (const dir of envDirs) checkManifest("custom", path.join(dir, MANIFEST_FILE));
    if (!manifests.some((entry) => entry.exists && entry.pointsToWrapper)) problems.push("No browser has the native messaging manifest; run `unieai browser install`.");
  } else if (platform === "win32") {
    checkManifest("all", windowsManifestPath(home));
    for (const { browser, key } of windowsRegistryKeys()) {
      let value = null;
      try {
        value = runReg(regQueryArgs(key)).match(/REG_SZ\s+(.+?)\s*$/m)?.[1] ?? null;
      } catch {}
      registryKeys.push({ browser, key, value, ok: value === windowsManifestPath(home) });
    }
    if (!registryKeys.some((entry) => entry.ok)) problems.push("No browser's registry names the native messaging manifest; run `unieai browser install`.");
  } else {
    for (const { browser, dataDir } of browserDataDirs({ platform, userHome, env })) {
      if (exists(dataDir)) checkManifest(browser, path.join(nativeMessagingDir(dataDir, { platform }), MANIFEST_FILE));
    }
    if (!manifests.some((entry) => entry.exists && entry.pointsToWrapper)) problems.push("No browser has the native messaging manifest; run `unieai browser install`.");
  }

  const hosts = listHosts({ home, platform, isAlive }).map((entry) => {
    const hostProblems = [];
    if (entry.protocol !== PROTOCOL) hostProblems.push(`The running host (pid ${entry.pid}) speaks protocol ${entry.protocol}, this UnieAI Code speaks ${PROTOCOL}; restart the browser after \`unieai browser install\`.`);
    const ext = entry.extension;
    if (ext && ext.protocol !== PROTOCOL) hostProblems.push(`The extension in ${browserName(ext.browser)} speaks protocol ${ext.protocol}, this UnieAI Code speaks ${PROTOCOL}; run \`unieai browser install\` and reload the extension.`);
    else if (ext && ext.version !== BROWSER_VERSION) hostProblems.push(`The extension loaded in ${browserName(ext.browser)} is version ${ext.version}; reload it at chrome://extensions to use ${BROWSER_VERSION}.`);
    if (!ext) hostProblems.push(`The host (pid ${entry.pid}) has not heard from the extension yet.`);
    problems.push(...hostProblems);
    return { pid: entry.pid, startedAt: entry.startedAt, hostVersion: entry.hostVersion, protocol: entry.protocol, origin: entry.origin, endpoint: entry.endpoint, extension: ext ?? null, sessions: entry.sessions ?? [], problems: hostProblems };
  });
  if (!hosts.length) notes.push("No browser is connected now. Open Chrome with the UnieAI Code extension enabled.");
  const autoSetup = exists(disabledMarkerPath(home, { platform })) ? "off" : "on";
  if (autoSetup === "off") notes.push("Automatic setup is off since `unieai browser uninstall`; `unieai browser install` turns it back on.");

  return { home, version: BROWSER_VERSION, protocol: PROTOCOL, ok: problems.length === 0, problems, notes, autoSetup, wrapper, extension: extensionCopy, manifests, registryKeys, hosts };
}

const browserName = (browser) => (browser?.name ? `${browser.name}${browser.version ? ` ${browser.version}` : ""}` : "the browser");

/** Human-readable lines for a status. */
export function formatStatus(report) {
  const lines = [`UnieAI Code browser bridge ${report.version} (protocol ${report.protocol}), home ${report.home}`];
  const w = report.wrapper;
  lines.push(`Wrapper: ${w.exists ? w.path : "missing"}${w.nodePath ? ` (node ${w.nodePath}${w.nodeExists ? "" : ", missing"})` : ""}`);
  lines.push(`Extension copy: ${report.extension.exists ? `${report.extension.dir} (version ${report.extension.version})` : "missing"}`);
  const present = report.manifests.filter((entry) => entry.exists);
  lines.push(`Manifests: ${present.length ? present.map((entry) => `${entry.browser}`).join(", ") : "none"}`);
  for (const entry of report.registryKeys) lines.push(`  ${entry.key}: ${entry.ok ? "ok" : entry.value ?? "missing"}`);
  if (report.hosts.length) {
    lines.push("Connected browsers:");
    for (const host of report.hosts) {
      const ext = host.extension;
      lines.push(`  ${ext ? `${browserName(ext.browser)}, extension ${ext.version}` : "a browser (extension not heard from)"}; host pid ${host.pid}, ${host.sessions.length} session${host.sessions.length === 1 ? "" : "s"}`);
      for (const session of host.sessions) lines.push(`    ${session.id}: ${session.label ?? "?"} (${session.name ?? "?"}, pid ${session.pid ?? "?"})`);
    }
  }
  for (const note of report.notes) lines.push(note);
  if (report.problems.length) {
    lines.push("Problems:");
    for (const problem of report.problems) lines.push(`  - ${problem}`);
  } else {
    lines.push("No problems found.");
  }
  return lines.join("\n");
}

export { unieaiHome };
