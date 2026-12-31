// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * unieai-mcp-servers.mjs — MCP servers for uac's rabi sessions.
 *
 * codex reads `[mcp_servers]` from config.toml; uac opened rabi sessions with
 * none, so a server the user configured (and /mcp listed) never reached the
 * model. This turns codex's server entries into ACP `mcpServers`, and adds
 * UnieAI Studio's own MCP server for the signed-in account: its knowledge
 * bases, SQL connections and skills (`/v1/mcp` on the gateway, authorized by
 * the account's key, so the model sees exactly what the user may see).
 *
 * Studio's server is on by default; `UNIEAI_STUDIO_MCP=0` turns it off, and
 * a configured server named `unieai_studio` replaces it (for instance one
 * scoped to a single knowledge base: `<gateway>/mcp/kb/<id>`).
 */
import { existsSync, readFileSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";

export const STUDIO_SERVER_NAME = "unieai_studio";

/** `command` as an absolute path (ACP requires one), or null when not found. */
export function resolveCommand(command, env = process.env, exists = existsSync) {
  if (!command) return null;
  if (isAbsolute(command)) return exists(command) ? command : null;
  if (command.includes("/")) return null;
  for (const dir of String(env.PATH ?? "").split(delimiter).filter(Boolean)) {
    const candidate = join(dir, command);
    if (exists(candidate)) return candidate;
  }
  return null;
}

const entries = (record) => Object.entries(record ?? {}).map(([name, value]) => ({ name, value: String(value) }));

/**
 * codex's `mcp_servers` (as config/read returns them) -> ACP servers.
 * Entries rabi cannot take are skipped with the reason.
 * @returns {{ servers: object[], skipped: string[] }}
 */
export function acpMcpServers(config, { env = process.env, exists = existsSync } = {}) {
  const servers = [];
  const skipped = [];
  for (const [name, server] of Object.entries(config ?? {})) {
    if (!server || server.enabled === false) continue;
    if (server.url) {
      const headers = { ...server.http_headers };
      for (const [header, variable] of Object.entries(server.env_http_headers ?? {})) {
        if (env[variable]) headers[header] = env[variable];
      }
      if (server.bearer_token_env_var) {
        const token = env[server.bearer_token_env_var];
        if (!token) {
          skipped.push(`${name}: ${server.bearer_token_env_var} is not set`);
          continue;
        }
        headers.Authorization = `Bearer ${token}`;
      }
      servers.push({ type: "http", name, url: server.url, headers: entries(headers) });
    } else if (server.command) {
      const command = resolveCommand(server.command, env, exists);
      if (!command) {
        skipped.push(`${name}: ${server.command} not found`);
        continue;
      }
      servers.push({ name, command, args: (server.args ?? []).map(String), env: entries(server.env) });
    } else {
      skipped.push(`${name}: neither url nor command`);
    }
  }
  return { servers, skipped };
}

/** Studio's MCP server for this account, or null (signed out, or turned off). */
export function studioMcpServer({ gatewayBaseUrl, gatewayApiKey, env = process.env }) {
  if (env.UNIEAI_STUDIO_MCP === "0" || !gatewayBaseUrl || !gatewayApiKey) return null;
  return {
    type: "http",
    name: STUDIO_SERVER_NAME,
    url: `${String(gatewayBaseUrl).replace(/\/+$/, "")}/mcp`,
    headers: [{ name: "Authorization", value: `Bearer ${gatewayApiKey}` }],
  };
}

const PLAIN_OBJECT = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * The `mcp_servers` part of thread/start's `config` (upstream codex's
 * per-thread overrides: dotted keys, TOML-shaped values), as
 * `{ [name]: entry | { [field]: value } }`, or null when it has none.
 * Taken: `mcp_servers` (a table of servers), `mcp_servers.<name>` (a server)
 * and `mcp_servers.<name>.<field>` (one field, such as `enabled = false`).
 */
export function threadMcpOverrides(config) {
  if (!PLAIN_OBJECT(config)) return null;
  const out = {};
  const put = (name, fields) => {
    if (typeof name !== "string" || !name || UNSAFE_KEYS.has(name) || !PLAIN_OBJECT(fields)) return;
    out[name] = { ...(out[name] ?? {}), ...Object.fromEntries(Object.entries(fields).filter(([key]) => !UNSAFE_KEYS.has(key))) };
  };
  for (const [key, value] of Object.entries(config)) {
    const parts = key.split(".");
    if (parts[0] !== "mcp_servers") continue;
    if (parts.length === 1 && PLAIN_OBJECT(value)) for (const [name, entry] of Object.entries(value)) put(name, entry);
    else if (parts.length === 2) put(parts[1], value);
    else if (parts.length === 3 && !UNSAFE_KEYS.has(parts[2])) put(parts[1], { [parts[2]]: value });
  }
  return Object.keys(out).length ? out : null;
}

/** config.toml's `mcp_servers` with a thread's overrides laid over them, field by field. */
export function applyMcpOverrides(configured, overrides) {
  const base = PLAIN_OBJECT(configured) ? configured : {};
  if (!overrides) return base;
  const merged = { ...base };
  for (const [name, fields] of Object.entries(overrides)) merged[name] = { ...(PLAIN_OBJECT(base[name]) ? base[name] : {}), ...fields };
  return merged;
}

/** Name of the browser bridge's MCP server (src/unieai-browser/protocol.mjs MCP_SERVER_NAME). */
export const BROWSER_SERVER_NAME = "unieai_browser";

/** Whether an ACP stdio server is the browser bridge's MCP server: by name, or by its command line. */
export function isBrowserServer(server) {
  if (!server || server.url || server.type === "http") return false;
  if (server.name === BROWSER_SERVER_NAME) return true;
  const args = (server.args ?? []).map(String);
  const browserMcp = args.some((arg, index) => arg === "browser" && args[index + 1] === "mcp");
  return browserMcp || (args.some((arg) => /unieai-browser\.mjs$/.test(arg)) && args.includes("mcp"));
}

/**
 * The servers, with the browser bridge's told which thread it serves
 * (`UNIEAI_BROWSER_THREAD`): rabi starts MCP servers per session with the
 * env given here, so the browser can tie its session (tab group, activity)
 * to the thread, and pick the browser whose side panel started it.
 */
export function withBrowserThread(servers, threadId) {
  if (!threadId) return servers;
  return servers.map((server) => {
    if (!isBrowserServer(server)) return server;
    const env = (server.env ?? []).filter((entry) => entry?.name !== "UNIEAI_BROWSER_THREAD");
    return { ...server, env: [...env, { name: "UNIEAI_BROWSER_THREAD", value: String(threadId) }] };
  });
}

/** The configured servers, with Studio's unless one of that name is configured. */
export function sessionMcpServers({ configured = [], studio = null }) {
  if (!studio || configured.some((server) => server.name === STUDIO_SERVER_NAME)) return configured;
  return [studio, ...configured];
}

/**
 * Which server a failed `session/new` blames: rabi names a server whose first
 * connection failed (`mcp-client(<name>)`), or an entry it rejected
 * (`mcpServers[<index>]`). Null when the error is not about a server.
 */
export function blamedServer(error, servers) {
  const text = `${error?.message ?? ""} ${JSON.stringify(error?.data ?? "")}`;
  const byIndex = text.match(/mcpServers\[(\d+)\]/);
  if (byIndex) return servers[Number(byIndex[1])] ?? null;
  const byName = text.match(/mcp-client\(([^)]+)\)/);
  if (byName) {
    const normalized = byName[1];
    return servers.find((server) => server.name === normalized || normalized.startsWith(server.name.replace(/[^A-Za-z0-9_-]+/g, "_").slice(0, 20))) ?? null;
  }
  return null;
}

/**
 * OAuth servers (`unieai mcp login <name>`). codex keeps their tokens in its
 * own store and refreshes them itself; rabi only takes static headers, so a
 * server like `space` used to reach rabi with no Authorization at all, fail
 * its first connection, and leave the model without its tools — which is how
 * the model ended up probing resources and hand-writing OAuth instead.
 *
 * Before a session opens, the Rust side is asked about each such server
 * (`mcpServerStatus/list`, one server). That connects with codex's OAuth
 * runtime, which refreshes an expiring token under its cross-process lock and
 * writes it back, so the token read afterwards is current and no refresh token
 * is ever spent from JS (Space revokes a whole grant when one is replayed).
 */

/** The configured entries whose auth is codex's OAuth, by server name. */
function oauthCandidate(name, configured, server) {
  if (server?.type !== "http") return false;
  if (server.headers?.some((header) => header.name.toLowerCase() === "authorization")) return false;
  const entry = configured?.[name];
  if (!entry?.url || entry.bearer_token_env_var) return false;
  return true;
}

const normalizedAuth = (status) => String(status ?? "").replace(/_/g, "").toLowerCase();

/**
 * The stored access token for `name` at `url`, when it is still good for at
 * least `marginMs`. Only codex's file store can be read here (the keyring is
 * not reachable from Node); null otherwise.
 */
export function storedOAuthAccessToken({ home, name, url, now = Date.now(), marginMs = 60_000, read = readFileSync }) {
  let store;
  try {
    store = JSON.parse(read(join(home, ".credentials.json"), "utf8"));
  } catch {
    return null;
  }
  const trim = (value) => String(value ?? "").replace(/\/+$/, "");
  for (const entry of Object.values(store ?? {})) {
    if (entry?.server_name !== name || trim(entry?.server_url) !== trim(url)) continue;
    if (!entry.access_token) return null;
    if (typeof entry.expires_at === "number" && entry.expires_at - marginMs <= now) return null;
    return entry.access_token;
  }
  return null;
}

/**
 * Gives each OAuth server its current bearer token (or, with `route`, sends it
 * through the auth proxy, which keeps the token current), and leaves out one that
 * is not signed in (rabi would only fail to connect it) with a log line that
 * says how to sign in. `probe(name)` resolves to the server's McpServerStatus.
 * @returns {Promise<{ servers: object[], notes: string[] }>}
 */
export async function attachOAuthTokens(servers, { configured, probe, readToken, route = null }) {
  // Each probe is a connection to a remote server: run them side by side, so
  // opening a session waits for the slowest server, not for all of them in turn.
  const results = await Promise.all(servers.map((server) => attachOne(server, { configured, probe, readToken, route })));
  return {
    servers: results.flatMap((r) => (r.server ? [r.server] : [])),
    notes: results.flatMap((r) => (r.note ? [r.note] : [])),
  };
}

async function attachOne(server, { configured, probe, readToken, route }) {
  if (!oauthCandidate(server.name, configured, server)) return { server };
  let status = null;
  try {
    status = await probe(server.name);
  } catch (error) {
    return { server, note: `${server.name}: could not read its sign-in state (${error?.message ?? error}); connecting without a token` };
  }
  const auth = normalizedAuth(status?.authStatus);
  if (auth === "notloggedin") {
    return { server: null, note: `${server.name}: not signed in; run \`/mcp login ${server.name}\` (or \`unieai mcp login ${server.name}\`)` };
  }
  if (auth !== "oauth") return { server };
  // Through the auth proxy, which puts the current token on every request.
  if (route) return { server: await route(server) };
  const token = readToken(server.name, server.url);
  if (!token) {
    return {
      server,
      note: `${server.name}: signed in, but no current token could be read (keyring store, or the refresh failed); run \`/mcp login ${server.name}\` if its tools are missing`,
    };
  }
  return { server: { ...server, headers: [...(server.headers ?? []), { name: "Authorization", value: `Bearer ${token}` }] } };
}
