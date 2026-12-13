// Copyright (c) 2026 UnieAI. All rights reserved.
//! Which agent engine a new session runs on, and how to reach the non-default one.
//!
//! `codex` is the embedded Rust engine. `uac` (Rabi Harness) is served by
//! `agent-runtime/bin/unieai-uac-server.mjs`, which answers the app-server protocol's
//! engine methods by driving rabi-harness (`rabi`) over ACP and forwards every
//! other method to the Rust app-server. The TUI reaches it as a local daemon on
//! its own socket, so the upstream daemon socket keeps its meaning.
//!
//! The choice is stored in `$CODEX_HOME/engine` and read at startup;
//! `UNIEAI_ENGINE` overrides it for one launch. `/engine` writes the file and
//! relaunches, because an app-server connection is not swapped mid-session.
//! Without a choice, sessions run on uac.
//!
//! uac also has rabi's agent modes ([`UacMode`]), stored in
//! `$CODEX_HOME/uac/mode`. The uac server reads it when a thread starts, so
//! the mode belongs to the thread: a resumed session keeps the one it began in.

use std::path::Path;
use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;

use codex_utils_absolute_path::AbsolutePathBuf;

pub(crate) const ENGINE_ENV_VAR: &str = "UNIEAI_ENGINE";
/// Path to the uac server script, when it is not next to the executable.
pub(crate) const UAC_SERVER_ENV_VAR: &str = "UNIEAI_UAC_SERVER";
const ENGINE_FILE: &str = "engine";
const UAC_DIR: &str = "uac";
const UAC_MODE_FILE: &str = "mode";
const UAC_SOCKET: &str = "app-server.sock";
const UAC_LOG: &str = "server.log";
const UAC_SCRIPT: &str = "agent-runtime/bin/unieai-uac-server.mjs";
const UAC_START_TIMEOUT: Duration = Duration::from_secs(20);
const UAC_PROBE_INTERVAL: Duration = Duration::from_millis(150);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum EngineKind {
    Codex,
    Uac,
}

impl EngineKind {
    pub(crate) fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "codex" => Some(Self::Codex),
            "uac" | "rabi" | "rabi-harness" | "unieai-agent-core" => Some(Self::Uac),
            _ => None,
        }
    }

    /// The value written to the engine file and accepted by `/engine`.
    pub(crate) fn id(self) -> &'static str {
        match self {
            Self::Codex => "codex",
            Self::Uac => "uac",
        }
    }

    pub(crate) fn display_name(self) -> &'static str {
        match self {
            Self::Codex => "codex",
            Self::Uac => "Rabi Harness",
        }
    }

    pub(crate) fn description(self) -> &'static str {
        match self {
            Self::Codex => "built-in Rust engine",
            Self::Uac => "Rabi Harness engine (rabi-harness over ACP)",
        }
    }
}

/// The rabi modes the CLI offers.
///
/// rabi's web app also has `ptc` (tools presented as a TypeScript SDK the model
/// drives with one `run_code` program, instead of one round trip per tool) and
/// `cordis`, its `creator` mode. Those stay in rabi's own web app: over ACP,
/// `cordis` needs the `cordisInspect` host runner that only that app mounts, and
/// `ptc` replaces how the `tools` row is presented. Offering either here means
/// showing first that it works over the ACP profile.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum UacMode {
    Standard,
    Minimal,
}

impl UacMode {
    pub(crate) const ALL: [UacMode; 2] = [UacMode::Standard, UacMode::Minimal];

    /// Accepts the mode id, with or without a `uac-` / `uac:` prefix.
    pub(crate) fn parse(raw: &str) -> Option<Self> {
        let raw = raw.trim().to_ascii_lowercase();
        let raw = raw
            .strip_prefix("uac-")
            .or_else(|| raw.strip_prefix("uac:"))
            .unwrap_or(&raw);
        match raw {
            "standard" => Some(Self::Standard),
            "minimal" => Some(Self::Minimal),
            _ => None,
        }
    }

    /// The value written to the mode file; the uac server reads the same ids.
    pub(crate) fn id(self) -> &'static str {
        match self {
            Self::Standard => "standard",
            Self::Minimal => "minimal",
        }
    }

    pub(crate) fn display_name(self) -> &'static str {
        match self {
            Self::Standard => "standard",
            Self::Minimal => "minimal",
        }
    }

    pub(crate) fn description(self) -> &'static str {
        match self {
            Self::Standard => "the full coding agent: shell, files, search, web, skills, subagents",
            Self::Minimal => "one persistent shell and nothing else",
        }
    }
}

fn uac_mode_file(codex_home: &Path) -> PathBuf {
    codex_home.join(UAC_DIR).join(UAC_MODE_FILE)
}

/// The rabi mode new uac sessions start in.
pub(crate) fn configured_uac_mode(codex_home: &Path) -> UacMode {
    std::fs::read_to_string(uac_mode_file(codex_home))
        .ok()
        .and_then(|raw| UacMode::parse(&raw))
        .unwrap_or(UacMode::Standard)
}

pub(crate) fn write_uac_mode(codex_home: &Path, mode: UacMode) -> std::io::Result<()> {
    let path = uac_mode_file(codex_home);
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    std::fs::write(path, format!("{}\n", mode.id()))
}

fn engine_file(codex_home: &Path) -> PathBuf {
    codex_home.join(ENGINE_FILE)
}

/// The engine this process's session runs on, recorded once the startup
/// connection is settled (switching engines restarts the CLI).
static SESSION_ENGINE: std::sync::OnceLock<EngineKind> = std::sync::OnceLock::new();

/// Why uac did not start this launch, shown in full at the top of the
/// session rather than folded into the startup-issues summary: it is the
/// one startup problem that changes which engine the user is on.
static UAC_UNAVAILABLE: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

pub(crate) fn record_uac_unavailable(warning: String) {
    if let Ok(mut slot) = UAC_UNAVAILABLE.lock() {
        *slot = Some(warning);
    }
}

pub(crate) fn take_uac_unavailable() -> Option<String> {
    UAC_UNAVAILABLE.lock().ok().and_then(|mut slot| slot.take())
}

pub(crate) fn record_session_engine(engine: EngineKind) {
    let _ = SESSION_ENGINE.set(engine);
}

/// Whether this session runs on uac.
pub(crate) fn session_is_uac() -> bool {
    SESSION_ENGINE.get() == Some(&EngineKind::Uac)
}

/// What makes a slash command "coming soon" when only the session is known,
/// not its provider or feedback route (tooltips): assume UnieAI's services, so
/// a tip never points at a command that would only answer with a notice.
pub(crate) fn assumed_coming_soon_context() -> crate::slash_command::ComingSoonContext {
    crate::slash_command::ComingSoonContext {
        uac_engine: session_is_uac(),
        no_openai_services: true,
        feedback_to_openai: true,
    }
}

/// Slash commands only the uac engine serves: `/context` (rabi measures the
/// context). Hidden from the popup on codex; dispatch says why when typed.
pub(crate) fn only_uac_serves(command: crate::slash_command::SlashCommand) -> bool {
    !session_is_uac() && command == crate::slash_command::SlashCommand::Context
}

/// Whether images reach the model whatever its own modalities: uac passes
/// them inline to a vision model and describes them for a text-only one
/// (unieai-vision-fallback's describe_image).
pub(crate) fn session_takes_any_image() -> bool {
    session_is_uac()
}

/// Whether UnieAI's provider is active with nothing to authenticate it: no
/// UnieAI sign-in, no `UNIEAI_API_KEY` and no self-hosted model server. The
/// provider does not use OpenAI auth, so the regular login check never fires
/// for it.
pub(crate) fn needs_unieai_sign_in(provider_id: &str, codex_home: &Path) -> bool {
    provider_id == codex_model_provider_info::UNIEAI_PROVIDER_ID
        && !has_unieai_account(codex_home)
        && codex_login::unieai_self_hosted::load_self_hosted_providers(codex_home).is_empty()
}

/// A UnieAI sign-in, or `UNIEAI_API_KEY` for the gateway.
fn has_unieai_account(codex_home: &Path) -> bool {
    std::env::var("UNIEAI_API_KEY").is_ok_and(|key| !key.trim().is_empty())
        || codex_login::unieai::load_unieai_credentials(codex_home).is_some()
}

/// The top-level `model` of `$CODEX_HOME/config.toml`, if set.
fn configured_model(codex_home: &Path) -> Option<String> {
    configured_top_level_str(codex_home, "model")
}

/// A top-level string setting of `$CODEX_HOME/config.toml`, if set.
fn configured_top_level_str(codex_home: &Path, key: &str) -> Option<String> {
    let text = std::fs::read_to_string(codex_home.join("config.toml")).ok()?;
    let value: toml::Value = toml::from_str(&text).ok()?;
    value.get(key)?.as_str().map(str::to_string)
}

/// The engine configured for new sessions, ignoring the environment override.
/// uac unless the user chose codex: on the same model it scored at least as
/// well with fewer tokens in total, and it serves every account kind.
pub(crate) fn configured_engine(codex_home: &Path) -> EngineKind {
    std::fs::read_to_string(engine_file(codex_home))
        .ok()
        .and_then(|raw| EngineKind::parse(&raw))
        .unwrap_or(EngineKind::Uac)
}

/// The startup warning for a uac engine that did not start: the reason, the
/// last line of the server log (where node / rabi report what broke), and
/// where to look.
pub(crate) fn uac_unavailable_warning(codex_home: &Path, error: &std::io::Error) -> String {
    // The one cause users can fix themselves: say exactly how.
    if error.to_string().starts_with(NODE_TOO_OLD) {
        return format!(
            "{}, the default engine, {error}, so this session runs on {}. \
             Install Node.js {AGENT_RUNTIME_MIN_NODE_MAJOR} (for example `nvm install {AGENT_RUNTIME_MIN_NODE_MAJOR}` \
             or `brew install node@{AGENT_RUNTIME_MIN_NODE_MAJOR}`) and restart UnieAI Code; if Node \
             {AGENT_RUNTIME_MIN_NODE_MAJOR} is installed somewhere unusual, set UNIEAI_NODE to its path.",
            EngineKind::Uac.display_name(),
            EngineKind::Codex.display_name()
        );
    }
    let log = uac_log_path(codex_home);
    let last_line = std::fs::read_to_string(&log).ok().and_then(|text| {
        text.lines()
            .rev()
            .map(str::trim)
            .find(|line| !line.is_empty() && !line.starts_with("[trace]"))
            .map(|line| line.chars().take(200).collect::<String>())
    });
    let mut warning = format!(
        "{} did not start, so this session runs on {}: {error}.",
        EngineKind::Uac.display_name(),
        EngineKind::Codex.display_name()
    );
    if let Some(line) = last_line {
        warning.push_str(&format!(" Last log line: {line}."));
    }
    warning.push_str(&format!(" Log: {}", log.display()));
    warning
}

/// Why the signed-in account cannot run `engine`, if it cannot. A UnieAI
/// Rabi account's relay and connected model APIs (self-hosted servers,
/// OpenRouter, …) serve chat completions only, which the codex engine
/// (Responses API) cannot use. OpenAI is the exception: chosen as
/// config.toml's `model_provider`, codex talks to it directly.
pub(crate) fn engine_unavailable_reason(codex_home: &Path, engine: EngineKind) -> Option<String> {
    if engine != EngineKind::Codex {
        return None;
    }
    if let Some(account) =
        codex_login::unieai::load_unieai_credentials(codex_home).map(|c| c.account)
        && !account.supports_codex_engine()
    {
        return Some(format!(
            "Not available with a {} account; it runs on {}.",
            account.display_name(),
            EngineKind::Uac.display_name()
        ));
    }
    let self_hosted = codex_login::unieai_self_hosted::load_self_hosted_providers(codex_home);
    if self_hosted.is_empty() {
        return None;
    }
    // A connected API that serves the Responses API (OpenAI), chosen as the
    // provider in config.toml, is codex's own way to use it.
    if let Some(provider) = configured_top_level_str(codex_home, "model_provider")
        && self_hosted
            .iter()
            .any(|server| server.id == provider && server.runs_on_codex_engine())
    {
        return None;
    }
    let codex_hint = |server: &codex_login::unieai_self_hosted::SelfHostedProvider, model: &str| {
        format!(
            " {} also runs on codex with `model_provider = \"{}\"` and `model = \"{model}\"` in config.toml.",
            server.label(),
            server.id
        )
    };
    if !has_unieai_account(codex_home) {
        let hint = self_hosted
            .iter()
            .find(|server| server.runs_on_codex_engine())
            .map(|server| {
                codex_hint(
                    server,
                    server.models.first().map_or("<model>", |m| m.id.as_str()),
                )
            })
            .unwrap_or_default();
        return Some(format!(
            "Not available with self-hosted servers or model APIs alone; they run on {}.{hint}",
            EngineKind::Uac.display_name()
        ));
    }
    let model = configured_model(codex_home)?;
    codex_login::unieai_self_hosted::find_self_hosted_model(&self_hosted, &model).map(
        |(server, served)| {
            let what = match server.preset() {
                Some(_) => format!("the {} model ({model})", server.label()),
                None => format!("a self-hosted model ({model})"),
            };
            let hint = if server.runs_on_codex_engine() {
                codex_hint(server, &served.id)
            } else {
                String::new()
            };
            format!(
                "Not available while {what} is selected; it runs on {}. \
                 Pick a UnieAI Studio model with /model first.{hint}",
                EngineKind::Uac.display_name()
            )
        },
    )
}

/// The engine a session connected to `target` runs on (it can differ from
/// the configured one when the uac server failed to start).
pub(crate) fn target_engine(codex_home: &Path, target: &crate::AppServerTarget) -> EngineKind {
    match target {
        crate::AppServerTarget::LocalDaemon {
            endpoint: crate::RemoteAppServerEndpoint::UnixSocket { socket_path },
            ..
        } if is_uac_socket(codex_home, socket_path.as_path()) => EngineKind::Uac,
        _ => EngineKind::Codex,
    }
}

/// Whether a session on `target` must restart onto another engine because
/// the account signed in during onboarding cannot use this one.
pub(crate) fn needs_engine_relaunch(codex_home: &Path, target: &crate::AppServerTarget) -> bool {
    engine_unavailable_reason(codex_home, target_engine(codex_home, target)).is_some()
}

/// The engine this launch should use.
pub(crate) fn resolve_engine(codex_home: &Path) -> EngineKind {
    let requested = requested_engine(codex_home);
    if let Some(reason) = engine_unavailable_reason(codex_home, requested) {
        tracing::info!("{} {reason}", requested.display_name());
        return EngineKind::Uac;
    }
    requested
}

fn requested_engine(codex_home: &Path) -> EngineKind {
    match std::env::var(ENGINE_ENV_VAR) {
        Ok(raw) if !raw.trim().is_empty() => EngineKind::parse(&raw).unwrap_or_else(|| {
            tracing::warn!(value = %raw, "ignoring unknown {ENGINE_ENV_VAR}");
            configured_engine(codex_home)
        }),
        _ => configured_engine(codex_home),
    }
}

pub(crate) fn write_engine(codex_home: &Path, engine: EngineKind) -> std::io::Result<()> {
    std::fs::create_dir_all(codex_home)?;
    std::fs::write(engine_file(codex_home), format!("{}\n", engine.id()))
}

/// Unix socket paths are capped at 108 bytes (104 on macOS) including the NUL;
/// a longer one is silently truncated by the server's bind.
const MAX_SOCKET_PATH_BYTES: usize = 100;

pub(crate) fn uac_socket_path(codex_home: &Path) -> PathBuf {
    let preferred = codex_home.join(UAC_DIR).join(UAC_SOCKET);
    if preferred.as_os_str().len() <= MAX_SOCKET_PATH_BYTES {
        return preferred;
    }
    // A deep CODEX_HOME: use a per-home name under a private temp directory.
    short_socket_dir().join(format!(
        "{:016x}.sock",
        fnv1a(codex_home.as_os_str().as_encoded_bytes())
    ))
}

fn short_socket_dir() -> PathBuf {
    let user = std::env::var("USER").unwrap_or_else(|_| "user".to_string());
    std::env::temp_dir().join(format!("unieai-uac-{user}"))
}

/// Stable across builds, unlike `DefaultHasher`, so every binary picks the
/// same socket for the same home.
fn fnv1a(bytes: &[u8]) -> u64 {
    bytes.iter().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(*byte)).wrapping_mul(0x0000_0100_0000_01b3)
    })
}

/// Create the socket's directory owner-only, so a temp-dir fallback is not
/// reachable by other users.
fn prepare_socket_dir(socket: &Path) -> std::io::Result<()> {
    let Some(dir) = socket.parent() else {
        return Ok(());
    };
    std::fs::create_dir_all(dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        use std::os::unix::fs::PermissionsExt;
        let metadata = std::fs::symlink_metadata(dir)?;
        // SAFETY: getuid has no preconditions and cannot fail.
        let uid = unsafe { libc::getuid() };
        if !metadata.is_dir() || metadata.uid() != uid {
            return Err(std::io::Error::other(format!(
                "{} is not a directory owned by this user",
                dir.display()
            )));
        }
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

pub(crate) fn uac_log_path(codex_home: &Path) -> PathBuf {
    codex_home.join(UAC_DIR).join(UAC_LOG)
}

/// Whether `socket` is the uac server's socket for this home.
pub(crate) fn is_uac_socket(codex_home: &Path, socket: &Path) -> bool {
    socket == uac_socket_path(codex_home)
}

/// Find a file the package ships under `agent-runtime/` (`relative` to the
/// package root, e.g. `agent-runtime/bin/unieai-uac-server.mjs`): `env_var`
/// when set, else see [`find_agent_runtime_file`].
pub fn locate_agent_runtime_file(relative: &str, env_var: &str) -> Option<PathBuf> {
    let exe = std::env::current_exe().ok();
    let uac_server = std::env::var_os(UAC_SERVER_ENV_VAR).map(PathBuf::from);
    find_agent_runtime_file(
        relative,
        std::env::var_os(env_var),
        exe.as_deref(),
        uac_server.as_deref(),
    )
}

/// [`locate_agent_runtime_file`] with the environment passed in: the
/// override when non-empty (returned as given), else the first directory
/// above the executable that holds `relative` (covers both packaged and
/// `target/<profile>` layouts), else the same walk from the uac server
/// script. The npm launcher names that script in [`UAC_SERVER_ENV_VAR`]
/// because pnpm and hoisted installs put the native binary outside the
/// package that holds `agent-runtime/`.
pub fn find_agent_runtime_file(
    relative: &str,
    override_path: Option<std::ffi::OsString>,
    exe: Option<&Path>,
    uac_server: Option<&Path>,
) -> Option<PathBuf> {
    if let Some(path) = override_path.filter(|path| !path.is_empty()) {
        return Some(PathBuf::from(path));
    }
    [exe, uac_server].into_iter().flatten().find_map(|start| {
        start
            .ancestors()
            .skip(1)
            .map(|dir| dir.join(relative))
            .find(|candidate| candidate.is_file())
    })
}

/// What the running server left beside its socket: which release started it,
/// and the process to stop when a different one needs the socket.
#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct UacServerStamp {
    pid: Option<i32>,
    #[serde(default)]
    cli_version: Option<String>,
    /// Which account the server signed in as (product|gateway|email).
    #[serde(default)]
    account_id: Option<String>,
    /// Windows only: the loopback port the server really listens on. Node
    /// cannot serve a unix socket there (`listen` makes named pipes, and
    /// refuses any other path with EACCES), so the socket path only names
    /// the server and this is where to reach it.
    #[serde(default)]
    port: Option<u16>,
    /// Windows only: the bearer token the loopback port demands.
    #[serde(default)]
    token: Option<String>,
}

/// The same identity from this session's credentials file, so a server
/// started for another account is not reused: its models, threads and
/// gateway are that account's.
fn account_id(codex_home: &Path) -> Option<String> {
    let path = codex_home.join("unieai.json");
    let value: serde_json::Value = serde_json::from_slice(&std::fs::read(path).ok()?).ok()?;
    let field = |name: &str| {
        value
            .get(name)
            .and_then(|value| value.as_str())
            .unwrap_or("")
    };
    let account = match value.get("account").and_then(|value| value.as_str()) {
        Some(account) => account,
        None => "studio",
    };
    Some(format!(
        "{account}|{}|{}",
        field("gateway_base_url"),
        field("email")
    ))
}

fn server_stamp(socket: &Path) -> Option<UacServerStamp> {
    let path = PathBuf::from(format!("{}.json", socket.display()));
    serde_json::from_slice(&std::fs::read(path).ok()?).ok()
}

/// Whether the server holding `socket` was started by this release.
///
/// The server outlives the TUI that started it, so an update leaves the old
/// one running: its engine then behaves as the older release did, which looks
/// like the update having done nothing.
fn stamp_matches_this_release(stamp: Option<&UacServerStamp>) -> bool {
    stamp
        .and_then(|stamp| stamp.cli_version.as_deref())
        .is_some_and(|version| version == crate::version::CODEX_CLI_VERSION)
}

/// Whether the server holding the socket serves the account this session is
/// signed in as.
fn stamp_matches_this_account(stamp: Option<&UacServerStamp>, codex_home: &Path) -> bool {
    match (
        stamp.and_then(|stamp| stamp.account_id.as_deref()),
        account_id(codex_home),
    ) {
        (Some(served), Some(ours)) => served == ours,
        // Nothing to compare: the release check decides.
        _ => true,
    }
}

/// Ask the server that holds `socket` to exit, and wait for the socket to go.
async fn stop_uac_server(socket: &Path, pid: Option<i32>) -> bool {
    let Some(pid) = pid.filter(|pid| *pid > 1) else {
        return false;
    };
    #[cfg(unix)]
    // SAFETY: kill(2) with a pid this process read from the server's own
    // stamp file; the worst case is an ESRCH we ignore.
    unsafe {
        libc::kill(pid, libc::SIGTERM);
    }
    #[cfg(windows)]
    let _ = std::process::Command::new("taskkill")
        .args(["/PID", &pid.to_string(), "/T", "/F"])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    let deadline = tokio::time::Instant::now() + UAC_START_TIMEOUT;
    while tokio::time::Instant::now() < deadline {
        if !socket_is_live(socket).await {
            return true;
        }
        tokio::time::sleep(UAC_PROBE_INTERVAL).await;
    }
    false
}

#[cfg(not(windows))]
async fn socket_is_live(socket: &Path) -> bool {
    matches!(
        tokio::time::timeout(
            UAC_PROBE_INTERVAL * 4,
            codex_uds::UnixStream::connect(socket)
        )
        .await,
        Ok(Ok(_))
    )
}

/// On Windows the server is live when the loopback port its stamp names
/// accepts a connection (see [`UacServerStamp::port`]).
#[cfg(windows)]
async fn socket_is_live(socket: &Path) -> bool {
    let Some(port) = server_stamp(socket).and_then(|stamp| stamp.port) else {
        return false;
    };
    matches!(
        tokio::time::timeout(
            UAC_PROBE_INTERVAL * 4,
            tokio::net::TcpStream::connect((std::net::Ipv4Addr::LOCALHOST, port))
        )
        .await,
        Ok(Ok(_))
    )
}

/// The endpoint to dial for a uac server whose stamp gives a loopback port
/// (Windows), or None when `socket` has no such stamp — every unix socket,
/// including the codex daemon's.
pub(crate) fn uac_loopback_endpoint(
    socket: &Path,
) -> Option<codex_app_server_client::RemoteAppServerEndpoint> {
    let stamp = server_stamp(socket)?;
    let port = stamp.port?;
    Some(
        codex_app_server_client::RemoteAppServerEndpoint::WebSocket {
            websocket_url: format!("ws://127.0.0.1:{port}/rpc"),
            auth_token: stamp.token,
        },
    )
}

/// The endpoint for the uac server at `socket`: its unix socket, or on
/// Windows the loopback port its stamp gives.
pub(crate) fn uac_endpoint(
    socket: AbsolutePathBuf,
) -> codex_app_server_client::RemoteAppServerEndpoint {
    if cfg!(windows)
        && let Some(endpoint) = uac_loopback_endpoint(socket.as_path())
    {
        return endpoint;
    }
    codex_app_server_client::RemoteAppServerEndpoint::UnixSocket {
        socket_path: socket,
    }
}

/// Return the uac server's socket, starting the server first if nothing is
/// listening. The server is detached so it outlives this TUI, like the upstream
/// daemon, and later launches reuse it.
pub(crate) async fn ensure_uac_server(codex_home: &Path) -> std::io::Result<AbsolutePathBuf> {
    let socket = uac_socket_path(codex_home);
    let socket_abs = AbsolutePathBuf::from_absolute_path_checked(&socket)?;
    if socket_is_live(&socket).await {
        let stamp = server_stamp(&socket);
        if stamp_matches_this_release(stamp.as_ref())
            && stamp_matches_this_account(stamp.as_ref(), codex_home)
        {
            return Ok(socket_abs);
        }
        // A server from another release, or signed in as another account,
        // holds the socket: replace it, or this session runs on its models
        // and its behaviour.
        let pid = stamp.as_ref().and_then(|stamp| stamp.pid);
        if !stop_uac_server(&socket, pid).await {
            // Nothing to signal, or it would not go. A server from a release
            // before stamping existed has no pid to read — which is every
            // upgrade from one, and refusing there dropped the user onto the
            // codex engine with a message telling them to go and find a
            // process themselves. Take the path instead: the new server binds
            // a fresh socket over it, so every client from now on reaches
            // this release. The old one keeps the socket it already has and
            // gets no new connections; since 0.0.30 it exits on its own once
            // no client is left.
            match std::fs::remove_file(&socket) {
                Ok(()) => tracing::warn!(
                    socket = %socket.display(),
                    "replaced an unstoppable Rabi Harness server by taking over its socket"
                ),
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                Err(err) => return Err(err),
            }
        }
    }
    let script = locate_agent_runtime_file(UAC_SCRIPT, UAC_SERVER_ENV_VAR).ok_or_else(|| {
        std::io::Error::other(format!(
            "cannot find {UAC_SCRIPT}; set {UAC_SERVER_ENV_VAR} to its path"
        ))
    })?;
    prepare_socket_dir(&socket)?;
    let log_path = uac_log_path(codex_home);
    if let Some(dir) = log_path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let log = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log_path)?;
    let mut command = tokio::process::Command::new(agent_runtime_node()?);
    command
        .arg(&script)
        .env("CODEX_HOME", codex_home)
        .env("UNIEAI_APP_SERVER_SOCKET", &socket)
        // Stamped beside the socket, so a later release knows to replace it.
        .env("UNIEAI_CLI_VERSION", crate::version::CODEX_CLI_VERSION)
        .stdin(Stdio::null())
        .stdout(Stdio::from(log.try_clone()?))
        .stderr(Stdio::from(log))
        .kill_on_drop(false);
    if let Ok(exe) = std::env::current_exe() {
        // The server forwards platform methods to this same binary's app-server.
        command.env("UNIEAI_BIN", exe);
    }
    #[cfg(unix)]
    command.process_group(0);
    let mut child = command.spawn().map_err(|err| {
        std::io::Error::other(format!(
            "failed to start the Rabi Harness server ({}): {err}",
            script.display()
        ))
    })?;

    let deadline = tokio::time::Instant::now() + UAC_START_TIMEOUT;
    loop {
        if socket_is_live(&socket).await {
            // Reap the child in the background if it ever exits while we run.
            tokio::spawn(async move {
                let _ = child.wait().await;
            });
            return Ok(socket_abs);
        }
        if let Ok(Some(status)) = child.try_wait() {
            return Err(std::io::Error::other(format!(
                "the Rabi Harness server exited with {status}; see {}",
                log_path.display()
            )));
        }
        if tokio::time::Instant::now() >= deadline {
            return Err(std::io::Error::other(format!(
                "the Rabi Harness server did not start within {}s; see {}",
                UAC_START_TIMEOUT.as_secs(),
                log_path.display()
            )));
        }
        tokio::time::sleep(UAC_PROBE_INTERVAL).await;
    }
}

/// The oldest Node.js major the agent runtime runs on: uac (rabi-harness)
/// and the other scripts under `agent-runtime/bin/`.
pub const AGENT_RUNTIME_MIN_NODE_MAJOR: u64 = 22;

/// The node to run agent-runtime scripts (the uac server, `unieai browser`)
/// with: `UNIEAI_NODE`, else `node` on PATH when it is new enough, else the
/// newest 22+ install in the usual version managers' directories. Many
/// machines default to an older node (nvm with 20 as the default) while a 22
/// sits beside it; without this the session silently fell back to codex.
/// Without a usable node the error says which one was found, so the caller
/// can tell the user what to install.
pub fn agent_runtime_node() -> std::io::Result<std::ffi::OsString> {
    if let Some(node) = std::env::var_os("UNIEAI_NODE") {
        return match node_major(Path::new(&node)) {
            Some(major) if major >= AGENT_RUNTIME_MIN_NODE_MAJOR => Ok(node),
            found => Err(node_too_old(found, Some(&node))),
        };
    }
    let on_path = node_major(Path::new("node"));
    if on_path.is_some_and(|major| major >= AGENT_RUNTIME_MIN_NODE_MAJOR) {
        return Ok("node".into());
    }
    let home = dirs::home_dir();
    newest_node(&node_candidates(home.as_deref()))
        .map(std::ffi::OsString::from)
        .ok_or_else(|| node_too_old(on_path, /*unieai_node*/ None))
}

/// Marks the error that `uac_unavailable_warning` turns into install advice.
const NODE_TOO_OLD: &str = "needs Node.js";

fn node_too_old(found: Option<u64>, unieai_node: Option<&std::ffi::OsStr>) -> std::io::Error {
    let found = match (found, unieai_node) {
        (Some(major), Some(node)) => format!(
            "UNIEAI_NODE ({}) is Node {major}",
            Path::new(node).display()
        ),
        (None, Some(node)) => format!("UNIEAI_NODE ({}) does not run", Path::new(node).display()),
        (Some(major), None) => format!("the node on PATH is Node {major}"),
        (None, None) => "no node was found".to_string(),
    };
    std::io::Error::other(format!(
        "{NODE_TOO_OLD} {AGENT_RUNTIME_MIN_NODE_MAJOR} or newer; {found}"
    ))
}

/// Where version managers and package managers put node binaries.
fn node_candidates(home: Option<&Path>) -> Vec<PathBuf> {
    let mut found = Vec::new();
    let mut versions_under = |dir: PathBuf, bin: &[&str]| {
        if let Ok(entries) = std::fs::read_dir(&dir) {
            for entry in entries.flatten() {
                let mut path = entry.path();
                for part in bin {
                    path.push(part);
                }
                found.push(path);
            }
        }
    };
    if let Some(home) = home {
        versions_under(home.join(".nvm/versions/node"), &["bin", "node"]);
        versions_under(
            home.join(".local/share/fnm/node-versions"),
            &["installation", "bin", "node"],
        );
        versions_under(
            home.join("Library/Application Support/fnm/node-versions"),
            &["installation", "bin", "node"],
        );
        versions_under(home.join(".volta/tools/image/node"), &["bin", "node"]);
        versions_under(home.join(".asdf/installs/nodejs"), &["bin", "node"]);
    }
    for fixed in [
        "/opt/homebrew/bin/node",
        "/opt/homebrew/opt/node@22/bin/node",
        "/opt/homebrew/opt/node@24/bin/node",
        "/usr/local/bin/node",
        "/usr/local/opt/node@22/bin/node",
        "/usr/bin/node",
    ] {
        found.push(PathBuf::from(fixed));
    }
    found
}

/// The candidate with the highest major version at or above the minimum.
fn newest_node(candidates: &[PathBuf]) -> Option<PathBuf> {
    candidates
        .iter()
        .filter(|path| path.is_file())
        .filter_map(|path| node_major(path).map(|major| (major, path)))
        .filter(|(major, _)| *major >= AGENT_RUNTIME_MIN_NODE_MAJOR)
        .max_by_key(|(major, _)| *major)
        .map(|(_, path)| path.clone())
}

/// `node --version`'s major number (`v22.21.1` -> 22).
fn node_major(node: &Path) -> Option<u64> {
    let output = std::process::Command::new(node)
        .arg("--version")
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    parse_node_major(&String::from_utf8_lossy(&output.stdout))
}

fn parse_node_major(version: &str) -> Option<u64> {
    version
        .trim()
        .trim_start_matches('v')
        .split('.')
        .next()?
        .parse()
        .ok()
}

#[cfg(test)]
#[path = "unieai_engine_tests.rs"]
mod tests;
