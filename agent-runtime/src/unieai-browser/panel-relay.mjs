// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * panel-relay.mjs — the native host's half of the extension's side panel:
 * the panel asks for things by name over the host's stdio, and this module
 * turns each into an app-server call it builds itself.
 *
 * Reachable only from the extension (host.mjs routes `panel_request` frames
 * from stdin here). The host's local socket, where MCP servers connect — and
 * so where a model that read a hostile page could reach — has no route to it.
 *
 * Nothing the panel sends is forwarded as is. Each method in METHODS takes
 * the fields it names, checks them, and builds the app-server params; every
 * other method is refused. In particular the panel never chooses a sandbox,
 * an approval policy or an arbitrary working directory: a thread it starts
 * runs `workspace-write` with `on-request` approvals in a folder that exists,
 * is a directory, is absolute, and is neither the filesystem root nor the
 * home directory; or, when the panel names no folder, in the host's own
 * scratch folder `<home>/browser/workspace` (0700), for tasks that need no
 * project. `folder.browse` opens the system's folder dialog
 * (folder-dialog.mjs), one at a time, with the panel's line saying why (cut
 * to a short plain line), and its answer passes the same check.
 *
 * Two connections to the app server:
 *   driver  threads the panel started (thread/start, turn/start, turn/steer
 *           claim the driver role, which is right: nobody else owns them);
 *   watch   threads started elsewhere (a terminal), subscribed with
 *           `capabilities.unieaiWatchOnly`, so the server never makes this
 *           connection their driver; the relay sends them nothing but
 *           thread/resume, thread/unsubscribe and answers to approvals.
 *           A server from before that capability ignores it and would let
 *           a resume make this connection the driver, taking the client
 *           tools from the terminal; so the watch connection subscribes to
 *           nothing unless the server's `initialize` result confirms it
 *           (`unieaiWatchOnly: true`), and `thread.watch` of another's
 *           thread is refused with `watch_unsupported` otherwise.
 *
 * Lifecycle: a connection opens on the first panel call that needs it. The
 * driver stays while a panel is open, a panel-started turn is running, or an
 * approval waits; 30 s after none of these holds it closes (the server then
 * exits on its own when it has no other client). The watch connection
 * closes as soon as no panel is open. Which threads the panel started, and
 * whether one is running, is kept in `<home>/browser/panel-threads.json`, so
 * a restarted host reconnects and resumes a running one (its approvals reach
 * the browser again).
 *
 * Every frame to the extension stays under the native messaging limit
 * (MAX_HOST_TO_EXTENSION_BYTES): long strings are cut, with `truncated: true`.
 */
import { chmodSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { connectAppServer, AppServerError } from "./app-server-client.mjs";
import { ensureAppServer, signInOf } from "./app-server-start.mjs";
import { BUTTON_MAX, dialogCommand, dialogTitle, readDialogResult, remoteFolder, remoteMounts, runDialog } from "./folder-dialog.mjs";
import { frameBodyLength } from "./native-messaging.mjs";
import { browserHome } from "./paths.mjs";
import { BROWSER_VERSION, MAX_HOST_TO_EXTENSION_BYTES } from "./protocol.mjs";
import { writeJsonAtomic } from "./host.mjs";

/** What a panel-started thread runs under; fixed here, never taken from the panel. */
export const PANEL_SANDBOX = "workspace-write";
export const PANEL_APPROVAL_POLICY = "on-request";
export const EFFORTS = Object.freeze(["none", "minimal", "low", "medium", "high", "xhigh"]);
/** Server requests the panel may be asked, and so may answer. */
export const ANSWERABLE = Object.freeze(["item/commandExecution/requestApproval", "item/fileChange/requestApproval", "item/tool/requestUserInput"]);
const DECISIONS = new Set(["accept", "acceptForSession", "decline", "cancel"]);
/** Notifications a panel renders; the rest (account, MCP status, config) stay here. */
export const FORWARDED_NOTIFICATIONS = Object.freeze([
  "turn/started",
  "turn/completed",
  "turn/plan/updated",
  "item/started",
  "item/completed",
  "item/agentMessage/delta",
  "item/reasoning/textDelta",
  "thread/status/changed",
  "thread/tokenUsage/updated",
  "thread/name/updated",
  "error",
]);
const MAX_TEXT = 200_000;
const MAX_OWNED_KEPT = 200;
const IDLE_CLOSE_MS = 30_000;
const RECONNECT_DELAYS_MS = [1000, 2000, 5000, 10_000, 30_000];

export class PanelError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "PanelError";
    this.code = code;
  }
}
const invalid = (message) => new PanelError("invalid_params", message);

// ---------------------------------------------------------------------------
// Checks and shapes (exported for tests)

/**
 * A folder the user chose, checked: absolute (or under `~`, the user's home),
 * exists, a directory, neither the filesystem root nor the home directory
 * itself. Returns its real path.
 */
export function checkFolder(input, { userHome = homedir(), platform = process.platform } = {}) {
  const p = platform === "win32" ? path.win32 : path.posix;
  if (typeof input !== "string" || !input.trim()) throw invalid("Choose a folder.");
  let given = input.trim();
  // The panel shows folders as ~/…, and people type them that way.
  if (given === "~" || /^~[\\/]/.test(given)) given = p.join(userHome, given.slice(1));
  if (given.length > 4096 || given.includes("\0")) throw invalid("That is not a folder path.");
  if (!p.isAbsolute(given)) throw invalid("Give the folder's full path (it must start at the root of the disk).");
  let real;
  try {
    real = realpathSync.native(given);
  } catch {
    throw new PanelError("folder_not_found", "That folder does not exist.");
  }
  if (!statSync(real).isDirectory()) throw new PanelError("not_a_folder", "That path is a file, not a folder.");
  const normal = p.resolve(real);
  if (p.parse(normal).root === normal) throw new PanelError("folder_refused", "The root of the disk is too broad; choose a project folder.");
  let home = p.resolve(userHome);
  try {
    home = p.resolve(realpathSync.native(userHome));
  } catch {}
  const same = platform === "win32" || platform === "darwin" ? (a, b) => a.toLowerCase() === b.toLowerCase() : (a, b) => a === b;
  if (same(normal, home)) throw new PanelError("folder_refused", "Your home folder is too broad; choose a project folder inside it.");
  return normal;
}

/** A thread as the panel lists it. */
export function threadSummary(thread, { owned = false } = {}) {
  if (!thread || typeof thread !== "object") return null;
  return {
    id: String(thread.id ?? ""),
    preview: String(thread.preview ?? "").slice(0, 200),
    name: thread.name ?? null,
    cwd: thread.cwd ?? null,
    model: thread.model ?? null,
    status: thread.status ?? null,
    createdAt: thread.createdAt ?? null,
    updatedAt: thread.updatedAt ?? null,
    source: thread.source ?? null,
    parentThreadId: thread.parentThreadId ?? null,
    owned,
  };
}

/** A model as the panel offers it. */
export function modelSummary(model) {
  return {
    id: String(model?.id ?? model?.model ?? ""),
    model: String(model?.model ?? model?.id ?? ""),
    displayName: String(model?.displayName ?? model?.model ?? model?.id ?? ""),
    description: typeof model?.description === "string" ? model.description.slice(0, 300) : null,
    isDefault: Boolean(model?.isDefault),
    defaultReasoningEffort: model?.defaultReasoningEffort ?? null,
    supportedReasoningEfforts: Array.isArray(model?.supportedReasoningEfforts)
      ? model.supportedReasoningEfforts.map((entry) => (typeof entry === "string" ? entry : entry?.reasoningEffort)).filter((effort) => EFFORTS.includes(effort))
      : [],
  };
}

/** What an approval or question shows, picked from the server's params. */
export function requestDisplay(method, params) {
  const base = { threadId: params?.threadId ?? null, turnId: params?.turnId ?? null, itemId: params?.itemId ?? null, reason: typeof params?.reason === "string" ? params.reason : null };
  if (method === "item/commandExecution/requestApproval") return { ...base, command: typeof params?.command === "string" ? params.command : null, cwd: params?.cwd ?? null };
  if (method === "item/fileChange/requestApproval") return { ...base, grantRoot: params?.grantRoot ?? null };
  if (method === "item/tool/requestUserInput") {
    const questions = Array.isArray(params?.questions) ? params.questions : [];
    return {
      ...base,
      questions: questions.slice(0, 10).map((question) => ({
        id: String(question?.id ?? ""),
        header: typeof question?.header === "string" ? question.header : null,
        question: typeof question?.question === "string" ? question.question : "",
        isOther: Boolean(question?.isOther),
        options: Array.isArray(question?.options) ? question.options.slice(0, 20).map((option) => ({ label: String(option?.label ?? ""), description: typeof option?.description === "string" ? option.description : null })) : null,
      })),
    };
  }
  return base;
}

/** The answer sent to the server, reduced to what the request allows. */
export function answerFor(method, answer) {
  if (method === "item/tool/requestUserInput") {
    const answers = {};
    for (const [id, entry] of Object.entries(answer?.answers ?? {})) {
      const list = Array.isArray(entry?.answers) ? entry.answers : Array.isArray(entry) ? entry : [];
      answers[String(id)] = { answers: list.filter((text) => typeof text === "string").map((text) => text.slice(0, 10_000)).slice(0, 20) };
    }
    return { answers };
  }
  const decision = typeof answer?.decision === "string" && DECISIONS.has(answer.decision) ? answer.decision : "decline";
  return { decision };
}

/** A turn's input from panel text. */
const textInput = (text) => [{ type: "text", text, text_elements: [] }];

function requireText(value) {
  if (typeof value !== "string" || !value.trim()) throw invalid("Write a message first.");
  if (value.length > MAX_TEXT) throw invalid(`The message is too long (${value.length} characters; at most ${MAX_TEXT}).`);
  return value;
}

const requireThreadId = (value) => {
  if (typeof value !== "string" || !/^[\w.:-]{1,200}$/.test(value)) throw invalid("A threadId is needed.");
  return value;
};

/**
 * `message` cut to fit `maxBytes` as a frame: strings over a limit are
 * shortened (the limit drops until it fits), long arrays keep their newest
 * entries. Adds `truncated: true` when anything was cut; null when even the
 * smallest cut does not fit.
 */
export function fitMessage(message, maxBytes = MAX_HOST_TO_EXTENSION_BYTES) {
  if (frameBodyLength(message) <= maxBytes) return message;
  for (const [stringLimit, arrayLimit] of [[65_536, 500], [16_384, 200], [4096, 100], [1024, 50], [256, 20], [64, 5]]) {
    const cut = (value, depth = 0) => {
      if (typeof value === "string") return value.length > stringLimit ? `${value.slice(0, stringLimit)}… [${value.length - stringLimit} more characters]` : value;
      if (Array.isArray(value)) {
        const kept = value.length > arrayLimit ? value.slice(-arrayLimit) : value;
        return kept.map((entry) => cut(entry, depth + 1));
      }
      if (value && typeof value === "object") {
        if (depth > 40) return null;
        return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, cut(entry, depth + 1)]));
      }
      return value;
    };
    const smaller = cut(message);
    if (smaller && typeof smaller === "object" && !Array.isArray(smaller)) smaller.truncated = true;
    if (frameBodyLength(smaller) <= maxBytes) return smaller;
  }
  return null;
}

// ---------------------------------------------------------------------------
// The store of panel-started threads

export const panelThreadsPath = (home, opts) => path.join(browserHome(home, opts), "panel-threads.json");
/** Where a task with no project folder runs. */
export const scratchFolder = (home, opts) => path.join(browserHome(home, opts), "workspace");

function loadOwned(file) {
  try {
    const data = JSON.parse(readFileSync(file, "utf8"));
    return Array.isArray(data?.threads) ? data.threads.filter((entry) => typeof entry?.id === "string" && typeof entry?.instance === "string") : [];
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// The relay

/**
 * @param {object} options
 * @param {string} options.home
 * @param {(message: object) => boolean} options.send writes one frame to the extension
 * @param {() => string|null} options.instance the connected extension's instance id
 * @param {() => void} [options.onOwnedChange] the set of this browser's panel threads changed
 */
export function createPanelRelay({
  home,
  send,
  instance = () => null,
  onOwnedChange = () => {},
  env = process.env,
  platform = process.platform,
  userHome = homedir(),
  log = () => {},
  ensureServer = (options) => ensureAppServer(options),
  connect = connectAppServer,
  folderDialog = (start, title = null, button = null) => dialogCommand({ platform, env, start, title, button }),
  runFolderDialog = (command, { signal } = {}) => runDialog(command, { env, signal }),
  readMounts = () => (platform === "darwin" ? remoteMounts() : Promise.resolve(null)),
  idleCloseMs = IDLE_CLOSE_MS,
  reconnectDelaysMs = RECONNECT_DELAYS_MS,
  maxFrameBytes = MAX_HOST_TO_EXTENSION_BYTES,
}) {
  const ownedFile = panelThreadsPath(home, { platform });
  /** threadId -> { id, cwd, instance, startedAt, activeTurnId, stopRequested: string[] } */
  const owned = new Map(loadOwned(ownedFile).map((entry) => [entry.id, { ...entry, stopRequested: Array.isArray(entry.stopRequested) ? entry.stopRequested : [] }]));
  const conns = { driver: null, watch: null };
  const connecting = { driver: null, watch: null };
  /** threadId -> "driver" | "watch": which connection is subscribed to it. */
  const subscribed = new Map();
  /** requestId -> { kind, serverId, threadId, method, display } */
  const requests = new Map();
  let requestSeq = 0;
  let panelOpen = false;
  let closed = false;
  /** Panel calls in progress: the driver is not closed under one. */
  let busy = 0;
  let idleTimer = null;
  let reconnectTimer = null;
  let reconnectAttempt = 0;
  let modelIds = null;
  let dialogOpen = false;
  /** Aborts the open dialog: one left behind would outlive the host and answer no one. */
  let dialogAbort = null;
  const scratch = scratchFolder(home, { platform });
  /** The scratch folder, made owner-only; its real path, as the server reports cwds. */
  const ensureScratch = () => {
    mkdirSync(scratch, { recursive: true, mode: 0o700 });
    if (platform !== "win32") chmodSync(scratch, 0o700);
    return realpathSync.native(scratch);
  };
  let scratchReal = null;
  const isScratch = (cwd) => {
    if (typeof cwd !== "string" || !cwd) return false;
    if (!scratchReal) {
      try {
        scratchReal = realpathSync.native(scratch);
      } catch {}
    }
    const same = platform === "win32" || platform === "darwin" ? (a, b) => a.toLowerCase() === b.toLowerCase() : (a, b) => a === b;
    return same(cwd, scratch) || (scratchReal != null && same(cwd, scratchReal));
  };
  /** A thread as listed, with the scratch folder shown as no folder. */
  const listed = (thread, options) => {
    const summary = threadSummary(thread, options);
    if (summary && isScratch(summary.cwd)) summary.cwd = null;
    return summary;
  };
  // watchSupported: whether the server keeps a watching connection from driving (null until a connection says).
  // signedIn and account (studio, rabi, api) say which sign-in command fits; never anything secret.
  const server = { state: "disconnected", error: null, via: null, socketPath: null, ...signInOf(home), watchSupported: null };

  const mine = (entry) => Boolean(entry) && entry.instance === instance();
  const ownedEntry = (threadId) => {
    const entry = owned.get(threadId);
    return mine(entry) ? entry : null;
  };
  const myThreads = () => [...owned.values()].filter(mine);

  const persist = () => {
    const kept = [...owned.values()].sort((a, b) => (b.startedAt ?? "").localeCompare(a.startedAt ?? "")).slice(0, MAX_OWNED_KEPT);
    try {
      writeJsonAtomic(ownedFile, { threads: kept });
    } catch (error) {
      log(`could not write ${ownedFile}: ${error.message}`);
    }
  };

  const emit = (event, data) => {
    if (closed) return;
    const message = fitMessage({ type: "panel_event", event, data }, maxFrameBytes) ?? { type: "panel_event", event, data: { dropped: true, reason: "too large for the browser", threadId: data?.threadId ?? data?.params?.threadId ?? null } };
    send(message);
  };

  const setServer = (patch) => {
    Object.assign(server, patch);
    emit("server", publicServer());
  };
  const publicServer = () => ({ ...server, connected: Boolean(conns.driver?.open), watching: Boolean(conns.watch?.open) });

  const needsDriver = () => panelOpen || busy > 0 || requests.size > 0 || myThreads().some((entry) => entry.activeTurnId);

  const scheduleIdleCheck = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      if (!needsDriver()) closeConnections("idle");
    }, idleCloseMs);
    idleTimer.unref?.();
  };

  const closeConnections = (reason) => {
    for (const kind of ["watch", "driver"]) {
      const conn = conns[kind];
      conns[kind] = null;
      if (conn?.open) {
        conn.intentional = true;
        conn.close(reason);
      }
    }
    subscribed.clear();
    setServer({ state: "disconnected", error: null });
  };

  const dropRequestsOf = (kind) => {
    for (const [requestId, entry] of requests) {
      if (entry.kind !== kind) continue;
      requests.delete(requestId);
      emit("serverRequestResolved", { requestId, threadId: entry.threadId, reason: "disconnected" });
    }
  };

  const onServerRequest = (kind) => ({ id, method, params }) => {
    const conn = conns[kind];
    if (!ANSWERABLE.includes(method)) {
      conn?.respondError(id, -32601, `${method} is not something the browser side panel answers`);
      return;
    }
    const threadId = typeof params?.threadId === "string" ? params.threadId : null;
    const requestId = `r${++requestSeq}`;
    const display = requestDisplay(method, params);
    requests.set(requestId, { kind, serverId: id, threadId, method, display });
    clearTimeout(idleTimer);
    emit("serverRequest", { requestId, method, threadId, owned: Boolean(threadId && ownedEntry(threadId)), ...display });
  };

  const onNotification = (kind) => (method, params) => {
    if (method === "serverRequest/resolved") {
      for (const [requestId, entry] of requests) {
        if (entry.kind === kind && entry.serverId === params?.requestId) {
          requests.delete(requestId);
          emit("serverRequestResolved", { requestId, threadId: entry.threadId, reason: "answered" });
        }
      }
      if (!needsDriver()) scheduleIdleCheck();
      return;
    }
    if (!FORWARDED_NOTIFICATIONS.includes(method)) return;
    const threadId = typeof params?.threadId === "string" ? params.threadId : null;
    const entry = threadId ? ownedEntry(threadId) : null;
    let data = { method, params };
    if (entry && method === "turn/started") {
      entry.activeTurnId = params?.turn?.id ?? params?.turnId ?? entry.activeTurnId;
      persist();
    }
    if (entry && method === "turn/completed") {
      const turnId = params?.turn?.id ?? null;
      // The server reports an interrupted turn as completed: the relay
      // remembers that the panel asked to stop it.
      const stopped = Boolean(turnId && entry.stopRequested.includes(turnId));
      data = { method, params, stoppedByUser: stopped };
      entry.activeTurnId = null;
      entry.stopRequested = entry.stopRequested.filter((id) => id !== turnId);
      persist();
    }
    emit("notification", data);
    if (entry && method === "turn/completed" && !needsDriver()) scheduleIdleCheck();
  };

  const scheduleReconnect = () => {
    if (closed || reconnectTimer || !needsDriver()) return;
    const delay = reconnectDelaysMs[Math.min(reconnectAttempt, reconnectDelaysMs.length - 1)];
    reconnectAttempt++;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      ensureDriver().then(resumeRunning).catch((error) => {
        log(`reconnect failed: ${error.message}`);
        scheduleReconnect();
      });
    }, delay);
    reconnectTimer.unref?.();
  };

  const handleClose = (kind, conn, reason) => {
    const current = conns[kind] === conn;
    if (current) conns[kind] = null;
    if (current) for (const [threadId, which] of subscribed) if (which === kind) subscribed.delete(threadId);
    dropRequestsOf(kind);
    if (closed || conn?.intentional || !current) return;
    if (kind === "driver") {
      setServer({ state: "disconnected", error: { code: "server_disconnected", message: `The connection to UnieAI Code closed (${reason}).` } });
      scheduleReconnect();
    } else {
      emit("server", publicServer());
    }
  };

  const open = (kind) => {
    if (conns[kind]?.open) return Promise.resolve(conns[kind]);
    if (connecting[kind]) return connecting[kind];
    connecting[kind] = (async () => {
      if (closed) throw new PanelError("host_closing", "The browser host is shutting down.");
      if (kind === "driver") setServer({ state: "connecting", error: null, ...signInOf(home) });
      try {
        const ensured = await ensureServer({ home, env, platform, log });
        Object.assign(server, { via: ensured.via, socketPath: ensured.socketPath });
        let self = null;
        const conn = await connect({
          target: ensured.target,
          clientInfo: { name: "unieai-browser-panel", title: "UnieAI Code browser side panel", version: BROWSER_VERSION },
          capabilities: kind === "watch" ? { unieaiWatchOnly: true } : {},
          onNotification: onNotification(kind),
          onRequest: onServerRequest(kind),
          onClose: (reason) => handleClose(kind, self, reason),
          log,
        });
        self = conn;
        if (closed) {
          conn.close("host closing");
          throw new PanelError("host_closing", "The browser host is shutting down.");
        }
        conns[kind] = conn;
        const answered = conn.initializeResult && typeof conn.initializeResult === "object" ? conn.initializeResult : {};
        // A server that knows the capability answers the field on every connection (false on this one); an older one omits it.
        if (kind === "watch") conn.watchConfirmed = answered.unieaiWatchOnly === true;
        server.watchSupported = kind === "watch" ? conn.watchConfirmed : typeof answered.unieaiWatchOnly === "boolean";
        if (kind === "driver") {
          reconnectAttempt = 0;
          // The server's own user agent ("<originator>/<version> ..."), which the panel shows.
          const userAgent = typeof conn.initializeResult?.userAgent === "string" ? conn.initializeResult.userAgent.slice(0, 200) : null;
          setServer({ state: "connected", error: null, userAgent });
        } else {
          emit("server", publicServer());
        }
        return conn;
      } catch (error) {
        if (kind === "driver") setServer({ state: "error", error: { code: error.code ?? "server_error", message: error.message } });
        throw error;
      }
    })().finally(() => {
      connecting[kind] = null;
    });
    return connecting[kind];
  };
  const ensureDriver = () => open("driver");

  /** Subscribe `kind`'s connection to `threadId` (thread/resume without turns). */
  const subscribe = async (threadId, kind) => {
    const conn = await open(kind);
    if (kind === "watch" && !conn.watchConfirmed) {
      if (conns.watch === conn) conns.watch = null;
      conn.intentional = true;
      conn.close("watch-only not supported");
      emit("server", publicServer());
      throw new PanelError("watch_unsupported", "Watching a session started in a terminal needs a newer UnieAI Code. Update it (npm install -g @unieai/code) and open the session again.");
    }
    const resumed = await conn.request("thread/resume", { threadId, excludeTurns: true });
    subscribed.set(threadId, kind);
    return resumed;
  };

  /** After a reconnect: resume panel threads that were running, and settle those that ended meanwhile. */
  const resumeRunning = async () => {
    for (const entry of myThreads()) {
      if (!entry.activeTurnId) continue;
      try {
        const resumed = await subscribe(entry.id, "driver");
        const status = resumed?.thread?.status?.type ?? resumed?.thread?.status ?? null;
        if (status !== "active") {
          const turnId = entry.activeTurnId;
          const stopped = entry.stopRequested.includes(turnId);
          entry.activeTurnId = null;
          entry.stopRequested = [];
          persist();
          emit("notification", { method: "turn/completed", params: { threadId: entry.id, turn: { id: turnId, status: "unknown" } }, stoppedByUser: stopped, synthetic: true });
        }
      } catch (error) {
        log(`could not resume ${entry.id}: ${error.message}`);
      }
    }
    if (!needsDriver()) scheduleIdleCheck();
  };

  const requireOwned = (threadId) => {
    const entry = ownedEntry(requireThreadId(threadId));
    if (!entry) throw new PanelError("not_panel_thread", "This session was not started from this browser's side panel; the panel can watch it and answer its approvals, but not type into it or stop it.");
    return entry;
  };

  /** The driver connection, subscribed to the owned thread (after a reconnect the subscription is gone). */
  const driverFor = async (entry) => {
    const conn = await ensureDriver();
    if (subscribed.get(entry.id) !== "driver") await subscribe(entry.id, "driver");
    return conn;
  };

  /**
   * Where the dialog opens: the page's folder (the last one chosen) when it
   * passes the check and is on a local disk, else the user's home. The only
   * thing taken from the page. A network or automounted folder is refused
   * before anything touches it: listing one makes macOS ask for access to
   * network volumes, and the dialog would otherwise reopen wherever it was.
   */
  const dialogStart = async (given) => {
    const mounts = await readMounts().catch(() => null);
    const p = platform === "win32" ? path.win32 : path.posix;
    const local = (folder) => !remoteFolder(folder, { platform, mounts });
    if (typeof given === "string" && given.trim()) {
      const typed = given.trim();
      const expanded = typed === "~" || /^~[\\/]/.test(typed) ? p.join(userHome, typed.slice(1)) : typed;
      if (local(expanded)) {
        try {
          const real = checkFolder(typed, { userHome, platform });
          if (local(real)) return real;
        } catch {}
      }
    }
    try {
      if (local(userHome) && statSync(userHome).isDirectory()) return userHome;
    } catch {}
    return null;
  };

  // --- The allow-list: every method the panel may call ----------------------

  const METHODS = {
    async state() {
      // Read again on every ask: the panel polls this while it says the user is signed out.
      Object.assign(server, signInOf(home));
      return {
        server: publicServer(),
        panelOpen,
        threads: myThreads().map((entry) => ({ id: entry.id, cwd: entry.cwd, startedAt: entry.startedAt, activeTurnId: entry.activeTurnId ?? null, subscribed: subscribed.get(entry.id) ?? null })),
        watching: [...subscribed].filter(([, kind]) => kind === "watch").map(([threadId]) => threadId),
        requests: [...requests].map(([requestId, entry]) => ({ requestId, method: entry.method, threadId: entry.threadId, owned: Boolean(entry.threadId && ownedEntry(entry.threadId)), ...entry.display })),
        sandbox: PANEL_SANDBOX,
        approvalPolicy: PANEL_APPROVAL_POLICY,
        folderDialog: Boolean(folderDialog(null)),
      };
    },

    async connect() {
      await ensureDriver();
      await resumeRunning();
      return METHODS.state();
    },

    async presence(params) {
      panelOpen = params?.open === true;
      if (!panelOpen) {
        const watch = conns.watch;
        conns.watch = null;
        for (const [threadId, kind] of subscribed) if (kind === "watch") subscribed.delete(threadId);
        if (watch?.open) {
          watch.intentional = true;
          watch.close("no panel open");
        }
        if (!needsDriver()) scheduleIdleCheck();
      } else {
        clearTimeout(idleTimer);
      }
      return { panelOpen };
    },

    async "threads.list"(params) {
      const conn = await ensureDriver();
      const limit = Math.max(1, Math.min(Number.isInteger(params?.limit) ? params.limit : 25, 50));
      const query = { limit, sortKey: "updated_at" };
      if (typeof params?.cursor === "string" && /^\d{1,9}$/.test(params.cursor)) query.cursor = params.cursor;
      if (typeof params?.searchTerm === "string" && params.searchTerm.trim()) query.searchTerm = params.searchTerm.trim().slice(0, 200);
      const listedPage = await conn.request("thread/list", query);
      const data = (listedPage?.data ?? []).map((thread) => listed(thread, { owned: Boolean(ownedEntry(thread?.id)) })).filter(Boolean);
      const recentCwds = [...new Set(data.map((thread) => thread.cwd).filter((cwd) => typeof cwd === "string" && cwd))];
      return { data, nextCursor: listedPage?.nextCursor ?? null, recentCwds };
    },

    async "models.list"() {
      const conn = await ensureDriver();
      let listed;
      try {
        listed = await conn.request("model/list", { limit: 100 });
      } catch (error) {
        return { data: [], error: { code: error.code ?? "server_error", message: error.message } };
      }
      const data = (listed?.data ?? []).filter((model) => !model?.hidden).map(modelSummary).filter((model) => model.id);
      modelIds = new Set(data.flatMap((model) => [model.id, model.model]));
      return { data };
    },

    async "folder.check"(params) {
      return { path: checkFolder(params?.path, { userHome, platform }) };
    },

    async "folder.browse"(params) {
      if (!folderDialog(null)) throw new PanelError("dialog_unavailable", "This computer has no folder dialog the browser can open; type the folder's path instead.");
      if (dialogOpen) throw new PanelError("dialog_open", "The folder dialog is already open.");
      dialogOpen = true;
      dialogAbort = new AbortController();
      let outcome;
      try {
        // The line saying why the dialog opened and the button's label are the page's text: cut to short, plain lines.
        const command = folderDialog(await dialogStart(params?.start), dialogTitle(params?.title), dialogTitle(params?.button, BUTTON_MAX));
        outcome = readDialogResult(command.kind, await runFolderDialog(command, { signal: dialogAbort.signal }));
      } finally {
        dialogOpen = false;
        dialogAbort = null;
      }
      if (outcome.unavailable) throw new PanelError("dialog_unavailable", "This computer has no folder dialog the browser can open; type the folder's path instead.");
      if (outcome.error) {
        log(`folder dialog failed: ${outcome.error}`);
        throw new PanelError("dialog_failed", `The folder dialog did not open: ${outcome.error}`);
      }
      if (outcome.cancelled) return { cancelled: true };
      return { path: checkFolder(outcome.path, { userHome, platform }) };
    },

    async "thread.start"(params) {
      const myInstance = instance();
      if (!myInstance) throw new PanelError("extension_too_old", "Reload the UnieAI Code extension: this version cannot start sessions.");
      // No folder: the host's scratch folder, for a task about pages rather than a project.
      const scratchTask = params?.cwd === undefined || params?.cwd === null || params?.cwd === "";
      const cwd = scratchTask ? ensureScratch() : checkFolder(params?.cwd, { userHome, platform });
      const request = { cwd, sandbox: PANEL_SANDBOX, approvalPolicy: PANEL_APPROVAL_POLICY };
      if (params?.model !== undefined && params?.model !== null) {
        if (typeof params.model !== "string" || !/^[\w.:/@+-]{1,200}$/.test(params.model)) throw invalid("That is not a model name.");
        if (modelIds && !modelIds.has(params.model)) throw invalid(`This account does not offer ${params.model}.`);
        request.model = params.model;
      }
      if (params?.effort !== undefined && params?.effort !== null) {
        if (!EFFORTS.includes(params.effort)) throw invalid(`effort is one of ${EFFORTS.join(", ")}.`);
        request.effort = params.effort;
      }
      const conn = await ensureDriver();
      const started = await conn.request("thread/start", request);
      const threadId = started?.thread?.id;
      if (typeof threadId !== "string") throw new PanelError("server_error", "The app server started no thread.");
      owned.set(threadId, { id: threadId, cwd, instance: myInstance, startedAt: new Date().toISOString(), activeTurnId: null, stopRequested: [] });
      subscribed.set(threadId, "driver");
      persist();
      onOwnedChange();
      return {
        thread: listed(started.thread, { owned: true }),
        cwd: scratchTask ? null : started.cwd ?? cwd,
        model: started.model ?? null,
        reasoningEffort: started.reasoningEffort ?? null,
        sandbox: PANEL_SANDBOX,
        approvalPolicy: PANEL_APPROVAL_POLICY,
      };
    },

    async "turn.start"(params) {
      const entry = requireOwned(params?.threadId);
      const text = requireText(params?.text);
      const conn = await driverFor(entry);
      const started = await conn.request("turn/start", { threadId: entry.id, input: textInput(text) });
      const turnId = started?.turn?.id ?? null;
      if (turnId) {
        entry.activeTurnId = turnId;
        persist();
      }
      return { turnId };
    },

    async "turn.steer"(params) {
      const entry = requireOwned(params?.threadId);
      const text = requireText(params?.text);
      const conn = await driverFor(entry);
      const request = { threadId: entry.id, input: textInput(text) };
      if (typeof params?.expectedTurnId === "string") request.expectedTurnId = params.expectedTurnId;
      const steered = await conn.request("turn/steer", request);
      return { turnId: steered?.turnId ?? steered?.turn?.id ?? entry.activeTurnId ?? null };
    },

    async "turn.interrupt"(params) {
      const entry = requireOwned(params?.threadId);
      const turnId = typeof params?.turnId === "string" ? params.turnId : entry.activeTurnId;
      if (!turnId) return { interrupted: false };
      if (!entry.stopRequested.includes(turnId)) entry.stopRequested.push(turnId);
      persist();
      const conn = await driverFor(entry);
      await conn.request("turn/interrupt", { threadId: entry.id, turnId });
      return { interrupted: true, turnId };
    },

    async "thread.watch"(params) {
      const threadId = requireThreadId(params?.threadId);
      const entry = ownedEntry(threadId);
      // A thread started elsewhere is watched on the watch connection only.
      const kind = entry ? "driver" : "watch";
      if (kind === "watch" && !panelOpen) throw new PanelError("panel_closed", "Open the side panel to watch a session.");
      const resumed = await subscribe(threadId, kind);
      return {
        thread: listed(resumed?.thread, { owned: Boolean(entry) }),
        model: resumed?.model ?? null,
        reasoningEffort: resumed?.reasoningEffort ?? null,
        approvalPolicy: resumed?.approvalPolicy ?? null,
        sandbox: resumed?.sandbox ?? null,
        owned: Boolean(entry),
        activeTurnId: entry?.activeTurnId ?? null,
      };
    },

    async "thread.unwatch"(params) {
      const threadId = requireThreadId(params?.threadId);
      const kind = subscribed.get(threadId);
      if (!kind) return { unsubscribed: false };
      // A panel thread that is running stays subscribed: its approvals must reach the browser.
      if (kind === "driver" && ownedEntry(threadId)?.activeTurnId) return { unsubscribed: false, running: true };
      subscribed.delete(threadId);
      await conns[kind]?.request("thread/unsubscribe", { threadId }).catch(() => {});
      return { unsubscribed: true };
    },

    async "turns.list"(params) {
      const threadId = requireThreadId(params?.threadId);
      const conn = await ensureDriver();
      const query = { threadId, limit: Math.max(1, Math.min(Number.isInteger(params?.limit) ? params.limit : 10, 20)), sortDirection: "desc", itemsView: "full" };
      if (typeof params?.cursor === "string" && params.cursor.length <= 200) query.cursor = params.cursor;
      const page = await conn.request("thread/turns/list", query);
      return { data: Array.isArray(page?.data) ? page.data : [], nextCursor: page?.nextCursor ?? null };
    },

    async answer(params) {
      const requestId = typeof params?.requestId === "string" ? params.requestId : null;
      const entry = requestId ? requests.get(requestId) : null;
      if (!entry) return { answered: false };
      const conn = conns[entry.kind];
      if (!conn?.open) {
        requests.delete(requestId);
        return { answered: false };
      }
      requests.delete(requestId);
      conn.respond(entry.serverId, answerFor(entry.method, params));
      emit("serverRequestResolved", { requestId, threadId: entry.threadId, reason: "answered" });
      if (!needsDriver()) scheduleIdleCheck();
      return { answered: true };
    },
  };

  const respond = (id, payload) => {
    const message = fitMessage({ type: "panel_response", id, ...payload }, maxFrameBytes) ?? { type: "panel_response", id, error: { code: "too_large", message: "The answer is too large for the browser; ask for a smaller page." } };
    send(message);
  };

  return {
    /** Methods the panel may call, by name. */
    methods: Object.freeze(Object.keys(METHODS)),

    /** A `panel_request` from the extension. */
    async handle(message) {
      const id = message?.id;
      if (typeof id !== "number" && typeof id !== "string") return;
      const method = typeof message?.method === "string" ? message.method : "";
      const handler = Object.hasOwn(METHODS, method) ? METHODS[method] : null;
      if (!handler) {
        respond(id, { error: { code: "method_not_allowed", message: `The side panel cannot call ${method || "that"}.` } });
        return;
      }
      busy++;
      clearTimeout(idleTimer);
      try {
        const params = message.params && typeof message.params === "object" && !Array.isArray(message.params) ? message.params : {};
        respond(id, { result: (await handler(params)) ?? {} });
      } catch (error) {
        const code = error instanceof PanelError || error instanceof AppServerError ? error.code : "internal";
        if (code === "internal") log(`panel ${method} failed: ${error?.stack ?? error}`);
        respond(id, { error: { code, message: String(error?.message ?? error) } });
      } finally {
        busy--;
        if (!closed && !needsDriver() && conns.driver) scheduleIdleCheck();
      }
    },

    /** Called once the extension said hello: resume panel threads that were running before a restart. */
    start() {
      if (myThreads().some((entry) => entry.activeTurnId)) {
        ensureDriver()
          .then(resumeRunning)
          .catch((error) => {
            log(`could not reconnect for running panel threads: ${error.message}`);
            scheduleReconnect();
          });
      }
    },

    /** Panel-started threads of the connected browser. */
    ownedThreads: () => myThreads().map((entry) => entry.id),

    /** For tests. */
    get connections() {
      return { driver: conns.driver, watch: conns.watch };
    },

    close() {
      closed = true;
      dialogAbort?.abort();
      clearTimeout(idleTimer);
      clearTimeout(reconnectTimer);
      for (const kind of ["watch", "driver"]) {
        const conn = conns[kind];
        conns[kind] = null;
        if (conn?.open) {
          conn.intentional = true;
          conn.close("host closing");
        }
      }
    },
  };
}
