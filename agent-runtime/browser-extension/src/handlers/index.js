// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * handlers/index.js — every extension method, by name. A handler is
 * `async (session, params, ctx) => result` where `ctx.signal` aborts when
 * the request is cancelled or its session closes; long waits stop on it.
 * Each group's file exports an object of them.
 *
 * Requests of one session run one at a time, so actions on its tabs never
 * interleave; `session.info` and `tabs.list` skip the queue.
 */
import { fail, invalidParams } from "../errors.js";
import * as sessions from "../sessions.js";
import act from "./act.js";
import devtools from "./devtools.js";
import read from "./read.js";
import tabs from "./tabs.js";
import user from "./user.js";

export const METHODS = Object.freeze({ ...tabs, ...read, ...act, ...devtools, ...user });

const UNQUEUED = new Set(["session.info", "tabs.list"]);

const cancelled = () => fail("cancelled", "The request was cancelled.");

/**
 * Run `method` for `sessionId`. `ctx.signal` (the request's) is combined with
 * the session's own, so a request also stops when its session closes or the
 * user stops it; in the second case it answers stopped_by_user.
 */
export async function dispatch(sessionId, method, params, ctx = {}) {
  const session = sessions.getSession(sessionId);
  if (!session) throw fail("internal", "This browser session is not open (the connection was reset). Try again.");
  const handler = Object.hasOwn(METHODS, method) ? METHODS[method] : null;
  if (!handler) throw invalidParams(`The extension has no method ${method}; UnieAI Code and the extension may be different versions. Ask the user to run \`unieai browser install\` and reload the extension.`);
  const run = async () => {
    if (session.stopped && method !== "session.info") throw sessions.stoppedError();
    const signal = AbortSignal.any([ctx.signal ?? new AbortController().signal, session.controller.signal]);
    if (signal.aborted) throw cancelled();
    try {
      return await handler(session, params ?? {}, { ...ctx, signal });
    } catch (error) {
      if (session.stopped && error?.code === "cancelled") throw sessions.stoppedError();
      throw error;
    }
  };
  if (UNQUEUED.has(method)) return run();
  return sessions.runExclusive(session, run);
}
