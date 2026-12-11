// Copyright (c) 2026 UnieAI. All rights reserved.
// The side panel's plain words for a raw failure message (browser-extension/sidepanel/words.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { causeKey } from "../../browser-extension/sidepanel/words.js";

test("a raw failure message becomes one plain sentence; one the title already says adds none", () => {
  const cases = [
    ["UnieAI Code could not start its app server: Error: Cannot find module '/usr/local/lib/node_modules/@unieai/code/dist/server.mjs'", "causeModule"],
    ["Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'ws' imported from /x/y.mjs", "causeModule"],
    ["spawn /Users/me/.local/bin/unieai ENOENT", "causeNotFound"],
    ["zsh:1: command not found: unieai", "causeNotFound"],
    ["'unieai' is not recognized as an internal or external command,", "causeNotFound"],
    ["Error: EACCES: permission denied, open '/Users/me/.unieai/uac/server.sock'", "causePermission"],
    ["Error: listen EADDRINUSE: address already in use /Users/me/.unieai/uac/server.sock", "causeInUse"],
    ["UnieAI Code did not start its app server within 40 s: Error: the Rabi Harness server did not start within 15s", "causeTimeout"],
    ["connect ECONNREFUSED 127.0.0.1:4823", "causeRefused"],
    ["UnieAI Code could not start its app server: Error: the Rabi Harness server exited with exit status: 1; see /Users/me/.unieai/uac/server.log", "causeExited"],
    ["Native host has exited.", "causeExited"],
    ["UnieAI Code reported the app server as started, but it left no address to dial.", "causeUnknown"],
    ["Specified native messaging host not found.", null],
    ["Access to the specified native messaging host is forbidden.", null],
    ["Error when communicating with the native messaging host.", null],
    ["The connection to UnieAI Code closed (socket hang up).", null],
    ["", null],
    [null, null],
  ];
  for (const [message, key] of cases) assert.equal(causeKey(message), key, String(message));
});

test("every sentence is in both languages", () => {
  const keys = ["causeModule", "causeNotFound", "causePermission", "causeTimeout", "causeInUse", "causeRefused", "causeExited", "causeUnknown", "setupDetails", "setupReinstallThenRetry"];
  for (const locale of ["en", "zh_TW"]) {
    const messages = JSON.parse(readFileSync(new URL(`../../browser-extension/_locales/${locale}/messages.json`, import.meta.url), "utf8"));
    for (const key of keys) assert.ok(messages[key]?.message, `${locale} ${key}`);
  }
});
