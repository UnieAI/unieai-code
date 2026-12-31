// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * unieai-wsl.mjs — running a command inside WSL 2 from Windows.
 *
 * Windows has no kernel sandbox a coding agent's shell can use the way Linux
 * has bubblewrap: rabi's own Windows runner (a restricted token plus ACLs)
 * leaves reads open and reports itself as partial. With WSL 2 the shell runs
 * in a Linux distribution under the same bubblewrap profile Linux gets.
 *
 * Everything here is pure or takes its `spawn` as an argument, so it is tested
 * on Linux with a stand-in for wsl.exe and the real bubblewrap. The rabi
 * plugin over it is unieai-wsl-sandbox.mjs.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { win32 } from "node:path";

/** Program that marks an argv as Linux-side; never the name of a Windows one. */
export const LINUX_ENTRY = "/usr/bin/env";
/** In every command's environment, so its processes can be found again. */
export const TOKEN_ENV = "UNIEAI_EXEC_TOKEN";
/** The file descriptor bubblewrap reads its seccomp filter from. */
const SECCOMP_FD = 9;
/** CreateProcess takes 32767 characters, wsl.exe's own part included. */
const MAX_COMMAND_LINE = 32_000;

/**
 * wsl.exe re-parses its command line, and quotes, backslashes and newlines do
 * not all survive that. So the real argv travels as one base64 word (NUL
 * separated) and this script, which holds none of those characters, rebuilds
 * and execs it. `set -f` and an empty IFS keep the unquoted expansion literal.
 * $0 is the argv, $1 the seccomp filter when there is one.
 */
export const BOOTSTRAP =
  `set -f;IFS=;mapfile -d '' -t a< <(base64 -d<<<$0);[ $1 ]&&exec ${SECCOMP_FD}< <(base64 -d<<<$1);exec \${a[@]}`;

/** wsl.exe by absolute path: a workspace must not be able to supply its own. */
export function wslExecutable(env = process.env) {
  const root = env.SystemRoot || env.SYSTEMROOT || env.windir || "C:\\Windows";
  return win32.join(root, "System32", "wsl.exe");
}

/** The Windows argv that runs `argv` in the distribution. */
export function wslArgv(argv, { wslExe, distro = null, seccomp = null }) {
  if (argv.some((arg) => arg === "" || arg.includes("\0"))) throw new Error("a WSL command cannot carry an empty or NUL argument");
  const out = [
    wslExe,
    ...(distro ? ["-d", distro] : []),
    // The command changes directory itself; a Windows cwd WSL cannot map only warns.
    "--cd",
    "~",
    "--exec",
    "/bin/bash",
    "-c",
    BOOTSTRAP,
    Buffer.from(`${argv.join("\0")}\0`, "utf8").toString("base64"),
    ...(seccomp ? [seccomp] : []),
  ];
  if (out.reduce((sum, arg) => sum + arg.length + 3, 0) > MAX_COMMAND_LINE) {
    throw new Error("the command is too long for Windows to start; write it to a script file in the workspace and run that");
  }
  return out;
}

/**
 * A Windows path as the distribution sees it. `mount` is where drives are
 * mounted (`/mnt` unless wsl.conf says otherwise). A Linux path is returned
 * as it is, and `\\wsl.localhost\<distro>\…` becomes the distribution's own.
 */
export function toLinuxPath(path, { mount = "/mnt", distro = null } = {}) {
  if (path.startsWith("/")) return path;
  const plain = path.replace(/^\\\\\?\\(?!UNC\\)/i, "");
  const drive = /^([a-zA-Z]):(?:[\\/]+(.*))?$/s.exec(plain);
  if (drive) {
    const rest = (drive[2] ?? "").replace(/[\\/]+/g, "/").replace(/\/$/, "");
    return `${mount}/${drive[1].toLowerCase()}${rest ? `/${rest}` : ""}`;
  }
  const share = /^\\\\(?:\?\\UNC\\)?(?:wsl\$|wsl\.localhost)\\([^\\/]+)(.*)$/is.exec(path);
  if (share) {
    if (distro && share[1].toLowerCase() !== distro.toLowerCase()) {
      throw new Error(`${path} is in the WSL distribution ${share[1]}, but commands run in ${distro}; set UNIEAI_WSL_DISTRO=${share[1]}`);
    }
    return share[2].replace(/[\\/]+/g, "/").replace(/(.)\/$/, "$1") || "/";
  }
  throw new Error(`${path} cannot be reached from WSL; use a folder on a local drive or inside the distribution`);
}

/** `argv` with its working directory and environment set on the Linux side. */
export function linuxCommand({ argv, cwd, env = {}, token = null }, facts) {
  const assignments = Object.entries({ ...env, ...(facts.path ? { PATH: facts.path } : {}) })
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([key, value]) => {
      const text = String(value);
      if (!/^[a-zA-Z]:[\\/]/.test(text)) return `${key}=${text}`;
      return `${key}=${toLinuxPath(text, facts)}`;
    });
  return [LINUX_ENTRY, "-C", toLinuxPath(cwd, facts), ...(token ? [`${TOKEN_ENV}=${token}`] : []), ...assignments, ...argv];
}

/** `path` without the Windows folders WSL appends: nothing in them can start in the sandbox. */
export function withoutWindowsPath(path, mount = "/mnt") {
  return path
    .split(":")
    .filter((dir) => dir && !new RegExp(`^${mount.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/[a-z](/|$)`, "i").test(dir))
    .join(":");
}

const BPF = { ld: 0x20, jeq: 0x15, jge: 0x35, jgt: 0x25, ret: 0x06 };
const EPERM = 0x0005_0001;
const ALLOW = 0x7fff_0000;

/**
 * The seccomp filter (classic BPF, base64) that keeps a sandboxed command off
 * the VM sockets. Hiding /run/WSL is not enough: WSL's bridge that starts
 * Windows programs also listens on AF_VSOCK, and a program started that way
 * runs outside the sandbox. io_uring can open a socket without socket(2), so
 * it goes too, as does every ABI but the native one (its call numbers would
 * slip past). Same reasoning as codex-rs/linux-sandbox/src/seccomp.rs.
 */
export const VSOCK_FILTER = (() => {
  const program = [
    [BPF.ld, 0, 0, 4], //                0 arch
    [BPF.jeq, 6, 0, 0xc000_00b7], //     1 aarch64 -> 8
    [BPF.jeq, 0, 12, 0xc000_003e], //    2 x86_64, else deny
    [BPF.ld, 0, 0, 0], //                3 syscall number
    [BPF.jge, 10, 0, 0x4000_0000], //    4 x32 -> deny
    [BPF.jeq, 6, 0, 41], //              5 socket -> 12
    [BPF.jge, 0, 7, 425], //             6 below io_uring -> allow
    [BPF.jgt, 6, 7, 427], //             7 above io_uring -> allow, else deny
    [BPF.ld, 0, 0, 0], //                8 syscall number (aarch64)
    [BPF.jeq, 2, 0, 198], //             9 socket -> 12
    [BPF.jge, 0, 3, 425], //            10
    [BPF.jgt, 2, 3, 427], //            11
    [BPF.ld, 0, 0, 16], //              12 socket's address family
    [BPF.jeq, 1, 0, 40], //             13 AF_VSOCK -> deny
    [BPF.ret, 0, 0, ALLOW], //          14
    [BPF.ret, 0, 0, EPERM], //          15
  ];
  const out = Buffer.alloc(program.length * 8);
  program.forEach(([code, jt, jf, k], i) => {
    out.writeUInt16LE(code, i * 8);
    out.writeUInt8(jt, i * 8 + 2);
    out.writeUInt8(jf, i * 8 + 3);
    out.writeUInt32LE(k, i * 8 + 4);
  });
  return out.toString("base64");
})();

/**
 * Bubblewrap arguments for one policy: rabi's Linux profile (everything
 * read-only, a private /tmp, the writable roots bound back) plus what WSL
 * needs. `roots` are Linux paths and empty when read-only.
 */
export function bwrapArgs({ mode, roots = [] }, facts = {}) {
  const args = [
    "--ro-bind", "/", "/",
    "--dev", "/dev",
    "--unshare-user", "--unshare-pid", "--unshare-ipc",
    "--proc", "/proc",
    "--die-with-parent",
    "--cap-drop", "ALL",
    "--seccomp", String(SECCOMP_FD),
  ];
  // The sockets that start Windows programs, and WSLg's second copy of the
  // root. A mount point has to exist under the read-only root.
  for (const dir of facts.masks ?? []) args.push("--tmpfs", dir);
  if (mode === "workspace-write") {
    args.push("--tmpfs", "/tmp");
    for (const root of roots) args.push("--bind", root, root);
  }
  return args;
}

/** The full Windows argv for a {@link linuxCommand} confined by `policy`. */
export function confinedArgv(command, policy, facts) {
  const token = command.find((arg) => arg.startsWith(`${TOKEN_ENV}=`));
  const inner = facts.path
    ? command.map((arg) => (arg === `PATH=${facts.path}` ? `PATH=${withoutWindowsPath(facts.path, facts.mount)}` : arg))
    : command;
  // The token on bubblewrap too: ending it ends everything inside.
  return wslArgv([LINUX_ENTRY, ...(token ? [token] : []), "bwrap", ...bwrapArgs(policy, facts), "--", ...inner], {
    ...facts,
    seccomp: VSOCK_FILTER,
  });
}

/**
 * Ends whatever still runs with `token`. Killing wsl.exe on the Windows side
 * drops the connection but does not reliably end the Linux processes.
 */
export function killArgv(token, facts) {
  if (!/^[\w-]+$/.test(token)) throw new Error("bad exec token");
  const find = `grep -lsaF ${TOKEN_ENV}=${token} /proc/[0-9]*/environ | cut -d/ -f3`;
  return wslArgv(["/bin/bash", "-c", `p=$(${find}); [ "$p" ] || exit 0; kill $p; sleep 2; p=$(${find}); [ "$p" ] && kill -9 $p; exit 0`], facts);
}

/** How a user stops a detached command, run in WSL. */
export const stopCommand = (token) => `kill $(grep -lsaF ${TOKEN_ENV}=${token} /proc/[0-9]*/environ | cut -d/ -f3)`;

const PROBE = [
  'echo "mount=$(wslpath -a C:/)"',
  'echo "release=$(uname -r)"',
  'echo "bwrap=$(command -v bwrap)"',
  "for d in /run/WSL /mnt/wslg/distro; do [ -d $d ] && echo mask=$d; done",
  // nvm, cargo and the like add themselves in the user's shell files.
  `p=$(bash -lic 'printf "\\n@@%s@@" "$PATH"' </dev/null 2>/dev/null | sed -n 's/^@@\\(.*\\)@@$/\\1/p' | tail -1)`,
  'echo "path=${p:-$PATH}"',
].join("\n");

const lastLine = (text) => String(text ?? "").replace(/\0/g, "").trim().split(/\r?\n/).filter(Boolean).at(-1) ?? "";

/**
 * Whether commands can run in WSL here, by running one. Returns the facts the
 * functions above take, or `{ available: false, reason }` with what to do.
 */
export function probeWsl({ env = process.env, spawn = spawnSync, exists = existsSync, timeoutMs = 15_000, wslExe = wslExecutable(env) } = {}) {
  const no = (reason) => ({ available: false, reason });
  if (!exists(wslExe)) return no("WSL is not installed; run `wsl --install` in PowerShell, then restart Windows");
  const base = { wslExe, distro: env.UNIEAI_WSL_DISTRO || null };
  // UTF-8, or wsl.exe writes its own errors in UTF-16.
  const options = { env: { ...env, WSL_UTF8: "1" }, encoding: "utf8", timeout: timeoutMs, stdio: ["ignore", "pipe", "pipe"], windowsHide: true };
  const run = (argv) => {
    const [file, ...args] = argv;
    return spawn(file, args, options);
  };
  const first = run(wslArgv(["/bin/bash", "-c", PROBE], base));
  if (first.error?.code === "ETIMEDOUT") return no("WSL did not answer in time; run `wsl --shutdown` and start UnieAI Code again");
  const lines = String(first.stdout ?? "").split(/\r?\n/);
  const value = (key) => lines.find((line) => line.startsWith(`${key}=`))?.slice(key.length + 1) ?? "";
  if (first.status !== 0 || !value("release")) {
    const detail = lastLine(first.stderr) || lastLine(first.stdout) || first.error?.message || `exit ${first.status}`;
    return no(`no usable WSL distribution${base.distro ? ` named ${base.distro}` : ""} (${detail}); install one with \`wsl --install -d Ubuntu\`, or name one in UNIEAI_WSL_DISTRO`);
  }
  if (/-Microsoft$/.test(value("release"))) return no("the distribution uses WSL 1, which cannot sandbox commands; convert it with `wsl --set-version <distro> 2`");
  const inDistro = base.distro ? `-d ${base.distro} ` : "";
  if (!value("bwrap")) return no(`bubblewrap is not installed in WSL; run \`wsl ${inDistro}-u root apt-get install -y bubblewrap\``);
  const mount = value("mount").replace(/\/+$/, "").replace(/\/c$/i, "");
  if (!value("mount").startsWith("/")) return no("WSL does not mount the Windows drives; turn on [automount] in the distribution's /etc/wsl.conf");
  const facts = {
    available: true,
    ...base,
    mount,
    masks: lines.filter((line) => line.startsWith("mask=")).map((line) => line.slice(5)),
    path: value("path") || null,
  };
  const trial = run(confinedArgv(linuxCommand({ argv: ["true"], cwd: "/" }, facts), { mode: "workspace-write" }, facts));
  if (trial.status !== 0) return no(`bubblewrap does not work in WSL (${lastLine(trial.stderr) || trial.error?.message || `exit ${trial.status}`})`);
  return facts;
}

/**
 * Which sandbox the shell uses on Windows, from `UNIEAI_WINDOWS_SANDBOX`:
 * `auto` (the default: WSL when it works, else rabi's Windows runner), `wsl`
 * (WSL or no commands at all) or `native`. Null off Windows and for `native`.
 */
export function resolveWindowsSandbox({ env = process.env, platform = process.platform, probe = probeWsl } = {}) {
  if (platform !== "win32") return null;
  const choice = String(env.UNIEAI_WINDOWS_SANDBOX ?? "").trim().toLowerCase() || "auto";
  if (choice === "native") return null;
  return { ...probe({ env }), required: choice === "wsl" };
}

/** What the model has to know when its shell is in WSL and its file tools are not. */
export function shellNote({ mount = "/mnt" } = {}) {
  return [
    "Where commands run: this is a Windows machine, and exec_command runs bash inside WSL (Linux), not PowerShell or cmd.",
    `- Windows drives are under ${mount}: C:\\work\\app is ${mount}/c/work/app in a command. The working directory is already the workspace; \`workdir\` takes either form.`,
    "- The file tools (read, edit, write, glob, grep) run on Windows: give them Windows paths, never /mnt or /tmp ones.",
    "- Use Linux tools. Windows programs (.exe, powershell, cmd) do not start from a sandboxed command; node, python and the like must be installed in WSL. Dependencies installed by Windows (node_modules with native addons, a venv) may need reinstalling there: ask before replacing them.",
  ].join("\n");
}
