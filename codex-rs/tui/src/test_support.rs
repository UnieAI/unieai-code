//! Test-only helpers shared across the TUI crate.

use std::sync::LazyLock;

use codex_models_manager::bundled_models_response;
use codex_protocol::openai_models::ModelPreset;
pub(crate) use codex_utils_absolute_path::test_support::PathBufExt;
pub(crate) use codex_utils_absolute_path::test_support::test_path_buf;
use serde::Serialize;
use serde::de::DeserializeOwned;

pub(crate) static TEST_MODEL_PRESETS: LazyLock<Vec<ModelPreset>> = LazyLock::new(|| {
    let mut response = bundled_models_response()
        .unwrap_or_else(|err| panic!("bundled models.json should parse: {err}"));
    response.models.sort_by_key(|model| model.priority);
    let mut presets: Vec<ModelPreset> = response.models.into_iter().map(Into::into).collect();
    ModelPreset::mark_default_by_picker_visibility(&mut presets);
    presets
});

/// Read client preferences from the fixture's layers, ignoring its resolved session fields.
pub(crate) fn client_settings(
    fixture: &crate::legacy_core::config::Config,
) -> crate::local_settings::LocalSettings {
    crate::local_settings::LocalSettings::from_layers(
        &fixture.codex_home,
        &fixture.config_layer_stack,
    )
    .expect("valid client settings in test fixture")
}

pub(crate) fn test_path_display(path: &str) -> String {
    test_path_buf(path).display().to_string()
}

pub(crate) fn session_source_cli<T>() -> T
where
    T: DeserializeOwned,
{
    from_app_server_wire(codex_app_server_protocol::SessionSource::Cli)
}

pub(crate) fn skill_scope_user<T>() -> T
where
    T: DeserializeOwned,
{
    from_app_server_wire(codex_app_server_protocol::SkillScope::User)
}

pub(crate) fn skill_scope_repo<T>() -> T
where
    T: DeserializeOwned,
{
    from_app_server_wire(codex_app_server_protocol::SkillScope::Repo)
}

fn from_app_server_wire<T>(value: impl Serialize) -> T
where
    T: DeserializeOwned,
{
    serde_json::to_value(value)
        .and_then(serde_json::from_value)
        .unwrap_or_else(|err| {
            panic!("app-server wire value should map to legacy helper type: {err}")
        })
}

pub(crate) use crate::boxed_future;

/// Pins a test `CODEX_HOME` to the openai provider, unless its config.toml
/// already names a provider.
///
/// The fork's default provider is `unieai`, whose model catalog only a Studio
/// sign-in provides, so a fresh home has no model and session start refuses
/// to run. Suites that exercise upstream behavior use the bundled catalog.
pub(crate) fn pin_openai_provider(codex_home: &std::path::Path) {
    let path = codex_home.join("config.toml");
    let existing = std::fs::read_to_string(&path).unwrap_or_default();
    if existing
        .lines()
        .any(|line| line.trim_start().starts_with("model_provider"))
    {
        return;
    }
    // Top-level keys must precede any table header, so prepend.
    std::fs::write(path, format!("model_provider = \"openai\"\n{existing}"))
        .expect("write test config.toml");
}
