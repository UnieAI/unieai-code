// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * The running turn's items, as its notifications built them.
 *
 * The engine writes a turn to its history when the turn ends, so a client that
 * reads a thread mid-turn (a browser opening Remote Control, a second TUI
 * resuming) got the finished turns and nothing of the one running: not the
 * user's message, not the commands already run, not what was already said.
 * This keeps that turn the way a watching client sees it, from the same
 * notifications, so a read can hand it over and the stream carry on from it.
 */

const DELTAS = {
  "item/agentMessage/delta": (item, p) => ({ ...item, text: (item.text ?? "") + p.delta }),
  "item/plan/delta": (item, p) => ({ ...item, text: (item.text ?? "") + p.delta }),
  "item/reasoning/summaryTextDelta": (item, p) => withPart(item, "summary", p.summaryIndex, p.delta),
  "item/reasoning/textDelta": (item, p) => withPart(item, "content", p.contentIndex, p.delta),
  "item/commandExecution/outputDelta": (item, p) => ({ ...item, aggregatedOutput: (item.aggregatedOutput ?? "") + p.delta }),
};

const SKELETON = {
  "item/agentMessage/delta": { type: "agentMessage", text: "" },
  "item/plan/delta": { type: "plan", text: "" },
  "item/reasoning/summaryTextDelta": { type: "reasoning", summary: [], content: [] },
  "item/reasoning/textDelta": { type: "reasoning", summary: [], content: [] },
};

function withPart(item, key, index = 0, delta = "") {
  const parts = [...(item[key] ?? [])];
  while (parts.length <= index) parts.push("");
  parts[index] += delta;
  return { ...item, [key]: parts };
}

/** Keep `turn.items` (an ordered Map by id) in step with one notification. */
export function recordLiveItem(turn, method, params) {
  if (!turn || !params || (params.turnId && params.turnId !== turn.id)) return;
  const items = (turn.items ??= new Map());
  if ((method === "item/started" || method === "item/completed") && params.item?.id) {
    const before = items.get(params.item.id) ?? {};
    const next = { ...before, ...params.item };
    // A completed item that arrives empty keeps what streamed into it.
    for (const key of ["text", "aggregatedOutput"]) if (!next[key] && before[key]) next[key] = before[key];
    for (const key of ["summary", "content"]) if (!next[key]?.length && before[key]?.length) next[key] = before[key];
    items.set(params.item.id, next);
    return;
  }
  const apply = DELTAS[method];
  if (!apply || !params.itemId) return;
  const item = items.get(params.itemId) ?? { id: params.itemId, ...SKELETON[method] };
  items.set(params.itemId, apply(item, params));
}

/** The running turn's items so far, in the order they began. */
export function liveItems(turn) {
  return turn?.items ? [...turn.items.values()] : [];
}
