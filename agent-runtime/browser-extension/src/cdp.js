// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * cdp.js — chrome.debugger for the rest of the extension: attach once per
 * tab (idempotent), send commands with a timeout, subscribe to events and to
 * detaches. Only top-level tab sessions are used; events from child sessions
 * are ignored.
 *
 * Listeners are registered when this module is evaluated, at the top level of
 * the service worker, so Chrome delivers events that wake a stopped worker.
 */
import { BrowserError, cdpMessage, fail } from "./errors.js";

const PROTOCOL_VERSION = "1.3";
const ENABLE_TIMEOUT_MS = 5000;

const attached = new Set();
const attaching = new Map();
const eventListeners = new Set();
const detachListeners = new Set();

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (source.tabId === undefined || source.sessionId) return;
  for (const listener of [...eventListeners]) {
    try {
      listener(source.tabId, method, params ?? {});
    } catch (error) {
      console.error("CDP event listener failed", method, error);
    }
  }
});

chrome.debugger.onDetach.addListener((source, reason) => {
  if (source.tabId === undefined) return;
  attached.delete(source.tabId);
  for (const listener of [...detachListeners]) {
    try {
      listener(source.tabId, reason);
    } catch (error) {
      console.error("CDP detach listener failed", error);
    }
  }
});

export const isAttached = (tabId) => attached.has(tabId);

/**
 * Send a CDP command to a tab. Rejects with a BrowserError `timeout` after
 * `timeoutMs`, or `cancelled` when `signal` aborts first (the command itself
 * still runs in the browser: CDP has no way to call one back). CDP's own
 * errors are passed on as they are (errors.js turns them into `internal`, and
 * `isContextLost` recognises lost contexts).
 */
export async function send(tabId, method, params = {}, { timeoutMs = 30_000, signal } = {}) {
  if (signal?.aborted) throw fail("cancelled", "The request was cancelled.");
  const command = chrome.debugger.sendCommand({ tabId }, method, params);
  command.catch(() => {});
  let timer;
  let onAbort;
  const stop = new Promise((_, reject) => {
    timer = setTimeout(() => reject(fail("timeout", `The browser did not finish ${method} within ${Math.round(timeoutMs / 100) / 10} s.`)), timeoutMs);
    onAbort = () => reject(fail("cancelled", "The request was cancelled."));
    signal?.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return (await Promise.race([command, stop])) ?? {};
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

async function enableDomains(tabId) {
  const opts = { timeoutMs: ENABLE_TIMEOUT_MS };
  await Promise.all([
    send(tabId, "Page.enable", {}, opts),
    send(tabId, "Page.setLifecycleEventsEnabled", { enabled: true }, opts),
    send(tabId, "Runtime.enable", {}, opts),
    send(tabId, "Network.enable", {}, opts),
    send(tabId, "Log.enable", {}, opts),
    // The page behaves as focused while the user works in another window.
    send(tabId, "Emulation.setFocusEmulationEnabled", { enabled: true }, opts),
  ]);
}

async function doAttach(tabId) {
  try {
    await chrome.debugger.attach({ tabId }, PROTOCOL_VERSION);
  } catch (error) {
    const message = cdpMessage(error);
    if (/already attached/i.test(message)) {
      // Our own session from an earlier life of the worker can linger; a
      // detach succeeds only for this extension's own session.
      try {
        await chrome.debugger.detach({ tabId });
        await chrome.debugger.attach({ tabId }, PROTOCOL_VERSION);
      } catch {
        throw fail("internal", `Another debugger is using tab ${tabId} (DevTools or another extension), so it cannot be controlled. Ask the user to close it, or use another tab.`);
      }
    } else if (/No tab with given id|No tab with id/i.test(message)) {
      throw fail("tab_not_found", `Tab ${tabId} is closed. Use tabs with action "list" to see the open ones.`);
    } else if (/Cannot access|Cannot attach/i.test(message)) {
      throw fail("blocked_url", `The browser does not allow controlling tab ${tabId} (${message}). Navigate it to a normal web page first.`);
    } else {
      throw fail("internal", `Could not attach to tab ${tabId}: ${message}`);
    }
  }
  attached.add(tabId);
  try {
    await enableDomains(tabId);
  } catch (error) {
    attached.delete(tabId);
    await chrome.debugger.detach({ tabId }).catch(() => {});
    throw error instanceof BrowserError ? error : fail("internal", `Could not set up tab ${tabId}: ${cdpMessage(error)}`);
  }
}

/** Attach to a tab and enable the domains. Resolves true when this call attached, false when it already was. */
export async function attach(tabId) {
  if (attached.has(tabId)) return false;
  let pending = attaching.get(tabId);
  if (!pending) {
    pending = doAttach(tabId).finally(() => attaching.delete(tabId));
    attaching.set(tabId, pending);
    await pending;
    return true;
  }
  await pending;
  return false;
}

/** Detach from a tab; quiet when not attached. */
export async function detach(tabId) {
  await attaching.get(tabId)?.catch(() => {});
  attached.delete(tabId);
  await chrome.debugger.detach({ tabId }).catch(() => {});
}

/** Every CDP event: `listener(tabId, method, params)`. Returns the unsubscribe function. */
export function onEvent(listener) {
  eventListeners.add(listener);
  return () => eventListeners.delete(listener);
}

/** Events of one method: `listener(tabId, params)`. */
export function on(method, listener) {
  return onEvent((tabId, name, params) => {
    if (name === method) listener(tabId, params);
  });
}

/**
 * Detaches the extension did not ask for: `listener(tabId, reason)`, reason
 * `canceled_by_user` (the user's stop), `target_closed`, or another.
 */
export function onDetach(listener) {
  detachListeners.add(listener);
  return () => detachListeners.delete(listener);
}

/** The next `method` event on `tabId` matching `predicate`, or null after `timeoutMs`. */
export function waitForEvent(tabId, method, { predicate = () => true, timeoutMs = 10_000 } = {}) {
  return new Promise((resolve) => {
    const stop = onEvent((source, name, params) => {
      if (source !== tabId || name !== method || !predicate(params)) return;
      clearTimeout(timer);
      stop();
      resolve(params);
    });
    const timer = setTimeout(() => {
      stop();
      resolve(null);
    }, timeoutMs);
  });
}

/** Detach debugger sessions this extension left from an earlier worker; sessions do not survive it. */
export async function cleanupLeftovers() {
  let targets = [];
  try {
    targets = await chrome.debugger.getTargets();
  } catch {
    return;
  }
  await Promise.all(targets.filter((target) => target.attached && target.tabId !== undefined).map((target) => chrome.debugger.detach({ tabId: target.tabId }).catch(() => {})));
}
