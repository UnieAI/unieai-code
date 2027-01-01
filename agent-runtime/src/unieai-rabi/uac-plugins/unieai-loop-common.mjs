// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * unieai-loop-common.mjs — small helpers shared by the unieai-* rabi plugins.
 * Not a plugin itself.
 */
import { createHash } from "node:crypto";
import { credentialRef } from "@unieai/rabi-credentials";
import { createUserMessage } from "@unieai/rabi-llm";

/**
 * A secret by reference: rabi's credential store when the profile has one,
 * else the environment variable of that name (rabi's headless profile).
 */
export async function resolveCredential(ctx, ref) {
  // A real context throws on reading a service it did not inject; ask reflect.
  const store = ctx.reflect ? ctx.reflect.get("credentials") : ctx.credentials;
  if (store) return (await store.resolve(credentialRef(ref)))?.value ?? null;
  return process.env[ref] || null;
}

/**
 * For a reminder that stops a turn from ending. The model has usually just
 * written its answer, and without this it closes with a short "the list is
 * done, the evidence is in my previous message": the user reads that as the
 * answer and cannot tell which message is meant.
 */
export const FULL_ANSWER =
  "The user reads your last message as the answer. If you already wrote one, give it again complete but brief, with anything that changed; do not refer to an earlier message, and do not mention this reminder.";

/**
 * A model-visible note from a plugin. The source kind is the plugin's own name
 * (rabi 0.2 refuses the retired generic `plugin` kind), which keeps it from being
 * rendered as a human prompt; `notice` gives UIs a one-line summary.
 */
export function pluginNotice(plugin, text, summary) {
  return createUserMessage({
    content: [{ type: "text", text }],
    source: { kind: plugin, form: "notice", summary: String(summary).slice(0, 120) },
  });
}

/** Joined text of the `text` blocks of a content array. */
export function textOfBlocks(content) {
  if (!Array.isArray(content)) return "";
  return content
    .filter((block) => block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("");
}

/** Every input token the provider saw for one call (uncached + cached). */
export function inputTokensOf(usage) {
  if (!usage) return 0;
  return (usage.inputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
}

export function shortHash(text) {
  return createHash("sha256").update(String(text)).digest("hex").slice(0, 16);
}

/** A positive integer from config, then env, then the default. */
export function positiveInt(value, fallback) {
  const number = typeof value === "string" ? Number(value.trim()) : value;
  return Number.isSafeInteger(number) && number > 0 ? number : fallback;
}

/**
 * Whether `agent` is still the live agent of its id. A plugin that steers
 * after an await (a completion check, a wait) or from an event that can
 * arrive after teardown must ask: steering a disposed agent appends to a
 * session outside its store and takes rabi down with a fatal load failure.
 * The registry is read through `ctx.get`, so a plugin does not have to
 * declare `agents` as an inject and can go on working without the service.
 * A context with no registry answers "not live": there is no agent left to
 * tell. Reading the service is inside the try — a plugin context that
 * already went inactive throws on the property access.
 */
export function isLiveAgent(ctx, agent) {
  if (!agent) return false;
  try {
    const registry = (typeof ctx.get === "function" ? ctx.get("agents") : undefined) ?? ctx.agents;
    if (!registry?.get) return false;
    return registry.get(agent.id) === agent;
  } catch {
    return false;
  }
}

/**
 * The newest `assistant/message` event of `turn`, or null when the turn has
 * none yet. Scans back from the log head and stops at the turn's start.
 */
export function lastAssistantEventInTurn(session, turn) {
  for (let seq = Number(session.seq) - 1; seq >= 0; seq -= 1) {
    const event = session.eventAt(seq);
    if (!event) continue;
    if (event.type === "assistant/message" && event.data?.turn === turn) return event;
    // Scanning backwards, the first turn/start is this turn's (or an older one).
    if (event.type === "turn/start") return null;
  }
  return null;
}
