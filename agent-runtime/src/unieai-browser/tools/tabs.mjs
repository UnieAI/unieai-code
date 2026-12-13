// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * tools/tabs.mjs — the tabs a session controls, page navigation, and
 * answering the confirm/prompt dialogs a page raises. Browser side:
 * the extension's engine/src/handlers/tabs.js.
 */
import { BridgeError } from "../bridge-client.mjs";
import { ACTS, camelParams, clampInt, formatActionResult, formatTab, hookBlocks, objectSchema, oneLine, param, textResult } from "../tool-format.mjs";

const NAVIGATE_TIMEOUT_MS = 30_000;
/** Extra time the bridge allows on top of a step's own timeout, so the extension's answer wins the race. */
const BRIDGE_MARGIN_MS = 15_000;
/** How long the extension waits for the user to allow a site (or hand over a tab) before answering permission_pending. */
const PERMISSION_WAIT_MS = 60_000;

const invalid = (message) => new BridgeError("invalid_params", message);

function formatTabList({ tabs = [], currentTabId = null, notes = [] }) {
  const lines = [];
  if (!tabs.length) lines.push("No tabs in this session yet. Use navigate with a URL to open one.");
  else lines.push(`${tabs.length} tab${tabs.length === 1 ? "" : "s"} in this session${currentTabId != null ? `; tab ${currentTabId} is current` : ""}:`, ...tabs.map(formatTab));
  // Notes stay pending here; the next action result delivers them.
  lines.push(...hookBlocks({ notes }));
  return lines.join("\n");
}

function loadLead(result, url) {
  const status = result.status ? ` (HTTP ${result.status})` : "";
  if (result.loading) return `Started loading ${url}${status}, but it was still loading when the timeout passed; the page may be incomplete.`;
  return `Loaded ${url}${status}.`;
}

const tabs = {
  name: "tabs",
  description:
    'The browser tabs this session controls. "list" shows them with their tab_id; "new" opens one (at url) and makes it current; "select" makes tab_id current, the tab other tools act on by default; "close" closes tab_id; "use_active" asks the user to hand over the tab they are looking at.',
  inputSchema: objectSchema(
    {
      action: param.enum(["list", "new", "select", "close", "use_active"], "What to do."),
      tab_id: param.integer('The tab for "select" and "close", from action "list".'),
      url: param.string('For "new": the page to open.'),
    },
    ["action"],
  ),
  annotations: { title: "Browser tabs", ...ACTS },
  async handler(args, { bridge }) {
    switch (args.action) {
      case "list":
        return textResult(formatTabList(await bridge.request("tabs.list", {})));
      case "new": {
        const result = await bridge.request("tabs.new", camelParams({ url: args.url }), { timeoutMs: NAVIGATE_TIMEOUT_MS + PERMISSION_WAIT_MS + BRIDGE_MARGIN_MS });
        const tab = result.tab ?? {};
        const lines = [`Opened tab ${tab.tabId}; it is now the current tab.`];
        if (args.url) lines.push(loadLead(result, tab.url ?? args.url));
        lines.push(formatActionResult({ ...result, url: tab.url, title: tab.title }));
        return textResult(lines.join("\n"));
      }
      case "select": {
        if (args.tab_id === undefined) throw invalid('tabs "select" needs tab_id; use action "list" to see the tabs.');
        const { tab } = await bridge.request("tabs.select", { tabId: args.tab_id });
        return textResult(`Tab ${tab.tabId} is now the current tab.\n${formatActionResult({ url: tab.url, title: tab.title })}`);
      }
      case "close": {
        if (args.tab_id === undefined) throw invalid('tabs "close" needs tab_id; use action "list" to see the tabs.');
        const result = await bridge.request("tabs.close", { tabId: args.tab_id });
        const lines = [result.released ? `Handed tab ${args.tab_id} back to the user; it stays open.` : `Closed tab ${args.tab_id}.`];
        lines.push(result.currentTabId != null ? `Tab ${result.currentTabId} is now the current tab.` : "No tab is current now; use navigate to open one.");
        return textResult(lines.join("\n"));
      }
      case "use_active": {
        const { tab } = await bridge.request("tabs.useActive", {}, { timeoutMs: PERMISSION_WAIT_MS + BRIDGE_MARGIN_MS });
        return textResult(`The user handed over tab ${tab.tabId}; it is now the current tab.\n${formatActionResult({ url: tab.url, title: tab.title })}`);
      }
      default:
        throw invalid('action must be "list", "new", "select", "close" or "use_active".');
    }
  },
};

const navigate = {
  name: "navigate",
  description:
    "Open a URL in the current tab (one is opened when there is none), or go back, forward or reload. The answer says what is on the page and what went wrong on it (console errors, failed requests).",
  inputSchema: objectSchema({
    url: param.string('The page to open; needed for action "goto".'),
    action: param.enum(["goto", "back", "forward", "reload"], 'Default "goto".'),
    tab_id: param.integer("Tab to navigate; default the current tab."),
    timeout_ms: param.integer("Milliseconds to wait for the load (default 30000)."),
  }),
  annotations: { title: "Navigate", ...ACTS },
  async handler(args, { bridge }) {
    const action = args.action ?? "goto";
    if (action === "goto" && !args.url) throw invalid('navigate needs a url (or action "back", "forward" or "reload").');
    const timeoutMs = clampInt(args.timeout_ms, { min: 1000, max: 120_000, fallback: NAVIGATE_TIMEOUT_MS });
    const params = camelParams({ url: action === "goto" ? args.url : undefined, action, tab_id: args.tab_id, timeout_ms: timeoutMs });
    const result = await bridge.request("page.navigate", params, { timeoutMs: timeoutMs + PERMISSION_WAIT_MS + BRIDGE_MARGIN_MS });
    const lines = [];
    if (result.openedTab) lines.push(`Opened tab ${result.tabId} for it; it is now the current tab.`);
    const verb = { back: "Went back", forward: "Went forward", reload: "Reloaded the page" }[action];
    if (verb) {
      const status = result.status ? ` (HTTP ${result.status})` : "";
      lines.push(result.loading ? `${verb}, but the page was still loading when the timeout passed${status}.` : `${verb}${status}.`);
    } else {
      lines.push(loadLead(result, result.url || args.url));
    }
    lines.push(formatActionResult({ ...result, navigated: false }));
    return textResult(lines.join("\n"));
  },
};

const handleDialog = {
  name: "handle_dialog",
  description:
    "Answer the confirm or prompt dialog a page is showing: accept true is OK, false is Cancel. Other tools on that tab wait for this. Alerts close on their own.",
  inputSchema: objectSchema(
    {
      accept: param.boolean("true for OK, false for Cancel."),
      prompt_text: param.string("The answer to type into a prompt dialog."),
      tab_id: param.integer("Tab showing the dialog; default the current tab."),
    },
    ["accept"],
  ),
  annotations: { title: "Answer a dialog", ...ACTS },
  async handler(args, { bridge }) {
    const result = await bridge.request("page.handleDialog", camelParams(args), { timeoutMs: 10_000 + BRIDGE_MARGIN_MS });
    const lead = `${args.accept ? "Accepted" : "Dismissed"} the ${result.type} dialog "${oneLine(result.message, 300)}".`;
    return textResult(formatActionResult(result, { lead }));
  },
};

export default [tabs, navigate, handleDialog];
