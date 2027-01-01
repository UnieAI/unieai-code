// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * unieai-cloud-conversation.mjs — a Rabi conversation as one file that another
 * computer's Rabi continues, in another directory
 * (docs/unieai/move-to-cloud-design.md).
 *
 * Rabi starts an empty session, with only a log line, when it cannot read the
 * stored one, so everything it insists on is checked here instead: the log
 * version, a first Zstandard frame holding exactly the header line, the
 * header's id and its directory.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { constants, zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { createThreadStore } from "../app-server/unieai-thread-store.mjs";
import { CloudMoveError, sha256File } from "./unieai-cloud-project.mjs";

export const CONVERSATION_FILE = "conversation.jsonl.zstd";
const LOG_VERSION = 4;
const LOG_NAME = `session.v${LOG_VERSION}.jsonl.zstd`;
const MAX_TEXT_BYTES = 512 * 1024 * 1024;
// What the conversation is. Not where it ran, what it was allowed to do, or
// its MCP servers, whose settings can hold tokens.
const THREAD_FIELDS = ["id", "model", "effort", "preview", "name", "createdAtEpoch", "updatedAtEpoch", "turnIds", "turnMeta"];
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** Rabi's directory name for a project path (rabi-session-persistence-jsonl `projectKey`, not exported). */
export function projectKey(cwd) {
  let readable = "";
  let separatorRun = false;
  for (let i = 0; i < cwd.length; i++) {
    const ch = cwd[i];
    if (ch === "/" || ch === "\\" || ch === ":") {
      if (!separatorRun) readable += "-";
      separatorRun = true;
      continue;
    }
    readable += /^[A-Za-z0-9._-]$/.test(ch) ? ch : `~${cwd.charCodeAt(i).toString(16).toUpperCase().padStart(4, "0")}`;
    separatorRun = false;
  }
  return `--${(readable.replace(/^-+/, "") || "root").slice(0, 251)}--`;
}

const compress = (text) => zstdCompressSync(text, { params: { [constants.ZSTD_c_checksumFlag]: 1 } });

function readLog(path) {
  let text;
  try {
    text = zstdDecompressSync(readFileSync(path), { maxOutputLength: MAX_TEXT_BYTES }).toString("utf8");
  } catch (error) {
    throw new CloudMoveError("bad_conversation", `The conversation could not be read (${error.code ?? error.message}).`);
  }
  const end = text.indexOf("\n");
  let header;
  try {
    header = JSON.parse(text.slice(0, end));
  } catch {
    throw new CloudMoveError("bad_conversation", "The conversation has no readable header.");
  }
  if (header?.type !== "session" || header.version !== LOG_VERSION) {
    throw new CloudMoveError("bad_conversation", "The conversation is stored in a format this version cannot move. Open it once, then try again.");
  }
  return { header, body: text.slice(end + 1) };
}

/** Whether the log's last turn is still open. */
function turnIsOpen(body) {
  let open = false;
  for (const line of body.split("\n")) {
    if (line.startsWith('{"type":"turn/start"')) open = true;
    else if (line.startsWith('{"type":"turn/end"')) open = false;
  }
  return open;
}

/** Write the conversation of `threadId` into `outDir`; the manifest part describing it. */
export async function packConversation({ uacDir, threadId, outDir }) {
  const thread = createThreadStore(join(uacDir, "threads.json")).get(threadId);
  const sessionId = thread?.engineState?.sessionId;
  if (!sessionId || !SAFE_ID.test(sessionId)) throw new CloudMoveError("no_conversation", "This conversation has nothing to move yet. Send a message first.");
  const sessions = join(uacDir, "rabi-home", "sessions");
  const dir = (existsSync(sessions) ? readdirSync(sessions) : []).find((name) => existsSync(join(sessions, name, sessionId, LOG_NAME)));
  if (!dir) throw new CloudMoveError("no_conversation", "This conversation's history is not on this computer.");
  const { header, body } = readLog(join(sessions, dir, sessionId, LOG_NAME));
  if (header.id !== sessionId) throw new CloudMoveError("bad_conversation", "The stored conversation is not the one it is named as.");
  if (turnIsOpen(body)) throw new CloudMoveError("busy", "The conversation is still working. Wait for it to finish or press Esc, then try again.");
  mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const path = join(outDir, CONVERSATION_FILE);
  const bytes = Buffer.concat([compress(`${JSON.stringify(header)}\n`), ...(body ? [compress(body)] : [])]);
  writeFileSync(path, bytes, { mode: 0o600 });
  return {
    file: CONVERSATION_FILE,
    bytes: bytes.length,
    sha256: await sha256File(path),
    sessionId,
    thread: Object.fromEntries(THREAD_FIELDS.filter((field) => thread[field] !== undefined).map((field) => [field, thread[field]])),
  };
}

/** Put a packed conversation where the Rabi under `uacDir` resumes it, working in `cwd`. */
export async function restoreConversation({ packDir, conversation, uacDir, cwd, modelProvider = "unieai" }) {
  const { sessionId, thread } = conversation ?? {};
  if (conversation?.file !== CONVERSATION_FILE || !SAFE_ID.test(sessionId ?? "") || !SAFE_ID.test(thread?.id ?? "")) {
    throw new CloudMoveError("bad_manifest", "The package does not describe its conversation.");
  }
  const source = join(packDir, CONVERSATION_FILE);
  if (!existsSync(source) || (await sha256File(source)) !== conversation.sha256) {
    throw new CloudMoveError("hash_mismatch", "The conversation did not arrive intact. Nothing was changed; try again.");
  }
  const { header, body } = readLog(source);
  if (header.id !== sessionId) throw new CloudMoveError("bad_conversation", "The conversation is not the one the package lists.");
  const store = createThreadStore(join(uacDir, "threads.json"));
  const sessions = join(uacDir, "rabi-home", "sessions");
  const taken = (existsSync(sessions) ? readdirSync(sessions) : []).some((name) => existsSync(join(sessions, name, sessionId)));
  if (taken || store.get(thread.id)) throw new CloudMoveError("already_there", "This conversation is already here.");
  const dir = join(sessions, projectKey(cwd), sessionId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, LOG_NAME);
  const bytes = Buffer.concat([compress(`${JSON.stringify({ ...header, cwd })}\n`), ...(body ? [compress(body)] : [])]);
  writeFileSync(`${path}.tmp`, bytes, { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
  const kept = Object.fromEntries(THREAD_FIELDS.filter((field) => thread[field] !== undefined).map((field) => [field, thread[field]]));
  store.save({ ...kept, cwd, modelProvider, archived: false, engineState: { sessionId } });
  return { threadId: thread.id, sessionId };
}
