// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * source-paths.mjs — a script or stylesheet location as the browser reports
 * it, turned into the workspace file it came from, so the model can open it:
 *
 *   http://localhost:5173/src/App.tsx?t=123:42:13     → src/App.tsx:42:13
 *   http://localhost:5173/@fs/<cwd>/lib/x.ts:3         → lib/x.ts:3
 *   webpack-internal:///./src/x.js:10:2                → src/x.js:10:2
 *   webpack-internal:///(app-pages-browser)/./src/x.js → src/x.js
 *   webpack://app/./src/x.js                           → src/x.js
 *   http://localhost:3000/_next/static/chunks/a.js     → .next/static/chunks/a.js
 *   file:///<cwd>/src/x.js:10                          → src/x.js:10
 *   <cwd>/src/App.tsx:42                               → src/App.tsx:42
 *   C:\work\app\src\App.tsx:42, C:/work/app/src/App.tsx:42 (Windows)
 *
 * A location is rewritten only when the file exists under `cwd`; anything
 * else is left as it is. http(s) URLs are mapped only for development hosts
 * (localhost, loopback and private addresses, `.local`), since a page on a
 * public site serving `/index.js` says nothing about the workspace.
 * Pure: `exists(absolutePath)` is injected.
 */
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const defaultExists = (file) => {
  try {
    return existsSync(file) && statSync(file).isFile();
  } catch {
    return false;
  }
};

const DEV_HOST = /^(localhost|.*\.localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1\]|::1|10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}|[^.]+\.local)$/i;

/** Split `…:42:13` / `…:42` off the end. */
function splitPosition(text) {
  const match = /^(.*?)((?::\d+){1,2})$/.exec(text);
  return match ? { location: match[1], position: match[2] } : { location: text, position: "" };
}

const stripQuery = (text) => text.replace(/[?#].*$/, "");

function decode(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** Candidate paths, relative to cwd or absolute, for one location without its position. */
function candidates(location, cwd) {
  let match;
  if ((match = /^webpack-internal:\/\/\/(.*)$/.exec(location))) {
    // Next.js prefixes a layer: (app-pages-browser)/./src/x.js
    const rest = match[1].replace(/^\([^)]*\)\//, "");
    return [rest];
  }
  if ((match = /^webpack:\/\/[^/]*\/(.*)$/.exec(location))) return [match[1].replace(/^\([^)]*\)\//, "")];
  if ((match = /^https?:\/\/([^/]+)(\/.*)?$/i.exec(location))) {
    const host = match[1].replace(/:\d+$/, "");
    if (!DEV_HOST.test(host)) return [];
    const pathname = decode(stripQuery(match[2] ?? "/"));
    // On Windows Vite writes the drive after the prefix: /@fs/C:/work/app/x.ts
    if (pathname.startsWith("/@fs/")) return [pathname.slice("/@fs".length).replace(/^\/(?=[A-Za-z]:\/)/, "")];
    if (pathname.startsWith("/_next/")) return [`.next/${pathname.slice("/_next/".length)}`];
    return [pathname.replace(/^\/+/, "")];
  }
  if (/^file:\/\//i.test(location)) {
    try {
      return [fileURLToPath(stripQuery(location))];
    } catch {
      return [];
    }
  }
  // Whether it is under cwd is checked by the caller, after resolving (which
  // also settles / against \ and the drive letter's case on Windows).
  if (path.isAbsolute(location)) return [location];
  return [];
}

/**
 * The workspace-relative path (with `:line:col` kept) for a browser
 * location, or null when it is not a file under `cwd`.
 * @param {string} location
 * @param {{ cwd: string, exists?: (file: string) => boolean }} options
 */
export function toWorkspacePath(location, { cwd, exists = defaultExists } = {}) {
  if (!cwd || typeof location !== "string" || !location) return null;
  const { location: bare, position } = splitPosition(location.trim());
  const root = path.resolve(cwd);
  for (const candidate of candidates(bare, root)) {
    const cleaned = stripQuery(candidate).replace(/^\.\//, "");
    if (!cleaned) continue;
    const relative = path.relative(root, path.resolve(root, cleaned));
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) continue;
    // Rebuilt from cwd, so a location spelled c:\ or C:/ names the same file as cwd does.
    if (!exists(path.join(root, relative))) continue;
    return `${relative.split(path.sep).join("/")}${position}`;
  }
  return null;
}

/** Tokens that may be locations: URLs of the schemes above, absolute paths, and Windows drive paths. */
const TOKEN = /(?:https?:\/\/|webpack-internal:\/\/\/|webpack:\/\/|file:\/\/)[^\s()<>"'`,]+|(?<![\w.:/\\])(?:[A-Za-z]:[\\/]|\/)[^\s()<>"'`,:]+(?::\d+){0,2}/g;

/**
 * Every location in `text` that names a workspace file, rewritten to its
 * relative path; the rest of the text untouched.
 */
export function mapSourceLocations(text, { cwd, exists = defaultExists } = {}) {
  if (!cwd || typeof text !== "string" || !text) return text;
  return text.replace(TOKEN, (token) => {
    // Sentence punctuation after a location is not part of it.
    const trailing = /[.;:!?\]]+$/.exec(token)?.[0] ?? "";
    const core = trailing ? token.slice(0, -trailing.length) : token;
    const mapped = toWorkspacePath(core, { cwd, exists });
    return mapped ? `${mapped}${trailing}` : token;
  });
}
