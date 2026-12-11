// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * cli.mjs — argument parsing for bin/unieai-browser.mjs, kept apart from
 * the entry point so it can be tested without running a command.
 */
import path from "node:path";

export const USAGE = `Usage: unieai browser <command> [options]

Commands:
  install     write the native host wrapper and manifests, copy the extension
                --extension-id ID   also allow this extension id (repeatable)
                --manifest-dir DIR  write the manifest only into DIR (repeatable)
                --json              print the result as JSON
                --open              then open the browser's extensions page and the
                                    extension folder, to load it unpacked
                --auto              the CLI's own run when a session starts: nothing after
                                    uninstall; keeps the ids and directories given before
  uninstall   remove what install wrote
                --manifest-dir DIR  also remove the manifest from DIR (repeatable)
                --json
  status      show the installation and the connected browsers
                --json
  mcp         run the MCP server on stdio
                --allow-origin PATTERN  an origin the session may use (repeatable;
                                        also UNIEAI_BROWSER_ALLOW_ORIGINS, comma separated)
  native-host run the native messaging host (Chrome starts it)

Options for every command:
  --home DIR  the UnieAI home (default: CODEX_HOME, UNIEAI_HOME, then ~/.unieai)
  -h, --help  show this help
`;

export class UsageError extends Error {}

const COMMANDS = {
  install: ["--extension-id", "--manifest-dir", "--json", "--open", "--auto"],
  uninstall: ["--manifest-dir", "--json"],
  status: ["--json"],
  mcp: ["--allow-origin"],
  "native-host": [],
};

/** Comma-separated list from an environment variable. */
const listFromEnv = (value) =>
  String(value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

/**
 * Parse the arguments after the script path. Returns `{ command: "help" }`
 * or `{ command, home, json, open, auto, extensionIds, manifestDirs, allowOrigins, positional }`;
 * throws UsageError on bad usage.
 */
export function parseArgs(argv, { env = process.env } = {}) {
  const [command, ...rest] = argv;
  if (!command || command === "-h" || command === "--help" || command === "help") return { command: "help" };
  const allowed = COMMANDS[command];
  if (!allowed) throw new UsageError(`Unknown command: ${command}`);
  const options = { command, home: null, json: false, open: false, auto: false, extensionIds: [], manifestDirs: [], allowOrigins: [], positional: [] };
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index];
    if (arg === "-h" || arg === "--help") return { command: "help" };
    const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const flag = eq > 0 ? arg.slice(0, eq) : arg;
    const inline = eq > 0 ? arg.slice(eq + 1) : undefined;
    const value = () => {
      if (inline !== undefined) return inline;
      const next = rest[++index];
      if (next === undefined || next.startsWith("--")) throw new UsageError(`${flag} needs a value`);
      return next;
    };
    if (flag === "--home") options.home = path.resolve(value());
    else if (allowed.includes(flag) && flag === "--json") options.json = true;
    else if (allowed.includes(flag) && flag === "--open") options.open = true;
    else if (allowed.includes(flag) && flag === "--auto") options.auto = true;
    else if (allowed.includes(flag) && flag === "--extension-id") options.extensionIds.push(value());
    else if (allowed.includes(flag) && flag === "--manifest-dir") options.manifestDirs.push(path.resolve(value()));
    else if (allowed.includes(flag) && flag === "--allow-origin") options.allowOrigins.push(value());
    // Chrome on Windows passes the calling window's handle to the host.
    else if (command === "native-host" && flag === "--parent-window") continue;
    // Chrome passes the calling extension's origin to the host.
    else if (command === "native-host" && !arg.startsWith("-")) options.positional.push(arg);
    else throw new UsageError(`Unknown option for ${command}: ${arg}`);
  }
  if (command === "mcp") options.allowOrigins = [...new Set([...options.allowOrigins, ...listFromEnv(env.UNIEAI_BROWSER_ALLOW_ORIGINS)])];
  return options;
}
