// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * transcript.js — the side panel's model of one session's conversation, kept
 * apart from the DOM so the ordering rules can be tested on their own.
 *
 * A turn holds the app server's items (user and agent messages, commands,
 * file changes) as they arrive (`applyNotification`) or as a history page
 * gives them (`turnFromHistory`). The browser's own record of what it did
 * (src/activity.js entries, which carry the time they happened) is merged in
 * by `layoutTurn`:
 *
 * - A browser tool call reaches the thread only as a command item named
 *   after the tool (a "browser slot"); the slot itself is never shown, the
 *   activity lines stand for it.
 * - Items that arrived live carry the time they arrived (`at`), so lines and
 *   items are merged by time.
 * - Items from a history page have no time. Then the lines fill the browser
 *   slots in order, one each, the rest after the last slot (or at the end of
 *   the turn when it had none).
 *
 * Which turn a line belongs to is decided by `assignToTurns`: by the turns'
 * start times when they are known (a line belongs to the last turn that
 * started before it), else newest lines to the newest turns by their slots.
 *
 * Consecutive step-like rows (commands, file changes, browser lines, an
 * issue line) are grouped into one `steps` block, as the panel draws them.
 */

export const BROWSER_SERVER = "unieai_browser";

/** Times from the app server may be epoch seconds or milliseconds. */
export const toMs = (value) => {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return null;
  return number < 1e12 ? number * 1000 : number;
};

/** Whether `item` is a call of the browser's own MCP tools (shown through the activity record instead). */
export function isBrowserCall(item) {
  if (!item) return false;
  if (item.type === "mcpToolCall") return item.server === BROWSER_SERVER || String(item.tool ?? "").includes(BROWSER_SERVER);
  if (item.type !== "commandExecution") return false;
  return new RegExp(`(^|[^\\w])(mcp__)?${BROWSER_SERVER}(__|\\.)`).test(String(item.command ?? "")) || String(item.command ?? "").startsWith(`${BROWSER_SERVER}.`);
}

/** The text of a user message item. */
export const userText = (item) =>
  Array.isArray(item?.content)
    ? item.content
        .filter((part) => part?.type === "text")
        .map((part) => part.text ?? "")
        .join("\n")
    : String(item?.text ?? "");

/** A new, empty turn. */
export const newTurn = (id, { at = null, status = "inProgress" } = {}) => ({ id, status, startedAt: at, completedAt: null, items: [], stoppedByUser: false });

/** A turn from a `history.page` entry (items in order, no times). */
export function turnFromHistory(turn) {
  return {
    id: String(turn?.id ?? ""),
    status: turn?.status ?? "completed",
    startedAt: toMs(turn?.startedAt),
    completedAt: toMs(turn?.completedAt),
    items: (Array.isArray(turn?.items) ? turn.items : []).filter((item) => item && typeof item === "object").map((item) => ({ ...item, at: null, done: true })),
    stoppedByUser: false,
    fromHistory: true,
  };
}

/**
 * Apply one app-server notification to `turns` (an array, oldest first).
 * Returns what changed: `{ turnId, kind: "turn" | "item" | "delta" | null, itemId? }`.
 */
export function applyNotification(turns, method, params = {}, { now = Date.now(), stoppedByUser = false } = {}) {
  const turnId = params?.turnId ?? params?.turn?.id ?? null;
  const find = (id) => turns.find((turn) => turn.id === id) ?? null;
  const ensure = (id) => {
    let turn = find(id);
    if (!turn && id) {
      turn = newTurn(id, { at: now });
      turns.push(turn);
    }
    return turn;
  };
  switch (method) {
    case "turn/started": {
      const turn = ensure(turnId);
      if (!turn) return { turnId: null, kind: null };
      turn.status = "inProgress";
      turn.startedAt ??= now;
      return { turnId, kind: "turn" };
    }
    case "turn/completed": {
      const turn = ensure(turnId);
      if (!turn) return { turnId: null, kind: null };
      turn.status = params?.turn?.status === "failed" ? "failed" : "completed";
      turn.completedAt = now;
      turn.stoppedByUser = Boolean(stoppedByUser);
      // The `error` notification came first and may say more (its codexErrorInfo) than the turn's own.
      turn.error = params?.turn?.error?.message ?? (turn.status === "failed" ? turn.error ?? null : null);
      turn.errorInfo = params?.turn?.error?.codexErrorInfo ?? (turn.status === "failed" ? turn.errorInfo ?? null : null);
      for (const item of turn.items) if (!item.done) item.done = true;
      return { turnId, kind: "turn" };
    }
    case "item/started":
    case "item/completed": {
      const item = params?.item;
      const turn = ensure(turnId);
      if (!turn || !item?.id) return { turnId, kind: null };
      const index = turn.items.findIndex((existing) => existing.id === item.id);
      const done = method === "item/completed";
      if (index >= 0) {
        const previous = turn.items[index];
        // A completed agent message carries the whole text; keep the streamed one when it has none.
        const text = item.type === "agentMessage" && !item.text && previous.text ? previous.text : item.text;
        turn.items[index] = { ...previous, ...item, ...(text !== undefined ? { text } : {}), at: previous.at, done: done || previous.done, finishedAt: done ? now : previous.finishedAt };
      } else {
        turn.items.push({ ...item, at: now, done, finishedAt: done ? now : null });
      }
      return { turnId, kind: "item", itemId: item.id };
    }
    case "item/agentMessage/delta": {
      const turn = ensure(turnId);
      const itemId = params?.itemId;
      if (!turn || !itemId) return { turnId, kind: null };
      let item = turn.items.find((existing) => existing.id === itemId);
      if (!item) {
        turn.items.push({ type: "agentMessage", id: itemId, text: String(params.delta ?? ""), at: now, done: false });
        return { turnId, kind: "item", itemId };
      }
      item.text = `${item.text ?? ""}${String(params.delta ?? "")}`;
      return { turnId, kind: "delta", itemId };
    }
    case "error": {
      const turn = turnId ? ensure(turnId) : turns.at(-1);
      if (!turn) return { turnId: null, kind: null };
      turn.error = params?.error?.message ?? params?.message ?? "error";
      turn.errorInfo = params?.error?.codexErrorInfo ?? null;
      return { turnId: turn.id, kind: "turn" };
    }
    default:
      return { turnId, kind: null };
  }
}

/**
 * Split `entries` (activity entries of one thread, any order) among `turns`
 * (oldest first). Returns a Map turnId -> entries (by time).
 */
export function assignToTurns(turns, entries) {
  const out = new Map(turns.map((turn) => [turn.id, []]));
  if (!turns.length) return out;
  const sorted = [...entries].sort((a, b) => a.at - b.at || a.seq - b.seq);
  const timed = turns.every((turn) => turn.startedAt != null);
  if (timed) {
    for (const entry of sorted) {
      let owner = null;
      for (const turn of turns) if (turn.startedAt <= entry.at) owner = turn;
      // A line from before the first loaded turn belongs to a page not loaded: not shown.
      if (owner) out.get(owner.id).push(entry);
    }
    return out;
  }
  // Without times: the newest lines go to the newest turns, as many as each has browser slots.
  const remaining = [...sorted];
  for (let index = turns.length - 1; index >= 0 && remaining.length; index--) {
    const turn = turns[index];
    if (turn.startedAt != null) {
      const mine = remaining.filter((entry) => entry.at >= turn.startedAt);
      for (const entry of mine) remaining.splice(remaining.indexOf(entry), 1);
      out.get(turn.id).push(...mine);
      continue;
    }
    const slots = turn.items.filter(isBrowserCall).length;
    if (slots) out.get(turn.id).unshift(...remaining.splice(Math.max(0, remaining.length - slots), slots));
  }
  return out;
}

const STEP_KINDS = new Set(["command", "file", "activity", "issue", "browser"]);

/**
 * The rows of one turn in display order: `{ kind, key, ... }` with kind one
 * of user, agent, command, file, activity, issue, browser (a browser call no
 * line stands for), card, working. `cards` are `{ key, at }` placed by time
 * (after everything when the turn has no times).
 */
export function turnRows(turn, entries = [], { cards = [] } = {}) {
  const rows = [];
  const lineRows = (entry) => {
    const list = [{ kind: "activity", key: `a:${entry.seq}`, entry, at: entry.at }];
    const issues = entry.issues ?? {};
    const count = (issues.console ?? 0) + (issues.exceptions ?? 0) + (issues.requests ?? 0) + (issues.other ?? 0);
    if (count) list.push({ kind: "issue", key: `i:${entry.seq}`, entry, count, at: entry.at });
    return list;
  };
  const itemRows = (item) => {
    if (item.type === "userMessage") return [{ kind: "user", key: `u:${item.id}`, item, text: userText(item) }];
    if (item.type === "agentMessage") return item.text ? [{ kind: "agent", key: `m:${item.id}`, item }] : [];
    if (item.type === "commandExecution") return [{ kind: "command", key: `c:${item.id}`, item }];
    if (item.type === "fileChange") {
      const changes = Array.isArray(item.changes) && item.changes.length ? item.changes : [null];
      return changes.map((change, index) => ({ kind: "file", key: `f:${item.id}:${index}`, item, change }));
    }
    if (item.type === "mcpToolCall") return [{ kind: "command", key: `c:${item.id}`, item: { ...item, command: `${item.server ?? ""}${item.server ? "." : ""}${item.tool ?? ""}` } }];
    return [];
  };

  const sortedEntries = [...entries].sort((a, b) => a.at - b.at || a.seq - b.seq);
  const live = turn.items.length > 0 && turn.items.every((item) => item.at != null);

  if (live) {
    const timeline = [];
    const calls = turn.items.filter(isBrowserCall);
    turn.items.forEach((item, order) => {
      if (isBrowserCall(item)) {
        // Its steps come from the activity record. A call with no line between
        // it and the next call (not recorded yet, or a session the extension
        // could not tie to this thread) shows as the call itself.
        const next = calls[calls.indexOf(item) + 1];
        const covered = sortedEntries.some((entry) => entry.at >= item.at && (!next || entry.at < next.at));
        if (!covered) timeline.push({ at: item.at, order, rows: [{ kind: "browser", key: `b:${item.id}`, item }] });
        return;
      }
      timeline.push({ at: item.at, order, rows: itemRows(item) });
    });
    sortedEntries.forEach((entry, order) => timeline.push({ at: entry.at, order: 1e6 + order, rows: lineRows(entry) }));
    cards.forEach((card, order) => timeline.push({ at: card.at, order: 2e6 + order, rows: [{ kind: "card", key: card.key, card }] }));
    timeline.sort((a, b) => a.at - b.at || a.order - b.order);
    for (const entry of timeline) rows.push(...entry.rows);
  } else {
    const slots = turn.items.filter(isBrowserCall);
    const perSlot = new Map(slots.map((slot) => [slot.id, []]));
    sortedEntries.forEach((entry, index) => {
      if (!slots.length) return;
      const slot = slots[Math.min(index, slots.length - 1)];
      perSlot.get(slot.id).push(entry);
    });
    for (const item of turn.items) {
      if (isBrowserCall(item)) {
        const mine = perSlot.get(item.id);
        if (mine.length) for (const entry of mine) rows.push(...lineRows(entry));
        else rows.push({ kind: "browser", key: `b:${item.id}`, item });
        continue;
      }
      rows.push(...itemRows(item));
    }
    if (!slots.length) for (const entry of sortedEntries) rows.push(...lineRows(entry));
    for (const card of cards) rows.push({ kind: "card", key: card.key, card });
  }

  if (turn.status === "inProgress") {
    const running = rows.some((row) => (row.kind === "activity" && row.entry.status === "running") || ((row.kind === "command" || row.kind === "file" || row.kind === "browser") && !row.item.done));
    const waiting = rows.some((row) => row.kind === "card" && !row.card.settled);
    const streaming = rows.at(-1)?.kind === "agent" && !rows.at(-1).item.done;
    if (!running && !waiting && !streaming) rows.push({ kind: "working", key: `w:${turn.id}`, since: turn.startedAt });
  }
  return rows;
}

/** Group rows into blocks: consecutive step rows become one `{ kind: "steps", key, rows }`. */
export function groupRows(rows) {
  const blocks = [];
  for (const row of rows) {
    // An answered card is one quiet line among the steps.
    const step = STEP_KINDS.has(row.kind) || row.kind === "working" || (row.kind === "card" && row.card?.settled);
    const last = blocks.at(-1);
    if (step && last?.kind === "steps") last.rows.push(row);
    else if (step) blocks.push({ kind: "steps", key: `s:${row.key}`, rows: [row] });
    else blocks.push(row);
  }
  return blocks;
}

/** "+4 −1" counts of a unified diff (or of a whole added or deleted file). */
export function diffCounts(change) {
  const diff = String(change?.diff ?? "");
  const kind = change?.kind?.type ?? change?.kind ?? "update";
  if (!diff) return null;
  const lines = diff.split("\n");
  if (kind === "add") return { added: lines.filter((line, index) => line || index < lines.length - 1).length, removed: 0 };
  if (kind === "delete") return { added: 0, removed: lines.filter((line, index) => line || index < lines.length - 1).length };
  let added = 0;
  let removed = 0;
  for (const line of lines) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) added++;
    else if (line.startsWith("-")) removed++;
  }
  return { added, removed };
}

/**
 * Split the note lines the panel put in front of a message (pointing at an
 * element) from what the user wrote: `{ refs: [{ description, said, tabId,
 * page }], text }` (`tabId` and `page`, the tab's title, null on lines that
 * do not name them).
 */
export function splitPointed(text) {
  const lines = String(text ?? "").split("\n");
  const refs = [];
  while (lines.length) {
    const match = /^The user pointed at (.+?) \[ref=[^\]]+\](?: in tab (\d+)(?: \("([^"]*)"\))?)?(?: and wrote: "(.*)")?\.?$/.exec(lines[0]);
    if (!match) break;
    refs.push({ description: match[1], said: match[4] ?? "", tabId: match[2] ? Number(match[2]) : null, page: match[3] ?? null });
    lines.shift();
  }
  if (refs.length && lines[0] === "") lines.shift();
  return { refs, text: lines.join("\n") };
}

/** The gateway's codes for a key it does not accept (unieai-billing.mjs AUTH_CODES). */
const AUTH_CODES = /\b(invalid_api_key|invalid_token|authentication_error|token_expired)\b/;

/** An HTTP status in an error line: "turn failed: 401 terminated", "(401 invalid_api_key)". */
const statusIn = (text) => {
  const match = /(?:^|[\s(:"'=])([1-5]\d\d)(?=$|[\s)"',.:;])/.exec(String(text ?? ""));
  return match ? Number(match[1]) : null;
};

/**
 * Whether a turn failed because the model gateway refused this machine's
 * sign-in (expired, revoked, replaced): signing in again is the fix, not
 * trying again. From the protocol's structured fields when the server sends
 * them (codexErrorInfo `unauthorized`, or an `httpStatusCode` of 401), else
 * from the status code or the gateway's error code in the message. The uac
 * server reports a refused key as `Internal error: turn failed: 401 …` with
 * no structured field.
 */
export function isSignInFailure({ message = null, codexErrorInfo = null } = {}) {
  const info = codexErrorInfo;
  if (info === "unauthorized") return true;
  if (info && typeof info === "object") {
    if (Object.hasOwn(info, "unauthorized")) return true;
    for (const value of Object.values(info)) if (value && typeof value === "object" && value.httpStatusCode === 401) return true;
  }
  if (typeof info === "string" && info !== "other" && info !== "unauthorized") return false;
  const text = String(message ?? "");
  return statusIn(text) === 401 || AUTH_CODES.test(text);
}

/** POSIX shell words of `text`, or null when it uses anything beyond plain words and quotes. */
function shellWords(text) {
  const words = [];
  let word = null;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (/\s/.test(char)) {
      if (word !== null) words.push(word);
      word = null;
      continue;
    }
    word ??= "";
    if (char === "'") {
      const end = text.indexOf("'", index + 1);
      if (end < 0) return null;
      word += text.slice(index + 1, end);
      index = end;
    } else if (char === '"') {
      let closed = false;
      for (index++; index < text.length; index++) {
        const inner = text[index];
        if (inner === '"') {
          closed = true;
          break;
        }
        if (inner === "\\" && index + 1 < text.length && '"\\$`\n'.includes(text[index + 1])) word += text[++index];
        else if (inner === "$" || inner === "`") return null;
        else word += inner;
      }
      if (!closed) return null;
    } else if (char === "\\") {
      if (index + 1 >= text.length) return null;
      word += text[++index];
    } else if (/[;&|<>()$`*?[\]{}~#]/.test(char) && !(word && char === "#")) {
      return null;
    } else {
      word += char;
    }
  }
  if (word !== null) words.push(word);
  return words;
}

const SHELLS = /^(?:.*[\\/])?(?:ba|z|da|k)?sh(?:\.exe)?$/i;

/**
 * The command a shell wrapper runs: `npm test` for `bash -lc 'npm test'`,
 * `sh -c "…"`, `zsh -lc …`, `cmd /c …`, `powershell -Command "…"`. The
 * command as given whenever the wrapper is not exactly that (extra
 * arguments after the script, an unknown flag, quoting it cannot read).
 */
export function innerCommand(command) {
  const text = String(command ?? "").trim();
  if (!text) return text;
  // cmd.exe: everything after /c is the command line.
  const cmd = /^(?:"?(?:[a-z]:)?[^"\s]*[\\/])?cmd(?:\.exe)?"?((?:\s+\/[a-bd-z])*)\s+\/c\s+([\s\S]+)$/i.exec(text);
  if (cmd) {
    const rest = cmd[2].trim();
    const unquoted = /^"([^"]*)"$/.exec(rest);
    return (unquoted ? unquoted[1] : rest).trim() || text;
  }
  // PowerShell: optional switches, then -Command and one quoted script (or the rest of the line, bare).
  const ps = /^(?:"?(?:[a-z]:)?[^"\s]*[\\/])?(?:powershell|pwsh)(?:\.exe)?"?\s+((?:-(?:NoProfile|NonInteractive|NoLogo|ExecutionPolicy\s+\w+)\s+)*)-(?:Command|c)\s+([\s\S]+)$/i.exec(text);
  if (ps) {
    const rest = ps[2].trim();
    const single = /^'((?:[^']|'')*)'$/.exec(rest);
    if (single) return single[1].replace(/''/g, "'").trim() || text;
    const double = /^"([^"`$]*)"$/.exec(rest);
    if (double) return double[1].trim() || text;
    return /^["']/.test(rest) ? text : rest;
  }
  if (!SHELLS.test(text.split(/\s/, 1)[0])) return text;
  const words = shellWords(text);
  // shell, one flag cluster ending in c (-c, -lc, -ilc), the script, and nothing after it.
  if (!words || words.length !== 3 || !SHELLS.test(words[0]) || !/^-[a-z]*c$/.test(words[1])) return text;
  return words[2].trim() || text;
}
