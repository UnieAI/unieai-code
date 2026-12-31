// Copyright (c) 2026 UnieAI. All rights reserved.
// Commands in WSL: paths, the argv that survives wsl.exe, the sandbox itself
// (the real bubblewrap, behind a stand-in for wsl.exe), what the probe tells a
// user whose WSL is not ready, and a turn of a real rabi through all of it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { installedRabiBin, renderPatch, selectPlugins, windowsSandboxWarning } from "./config.mjs";
import {
  BOOTSTRAP,
  bwrapArgs,
  confinedArgv,
  killArgv,
  linuxCommand,
  probeWsl,
  resolveWindowsSandbox,
  toLinuxPath,
  withoutWindowsPath,
  wslArgv,
  wslExecutable,
} from "./unieai-wsl.mjs";

const scratch = mkdtempSync(join(tmpdir(), "unieai-wsl-"));
process.on("exit", () => rmSync(scratch, { recursive: true, force: true }));
/** Runs what follows --exec, as wsl.exe would in the distribution. */
const wslExe = join(scratch, "wsl.exe");
writeFileSync(wslExe, '#!/bin/bash\nwhile [ "$1" != --exec ]; do shift; done\nshift\nexec "$@"\n');
chmodSync(wslExe, 0o755);
const facts = { available: true, wslExe, distro: null, mount: "/mnt", masks: [], path: null };
const run = ([file, ...args], options = {}) => spawnSync(file, args, { encoding: "utf8", timeout: 20_000, ...options });
const confinement = run(confinedArgv(linuxCommand({ argv: ["true"], cwd: "/" }, facts), { mode: "read-only" }, facts));
const skip = confinement.status === 0 ? false : `bubblewrap does not run here: ${confinement.stderr}`;
const confined = (script, policy, extra = {}) =>
  run(confinedArgv(linuxCommand({ argv: ["bash", "-c", script], cwd: policy.cwd ?? "/" }, { ...facts, ...extra }), policy, { ...facts, ...extra }));

test("Windows paths become the distribution's", () => {
  assert.equal(toLinuxPath("C:\\work\\my app\\"), "/mnt/c/work/my app");
  assert.equal(toLinuxPath("D:/a/b"), "/mnt/d/a/b");
  assert.equal(toLinuxPath("C:\\"), "/mnt/c");
  assert.equal(toLinuxPath("c:\\x", { mount: "" }), "/c/x", "wsl.conf can mount drives at the root");
  assert.equal(toLinuxPath("\\\\?\\C:\\long\\path"), "/mnt/c/long/path");
  assert.equal(toLinuxPath("/home/me"), "/home/me");
  assert.equal(toLinuxPath("\\\\wsl.localhost\\Ubuntu\\home\\me", { distro: "ubuntu" }), "/home/me");
  assert.equal(toLinuxPath("\\\\wsl$\\Ubuntu"), "/");
  assert.throws(() => toLinuxPath("\\\\wsl$\\Debian\\x", { distro: "Ubuntu" }), /UNIEAI_WSL_DISTRO=Debian/);
  assert.throws(() => toLinuxPath("\\\\server\\share\\x"), /cannot be reached from WSL/);
  assert.equal(withoutWindowsPath("/usr/bin:/mnt/c/Program Files/nodejs:/mnt/data/bin:/bin"), "/usr/bin:/mnt/data/bin:/bin");
});

test("a command reaches bash byte for byte, and nothing wsl.exe could mangle is on its command line", () => {
  assert.doesNotMatch(BOOTSTRAP, /["\\\n]/);
  const script = "printf '%s|' \"a  b\" '*' \"$HOME\" 'q\"q' 'back\\slash' '中文'\necho \"$PWD $X\"\n";
  const argv = wslArgv(linuxCommand({ argv: ["bash", "-c", script], cwd: "/usr", env: { X: "x  y *" } }, facts), facts);
  for (const arg of argv.slice(1)) assert.doesNotMatch(arg, /["\\\n]/);
  const out = run(argv, { env: { ...process.env, HOME: "/h" } });
  assert.equal(out.stdout, "a  b|*|/h|q\"q|back\\slash|中文|/usr x  y *\n", out.stderr);
  assert.throws(() => wslArgv(["bash", "-c", "x".repeat(30_000)], facts), /too long for Windows/);
  assert.equal(wslExecutable({ SystemRoot: "D:\\Win" }), "D:\\Win\\System32\\wsl.exe");
});

test("the sandbox writes only where the policy says", { skip }, () => {
  // Outside /tmp: the sandbox has its own.
  const root = mkdtempSync(join(homedir(), ".unieai-wsl-test-"));
  try {
    const work = join(root, "work");
    mkdirSync(work);
    const policy = { mode: "workspace-write", roots: [work], cwd: work };
    assert.equal(confined("echo ok > in.txt && cat in.txt", policy).stdout, "ok\n");
    const outside = confined(`echo no > ${root}/out.txt`, policy);
    assert.notEqual(outside.status, 0);
    assert.match(outside.stderr, /read-only file system/i);
    assert.equal(existsSync(join(root, "out.txt")), false);
    assert.match(confined("echo no > x.txt", { mode: "read-only", cwd: work }).stderr, /read-only file system/i);
    assert.equal(existsSync(join(work, "x.txt")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a sandboxed command cannot reach what starts Windows programs", { skip }, () => {
  const policy = { mode: "workspace-write" };
  const socket = (family) => `python3 -c 'import socket; socket.socket(${family}, socket.SOCK_STREAM); print("open")'`;
  assert.match(confined(socket(40), policy).stderr, /PermissionError/, "AF_VSOCK is refused");
  assert.equal(confined(socket("socket.AF_INET"), policy).stdout, "open\n", "ordinary network access stays");
  assert.equal(confined(socket("socket.AF_UNIX"), policy).stdout, "open\n");
  const uring = `python3 -c 'import ctypes; l = ctypes.CDLL(None, use_errno=True); print(l.syscall(425, 1, 0), ctypes.get_errno())'`;
  assert.equal(confined(uring, policy).stdout, "-1 1\n", "io_uring opens sockets too");

  assert.notEqual(confined("ls -A /usr/share", policy).stdout, "");
  assert.equal(confined("ls -A /usr/share", policy, { masks: ["/usr/share"] }).stdout, "", "the interop directory is hidden");
  assert.deepEqual(bwrapArgs(policy, { masks: ["/run/WSL"] }).filter((_, i, all) => all[i - 1] === "--tmpfs"), ["/run/WSL", "/tmp"]);

  const path = "/usr/bin:/bin:/mnt/c/Windows/System32";
  assert.equal(confined('echo "$PATH"', policy, { path }).stdout, "/usr/bin:/bin\n");
  assert.equal(run(wslArgv(linuxCommand({ argv: ["bash", "-c", 'echo "$PATH"'], cwd: "/" }, { ...facts, path }), facts)).stdout, `${path}\n`, "full access keeps Windows programs");
});

test("a stopped command does not live on in WSL", { skip }, async () => {
  const token = `t${process.pid}${Date.now()}`;
  const [file, ...args] = confinedArgv(linuxCommand({ argv: ["bash", "-c", "sleep 300 & sleep 300"], cwd: "/", token }, facts), { mode: "workspace-write" }, facts);
  const child = spawn(file, args, { stdio: "ignore" });
  const gone = new Promise((resolve) => child.once("exit", resolve));
  const alive = () => run(["bash", "-c", `grep -lsaF ${token} /proc/[0-9]*/environ | wc -l`]).stdout.trim();
  for (let i = 0; i < 50 && Number(alive()) < 3; i += 1) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.notEqual(alive(), "0");
  assert.equal(run(killArgv(token, facts)).status, 0);
  await gone;
  assert.equal(alive(), "0");
  assert.throws(() => killArgv("a; rm", facts), /bad exec token/);
});

test("the probe says what is missing and how to get it", { skip }, () => {
  const ok = { mount: "/mnt/c/", release: "6.6.87-microsoft-standard-WSL2", bwrap: "/usr/bin/bwrap", path: "/usr/bin" };
  const probe = (over = {}, { env = {}, trial = { status: 0 }, first = {} } = {}) => {
    let call = 0;
    const stdout = Object.entries({ ...ok, ...over }).map(([k, v]) => `${k}=${v}`).concat("mask=/run/WSL").join("\n");
    return probeWsl({ env, wslExe, spawn: () => (call++ === 0 ? { status: 0, stdout, stderr: "", ...first } : trial) });
  };
  assert.deepEqual(probe(), { available: true, wslExe, distro: null, mount: "/mnt", masks: ["/run/WSL"], path: "/usr/bin" });
  assert.equal(probe({ mount: "/c/" }).mount, "");
  assert.match(probeWsl({ env: {}, exists: () => false }).reason, /wsl --install/);
  assert.match(probe({ release: "4.4.0-19041-Microsoft" }).reason, /WSL 1/);
  assert.match(probe({ bwrap: "" }, { env: { UNIEAI_WSL_DISTRO: "Debian" } }).reason, /wsl -d Debian -u root apt-get install -y bubblewrap/);
  assert.match(probe({}, { trial: { status: 1, stderr: "bwrap: no userns\n" } }).reason, /does not work in WSL \(bwrap: no userns\)/);
  assert.match(probe({}, { first: { status: 1, stdout: "", stderr: "no distribution\r\nError code: Wsl/X\r\n" } }).reason, /no usable WSL distribution \(Error code: Wsl\/X\)/);
  assert.match(probe({}, { first: { status: null, stdout: "", error: { code: "ETIMEDOUT" } } }).reason, /in time/);
});

test("Windows uses WSL unless told otherwise; other systems never ask", () => {
  const probe = () => ({ available: false, reason: "no WSL" });
  const on = (value, platform = "win32") => resolveWindowsSandbox({ env: { UNIEAI_WINDOWS_SANDBOX: value }, platform, probe });
  assert.equal(on(undefined, "linux"), null);
  assert.equal(on("native"), null);
  assert.deepEqual(on(undefined), { available: false, reason: "no WSL", required: false });
  assert.equal(on("wsl").required, true);

  const plugins = selectPlugins({ UNIEAI_RABI_PLUGINS: "unieai-exec" });
  const patch = (windowsSandbox) => renderPatch({ defaultModel: "A", plugins, windowsSandbox });
  assert.equal(patch(on(undefined)), patch(null), "without WSL the Windows composition is what it was");
  for (const sandbox of [{ ...facts, required: false }, on("wsl")]) {
    assert.match(patch(sandbox), /- id: sandbox\n {2}disabled: true\n- id: tool-pwsh\n {2}disabled: true/);
    assert.match(patch(sandbox), /- id: unieai-wsl-sandbox\n/);
    assert.match(patch(sandbox), /shellNote: "Where commands run/);
  }
  assert.equal(windowsSandboxWarning(null), null);
  assert.equal(windowsSandboxWarning(facts), null);
  assert.match(windowsSandboxWarning(on(undefined)), /weaker Windows sandbox/);
  assert.match(windowsSandboxWarning(on("wsl")), /Commands cannot run/);
});

const MODEL = "scripted-model";

/** One headless turn of a real rabi whose model makes `calls`, one per step. */
async function turn({ calls, sandbox, mode = "workspace-write" }) {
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
    const code = await new Promise((resolve) => child.once("close", resolve));
    assert.equal(code, 0, stderr.slice(-2_000));
    const results = requests.at(-1).messages.filter((m) => m.role === "tool").map((m) => (typeof m.content === "string" ? m.content : m.content.map((p) => p.text ?? "").join("")));
    const file = (name) => (existsSync(join(work, name)) ? readFileSync(join(work, name), "utf8") : null);
    return { results, request: JSON.stringify(requests[0]), outside: existsSync(join(root, "out.txt")), written: file("in.txt"), work };
  } finally {
    server.close();
    rmSync(root, { recursive: true, force: true });
  }
}

test("a Rabi turn runs its commands through WSL and its sandbox", { skip, timeout: 120_000 }, async () => {
  const out = await turn({
    sandbox: { ...facts, required: false },
    calls: [
      { cmd: 'echo hi > in.txt && pwd && echo "token=${UNIEAI_EXEC_TOKEN:+set}"' },
      { cmd: "echo no > ../out.txt" },
      { cmd: "[ -t 1 ] && echo is-a-tty", tty: true },
    ],
  });
  assert.match(out.request, /runs bash inside WSL/, "the model is told where its shell is");
  assert.match(out.results[0], new RegExp(`Process exited with code 0[\\s\\S]*${out.work}\\ntoken=set`));
  assert.equal(out.written, "hi\n");
  assert.match(out.results[1], /\[sandbox: file access denied under workspace-write mode\]/);
  assert.equal(out.outside, false);
  assert.match(out.results[2], /is-a-tty/);
});

test("with full access commands still run in WSL, without the sandbox", { skip, timeout: 120_000 }, async () => {
  const out = await turn({ sandbox: { ...facts, required: false }, mode: "danger-full-access", calls: [{ cmd: 'echo x > ../out.txt; echo "token=${UNIEAI_EXEC_TOKEN:+set}"' }] });
  assert.match(out.results[0], /token=set/);
  assert.equal(out.outside, true);
});

test("when WSL is required and missing, no command runs", { timeout: 120_000 }, async () => {
  const out = await turn({ sandbox: { available: false, reason: "WSL is not installed", required: true }, calls: [{ cmd: "echo x > in.txt" }] });
  assert.match(out.results[0], /WSL is not installed/);
  assert.equal(out.written, null);
});
