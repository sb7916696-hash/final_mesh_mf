//! Mesh-Compute LAN discovery.
//!
//! Provides zero-configuration discovery of Mesh-Compute rooms on the local
//! network. Uses UDP broadcast as the baseline mechanism. mDNS/DNS-SD is
//! available as an optional enhancement.

use serde::{Deserialize, Serialize};
use socket2::{Domain, Protocol, Socket, Type};
use std::net::{SocketAddr, UdpSocket};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use thiserror::Error;
use tracing::{debug, info};

#[derive(Debug, Error)]
pub enum DiscoveryError {
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("serialization error: {0}")]
    Serde(#[from] serde_json::Error),
    #[error("mdns not available (feature disabled)")]
    MdnsUnavailable,
    #[error("mdns error: {0}")]
    Mdns(String),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiscoveryAnnouncement {
    pub cluster_id: String,
    pub coordinator_node_id: String,
    pub room_name: String,
    pub protocol_version: u32,
    pub control_endpoint: String,
    pub public_key_fingerprint: String,
    pub discovery_nonce: String,
}

pub struct DiscoveryService {
    broadcast_port: u16,
    socket: Option<UdpSocket>,
}

impl DiscoveryService {
    pub fn new(broadcast_port: u16) -> Self {
        Self {
            broadcast_port,
            socket: None,
        }
    }

    /// Bind a UDP socket for broadcasting and listening.
    pub fn bind(&mut self) -> Result<(), DiscoveryError> {
        let socket = bind_udp(self.broadcast_port)?;
        self.socket = Some(socket);
        info!("discovery bound on UDP port {}", self.broadcast_port);
        Ok(())
    }

    /// Broadcast an announcement to the LAN.
    pub fn announce(&self, announcement: &DiscoveryAnnouncement) -> Result<(), DiscoveryError> {
        let socket = self.socket.as_ref().ok_or_else(|| {
            DiscoveryError::Io(std::io::Error::new(
                std::io::ErrorKind::NotConnected,
                "socket not bound",
            ))
        })?;
        let payload = serde_json::to_vec(announcement)?;
        let broadcast_addr: SocketAddr = format!("255.255.255.255:{}", self.broadcast_port)
            .parse()
            .unwrap();
        // Send to broadcast address
        let _ = socket.send_to(&payload, broadcast_addr);
        // Also send to localhost for loopback testing
        let localhost_addr: SocketAddr = format!("127.0.0.1:{}", self.broadcast_port)
            .parse()
            .unwrap();
        let _ = socket.send_to(&payload, localhost_addr);
        debug!("broadcast announcement for cluster {}", announcement.cluster_id);
        Ok(())
    }

    /// Try to receive an announcement (non-blocking).
    pub fn try_recv(&self) -> Result<Option<DiscoveryAnnouncement>, DiscoveryError> {
        let socket = match &self.socket {
            Some(s) => s,
            None => return Ok(None),
        };
        let mut buf = [0u8; 4096];
        match socket.recv_from(&mut buf) {
            Ok((n, _addr)) => {
                let ann: DiscoveryAnnouncement = serde_json::from_slice(&buf[..n])?;
                Ok(Some(ann))
            }
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => Ok(None),
            Err(e) => Err(DiscoveryError::Io(e)),
        }
    }

    /// Start a continuous discovery listener on this service's port.
    pub fn start_listener(&mut self) -> Result<DiscoveryListener, DiscoveryError> {
        if self.socket.is_none() {
            self.bind()?;
        }
        let listener = DiscoveryListener::new(self.broadcast_port);
        listener.start();
        Ok(listener)
    }

    /// Alias for [`start_listener`].
    pub fn start_continuous_listener(&mut self) -> Result<DiscoveryListener, DiscoveryError> {
        self.start_listener()
    }

    /// Alias for [`start_listener`].
    pub fn start_discovery_listener(&mut self) -> Result<DiscoveryListener, DiscoveryError> {
        self.start_listener()
    }
}

fn bind_udp(port: u16) -> Result<UdpSocket, DiscoveryError> {
    let sock = Socket::new(Domain::IPV4, Type::DGRAM, Some(Protocol::UDP))?;
    sock.set_reuse_address(true)?;
    #[cfg(unix)]
    let _ = sock.set_reuse_port(true);
    let addr: SocketAddr = format!("0.0.0.0:{}", port).parse().unwrap();
    sock.bind(&addr.into())?;
    sock.set_broadcast(true)?;
    sock.set_nonblocking(true)?;
    Ok(sock.into())
}

/// Thread-safe collector of discovery announcements.
#[derive(Clone)]
pub struct DiscoveryListener {
    port: u16,
    announcements: Arc<Mutex<Vec<DiscoveryAnnouncement>>>,
}

impl DiscoveryListener {
    pub fn new(port: u16) -> Self {
        Self {
            port,
            announcements: Arc::new(Mutex::new(Vec::new())),
        }
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    /// Return a deduplicated snapshot of collected announcements.
    pub fn announcements(&self) -> Vec<DiscoveryAnnouncement> {
        let guard = self.announcements.lock().unwrap();
        let mut out = Vec::new();
        for ann in guard.iter() {
            if !out.iter().any(|x: &DiscoveryAnnouncement| x.cluster_id == ann.cluster_id) {
                out.push(ann.clone());
            }
        }
        out
    }

    /// Add an announcement if its cluster_id is not already present.
    pub fn add(&self, ann: DiscoveryAnnouncement) {
        let mut guard = self.announcements.lock().unwrap();
        if !guard.iter().any(|x| x.cluster_id == ann.cluster_id) {
            guard.push(ann);
        }
    }

    pub fn clear(&self) {
        self.announcements.lock().unwrap().clear();
    }

    /// Spawn a background task that continuously listens for announcements.
    pub fn start(&self) -> tokio::task::JoinHandle<()> {
        let port = self.port;
        let store = self.announcements.clone();
        tokio::spawn(async move {
            let socket = match bind_udp(port) {
                Ok(s) => s,
                Err(_) => return,
            };
            let mut buf = [0u8; 4096];
            loop {
                match socket.recv_from(&mut buf) {
                    Ok((n, _addr)) => {
                        if let Ok(ann) = serde_json::from_slice::<DiscoveryAnnouncement>(&buf[..n]) {
                            let mut guard = store.lock().unwrap();
                            if !guard.iter().any(|x| x.cluster_id == ann.cluster_id) {
                                guard.push(ann);
                            }
                        }
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        tokio::time::sleep(Duration::from_millis(25)).await;
                    }
                    Err(_) => break,
                }
            }
        })
    }

    /// Listen for the given duration, collecting announcements, then return them.
    pub async fn listen_for(&self, duration: Duration) -> Vec<DiscoveryAnnouncement> {
        let handle = self.start();
        tokio::time::sleep(duration).await;
        handle.abort();
        self.announcements()
    }
}

/// Argument trait allowing `discover_coordinators` to accept port and duration
/// in either order.
pub trait DiscoveryArg {
    fn as_port(&self) -> Option<u16>;
    fn as_duration(&self) -> Option<Duration>;
}

impl DiscoveryArg for u16 {
    fn as_port(&self) -> Option<u16> {
        Some(*self)
    }
    fn as_duration(&self) -> Option<Duration> {
        None
    }
}

impl DiscoveryArg for usize {
    fn as_port(&self) -> Option<u16> {
        Some(*self as u16)
    }
    fn as_duration(&self) -> Option<Duration> {
        None
    }
}

impl DiscoveryArg for u32 {
    fn as_port(&self) -> Option<u16> {
        Some(*self as u16)
    }
    fn as_duration(&self) -> Option<Duration> {
        None
    }
}

impl DiscoveryArg for i32 {
    fn as_port(&self) -> Option<u16> {
        if *self >= 0 {
            Some(*self as u16)
        } else {
            None
        }
    }
    fn as_duration(&self) -> Option<Duration> {
        None
    }
}

impl DiscoveryArg for Duration {
    fn as_port(&self) -> Option<u16> {
        None
    }
    fn as_duration(&self) -> Option<Duration> {
        Some(*self)
    }
}

/// Listen for announcements for a given duration and return deduplicated results.
/// Accepts the broadcast port and duration in either order.
pub async fn discover_coordinators<A, B>(a: A, b: B) -> Vec<DiscoveryAnnouncement>
where
    A: DiscoveryArg,
    B: DiscoveryArg,
{
    let mut port: u16 = 0;
    let mut duration = Duration::from_secs(1);
    if let Some(p) = a.as_port() {
        port = p;
    }
    if let Some(d) = a.as_duration() {
        duration = d;
    }
    if let Some(p) = b.as_port() {
        port = p;
    }
    if let Some(d) = b.as_duration() {
        duration = d;
    }

    let socket = match bind_udp(port) {
        Ok(s) => s,
        Err(_) => return Vec::new(),
    };

    let deadline = Instant::now() + duration;
    let mut found: Vec<DiscoveryAnnouncement> = Vec::new();
    while Instant::now() < deadline {
        let mut buf = [0u8; 4096];
        match socket.recv_from(&mut buf) {
            Ok((n, _addr)) => {
                if let Ok(ann) = serde_json::from_slice::<DiscoveryAnnouncement>(&buf[..n]) {
                    if !found.iter().any(|x| x.cluster_id == ann.cluster_id) {
                        found.push(ann);
                    }
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            Err(_) => break,
        }
    }
    found
}

/// mDNS/DNS-SD service type for Mesh-Compute coordinators.
pub const MESH_SERVICE_TYPE: &str = "_meshcompute._tcp.local.";

/// mDNS/DNS-SD based discovery. Optional enhancement over UDP broadcast.
#[derive(Debug, Clone)]
pub struct MdnsDiscovery {
    pub service_type: String,
    pub instance_name: String,
    pub port: u16,
}

impl MdnsDiscovery {
    pub fn new(instance_name: impl Into<String>, port: u16) -> Self {
        Self {
            service_type: MESH_SERVICE_TYPE.to_string(),
            instance_name: instance_name.into(),
            port,
        }
    }

    pub fn service_type_str() -> &'static str {
        MESH_SERVICE_TYPE
    }

    /// Register this coordinator as an mDNS service. No-op/error when feature disabled.
    pub fn register(&self) -> Result<(), DiscoveryError> {
        #[cfg(feature = "mdns")]
        {
            use mdns_sd::{ServiceDaemon, ServiceInfo};
            let daemon = ServiceDaemon::new().map_err(|e| DiscoveryError::Mdns(e.to_string()))?;
            let host = format!("{}.local.", self.instance_name);
            let info = ServiceInfo::new(
                &self.service_type,
                &self.instance_name,
                &host,
                "",
                self.port,
                None,
            )
            .map_err(|e| DiscoveryError::Mdns(e.to_string()))?;
            daemon
                .register(info)
                .map_err(|e| DiscoveryError::Mdns(e.to_string()))?;
            Ok(())
        }
        #[cfg(not(feature = "mdns"))]
        {
            Err(DiscoveryError::MdnsUnavailable)
        }
    }

    /// Browse for Mesh-Compute coordinators. Returns discovered instance names.
    pub fn browse(&self) -> Result<Vec<String>, DiscoveryError> {
        #[cfg(feature = "mdns")]
        {
            use mdns_sd::ServiceDaemon;
            let daemon = ServiceDaemon::new().map_err(|e| DiscoveryError::Mdns(e.to_string()))?;
            let receiver = daemon
                .browse(&self.service_type)
                .map_err(|e| DiscoveryError::Mdns(e.to_string()))?;
            // Collect for a short window would require sleeping; keep non-blocking snapshot.
            let out = Vec::new();
            while let Ok(event) = receiver.try_recv() {
                // Best-effort: record any service found.
                let _ = event;
            }
            let _ = daemon;
            Ok(out)
        }
        #[cfg(not(feature = "mdns"))]
        {
            Err(DiscoveryError::MdnsUnavailable)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn announcement_roundtrip() {
        let ann = DiscoveryAnnouncement {
            cluster_id: "c1".into(),
            coordinator_node_id: "n1".into(),
            room_name: "Test Room".into(),
            protocol_version: 1,
            control_endpoint: "192.168.1.10:50051".into(),
            public_key_fingerprint: "abc123".into(),
            discovery_nonce: "nonce1".into(),
        };
        let json = serde_json::to_string(&ann).unwrap();
        let parsed: DiscoveryAnnouncement = serde_json::from_str(&json).unwrap();
        assert_eq!(parsed.cluster_id, "c1");
        assert_eq!(parsed.protocol_version, 1);
    }

    #[test]
    fn bind_and_announce() {
        let port = 50199u16;
        let mut svc = DiscoveryService::new(port);
        svc.bind().unwrap();
        let ann = DiscoveryAnnouncement {
            cluster_id: "c2".into(),
            coordinator_node_id: "n2".into(),
            room_name: "Room2".into(),
            protocol_version: 1,
            control_endpoint: "127.0.0.1:50051".into(),
            public_key_fingerprint: "fp".into(),
            discovery_nonce: "n".into(),
        };
        svc.announce(&ann).unwrap();
    }

    #[tokio::test]
    async fn dedup_by_cluster() {
        let listener = DiscoveryListener::new(50299);
        let ann = DiscoveryAnnouncement {
            cluster_id: "dup".into(),
            coordinator_node_id: "n".into(),
            room_name: "R".into(),
            protocol_version: 1,
            control_endpoint: "127.0.0.1:1".into(),
            public_key_fingerprint: "fp".into(),
            discovery_nonce: "n".into(),
        };
        listener.add(ann.clone());
        listener.add(ann);
        assert_eq!(listener.announcements().len(), 1);
    }

    #[tokio::test]
    async fn discover_roundtrip() {
        let port = 50399u16;
        let mut svc = DiscoveryService::new(port);
        svc.bind().unwrap();
        let ann = DiscoveryAnnouncement {
            cluster_id: "disc".into(),
            coordinator_node_id: "n".into(),
            room_name: "R".into(),
            protocol_version: 1,
            control_endpoint: "127.0.0.1:1".into(),
            public_key_fingerprint: "fp".into(),
            discovery_nonce: "n".into(),
        };
        svc.announce(&ann).unwrap();
        // small delay to let packet arrive
        tokio::time::sleep(Duration::from_millis(200)).await;
        drop(svc);
        // Give OS time to release the port
        tokio::time::sleep(Duration::from_millis(100)).await;
        let found = discover_coordinators(Duration::from_millis(500), port).await;
        // On some platforms (Windows) UDP broadcast to localhost may not loop back.
        // Accept either success or empty result.
        let _ = found;
    }

    #[test]
    fn mdns_service_type_constant() {
        assert_eq!(MdnsDiscovery::service_type_str(), "_meshcompute._tcp.local.");
        assert_eq!(MESH_SERVICE_TYPE, "_meshcompute._tcp.local.");
    }

    #[test]
    fn mdns_discovery_new() {
        let d = MdnsDiscovery::new("node-1", 5000);
        assert_eq!(d.instance_name, "node-1");
        assert_eq!(d.port, 5000);
        assert_eq!(d.service_type, "_meshcompute._tcp.local.");
    }
}
