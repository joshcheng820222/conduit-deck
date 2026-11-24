# PRODUCT.md — ConduitDeck

## What ConduitDeck Is
ConduitDeck is a single-administrator L4 TCP/UDP dedicated-line control plane and Linux zero-copy forwarding daemon, purpose-built for multi-hop transit topologies across **Entry (`entry`)**, **IX Exit (`exit`)**, **Relay (`relay`)**, and **Standalone Egress (`egress`)** nodes.

## Core Principles
1. **Focused Single-Operator Architecture**: No multi-tenant billing, subscription plans, redeem codes, or artificial quota bloat. Built strictly for crisp infrastructure operation.
2. **Native 1-Hop, 2-Hop, and 3-Hop Conduit Topologies**:
   - **Direct (`direct`)**: Entry/Relay node forwards straight to target(s), or chains through a standalone **Egress (`egress`)** landing node (`Entry → Egress → Targets`).
   - **IX Chain (`ix_chain`)**: Entry node forwards over private/dedicated peering IP (`exit.private_ip`) to an **IX Exit (`exit`)** node, optionally chaining a third hop to a standalone **Egress (`egress`)** landing node (`Entry → IX Exit → Egress → Targets`).
   - Automatic **PROXY protocol v2** injection & trusted-source verification across internal hops preserves original client source addresses end-to-end.
3. **Per-Rule Source IP Binding**: Every hop can explicitly bind an outbound source IPv4 address discovered live from the host's network interfaces, enabling deterministic routing on multi-homed IX servers.
4. **High-Throughput Data Plane & Deep Observability**:
   - Linux `splice(2)` kernel zero-copy TCP forwarding and per-session UDP routing with automatic circuit breaking (`first`, `failover`, `round_robin`).
   - Real-time WebSocket config push, reverse WebSocket PTY terminal, `systemd-run` one-click remote node upgrades, per-hop TCP latency probing, on-demand multi-hop chain diagnostics, Linux `/proc` DDoS/SSH-scan security telemetry, and a built-in Model Context Protocol (MCP) server.
