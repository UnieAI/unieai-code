// Copyright (c) 2026 UnieAI. All rights reserved.
// Which sites a session may work on: the pure half of the site check (browser-extension/src/policy.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { isLoopbackHost, normalizeOrigin, originMatches, parseAllowedSites, parseOriginPattern, siteDecision, siteOf } from "../../browser-extension/src/policy.js";

test("loopback hosts: localhost, *.localhost, 127/8, ::1 and its IPv4-mapped form, 0.0.0.0", () => {
  for (const host of ["localhost", "LOCALHOST", "app.localhost", "a.b.localhost", "127.0.0.1", "127.1.2.3", "[::1]", "[::ffff:7f00:1]", "0.0.0.0", "localhost."]) {
    assert.equal(isLoopbackHost(host), true, host);
  }
  for (const host of ["example.com", "localhost.example.com", "notlocalhost", "128.0.0.1", "192.168.0.10", "10.0.0.1", "[::2]", "[::ffff:c0a8:1]", "", null]) {
    assert.equal(isLoopbackHost(host), false, String(host));
  }
  // What the URL parser makes of these: the check sees URL.hostname.
  assert.equal(isLoopbackHost(new URL("http://[::ffff:127.0.0.1]:3000/").hostname), true);
  assert.equal(isLoopbackHost(new URL("http://2130706433/").hostname), true, "a decimal 127.0.0.1 is canonicalised first");
});

test("siteOf: origin and effective port of http(s) URLs only", () => {
  assert.deepEqual(siteOf("https://Example.com/a?b"), { origin: "https://example.com", scheme: "https", hostname: "example.com", port: "443" });
  assert.deepEqual(siteOf("http://x.test:8080/"), { origin: "http://x.test:8080", scheme: "http", hostname: "x.test", port: "8080" });
  assert.equal(siteOf("http://x.test:80/").origin, "http://x.test");
  for (const url of ["about:blank", "chrome://settings", "file:///etc/hosts", "not a url", "", undefined]) assert.equal(siteOf(url), null, String(url));
});

test("--allow-origin patterns parse, and junk is ignored", () => {
  assert.deepEqual(parseOriginPattern("*"), { scheme: null, host: "*", port: null });
  assert.deepEqual(parseOriginPattern("*.Example.com"), { scheme: null, host: "*.example.com", port: null });
  assert.deepEqual(parseOriginPattern("https://staging.example.com"), { scheme: "https", host: "staging.example.com", port: null });
  assert.deepEqual(parseOriginPattern("https://staging.example.com:8443/path/*"), { scheme: "https", host: "staging.example.com", port: "8443" });
  assert.deepEqual(parseOriginPattern("http://*:3000"), { scheme: "http", host: "*", port: "3000" });
  assert.deepEqual(parseOriginPattern("*://example.com:*"), { scheme: null, host: "example.com", port: null });
  assert.deepEqual(parseOriginPattern("[2001:db8::1]:8080"), { scheme: null, host: "[2001:db8::1]", port: "8080" });
  for (const junk of ["", "   ", "ftp://example.com", "chrome://settings", "exa mple.com", "*.", "a..b", "example.com:port", "**.example.com", null]) {
    assert.equal(parseOriginPattern(junk), null, String(junk));
  }
});

test("originMatches: scheme, host wildcard and port", () => {
  const cases = [
    ["*", "https://anything.test/", true],
    ["*", "http://192.168.0.5:81/", true],
    ["example.com", "https://example.com/", true],
    ["example.com", "http://example.com:8080/", true],
    ["example.com", "https://www.example.com/", false],
    ["*.example.com", "https://www.example.com/", true],
    ["*.example.com", "https://a.b.example.com/", true],
    ["*.example.com", "https://example.com/", true],
    ["*.example.com", "https://notexample.com/", false],
    ["*.example.com", "https://example.com.evil.test/", false],
    ["https://staging.example.com", "https://staging.example.com/login", true],
    ["https://staging.example.com", "http://staging.example.com/", false],
    ["https://staging.example.com", "https://staging.example.com:8443/", true],
    ["https://staging.example.com:8443", "https://staging.example.com:8443/", true],
    ["https://staging.example.com:8443", "https://staging.example.com/", false],
    ["https://staging.example.com:443", "https://staging.example.com/", true],
    ["http://x.test:80", "http://x.test/", true],
    ["*:3000", "http://devbox.lan:3000/", true],
    ["*:3000", "http://devbox.lan:3001/", false],
    ["example.com", "about:blank", false],
    ["bad pattern", "https://example.com/", false],
  ];
  for (const [pattern, url, expected] of cases) assert.equal(originMatches(url, pattern), expected, `${pattern} vs ${url}`);
});

test("stored sites are origins", () => {
  assert.equal(normalizeOrigin("https://Example.com/some/page"), "https://example.com");
  assert.equal(normalizeOrigin("example.com"), null, "a stored site keeps its scheme");
  assert.deepEqual(parseAllowedSites(["https://a.test/x", "https://a.test", "junk", 3, "http://b.test:81"]), ["https://a.test", "http://b.test:81"]);
  assert.deepEqual(parseAllowedSites(undefined), []);
});

test("siteDecision: loopback, --allow-origin, stored sites, the switch, the session's answers, else ask", () => {
  const url = "https://shop.example.com/cart";
  assert.deepEqual(siteDecision(url), { verdict: "ask", origin: "https://shop.example.com" });
  assert.equal(siteDecision("about:blank").verdict, "allow");
  assert.deepEqual(siteDecision("http://127.0.0.1:5173/"), { verdict: "allow", origin: "http://127.0.0.1:5173", by: "loopback" });
  assert.equal(siteDecision("http://app.localhost:3000/").by, "loopback");
  assert.equal(siteDecision(url, { allowOrigins: ["*.example.com"] }).by, "allow_origin");
  assert.equal(siteDecision(url, { allowOrigins: ["https://other.example.com"] }).verdict, "ask");
  assert.equal(siteDecision(url, { allowedSites: ["https://shop.example.com"] }).by, "always");
  assert.equal(siteDecision(url, { allowedSites: ["http://shop.example.com"] }).verdict, "ask", "a stored site is scheme-exact");
  assert.equal(siteDecision(url, { allowAllSites: true }).by, "allow_all");
  assert.equal(siteDecision(url, { granted: new Set(["https://shop.example.com"]) }).by, "session");
  assert.deepEqual(siteDecision(url, { denied: new Set(["https://shop.example.com"]) }), { verdict: "denied", origin: "https://shop.example.com" });
  assert.equal(siteDecision(url, { denied: ["https://shop.example.com"], allowedSites: ["https://shop.example.com"] }).verdict, "allow", "allowing it later in the options wins over an earlier no");
  assert.equal(siteDecision("http://192.168.0.20:8080/", {}).verdict, "ask", "a LAN address is not loopback");
});
