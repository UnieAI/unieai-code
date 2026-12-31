// Copyright (c) 2026 UnieAI. All rights reserved.
//! Setting the browser bridge up with no terminal step.
//!
//! A session start (the TUI or `exec`, see [`register_on_start`]) checks with
//! a few stats and small JSON reads, and no process started, whether this
//! home's bridge registration is missing or stale: no install record, one
//! from another CLI release, a wrapper or node that is gone,
//! a runtime or launcher other than the one this CLI would record, a
//! manifest that is gone or names another wrapper, or a browser data
//! directory that has appeared since. Only then it starts
//! `<this executable> browser install --auto` detached, which takes the lock,
//! checks again, runs the script's `install --auto` and logs to
//! `<home>/browser/logs/auto-install.log`. The session never waits for it and
//! never hears from it.
//!
//! The MCP server entry is added only once the extension has connected on
//! this machine: the native host writes `connected.json` at the extension's
//! first hello and runs the same `browser install --auto`, so a session the
//! side panel starts finds the browser tools, while sessions of people who
//! never load the extension carry none of them. `mcp.json` records that the
//! entry was dealt with, so an entry the user removed is not added back.
//! `unieai browser uninstall` leaves `disabled.json`, and nothing here
//! registers again until `unieai browser install`.
//!
//! Until the extension is in the Chrome Web Store the bridge is opt-in: a
//! start only keeps up a registration `unieai browser install` made, unless
//! `UNIEAI_BROWSER_AUTO_INSTALL=1` asks for the first one too
//! ([`opted_in`]).
//!
//! `UNIEAI_BROWSER_AUTO_INSTALL=0` turns all of this off. It is an
//! environment switch rather than a config.toml key because `--strict-config`
//! rejects keys upstream's config does not declare; `CI` and the sandbox's
//! `CODEX_SANDBOX` turn it off too.

use std::ffi::OsString;
use std::io::Write;
use std::path::Path;
use std::path::PathBuf;
use std::time::Duration;
use std::time::SystemTime;

use serde::Deserialize;

use super::BrowserRuntime;
use super::CLI_ENV_VAR;
use super::PACKAGE_ROOT_ENV_VAR;
use super::SCRIPT;
use super::SCRIPT_ENV_VAR;
use super::cli_for_script;

/// Turns automatic setup off when set to `0`, `false`, `off` or `no`.
pub(super) const SWITCH_ENV_VAR: &str = "UNIEAI_BROWSER_AUTO_INSTALL";
/// The CLI release the script records in install.json.
pub(super) const CLI_VERSION_ENV_VAR: &str = "UNIEAI_BROWSER_CLI_VERSION";
pub(super) const CLI_VERSION: &str = env!("CARGO_PKG_VERSION");

const BROWSER_DIR: &str = "browser";
const RECORD_FILE: &str = "install.json";
pub(super) const DISABLED_FILE: &str = "disabled.json";
pub(super) const CONNECTED_FILE: &str = "connected.json";
pub(super) const MCP_STATE_FILE: &str = "mcp.json";
const LOCK_FILE: &str = "install.lock";
const LOG_DIR: &str = "logs";
const LOG_FILE: &str = "auto-install.log";
/// Touched when an automatic install failed; the next starts leave it be for
/// [`FAILURE_BACKOFF`] instead of failing again at every start.
const FAILED_FILE: &str = "auto-install.failed";

/// A lock older than this was left by a process that died holding it.
const LOCK_STALE: Duration = Duration::from_secs(120);
/// How long an install waits for another one to finish.
const LOCK_WAIT: Duration = Duration::from_secs(30);
const LOCK_POLL: Duration = Duration::from_millis(100);
/// How long the script's install may take before it is stopped.
const SCRIPT_TIMEOUT: Duration = Duration::from_secs(60);
const FAILURE_BACKOFF: Duration = Duration::from_secs(60 * 60);
const MAX_LOG_BYTES: u64 = 512 * 1024;
/// Windows: a console program started by a process without a console gets a
/// console window of its own unless told not to.
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

pub(super) fn browser_dir(codex_home: &Path) -> PathBuf {
    codex_home.join(BROWSER_DIR)
}

fn browser_file(codex_home: &Path, name: &str) -> PathBuf {
    browser_dir(codex_home).join(name)
}

/// Why a start does nothing about the bridge.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Skip {
    /// `UNIEAI_BROWSER_AUTO_INSTALL` says off.
    SwitchedOff,
    /// A CI run: no one there loads an extension.
    Ci,
    /// Inside the agent's sandbox, where the home is not writable anyway.
    Sandbox,
    /// `unieai browser uninstall` ran since the last explicit install.
    TurnedOffByUser,
    NoHome,
    HomeNotWritable,
    /// No `agent-runtime/bin/unieai-browser.mjs` beside this executable.
    NoRuntime,
    /// Another process is installing right now.
    Busy,
    /// An automatic install failed less than [`FAILURE_BACKOFF`] ago.
    RecentlyFailed,
}

/// What makes the registration stale.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Stale {
    NotInstalled,
    UnreadableRecord,
    /// Recorded by another release of the CLI (an update since).
    OtherRelease,
    /// The wrapper runs another copy of the script than this CLI ships.
    RuntimeMoved,
    /// The side panel would start another CLI than this one.
    LauncherChanged,
    /// The node the wrapper names is gone (Node was upgraded or removed).
    NodeGone,
    /// The wrapper is gone.
    FilesMissing,
    /// A recorded manifest is gone or names another wrapper.
    ManifestMissing,
    /// A browser's data directory appeared since the last install.
    NewBrowser,
}

/// What the file system says about the recorded registration, as plain
/// answers, so [`host_staleness`] is a pure function.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct HostFacts {
    pub record: RecordState,
    pub cli_version_matches: bool,
    pub runtime_matches: bool,
    pub launcher_matches: bool,
    pub node_exists: bool,
    pub files_exist: bool,
    pub manifests_ok: bool,
    pub new_browser: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum RecordState {
    Missing,
    Unreadable,
    Present,
}

impl HostFacts {
    /// A record that matches this CLI in every respect.
    #[cfg(test)]
    pub(super) fn up_to_date() -> Self {
        Self {
            record: RecordState::Present,
            cli_version_matches: true,
            runtime_matches: true,
            launcher_matches: true,
            node_exists: true,
            files_exist: true,
            manifests_ok: true,
            new_browser: false,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct Facts {
    pub turned_off_by_user: bool,
    pub host: HostFacts,
    /// `connected.json`: the extension has said hello on this machine.
    pub extension_connected: bool,
    /// `mcp.json`: config.toml's entry was dealt with once already.
    pub mcp_dealt_with: bool,
}

/// What to do: register the host (and why), add the MCP server entry.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct Plan {
    pub host: Option<Stale>,
    pub mcp: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Decision {
    Skip(Skip),
    UpToDate,
    Do(Plan),
}

pub(super) fn host_staleness(facts: HostFacts) -> Option<Stale> {
    match facts.record {
        RecordState::Missing => return Some(Stale::NotInstalled),
        RecordState::Unreadable => return Some(Stale::UnreadableRecord),
        RecordState::Present => {}
    }
    [
        (!facts.cli_version_matches, Stale::OtherRelease),
        (!facts.runtime_matches, Stale::RuntimeMoved),
        (!facts.launcher_matches, Stale::LauncherChanged),
        (!facts.node_exists, Stale::NodeGone),
        (!facts.files_exist, Stale::FilesMissing),
        (!facts.manifests_ok, Stale::ManifestMissing),
        (facts.new_browser, Stale::NewBrowser),
    ]
    .into_iter()
    .find_map(|(stale, why)| stale.then_some(why))
}

pub(super) fn decide(facts: &Facts) -> Decision {
    if facts.turned_off_by_user {
        return Decision::Skip(Skip::TurnedOffByUser);
    }
    let plan = Plan {
        host: host_staleness(facts.host),
        mcp: facts.extension_connected && !facts.mcp_dealt_with,
    };
    if plan.host.is_none() && !plan.mcp {
        Decision::UpToDate
    } else {
        Decision::Do(plan)
    }
}

/// The switches read from the environment, before anything else.
pub(super) fn switched_off(var: impl Fn(&str) -> Option<OsString>) -> Option<Skip> {
    let set = |name: &str| var(name).filter(|value| !value.is_empty());
    let off = |value: &OsString| {
        matches!(
            value.to_string_lossy().trim().to_ascii_lowercase().as_str(),
            "0" | "false" | "off" | "no"
        )
    };
    if set(SWITCH_ENV_VAR).is_some_and(|value| off(&value)) {
        return Some(Skip::SwitchedOff);
    }
    if set("CI").is_some_and(|value| !off(&value)) {
        return Some(Skip::Ci);
    }
    if set("CODEX_SANDBOX").is_some() {
        return Some(Skip::Sandbox);
    }
    None
}

/// What this CLI would record, to compare the record with.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Expected {
    pub cli_version: String,
    /// The script, canonical.
    pub script: PathBuf,
    /// The `UNIEAI_BROWSER_CLI` install is given; None when the user set one.
    pub launcher: Option<String>,
}

impl Expected {
    fn current() -> Option<Self> {
        let script = codex_tui::locate_agent_runtime_file(SCRIPT, SCRIPT_ENV_VAR)
            .filter(|path| path.is_file())?;
        Some(Self {
            cli_version: CLI_VERSION.to_string(),
            script: script.canonicalize().unwrap_or(script),
            launcher: cli_for_script(
                std::env::var_os(CLI_ENV_VAR),
                std::env::var_os(PACKAGE_ROOT_ENV_VAR),
                std::env::current_exe().ok(),
            )
            .map(|launcher| launcher.to_string_lossy().into_owned()),
        })
    }
}

/// The part of install.json this check reads.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct InstallRecord {
    cli_version: Option<String>,
    cli_given: Option<String>,
    node_path: Option<PathBuf>,
    bin_path: Option<PathBuf>,
    wrapper: Option<String>,
    manifests: Vec<RecordedManifest>,
    browser_dirs: Vec<RecordedBrowserDir>,
}

#[derive(Debug, Deserialize)]
struct RecordedManifest {
    path: PathBuf,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RecordedBrowserDir {
    data_dir: PathBuf,
    present: bool,
}

fn same_file(a: &Path, b: &Path) -> bool {
    a == b || a.canonicalize().is_ok_and(|a| a == b)
}

/// Whether the manifest at `path` names `wrapper`.
fn manifest_names(path: &Path, wrapper: &str) -> bool {
    std::fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
        .is_some_and(|manifest| manifest.get("path").and_then(|p| p.as_str()) == Some(wrapper))
}

fn host_facts(codex_home: &Path, expected: &Expected) -> HostFacts {
    let missing = |record| HostFacts {
        record,
        cli_version_matches: false,
        runtime_matches: false,
        launcher_matches: false,
        node_exists: false,
        files_exist: false,
        manifests_ok: false,
        new_browser: false,
    };
    let bytes = match std::fs::read(browser_file(codex_home, RECORD_FILE)) {
        Ok(bytes) => bytes,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return missing(RecordState::Missing);
        }
        Err(_) => return missing(RecordState::Unreadable),
    };
    let Ok(record) = serde_json::from_slice::<InstallRecord>(&bytes) else {
        return missing(RecordState::Unreadable);
    };
    let wrapper = record.wrapper.as_deref().unwrap_or_default();
    HostFacts {
        record: RecordState::Present,
        cli_version_matches: record.cli_version.as_deref() == Some(expected.cli_version.as_str()),
        runtime_matches: record
            .bin_path
            .as_deref()
            .is_some_and(|bin| same_file(bin, &expected.script)),
        launcher_matches: expected
            .launcher
            .as_deref()
            .is_none_or(|launcher| record.cli_given.as_deref() == Some(launcher)),
        node_exists: record.node_path.as_deref().is_some_and(Path::is_file),
        files_exist: !wrapper.is_empty() && Path::new(wrapper).is_file(),
        manifests_ok: record
            .manifests
            .iter()
            .all(|manifest| manifest_names(&manifest.path, wrapper)),
        new_browser: record
            .browser_dirs
            .iter()
            .any(|dir| !dir.present && dir.data_dir.is_dir()),
    }
}

pub(super) fn gather(codex_home: &Path, expected: &Expected) -> Facts {
    Facts {
        turned_off_by_user: browser_file(codex_home, DISABLED_FILE).exists(),
        host: host_facts(codex_home, expected),
        extension_connected: browser_file(codex_home, CONNECTED_FILE).exists(),
        mcp_dealt_with: browser_file(codex_home, MCP_STATE_FILE).exists(),
    }
}

fn age(path: &Path) -> Option<Duration> {
    let modified = std::fs::metadata(path).ok()?.modified().ok()?;
    Some(
        SystemTime::now()
            .duration_since(modified)
            .unwrap_or_default(),
    )
}

/// Whether `path` was touched less than `within` ago.
fn touched_within(path: &Path, within: Duration) -> bool {
    age(path).is_some_and(|age| age < within)
}

/// Whether this user can write the home, or the nearest directory above it
/// that exists (a first start may not have created the home yet).
fn writable(codex_home: &Path) -> bool {
    let Some(dir) = codex_home.ancestors().find(|dir| dir.exists()) else {
        return false;
    };
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        let Ok(path) = std::ffi::CString::new(dir.as_os_str().as_bytes()) else {
            return false;
        };
        // SAFETY: access(2) reads the NUL-terminated path and nothing else.
        unsafe { libc::access(path.as_ptr(), libc::W_OK) == 0 }
    }
    #[cfg(not(unix))]
    {
        std::fs::metadata(dir).is_ok_and(|metadata| !metadata.permissions().readonly())
    }
}

/// The start-up check, as [`register_on_start`] runs it, with what it started.
pub(super) struct StartCheck {
    pub decision: Decision,
    pub child: Option<std::process::Child>,
}

/// Run the start-up check, and start the installer when there is work.
pub(super) fn check_on_start() -> StartCheck {
    let skip = |why| StartCheck {
        decision: Decision::Skip(why),
        child: None,
    };
    if let Some(why) = switched_off(|name| std::env::var_os(name)) {
        return skip(why);
    }
    let Ok(codex_home) = codex_core::config::find_codex_home() else {
        return skip(Skip::NoHome);
    };
    let codex_home = codex_home.to_path_buf();
    if !writable(&codex_home) {
        return skip(Skip::HomeNotWritable);
    }
    let Some(expected) = Expected::current() else {
        return skip(Skip::NoRuntime);
    };
    let decision = decide(&gather(&codex_home, &expected));
    if !matches!(decision, Decision::Do(_)) {
        return StartCheck {
            decision,
            child: None,
        };
    }
    if touched_within(&browser_file(&codex_home, LOCK_FILE), LOCK_STALE) {
        return skip(Skip::Busy);
    }
    if touched_within(
        &browser_dir(&codex_home).join(LOG_DIR).join(FAILED_FILE),
        FAILURE_BACKOFF,
    ) {
        return skip(Skip::RecentlyFailed);
    }
    let child = spawn_installer()
        .map_err(|err| tracing::debug!(%err, "could not start the browser bridge installer"))
        .ok();
    StartCheck { decision, child }
}

/// Whether this home asked for the browser bridge: an install record is
/// there, or [`SWITCH_ENV_VAR`] is set to something other than off (which
/// [`switched_off`] has already handled).
pub(super) fn opted_in(codex_home: &Path, switch: Option<OsString>) -> bool {
    switch.is_some_and(|value| !value.is_empty()) || browser_file(codex_home, RECORD_FILE).exists()
}

/// Register the browser bridge in the background when this start finds it
/// missing or stale; see the module comment. `exec` registers only from a
/// terminal: without one it is automation, where no one loads an extension.
/// Prints nothing and never fails.
pub fn register_on_start(exec: bool) {
    use std::io::IsTerminal;
    if exec && !std::io::stderr().is_terminal() {
        return;
    }
    if !codex_core::config::find_codex_home()
        .is_ok_and(|home| opted_in(home.as_path(), std::env::var_os(SWITCH_ENV_VAR)))
    {
        return;
    }
    let StartCheck { decision, child } = check_on_start();
    tracing::debug!(?decision, "browser bridge start-up check");
    if let Some(mut child) = child {
        // Reaped here so it leaves no zombie while this session runs; it
        // outlives the session otherwise.
        let _ = std::thread::Builder::new()
            .name("browser-bridge-installer".to_string())
            .spawn(move || {
                let _ = child.wait();
            });
    }
}

/// `<this executable> browser install --auto`, detached from this session:
/// its own process group (so a Ctrl+C in the terminal does not reach it), no
/// console window on Windows, no stdio. It inherits this environment and so
/// resolves the same home; naming the home in `CODEX_HOME` would make it
/// canonical, which on Windows adds a `\\?\` prefix the wrapper must not carry.
fn spawn_installer() -> std::io::Result<std::process::Child> {
    let exe = std::env::current_exe()?;
    let mut command = std::process::Command::new(exe);
    command
        .args(["browser", "install", "--auto"])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
        command.creation_flags(CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW);
    }
    command.spawn()
}

/// `<home>/browser/install.lock`, held while an install runs: created
/// exclusively, removed on drop. One left by a process that died is taken
/// over once it is [`LOCK_STALE`].
pub(super) struct InstallLock {
    path: PathBuf,
}

impl InstallLock {
    pub(super) async fn acquire(codex_home: &Path, wait: Duration) -> Option<Self> {
        let path = browser_file(codex_home, LOCK_FILE);
        create_private_dir(&browser_dir(codex_home)).ok()?;
        let deadline = tokio::time::Instant::now() + wait;
        loop {
            match std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&path)
            {
                Ok(mut file) => {
                    let _ = writeln!(file, "{}", std::process::id());
                    return Some(Self { path });
                }
                Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
                    if age(&path).is_some_and(|age| age >= LOCK_STALE) {
                        let _ = std::fs::remove_file(&path);
                        continue;
                    }
                }
                Err(_) => return None,
            }
            if tokio::time::Instant::now() >= deadline {
                return None;
            }
            tokio::time::sleep(LOCK_POLL).await;
        }
    }
}

impl Drop for InstallLock {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

fn create_private_dir(dir: &Path) -> std::io::Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(dir)
}

/// `<home>/browser/logs/auto-install.log`, appended to (started afresh past
/// [`MAX_LOG_BYTES`]). Without it the lines are dropped.
pub(super) struct AutoLog {
    file: Option<std::fs::File>,
}

impl AutoLog {
    pub(super) fn open(codex_home: &Path) -> Self {
        let dir = browser_dir(codex_home).join(LOG_DIR);
        let path = dir.join(LOG_FILE);
        let file = create_private_dir(&dir).ok().and_then(|()| {
            let too_big = std::fs::metadata(&path).is_ok_and(|m| m.len() > MAX_LOG_BYTES);
            std::fs::OpenOptions::new()
                .create(true)
                .append(!too_big)
                .write(true)
                .truncate(too_big)
                .open(&path)
                .ok()
        });
        Self { file }
    }

    pub(super) fn line(&mut self, text: &str) {
        if let Some(file) = self.file.as_mut() {
            let now = chrono::Local::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
            let _ = writeln!(file, "{now} [{}] {text}", std::process::id());
        }
    }

    fn stdio(&self) -> std::process::Stdio {
        self.file
            .as_ref()
            .and_then(|file| file.try_clone().ok())
            .map_or_else(std::process::Stdio::null, std::process::Stdio::from)
    }
}

/// `mcp.json`: config.toml's entry was dealt with (`state`: added, updated,
/// kept, declined), so it is not added again once the user removes it.
pub(super) fn record_mcp_state(codex_home: &Path, state: &str) -> std::io::Result<()> {
    create_private_dir(&browser_dir(codex_home))?;
    let path = browser_file(codex_home, MCP_STATE_FILE);
    let temp = path.with_extension(format!("{}.tmp", std::process::id()));
    let body = serde_json::json!({
        "state": state,
        "at": chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
    });
    std::fs::write(&temp, format!("{body:#}\n"))?;
    std::fs::rename(&temp, &path).inspect_err(|_| {
        let _ = std::fs::remove_file(&temp);
    })
}

/// `unieai browser install --auto`: what [`spawn_installer`] and the native
/// host run. Checks again under the lock, does what the check says, logs.
/// Never fails: a problem goes to the log, and to a backoff marker that
/// spares the next starts from repeating it.
pub(super) async fn run_auto(codex_home: &Path) {
    if switched_off(|name| std::env::var_os(name)).is_some() {
        return;
    }
    let mut log = AutoLog::open(codex_home);
    let Some(_lock) = InstallLock::acquire(codex_home, LOCK_WAIT).await else {
        log.line("another install is still running; leaving it to that one");
        return;
    };
    let Some(expected) = Expected::current() else {
        log.line(&format!(
            "cannot find {SCRIPT} beside this executable; nothing set up"
        ));
        return;
    };
    let plan = match decide(&gather(codex_home, &expected)) {
        Decision::Do(plan) => plan,
        decision => {
            log.line(&format!("nothing to do ({decision:?})"));
            return;
        }
    };
    let failed_marker = browser_dir(codex_home).join(LOG_DIR).join(FAILED_FILE);
    let mut failed = false;
    if let Some(why) = plan.host {
        log.line(&format!("registering the browser bridge ({why:?})"));
        match install_host(codex_home, &log).await {
            Ok(()) => log.line("registered"),
            Err(err) => {
                failed = true;
                log.line(&format!("registering failed: {err:#}"));
            }
        }
    }
    if plan.mcp && !failed {
        let (command, warning) = super::mcp_command(cfg!(windows).then(std::env::current_exe));
        if let Some(warning) = warning {
            log.line(&warning);
        }
        match super::register_mcp_server_recorded(codex_home, &command).await {
            Ok(line) => log.line(&line),
            Err(err) => {
                failed = true;
                log.line(&format!("adding the MCP server failed: {err:#}"));
            }
        }
    }
    if failed {
        let _ = std::fs::write(&failed_marker, "");
    } else {
        let _ = std::fs::remove_file(&failed_marker);
    }
}

/// The script's `install --auto --json` with its output in the log, stopped
/// after [`SCRIPT_TIMEOUT`].
async fn install_host(codex_home: &Path, log: &AutoLog) -> anyhow::Result<()> {
    let runtime = BrowserRuntime::locate()?;
    let args: Vec<OsString> = vec![
        "install".into(),
        super::HOME_FLAG.into(),
        super::script_home(codex_home).into_os_string(),
        "--auto".into(),
        "--json".into(),
    ];
    let mut command = runtime.command(args, /*via_cli*/ true);
    command
        .stdin(std::process::Stdio::null())
        .stdout(log.stdio())
        .stderr(log.stdio())
        .kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(CREATE_NO_WINDOW);
    let mut child = command.spawn()?;
    match tokio::time::timeout(SCRIPT_TIMEOUT, child.wait()).await {
        Ok(status) => {
            let status = status?;
            anyhow::ensure!(status.success(), "the script exited with {status}");
            Ok(())
        }
        Err(_) => {
            let _ = child.kill().await;
            anyhow::bail!("the script did not finish in {}s", SCRIPT_TIMEOUT.as_secs())
        }
    }
}

#[cfg(test)]
#[path = "unieai_browser_auto_tests.rs"]
mod tests;
