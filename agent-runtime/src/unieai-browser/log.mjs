// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * log.mjs — logging for the browser bridge's processes. stdout belongs to
 * the protocol in both the MCP server and the native host, so logs go to
 * stderr; with UNIEAI_BROWSER_DEBUG=1 every line is kept as well in
 * `<home>/browser/logs/<name>-<pid>.log`.
 *
 * `log(line)` is debug detail (stderr only in debug mode); `log.warn(line)`
 * always reaches stderr.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { logsDir } from "./paths.mjs";

export function createLogger({ home, name, env = process.env, stderr = process.stderr, pid = process.pid }) {
  const debug = env.UNIEAI_BROWSER_DEBUG === "1";
  let file = null;
  if (debug && home) {
    try {
      mkdirSync(logsDir(home), { recursive: true, mode: 0o700 });
      file = path.join(logsDir(home), `${name}-${pid}.log`);
    } catch {}
  }
  const write = (line, toStderr) => {
    const text = `${new Date().toISOString()} ${name}[${pid}] ${line}\n`;
    if (file) {
      try {
        appendFileSync(file, text, { mode: 0o600 });
      } catch {}
    }
    if (toStderr) {
      try {
        stderr.write(text);
      } catch {}
    }
  };
  const log = (line) => write(line, debug);
  log.warn = (line) => write(line, true);
  log.debug = debug;
  log.file = file;
  return log;
}
