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

pub(crate) use codex_app_server_client::unieai_uac::ENGINE_ENV_VAR;
pub(crate) use codex_app_server_client::unieai_uac::EngineKind;
pub(crate) use codex_app_server_client::unieai_uac::UAC_DIR;
pub(crate) use codex_app_server_client::unieai_uac::configured_engine;
pub(crate) use codex_app_server_client::unieai_uac::engine_unavailable_reason;
pub(crate) use codex_app_server_client::unieai_uac::ensure_uac_server;
pub(crate) use codex_app_server_client::unieai_uac::has_unieai_account;
pub(crate) use codex_app_server_client::unieai_uac::is_uac_socket;
pub(crate) use codex_app_server_client::unieai_uac::resolve_engine;
pub(crate) use codex_app_server_client::unieai_uac::uac_endpoint;
pub(crate) use codex_app_server_client::unieai_uac::uac_log_path;
#[cfg(any(windows, test))]
pub(crate) use codex_app_server_client::unieai_uac::uac_loopback_endpoint;
pub(crate) use codex_app_server_client::unieai_uac::uac_unavailable_warning;
pub(crate) use codex_app_server_client::unieai_uac::write_engine;

const UAC_MODE_FILE: &str = "mode";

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
        no_remote_relay: true,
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

#[cfg(test)]
#[path = "unieai_engine_tests.rs"]
mod tests;
