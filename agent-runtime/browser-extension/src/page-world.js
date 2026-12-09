// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * page-world.js — running the extension's code in a page through CDP, which
 * needs no host permissions (chrome.scripting would).
 *
 * Each document gets an isolated world named `unieai_code`
 * (Page.createIsolatedWorld on the main frame) with the page scripts below
 * evaluated in it once; `callPage` then invokes their functions by name and
 * returns the JSON result. A call that loses its context to a navigation is
 * retried once in the new document. `evalMain` runs code in the page's own
 * (main) world for `evaluate`.
 */
import * as cdp from "./cdp.js";
import { BrowserError, fail, internal, isContextLost } from "./errors.js";

export const WORLD_NAME = "unieai_code";

/**
 * Evaluated in this order in every document's isolated world. runtime.js
 * first; a script added here registers its functions with
 * `globalThis.__unieai.define(name, fn)`.
 */
export const PAGE_SCRIPTS = ["page/runtime.js", "page/devtools.js", "page/user-ui.js"];

const CALL = "function (name, args) { return globalThis.__unieai.call(name, args); }";
const RESOLVE = "function (ref) { return globalThis.__unieai.elementFor(ref); }";

/** tabId -> { contextId, frameId, loaderId } of the current document's world. */
const worlds = new Map();
/** tabId -> the next ref number, so refs never repeat across a tab's documents. */
const refBase = new Map();
let sources = null;

cdp.on("Runtime.executionContextsCleared", (tabId) => worlds.delete(tabId));
cdp.on("Runtime.executionContextDestroyed", (tabId, params) => {
  if (worlds.get(tabId)?.contextId === params.executionContextId) worlds.delete(tabId);
});
cdp.onDetach((tabId) => worlds.delete(tabId));

/** Drop what is known about a tab (closed, or no longer this extension's). */
export function forgetTab(tabId) {
  worlds.delete(tabId);
  refBase.delete(tabId);
}

function fnv1a(text) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

async function loadSources() {
  if (!sources) {
    sources = Promise.all(
      PAGE_SCRIPTS.map(async (file) => {
        const response = await fetch(chrome.runtime.getURL(file));
        if (!response.ok) throw new Error(`${file}: HTTP ${response.status}`);
        return `(function () {\n${await response.text()}\n})();`;
      }),
    ).then((parts) => {
      const source = parts.join("\n");
      return { source, build: `${chrome.runtime.getManifest().version}-${fnv1a(source)}` };
    });
    sources.catch(() => (sources = null));
  }
  return sources;
}

function exceptionText(details) {
  return details?.exception?.description ?? details?.text ?? "unknown exception";
}

async function mainFrame(tabId) {
  const { frameTree } = await cdp.send(tabId, "Page.getFrameTree", {}, { timeoutMs: 10_000 });
  return frameTree.frame;
}

/** The isolated world of the tab's current document, creating and preparing it when needed. */
export async function ensureWorld(tabId) {
  const known = worlds.get(tabId);
  if (known) return known;
  const frame = await mainFrame(tabId);
  const { executionContextId } = await cdp.send(tabId, "Page.createIsolatedWorld", { frameId: frame.id, worldName: WORLD_NAME, grantUniveralAccess: false });
  const { source, build } = await loadSources();
  const init = JSON.stringify({ refBase: refBase.get(tabId) ?? 1 });
  const expression = [
    "(() => {",
    `  const present = globalThis.__unieai;`,
    `  if (present && present.build === ${JSON.stringify(build)}) { present.init(${init}); return present.nextRef; }`,
    source,
    `  globalThis.__unieai.build = ${JSON.stringify(build)};`,
    `  globalThis.__unieai.init(${init});`,
    "  return globalThis.__unieai.nextRef;",
    "})()",
  ].join("\n");
  const result = await cdp.send(tabId, "Runtime.evaluate", { expression, contextId: executionContextId, returnByValue: true });
  if (result.exceptionDetails) throw internal(`Could not prepare the page for reading: ${exceptionText(result.exceptionDetails)}`);
  noteRef(tabId, result.result?.value);
  const world = { contextId: executionContextId, frameId: frame.id, loaderId: frame.loaderId };
  worlds.set(tabId, world);
  return world;
}

function noteRef(tabId, next) {
  if (Number.isInteger(next) && next > (refBase.get(tabId) ?? 1)) refBase.set(tabId, next);
}

/** Wait until the main frame shows a document other than `oldLoaderId` (or `timeoutMs` passes). */
async function waitForNewDocument(tabId, oldLoaderId, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const frame = await mainFrame(tabId);
      if (!oldLoaderId || frame.loaderId !== oldLoaderId) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/**
 * Call page function `name` (defined by a page script) with JSON `args` and
 * return its JSON result. Errors the page function raised with `fail` come
 * back as BrowserErrors with their code.
 */
export async function callPage(tabId, name, args = {}, { timeoutMs = 10_000 } = {}) {
  for (let attempt = 0; ; attempt++) {
    let world = null;
    try {
      world = await ensureWorld(tabId);
      const response = await cdp.send(
        tabId,
        "Runtime.callFunctionOn",
        { functionDeclaration: CALL, executionContextId: world.contextId, arguments: [{ value: name }, { value: args }], returnByValue: true, awaitPromise: true },
        { timeoutMs },
      );
      if (response.exceptionDetails) {
        // The world lost its runtime (replaced by a newer build or torn down); prepare it again once.
        if (attempt === 0) {
          worlds.delete(tabId);
          continue;
        }
        throw internal(`The page script failed: ${exceptionText(response.exceptionDetails)}`);
      }
      const envelope = response.result?.value;
      if (!envelope || typeof envelope !== "object") throw internal("The page returned no result.");
      noteRef(tabId, envelope.nextRef);
      if (!envelope.ok) throw new BrowserError(envelope.code || "internal", envelope.message || "The page reported an error.");
      return envelope.value;
    } catch (error) {
      if (attempt === 0 && isContextLost(error)) {
        worlds.delete(tabId);
        await waitForNewDocument(tabId, world?.loaderId);
        continue;
      }
      throw error;
    }
  }
}

/**
 * A CDP remote object id for the element `ref` names, for commands that take
 * one (DOM.setFileInputFiles, DOM.getBoxModel, DOM.scrollIntoViewIfNeeded…).
 * Release the group with `releaseObjects` when done.
 */
export async function refToObjectId(tabId, ref, { objectGroup = "unieai" } = {}) {
  await callPage(tabId, "checkRef", { ref });
  const world = await ensureWorld(tabId);
  const response = await cdp.send(tabId, "Runtime.callFunctionOn", {
    functionDeclaration: RESOLVE,
    executionContextId: world.contextId,
    arguments: [{ value: ref }],
    returnByValue: false,
    objectGroup,
  });
  if (response.exceptionDetails || !response.result?.objectId) {
    throw fail("stale_ref", `Element ${ref} is not on the page any more. Take a new snapshot and use the new ref.`);
  }
  return response.result.objectId;
}

/** Release the remote objects handed out under `objectGroup`. */
export async function releaseObjects(tabId, objectGroup = "unieai") {
  await cdp.send(tabId, "Runtime.releaseObjectGroup", { objectGroup }).catch(() => {});
}

/**
 * Evaluate `expression` in the page's main world (the page's own JavaScript
 * context) and return CDP's `{ result, exceptionDetails }` as it is. Pass
 * `send` to route the command through something that also watches for
 * dialogs (sessions.sendOrDialog), since a confirm() would block it.
 */
export async function evalMain(tabId, expression, { timeoutMs = 10_000, awaitPromise = true, returnByValue = true, userGesture = true, send = cdp.send } = {}) {
  return send(tabId, "Runtime.evaluate", { expression, awaitPromise, returnByValue, userGesture, replMode: false, allowUnsafeEvalBlockedByCSP: true }, { timeoutMs });
}
