// Copyright (c) 2026 UnieAI. All rights reserved.
use super::*;
use pretty_assertions::assert_eq;

fn write_account(home: &Path, account: &str) {
    let json = serde_json::json!({
        "account": account,
        "studio_url": "https://rabi.unieai.com",
        "access_token": "",
        "refresh_token": "",
        "expires_at": 0,
        "gateway_base_url": "https://rabi.unieai.com/api/desktop/v1",
        "gateway_api_key": "k",
    });
    std::fs::write(home.join("unieai.json"), json.to_string()).expect("write unieai.json");
}

fn on(engine: EngineKind) -> ExecEngine {
    ExecEngine {
        engine,
        codex_unavailable: None,
        note: None,
    }
}

#[test]
fn exec_follows_the_configured_engine_on_the_unieai_provider() {
    let home = tempfile::tempdir().expect("tempdir");
    write_account(home.path(), "studio");
    assert_eq!(
        choose_exec_engine(home.path(), EngineKind::Uac, "unieai", None),
        Ok(on(EngineKind::Uac))
    );
    assert_eq!(
        choose_exec_engine(home.path(), EngineKind::Codex, "unieai", None),
        Ok(on(EngineKind::Codex))
    );
}

#[test]
fn another_provider_stays_on_codex() {
    let home = tempfile::tempdir().expect("tempdir");
    write_account(home.path(), "studio");
    for provider in ["openai", "ollama", "mock_provider"] {
        assert_eq!(
            choose_exec_engine(home.path(), EngineKind::Uac, provider, None),
            Ok(on(EngineKind::Codex)),
            "{provider}"
        );
    }
}

#[test]
fn a_rabi_account_runs_exec_on_uac_whatever_was_configured() {
    let home = tempfile::tempdir().expect("tempdir");
    write_account(home.path(), "rabi");
    for requested in [EngineKind::Uac, EngineKind::Codex] {
        let chosen = choose_exec_engine(home.path(), requested, "unieai", None).expect("an engine");
        assert_eq!(chosen.engine, EngineKind::Uac);
        let reason = chosen.codex_unavailable.expect("why codex cannot run");
        assert!(reason.contains("UnieAI Rabi"), "{reason}");
    }
}

#[test]
fn an_option_uac_lacks_moves_studio_to_codex_and_fails_for_rabi() {
    let home = tempfile::tempdir().expect("tempdir");
    write_account(home.path(), "studio");
    let chosen = choose_exec_engine(
        home.path(),
        EngineKind::Uac,
        "unieai",
        Some("--output-schema"),
    )
    .expect("an engine");
    assert_eq!(chosen.engine, EngineKind::Codex);
    assert!(
        chosen
            .note
            .as_deref()
            .is_some_and(|note| note.contains("--output-schema")),
        "{chosen:?}"
    );

    write_account(home.path(), "rabi");
    let error = choose_exec_engine(
        home.path(),
        EngineKind::Uac,
        "unieai",
        Some("--output-schema"),
    )
    .expect_err("Rabi cannot fall back to codex");
    assert!(error.contains("--output-schema"), "{error}");
    assert!(error.contains("UnieAI Rabi"), "{error}");
}

#[test]
fn unsupported_options_are_named() {
    assert_eq!(uac_unsupported_option(false, false, false, false), None);
    assert_eq!(
        uac_unsupported_option(true, true, false, false),
        Some("exec review")
    );
    assert_eq!(
        uac_unsupported_option(false, true, true, false),
        Some("--output-schema")
    );
    assert_eq!(
        uac_unsupported_option(false, false, true, false),
        Some("--add-dir")
    );
    assert_eq!(
        uac_unsupported_option(false, false, false, true),
        Some("--cyber-access-program")
    );
}
