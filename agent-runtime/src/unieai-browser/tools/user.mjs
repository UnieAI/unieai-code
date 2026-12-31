// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * tools/user.mjs — ask_user: hand the tab to the person for something only
 * they can do (sign in, a captcha, a payment), ask them a question, or have
 * them point at an element. Browser side: the extension's engine/src/handlers/user.js.
 */
import { camelParams, clampInt, formatActionResult, objectSchema, oneLine, param, READ_ONLY, textResult } from "../tool-format.mjs";

export const DEFAULT_ASK_MS = 300_000;
export const MAX_ASK_MS = 900_000;
/** Extra time the bridge allows on top of the wait, so the extension's own timeout answers first. */
const BRIDGE_MARGIN_MS = 15_000;
/** A tab that moved to a site not yet allowed asks the user first, for up to this long. */
const PERMISSION_WAIT_MS = 60_000;

/** The text the model reads for a user.ask answer. */
export function formatAskResult(result, expect) {
  let lead;
  if (result.cancelled) lead = "The user closed the question without answering. Ask in the conversation what they want instead.";
  else if (expect === "text") lead = `The user answered: "${oneLine(result.answer, 2000)}"`;
  else if (expect === "element") lead = `The user pointed at ${oneLine(result.element?.description, 200) || "an element"} [ref=${result.element?.ref}]. Use that ref with the other tools.`;
  else lead = "The user pressed Continue; the tab is yours again. Check the page before going on, it may have changed.";
  return formatActionResult({ ...result, navigated: false }, { lead });
}

const askUser = {
  name: "ask_user",
  description:
    'Ask the user in the browser and wait (a banner on the tab). expect "continue" (default): they do what only they can (sign in, a captcha, a payment) and press Continue; "text": they type an answer; "element": they click the element they mean and you get its ref.',
  inputSchema: objectSchema(
    {
      message: param.string("What you need from the user."),
      expect: param.enum(["continue", "text", "element"], 'Default "continue".'),
      timeout_ms: param.integer(`Milliseconds to wait (default ${DEFAULT_ASK_MS}, at most ${MAX_ASK_MS}).`),
      tab_id: param.integer("Default the current tab."),
    },
    ["message"],
  ),
  annotations: { title: "Ask the user", ...READ_ONLY },
  async handler(args, { bridge }) {
    const expect = args.expect ?? "continue";
    const timeoutMs = clampInt(args.timeout_ms, { min: 1000, max: MAX_ASK_MS, fallback: DEFAULT_ASK_MS });
    const params = camelParams({ message: args.message, expect, timeout_ms: timeoutMs, tab_id: args.tab_id });
    const result = await bridge.request("user.ask", params, { timeoutMs: timeoutMs + PERMISSION_WAIT_MS + BRIDGE_MARGIN_MS });
    return textResult(formatAskResult(result, expect));
  },
};

export default [askUser];
