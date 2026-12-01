//! Agent runtime configuration.
//!
//! Two sources, in increasing precedence:
//!
//! 1. `<data_dir>/agent.json` — the file the agent writes on first start and
//!    reads on every start after that (see [`AgentConfig::load`]).
//! 2. `MESH_AGENT_DATA_DIR` / `MESH_COORDINATOR` and the CLI flags, applied by
//!    [`crate::main`]. Nothing else is read from the environment.
//!
//! `config/agent.toml` at the repository root is a *documented example*: copy it
//! to `<data_dir>/agent.json` (converting the TOML to JSON) or use it as a
//! reference for the numbers. The agent itself never parses TOML — keeping one
//! format for the file it writes and reads means a hand-edited file cannot drift
//! into a dialect the agent cannot round-trip.

use std::path::PathBuf;

use anyhow::{Context, Result};
use mesh_types::{AdmissionPolicy, DonationPolicy};
use serde::{Deserialize, Serialize};

use crate::restore::ConflictPolicy;

/// Default loopback control port. Fixed, not `0`: `mesh run` and the desktop
/// shell must be able to find the agent without a discovery round-trip.
pub const DEFAULT_CONTROL_PORT: u16 = 9797;

/// Default budget for the files an offload stages. Large enough for a video or
/// a Blender scene, small enough that a misconfigured `--inputs` cannot try to
/// push a whole home directory through the coordinator.
pub const DEFAULT_MAX_CAPTURE_BYTES: u64 = 2 * 1024 * 1024 * 1024;

/// Agent runtime configuration. Defaults are safe: the control API binds to
/// loopback only and remote work is accepted only when the donation policy
/// allows it.
#[derive(Debug, Clone)]
pub struct AgentConfig {
    /// Room coordinator, e.g. `http://127.0.0.1:8080`. `None` means this agent
    /// is running in standalone mode and never offloads.
    pub coordinator_url: Option<String>,
    /// Directory holding identity, journals, staging and logs.
    pub data_dir: PathBuf,
    pub display_name: String,
    /// Loopback control port used by `mesh run` and the desktop app.
    pub control_port: u16,
    /// Accept work from other origins on this device.
    pub accept_remote_work: bool,
    /// Run the local worker loop even when a coordinator is configured.
    pub run_worker_loop: bool,
    /// What this origin admits to run locally.
    pub policy: AdmissionPolicy,
    /// What this device donates to other origins.
    pub donation: DonationPolicy,
    /// Largest workspace capture an offload may stage, in bytes. Oversized
    /// captures fail with an error that names the cap instead of silently
    /// sending a subset of the tree.
    pub max_capture_bytes: u64,
    /// What to do when a restored file already exists with different content.
    /// `refuse` is the default: nothing is overwritten behind the caller.
    pub restore_conflict: ConflictPolicy,
}

/// The persisted subset. `data_dir` is deliberately absent: it is what selects
/// the file in the first place, so storing it would make a relocated data
/// directory contradict its own contents.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
struct AgentFile {
    coordinator_url: Option<String>,
    display_name: String,
    control_port: u16,
    accept_remote_work: bool,
    run_worker_loop: bool,
    policy: AdmissionPolicy,
    donation: DonationPolicy,
    max_capture_bytes: u64,
    restore_conflict: ConflictPolicy,
}

impl Default for AgentFile {
    fn default() -> Self {
        let config = AgentConfig::default();
        Self::from_config(&config)
    }
}

impl AgentFile {
    fn from_config(config: &AgentConfig) -> Self {
        Self {
            coordinator_url: config.coordinator_url.clone(),
            display_name: config.display_name.clone(),
            control_port: config.control_port,
            accept_remote_work: config.accept_remote_work,
            run_worker_loop: config.run_worker_loop,
            policy: config.policy.clone(),
            donation: config.donation.clone(),
            max_capture_bytes: config.max_capture_bytes,
            restore_conflict: config.restore_conflict,
        }
    }

    fn into_config(self, data_dir: PathBuf) -> AgentConfig {
        AgentConfig {
            coordinator_url: self.coordinator_url.map(normalize_coordinator),
            display_name: non_empty(self.display_name, hostname_or("mesh-node")),
            control_port: if self.control_port == 0 {
                DEFAULT_CONTROL_PORT
            } else {
                self.control_port
            },
            accept_remote_work: self.accept_remote_work,
            run_worker_loop: self.run_worker_loop,
            policy: self.policy,
            donation: self.donation,
            max_capture_bytes: if self.max_capture_bytes == 0 {
                DEFAULT_MAX_CAPTURE_BYTES
            } else {
                self.max_capture_bytes
            },
            restore_conflict: self.restore_conflict,
            data_dir,
        }
    }
}

impl AgentConfig {
    pub fn data_dir(&self) -> &PathBuf {
        &self.data_dir
    }

    /// Path of the persisted configuration inside `data_dir`.
    pub fn path(data_dir: &std::path::Path) -> PathBuf {
        data_dir.join("agent.json")
    }

    /// Durable notification outbox. It sits beside the identity rather than in
    /// the coordinator's database because the origin agent owns the
    /// notification, and it must survive the coordinator being unreachable.
    pub fn outbox_path(&self) -> PathBuf {
        self.data_dir.join("notifications.sqlite")
    }

    /// Where a remote task's files are staged before they are verified and
    /// restored. One directory per remote task, never reused.
    pub fn staging_root(&self) -> PathBuf {
        self.data_dir.join("staging")
    }

    /// Read `<data_dir>/agent.json`, creating it with defaults when absent.
    ///
    /// A corrupt file is an error, not a silent reset: overwriting an operator's
    /// policy with defaults would quietly start donating a machine that had been
    /// configured not to.
    pub fn load(data_dir: PathBuf) -> Result<Self> {
        std::fs::create_dir_all(&data_dir)
            .with_context(|| format!("creating {}", data_dir.display()))?;
        let path = Self::path(&data_dir);

        let config = match std::fs::read_to_string(&path) {
            Ok(raw) => serde_json::from_str::<AgentFile>(&raw)
                .with_context(|| format!("parsing {}", path.display()))?
                .into_config(data_dir.clone()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                let config = AgentConfig {
                    data_dir: data_dir.clone(),
                    ..AgentConfig::default()
                };
                config.save()?;
                tracing::info!(path = %path.display(), "wrote default agent configuration");
                return Ok(config);
            }
            Err(e) => return Err(e).with_context(|| format!("reading {}", path.display())),
        };

        Ok(config)
    }

    /// Write the current configuration to `<data_dir>/agent.json`.
    pub fn save(&self) -> Result<()> {
        std::fs::create_dir_all(&self.data_dir)
            .with_context(|| format!("creating {}", self.data_dir.display()))?;
        let path = Self::path(&self.data_dir);
        let raw = self.to_json()?;
        std::fs::write(&path, raw).with_context(|| format!("writing {}", path.display()))?;
        Ok(())
    }

    /// Update the persisted AdmissionPolicy in `<data_dir>/agent.json`.
    ///
    /// Reads the existing file (or starts with defaults if absent), replaces
    /// its policy, and writes it back cleanly.
    pub fn persist_policy(data_dir: &std::path::Path, policy: &AdmissionPolicy) -> Result<()> {
        std::fs::create_dir_all(data_dir)
            .with_context(|| format!("creating {}", data_dir.display()))?;
        let path = Self::path(data_dir);
        let mut file = match std::fs::read_to_string(&path) {
            Ok(raw) => serde_json::from_str::<AgentFile>(&raw)
                .with_context(|| format!("parsing {}", path.display()))?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                let default_cfg = AgentConfig {
                    data_dir: data_dir.to_path_buf(),
                    ..AgentConfig::default()
                };
                AgentFile::from_config(&default_cfg)
            }
            Err(e) => return Err(e).with_context(|| format!("reading {}", path.display())),
        };
        file.policy = policy.clone();
        let raw = serde_json::to_string_pretty(&file)?;
        std::fs::write(&path, raw).with_context(|| format!("writing {}", path.display()))?;
        Ok(())
    }

    /// The persisted form, pretty-printed. Used by `save` and by
    /// `mesh-agent --print-config`.
    pub fn to_json(&self) -> Result<String> {
        Ok(serde_json::to_string_pretty(&AgentFile::from_config(self))?)
    }

    /// Apply `MESH_COORDINATOR`. Called after the file is read and before the
    /// CLI flags, which is exactly the documented precedence.
    pub fn apply_env(&mut self) {
        if let Ok(value) = std::env::var("MESH_COORDINATOR") {
            let value = value.trim().to_string();
            if !value.is_empty() {
                self.coordinator_url = Some(normalize_coordinator(value));
            }
        }
    }

    /// Accept `host:port` as well as a full URL; store one canonical form.
    pub fn set_coordinator(&mut self, coordinator: impl Into<String>) {
        let coordinator = coordinator.into();
        let trimmed = coordinator.trim();
        if trimmed.is_empty() {
            self.coordinator_url = None;
        } else {
            self.coordinator_url = Some(normalize_coordinator(trimmed));
        }
    }
}

impl Default for AgentConfig {
    fn default() -> Self {
        Self {
            coordinator_url: None,
            data_dir: default_data_dir(),
            display_name: hostname_or("mesh-node"),
            control_port: DEFAULT_CONTROL_PORT,
            accept_remote_work: true,
            run_worker_loop: true,
            policy: AdmissionPolicy::default(),
            donation: DonationPolicy::default(),
            max_capture_bytes: DEFAULT_MAX_CAPTURE_BYTES,
            restore_conflict: ConflictPolicy::default(),
        }
    }
}

/// Prepend `http://` when the operator gave a bare `host:port`.
pub fn normalize_coordinator(value: impl AsRef<str>) -> String {
    let trimmed = value.as_ref().trim().trim_end_matches('/');
    if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        trimmed.to_string()
    } else {
        format!("http://{trimmed}")
    }
}

pub fn default_data_dir() -> PathBuf {
    if let Ok(dir) = std::env::var("MESH_AGENT_DATA_DIR") {
        if !dir.trim().is_empty() {
            return PathBuf::from(dir);
        }
    }
    home_dir().join(".mesh")
}

pub fn home_dir() -> PathBuf {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
}

fn non_empty(value: String, fallback: String) -> String {
    if value.trim().is_empty() {
        fallback
    } else {
        value
    }
}

fn hostname_or(fallback: &str) -> String {
    std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .unwrap_or_else(|_| fallback.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        std::env::temp_dir().join(format!("mesh-cfg-{tag}-{}", uuid::Uuid::new_v4()))
    }

    #[test]
    fn load_writes_defaults_then_round_trips() {
        let dir = temp_dir("roundtrip");
        let mut config = AgentConfig::load(dir.clone()).unwrap();
        assert_eq!(config.control_port, DEFAULT_CONTROL_PORT);
        assert!(AgentConfig::path(&dir).exists());

        config.display_name = "Studio-PC".into();
        config.control_port = 9898;
        config.policy.max_concurrent_tasks = 3;
        config.donation.enabled = false;
        config.set_coordinator("192.168.1.10:8080");
        config.save().unwrap();

        let again = AgentConfig::load(dir.clone()).unwrap();
        assert_eq!(again.display_name, "Studio-PC");
        assert_eq!(again.control_port, 9898);
        assert_eq!(again.policy.max_concurrent_tasks, 3);
        assert!(!again.donation.enabled);
        assert_eq!(again.coordinator_url.as_deref(), Some("http://192.168.1.10:8080"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn data_dir_is_not_persisted_into_the_file() {
        let dir = temp_dir("nofield");
        let config = AgentConfig::load(dir.clone()).unwrap();
        config.save().unwrap();
        let raw = std::fs::read_to_string(AgentConfig::path(&dir)).unwrap();
        assert!(!raw.contains("data_dir"), "{raw}");

        // A different data directory therefore reads cleanly and keeps its own
        // identity: the file never points the agent somewhere else.
        let other = temp_dir("nofield2");
        std::fs::create_dir_all(&other).unwrap();
        std::fs::write(AgentConfig::path(&other), raw).unwrap();
        let loaded = AgentConfig::load(other.clone()).unwrap();
        assert_eq!(loaded.data_dir, other);

        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&other);
    }

    #[test]
    fn corrupt_file_is_an_error_not_a_silent_reset() {
        let dir = temp_dir("corrupt");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(AgentConfig::path(&dir), "{not json").unwrap();
        assert!(AgentConfig::load(dir.clone()).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn zero_port_and_blank_name_fall_back() {
        let dir = temp_dir("sane");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            AgentConfig::path(&dir),
            r#"{"control_port":0,"display_name":"   "}"#,
        )
        .unwrap();
        let config = AgentConfig::load(dir.clone()).unwrap();
        assert_eq!(config.control_port, DEFAULT_CONTROL_PORT);
        assert!(!config.display_name.trim().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn coordinator_is_normalized() {
        assert_eq!(normalize_coordinator("host:1/"), "http://host:1");
        assert_eq!(normalize_coordinator("https://h/x/"), "https://h/x");
        let mut config = AgentConfig::default();
        config.set_coordinator("  ");
        assert!(config.coordinator_url.is_none());
    }

    #[test]
    fn missing_policy_blocks_use_documented_defaults() {
        let dir = temp_dir("defaults");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(AgentConfig::path(&dir), r#"{"display_name":"x"}"#).unwrap();
        let config = AgentConfig::load(dir.clone()).unwrap();
        assert_eq!(
            config.policy.max_concurrent_tasks,
            AdmissionPolicy::default().max_concurrent_tasks
        );
        assert_eq!(
            config.donation.max_concurrent_tasks,
            DonationPolicy::default().max_concurrent_tasks
        );
        assert_eq!(config.max_capture_bytes, DEFAULT_MAX_CAPTURE_BYTES);
        assert_eq!(config.restore_conflict, ConflictPolicy::Refuse);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn restore_policy_and_capture_budget_round_trip() {
        let dir = temp_dir("offload");
        let mut config = AgentConfig::load(dir.clone()).unwrap();
        config.restore_conflict = ConflictPolicy::Rename;
        config.max_capture_bytes = 64 * 1024 * 1024;
        config.save().unwrap();

        let again = AgentConfig::load(dir.clone()).unwrap();
        assert_eq!(again.restore_conflict, ConflictPolicy::Rename);
        assert_eq!(again.max_capture_bytes, 64 * 1024 * 1024);
        assert_eq!(again.outbox_path(), dir.join("notifications.sqlite"));
        assert_eq!(again.staging_root(), dir.join("staging"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_zero_capture_budget_cannot_quietly_capture_nothing() {
        let dir = temp_dir("zerocap");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(AgentConfig::path(&dir), r#"{"max_capture_bytes":0}"#).unwrap();
        let config = AgentConfig::load(dir.clone()).unwrap();
        assert_eq!(config.max_capture_bytes, DEFAULT_MAX_CAPTURE_BYTES);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
