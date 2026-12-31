// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * config.mjs — where rabi lives and how it reaches the UnieAI gateway.
 *
 * rabi keeps its own home (settings, sessions). The uac engine gives it a
 * private one under `$CODEX_HOME/uac/rabi-home` and writes a `settings.yaml`
 * there that declares the signed-in gateway as an OpenAI-compatible provider,
 * so rabi uses the same account and models as the rest of UnieAI Code without
 * touching the user's own `~/.rabi`. Connected model APIs (self-hosted servers
 * and presets, `unieai login --api`) are declared beside it, or alone when there
 * is no UnieAI sign-in.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadCredentials, unieaiHome } from "../config.mjs";
import { HOME_NAME, migrateLegacyHome } from "./rabi-legacy.mjs";
import { DEFAULT_ATTRIBUTION, buildPersona } from "./unieai-persona.mjs";
import { renderPatchParts, selectPlugins as selectCatalogPlugins } from "./uac-plugins/unieai-catalog.mjs";
import { toolSearchConfig } from "./unieai-tool-search.mjs";
import { resolveWindowsSandbox, shellNote } from "./unieai-wsl.mjs";

export const RABI_PROVIDER_ID = "unieai";
export const GATEWAY_KEY_ENV = "UNIEAI_GATEWAY_API_KEY";

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

/** The control plugin rabi loads by URL (see unieai-control.mjs). */
export const CONTROL_PLUGIN_URL = pathToFileURL(join(here, "unieai-control.mjs")).href;

/** `publish_artifact` (see unieai-artifacts.mjs), a uac host plugin loaded by URL. */
export const ARTIFACTS_PLUGIN_URL = pathToFileURL(join(here, "unieai-artifacts.mjs")).href;

/** `tool_search` and MCP schema deferral (see unieai-tool-search.mjs), loaded by URL. */
export const TOOL_SEARCH_PLUGIN_URL = pathToFileURL(join(here, "unieai-tool-search.mjs")).href;

/** rabi's sandbox on Windows, with the shell in WSL (see unieai-wsl-sandbox.mjs), loaded by URL. */
export const WSL_SANDBOX_PLUGIN_URL = pathToFileURL(join(here, "unieai-wsl-sandbox.mjs")).href;

/** Skills that ship with UnieAI Code (the `artifact` skill); user and project skills outrank them. */
export const BUNDLED_SKILLS_DIR = join(here, "skills");

/**
 * Whether uac offers `publish_artifact`: on by default, and named in
 * `UNIEAI_RABI_PLUGINS` like a catalog plugin so an A/B run can leave it out.
 */
export function artifactsEnabled(env = process.env) {
  const choice = String(env.UNIEAI_RABI_PLUGINS ?? "").trim();
  if (!choice || choice === "all") return true;
  return choice.split(",").map((id) => id.trim()).includes("unieai-artifacts");
}

/** Starts rabi's CLI on Nodes where its bin.js would not start itself. */
export const RABI_LAUNCHER = join(here, "unieai-rabi-launch.mjs");

/** `bin.js` of the `@unieai/rabi` this package depends on, if installed. */
export function installedRabiBin() {
  try {
    const manifest = require.resolve("@unieai/rabi/package.json");
    const bin = join(dirname(manifest), "lib", "bin.js");
    return existsSync(bin) ? bin : null;
  } catch {
    return null;
  }
}

/**
 * The command that starts rabi as an ACP agent.
 *
 * `UNIEAI_RABI_BIN` names either rabi's `bin.js` (run with node) or an
 * executable. Otherwise the pinned `@unieai/rabi` dependency is used,
 * then `rabi` on PATH. `patch` is the generated patch layer; a set
 * `UNIEAI_RABI_PATCH` is an extra layer after it.
 */
export function rabiCommand(env = process.env, { patch = null } = {}) {
  const target = env.UNIEAI_RABI_BIN || installedRabiBin();
  const args = ["--profile", "acp"];
  // The generated layer first, the user's UNIEAI_RABI_PATCH as an extra
  // overlay after it (later --patch layers win, and `--patch` is repeatable).
  if (patch) args.push("--patch", patch);
  const extra = env.UNIEAI_RABI_PATCH;
  if (extra && extra !== patch) args.push("--patch", extra);
  if (!target) return { command: "rabi", args };
  // Through the launcher: rabi's bin.js does not start on a Node without import.meta.main.
  if (/\.[cm]?js$/.test(target)) return { command: process.execPath, args: [RABI_LAUNCHER, target, ...args] };
  return { command: target, args };
}

export function rabiHome(env = process.env) {
  return env.RABI_HOME || join(unieaiHome(), "uac", HOME_NAME);
}

/**
 * The patch file's name for one uac server. The control socket's basename
 * names it (`app-server.64846.rabi.sock` → `uac.app-server.64846.rabi.patch.yml`),
 * so two servers sharing a rabi home write separate patches and a rabi
 * restarted by one of them re-reads that server's own socket path. Without a
 * control socket the name describes only the mode.
 */
export function patchName(controlSocket = null, mode = "standard") {
  const suffix = mode === "standard" ? "" : `.${mode}`;
  if (!controlSocket) return `uac${suffix}.patch.yml`;
  // A Windows named pipe (`\\.\pipe\unieai-<hash>`) is not a path: take its
  // token after the last separator, and keep only filename-safe characters.
  const raw = String(controlSocket);
  const base = (raw.includes("\\") ? raw.slice(raw.lastIndexOf("\\") + 1) : basename(raw))
    .replace(/\.sock$/, "")
    .replace(/[^A-Za-z0-9._-]/g, "-");
  return `uac.${base}${suffix}.patch.yml`;
}

/** The model the TUI defaults to, from `$CODEX_HOME/config.toml`. */
export function configuredModel(home = unieaiHome()) {
  try {
    const text = readFileSync(join(home, "config.toml"), "utf8");
    // Only the top-level key: stop at the first table header.
    const top = text.split(/^\s*\[/m)[0];
    return top.match(/^\s*model\s*=\s*"([^"]+)"/m)?.[1] ?? null;
  } catch {
    return null;
  }
}

/**
 * `[attribution]` from `$CODEX_HOME/config.toml`: `commit` (the trailer) and
 * `pr` (the description footer), each a string; `""` turns it off. Keys left
 * out keep the default.
 */
export function configuredAttribution(home = unieaiHome()) {
  const out = { ...DEFAULT_ATTRIBUTION };
  let text;
  try {
    text = readFileSync(join(home, "config.toml"), "utf8");
  } catch {
    return out;
  }
  const table = text.match(/^\s*\[attribution\]\s*$([\s\S]*?)(?=^\s*\[|(?![\s\S]))/m)?.[1];
  if (!table) return out;
  for (const key of ["commit", "pr"]) {
    const basic = table.match(new RegExp(`^\\s*${key}\\s*=\\s*("(?:[^"\\\\]|\\\\.)*")`, "m"))?.[1];
    const literal = table.match(new RegExp(`^\\s*${key}\\s*=\\s*'([^']*)'`, "m"))?.[1];
    if (basic !== undefined) {
      try {
        out[key] = JSON.parse(basic);
      } catch {
        // Not a JSON-compatible TOML string: keep the default.
      }
    } else if (literal !== undefined) {
      out[key] = literal;
    }
  }
  return out;
}

/** Context window assumed for gateway models that declare none. */
export const DEFAULT_CONTEXT_WINDOW = 128_000;

/**
 * Codex retries every dropped stream and honours long Retry-After waits; rabi's
 * default gives up on STREAM_CLOSED / PI_AI_ERROR and on waits over 10s, so a
 * gateway hiccup ends the whole task. INVALID_REQUEST stays non-retryable.
 */
const RETRY_POLICY = {
  maxRetries: 8,
  retryableCodes: ["EMPTY_RESPONSE", "RATE_LIMIT", "SERVER", "TIMEOUT", "TRANSPORT", "STREAM_CLOSED", "PI_AI_ERROR"],
  initialDelayMs: 1000,
  maxDelayMs: 60000,
};

const yamlQuote = (value) => JSON.stringify(String(value));

/**
 * The reasoning ladder a gateway model accepts, as rabi's `reasoningEfforts`
 * (level → the value written to `reasoning_effort`).
 *
 * rabi offers its ACP "Reasoning effort" option only for a model it believes
 * reasons, so a model the gateway does not describe left the CLI with nothing
 * to pick even though the gateway honours the parameter. The gateway's own
 * model list wins when it names levels. Until it does, every gateway model
 * gets the ladder the gateway validates: it answers 400 for anything outside
 * none, minimal, low, medium, high, xhigh, max (or an integer budget), and it
 * accepts those for DeepSeek V4, Qwen3.6 and the Claude-named routes alike
 * (probed 2026-12-02; `none` turns thinking off on all three). Offering the dial
 * only for `deepseek-v4*` ids made it come and go as the user switched models.
 * `off` sends `none`: leaving it out would fall back to the provider default,
 * which thinks. Self-hosted providers are not the gateway and keep no dial.
 * `codex-rs/models-manager/src/model_info.rs` (`gateway_reasoning_ladder`)
 * declares the same ladder to this client; keep the two in step.
 */
const GATEWAY_REASONING_EFFORTS = Object.freeze([
  ["off", "none"],
  ["minimal", "minimal"],
  ["low", "low"],
  ["medium", "medium"],
  ["high", "high"],
  ["xhigh", "xhigh"],
  ["max", "max"],
]);

/**
 * A gateway model's reasoning efforts as `[level, wire value]` pairs in
 * declared order (a plain object would hoist an integer budget to the front),
 * or null when it has none.
 */
export function gatewayReasoningEfforts(model) {
  const id = String((typeof model === "string" ? model : model?.id) ?? "");
  const declared =
    model?.reasoning_levels ?? model?.reasoningLevels ?? model?.reasoning_efforts ?? null;
  if (Array.isArray(declared) && declared.length > 0) {
    const efforts = [];
    const seen = new Set();
    for (const level of declared) {
      const name = String(level).trim().toLowerCase();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      // rabi calls the level that sends nothing `off`; the gateway calls it
      // `none`. Every other name is the same word on both sides (and an
      // integer budget the gateway accepts passes through verbatim).
      const wire = name === "off" ? "none" : name;
      efforts.push([name === "none" ? "off" : name, wire]);
    }
    return efforts.length > 0 ? efforts : null;
  }
  return id ? GATEWAY_REASONING_EFFORTS.map((pair) => [...pair]) : null;
}

/** A gateway model as settings.yaml declares it. */
export function gatewayModel(model) {
  const id = typeof model === "string" ? model : model?.id;
  const contextWindow = Number(model?.context_window ?? model?.contextWindow) || null;
  const declared = model?.input_modalities ?? model?.inputModalities ?? null;
  const input = Array.isArray(declared) ? declared.filter((m) => m === "text" || m === "image") : null;
  return {
    id,
    contextWindow,
    input: input?.length ? input : null,
    reasoningEfforts: gatewayReasoningEfforts(model),
  };
}

/**
 * rabi's `settings.yaml` for the gateway. YAML is written by hand: flat and quoted.
 *
 * Each model carries what the gateway declared: its context window (else
 * DEFAULT_CONTEXT_WINDOW, so compaction triggers for small models instead of
 * never) and its input modalities (rabi treats an undeclared model as
 * text-only, so read_image would refuse even on a vision model).
 */
/** Local model servers `--oss` / `--local-provider` select, by codex's provider id. */
export const LOCAL_PROVIDERS = Object.freeze({
  ollama: { displayName: "Ollama (local)", port: 11434 },
  lmstudio: { displayName: "LM Studio (local)", port: 1234 },
});

/** Where a local provider listens: codex's CODEX_OSS_BASE_URL / CODEX_OSS_PORT, else its default port. */
export function localProviderBaseUrl(id, env = process.env) {
  if (env.CODEX_OSS_BASE_URL?.trim()) return env.CODEX_OSS_BASE_URL.trim().replace(/\/+$/, "");
  const port = Number.parseInt(env.CODEX_OSS_PORT ?? "", 10) || LOCAL_PROVIDERS[id]?.port;
  return `http://localhost:${port}/v1`;
}

/** The models a local OpenAI-compatible server offers (`GET /models`). */
export async function fetchLocalModels(baseUrl, { fetchImpl = globalThis.fetch, timeoutMs = 5_000, apiKey = null } = {}) {
  const headers = apiKey ? { authorization: `Bearer ${apiKey}` } : {};
  const response = await fetchImpl(`${baseUrl}/models`, { headers, signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(`${baseUrl}/models answered HTTP ${response.status}`);
  const body = await response.json();
  return (body?.data ?? body?.models ?? []).map((entry) => entry?.id ?? entry?.name).filter(Boolean);
}

/**
 * Connected model APIs (self-hosted servers and provider presets), as
 * `unieai login --api` (alias `--self-hosted`) saved them in
 * `$CODEX_HOME/unieai-self-hosted.json`. The keys stay there: settings.yaml
 * names each server's key by its own env var (selfHostedKeyEnv), and the
 * value goes to rabi's owner-only credential store, as the gateway key does.
 */
export const SELF_HOSTED_FILE = "unieai-self-hosted.json";

/**
 * The presets' `kind` -> label and default provider id, as
 * codex_login::unieai_self_hosted::API_PRESETS has them. A provider without
 * a known kind (older files, `"custom"`) is a self-hosted server.
 */
export const API_PRESET_LABELS = Object.freeze({
  openai: { label: "OpenAI", defaultId: "openai-api" },
  openrouter: { label: "OpenRouter", defaultId: "openrouter" },
  deepseek: { label: "DeepSeek", defaultId: "deepseek" },
  groq: { label: "Groq", defaultId: "groq" },
  together: { label: "Together", defaultId: "together" },
  mistral: { label: "Mistral", defaultId: "mistral" },
  gemini: { label: "Google Gemini", defaultId: "gemini" },
  ollama: { label: "Ollama", defaultId: "ollama-local" },
  lmstudio: { label: "LM Studio", defaultId: "lmstudio-local" },
});

/** What rabi calls a connected API: "OpenRouter", "OpenRouter (work)", "gpu (self-hosted)". */
export function apiProviderLabel(server) {
  const preset = server.kind ? API_PRESET_LABELS[server.kind] : null;
  if (!preset) return `${server.displayName} (self-hosted)`;
  return server.id === preset.defaultId ? preset.label : `${preset.label} (${server.id})`;
}

/** Context window assumed for a self-hosted model that declares none. */
export const SELF_HOSTED_CONTEXT_WINDOW = 32_768;

export function loadSelfHostedProviders(home = unieaiHome()) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(join(home, SELF_HOSTED_FILE), "utf8"));
  } catch {
    return [];
  }
  return (parsed?.providers ?? [])
    .filter((p) => p?.id && p?.base_url)
    .map((p) => ({
      id: String(p.id),
      kind: p.kind ? String(p.kind) : null,
      displayName: p.name || String(p.id),
      baseUrl: String(p.base_url).replace(/\/+$/, ""),
      apiKey: p.api_key || null,
      apiKeyEnv: p.api_key_env || null,
      models: (p.models ?? [])
        .filter((m) => m?.id)
        .map((m) => ({ id: String(m.id), contextWindow: Number(m.context_window) || null, vision: Boolean(m.vision) })),
    }));
}

/** The env var a self-hosted server's key is referenced by in rabi's settings. */
export function selfHostedKeyEnv(id) {
  return `UNIEAI_SELF_HOSTED_${String(id).toUpperCase().replace(/[^A-Z0-9]/g, "_")}_API_KEY`;
}

/** A server's key: the stored one, else its `--api-key-env` variable now. */
export function selfHostedKey(provider, env = process.env) {
  return provider.apiKey || (provider.apiKeyEnv ? env[provider.apiKeyEnv] : null) || null;
}

/**
 * `{ provider, model, server }` for a model slug: `<server id>/<model>` names
 * a self-hosted server's model; anything else is the gateway's.
 */
export function routeModel(slug, selfHosted = []) {
  const value = String(slug ?? "");
  const cut = value.indexOf("/");
  if (cut > 0) {
    const server = selfHosted.find((p) => p.id === value.slice(0, cut));
    const model = value.slice(cut + 1);
    if (server?.models.some((m) => m.id === model)) return { provider: server.id, model, server };
  }
  return { provider: RABI_PROVIDER_ID, model: value, server: null };
}

/** A self-hosted server as a settings.yaml provider (see renderSettings). */
export function selfHostedProviderSpec(server) {
  return {
    id: server.id,
    displayName: apiProviderLabel(server),
    baseUrl: server.baseUrl,
    keyEnv: selfHostedKeyEnv(server.id),
    defaultContextWindow: SELF_HOSTED_CONTEXT_WINDOW,
    models: server.models.map((m) => ({
      id: m.id,
      contextWindow: m.contextWindow ?? SELF_HOSTED_CONTEXT_WINDOW,
      input: m.vision ? ["text", "image"] : null,
    })),
  };
}

export function renderSettings({ baseUrl, models, defaultModel, defaultProvider = RABI_PROVIDER_ID, shellTimeoutMs = 300_000, localProviders = [], providers = [] }) {
  const q = yamlQuote;
  const lines = [
    "# Written by unieai-agent-core on every start; edits are overwritten.",
    "llm-pi-ai:",
    "  providers:",
  ];
  // The gateway only with a UnieAI sign-in: a self-hosted-only setup has none.
  if (baseUrl) lines.push(
    `    ${RABI_PROVIDER_ID}:`,
    `      displayName: ${q("UnieAI")}`,
    `      apiKeyEnv: ${GATEWAY_KEY_ENV}`,
    "      api: openai-completions",
    `      baseURL: ${q(baseUrl)}`,
    `      defaultContextWindow: ${DEFAULT_CONTEXT_WINDOW}`,
    "      retryPolicy:",
    "        mode: normal",
    `        maxRetries: ${RETRY_POLICY.maxRetries}`,
    `        retryableCodes: [${RETRY_POLICY.retryableCodes.join(", ")}]`,
    "        backoff:",
    `          initialDelayMs: ${RETRY_POLICY.initialDelayMs}`,
    `          maxDelayMs: ${RETRY_POLICY.maxDelayMs}`,
    "          jitterRatio: 0.1",
    "      compat:",
    "        supportsDeveloperRole: false",
    "        maxTokensField: max_tokens",
    "      models:",
  );
  for (const model of baseUrl ? models.map(gatewayModel) : []) {
    lines.push(`        - id: ${q(model.id)}`);
    if (model.contextWindow) lines.push(`          contextWindow: ${model.contextWindow}`);
    if (model.input) lines.push(`          input: [${model.input.join(", ")}]`);
    if (model.reasoningEfforts) {
      lines.push("          reasoningEfforts:");
      for (const [level, wire] of model.reasoningEfforts) {
        const key = /^[A-Za-z_][A-Za-z0-9_]*$/.test(level) ? level : yamlQuote(level);
        lines.push(`            ${key}: ${yamlQuote(wire)}`);
      }
    }
  }
  // Local servers need no key; their windows are unknown, so a
  // conservative default keeps compaction ahead of the server's limit.
  for (const local of localProviders) {
    lines.push(
      `    ${local.id}:`,
      `      displayName: ${q(LOCAL_PROVIDERS[local.id]?.displayName ?? local.id)}`,
      `      apiKeyEnv: ${LOCAL_KEY_ENV}`,
      "      api: openai-completions",
      `      baseURL: ${q(local.baseUrl)}`,
      "      defaultContextWindow: 32768",
      "      compat:",
      "        supportsDeveloperRole: false",
      "        maxTokensField: max_tokens",
      "      models:",
      ...local.models.map((id) => `        - id: ${q(id)}`),
    );
  }
  // Self-hosted servers and config.toml providers: each with its own key
  // env var (the value is in the credential store, never here).
  for (const provider of providers) {
    lines.push(
      `    ${provider.id}:`,
      `      displayName: ${q(provider.displayName ?? provider.id)}`,
      `      apiKeyEnv: ${provider.keyEnv}`,
      "      api: openai-completions",
      `      baseURL: ${q(provider.baseUrl)}`,
      `      defaultContextWindow: ${provider.defaultContextWindow ?? SELF_HOSTED_CONTEXT_WINDOW}`,
      "      compat:",
      "        supportsDeveloperRole: false",
      "        maxTokensField: max_tokens",
      "      models:",
    );
    for (const model of provider.models) {
      lines.push(`        - id: ${q(model.id)}`);
      if (model.contextWindow) lines.push(`          contextWindow: ${model.contextWindow}`);
      if (model.input) lines.push(`          input: [${model.input.join(", ")}]`);
    }
  }
  // Codex yields long commands instead of killing them at 60s. With plain
  // bash the next best thing is a foreground budget that fits a build.
  lines.push(
    "shell:",
    `  timeoutMs: ${shellTimeoutMs}`,
    "  maxTimeoutMs: 1800000",
    "  maxOutputBytes: 1048576",
  );
  if (defaultModel) {
    lines.push("agent-default-model:", `  provider: ${defaultProvider}`, `  model: ${q(defaultModel)}`);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * rabi's agent modes, as its web app offers them (`rabi-agent-presets`): the
 * ACP profile uac runs is `standard` laid out flat, so each other mode is a
 * patch on top of it.
 *
 *   standard  the full coding agent
 *   ptc       tools presented as a TypeScript SDK the model drives with one
 *             `run_code` program, instead of one round trip per tool
 *   cordis    standard plus runtime inspection and composition authoring
 *   minimal   one persistent shell and nothing else
 */
export const UAC_MODES = Object.freeze(["standard", "ptc", "cordis", "minimal"]);

export function parseUacMode(raw) {
  const mode = String(raw ?? "").trim().toLowerCase();
  if (mode === "creator" || mode === "創造") return "cordis";
  return UAC_MODES.includes(mode) ? mode : null;
}

/**
 * The mode new threads use: `UNIEAI_UAC_MODE`, else what `/engine` saved in
 * `$CODEX_HOME/uac/mode`, else standard. Read per thread, so a switch applies
 * to the next session without restarting the server.
 */
export function configuredUacMode({ env = process.env, home = unieaiHome() } = {}) {
  const fromEnv = parseUacMode(env.UNIEAI_UAC_MODE);
  if (fromEnv) return fromEnv;
  try {
    return parseUacMode(readFileSync(join(home, "uac", "mode"), "utf8")) ?? "standard";
  } catch {
    return "standard";
  }
}

/** unieai plugins that add tools; minimal mode has only its shell. */
const TOOL_PLUGINS = new Set([
  "unieai-exec",
  "unieai-edit-observe",
  "unieai-skills",
  "unieai-edit-rescue",
  "unieai-edit-feedback",
  "unieai-apply-patch",
  "unieai-web-search",
  "unieai-vision-fallback",
  "unieai-wait-agents",
  "unieai-schedule",
]);

/** The ACP profile's tool rows that minimal mode turns off. */
const MINIMAL_DISABLED = [
  "tool-bash",
  "tool-pwsh",
  "tool-jobs",
  "tool-fs",
  "tool-fs-search",
  "tool-skill",
  "tool-subagent-control",
  "tool-subagent",
  "tool-subagent-fork",
  "tool-workflow",
  "tool-todo",
  "tool-goal",
  "tool-ralph",
  "tool-web",
  "tool-plugin-manager",
  // rabi 0.2.2's team task board (off until a session turns Team mode on).
  "tool-agent-team",
  "plan-mode",
];

/**
 * rabi-base rows that reach DeepSeek's own services: the official API and
 * account providers, its search/fetch API, the account login, the request
 * extensions that ride along with official-API calls (one carries the session
 * log), the plugin inventory report, and the feedback telemetry exporter
 * (rabi-otel-collector.deepseeksvc.com). uac talks to models only through the
 * UnieAI gateway or the user's connected servers, so none of them has a job;
 * off, a DEEPSEEK_API_KEY in the environment or a project's `.env` cannot
 * wake them either. RABI_TELEMETRY_DISABLED stays set as well.
 */
export const DEEPSEEK_ROWS_OFF = Object.freeze([
  "llm-deepseek",
  "llm-deepseek-account",
  "deepseek-account",
  "deepseek-llm-api-extensions",
  "session-log-deepseek",
  "plugin-package-inventory-deepseek",
  "web-search-deepseek",
  "web-deepseek-api",
  "session-telemetry-otel",
]);

/** The plugins `mode` keeps from `plugins`. */
export function pluginsForMode(plugins, mode) {
  return mode === "minimal" ? plugins.filter((plugin) => !TOOL_PLUGINS.has(plugin.id)) : plugins;
}

/** The rows and inserts that turn the flat standard composition into `mode`. */
export function modePatch(mode) {
  const disable = (id) => [`- id: ${id}`, "  disabled: true"];
  switch (mode) {
    case "ptc":
      // rabi 0.2.2 made the presentation a deployment executor (the `tools`
      // row's `mode` key is gone): swap the native executor for the PTC one,
      // both rows of the base composition. run_code is PTC mode's composition
      // surface; a second model-authored orchestration tool beside it is what
      // the preset turns off.
      return {
        rows: [...disable("tool-executor-native"), "- id: tool-executor-ptc", "  disabled: false", ...disable("tool-workflow")],
        inserts: [],
      };
    case "cordis":
      // tool-cordis waits on `cordisInspect`, which the host runner provides
      // (rabi's web app mounts it; the ACP profile does not).
      return {
        rows: [],
        inserts: [
          "    - id: cordis-host-runner",
          "      name: '@unieai/rabi-cordis-host-runner'",
          "    - id: tool-cordis",
          "      name: '@unieai/rabi-tool-cordis'",
        ],
      };
    case "minimal":
      return {
        rows: MINIMAL_DISABLED.flatMap(disable),
        inserts: [
          "    - id: persistent-shell",
          "      name: cordis:group",
          "      group: true",
          "      isolate:",
          "        terminals: true",
          "      config:",
          "        - id: pty",
          "          name: '@unieai/rabi-terminal'",
          "        - id: terminal-bash",
          "          name: '@unieai/rabi-terminal-bash'",
          "          config:",
          "            timeoutMs: 300000",
          "        - id: persistent-bash",
          "          name: '@unieai/rabi-tool-bash-persistent'",
          "          config:",
          "            timeoutMs: 300000",
        ],
      };
    default:
      return { rows: [], inserts: [] };
  }
}

/**
 * The plugins uac loads: the `cli` profile of the vendored uac-plugins
 * catalog, narrowed by `UNIEAI_RABI_PLUGINS` (`off`, or a comma list of ids)
 * for A/B runs.
 */
export function selectPlugins(env = process.env) {
  return selectCatalogPlugins({ profile: "cli", env });
}

const indent = (text, spaces) => text.split("\n").map((line) => (line ? " ".repeat(spaces) + line : line)).join("\n");

/**
 * The patch rabi loads last: the ACP route (it ignores `agent-default-model`),
 * the UnieAI persona, harness settings ported from codex, and UnieAI plugins
 * (unieai-control serves what ACP does not). A patch row replaces a row's
 * whole config, so each row restates the fields it keeps.
 */
export function renderPatch({
  defaultModel,
  // The rabi provider `defaultModel` belongs to (a self-hosted server's id).
  defaultProvider = RABI_PROVIDER_ID,
  controlSocket = null,
  pluginUrl = CONTROL_PLUGIN_URL,
  plugins = [],
  acp = true,
  persona = true,
  home = unieaiHome(),
  gatewayBaseUrl = null,
  visionModel = null,
  // Where visionModel is served when not on the gateway (a self-hosted
  // server), and the env var its key is referenced by.
  visionBaseUrl = null,
  visionKeyRef = null,
  // A smaller account model for auto mode's reviewer; else the session's own.
  autoApprovalModel = null,
  mode = "standard",
  // publish_artifact and the bundled `artifact` skill (not in minimal mode).
  artifacts = false,
  artifactsUrl = ARTIFACTS_PLUGIN_URL,
  // unieai-tool-search's config, or null to leave it out (UNIEAI_TOOL_SEARCH=off).
  toolSearch = toolSearchConfig(),
  toolSearchUrl = TOOL_SEARCH_PLUGIN_URL,
  // Windows only: what resolveWindowsSandbox found, or null.
  windowsSandbox = null,
  wslSandboxUrl = WSL_SANDBOX_PLUGIN_URL,
}) {
  const q = yamlQuote;
  plugins = pluginsForMode(plugins, mode);
  artifacts = artifacts && mode !== "minimal";
  const execTools = plugins.some((plugin) => plugin.execTools);
  // The shell goes to WSL when WSL works, or when it is required (it then
  // refuses to run). Only unieai-exec knows how to get there.
  const wsl = execTools && (windowsSandbox?.available || windowsSandbox?.required) ? windowsSandbox : null;
  const lines = [];
  if (acp) {
    lines.push("- id: acp", "  config:", `    provider: ${defaultProvider}`, `    model: ${q(defaultModel)}`);
  }
  if (persona) {
    // The measured-failure rules ship inert: they are written from benchmark
    // trajectories but have not been scored yet, and a prompt that reads well
    // is not evidence that it helps. UNIEAI_PERSONA_RIGOR=1 turns them on,
    // which is how the A/B arm runs; the default flips once there is a number.
    const text = buildPersona({
      execTools,
      shellOnly: mode === "minimal",
      rigor: process.env.UNIEAI_PERSONA_RIGOR === "1",
      attribution: configuredAttribution(home),
    });
    // No working directory here: rabi 0.2 states it in the runtime context
    // (user side, so the system prompt stays cacheable) and no longer
    // registers a {{cwd}} prompt variable.
    lines.push(
      "- id: system-prompt",
      "  config:",
      "    includeHarnessIdentity: false",
      "    includeRuntimeContext: true",
      "    personaPrefix: |",
      indent(text, 6),
    );
  }
  lines.push(
    // Leave a quarter of the window for reasoning and output, and give the
    // summary room: thinking models truncate an 8k summary.
    // rabi compacts at min(W x thresholdRatio, W - maxTokens - headroomTokens),
    // and headroomTokens defaults to 65536 (sized for 1M windows): on a 131k
    // window that is 65.5k, not 98k, and a window of 64k or less never
    // compacted automatically. Stored uac sessions (DeepSeek-V4.1-Flash, 131k)
    // compacted at a median 65.2k prompt tokens, left 47.7k, ~20 steps apart.
    // A small headroom lets the ratio decide for every window from 32k up.
    "- id: compaction-basic",
    "  config:",
    "    thresholdRatio: 0.75",
    "    headroomTokens: 8192",
    "    retainRatio: 0.15",
    "    maxTokens: 16384",
    "    compactionRetries: 2",
    "    maxOverflowRetries: 2",
    // Codex keeps ~10k tokens of a tool result. The spill preview keeps head
    // and tail and the full text stays readable. rabi's key is
    // maxInlineTokens (estimated at ~4 bytes a token); the maxInlineBytes
    // this row used to set is not one, so the row turned spill-policy off
    // (the base composition's own cap is 12500 tokens). With exec tools the
    // cap stays above a full 64 KiB read and unieai-exec's own ~44KB cut, so
    // it only catches outliers (an MCP result, a huge grep); without them,
    // ~24KB as before.
    "- id: spill-policy",
    "  config:",
    `    maxInlineTokens: ${execTools ? 16384 : 6000}`,
    // Above rabi's own 50 KiB default: a lower cap turned single reads into
    // windowed ones (41 reads where 57 KiB would have been one).
    "- id: tool-fs",
    "  config:",
    "    readMaxBytes: 65536",
    "- id: tool-jobs",
    "  config:",
    "    waitTimeoutMs: 60000",
    "    maxWaitTimeoutMs: 1800000",
    "- id: jobs",
    "  config:",
    "    maxConcurrentJobsPerOwner: 16",
    // One level of delegation: the persona tells the main agent to delegate
    // independent pieces, and a child that read the same rule must not fan
    // out again. rabi's own default is also 1; pinning it keeps that true if
    // upstream changes it. The row's whole config is restated (8 is rabi's
    // default for concurrent children).
    "- id: subagent",
    "  config:",
    "    maxDepth: 1",
    "    maxActiveSubagents: 8",
  );
  // Full-text search over earlier sessions of this workspace. rabi-base mounts
  // the sqlite query index with `openAt: never` (the web sidebar then matches
  // titles only) and the ACP profile ships no model-facing session tools.
  // `first-search` builds a throwaway index from the persisted sessions when
  // the agent first asks, so nothing extra has to be kept tidy on disk.
  if (mode !== "minimal") {
    // A patch row replaces the whole config object, so restate `path` (the
    // row's only required key).
    lines.push("- id: session-query-sqlite", "  config:", "    path: ':memory:'", "    openAt: first-search");
  }
  // rabi's web_search needs a DeepSeek key uac does not have. unieai-web-search
  // replaces it (and owns this row); without that plugin, just turn it off.
  if (mode !== "minimal" && !plugins.some((plugin) => plugin.id === "unieai-web-search")) {
    lines.push("- id: tool-web", "  config:", "    fetch: true", "    search: false", "    searchTimeoutMs: 60000");
  }
  // One layout for both engines: the user's AGENTS.md (and, through
  // unieai-skills and unieai-agents, their skills and agent definitions) live
  // in the UnieAI home, not rabi's.
  lines.push("- id: agent-instructions", "  config:", "    maxBytes: 65536", `    rabiHome: ${q(home)}`);
  const parts = renderPatchParts({
    plugins,
    profile: "cli",
    config: {
      "unieai-exec": wsl ? { shellNote: shellNote(wsl) } : {},
      "unieai-skills": artifacts ? { home, bundledSkillDir: BUNDLED_SKILLS_DIR } : { home },
      "unieai-agents": { home },
      "unieai-web-search": { gatewayBaseUrl },
      "unieai-vision-fallback": visionModel
        ? { gatewayBaseUrl: visionBaseUrl ?? gatewayBaseUrl, visionModel, ...(visionKeyRef ? { gatewayKeyRef: visionKeyRef } : {}) }
        : {},
      "unieai-auto-approval": autoApprovalModel ? { model: autoApprovalModel } : {},
    },
  });
  lines.push(...parts.rows);
  const modeRows = modePatch(mode);
  lines.push(...modeRows.rows);
  const inserts = [];
  if (wsl) {
    // One shell, not two: PowerShell would run under the Windows runner.
    lines.push("- id: sandbox", "  disabled: true", "- id: tool-pwsh", "  disabled: true");
    inserts.push(
      "    - id: unieai-wsl-sandbox",
      `      name: ${q(wslSandboxUrl)}`,
      "      config:",
      ...Object.entries(wsl).map(([key, value]) => `        ${key}: ${JSON.stringify(value)}`),
    );
  }
  if (controlSocket) {
    inserts.push(
      "    - id: unieai-control",
      `      name: ${q(pluginUrl)}`,
      "      config:",
      `        socket: ${q(controlSocket)}`,
      `        provider: ${defaultProvider}`,
      `        model: ${q(defaultModel)}`,
    );
  }
  // rabi-base (the ACP profile) leaves out the ask tool; the control plugin
  // answers it through the client, so it is only offered with one.
  if (controlSocket) {
    inserts.push("    - id: tool-ask-user", "      name: '@unieai/rabi-tool-ask-user'");
  }
  // The date, appended as a user-role snapshot so the system prefix stays put.
  inserts.push(
    "    - id: time-context",
    "      name: '@unieai/rabi-time-context'",
    "      config:",
    "        refreshIntervalMs: 1800000",
  );
  // create_worktree: a new branch and checkout under <repo>/.agents/worktrees
  // that the session moves into. rabi ships it off (its GUI turns it on);
  // minimal mode keeps only its shell.
  if (mode !== "minimal") {
    inserts.push(
      "    - id: worktree",
      "      name: '@unieai/rabi-experimental-worktree'",
      "    - id: tool-worktree",
      "      name: '@unieai/rabi-experimental-tool-worktree'",
    );
  }
  // MCP tool schemas past a share of the window wait behind tool_search.
  if (toolSearch) {
    const entries = Object.entries(toolSearch);
    inserts.push("    - id: unieai-tool-search", `      name: ${q(toolSearchUrl)}`);
    if (entries.length > 0) inserts.push("      config:", ...entries.map(([key, value]) => `        ${key}: ${JSON.stringify(value)}`));
  }
  if (artifacts) {
    inserts.push("    - id: unieai-artifacts", `      name: ${q(artifactsUrl)}`, "      config:", `        home: ${q(home)}`);
  }
  // Reading earlier sessions: what `rabi-experimental-session-search` bundles,
  // spelled out so it shares the index opened above instead of mounting a
  // second one in an isolated scope.
  if (mode !== "minimal") {
    inserts.push("    - id: tool-session-query", "      name: '@unieai/rabi-tool-session-query'");
    // A loop the user asks for explicitly, one fresh agent per round. The
    // bundle also mounts its own workflow engine; the ACP profile already has
    // one over the same `spawn` provider, so only the tool is added.
    inserts.push(
      "    - id: tool-ralph",
      "      name: '@unieai/rabi-tool-ralph'",
      "      config:",
      "        subagentProvider: spawn",
      "        maxRounds: 64",
    );
  }
  inserts.push(...parts.inserts, ...modeRows.inserts);
  // Last, so no row above can turn one back on.
  lines.push(...DEEPSEEK_ROWS_OFF.flatMap((id) => [`- id: ${id}`, "  disabled: true"]));
  lines.push("- insert:", ...inserts);
  return `${lines.join("\n")}\n`;
}

/**
 * The account model to describe images with when `defaultModel` cannot see
 * them: null when the default model takes images or no model does. Prefers a
 * model of the same family (a shared name prefix), then one named for vision.
 */
export function pickVisionModel(catalog, defaultModel) {
  const accepts = (model) => (model?.input_modalities ?? model?.inputModalities ?? []).includes("image");
  const current = catalog.find((model) => model?.id === defaultModel);
  if (current && accepts(current)) return null;
  const candidates = catalog.filter(accepts).map((model) => model.id);
  if (candidates.length === 0) return null;
  const family = String(defaultModel ?? "").split(/[-_]/).slice(0, 2).join("-").toLowerCase();
  const score = (id) => (family && id.toLowerCase().startsWith(family) ? 2 : 0) + (/vision|-vl\b|-vl-/i.test(id) ? 1 : 0);
  return [...candidates].sort((a, b) => score(b) - score(a))[0];
}

/** The same catalog model, or its stable alias if a release suffix was removed. */
export function replacementModel(model, listed) {
  if (!model) return null;
  if (listed.includes(model)) return model;
  // Platform model ids can lose a dated release suffix when promoted to a
  // stable alias. Prefer that exact alias over a different model family.
  const stable = model.replace(/-\d{4}$/, "");
  return stable !== model && listed.includes(stable) ? stable : null;
}

/** Resolve a Rabi selection without switching to an unrelated billed model. */
export function resolveRabiEntitledModel(model, listed, requireAvailable = false) {
  const selected = replacementModel(model, listed);
  if (selected) return selected;
  if (!model && listed.length) return listed[0];
  if (!requireAvailable && model) return model;
  throw new Error(model
    ? `Model "${model}" is no longer available. Open /model to choose an available model.`
    : "No models are available for this account. Open /model after updating your model access.");
}

/**
 * An explicit choice wins; the TUI's configured model only when the gateway
 * serves it (config.toml may name a model from another provider).
 */
export function pickDefaultModel({ explicit, configured, listed }) {
  if (explicit) return explicit;
  if (configured && listed.length === 0) return configured;
  return replacementModel(configured, listed) ?? listed[0] ?? configured ?? null;
}

/** rabi's credential store: refs by env-var name, reloaded on change. */
/** Local servers take no key, but rabi refuses a provider without one. */
export const LOCAL_KEY_ENV = "UNIEAI_LOCAL_API_KEY";

/**
 * `keys`: { ENV_NAME: value } for self-hosted servers (a placeholder when
 * keyless). rabi rejects the whole store over an empty value, so without a
 * UnieAI sign-in the gateway key is left out rather than written empty.
 */
export function renderCredentials({ apiKey, keys = {} }) {
  const gateway = apiKey ? `  ${GATEWAY_KEY_ENV}: ${JSON.stringify(String(apiKey))}\n` : "";
  const extra = Object.entries(keys).map(([name, value]) => `  ${name}: ${JSON.stringify(String(value || "none"))}\n`);
  return `version: 1\n\nrefs:\n${gateway}  ${LOCAL_KEY_ENV}: "local"\n${extra.join("")}`;
}

function writeAccountFile(path, contents, privateFile = false) {
  try {
    if (readFileSync(path, "utf8") === contents) {
      if (privateFile && (statSync(path).mode & 0o777) !== 0o600) chmodSync(path, 0o600);
      return;
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  // Both files are read by a live Rabi process. Avoid truncating a file
  // while it is being reloaded or triggering reloads for unchanged turns.
  const temp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temp, contents, { mode: 0o600, flag: "wx" });
  try {
    renameSync(temp, path);
  } catch (error) {
    unlinkSync(temp);
    throw error;
  }
}

/**
 * Point rabi at the signed-in account: its models (as last synced from Studio
 * into unieai.json — the TUI syncs on every launch) and its gateway key, and
 * at every self-hosted model server (`<server>/<model>` slugs). Either alone
 * is enough. rabi hot-reloads both files, so a running rabi follows a later
 * sync; call this again before each new thread.
 *
 * `providers` are further OpenAI-compatible providers to declare (config.toml
 * `[model_providers]` a thread asked for), each with its `keyValue`.
 */
export function writeRabiAccount({ env = process.env, localProviders = [], providers = [], unieai = unieaiHome() } = {}) {
  const credentials = loadCredentials();
  const gateway = credentials.signedIn && credentials.gatewayBaseUrl ? credentials : null;
  const selfHosted = loadSelfHostedProviders(unieai);
  if (!gateway && selfHosted.length === 0) {
    throw new Error("unieai-agent-core needs a UnieAI sign-in or a self-hosted model server; run `unieai login` (or `unieai login --api <PRESET|URL>`) first");
  }
  const home = rabiHome(env);
  // An install from before the Rabi rename keeps its sessions.
  if (!env.RABI_HOME) {
    const socketDirs = env.UNIEAI_APP_SERVER_SOCKET ? [dirname(env.UNIEAI_APP_SERVER_SOCKET)] : [];
    migrateLegacyHome(dirname(home), { socketDirs, log: (line) => process.stderr.write(`${line}\n`) });
  }
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const gatewayCatalog = gateway ? credentials.models.filter((m) => m?.id) : [];
  const selfHostedCatalog = selfHosted.flatMap((server) =>
    server.models.map((m) => ({ id: `${server.id}/${m.id}`, input_modalities: m.vision ? ["text", "image"] : ["text"] })),
  );
  const catalog = [...gatewayCatalog, ...selfHostedCatalog];
  const listed = catalog.map((m) => m.id);
  let defaultModel = pickDefaultModel({ explicit: env.UNIEAI_MODEL, configured: configuredModel(unieai), listed });
  // Without a gateway only a self-hosted model can run.
  if (!gateway && !routeModel(defaultModel, selfHosted).server) defaultModel = selfHostedCatalog[0]?.id ?? null;
  if (!defaultModel) {
    throw new Error("no models are available for this UnieAI account; add models in UnieAI Studio");
  }
  const route = routeModel(defaultModel, selfHosted);
  const gatewayIds = gatewayCatalog.map((m) => m.id);
  // The gateway declares the default model even when its listing does not.
  const gatewayModels = route.server ? gatewayIds : [...new Set([defaultModel, ...gatewayIds])];
  const declared = gatewayModels.map((id) => gatewayCatalog.find((m) => m.id === id) ?? { id });
  const models = [...new Set([defaultModel, ...listed])];
  const keys = Object.fromEntries([
    ...selfHosted.map((server) => [selfHostedKeyEnv(server.id), selfHostedKey(server, env)]),
    ...providers.map((provider) => [provider.keyEnv, provider.keyValue]),
  ]);
  writeAccountFile(join(home, ".credentials.yaml"), renderCredentials({ apiKey: gateway?.gatewayApiKey || "", keys }), true);
  writeAccountFile(
    join(home, "settings.yaml"),
    renderSettings({
      baseUrl: gateway?.gatewayBaseUrl ?? null,
      models: declared,
      defaultModel: route.model,
      defaultProvider: route.provider,
      localProviders,
      providers: [...selfHosted.map(selfHostedProviderSpec), ...providers],
    }),
  );
  return {
    home,
    defaultModel,
    defaultRoute: { provider: route.provider, model: route.model },
    models,
    selfHosted,
    gatewayBaseUrl: gateway?.gatewayBaseUrl ?? null,
    vision: pickVisionRoute({ catalog, defaultModel, selfHosted, gatewayBaseUrl: gateway?.gatewayBaseUrl ?? null }),
  };
}

/**
 * Where describe_image sends images when the default model cannot see them:
 * a vision model on the gateway or on a self-hosted server (see
 * pickVisionModel), as renderPatch's vision fields. Null when the default
 * model takes images or no model does.
 */
export function pickVisionRoute({ catalog, defaultModel, selfHosted = [], gatewayBaseUrl = null }) {
  const slug = pickVisionModel(catalog, defaultModel);
  if (!slug) return null;
  const route = routeModel(slug, selfHosted);
  if (route.server) {
    return { visionModel: route.model, visionBaseUrl: route.server.baseUrl, visionKeyRef: selfHostedKeyEnv(route.server.id) };
  }
  return gatewayBaseUrl ? { visionModel: route.model, visionBaseUrl: null, visionKeyRef: null } : null;
}

/** What resolveWindowsSandbox answered, for the life of this process. */
let windowsSandbox = null;

/**
 * What to tell a Windows user whose commands are not in WSL, or null. Without
 * WSL they run under rabi's weaker Windows runner (or, required, not at all).
 */
export function windowsSandboxWarning(sandbox) {
  if (!sandbox || sandbox.available) return null;
  return sandbox.required
    ? `Commands cannot run: UNIEAI_WINDOWS_SANDBOX=wsl and ${sandbox.reason}.`
    : `Commands are not in the WSL sandbox: ${sandbox.reason}. Until then they use the weaker Windows sandbox (UNIEAI_WINDOWS_SANDBOX=native hides this message).`;
}

/**
 * Write rabi's home for the account and return the child environment and command.
 * Throws when the user is not signed in: without a gateway rabi has no model.
 */
export function prepareRabi({ env = process.env, sandboxMode = "workspace-write", controlSocket = null, mode = "standard" } = {}) {
  const { home, defaultModel, defaultRoute, models, gatewayBaseUrl, vision } = writeRabiAccount({ env });
  // One rabi process per mode and per uac server: two servers can share the
  // same rabi home (the same `~/.unieai`, two app-server sockets), and each
  // writes its own control socket into the patch. A shared file would let
  // the later writer point the earlier server's rabi at a socket nobody
  // listens on. The control socket path (it carries the server's pid) names
  // the patch, so a restart re-reads the patch of the server that wrote it.
  const patchPath = join(home, patchName(controlSocket, mode));
  const plugins = pluginsForMode(selectPlugins(env), mode);
  // UNIEAI_AUTO_APPROVAL_MODEL names a cheaper reviewer for auto mode; only
  // a model the account serves (the session's provider routes it).
  const autoApprovalModel = models.includes(env.UNIEAI_AUTO_APPROVAL_MODEL) ? env.UNIEAI_AUTO_APPROVAL_MODEL : null;
  const artifacts = artifactsEnabled(env);
  // Asked once per server: a cold WSL takes seconds to answer.
  windowsSandbox ??= { found: resolveWindowsSandbox({ env }) };
  writeAccountFile(
    patchPath,
    renderPatch({
      defaultModel: defaultRoute.model,
      defaultProvider: defaultRoute.provider,
      controlSocket,
      plugins,
      gatewayBaseUrl,
      ...(vision ?? {}),
      autoApprovalModel,
      mode,
      artifacts,
      toolSearch: toolSearchConfig(env),
      windowsSandbox: windowsSandbox.found,
    }),
    true,
  );

  const childEnv = {
    ...env,
    RABI_HOME: home,
    RABI_TELEMETRY_DISABLED: "1",
    RABI_PERMISSION_MODE: permissionMode(sandboxMode),
  };
  // The launch environment outranks the credential store and is frozen at
  // launch, so a key there would pin rabi to it across a Studio key rotation.
  delete childEnv[GATEWAY_KEY_ENV];
  for (const name of Object.keys(childEnv)) if (/^UNIEAI_SELF_HOSTED_.*_API_KEY$/.test(name)) delete childEnv[name];
  return { env: childEnv, defaultModel, models, controlSocket, mode, plugins: plugins.map((p) => p.id), warning: windowsSandboxWarning(windowsSandbox.found), ...rabiCommand(childEnv, { patch: patchPath }) };
}

/** The app-server protocol's sandbox names -> rabi's permission modes. */
export function permissionMode(sandboxMode) {
  switch (sandboxMode) {
    case "readOnly":
    case "read-only":
      return "read-only";
    case "dangerFullAccess":
    case "danger-full-access":
      return "danger-full-access";
    default:
      return "workspace-write";
  }
}
