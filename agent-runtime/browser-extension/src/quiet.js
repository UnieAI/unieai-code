// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * quiet.js — what `settle` needs to know whether a page has finished
 * reacting to an action: the fetch/XHR requests in flight per tab (numbered,
 * so the ones an action started can be told from older ones), and how long
 * the DOM has been still (page/runtime.js keeps a MutationObserver that
 * ignores the extension's own `data-unieai-ui` elements).
 *
 * Long-lived requests (a long poll, a streaming response) would hold every
 * action to the cap, so only requests younger than MAX_REQUEST_AGE_MS count.
 */
import * as cdp from "./cdp.js";
import { callPage } from "./page-world.js";

const TRACKED_TYPES = new Set(["XHR", "Fetch"]);
const MAX_REQUEST_AGE_MS = 10_000;

/** tabId -> { seq, inFlight: Map(requestId -> { seq, at }) } */
const byTab = new Map();

function stateOf(tabId) {
  let state = byTab.get(tabId);
  if (!state) {
    state = { seq: 0, inFlight: new Map() };
    byTab.set(tabId, state);
  }
  return state;
}

cdp.onEvent((tabId, method, params) => {
  switch (method) {
    case "Network.requestWillBeSent": {
      if (!TRACKED_TYPES.has(params.type)) return;
      const state = stateOf(tabId);
      // A redirect reuses the request id: the same request, still in flight.
      if (state.inFlight.has(params.requestId)) return;
      state.inFlight.set(params.requestId, { seq: ++state.seq, at: Date.now() });
      return;
    }
    case "Network.loadingFinished":
    case "Network.loadingFailed":
      byTab.get(tabId)?.inFlight.delete(params.requestId);
      return;
    case "Page.frameNavigated":
      // A new main document drops the old one's requests (their failures may never be reported).
      if (!params.frame?.parentId) {
        const state = byTab.get(tabId);
        if (state) state.inFlight.clear();
      }
      return;
  }
});
cdp.onDetach((tabId) => byTab.delete(tabId));

/** The tab's request counter now: requests numbered above it started later. */
export const requestSeq = (tabId) => byTab.get(tabId)?.seq ?? 0;

/** How many fetch/XHR requests started after `sinceSeq` are still in flight. */
export function requestsInFlight(tabId, sinceSeq = 0) {
  const state = byTab.get(tabId);
  if (!state) return 0;
  const now = Date.now();
  let count = 0;
  for (const [id, request] of state.inFlight) {
    if (now - request.at > MAX_REQUEST_AGE_MS) {
      state.inFlight.delete(id);
      continue;
    }
    if (request.seq > sinceSeq) count++;
  }
  return count;
}

/** Milliseconds since the page's DOM last changed, or null when the page cannot be asked. */
export async function domQuietAge(tabId, { timeoutMs = 1000 } = {}) {
  try {
    const { age } = await callPage(tabId, "quietAge", {}, { timeoutMs });
    return typeof age === "number" ? age : null;
  } catch {
    return null;
  }
}

export function forgetTab(tabId) {
  byTab.delete(tabId);
}
