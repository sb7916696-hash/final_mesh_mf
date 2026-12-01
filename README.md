# Mesh-Compute

Decentralized LAN compute fabric, distributed workload scheduler and remote execution platform.

## Vision

Mesh-Compute turns a collection of heterogeneous computers on the same LAN/Wi-Fi
network into one coordinated compute fabric. The coordinator intelligently chooses
the best execution location for every workload: local, single remote worker, or
distributed (only when a supported adapter exists).

## Architecture

- **Core**: Rust (Tokio, Tonic, Quinn, Axum, rusqlite)
- **Desktop**: Tauri 2.x + React + TypeScript + Tailwind CSS
- **Control plane**: gRPC over TLS (Tonic)
- **Data plane**: QUIC (Quinn)
- **Discovery**: mDNS/DNS-SD + secure 6-digit pairing
- **Storage**: SQLite (WAL mode, per-node)
- **LLM harness**: OpenAI-compatible local proxy on loopback

## Workspace

```
mesh-compute/
├── apps/          # mesh-daemon, mesh-cli, desktop (Tauri)
├── crates/        # Rust library crates
├── proto/         # gRPC/protobuf definitions
├── migrations/    # SQLite migrations
├── config/        # TOML configuration
├── tests/         # integration, fault-injection, network, e2e
├── benches/       # benchmarks
└── docs/          # architecture, protocols, security, ...
```

## Build

```sh
cargo build --workspace
cargo test --workspace
```

## Status

Foundation phase. See `docs/` for architecture and roadmap.

## License

MIT OR Apache-2.0
