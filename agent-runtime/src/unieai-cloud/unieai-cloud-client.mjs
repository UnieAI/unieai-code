// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * unieai-cloud-client.mjs — `/cloud` and `unieai cloud`: send a conversation
 * and its project to the user's Rabi workspace, and take the result back
 * (docs/unieai/move-to-cloud-design.md).
 *
 * Nothing is packed or sent before Rabi has said that it takes moves from
 * this account. What is remembered of a move (`<uacDir>/cloud-moves/<id>.json`)
 * is what bringing its result back needs; the package is deleted once sent.
 */
import { createHash, randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { ArtifactsError, resolveAccount } from "../unieai-rabi/unieai-artifacts-core.mjs";
import { packForCloud } from "./unieai-cloud-package.mjs";
import { CloudMoveError, RESULT_FILE, inspectProject, pullResult } from "./unieai-cloud-project.mjs";

const ROUTE = "/api/agent-next/cloud-move";
const PART_BYTES = 1024 * 1024;
const MAX_CONVERSATION_BYTES = 32 * 1024 * 1024;
const MAX_RESULT_BYTES = 100 * 1024 * 1024;
const MAX_PROMPT = 20_000;
/** Rabi has a move on record within seconds; after this it never got it. */
const LOST_MS = 2 * 60_000;
const MOVE_ID = /^[A-Za-z0-9_-]{16,64}$/;
const SIGN_IN = "Run `unieai login --rabi`, then try again.";
const NOT_OPEN = "Rabi has not opened moving to the cloud yet. Nothing was sent.";

const REASONS = {
  too_large: "The package is too large for Rabi.",
  damaged: "The package arrived damaged. Try again.",
  upload_missing: "Part of the upload was lost. Try again.",
  invalid_package: "Rabi could not read the package. Update UnieAI Code, then try again.",
  invalid_prompt: "The text after `/cloud send` is too long.",
  conversation_refused: "Rabi cannot continue this kind of conversation (a subagent's, a fork, or one from another version).",
  engine_unavailable: "Rabi could not open a conversation just now. Check your plan's remaining usage, or try again later.",
  sandbox_unavailable: "Rabi's cloud workspace is not available just now. Try again later.",
  busy: "Rabi is still working on it. Wait until it has finished, then try again.",
  project_gone: "The project is no longer in the cloud workspace, so there is nothing to bring back.",
  upload_parts_busy: "Too many uploads from this account are unfinished. Try again in an hour.",
};

const sleepFor = (ms) => new Promise((done) => setTimeout(done, ms));
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** At most `max` names; the rest as a number. */
const names = (list, max = 8) => list.slice(0, max).join(", ") + (list.length > max ? ` and ${list.length - max} more` : "");

export function createCloudClient({ uacDir, threadCwd = () => null, account = () => resolveAccount(), fetchImpl = fetch, sleep = sleepFor, now = Date.now, waitMs = 10 * 60_000, log = () => {} }) {
  const movesDir = join(uacDir, "cloud-moves");
  let sending = false;
  /** What a move started from a phone came to before Rabi had it on record, by conversation. */
  const remoteSends = new Map();

  const signedIn = () => {
    try {
      return account();
    } catch (error) {
      if (!(error instanceof ArtifactsError)) throw error;
      throw new CloudMoveError("not_signed_in", `Moving to the cloud needs a Rabi sign-in on this computer. ${SIGN_IN}`);
    }
  };

  /** One request. Connection failures, 429 and 5xx are tried again when `retry` says it is safe. */
  async function ask(who, method, query, { body, json, retry = true, timeoutMs = 120_000, raw = false } = {}) {
    for (let attempt = 0; ; attempt++) {
      let response = null;
      try {
        response = await fetchImpl(`${who.baseUrl}${ROUTE}${query}`, {
          method,
          // A redirect would carry the key and the project to another place.
          redirect: "error",
          headers: { authorization: `Bearer ${who.apiKey}`, ...(json ? { "content-type": "application/json" } : body ? { "content-type": "application/octet-stream" } : {}) },
          body: json ? JSON.stringify(json) : body,
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (raw && response.ok) return response;
        const text = await response.text();
        if (response.ok) return JSON.parse(text);
        let answer = null;
        try { answer = JSON.parse(text); } catch { /* said by its status */ }
        if (!retry || attempt >= 3 || (response.status < 500 && response.status !== 429)) throw refusal(response.status, answer);
      } catch (error) {
        if (error instanceof CloudMoveError) throw error;
        if (!retry || attempt >= 3) throw new CloudMoveError("network", `Could not reach ${who.baseUrl}. Check the connection, then try again.`);
      }
      await sleep(1000 * 2 ** attempt);
    }
  }

  function refusal(status, answer) {
    const code = String(answer?.code ?? answer?.error ?? `http_${status}`);
    if (code === "feature_disabled" || (status === 404 && code !== "not_found")) return new CloudMoveError("not_open", NOT_OPEN);
    if (code === "insufficient_scope") {
      return new CloudMoveError("no_permission", `This computer's Rabi sign-in may not move projects to the cloud. If Rabi has opened it for you, sign in again: ${SIGN_IN}`);
    }
    if (status === 401) return new CloudMoveError("not_signed_in", `Rabi no longer accepts this computer's sign-in. ${SIGN_IN}`);
    return new CloudMoveError(code, REASONS[code] ?? (status === 404 ? "Rabi does not have this move." : `Rabi answered with an error (${status}). Try again later.`));
  }

  /** Whether Rabi takes moves from this account: asks about a move that cannot exist. */
  async function checkOpen(who) {
    try {
      await ask(who, "GET", `?moveId=${randomBytes(18).toString("base64url")}`);
    } catch (error) {
      if (error.code !== "not_found") throw error;
    }
  }

  async function upload(who, path, bytes, prefix) {
    const count = Math.ceil(bytes / PART_BYTES);
    const id = `${prefix}_${randomBytes(18).toString("base64url")}`;
    const file = await open(path, "r");
    try {
      let next = 0;
      const send = async () => {
        while (next < count) {
          const index = next++;
          const part = Buffer.alloc(Math.min(PART_BYTES, bytes - index * PART_BYTES));
          for (let at = 0; at < part.length; ) {
            const { bytesRead } = await file.read(part, at, part.length - at, index * PART_BYTES + at);
            if (bytesRead === 0) throw new CloudMoveError("damaged", "The package changed while it was being sent. Try again.");
            at += bytesRead;
          }
          await ask(who, "POST", `/parts?id=${id}&index=${index}&count=${count}`, { body: part });
        }
      };
      const lanes = await Promise.allSettled(Array.from({ length: Math.min(3, count) }, () => send().catch((error) => { next = count; throw error; })));
      const failed = lanes.find((lane) => lane.status === "rejected");
      if (failed) throw failed.reason;
    } finally {
      await file.close();
    }
    return { id, count };
  }

  async function remember(move) {
    await mkdir(movesDir, { recursive: true, mode: 0o700 });
    const path = join(movesDir, `${move.moveId}.json`);
    await writeFile(`${path}.tmp`, JSON.stringify(move, null, 2), { mode: 0o600 });
    await rename(`${path}.tmp`, path);
  }

  async function moves() {
    const found = [];
    for (const name of await readdir(movesDir).catch(() => [])) {
      if (!name.endsWith(".json") || !MOVE_ID.test(name.slice(0, -5))) continue;
      try { found.push(JSON.parse(await readFile(join(movesDir, name), "utf8"))); } catch { log(`cloud: ${name} is not readable`); }
    }
    return found.sort((a, b) => b.createdAt - a.createdAt);
  }

  const rootOf = async (cwd) => {
    try {
      const { stdout } = await promisify(execFile)("git", ["rev-parse", "--show-toplevel"], { cwd });
      return await realpath(stdout.trimEnd());
    } catch {
      return null;
    }
  };

  async function pick({ moveId, cwd }) {
    const all = await moves();
    if (moveId) {
      const found = all.find((move) => move.moveId === moveId);
      if (!found) throw new CloudMoveError("unknown_move", "This computer has no move with that id. `unieai cloud status` lists them.");
      return found;
    }
    const root = await rootOf(cwd);
    const found = root && all.find((move) => move.root === root && move.state !== "failed");
    if (!found) throw new CloudMoveError("unknown_move", "This project has not been moved to the cloud from this computer.");
    return found;
  }

  /** The account a move went to: the same site and person, whatever this computer is signed in to now. */
  const accountOf = (move) => {
    const who = signedIn();
    if (who.account !== move.account) throw new CloudMoveError("other_account", "This project was moved with another Rabi sign-in. Sign in with that one (`unieai login --rabi`), then try again.");
    return who;
  };
  const link = (move) => `${move.baseUrl}/c/${encodeURIComponent(move.sessionId)}`;

  /** What a move came to, as Rabi knows it now. */
  async function refresh(who, move) {
    const status = await ask(who, "GET", `?moveId=${move.moveId}`);
    const next = { ...move, state: status.state, work: status.work ?? null, ...(status.sessionId ? { sessionId: status.sessionId, folder: status.folder } : {}), ...(status.state === "failed" ? { reason: status.reason } : {}) };
    await remember(next);
    return { move: next, work: status.work ?? null };
  }

  const failedText = (move) => `The move did not finish. ${REASONS[move.reason] ?? "Rabi could not set the project up."} Your project here is unchanged.`;
  const readyLines = (move, work) => [
    `${move.project.name} is in the cloud: ${link(move)}`,
    ...(work?.started ? ["Rabi is continuing the work there."] : work ? ["The project is there, but the work did not start. Open the link and send the message yourself."] : ["Open the link to continue there."]),
    "Bring the result back as a new branch with `/cloud pull` or `unieai cloud pull`.",
  ];

  async function look(threadId) {
    const cwd = threadCwd(threadId);
    if (!cwd) throw new CloudMoveError("no_conversation", "This conversation has nothing to move yet. Send a message first.");
    await checkOpen(signedIn());
    return inspectProject({ cwd });
  }

  async function preview({ threadId }) {
    const found = await look(threadId);
    return [
      `Moving ${found.name} to your Rabi workspace would send:`,
      `- this conversation, including what its commands printed`,
      `- the project's Git history${found.branch ? ` (branch ${found.branch})` : ""}`,
      ...(found.changed.length ? [`- ${plural(found.changed.length, "uncommitted change")}: ${names(found.changed)}`] : []),
      ...(found.untracked.length ? [`- ${plural(found.untracked.length, "new file")}: ${names(found.untracked)}`] : []),
      ...(found.committedSecrets.length ? [`Warning: already committed, so they go along: ${names(found.committedSecrets)}`] : []),
      ...(found.excluded.length ? [`Stays on this computer: ${names(found.excluded.map(({ path }) => path))}`] : []),
      "Files ignored by Git stay too. Nothing has been sent.",
      "To move it: `/cloud send`, or `/cloud send <what to do next>` to have Rabi continue right away.",
    ];
  }

  async function send({ threadId, prompt }) {
    if (sending) throw new CloudMoveError("busy", "Another move from this computer is still being sent. Wait for it to finish.");
    sending = true;
    let work = null;
    try {
      const cwd = threadCwd(threadId);
      if (!cwd) throw new CloudMoveError("no_conversation", "This conversation has nothing to move yet. Send a message first.");
      if (prompt && prompt.length > MAX_PROMPT) throw new CloudMoveError("invalid_prompt", REASONS.invalid_prompt);
      const who = signedIn();
      await checkOpen(who);
      await mkdir(movesDir, { recursive: true, mode: 0o700 });
      work = await mkdtemp(join(movesDir, "sending-"));
      const packDir = join(work, "pack");
      const { manifest } = await packForCloud({ cwd, uacDir, threadId, outDir: packDir });
      if (manifest.conversation.bytes > MAX_CONVERSATION_BYTES) throw new CloudMoveError("too_large", "This conversation is too long to move. Start a new one with `/new`, then move that.");
      const bundle = await upload(who, join(packDir, manifest.project.bundle.file), manifest.project.bundle.bytes, "up");
      const conversation = await upload(who, join(packDir, manifest.conversation.file), manifest.conversation.bytes, "body");
      let move = { moveId: randomBytes(18).toString("base64url"), createdAt: now(), state: "receiving", baseUrl: who.baseUrl, account: who.account, root: (await rootOf(cwd)) ?? cwd, threadId, project: manifest.project };
      // Before asking: an answer that is lost must not lose the move.
      await remember(move);
      try {
        await ask(who, "POST", "", { retry: false, json: { moveId: move.moveId, manifest, conversation, bundle, ...(prompt ? { prompt } : {}) } });
      } catch (error) {
        // The answer was lost, perhaps not the move: what follows finds out.
        if (error.code !== "network" && !/^http_5/.test(error.code)) {
          await remember({ ...move, state: "failed", reason: error.code });
          throw error;
        }
      }
      const asked = now();
      for (let found = false; ; ) {
        await sleep(2000);
        let answer = null;
        // Not there yet: Rabi answers the request before it writes anything down.
        try { answer = await refresh(who, move); } catch (error) { if (error.code !== "not_found" && error.code !== "network") throw error; }
        if (answer) { move = answer.move; found = true; }
        if (!found && now() - asked > LOST_MS) {
          await remember({ ...move, state: "failed", reason: "move_failed" });
          throw new CloudMoveError("network", "Rabi did not receive the move. Check the connection, then try again. Your project here is unchanged.");
        }
        if (move.state === "failed") throw new CloudMoveError("move_failed", failedText(move));
        // `work` is written just after "ready": ask once more rather than say nothing of it.
        if (move.state === "ready") {
          for (let i = 0; prompt && !answer.work && i < 15; i++) { await sleep(2000); answer = await refresh(who, move).catch(() => answer); }
          return readyLines(move, answer.work);
        }
        if (now() - asked > waitMs) return ["Rabi is still setting the project up. `/cloud status` says when it is ready."];
      }
    } finally {
      sending = false;
      if (work) await rm(work, { recursive: true, force: true });
    }
  }

  async function status({ cwd, moveId }) {
    const all = moveId ? [await pick({ moveId })] : await moves();
    if (all.length === 0) return ["Nothing has been moved to the cloud from this computer."];
    const root = moveId ? null : await rootOf(cwd);
    const shown = (root && all.some((move) => move.root === root) ? all.filter((move) => move.root === root) : all).slice(0, 5);
    const lines = [];
    for (const stored of shown) {
      let move = stored, note = "";
      if (stored.state === "receiving") {
        try { move = (await refresh(accountOf(stored), stored)).move; } catch (error) { note = ` (${error.message})`; }
      }
      const state = move.state === "ready" ? link(move) : move.state === "failed" ? failedText(move) : "being set up";
      lines.push(`${new Date(move.createdAt).toISOString().slice(0, 16).replace("T", " ")} UTC  ${move.project.name}  ${state}${note}`, `  id ${move.moveId}`);
    }
    return lines;
  }

  async function pull({ cwd, moveId }) {
    let move = await pick({ moveId, cwd });
    const who = accountOf(move);
    if (move.state === "receiving") move = (await refresh(who, move)).move;
    if (move.state === "failed") throw new CloudMoveError("move_failed", failedText(move));
    if (move.state !== "ready") throw new CloudMoveError("busy", "Rabi is still setting the project up. Try again in a minute.");
    const packed = await ask(who, "POST", `/result?moveId=${move.moveId}`, { timeoutMs: 300_000 });
    if (!packed.changed) return ["Nothing has changed in the cloud since the project was moved."];
    if (!(packed.bytes > 0 && packed.bytes <= MAX_RESULT_BYTES)) throw new CloudMoveError("too_large", "The result is too large to bring back.");
    const packDir = await mkdtemp(join(movesDir, "pulling-"));
    try {
      const response = await ask(who, "GET", `/result?moveId=${move.moveId}`, { raw: true, timeoutMs: 600_000 });
      let size = 0;
      const hash = createHash("sha256");
      await pipeline(Readable.fromWeb(response.body), async function* (source) {
        for await (const chunk of source) {
          size += chunk.length;
          if (size > packed.bytes) throw new CloudMoveError("damaged", "The result is not the one Rabi described. Try again.");
          hash.update(chunk);
          yield chunk;
        }
      }, createWriteStream(join(packDir, RESULT_FILE), { mode: 0o600 })).catch((error) => {
        throw error instanceof CloudMoveError ? error : new CloudMoveError("network", "The download was cut off. Try again.");
      });
      if (size !== packed.bytes || hash.digest("hex") !== packed.sha256) throw new CloudMoveError("damaged", "The result arrived damaged. Nothing was changed; try again.");
      const result = { changed: true, tip: packed.tip, bundle: { file: RESULT_FILE, bytes: packed.bytes, sha256: packed.sha256 } };
      const base = `cloud/${move.moveId.replace(/[^A-Za-z0-9]/g, "").slice(0, 8).toLowerCase() || "result"}`;
      for (let n = 1; ; n++) {
        const branch = n === 1 ? base : `${base}-${n}`;
        try {
          await pullResult({ cwd, packDir, project: move.project, result, branch });
          return [
            `The work from the cloud is on the new branch ${branch}. Your files and other branches are unchanged.`,
            `See it with \`git diff HEAD...${branch}\`; take it with \`git merge ${branch}\`.`,
            ...(packed.leftOut > 0 ? [`${plural(packed.leftOut, "file")} that may hold credentials stayed in the cloud.`] : []),
          ];
        } catch (error) {
          if (error.code !== "branch_exists" || n >= 50) throw error;
        }
      }
    } finally {
      await rm(packDir, { recursive: true, force: true });
    }
  }

  /** At most `max` names of a list, and how long it is: a phone shows some, and the connection carries less. */
  const some = (list, max = 50) => ({ count: list.length, names: list.slice(0, max) });
  const problem = (error) => ({ code: error instanceof CloudMoveError ? error.code : "failed", message: error instanceof CloudMoveError ? error.message : "The project could not be moved. Look at UnieAI Code on your computer." });

  return {
    /**
     * For a paired phone (unieai-remote-bridge.mjs): the same move, as data to
     * show in its language. It names a conversation and nothing else; where
     * the project is comes from that conversation, and the account from this
     * computer's sign-in.
     */
    remote: {
      async preview({ threadId }) {
        try {
          const found = await look(threadId);
          return { ok: true, name: found.name, branch: found.branch, changed: some(found.changed), untracked: some(found.untracked), committedSecrets: some(found.committedSecrets), staying: some(found.excluded.map(({ path }) => path)) };
        } catch (error) {
          return { ok: false, error: problem(error) };
        }
      },
      /** Starts and returns: a phone may be gone long before a project has been sent. */
      send({ threadId, prompt }) {
        const known = remoteSends.get(threadId);
        if (known?.state === "sending") return { state: "sending" };
        const entry = { state: "sending" };
        remoteSends.set(threadId, entry);
        send({ threadId, prompt: prompt?.trim() || null }).then(
          () => remoteSends.delete(threadId),
          (error) => {
            log(`cloud: a move from a phone failed: ${error?.message ?? error}`);
            Object.assign(entry, { state: "failed", error: problem(error) });
          },
        );
        return { state: "sending" };
      },
      /** `none` when this conversation was never moved from here. */
      async status({ threadId }) {
        const entry = remoteSends.get(threadId);
        if (entry) return { ...entry };
        let move = (await moves()).find((found) => found.threadId === threadId);
        if (!move) return { state: "none" };
        if (move.state === "receiving") {
          try { move = (await refresh(accountOf(move), move)).move; } catch (error) { return { state: "receiving", error: problem(error) }; }
        }
        if (move.state === "failed") return { state: "failed", error: { code: move.reason ?? "move_failed", message: failedText(move) } };
        if (move.state !== "ready") return { state: "receiving" };
        return { state: "ready", sessionId: move.sessionId, url: link(move), work: move.work ?? null };
      },
    },
    /** `text` is what follows `/cloud` or `unieai cloud`; the answer is lines to show. */
    async run({ text = "", threadId = null, cwd = null }) {
      const [, verb = "", rest = ""] = /^\s*(\S*)\s*([\s\S]*?)\s*$/.exec(text) ?? [];
      const where = threadId ? threadCwd(threadId) ?? cwd : cwd;
      if (["status", "pull"].includes(verb)) {
        if (rest && !MOVE_ID.test(rest)) throw new CloudMoveError("usage", `That is not the id of a move. \`/cloud status\` lists them.`);
        return { lines: await (verb === "pull" ? pull : status)({ cwd: where, moveId: rest || null }) };
      }
      if (verb !== "" && verb !== "send") throw new CloudMoveError("usage", "Use `/cloud`, `/cloud send [what to do next]`, `/cloud status` or `/cloud pull`.");
      if (!threadId) throw new CloudMoveError("usage", "Open the conversation in UnieAI Code and run `/cloud` there to move it.");
      // What a phone's earlier try came to is no longer the latest.
      if (verb && remoteSends.get(threadId)?.state === "failed") remoteSends.delete(threadId);
      return { lines: await (verb ? send({ threadId, prompt: rest || null }) : preview({ threadId })) };
    },
  };
}
