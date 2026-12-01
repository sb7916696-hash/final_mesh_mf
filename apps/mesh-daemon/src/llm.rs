//! Local and LAN LLM discovery, configuration and chat.
//!
//! The app never assumes a model exists. It probes the configured
//! OpenAI-compatible endpoint (llama.cpp, Ollama's OpenAI shim, LM Studio,
//! vLLM), reports exactly what answered, and can adopt a descriptor announced
//! by another device on the network.
//!
//! Configuration lives next to the database in the app data directory and is
//! overridable with `MESH_LLM_ENDPOINT`, `MESH_LLM_API_KEY` and
//! `MESH_LLM_MODEL`.

use std::path::PathBuf;
use std::sync::OnceLock;
use std::time::Duration;

use anyhow::{anyhow, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

const DEFAULT_ENDPOINT: &str = "http://127.0.0.1:11434";
const DEFAULT_MODEL: &str = "qwen3-4b";
const DEFAULT_CONTEXT: u32 = 16_384;

fn default_endpoint() -> String {
    DEFAULT_ENDPOINT.to_string()
}

fn default_model() -> String {
    DEFAULT_MODEL.to_string()
}

fn default_context() -> u32 {
    DEFAULT_CONTEXT
}

/// Persisted local-LLM settings.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LlmConfig {
    /// Base URL without the trailing `/v1`, e.g. `http://127.0.0.1:11434`.
    #[serde(default = "default_endpoint")]
    pub endpoint: String,
    #[serde(default)]
    pub api_key: Option<String>,
    #[serde(default = "default_model")]
    pub model: String,
    #[serde(default = "default_context")]
    pub context_window: u32,
}

impl Default for LlmConfig {
    fn default() -> Self {
        Self {
            endpoint: default_endpoint(),
            api_key: None,
            model: default_model(),
            context_window: default_context(),
        }
    }
}

impl LlmConfig {
    fn normalized(&mut self) {
        self.endpoint = normalize_base(&self.endpoint);
        self.model = self.model.trim().to_string();
        if self.model.is_empty() {
            self.model = default_model();
        }
        if self.context_window == 0 {
            self.context_window = default_context();
        }
        if let Some(key) = &self.api_key {
            if key.trim().is_empty() {
                self.api_key = None;
            }
        }
    }

    pub fn base_v1(&self) -> String {
        format!("{}/v1", self.endpoint)
    }
}

fn normalize_base(raw: &str) -> String {
    let trimmed = raw.trim().trim_end_matches('/');
    let without_v1 = trimmed.strip_suffix("/v1").unwrap_or(trimmed);
    without_v1.trim_end_matches('/').to_string()
}

/// App data directory shared with the desktop shell.
pub fn config_dir() -> PathBuf {
    if let Ok(dir) = std::env::var("MESH_CONFIG_DIR") {
        return PathBuf::from(dir);
    }
    if let Ok(appdata) = std::env::var("APPDATA") {
        return PathBuf::from(appdata).join("com.meshcompute.app");
    }
    PathBuf::from(".mesh-compute")
}

pub fn config_path() -> PathBuf {
    config_dir().join("llm.json")
}

/// Load settings from disk, then apply environment overrides.
pub fn load() -> LlmConfig {
    let mut cfg = std::fs::read_to_string(config_path())
        .ok()
        .and_then(|raw| serde_json::from_str::<LlmConfig>(&raw).ok())
        .unwrap_or_default();

    if let Ok(v) = std::env::var("MESH_LLM_ENDPOINT") {
        if !v.trim().is_empty() {
            cfg.endpoint = v;
        }
    }
    if let Ok(v) = std::env::var("MESH_LLM_API_KEY") {
        if !v.trim().is_empty() {
            cfg.api_key = Some(v);
        }
    }
    if let Ok(v) = std::env::var("MESH_LLM_MODEL") {
        if !v.trim().is_empty() {
            cfg.model = v;
        }
    }
    cfg.normalized();
    cfg
}

/// Persist settings atomically. The API key is stored here because the daemon
/// needs it for every request; the harness keeps its own copy in the OS keyring.
pub fn save(cfg: &LlmConfig) -> Result<()> {
    let mut cfg = cfg.clone();
    cfg.normalized();
    let dir = config_dir();
    std::fs::create_dir_all(&dir)
        .with_context(|| format!("creating {}", dir.display()))?;
    let path = config_path();
    let tmp = path.with_extension("json.tmp");
    let body = serde_json::to_string_pretty(&cfg)?;
    std::fs::write(&tmp, body).with_context(|| format!("writing {}", tmp.display()))?;
    std::fs::rename(&tmp, &path).with_context(|| format!("replacing {}", path.display()))?;
    Ok(())
}

fn client() -> reqwest::Client {
    reqwest::Client::builder()
        .timeout(Duration::from_millis(1000))
        .connect_timeout(Duration::from_millis(600))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new())
}

/// One model reported by an OpenAI-compatible `/v1/models` response.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ModelEntry {
    pub id: String,
    pub name: String,
    pub service: String,
    pub endpoint: String,
    pub quantization: Option<String>,
    pub context_limit: Option<u64>,
    pub size_bytes: Option<u64>,
}

/// Result of probing one endpoint.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Probe {
    pub endpoint: String,
    pub reachable: bool,
    pub status: Option<u16>,
    pub service: String,
    pub version: Option<String>,
    pub models: Vec<ModelEntry>,
    pub detail: String,
}

fn service_name(endpoint: &str, body: &Value) -> String {
    let owned_by = body
        .get("data")
        .and_then(|d| d.as_array())
        .and_then(|a| a.first())
        .and_then(|m| m.get("owned_by"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if owned_by.eq_ignore_ascii_case("llamacpp") {
        return "llama.cpp".into();
    }
    if endpoint.contains(":1234") {
        return "LM Studio".into();
    }
    if endpoint.contains(":8000") {
        return "vLLM".into();
    }
    "OpenAI-compatible".into()
}

/// Probe one endpoint, optionally with a bearer key.
pub async fn probe_endpoint(endpoint: &str, api_key: Option<&str>) -> Probe {
    let base = normalize_base(endpoint);
    let url = format!("{base}/v1/models");
    let mut req = client().get(&url);
    if let Some(key) = api_key.filter(|k| !k.trim().is_empty()) {
        req = req.bearer_auth(key);
    }

    match req.send().await {
        Ok(resp) => {
            let status = resp.status();
            if !status.is_success() {
                let body = resp.text().await.unwrap_or_default();
                let detail = match status.as_u16() {
                    401 | 403 => format!(
                        "{base} rejected the API key (HTTP {}). Start the server with \
                         `--api-key` matching the key in Settings, or clear the key.",
                        status.as_u16()
                    ),
                    _ => format!(
                        "{base} answered HTTP {}: {}",
                        status.as_u16(),
                        truncate(&body, 200)
                    ),
                };
                return Probe {
                    endpoint: base,
                    reachable: false,
                    status: Some(status.as_u16()),
                    service: "unknown".into(),
                    version: None,
                    models: Vec::new(),
                    detail,
                };
            }
            let body: Value = match resp.json().await {
                Ok(v) => v,
                Err(e) => {
                    return Probe {
                        endpoint: base.clone(),                        reachable: false,
                        status: Some(status.as_u16()),
                        service: "unknown".into(),
                        version: None,
                        models: Vec::new(),
                        detail: format!("{base} did not return JSON: {e}"),
                    }
                }
            };
            let service = service_name(&base, &body);
            let models = parse_models(&base, &service, &body);
            let detail = if models.is_empty() {
                format!("{base} is online but reports no models")
            } else {
                format!(
                    "{service} online at {base} with {} model(s)",
                    models.len()
                )
            };
            Probe {
                endpoint: base,
                reachable: true,
                status: Some(status.as_u16()),
                service,
                version: None,
                models,
                detail,
            }
        }
        Err(e) => Probe {
            endpoint: base.clone(),
            reachable: false,
            status: None,
            service: "unknown".into(),
            version: None,
            models: Vec::new(),
            detail: format!("no LLM service at {base}: {e}"),
        },
    }
}

fn parse_models(base: &str, service: &str, body: &Value) -> Vec<ModelEntry> {
    let Some(items) = body.get("data").and_then(|d| d.as_array()) else {
        return Vec::new();
    };
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let Some(id) = item.get("id").and_then(|v| v.as_str()) else {
            continue;
        };
        let meta = item.get("meta");
        let quantization = meta
            .and_then(|m| m.get("ftype"))
            .and_then(|v| v.as_str())
            .map(str::to_string);
        let context_limit = meta.and_then(|m| m.get("n_ctx")).and_then(|v| v.as_u64());
        let size_bytes = meta.and_then(|m| m.get("size")).and_then(|v| v.as_u64());
        out.push(ModelEntry {
            id: id.to_string(),
            name: id.to_string(),
            service: service.to_string(),
            endpoint: base.to_string(),
            quantization,
            context_limit,
            size_bytes,
        });
    }
    out
}

/// Endpoints probed for automatic discovery, in priority order.
fn discovery_targets(cfg: &LlmConfig) -> Vec<String> {
    let mut targets = vec![cfg.endpoint.clone()];
    for candidate in [
        "http://127.0.0.1:11434",
        "http://127.0.0.1:1234",
        "http://127.0.0.1:8000",
        "http://127.0.0.1:8081",
    ] {
        if !targets.iter().any(|t| normalize_base(t) == candidate) {
            targets.push(candidate.to_string());
        }
    }
    targets
}

/// The shape returned to the desktop UI.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LlmView {
    pub provider: String,
    pub endpoint: String,
    pub api_key_set: bool,
    pub model: String,
    pub context_window: u32,
    pub reachable: bool,
    pub detail: String,
    pub models: Vec<ModelEntry>,
    /// True when the harness CLI accepted this endpoint as its `local` provider.
    pub harness_synced: bool,
    pub harness_detail: String,
}

/// Discover every reachable local model, preferring the configured endpoint.
pub async fn discover(cfg: &LlmConfig) -> (Vec<ModelEntry>, String) {
    let mut all: Vec<ModelEntry> = Vec::new();
    let mut notes: Vec<String> = Vec::new();
    let targets = discovery_targets(cfg);

    let mut set = tokio::task::JoinSet::new();
    for target in targets {
        let key = if normalize_base(&target) == cfg.endpoint {
            cfg.api_key.clone()
        } else {
            None
        };
        set.spawn(async move {
            probe_endpoint(&target, key.as_deref()).await
        });
    }

    while let Some(res) = set.join_next().await {
        if let Ok(probe) = res {
            if probe.reachable {
                notes.push(probe.detail);
                for m in probe.models {
                    if !all.iter().any(|e| e.id == m.id && e.endpoint == m.endpoint) {
                        all.push(m);
                    }
                }
            }
        }
    }

    if notes.is_empty() {
        notes.push(format!(
            "no local LLM answered on {} (start llama-server or Ollama)",
            cfg.endpoint
        ));
    }
    (all, notes.join("; "))
}

/// Full status used by `GET /api/v1/llm/config` and the harness model list.
pub async fn view() -> LlmView {
    let cfg = load();
    let probe = probe_endpoint(&cfg.endpoint, cfg.api_key.as_deref()).await;
    let (all_models, discovery_detail) = discover(&cfg).await;

    let selected = all_models
        .iter()
        .find(|m| m.id == cfg.model)
        .cloned()
        .or_else(|| all_models.first().cloned());

    let model = selected
        .as_ref()
        .map(|m| m.id.clone())
        .unwrap_or_else(|| cfg.model.clone());

    let detail = if probe.reachable {
        probe.detail.clone()
    } else {
        format!("{} | {}", probe.detail, discovery_detail)
    };

    LlmView {
        provider: probe.service.clone(),
        endpoint: cfg.endpoint.clone(),
        api_key_set: cfg.api_key.is_some(),
        model,
        context_window: cfg.context_window,
        reachable: probe.reachable && !all_models.is_empty(),
        detail,
        models: all_models,
        harness_synced: false,
        harness_detail: "not checked".into(),
    }
}

/// Apply settings from the UI, validate, persist, and push to the harness.
pub async fn apply(endpoint: &str, api_key: Option<&str>, model: Option<&str>) -> Result<LlmView> {
    let mut cfg = load();
    cfg.endpoint = normalize_base(endpoint);
    if let Some(key) = api_key {
        let trimmed = key.trim();
        cfg.api_key = if trimmed.is_empty() || trimmed == "__keep__" {
            cfg.api_key
        } else {
            Some(trimmed.to_string())
        };
    }
    if let Some(model) = model {
        if !model.trim().is_empty() {
            cfg.model = model.trim().to_string();
        }
    }
    cfg.normalized();

    let probe = probe_endpoint(&cfg.endpoint, cfg.api_key.as_deref()).await;
    if !probe.reachable {
        anyhow::bail!("{}", probe.detail);
    }
    if !probe.models.iter().any(|m| m.id == cfg.model) {
        let available = probe
            .models
            .iter()
            .map(|m| m.id.clone())
            .collect::<Vec<_>>()
            .join(", ");
        if !available.is_empty() {
            // Keep the request only when the model really exists; otherwise
            // adopt the first real model so the app stays usable.
            cfg.model = probe.models[0].id.clone();
            tracing::warn!(
                requested = %cfg.model,
                available = %available,
                "requested model not served; adopting first available model"
            );
        }
    }
    save(&cfg)?;
    let mut view = view().await;
    let (synced, detail) = sync_harness(&cfg).await;
    view.harness_synced = synced;
    view.harness_detail = detail;
    Ok(view)
}

/// Adopt an LLM announced by another device on the LAN.
///
/// `base_url` may include `/v1`. The model must actually answer before the
/// settings are written, so a bad announcement cannot break the local config.
pub async fn apply_descriptor(descriptor: &Value) -> Result<LlmView> {
    let base_url = descriptor
        .get("base_url")
        .or_else(|| descriptor.get("endpoint"))
        .and_then(|v| v.as_str())
        .ok_or_else(|| anyhow!("descriptor.base_url is required"))?;
    let api_key = descriptor.get("api_key").and_then(|v| v.as_str());
    let model = descriptor.get("model").and_then(|v| v.as_str());

    let mut cfg = load();
    cfg.endpoint = normalize_base(base_url);
    cfg.api_key = api_key
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or(cfg.api_key.take());

    // The announcement carries the window its server was started with. Keep it,
    // so the harness budgets prompts against the real number instead of ours.
    if let Some(window) = descriptor
        .get("context_window")
        .or_else(|| descriptor.get("contextWindow"))
        .and_then(|v| v.as_u64())
        .and_then(|n| u32::try_from(n).ok())
        .filter(|n| *n > 0)
    {
        cfg.context_window = window;
    }
    cfg.normalized();

    let probe = probe_endpoint(&cfg.endpoint, cfg.api_key.as_deref()).await;
    if !probe.reachable || probe.models.is_empty() {
        anyhow::bail!("{}", probe.detail);
    }
    cfg.model = match model {
        Some(wanted) if probe.models.iter().any(|m| m.id == wanted) => wanted.to_string(),
        _ => probe.models[0].id.clone(),
    };
    save(&cfg)?;
    let mut view = view().await;
    let (synced, detail) = sync_harness(&cfg).await;
    view.harness_synced = synced;
    view.harness_detail = detail;
    Ok(view)
}

/// Set once the "harness not built" warning has been printed.
static SYNC_SKIPPED: OnceLock<()> = OnceLock::new();

/// Register the endpoint with the local harness as its `local` provider.
///
/// The harness stores the key in the OS keyring; we only pass it on the command
/// line of a short-lived child process.
pub async fn sync_harness(cfg: &LlmConfig) -> (bool, String) {
    let Some(root) = crate::harness::locate_root() else {
        // The caller gets the reason in `harness_detail`; warn once because an
        // announce path that retries would otherwise log this every time.
        let detail = "harness CLI not built; skipped harness sync";
        if SYNC_SKIPPED.set(()).is_ok() {
            tracing::warn!("{detail}");
        }
        return (false, detail.into());
    };
    let cli = root.join("packages/harness/dist/cli.js");
    let mut cmd = tokio::process::Command::new("node");
    cmd.arg(&cli)
        .arg("local")
        .arg("--base-url")
        .arg(cfg.base_v1())
        .arg("--model")
        .arg(&cfg.model)
        .arg("--context-window")
        .arg(cfg.context_window.to_string())
        .arg("--json")
        .current_dir(&root)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    if let Some(key) = cfg.api_key.as_deref() {
        cmd.arg("--api-key").arg(key);
    }
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let output = match tokio::time::timeout(Duration::from_secs(30), cmd.output()).await {
        Ok(Ok(o)) => o,
        Ok(Err(e)) => return (false, format!("could not run harness CLI: {e}")),
        Err(_) => return (false, "harness CLI timed out after 30s".into()),
    };
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    if output.status.success() {
        (true, if stdout.is_empty() { "harness configured".into() } else { stdout })
    } else {
        let reason = if stderr.is_empty() { stdout } else { stderr };
        (false, format!("harness rejected the endpoint: {}", truncate(&reason, 400)))
    }
}

/// One chat completion against the configured endpoint.
pub async fn chat(prompt: &str, model: Option<&str>, max_tokens: u32) -> Result<Value> {
    let cfg = load();
    let model = model
        .filter(|m| !m.trim().is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| cfg.model.clone());

    let body = json!({
        "model": model,
        "messages": [{ "role": "user", "content": prompt }],
        "max_tokens": max_tokens,
        "temperature": 0.2,
        "stream": false,
        "chat_template_kwargs": { "enable_thinking": false }
    });

    let mut req = reqwest::Client::builder()
        .timeout(Duration::from_secs(300))
        .build()?
        .post(format!("{}/chat/completions", cfg.base_v1()))
        .json(&body);
    if let Some(key) = cfg.api_key.as_deref() {
        req = req.bearer_auth(key);
    }

    let resp = req.send().await.with_context(|| {
        format!(
            "no LLM at {} - start llama-server or set the endpoint in Settings",
            cfg.endpoint
        )
    })?;
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(anyhow!(
            "LLM at {} returned HTTP {}: {}",
            cfg.endpoint,
            status.as_u16(),
            truncate(&text, 300)
        ));
    }
    let parsed: Value = serde_json::from_str(&text)
        .with_context(|| format!("LLM returned invalid JSON: {}", truncate(&text, 300)))?;

    let message = parsed
        .get("choices")
        .and_then(|c| c.as_array())
        .and_then(|c| c.first())
        .and_then(|c| c.get("message"));
    let content = message
        .and_then(|m| m.get("content"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let reasoning = message
        .and_then(|m| m.get("reasoning_content"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let answer = if content.trim().is_empty() { reasoning } else { content };

    Ok(json!({
        "response": answer,
        "model": parsed.get("model").cloned().unwrap_or(Value::String(model)),
        "usage": parsed.get("usage").cloned().unwrap_or(Value::Null),
        "endpoint": cfg.endpoint,
        "reasoning_only": content.trim().is_empty() && !reasoning.trim().is_empty(),
    }))
}

fn truncate(s: &str, max: usize) -> String {
    if s.len() <= max {
        return s.to_string();
    }
    let mut end = max;
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}...", &s[..end])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base_url_accepts_v1_suffix() {
        assert_eq!(normalize_base("http://host:11434/v1/"), "http://host:11434");
        assert_eq!(normalize_base(" http://host:11434 "), "http://host:11434");
    }

    #[test]
    fn empty_key_means_no_key() {
        let mut cfg = LlmConfig {
            api_key: Some("   ".into()),
            ..Default::default()
        };
        cfg.normalized();
        assert!(cfg.api_key.is_none());
    }

    #[test]
    fn parses_openai_models() {
        let body: Value = serde_json::from_str(
            r#"{"data":[{"id":"qwen3-4b","meta":{"n_ctx":16384,"size":2491323904,"ftype":"Q4_K - Medium"}}]}"#,
        )
        .unwrap();
        let models = parse_models("http://127.0.0.1:11434", "llama.cpp", &body);
        assert_eq!(models.len(), 1);
        assert_eq!(models[0].id, "qwen3-4b");
        assert_eq!(models[0].context_limit, Some(16384));
        assert_eq!(models[0].quantization.as_deref(), Some("Q4_K - Medium"));
    }

    #[test]
    fn config_roundtrip_defaults() {
        let cfg = LlmConfig::default();
        assert_eq!(cfg.endpoint, DEFAULT_ENDPOINT);
        assert_eq!(cfg.model, DEFAULT_MODEL);
        assert_eq!(cfg.context_window, DEFAULT_CONTEXT);
    }
}
