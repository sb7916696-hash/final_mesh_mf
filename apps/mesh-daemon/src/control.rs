//! Control-plane lifecycle: embedded coordinator servers, discovery, reaper.
//!
//! [`ControlPlane::start`] is used both by the `mesh-daemon` binary and by the
//! Tauri desktop application, which embeds the coordinator in-process.

use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result};
use tokio::sync::watch;
use tokio::task::JoinHandle;

use crate::api;
use crate::grpc::{ClusterServiceImpl, WorkerServiceImpl};
use crate::state::AppState;
use crate::worker::{start_agent, AgentConfig};

#[derive(Debug, Clone)]
pub struct ControlOptions {
    pub http_port: u16,
    pub grpc_port: u16,
    pub discovery_port: u16,
    pub enable_discovery: bool,
    pub tls: bool,
    /// Run the local agent so a single host can execute its own tasks.
    pub run_local_worker: bool,
    /// Bind the REST API on all interfaces (used by the daemon binary) instead
    /// of loopback only (used by the desktop application).
    pub bind_public: bool,
}

impl Default for ControlOptions {
    fn default() -> Self {
        Self {
            http_port: 8080,
            grpc_port: 50051,
            discovery_port: 50000,
            enable_discovery: true,
            tls: false,
            run_local_worker: true,
            bind_public: false,
        }
    }
}

pub struct ControlPlane {
    pub state: Arc<AppState>,
    pub http_port: u16,
    pub grpc_port: u16,
    shutdown: watch::Sender<bool>,
    tasks: Vec<JoinHandle<()>>,
}

impl ControlPlane {
    pub async fn start(
        config: mesh_config::MeshConfig,
        db_path: PathBuf,
        opts: ControlOptions,
    ) -> Result<Self> {
        let state = AppState::open(&config, &db_path)?;
        let (shutdown_tx, shutdown_rx) = watch::channel(false);

        // --- REST ---------------------------------------------------------
        let bind_ip = if opts.bind_public {
            [0, 0, 0, 0]
        } else {
            [127, 0, 0, 1]
        };
        let (listener, http_port) = bind_with_fallback(bind_ip, opts.http_port, 20).await?;
        tracing::info!("REST API listening on http://{}:{}", std::net::Ipv4Addr::from(bind_ip), http_port);

        let router = api::router(state.clone());
        let mut rx_rest = shutdown_rx.clone();
        let rest_task = tokio::spawn(async move {
            let server = axum::serve(listener, router).with_graceful_shutdown(async move {
                let _ = rx_rest.changed().await;
            });
            if let Err(e) = server.await {
                tracing::error!("REST server error: {e}");
            }
        });

        // --- gRPC ---------------------------------------------------------
        let (grpc_port, grpc_task) = start_grpc(state.clone(), opts.grpc_port, opts.tls).await?;

        // --- discovery ----------------------------------------------------
        if opts.enable_discovery {
            let cluster = state.cluster_view();
            let coordinator = cluster.coordinator_node_id.clone();
            let room = cluster.room_name.clone();
            let cid = cluster.cluster_id.clone();
            let port = opts.discovery_port;
            // Advertise the REST endpoint that joiners and workers actually use.
            let advertised = format!("http://{}:{}", local_lan_ip(), http_port);
            let mut disc_rx = shutdown_rx.clone();
            tokio::spawn(async move {
                let mut svc = mesh_discovery::DiscoveryService::new(port);
                if let Err(e) = svc.bind() {
                    tracing::warn!("discovery bind failed: {e}");
                    return;
                }
                let announcement = mesh_discovery::DiscoveryAnnouncement {
                    cluster_id: cid,
                    coordinator_node_id: coordinator,
                    room_name: room,
                    protocol_version: 1,
                    control_endpoint: advertised,
                    public_key_fingerprint: String::new(),
                    discovery_nonce: uuid::Uuid::new_v4().to_string(),
                };
                loop {
                    if *disc_rx.borrow() {
                        break;
                    }
                    if let Err(e) = svc.announce(&announcement) {
                        tracing::debug!("discovery announce failed: {e}");
                    }
                    tokio::select! {
                        _ = tokio::time::sleep(Duration::from_secs(5)) => {},
                        changed = disc_rx.changed() => {
                            // A closed channel means the plane was dropped:
                            // stop instead of spinning on a failed `changed()`.
                            if changed.is_err() || *disc_rx.borrow() {
                                break;
                            }
                        },
                    }
                }
            });
        }

        // --- maintenance loop ---------------------------------------------
        let tick_state = state.clone();
        let mut tick_rx = shutdown_rx.clone();
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_secs(1));
            loop {
                tokio::select! {
                    changed = tick_rx.changed() => {
                        // Stop when the plane is shut down *or* dropped. Without
                        // the `is_err` branch a dropped sender makes `changed()`
                        // resolve immediately forever, which burns a core.
                        if changed.is_err() || *tick_rx.borrow() {
                            break;
                        }
                    }
                    _ = interval.tick() => {
                        tick_state.schedule_pending();
                        tick_state.reap_nodes(15_000, 45_000);
                    }
                }
            }
        });

        // --- events feed and automatic job intake -------------------------
        crate::events::spawn_tracker(state.clone(), shutdown_rx.clone());
        crate::jobs::spawn(state.clone(), shutdown_rx.clone());

        let tasks = vec![rest_task, grpc_task];

        // --- in-process worker --------------------------------------------
        if opts.run_local_worker {
            let mut agent = AgentConfig::new(
                format!("http://127.0.0.1:{http_port}"),
                config.node.display_name.clone(),
            );
            agent.node_id = Some(state.local_node_id.clone());
            agent.role = "HYBRID".into();
            match start_agent(agent, shutdown_rx.clone()).await {
                Ok(h) => tracing::info!("local agent online: {}", h.node_id),
                Err(e) => tracing::warn!("local agent failed to start: {e}"),
            }
        }

        Ok(Self {
            state,
            http_port,
            grpc_port,
            shutdown: shutdown_tx,
            tasks,
        })
    }

    pub fn http_url(&self) -> String {
        format!("http://127.0.0.1:{}", self.http_port)
    }

    pub async fn shutdown(&mut self) {
        let _ = self.shutdown.send(true);
        for t in self.tasks.drain(..) {
            t.abort();
        }
    }
}

impl Drop for ControlPlane {
    fn drop(&mut self) {
        // A dropped plane (for example when a startup step after `start()`
        // fails) must not leave servers running or maintenance loops spinning.
        let _ = self.shutdown.send(true);
        for t in self.tasks.drain(..) {
            t.abort();
        }
    }
}

async fn bind_with_fallback(
    ip: [u8; 4],
    start: u16,
    attempts: u16,
) -> Result<(tokio::net::TcpListener, u16)> {
    let mut last_err = None;
    for offset in 0..attempts {
        let port = start.saturating_add(offset);
        let addr = SocketAddr::from((ip, port));
        match tokio::net::TcpListener::bind(addr).await {
            Ok(l) => return Ok((l, port)),
            Err(e) => last_err = Some(e),
        }
    }
    Err(anyhow::anyhow!(
        "could not bind a port in {}..{}: {}",
        start,
        start.saturating_add(attempts),
        last_err
            .map(|e| e.to_string())
            .unwrap_or_else(|| "unknown".into())
    ))
}

async fn start_grpc(
    state: Arc<AppState>,
    start_port: u16,
    tls: bool,
) -> Result<(u16, JoinHandle<()>)> {
    let mut last_err = None;
    for offset in 0..20u16 {
        let port = start_port.saturating_add(offset);
        let addr = SocketAddr::from(([0, 0, 0, 0], port));
        let builder = tonic::transport::Server::builder();
        let mut builder = match tls {
            true => {
                let (cert, key) = generate_self_signed_cert()?;
                let identity = tonic::transport::Identity::from_pem(cert, key);
                builder.tls_config(tonic::transport::ServerTlsConfig::new().identity(identity))?
            }
            false => builder,
        };

        let router = builder
            .add_service(
                mesh_proto::cluster::cluster_service_server::ClusterServiceServer::new(
                    ClusterServiceImpl {
                        state: state.clone(),
                    },
                ),
            )
            .add_service(
                mesh_proto::worker::worker_service_server::WorkerServiceServer::new(
                    WorkerServiceImpl {
                        state: state.clone(),
                    },
                ),
            );

        match tokio::net::TcpListener::bind(addr).await {
            Ok(listener) => {
                let listener = tokio_stream::wrappers::TcpListenerStream::new(listener);
                let task = tokio::spawn(async move {
                    if let Err(e) = router.serve_with_incoming(listener).await {
                        tracing::error!("gRPC server error: {e}");
                    }
                });
                tracing::info!("gRPC control plane listening on 0.0.0.0:{}", port);
                return Ok((port, task));
            }
            Err(e) => last_err = Some(e),
        }
    }
    Err(anyhow::anyhow!(
        "could not bind gRPC port near {}: {}",
        start_port,
        last_err
            .map(|e| e.to_string())
            .unwrap_or_else(|| "unknown".into())
    ))
}

/// Best-effort primary LAN IPv4 address of this host.
///
/// Connecting a UDP socket sends no packets, but it makes the OS pick the
/// interface it would use for outbound traffic, so we get the real LAN address
/// instead of `127.0.0.1`.
pub fn local_lan_ip() -> String {
    use std::net::UdpSocket;
    UdpSocket::bind("0.0.0.0:0")
        .and_then(|s| {
            s.connect("8.8.8.8:80")?;
            s.local_addr()
        })
        .map(|a| a.ip().to_string())
        .unwrap_or_else(|_| "127.0.0.1".to_string())
}

pub fn generate_self_signed_cert() -> Result<(String, String)> {    use rcgen::{CertificateParams, KeyPair};
    let key_pair = KeyPair::generate().context("generating key pair")?;
    let mut params = CertificateParams::new(vec!["localhost".to_string()])?;
    params.distinguished_name = rcgen::DistinguishedName::new();
    params
        .distinguished_name
        .push(rcgen::DnType::CommonName, "mesh-compute");
    let cert = params.self_signed(&key_pair)?;
    Ok((cert.pem(), key_pair.serialize_pem()))
}
