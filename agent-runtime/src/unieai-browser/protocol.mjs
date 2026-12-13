// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * protocol.mjs — names, versions and limits shared by the browser bridge's
 * Node parts (MCP server, native host, installer). The extension (Rabi for
 * Chrome, released on its own) keeps its own copies of the few it needs.
 *
 * The contract is docs/unieai/browser-protocol.md.
 */

/** Native messaging host name (the manifest's `name` and its file name). */
export const HOST_NAME = "com.unieai.code_browser";

/** Extension ids every manifest allows: the id the extension's development key fixes. */
export const EXTENSION_IDS = Object.freeze(["pihcajjedfmkcahgjkkfjhjblhifehjj"]);

/** Wire protocol of the socket and native messaging messages. */
export const PROTOCOL = 1;

/** Version of the browser bridge (host and MCP server); the extension has its own. */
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
  "UnieAI Code is not connected to a browser. Open Chrome, check that the Rabi for Chrome extension is installed and turned on, then try again. If it still fails, ask the user to run `unieai browser status` (or `unieai browser install` if it was never set up).";

/** What the model is told when two parts of the bridge disagree on the protocol. */
export function protocolMismatchMessage(side, theirs) {
  // The extension is released apart from UnieAI Code, so either one can be the older; the host and
  // MCP server come from UnieAI Code installs, so a fresh install and a browser restart line them up.
  if (side === "extension") return `The Rabi for Chrome extension speaks browser protocol ${theirs}, this UnieAI Code speaks ${PROTOCOL}. Ask the user to update whichever of the two is older.`;
  return `The UnieAI Code ${side} speaks browser protocol ${theirs}, this one speaks ${PROTOCOL}. Ask the user to run \`unieai browser install\` again and restart the browser.`;
}
