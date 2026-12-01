//! Tauri desktop shell for Mesh-Compute.
//!
//! This application is a **dashboard and local LLM harness front-end**. It never
//! executes work, never registers as a worker, and never submits work to the
//! mesh: offloading is decided inside `mesh-agent` on this device. The shell
//! only reads the coordinator's REST API and the agent's loopback control API.
//!
//! Two transports are used:
//!
//! * the coordinator on `http://127.0.0.1:8080` (configurable) through
//!   `/api/v1/*`, authenticated with a local session bearer token when the
//!   coordinator provides one;
//! * the device agent on `http://127.0.0.1:9797` through `/v1/*`, authenticated
//!   with the control token from `<data_dir>/identity.json`.
//!
//! The agent's control token never leaves this process except as an IPC field
//! on [`agent_identity`]; it is never placed in a URL, in the window's location,
//! or in web storage.

use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, TrayIconBuilder, TrayIconEvent};
use tauri::{Emitter, Manager, State};

const DEFAULT_COORDINATOR: &str = "http://127.0.0.1:8080";
const DEFAULT_AGENT_PORT: u16 = 9797;
const DEFAULT_CONFLICT_POLICY: &str = "refuse";
const SESSION_TOKEN_ENV: &str = "MESH_DASHBOARD_SESSION";

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

pub const DEFAULT_RESERVE_CPU_PERCENT: f32 = 25.0;
pub const DEFAULT_RESERVE_MEMORY_BYTES: u64 = 2 * 1024 * 1024 * 1024; // 2 GiB
pub const DEFAULT_RESERVE_VRAM_BYTES: u64 = 512 * 1024 * 1024; // 512 MiB

/// Operator preferences for this shell. Persisted as `settings.json` in the
/// application data directory; nothing here is inferred from the network.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct Settings {
    pub coordinator_url: String,
    pub agent_port: u16,
    /// Agent data directory. Empty means "resolve from `MESH_AGENT_DATA_DIR`,
    /// then `~/.mesh`", exactly like `mesh-agent` does.
    pub data_dir: String,
    pub conflict_policy: String,
    /// Label shown in Settings. Written by the operator, read back verbatim.
    pub notification_channel: String,
    pub reserve_cpu_percent: f32,
    pub reserve_memory_bytes: u64,
    pub reserve_vram_bytes: u64,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            coordinator_url: DEFAULT_COORDINATOR.to_string(),
            agent_port: DEFAULT_AGENT_PORT,
            data_dir: String::new(),
            conflict_policy: DEFAULT_CONFLICT_POLICY.to_string(),
            notification_channel: String::new(),
            reserve_cpu_percent: DEFAULT_RESERVE_CPU_PERCENT,
            reserve_memory_bytes: DEFAULT_RESERVE_MEMORY_BYTES,
            reserve_vram_bytes: DEFAULT_RESERVE_VRAM_BYTES,
        }
    }
}

/// Settings plus the paths and token sources the UI needs to explain itself.
#[derive(Debug, Clone, Serialize)]
pub struct SettingsView {
    #[serde(flatten)]
    pub settings: Settings,
    pub resolved_data_dir: String,
    pub identity_path: String,
    pub identity_present: bool,
    pub settings_path: String,
    pub session_token_present: bool,
    pub session_token_source: String,
}

fn settings_path(dir: &Path) -> PathBuf {
    dir.join("settings.json")
}

fn load_settings(dir: &Path) -> Settings {
    std::fs::read_to_string(settings_path(dir))
        .ok()
        .and_then(|raw| serde_json::from_str::<Settings>(&raw).ok())
        .map(sanitize)
        .unwrap_or_default()
}

fn sanitize(mut settings: Settings) -> Settings {
    settings.coordinator_url = normalize_coordinator(&settings.coordinator_url);
    if settings.agent_port == 0 {
        settings.agent_port = DEFAULT_AGENT_PORT;
    }
    settings.conflict_policy = match settings.conflict_policy.trim() {
        "overwrite-if-unchanged" => "overwrite-if-unchanged".to_string(),
        "rename" => "rename".to_string(),
        _ => DEFAULT_CONFLICT_POLICY.to_string(),
    };
    settings.reserve_cpu_percent = settings.reserve_cpu_percent.clamp(0.0, 100.0);
    settings
}

fn normalize_coordinator(raw: &str) -> String {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return DEFAULT_COORDINATOR.to_string();
    }
    if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        trimmed.to_string()
    } else {
        format!("http://{trimmed}")
    }
}

fn home_dir() -> PathBuf {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
}

fn expand_home(raw: &str) -> PathBuf {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return PathBuf::new();
    }
    if trimmed == "~" {
        return home_dir();
    }
    if let Some(rest) = trimmed.strip_prefix("~/").or_else(|| trimmed.strip_prefix("~\\")) {
        return home_dir().join(rest);
    }
    PathBuf::from(trimmed)
}

/// Same precedence as `mesh-agent`: environment, then the operator setting,
/// then `~/.mesh`.
fn resolve_data_dir(settings: &Settings) -> PathBuf {
    if let Ok(value) = std::env::var("MESH_AGENT_DATA_DIR") {
        let path = expand_home(&value);
        if !path.as_os_str().is_empty() {
            return path;
        }
    }
    let configured = expand_home(&settings.data_dir);
    if !configured.as_os_str().is_empty() {
        return configured;
    }
    home_dir().join(".mesh")
}

// ---------------------------------------------------------------------------
// Token sources
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
pub struct AgentIdentity {
    pub data_dir: String,
    pub identity_path: String,
    pub node_id: Option<String>,
    /// Loopback control token. Returned over IPC only; never logged or stored.
    pub token: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Deserialize)]
struct IdentityFile {
    node_id: String,
    control_token: String,
}

fn read_identity(data_dir: &Path) -> AgentIdentity {
    let path = data_dir.join("identity.json");
    match std::fs::read_to_string(&path) {
        Ok(raw) => match serde_json::from_str::<IdentityFile>(&raw) {
            Ok(identity) => AgentIdentity {
                data_dir: data_dir.display().to_string(),
                identity_path: path.display().to_string(),
                node_id: Some(identity.node_id),
                token: Some(identity.control_token),
                error: None,
            },
            Err(_) => AgentIdentity {
                data_dir: data_dir.display().to_string(),
                identity_path: path.display().to_string(),
                node_id: None,
                token: None,
                error: Some(format!(
                    "{} exists but is not a mesh-agent identity file",
                    path.display()
                )),
            },
        },
        Err(_) => AgentIdentity {
            data_dir: data_dir.display().to_string(),
            identity_path: path.display().to_string(),
            node_id: None,
            token: None,
            error: Some(format!(
                "no identity at {} - mesh-agent creates it on first start",
                path.display()
            )),
        },
    }
}

/// `(token, human-readable source)`. The coordinator workstream owns how the
/// token is delivered; this shell accepts an environment variable or a single
/// line file in its own data directory and never invents one.
fn session_token(dir: &Path) -> (Option<String>, String) {
    if let Ok(value) = std::env::var(SESSION_TOKEN_ENV) {
        let token = value.trim().to_string();
        if !token.is_empty() {
            return (Some(token), format!("environment ({SESSION_TOKEN_ENV})"));
        }
    }
    let path = dir.join("session.token");
    if let Ok(raw) = std::fs::read_to_string(&path) {
        let token = raw.lines().next().unwrap_or_default().trim().to_string();
        if !token.is_empty() {
            return (Some(token), format!("file {}", path.display()));
        }
    }
    (None, "none".to_string())
}

// ---------------------------------------------------------------------------
// Runtime state and HTTP
// ---------------------------------------------------------------------------

pub struct DesktopState {
    dir: PathBuf,
    client: reqwest::Client,
}

impl DesktopState {
    fn new(dir: PathBuf) -> Self {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(30))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self { dir, client }
    }

    fn settings(&self) -> Settings {
        load_settings(&self.dir)
    }

    fn view(&self) -> SettingsView {
        let settings = self.settings();
        let data_dir = resolve_data_dir(&settings);
        let identity = read_identity(&data_dir);
        let (token, source) = session_token(&self.dir);
        SettingsView {
            resolved_data_dir: data_dir.display().to_string(),
            identity_path: identity.identity_path,
            identity_present: identity.token.is_some(),
            settings_path: settings_path(&self.dir).display().to_string(),
            session_token_present: token.is_some(),
            session_token_source: source,
            settings,
        }
    }
}

/// Uniform result for every remote call so the UI can tell a missing service, a
/// rejected request and an expired session apart without guessing.
#[derive(Debug, Clone, Serialize)]
pub struct Reply {
    pub ok: bool,
    pub status: u16,
    pub body: Value,
    pub error: Option<String>,
    pub unauthorized: bool,
}

impl Reply {
    fn failure(error: impl Into<String>) -> Self {
        Self {
            ok: false,
            status: 0,
            body: Value::Null,
            error: Some(error.into()),
            unauthorized: false,
        }
    }
}

async fn send(
    client: &reqwest::Client,
    method: reqwest::Method,
    url: &str,
    token: Option<&str>,
    body: Option<Value>,
) -> Reply {
    let mut request = client.request(method, url).header("Accept", "application/json");
    if let Some(token) = token {
        request = request.bearer_auth(token);
    }
    if let Some(body) = body {
        request = request.json(&body);
    }
    let response = match request.send().await {
        Ok(response) => response,
        Err(error) => {
            return Reply::failure(format!("cannot reach {url}: {error}"));
        }
    };
    let status = response.status().as_u16();
    let text = response.text().await.unwrap_or_default();
    let parsed = if text.trim().is_empty() {
        Value::Null
    } else {
        serde_json::from_str::<Value>(&text).unwrap_or(Value::Null)
    };
    if (200..300).contains(&status) {
        Reply {
            ok: true,
            status,
            body: parsed,
            error: None,
            unauthorized: false,
        }
    } else {
        let message = parsed
            .get("error")
            .and_then(Value::as_str)
            .map(str::to_string)
            .or_else(|| {
                let trimmed = text.trim();
                if trimmed.is_empty() {
                    None
                } else {
                    Some(trimmed.chars().take(400).collect())
                }
            })
            .unwrap_or_else(|| format!("the service returned HTTP {status}"));
        Reply {
            ok: false,
            status,
            body: Value::Null,
            error: Some(message),
            unauthorized: status == 401,
        }
    }
}

// ---------------------------------------------------------------------------
// Settings commands
// ---------------------------------------------------------------------------

#[tauri::command]
fn settings_load(state: State<'_, DesktopState>) -> SettingsView {
    state.view()
}

#[tauri::command]
async fn settings_save(state: State<'_, DesktopState>, settings: Settings) -> Result<SettingsView, String> {
    let clean = sanitize(settings);
    let path = settings_path(&state.dir);
    std::fs::create_dir_all(&state.dir).map_err(|e| format!("cannot create {}: {e}", state.dir.display()))?;
    let raw = serde_json::to_string_pretty(&clean).map_err(|e| e.to_string())?;
    std::fs::write(&path, raw).map_err(|e| format!("cannot write {}: {e}", path.display()))?;

    // Synchronize policy with running agent if reachable
    let agent_url = format!("{}/v1/policy", agent_base(&clean));
    let token = agent_token(&state);
    let policy_payload = json!({
        "reserve_cpu_percent": clean.reserve_cpu_percent,
        "reserve_memory_bytes": clean.reserve_memory_bytes,
        "reserve_vram_bytes": clean.reserve_vram_bytes,
    });
    let _ = send(
        &state.client,
        reqwest::Method::PUT,
        &agent_url,
        token.as_deref(),
        Some(policy_payload),
    )
    .await;

    Ok(state.view())
}

// ---------------------------------------------------------------------------
// Agent identity
// ---------------------------------------------------------------------------

#[tauri::command]
fn agent_identity(state: State<'_, DesktopState>) -> AgentIdentity {
    read_identity(&resolve_data_dir(&state.settings()))
}

// ---------------------------------------------------------------------------
// Agent loopback control API
// ---------------------------------------------------------------------------

fn agent_base(settings: &Settings) -> String {
    format!("http://127.0.0.1:{}", settings.agent_port)
}

fn agent_token(state: &DesktopState) -> Option<String> {
    read_identity(&resolve_data_dir(&state.settings())).token
}

async fn agent_call(state: &DesktopState, path: &str, body: Option<Value>) -> Reply {
    let settings = state.settings();
    let token = agent_token(state);
    let method = if body.is_some() {
        reqwest::Method::POST
    } else {
        reqwest::Method::GET
    };
    send(
        &state.client,
        method,
        &format!("{}{}", agent_base(&settings), path),
        token.as_deref(),
        body,
    )
    .await
}

#[tauri::command]
async fn agent_status(state: State<'_, DesktopState>) -> Result<Reply, String> {
    Ok(agent_call(&state, "/v1/status", None).await)
}

#[tauri::command]
async fn agent_tasks(state: State<'_, DesktopState>) -> Result<Reply, String> {
    Ok(agent_call(&state, "/v1/tasks", None).await)
}

#[tauri::command]
async fn agent_cancel(state: State<'_, DesktopState>, task_id: String) -> Result<Reply, String> {
    Ok(agent_call(&state, &format!("/v1/tasks/{task_id}/cancel"), Some(json!({}))).await)
}

#[tauri::command]
async fn agent_policy(state: State<'_, DesktopState>) -> Result<Reply, String> {
    Ok(agent_call(&state, "/v1/policy", None).await)
}

#[tauri::command]
async fn agent_policy_set(state: State<'_, DesktopState>, policy: Value) -> Result<Reply, String> {
    let settings = state.settings();
    let token = agent_token(&state);
    let url = format!("{}/v1/policy", agent_base(&settings));
    Ok(send(
        &state.client,
        reqwest::Method::PUT,
        &url,
        token.as_deref(),
        Some(policy),
    )
    .await)
}

/// One line of an agent run, delivered on the `agent-run://<id>` event.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum RunEvent {
    Line { line: String },
    Done { status: u16 },
    Error { error: String },
}

/// Start a run on the local agent and stream its NDJSON response to the window.
///
/// The agent decides itself whether to execute locally or offload the work;
/// this command only forwards the request and reports every line it reads.
#[tauri::command]
async fn agent_run(
    app: tauri::AppHandle,
    state: State<'_, DesktopState>,
    id: String,
    body: Value,
) -> Result<(), String> {
    let settings = state.settings();
    let token = agent_token(&state);
    let url = format!("{}/v1/run", agent_base(&settings));
    let event = format!("agent-run://{id}");
    let port = settings.agent_port;

    tokio::spawn(async move {
        let client = match reqwest::Client::builder()
            .timeout(Duration::from_secs(3600))
            .build()
        {
            Ok(client) => client,
            Err(error) => {
                let _ = app.emit(
                    &event,
                    RunEvent::Error {
                        error: format!("cannot build the HTTP client: {error}"),
                    },
                );
                return;
            }
        };

        let mut request = client
            .post(&url)
            .header("Accept", "application/x-ndjson")
            .json(&body);
        if let Some(token) = token {
            request = request.bearer_auth(token);
        }

        let mut response = match request.send().await {
            Ok(response) => response,
            Err(error) => {
                let _ = app.emit(
                    &event,
                    RunEvent::Error {
                        error: format!("mesh-agent is not reachable on 127.0.0.1:{port}: {error}"),
                    },
                );
                return;
            }
        };

        let status = response.status().as_u16();
        if !response.status().is_success() {
            let text = response.text().await.unwrap_or_default();
            let message = serde_json::from_str::<Value>(&text)
                .ok()
                .and_then(|value| {
                    value
                        .get("error")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                })
                .unwrap_or_else(|| {
                    if text.trim().is_empty() {
                        format!("the agent returned HTTP {status}")
                    } else {
                        text.chars().take(400).collect()
                    }
                });
            let _ = app.emit(&event, RunEvent::Error { error: message });
            return;
        }

        let mut buffer: Vec<u8> = Vec::new();
        loop {
            match response.chunk().await {
                Ok(Some(chunk)) => {
                    buffer.extend_from_slice(&chunk);
                    while let Some(position) = buffer.iter().position(|byte| *byte == b'\n') {
                        let raw: Vec<u8> = buffer.drain(..=position).collect();
                        let line = String::from_utf8_lossy(&raw)
                            .trim_end_matches(['\r', '\n'])
                            .to_string();
                        if !line.is_empty() {
                            let _ = app.emit(&event, RunEvent::Line { line });
                        }
                    }
                }
                Ok(None) => break,
                Err(error) => {
                    let _ = app.emit(
                        &event,
                        RunEvent::Error {
                            error: format!("the agent stream failed: {error}"),
                        },
                    );
                    return;
                }
            }
        }
        if !buffer.is_empty() {
            let line = String::from_utf8_lossy(&buffer).trim_end().to_string();
            if !line.is_empty() {
                let _ = app.emit(&event, RunEvent::Line { line });
            }
        }
        let _ = app.emit(&event, RunEvent::Done { status });
    });

    Ok(())
}

// ---------------------------------------------------------------------------
// Coordinator REST API
// ---------------------------------------------------------------------------

/// Bearer token for coordinator calls, if the coordinator supplied one.
fn coordinator_token(state: &DesktopState) -> Option<String> {
    session_token(&state.dir).0
}

async fn coordinator_call(
    state: &DesktopState,
    path: &str,
    body: Option<Value>,
    authorized: bool,
) -> Reply {
    let base = state.settings().coordinator_url;
    let token = if authorized {
        coordinator_token(state)
    } else {
        None
    };
    let method = if body.is_some() {
        reqwest::Method::POST
    } else {
        reqwest::Method::GET
    };
    send(
        &state.client,
        method,
        &format!("{base}{path}"),
        token.as_deref(),
        body,
    )
    .await
}

#[tauri::command]
async fn local_session(state: State<'_, DesktopState>) -> Result<Value, String> {
    let (token, source) = session_token(&state.dir);
    Ok(json!({
        "token": token,
        "source": source,
        "coordinator_url": state.settings().coordinator_url,
    }))
}

#[tauri::command]
async fn coordinator_health(state: State<'_, DesktopState>) -> Result<Reply, String> {
    Ok(coordinator_call(&state, "/health", None, false).await)
}

#[tauri::command]
async fn coordinator_cluster(state: State<'_, DesktopState>) -> Result<Reply, String> {
    Ok(coordinator_call(&state, "/api/v1/cluster", None, true).await)
}

#[tauri::command]
async fn coordinator_pairing(state: State<'_, DesktopState>) -> Result<Reply, String> {
    Ok(coordinator_call(&state, "/api/v1/pairing", Some(json!({})), true).await)
}

#[tauri::command]
async fn coordinator_network_create(
    state: State<'_, DesktopState>,
    room_name: String,
    network_mode: Option<String>,
) -> Result<Reply, String> {
    let body = json!({
        "room_name": room_name,
        "network_mode": network_mode.unwrap_or_else(|| "SINGLE".into())
    });
    Ok(coordinator_call(&state, "/api/v1/network/create", Some(body), true).await)
}

#[tauri::command]
async fn coordinator_network_join(
    state: State<'_, DesktopState>,
    code: String,
    display_name: String,
) -> Result<Reply, String> {
    let body = json!({
        "code": code,
        "display_name": display_name
    });
    Ok(coordinator_call(&state, "/api/v1/network/join", Some(body), true).await)
}

#[tauri::command]
async fn coordinator_network_session(state: State<'_, DesktopState>) -> Result<Reply, String> {
    Ok(coordinator_call(&state, "/api/v1/network/session", None, true).await)
}

#[tauri::command]
async fn coordinator_network_reset(state: State<'_, DesktopState>) -> Result<Reply, String> {
    Ok(coordinator_call(&state, "/api/v1/network/reset", Some(json!({})), true).await)
}

#[tauri::command]
async fn coordinator_nodes(state: State<'_, DesktopState>) -> Result<Reply, String> {
    Ok(coordinator_call(&state, "/api/v1/nodes", None, true).await)
}

#[tauri::command]
async fn coordinator_tasks(state: State<'_, DesktopState>) -> Result<Reply, String> {
    Ok(coordinator_call(&state, "/api/v1/tasks", None, true).await)
}

#[tauri::command]
async fn coordinator_task_submit(
    state: State<'_, DesktopState>,
    task: Value,
) -> Result<Reply, String> {
    Ok(coordinator_call(&state, "/api/v1/tasks", Some(task), true).await)
}

#[tauri::command]
async fn coordinator_task_cancel(
    state: State<'_, DesktopState>,
    task_id: String,
) -> Result<Reply, String> {
    Ok(coordinator_call(&state, &format!("/api/v1/tasks/{task_id}/cancel"), Some(json!({})), true).await)
}

#[tauri::command]
async fn coordinator_events(state: State<'_, DesktopState>, since: u64) -> Result<Reply, String> {
    Ok(coordinator_call(&state, &format!("/api/v1/events?since={since}"), None, true).await)
}

#[tauri::command]
async fn coordinator_harness(state: State<'_, DesktopState>) -> Result<Reply, String> {
    Ok(coordinator_call(&state, "/api/v1/harness", None, true).await)
}

#[tauri::command]
async fn coordinator_models(state: State<'_, DesktopState>) -> Result<Reply, String> {
    Ok(coordinator_call(&state, "/api/v1/harness/models", None, true).await)
}

#[tauri::command]
async fn coordinator_llm_config(state: State<'_, DesktopState>) -> Result<Reply, String> {
    Ok(coordinator_call(&state, "/api/v1/llm/config", None, true).await)
}

#[tauri::command]
async fn coordinator_llm_config_set(
    state: State<'_, DesktopState>,
    endpoint: String,
    api_key: Option<String>,
    model: Option<String>,
) -> Result<Reply, String> {
    let mut body = json!({ "endpoint": endpoint });
    if let Some(key) = api_key.filter(|value| !value.trim().is_empty()) {
        body["api_key"] = Value::String(key);
    }
    if let Some(model) = model.filter(|value| !value.trim().is_empty()) {
        body["model"] = Value::String(model);
    }
    Ok(coordinator_call(&state, "/api/v1/llm/config", Some(body), true).await)
}

#[tauri::command]
async fn coordinator_chat(
    state: State<'_, DesktopState>,
    prompt: String,
    model: Option<String>,
    max_tokens: Option<u32>,
) -> Result<Reply, String> {
    let mut body = json!({
        "prompt": prompt,
        "max_tokens": max_tokens.unwrap_or(512).clamp(1, 8192),
    });
    if let Some(model) = model.filter(|value| !value.trim().is_empty()) {
        body["model"] = Value::String(model);
    }
    Ok(coordinator_call(&state, "/api/v1/llm/chat", Some(body), true).await)
}

// ---------------------------------------------------------------------------
// Network Leave & Quit Application Clean Lifecycle
// ---------------------------------------------------------------------------

pub async fn quit_application(_app: &tauri::AppHandle, state: &DesktopState) {
    let settings = state.settings();
    let token = coordinator_token(state);

    // Check active cluster network mode and session
    let session_reply = coordinator_call(state, "/api/v1/network/session", None, true).await;
    let (is_admin, network_mode) = if session_reply.ok {
        let is_admin = session_reply
            .body
            .get("is_admin")
            .and_then(Value::as_bool)
            .unwrap_or(false)
            || session_reply
                .body
                .get("role")
                .and_then(Value::as_str)
                .map(|r| r.eq_ignore_ascii_case("ADMIN"))
                .unwrap_or(false);
        let mode = session_reply
            .body
            .get("network_mode")
            .and_then(Value::as_str)
            .unwrap_or("SINGLE")
            .to_string();
        (is_admin, mode)
    } else {
        // Fallback: check /api/v1/cluster
        let cluster_reply = coordinator_call(state, "/api/v1/cluster", None, true).await;
        let mode = if cluster_reply.ok {
            cluster_reply
                .body
                .get("network_mode")
                .and_then(Value::as_str)
                .unwrap_or("SINGLE")
                .to_string()
        } else {
            "SINGLE".to_string()
        };
        (true, mode)
    };

    let local_node_id = read_identity(&resolve_data_dir(&settings)).node_id;

    if is_admin && network_mode.eq_ignore_ascii_case("SINGLE") {
        // SINGLE mode: As Admin/Host, quitting completely shuts down the room,
        // calling coordinator reset (DELETE /api/v1/network/room or coordinator_network_reset),
        // terminating the active pairing so connected workers are cleanly evicted with "room no longer exists".
        eprintln!("[Mesh-Desktop] Host quitting in SINGLE mode: terminating room & active pairing");
        let _ = send(
            &state.client,
            reqwest::Method::DELETE,
            &format!("{}/api/v1/network/room", settings.coordinator_url),
            token.as_deref(),
            None,
        )
        .await;
        let _ = send(
            &state.client,
            reqwest::Method::POST,
            &format!("{}/api/v1/network/reset", settings.coordinator_url),
            token.as_deref(),
            Some(json!({})),
        )
        .await;
    } else {
        // MULTIPLE swarm mode: Host exiting cleanly disconnects only its own local agent node
        // while leaving the coordinator / swarm alive for the remaining connected workers to continue operating.
        eprintln!("[Mesh-Desktop] Host quitting in MULTIPLE swarm mode: disconnecting local agent node only");
        if let Some(node_id) = local_node_id {
            let _ = send(
                &state.client,
                reqwest::Method::DELETE,
                &format!("{}/api/v1/nodes/{}", settings.coordinator_url, node_id),
                token.as_deref(),
                None,
            )
            .await;
        }
    }
}

pub async fn leave_network(app: &tauri::AppHandle, state: &DesktopState) {
    let settings = state.settings();
    let token = coordinator_token(state);

    let session_reply = coordinator_call(state, "/api/v1/network/session", None, true).await;
    let (is_admin, network_mode) = if session_reply.ok {
        let is_admin = session_reply
            .body
            .get("is_admin")
            .and_then(Value::as_bool)
            .unwrap_or(false)
            || session_reply
                .body
                .get("role")
                .and_then(Value::as_str)
                .map(|r| r.eq_ignore_ascii_case("ADMIN"))
                .unwrap_or(false);
        let mode = session_reply
            .body
            .get("network_mode")
            .and_then(Value::as_str)
            .unwrap_or("SINGLE")
            .to_string();
        (is_admin, mode)
    } else {
        (false, "SINGLE".to_string())
    };

    let local_node_id = read_identity(&resolve_data_dir(&settings)).node_id;

    if is_admin && network_mode.eq_ignore_ascii_case("SINGLE") {
        let _ = send(
            &state.client,
            reqwest::Method::DELETE,
            &format!("{}/api/v1/network/room", settings.coordinator_url),
            token.as_deref(),
            None,
        )
        .await;
        let _ = send(
            &state.client,
            reqwest::Method::POST,
            &format!("{}/api/v1/network/reset", settings.coordinator_url),
            token.as_deref(),
            Some(json!({})),
        )
        .await;
    } else if let Some(node_id) = local_node_id {
        let _ = send(
            &state.client,
            reqwest::Method::DELETE,
            &format!("{}/api/v1/nodes/{}", settings.coordinator_url, node_id),
            token.as_deref(),
            None,
        )
        .await;
    }

    let _ = app.emit("mesh://network-changed", ());
}

#[tauri::command]
fn host_ips() -> Vec<String> {
    let mut ips = Vec::new();

    let probe_targets = [
        "8.8.8.8:80",
        "1.1.1.1:80",
        "192.168.43.1:80",
        "192.168.42.1:80",
        "192.168.1.1:80",
        "10.0.0.1:80",
    ];
    for target in probe_targets {
        if let Ok(socket) = std::net::UdpSocket::bind("0.0.0.0:0") {
            if socket.connect(target).is_ok() {
                if let Ok(addr) = socket.local_addr() {
                    let ip = addr.ip().to_string();
                    if ip != "127.0.0.1" && !ip.starts_with("169.254.") && !ips.contains(&ip) {
                        ips.push(ip);
                    }
                }
            }
        }
    }

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        if let Ok(output) = std::process::Command::new("powershell")
            .args([
                "-NoProfile",
                "-Command",
                "(Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' }).IPAddress",
            ])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
        {
            if output.status.success() {
                let stdout = String::from_utf8_lossy(&output.stdout);
                for line in stdout.lines() {
                    let trimmed = line.trim();
                    if !trimmed.is_empty()
                        && trimmed.parse::<std::net::Ipv4Addr>().is_ok()
                        && !ips.contains(&trimmed.to_string())
                    {
                        ips.push(trimmed.to_string());
                    }
                }
            }
        }
    }

    if ips.is_empty() {
        ips.push("127.0.0.1".to_string());
    }

    ips
}

#[tauri::command]
fn host_ip() -> String {
    let list = host_ips();
    list.into_iter()
        .find(|ip| ip != "127.0.0.1")
        .unwrap_or_else(|| "127.0.0.1".to_string())
}

#[tauri::command]
async fn app_quit(app: tauri::AppHandle, state: State<'_, DesktopState>) -> Result<(), String> {
    quit_application(&app, &state).await;
    app.exit(0);
    Ok(())
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

fn ensure_background_services() {
    let current_exe = match std::env::current_exe() {
        Ok(p) => p,
        Err(_) => return,
    };
    let exe_dir = match current_exe.parent() {
        Some(p) => p,
        None => return,
    };

    // 1. Check Coordinator on 127.0.0.1:8080
    if std::net::TcpStream::connect_timeout(
        &std::net::SocketAddr::from(([127, 0, 0, 1], 8080)),
        std::time::Duration::from_millis(250),
    )
    .is_err()
    {
        let daemon_bin = exe_dir.join("mesh-daemon.exe");
        if daemon_bin.exists() {
            let mut cmd = std::process::Command::new(&daemon_bin);
            cmd.args(["--coordinator", "--port", "8080", "--no-local-worker"]);
            cmd.current_dir(exe_dir);
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                cmd.creation_flags(CREATE_NO_WINDOW);
            }
            let _ = cmd.spawn();
        }
    }

    // 2. Check Local Agent on 127.0.0.1:9797
    if std::net::TcpStream::connect_timeout(
        &std::net::SocketAddr::from(([127, 0, 0, 1], 9797)),
        std::time::Duration::from_millis(250),
    )
    .is_err()
    {
        let agent_bin = exe_dir.join("mesh-agent.exe");
        if agent_bin.exists() {
            let mut cmd = std::process::Command::new(&agent_bin);
            cmd.args([
                "--coordinator",
                "http://127.0.0.1:8080",
                "--name",
                "LocalPC",
                "--control-port",
                "9797",
            ]);
            cmd.current_dir(exe_dir);
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                cmd.creation_flags(CREATE_NO_WINDOW);
            }
            let _ = cmd.spawn();
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    ensure_background_services();

    tauri::Builder::default()
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .setup(|app| {
            let dir = app
                .path()
                .app_data_dir()
                .unwrap_or_else(|_| std::env::temp_dir().join("mesh-compute"));
            std::fs::create_dir_all(&dir).ok();
            app.manage(DesktopState::new(dir));

            // System Tray Menu: "Show Mesh-Compute", "Leave Network", "Quit"
            let show_item = MenuItem::with_id(app, "show", "Show Mesh-Compute", true, None::<&str>)?;
            let leave_item = MenuItem::with_id(app, "leave", "Leave Network", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
            let tray_menu = Menu::with_items(app, &[&show_item, &leave_item, &quit_item])?;

            let mut tray_builder = TrayIconBuilder::new()
                .menu(&tray_menu)
                .show_menu_on_left_click(false)
                .tooltip("Mesh-Compute")
                .on_menu_event(|app, event| {
                    match event.id().as_ref() {
                        "show" => {
                            if let Some(window) = app.get_webview_window("main") {
                                let _ = window.unminimize();
                                let _ = window.show();
                                let _ = window.set_focus();
                            }
                        }
                        "leave" => {
                            let app_handle = app.clone();
                            tauri::async_runtime::spawn(async move {
                                let state = app_handle.state::<DesktopState>();
                                leave_network(&app_handle, &state).await;
                            });
                        }
                        "quit" => {
                            let app_handle = app.clone();
                            tauri::async_runtime::spawn(async move {
                                let state = app_handle.state::<DesktopState>();
                                quit_application(&app_handle, &state).await;
                                app_handle.exit(0);
                            });
                        }
                        _ => {}
                    }
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::DoubleClick {
                        button: MouseButton::Left,
                        ..
                    } = event
                    {
                        let app = tray.app_handle();
                        if let Some(window) = app.get_webview_window("main") {
                            let _ = window.unminimize();
                            let _ = window.show();
                            let _ = window.set_focus();
                        }
                    }
                });

            if let Some(icon) = app.default_window_icon().cloned() {
                tray_builder = tray_builder.icon(icon);
            }

            let _tray = tray_builder.build(app)?;

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            settings_load,
            settings_save,
            agent_identity,
            agent_status,
            agent_policy,
            agent_policy_set,
            agent_tasks,
            agent_cancel,
            agent_run,
            local_session,
            coordinator_health,
            coordinator_cluster,
            coordinator_pairing,
            coordinator_network_create,
            coordinator_network_join,
            coordinator_network_session,
            coordinator_network_reset,
            coordinator_nodes,
            coordinator_tasks,
            coordinator_task_cancel,
            coordinator_events,
            coordinator_harness,
            coordinator_models,
            coordinator_llm_config,
            coordinator_llm_config_set,
            coordinator_chat,
            host_ip,
            host_ips,
            app_quit,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn coordinator_url_is_normalised() {
        assert_eq!(normalize_coordinator(""), DEFAULT_COORDINATOR);
        assert_eq!(normalize_coordinator("192.168.1.4:8080"), "http://192.168.1.4:8080");
        assert_eq!(
            normalize_coordinator("https://example.test/"),
            "https://example.test"
        );
    }

    #[test]
    fn conflict_policy_falls_back_to_refuse() {
        let settings = sanitize(Settings {
            conflict_policy: "nonsense".into(),
            ..Settings::default()
        });
        assert_eq!(settings.conflict_policy, DEFAULT_CONFLICT_POLICY);
    }

    #[test]
    fn agent_port_zero_is_replaced() {
        let settings = sanitize(Settings {
            agent_port: 0,
            ..Settings::default()
        });
        assert_eq!(settings.agent_port, DEFAULT_AGENT_PORT);
    }

    #[test]
    fn settings_default_contains_thresholds() {
        let settings = Settings::default();
        assert_eq!(settings.reserve_cpu_percent, DEFAULT_RESERVE_CPU_PERCENT);
        assert_eq!(settings.reserve_memory_bytes, DEFAULT_RESERVE_MEMORY_BYTES);
        assert_eq!(settings.reserve_vram_bytes, DEFAULT_RESERVE_VRAM_BYTES);
    }

    #[test]
    fn sanitize_clamps_reserve_cpu_percent() {
        let settings_neg = sanitize(Settings {
            reserve_cpu_percent: -10.0,
            ..Settings::default()
        });
        assert_eq!(settings_neg.reserve_cpu_percent, 0.0);

        let settings_over = sanitize(Settings {
            reserve_cpu_percent: 150.0,
            ..Settings::default()
        });
        assert_eq!(settings_over.reserve_cpu_percent, 100.0);
    }
}
