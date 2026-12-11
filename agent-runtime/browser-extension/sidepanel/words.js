// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * words.js — how the side panel words what happened: a step line for each
 * browser action (from the activity record's `args`, in the user's language;
 * the English `text` only for records that have no `args`), for commands
 * and file changes, plus times, folder names, session names, and raw
 * failure messages in plain words.
 *
 * A step is `{ icon, verb, target, mono, badge?: { text, bad }, delta?,
 * details?: { lines | text | diff }, failed, running, since }`. Nothing here
 * builds DOM; page text (titles, element names) stays plain strings.
 */
import { t } from "../ui-common.js";
import { diffCounts, innerCommand, splitPointed, toMs } from "./transcript.js";

const ERROR_BADGES = {
  blocked_url: "stepBlocked",
  origin_denied: "stepDenied",
  stopped_by_user: "stepStoppedBadge",
  timeout: "stepTimeout",
  interrupted: "stepInterrupted",
  cancelled: "stepCancelled",
  permission_pending: "stepPending",
};

/** `「Sign in」` in Chinese, `Sign in` in English, from `button "Sign in"` or `"Sign in"`. */
export function elementName(target) {
  const text = String(target ?? "").trim();
  const named = /^(?:[\w-]+\s+)?"(.*)"$/s.exec(text);
  const name = named ? named[1] : text;
  return name ? t("quoted", name) : "";
}

const flat = (text, max = 60) => {
  const value = String(text ?? "").replace(/\s+/g, " ").trim();
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
};

/** Roles whose name alone says what the thing is (its text): no noun after it. */
const FIELD_ROLES = new Set(["textbox", "searchbox", "combobox", "input", "textarea", "spinbutton", "listbox"]);

/**
 * What the person pointed at, in their words, from the description the agent
 * gets (`button "Save"`, `span "通話"`, `span`): the “Save” button, 「通話」,
 * `<span>`. The tag shows only for an element with no text, where nothing
 * else names it; page/user-ui.js words its banner the same way.
 */
export function spokenElement(description) {
  const match = /^(\S+)(?: "((?:[^"\\]|\\.)*)")?$/.exec(String(description ?? "").trim());
  if (!match) return description ? t("quoted", flat(description)) : t("pointNounUnnamed");
  const [, role, raw] = match;
  const name = raw ? flat(raw.replace(/\\(.)/g, "$1")) : "";
  if (role === "button" && name) return t("bannerNounButton", name);
  if (role === "link" && name) return t("bannerNounLink", name);
  if (role === "heading" && name) return t("pointNounHeading", name);
  if (FIELD_ROLES.has(role)) return name ? t("pointNounField", name) : t("bannerNounField");
  if ((role === "img" || role === "image") && !name) return t("bannerNounImage");
  // With no text to quote, the tag is the only thing that tells two picks apart.
  return name ? t("quoted", name) : `<${role}>`;
}

/** `localhost:3000/login` for a URL. */
export function shortUrl(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "about:" || parsed.protocol === "chrome:") return url;
    return `${parsed.host}${parsed.pathname === "/" ? "" : parsed.pathname}`;
  } catch {
    return String(url ?? "");
  }
}

/** The step line for an activity entry. */
export function activityStep(entry) {
  const args = entry.args ?? null;
  const running = entry.status === "running";
  const step = { icon: "globe", verb: "", target: "", mono: false, running, failed: entry.status === "error", since: entry.at };
  const action = args?.action;
  switch (entry.kind) {
    case "navigate":
      if (action === "back") Object.assign(step, { icon: "back", verb: t("stepWentBack") });
      else if (action === "forward") Object.assign(step, { icon: "globe", verb: t("stepWentForward") });
      else if (action === "reload") Object.assign(step, { icon: "reload", verb: t("stepReloaded"), target: entry.url ? shortUrl(entry.url) : "" });
      else if (action === "newTab") Object.assign(step, { verb: t("stepOpenedNewTab"), target: args.where || (entry.url ? shortUrl(entry.url) : "") });
      else Object.assign(step, { verb: t(running ? "stepOpening" : "stepOpened"), target: args?.where || (entry.url ? shortUrl(entry.url) : "") });
      break;
    case "tab":
      Object.assign(step, { icon: "tab", verb: t(action === "close" ? "stepClosedTab" : action === "useActive" ? "stepTookTab" : "stepSwitchedTab"), target: action === "close" ? "" : entry.title ?? "" });
      break;
    case "click": {
      const verb = args?.verb ?? "click";
      const key = { hover: "stepHovered", double: "stepDoubleClicked", right: "stepRightClicked" }[verb] ?? (running ? "stepClicking" : "stepClicked");
      const where = entry.target ? elementName(entry.target) : args?.where ? (/^"/.test(args.where) ? elementName(args.where) : args.where) : "";
      Object.assign(step, { icon: "click", verb: t(key), target: where });
      break;
    }
    case "fill": {
      const count = Number(args?.count ?? 0);
      Object.assign(step, { icon: "keyboard", verb: t(running ? "stepFilling" : "stepFilled"), target: `${count === 1 ? t("stepFieldsOne") : t("stepFieldsMany", count)}${args?.submitted ? ` ${t("stepAndSubmitted")}` : ""}` });
      break;
    }
    case "keyboard":
      Object.assign(step, args?.key ? { icon: "keyboard", verb: t("stepPressed"), target: args.key, mono: true } : { icon: "keyboard", verb: t("stepTyped") });
      break;
    case "scroll":
      Object.assign(step, { icon: "scroll", verb: t("stepScrolled") });
      break;
    case "wait":
      Object.assign(step, { icon: "clock", verb: t("stepWaited") });
      break;
    case "read": {
      const key = { screenshot: "stepScreenshot", inspect: "stepInspected", console: "stepReadConsole", network: "stepReadNetwork" }[action] ?? (running ? "stepReading" : "stepRead");
      Object.assign(step, { icon: "eye", verb: t(key), target: action === "read" || action === "screenshot" || !action ? entry.title ?? "" : "" });
      break;
    }
    case "script":
      Object.assign(step, { icon: "terminal", verb: t("stepRanScript") });
      break;
    case "dialog":
      Object.assign(step, { icon: "window", verb: t(args?.accepted ? "stepDialogAccepted" : "stepDialogDismissed") });
      break;
    case "viewport":
      Object.assign(step, action === "reset" ? { icon: "window", verb: t("stepViewportReset") } : { icon: "window", verb: t("stepViewport"), target: `${args?.width ?? "?"}×${args?.height ?? "?"}` });
      break;
    case "ask":
      Object.assign(step, { icon: "user", verb: t("stepAsked"), target: args?.message ?? "" });
      break;
    default:
      Object.assign(step, { verb: entry.text ?? entry.method ?? "" });
  }
  // A record from before the line had its facts by name: its English line.
  if (!args && entry.kind !== "other") Object.assign(step, { verb: entry.text ?? step.verb, target: "" });
  if (step.failed) {
    const code = entry.error?.code;
    step.badge = { text: t(ERROR_BADGES[code] ?? "stepFailed"), bad: !["stopped_by_user", "cancelled", "permission_pending"].includes(code) };
    if (entry.error?.message) step.details = { text: entry.error.message };
  }
  return step;
}

/** The issue line after an action that left console errors or failed requests. */
export function issueStep(entry, count) {
  return { icon: "alert", verb: t("stepConsole"), target: "", failed: true, badge: { text: count === 1 ? t("stepErrorsOne") : t("stepErrorsMany", count), bad: true }, details: { lines: entry.issues?.lines ?? [] }, since: entry.at };
}

/** A step that waits for the user's answer: no spinner and no clock, the waiting icon. */
const waitingStep = (step, verbKey) => Object.assign(step, { icon: "pause", verb: t(verbKey), running: false, waiting: true, failed: false, since: null });

/** What the person allowed, on the step it was for: the answered card folds into it. */
const allowedBadge = (step, approval) => {
  if (approval === "allowed") step.badge = { text: t("stepAllowed"), bad: false };
  else if (approval === "allowedSession") step.badge = { text: t("stepAllowedSession"), bad: false };
};

/**
 * The step for a command item. A command wrapped in a shell (`bash -lc '…'`)
 * shows the command inside, as its approval card does. `approval` is how its
 * approval stands: "waiting" while the card waits for the user, "declined"
 * once they said no (the item itself ends a moment later), "allowed" or
 * "allowedSession" once they said yes, else null.
 */
export function commandStep(item, { approval = null } = {}) {
  const declined = item.status === "declined" || (approval === "declined" && !item.done && item.status !== "completed" && item.status !== "failed");
  const running = !declined && !item.done && item.status !== "completed" && item.status !== "failed";
  const failed = declined || item.status === "failed" || (Number.isInteger(item.exitCode) && item.exitCode !== 0);
  const step = { icon: "terminal", verb: t(declined ? "stepNotRun" : running ? "stepRunning" : "stepRan"), target: innerCommand(item.command), mono: true, running, failed, since: item.at };
  if (running && approval === "waiting") return waitingStep(step, "stepWaitingRun");
  allowedBadge(step, approval);
  if (failed) step.badge = { text: declined ? t("stepDenied") : Number.isInteger(item.exitCode) && item.exitCode !== 0 ? t("stepExitCode", item.exitCode) : t("stepFailed"), bad: !declined };
  const output = typeof item.aggregatedOutput === "string" ? item.aggregatedOutput.replace(/\s+$/, "") : "";
  if (output) step.details = { text: output };
  return step;
}

/** The step for one change of a file change item; `approval` as for commandStep. */
export function fileStep(item, change, { approval = null } = {}) {
  const kind = change?.kind?.type ?? change?.kind ?? "update";
  const declined = item.status === "declined" || (approval === "declined" && !item.done && item.status === "inProgress");
  const running = !declined && !item.done && item.status === "inProgress";
  const counts = change ? diffCounts(change) : null;
  const step = {
    icon: "file",
    verb: t(declined ? "stepNotChanged" : kind === "add" ? "stepAdded" : kind === "delete" ? "stepDeleted" : "stepEdited"),
    target: String(change?.path ?? ""),
    mono: true,
    running,
    failed: declined || item.status === "failed",
    since: item.at,
  };
  if (running && approval === "waiting") return waitingStep(step, "stepWaitingEdit");
  allowedBadge(step, approval);
  if (counts && !declined) step.delta = counts;
  if (change?.diff && kind === "update" && !declined) step.details = { diff: change.diff };
  if (step.failed) step.badge = { text: t(declined ? "stepDenied" : "stepFailed"), bad: !declined };
  return step;
}

/** A browser tool call that no line of the record stands for. */
export function browserCallStep(item) {
  const tool = String(item.command ?? item.tool ?? "").replace(/^.*?(unieai_browser)(__|\.)/, "");
  return { icon: "globe", verb: t("stepUsedBrowser"), target: tool, mono: true, running: !item.done, failed: item.status === "failed", since: item.at };
}

/** "42s", "3m 05s", "1h 02m". */
export function elapsed(ms) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

/**
 * The language the panel's words are in (the messages Chrome picked, which
 * fall back to English when the extension lacks Chrome's language), so times
 * read in the same language as the words around them.
 */
function wordsLocale() {
  try {
    const locale = chrome.i18n.getMessage("wordsLocale");
    if (locale && Intl.getCanonicalLocales(locale).length) return locale;
  } catch {}
  return chrome.i18n.getUILanguage();
}

/** "10 分鐘前", "昨天", in the UI language. */
export function relativeTime(ms, now = Date.now()) {
  if (!Number.isFinite(ms)) return "";
  const language = wordsLocale();
  const format = new Intl.RelativeTimeFormat(language, { numeric: "auto" });
  const diff = (ms - now) / 1000;
  const abs = Math.abs(diff);
  if (abs < 60) return format.format(0, "second");
  if (abs < 3600) return format.format(Math.round(diff / 60), "minute");
  if (abs < 86400 && new Date(ms).toDateString() === new Date(now).toDateString()) return format.format(Math.round(diff / 3600), "hour");
  const days = Math.round((new Date(new Date(ms).toDateString()) - new Date(new Date(now).toDateString())) / 86400000);
  if (Math.abs(days) < 7) return format.format(days, "day");
  return new Date(ms).toLocaleDateString(language, { month: "short", day: "numeric" });
}

/** The user's home in a path, for showing it as ~ (macOS and Linux homes; others as they are). */
const HOME = /^(\/Users\/[^/]+|\/home\/[^/]+|[A-Za-z]:\\Users\\[^\\]+)(?=$|[/\\])/;

/** `~/projects/shop` for `/Users/me/projects/shop`. */
export const tildePath = (path) => String(path ?? "").replace(HOME, "~");

/** The last part of a path: `shop-frontend`. */
export const folderName = (path) => String(path ?? "").replace(/[/\\]+$/, "").split(/[/\\]/).pop() || String(path ?? "");

/**
 * Whether `text` names something: two letters or digits in any script, or one
 * Chinese character. "?" or "…" alone does not.
 */
export const namesSomething = (text) => /\p{Script=Han}/u.test(text) || (String(text).match(/[\p{L}\p{N}]/gu)?.length ?? 0) >= 2;

/** "14:05 的對話" for a conversation started today, "12/8 14:05 的對話" before; "Untitled" without a time. */
export function timeName(ms, now = Date.now()) {
  if (!Number.isFinite(ms)) return t("panelUntitled");
  const language = wordsLocale();
  const when = new Date(ms);
  const time = when.toLocaleTimeString(language, { hour: "2-digit", minute: "2-digit", hour12: false });
  const today = when.toDateString() === new Date(now).toDateString();
  return t("panelConversationAt", today ? time : `${when.toLocaleDateString(language, { month: "numeric", day: "numeric" })} ${time}`);
}

/** A cut preview's remainder shorter than this is a fragment of the person's words, not a name. */
const FRAGMENT_CHARS = 4;
/** How the lines for what the person pointed at begin (transcript.js splitPointed reads whole ones). */
const POINTING = "The user pointed at ";

/**
 * A conversation's name, the one used everywhere (the lists, the tab menu,
 * the tab group, the page's label): its own name, else the person's first
 * words (`firstText`, kept by the relay for a conversation the panel
 * started), else its first message as the server's preview has it, else what
 * that message pointed at, else when it started. A name or message that names
 * nothing ("?") is passed over. A first message that began with pointing
 * reads as the person's own words, not as the lines the agent got; a preview
 * the server cut inside them (`previewCut`) leaving under FRAGMENT_CHARS
 * characters is a fragment ("你" of "你好") and passed over too.
 */
export function threadName(thread, now = Date.now()) {
  const named = String(thread?.name ?? "").replace(/\s+/g, " ").trim();
  if (namesSomething(named)) return named;
  const first = String(thread?.firstText ?? "").replace(/\s+/g, " ").trim();
  if (namesSomething(first)) return first;
  const { refs, text } = splitPointed(String(thread?.preview ?? ""));
  // A preview is cut short, often inside a pointing line that then does not parse (or inside its first words):
  // take what that line names, as much of the element's name as is there when the cut fell inside it.
  const line = text.split("\n")[0];
  const cutPointing = line.startsWith(POINTING) || (thread?.previewCut === true && text === line && POINTING.startsWith(line));
  const said = cutPointing ? "" : text.replace(/\s+/g, " ").trim();
  const fragment = thread?.previewCut === true && [...said].length < FRAGMENT_CHARS;
  if (!fragment && namesSomething(said)) return said;
  const partly = cutPointing ? line.slice(POINTING.length).replace(/ \[ref=.*$/, "").replace(/^(\S+ "(?:[^"\\]|\\.)*)\\?$/, '$1…"') : "";
  const pointed = refs[0]?.description ?? (partly || null);
  if (pointed) return spokenElement(pointed);
  return timeName(toMs(thread?.createdAt), now);
}

/**
 * Raw failure messages (Chrome's or UnieAI Code's) in plain words: a message
 * key, or null where the failure's title already says it. Checked in order.
 */
const CAUSES = [
  [/native messaging host (was )?not found|native messaging host is forbidden|communicating with the native messaging host|connection to UnieAI Code closed/i, null],
  [/cannot find (module|package)|ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND/i, "causeModule"],
  [/EADDRINUSE|address already in use/i, "causeInUse"],
  [/EACCES|EPERM|permission denied|operation not permitted|access is denied/i, "causePermission"],
  [/ENOENT|command not found|is not recognized as an internal or external command|no such file or directory/i, "causeNotFound"],
  [/ETIMEDOUT|timed out|did not (start|finish|answer) within/i, "causeTimeout"],
  [/ECONNREFUSED|connection refused/i, "causeRefused"],
  [/has exited|exited with|exit status|exit code/i, "causeExited"],
];

/** The message key for a raw failure message (`causeUnknown` when nothing matches); null when there is nothing to add. */
export function causeKey(message) {
  const text = String(message ?? "").trim();
  if (!text) return null;
  for (const [pattern, key] of CAUSES) if (pattern.test(text)) return key;
  return "causeUnknown";
}
