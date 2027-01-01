// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * unieai-narrate.mjs — keep the user able to follow a turn when the model
 * thinks.
 *
 * Measured on 172 UnieAI Code sessions (DeepSeek-V4.1-Flash, 2026-11-10 to
 * 12-02): with thinking off, 61% of tool steps carry a visible sentence; with
 * reasoning effort `max`, 4–12%. The model obeys the "say what each tool call
 * is for" instruction on the first step (90%) and then drifts: by step 6 the
 * "Let me check X" lines are written inside its reasoning instead (15%, 7%
 * past step 20), apparently copying its own text-free steps. The TUI folds
 * reasoning to one grey line, so a long turn looks silent. The bridge is not
 * at fault: reasoning and text arrive as separate blocks, in order.
 *
 * A better system prompt did not hold it (the f3a1ceff30 wording moved max
 * from ~4% to 12%), so this works on the drift itself: at `agent/pre-step`,
 * when the last `streak` steps of the turn each called a tool and showed the
 * user no text, a one-line reminder rides along with the next request. After
 * a reminder it waits another `streak` silent steps (`laterStreak` once
 * `earlyNudges` have been sent, so a turn of hundreds of steps keeps being
 * reminded without paying for it every other step), and stops after
 * `maxNudges` in a turn, and not while unieai-loop-guard winds the turn down.
 *
 * A step that only continues after tool results carries no new messages, and
 * that is the very step to remind on. Skipping those, as this did at first,
 * left a 437-step turn with 8 reminders, the first at step 15, and visible
 * text on 14% of its steps. Only a turn's first step may be left empty: there
 * it means the turn has nothing to run.
 */
import { pluginNotice, positiveInt } from "./unieai-loop-common.mjs";
import { turnState, windingDown } from "./unieai-loop-state.mjs";

export const name = "unieai-narrate";

export const DEFAULTS = Object.freeze({ streak: 3, earlyNudges: 3, laterStreak: 8, maxNudges: 40 });

const hasText = (content) => content.some((block) => block?.type === "text" && String(block.text ?? "").trim());
const hasToolCall = (content) => content.some((block) => block?.type === "tool-call");

/**
 * How many of `turn`'s most recent model steps in a row called a tool with
 * no visible text. A step with text, or one with no tool call (an answer),
 * ends the count.
 */
export function silentToolSteps(session, turn) {
  let count = 0;
  for (let seq = Number(session.seq) - 1; seq >= 0; seq -= 1) {
    const event = session.eventAt(seq);
    if (!event) continue;
    if (event.type === "turn/start") break;
    if (event.type !== "assistant/message" || event.data?.turn !== turn) continue;
    const content = Array.isArray(event.data?.message?.content) ? event.data.message.content : [];
    if (!hasToolCall(content) || hasText(content)) break;
    count += 1;
  }
  return count;
}

export const MESSAGE = (steps) =>
  [
    "<system-reminder>",
    `The user cannot see your thinking, and your last ${steps} tool calls went out with nothing they can read.`,
    "Before your next tool call, write one visible sentence of at most 20 words: what you are about to do and why. No recap. Do not mention this reminder.",
    "</system-reminder>",
  ].join("\n");

export function apply(ctx, rawConfig = {}) {
  const streak = positiveInt(rawConfig.streak, DEFAULTS.streak);
  const earlyNudges = positiveInt(rawConfig.earlyNudges, DEFAULTS.earlyNudges);
  const laterStreak = Math.max(streak, positiveInt(rawConfig.laterStreak, DEFAULTS.laterStreak));
  const maxNudges = positiveInt(rawConfig.maxNudges, DEFAULTS.maxNudges);
  const states = new WeakMap();

  ctx.on("agent/pre-step", async (payload, next) => {
    const decision = await next();
    const { agent, turn, step } = payload;
    if (decision?.kind !== "enter" || (step === 1 && decision.messages.length === 0)) return decision;
    let state = states.get(agent);
    if (!state || state.turn !== turn) {
      state = { turn, nudges: 0, silentAtNudge: 0 };
      states.set(agent, state);
    }
    const silent = silentToolSteps(agent.session, turn);
    // A step with text resets the run; a reminder is due again after `due` more silent steps.
    if (silent < state.silentAtNudge) state.silentAtNudge = 0;
    const due = state.nudges < earlyNudges ? streak : laterStreak;
    if (silent - state.silentAtNudge < due || state.nudges >= maxNudges) return decision;
    const loop = turnState(agent);
    if (loop?.turn === turn && windingDown(loop)) return decision;
    state.nudges += 1;
    state.silentAtNudge = silent;
    ctx.logger.info(`${name}: turn ${turn} ${silent} tool steps without visible text; reminder ${state.nudges}/${maxNudges}`);
    return { ...decision, messages: [...decision.messages, pluginNotice(name, MESSAGE(silent), "narrate the next step")] };
  });
}
