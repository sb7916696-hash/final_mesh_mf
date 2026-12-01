//! Loopback control API used by `mesh run` and the desktop shell.
//!
//! Owned by the agent-core workstream. Bound to 127.0.0.1 with a bearer token
//! from `identity.json`; it is never exposed to the LAN. Every `/v1/*` request
//! except `/v1/health` needs `Authorization: Bearer <control_token>`, and the
//! socket peer is additionally checked for loopback so a misconfigured bind can
//! never become a remote execution service.

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Instant;

use anyhow::Result;
use axum::body::{Body, Bytes};
use axum::extract::{ConnectInfo, Path as UrlPath, State};
use axum::http::{header, Request, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use mesh_notifications::Outbox;
use mesh_types::{
    AdmissionDecision, AdmissionOutcome, AdmissionPolicy, ClusterId, CpuResources, MemoryResources,
    NodeCapabilities, NodeId, PriorityClass, TaskId, TaskProfile, TaskRequirements, WorkloadType,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::{mpsc, watch, RwLock};
use tokio_stream::wrappers::ReceiverStream;
use tokio_stream::StreamExt;

use crate::config::AgentConfig;
use crate::coordinator::Coordinator;
use crate::identity::Identity;
use crate::local::{self, LocalEvent, LocalSpec};
use crate::offload;

/// Recorded runs kept for `GET /v1/tasks`.
const RECENT_LIMIT: usize = 100;

/// Requested requirements above this are clamped: an agent should not hold a
/// child for a week because a caller typed an extra digit.
const MAX_TIMEOUT_MS: u64 = 24 * 60 * 60 * 1000;

/// Byte grant for one NDJSON frame.
const EVENT_BUFFER: usize = 512;

// ---------------------------------------------------------------------------
// Shared runtime
// ---------------------------------------------------------------------------

/// State the control API reads and the background loops write.
pub struct Runtime {
    /// Latest telemetry sample. Real measurements only; `Default` until the
    /// first sample lands. Shared so the coordinator supervisor reports the
    /// same sample the control API shows.
    capabilities: Arc<RwLock<NodeCapabilities>>,
    /// Whether the coordinator currently knows about this node. Shared with the
    /// supervisor so `/v1/status` reports the live lease state.
    registered: Arc<AtomicBool>,
    /// Running tasks and the channel that cancels them.
    active: Arc<Mutex<HashMap<String, watch::Sender<bool>>>>,
    /// Recent runs, newest last, capped at [`RECENT_LIMIT`].
    recent: Mutex<VecDeque<RunRecord>>,
    /// Durable notification outbox. The origin owns its notifications, so the
    /// queue lives beside the agent's identity rather than in the coordinator.
    outbox: Arc<Outbox>,
}

impl Runtime {
    /// Runtime with a throwaway outbox, for tests and for callers that never
    /// offload anything. Opening an in-memory SQLite database cannot fail
    /// except for a broken bundled SQLite, which is a build error, not a
    /// condition the agent could recover from.
    pub fn new(capabilities: NodeCapabilities) -> Self {
        let outbox = Outbox::open_in_memory().expect("in-memory notification outbox");
        Self::with_outbox(capabilities, Arc::new(outbox))
    }

    /// Runtime whose notifications survive a restart.
    pub fn with_outbox(capabilities: NodeCapabilities, outbox: Arc<Outbox>) -> Self {
        Self {
            capabilities: Arc::new(RwLock::new(capabilities)),
            registered: Arc::new(AtomicBool::new(false)),
            active: Arc::new(Mutex::new(HashMap::new())),
            recent: Mutex::new(VecDeque::new()),
            outbox,
        }
    }

    /// The notification outbox, shared with the offload path and the retry loop.
    pub fn outbox(&self) -> Arc<Outbox> {
        self.outbox.clone()
    }

    /// The shared capability cell, for the coordinator supervisor which
    /// reports exactly what the control API serves.
    pub fn capabilities_handle(&self) -> Arc<RwLock<NodeCapabilities>> {
        self.capabilities.clone()
    }

    /// The shared registration flag, owned by the coordinator supervisor.
    pub fn registered_handle(&self) -> Arc<AtomicBool> {
        self.registered.clone()
    }

    pub async fn capabilities(&self) -> NodeCapabilities {
        self.capabilities.read().await.clone()
    }

    pub async fn set_capabilities(&self, capabilities: NodeCapabilities) {
        *self.capabilities.write().await = capabilities;
    }

    pub fn set_registered(&self, registered: bool) {
        self.registered.store(registered, Ordering::Relaxed);
    }

    pub fn registered(&self) -> bool {
        self.registered.load(Ordering::Relaxed)
    }

    pub fn active_tasks(&self) -> u64 {
        lock(&self.active).len() as u64
    }

    /// Newest last.
    pub fn recent(&self) -> Vec<RunRecord> {
        lock(&self.recent).iter().cloned().collect()
    }

    fn begin(&self, record: RunRecord) {
        let mut recent = lock(&self.recent);
        if recent.len() >= RECENT_LIMIT {
            recent.pop_front();
        }
        recent.push_back(record);
    }

    fn finish(&self, task_id: &str, state: &str, exit_code: i32, duration_ms: u64) {
        self.finish_with_output(task_id, state, exit_code, duration_ms, None, None);
    }

    fn finish_with_output(
        &self,
        task_id: &str,
        state: &str,
        exit_code: i32,
        duration_ms: u64,
        stdout: Option<String>,
        stderr: Option<String>,
    ) {
        let mut recent = lock(&self.recent);
        if let Some(record) = recent.iter_mut().rev().find(|r| r.task_id == task_id) {
            record.state = state.to_string();
            record.exit_code = exit_code;
            record.duration_ms = duration_ms;
            if stdout.is_some() {
                record.stdout = stdout;
            }
            if stderr.is_some() {
                record.stderr = stderr;
            }
        }
    }

    fn register_cancel(&self, task_id: &str) -> watch::Receiver<bool> {
        let (tx, rx) = watch::channel(false);
        lock(&self.active).insert(task_id.to_string(), tx);
        rx
    }

    fn clear_cancel(&self, task_id: &str) {
        lock(&self.active).remove(task_id);
    }

    fn cancel(&self, task_id: &str) -> bool {
        // The presence of the entry is what answers "is it running"; a send
        // failure means the receiver is already gone, so the task is finishing
        // either way and the request still succeeded.
        match lock(&self.active).get(task_id) {
            Some(sender) => {
                let _ = sender.send(true);
                true
            }
            None => false,
        }
    }
}

/// A std mutex is used so no guard is ever held across an `await`; poison from a
/// panicking handler must not take the agent down.
fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[derive(Clone)]
pub struct ControlState {
    pub config: Arc<AgentConfig>,
    pub identity: Arc<Identity>,
    pub runtime: Arc<Runtime>,
    /// Client for the room coordinator, or `None` when this device was started
    /// without one. Offloading is the only thing the control API does with it;
    /// the supervisor owns registration.
    pub coordinator: Option<Coordinator>,
    /// Thread-safe admission policy that can be dynamically updated at runtime.
    pub policy: Arc<RwLock<AdmissionPolicy>>,
}

impl ControlState {
    pub fn new(config: Arc<AgentConfig>, identity: Arc<Identity>, runtime: Arc<Runtime>) -> Self {
        // A device with no coordinator cannot offload, and pretending it has
        // one would turn a clear configuration error into a connection refused.
        let coordinator = config
            .coordinator_url
            .as_deref()
            .map(str::trim)
            .filter(|url| !url.is_empty())
            .map(|url| Coordinator::new(crate::config::normalize_coordinator(url), &identity.node_id));
        let policy = Arc::new(RwLock::new(config.policy.clone()));
        Self {
            config,
            identity,
            runtime,
            coordinator,
            policy,
        }
    }
}

// ---------------------------------------------------------------------------
// Wire types
// ---------------------------------------------------------------------------

/// One local run, as seen by `GET /v1/tasks`.
#[derive(Debug, Clone, Serialize)]
pub struct RunRecord {
    pub task_id: String,
    pub name: String,
    pub state: String,
    pub exit_code: i32,
    pub started_ms: i64,
    pub duration_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stdout: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stderr: Option<String>,
}

/// Body of `POST /v1/run`.
///
/// The requirement fields are optional because most callers know nothing about
/// them; when absent the agent uses the documented defaults and says so in the
/// admission reason instead of pretending they were measured.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct RunRequest {
    pub program: String,
    pub args: Vec<String>,
    pub cwd: String,
    pub env: BTreeMap<String, String>,
    pub timeout_ms: Option<u64>,
    pub name: Option<String>,
    /// Declared inputs, staged by the coordinator in Phase 3. Recorded but not
    /// fetched here.
    pub inputs: Vec<String>,
    pub outputs: Vec<String>,
    pub memory_bytes: Option<u64>,
    pub cpu_millis: Option<u64>,
    pub vram_bytes: Option<u64>,
    pub gpu_required: Option<bool>,
}

impl RunRequest {
    fn display_name(&self) -> String {
        match self.name.as_deref() {
            Some(name) if !name.trim().is_empty() => name.trim().to_string(),
            _ => self.program.clone(),
        }
    }
}

// ---------------------------------------------------------------------------
// Admission glue
// ---------------------------------------------------------------------------

/// CPU requirement used when the caller declared none.
pub const DEFAULT_CPU_MILLIS: u64 = 500;
/// Memory requirement used when the caller declared none.
pub const DEFAULT_MEMORY_BYTES: u64 = 256 * 1024 * 1024;

/// A profile plus the list of values that are *declared defaults* rather than
/// caller-supplied numbers.
#[derive(Debug, Clone)]
pub struct PreparedTask {
    pub profile: TaskProfile,
    pub declared_defaults: Vec<&'static str>,
}

impl PreparedTask {
    fn annotate(&self, decision: &mut AdmissionDecision) {
        if self.declared_defaults.is_empty() {
            return;
        }
        decision.reason = format!(
            "{} Requirements were declared defaults ({}) because the caller supplied none.",
            decision.reason.trim_end_matches('.'),
            self.declared_defaults.join(", ")
        );
    }
}

/// Workload type from the program's basename, matching what the daemon's
/// worker would dispatch to.
pub fn workload_type_for(program: &str) -> WorkloadType {
    let lower = program.to_ascii_lowercase();
    let base = lower
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(lower.as_str())
        .trim_end_matches(".exe");
    if base.starts_with("blender") {
        WorkloadType::Render
    } else if base.starts_with("llama") || base.starts_with("ollama") || base.starts_with("vllm") || base.starts_with("prima") {
        WorkloadType::Llm
    } else if base.starts_with("python") || base.starts_with("py") {
        WorkloadType::Python
    } else {
        // ffmpeg and every other native tool take the same path.
        WorkloadType::Native
    }
}

/// Turn a control request into the profile the admission engine consumes.
pub fn build_profile(task_id: &str, req: &RunRequest, node_id: &str, now_ms: i64) -> PreparedTask {
    let mut declared_defaults = Vec::new();

    let cpu_millis = req.cpu_millis.unwrap_or_else(|| {
        declared_defaults.push("cpu 500 m");
        DEFAULT_CPU_MILLIS
    });
    let memory_bytes = req.memory_bytes.unwrap_or_else(|| {
        declared_defaults.push("memory 256 MiB");
        DEFAULT_MEMORY_BYTES
    });

    let requirements = TaskRequirements {
        cpu_millis,
        memory_bytes,
        vram_bytes: req.vram_bytes.unwrap_or(0),
        storage_bytes: 0,
        gpu_required: req.gpu_required.unwrap_or(false),
        gpu_backend: None,
        os_requirements: Vec::new(),
        arch_requirements: Vec::new(),
        runtime_id: None,
        timeout_ms: req.timeout_ms.map(|ms| ms.min(MAX_TIMEOUT_MS)),
    };

    PreparedTask {
        profile: TaskProfile {
            task_id: TaskId(task_id.to_string()),
            cluster_id: ClusterId("local".to_string()),
            submitter_node_id: NodeId(node_id.to_string()),
            workload_type: workload_type_for(&req.program),
            priority: PriorityClass::Normal,
            requirements,
            estimated_local_ms: None,
            estimated_remote_ms: None,
            deadline_ms: None,
            max_retries: 0,
            idempotency_key: None,
            created_at_ms: now_ms,
        },
        declared_defaults,
    }
}

/// Ask the admission engine what to do with this task.
///
/// The mesh-algorithms workstream owns `mesh_algorithms::admission`. Until that
/// module lands, its call is kept behind the `admission-engine` feature and a
/// deterministic local policy check answers instead. Enabling the feature is the
/// whole switch: both paths return the same `AdmissionDecision` type.
pub fn decide(
    policy: &AdmissionPolicy,
    prepared: &PreparedTask,
    caps: &NodeCapabilities,
    active_tasks: u64,
) -> AdmissionDecision {
    let mut decision = decide_unannotated(policy, prepared, caps, active_tasks);
    prepared.annotate(&mut decision);
    decision
}

#[cfg(feature = "admission-engine")]
fn decide_unannotated(
    policy: &AdmissionPolicy,
    prepared: &PreparedTask,
    caps: &NodeCapabilities,
    active_tasks: u64,
) -> AdmissionDecision {
    let ctx = mesh_algorithms::admission::AdmissionContext { active_tasks };
    mesh_algorithms::admission::AdmissionEngine::new(policy.clone())
        .decide(&prepared.profile, caps, &ctx)
}

/// Local policy check, used while the algorithm module is landing. It applies
/// the same reserves the engine will apply, in the same order, so switching
/// implementations cannot silently change behaviour.
#[cfg(not(feature = "admission-engine"))]
fn decide_unannotated(
    policy: &AdmissionPolicy,
    prepared: &PreparedTask,
    caps: &NodeCapabilities,
    active_tasks: u64,
) -> AdmissionDecision {
    let requirements = &prepared.profile.requirements;

    if active_tasks >= policy.max_concurrent_tasks as u64 {
        return AdmissionDecision {
            outcome: AdmissionOutcome::Wait,
            reason: format!(
                "{} local task(s) already running and max_concurrent_tasks is {}",
                active_tasks, policy.max_concurrent_tasks
            ),
            constraint: Some("concurrency".to_string()),
            predicted_speedup: None,
            estimated_local_ms: None,
            limitations: None,
            execution_strategy: None,
        };
    }

    if requirements.gpu_required && caps.gpus.is_empty() {
        return AdmissionDecision::refuse(
            "workload requires a GPU and this node reports none",
        );
    }

    if requirements.vram_bytes > 0 {
        let best_vram_headroom = caps
            .gpus
            .iter()
            .map(|g| g.available_vram_bytes.saturating_sub(policy.reserve_vram_bytes))
            .max()
            .unwrap_or(0);
        if requirements.vram_bytes > best_vram_headroom {
            return AdmissionDecision::offload(
                "vram",
                format!(
                    "needs {} MiB VRAM, {} MiB is free after the {} MiB reserve",
                    mib(requirements.vram_bytes),
                    mib(best_vram_headroom),
                    mib(policy.reserve_vram_bytes),
                ),
            );
        }
    }

    let memory_headroom = caps
        .memory
        .available_bytes
        .saturating_sub(policy.reserve_memory_bytes);
    if requirements.memory_bytes > memory_headroom {
        return AdmissionDecision::offload(
            "memory",
            format!(
                "needs {} MiB, {} MiB is free after the {} MiB reserve",
                mib(requirements.memory_bytes),
                mib(memory_headroom),
                mib(policy.reserve_memory_bytes)
            ),
        );
    }

    let cpu_capacity = (caps.cpu.logical_cores as u64).saturating_mul(1000);
    let cpu_headroom = cpu_capacity
        .saturating_mul((100.0 - policy.reserve_cpu_percent.clamp(0.0, 100.0)) as u64)
        / 100;
    if requirements.cpu_millis > cpu_headroom {
        return AdmissionDecision::offload(
            "cpu",
            format!(
                "needs {} ms of CPU, {} ms is free after the {}% reserve",
                requirements.cpu_millis, cpu_headroom, policy.reserve_cpu_percent
            ),
        );
    }

    if let Some(power) = &caps.power {
        if power.on_battery {
            let percent = power.battery_percent.unwrap_or(100.0);
            if !policy.allow_on_battery {
                return AdmissionDecision {
                    outcome: AdmissionOutcome::Wait,
                    reason: format!(
                        "running on battery ({percent:.0}%) and allow_on_battery is false"
                    ),
                    constraint: Some("power".to_string()),
                    predicted_speedup: None,
                    estimated_local_ms: None,
                    limitations: None,
                    execution_strategy: None,
                };
            }
            if percent < policy.min_battery_percent {
                return AdmissionDecision {
                    outcome: AdmissionOutcome::Wait,
                    reason: format!(
                        "battery at {percent:.0}%, below the {}% floor",
                        policy.min_battery_percent
                    ),
                    constraint: Some("power".to_string()),
                    predicted_speedup: None,
                    estimated_local_ms: None,
                    limitations: None,
                    execution_strategy: None,
                };
            }
        }
    }

    if let Some(thermal) = &caps.thermal {
        if thermal.throttled && !policy.allow_when_throttled {
            return AdmissionDecision::offload(
                "thermal",
                "the CPU/GPU is throttling and allow_when_throttled is false",
            );
        }
        if let Some(max_temp) = thermal.max_temp_c {
            if max_temp > policy.max_thermal_c {
                return AdmissionDecision::offload(
                    "thermal",
                    format!(
                        "{max_temp:.1} C is above the {} C limit",
                        policy.max_thermal_c
                    ),
                );
            }
        }
    }

    AdmissionDecision::local(format!(
        "fits local headroom: needs {} MiB of {} MiB available and {} ms of {} ms CPU",
        mib(requirements.memory_bytes),
        mib(memory_headroom),
        requirements.cpu_millis,
        cpu_headroom
    ))
}

fn mib(bytes: u64) -> u64 {
    bytes / (1024 * 1024)
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

pub fn router(state: ControlState) -> Router {
    Router::new()
        .route("/v1/health", get(health))
        .route("/v1/status", get(status))
        .route("/v1/policy", get(get_policy).put(update_policy))
        .route("/v1/run", post(run))
        .route("/v1/tasks", get(tasks))
        .route("/v1/tasks/:id/cancel", post(cancel_task))
        .route("/v1/tasks/:id/logs", get(task_logs))
        .layer(middleware::from_fn_with_state(
            state.clone(),
            require_control_token,
        ))
        .with_state(state)
}

/// Serve the control API until `shutdown` resolves.
pub async fn serve(state: ControlState, shutdown: watch::Receiver<bool>) -> Result<()> {
    let addr = SocketAddr::from(([127, 0, 0, 1], state.config.control_port));
    let listener = tokio::net::TcpListener::bind(addr)
        .await
        .map_err(|e| anyhow::anyhow!("cannot bind loopback control port {addr}: {e}"))?;
    tracing::info!(
        addr = %listener.local_addr()?,
        "agent control API listening"
    );
    serve_listener(listener, state, shutdown).await
}

/// Same as [`serve`], for a caller that already owns a listener (tests).
pub async fn serve_listener(
    listener: tokio::net::TcpListener,
    state: ControlState,
    mut shutdown: watch::Receiver<bool>,
) -> Result<()> {
    let app = router(state);
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(async move {
        let _ = shutdown.changed().await;
    })
    .await?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

/// Compare two secrets without an early exit, so response timing cannot be used
/// to guess the token byte by byte.
fn constant_time_eq(a: &str, b: &str) -> bool {
    let a = a.as_bytes();
    let b = b.as_bytes();
    let mut diff = (a.len() ^ b.len()) as u8;
    for index in 0..a.len().max(b.len()) {
        let left = a.get(index).copied().unwrap_or(0);
        let right = b.get(index).copied().unwrap_or(0);
        diff |= left ^ right;
    }
    diff == 0
}

fn bearer_token(header_value: &str) -> Option<&str> {
    let (scheme, token) = header_value.split_once(' ')?;
    if !scheme.eq_ignore_ascii_case("bearer") {
        return None;
    }
    let token = token.trim();
    if token.is_empty() {
        None
    } else {
        Some(token)
    }
}

async fn require_control_token(
    State(state): State<ControlState>,
    req: Request<Body>,
    next: Next,
) -> Response {
    // Defence in depth: even if the bind address were changed, a non-loopback
    // peer cannot reach any route.
    if let Some(ConnectInfo(peer)) = req.extensions().get::<ConnectInfo<SocketAddr>>() {
        if !peer.ip().is_loopback() {
            tracing::warn!(peer = %peer, path = %req.uri().path(), "rejected non-loopback control request");
            return (
                StatusCode::FORBIDDEN,
                Json(json!({"ok": false, "error": "control API is loopback only"})),
            )
                .into_response();
        }
    }

    if req.uri().path() == "/v1/health" {
        return next.run(req).await;
    }

    let provided = req
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(bearer_token);

    let authorized = provided
        .map(|token| constant_time_eq(token, &state.identity.control_token))
        .unwrap_or(false);

    if !authorized {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({"ok": false, "error": "missing or invalid control token"})),
        )
            .into_response();
    }

    next.run(req).await
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

async fn health() -> Json<Value> {
    Json(json!({
        "ok": true,
        "service": "mesh-agent",
        "version": env!("CARGO_PKG_VERSION"),
    }))
}

async fn status(State(state): State<ControlState>) -> Json<Value> {
    let capabilities = state.runtime.capabilities().await;
    let policy = state.policy.read().await.clone();
    Json(json!({
        "node_id": state.identity.node_id,
        "display_name": state.config.display_name,
        "coordinator": state.config.coordinator_url,
        "registered": state.runtime.registered(),
        "capabilities": capabilities,
        "policy": policy,
        "active_tasks": state.runtime.active_tasks(),
        "control_port": state.config.control_port,
    }))
}

async fn get_policy(State(state): State<ControlState>) -> Json<AdmissionPolicy> {
    let policy = state.policy.read().await.clone();
    Json(policy)
}

async fn update_policy(
    State(state): State<ControlState>,
    Json(body): Json<Value>,
) -> Response {
    let obj = if let Some(p) = body.get("policy").and_then(|v| v.as_object()) {
        p
    } else if let Some(o) = body.as_object() {
        o
    } else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"ok": false, "error": "expected JSON object"})),
        )
            .into_response();
    };

    let mut current = state.policy.read().await.clone();

    if let Some(v) = obj.get("reserve_cpu_percent").and_then(|v| v.as_f64()) {
        current.reserve_cpu_percent = (v as f32).clamp(0.0, 100.0);
    }
    if let Some(v) = obj.get("reserve_memory_bytes").and_then(|v| v.as_u64()) {
        current.reserve_memory_bytes = v;
    }
    if let Some(v) = obj.get("reserve_vram_bytes").and_then(|v| v.as_u64()) {
        current.reserve_vram_bytes = v;
    }
    if let Some(v) = obj.get("reserve_storage_bytes").and_then(|v| v.as_u64()) {
        current.reserve_storage_bytes = v;
    }
    if let Some(v) = obj.get("max_concurrent_tasks").and_then(|v| v.as_u64()) {
        current.max_concurrent_tasks = v as u32;
    }
    if let Some(v) = obj.get("min_speedup").and_then(|v| v.as_f64()) {
        current.min_speedup = v as f32;
    }
    if let Some(v) = obj.get("min_battery_percent").and_then(|v| v.as_f64()) {
        current.min_battery_percent = v as f32;
    }
    if let Some(v) = obj.get("allow_on_battery").and_then(|v| v.as_bool()) {
        current.allow_on_battery = v;
    }
    if let Some(v) = obj.get("max_thermal_c").and_then(|v| v.as_f64()) {
        current.max_thermal_c = v as f32;
    }
    if let Some(v) = obj.get("allow_when_throttled").and_then(|v| v.as_bool()) {
        current.allow_when_throttled = v;
    }

    *state.policy.write().await = current.clone();

    if let Err(e) = AgentConfig::persist_policy(&state.config.data_dir, &current) {
        tracing::error!(error = %e, "failed to persist policy to agent.json");
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({"ok": false, "error": format!("persisting policy: {e}")})),
        )
            .into_response();
    }

    Json(current).into_response()
}

async fn tasks(State(state): State<ControlState>) -> Json<Value> {
    Json(json!(state.runtime.recent()))
}

async fn cancel_task(
    State(state): State<ControlState>,
    UrlPath(task_id): UrlPath<String>,
) -> Response {
    if state.runtime.cancel(&task_id) {
        tracing::info!(task = %task_id, "cancel requested");
        Json(json!({"ok": true})).into_response()
    } else {
        (
            StatusCode::NOT_FOUND,
            Json(json!({"ok": false, "error": "no such running task"})),
        )
            .into_response()
    }
}

async fn task_logs(
    State(state): State<ControlState>,
    UrlPath(id): UrlPath<String>,
) -> Response {
    let local = {
        let recent = lock(&state.runtime.recent);
        recent
            .iter()
            .rev()
            .find(|r| r.task_id == id)
            .map(|r| (r.stdout.clone(), r.stderr.clone()))
    };

    if let Some((stdout, stderr)) = local {
        return Json(json!({
            "task_id": id,
            "stdout": stdout.unwrap_or_default(),
            "stderr": stderr.unwrap_or_default(),
        }))
        .into_response();
    }

    if let Some(coordinator) = &state.coordinator {
        if let Ok(snapshot) = coordinator.task_snapshot(&id).await {
            let stdout = snapshot
                .result
                .as_ref()
                .and_then(|r| r.get("stdout"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let stderr = snapshot
                .result
                .as_ref()
                .and_then(|r| r.get("stderr"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            return Json(json!({
                "task_id": id,
                "stdout": stdout,
                "stderr": stderr,
            }))
            .into_response();
        }
    }

    (
        StatusCode::NOT_FOUND,
        Json(json!({"ok": false, "error": "task not found"})),
    )
        .into_response()
}

async fn run(State(state): State<ControlState>, Json(request): Json<RunRequest>) -> Response {
    if let Err(error) = validate(&request) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"ok": false, "error": error})),
        )
            .into_response();
    }

    let task_id = format!("t-{}", uuid::Uuid::new_v4().simple());
    let (tx, rx) = mpsc::channel::<Bytes>(EVENT_BUFFER);

    let worker = Execution {
        state: state.clone(),
        task_id: task_id.clone(),
        request,
    };
    tokio::spawn(async move { worker.execute(tx).await });

    // One JSON object per line, streamed as the child produces it.
    let stream = ReceiverStream::new(rx).map(|chunk| Ok::<Bytes, std::io::Error>(chunk));
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "application/x-ndjson")
        .header(header::CACHE_CONTROL, "no-store")
        .body(Body::from_stream(stream))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

fn validate(request: &RunRequest) -> std::result::Result<(), String> {
    if request.program.trim().is_empty() {
        return Err("program is required".to_string());
    }
    if request.program.contains('\0') || request.args.iter().any(|a| a.contains('\0')) {
        return Err("program and args must not contain NUL".to_string());
    }
    if request.cwd.trim().is_empty() {
        return Err("cwd is required".to_string());
    }
    Ok(())
}

struct Execution {
    state: ControlState,
    task_id: String,
    request: RunRequest,
}

impl Execution {
    async fn execute(self, tx: mpsc::Sender<Bytes>) {
        let Execution {
            state,
            task_id,
            request,
        } = self;
        let runtime = state.runtime.clone();
        let started_at = Instant::now();
        let now_ms = chrono::Utc::now().timestamp_millis();

        let prepared = build_profile(&task_id, &request, &state.identity.node_id, now_ms);
        let capabilities = runtime.capabilities().await;
        let active = runtime.active_tasks();
        let policy = state.policy.read().await.clone();
        let decision = decide(&policy, &prepared, &capabilities, active);

        // The decision is part of the record, not just the stream: an operator
        // must be able to explain later why a task did or did not run here.
        tracing::info!(
            task = %task_id,
            program = %request.program,
            workload = ?prepared.profile.workload_type,
            outcome = ?decision.outcome,
            constraint = ?decision.constraint,
            active,
            reason = %decision.reason,
            "admission decision"
        );

        let record = RunRecord {
            task_id: task_id.clone(),
            name: request.display_name(),
            state: "admitted".to_string(),
            exit_code: -1,
            started_ms: now_ms,
            duration_ms: 0,
            stdout: None,
            stderr: None,
        };
        runtime.begin(record);

        if !send_event(
            &tx,
            json!({
                "event": "admission",
                "task_id": task_id,
                "outcome": decision.outcome,
                "reason": decision.reason,
                "constraint": decision.constraint,
            }),
        )
        .await
        {
            runtime.finish(&task_id, "abandoned", -1, 0);
            return;
        }

        match decision.outcome {
            AdmissionOutcome::RunLocal | AdmissionOutcome::Conditional => {}
            AdmissionOutcome::Refuse => {
                tracing::warn!(task = %task_id, "refused: {}", decision.reason);
                runtime.finish(&task_id, "refused", -1, 0);
                let _ = send_event(
                    &tx,
                    json!({"event": "failed", "error": decision.reason}),
                )
                .await;
                return;
            }
            AdmissionOutcome::Offload => {
                // The origin cannot run this. Hand it to the mesh and wait for
                // the result to come home; the notification is the one thing a
                // person sees, and it is emitted exactly once, at the end.
                let Some(coordinator) = state.coordinator.clone() else {
                    runtime.finish(&task_id, "failed", -1, 0);
                    let _ = send_event(
                        &tx,
                        json!({
                            "event": "failed",
                            "error": "this device has no coordinator configured, so the task cannot be offloaded",
                        }),
                    )
                    .await;
                    return;
                };
                runtime.finish(&task_id, "offloading", -1, 0);
                let cancel = runtime.register_cancel(&task_id);

                let plan = match offload::prepare(
                    &state.config,
                    &task_id,
                    &request,
                    &prepared,
                    &decision,
                ) {
                    Ok(plan) => plan,
                    Err(error) => {
                        runtime.clear_cancel(&task_id);
                        runtime.finish(&task_id, "failed", -1, 0);
                        let _ = send_event(
                            &tx,
                            json!({"event": "failed", "error": format!("{error:#}")}),
                        )
                        .await;
                        return;
                    }
                };

                let job = offload::OffloadJob {
                    coordinator,
                    config: state.config.clone(),
                    task_id: task_id.clone(),
                    cwd: std::path::PathBuf::from(&request.cwd),
                    plan,
                    decision: decision.clone(),
                };
                let report =
                    offload::execute(job, tx.clone(), cancel, runtime.outbox()).await;
                runtime.clear_cancel(&task_id);

                let frame = match report.state.as_str() {
                    "restored" | "completed" => json!({
                        "event": "finished",
                        "exit_code": 0,
                        "duration_ms": report.latency_ms,
                        "cancelled": false,
                        "remote_task_id": report.remote_task_id,
                        "device": report.device,
                    }),
                    "cancelled" => json!({
                        "event": "finished",
                        "exit_code": -1,
                        "duration_ms": report.latency_ms,
                        "cancelled": true,
                        "remote_task_id": report.remote_task_id,
                        "device": report.device,
                    }),
                    _ => json!({
                        "event": "failed",
                        "error": report
                            .error
                            .clone()
                            .unwrap_or_else(|| "the remote task failed".to_string()),
                        "remote_task_id": report.remote_task_id,
                        "device": report.device,
                    }),
                };
                let _ = send_event(&tx, frame).await;

                let state_name = match report.state.as_str() {
                    "restored" | "completed" => "restored",
                    "cancelled" => "cancelled",
                    _ => "failed",
                };
                let exit_code = if report.succeeded() { 0 } else { -1 };
                runtime.finish_with_output(
                    &task_id,
                    state_name,
                    exit_code,
                    report.latency_ms,
                    report.stdout.clone(),
                    report.stderr.clone(),
                );
                tracing::info!(
                    task = %task_id,
                    remote = %report.remote_task_id,
                    state = state_name,
                    device = ?report.device,
                    bytes_in = report.bytes_in,
                    bytes_out = report.bytes_out,
                    latency_ms = report.latency_ms,
                    "offload finished"
                );
                return;
            }
            AdmissionOutcome::Wait => {
                tracing::warn!(task = %task_id, "deferred: {}", decision.reason);
                runtime.finish(&task_id, "deferred", -1, 0);
                let _ = send_event(
                    &tx,
                    json!({"event": "failed", "error": format!("admission wait: {}", decision.reason)}),
                )
                .await;
                return;
            }
        }

        let cancel = runtime.register_cancel(&task_id);
        runtime.finish(&task_id, "running", -1, 0);

        let spec = LocalSpec {
            program: request.program.clone(),
            args: request.args.clone(),
            cwd: std::path::PathBuf::from(&request.cwd),
            env: request.env.clone(),
            timeout_ms: request.timeout_ms.map(|ms| ms.min(MAX_TIMEOUT_MS)),
        };

        let (events_tx, mut events_rx) = mpsc::channel::<LocalEvent>(256);
        let runner = tokio::spawn(local::run(spec, events_tx, cancel));

        let mut stdout_buf = String::new();
        let mut stderr_buf = String::new();
        let mut terminal_sent = false;
        while let Some(event) = events_rx.recv().await {
            let frame = match event {
                LocalEvent::Started { pid } => json!({"event": "started", "pid": pid}),
                LocalEvent::Stdout(line) => {
                    if stdout_buf.len() < 1024 * 1024 {
                        stdout_buf.push_str(&line);
                        stdout_buf.push('\n');
                    }
                    json!({"event": "stdout", "line": line})
                }
                LocalEvent::Stderr(line) => {
                    if stderr_buf.len() < 1024 * 1024 {
                        stderr_buf.push_str(&line);
                        stderr_buf.push('\n');
                    }
                    json!({"event": "stderr", "line": line})
                }
                LocalEvent::Exited {
                    exit_code,
                    duration_ms,
                } => {
                    terminal_sent = true;
                    json!({
                        "event": "finished",
                        "exit_code": exit_code,
                        "duration_ms": duration_ms,
                        "cancelled": false,
                    })
                }
                LocalEvent::Cancelled => {
                    terminal_sent = true;
                    json!({
                        "event": "finished",
                        "exit_code": -1,
                        "duration_ms": started_at.elapsed().as_millis() as u64,
                        "cancelled": true,
                    })
                }
                LocalEvent::Failed { error } => {
                    terminal_sent = true;
                    json!({"event": "failed", "error": error})
                }
            };

            if !send_event(&tx, frame).await {
                // The client hung up: stop the work instead of letting it run
                // with nobody watching the output.
                runtime.cancel(&task_id);
                tracing::info!(task = %task_id, "control client disconnected; cancelling");
                break;
            }
        }

        let outcome = match runner.await {
            Ok(outcome) => outcome,
            Err(e) => {
                tracing::error!(task = %task_id, "executor task failed: {e}");
                local::LocalOutcome::failed(format!("executor failed: {e}"))
            }
        };
        runtime.clear_cancel(&task_id);

        if !terminal_sent {
            // The event channel closed without a terminal frame; report the real
            // reason rather than leaving the stream half-finished.
            let error = outcome
                .error
                .clone()
                .unwrap_or_else(|| "task ended without a terminal event".to_string());
            let _ = send_event(&tx, json!({"event": "failed", "error": error})).await;
        }

        let state_name = if outcome.cancelled {
            "cancelled"
        } else if outcome.exit_code == 0 {
            "finished"
        } else {
            "failed"
        };
        runtime.finish_with_output(
            &task_id,
            state_name,
            outcome.exit_code,
            outcome.duration_ms,
            if stdout_buf.is_empty() { None } else { Some(stdout_buf) },
            if stderr_buf.is_empty() { None } else { Some(stderr_buf) },
        );
        tracing::info!(
            task = %task_id,
            state = state_name,
            exit_code = outcome.exit_code,
            duration_ms = outcome.duration_ms,
            stdout_bytes = outcome.stdout_bytes,
            stderr_bytes = outcome.stderr_bytes,
            "local task finished"
        );
    }
}

/// Serialize one NDJSON frame. Returns false when the receiver is gone.
pub(crate) async fn send_event(tx: &mpsc::Sender<Bytes>, value: Value) -> bool {
    let mut line = match serde_json::to_vec(&value) {
        Ok(bytes) => bytes,
        Err(e) => {
            tracing::error!("cannot serialize stream event: {e}");
            return true; // do not tear down the stream for one bad frame
        }
    };
    line.push(b'\n');
    tx.send(Bytes::from(line)).await.is_ok()
}

/// Capability fixture used by tests and as the pre-telemetry placeholder.
/// Values are a plain enumeration of a small machine, not a measurement.
pub fn placeholder_capabilities() -> NodeCapabilities {
    NodeCapabilities {
        cpu: CpuResources {
            logical_cores: 4,
            physical_cores: 2,
            available_millis: 4_000,
            ..Default::default()
        },
        memory: MemoryResources {
            total_bytes: 8 * 1024 * 1024 * 1024,
            available_bytes: 4 * 1024 * 1024 * 1024,
            ..Default::default()
        },
        ..Default::default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    // -----------------------------------------------------------------
    // Admission
    // -----------------------------------------------------------------

    fn request(program: &str) -> RunRequest {
        RunRequest {
            program: program.to_string(),
            args: Vec::new(),
            cwd: std::env::temp_dir().display().to_string(),
            ..Default::default()
        }
    }

    fn caps_with(memory_available: u64) -> NodeCapabilities {
        let mut caps = placeholder_capabilities();
        caps.memory.available_bytes = memory_available;
        caps
    }

    #[test]
    fn workload_type_comes_from_the_program_basename() {
        assert_eq!(workload_type_for(r"C:\Program Files\Blender\blender.exe"), WorkloadType::Render);
        assert_eq!(workload_type_for("/usr/bin/python3.12"), WorkloadType::Python);
        assert_eq!(workload_type_for("ffmpeg"), WorkloadType::Native);
        assert_eq!(workload_type_for("py.exe"), WorkloadType::Python);
    }

    #[test]
    fn absent_requirements_are_declared_defaults_in_the_reason() {
        let prepared = build_profile("t-1", &request("echo"), "node-1", 0);
        assert_eq!(prepared.profile.requirements.cpu_millis, DEFAULT_CPU_MILLIS);
        assert_eq!(
            prepared.profile.requirements.memory_bytes,
            DEFAULT_MEMORY_BYTES
        );
        assert_eq!(prepared.declared_defaults.len(), 2);
        assert!(prepared.declared_defaults[0].contains("cpu"));

        let decision = decide(
            &AdmissionPolicy::default(),
            &prepared,
            &caps_with(4 * 1024 * 1024 * 1024),
            0,
        );
        assert_eq!(decision.outcome, AdmissionOutcome::RunLocal);
        assert!(
            decision.reason.contains("declared defaults"),
            "{}",
            decision.reason
        );
    }

    #[test]
    fn caller_supplied_requirements_are_not_called_defaults() {
        let mut req = request("echo");
        req.cpu_millis = Some(1000);
        req.memory_bytes = Some(1024 * 1024 * 1024);
        let prepared = build_profile("t-1", &req, "node-1", 0);
        assert!(prepared.declared_defaults.is_empty());
        let decision = decide(
            &AdmissionPolicy::default(),
            &prepared,
            &caps_with(4 * 1024 * 1024 * 1024),
            0,
        );
        assert!(!decision.reason.contains("declared defaults"));
    }

    #[test]
    fn memory_pressure_offloads_with_the_memory_constraint() {
        let mut req = request("blender");
        req.memory_bytes = Some(12 * 1024 * 1024 * 1024);
        let prepared = build_profile("t-1", &req, "node-1", 0);
        let decision = decide(
            &AdmissionPolicy::default(),
            &prepared,
            &caps_with(4 * 1024 * 1024 * 1024),
            0,
        );
        assert_eq!(decision.outcome, AdmissionOutcome::Offload);
        assert_eq!(decision.constraint.as_deref(), Some("memory"));
    }

    #[test]
    fn concurrency_limit_waits() {
        let prepared = build_profile("t-1", &request("echo"), "node-1", 0);
        let policy = AdmissionPolicy {
            max_concurrent_tasks: 1,
            ..AdmissionPolicy::default()
        };
        let decision = decide(
            &policy,
            &prepared,
            &caps_with(4 * 1024 * 1024 * 1024),
            1,
        );
        assert_eq!(decision.outcome, AdmissionOutcome::Wait);
        assert_eq!(decision.constraint.as_deref(), Some("concurrency"));
    }

    #[test]
    fn gpu_requirement_without_a_gpu_is_refused() {
        let mut req = request("python");
        req.gpu_required = Some(true);
        let prepared = build_profile("t-1", &req, "node-1", 0);
        let decision = decide(
            &AdmissionPolicy::default(),
            &prepared,
            &caps_with(4 * 1024 * 1024 * 1024),
            0,
        );
        assert_eq!(decision.outcome, AdmissionOutcome::Refuse);
    }

    // -----------------------------------------------------------------
    // Control API
    // -----------------------------------------------------------------

    struct TestServerGuard {
        handle: tokio::task::JoinHandle<()>,
        // Kept alive so the server never sees an early shutdown.
        _shutdown: watch::Sender<bool>,
    }

    async fn start_server_with_dir(data_dir: std::path::PathBuf) -> (String, ControlState, TestServerGuard) {
        let mut config = AgentConfig::default();
        config.data_dir = data_dir;
        // A free port, then the real router bound to it: the test exercises the
        // same middleware and connect-info path as production.
        let probe = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = probe.local_addr().unwrap().port();
        drop(probe);
        config.control_port = port;

        let identity = Identity {
            node_id: "node-test".to_string(),
            control_token: "test-token-123".to_string(),
        };
        let state = ControlState::new(
            Arc::new(config),
            Arc::new(identity),
            Arc::new(Runtime::new(placeholder_capabilities())),
        );

        let listener = tokio::net::TcpListener::bind(("127.0.0.1", port))
            .await
            .unwrap();
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let serve_state = state.clone();
        let handle = tokio::spawn(async move {
            let _ = serve_listener(listener, serve_state, shutdown_rx).await;
        });
        let base = format!("http://127.0.0.1:{port}");
        (
            base,
            state,
            TestServerGuard {
                handle,
                _shutdown: shutdown_tx,
            },
        )
    }

    async fn start_server() -> (String, ControlState, TestServerGuard) {
        start_server_with_dir(std::env::temp_dir()).await
    }

    impl Drop for TestServerGuard {
        fn drop(&mut self) {
            self.handle.abort();
        }
    }

    fn client() -> reqwest::Client {
        reqwest::Client::builder()
            .timeout(Duration::from_secs(60))
            .build()
            .unwrap()
    }

    #[tokio::test]
    async fn health_is_open_and_every_other_route_needs_the_token() {
        let (base, _state, _guard) = start_server().await;
        let http = client();

        let health: Value = http
            .get(format!("{base}/v1/health"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(health["ok"], json!(true));
        assert_eq!(health["service"], json!("mesh-agent"));

        let unauthorized = http
            .get(format!("{base}/v1/status"))
            .send()
            .await
            .unwrap();
        assert_eq!(unauthorized.status(), StatusCode::UNAUTHORIZED);

        let wrong = http
            .get(format!("{base}/v1/status"))
            .bearer_auth("not-the-token")
            .send()
            .await
            .unwrap();
        assert_eq!(wrong.status(), StatusCode::UNAUTHORIZED);

        let ok = http
            .get(format!("{base}/v1/status"))
            .bearer_auth("test-token-123")
            .send()
            .await
            .unwrap();
        assert_eq!(ok.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn status_reports_the_documented_keys() {
        let (base, _state, _guard) = start_server().await;
        let body: Value = client()
            .get(format!("{base}/v1/status"))
            .bearer_auth("test-token-123")
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();

        for key in [
            "node_id",
            "display_name",
            "coordinator",
            "registered",
            "capabilities",
            "policy",
            "active_tasks",
            "control_port",
        ] {
            assert!(body.get(key).is_some(), "missing {key} in {body}");
        }
        assert_eq!(body["node_id"], json!("node-test"));
        assert_eq!(body["active_tasks"], json!(0));
        assert!(body["capabilities"]["memory"]["available_bytes"].is_number());
        assert!(body["policy"]["max_concurrent_tasks"].is_number());
    }

    #[tokio::test]
    async fn run_streams_ndjson_ending_with_finished() {
        let (base, _state, _guard) = start_server().await;
        let mut request = request(if cfg!(windows) { "cmd" } else { "sh" });
        request.args = if cfg!(windows) {
            vec!["/C".into(), "echo".into(), "hello-mesh".into()]
        } else {
            vec!["-c".into(), "echo hello-mesh".into()]
        };
        request.timeout_ms = Some(20_000);

        let response = client()
            .post(format!("{base}/v1/run"))
            .bearer_auth("test-token-123")
            .json(&request)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response
                .headers()
                .get(header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok()),
            Some("application/x-ndjson")
        );

        let body = response.text().await.unwrap();
        let frames: Vec<Value> = body
            .lines()
            .filter(|line| !line.trim().is_empty())
            .map(|line| serde_json::from_str(line).expect("every line is one JSON object"))
            .collect();

        assert_eq!(frames[0]["event"], json!("admission"));
        assert_eq!(frames[0]["outcome"], json!("run_local"));
        assert_eq!(frames[1]["event"], json!("started"));
        assert!(frames
            .iter()
            .any(|f| f["event"] == json!("stdout")
                && f["line"].as_str().unwrap_or_default().contains("hello-mesh")));
        let last = frames.last().unwrap();
        assert_eq!(last["event"], json!("finished"));
        assert_eq!(last["exit_code"], json!(0));
        assert_eq!(last["cancelled"], json!(false));
        assert!(frames.iter().filter(|f| f["event"] == json!("finished")).count() == 1);

        let task_id = frames[0]["task_id"].as_str().unwrap();
        let logs: Value = client()
            .get(format!("{base}/v1/tasks/{task_id}/logs"))
            .bearer_auth("test-token-123")
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert!(logs["stdout"].as_str().unwrap().contains("hello-mesh"));
    }

    #[tokio::test]
    async fn cancel_stops_a_running_task() {
        let (base, _state, _guard) = start_server().await;
        let mut request = request(if cfg!(windows) { "cmd" } else { "sh" });
        request.args = if cfg!(windows) {
            vec![
                "/C".into(),
                "ping -n 60 127.0.0.1 > NUL".into(),
            ]
        } else {
            vec!["-c".into(), "sleep 60".into()]
        };
        request.timeout_ms = Some(30_000);

        let mut response = client()
            .post(format!("{base}/v1/run"))
            .bearer_auth("test-token-123")
            .json(&request)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);

        // Read until the task says it started, then cancel it by id.
        let mut seen = String::new();
        let mut task_id = None;
        while let Some(chunk) = response.chunk().await.unwrap() {
            seen.push_str(&String::from_utf8_lossy(&chunk));
            if seen.contains("\"started\"") {
                task_id = Some(
                    client()
                        .get(format!("{base}/v1/tasks"))
                        .bearer_auth("test-token-123")
                        .send()
                        .await
                        .unwrap()
                        .json::<Value>()
                        .await
                        .unwrap()[0]["task_id"]
                        .as_str()
                        .unwrap()
                        .to_string(),
                );
                break;
            }
        }
        let task_id = task_id.expect("task started");

        let cancelled = client()
            .post(format!("{base}/v1/tasks/{task_id}/cancel"))
            .bearer_auth("test-token-123")
            .send()
            .await
            .unwrap();
        assert_eq!(cancelled.status(), StatusCode::OK);
        assert_eq!(cancelled.json::<Value>().await.unwrap()["ok"], json!(true));

        while let Some(chunk) = response.chunk().await.unwrap() {
            seen.push_str(&String::from_utf8_lossy(&chunk));
        }
        let last_line = seen
            .lines()
            .filter(|line| !line.trim().is_empty())
            .last()
            .unwrap();
        let last: Value = serde_json::from_str(last_line).unwrap();
        assert_eq!(last["event"], json!("finished"));
        assert_eq!(last["cancelled"], json!(true));

        // A second cancel is a 404: the task is no longer running.
        let again = client()
            .post(format!("{base}/v1/tasks/{task_id}/cancel"))
            .bearer_auth("test-token-123")
            .send()
            .await
            .unwrap();
        assert_eq!(again.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn refused_tasks_fail_and_an_unconfigured_offload_is_named() {
        let (base, state, _guard) = start_server().await;

        // Force an offload by shrinking the machine under the task's feet.
        let mut caps = placeholder_capabilities();
        caps.memory.available_bytes = 64 * 1024 * 1024;
        state.runtime.set_capabilities(caps).await;

        let mut oversized = request(if cfg!(windows) { "cmd" } else { "sh" });
        oversized.args = vec![if cfg!(windows) { "/C" } else { "-c" }.into(), "echo x".into()];
        oversized.memory_bytes = Some(2 * 1024 * 1024 * 1024);

        let body = client()
            .post(format!("{base}/v1/run"))
            .bearer_auth("test-token-123")
            .json(&oversized)
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        let frames: Vec<Value> = body
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        // The admission frame names the decision and the task, so a caller can
        // follow the work after it leaves this device.
        assert_eq!(frames[0]["outcome"], json!("offload"));
        assert!(!frames[0]["task_id"].as_str().unwrap_or("").is_empty());
        let last = frames.last().unwrap();
        assert_eq!(last["event"], json!("failed"));
        // This test server has no coordinator, so the failure must say exactly
        // that instead of claiming the work was handed over.
        assert!(
            last["error"]
                .as_str()
                .unwrap()
                .contains("no coordinator configured"),
            "{last}"
        );

        // And a refused task carries the plain reason, not an offload prefix.
        let mut refused = request("python3");
        refused.gpu_required = Some(true);
        let body = client()
            .post(format!("{base}/v1/run"))
            .bearer_auth("test-token-123")
            .json(&refused)
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        let frames: Vec<Value> = body
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(frames[0]["outcome"], json!("refuse"));
        assert_eq!(frames.last().unwrap()["event"], json!("failed"));
        assert!(!frames
            .last()
            .unwrap()["error"]
            .as_str()
            .unwrap()
            .starts_with("offload unavailable"));
    }

    #[tokio::test]
    async fn tasks_lists_recent_runs_with_the_documented_fields() {
        let (base, _state, _guard) = start_server().await;
        let mut request = request(if cfg!(windows) { "cmd" } else { "sh" });
        request.args = if cfg!(windows) {
            vec!["/C".into(), "echo".into(), "listed".into()]
        } else {
            vec!["-c".into(), "echo listed".into()]
        };
        request.name = Some("listed-task".into());

        let _ = client()
            .post(format!("{base}/v1/run"))
            .bearer_auth("test-token-123")
            .json(&request)
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();

        let records: Vec<Value> = client()
            .get(format!("{base}/v1/tasks"))
            .bearer_auth("test-token-123")
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(records.len(), 1);
        for key in [
            "task_id",
            "name",
            "state",
            "exit_code",
            "started_ms",
            "duration_ms",
        ] {
            assert!(records[0].get(key).is_some(), "missing {key}");
        }
        assert_eq!(records[0]["name"], json!("listed-task"));
        assert_eq!(records[0]["state"], json!("finished"));
        assert_eq!(records[0]["exit_code"], json!(0));
    }

    #[test]
    fn bearer_parsing_is_case_insensitive_and_strict() {
        assert_eq!(bearer_token("Bearer abc"), Some("abc"));
        assert_eq!(bearer_token("bearer abc"), Some("abc"));
        assert_eq!(bearer_token("Basic abc"), None);
        assert_eq!(bearer_token("Bearer "), None);
        assert!(!constant_time_eq("abc", "abd"));
        assert!(!constant_time_eq("abc", "abcd"));
        assert!(constant_time_eq("same", "same"));
    }
}
