// Copyright (c) 2026 UnieAI. All rights reserved.
//! UnieAI Studio device-code login.
//!
//! Signs the user into UnieAI Studio with the OAuth device-code grant, then
//! resolves the inference gateway credentials (base URL + runtime API key)
//! from Studio's `/api/config` and persists everything to
//! `$CODEX_HOME/unieai.json`. Inference requests never touch the OAuth
//! tokens: the gateway runtime key is the bearer used by the `unieai` model
//! provider, so token refresh is only ever needed for Studio API calls.

use serde::Deserialize;
use serde::Serialize;
use std::collections::HashMap;
use std::io;
use std::path::Path;
use std::path::PathBuf;
use std::time::Duration;
use std::time::Instant;

use crate::default_client::create_client;

/// Client id registered with UnieAI Studio's device-auth endpoints. Studio
/// only recognizes this id (it predates the codex-based CLI), so it is kept
/// even though the product is no longer OpenCode-based.
pub const UNIEAI_CLIENT_ID: &str = "opencode-cli";
const DEVICE_GRANT_TYPE: &str = "urn:ietf:params:oauth:grant-type:device_code";

pub const DEFAULT_STUDIO_URL: &str = "https://studio.unieai.com";
pub const DEFAULT_GATEWAY_BASE_URL: &str = "https://api.unieai.com/v1";

const UNIEAI_CREDENTIALS_FILE: &str = "unieai.json";

/// Which UnieAI product the stored login belongs to.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum UnieAIAccountKind {
    /// UnieAI Studio: OAuth tokens plus the org's inference gateway key.
    #[default]
    Studio,
    /// UnieAI Rabi (rabi.unieai.com): one desktop API key for the product's
    /// chat-completions relay. See [`crate::unieai_rabi`].
    Rabi,
}

impl UnieAIAccountKind {
    /// Takes `&self` because that is the signature `skip_serializing_if`
    /// demands, so clippy's "pass by value" advice cannot apply here.
    #[allow(clippy::trivially_copy_pass_by_ref)]
    fn is_studio(&self) -> bool {
        *self == Self::Studio
    }

    /// Whether the account's gateway serves the Responses API the codex
    /// engine needs. Rabi's relay only serves chat completions, which the
    /// uac engine speaks.
    pub fn supports_codex_engine(self) -> bool {
        self == Self::Studio
    }

    pub fn display_name(self) -> &'static str {
        match self {
            Self::Studio => "UnieAI Studio",
            Self::Rabi => "UnieAI Rabi",
        }
    }
}

/// Persisted result of a UnieAI login (Studio or Rabi).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct UnieAICredentials {
    /// Absent in files written before Rabi login existed: those are Studio.
    #[serde(default, skip_serializing_if = "UnieAIAccountKind::is_studio")]
    pub account: UnieAIAccountKind,
    /// The product origin: Studio's URL, or Rabi's for a Rabi login.
    pub studio_url: String,
    pub access_token: String,
    pub refresh_token: String,
    /// Unix timestamp (seconds) when `access_token` expires.
    pub expires_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_org_id: Option<String>,
    pub gateway_base_url: String,
    pub gateway_api_key: String,
    /// Set when the user supplied an explicit gateway URL at login; a later
    /// model sync must not overwrite it with a Studio-derived URL.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub gateway_base_url_locked: bool,
    /// Legacy id-only list written by earlier builds; superseded by
    /// `available_models` but still read so old logins keep working.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub available_model_ids: Option<Vec<String>>,
    /// Models served by the gateway, in Studio's order — the first one is the
    /// default model.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub available_models: Option<Vec<UnieAIModel>>,
}

/// Gateway model metadata from Studio's `/api/config`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct UnieAIModel {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// Not yet populated by all Studio deployments; honored when present.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<i64>,
    /// Input modalities the gateway declares (`text`, `image`), from its
    /// `/models` listing; `None` when the gateway did not say.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_modalities: Option<Vec<String>>,
    /// `reasoning_effort` levels the gateway declares for this model, shallow
    /// first; `None` when it declares none and the client must infer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_levels: Option<Vec<String>>,
}

impl UnieAICredentials {
    /// Gateway models with metadata, falling back to the legacy id-only list.
    pub fn models(&self) -> Vec<UnieAIModel> {
        if let Some(models) = &self.available_models {
            return models.clone();
        }
        self.available_model_ids
            .as_deref()
            .unwrap_or_default()
            .iter()
            .map(|id| UnieAIModel {
                id: id.clone(),
                name: None,
                context_window: None,
                input_modalities: None,
                reasoning_levels: None,
            })
            .collect()
    }
}

pub fn unieai_credentials_path(codex_home: &Path) -> PathBuf {
    codex_home.join(UNIEAI_CREDENTIALS_FILE)
}

/// Loads stored UnieAI credentials, returning `None` when absent or invalid.
pub fn load_unieai_credentials(codex_home: &Path) -> Option<UnieAICredentials> {
    let contents = std::fs::read_to_string(unieai_credentials_path(codex_home)).ok()?;
    let mut credentials: UnieAICredentials = serde_json::from_str(&contents).ok()?;
    // A Rabi login from before the product moved hosts.
    credentials.studio_url = crate::unieai_rabi::canonical_rabi_url(&credentials.studio_url);
    credentials.gateway_base_url =
        crate::unieai_rabi::canonical_rabi_url(&credentials.gateway_base_url);
    Some(credentials)
}

/// Serialize credential replacement and logout with model-catalog updates.
pub(crate) fn lock_unieai_credentials(codex_home: &Path) -> io::Result<std::fs::File> {
    std::fs::create_dir_all(codex_home)?;
    let file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(codex_home.join("unieai.json.lock"))?;
    file.lock()?;
    Ok(file)
}

pub(crate) fn save_unieai_credentials_unlocked(
    codex_home: &Path,
    credentials: &UnieAICredentials,
) -> io::Result<()> {
    let path = unieai_credentials_path(codex_home);
    let target = codex_utils_path::resolve_symlink_write_paths(&path)?.write_path;
    let json = serde_json::to_string_pretty(credentials).map_err(io::Error::other)?;
    codex_utils_path::write_atomically(&target, &format!("{json}\n"))
}

pub fn save_unieai_credentials(
    codex_home: &Path,
    credentials: &UnieAICredentials,
) -> io::Result<()> {
    let _lock = lock_unieai_credentials(codex_home)?;
    save_unieai_credentials_unlocked(codex_home, credentials)
}

pub fn delete_unieai_credentials(codex_home: &Path) -> io::Result<bool> {
    let _lock = lock_unieai_credentials(codex_home)?;
    match std::fs::remove_file(unieai_credentials_path(codex_home)) {
        Ok(()) => Ok(true),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(err) => Err(err),
    }
}

/// Normalizes a user/env supplied URL: prepends `https://` when scheme-less
/// and strips trailing slashes. Any path (e.g. `/v1`) is preserved as given.
pub fn normalize_url(url: &str) -> String {
    let trimmed = url.trim().trim_end_matches('/');
    if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        trimmed.to_string()
    } else {
        format!("https://{trimmed}")
    }
}

fn resolve_studio_url(override_url: Option<&str>) -> String {
    let candidate = override_url
        .map(str::to_string)
        .or_else(|| {
            std::env::var("UNIEAI_STUDIO_URL")
                .ok()
                .filter(|v| !v.trim().is_empty())
        })
        .unwrap_or_else(|| DEFAULT_STUDIO_URL.to_string());
    normalize_url(&candidate)
}

/// Derives an inference gateway from the Studio host by swapping the leading
/// `studio.` label for `api.` (studio.unieai.com -> api.unieai.com, including
/// on-prem hosts like studio.demo.unieai.com). Falls back to the public cloud
/// gateway when the Studio URL cannot be parsed.
fn derive_gateway_from_studio(studio_url: &str) -> String {
    let Ok(url) = url::Url::parse(&normalize_url(studio_url)) else {
        return DEFAULT_GATEWAY_BASE_URL.to_string();
    };
    let Some(host) = url.host_str() else {
        return DEFAULT_GATEWAY_BASE_URL.to_string();
    };
    let host = match host.strip_prefix("studio.") {
        Some(rest) => format!("api.{rest}"),
        None => host.to_string(),
    };
    let port = url.port().map(|p| format!(":{p}")).unwrap_or_default();
    format!("{}://{host}{port}/v1", url.scheme())
}

/// Gateway base URL precedence, mirroring the original CLI so on-prem
/// deployments never silently fall back to the public cloud gateway:
/// `UNIEAI_GATEWAY_URL` env, then the URL the user typed at login, then a
/// publicly reachable base URL from Studio `/api/config`, then one derived
/// from the Studio host.
fn resolve_gateway_base_url(
    studio_url: &str,
    user_gateway_url: Option<&str>,
    config_base_url: Option<&str>,
) -> String {
    if let Ok(env) = std::env::var("UNIEAI_GATEWAY_URL")
        && !env.trim().is_empty()
    {
        return normalize_url(&env);
    }

    if let Some(user) = user_gateway_url
        && !user.trim().is_empty()
    {
        return normalize_url(user);
    }

    if let Some(config) = config_base_url
        && is_publicly_reachable(config)
    {
        return normalize_url(config);
    }

    derive_gateway_from_studio(studio_url)
}

/// Studio configs may carry cluster-internal base URLs (runtime:, localhost,
/// 127.*) that are not reachable from the user's machine.
fn is_publicly_reachable(base_url: &str) -> bool {
    let lower = base_url.trim().to_ascii_lowercase();
    (lower.starts_with("http://") || lower.starts_with("https://"))
        && !["http://runtime:", "https://runtime:"]
            .iter()
            .any(|p| lower.starts_with(p))
        && !lower.starts_with("http://localhost")
        && !lower.starts_with("https://localhost")
        && !lower.starts_with("http://127.")
        && !lower.starts_with("https://127.")
}

#[derive(Debug, Deserialize)]
struct DeviceAuthResponse {
    device_code: String,
    user_code: String,
    verification_uri_complete: String,
    expires_in: u64,
    #[serde(default)]
    interval: Option<u64>,
}

#[derive(Debug, Deserialize)]
struct TokenResponse {
    access_token: String,
    refresh_token: String,
    expires_in: i64,
}

#[derive(Debug, Deserialize)]
struct TokenErrorResponse {
    #[serde(default)]
    error: Option<String>,
    #[serde(default)]
    error_description: Option<String>,
}

#[derive(Debug, Deserialize)]
struct StudioUser {
    email: String,
}

#[derive(Debug, Deserialize)]
struct StudioOrg {
    id: String,
}

#[derive(Debug, Default, Deserialize)]
struct StudioRemoteConfig {
    #[serde(default)]
    provider: HashMap<String, serde_json::Value>,
}

/// Newer Studio builds nest the gateway credentials under `options`; older
/// ones put them at the top level. Both shapes are accepted, matching the
/// original TS client.
#[derive(Debug, Default, Deserialize)]
struct StudioProviderOptions {
    #[serde(rename = "baseURL")]
    base_url: Option<String>,
    #[serde(rename = "apiKey")]
    api_key: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
struct StudioProviderConfig {
    #[serde(default)]
    options: Option<StudioProviderOptions>,
    #[serde(rename = "baseURL")]
    base_url: Option<String>,
    #[serde(rename = "apiKey")]
    api_key: Option<String>,
    /// serde_json::Map so Studio's model order survives (preserve_order).
    #[serde(default)]
    models: serde_json::Map<String, serde_json::Value>,
}

impl StudioProviderConfig {
    fn api_key(&self) -> Option<&str> {
        self.options
            .as_ref()
            .and_then(|options| options.api_key.as_deref())
            .or(self.api_key.as_deref())
    }

    fn base_url(&self) -> Option<&str> {
        self.options
            .as_ref()
            .and_then(|options| options.base_url.as_deref())
            .or(self.base_url.as_deref())
    }
}

/// Progress callback so the CLI (and later the TUI) can render the user code
/// prompt without this module owning the presentation.
pub struct UnieAIDevicePrompt {
    pub user_code: String,
    pub verification_uri: String,
    pub studio_url: String,
}

pub struct UnieAILoginOptions {
    pub studio_url: Option<String>,
    /// Explicit inference gateway URL typed by the user (on-prem installs).
    pub gateway_url: Option<String>,
    pub on_prompt: Box<dyn Fn(&UnieAIDevicePrompt) + Send + Sync>,
}

/// Runs the full UnieAI Studio device login and persists the credentials.
pub async fn run_unieai_device_login(
    codex_home: &Path,
    options: UnieAILoginOptions,
) -> io::Result<UnieAICredentials> {
    let studio_url = resolve_studio_url(options.studio_url.as_deref());
    let client = create_client();

    // 1. Request a device code.
    let device: DeviceAuthResponse = post_json(
        &client,
        &format!("{studio_url}/auth/device/code"),
        &serde_json::json!({ "client_id": UNIEAI_CLIENT_ID }),
        None,
        "device code request",
    )
    .await?;

    let verification_uri = if device.verification_uri_complete.starts_with("http") {
        device.verification_uri_complete.clone()
    } else {
        format!(
            "{studio_url}/{}",
            device.verification_uri_complete.trim_start_matches('/')
        )
    };
    (options.on_prompt)(&UnieAIDevicePrompt {
        user_code: device.user_code.clone(),
        verification_uri,
        studio_url: studio_url.clone(),
    });

    // 2. Poll for tokens.
    let tokens = poll_for_tokens(&client, &studio_url, &device).await?;

    // 3. Resolve gateway credentials from Studio config (best-effort org).
    let email = get_json::<StudioUser>(
        &client,
        &format!("{studio_url}/api/user"),
        &tokens.access_token,
        None,
    )
    .await
    .ok()
    .map(|user| user.email);

    let active_org_id = get_json::<Vec<StudioOrg>>(
        &client,
        &format!("{studio_url}/api/orgs"),
        &tokens.access_token,
        None,
    )
    .await
    .ok()
    .and_then(|orgs| orgs.into_iter().next())
    .map(|org| org.id);

    let provider_config = fetch_unieai_provider_config(
        &client,
        &studio_url,
        &tokens.access_token,
        active_org_id.as_deref(),
    )
    .await;

    let gateway_api_key = provider_config
        .as_ref()
        .and_then(|config| config.api_key().map(str::to_string))
        .ok_or_else(|| {
            io::Error::other(
                "UnieAI Studio did not return a gateway API key; check that your account has \
inference access (Studio → Keys), then retry `unieai login`",
            )
        })?;

    let gateway_base_url = resolve_gateway_base_url(
        &studio_url,
        options.gateway_url.as_deref(),
        provider_config
            .as_ref()
            .and_then(|config| config.base_url()),
    );

    let mut available_models = provider_config
        .as_ref()
        .and_then(models_from_provider_config);
    if let Some(models) = available_models.as_mut()
        && let Ok(sizes) = fetch_studio_model_sizes(
            &client,
            &studio_url,
            &tokens.access_token,
            active_org_id.as_deref(),
        )
        .await
    {
        apply_studio_model_sizes(models, &sizes);
    }
    let mut credentials = UnieAICredentials {
        account: UnieAIAccountKind::Studio,
        studio_url,
        access_token: tokens.access_token,
        refresh_token: tokens.refresh_token,
        expires_at: chrono::Utc::now().timestamp() + tokens.expires_in,
        email,
        active_org_id,
        gateway_base_url,
        gateway_api_key,
        gateway_base_url_locked: options.gateway_url.is_some(),
        available_model_ids: None,
        available_models,
    };
    // Studio's provider config says neither what a model accepts nor which
    // entries are custom models; the gateway's listing says both. The same
    // pass runs on every account sync, so this only decides what the menu
    // shows between login and the next startup. Best-effort by design: an
    // unreachable gateway leaves Studio's list exactly as it came.
    match fetch_gateway_model_capabilities(&client, &credentials).await {
        Ok(capabilities) => {
            if let Some(models) = credentials.available_models.as_mut() {
                apply_gateway_capabilities(models, &capabilities);
            }
        }
        Err(err) => tracing::debug!(%err, "gateway model capabilities unavailable"),
    }
    save_unieai_credentials(codex_home, &credentials)?;
    Ok(credentials)
}

async fn poll_for_tokens(
    client: &codex_http_client::HttpClient,
    studio_url: &str,
    device: &DeviceAuthResponse,
) -> io::Result<TokenResponse> {
    let url = format!("{studio_url}/auth/device/token");
    let max_wait = Duration::from_secs(device.expires_in.max(60));
    let start = Instant::now();
    let mut interval = Duration::from_secs(device.interval.unwrap_or(5).max(1));

    loop {
        let resp = client
            .post(&url)
            .header("Content-Type", "application/json")
            .header("Accept", "application/json")
            .body(
                serde_json::json!({
                    "grant_type": DEVICE_GRANT_TYPE,
                    "device_code": device.device_code,
                    "client_id": UNIEAI_CLIENT_ID,
                })
                .to_string(),
            )
            .send()
            .await
            .map_err(io::Error::other)?;

        if resp.status().is_success() {
            return resp.json().await.map_err(io::Error::other);
        }

        let error: TokenErrorResponse = resp.json().await.unwrap_or(TokenErrorResponse {
            error: None,
            error_description: None,
        });
        match error.error.as_deref() {
            Some("authorization_pending") => {}
            Some("slow_down") => interval += Duration::from_secs(5),
            Some("expired_token") => {
                return Err(io::Error::other("device code expired; run login again"));
            }
            Some("access_denied") => {
                return Err(io::Error::other("login was denied in UnieAI Studio"));
            }
            other => {
                let detail = error
                    .error_description
                    .or_else(|| other.map(str::to_string))
                    .unwrap_or_else(|| "unknown error".to_string());
                return Err(io::Error::other(format!(
                    "device token request failed: {detail}"
                )));
            }
        }

        if start.elapsed() >= max_wait {
            return Err(io::Error::other("device login timed out; run login again"));
        }
        tokio::time::sleep(interval.min(max_wait - start.elapsed())).await;
    }
}

/// Studio's models as stored credentials record them, in Studio's order.
fn models_from_provider_config(config: &StudioProviderConfig) -> Option<Vec<UnieAIModel>> {
    (!config.models.is_empty()).then(|| {
        config
            .models
            .iter()
            .map(|(id, info)| UnieAIModel {
                id: id.clone(),
                name: info
                    .get("name")
                    .and_then(|name| name.as_str())
                    .filter(|name| !name.is_empty())
                    .map(str::to_string),
                context_window: info
                    .get("contextWindow")
                    .and_then(serde_json::Value::as_i64),
                input_modalities: None,
                reasoning_levels: None,
            })
            .collect()
    })
}

/// Seconds of validity below which the access token is refreshed first.
const ACCESS_TOKEN_REFRESH_MARGIN_SECS: i64 = 60;

/// Refresh the Studio access token when it is about to expire (or always,
/// with `force`, after Studio rejected it) and persist the rotated tokens.
pub(crate) async fn ensure_fresh_studio_token(
    client: &codex_http_client::HttpClient,
    codex_home: &Path,
    credentials: &mut UnieAICredentials,
    force: bool,
) -> io::Result<()> {
    let now = chrono::Utc::now().timestamp();
    if !force && credentials.expires_at - now > ACCESS_TOKEN_REFRESH_MARGIN_SECS {
        return Ok(());
    }
    let tokens = refresh_access_token(client, credentials).await?;
    credentials.access_token = tokens.access_token;
    credentials.refresh_token = tokens.refresh_token;
    credentials.expires_at = now + tokens.expires_in;
    // Persist the rotated refresh token before anything else can fail: the
    // old one is no longer valid.
    save_unieai_credentials(codex_home, credentials)
}

/// Exchange the stored refresh token for new tokens (Studio rotates both).
async fn refresh_access_token(
    client: &codex_http_client::HttpClient,
    credentials: &UnieAICredentials,
) -> io::Result<TokenResponse> {
    post_json(
        client,
        &format!("{}/auth/device/token", credentials.studio_url),
        &serde_json::json!({
            "grant_type": "refresh_token",
            "refresh_token": credentials.refresh_token,
            "client_id": UNIEAI_CLIENT_ID,
        }),
        None,
        "token refresh",
    )
    .await
}

#[derive(Debug, Default, Deserialize)]
struct GatewayModelModalities {
    #[serde(default)]
    input: Vec<String>,
}

/// One entry of the gateway's `/models` listing (only what the CLI uses).
#[derive(Debug, Deserialize)]
struct GatewayModelEntry {
    id: String,
    #[serde(default)]
    context_window: Option<i64>,
    #[serde(default)]
    modalities: Option<GatewayModelModalities>,
    /// `reasoning_effort` levels the gateway advertises for this model. No
    /// deployment publishes them yet, so this accepts the spellings a future
    /// one is likely to use rather than betting on one.
    #[serde(
        default,
        alias = "reasoning_efforts",
        alias = "supported_reasoning_levels"
    )]
    reasoning_levels: Option<Vec<String>>,
    /// The gateway's own taxonomy: `custom_model` for a Studio custom model,
    /// `base_model` for a plain one. Studio's `/api/config` drops this, so the
    /// gateway listing is the only place the CLI can learn it.
    #[serde(default)]
    model_type: String,
}

/// What [`GatewayModelEntry::model_type`] calls a Studio custom model. Such a
/// model is an agent in its own right — its own harness, its own tools — so
/// driving one from inside this agent stacks two agents on one turn. They are
/// left out of the model menu.
const CUSTOM_MODEL: &str = "custom_model";

#[derive(Debug, Deserialize)]
struct GatewayModelList {
    #[serde(default)]
    data: Vec<GatewayModelEntry>,
}

async fn fetch_gateway_model_capabilities(
    client: &codex_http_client::HttpClient,
    credentials: &UnieAICredentials,
) -> io::Result<Vec<GatewayModelEntry>> {
    let url = format!(
        "{}/models",
        credentials.gateway_base_url.trim_end_matches('/')
    );
    get_json::<GatewayModelList>(client, &url, &credentials.gateway_api_key, None)
        .await
        .map(|list| list.data)
}

/// One entry of Studio's `/api/models` (only what the CLI uses). The model
/// registry is where a deployment records the context window; `/api/config`
/// and the gateway's `/models` may both leave it out.
#[derive(Debug, Deserialize)]
struct StudioModelEntry {
    #[serde(default)]
    slug: Option<String>,
    #[serde(default, rename = "providerModelId")]
    provider_model_id: Option<String>,
    /// 0 when the deployment has not recorded one.
    #[serde(default, rename = "contextSize")]
    context_size: Option<i64>,
}

#[derive(Debug, Deserialize)]
struct StudioModelList {
    #[serde(default)]
    data: Vec<StudioModelEntry>,
}

/// Context windows from Studio's model registry, by model id.
async fn fetch_studio_model_sizes(
    client: &codex_http_client::HttpClient,
    studio_url: &str,
    access_token: &str,
    org_id: Option<&str>,
) -> io::Result<HashMap<String, i64>> {
    let list: StudioModelList = get_json(
        client,
        &format!("{studio_url}/api/models"),
        access_token,
        org_id,
    )
    .await?;
    Ok(studio_model_sizes(&list.data))
}

fn studio_model_sizes(entries: &[StudioModelEntry]) -> HashMap<String, i64> {
    let mut sizes = HashMap::new();
    for entry in entries {
        let Some(size) = entry.context_size.filter(|size| *size > 0) else {
            continue;
        };
        for id in [entry.slug.as_deref(), entry.provider_model_id.as_deref()]
            .into_iter()
            .flatten()
            .filter(|id| !id.is_empty())
        {
            sizes.insert(id.to_string(), size);
        }
    }
    sizes
}

/// Fill in context windows Studio's provider config left out.
fn apply_studio_model_sizes(models: &mut [UnieAIModel], sizes: &HashMap<String, i64>) {
    for model in models.iter_mut() {
        if model.context_window.is_none() {
            model.context_window = sizes.get(&model.id).copied();
        }
    }
}

/// Fill in what Studio leaves out: context window and input modalities.
fn apply_gateway_capabilities(models: &mut Vec<UnieAIModel>, capabilities: &[GatewayModelEntry]) {
    // Only what the gateway names as a custom model goes; a model it does not
    // list at all stays, so a partial listing never empties the menu.
    models.retain(|model| {
        !capabilities
            .iter()
            .any(|entry| entry.id == model.id && entry.model_type == CUSTOM_MODEL)
    });
    for model in models.iter_mut() {
        let Some(entry) = capabilities.iter().find(|entry| entry.id == model.id) else {
            continue;
        };
        if model.context_window.is_none() {
            model.context_window = entry.context_window.filter(|window| *window > 0);
        }
        if let Some(modalities) = &entry.modalities
            && !modalities.input.is_empty()
        {
            model.input_modalities = Some(modalities.input.clone());
        }
        if let Some(levels) = &entry.reasoning_levels
            && !levels.is_empty()
        {
            model.reasoning_levels = Some(levels.clone());
        }
    }
}

/// Bring `unieai.json` in line with the Studio account: refresh the access
/// token when it is about to expire, then re-read the org's `unieai` provider
/// config so the model list and gateway key match what Studio serves now.
///
/// Login only captured these once, so a model removed from (or added to) the
/// account in Studio stayed wrong until the next `unieai login`. Returns the
/// updated credentials, or `None` when the user is not signed in.
pub async fn sync_unieai_account(codex_home: &Path) -> io::Result<Option<UnieAICredentials>> {
    let Some(mut credentials) = load_unieai_credentials(codex_home) else {
        return Ok(None);
    };
    if credentials.account == UnieAIAccountKind::Rabi {
        return crate::unieai_rabi::sync_rabi_account(codex_home, credentials)
            .await
            .map(Some);
    }
    let client = create_client();
    ensure_fresh_studio_token(&client, codex_home, &mut credentials, /*force*/ false).await?;

    let config = get_json::<serde_json::Value>(
        &client,
        &format!("{}/api/config", credentials.studio_url),
        &credentials.access_token,
        credentials.active_org_id.as_deref(),
    )
    .await?;
    let provider = config
        .get("config")
        .and_then(|config| config.get("provider"))
        .and_then(|providers| providers.get("unieai"))
        .cloned()
        .map(serde_json::from_value::<StudioProviderConfig>)
        .transpose()
        .map_err(io::Error::other)?;
    let Some(provider) = provider else {
        return Err(io::Error::other(
            "UnieAI Studio returned no `unieai` provider config for this account",
        ));
    };

    if let Some(api_key) = provider.api_key() {
        credentials.gateway_api_key = api_key.to_string();
    }
    if !credentials.gateway_base_url_locked {
        credentials.gateway_base_url = resolve_gateway_base_url(
            &credentials.studio_url,
            /*user_gateway_url*/ None,
            provider.base_url(),
        );
    }
    // An account with no models is a real state; record it rather than keep
    // serving a stale list.
    let mut models = models_from_provider_config(&provider).unwrap_or_default();
    // The provider config rarely carries a context window; Studio's model
    // registry does. Best-effort: an unreachable registry keeps what we have.
    match fetch_studio_model_sizes(
        &client,
        &credentials.studio_url,
        &credentials.access_token,
        credentials.active_org_id.as_deref(),
    )
    .await
    {
        Ok(sizes) => apply_studio_model_sizes(&mut models, &sizes),
        Err(err) => tracing::debug!(%err, "Studio model registry unavailable"),
    }
    // Studio lists which models the account has; the gateway knows what each
    // one accepts. Best-effort: a gateway without the listing keeps Studio's.
    match fetch_gateway_model_capabilities(&client, &credentials).await {
        Ok(capabilities) => apply_gateway_capabilities(&mut models, &capabilities),
        Err(err) => tracing::debug!(%err, "gateway model capabilities unavailable"),
    }
    credentials.available_models = Some(models);
    credentials.available_model_ids = None;
    save_unieai_credentials(codex_home, &credentials)?;
    Ok(Some(credentials))
}

async fn fetch_unieai_provider_config(
    client: &codex_http_client::HttpClient,
    studio_url: &str,
    access_token: &str,
    org_id: Option<&str>,
) -> Option<StudioProviderConfig> {
    #[derive(Deserialize)]
    struct ConfigEnvelope {
        #[serde(default)]
        config: Option<StudioRemoteConfig>,
    }

    let envelope: ConfigEnvelope = get_json(
        client,
        &format!("{studio_url}/api/config"),
        access_token,
        org_id,
    )
    .await
    .ok()?;
    let unieai = envelope.config?.provider.remove("unieai")?;
    serde_json::from_value(unieai).ok()
}

/// Revokes the refresh token with Studio (best-effort) and removes the stored
/// credentials. Returns `false` when there was nothing to log out of.
pub async fn logout_unieai(codex_home: &Path) -> io::Result<bool> {
    let Some(credentials) = load_unieai_credentials(codex_home) else {
        return Ok(false);
    };
    // A Rabi desktop key is revoked from the product's account page; there
    // is no client-side revocation endpoint.
    if credentials.account == UnieAIAccountKind::Rabi {
        return delete_unieai_credentials(codex_home);
    }

    let client = create_client();
    let revoke = client
        .post(format!("{}/auth/device/revoke", credentials.studio_url))
        .header("Content-Type", "application/json")
        .header("Accept", "application/json")
        .body(
            serde_json::json!({
                "refresh_token": credentials.refresh_token,
                "client_id": UNIEAI_CLIENT_ID,
            })
            .to_string(),
        )
        .send()
        .await;
    if let Err(err) = revoke {
        tracing::warn!("failed to revoke UnieAI refresh token: {err}");
    }

    // vCluster tokens (`unieai kube`) were issued to this sign-in; drop them too.
    if let Err(err) = crate::unieai_kube::clear_kube_token_cache(codex_home) {
        tracing::warn!("failed to clear cached vCluster tokens: {err}");
    }
    delete_unieai_credentials(codex_home)
}

pub(crate) async fn post_json<T: serde::de::DeserializeOwned>(
    client: &codex_http_client::HttpClient,
    url: &str,
    body: &serde_json::Value,
    bearer: Option<&str>,
    label: &str,
) -> io::Result<T> {
    let mut request = client
        .post(url)
        .header("Content-Type", "application/json")
        .header("Accept", "application/json")
        .body(body.to_string());
    if let Some(token) = bearer {
        request = request.header("Authorization", format!("Bearer {token}"));
    }
    let resp = request.send().await.map_err(io::Error::other)?;
    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(io::Error::other(format!(
            "{label} failed: HTTP {status}{}",
            if body.is_empty() {
                String::new()
            } else {
                format!(" — {}", &body[..body.len().min(300)])
            }
        )));
    }
    resp.json().await.map_err(io::Error::other)
}

pub(crate) async fn get_json<T: serde::de::DeserializeOwned>(
    client: &codex_http_client::HttpClient,
    url: &str,
    bearer: &str,
    org_id: Option<&str>,
) -> io::Result<T> {
    let mut request = client
        .get(url)
        .header("Accept", "application/json")
        .header("Authorization", format!("Bearer {bearer}"));
    if let Some(org) = org_id {
        request = request.header("x-org-id", org);
    }
    let resp = request.send().await.map_err(io::Error::other)?;
    if !resp.status().is_success() {
        return Err(io::Error::other(format!(
            "GET {url} failed: HTTP {}",
            resp.status()
        )));
    }
    resp.json().await.map_err(io::Error::other)
}

#[cfg(test)]
mod tests {
    use super::*;
    use pretty_assertions::assert_eq;

    #[test]
    fn gateway_capabilities_fill_gaps_without_overriding_studio() {
        let mut models = vec![
            UnieAIModel {
                id: "text-model".to_string(),
                name: None,
                context_window: None,
                input_modalities: None,
                reasoning_levels: None,
            },
            UnieAIModel {
                id: "vision-model".to_string(),
                name: None,
                context_window: Some(32_000),
                input_modalities: None,
                reasoning_levels: None,
            },
            UnieAIModel {
                id: "unlisted".to_string(),
                name: None,
                context_window: None,
                input_modalities: None,
                reasoning_levels: None,
            },
            UnieAIModel {
                id: "my-agent".to_string(),
                name: None,
                context_window: None,
                input_modalities: None,
                reasoning_levels: None,
            },
        ];
        let listing: GatewayModelList = serde_json::from_value(serde_json::json!({
            "data": [
                {"id": "text-model", "context_window": 128000, "model_type": "base_model",
                 "modalities": {"input": ["text"], "output": ["text"]}},
                {"id": "vision-model", "context_window": 64000,
                 "modalities": {"input": ["text", "image"]}},
                {"id": "other", "context_window": null},
                {"id": "my-agent", "model_type": "custom_model"}
            ]
        }))
        .expect("listing");

        apply_gateway_capabilities(&mut models, &listing.data);

        assert_eq!(
            models
                .iter()
                .map(|model| model.id.as_str())
                .collect::<Vec<_>>(),
            vec!["text-model", "vision-model", "unlisted"],
            "the custom model is dropped; one the gateway does not list stays",
        );
        assert_eq!(models[0].context_window, Some(128_000));
        assert_eq!(models[0].input_modalities, Some(vec!["text".to_string()]));
        assert_eq!(
            models[1].context_window,
            Some(32_000),
            "Studio's value wins"
        );
        assert_eq!(
            models[1].input_modalities,
            Some(vec!["text".to_string(), "image".to_string()])
        );
        assert_eq!(models[2].input_modalities, None);
    }

    #[test]
    fn studio_model_registry_fills_missing_context_windows() {
        let list: StudioModelList = serde_json::from_value(serde_json::json!({
            "data": [
                {"slug": "flash", "providerModelId": "vendor/flash", "contextSize": 131072},
                {"slug": "unsized", "contextSize": 0},
                {"slug": "no-field"}
            ]
        }))
        .expect("parse");
        let sizes = studio_model_sizes(&list.data);
        assert_eq!(sizes.get("flash"), Some(&131_072));
        assert_eq!(sizes.get("vendor/flash"), Some(&131_072));
        assert_eq!(sizes.get("unsized"), None);

        let mut models = vec![
            UnieAIModel {
                id: "flash".to_string(),
                name: None,
                context_window: None,
                input_modalities: None,
                reasoning_levels: None,
            },
            UnieAIModel {
                id: "sized".to_string(),
                name: None,
                context_window: Some(8_000),
                input_modalities: None,
                reasoning_levels: None,
            },
            UnieAIModel {
                id: "unsized".to_string(),
                name: None,
                context_window: None,
                input_modalities: None,
                reasoning_levels: None,
            },
        ];
        apply_studio_model_sizes(&mut models, &sizes);
        assert_eq!(models[0].context_window, Some(131_072));
        assert_eq!(
            models[1].context_window,
            Some(8_000),
            "the provider config wins"
        );
        assert_eq!(models[2].context_window, None);
    }

    #[test]
    fn normalizes_scheme_less_urls() {
        assert_eq!(
            normalize_url("studio.demo.unieai.com/"),
            "https://studio.demo.unieai.com"
        );
        assert_eq!(normalize_url("https://a.b/v1//"), "https://a.b/v1");
    }

    #[test]
    fn derives_gateway_from_studio_host() {
        assert_eq!(
            derive_gateway_from_studio("https://studio.unieai.com"),
            "https://api.unieai.com/v1"
        );
        assert_eq!(
            derive_gateway_from_studio("https://studio.demo.unieai.com"),
            "https://api.demo.unieai.com/v1"
        );
        assert_eq!(
            derive_gateway_from_studio("https://gateway.corp.example:8443"),
            "https://gateway.corp.example:8443/v1"
        );
    }

    #[test]
    fn rejects_internal_config_base_urls() {
        assert!(!is_publicly_reachable("http://runtime:8080/v1"));
        assert!(!is_publicly_reachable("http://localhost:4000/v1"));
        assert!(!is_publicly_reachable("http://127.0.0.1/v1"));
        assert!(is_publicly_reachable("https://api.demo.unieai.com/v1"));
    }

    #[test]
    fn gateway_precedence_prefers_user_url_over_config() {
        let resolved = resolve_gateway_base_url(
            "https://studio.demo.unieai.com",
            Some("gw.demo.unieai.com/v1"),
            Some("https://api.demo.unieai.com/v1"),
        );
        assert_eq!(resolved, "https://gw.demo.unieai.com/v1");
    }

    #[test]
    fn credentials_round_trip() {
        let dir = tempfile::tempdir().expect("tempdir");
        let credentials = UnieAICredentials {
            account: UnieAIAccountKind::Studio,
            studio_url: "https://studio.unieai.com".to_string(),
            access_token: "at".to_string(),
            refresh_token: "rt".to_string(),
            expires_at: 123,
            email: Some("user@example.com".to_string()),
            active_org_id: None,
            gateway_base_url: "https://api.unieai.com/v1".to_string(),
            gateway_api_key: "sk-unieai".to_string(),
            gateway_base_url_locked: false,
            available_model_ids: None,
            available_models: Some(vec![UnieAIModel {
                id: "m1".to_string(),
                name: Some("Model One".to_string()),
                context_window: Some(131_072),
                input_modalities: None,
                reasoning_levels: None,
            }]),
        };
        save_unieai_credentials(dir.path(), &credentials).expect("save");
        assert_eq!(load_unieai_credentials(dir.path()), Some(credentials));
    }

    #[test]
    fn legacy_id_only_credentials_still_yield_models() {
        let json = serde_json::json!({
            "studio_url": "https://studio.unieai.com",
            "access_token": "at",
            "refresh_token": "rt",
            "expires_at": 123,
            "gateway_base_url": "https://api.unieai.com/v1",
            "gateway_api_key": "sk-unieai",
            "available_model_ids": ["m1", "m2"],
        });
        let credentials: UnieAICredentials =
            serde_json::from_value(json).expect("parse legacy credentials");
        let models = credentials.models();
        assert_eq!(
            models.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
            vec!["m1", "m2"]
        );
        assert_eq!(models[0].context_window, None);
        assert_eq!(credentials.account, UnieAIAccountKind::Studio);
        assert!(credentials.account.supports_codex_engine());
    }

    #[test]
    fn studio_account_kind_is_not_written() {
        let json = serde_json::to_value(UnieAICredentials {
            account: UnieAIAccountKind::Studio,
            studio_url: String::new(),
            access_token: String::new(),
            refresh_token: String::new(),
            expires_at: 0,
            email: None,
            active_org_id: None,
            gateway_base_url: String::new(),
            gateway_api_key: String::new(),
            gateway_base_url_locked: false,
            available_model_ids: None,
            available_models: None,
        })
        .expect("serialize");
        assert_eq!(json.get("account"), None);
    }
}
