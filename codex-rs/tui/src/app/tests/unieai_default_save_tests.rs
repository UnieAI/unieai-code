// Copyright (c) 2026 UnieAI. All rights reserved.
//! `/model` saves its choice for providers whose connection comes from the
//! UnieAI sign-in rather than from `[model_providers]`.
use super::picker_matches_saved_provider;
use crate::legacy_core::config::ConfigBuilder;
use pretty_assertions::assert_eq;
use serde_json::json;

fn server_config(value: serde_json::Value) -> codex_app_server_protocol::Config {
    serde_json::from_value(value).expect("server config")
}

#[tokio::test]
async fn model_choices_on_the_default_unieai_provider_are_saved() {
    let home = tempfile::tempdir().expect("home");
    let picker = ConfigBuilder::default()
        .codex_home(home.path().to_path_buf())
        .build()
        .await
        .expect("config");
    assert_eq!(picker.model_provider_id, "unieai");

    // No provider written anywhere: the server uses unieai as well.
    assert!(picker_matches_saved_provider(
        &picker,
        &server_config(json!({})),
        &[]
    ));
    // Another client switched the default to a different provider meanwhile.
    assert!(!picker_matches_saved_provider(
        &picker,
        &server_config(json!({"model_provider": "openai"})),
        &[]
    ));
}
