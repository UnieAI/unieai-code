// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * folder-dialog.mjs — the operating system's folder chooser, opened by the
 * native host for the side panel's "Browse…" (relay method `folder.browse`).
 * The host is a background process with no window of its own, so each
 * platform's dialog is started as a separate program that prints the chosen
 * path on stdout:
 *
 *   macOS    osascript running JavaScript for Automation: an NSOpenPanel
 *            for folders, after making the osascript process an accessory
 *            app and activating it (in-process, no permission to control
 *            another app). AppleScript's `activate` took about 2 s before
 *            `choose folder` could appear; this shows the panel in about
 *            0.5 s. Cancel prints nothing
 *   Windows  Windows PowerShell, hidden: the Vista folder picker
 *            (IFileOpenDialog with FOS_PICKFOLDERS) owned by a hidden
 *            topmost form so it is not lost behind the browser, falling back
 *            to FolderBrowserDialog; UTF-8 out, nothing printed on cancel;
 *            exit 2 at once in a session with no desktop to show it on (a
 *            service or SSH session), where it would wait unseen
 *   Linux    zenity, else kdialog, when on PATH; otherwise no dialog and the
 *            panel offers no Browse
 *
 * The dialog titles are the system's own (localised by the OS); the page
 * passes nothing but an optional starting folder, already checked, and never
 * one on a network or automounted volume (`remoteFolder`): the dialog would
 * list it at once, which on macOS asks for access to network volumes.
 * UNIEAI_BROWSER_FOLDER_DIALOG=none turns the dialog off; set to the path of
 * a program, that program is run instead (tests) and prints the folder. A
 * .js/.mjs/.cjs program runs with this node: Windows cannot start a script by
 * its `#!` line.
 */
import { execFile, spawn } from "node:child_process";
import { statSync } from "node:fs";
import path from "node:path";

export const DIALOG_TIMEOUT_MS = 5 * 60_000;

const isFile = (file) => {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
};

/** `name` in a POSIX PATH (only Linux looks one up). */
const onPath = (name, env, exists) => {
  for (const dir of String(env.PATH ?? "").split(":")) {
    if (dir && path.posix.isAbsolute(dir) && exists(path.posix.join(dir, name))) return path.posix.join(dir, name);
  }
  return null;
};

/** JXA, run with the starting folder as its only argument; prints the chosen folder, or an empty line on cancel. */
export const MAC_SCRIPT = `ObjC.import("AppKit");
function run(argv) {
  $.NSApplication.sharedApplication;
  // An accessory app has no Dock icon but can come to the front, over the browser.
  $.NSApp.setActivationPolicy($.NSApplicationActivationPolicyAccessory);
  $.NSApp.activateIgnoringOtherApps(true);
  var panel = $.NSOpenPanel.openPanel;
  panel.canChooseFiles = false;
  panel.canChooseDirectories = true;
  panel.canCreateDirectories = true;
  panel.allowsMultipleSelection = false;
  if (argv.length > 0) panel.directoryURL = $.NSURL.fileURLWithPathIsDirectory(argv[0], true);
  if (panel.runModal != $.NSModalResponseOK) return "";
  return panel.URL.path.js;
}`;

/** Mount points not backed by a local disk (network shares, automounts), from `mount`; null when it cannot be read. */
export function remoteMounts({ run = (done) => execFile("/sbin/mount", { timeout: 2000 }, done) } = {}) {
  return new Promise((resolve) => {
    run((error, stdout) => {
      if (error) return resolve(null);
      const remote = [];
      for (const line of String(stdout).split("\n")) {
        const match = /^(.*?) on (\/.*) \(([^()]*)\)$/.exec(line.trim());
        if (!match) continue;
        const flags = match[3].split(",").map((flag) => flag.trim());
        if (flags[0] === "autofs" || !flags.includes("local")) remote.push(match[2]);
      }
      resolve(remote);
    });
  });
}

/** Lexically under `root` (POSIX). */
const under = (target, root) => target === root || target.startsWith(root.endsWith("/") ? root : `${root}/`);

/** macOS automount points, checked before anything touches the path: even a stat would mount them. */
const MAC_AUTOMOUNTS = ["/home", "/net", "/Network", "/System/Volumes/Data/home", "/System/Volumes/Data/net", "/System/Volumes/Data/Network"];

/**
 * Whether `target` (absolute) is on a network or automounted volume, which
 * the folder dialog should not open in. macOS: the automount points, then the
 * mount table (`mounts`, from remoteMounts); without a table, anything under
 * /Volumes counts as remote. Windows: UNC paths. Elsewhere: no.
 */
export function remoteFolder(target, { platform = process.platform, mounts = null } = {}) {
  if (typeof target !== "string" || !target) return false;
  if (platform === "win32") return /^[\\/]{2}/.test(target);
  if (platform !== "darwin") return false;
  // The startup volume compares case-insensitively.
  const normal = path.posix.normalize(target).toLowerCase();
  const inside = (root) => root !== "/" && under(normal, root.toLowerCase());
  if (MAC_AUTOMOUNTS.some(inside)) return true;
  return mounts ? mounts.some(inside) : inside("/Volumes");
}

/** The PowerShell program for Windows. The starting folder comes in UNIEAI_FOLDER_START, never on the command line. */
export const WINDOWS_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
# With stderr redirected, progress and errors would go out as CLIXML; the host reads plain text.
$ProgressPreference = 'SilentlyContinue'
trap { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
if (-not [Environment]::UserInteractive) { [Console]::Error.WriteLine('no desktop to show the folder dialog on'); exit 2 }
Add-Type -AssemblyName System.Windows.Forms
$start = $env:UNIEAI_FOLDER_START
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
$owner.ShowInTaskbar = $false
$owner.FormBorderStyle = 'None'
$owner.Opacity = 0
$owner.StartPosition = 'CenterScreen'
$owner.Size = New-Object System.Drawing.Size(1, 1)
$owner.Show()
$owner.Activate()
$picked = $null
$modern = $true
try {
  Add-Type -Language CSharp -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class UnieAIFolderPicker {
  [ComImport, Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")] class FileOpenDialogRcw {}
  [ComImport, Guid("42f85136-db7e-439c-85f1-e4075d135fc8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IFileDialog {
    [PreserveSig] int Show(IntPtr parent);
    void SetFileTypes(uint count, IntPtr specs);
    void SetFileTypeIndex(uint index);
    void GetFileTypeIndex(out uint index);
    void Advise(IntPtr events, out uint cookie);
    void Unadvise(uint cookie);
    void SetOptions(uint options);
    void GetOptions(out uint options);
    void SetDefaultFolder(IShellItem item);
    void SetFolder(IShellItem item);
    void GetFolder(out IShellItem item);
    void GetCurrentSelection(out IShellItem item);
    void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string name);
    void GetFileName([MarshalAs(UnmanagedType.LPWStr)] out string name);
    void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string title);
    void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string label);
    void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string label);
    void GetResult(out IShellItem item);
    void AddPlace(IShellItem item, int where);
    void SetDefaultExtension([MarshalAs(UnmanagedType.LPWStr)] string extension);
    void Close(int hr);
    void SetClientGuid(ref Guid guid);
    void ClearClientData();
    void SetFilter(IntPtr filter);
  }
  [ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IShellItem {
    void BindToHandler(IntPtr bc, ref Guid bhid, ref Guid riid, out IntPtr ppv);
    void GetParent(out IShellItem parent);
    void GetDisplayName(uint sigdn, [MarshalAs(UnmanagedType.LPWStr)] out string name);
    void GetAttributes(uint mask, out uint attributes);
    void Compare(IShellItem other, uint hint, out int order);
  }
  [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
  static extern void SHCreateItemFromParsingName(string path, IntPtr bc, ref Guid riid, out IShellItem item);
  public static string Pick(IntPtr owner, string start) {
    IFileDialog dialog = (IFileDialog)new FileOpenDialogRcw();
    uint options;
    dialog.GetOptions(out options);
    // FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST
    dialog.SetOptions(options | 0x20 | 0x40 | 0x800);
    if (!String.IsNullOrEmpty(start)) {
      try {
        Guid shellItem = typeof(IShellItem).GUID;
        IShellItem folder;
        SHCreateItemFromParsingName(start, IntPtr.Zero, ref shellItem, out folder);
        dialog.SetFolder(folder);
      } catch {}
    }
    int hr = dialog.Show(owner);
    // HRESULT_FROM_WIN32(ERROR_CANCELLED)
    if (hr == unchecked((int)0x800704C7)) return null;
    if (hr != 0) Marshal.ThrowExceptionForHR(hr);
    IShellItem result;
    dialog.GetResult(out result);
    string chosen;
    // SIGDN_FILESYSPATH
    result.GetDisplayName(0x80058000, out chosen);
    return chosen;
  }
}
'@
} catch {
  $modern = $false
}
if ($modern) {
  $picked = [UnieAIFolderPicker]::Pick($owner.Handle, $start)
} else {
  $dialog = New-Object System.Windows.Forms.FolderBrowserDialog
  $dialog.ShowNewFolderButton = $true
  if ($start) { $dialog.SelectedPath = $start }
  if ($dialog.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { $picked = $dialog.SelectedPath }
}
$owner.Close()
if ($picked) { [Console]::Out.Write($picked) }
`;

/** PowerShell's -EncodedCommand: the script as UTF-16LE, base64. */
export const encodePowerShell = (script) => Buffer.from(script, "utf16le").toString("base64");

/**
 * How to open the dialog here: `{ command, args, env?, kind }`, or null when
 * this system has none.
 */
export function dialogCommand({ platform = process.platform, env = process.env, start = null, exists = isFile, nodePath = process.execPath } = {}) {
  const override = env.UNIEAI_BROWSER_FOLDER_DIALOG;
  if (override === "none") return null;
  if (override) {
    if (!exists(override)) return null;
    const args = start ? [start] : [];
    return /\.(c|m)?js$/i.test(override) ? { command: nodePath, args: [override, ...args], kind: "custom" } : { command: override, args, kind: "custom" };
  }
  if (platform === "darwin") {
    return { command: "/usr/bin/osascript", args: ["-l", "JavaScript", "-e", MAC_SCRIPT, ...(start ? [start] : [])], kind: "osascript" };
  }
  if (platform === "win32") {
    const root = env.SystemRoot || env.SYSTEMROOT || "C:\\Windows";
    return {
      command: path.win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-STA", "-WindowStyle", "Hidden", "-EncodedCommand", encodePowerShell(WINDOWS_SCRIPT)],
      env: { UNIEAI_FOLDER_START: start ?? "" },
      kind: "powershell",
    };
  }
  const zenity = onPath("zenity", env, exists);
  if (zenity) return { command: zenity, args: ["--file-selection", "--directory", ...(start ? [`--filename=${start.replace(/\/?$/, "/")}`] : [])], kind: "zenity" };
  const kdialog = onPath("kdialog", env, exists);
  if (kdialog) return { command: kdialog, args: ["--getexistingdirectory", start || env.HOME || "/"], kind: "kdialog" };
  return null;
}

/** Whether a folder dialog can be opened here. */
export const dialogAvailable = (options) => Boolean(dialogCommand(options));

/** Run a dialog program; resolves `{ code, stdout, stderr, timedOut }`. `signal` kills it. */
export function runDialog({ command, args, env: extraEnv = {} }, { env = process.env, timeoutMs = DIALOG_TIMEOUT_MS, signal } = {}) {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ stdout, stderr, timedOut: false, ...result });
    };
    const child = spawn(command, args, { env: { ...env, ...extraEnv }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, signal, killSignal: "SIGKILL" });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({ code: null, timedOut: true });
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout = (stdout + chunk).slice(0, 65_536);
    });
    child.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-4000);
    });
    child.on("error", (error) => finish({ code: null, stderr: error.message }));
    child.on("close", (code, signal) => finish({ code: code ?? null, signal: signal ?? null }));
  });
}

/**
 * What the dialog's run means: `{ path }` (not yet checked), `{ cancelled: true }`,
 * `{ unavailable: true }` (no desktop to show it on), or `{ error }` (a message).
 */
export function readDialogResult(kind, { code, stdout, stderr, timedOut, signal }) {
  if (timedOut) return { cancelled: true, timedOut: true };
  const chosen = String(stdout ?? "")
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .at(-1);
  if (code === 0 && chosen) return { path: chosen };
  if (code === 0) return { cancelled: true };
  if (kind === "powershell" && code === 2) return { unavailable: true };
  // Cancel: AppleScript's dialogs say error -128; zenity and kdialog exit 1 with nothing printed.
  if (kind === "osascript" && /\(-128\)/.test(stderr ?? "")) return { cancelled: true };
  if ((kind === "zenity" || kind === "kdialog" || kind === "custom") && code === 1 && !chosen) return { cancelled: true };
  if (signal) return { cancelled: true };
  const why = String(stderr ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#< CLIXML"))
    .at(-1);
  return { error: why || `the folder dialog exited with ${code}` };
}
