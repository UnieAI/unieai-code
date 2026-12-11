// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * targets.js — the element a method acts on. A target is `ref` (from a
 * snapshot) or `text` with an optional `role`: the page function
 * `resolveTarget` (page/runtime.js) matches `text` against accessible names,
 * case-insensitively, an exact match first, then a unique substring, and
 * answers `stale_ref`, `not_found` or `ambiguous` (listing the candidates
 * with refs) otherwise.
 */
import { invalidParams } from "./errors.js";
import { callPage } from "./page-world.js";

/** Whether `params` name a target at all. */
export const hasTarget = (params) => Boolean((typeof params?.ref === "string" && params.ref.trim()) || (typeof params?.text === "string" && params.text.trim()));

/**
 * Resolve the target in `params` (`{ ref?, text?, role? }`) on `tab` (a tab
 * state from sessions.js, or a tab id). Resolves to `{ ref, description }`.
 * `opts` are callPage's (`timeoutMs`).
 */
export async function resolveTarget(tab, params, opts = {}) {
  const tabId = typeof tab === "number" ? tab : tab.tabId;
  if (!hasTarget(params)) throw invalidParams("Say which element: ref (from snapshot) or text (its visible name).");
  const args = {};
  if (typeof params.ref === "string" && params.ref.trim()) args.ref = params.ref.trim();
  else {
    args.text = params.text;
    if (typeof params.role === "string" && params.role.trim()) args.role = params.role.trim();
  }
  return callPage(tabId, "resolveTarget", args, opts);
}
