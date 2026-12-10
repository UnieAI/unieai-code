// Copyright (c) 2026 UnieAI. All rights reserved.
// The extension's URL policy (browser-extension/src/policy.js is pure apart from loadBlockedHosts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { hostMatches, normalizeUrl, parseBlockList, refusal, refusalKind } from "../../browser-extension/src/policy.js";

test("a URL without a scheme gets https://, or http:// for localhost, loopback and a bare host:port", () => {
  const cases = {
    "example.com": "https://example.com",
    "example.com/path?q=1": "https://example.com/path?q=1",
    "example.com:8443/x": "https://example.com:8443/x",
    localhost: "http://localhost",
    "localhost:3000/app": "http://localhost:3000/app",
    "app.localhost:5173": "http://app.localhost:5173",
    "127.0.0.1:8080": "http://127.0.0.1:8080",
    "127.0.0.1/x": "http://127.0.0.1/x",
    "[::1]:3000": "http://[::1]:3000",
    "0.0.0.0:8000": "http://0.0.0.0:8000",
    "devbox:8080/": "http://devbox:8080/",
    "//cdn.example.com/a": "https://cdn.example.com/a",
    "https://already.test/": "https://already.test/",
    "http://plain.test": "http://plain.test",
    "about:blank": "about:blank",
    "javascript:alert(1)": "javascript:alert(1)",
    "  spaced.test  ": "https://spaced.test",
  };
  for (const [input, expected] of Object.entries(cases)) assert.equal(normalizeUrl(input), expected, input);
  assert.equal(normalizeUrl("   "), null);
});

test("only http, https and about:blank are opened or acted on", () => {
  for (const url of ["https://example.com/", "http://127.0.0.1:5000/a", "about:blank", "about:blank#top", "", null]) assert.equal(refusal(url), null, String(url));
  for (const url of [
    "chrome://settings",
    "chrome-extension://pihcajjedfmkcahgjkkfjhjblhifehjj/popup.html",
    "devtools://devtools/bundled/inspector.html",
    "edge://settings",
    "file:///etc/passwd",
    "view-source:https://example.com",
    "javascript:alert(1)",
    "data:text/html,<h1>x</h1>",
    "about:srcdoc",
    "mailto:a@b.test",
    "ftp://files.test/",
  ]) {
    assert.match(refusal(url), /cannot be opened or controlled|not a valid URL/, url);
  }
  assert.match(refusal("https://chromewebstore.google.com/detail/x"), /Chrome Web Store/);
  assert.match(refusal("https://chrome.google.com/webstore/category/extensions"), /Chrome Web Store/);
  assert.equal(refusal("https://chrome.google.com/other"), null);
  assert.match(refusal("not a url"), /not a valid URL/);
});

test("block list: one pattern per line, subdomains covered, * as a wildcard", () => {
  const patterns = parseBlockList("bank.example\n# comment\n\n  *.internal  \nhttps://Paste.Test/some/path\nads.*\nlocalhost:9999\n");
  assert.deepEqual(patterns, ["bank.example", "*.internal", "paste.test", "ads.*", "localhost:9999"]);
  assert.deepEqual(parseBlockList(["A.test", ""]), ["a.test"]);
  assert.deepEqual(parseBlockList(undefined), []);

  assert.equal(hostMatches("bank.example", "bank.example"), true);
  assert.equal(hostMatches("login.bank.example", "bank.example"), true);
  assert.equal(hostMatches("notbank.example", "bank.example"), false);
  assert.equal(hostMatches("wiki.internal", "*.internal"), true);
  assert.equal(hostMatches("internal", "*.internal"), false);
  assert.equal(hostMatches("ads.tracker.test", "ads.*"), true);
  assert.equal(hostMatches("localhost:9999", "localhost:9999"), true);
  assert.equal(hostMatches("localhost:3000", "localhost:9999"), false);
  assert.equal(hostMatches("bank.example:443", "bank.example"), true, "a pattern without a port matches any port");
  assert.equal(hostMatches("anything.test", "*"), true);

  const blocked = { blockedHosts: patterns };
  assert.match(refusal("https://login.bank.example/", blocked), /block list.*bank\.example/);
  assert.match(refusal("http://localhost:9999/", blocked), /block list/);
  assert.equal(refusal("http://localhost:3000/", blocked), null);
  assert.equal(refusal("https://example.com/", blocked), null);
});

test("why a tab cannot be pointed at or handed over, in a word, agreeing with refusal", () => {
  const blockedHosts = ["bank.example"];
  const cases = {
    "": "empty",
    "about:blank": "empty",
    "chrome://newtab/": "empty",
    "chrome://settings/": "browser",
    "chrome-extension://abc/page.html": "browser",
    "file:///Users/x/a.html": "browser",
    "not a url": "browser",
    "https://chromewebstore.google.com/detail/x": "store",
    "https://chrome.google.com/webstore/detail/x": "store",
    "https://www.bank.example/login": "blocked",
    "https://example.com/": null,
    "http://localhost:3000/app?x=1": null,
  };
  for (const [url, kind] of Object.entries(cases)) {
    assert.equal(refusalKind(url, { blockedHosts }), kind, url);
    if (kind && kind !== "empty") assert.ok(refusal(url, { blockedHosts }), `refusal agrees on ${url}`);
    if (!kind) assert.equal(refusal(url, { blockedHosts }), null, url);
  }
});
