// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * errors.js — errors a method answers with: `{ code, message }`, the message
 * written for the model and saying what to do next. Anything thrown that is
 * not a BrowserError becomes `internal`, carrying the CDP or Chrome message.
 */

export class BrowserError extends Error {
  constructor(code, message, data) {
    super(message);
    this.name = "BrowserError";
    this.code = code;
    if (data !== undefined) this.data = data;
  }
}

export const fail = (code, message, data) => new BrowserError(code, message, data);

export const invalidParams = (message) => new BrowserError("invalid_params", message);
export const internal = (message) => new BrowserError("internal", message);

/** The message of a chrome.debugger error, which arrives as JSON text (`{"code":-32000,"message":"…"}`). */
export function cdpMessage(error) {
  const text = String(error?.message ?? error ?? "");
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed.message === "string") return parsed.message;
  } catch {}
  return text;
}

/** Whether a CDP error means the JavaScript context went away (navigation, reload, closed frame). */
export function isContextLost(error) {
  if (error instanceof BrowserError) return false;
  return /Cannot find context with specified id|Execution context was destroyed|Cannot find default execution context|Inspected target navigated or closed|Execution context with given id not found|Unique context id/i.test(cdpMessage(error));
}

/** `{ code, message }` for the wire. */
export function toWireError(error) {
  if (error instanceof BrowserError) return { code: error.code, message: error.message, ...(error.data !== undefined ? { data: error.data } : {}) };
  const message = cdpMessage(error) || "Unknown error";
  return { code: "internal", message: `The browser reported an error: ${message}` };
}
