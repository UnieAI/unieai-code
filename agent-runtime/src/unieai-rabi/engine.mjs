// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * engine.mjs — unieai-agent-core (uac): one conversation on rabi-harness.
 *
 * Presents the engine shape the app-server bridge drives
 * (`send` / `steer` / `compact` / `messages`) and implements it as one ACP
 * session on a shared rabi process. rabi reports text, thoughts and a generic
 * tool lifecycle; this file turns those into agent-runtime's engine events so
 * items.mjs and approval.mjs work unchanged.
 */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, extname, join } from "node:path";
import { AcpError } from "./acp-client.mjs";
import { blamedServer } from "./unieai-mcp-servers.mjs";
import { RABI_PROVIDER_ID, rabiHome } from "./config.mjs";
import { legacySessionPresent } from "./rabi-legacy.mjs";
import { completedItem, reasoningItem, agentMessageItem, userMessageItem } from "../app-server/items.mjs";

/**
 * How long ACP must stay quiet before a turn rabi started on its own is
 * closed, and the most that wait may take.
 */
const ENGINE_TURN_SETTLE_MS = 300;
const ENGINE_TURN_SETTLE_MAX_MS = 5000;

/** Tools the client shows some other way: a card only when one fails. */
const QUIET_WHEN_OK = new Set(["subagent", "ask_user_question"]);

/**
 * Token usage with the context meter set from rabi's own occupancy, when it
 * reported one: the client reads `last.totalTokens` against
 * `modelContextWindow` as how full the context is. The last call's own
 * counts would lag a compaction by one model call.
 */
export function withOccupancy(usage, occupancy) {
  const { contextUsed = null, ...counts } = usage ?? {};
  const used = Number.isFinite(contextUsed) ? contextUsed : occupancy?.used;
  if (!Number.isFinite(used)) return counts;
  return {
    ...counts,
    last: { ...counts.last, totalTokens: used },
    modelContextWindow: occupancy?.size ?? counts.modelContextWindow,
  };
}

/** rabi tool names -> the vocabulary items.mjs maps to protocol items. */
const TOOL_NAMES = {
  bash: "bash",
  bash_persistent: "bash",
  pwsh: "bash",
  // unieai-exec (codex-style unified exec)
  exec_command: "bash",
  write_stdin: "bash",
  read: "read",
  read_image: "read",
  // Loading a skill is reading its instructions: an "Explored" row.
  skill: "read",
  grep: "grep",
  glob: "glob",
  edit: "edit",
  str_replace_editor: "edit",
  write: "write",
  apply_patch: "edit",
};

/**
 * What a terminal card shows for an exec_command / write_stdin result. The
 * tool's text is written for the model (chunk id, wall time, token count,
 * then `Output:`); the user sees the command's output and its exit code, as
 * codex's own cards do.
 */
export function terminalView(rabiName, text) {
  if (rabiName !== "exec_command" && rabiName !== "write_stdin") return null;
  const raw = String(text ?? "");
  const marker = raw.match(/^Output:\n?/m);
  if (!marker) return null;
  const header = raw.slice(0, marker.index);
  const exit = header.match(/Process exited with code (-?\d+)/);
  const running = header.match(/Process running with session ID (\d+)/);
  return {
    output: raw.slice(marker.index + marker[0].length),
    exitCode: exit ? Number(exit[1]) : null,
    running: Boolean(running),
  };
}

export function engineToolName(rabiName) {
  return TOOL_NAMES[rabiName] ?? rabiName;
}

/**
 * What an approval card shows as the thing to run. exec_command names its
 * line `cmd`, not `command`; reading only `command` put the raw JSON of the
 * call on the card. Any other tool (an MCP tool, say) is shown as its name
 * and arguments.
 */
export function approvalDetail(name, input, rawInput) {
  const line = input.command ?? input.cmd;
  if (typeof line === "string" && line.trim()) return line;
  const path = input.file_path ?? input.path;
  if (typeof path === "string" && path) return path;
  const args = rawInput && typeof rawInput === "object" ? JSON.stringify(rawInput, null, 2) : String(rawInput ?? "");
  return args && args !== "{}" ? `${name} ${args}` : String(name ?? "tool");
}

/** POSIX single-quoting. */
export function shellQuote(text) {
  return /^[A-Za-z0-9_\/.,:=@%+-]+$/.test(text) ? text : `'${text.replace(/'/g, `'\\''`)}'`;
}

export function shellWrapped(script) {
  return `bash -lc ${shellQuote(script)}`;
}

/** rabi arguments -> the argument names items.mjs reads for its labels. */
export function engineToolArgs(rabiName, rawInput) {
  if (!rawInput || typeof rawInput !== "object") {
    return rawInput == null ? {} : { __raw: String(rawInput) };
  }
  const args = { ...rawInput };
  if (rabiName === "skill" && rawInput.name !== undefined) args.file_path = `skill:${rawInput.name}`;
  const path = args.file_path ?? rawInput.file_path ?? rawInput.path;
  if (path !== undefined) args.filePath = path;
  // The TUI splits the command with shlex and unwraps `bash -lc <script>`, so
  // a bare script with `&&` would render as `'&&'`. Send it the way codex does.
  if (rawInput.command !== undefined) args.cmd = shellWrapped(String(rawInput.command));
  if (rabiName === "exec_command" && rawInput.cmd !== undefined) args.cmd = shellWrapped(String(rawInput.cmd));
  if (rabiName === "write_stdin") {
    const chars = String(rawInput.chars ?? "");
    const action = chars === "\u0003" ? "interrupt" : chars ? `send ${JSON.stringify(chars)}` : "poll";
    args.cmd = `${action} session ${rawInput.session_id}`;
  }
  if (rabiName === "read" && rawInput.offset !== undefined) args.offset = rawInput.offset;
  return args;
}

const lineCount = (text) => (text === "" ? 0 : text.replace(/\n$/, "").split("\n").length);
const prefixed = (text, mark) =>
  text === "" ? [] : text.replace(/\n$/, "").split("\n").map((line) => `${mark}${line}`);

/**
 * The change an edit call makes, as the protocol's FileUpdateChange wants it:
 * the new content for an added file, a unified diff otherwise. rabi reports no
 * diff, so it is built from the call's own arguments; the hunk is positioned
 * at line 1 because the call does not say where in the file the text was.
 */
/**
 * The first file an apply_patch call changes, as a FileUpdateChange. Codex's
 * patch hunks carry no line numbers, so each gets a nominal header the diff
 * renderer accepts.
 */
export function diffFromApplyPatch(patch) {
  const lines = String(patch ?? "").split("\n");
  const start = lines.findIndex((line) => /^\*\*\* (Add|Update|Delete) File: /.test(line));
  if (start < 0) return null;
  const [, verb, path] = lines[start].match(/^\*\*\* (Add|Update|Delete) File: (.+)$/);
  const body = [];
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith("*** ")) {
      if (line.startsWith("*** Move to: ") || line.startsWith("*** End of File")) continue;
      break;
    }
    body.push(line);
  }
  if (verb === "Add") return { path, kind: "add", diff: `${body.map((line) => line.replace(/^\+/, "")).join("\n")}\n` };
  if (verb === "Delete") return { path, kind: "delete", diff: "" };
  const hunks = [];
  let hunk = null;
  for (const line of body) {
    if (line.startsWith("@@")) {
      hunk = [];
      hunks.push(hunk);
    } else {
      if (!hunk) {
        hunk = [];
        hunks.push(hunk);
      }
      hunk.push(line);
    }
  }
  const out = [`--- a/${path}`, `+++ b/${path}`];
  for (const h of hunks.filter((h) => h.length)) {
    const before = h.filter((line) => !line.startsWith("+")).length;
    const after = h.filter((line) => !line.startsWith("-")).length;
    out.push(`@@ -1,${before} +1,${after} @@`, ...h.map((line) => (/^[ +-]/.test(line) ? line : ` ${line}`)));
  }
  return { path, kind: "update", diff: `${out.join("\n")}\n` };
}

export function diffFromArgs(rabiName, args = {}) {
  if (rabiName === "apply_patch") return diffFromApplyPatch(args.input ?? args.patch);
  const path = args.file_path ?? args.path;
  if (!path) return null;
  let before;
  let after;
  if (rabiName === "write") {
    before = "";
    after = String(args.content ?? args.file_text ?? "");
  } else if (args.old_string !== undefined || args.new_string !== undefined) {
    before = String(args.old_string ?? "");
    after = String(args.new_string ?? "");
  } else if (args.old_str !== undefined || args.new_str !== undefined) {
    before = String(args.old_str ?? "");
    after = String(args.new_str ?? "");
  } else if (args.file_text !== undefined) {
    before = "";
    after = String(args.file_text);
  } else {
    return null;
  }
  const kind = rabiName === "write" || args.command === "create" ? "add" : "update";
  if (kind === "add") return { path, kind, diff: after };
  const header = [
    `--- ${kind === "add" ? "/dev/null" : `a/${path}`}`,
    `+++ b/${path}`,
    `@@ -${lineCount(before) ? 1 : 0},${lineCount(before)} +1,${lineCount(after)} @@`,
  ];
  return { path, kind, diff: [...header, ...prefixed(before, "-"), ...prefixed(after, "+")].join("\n") + "\n" };
}

/** The text of an ACP content list (`tool_call_update.content`). */
export function contentText(content) {
  if (!Array.isArray(content)) return "";
  return content
    .map((entry) => {
      const inner = entry?.type === "content" ? entry.content : entry;
      return inner?.type === "text" ? inner.text : "";
    })
    .filter(Boolean)
    .join("\n");
}

/** `[provider, model]` from an ACP model option value. */
function parseModelValue(value) {
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** The option value that selects `model` on our provider, if rabi offers it. */
export function findModelOption(configOptions = [], model, provider = RABI_PROVIDER_ID) {
  const option = configOptions.find((entry) => entry?.id === "model");
  if (!option || !model) return null;
  const flat = (option.options ?? []).flatMap((entry) => (Array.isArray(entry?.options) ? entry.options : [entry]));
  const matches = flat
    .map((entry) => ({ value: entry?.value, parsed: parseModelValue(entry?.value) }))
    .filter(({ parsed }) => parsed?.[1] === model);
  // A same-named model on another provider is a different route and may
  // charge a different account. Wait for the explicitly selected provider.
  return matches.find(({ parsed }) => parsed[0] === provider)?.value ?? null;
}

/**
 * The shared half: one rabi process serves every thread, and routes its
 * notifications and permission requests to the session they belong to.
 */
export function createRabiHost({ connect, connectControl = null, onLog = () => {} }) {
  let agentPromise = null;
  let controlPromise = null;
  const sessions = new Map(); // sessionId -> { onUpdate, onPermission }
  const childRoots = new Map(); // subagent session id -> the registered session it belongs to

  const agent = () => {
    if (!agentPromise) {
      agentPromise = connect().then((acp) => {
        acp.onNotification("session/update", ({ sessionId, update }) => {
          sessions.get(sessionId)?.onUpdate(update);
        });
        acp.onRequest("session/request_permission", async (params) => {
          const session = sessions.get(params.sessionId);
          if (!session) return { outcome: { outcome: "cancelled" } };
          return session.onPermission(params);
        });
        acp.exited?.then(({ code, signal }) => {
          onLog(`rabi exited (code ${code}, signal ${signal}); the next turn restarts it`);
          agentPromise = null;
          controlPromise?.then((channel) => channel.close(), () => {});
          controlPromise = null;
        });
        return acp;
      });
      agentPromise.catch(() => {
        agentPromise = null;
      });
    }
    return agentPromise;
  };

  /** The unieai-control channel into the same rabi process (see unieai-control.mjs). */
  const control = async (method, params) => {
    if (!connectControl) throw new Error("this rabi host has no control channel");
    await agent();
    if (!controlPromise) {
      controlPromise = connectControl();
      controlPromise.catch(() => {
        controlPromise = null;
      });
    }
    const channel = await controlPromise;
    if (!channel.unieaiToolRoute) {
      // Client tools registered through this channel call back on it.
      channel.unieaiToolRoute = true;
      channel.onNotification?.("turnBoundary", (note) => {
        sessions.get(note?.sessionId)?.onTurnBoundary?.(note);
      });
      channel.onNotification?.("scheduledPrompt", (note) => {
        sessions.get(note?.sessionId)?.onScheduledPrompt?.(note);
      });
      channel.onNotification?.("goalChanged", (note) => {
        sessions.get(note?.sessionId)?.onGoalChanged?.(note.goal);
      });
      channel.onNotification?.("steerDelivered", (note) => {
        sessions.get(note?.sessionId)?.onSteerDelivered?.(note);
      });
      channel.onNotification?.("compaction", (note) => {
        sessions.get(note?.sessionId)?.onCompaction?.(note);
      });
      // A subagent belongs to the thread whose session started it, or whose
      // subagent did (a grandchild): its notes go to that root session.
      const routeChild = (note) => {
        const parent = note?.parentSessionId;
        const root = sessions.has(parent) ? parent : childRoots.get(parent);
        if (!root) return null;
        childRoots.set(note.sessionId, root);
        return sessions.get(root);
      };
      channel.onNotification?.("subagent", (note) => routeChild(note)?.onSubagent?.(note));
      channel.onNotification?.("childActivity", (note) => routeChild(note)?.onChildActivity?.(note));
      // An exec session left running: the owning session's thread, or the
      // root thread of the subagent that started it.
      channel.onNotification?.("execSession", (note) => {
        const owner = note?.sessionId;
        const root = sessions.has(owner) ? owner : childRoots.get(owner);
        if (root) sessions.get(root)?.onExecSession?.(note);
      });
      channel.onRequest?.("askUser", (asked) => {
        const session = sessions.get(asked?.sessionId);
        if (!session?.onAskUser) throw new Error(`no one to ask for session ${asked?.sessionId}`);
        return session.onAskUser(asked);
      });
      channel.onRequest?.("callTool", (call) => {
        const session = sessions.get(call?.sessionId);
        if (!session?.onToolCall) throw new Error(`no client tools for session ${call?.sessionId}`);
        return session.onToolCall(call);
      });
    }
    try {
      return await channel.request(method, params);
    } catch (error) {
      if (channel.closed) controlPromise = null;
      throw error;
    }
  };

  return {
    agent,
    control,
    register(sessionId, handlers) {
      sessions.set(sessionId, handlers);
    },
    unregister(sessionId) {
      sessions.delete(sessionId);
    },
    async close() {
      (await controlPromise?.catch(() => null))?.close();
      const acp = await agentPromise?.catch(() => null);
      acp?.kill?.();
    },
  };
}

const isRouteNotReady = (error) => /no adapter registered/.test(`${error?.message} ${JSON.stringify(error?.data ?? "")}`);

/**
 * `session/new`, waiting out rabi's startup: providers from settings.yaml
 * register a moment after `initialize` answers, and a session created before
 * then fails with "no adapter registered for provider".
 */
export async function newSessionWhenRoutesReady(acp, params, { timeoutMs = 20_000, intervalMs = 250 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return await acp.request("session/new", params);
    } catch (error) {
      if (!isRouteNotReady(error) || Date.now() >= deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }
}

const TURN_STATUS = { interrupted: "interrupted", aborted: "interrupted", error: "failed", blocked: "failed" };

/** One unieai-control history turn -> the engine's HistoryTurn (see server.mjs). */
export function historyTurn(turn) {
  const items = [];
  for (const entry of turn.items ?? []) {
    switch (entry.type) {
      case "user":
        items.push(userMessageItem("", entry.text));
        break;
      case "assistant":
        items.push(agentMessageItem("", entry.text));
        break;
      case "reasoning":
        items.push(reasoningItem("", entry.text));
        break;
      case "tool": {
        let rawInput = entry.arguments;
        try {
          rawInput = JSON.parse(entry.arguments);
        } catch {
          // Malformed model output stays a raw string, as the live card shows it.
        }
        const edit = entry.status === "failed" ? null : diffFromArgs(entry.name, rawInput ?? {});
        // A command's output as its live card showed it, not the tool text.
        const terminal = terminalView(entry.name, entry.output);
        const exitCode = terminal?.exitCode ?? null;
        const item = completedItem({
          tool: engineToolName(entry.name),
          id: "",
          ok: entry.status !== "failed" && (exitCode === null || exitCode === 0),
          output: terminal ? terminal.output : entry.output,
          extra: {
            args: engineToolArgs(entry.name, rawInput),
            ...(exitCode !== null ? { exitCode } : {}),
            ...(edit ? { path: edit.path, diff: edit.diff, kind: edit.kind } : {}),
          },
        });
        items.push(entry.status === "inProgress" ? { ...item, status: "inProgress" } : item);
        break;
      }
      default:
        break;
    }
  }
  return { items, ...historyTurnTiming(turn) };
}

/** A history turn's status and times, which its outline carries too. */
function historyTurnTiming(turn) {
  return {
    status: turn.endSeq === null ? "inProgress" : TURN_STATUS[turn.reason] ?? "completed",
    startedAt: turn.startedAt ?? null,
    completedAt: turn.completedAt ?? null,
  };
}

/**
 * One unieai-control history turn from a ranged read: its items when it was
 * in the range (`items: null` when not), how many it has, and the two a
 * turn summary shows as protocol items at their positions.
 */
export function historyRangeTurn(turn) {
  const one = (entry) => (entry ? { index: entry.index, item: historyTurn({ items: [entry.item], endSeq: 0 }).items[0] ?? null } : null);
  // A control plugin from before ranged reads sends every item and no summary.
  const raw = turn.items ?? [];
  const at = (index) => (index < 0 ? null : { index, item: raw[index] });
  const summary = turn.summary ?? { firstUser: at(raw.findIndex((i) => i.type === "user")), lastAssistant: at(raw.findLastIndex((i) => i.type === "assistant")) };
  return {
    ...(Array.isArray(turn.items) ? historyTurn(turn) : { items: null, ...historyTurnTiming(turn) }),
    itemCount: Number.isInteger(turn.itemCount) ? turn.itemCount : (turn.items?.length ?? 0),
    summary: { firstUser: one(summary.firstUser), lastAgent: one(summary.lastAssistant) },
    anchor: turn.rabiTurn ?? null,
    opener: turn.opener ?? null,
  };
}

/** Pick the allow/reject option ids from a permission request. */
function permissionOptionId(options = [], allow) {
  const kinds = allow ? ["allow_once", "allow_always"] : ["reject_once", "reject_always"];
  for (const kind of kinds) {
    const found = options.find((option) => option?.kind === kind);
    if (found) return found.optionId;
  }
  return null;
}

/**
 * One conversation. `host` is shared across conversations; everything else is
 * the same contract agent-runtime's createEngine takes.
 */
const IMAGE_TYPES = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif" };

/**
 * A turn's ACP prompt: the text, then its images. A model that takes images
 * gets them inline (rabi advertises `promptCapabilities.image` only then). A
 * text-only model gets each image's path and is told to describe it with
 * describe_image (unieai-vision-fallback); inline images are written to a
 * temporary file for that.
 */
export async function promptContent(text, images = [], { imageInput = false, tmp = tmpdir() } = {}) {
  const content = [{ type: "text", text }];
  const notes = [];
  // The client's text names its attachments `[Image #1]`, `[Image #2]`, in
  // the order it sends them: the notes say which file each one is.
  let index = 0;
  for (const image of images) {
    index += 1;
    let data = null;
    let mimeType = null;
    let path = image.path ?? null;
    if (image.url?.startsWith("data:")) {
      const match = image.url.match(/^data:([^;,]+)(;base64)?,(.*)$/s);
      if (match) {
        mimeType = match[1];
        data = match[2] ? Buffer.from(match[3], "base64") : Buffer.from(decodeURIComponent(match[3]));
      }
    } else if (path) {
      mimeType = IMAGE_TYPES[extname(path).toLowerCase()] ?? null;
      data = await readFile(path).catch(() => null);
    }
    if (!data) {
      notes.push(`[Image #${index} could not be read${path ? `: ${path}` : ""}.]`);
      continue;
    }
    if (imageInput && mimeType && Object.values(IMAGE_TYPES).includes(mimeType)) {
      content.push({ type: "image", mimeType, data: data.toString("base64") });
      continue;
    }
    if (!path) {
      const dir = join(tmp, "unieai-images");
      await mkdir(dir, { recursive: true });
      const ext = Object.entries(IMAGE_TYPES).find(([, type]) => type === mimeType)?.[0] ?? ".png";
      path = join(dir, `${randomUUID()}${ext}`);
      await writeFile(path, data);
    }
    notes.push(`[Image #${index} is the file ${path}. You cannot see images directly; look at it with describe_image.]`);
  }
  if (notes.length > 0) content[0] = { type: "text", text: `${text}\n\n${notes.join("\n")}` };
  return content;
}

const PLAN_STATUS = { pending: "pending", in_progress: "inProgress", inProgress: "inProgress", completed: "completed", done: "completed" };

/** rabi's todo_write arguments as the protocol's plan steps; null if not a todo list. */
export function planFromTodos(rawInput) {
  let input = rawInput;
  if (typeof input === "string") {
    try {
      input = JSON.parse(input);
    } catch {
      return null;
    }
  }
  const todos = input?.todos;
  if (!Array.isArray(todos)) return null;
  return todos
    .map((todo) => ({ step: String(todo?.content ?? todo?.title ?? "").trim(), status: PLAN_STATUS[todo?.status] ?? "pending" }))
    .filter((step) => step.step);
}

export function createRabiEngine({
  host,
  workspace,
  model = null,
  // Reasoning effort for the model (codex's low / medium / high ...), when it offers one.
  effort = null,
  onText = () => {},
  onReasoning = () => {},
  onToolEvent = () => {},
  requestApproval = null,
  onLog = () => {},
  // `{ sessionId }` of a conversation to continue, and where to report it.
  resumeState = null,
  onState = () => {},
  // Tools the app-server client hosts (`dynamicTools` from thread/start), and
  // how to run one (the client answers `item/tool/call`).
  clientTools = () => null,
  callClientTool = null,
  // The client's sandbox and approval for this thread ({ sandbox, approval,
  // reviewer } in rabi's terms), applied to the rabi session whenever it is opened.
  permissions = () => null,
  // The rabi provider the model belongs to (a local server for --oss, a
  // self-hosted server), and work to finish before the first session
  // (declaring that provider).
  provider = RABI_PROVIDER_ID,
  prepare = null,
  // (model) => { provider, model }: where a model the client switches to
  // runs (`<server>/<model>` is a self-hosted server's). Without it a switch
  // stays on `provider`.
  routeModel = null,
  // Called with { total, last, modelContextWindow } as the session's token usage grows.
  onUsage = () => {},
  // Called with { clientId, text } when a steered message reaches the model.
  onSteerDelivered = () => {},
  // Called with the session's goal (null once cleared) whenever it changes.
  onGoalChanged = () => {},
  // Called with [{ step, status }] when the model updates its todo list.
  onPlan = () => {},
  // Called with { phase: "start" | "end", reason } for turns rabi runs on its
  // own, not in answer to send() (a goal round, a subagent waking the parent).
  onEngineTurn = () => {},
  // Called with the prompt of a turn unieai-schedule started (a wake-up, a
  // recurring task, a /loop round), to show as that turn's user message.
  onScheduledPrompt = () => {},
  // unieai-control's `subagent` note ({ phase: "start" | "end", sessionId,
  // parentSessionId, ... }) for this session's subagents, and its
  // `childActivity` note when one's session gains something to show.
  onSubagent = () => {},
  onChildActivity = () => {},
  // unieai-control's `execSession` note ({ phase: "start" | "end", sessionId,
  // id, cmd, cwd, running, exitCode, ... }) for an exec session this session
  // or one of its subagents left running.
  onExecSession = () => {},
  // Called with { phase: "start" | "end", requested } when rabi compacts the
  // context, including the compactions it decides on itself.
  onCompaction = () => {},
  // () => Promise<ACP mcpServers[]>: the servers each session opens with
  // (see unieai-mcp-servers.mjs). One that cannot start is left out.
  mcpServers = null,
  // ({ questions }) => Promise<{ answers: [{ id, selected, custom? }] }>:
  // the model's questions to the user (ask_user_question, plan review).
  askUser = null,
}) {
  let sessionId = resumeState?.sessionId ?? null;
  let sessionAgent = null;
  let sessionReady = false;
  let turnActive = false;
  const messages = [];
  const toolCalls = new Map(); // toolCallId -> { name, rawInput }
  const allowedForSession = new Set();
  let turnText = "";

  // Tool calls shown some other way than as a card (todo_write -> the plan,
  // subagent -> the child's own thread).
  const quietCalls = new Set();
  // When rabi last streamed something for this session. Updates come over ACP
  // and turn boundaries over the control socket, so a turn's end can overtake
  // its final text.
  let lastUpdateAt = 0;
  const onUpdate = (update) => {
    lastUpdateAt = Date.now();
    switch (update?.sessionUpdate) {
      case "agent_message_chunk": {
        const text = update.content?.type === "text" ? update.content.text : "";
        if (text) {
          turnText += text;
          onText(text);
        }
        break;
      }
      case "agent_thought_chunk": {
        const text = update.content?.type === "text" ? update.content.text : "";
        if (text) onReasoning(text);
        break;
      }
      case "tool_call": {
        const name = update.title || "tool";
        // The model's todo list is the client's plan checklist, not a card.
        if (name === "todo_write") {
          const plan = planFromTodos(update.rawInput);
          if (plan) {
            quietCalls.add(update.toolCallId);
            onPlan(plan);
            break;
          }
        }
        toolCalls.set(update.toolCallId, { name, rawInput: update.rawInput });
        // A started subagent shows as its own thread, a question as the
        // client's question screen and its answer; only a failure is a card.
        if (QUIET_WHEN_OK.has(name)) {
          quietCalls.add(update.toolCallId);
          break;
        }
        const edit = diffFromArgs(name, update.rawInput ?? {});
        onToolEvent({
          type: "tool_use_started",
          tool_use_id: update.toolCallId,
          tool_name: engineToolName(name),
          args: engineToolArgs(name, update.rawInput),
          ...(edit ? { path: edit.path, diff: edit.diff, kind: edit.kind } : {}),
        });
        break;
      }
      case "tool_call_update": {
        if (update.status !== "completed" && update.status !== "failed") break;
        if (quietCalls.delete(update.toolCallId)) {
          const quiet = toolCalls.get(update.toolCallId);
          toolCalls.delete(update.toolCallId);
          if (QUIET_WHEN_OK.has(quiet?.name) && update.status === "failed") {
            const error = contentText(update.content);
            const card = { tool_use_id: update.toolCallId, tool_name: engineToolName(quiet.name) };
            onToolEvent({ ...card, type: "tool_use_started", args: engineToolArgs(quiet.name, quiet.rawInput) });
            onToolEvent({ ...card, type: "tool_use_failed", output_preview: error, error });
          }
          break;
        }
        const call = toolCalls.get(update.toolCallId);
        toolCalls.delete(update.toolCallId);
        if (call) {
          finishCard(call, update);
          break;
        }
        // A result whose start never reached us: ask rabi which call it was,
        // rather than show an anonymous "tool" card.
        onLog(`tool result ${update.toolCallId} arrived without its start; looking the call up`);
        lookUpCall(update.toolCallId).then((found) => {
          const named = found ?? { name: update.title || "tool", rawInput: update.rawInput };
          const shownElsewhere = named.name === "todo_write" || QUIET_WHEN_OK.has(named.name);
          if (shownElsewhere && update.status !== "failed") return;
          onToolEvent({
            type: "tool_use_started",
            tool_use_id: update.toolCallId,
            tool_name: engineToolName(named.name),
            args: engineToolArgs(named.name, named.rawInput),
          });
          finishCard(named, update);
        });
        break;
      }
      case "usage_update":
        // rabi committed a model call. `used` / `size` are its own measure of
        // the context (what auto-compaction goes by); the counts come from
        // the log.
        if (Number.isFinite(update.used) && Number.isFinite(update.size) && update.size > 0) {
          contextOccupancy = { used: update.used, size: update.size };
        }
        reportUsage();
        break;
      default:
        break; // anything newer has no card
    }
  };

  /** The card for a finished call. */
  const finishCard = (call, update) => {
    const output = contentText(update.content);
    const terminal = terminalView(call.name, output);
    // A command that ran and exited non-zero is a failed card, as in codex.
    const failed = update.status === "failed" || (terminal?.exitCode != null && terminal.exitCode !== 0);
    const edit = update.status === "failed" ? null : diffFromArgs(call.name, call.rawInput ?? {});
    const shown = terminal ? terminal.output : output;
    onToolEvent({
      type: failed ? "tool_use_failed" : edit ? "file_diff" : "tool_use_completed",
      tool_use_id: update.toolCallId,
      tool_name: engineToolName(call.name),
      output_preview: shown,
      error: failed ? shown : undefined,
      ...(terminal?.exitCode != null ? { exit_code: terminal.exitCode } : {}),
      ...(edit ? { path: edit.path, diff: edit.diff, kind: edit.kind } : {}),
    });
  };

  /** A call's name and arguments from rabi's log, or null. */
  const lookUpCall = async (callId) => {
    try {
      const found = await host.control("toolCall", { sessionId, callId });
      if (!found?.name) return null;
      let rawInput = found.arguments;
      try {
        rawInput = JSON.parse(found.arguments);
      } catch {
        // Kept as the model wrote it.
      }
      return { name: found.name, rawInput };
    } catch {
      return null;
    }
  };

  const onPermission = async ({ toolCall, options }) => {
    const call = toolCalls.get(toolCall?.toolCallId) ?? { name: toolCall?.title || "tool", rawInput: toolCall?.rawInput };
    const tool = engineToolName(call.name);
    const input = call.rawInput && typeof call.rawInput === "object" ? call.rawInput : {};
    let allow;
    if (allowedForSession.has(tool)) {
      allow = true;
    } else if (!requestApproval) {
      allow = false;
    } else {
      const decision = await requestApproval({
        tool,
        // rabi's ACP permission request carries only the call id, never a
        // reason. The tool's name is not one: shown as the reason, the card
        // read "bash" over the command. Leave both empty so the card shows the
        // command alone.
        action: null,
        detail: approvalDetail(call.name, input, call.rawInput),
        reason: null,
        callId: toolCall?.toolCallId ?? null,
      }).catch(() => "decline");
      if (decision === "acceptForSession") allowedForSession.add(tool);
      allow = decision === "accept" || decision === "acceptForSession";
    }
    const optionId = permissionOptionId(options, allow);
    return optionId ? { outcome: { outcome: "selected", optionId } } : { outcome: { outcome: "cancelled" } };
  };

  // rabi's config options as last reported (model list, reasoning efforts).
  let configOptions = null;
  const setOption = async (acp, configId, value) => {
    const answer = await acp.request("session/set_config_option", { sessionId, configId, value });
    if (answer?.configOptions) configOptions = answer.configOptions;
    return answer;
  };

  /** The reasoning effort asked for, when the selected model offers it. */
  const selectEffort = async (acp) => {
    if (!effort) return;
    // codex names the level that sends no effort at all `none`; rabi calls it
    // `off`. Every other level is the same word on both sides, and rabi
    // reports "provider default" as the empty string.
    const wanted = effort === "none" ? "off" : effort;
    const option = configOptions?.find((entry) => entry?.id === "reasoning_effort");
    if (!option || option.currentValue === wanted) return;
    if (!option.options?.some((choice) => choice?.value === wanted)) {
      onLog(`${model ?? "the model"} offers no reasoning effort "${wanted}"; keeping ${option.currentValue}`);
      return;
    }
    await setOption(acp, "reasoning_effort", wanted);
  };

  const selectModel = async (acp, offered) => {
    configOptions = offered ?? configOptions;
    await selectModelOnly(acp);
    await selectEffort(acp);
  };

  const selectModelOnly = async (acp) => {
    if (!model) return;
    // The settings file may just have changed (a newly added or renamed
    // gateway model, or a local provider). Wait for the ACP catalog to
    // catch up before sending a prompt; using the old default can yield 403.
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const value = findModelOption(configOptions ?? [], model, provider);
      if (value) {
        if (configOptions?.find((entry) => entry?.id === "model")?.currentValue !== value) {
          await setOption(acp, "model", value);
        }
        return;
      }
      const target = JSON.stringify([provider, model]);
      // The requested model may already be registered even when the ACP
      // option snapshot is old. A rejected selection is safe to retry.
      const selected = await setOption(acp, "model", target).catch(() => null);
      if (selected?.configOptions?.find((entry) => entry?.id === "model")?.currentValue === target) return;
      await new Promise((resolve) => setTimeout(resolve, 250));
      const current = configOptions?.find((entry) => entry?.id === "model")?.currentValue;
      if (current) await setOption(acp, "model", current).catch(() => null);
    }
    throw new AcpError(`${provider} does not offer the model "${model}". Open /model to choose an available model.`);
  };

  // Client tool calls still waiting on the client. An interrupt ends them:
  // rabi's prompt cannot finish while one waits, and a client that never
  // answers would otherwise refuse every later turn ("a prompt is already
  // in flight").
  const clientCalls = new Set();
  const onToolCall = async (call) => {
    if (!callClientTool) throw new Error("this client hosts no tools");
    const abort = new AbortController();
    clientCalls.add(abort);
    try {
      return await callClientTool({ ...call, signal: abort.signal });
    } finally {
      clientCalls.delete(abort);
    }
  };

  /** Offer the client's tools in `sessionId` (rabi forgets them when it restarts). */
  const registerClientTools = async () => {
    const tools = typeof clientTools === "function" ? clientTools() : clientTools;
    if (!Array.isArray(tools) || tools.length === 0 || !callClientTool) return;
    try {
      const { registered } = await host.control("registerTools", { sessionId, tools });
      onLog(`offered ${registered} client tool(s) to rabi session ${sessionId}`);
    } catch (error) {
      onLog(`could not offer client tools to rabi: ${error.message}`);
    }
  };

  // rabi's turn boundaries: the ones inside send() are the client's own
  // turn; any other is rabi working on its own.
  let engineTurn = false;
  let rabiTurnOpen = false;
  // The rabi turn number of the latest turn/start, and who waits to hear of
  // the first one a send() opens (see send's `onTurn`).
  let lastRabiTurn = null;
  let awaitingSendTurn = null;
  const onTurnBoundary = ({ phase, reason, turn = null }) => {
    rabiTurnOpen = phase === "start";
    if (phase === "start") lastRabiTurn = turn;
    if (phase === "start" && turnActive && awaitingSendTurn) {
      const announce = awaitingSendTurn;
      awaitingSendTurn = null;
      announce(turn);
    }
    if (phase === "start" && !turnActive && !engineTurn) {
      engineTurn = true;
      onEngineTurn({ phase: "start", turn });
    } else if (phase === "end" && engineTurn) {
      // Close it once ACP has gone quiet: ending it on the control note alone
      // cut off the answer of every turn rabi started on its own.
      const close = () => {
        const quietFor = Date.now() - lastUpdateAt;
        if (quietFor < ENGINE_TURN_SETTLE_MS && Date.now() - endedAt < ENGINE_TURN_SETTLE_MAX_MS) {
          setTimeout(close, ENGINE_TURN_SETTLE_MS - quietFor);
          return;
        }
        if (rabiTurnOpen) return; // the next turn began meanwhile: it carries on as this one
        engineTurn = false;
        reportUsage();
        onEngineTurn({ phase: "end", reason });
      };
      const endedAt = Date.now();
      setTimeout(close, ENGINE_TURN_SETTLE_MS);
    }
  };

  /** Read the session's token usage from rabi and hand it to the client. */
  let usageInFlight = null;
  // rabi's latest { used, size } of the context window, from usage_update.
  let contextOccupancy = null;
  const reportUsage = () => {
    if (!sessionId || usageInFlight) return usageInFlight;
    usageInFlight = host
      .control("usage", { sessionId })
      .then((usage) => onUsage(withOccupancy(usage, contextOccupancy)))
      .catch((error) => onLog(`could not read token usage: ${error.message}`))
      .finally(() => {
        usageInFlight = null;
      });
    return usageInFlight;
  };

  /** Apply the thread's `-s` / `-a` to the open session. */
  const applyPermissions = async () => {
    const wanted = typeof permissions === "function" ? permissions() : permissions;
    if (!wanted || (!wanted.sandbox && !wanted.approval && !wanted.reviewer)) return;
    try {
      const { applied } = await host.control("setPermissions", { sessionId, ...wanted });
      if (Object.keys(applied ?? {}).length > 0) onLog(`rabi session ${sessionId}: ${JSON.stringify(applied)}`);
    } catch (error) {
      onLog(`could not apply sandbox/approval to rabi: ${error.message}`);
    }
  };

  /** rabi compacted: the context shrank, so the meter is read again. */
  const handleCompaction = (note) => {
    if (note?.phase === "end") reportUsage();
    onCompaction(note);
  };

  const onAskUser = async ({ questions }) => {
    if (!askUser) throw new Error("this client cannot ask the user");
    return askUser({ questions });
  };

  /**
   * `open(servers)` with the thread's MCP servers. rabi refuses a session when
   * one of them cannot start; that one is dropped (and said so) and the rest
   * tried again, so an unreachable server never costs the conversation.
   */
  const withMcpServers = async (open) => {
    let servers = [];
    try {
      servers = (await mcpServers?.()) ?? [];
    } catch (error) {
      onLog(`could not read the MCP servers: ${error.message}`);
    }
    for (;;) {
      try {
        return await open(servers);
      } catch (error) {
        const blamed = blamedServer(error, servers);
        if (!blamed) throw error;
        onLog(`MCP server ${blamed.name} is unavailable (${error.message}); continuing without it`);
        servers = servers.filter((server) => server !== blamed);
      }
    }
  };

  const finishSessionSetup = async (acp, offered) => {
    await selectModel(acp, offered);
    await registerClientTools();
    await applyPermissions();
    sessionReady = true;
  };

  /** Open `sessionId` on the current rabi process, or start a new session. */
  const ensureSession = async () => {
    if (prepare) await prepare();
    const acp = await host.agent();
    if (sessionId && sessionAgent === acp) {
      if (!sessionReady) await finishSessionSetup(acp);
      return acp;
    }
    if (sessionId) {
      // A stored conversation, or rabi restarted underneath us: sessions are
      // persisted, so resume.
      host.unregister(sessionId);
      let resumed;
      try {
        resumed = await withMcpServers((servers) => acp.request("session/resume", { sessionId, cwd: workspace, mcpServers: servers }));
      } catch (error) {
        // Still in the old home, whose move waits for an older release to
        // exit (rabi-legacy.mjs): a fresh session here would leave the
        // conversation behind for good.
        if (!process.env.RABI_HOME && legacySessionPresent(dirname(rabiHome()), sessionId)) {
          throw new Error(
            "This conversation is still open in an older UnieAI Code. Close the older UnieAI Code windows, then resume it again.",
          );
        }
        onLog(`rabi could not resume ${sessionId} (${error.message}); starting a new session`);
      }
      if (resumed) {
        host.register(sessionId, { onUpdate, onPermission, onToolCall, onSteerDelivered, onGoalChanged, onTurnBoundary, onSubagent, onChildActivity, onExecSession, onAskUser, onCompaction: handleCompaction, onScheduledPrompt: ({ text }) => onScheduledPrompt(text) });
        sessionAgent = acp;
        sessionReady = false;
        // A model selection failure does not mean the stored conversation
        // failed to resume. Retrying setup must keep the same session id.
        await finishSessionSetup(acp, resumed.configOptions);
        return acp;
      }
    }
    const created = await withMcpServers((servers) => newSessionWhenRoutesReady(acp, { cwd: workspace, mcpServers: servers }));
    sessionId = created.sessionId;
    sessionAgent = acp;
    host.register(sessionId, { onUpdate, onPermission, onToolCall, onSteerDelivered, onGoalChanged, onTurnBoundary, onSubagent, onChildActivity, onExecSession, onAskUser, onCompaction: handleCompaction, onScheduledPrompt: ({ text }) => onScheduledPrompt(text) });
    onState({ sessionId });
    sessionReady = false;
    await finishSessionSetup(acp, created.configOptions);
    return acp;
  };

  /** Stop serving the open session on rabi, keeping it persisted. */
  const closeSession = async () => {
    if (!sessionId || !sessionAgent) return;
    const acp = sessionAgent;
    host.unregister(sessionId);
    sessionAgent = null;
    await acp.request("session/close", { sessionId }).catch(() => {});
  };

  return {
    get messages() {
      return messages;
    },
    get sessionId() {
      return sessionId;
    },

    /**
     * Run one client turn. `onTurn({ turn, rewritten })` hears the rabi turn
     * number of the first rabi turn it opens (`rewritten`: what the model got
     * is not the text given, e.g. a `/loop` that starts a loop). A turn
     * answered here without the model opens none: the result's `reply` is
     * that answer, and `onTurn` is never called.
     */
    async send(text, { abortSignal, images = [], onTurn = null } = {}) {
      const acp = await ensureSession();
      let rewritten = false;
      // `/loop ...` is unieai-schedule's: it either answers here, without the
      // model, or names the prompt that starts the loop's first round.
      if (/^\/loop(\s|$)/.test(text.trim())) {
        const loop = await host.control("loopCommand", { sessionId, text: text.trim() });
        if (loop?.reply) {
          onText(loop.reply);
          messages.push({ role: "user", content: text }, { role: "assistant", content: loop.reply });
          return { stopReason: "end_turn", reply: loop.reply };
        }
        if (loop?.prompt && loop.prompt !== text) {
          text = loop.prompt;
          rewritten = true;
        }
      }
      const prompt = await promptContent(text, images, { imageInput: Boolean(acp.agentCapabilities?.promptCapabilities?.image) });
      messages.push({ role: "user", content: text });
      turnText = "";
      awaitingSendTurn = onTurn ? (turn) => onTurn({ turn, rewritten }) : null;
      turnActive = true;
      const cancel = () => acp.notify("session/cancel", { sessionId });
      abortSignal?.addEventListener("abort", cancel, { once: true });
      try {
        const result = await acp.request("session/prompt", { sessionId, prompt });
        if (result?.stopReason === "refusal") {
          throw new AcpError("the model refused this request");
        }
        await usageInFlight;
        await reportUsage();
        return result;
      } finally {
        turnActive = false;
        awaitingSendTurn = null;
        abortSignal?.removeEventListener("abort", cancel);
        if (turnText) messages.push({ role: "assistant", content: turnText });
        // rabi may already be running its next turn (a goal round) whose start
        // arrived while this one was still ours.
        if (rabiTurnOpen && !engineTurn) {
          engineTurn = true;
          const turn = lastRabiTurn;
          queueMicrotask(() => onEngineTurn({ phase: "start", turn }));
        }
      }
    },

    /** Stop the running turn, including one rabi started on its own. */
    async cancel() {
      for (const abort of clientCalls) abort.abort(new Error("interrupted: the turn was stopped before the client answered"));
      if (!sessionId || !sessionAgent) return;
      sessionAgent.notify("session/cancel", { sessionId });
    },

    /**
     * rabi's goal for this conversation (see unieai-control goal*). Read
     * without opening the session: unieai-control answers a closed one from
     * its log, and the client asks before it shows a resumed conversation.
     */
    async goal() {
      if (!sessionId) return null;
      return (await host.control("goalGet", { sessionId })).goal;
    },
    async setGoal({ objective = null, status = null } = {}) {
      await ensureSession();
      return (await host.control("goalSet", { sessionId, objective, status })).goal;
    },
    async clearGoal() {
      await ensureSession();
      return (await host.control("goalClear", { sessionId })).cleared;
    },

    /** The user message for a steer is emitted when rabi hands it to the model. */
    reportsSteerDelivery: true,

    /**
     * The client's /model and /permissions: the next step uses them. Model
     * and effort take effect on the open session now, or when it opens.
     */
    async configure({ model: nextModel = null, effort: nextEffort = null, permissions: nextPermissions = false } = {}) {
      const routed = nextModel && routeModel ? routeModel(nextModel) : null;
      if (routed) nextModel = routed.model;
      const modelChanged = Boolean(nextModel) && (nextModel !== model || (routed && routed.provider !== provider));
      const effortChanged = Boolean(nextEffort) && nextEffort !== effort;
      const previous = { model, provider, effort };
      if (modelChanged) model = nextModel;
      if (modelChanged && routed) provider = routed.provider;
      if (effortChanged) effort = nextEffort;
      if (!sessionId || !sessionAgent) return;
      try {
        if (modelChanged) await selectModel(sessionAgent);
        else if (effortChanged) await selectEffort(sessionAgent);
        if (nextPermissions) await applyPermissions();
      } catch (error) {
        // The current route may still be unavailable during hot reload.
        // Keep the previous settings so the next attempt really selects it.
        ({ model, provider, effort } = previous);
        sessionReady = false;
        throw error;
      }
    },

    /** Mid-turn input, delivered through rabi's own steering queue. */
    async steer(text, { clientId = null, images = [] } = {}) {
      // Any open rabi turn takes a steered message, including one rabi runs on
      // its own (a goal round, a subagent waking it). Refusing those left the
      // message pending in the client with nothing to deliver it.
      if (!sessionId || !(turnActive || rabiTurnOpen)) return false;
      // A steered message carries its images too, the way a prompt does.
      const content = await promptContent(text, images, {
        imageInput: Boolean(sessionAgent?.agentCapabilities?.promptCapabilities?.image),
      });
      const { delivered } = await host.control("steer", { sessionId, text, content, clientId });
      if (delivered) messages.push({ role: "user", content: text });
      return Boolean(delivered);
    },

    async compact() {
      await ensureSession();
      const { compacted } = await host.control("compact", { sessionId });
      // The context just shrank: the meter shows it now, not after the next call.
      if (compacted) await reportUsage();
      return Boolean(compacted);
    },

    /**
     * What is using the context window (the TUI's /context), from the
     * unieai-context-usage plugin; `childSessionId` measures a subagent.
     */
    async context(childSessionId = null) {
      if (childSessionId) return host.control("context", { sessionId: childSessionId });
      await ensureSession();
      return host.control("context", { sessionId });
    },

    /**
     * History, fork and revert count every rabi turn, each carrying its rabi
     * turn number as `anchor`; the client turns say which rabi turn they
     * began with (send's `onTurn`, onEngineTurn's `turn`), so the server
     * can line its turns up with them (see app-server/unieai-turn-anchors.mjs).
     */
    turnAnchors: true,

    /** Every rabi turn of the conversation, as protocol items, from rabi's log. */
    async history() {
      if (!sessionId) return [];
      const { turns } = await host.control("history", { sessionId, everyTurn: true });
      return turns.map((turn) => ({ ...historyTurn(turn), anchor: turn.rabiTurn ?? null, opener: turn.opener ?? null }));
    },

    /**
     * The same turns, with only those in `[from, to)` carrying their items
     * (`to: null` runs to the end): every turn's outline (`itemCount`,
     * `summary`, status, anchor) and the `version` of the log they were read
     * from, which changes whenever it grows.
     */
    async historyRange({ from = 0, to = null } = {}) {
      if (!sessionId) return { version: "empty", turns: [] };
      const { version = null, turns } = await host.control("history", { sessionId, everyTurn: true, from, to });
      return { version, turns: turns.map(historyRangeTurn) };
    },

    /** A subagent's token usage, in the shape `onUsage` reports the session's own. */
    async subagentUsage(childSessionId) {
      return withOccupancy(await host.control("usage", { sessionId: childSessionId }), null);
    },

    /** Stop a subagent's current work (the user's stop in the task list). */
    async interruptSubagent(childSessionId) {
      return host.control("subagentInterrupt", { sessionId: childSessionId });
    },

    /**
     * Exec sessions left running by this session, or by `ownerSessionId`
     * (one of its subagents), and by their subagents.
     */
    async execSessions({ ownerSessionId = null } = {}) {
      const owner = ownerSessionId ?? sessionId;
      if (!owner) return [];
      const { sessions } = await host.control("execSessions", { sessionId: owner });
      return sessions ?? [];
    },

    /** One exec session's last output, leaving what the model has not read. */
    async execOutput(id, { maxBytes = 16_000 } = {}) {
      return host.control("execOutput", { id, maxBytes });
    },

    /** Stop one exec session. */
    async execKill(id) {
      return host.control("execKill", { id });
    },

    /** One of this session's subagents' turns, the same way. */
    async subagentHistory(childSessionId) {
      const { turns } = await host.control("history", { sessionId: childSessionId });
      return turns.map(historyTurn);
    },

    /** A new conversation holding the first `keepTurns` rabi turns (all when null). */
    async fork({ keepTurns = null } = {}) {
      if (!sessionId) return { state: null, keptTurns: 0 };
      const { sessionId: child, keptTurns } = await host.control("fork", { sessionId, keepTurns, everyTurn: true });
      return { state: { sessionId: child }, keptTurns };
    },

    /**
     * The files reverting to the first `keepTurns` turns could put back:
     * `{available, files: [{path, change}]}` (unieai-rewind's checkpoints).
     */
    async revertPreview({ keepTurns }) {
      if (!sessionId) return { available: false, files: [] };
      return host.control("rewindPreview", { sessionId, keepTurns, everyTurn: true });
    },

    /**
     * Drop every turn after the first `keepTurns`, continuing on a trimmed
     * copy. With `restoreFiles`, the files those turns changed are put back
     * first; a file that could not be is reported and nothing is dropped.
     */
    async revert({ keepTurns, restoreFiles = false }) {
      if (!sessionId) return { restored: null };
      if (turnActive) throw new Error("cannot revert while a turn is running");
      let restored = null;
      if (restoreFiles) {
        restored = await host.control("rewindRestore", { sessionId, keepTurns, everyTurn: true });
        if (restored.failed?.length) {
          const list = restored.failed.map((file) => `${file.path} (${file.error})`).join(", ");
          throw Object.assign(new Error(`could not restore ${list}; the conversation was not rewound`), { code: "REWIND_FILES_FAILED" });
        }
      }
      await closeSession();
      const { sessionId: child } = await host.control("fork", { sessionId, keepTurns, everyTurn: true });
      sessionId = child;
      onState({ sessionId });
      messages.length = 0;
      return { restored };
    },

    async close() {
      await closeSession();
    },
  };
}
