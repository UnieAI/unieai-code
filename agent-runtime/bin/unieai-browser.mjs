#!/usr/bin/env node
// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * unieai-browser.mjs — UnieAI Code in the user's Chrome: install the native
 * messaging host and extension, check them, and run the MCP server and the
 * native host. The Rust CLI exposes the same commands as
 * `unieai browser <command>` and passes the arguments through.
 *
 *   node agent-runtime/bin/unieai-browser.mjs install [--extension-id ID]... [--manifest-dir DIR]... [--json] [--open] [--auto]
 *   node agent-runtime/bin/unieai-browser.mjs uninstall [--manifest-dir DIR]... [--json]
 *   node agent-runtime/bin/unieai-browser.mjs status [--json]
 *   node agent-runtime/bin/unieai-browser.mjs mcp [--allow-origin PATTERN]...
 *   node agent-runtime/bin/unieai-browser.mjs native-host <origin>
 *
 * Environment:
 *   CODEX_HOME / UNIEAI_HOME         the UnieAI home (default ~/.unieai); --home overrides
 *   UNIEAI_BROWSER_EXTENSION_IDS     more extension ids the host accepts (comma separated)
 *   UNIEAI_BROWSER_ALLOW_ORIGINS     more --allow-origin patterns for mcp (comma separated)
 *   UNIEAI_BROWSER_HOST              pid of the host the MCP server uses (default: the one whose
 *                                    side panel started UNIEAI_BROWSER_THREAD, else the newest)
 *   UNIEAI_BROWSER_THREAD            the agent thread an MCP server serves (set by the uac server)
 *   UNIEAI_BROWSER_CLI               the UnieAI Code CLI the native host runs to start the app
 *                                    server for the side panel ("none": never start it)
 *   UNIEAI_BROWSER_DEBUG=1           log to <home>/browser/logs/ and stderr
 *   UNIEAI_BROWSER_VIA_CLI=1         install leaves out the config.toml hint
 *   UNIEAI_BROWSER_CLI_VERSION       the CLI release install records (set by the Rust CLI)
 *   UNIEAI_BROWSER_MANIFEST_DIRS     manifest directories to use instead of the browsers' own
 *                                    (separated as PATH is; tests)
 */
import { parseArgs, USAGE, UsageError } from "../src/unieai-browser/cli.mjs";
import { createLogger } from "../src/unieai-browser/log.mjs";
import { unieaiHome } from "../src/unieai-browser/paths.mjs";

async function main(argv) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    process.stderr.write(`unieai browser: ${error.message}\n\n${USAGE}`);
    return 2;
  }
  if (options.command === "help") {
    process.stdout.write(USAGE);
    return 0;
  }
  const home = options.home ?? unieaiHome();

  switch (options.command) {
    case "install": {
      const { install, formatInstall, UsageError: InstallUsageError } = await import("../src/unieai-browser/install.mjs");
      let summary;
      try {
        summary = install({ home, extensionIds: options.extensionIds, manifestDirs: options.manifestDirs, open: options.open, auto: options.auto });
      } catch (error) {
        if (!(error instanceof InstallUsageError)) throw error;
        process.stderr.write(`unieai browser install: ${error.message}\n`);
        return 2;
      }
      if (summary.skipped) process.stdout.write(options.json ? `${JSON.stringify(summary)}\n` : "Not installed: automatic setup is off since `unieai browser uninstall`.\n");
      else process.stdout.write(options.json ? `${JSON.stringify(summary, null, 2)}\n` : `${formatInstall(summary)}\n`);
      return 0;
    }
    case "uninstall": {
      const { uninstall } = await import("../src/unieai-browser/install.mjs");
      const summary = uninstall({ home, manifestDirs: options.manifestDirs });
      if (options.json) process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
      else process.stdout.write(summary.removed.length ? `Removed:\n${summary.removed.map((file) => `  ${file}`).join("\n")}\n` : "Nothing to remove.\n");
      return 0;
    }
    case "status": {
      const { status, formatStatus } = await import("../src/unieai-browser/install.mjs");
      const report = status({ home });
      process.stdout.write(options.json ? `${JSON.stringify(report, null, 2)}\n` : `${formatStatus(report)}\n`);
      return 0;
    }
    case "mcp": {
      const { runMcpServer } = await import("../src/unieai-browser/mcp-server.mjs");
      process.on("SIGTERM", () => process.exit(0));
      process.on("SIGINT", () => process.exit(0));
      await runMcpServer({ home, allowOrigins: options.allowOrigins });
      // A tool call still waiting on the browser must not keep the process
      // alive once the engine has gone.
      process.exit(0);
      break;
    }
    case "native-host": {
      const { runNativeHost } = await import("../src/unieai-browser/host.mjs");
      const log = createLogger({ home, name: "host" });
      await runNativeHost({ home, args: options.positional, log });
      return 0;
    }
  }
  return 2;
}

process.exitCode = await main(process.argv.slice(2));
