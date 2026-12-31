// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * unieai-wsl-sandbox.mjs — rabi's `ctx.sandbox` on Windows, with the shell in WSL.
 *
 * Takes the place of the `sandbox` row (rabi-sandbox-local) when config.mjs
 * finds WSL usable. unieai-exec prepares its commands with `ctx.sandbox.wsl`
 * and confines them here; whatever else asks for confinement (rabi's git
 * calls, for one) starts a Windows program, which only the Windows runner this
 * class extends can hold.
 *
 * config: the facts of unieai-wsl.mjs's probeWsl, or `{ available: false,
 * reason }` when WSL is required and missing: commands are then refused.
 */
import { spawn } from "node:child_process";
import { SandboxUnavailableError, workspaceWritableRoots } from "@unieai/rabi-sandbox";
import LocalSandboxProvider from "@unieai/rabi-sandbox-local";
import { LINUX_ENTRY, confinedArgv, killArgv, linuxCommand, stopCommand, toLinuxPath, wslArgv } from "./unieai-wsl.mjs";

const KILL_TIMEOUT_MS = 10_000;

export class WslSandboxProvider extends LocalSandboxProvider {
  // The parent's schema would drop these keys.
  static Config = undefined;

  constructor(ctx, config = {}) {
    super(ctx, { runnerCommand: [], runnerFailureSignatures: [], probeTimeoutMs: 5_000 });
    this.facts = config;
    /** What unieai-exec uses to put a command on the Linux side. */
    this.wsl = {
      env: { WSL_UTF8: "1" },
      command: (spec) => linuxCommand(spec, this.usable("workspace-write")),
      /** The argv for a command under danger-full-access. */
      unconfined: (command) => wslArgv(command, this.usable("workspace-write")),
      stopCommand,
      kill: (token) => this.kill(token),
    };
  }

  usable(mode) {
    if (!this.facts.available) throw new SandboxUnavailableError(mode, this.facts.reason ?? "WSL is not available");
    return this.facts;
  }

  async confine(argv, policy, signal) {
    if (argv[0] !== LINUX_ENTRY) return super.confine(argv, policy, signal);
    signal?.throwIfAborted();
    const facts = this.usable(policy.mode);
    const roots = workspaceWritableRoots(policy).map((root) => toLinuxPath(root, facts));
    return {
      argv: confinedArgv(argv, { mode: policy.mode, roots }, facts),
      enforcement: "full",
      // The last two are WSL's own words when a Windows program cannot start.
      denialSignatures: ["read-only file system", "utilbindvsockanyport", "utilconnect"],
      runnerFailureRules: [{ fatalSignatures: ["bwrap: ", "error code: wsl/"] }],
    };
  }

  kill(token) {
    return new Promise((resolve) => {
      const [file, ...args] = killArgv(token, this.facts);
      const child = spawn(file, args, { stdio: "ignore", windowsHide: true, timeout: KILL_TIMEOUT_MS });
      child.once("error", () => resolve(false));
      child.once("exit", (code) => resolve(code === 0));
    });
  }
}

export default WslSandboxProvider;
