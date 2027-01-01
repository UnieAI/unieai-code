// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * server.mjs — the app-server protocol, served by our engine.
 *
 * The CLI's TUI is already a protocol client: on startup it probes
 * `$CODEX_HOME/app-server-control/app-server-control.sock` and, if something is
 * listening, talks JSON-RPC to it instead of using the embedded Rust engine
 * (see codex-rs/tui/src/lib.rs `maybe_probe_default_daemon_socket`). So putting
 * our engine behind that socket needs no change to the Rust side at all.
 *
 * Scope, deliberately: this owns the ENGINE methods — thread lifecycle and
 * turns — because those are what we are replacing. Everything else the TUI asks
 * for (fs/*, account/*, config/*, plugin/*, ~80 methods) is platform surface we
 * have no reason to reimplement; those go to `fallback`, which a caller wires to
 * the Rust app-server. Reimplementing them would fork the platform and leave us
 * chasing upstream forever.
 */
import { join } from "node:path";
import { createCloudClient } from "../unieai-cloud/unieai-cloud-client.mjs";
import { CloudMoveError } from "../unieai-cloud/unieai-cloud-project.mjs";
import { serveJsonOverUnixSocket } from "./ws.mjs";
import { createDispatcher, RpcError, RPC } from "./rpc.mjs";
import { randomUUID } from "node:crypto";
import { createItemBridge, startedItem, userMessageItem, agentMessageItem, reasoningItem, newItemId } from "./items.mjs";
import { createSubagentThreads } from "./unieai-subagent-threads.mjs";
import { backgroundTerminal, createExecSessions } from "./unieai-exec-sessions.mjs";
import { NOTES_KEPT, runUserShellCommand, shellNote, withShellNotes } from "./unieai-shell-command.mjs";
import { rabiAnswers, protocolQuestions, questionDetails } from "./unieai-ask-user.mjs";
import { alignTurns, anchoredTurnMeta, entryOutline, entryTurn, keepTurnsBefore, localTurnMeta } from "./unieai-turn-anchors.mjs";
import { itemIdAt, pageItems, pageTurns, summaryItems } from "./unieai-history-pages.mjs";
import { createThreadClients } from "./unieai-thread-clients.mjs";
import { recordLiveItem, liveItems } from "./unieai-live-turn.mjs";
import { createRemoteBridge } from "./unieai-remote-bridge.mjs";
import { describeTurnError } from "../unieai-billing.mjs";
import { threadMcpOverrides } from "../unieai-rabi/unieai-mcp-servers.mjs";

/** Thread clients whose item notifications also build the running turn (unieai-live-turn.mjs). */
function withLiveTurn(connection, getThread) {
  const emit = connection.emit.bind(connection);
  connection.emit = (method, params) => {
    if (method.startsWith("item/")) recordLiveItem(getThread()?.activeTurn, method, params);
    return emit(method, params);
  };
  return connection;
}

/** Methods this server answers itself. Everything else is forwarded. */
export const ENGINE_METHODS = [
  "initialize",
  "initialized",
  "thread/start",
  "thread/read",
  "turn/start",
  "turn/interrupt",
  // Thread-SCOPED, so they must be answered here even when unimplemented. The
  // Rust child keeps threads in its own in-process map; forwarding one of these
  // asks a different process about a thread it has never heard of, and the
  // answer is either an error or — worse — about some other thread entirely.
  "turn/steer",
  "thread/compact/start",
  "thread/items/list",
  "thread/turns/list",
  "thread/resume",
  "thread/fork",
  "thread/revert",
  "thread/revert/preview",
  "thread/goal/get",
  "thread/goal/set",
  "thread/goal/clear",
  "thread/settings/update",
  "thread/shellCommand",
  "thread/backgroundTerminals/list",
  "thread/backgroundTerminals/clean",
  "thread/backgroundTerminals/terminate",
  "review/start",
  "thread/sample",
  // UnieAI's own: what is using a thread's context window (TUI /context).
  "unieai/context/read",
  // UnieAI's own: a background exec session's last output (TUI /tasks).
  "unieai/exec/output",
];

/**
 * Platform methods that take an optional thread id: forwarded without it,
 * since the Rust side has never heard of our threads and answers "thread not
 * found". Without one it answers for the whole configuration.
 */
export const FORWARD_WITHOUT_THREAD = new Set(["experimentalFeature/list", "mcpServerStatus/list", "app/list"]);

const PROFILE_SANDBOX = { ":read-only": "read-only", ":workspace": "workspace-write", ":danger-full-access": "danger-full-access" };
const SANDBOX_NAMES = {
  "read-only": "read-only",
  readOnly: "read-only",
  "workspace-write": "workspace-write",
  workspaceWrite: "workspace-write",
  "danger-full-access": "danger-full-access",
  dangerFullAccess: "danger-full-access",
};

/**
 * The client's `-s` and `-a` from thread/start or thread/resume params, in
 * the engine's terms: `sandbox` is read-only | workspace-write |
 * danger-full-access, `approval` is "never" or "ask" (every codex policy
 * other than never still asks), and `reviewer` is who answers the asks:
 * "auto" for codex's "Approve for me" (approvalsReviewer auto_review; the
 * unieai-auto-approval plugin), else "user". Null where the client said
 * nothing, so the engine's default stands. A custom permission profile is
 * not mapped.
 */
export function requestedPermissions(params) {
  // thread/start and /resume say `sandbox`; turn/start and
  // thread/settings/update send the whole `sandboxPolicy`.
  const sandbox = PROFILE_SANDBOX[params?.permissions] ?? SANDBOX_NAMES[params?.sandbox] ?? SANDBOX_NAMES[params?.sandboxPolicy?.type] ?? null;
  const policy = params?.approvalPolicy;
  const approval = typeof policy !== "string" ? null : policy === "never" ? "never" : "ask";
  const reviewer = REVIEWERS[params?.approvalsReviewer] ?? null;
  return { sandbox, approval, reviewer };
}

const REVIEWERS = { auto_review: "auto", guardian_subagent: "auto", user: "user" };

/** The execution environment every uac thread reports (see threadShape). */
export const UAC_ENVIRONMENT_ID = "uac";

/** The reasoning effort a thread/start or /resume asks for: its own field, or the config override. */
export function requestedEffort(params) {
  const effort = params?.effort ?? params?.config?.model_reasoning_effort;
  return typeof effort === "string" && effort ? effort : null;
}

/**
 * The protocol's approvalPolicy for a thread: "never" when it never asks;
 * when it asks, the client's own asking policy (untrusted, on-request, ...)
 * if it named one that asks, else "on-request".
 */
export function approvalShape(thread, params) {
  const asked = typeof params?.approvalPolicy === "string" ? params.approvalPolicy : null;
  const approval = thread?.permissions?.approval ?? null;
  if (approval === "never") return "never";
  if (approval === "ask") return asked && asked !== "never" ? asked : "on-request";
  return asked || "on-request";
}

/** The protocol's approvalsReviewer for a thread's permissions. */
const reviewerShape = (permissions) => (permissions?.reviewer === "auto" ? "auto_review" : "user");

const PROTOCOL_SANDBOX = { "read-only": "readOnly", "workspace-write": "workspaceWrite", "danger-full-access": "dangerFullAccess" };

/**
 * How long an interrupted turn is given to end itself before the server ends
 * it. Long enough for a cancelled rabi turn to unwind and deliver its trailing
 * items, short enough that a user who interrupted is not left unable to type.
 */
const INTERRUPT_GRACE_MS = 3_000;

const GOAL_STATUS = { active: "active", paused: "paused", blocked: "blocked", complete: "complete" };
const GOAL_STATUS_TO_ENGINE = { active: "active", paused: "paused", complete: "complete" };

/**
 * An engine goal ({ objective, phase, ... }) as the protocol's ThreadGoal.
 * rabi budgets goals in rounds, not tokens, so there is no token budget;
 * timestamps are when this server first and last saw the goal.
 */
function threadGoal(thread, goal) {
  if (!goal) {
    thread.goalSeen = null;
    return null;
  }
  const now = Math.floor(Date.now() / 1000);
  const seen = thread.goalSeen?.id === goal.id ? thread.goalSeen : { id: goal.id, createdAt: now };
  thread.goalSeen = { ...seen, updatedAt: now };
  return {
    threadId: thread.id,
    objective: goal.objective,
    status: GOAL_STATUS[goal.phase] ?? "active",
    tokenBudget: null,
    tokensUsed: 0,
    timeUsedSeconds: now - seen.createdAt,
    createdAt: seen.createdAt,
    updatedAt: now,
  };
}

/** Emit a user message item into the thread's running turn. */
function emitUserMessage(thread, text, clientId = null) {
  const itemId = randomUUID();
  const emitItem = thread.pendingAnswer?.emitItem;
  emitItem?.("item/started", { item: userMessageItem(itemId, text, clientId), startedAtMs: Date.now() });
  emitItem?.("item/completed", { item: userMessageItem(itemId, text, clientId), completedAtMs: Date.now() });
}

/**
 * The user agent string. The daemon probe parses a version out of this
 * (`originator/version …`), and refuses the socket if it cannot — so the shape
 * matters more than the contents.
 */
export const userAgent = (version) => `unieai-agent-runtime/${version} (node ${process.versions.node})`;

/**
 * Build the protocol handlers over an engine factory.
 *
 * `createEngineFor({ cwd, model, resumeState, onState, ... })` returns
 * something with agent-runtime's engine shape; injected so the protocol can
 * be tested without a gateway. Beyond `send`, an engine may offer:
 *
 *   steer(text) -> bool | Promise<bool>     mid-turn input
 *   compact() -> Promise<bool>               manual compaction
 *   history() -> Promise<HistoryTurn[]>      completed + open user turns, in order
 *   fork({ keepTurns }) -> Promise<{ state, keptTurns }>   a new conversation
 *   revert({ keepTurns }) -> Promise<void>   drop later turns in place
 *   close() -> Promise<void>
 *
 * A HistoryTurn is `{ items: ThreadItem[], status, startedAt, completedAt }`;
 * item ids are assigned here. `onState(state)` reports what the engine needs
 * to reopen the conversation later (`resumeState`).
 *
 * With a `threadStore`, threads outlive the process: they are listed,
 * resumed, forked, reverted, renamed, archived and deleted here instead of
 * being forwarded to a Rust app-server that has never seen them.
 */
export function createHandlers({
  createEngineFor,
  codexHome,
  version = "0.0.0",
  defaultModel = null,
  defaultProvider = "unieai",
  // What the engine's shell actually runs under. Reported to the client as-is:
  // the first cut hardcoded "readOnly" while the engine executed with
  // workspace-write, so the header promised a restriction nothing enforced.
  sandboxMode = "workspace-write",
  now = () => new Date().toISOString(),
  // Called with what made a turn fail, so the reason is in the server's log
  // and not only in the one line the client shows.
  onTurnError = () => {},
  threadStore = null,
  // The engine variant a new thread runs in (uac: the rabi mode), read when
  // the thread starts; a forked thread keeps its source's.
  threadMode = () => null,
  interruptGraceMs = INTERRUPT_GRACE_MS,
  // A requested model as this account can actually run it. A config written
  // for another account names models this one does not have, and the client
  // would otherwise show a model no turn runs on.
  resolveModel = (model) => model,
  // `(fullAccess) => message | null`: what the user still has to set up before
  // commands can run here (a missing sandbox). Refused rather than worked around.
  sandboxProblem = () => null,
}) {
  const requireSandbox = (params, thread = null) => {
    const sandbox = requestedPermissions(params).sandbox ?? thread?.permissions?.sandbox ?? SANDBOX_NAMES[sandboxMode];
    const problem = sandboxProblem(sandbox === "danger-full-access");
    // On its own lines: clients put their own words before and after it.
    if (problem) throw new RpcError(RPC.INVALID_REQUEST, `\n\n${problem}\n`);
  };
  // Thread state lives here, not in the Rust process: its ThreadStateManager
  // keeps threads in an in-process HashMap, so a thread created there is not
  // reachable from here. One owner is the only coherent choice.
  const threads = new Map();
  // Set by `initialize`; read where a decision depends on the client.
  let clientCapabilities = null;
  const epochNow = () => Math.floor(Date.now() / 1000);

  // Mirrors what the Rust app-server actually returns (captured from a live
  // `thread/start`), not what the generated TypeScript suggests is optional —
  // the TUI reads more of this than the types imply, and a missing field shows
  // up as a blank pane rather than an error.
  // The protocol answers turn/start with a whole Turn, not just its id — a bare
  // id parses as a malformed response and the client drops the connection.
  // Captured from a live turn/start: `itemsView` and `status` are bare strings,
  // not the tagged unions the generated TypeScript reads like, and three timing
  // fields are always present. Getting this wrong makes the client reject the
  // response and drop the connection with no diagnosis on either side.
  const turnShape = (turn, items = null) => ({
    id: turn.id,
    items: items ?? [],
    itemsView: items ? "full" : "notLoaded",
    status: turn.status,
    error: turn.error ?? null,
    startedAt: turn.startedAt ?? null,
    completedAt: turn.completedAt ?? null,
    durationMs: turn.durationMs ?? null,
  });

  /**
   * The protocol's ThreadStatus, which has no "running".
   *
   * The variants are `notLoaded` / `idle` / `systemError` / `active`, and
   * `active` carries `activeFlags`. We sent `{type:"running"}` — not a member of
   * the union, so the client dropped every status change we ever sent and the
   * header simply never updated.
   */
  const threadStatus = (t) =>
    t.activeTurn ? { type: "active", activeFlags: [] } : t.engine ? { type: "idle" } : { type: "notLoaded" };

  const threadShape = (t, turns = []) => ({
    id: t.id,
    extra: null,
    sessionId: t.id,
    forkedFromId: t.forkedFromId ?? null,
    parentThreadId: t.parentThreadId ?? null,
    // Required since the upstream Thread gained project assignment.
    projectId: null,
    preview: t.preview ?? "",
    ephemeral: Boolean(t.ephemeral),
    // Paged like codex's own threads: the client asks for the last turns and
    // items (`thread/turns/list`, `thread/items/list`), not the whole history.
    // Full reads (`thread/read(includeTurns)`, a resume without
    // `excludeTurns`) still answer with every turn.
    historyMode: "paginated",
    modelProvider: t.modelProvider,
    // The client's agent list shows which model each agent runs on.
    model: t.model ?? null,
    createdAt: t.createdAtEpoch,
    updatedAt: t.updatedAtEpoch,
    recencyAt: t.updatedAtEpoch,
    status: t.statusOverride ?? threadStatus(t),
    path: null,
    cwd: t.cwd,
    cliVersion: version,
    // A subagent's thread says whose it is (see unieai-subagent-threads.mjs).
    source: t.source ?? "vscode",
    threadSource: null,
    agentNickname: t.agentNickname ?? null,
    agentRole: t.agentRole ?? null,
    gitInfo: null,
    name: t.name ?? null,
    turns,
    // Not optional on the Rust side (no serde default), so a Thread without it
    // fails to deserialize and the client shows an empty pane.
    canAcceptDirectInput: t.canAcceptDirectInput ?? true,
    // Where the thread's commands run. Not codex's "local" executor: rabi
    // confines commands itself (rabi-sandbox), so the codex Windows sandbox
    // the TUI sets up for "local" does not apply here. Without an
    // environment the TUI on Windows treated the host as unknown and
    // refused every switch to Default ("Windows sandbox setup requires
    // local connections and executors"), so a thread put on Full Access
    // could not leave it. A server-owned environment lets the choice
    // through to thread/settings/update, as on Linux and macOS.
    environments: [{ environmentId: UAC_ENVIRONMENT_ID, cwd: t.cwd, runtimeWorkspaceRoots: [t.cwd] }],
  });

  /**
   * How a notification reaches a thread's client, for notifications sent
   * outside a turn's own item stream. One helper, so routing them to several
   * subscribers changes in one place.
   */
  const threadEmitter = (thread) => thread?.connection?.emit ?? null;

  // rabi subagents, each shown as a thread of its own.
  const subagents = createSubagentThreads({ turnShape, threadShape });
  // Commands the model left running, as the client's background terminals.
  const execSessions = createExecSessions({ subagent: (threadId) => subagents.get(threadId), emitterOf: threadEmitter });
  /** A thread the task list may address: a subagent's, or a thread of ours. */
  const taskThread = (threadId) => subagents.get(threadId) ?? getThread(threadId);
  /** A subagent's thread fields, or null when `threadId` is not a subagent. */
  const subagentThread = (threadId) => {
    const child = subagents.get(threadId);
    return child ? subagents.threadFields(child) : null;
  };

  /** What the thread runs under, as the protocol's SandboxPolicy. */
  const sandboxShape = (t) =>
    t.readOnly || (t.permissions?.sandbox ?? (sandboxMode === "readOnly" ? "read-only" : null)) === "read-only"
      ? { type: "readOnly", networkAccess: false }
      : t.permissions?.sandbox === "danger-full-access" || sandboxMode === "dangerFullAccess"
        ? { type: PROTOCOL_SANDBOX["danger-full-access"] }
        : { type: "workspaceWrite", networkAccess: true };

  /** The named profile in force: the client's own when it asked for one, else
   * the built-in the thread's sandbox names. */
  const permissionProfileShape = (t) => {
    const sandbox = t.permissions?.sandbox ?? (t.readOnly || sandboxMode === "readOnly" ? "read-only" : sandboxMode === "dangerFullAccess" ? "danger-full-access" : "workspace-write");
    return { id: t.permissionProfile ?? (sandbox === "read-only" ? ":read-only" : sandbox === "danger-full-access" ? ":danger-full-access" : ":workspace-write"), extends: null };
  };

  /**
   * The thread as the protocol's ThreadSettings, for `thread/settings/updated`.
   *
   * The TUI holds a pending permission change until a notification confirms
   * the profile it asked for is the one in force, and blocks switching task,
   * forking and `/cd` while it waits ("Wait for permissions to update before
   * ..."). We answered `thread/settings/update` and sent nothing, so the wait
   * never ended: one `/permissions` left the rest of the session fenced off
   * until it was restarted.
   */
  const threadSettings = (t) => ({
    disabledPluginIds: [],
    cwd: t.cwd,
    approvalPolicy: t.permissions?.approval === "never" ? "never" : "on-request",
    approvalsReviewer: reviewerShape(t.permissions),
    sandboxPolicy: sandboxShape(t),
    activePermissionProfile: permissionProfileShape(t),
    model: t.model || defaultModel || "",
    modelProvider: t.modelProvider || defaultProvider || "",
    serviceTier: null,
    effort: t.effort ?? null,
    summary: null,
    // rabi has no plan/default split of its own; a thread is always the one
    // the client started, and its model is the thread's.
    collaborationMode: { mode: "default", settings: { model: t.model || defaultModel || "" } },
    multiAgentMode: "explicitRequestOnly",
    personality: null,
  });

  /** The session-settings half of thread/start, /resume and /fork responses. */
  const sessionResponse = (t, params, turns = []) => ({
    thread: threadShape(t, turns),
    // A string on the wire even when nobody chose a model.
    model: t.model || defaultModel || "",
    modelProvider: t.modelProvider,
    serviceTier: null,
    cwd: t.cwd,
    runtimeWorkspaceRoots: [t.cwd],
    instructionSources: [],
    // What the thread runs under, not what this client asked for: a session
    // set to "never" with /permissions and resumed from another window used
    // to read "on-request" there while it went on never asking.
    approvalPolicy: approvalShape(t, params),
    approvalsReviewer: t.permissions ? reviewerShape(t.permissions) : params?.approvalsReviewer || "user",
    // What the thread runs under: its own -s when it has one.
    sandbox: sandboxShape(t),
    activePermissionProfile: permissionProfileShape(t),
    // The effort the thread's turns run at (its last /model or turn/start
    // choice). Null when none was chosen: rabi's default, and "none" would
    // read as thinking turned off.
    reasoningEffort: t.effort ?? null,
    multiAgentMode: "explicitRequestOnly",
  });

  const newThread = ({ cwd, model, modelProvider, ephemeral = false, ...rest }) => {
    const epoch = epochNow();
    const id = rest.id ?? randomUUID();
    return {
      id,
      cwd,
      model: model || defaultModel,
      modelProvider: modelProvider || defaultProvider,
      preview: "",
      name: null,
      archived: false,
      ephemeral,
      engine: null,
      engineState: null,
      activeTurn: null,
      turnIds: [],
      // What each client turn began with in the engine (unieai-turn-anchors.mjs).
      turnMeta: {},
      createdAtEpoch: epoch,
      updatedAtEpoch: epoch,
      ...rest,
      // Who the thread talks to: its driver and subscribers, never stored
      // (unieai-thread-clients.mjs). Emitting and asking through it reaches
      // every client watching the thread.
      connection: withLiveTurn(createThreadClients({ threadId: id }), () => threads.get(id)),
    };
  };

  const persist = (t) => {
    if (threadStore && !t.ephemeral) threadStore.save(t);
  };

  /**
   * Open a turn on the client: status, turn/started, the user's message (for
   * a prompted turn), and the text segmenting every item of the turn goes
   * through. Returns `finish({ error, status })`, which closes it. Used for
   * the client's own turns and for turns the engine starts itself.
   */
  const beginTurn = (thread, { userText = null, clientId = null } = {}) => {
    // Every client watching the thread sees the turn, not only the one that
    // started it.
    const ctx = thread.connection;
    const turnId = randomUUID();
    const startedAt = epochNow();
    thread.activeTurn = { id: turnId, abort: new AbortController(), status: "inProgress", error: null, startedAt, completedAt: null, durationMs: null, finish: null };
    thread.turnIds.push(turnId);
    thread.updatedAtEpoch = startedAt;
    persist(thread);

    // The lifecycle the client actually watches, in the order the Rust server
    // sends it: status, turn/started, the echoed user message, then items.
    ctx?.emit?.("thread/status/changed", { threadId: thread.id, status: { type: "active", activeFlags: [] } });
    ctx?.emit?.("turn/started", { threadId: thread.id, turnId, turn: turnShape(thread.activeTurn) });

    // Every item notification carries the thread and turn it belongs to; the
    // client files them by those and ignores anything it cannot place.
    const emitItem = (method, params) => ctx?.emit?.(method, { threadId: thread.id, turnId, ...params });
    if (userText !== null) {
      const userItemId = newItemId();
      // The client id says where the text came from: the user typing, or a
      // peer session's message delivered as a turn.
      emitItem("item/started", { item: userMessageItem(userItemId, userText, clientId), startedAtMs: Date.now() });
      emitItem("item/completed", { item: userMessageItem(userItemId, userText, clientId), completedAtMs: Date.now() });
    }

    // The model's text comes in segments between tool calls. Each segment
    // is its own agentMessage (and reasoning) item, closed when a tool card
    // opens, so the transcript interleaves them as codex does; one item for
    // the whole turn put every remark after every command.
    // Streamed text has to name the item it belongs to; without `itemId` the
    // client cannot attach the delta to a card and drops it, which looks
    // exactly like the engine producing nothing at all.
    let answerSegment = null; // { id, text }
    let reasoningSegment = null; // { id, text }
    const emitAnswerDelta = (delta) => {
      if (!answerSegment) {
        answerSegment = { id: newItemId(), text: "" };
        emitItem("item/started", { item: agentMessageItem(answerSegment.id, ""), startedAtMs: Date.now() });
      }
      answerSegment.text += delta;
      emitItem("item/agentMessage/delta", { itemId: answerSegment.id, delta });
    };
    const emitReasoningDelta = (delta) => {
      if (!reasoningSegment) {
        reasoningSegment = { id: newItemId(), text: "" };
        emitItem("item/started", { item: reasoningItem(reasoningSegment.id), startedAtMs: Date.now() });
      }
      reasoningSegment.text += delta;
      // The summary channel, not the raw one: the client's "Thinking" block is
      // fed by summaryTextDelta and needs the item's id to attach to.
      emitItem("item/reasoning/summaryTextDelta", { itemId: reasoningSegment.id, delta, summaryIndex: 0 });
    };
    const closeText = () => {
      if (reasoningSegment) {
        emitItem("item/completed", { item: reasoningItem(reasoningSegment.id, reasoningSegment.text), completedAtMs: Date.now() });
        reasoningSegment = null;
      }
      if (answerSegment) {
        if (answerSegment.text) emitItem("item/completed", { item: agentMessageItem(answerSegment.id, answerSegment.text), completedAtMs: Date.now() });
        answerSegment = null;
      }
    };
    // Any other card, including a steered user message, ends the segment.
    const TEXT_ITEMS = new Set(["agentMessage", "reasoning"]);
    // Cards started and not yet completed, and rows waiting for them to
    // close: a row placed while a card runs pushes the unfinished card into
    // the transcript, where it stays as "Running …" above its result.
    const openCards = new Set();
    let afterCards = [];
    const runAfterCards = () => {
      const waiting = afterCards;
      afterCards = [];
      for (const run of waiting) run();
    };
    thread.pendingAnswer = {
      emitItem: (method, itemParams) => {
        const item = itemParams?.item;
        // A tool card opening ends the text segment before it.
        if (method === "item/started" && !TEXT_ITEMS.has(item?.type)) {
          closeText();
          if (item?.id) openCards.add(item.id);
        }
        const sent = emitItem(method, itemParams);
        if (method === "item/completed" && openCards.delete(item?.id) && openCards.size === 0) runAfterCards();
        return sent;
      },
      // What the model said so far is a finished message: anything that is
      // not a card (the plan, a question) still ends the text before it.
      closeText,
      /** Run `place` now, or once the cards open in this turn have completed. */
      whenNoOpenCards: (place) => {
        if (openCards.size === 0) place();
        else afterCards.push(place);
      },
      emitAnswerDelta,
      emitReasoningDelta,
    };

    let finished = false;
    const finish = ({ error = null, status = null } = {}) => {
      if (finished) return;
      finished = true;
      // What was said before a failure stays on screen.
      closeText();
      openCards.clear();
      runAfterCards();
      const current = thread.activeTurn;
      if (error) {
        const raw = String(error?.message || error);
        // A gateway billing refusal reads as what to do about it, like on the
        // codex engine, and the client treats it as a usage limit.
        const { message, codexErrorInfo } = describeTurnError(raw);
        const turnError = codexErrorInfo ? { message, codexErrorInfo } : { message };
        if (current) {
          current.status = "failed";
          current.error = turnError;
        }
        // The client files an error by thread and turn and needs to know
        // whether to expect a retry; without those it cannot place the error
        // at all, so an engine failure was invisible.
        onTurnError(raw, { threadId: thread.id, turnId });
        ctx?.emit?.("error", { error: turnError, willRetry: false, threadId: thread.id, turnId });
      }
      thread.activeTurn = null;
      thread.pendingAnswer = null;
      thread.updatedAtEpoch = epochNow();
      persist(thread);
      const completedAt = epochNow();
      ctx?.emit?.("turn/completed", {
        threadId: thread.id,
        turn: turnShape({
          id: turnId,
          status: current?.status === "failed" ? "failed" : status ?? "completed",
          error: current?.error ?? null,
          startedAt: current?.startedAt ?? null,
          completedAt,
          durationMs: current?.startedAt ? (completedAt - current.startedAt) * 1000 : null,
        }),
      });
      ctx?.emit?.("thread/status/changed", { threadId: thread.id, status: { type: "idle" } });
      // rabi began its next turn while this one was still open (a goal round).
      if (thread.engineTurnWaiting) {
        const { anchor } = thread.engineTurnWaiting;
        thread.engineTurnWaiting = null;
        startEngineTurn(thread, anchor);
        return;
      }
      // Messages the running turn could not take go in a turn of their own,
      // rather than waiting in the client for a delivery that never comes.
      if (thread.queuedInput?.length) setImmediate(() => sendQueuedInput(thread));
    };
    // So an interrupt can end the turn even when the engine will not: see
    // turn/interrupt.
    thread.activeTurn.finish = finish;
    return { turnId, finish };
  };

  /**
   * Start a turn with the messages a running turn refused (see turn/steer).
   * Their client ids are kept, so each one stops being pending in the client.
   */
  const sendQueuedInput = async (thread) => {
    if (thread.activeTurn || thread.startingTurn) return;
    const queued = thread.queuedInput ?? [];
    if (!queued.length) return;
    thread.queuedInput = [];
    const text = queued.map((entry) => entry.text).join("\n\n");
    const images = queued.flatMap((entry) => entry.images ?? []);
    const turn = beginTurn(thread);
    for (const entry of queued) emitUserMessage(thread, entry.text, entry.clientId);
    try {
      const modelChanged = await applySettings(thread, {}, { checkModel: true });
      ensureEngine(thread, null);
      if (modelChanged) {
        thread.connection.emit("thread/settings/updated", {
          threadId: thread.id,
          threadSettings: threadSettings(thread),
        });
      }
      runSend(thread, turn, { text, shown: text, images });
    } catch (error) {
      turn.finish({ error });
    }
  };

  /**
   * Hand a client turn's text to the engine, noting which engine turn it
   * became (or that the engine answered it itself) for unieai-turn-anchors.
   * `shown` is the user message the client displays for it.
   */
  const runSend = (thread, turn, { text, shown, images = [], outputSchema = null }) => {
    const anchors = thread.engine?.turnAnchors === true;
    let anchored = false;
    const onTurn = anchors
      ? ({ turn: rabiTurn, rewritten }) => {
          if (typeof rabiTurn !== "number") return;
          anchored = true;
          setTurnMeta(thread, turn.turnId, anchoredTurnMeta(rabiTurn, { prompt: rewritten || text !== shown ? shown : null }));
        }
      : null;
    const settle = (result) => {
      if (anchors && !anchored) setTurnMeta(thread, turn.turnId, localTurnMeta({ prompt: shown, reply: result?.reply ?? null }));
    };
    thread.engine
      ?.send(text, { abortSignal: thread.activeTurn.abort.signal, outputSchema, images, ...(onTurn ? { onTurn } : {}) })
      .then((result) => {
        settle(result);
        // Stopped by the user, as the history will say of it too.
        turn.finish(result?.stopReason === "cancelled" ? { status: "interrupted" } : {});
      })
      .catch((error) => {
        settle(null);
        turn.finish({ error });
      });
  };

  const setTurnMeta = (thread, turnId, meta) => {
    if (!thread.turnIds.includes(turnId)) return;
    thread.turnMeta = { ...(thread.turnMeta ?? {}), [turnId]: meta };
    persist(thread);
  };

  /** Show a turn the engine started on its own (see onEngineTurn). */
  const startEngineTurn = (thread, anchor = null) => {
    if (thread.activeTurn) {
      thread.engineTurnWaiting = { anchor };
      return;
    }
    const turn = beginTurn(thread);
    thread.engineTurn = turn;
    if (typeof anchor === "number") setTurnMeta(thread, turn.turnId, anchoredTurnMeta(anchor));
    // A scheduled turn's prompt can arrive before the turn is shown.
    if (thread.scheduledPrompt) {
      emitUserMessage(thread, thread.scheduledPrompt);
      thread.scheduledPrompt = null;
    }
    // Esc in the client interrupts it like any turn.
    thread.activeTurn.abort.signal.addEventListener("abort", () => thread.engine?.cancel?.(), { once: true });
  };

  const endEngineTurn = (thread, reason) => {
    thread.engineTurnWaiting = null;
    const turn = thread.engineTurn;
    thread.engineTurn = null;
    if (!turn) return;
    if (reason === "error") turn.finish({ error: new Error("the engine's turn failed") });
    else turn.finish({ status: reason === "aborted" || reason === "interrupted" ? "interrupted" : "completed" });
  };

  /** A live thread, loading a stored one on first use. */
  const getThread = (threadId) => {
    const live = threads.get(threadId);
    if (live) return live;
    if (subagents.get(threadId)) {
      throw new RpcError(RPC.INVALID_REQUEST, "this is a subagent's thread: the agent that started it gives it its input");
    }
    const stored = threadStore?.get(threadId);
    if (!stored) throw new RpcError(RPC.INVALID_PARAMS, `unknown thread: ${threadId}`);
    const thread = { ...newThread(stored), ...stored, engine: null, activeTurn: null };
    threads.set(thread.id, thread);
    return thread;
  };

  // The engine is built once per thread but items belong to a turn, so it
  // emits through a stable indirection that picks up the current turn.
  const ensureEngine = (thread, ctx) => {
    // The caller watches the thread from now on; it drives it only when no
    // live client does (see unieai-thread-clients.mjs: the last caller used
    // to take the thread, approvals and client tools included).
    if (ctx) thread.connection.attach(ctx, { drive: true });
    if (thread.engine) return thread.engine;
    thread.engine = createEngineFor({
      cwd: thread.cwd,
      model: thread.model,
      effort: thread.effort ?? null,
      modelProvider: thread.modelProvider,
      // What thread/start told the client is in force. Passing it on is what
      // makes that answer true rather than decorative.
      sandboxMode,
      resumeState: thread.engineState,
      onState: (state) => {
        thread.engineState = state;
        persist(thread);
      },
      // An approval request the client cannot place is one it drops. The
      // ids are read at ASK time, not captured, because the engine outlives
      // any one turn.
      ids: () => ({ threadId: thread.id, turnId: thread.activeTurn?.id ?? null }),
      newItemId,
      clientTools: () => thread.clientTools ?? null,
      mcpOverrides: () => thread.mcpOverrides ?? null,
      oneShot: Boolean(thread.oneShot),
      mode: thread.mode ?? null,
      permissions: () => thread.permissions ?? null,
      onSteerDelivered: ({ clientId, text }) => emitUserMessage(thread, text, clientId),
      // The model's questions, through the client's request_user_input screen.
      askUser: async ({ questions }) => {
        thread.pendingAnswer?.closeText?.();
        const emitItem = thread.pendingAnswer?.emitItem;
        for (const detail of questionDetails(questions)) {
          const item = agentMessageItem(newItemId(), detail);
          emitItem?.("item/started", { item, startedAtMs: Date.now() });
          emitItem?.("item/completed", { item, completedAtMs: Date.now() });
        }
        // Nobody left to answer is no answer, as from a client that cancels.
        const response = await thread.connection
          .request("item/tool/requestUserInput", {
            threadId: thread.id,
            turnId: thread.activeTurn?.id ?? thread.turnIds?.at(-1) ?? "",
            itemId: newItemId(),
            questions: protocolQuestions(questions),
            isBlocking: true,
            autoResolutionMs: null,
          })
          .catch(() => null);
        return { answers: rabiAnswers(questions, response) };
      },
      // rabi compacts on its own when the context fills: the client shows
      // that the way it shows a compaction it asked for.
      onCompaction: ({ phase, requested }) => {
        // /compact shows its own turn, whether rabi records the command or
        // the bridge asked for it.
        if (requested || thread.compacting) return;
        const emit = (method, params) => {
          const emitItem = thread.pendingAnswer?.emitItem;
          if (emitItem) return emitItem(method, params);
          const turnId = thread.turnIds?.at(-1);
          if (turnId) thread.connection?.emit?.(method, { threadId: thread.id, turnId, ...params });
        };
        if (phase === "start") {
          // Started as well as finished: compaction takes a while, and the
          // client says what it is doing from the started item.
          thread.compactionItem = { type: "contextCompaction", id: newItemId() };
          emit("item/started", { item: thread.compactionItem, startedAtMs: Date.now() });
          return;
        }
        const item = thread.compactionItem ?? { type: "contextCompaction", id: newItemId() };
        thread.compactionItem = null;
        emit("item/completed", { item, completedAtMs: Date.now() });
      },
      onSubagent: (note) => subagents.onSubagent(thread, note),
      onChildActivity: (note) => subagents.onChildActivity(thread, note),
      onExecSession: (note) => execSessions.onExecSession(thread, note),
      // Turns rabi runs without a prompt from the client (a goal round, a
      // background subagent's result waking this agent) become client turns.
      onEngineTurn: ({ phase, reason, turn }) => (phase === "start" ? startEngineTurn(thread, turn) : endEngineTurn(thread, reason)),
      // A turn a schedule started (unieai-schedule) shows its prompt as the
      // user message no one typed.
      onScheduledPrompt: (text) => {
        if (thread.engineTurn && thread.pendingAnswer) emitUserMessage(thread, text);
        else thread.scheduledPrompt = text;
      },
      // The model's own goal edits (its goal tools) reach the client too.
      onGoalChanged: (goal) => {
        const emit = thread.connection?.emit;
        if (goal) emit?.("thread/goal/updated", { threadId: thread.id, turnId: thread.activeTurn?.id ?? null, goal: threadGoal(thread, goal) });
        else emit?.("thread/goal/cleared", { threadId: thread.id });
      },
      request: (...args) => thread.connection.request(...args),
      emit: (method, params) => {
        const pending = thread.pendingAnswer;
        // The plan checklist shows no card, but it still marks the end of
        // what the model was saying: a client holding the message open (and
        // queueing what follows behind it) would wait forever.
        if (method === "turn/plan/updated") pending?.closeText?.();
        // Text deltas are routed through the turn's answer item so they carry
        // its id; everything else just gains the thread/turn stamps.
        if (method === "item/agentMessage/delta" && pending?.emitAnswerDelta) {
          return pending.emitAnswerDelta(params?.delta ?? "");
        }
        if (method === "item/reasoning/textDelta" && pending?.emitReasoningDelta) {
          return pending.emitReasoningDelta(params?.delta ?? "");
        }
        return (pending?.emitItem ?? thread.connection?.emit)?.(method, params);
      },
    });
    return thread.engine;
  };

  /**
   * /model, /permissions and the settings every turn/start carries: kept on
   * the thread (so a resumed thread has them) and handed to its engine,
   * which applies them from the next step on.
   */
  const applySettings = async (thread, params, { checkModel = false, allowUnavailable = false } = {}) => {
    const changed = (value, current) => (typeof value === "string" && value && value !== current ? value : null);
    const requested = params?.model ?? (checkModel ? thread.model : null);
    const model = changed(requested ? await resolveModel(requested, thread.modelProvider, {
      requireAvailable: !allowUnavailable,
    }) : null, thread.model);
    const effort = changed(params?.effort, thread.effort);
    const wanted = Object.fromEntries(Object.entries(requestedPermissions(params)).filter(([, value]) => value));
    const permissions = { ...thread.permissions, ...wanted };
    const permissionsChanged = JSON.stringify(permissions) !== JSON.stringify(thread.permissions ?? {});
    // The named profile the client asked for, as thread/start records it: it
    // is what the client matches against to see its change took effect.
    const profile = typeof params?.permissions === "string" ? params.permissions : null;
    const profileChanged = profile !== null && profile !== thread.permissionProfile;
    if (!model && !effort && !permissionsChanged && !profileChanged) return;
    const previous = {
      model: thread.model,
      effort: thread.effort,
      permissions: thread.permissions,
      permissionProfile: thread.permissionProfile,
    };
    if (profileChanged) thread.permissionProfile = profile;
    if (model) thread.model = model;
    if (effort) thread.effort = effort;
    if (permissionsChanged) thread.permissions = permissions;
    try {
      await thread.engine?.configure?.({ model, effort, permissions: permissionsChanged });
    } catch (error) {
      Object.assign(thread, previous);
      throw error;
    }
    persist(thread);
    return Boolean(model);
  };

  /**
   * The engine's `keepTurns` that drops the client turn `turnId` and every
   * one after it. `{ keepTurns: null }` when the engine has nothing to drop
   * (only turns it answered without a rabi turn go).
   */
  const engineKeepTurns = async (thread, engine, turnId) => {
    const index = thread.turnIds.indexOf(turnId);
    if (engine.turnAnchors !== true) return { keepTurns: index };
    // Lining turns up needs the turns, not their items.
    const history = typeof engine.historyRange === "function" ? (await engine.historyRange({ from: 0, to: 0 })).turns : await engine.history();
    const entries = alignTurns({ threadId: thread.id, turnIds: thread.turnIds, turnMeta: thread.turnMeta ?? {}, history });
    return { keepTurns: keepTurnsBefore(entries, turnId) };
  };

  const keepMeta = (meta, turnIds) => Object.fromEntries(turnIds.filter((id) => meta?.[id]).map((id) => [id, meta[id]]));

  const requireIdle = (thread, what) => {
    if (thread.activeTurn || thread.startingTurn) {
      throw new RpcError(RPC.INVALID_REQUEST, `cannot ${what} while a turn is running`);
    }
  };

  /**
   * The thread's turns with items, from the engine's history.
   *
   * Reading never makes the reader the thread's client: one uac server serves
   * every TUI on the machine, and another session's model reads this thread
   * (`wait_threads`, `read_thread`) while its own TUI is still driving it.
   * Claiming it here sent that TUI's tool calls and approvals to the reader,
   * which answered "the session mesh is not available in this session" to a
   * `send_peer_message` that was never its own. The methods that act on the
   * thread claim it themselves (`ensureEngine(thread, ctx)`).
   */
  /**
   * What the engine's history holds, plus the turn still running: the engine
   * writes a turn when it ends, so without it a client reading mid-turn sees
   * nothing of it (unieai-live-turn.mjs).
   */
  const historyTurns = async (thread) => {
    const turns = await storedTurns(thread);
    const active = thread.activeTurn;
    if (!active) return turns;
    const at = turns.findIndex((turn) => turn.id === active.id);
    const live = liveItems(active);
    if (at === -1) return [...turns, turnShape(active, live)];
    // The engine has part of it: add what only the stream has seen so far.
    const known = new Set(turns[at].items.map((item) => item.id));
    const extra = live.filter((item) => !known.has(item.id));
    if (extra.length) turns[at] = { ...turns[at], items: [...turns[at].items, ...extra] };
    return turns;
  };

  const storedTurns = async (thread) => {
    const engine = ensureEngine(thread, null);
    if (typeof engine.history !== "function") return legacyTurns(thread, engine);
    if (engine.turnAnchors === true && typeof engine.historyRange === "function") {
      const { turns: history } = await engine.historyRange({ from: 0, to: null });
      return anchoredOutline(thread, history).map((turn) => anchoredTurn(thread, turn.entry, history));
    }
    const history = await engine.history();
    if (engine.turnAnchors === true) {
      return alignTurns({ threadId: thread.id, turnIds: thread.turnIds, turnMeta: thread.turnMeta ?? {}, history }).map((entry) => anchoredTurn(thread, entry, history));
    }
    return history.map((turn, index) => {
      // Ids given out live are kept; turns from before this index existed
      // (or an index that was lost) get stable synthetic ones.
      const id = thread.turnIds[index] ?? `${thread.id}:turn:${index}`;
      const items = turn.items.map((item, k) => ({ ...item, id: itemIdAt(id, k) }));
      return turnShape(liveTurnFields(thread, id, { status: turn.status ?? "completed", startedAt: turn.startedAt, completedAt: turn.completedAt }), items);
    });
  };

  /** A turn's protocol fields, the running one's as running. */
  const liveTurnFields = (thread, id, turn) => {
    const live = thread.activeTurn?.id === id;
    return {
      id,
      status: live ? "inProgress" : turn.status,
      error: null,
      startedAt: turn.startedAt ?? null,
      completedAt: live ? null : turn.completedAt ?? null,
      durationMs: null,
    };
  };

  /** One client turn of an anchored engine, from history turns that carry its items. */
  const anchoredTurn = (thread, entry, history) => {
    const turn = entryTurn(entry, history);
    const items = turn.items.map((item, k) => ({ ...item, id: itemIdAt(entry.id, k) }));
    return turnShape(liveTurnFields(thread, entry.id, turn), items);
  };

  /**
   * The client turns of an anchored engine, from history turns that may be
   * outlines only: `[{ id, entry, itemCount, status, startedAt, completedAt,
   * summary }]`. The ids and item positions are the ones a full read gives.
   */
  const anchoredOutline = (thread, history) =>
    alignTurns({ threadId: thread.id, turnIds: thread.turnIds, turnMeta: thread.turnMeta ?? {}, history }).map((entry) => ({
      id: entry.id,
      entry,
      ...entryOutline(entry, history),
    }));

  /** Whether two reads of a history agree on every turn's outline. */
  const sameOutline = (a, b) =>
    a.length === b.length &&
    a.every((turn, index) => {
      const other = b[index];
      return turn.anchor === other.anchor && turn.opener === other.opener && turn.itemCount === other.itemCount && turn.status === other.status;
    });

  /**
   * One page of a thread's history. `pick(outline)` chooses the page from
   * the turns' outline (`[{ id, itemCount, ... }]`) and names the turns it
   * needs items for (`load`); only those turns' items are read from an
   * engine that can read a range (`historyRange`). Returns `{ outline, page,
   * turnAt(index) }`, `turnAt` giving a loaded turn with its items.
   */
  const readHistoryPage = async (thread, pick) => {
    const engine = ensureEngine(thread, null);
    if (engine.turnAnchors === true && typeof engine.historyRange === "function") {
      const shells = await engine.historyRange({ from: 0, to: 0 });
      let outline = anchoredOutline(thread, shells.turns);
      let page = pick(outline);
      const covered = page.load.map((index) => outline[index].entry).filter((entry) => entry.to > entry.from);
      let history = shells.turns;
      if (covered.length) {
        const from = Math.min(...covered.map((entry) => entry.from));
        const to = Math.max(...covered.map((entry) => entry.to));
        const ranged = await engine.historyRange({ from, to });
        history = ranged.turns;
        if (!sameOutline(shells.turns, history)) {
          // The log grew between the two reads: page one consistent read.
          history = (await engine.historyRange({ from: 0, to: null })).turns;
          outline = anchoredOutline(thread, history);
          page = pick(outline);
        }
      }
      const built = new Map();
      const turnAt = (index) => {
        if (!built.has(index)) built.set(index, anchoredTurn(thread, outline[index].entry, history));
        return built.get(index);
      };
      return { outline, page, turnAt };
    }
    const turns = await historyTurns(thread);
    const outline = turns.map((turn) => ({ ...turn, itemCount: turn.items.length, itemIds: turn.items.map((item) => item.id), turn }));
    return { outline, page: pick(outline), turnAt: (index) => turns[index] };
  };

  /** A turn as `itemsView` asks: no items, its summary, or every item. */
  const viewTurn = (thread, outlined, view, turnAt) => {
    if (view === "full") return { ...turnAt(), itemsView: "full" };
    const fields = outlined.turn ? outlined.turn : turnShape(liveTurnFields(thread, outlined.id, outlined));
    if (view === "notLoaded") return { ...fields, items: [], itemsView: "notLoaded" };
    let items;
    if (outlined.turn) items = summaryItems(outlined.turn.items);
    else {
      const { firstUser, lastAgent } = outlined.summary;
      const at = (entry) => ({ ...entry.item, id: itemIdAt(outlined.id, entry.index) });
      items = summaryItems([firstUser, lastAgent].filter(Boolean).map(at));
    }
    return { ...fields, items, itemsView: "summary" };
  };

  /**
   * agent-runtime's engine keeps plain messages; only what the protocol has a
   * shape for survives. A tool call has no honest reconstruction here.
   */
  const legacyTurns = (thread, engine) => {
    const items = [];
    for (const m of engine?.messages ?? []) {
      if (m.role === "user" && typeof m.content === "string" && !isSynthetic(m.content)) {
        items.push(userMessageItem(newItemId(), m.content));
      } else if (m.role === "assistant" && typeof m.content === "string" && m.content) {
        items.push(agentMessageItem(newItemId(), m.content));
      }
    }
    const id = thread.turnIds.at(-1) ?? `${thread.id}:turn:0`;
    // Ids that a later read gives again, so item pages can continue.
    return items.length ? [turnShape({ id, status: "completed" }, items.map((item, k) => ({ ...item, id: itemIdAt(id, k) })))] : [];
  };

  /**
   * thread/resume's answer. With `excludeTurns` the client pages the
   * history itself (paginated threads), so none is read here;
   * `initialTurnsPage` asks for its first page in the same answer.
   */
  /** A resumed session takes the -s / -a the launch resuming it named; the rest stays the thread's own. */
  const resumeWith = async (thread, params) => {
    // A one-shot thread has no execution environment to configure.
    const wanted = thread.oneShot ? {} : Object.fromEntries(Object.entries(requestedPermissions(params)).filter(([, v]) => v));
    const permissions = { ...thread.permissions, ...wanted };
    const permissionsChanged = JSON.stringify(permissions) !== JSON.stringify(thread.permissions ?? {});
    if (permissionsChanged) thread.permissions = permissions;
    // A named profile the client resumed with is the one in force, as at
    // thread/start: without it the answer said dangerFullAccess while
    // activePermissionProfile still named the previous profile, and the TUI
    // never matched the change it asked for.
    // A `-s` without a named profile leaves no profile to name: clear the
    // stale one so the answer is derived from the sandbox in force.
    const profile = typeof params?.permissions === "string" ? params.permissions : params?.sandbox != null ? null : thread.permissionProfile;
    const profileChanged = profile !== (thread.permissionProfile ?? null);
    if (profileChanged) thread.permissionProfile = profile;
    // The TUI sends an effort only when the launch chose one over the thread's.
    // A one-shot thread does not think, as at thread/start.
    const effort = thread.oneShot ? null : requestedEffort(params);
    const effortChanged = Boolean(effort) && effort !== thread.effort;
    if (effortChanged) {
      thread.effort = effort;
    }
    if (effortChanged || permissionsChanged || profileChanged) {
      persist(thread);
      // An engine already live keeps the session it opened, so a resumed -s/-a
      // has to reach it or the thread goes on asking/confined as before.
      await thread.engine?.configure?.({ effort: effortChanged ? effort : null, permissions: permissionsChanged });
    }
  };

  const resumeResponse = async (thread, params, allTurns) => {
    const response = sessionResponse(thread, params, params?.excludeTurns ? [] : await allTurns());
    if (params?.initialTurnsPage) response.initialTurnsPage = await turnsPage(thread.id, { ...params.initialTurnsPage, cursor: null });
    // Null starts from the newest turn and item, which is what they would name.
    return { ...response, turnsBackwardsCursor: null, itemsBackwardsCursor: null };
  };

  /** readHistoryPage's answer over turns already read in full (a subagent's). */
  const fullHistoryPage = (turns, pick) => {
    const outline = turns.map((turn) => ({ ...turn, itemCount: turn.items.length, itemIds: turn.items.map((item) => item.id), turn }));
    return { outline, page: pick(outline), turnAt: (index) => turns[index] };
  };

  /** A `thread/turns/list` page of `threadId` (a thread or a subagent's). */
  const turnsPage = async (threadId, { cursor = null, limit = null, sortDirection = null, itemsView = null }) => {
    const view = itemsView === "full" || itemsView === "notLoaded" ? itemsView : "summary";
    const pick = (outline) => {
      const page = pageTurns(outline.map((turn) => turn.id), { cursor, limit, sortDirection });
      return { ...page, load: view === "full" ? page.indices : [] };
    };
    const child = subagents.get(threadId);
    const thread = child ? null : getThread(threadId);
    const { outline, page, turnAt } = child ? fullHistoryPage(await subagents.turns(child), pick) : await readHistoryPage(thread, pick);
    return {
      data: page.indices.map((index) => viewTurn(thread, outline[index], view, () => turnAt(index))),
      nextCursor: page.nextCursor,
      backwardsCursor: page.backwardsCursor,
    };
  };

  const handlers = {
    // Part of the connection handshake, not a platform call: the stdio
    // app-server does not know this method, so forwarding it produces a loud and
    // meaningless "unknown variant" error. Absorb it here.
    async initialized() { return null; },

    async initialize(params, ctx) {
      // What the client says it supports shapes what we may send it. Ignoring it
      // meant answering every client identically, including ones that had opted
      // OUT of notifications we then sent anyway.
      clientCapabilities = params?.capabilities ?? null;
      // A client that only watches threads started elsewhere (the browser side
      // panel) must never become their driver: resuming a thread to see it, or
      // answering its approvals, would otherwise take the client tools away
      // from the terminal that hosts them (unieai-thread-clients.mjs).
      const watchOnly = Boolean(ctx) && params?.capabilities?.unieaiWatchOnly === true;
      if (watchOnly) ctx.watchOnly = true;
      return {
        userAgent: userAgent(version),
        codexHome,
        platformFamily: process.platform === "win32" ? "windows" : "unix",
        platformOs: process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : "linux",
        // Whether this connection is watch-only. A server from before the
        // capability ignores it and omits the field, and there resuming an
        // idle thread would make the client its driver, so the browser
        // relay watches nothing unless this says true.
        unieaiWatchOnly: watchOnly,
        // thread/start `config` may override `mcp_servers` for that thread, and
        // an image a client tool returns reaches the model as an image.
        unieaiThreadConfig: ["mcp_servers"],
        unieaiClientToolImages: true,
      };
    },

    async "thread/start"(params, ctx) {
      // The client's own one-shot requests (titles) run no command.
      if (!(params?.ephemeral && Array.isArray(params.environments) && params.environments.length === 0)) requireSandbox(params);
      const thread = newThread({
        cwd: params?.cwd || process.cwd(),
        model: await resolveModel(params?.model ?? defaultModel, params?.modelProvider ?? defaultProvider),
        modelProvider: params?.modelProvider,
        ephemeral: params?.ephemeral ?? false,
        mode: threadMode(),
      });
      // The client that starts a thread drives it: it hosts the thread's
      // client tools (dynamicTools below).
      thread.connection.attach(ctx, { drive: "claim" });
      // A hidden, read-only ephemeral thread (the client's title generation
      // and other structured one-shots): answered by a single model call
      // with no tools, so "read-only" is true rather than a label.
      thread.readOnly = ["read-only", "readOnly"].includes(params?.sandbox);
      // No execution environment at all (`environments: []`) means the
      // client wants an answer, not an agent: the TUI starts its title
      // threads this way whether it asks for read-only or for a named
      // permission profile.
      const noEnvironment = Array.isArray(params?.environments) && params.environments.length === 0;
      thread.oneShot = Boolean(thread.ephemeral) && (thread.readOnly || noEnvironment);
      if (thread.oneShot) thread.readOnly = true;
      // A named profile the client asked for is the one in force: echo it.
      thread.permissionProfile = typeof params?.permissions === "string" ? params.permissions : null;
      // The client's -s / -a, applied to the engine session (see requestedPermissions).
      thread.permissions = thread.oneShot ? null : requestedPermissions(params);
      // The client's effort (config.toml's model_reasoning_effort, sent as a
      // config override). Ignoring it answered `reasoningEffort: null`, the TUI
      // took that as the session's effort, and every turn ran at rabi's
      // default whatever config.toml said.
      const effort = requestedEffort(params);
      if (effort && !thread.oneShot) thread.effort = effort;
      // Tools the client hosts (TUI task tools, cross-session messaging); the
      // engine offers them to the model and calls back with item/tool/call.
      thread.clientTools = Array.isArray(params?.dynamicTools) ? params.dynamicTools : null;
      // Per-thread `mcp_servers` overrides from `config` (dotted keys, as
      // upstream codex takes them); read by the engine when its session opens.
      thread.mcpOverrides = threadMcpOverrides(params?.config);
      threads.set(thread.id, thread);
      persist(thread);
      const response = sessionResponse(thread, params);
      // The TUI expects the notification as well as the response; without it the
      // session list and header stay empty.
      ctx?.emit?.("thread/started", { thread: response.thread });
      return response;
    },

    /** /model, /permissions: kept on the thread and applied from the next step. */
    async "thread/settings/update"(params, ctx) {
      const thread = getThread(params?.threadId);
      await applySettings(thread, params);
      // Always, even when nothing moved: the client is waiting to be told
      // what is in force, and a request that changed nothing still answers
      // that question. See threadSettings.
      (ctx ?? thread.connection)?.emit?.("thread/settings/updated", {
        threadId: thread.id,
        threadSettings: threadSettings(thread),
      });
      return {};
    },

    /**
     * The composer's `!command`: run here, shown as a user shell card (in the
     * running turn, or a turn of its own), and noted for the model's next
     * prompt. Answered at once, as codex does; the card follows.
     */
    async "thread/shellCommand"(params, ctx) {
      const thread = getThread(params?.threadId);
      const command = String(params?.command ?? "").trim();
      if (!command) throw new RpcError(RPC.INVALID_PARAMS, "thread/shellCommand needs a command");
      if (thread.startingTurn) throw new RpcError(RPC.INVALID_REQUEST, "cannot run a shell command while a turn is starting");
      thread.connection.attach(ctx, { drive: true });
      const own = thread.activeTurn ? null : beginTurn(thread);
      // A turn of its own has nothing in the engine's history.
      if (own && ensureEngine(thread, ctx).turnAnchors === true) setTurnMeta(thread, own.turnId, localTurnMeta());
      const emitItem = thread.pendingAnswer?.emitItem;
      const card = { ...startedItem({ tool: "bash", args: {}, cwd: thread.cwd }), command, source: "userShell" };
      emitItem?.("item/started", { item: card, startedAtMs: Date.now() });
      runUserShellCommand({ command, cwd: thread.cwd, timeoutMs: params?.timeoutMs ?? null }).then((result) => {
        const done = { ...card, status: result.exitCode === 0 ? "completed" : "failed", aggregatedOutput: result.output, exitCode: result.exitCode, durationMs: result.durationMs };
        emitItem?.("item/completed", { item: done, completedAtMs: Date.now() });
        thread.shellNotes = [...(thread.shellNotes ?? []), shellNote(command, result)].slice(-NOTES_KEPT);
        own?.finish();
      });
      return {};
    },

    // The TUI's background terminals are codex's unified exec; here they are
    // the exec sessions the model left running (unieai-exec), its own and its
    // subagents'. A running one blocks /cd and a worktree switch, as in codex.
    async "thread/backgroundTerminals/list"(params) {
      const sessions = await execSessions.list(taskThread(params?.threadId));
      const limit = Number.isInteger(params?.limit) && params.limit > 0 ? params.limit : sessions.length;
      const start = Number.parseInt(params?.cursor ?? "0", 10) || 0;
      const page = sessions.slice(start, start + limit);
      const next = start + page.length;
      return { data: page.map(backgroundTerminal), nextCursor: next < sessions.length ? String(next) : null };
    },

    async "thread/backgroundTerminals/clean"(params) {
      await execSessions.clean(taskThread(params?.threadId));
      return {};
    },

    async "thread/backgroundTerminals/terminate"(params) {
      const terminated = await execSessions.terminate(taskThread(params?.threadId), params?.processId);
      return { terminated };
    },

    /**
     * A background exec session's last output, without taking what the model
     * has not read yet (TUI /tasks). Not a codex protocol method.
     */
    async "unieai/exec/output"(params) {
      const thread = taskThread(params?.threadId);
      const result = await execSessions.output(thread, params?.processId, { maxBytes: params?.maxBytes });
      if (!result) throw new RpcError(RPC.INVALID_PARAMS, `no background terminal ${params?.processId} in thread ${thread.id}`);
      return result;
    },

    async "thread/read"(params, ctx) {
      const child = subagentThread(params?.threadId);
      if (child) return { thread: threadShape(child, params?.includeTurns ? await subagents.turns(subagents.get(child.id)) : []) };
      const thread = getThread(params?.threadId);
      const turns = params?.includeTurns ? await historyTurns(thread) : [];
      return { thread: threadShape(thread, turns) };
    },

    async "turn/start"(params, ctx) {
      const thread = getThread(params?.threadId);
      requireIdle(thread, "start a turn");
      if (!thread.oneShot) requireSandbox(params, thread);
      const text = textOf(params?.input);
      if (!thread.preview) thread.preview = text.slice(0, 120);
      // The client the user is typing in drives the thread from now on: its
      // client tools are the ones the model should reach (list_peers from the
      // TUI that started the thread answered for whatever session that TUI
      // showed later, or not at all).
      thread.connection.attach(ctx, { drive: "claim" });
      // Every turn/start carries the client's current model and permissions.
      // Resolve against the current catalog before opening/configuring the
      // engine, and tell the TUI when a retired model was replaced.
      thread.startingTurn = true;
      try {
        const modelChanged = await applySettings(thread, params, { checkModel: true });
        if (thread.activeTurn) throw new RpcError(RPC.INVALID_REQUEST, "cannot start a turn while a turn is running");
        ensureEngine(thread, ctx);
        if (modelChanged) {
          thread.connection.emit("thread/settings/updated", {
            threadId: thread.id,
            threadSettings: threadSettings(thread),
          });
        }
      } finally {
        thread.startingTurn = false;
      }
      const turn = beginTurn(thread, { userText: text, clientId: params?.clientUserMessageId ?? null });
      // The user's `!` commands since the last turn go to the model with it.
      const notes = thread.shellNotes ?? [];
      thread.shellNotes = [];
      const shape = turnShape(thread.activeTurn);
      // The turn runs past this response: the client learns what happened from
      // item/* notifications, exactly as it does with the Rust engine.
      runSend(thread, turn, { text: withShellNotes(notes, text), shown: text, images: imagesOf(params?.input), outputSchema: params?.outputSchema ?? null });
      return { turn: shape };
    },

    async "turn/steer"(params, ctx) {
      const thread = getThread(params?.threadId);
      const text = textOf(params?.input);
      if (!text.trim()) throw new RpcError(RPC.INVALID_PARAMS, "steer needs some input");
      // As turn/start: the client the user types in hosts the tools.
      thread.connection.attach(ctx, { drive: "claim" });
      const clientId = params?.clientUserMessageId ?? null;
      const images = imagesOf(params?.input);
      const turn = thread.activeTurn;
      // The turn ended between the client deciding to steer and this call --
      // a race it cannot avoid. Refusing meant the message was lost and, for
      // a client that treats an unrecognised steer error as fatal, the
      // session with it. Send it as a turn of its own instead: that is where
      // it was headed anyway once the running turn finished.
      if (!turn) {
        // Steering can arrive during the catalog refresh of a new turn.
        // Keep it queued until that turn finishes.
        thread.queuedInput = [...(thread.queuedInput ?? []), { text, clientId, images }];
        await sendQueuedInput(thread);
        return { turnId: thread.activeTurn?.id ?? thread.turnIds.at(-1) ?? "" };
      }
      if (params?.expectedTurnId && params.expectedTurnId !== turn.id) {
        throw new RpcError(RPC.INVALID_REQUEST, `turn ${params.expectedTurnId} is no longer running`);
      }
      // The engine refuses when what is running cannot act on an interjection
      // (a compaction), and says so rather than dropping the text.
      const delivered = Boolean(await thread.engine?.steer?.(text, { clientId, images }));
      if (!delivered) {
        // Kept, not refused: it goes in its own turn when this one ends
        // (a compaction, or a turn the engine will not interrupt).
        thread.queuedInput = [...(thread.queuedInput ?? []), { text, clientId, images }];
        return { turnId: turn.id };
      }
      // An engine that reports when the model takes the message (rabi:
      // at its next step) emits the user message then, through
      // steerDelivered; the client keeps it pending until that point, as it
      // does for codex. Others count it as delivered now.
      if (!thread.engine?.reportsSteerDelivery) emitUserMessage(thread, text, clientId);
      return { turnId: turn.id };
    },

    async "thread/compact/start"(params, ctx) {
      const thread = getThread(params?.threadId);
      requireIdle(thread, "compact");
      const engine = ensureEngine(thread, ctx);
      if (typeof engine.compact !== "function") {
        throw new RpcError(RPC.METHOD_NOT_FOUND, "compaction is not supported by this engine");
      }
      // Codex reports a manual compaction as a turn holding one
      // contextCompaction item, and answers the request before the work is
      // done: a failure is the turn's, not the request's (the TUI treats a
      // failed thread/compact/start as fatal).
      const turnId = randomUUID();
      const startedAt = epochNow();
      const itemId = newItemId();
      const stamp = { threadId: thread.id, turnId };
      thread.activeTurn = { id: turnId, abort: new AbortController(), status: "inProgress", error: null, startedAt, compaction: true };
      // The client keeps this turn as its latest: it has to be in the
      // thread's turns, or the next rewind finds "thread history changed".
      // (An engine without turn anchors maps turns by index: not there.)
      if (engine.turnAnchors === true) {
        thread.turnIds.push(turnId);
        setTurnMeta(thread, turnId, localTurnMeta({ compaction: true }));
      }
      // Every client watching the thread sees the compaction.
      const out = thread.connection;
      out.emit("thread/status/changed", { threadId: thread.id, status: { type: "active", activeFlags: [] } });
      out.emit("turn/started", { ...stamp, turn: turnShape(thread.activeTurn) });
      out.emit("item/started", { ...stamp, item: { type: "contextCompaction", id: itemId }, startedAtMs: Date.now() });
      thread.compacting = true;
      Promise.resolve()
        .then(() => engine.compact())
        .then(
          () => ({ status: "completed", error: null }),
          (failure) => ({ status: "failed", error: { message: String(failure?.message || failure) } }),
        )
        .then(({ status, error }) => {
          thread.compacting = false;
          thread.activeTurn = null;
          out.emit("item/completed", { ...stamp, item: { type: "contextCompaction", id: itemId }, completedAtMs: Date.now() });
          if (error) out.emit("error", { error, willRetry: false, ...stamp });
          const completedAt = epochNow();
          out.emit("turn/completed", {
            threadId: thread.id,
            turn: turnShape({ id: turnId, status, error, startedAt, completedAt, durationMs: (completedAt - startedAt) * 1000 }),
          });
          out.emit("thread/status/changed", { threadId: thread.id, status: { type: "idle" } });
        });
      return {};
    },

    /**
     * A page of turns (codex `thread/turns/list`): newest first unless
     * `sortDirection: "asc"`, `limit` of them (25 by default), each with no
     * items, its summary (the default) or all of them (`itemsView`).
     */
    async "thread/turns/list"(params, ctx) {
      return turnsPage(params?.threadId, params ?? {});
    },

    /** A page of items (codex `thread/items/list`): oldest first unless `sortDirection: "desc"`. */
    async "thread/items/list"(params, ctx) {
      const options = { turnId: params?.turnId || null, cursor: params?.cursor ?? null, limit: params?.limit, sortDirection: params?.sortDirection ?? null };
      const child = subagents.get(params?.threadId);
      const { outline, page, turnAt } = child
        ? fullHistoryPage(await subagents.turns(child), (outline) => pageItems(outline, options))
        : await readHistoryPage(getThread(params?.threadId), (outline) => {
            const page = pageItems(outline, options);
            return { ...page, load: [...new Set(page.positions.map((position) => position.turn))] };
          });
      return {
        data: page.positions.map((position) => ({
          turnId: outline[position.turn].id,
          item: turnAt(position.turn).items[position.item],
          startedAtMs: null,
          completedAtMs: null,
        })),
        nextCursor: page.nextCursor,
        backwardsCursor: page.backwardsCursor,
      };
    },

    /**
     * End the running turn. The client treats an interrupt as the end of the
     * turn the moment it asks, so the server must reach the same state or the
     * two disagree forever: every later turn/start is refused with "cannot
     * start a turn while a turn is running" and the session cannot be used
     * again. This used to abort and wait for the engine's promise to settle,
     * which it does not do when rabi will not cancel what it is running.
     *
     * The abort is still what ends it cleanly, so the engine gets a moment to
     * unwind and deliver its trailing items; the turn is closed here only if
     * it is still open after that.
     */
    async "turn/interrupt"(params) {
      // A subagent's turn is its parent's to run, but the user may stop it
      // (the TUI's task list): rabi interrupts the child, and its parent hears
      // the child was interrupted.
      const child = subagents.get(params?.threadId);
      if (child) {
        if (typeof child.root.engine?.interruptSubagent !== "function") throw new RpcError(RPC.METHOD_NOT_FOUND, "this engine cannot stop a subagent");
        await child.root.engine.interruptSubagent(child.id);
        return {};
      }
      const thread = threads.get(params?.threadId);
      const turn = thread?.activeTurn;
      if (!turn) return {};
      turn.abort.abort();
      const closeAnyway = setTimeout(() => {
        if (thread.activeTurn === turn) {
          onTurnError("the engine did not stop; closing the turn", { threadId: thread.id, turnId: turn.id });
          turn.finish?.({ status: "interrupted" });
        }
      }, interruptGraceMs);
      closeAnyway.unref?.();
      return {};
    },

    async "thread/resume"(params, ctx) {
      const child = subagentThread(params?.threadId);
      if (child) return resumeResponse(child, params, () => subagents.turns(subagents.get(child.id)));
      const thread = getThread(params?.threadId);
      requireSandbox(params, thread);
      await resumeWith(thread, params);
      if (!thread.activeTurn && !thread.startingTurn) await applySettings(thread, { model: thread.model }, { allowUnavailable: true });
      ensureEngine(thread, ctx);
      return resumeResponse(thread, params, () => historyTurns(thread));
    },

    async "thread/fork"(params, ctx) {
      const source = getThread(params?.threadId);
      requireIdle(source, "fork");
      // The fork is the forker's; the source stays with the client driving it.
      const engine = ensureEngine(source, null);
      if (typeof engine.fork !== "function") {
        throw new RpcError(RPC.METHOD_NOT_FOUND, "thread/fork is not supported by this engine");
      }
      let keepTurns = null;
      let keptClientTurns = null;
      if (params?.lastTurnId) {
        const index = source.turnIds.indexOf(params.lastTurnId);
        if (index < 0) throw new RpcError(RPC.INVALID_PARAMS, `unknown turn: ${params.lastTurnId}`);
        keepTurns = index + 1;
        if (engine.turnAnchors === true) {
          keptClientTurns = index + 1;
          const next = source.turnIds[index + 1];
          keepTurns = next ? (await engineKeepTurns(source, engine, next)).keepTurns : null;
        }
      }
      const { state, keptTurns: engineKept } = await engine.fork({ keepTurns });
      // An anchored engine counts its own turns; the client's are counted here.
      const keptTurns = engine.turnAnchors === true ? (keptClientTurns ?? source.turnIds.length) : engineKept;
      const thread = newThread({
        cwd: source.cwd,
        model: params?.model || source.model,
        modelProvider: source.modelProvider,
        ephemeral: params?.ephemeral ?? false,
        preview: source.preview,
        forkedFromId: source.id,
        mode: source.mode ?? null,
        engineState: state,
        turnIds: source.turnIds.slice(0, keptTurns),
        turnMeta: keepMeta(source.turnMeta, source.turnIds.slice(0, keptTurns)),
      });
      thread.connection.attach(ctx, { drive: "claim" });
      threads.set(thread.id, thread);
      persist(thread);
      const turns = params?.excludeTurns ? [] : await historyTurns(thread);
      const response = sessionResponse(thread, params, turns);
      ctx?.emit?.("thread/started", { thread: { ...response.thread, turns: [] } });
      return response;
    },

    async "thread/revert"(params, ctx) {
      const thread = getThread(params?.threadId);
      requireIdle(thread, "revert");
      const engine = ensureEngine(thread, ctx);
      if (typeof engine.revert !== "function") {
        throw new RpcError(RPC.METHOD_NOT_FOUND, "thread/revert is not supported by this engine");
      }
      const index = thread.turnIds.indexOf(params?.beforeTurnId);
      if (index < 0) throw new RpcError(RPC.INVALID_PARAMS, `unknown turn: ${params?.beforeTurnId}`);
      try {
        const { keepTurns } = await engineKeepTurns(thread, engine, params.beforeTurnId);
        // Only turns answered without the engine go: nothing to rewind there.
        if (keepTurns !== null) await engine.revert({ keepTurns, restoreFiles: params?.restoreFiles === true });
      } catch (error) {
        // Nothing was rewound: the client keeps its history and says why.
        if (error?.code === "REWIND_FILES_FAILED") throw new RpcError(RPC.INVALID_REQUEST, error.message);
        throw error;
      }
      thread.turnIds = thread.turnIds.slice(0, index);
      thread.turnMeta = keepMeta(thread.turnMeta, thread.turnIds);
      thread.updatedAtEpoch = epochNow();
      persist(thread);
      // The client waits for this after the response before redrawing.
      setImmediate(() => ctx?.emit?.("thread/reverted", { threadId: thread.id }));
      return { thread: threadShape(thread), turnsBackwardsCursor: null, itemsBackwardsCursor: null };
    },

    // What `thread/revert` with `restoreFiles` would put back: the files the
    // turns from `beforeTurnId` on changed (uac's unieai-rewind checkpoints).
    async "thread/revert/preview"(params) {
      const thread = getThread(params?.threadId);
      requireIdle(thread, "revert");
      // A read: it does not make the asker the thread's client.
      const engine = ensureEngine(thread, null);
      if (typeof engine.revertPreview !== "function") {
        throw new RpcError(RPC.METHOD_NOT_FOUND, "thread/revert/preview is not supported by this engine");
      }
      const index = thread.turnIds.indexOf(params?.beforeTurnId);
      if (index < 0) throw new RpcError(RPC.INVALID_PARAMS, `unknown turn: ${params?.beforeTurnId}`);
      const { keepTurns } = await engineKeepTurns(thread, engine, params.beforeTurnId);
      const preview = keepTurns === null ? { available: true, files: [] } : await engine.revertPreview({ keepTurns });
      return {
        available: Boolean(preview?.available),
        unavailableReason: preview?.available ? null : (preview?.reason ?? null),
        files: (preview?.files ?? []).map((file) => ({ path: file.path, change: file.change })),
      };
    },

    // Goals are codex's long-running task loop; no engine here has one. Asking
    // for the goal is routine (the TUI does it on resume), so answer "none".
    async "thread/goal/get"(params) {
      const thread = getThread(params?.threadId);
      // A read: it does not make the asker the thread's client.
      const engine = ensureEngine(thread, null);
      if (typeof engine.goal !== "function") return { goal: null };
      return { goal: threadGoal(thread, await engine.goal()) };
    },
    async "thread/goal/clear"(params, ctx) {
      const thread = getThread(params?.threadId);
      const engine = ensureEngine(thread, ctx);
      if (typeof engine.clearGoal !== "function") return { cleared: false };
      const cleared = Boolean(await engine.clearGoal());
      if (cleared) ctx?.emit?.("thread/goal/cleared", { threadId: thread.id });
      return { cleared };
    },
    async "thread/goal/set"(params, ctx) {
      const thread = getThread(params?.threadId);
      const engine = ensureEngine(thread, ctx);
      if (typeof engine.setGoal !== "function") throw new RpcError(RPC.METHOD_NOT_FOUND, "goals are not supported by this engine");
      const status = GOAL_STATUS_TO_ENGINE[params?.status] ?? null;
      const goal = threadGoal(thread, await engine.setGoal({ objective: params?.objective ?? null, status }));
      ctx?.emit?.("thread/goal/updated", { threadId: thread.id, turnId: thread.activeTurn?.id ?? null, goal });
      return { goal };
    },

    /**
     * What is using the thread's context window, by kind (TUI /context). Not
     * a codex protocol method: the TUI sends it only to the uac engine.
     */
    async "unieai/context/read"(params) {
      const child = subagents.get(params?.threadId);
      if (child) {
        if (typeof child.root.engine?.context !== "function") throw new RpcError(RPC.METHOD_NOT_FOUND, "context usage is not supported by this engine");
        return child.root.engine.context(child.id);
      }
      // A read: it does not make the asker the thread's client.
      const engine = ensureEngine(getThread(params?.threadId), null);
      if (typeof engine.context !== "function") throw new RpcError(RPC.METHOD_NOT_FOUND, "context usage is not supported by this engine");
      return engine.context();
    },

    // Reviews run codex's review flow, which no engine here implements.
    async "review/start"() { throw new RpcError(RPC.METHOD_NOT_FOUND, "review/start is not supported by this engine"); },

    // A one-off sample from a temporary fork of the thread (desktop prediction).
    async "thread/sample"() { throw new RpcError(RPC.METHOD_NOT_FOUND, "thread/sample is not supported by this engine"); },

    /** Exposed for tests and for the CLI's `/threads`-style introspection. */
    _threads: threads,

    /**
     * Watch a thread without acting on it: its notifications and approval
     * requests reach `ctx` from now on. For in-process clients (the remote
     * bridge), which never drive a thread.
     */
    _attach(threadId, ctx) {
      const thread = getThread(threadId);
      thread.connection.attach(ctx);
      return thread;
    },

    /** Stop sending `threadId` (or, without one, every thread) to `ctx`. */
    _detach(ctx, threadId = null) {
      for (const thread of threads.values()) {
        if (threadId === null || thread.id === threadId) thread.connection.detach(ctx);
      }
    },
  };

  if (!threadStore) {
    // Without an index these threads are this process's alone: nothing to
    // list, and a resumed id could only be one we are still holding.
    handlers["thread/resume"] = async (params, ctx) => {
      const child = subagentThread(params?.threadId);
      if (child) return sessionResponse(child, params, await subagents.turns(subagents.get(child.id)));
      const thread = threads.get(params?.threadId);
      if (!thread) throw new RpcError(RPC.METHOD_NOT_FOUND, "thread/resume is not supported by this engine");
      await resumeWith(thread, params);
      if (!thread.activeTurn && !thread.startingTurn) await applySettings(thread, { model: thread.model }, { allowUnavailable: true });
      ensureEngine(thread, ctx);
      return resumeResponse(thread, params, () => historyTurns(thread));
    };
    return handlers;
  }

  const listed = (t, params) => {
    // Like codex: a thread nobody has said anything in is not a session yet.
    if (t.ephemeral || !t.turnIds?.length) return false;
    if (Boolean(params?.archived) !== Boolean(t.archived)) return false;
    const cwds = params?.cwd == null ? null : [].concat(params.cwd);
    if (cwds && !cwds.includes(t.cwd)) return false;
    const term = String(params?.searchTerm ?? "").trim().toLowerCase();
    if (term && !`${t.name ?? ""} ${t.preview ?? ""}`.toLowerCase().includes(term)) return false;
    if (params?.includedThreadIds?.length && !params.includedThreadIds.includes(t.id)) return false;
    if (params?.excludedThreadIds?.includes(t.id)) return false;
    // Subagents are not in the store: a listing of only their kinds has none
    // of these threads.
    const kinds = params?.sourceKinds ?? [];
    return !kinds.length || kinds.some((kind) => !String(kind).startsWith("subAgent"));
  };
  const page = (sorted, params) => {
    const offset = Number.parseInt(params?.cursor ?? "0", 10) || 0;
    const limit = Math.max(1, Math.min(Number(params?.limit) || 25, 200));
    return {
      data: sorted.slice(offset, offset + limit).map((t) => threadShape(t)),
      nextCursor: offset + limit < sorted.length ? String(offset + limit) : null,
      backwardsCursor: null,
    };
  };

  Object.assign(handlers, {
    async "thread/list"(params) {
      const key = params?.sortKey === "created_at" || params?.sortKey === "createdAt" ? "createdAtEpoch" : "updatedAtEpoch";
      // The client asks for one conversation's agents this way. Answering with
      // every stored thread made other conversations show up as its subagents.
      const agentsOf = params?.ancestorThreadId ?? params?.parentThreadId;
      let found;
      if (params?.attachedToThreadId != null) found = []; // rabi attaches none
      else if (agentsOf != null)
        found = params.archived ? [] : subagents.under(agentsOf, { direct: params.ancestorThreadId == null });
      else
        found = threadStore
          .list()
          .map((stored) => threads.get(stored.id) ?? { ...newThread(stored), ...stored, engine: null })
          .filter((t) => listed(t, params));
      const sorted = found.sort((a, b) => (b[key] ?? 0) - (a[key] ?? 0));
      if (params?.sortDirection === "asc") sorted.reverse();
      return page(sorted, params);
    },

    async "thread/loaded/list"() {
      return { data: [...threads.values()].filter((t) => t.engine).map((t) => t.id), nextCursor: null };
    },

    async "thread/name/set"(params, ctx) {
      const thread = getThread(params?.threadId);
      thread.name = String(params?.name ?? "").trim() || null;
      persist(thread);
      ctx?.emit?.("thread/name/updated", { threadId: thread.id, threadName: thread.name });
      return {};
    },

    async "thread/archive"(params, ctx) {
      const thread = getThread(params?.threadId);
      thread.archived = true;
      persist(thread);
      ctx?.emit?.("thread/archived", { threadId: thread.id });
      return {};
    },

    async "thread/unarchive"(params, ctx) {
      const thread = getThread(params?.threadId);
      thread.archived = false;
      persist(thread);
      ctx?.emit?.("thread/unarchived", { threadId: thread.id });
      return { thread: threadShape(thread) };
    },

    async "thread/delete"(params, ctx) {
      const thread = getThread(params?.threadId);
      requireIdle(thread, "delete");
      await thread.engine?.close?.();
      threads.delete(thread.id);
      threadStore.delete(thread.id);
      ctx?.emit?.("thread/deleted", { threadId: thread.id });
      return {};
    },

    async "thread/unsubscribe"(params, ctx) {
      const thread = threads.get(params?.threadId);
      if (ctx) thread?.connection.detach(ctx);
      if (!thread?.engine) return { status: "notLoaded" };
      // A running turn keeps its engine; an idle one is reopened on demand,
      // unless another client is still watching it.
      if (!thread.activeTurn && thread.connection.subscribers().length === 0) {
        await thread.engine.close?.();
        thread.engine = null;
      }
      return { status: "unsubscribed" };
    },
  });
  return handlers;
}

/**
 * Wrappers the engine injects into history that are not things the user said:
 * project instructions, context refreshes, and folded summaries.
 */
function isSynthetic(text) {
  return /^<(project_instructions|context_update|conversation_summary)>/.test(String(text ?? "").trimStart());
}

/** Pull the user's text out of the protocol's input shape. */
/**
 * The images in a turn's input (`-i`, pasted images): `{ path }` for a local
 * file, `{ url }` for an inline data URL. Other references are not carried.
 */
export function imagesOf(input) {
  if (!Array.isArray(input)) return [];
  return input.flatMap((part) => {
    if (part?.type === "localImage" && typeof part.path === "string") return [{ path: part.path }];
    if (part?.type === "image" && typeof part.url === "string") return [{ url: part.url }];
    return [];
  });
}

export function textOf(input) {
  if (typeof input === "string") return input;
  if (Array.isArray(input)) {
    return input
      .map((part) => (typeof part === "string" ? part : part?.text || ""))
      .filter(Boolean)
      .join("\n");
  }
  return String(input?.text || "");
}

/**
 * Listen on `socketPath` and serve the protocol.
 *
 * `forward` is optional: when absent, non-engine methods answer METHOD_NOT_FOUND
 * — useful in tests, wrong in production, where the platform surface has to
 * reach the Rust app-server.
 */
export async function startAppServer({ socketPath, createEngineFor, codexHome, version, sandboxMode, threadStore = null, defaultModel = null, threadMode, resolveModel, onTurnError, sandboxProblem, forward = null, onError = () => {}, onTrace = null, onIdle = null, onRemoteStopped = () => {}, loopback = false, authToken = null }) {
  const handlers = createHandlers({ createEngineFor, codexHome, version, sandboxMode, threadStore, defaultModel, threadMode, resolveModel, onTurnError, sandboxProblem });
  // Ours are unknown to the Rust side: a thread id it would look up is dropped.
  const forwardPlatform = forward
    ? (method, params, ...context) => {
        if (FORWARD_WITHOUT_THREAD.has(method) && params?.threadId) {
          const { threadId: _ours, ...rest } = params;
          return forward(method, rest, ...context);
        }
        return forward(method, params, ...context);
      }
    : null;
  const trace = typeof onTrace === "function" ? onTrace : () => {};
  // Remote Control (unieai-remote-bridge.mjs): browsers become clients of
  // these handlers through a relay. Started when a local client asks; these
  // methods are local only, a browser can call none of them.
  let remote = null;
  const remoteBridge = () => (remote ??= createRemoteBridge({ handlers, codexHome, version, log: trace, onStopped: onRemoteStopped }));
  Object.assign(handlers, {
    "unieai/remote/start": (params) => remoteBridge().start(params ?? {}),
    "unieai/remote/stop": async () => (remote ? remote.stop() : { running: false }),
    "unieai/remote/status": async () => remoteBridge().status(),
    "unieai/remote/devices": async () => remoteBridge().devices(),
    "unieai/remote/revoke": async (params) => remoteBridge().revoke(params ?? {}),
  });
  // `/cloud` and `unieai cloud` (unieai-cloud-client.mjs). Local only, like the above.
  const cloud = createCloudClient({ uacDir: join(codexHome, "uac"), threadCwd: (id) => threadStore?.get(id)?.cwd ?? null, log: trace });
  // A phone asks through the bridge, which lets through these three.
  handlers["unieai/cloud/preview"] = (params) => cloud.remote.preview({ threadId: params?.threadId });
  handlers["unieai/cloud/send"] = async (params) => cloud.remote.send({ threadId: params?.threadId, prompt: params?.prompt ?? null });
  handlers["unieai/cloud/status"] = (params) => cloud.remote.status({ threadId: params?.threadId });
  handlers["unieai/cloud/run"] = async (params) => {
    try {
      return await cloud.run({ text: String(params?.text ?? ""), threadId: params?.threadId ?? null, cwd: params?.cwd ?? null });
    } catch (error) {
      // Its message is written for the user.
      if (error instanceof CloudMoveError) throw new RpcError(RPC.INVALID_REQUEST, error.message);
      throw error;
    }
  };
  const dispatch = createDispatcher({ handlers, fallback: forwardPlatform, onError });
  // Full payloads are large; opt in when a client renders something wrong.
  const tracePayloads = Boolean(process.env.UNIEAI_TRACE_PAYLOADS);
  let connections = 0;
  // Notifications that originate on the Rust side (fs/changed, account/updated,
  // mcpServer/startupStatus/updated…) belong to whoever is connected, not to a
  // request. Without somewhere to put them the forwarder simply dropped them.
  const live = new Set();

  const transport = serveJsonOverUnixSocket({
    socketPath,
    loopback,
    authToken,
    onError,
    onConnection: (conn) => {
      // Without this there is no way to tell a client that never connected from
      // one that connected and asked for something we mishandled.
      const connId = ++connections;
      trace(`connection ${connId} opened`);
      live.add(conn);
      // Approvals run the other way: the server asks, the client answers. Ids are
      // ours to allocate and ours to correlate, and they must not collide with
      // the client's — negative numbers keep the two namespaces apart.
      const pending = new Map();
      let nextRequestId = -1;
      const ctx = {
        // Engine progress reaches the client as notifications, which carry no id.
        emit: (method, params) => {
          // Which thread, always: the client runs hidden threads (titles)
          // alongside the visible one, and their traffic interleaves.
          const on = params?.threadId ? ` [${String(params.threadId).slice(0, 8)}]` : "";
          trace(`connection ${connId} ← ${method}${on}${tracePayloads ? ` ${JSON.stringify(params)}` : ""}`);
          return conn.send({ method, params });
        },
        // Set when the connection goes: a thread stops sending to it, and
        // stops counting it as someone who could answer.
        closed: false,
        // `signal` withdraws the question (another client answered it first,
        // see unieai-thread-clients.mjs); `onId` learns the id it went out
        // under, which `serverRequest/resolved` names.
        request: (method, params, { timeoutMs = 0, signal = null, onId = null } = {}) =>
          new Promise((resolve, reject) => {
            const id = nextRequestId--;
            if (ctx.closed) return reject(new Error("the client is gone"));
            // v2 has no `timedOut` decision, and it does not need one: a user
            // who never answered has not approved anything.
            const timer = timeoutMs > 0
              ? setTimeout(() => { pending.delete(id); resolve({ decision: "decline" }); }, timeoutMs)
              : null;
            timer?.unref?.();
            pending.set(id, { resolve, reject, timer });
            signal?.addEventListener("abort", () => {
              if (!pending.delete(id)) return;
              if (timer) clearTimeout(timer);
              const reason = signal.reason;
              reject(reason instanceof Error && reason.name !== "AbortError" ? reason : new Error("answered by another client"));
            }, { once: true });
            onId?.(id);
            if (!conn.send({ id, method, params })) {
              pending.delete(id);
              if (timer) clearTimeout(timer);
              // No client to ask: refuse rather than proceed unapproved.
              resolve({ decision: "decline" });
            }
          }),
      };
      conn.onMessage(async (message) => {
        if (message?.method) {
          // turn/start is where clients differ most (the `input` shape), so its
          // params are worth seeing when something silently does nothing.
          const p = message.params ?? {};
          const detail = message.method === "turn/start"
            ? ` ${JSON.stringify(p).slice(0, 300)}`
            : message.method === "thread/start"
              ? ` ${JSON.stringify({ ephemeral: p.ephemeral, sandbox: p.sandbox, permissions: p.permissions, environments: p.environments })}`
              : "";
          trace(`connection ${connId} → ${message.method}${detail}`);
        }
        // A response to something WE asked — route it to its waiter, not the
        // dispatcher, which only knows about client-initiated traffic.
        if (message?.id !== undefined && pending.has(message.id)) {
          const { resolve, reject, timer } = pending.get(message.id);
          pending.delete(message.id);
          if (timer) clearTimeout(timer);
          if (message.error) reject(new Error(message.error.message || "client refused the request"));
          else resolve(message.result ?? {});
          return;
        }
        const reply = await dispatch(message, ctx);
        if (reply?.error) trace(`connection ${connId} ✗ ${message.method}: ${reply.error.message}`);
        if (reply) conn.send(reply);
      });
      // A dropped connection must not leave a turn waiting on an answer forever.
      conn.onClose(() => {
        live.delete(conn);
        trace(`connection ${connId} closed`);
        // The client this server was started for is gone: whoever owns the
        // process decides whether it stays (see onIdle).
        if (live.size === 0) onIdle?.();
        ctx.closed = true;
        // The threads it watched stop counting it; one it drove waits for
        // the next client to resume it.
        handlers._detach(ctx);
        // A client that left answered nothing: another client watching the
        // thread may still answer, and with nobody left the request fails
        // closed (unieai-thread-clients.mjs).
        for (const { reject, timer } of pending.values()) {
          if (timer) clearTimeout(timer);
          reject(new Error("the client disconnected"));
        }
        pending.clear();
      });
    },
  });

  await transport.listen();
  return {
    /** How many clients are connected right now. */
    connections: () => live.size,
    ...transport,
    /** Browsers may come back at any time while Remote Control is on. */
    remoteRunning: () => Boolean(remote?.status().running),
    /** Turn Remote Control back on if the last server left it on. */
    restoreRemote: () => remoteBridge().restore(),
    // Not part of close(): stopping and handing over call it themselves.
    stopRemote: async () => remote?.close(),
    handlers,
    socketPath,
    /** Push a server-originated notification to every connected client. */
    broadcast(method, params) {
      for (const conn of live) conn.send({ method, params });
    },
  };
}
