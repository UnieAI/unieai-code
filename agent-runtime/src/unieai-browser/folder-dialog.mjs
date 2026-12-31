// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * folder-dialog.mjs — the operating system's folder chooser, opened by the
 * native host for the side panel's "Browse…" (relay method `folder.browse`).
 * The host is a background process with no window of its own, so each
 * platform's dialog is started as a separate program that prints the chosen
 * path on stdout:
 *
 *   macOS    osascript running JavaScript for Automation: an NSOpenPanel
 *            for folders; the osascript process becomes an accessory app,
 *            finishes launching, builds the panel and then activates itself
 *            (in-process, no permission to control another app), see
 *            MAC_SCRIPT. AppleScript's `choose folder` after `activate` was
 *            not even in front after 4.5 s; this panel is active and key in
 *            about 0.9 s. Cancel prints nothing
 *   Windows  Windows PowerShell, hidden: the Vista folder picker
 *            (IFileOpenDialog with FOS_PICKFOLDERS) owned by a hidden
 *            topmost form so it is not lost behind the browser, falling back
 *            to FolderBrowserDialog; UTF-8 out, nothing printed on cancel;
 *            exit 2 at once in a session with no desktop to show it on (a
 *            service or SSH session), where it would wait unseen
 *   Linux    zenity, else kdialog, when on PATH; otherwise no dialog and the
 *            panel offers no Browse
 *
 * The page passes two things: an optional starting folder, already checked,
 * and never one on a network or automounted volume (`remoteFolder`: the
 * dialog would list it at once, which on macOS asks for access to network
 * volumes); and a short line saying why the dialog opened, in the panel's
 * language. That line is the page's text, so `dialogTitle` cuts it to one
 * short line without control or direction-override characters, and it
 * reaches each dialog the way the folder does, as an argument or an
 * environment variable, never inside a script: macOS shows it as the open
 * panel's message, Windows as the dialog's title, zenity and kdialog as
 * their window title.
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

export const TITLE_MAX = 80;
/** The dialog's default button: a few words. */
export const BUTTON_MAX = 24;

/**
 * The page's line for the dialog, made safe to show: a string, control,
 * format-direction and line-separator characters gone, runs of space made
 * one, no leading dashes (kdialog would read it as an option), at most
 * TITLE_MAX characters. Null when nothing is left.
 */
export function dialogTitle(value, max = TITLE_MAX) {
  if (typeof value !== "string") return null;
  const cleaned = value
    .toWellFormed()
    .replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^-+\s*/, "");
  const chars = [...cleaned];
  const cut = chars.length > max ? `${chars.slice(0, max - 1).join("").trimEnd()}…` : cleaned;
  return cut || null;
}

/**
 * JXA, run with three arguments, each "" when not given: the starting folder,
 * the line saying why, and the default button's label. Prints the chosen
 * folder, or an empty line on cancel. With nothing selected, the default
 * button chooses the folder the panel shows.
 *
 * The order matters. osascript is not a finished-launching app, and an
 * activation asked for before `finishLaunching` and before the panel exists
 * is never taken: the panel shows, but the app is not active and the panel is
 * not key, so it ignores every click (measured from the native host: active
 * false, key false for as long as it stayed open). Finishing the launch,
 * building the panel, then activating makes it active and key within about
 * 0.9 s. MAC_ACTIVATION is that sequence; scripts/unieai-browser-e2e/
 * folder-dialog-check.mjs checks it on a real desktop.
 */
export const MAC_SCRIPT = `ObjC.import("AppKit");
function run(argv) {
  $.NSApplication.sharedApplication;
  // An accessory app has no Dock icon but can come to the front, over the browser.
  $.NSApp.setActivationPolicy($.NSApplicationActivationPolicyAccessory);
  $.NSApp.finishLaunching;
  var panel = $.NSOpenPanel.openPanel;
  panel.canChooseFiles = false;
  panel.canChooseDirectories = true;
  panel.canCreateDirectories = true;
  panel.allowsMultipleSelection = false;
  if (argv.length > 0 && argv[0]) panel.directoryURL = $.NSURL.fileURLWithPathIsDirectory(argv[0], true);
  if (argv.length > 1 && argv[1]) panel.message = argv[1];
  if (argv.length > 2 && argv[2]) panel.prompt = argv[2];
  // Above the browser, which is another app's window and would otherwise cover it.
  panel.level = $.NSModalPanelWindowLevel;
  $.NSApp.activateIgnoringOtherApps(true);
  // A panel shown before runModal keeps its initial frame, which lies partly below the screen; runModal centers only a panel it shows itself.
  panel.center;
  panel.makeKeyAndOrderFront(null);
  if (panel.runModal != $.NSModalResponseOK) return "";
  var chosen = panel.URL.isNil() ? panel.directoryURL : panel.URL;
  return chosen.isNil() ? "" : chosen.path.js;
}`;

/** The lines of MAC_SCRIPT that make the panel take clicks, in the order they must run. */
export const MAC_ACTIVATION = Object.freeze(["$.NSApp.setActivationPolicy($.NSApplicationActivationPolicyAccessory);", "$.NSApp.finishLaunching;", "var panel = $.NSOpenPanel.openPanel;", "$.NSApp.activateIgnoringOtherApps(true);", "panel.makeKeyAndOrderFront(null);", "if (panel.runModal"]);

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

/** The PowerShell program for Windows. The starting folder, the line and the button's label come in UNIEAI_FOLDER_START, _TITLE and _BUTTON, never on the command line. */
export const WINDOWS_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
# With stderr redirected, progress and errors would go out as CLIXML; the host reads plain text.
$ProgressPreference = 'SilentlyContinue'
trap { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
if (-not [Environment]::UserInteractive) { [Console]::Error.WriteLine('no desktop to show the folder dialog on'); exit 2 }
Add-Type -AssemblyName System.Windows.Forms
$start = $env:UNIEAI_FOLDER_START
$title = $env:UNIEAI_FOLDER_TITLE
$button = $env:UNIEAI_FOLDER_BUTTON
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
  public static string Pick(IntPtr owner, string start, string title, string button) {
    IFileDialog dialog = (IFileDialog)new FileOpenDialogRcw();
    uint options;
    dialog.GetOptions(out options);
    // FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST
    dialog.SetOptions(options | 0x20 | 0x40 | 0x800);
    if (!String.IsNullOrEmpty(title)) dialog.SetTitle(title);
    if (!String.IsNullOrEmpty(button)) dialog.SetOkButtonLabel(button);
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
  $picked = [UnieAIFolderPicker]::Pick($owner.Handle, $start, $title, $button)
} else {
  $dialog = New-Object System.Windows.Forms.FolderBrowserDialog
  $dialog.ShowNewFolderButton = $true
  if ($title) { $dialog.Description = $title }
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
 * this system has none. `title` is the page's line, already cut by
 * `dialogTitle`; it is cut again here so no caller can skip that.
 */
export function dialogCommand({ platform = process.platform, env = process.env, start = null, title = null, button = null, exists = isFile, nodePath = process.execPath } = {}) {
  const line = dialogTitle(title);
  const label = dialogTitle(button, BUTTON_MAX);
  const override = env.UNIEAI_BROWSER_FOLDER_DIALOG;
  if (override === "none") return null;
  if (override) {
    if (!exists(override)) return null;
    const args = start ? [start] : [];
    const extra = line || label ? { env: { ...(line ? { UNIEAI_FOLDER_TITLE: line } : {}), ...(label ? { UNIEAI_FOLDER_BUTTON: label } : {}) } } : {};
    return /\.(c|m)?js$/i.test(override) ? { command: nodePath, args: [override, ...args], ...extra, kind: "custom" } : { command: override, args, ...extra, kind: "custom" };
  }
  if (platform === "darwin") {
    const args = start || line || label ? [start ?? "", line ?? "", label ?? ""] : [];
    return { command: "/usr/bin/osascript", args: ["-l", "JavaScript", "-e", MAC_SCRIPT, ...args], kind: "osascript" };
  }
  if (platform === "win32") {
    const root = env.SystemRoot || env.SYSTEMROOT || "C:\\Windows";
    return {
      command: path.win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-STA", "-WindowStyle", "Hidden", "-EncodedCommand", encodePowerShell(WINDOWS_SCRIPT)],
      env: { UNIEAI_FOLDER_START: start ?? "", UNIEAI_FOLDER_TITLE: line ?? "", UNIEAI_FOLDER_BUTTON: label ?? "" },
      kind: "powershell",
    };
  }
  const zenity = onPath("zenity", env, exists);
  if (zenity) return { command: zenity, args: ["--file-selection", "--directory", ...(line ? [`--title=${line}`] : []), ...(start ? [`--filename=${start.replace(/\/?$/, "/")}`] : [])], kind: "zenity" };
  const kdialog = onPath("kdialog", env, exists);
  if (kdialog) return { command: kdialog, args: [...(line ? ["--title", line] : []), "--getexistingdirectory", start || env.HOME || "/"], kind: "kdialog" };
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
