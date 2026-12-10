// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * policy.js — which URLs the extension opens and acts on.
 *
 * Refused: every scheme but http:, https: and about:blank (chrome:,
 * chrome-extension:, devtools:, edge:, file:, view-source:, javascript:,
 * data:, …), the Chrome Web Store, and hosts on the user's block list
 * (`chrome.storage.local` `blockedHosts`: one pattern per line,
 * `example.com` covers its subdomains, `*` is a wildcard).
 *
 * Past that, `siteDecision` says whether a session may work on a site:
 * loopback hosts always, then the session's `--allow-origin` patterns, the
 * stored `allowedSites`, the allow-every-site switch and the session's own
 * answers; anything else is asked (src/permissions.js asks).
 *
 * Everything but `loadBlockedHosts` is pure, so Node tests import this file.
 */

const WEB_STORE = [
  { host: "chromewebstore.google.com", path: "" },
  { host: "chrome.google.com", path: "/webstore" },
];

const LOOPBACK = /^(localhost|.*\.localhost|127(?:\.\d{1,3}){3}|\[::1\]|0\.0\.0\.0)$/i;
const SCHEME = /^([a-z][a-z0-9+.-]*):/i;
/** `host:port` with nothing before it: looks like a scheme to the URL parser, is not one. */
const HOST_PORT = /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+):(\d{1,5})(?:[/?#]|$)/i;

/**
 * Give a URL without a scheme one: https://, or http:// for localhost,
 * loopback addresses and a bare `host:port` (a host without dots, such as a
 * dev box). Leaves URLs with a scheme alone. Returns null for empty input.
 */
export function normalizeUrl(input) {
  const text = String(input ?? "").trim();
  if (!text) return null;
  if (/^about:blank$/i.test(text)) return "about:blank";
  if (text.startsWith("//")) return `https:${text}`;
  const hostPort = HOST_PORT.exec(text);
  if (hostPort) {
    const host = hostPort[1];
    const plain = LOOPBACK.test(host) || (!host.includes(".") && !host.startsWith("["));
    return `${plain ? "http" : "https"}://${text}`;
  }
  if (SCHEME.test(text)) return text;
  const host = text.split(/[/?#]/, 1)[0];
  return `${LOOPBACK.test(host) ? "http" : "https"}://${text}`;
}

/**
 * Block-list patterns from what the options page stores: a string with one
 * pattern per line (or a list). Blank lines and `#` comments are skipped; a
 * pasted URL is reduced to its host.
 */
export function parseBlockList(value) {
  const lines = Array.isArray(value) ? value : String(value ?? "").split(/\r?\n/);
  const patterns = [];
  for (const raw of lines) {
    let line = String(raw).replace(/#.*/, "").trim().toLowerCase();
    if (!line) continue;
    line = line.replace(/^[a-z][a-z0-9+.-]*:\/\//, "").split(/[/?]/, 1)[0];
    if (line) patterns.push(line);
  }
  return patterns;
}

const globToRegExp = (glob) => new RegExp(`^${glob.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`, "i");

/**
 * Whether `host` (a hostname, or hostname:port) matches `pattern`. A pattern
 * without a wildcard covers the host and its subdomains; with `*` it is a
 * glob over the whole host. A pattern with a port only matches that port.
 */
export function hostMatches(host, pattern) {
  if (!host || !pattern) return false;
  const p = pattern.toLowerCase();
  let h = String(host).toLowerCase();
  if (!/:\d+$/.test(p)) h = h.replace(/:\d+$/, "");
  if (p === "*") return true;
  if (p.includes("*")) return globToRegExp(p).test(h);
  return h === p || h.endsWith(`.${p}`);
}

/**
 * Why `url` is refused, or null when it is allowed. `blockedHosts` are
 * patterns from parseBlockList.
 */
export function refusal(url, { blockedHosts = [] } = {}) {
  if (url === undefined || url === null || url === "") return null;
  if (/^about:blank(?:[?#].*)?$/i.test(url)) return null;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return `"${url}" is not a valid URL.`;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return `${parsed.protocol} pages cannot be opened or controlled; only http and https pages can.`;
  }
  const hostname = parsed.hostname.toLowerCase();
  for (const store of WEB_STORE) {
    if (hostname === store.host && parsed.pathname.startsWith(store.path)) return "The Chrome Web Store cannot be controlled.";
  }
  const host = parsed.port ? `${hostname}:${parsed.port}` : hostname;
  const pattern = blockedHosts.find((candidate) => hostMatches(host, candidate));
  if (pattern) return `${hostname} is on the user's block list for UnieAI Code (${pattern}). Do not try to reach it another way; ask the user if you need it.`;
  return null;
}

/**
 * Why the side panel cannot offer `url` to a session, as a word it says in
 * the person's language: "empty" (no page: a new tab, about:blank), "browser"
 * (a browser page or any scheme but http and https), "store" (the Chrome Web
 * Store) or "blocked" (the person's block list); null when it can.
 */
export function refusalKind(url, { blockedHosts = [] } = {}) {
  if (!url || /^about:blank(?:[?#].*)?$/i.test(url)) return "empty";
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return "browser";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return /^chrome:\/\/newtab\/?$/i.test(url) ? "empty" : "browser";
  const hostname = parsed.hostname.toLowerCase();
  if (WEB_STORE.some((store) => hostname === store.host && parsed.pathname.startsWith(store.path))) return "store";
  const host = parsed.port ? `${hostname}:${parsed.port}` : hostname;
  return blockedHosts.some((pattern) => hostMatches(host, pattern)) ? "blocked" : null;
}

// ---------------------------------------------------------------------------
// Sites a session may work on (after `refusal` has passed the URL)

const MAPPED_LOOPBACK = /^\[::ffff:(?:7f[0-9a-f]{2}:[0-9a-f]{1,4}|127(?:\.\d{1,3}){3})\]$/i;
const DEFAULT_PORT = { "http:": "80", "https:": "443" };

/** Whether `hostname` (as `URL.hostname` gives it) is this machine: localhost, *.localhost, 127/8, ::1, 0.0.0.0. */
export function isLoopbackHost(hostname) {
  const host = String(hostname ?? "").toLowerCase().replace(/\.$/, "");
  return LOOPBACK.test(host) || MAPPED_LOOPBACK.test(host);
}

/**
 * The site of an http(s) URL: `{ origin, scheme, hostname, port }` with the
 * effective port ("443" when none is written), or null for anything else
 * (about:blank, other schemes, unparsable text).
 */
export function siteOf(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  return { origin: parsed.origin, scheme: parsed.protocol.slice(0, -1), hostname: parsed.hostname.toLowerCase(), port: parsed.port || DEFAULT_PORT[parsed.protocol] };
}

/**
 * An `--allow-origin` pattern as `{ scheme, host, port }` (null parts mean
 * any), or null when it is not one. Accepted: `*`, `example.com`,
 * `*.example.com`, `https://staging.example.com`, each with an optional
 * `:port` (or `:*`); a path after the host is ignored. Without a scheme both
 * http and https match; without a port every port matches, as in Chrome's
 * match patterns.
 */
export function parseOriginPattern(text) {
  let rest = String(text ?? "").trim().toLowerCase();
  if (!rest) return null;
  let scheme = null;
  const withScheme = /^([a-z*]+):\/\//.exec(rest);
  if (withScheme) {
    if (!["http", "https", "*"].includes(withScheme[1])) return null;
    scheme = withScheme[1] === "*" ? null : withScheme[1];
    rest = rest.slice(withScheme[0].length);
  }
  rest = rest.split(/[/?#]/, 1)[0];
  const match = /^(\*|\*\.[a-z0-9.-]+|\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::(\d{1,5}|\*))?$/.exec(rest);
  if (!match) return null;
  const host = match[1].replace(/\.$/, "");
  if (!host || host === "*." || /\.\./.test(host)) return null;
  const port = match[2] && match[2] !== "*" ? String(Number(match[2])) : null;
  return { scheme, host, port };
}

/** Whether the site of `url` (or a `siteOf` result) matches an `--allow-origin` pattern. */
export function originMatches(url, pattern) {
  const site = typeof url === "string" ? siteOf(url) : url;
  const parsed = typeof pattern === "string" ? parseOriginPattern(pattern) : pattern;
  if (!site || !parsed) return false;
  if (parsed.scheme && parsed.scheme !== site.scheme) return false;
  if (parsed.port && parsed.port !== site.port) return false;
  if (parsed.host === "*") return true;
  if (parsed.host.startsWith("*.")) {
    const domain = parsed.host.slice(2);
    return site.hostname === domain || site.hostname.endsWith(`.${domain}`);
  }
  return site.hostname === parsed.host;
}

/** An origin as stored in `allowedSites` (`https://example.com`, `http://host:8080`), or null. */
export function normalizeOrigin(text) {
  const site = siteOf(String(text ?? "").trim());
  return site ? site.origin : null;
}

/**
 * Whether a session may work on `url`, in this order: not an http(s) site
 * (about:blank) or a loopback host → allow; the session's `allowOrigins`
 * patterns, the stored `allowedSites`, the allow-every-site switch and the
 * session's own grants → allow; a refusal earlier in the session → denied;
 * else ask. Call after `refusal` (the never-list) has passed the URL.
 * Returns `{ verdict: "allow" | "denied" | "ask", origin, by? }`.
 */
export function siteDecision(url, { allowOrigins = [], allowedSites = [], allowAllSites = false, granted = [], denied = [] } = {}) {
  const site = siteOf(url);
  if (!site) return { verdict: "allow", origin: null, by: "not_a_site" };
  const { origin } = site;
  if (isLoopbackHost(site.hostname)) return { verdict: "allow", origin, by: "loopback" };
  if (allowOrigins.some((pattern) => originMatches(site, pattern))) return { verdict: "allow", origin, by: "allow_origin" };
  if (allowedSites.some((entry) => normalizeOrigin(entry) === origin)) return { verdict: "allow", origin, by: "always" };
  if (allowAllSites) return { verdict: "allow", origin, by: "allow_all" };
  if ([...granted].includes(origin)) return { verdict: "allow", origin, by: "session" };
  if ([...denied].includes(origin)) return { verdict: "denied", origin };
  return { verdict: "ask", origin };
}

/** The allowed-sites list as stored: unique origins, in order. */
export function parseAllowedSites(value) {
  const list = Array.isArray(value) ? value : [];
  return [...new Set(list.map(normalizeOrigin).filter(Boolean))];
}

/** The user's block list from chrome.storage.local. */
export async function loadBlockedHosts() {
  try {
    const { blockedHosts } = await chrome.storage.local.get("blockedHosts");
    return parseBlockList(blockedHosts);
  } catch {
    return [];
  }
}
