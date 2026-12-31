// Copyright (c) 2026 UnieAI. All rights reserved.
// Browser script and stylesheet locations mapped to workspace files.
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { mapSourceLocations, toWorkspacePath } from "./source-paths.mjs";

const cwd = path.resolve("/work/app");
const files = new Set(["src/App.tsx", "src/x.js", "src/styles.css", "lib/util.ts", ".next/static/chunks/app/page.js", "index.html"].map((file) => path.join(cwd, file)));
const exists = (file) => files.has(file);
const map = (location) => toWorkspacePath(location, { cwd, exists });
/** The workspace as a dev server writes it in URLs: forward slashes, no leading slash (C:/work/app on Windows). */
const cwdForUrl = cwd.split(path.sep).join("/").replace(/^\//, "");

test("dev server URLs become workspace paths, keeping line and column", () => {
  assert.equal(map("http://localhost:5173/src/App.tsx:42:13"), "src/App.tsx:42:13");
  assert.equal(map("http://127.0.0.1:5173/src/App.tsx?t=1712345678:42:13"), "src/App.tsx:42:13");
  assert.equal(map("http://localhost:5173/src/styles.css?v=abc123:7"), "src/styles.css:7");
  assert.equal(map("http://localhost:5173/src/App.tsx"), "src/App.tsx");
  assert.equal(map("http://localhost:5173/index.html#top"), "index.html");
  assert.equal(map("http://192.168.1.20:3000/src/x.js:1:1"), "src/x.js:1:1");
  assert.equal(map("http://myapp.localhost:8080/src/x.js"), "src/x.js");
});

test("Vite /@fs/ paths map when they are under the workspace", () => {
  assert.equal(map(`http://localhost:5173/@fs/${cwdForUrl}/lib/util.ts?v=9:3:1`), "lib/util.ts:3:1");
  assert.equal(map("http://localhost:5173/@fs/elsewhere/lib/util.ts:3:1"), null);
});

test("webpack locations, with and without a namespace or Next.js layer", () => {
  assert.equal(map("webpack-internal:///./src/x.js:10:2"), "src/x.js:10:2");
  assert.equal(map("webpack-internal:///(app-pages-browser)/./src/x.js:10:2"), "src/x.js:10:2");
  assert.equal(map("webpack://app/./src/x.js"), "src/x.js");
  assert.equal(map("webpack:///./src/x.js:5"), "src/x.js:5");
  assert.equal(map("webpack:///src/x.js:5"), "src/x.js:5");
});

test("Next.js static chunks map into .next when that build output exists", () => {
  assert.equal(map("http://localhost:3000/_next/static/chunks/app/page.js:1:200"), ".next/static/chunks/app/page.js:1:200");
  assert.equal(map("http://localhost:3000/_next/static/chunks/missing.js:1:200"), null);
});

test("absolute paths under the workspace become relative", () => {
  assert.equal(map(`${path.join(cwd, "src", "App.tsx")}:12:5`), "src/App.tsx:12:5");
  assert.equal(map("/etc/hosts"), null);
  assert.equal(map(`${pathToFileURL(path.join(cwd, "src", "x.js")).href}:10:2`), "src/x.js:10:2", "file: URLs too");
});

test("unknown, missing, public-host and escaping locations are left alone", () => {
  assert.equal(map("http://localhost:5173/src/Missing.tsx:1:1"), null);
  assert.equal(map("https://cdn.example.com/src/x.js:1:1"), null, "a public host says nothing about the workspace");
  assert.equal(map("http://localhost:5173/../../etc/passwd"), null);
  assert.equal(map("http://localhost:5173/"), null);
  assert.equal(map("chrome-extension://abc/src/x.js"), null);
  assert.equal(toWorkspacePath("http://localhost:5173/src/x.js", { cwd: "", exists }), null);
});

test("locations inside text are rewritten, the rest untouched", () => {
  const text = [
    "Uncaught TypeError: x is undefined at http://localhost:5173/src/App.tsx?t=1:42:13",
    "Console error: boom at webpack-internal:///./src/x.js:3:7.",
    "Request failed: GET /api/user → 500 Internal Server Error [n4]",
    "- display: flex ← .row in http://localhost:5173/src/styles.css:3",
    `Component: App (React), element written at ${path.join(cwd, "src", "App.tsx")}:12:5`,
    "at https://cdn.example.com/lib.js:1:1 (not ours)",
  ].join("\n");
  assert.equal(
    mapSourceLocations(text, { cwd, exists }),
    [
      "Uncaught TypeError: x is undefined at src/App.tsx:42:13",
      "Console error: boom at src/x.js:3:7.",
      "Request failed: GET /api/user → 500 Internal Server Error [n4]",
      "- display: flex ← .row in src/styles.css:3",
      "Component: App (React), element written at src/App.tsx:12:5",
      "at https://cdn.example.com/lib.js:1:1 (not ours)",
    ].join("\n"),
  );
  assert.equal(mapSourceLocations("nothing here", { cwd, exists }), "nothing here");
  assert.equal(mapSourceLocations("http://localhost:5173/src/x.js", { cwd: undefined, exists }), "http://localhost:5173/src/x.js");
});

test("Windows: drive paths with either slash, any drive-letter case, in text too", { skip: process.platform !== "win32" && "Windows paths resolve only on Windows" }, () => {
  assert.equal(map("C:/work/app/src/App.tsx:12:5"), "src/App.tsx:12:5");
  assert.equal(map("c:\\work\\app\\src\\App.tsx:12"), "src/App.tsx:12");
  assert.equal(map("http://localhost:5173/@fs/C:/work/app/lib/util.ts:3:1"), "lib/util.ts:3:1");
  assert.equal(map("file:///C:/work/app/src/x.js:3:7"), "src/x.js:3:7");
  assert.equal(map("D:/work/app/src/App.tsx"), null, "another drive is not the workspace");
  assert.equal(
    mapSourceLocations("element written at C:\\work\\app\\src\\App.tsx:12:5 and C:/work/app/src/x.js:1.", { cwd, exists }),
    "element written at src/App.tsx:12:5 and src/x.js:1.",
  );
});
