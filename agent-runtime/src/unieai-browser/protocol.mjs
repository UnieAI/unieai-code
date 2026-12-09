// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * protocol.mjs — names, versions and limits shared by the browser bridge's
 * Node parts (MCP server, native host, installer). The extension keeps its own
 * copies of the few it needs (it cannot import from here); unit tests check
 * that the two agree.
 *
 * The contract is docs/unieai/browser-protocol.md.
 */

/** Native messaging host name (the manifest's `name` and its file name). */
export const HOST_NAME = "com.unieai.code_browser";

/** Extension ids every manifest allows: the development key's id. */
export const EXTENSION_IDS = Object.freeze(["pihcajjedfmkcahgjkkfjhjblhifehjj"]);

/** The public half of the development key; it fixes the id above for an unpacked load. */
export const EXTENSION_KEY =
  "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAxXsfakhK3vQLkmfwTMqmwgZ0WAMtI9Lyc0J5kjbQXoyeEvSyYTMT/426J/heVPIaRyfJPi7i+Ha052s4JXZS8IedDAYJ/oLwjSocnSlCdwSm9u71SdBIfvWuwDFjfcBAl5TzmCoSyEPC1SgmTx7tOvuJTooN6we1PeOxGMdMztdGn6NDY4+X8Ev/XrRMBsAifiJHEslcv/6AXcFLRj6CkhPJwTtqSQcL+YtB7PrbBETD7a9w2gNjlfXz9lZG3lMtPTtcaUkMKgDF3ZIJYN1AJZCf0TMjqxsML5t0nxuC/I+0Qs+TuXSno35Vp/GlOeIANtI8eCJKR5ks1kkhCKE1XQIDAQAB";

/** Wire protocol of the socket and native messaging messages. */
export const PROTOCOL = 1;

/** Version of the browser bridge; the extension's manifest carries the same. */
export const BROWSER_VERSION = "0.1.0";

/** The MCP server's name in `[mcp_servers]` and in `initialize`. */
export const MCP_SERVER_NAME = "unieai_browser";
export const MCP_SERVER_INFO_NAME = "unieai-browser";

/** MCP protocol versions this server speaks, newest first. */
export const MCP_PROTOCOL_VERSIONS = Object.freeze(["2025-06-18", "2025-03-26", "2024-11-05"]);

/**
 * Chrome closes the port when a host writes a message over 1 MB, so a client
 * request whose frame would exceed this is refused instead of forwarded.
 */
export const MAX_HOST_TO_EXTENSION_BYTES = 900_000;

/** Largest frame accepted from the extension (Chrome's own limit in that direction). */
export const MAX_EXTENSION_TO_HOST_BYTES = 64 * 1024 * 1024;

/** Largest line accepted on the socket from a client; requests over 900 000 bytes are refused anyway. */
export const MAX_CLIENT_LINE_BYTES = 4 * 1024 * 1024;

/** Largest line a client accepts from the host (a response can carry a screenshot). */
export const MAX_HOST_LINE_BYTES = MAX_EXTENSION_TO_HOST_BYTES + 1024 * 1024;

/** Error codes of extension methods and of the bridge in front of them. */
export const ERROR_CODES = Object.freeze({
  extensionUnavailable: "extension_unavailable",
  stoppedByUser: "stopped_by_user",
  noTab: "no_tab",
  tabNotFound: "tab_not_found",
  blockedUrl: "blocked_url",
  staleRef: "stale_ref",
  notFound: "not_found",
  covered: "covered",
  notEditable: "not_editable",
  dialogOpen: "dialog_open",
  timeout: "timeout",
  invalidParams: "invalid_params",
  internal: "internal",
  // A request its caller cancelled; never shown to the model (MCP sends no
  // response for a cancelled request).
  cancelled: "cancelled",
});

/** What the model is told when no native host is live. */
export const NO_HOST_MESSAGE =
  "UnieAI Code is not connected to a browser. Open Chrome, check that the UnieAI Code extension is installed and enabled, then try again. If it still fails, ask the user to run `unieai browser status` (or `unieai browser install` if it was never set up).";

/** What the model is told when host and extension disagree on the protocol. */
export function protocolMismatchMessage(side, theirs) {
  return `The UnieAI Code ${side} speaks browser protocol ${theirs}, this one speaks ${PROTOCOL}. Ask the user to run \`unieai browser install\` again and reload the extension at chrome://extensions.`;
}
