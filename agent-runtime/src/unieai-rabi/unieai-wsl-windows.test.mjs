// Copyright (c) 2026 UnieAI. All rights reserved.
// The WSL sandbox on a real Windows with a real distribution. Set
// UNIEAI_TEST_WSL=1 where WSL 2, bubblewrap and python3 are installed;
// unieai-wsl.test.mjs covers the rest with a stand-in for wsl.exe.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { turn } from "./unieai-wsl-turn.testkit.mjs";
import { confinedArgv, killArgv, linuxCommand, probeWsl, toLinuxPath, wslArgv } from "./unieai-wsl.mjs";

const skip = process.platform === "win32" && process.env.UNIEAI_TEST_WSL ? false : "needs Windows with WSL (UNIEAI_TEST_WSL=1)";
const facts = skip ? null : probeWsl();
const run = ([file, ...args]) => spawnSync(file, args, { encoding: "utf8", timeout: 60_000, env: { ...process.env, WSL_UTF8: "1" } });
const command = (script, cwd = homedir()) => linuxCommand({ argv: ["bash", "-c", script], cwd }, facts);
const confined = (script, policy = { mode: "workspace-write" }, cwd) => run(confinedArgv(command(script, cwd), policy, facts));

test("the probe finds WSL usable", { skip }, () => {
  assert.equal(facts.available, true, facts.reason);
  console.log(JSON.stringify(facts));
});

test("a command survives the real wsl.exe byte for byte", { skip }, () => {
  const script = "printf '%s|' \"a  b\" '*' 'q\"q' 'back\\slash\\' '%PATH%' '^&' '中文'\necho \"$PWD\"\n";
  const out = run(wslArgv(command(script), facts));
  assert.equal(out.stdout, `a  b|*|q"q|back\\slash\\|%PATH%|^&|中文|${toLinuxPath(homedir())}\n`, out.stderr);
});

test("the sandbox writes to a Windows workspace and nowhere else", { skip }, () => {
  const root = mkdtempSync(join(homedir(), ".unieai-wsl-real-"));
  try {
    const work = join(root, "my work");
    mkdirSync(work);
    const policy = { mode: "workspace-write", roots: [toLinuxPath(work, facts)] };
    const inside = confined("echo ok > in.txt", policy, work);
    assert.equal(inside.status, 0, inside.stderr);
    assert.equal(readFileSync(join(work, "in.txt"), "utf8"), "ok\n");
    assert.match(confined("echo no > ../out.txt", policy, work).stderr, /read-only file system/i);
    assert.equal(existsSync(join(root, "out.txt")), false);
    assert.match(confined("echo no > ~/unieai-out.txt", policy, work).stderr, /read-only file system/i);
    assert.match(confined("echo no > x.txt", { mode: "read-only" }, work).stderr, /read-only file system/i);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a sandboxed command cannot start a Windows program", { skip }, () => {
  const cmd = `${facts.mount}/c/Windows/System32/cmd.exe`;
  const start = `cd ${facts.mount}/c && ${cmd} /c echo started-windows`;
  assert.match(run(wslArgv(command(start), facts)).stdout, /started-windows/, "WSL itself can, or this test shows nothing");
  for (const script of [start, `for s in /run/WSL/*_interop; do WSL_INTEROP=$s ${cmd} /c echo started-windows; done`, `unset WSL_INTEROP; ${start}`]) {
    const out = confined(script);
    assert.doesNotMatch(out.stdout, /started-windows/, script);
    console.log(`refused: ${out.stderr.trim().split("\n").at(-1)}`);
  }
  assert.match(confined("python3 -c 'import socket; socket.socket(40, socket.SOCK_STREAM)'").stderr, /PermissionError/);
  assert.match(confined("python3 -c 'import socket; socket.socket(); print(1)'").stdout, /1/);
});

test("stopping a command ends it inside WSL", { skip, timeout: 120_000 }, async () => {
  const token = `t${process.pid}${Date.now()}`;
  const [file, ...args] = confinedArgv(linuxCommand({ argv: ["bash", "-c", "sleep 300 & sleep 300"], cwd: homedir(), token }, facts), { mode: "workspace-write" }, facts);
  const child = spawn(file, args, { stdio: "ignore", windowsHide: true });
  const gone = new Promise((resolve) => child.once("exit", resolve));
  const alive = () => Number(run(wslArgv(["/bin/bash", "-c", `grep -lsaF ${token} /proc/[0-9]*/environ | wc -l`], facts)).stdout.trim());
  for (let i = 0; i < 40 && alive() < 3; i += 1) await new Promise((resolve) => setTimeout(resolve, 250));
  assert.ok(alive() >= 3);
  assert.equal(run(killArgv(token, facts)).status, 0);
  assert.equal(alive(), 0);
  // wsl.exe follows its command, or Rabi would wait on it for ever.
  const ended = await Promise.race([gone.then(() => true), new Promise((resolve) => setTimeout(resolve, 15_000, false))]);
  if (!ended) child.kill();
  assert.ok(ended, "wsl.exe is still running 15 s after its command ended");
});

test("the probe is quick enough for the TUI when WSL is stopped", { skip }, () => {
  run([facts.wslExe, "--shutdown"]);
  const start = Date.now();
  assert.equal(probeWsl().available, true);
  const seconds = (Date.now() - start) / 1000;
  console.log(`cold probe: ${seconds}s`);
  // UAC_START_TIMEOUT in unieai_engine.rs is 50 s on Windows.
  assert.ok(seconds < 30, `${seconds}s`);
});

test("a Rabi turn on Windows runs its commands in the WSL sandbox", { skip, timeout: 180_000 }, async () => {
  const out = await turn({
    sandbox: { ...facts, required: false },
    calls: [
      { cmd: 'echo hi > in.txt && pwd && uname -r && echo "token=${UNIEAI_EXEC_TOKEN:+set}"' },
      { cmd: "echo no > ../out.txt" },
      { cmd: "[ -t 1 ] && echo is-a-tty", tty: true },
    ],
  });
  assert.match(out.results[0], /exited with code 0[\s\S]*WSL2[\s\S]*token=set/i);
  assert.ok(out.results[0].includes(toLinuxPath(out.work, facts)), out.results[0]);
  assert.equal(out.written, "hi\n");
  assert.match(out.results[1], /file access denied under workspace-write mode/);
  assert.equal(out.outside, false);
  assert.match(out.results[2], /is-a-tty/);
});
