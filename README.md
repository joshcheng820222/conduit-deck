# ConduitDeck

**English** | [简体中文](README.zh-CN.md)

**ConduitDeck** is a lightweight, high-throughput L4 TCP/UDP dedicated-line transit control plane and Linux zero-copy forwarding daemon built in **Rust** and **React 19**.

Purpose-built for single-operator infrastructure, ConduitDeck orchestrates 1-hop direct routes, 2-hop private IXP peering chains, and 3-hop standalone egress paths without multi-tenant billing bloat.

---

## Key Capabilities

- **Multi-Hop Conduit Topologies (1 / 2 / 3 Hops)**
  - **1-Hop Direct**: `Entry / Relay (:listen_port) ──▶ Final Targets`
  - **2-Hop Egress**: `Entry / Relay (:listen_port) ──▶ Egress (:egress_port) ──▶ Final Targets`
  - **2-Hop IX Chain**: `Entry (:listen_port) ──▶ IX Exit (private_ip:ix_port) ──▶ Final Targets`
  - **3-Hop IX + Egress**: `Entry (:listen_port) ──▶ IX Exit (private_ip:ix_port) ──▶ Egress (:egress_port) ──▶ Final Targets`
- **Kernel-Level Data Plane Performance**
  - Linux `splice(2)` zero-copy bidirectional TCP forwarding.
  - Per-session UDP NAT table with idle reaping and per-source concurrency limits.
  - Multi-target `first`, `failover`, and `round_robin` load balancing with automatic circuit breaking (3 consecutive failures → 30s cooldown).
  - Native **PROXY Protocol v1/v2** encoding and trusted-CIDR decoding across internal hops so real client IPs reach landing services intact.
- **Per-Rule Source IP Binding & Looking Glass Route Probing**
  - Live discovery of host NIC IPv4 addresses (`if-addrs`), allowing per-rule source IP binding on multi-homed IX/BGP machines (`entry_outbound_ip`, `exit_outbound_ip`, `egress_outbound_ip`).
  - **Looking Glass**: Concurrent pre-rule TCP handshake RTT & UDP DF Path MTU probing across online nodes and per-NIC source IPs, ranked by latency with 1-click **Create Rule from Probe** prefill.
- **Batch Rule Orchestration & Sync Tracking**
  - Structured filtering by node, status (`Enabled` / `Paused` / `Issue`), mode, group, and keyword, plus real-time config revision sync & port-conflict badges.
  - Multi-select batch enable/disable, group/LB change, **batch node failover cutover**, **target host find-and-replace / failover append**, **batch multi-hop diagnostics**, and multi-line text / JSON batch import & export with collision-free port auto-allocation.
- **Live Observability & Diagnostics**
  - **Live Flow Canvas & Probe Cards**: 4-column animated SVG topology + 10-minute rolling throughput chart, plus a dual `[Ops Table | Probe Cards]` node view displaying live `↓/↑ Mbps`, CPU/MEM precision bars, and security health.
  - **Per-Hop Chain Diagnostics**: One-click concurrent TCP reachability & RTT breakdown across `Inbound`, `Outbound (hop=1)`, and `Outbound (hop=2)`.
  - **Linux `/proc` Security Health**: Zero-dependency detection of SYN floods (`SYN_RECV` backlog, `SyncookiesSent`), bandwidth saturation, TCP/UDP error spikes, and SSH brute-force sweeps across `/var/log/auth.log` / `/var/log/secure`.
- **Zero-Touch Node Operations & Hardening**
  - Role-isolated `systemd` units (`conduit-deck-entry`, `conduit-deck-exit`, `conduit-deck-relay`, `conduit-deck-egress`) so multiple roles can coexist on a single host.
  - Intranet / air-gapped control-plane proxy support (`socks5h://`, `socks5://`, `http://`) for private IX nodes without public internet routes.
  - Built-in **WebSocket Reverse PTY** browser terminal and **`systemd-run` One-Click Remote Upgrade**, with optional `--disable-terminal` (`DISABLE_TERMINAL=true`) command-execution lock for shared/high-sensitivity hosts.
- **Built-in MCP Server & Telegram Alerts**
  - Streamable HTTP JSON-RPC **Model Context Protocol (MCP)** endpoint (`/mcp`) with Bearer authentication, group scoping, and optional read-only lock.
  - Telegram Bot notifications for node offline/recovery, listener bind errors, scheduled traffic summaries, and daily spike alerts.

---

## Architecture

```text
┌────────────────────────────────────────────────────────────────────────────┐
│                        ConduitDeck Control Plane                           │
│   Rust (Axum + SQLx SQLite WAL)  ·  React 19 + TypeScript + Tailwind v4    │
│   REST API  ·  WSS Config Push & Reverse PTY  ·  MCP Server (/mcp)         │
└───────────────▲───────────────────────▲───────────────────────▲────────────┘
                │ WSS / HTTPS           │ WSS (via SOCKS5/HTTP) │ WSS / HTTPS
                ▼                       ▼                       ▼
     ┌────────────────────┐  ┌────────────────────┐  ┌────────────────────┐
     │  Entry / Relay     │  │  IX Exit Node      │  │  Standalone Egress │
     │  conduit-deck-node │─▶│  conduit-deck-node │─▶│  conduit-deck-node │─▶ Targets
     │  :listen_port      │  │  private_ip:ix_port│  │  pub_ip:egress_port│
     └────────────────────┘  └────────────────────┘  └────────────────────┘
                     Raw L4 TCP (splice zero-copy) / UDP + PPv2
```

| Crate / Directory | Description |
| --- | --- |
| `crates/shared` | Shared domain models, wire protocol schemas, double-option PATCH deserializers, and zero-dep Base64 codec |
| `crates/panel` | Control-plane HTTP/WebSocket server, SQLite persistence, multi-hop rule compiler, telemetry aggregator, Telegram notifier, and MCP endpoint |
| `crates/node` | Lightweight Linux `x86_64` forwarding daemon (`splice` TCP, session UDP, `/proc` security sampler, TCP hop prober, reverse PTY) |
| `frontend` | Precision Signal Lab dual-theme Web UI (Light / Auto / Dark + Retina orthogonal ray canvas) |
| `scripts/install-node.sh` | Idempotent `systemd` installer & uninstaller distributed directly by the panel at `/install.sh` |

---

## Quick Start (Docker Compose)

### 1. Configure & Launch Panel

```bash
git clone https://github.com/joshcheng820222/conduit-deck.git
cd conduit-deck
cp .env.example .env
# Edit .env and set a strong ADMIN_PASSWORD
docker compose up -d --build
```

The multi-stage `Dockerfile` compiles the React 19 frontend, `conduit-deck-panel`, and the static `conduit-deck-node` (`linux-amd64`) binary automatically, exposing the panel on `127.0.0.1:18900`.

Place Nginx, OpenResty, or Caddy in front with HTTPS and WebSocket upgrade headers enabled:

```nginx
location / {
    proxy_pass http://127.0.0.1:18900;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_read_timeout 3600s;
}
```

### 2. Enroll Forwarding Nodes

1. Sign in to the ConduitDeck console and open **Nodes (节点管理)** → **New Node**.
2. Choose the node role (`Entry`, `IX Exit`, `Relay`, or `Egress`) and IP stack (`IPv4`, `IPv6`, or `Dual-Stack`).
3. Copy the generated one-line `curl .../install.sh | bash -s -- ...` command and run it as `root` on your Linux `x86_64` server.

---

## Local Development

```bash
# Run all workspace unit tests
cargo test --workspace

# Typecheck & build frontend
cd frontend
npm ci
npm run build
```

---

## Environment Variables

### Panel (`conduit-deck-panel`)

| Variable | Default | Description |
| --- | --- | --- |
| `LISTEN_ADDR` | `0.0.0.0:18900` | HTTP & WebSocket bind address |
| `DB_PATH` | `./data/conduit-deck.db` | SQLite database file path (WAL enabled) |
| `ADMIN_PASSWORD` | *(random on first boot)* | Initial administrator password |
| `STATIC_DIR` | `./frontend/dist` | Built frontend asset directory |
| `DOWNLOADS_DIR` | `./downloads` | Directory serving `conduit-deck-node-linux-amd64` |
| `INSTALL_SCRIPT_PATH` | `./scripts/install-node.sh` | Path to node installer script served at `/install.sh` |
| `CORS_ALLOW_ORIGIN` | *(unset / same-origin)* | Optional explicit CORS origin |

### Node (`conduit-deck-node`)

| Variable | Default | Description |
| --- | --- | --- |
| `PANEL_URL` | `http://127.0.0.1:18900` | Base URL of the ConduitDeck panel |
| `NODE_TOKEN` | *(required)* | Per-node Bearer token issued by the panel |
| `LISTEN_IPV4` | `0.0.0.0` | IPv4 bind address (`""` to disable IPv4 listeners) |
| `LISTEN_IPV6` | `::` | IPv6 bind address (`""` to disable IPv6 listeners) |
| `OUTBOUND_BIND_IPV4` | *(optional)* | Default outbound source IPv4 when a rule leaves bind IP unset |
| `CONTROL_PROXY` | *(optional)* | Control-plane proxy (`socks5h://`, `socks5://`, or `http://`) |
| `DISABLE_TERMINAL` | `false` | Disable WebSocket reverse PTY shell & remote script execution (`--disable-terminal`) |
| `POLL_INTERVAL` | `5` | Telemetry & fallback config sync interval in seconds |

---

## License

Licensed under the [Apache License, Version 2.0](LICENSE).

---

<p align="center">
  <sub>Agentic Coding by Gemini 4 Orchestra | Designed by Josh Cheng</sub>
</p>
