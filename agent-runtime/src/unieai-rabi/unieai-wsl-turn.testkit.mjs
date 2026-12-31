// Copyright (c) 2026 UnieAI. All rights reserved.
// For tests: a real rabi whose scripted model runs commands in a given sandbox.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { installedRabiBin, renderPatch, selectPlugins } from "./config.mjs";

const MODEL = "scripted-model";

/** One headless turn of a real rabi whose model makes `calls`, one per step. */
export async function turn({ calls, sandbox, mode = "workspace-write" }) {
  const root = mkdtempSync(join(homedir(), ".unieai-wsl-e2e-"));
  const [rabiHome, unieaiHome, work] = ["rabi", "unieai", "work"].map((dir) => join(root, dir));
  for (const dir of [rabiHome, unieaiHome, work]) mkdirSync(dir);
  const requests = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    const agent = Boolean(body.tools);
    const call = agent ? calls[requests.length] : undefined;
    if (agent) requests.push(body);
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (choices, usage) => res.write(`data: ${JSON.stringify({ id: "r", object: "chat.completion.chunk", model: MODEL, choices, ...(usage ? { usage } : {}) })}\n\n`);
    const delta = call
      ? { tool_calls: [{ index: 0, id: `c${requests.length}`, type: "function", function: { name: "exec_command", arguments: JSON.stringify(call) } }] }
      : { role: "assistant", content: "Done." };
    send([{ index: 0, delta, finish_reason: null }]);
    send([{ index: 0, delta: {}, finish_reason: call ? "tool_calls" : "stop" }]);
    send([], { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 });
    res.end("data: [DONE]\n\n");
    if (agent && !call) server.emit("turn-end");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    writeFileSync(
      join(rabiHome, "settings.yaml"),
      `llm-pi-ai:\n  providers:\n    unieai:\n      apiKeyEnv: UNIEAI_GATEWAY_API_KEY\n      api: openai-completions\n      baseURL: http://127.0.0.1:${server.address().port}/v1\n      models:\n        - id: ${MODEL}\n`,
    );
    const patch = join(rabiHome, "uac.patch.yml");
    const plugins = selectPlugins({ UNIEAI_RABI_PLUGINS: "unieai-exec" });
    writeFileSync(
      patch,
      `- id: agent-default-model\n  config:\n    provider: unieai\n    model: ${MODEL}\n` +
        renderPatch({ defaultModel: MODEL, acp: false, persona: false, home: unieaiHome, plugins, toolSearch: null, windowsSandbox: sandbox }),
    );
    const child = spawn(process.execPath, [installedRabiBin(), "--profile", "headless", "--patch", patch, "--json", "-"], {
      cwd: work,
      env: { ...process.env, RABI_HOME: rabiHome, UNIEAI_HOME: unieaiHome, CODEX_HOME: unieaiHome, RABI_TELEMETRY_DISABLED: "1", RABI_PERMISSION_MODE: mode, UNIEAI_GATEWAY_API_KEY: "k" },
      stdio: ["pipe", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.stdin.end("go");
    let ended = false;
    const code = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`the turn did not end; last messages ${JSON.stringify(requests.at(-1)?.messages.slice(-2))}\n${stderr.slice(-2_000)}`));
      }, 90_000);
      child.once("close", (status) => (clearTimeout(timer), resolve(status)));
      // On Windows node-pty keeps a thread for each terminal it ran, so rabi does
      // not leave by itself after a tty command. uac's server ends it; so do we.
      server.once("turn-end", () => setTimeout(() => (ended = child.exitCode === null && child.kill("SIGKILL")), 10_000).unref());
    });
    if (!ended) assert.equal(code, 0, stderr.slice(-2_000));
    const results = requests.at(-1).messages.filter((m) => m.role === "tool").map((m) => (typeof m.content === "string" ? m.content : m.content.map((p) => p.text ?? "").join("")));
    const file = (name) => (existsSync(join(work, name)) ? readFileSync(join(work, name), "utf8") : null);
    return { results, request: JSON.stringify(requests[0]), outside: existsSync(join(root, "out.txt")), written: file("in.txt"), work, ended };
  } finally {
    server.close();
    rmSync(root, { recursive: true, force: true });
  }
}
