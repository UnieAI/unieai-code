// Copyright (c) 2026 UnieAI. All rights reserved.
// Shared tool output and argument helpers, and the command line parser.
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { parseArgs, UsageError } from "./cli.mjs";
import {
  ERROR_CODE_META,
  PAGE_CONTENT_MARKER,
  camelParams,
  checkArgs,
  clampInt,
  errorResult,
  formatActionResult,
  formatTab,
  hookBlocks,
  imageResult,
  objectSchema,
  oneLine,
  pageHeader,
  param,
  textResult,
  toCamelCase,
} from "./tool-format.mjs";

const schema = objectSchema(
  {
    ref: param.string("ref"),
    count: param.integer("count"),
    ratio: param.number("ratio"),
    exact: param.boolean("exact"),
    mode: param.enum(["a", "b"], "mode"),
    values: param.array({ type: "string" }, "values"),
  },
  ["ref"],
);

test("arguments are checked against the flat schema, leniently where it is safe", () => {
  assert.deepEqual(checkArgs(schema, { ref: "e1", count: "12", ratio: "0.5", exact: "false", mode: "b", values: "one", extra: 1, nothing: null }), {
    args: { ref: "e1", count: 12, ratio: 0.5, exact: false, mode: "b", values: ["one"] },
  });
  assert.equal(checkArgs(schema, {}).error, '"ref" is required.');
  assert.equal(checkArgs(schema, { ref: "e1", count: 1.5 }).error, '"count" must be an integer.');
  assert.equal(checkArgs(schema, { ref: "e1", mode: "c" }).error, '"mode" must be one of: a, b.');
  assert.equal(checkArgs(schema, { ref: "e1", values: [1, {}] }).error, '"values[1]" must be a string.');
  assert.equal(checkArgs(schema, "nope").error, "Arguments must be a JSON object.");
  assert.deepEqual(checkArgs(schema, { ref: 7 }), { args: { ref: "7" } });
  assert.deepEqual(checkArgs(objectSchema({}), undefined), { args: {} });
});

test("snake_case arguments become camelCase params; integers are clamped", () => {
  assert.equal(toCamelCase("max_chars"), "maxChars");
  assert.deepEqual(camelParams({ tab_id: 3, prompt_text: "x", url: undefined, keep: 1 }, { omit: ["keep"] }), { tabId: 3, promptText: "x" });
  assert.equal(clampInt(999_999, { min: 1000, max: 120_000, fallback: 30_000 }), 120_000);
  assert.equal(clampInt(undefined, { min: 1, max: 5, fallback: 3 }), 3);
  assert.equal(clampInt("7.6", { min: 1, max: 10 }), 8);
});

test("page text is introduced as data, and page strings shown on one line are cut", () => {
  assert.equal(pageHeader({ title: "Sign in", url: "https://a.test/" }), `Page: Sign in\nURL: https://a.test/\n${PAGE_CONTENT_MARKER}`);
  assert.equal(pageHeader({ title: "", url: "about:blank" }, { content: false }), "Page: (no title)\nURL: about:blank");
  assert.equal(oneLine("a\n\n  b", 10), "a b");
  assert.equal(oneLine("x".repeat(20), 10), `${"x".repeat(9)}…`);
  assert.equal(formatTab({ tabId: 5, url: "https://a.test/", title: "A", current: true, shared: true }), "[5] (current, shared by the user) A — https://a.test/");
});

test("an action result: status first, then alerts, new tabs, a waiting dialog and the hook blocks", () => {
  const rendered = formatActionResult(
    {
      url: "https://a.test/next",
      title: "Next",
      navigated: true,
      alerts: ["Saved"],
      newTabs: [{ tabId: 9, url: "https://b.test/", title: "B", current: false, shared: false }],
      dialog: { type: "prompt", message: "Name?", defaultPrompt: "Ada" },
      changes: "- button \"Save\" is now disabled\n",
      issues: ["Console error: TypeError: x is undefined", ""],
      notes: ["Please use the staging site."],
    },
    { lead: 'Clicked button "Save".' },
  );
  assert.equal(
    rendered,
    [
      'Clicked button "Save".',
      "The page navigated.",
      "Page: Next",
      "URL: https://a.test/next",
      'The page showed an alert, dismissed: "Saved"',
      'New tab opened: [9] B — https://b.test/. Use tabs with action "select" to work in it.',
      'A prompt dialog is waiting: "Name?" (default answer: "Ada"). Answer it with handle_dialog (accept true or false) before doing anything else on this tab.',
      "Changes:",
      '- button "Save" is now disabled',
      "Issues:",
      "- Console error: TypeError: x is undefined",
      "From the user:",
      "- Please use the staging site.",
    ].join("\n"),
  );
  assert.deepEqual(hookBlocks({ url: "x" }), [], "no hooks, no blocks");
  assert.equal(formatActionResult({ url: "https://a.test/", title: "A" }), "Page: A\nURL: https://a.test/");
});

test("result shapes", () => {
  assert.deepEqual(textResult("hi"), { content: [{ type: "text", text: "hi" }], isError: false });
  assert.deepEqual(imageResult({ data: "AAA", mimeType: "image/png" }, "100x50"), { content: [{ type: "image", data: "AAA", mimeType: "image/png" }, { type: "text", text: "100x50" }], isError: false });
  assert.deepEqual(errorResult({ code: "no_tab", message: "No tab yet." }), { content: [{ type: "text", text: "No tab yet." }], isError: true, _meta: { [ERROR_CODE_META]: "no_tab" } });
  assert.equal(errorResult("bad", "invalid_params")._meta[ERROR_CODE_META], "invalid_params");
});

test("command line: commands, repeatable options, --allow-origin with its environment variable", () => {
  assert.deepEqual(parseArgs([]), { command: "help" });
  assert.deepEqual(parseArgs(["status", "--help"]), { command: "help" });
  const install = parseArgs(["install", "--extension-id", "abc", "--extension-id=def", "--manifest-dir", "rel/dir", "--json", "--home", "/h"]);
  assert.deepEqual(install.extensionIds, ["abc", "def"]);
  assert.deepEqual(install.manifestDirs, [path.resolve("rel/dir")]);
  assert.equal(install.json, true);
  assert.equal(install.home, path.resolve("/h"));
  const mcp = parseArgs(["mcp", "--allow-origin", "https://a.test", "--allow-origin=*.b.test"], { env: { UNIEAI_BROWSER_ALLOW_ORIGINS: " https://c.test ,https://a.test," } });
  assert.deepEqual(mcp.allowOrigins, ["https://a.test", "*.b.test", "https://c.test"]);
  assert.deepEqual(parseArgs(["mcp"], { env: {} }).allowOrigins, []);
  const host = parseArgs(["native-host", "--home", "/h", "chrome-extension://pihcajjedfmkcahgjkkfjhjblhifehjj/", "--parent-window=1234"]);
  assert.deepEqual(host.positional, ["chrome-extension://pihcajjedfmkcahgjkkfjhjblhifehjj/"]);
  assert.throws(() => parseArgs(["fly"]), UsageError);
  assert.throws(() => parseArgs(["status", "--extension-id", "x"]), /Unknown option for status/);
  assert.throws(() => parseArgs(["install", "--manifest-dir"]), /needs a value/);
  assert.throws(() => parseArgs(["install", "--allow-origin", "x"]), /Unknown option/);
});
