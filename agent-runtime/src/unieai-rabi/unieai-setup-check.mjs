// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * unieai-setup-check.mjs — is this machine set up to run commands safely?
 *
 * UnieAI Code does not work around a missing sandbox: it refuses to start a
 * conversation and says what to install. The checks run what the harness will
 * run (rabi-sandbox-local's order on Linux: bubblewrap, then Landlock), so they
 * pass exactly when commands can be confined. macOS always has its sandbox.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";
import { launcherPath, probe as landlockProbe } from "@unieai/node-addon-system/landlock-run";
import { bwrapProfileArgs } from "@unieai/rabi-util-bwrap";

const PROBE_TIMEOUT_MS = 5_000;
const HEAD =
  "UnieAI Code is not set up yet, so it did not start: commands cannot run in a sandbox on this computer.\n" +
  "UnieAI Code 尚未設定完成，無法使用：這台電腦目前不能在沙盒裡執行指令。";
const AGAIN = "Then start UnieAI Code again. / 完成後重新啟動 UnieAI Code。";

const onPath = (name, env) => String(env.PATH ?? "").split(delimiter).some((dir) => dir && existsSync(join(dir, name)));

/** bubblewrap as the harness calls it: "" when it works, else its own error. */
function tryBwrap() {
  const run = spawnSync("bwrap", [...bwrapProfileArgs({ mode: "read-only", workspaceRoot: "/" }), "--", "true"], {
    timeout: PROBE_TIMEOUT_MS,
    encoding: "utf8",
    stdio: ["ignore", "ignore", "pipe"],
  });
  if (run.status === 0) return "";
  return String(run.stderr ?? "").trim().split("\n").at(-1) || run.error?.message || `exit ${run.status}`;
}

const tryLandlock = () => {
  try {
    return landlockProbe(launcherPath(), { timeoutMs: PROBE_TIMEOUT_MS }) !== "unusable";
  } catch {
    return false;
  }
};

/** What a Linux user has to do, or null when a sandbox works. */
export function linuxSandboxProblem({ env = process.env, installed = onPath("bwrap", env), bwrap = tryBwrap, landlock = tryLandlock } = {}) {
  const error = installed ? bwrap() : "";
  if (installed && !error) return null;
  if (landlock()) return null;
  const steps = installed
    ? [
        `bubblewrap is installed but does not work (${error}). / 已安裝 bubblewrap，但無法使用。`,
        "",
        "  Ubuntu 24.04+:",
        "    sudo apt-get install -y apparmor-profiles apparmor-utils",
        "    sudo install -m 0644 /usr/share/apparmor/extra-profiles/bwrap-userns-restrict /etc/apparmor.d/bwrap-userns-restrict",
        "    sudo apparmor_parser -r /etc/apparmor.d/bwrap-userns-restrict",
        "  Other Linux / 其他 Linux:",
        "    sudo sysctl -w kernel.unprivileged_userns_clone=1",
        "  WSL 1: wsl --set-version <distro> 2",
      ]
    : [
        "Install bubblewrap: / 請安裝 bubblewrap：",
        "",
        "  Ubuntu, Debian:  sudo apt-get install -y bubblewrap",
        "  Fedora, RHEL:    sudo dnf install -y bubblewrap",
        "  Arch:            sudo pacman -S bubblewrap",
      ];
  return [
    HEAD,
    "",
    ...steps,
    "",
    AGAIN,
    "Inside a container that is already isolated, use: / 已隔離的容器內可改用：unieai --sandbox danger-full-access",
  ].join("\n");
}

/** What a Windows user has to do, from what resolveWindowsSandbox found, or null. */
export function windowsSandboxProblem(sandbox) {
  if (!sandbox || sandbox.available) return null;
  return [
    HEAD,
    "",
    `${sandbox.reason}.`,
    "",
    "In PowerShell as administrator: / 以系統管理員身分開啟 PowerShell，執行：",
    "",
    "  wsl --install -d Ubuntu",
    "  wsl -d Ubuntu -u root apt-get update",
    "  wsl -d Ubuntu -u root apt-get install -y bubblewrap",
    "",
    AGAIN,
  ].join("\n");
}

/**
 * The server's check: `(fullAccess) => message | null`. A sandbox that worked
 * once is not tried again; one that did not is, so a fix counts at once.
 * On Windows commands run inside WSL even with full access.
 */
export function createSandboxCheck({ platform = process.platform, windowsSandbox = null, linux = linuxSandboxProblem } = {}) {
  let works = false;
  return (fullAccess) => {
    if (platform === "win32") return windowsSandboxProblem(windowsSandbox);
    if (platform !== "linux" || works || fullAccess) return null;
    const problem = linux();
    works = problem === null;
    return problem;
  };
}
