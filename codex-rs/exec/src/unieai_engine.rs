// Copyright (c) 2026 UnieAI. All rights reserved.
//! Which engine `unieai exec` runs a turn on.
//!
//! The interactive CLI runs sessions on uac (Rabi Harness) unless the user
//! chose codex (`codex_app_server_client::unieai_uac`). exec follows the same
//! choice and, on uac, drives the turn over the app-server protocol against
//! the same local uac server the TUI uses, instead of the embedded codex
//! engine. A UnieAI Rabi account has to: its relay serves chat completions
//! only, so codex's Responses API requests come back 404.

use std::path::Path;

use codex_app_server_client::unieai_uac::EngineKind;
use codex_app_server_client::unieai_uac::codex_unavailable_for_provider;

/// The engine for this exec, decided before anything starts.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct ExecEngine {
    pub(crate) engine: EngineKind,
    /// Why codex cannot serve this account and provider, when it cannot:
    /// then a uac that fails to start is an error, not a fall back.
    pub(crate) codex_unavailable: Option<String>,
    /// Said on stderr when the configured uac was passed over for codex.
    pub(crate) note: Option<String>,
}

/// Choose the engine.
///
/// - `requested`: the configured engine (`UNIEAI_ENGINE`, else
///   `$CODEX_HOME/engine`, else uac).
/// - A provider other than UnieAI's (`--oss`, `-c model_provider=...`) is
///   codex's to talk to, unless the account cannot run codex at all.
/// - `uac_unsupported` names an exec option the uac engine does not serve;
///   such a run goes to codex when the account can use it, and fails with
///   that option named when it cannot.
pub(crate) fn choose_exec_engine(
    codex_home: &Path,
    requested: EngineKind,
    model_provider_id: &str,
    uac_unsupported: Option<&str>,
) -> Result<ExecEngine, String> {
    let codex_unavailable = codex_unavailable_for_provider(codex_home, model_provider_id);
    let uac = EngineKind::Uac.display_name();
    let Some(reason) = codex_unavailable else {
        let on_unieai = model_provider_id == codex_model_provider_info::UNIEAI_PROVIDER_ID;
        return Ok(match (requested, uac_unsupported) {
            (EngineKind::Uac, Some(option)) if on_unieai => ExecEngine {
                engine: EngineKind::Codex,
                codex_unavailable: None,
                note: Some(format!(
                    "{uac} does not support {option}; this run uses the codex engine."
                )),
            },
            (EngineKind::Uac, None) if on_unieai => ExecEngine {
                engine: EngineKind::Uac,
                codex_unavailable: None,
                note: None,
            },
            _ => ExecEngine {
                engine: EngineKind::Codex,
                codex_unavailable: None,
                note: None,
            },
        });
    };
    // The account runs on uac only, whatever engine was configured.
    if let Some(option) = uac_unsupported {
        return Err(format!(
            "{option} is not supported by the {uac} engine, and this account runs on {uac} only \
             (the codex engine: {reason})"
        ));
    }
    Ok(ExecEngine {
        engine: EngineKind::Uac,
        codex_unavailable: Some(reason),
        note: None,
    })
}

/// The first exec option the uac engine does not serve, if any is given.
/// `exec review` counts: the uac server answers `review/start` with an error.
pub(crate) fn uac_unsupported_option(
    review: bool,
    output_schema: bool,
    add_dir: bool,
    cyber_access_program: bool,
) -> Option<&'static str> {
    if review {
        Some("exec review")
    } else if output_schema {
        Some("--output-schema")
    } else if add_dir {
        Some("--add-dir")
    } else if cyber_access_program {
        Some("--cyber-access-program")
    } else {
        None
    }
}

#[cfg(test)]
#[path = "unieai_engine_tests.rs"]
mod tests;
