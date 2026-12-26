use std::collections::{HashMap, HashSet};
use std::net::{Ipv4Addr, SocketAddr};
use std::sync::Arc;

use conduit_deck_shared::models::{BlockedProtocol, ListenerError, LoadBalanceStrategy, Protocol};
use conduit_deck_shared::protocol::{ListenerConfig, NodeConfigResponse, ProxyProtocolConfig};
use tokio::sync::{Mutex, Notify};
use tokio::task::JoinHandle;

use super::outbound::{bind_tcp_listener, bind_udp_socket, parse_listen_ip};
use super::selector::TargetSelector;
use super::{tcp, udp};
use crate::config::NodeConfig;
use crate::metrics::{ConnectionTracker, TrafficCounter};

type ListenerKey = (u16, Protocol);

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProbeSpec {
    pub rule_id: i64,
    pub target: String,
    pub protocol: Protocol,
    pub source_ipv4: Option<Ipv4Addr>,
}

#[derive(Clone)]
pub struct SmartProbeTarget {
    pub rule_id: i64,
    pub targets: Vec<String>,
    pub source_ipv4: Option<Ipv4Addr>,
    pub selectors: Vec<Arc<TargetSelector>>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct ListenerFingerprint {
    rule_id: i64,
    targets: Vec<String>,
    load_balance_strategy: LoadBalanceStrategy,
    outbound_bind_ipv4: Option<String>,
    proxy_protocol: ProxyProtocolConfig,
    blocked_protocols: Vec<BlockedProtocol>,
}

impl ListenerFingerprint {
    fn from_listener(l: &ListenerConfig) -> Self {
        Self {
            rule_id: l.rule_id,
            targets: l.targets.clone(),
            load_balance_strategy: l.load_balance_strategy,
            outbound_bind_ipv4: l.outbound_bind_ipv4.clone(),
            proxy_protocol: l.proxy_protocol.clone(),
            blocked_protocols: l.blocked_protocols.clone(),
        }
    }
}

struct ManagedListener {
    handle: JoinHandle<()>,
    fingerprint: ListenerFingerprint,
    selector: Arc<TargetSelector>,
    load_balance_strategy: LoadBalanceStrategy,
}

pub struct ForwarderManager {
    listeners: HashMap<ListenerKey, ManagedListener>,
    counter: Arc<TrafficCounter>,
    connections: Arc<ConnectionTracker>,
    listener_errors: Arc<Mutex<Vec<ListenerError>>>,
    probe_notify: Arc<Notify>,
    listen_ipv4: String,
    listen_ipv6: String,
    default_outbound_ipv4: Option<Ipv4Addr>,
    applied_revision: Option<u64>,
}

impl ForwarderManager {
    pub fn new(
        counter: Arc<TrafficCounter>,
        connections: Arc<ConnectionTracker>,
        cfg: &NodeConfig,
    ) -> Self {
        Self {
            listeners: HashMap::new(),
            counter,
            connections,
            listener_errors: Arc::new(Mutex::new(Vec::new())),
            probe_notify: Arc::new(Notify::new()),
            listen_ipv4: cfg.listen_ipv4.clone(),
            listen_ipv6: cfg.listen_ipv6.clone(),
            default_outbound_ipv4: cfg.default_outbound_ipv4,
            applied_revision: None,
        }
    }

    pub fn smart_probe_notify(&self) -> Arc<Notify> {
        Arc::clone(&self.probe_notify)
    }

    pub fn applied_revision(&self) -> Option<u64> {
        self.applied_revision
    }

    pub async fn take_listener_errors(&self) -> Vec<ListenerError> {
        self.listener_errors.lock().await.drain(..).collect()
    }

    pub async fn apply_config(&mut self, config: &NodeConfigResponse) {
        self.applied_revision = Some(config.revision);
        let dead: Vec<ListenerKey> = self
            .listeners
            .iter()
            .filter(|(_, m)| m.handle.is_finished())
            .map(|(k, _)| *k)
            .collect();
        let mut dead_rule_ids = Vec::new();
        for key in dead {
            if let Some(m) = self.listeners.remove(&key) {
                dead_rule_ids.push(m.fingerprint.rule_id);
            }
        }

        let active_keys: HashSet<ListenerKey> = config
            .listeners
            .iter()
            .filter(|l| l.protocol != Protocol::TcpUdp)
            .map(|l| (l.port, l.protocol))
            .collect();

        let desired_rule_ids: HashSet<i64> = config.listeners.iter().map(|l| l.rule_id).collect();
        for rid in dead_rule_ids {
            if !desired_rule_ids.contains(&rid)
                && !self
                    .listeners
                    .values()
                    .any(|m| m.fingerprint.rule_id == rid)
            {
                self.counter.prune_rule(rid);
            }
        }

        let mut to_stop: Vec<ListenerKey> = self
            .listeners
            .keys()
            .filter(|k| !active_keys.contains(k))
            .copied()
            .collect();

        for l in &config.listeners {
            if l.protocol == Protocol::TcpUdp {
                continue;
            }
            let key = (l.port, l.protocol);
            if let Some(m) = self.listeners.get(&key) {
                if m.fingerprint != ListenerFingerprint::from_listener(l) {
                    to_stop.push(key);
                }
            }
        }

        for key in to_stop {
            if let Some(m) = self.listeners.remove(&key) {
                m.handle.abort();
                let _ = m.handle.await;
                let rid = m.fingerprint.rule_id;
                if !desired_rule_ids.contains(&rid)
                    && !self
                        .listeners
                        .values()
                        .any(|live| live.fingerprint.rule_id == rid)
                {
                    self.counter.prune_rule(rid);
                }
            }
        }

        let mut spawned_smart = false;

        for listener in &config.listeners {
            if listener.protocol == Protocol::TcpUdp {
                continue;
            }
            let key = (listener.port, listener.protocol);
            if self.listeners.contains_key(&key) {
                continue;
            }

            let source_ipv4 = match listener.outbound_bind_ipv4 {
                Some(ref raw) => match raw.trim().parse::<Ipv4Addr>() {
                    Ok(ip) => Some(ip),
                    Err(e) => {
                        self.listener_errors.lock().await.push(ListenerError {
                            port: listener.port,
                            protocol: listener.protocol.as_str().to_string(),
                            error: format!("invalid outbound_bind_ipv4 '{raw}': {e}"),
                        });
                        continue;
                    }
                },
                None => self.default_outbound_ipv4,
            };

            let ip_v4 = parse_listen_ip(&self.listen_ipv4);
            let ip_v6 = parse_listen_ip(&self.listen_ipv6);
            let targets = listener.targets.clone();
            let selector = Arc::new(TargetSelector::new(
                listener.load_balance_strategy,
                targets.len(),
            ));
            let listener_selector = Arc::clone(&selector);
            let counter = Arc::clone(&self.counter);
            let connections = Arc::clone(&self.connections);
            let port = listener.port;
            let rule_id = listener.rule_id;
            let proto_str = listener.protocol.as_str().to_string();

            let handle = match listener.protocol {
                Protocol::Tcp => {
                    let mut v4_listener = None;
                    let mut v6_listener = None;
                    if let Some(ip4) = ip_v4 {
                        match bind_tcp_listener(ip4, port) {
                            Ok(l) => v4_listener = Some(l),
                            Err(e) => {
                                tracing::error!("TCP IPv4 bind {}:{} failed: {}", ip4, port, e);
                                self.listener_errors.lock().await.push(ListenerError {
                                    port,
                                    protocol: proto_str.clone(),
                                    error: format!("IPv4: {e}"),
                                });
                            }
                        }
                    }
                    if let Some(ip6) = ip_v6 {
                        match bind_tcp_listener(ip6, port) {
                            Ok(l) => v6_listener = Some(l),
                            Err(e) => {
                                tracing::warn!(
                                    "TCP IPv6 bind [{}]:{} failed: {} — IPv4 continues",
                                    ip6,
                                    port,
                                    e
                                );
                                self.listener_errors.lock().await.push(ListenerError {
                                    port,
                                    protocol: proto_str.clone(),
                                    error: format!("IPv6: {e}"),
                                });
                            }
                        }
                    }
                    if v4_listener.is_none() && v6_listener.is_none() {
                        continue;
                    }
                    let pp = Arc::new(listener.proxy_protocol.clone());
                    let bp = Arc::new(listener.blocked_protocols.clone());
                    tokio::spawn(async move {
                        type SrvResult = Result<(), Box<dyn std::error::Error + Send + Sync>>;
                        let (tgt4, sel4, ctr4, cn4, pp4, bp4) = (
                            targets.clone(),
                            Arc::clone(&selector),
                            Arc::clone(&counter),
                            Arc::clone(&connections),
                            Arc::clone(&pp),
                            Arc::clone(&bp),
                        );
                        let v4_fut = async move {
                            if let Some(l) = v4_listener {
                                tcp::serve_tcp_listener(
                                    l,
                                    tgt4,
                                    sel4,
                                    ctr4,
                                    cn4,
                                    rule_id,
                                    source_ipv4,
                                    pp4,
                                    bp4,
                                )
                                .await
                            } else {
                                std::future::pending::<SrvResult>().await
                            }
                        };
                        let v6_fut = async move {
                            if let Some(l) = v6_listener {
                                tcp::serve_tcp_listener(
                                    l,
                                    targets,
                                    selector,
                                    counter,
                                    connections,
                                    rule_id,
                                    source_ipv4,
                                    pp,
                                    bp,
                                )
                                .await
                            } else {
                                std::future::pending::<SrvResult>().await
                            }
                        };
                        tokio::select! {
                            r = v4_fut => {
                                if let Err(e) = r {
                                    tracing::error!("TCP v4 listener ended (rule {}): {}", rule_id, e);
                                }
                            }
                            r = v6_fut => {
                                if let Err(e) = r {
                                    tracing::error!("TCP v6 listener ended (rule {}): {}", rule_id, e);
                                }
                            }
                        }
                    })
                }
                Protocol::Udp => {
                    let mut v4_sock = None;
                    let mut v6_sock = None;
                    if let Some(ip4) = ip_v4 {
                        match bind_udp_socket(ip4, port) {
                            Ok(s) => v4_sock = Some(Arc::new(s)),
                            Err(e) => {
                                tracing::error!("UDP IPv4 bind {}:{} failed: {}", ip4, port, e);
                                self.listener_errors.lock().await.push(ListenerError {
                                    port,
                                    protocol: proto_str.clone(),
                                    error: format!("IPv4: {e}"),
                                });
                            }
                        }
                    }
                    if let Some(ip6) = ip_v6 {
                        match bind_udp_socket(ip6, port) {
                            Ok(s) => v6_sock = Some(Arc::new(s)),
                            Err(e) => {
                                tracing::warn!(
                                    "UDP IPv6 bind [{}]:{} failed: {} — IPv4 continues",
                                    ip6,
                                    port,
                                    e
                                );
                                self.listener_errors.lock().await.push(ListenerError {
                                    port,
                                    protocol: proto_str.clone(),
                                    error: format!("IPv6: {e}"),
                                });
                            }
                        }
                    }
                    if v4_sock.is_none() && v6_sock.is_none() {
                        continue;
                    }
                    tokio::spawn(async move {
                        type SrvResult = Result<(), Box<dyn std::error::Error + Send + Sync>>;
                        let (tgt4, sel4, ctr4, cn4) = (
                            targets.clone(),
                            Arc::clone(&selector),
                            Arc::clone(&counter),
                            Arc::clone(&connections),
                        );
                        let v4_fut = async move {
                            if let Some(s) = v4_sock {
                                udp::serve_udp_listener(
                                    s,
                                    tgt4,
                                    sel4,
                                    ctr4,
                                    cn4,
                                    rule_id,
                                    source_ipv4,
                                )
                                .await
                            } else {
                                std::future::pending::<SrvResult>().await
                            }
                        };
                        let v6_fut = async move {
                            if let Some(s) = v6_sock {
                                udp::serve_udp_listener(
                                    s,
                                    targets,
                                    selector,
                                    counter,
                                    connections,
                                    rule_id,
                                    source_ipv4,
                                )
                                .await
                            } else {
                                std::future::pending::<SrvResult>().await
                            }
                        };
                        tokio::select! {
                            r = v4_fut => {
                                if let Err(e) = r {
                                    tracing::error!("UDP v4 listener ended (rule {}): {}", rule_id, e);
                                }
                            }
                            r = v6_fut => {
                                if let Err(e) = r {
                                    tracing::error!("UDP v6 listener ended (rule {}): {}", rule_id, e);
                                }
                            }
                        }
                    })
                }
                Protocol::TcpUdp => continue,
            };

            let fp = ListenerFingerprint::from_listener(listener);
            if listener.load_balance_strategy == LoadBalanceStrategy::Smart {
                spawned_smart = true;
            }
            self.listeners.insert(
                key,
                ManagedListener {
                    handle,
                    fingerprint: fp,
                    selector: listener_selector,
                    load_balance_strategy: listener.load_balance_strategy,
                },
            );
            let _ = SocketAddr::from(([0, 0, 0, 0], port));
        }

        if spawned_smart && !self.smart_probe_targets().is_empty() {
            self.probe_notify.notify_one();
        }
    }

    fn resolve_source_ipv4(&self, fp: &ListenerFingerprint) -> Option<Ipv4Addr> {
        fp.outbound_bind_ipv4
            .as_deref()
            .map(str::trim)
            .and_then(|s| s.parse::<Ipv4Addr>().ok())
            .or(self.default_outbound_ipv4)
    }

    pub fn smart_probe_targets(&self) -> Vec<SmartProbeTarget> {
        type GroupKey = (i64, Option<Ipv4Addr>, Vec<String>);
        let mut groups: HashMap<GroupKey, Vec<Arc<TargetSelector>>> = HashMap::new();

        for ((_, proto), m) in &self.listeners {
            if *proto != Protocol::Tcp
                || m.load_balance_strategy != LoadBalanceStrategy::Smart
                || m.fingerprint.targets.is_empty()
            {
                continue;
            }
            let key = (
                m.fingerprint.rule_id,
                self.resolve_source_ipv4(&m.fingerprint),
                m.fingerprint.targets.clone(),
            );
            groups.entry(key).or_default().push(Arc::clone(&m.selector));
        }

        for ((_, proto), m) in &self.listeners {
            if *proto != Protocol::Udp || m.load_balance_strategy != LoadBalanceStrategy::Smart {
                continue;
            }
            let key = (
                m.fingerprint.rule_id,
                self.resolve_source_ipv4(&m.fingerprint),
                m.fingerprint.targets.clone(),
            );
            if let Some(selectors) = groups.get_mut(&key) {
                selectors.push(Arc::clone(&m.selector));
            }
        }

        let mut out: Vec<SmartProbeTarget> = groups
            .into_iter()
            .map(|((rule_id, source_ipv4, targets), selectors)| SmartProbeTarget {
                rule_id,
                targets,
                source_ipv4,
                selectors,
            })
            .collect();
        out.sort_by(|a, b| {
            a.rule_id
                .cmp(&b.rule_id)
                .then_with(|| a.source_ipv4.cmp(&b.source_ipv4))
                .then_with(|| a.targets.cmp(&b.targets))
        });
        out
    }

    pub fn probe_specs(&self) -> Vec<ProbeSpec> {
        let mut by_rule: HashMap<i64, ProbeSpec> = HashMap::new();
        for ((_, proto), m) in &self.listeners {
            if *proto != Protocol::Tcp {
                continue;
            }
            let target = if m.load_balance_strategy == LoadBalanceStrategy::Smart {
                m.fingerprint
                    .targets
                    .get(m.selector.preferred_index())
                    .filter(|t| !t.trim().is_empty())
                    .or_else(|| m.fingerprint.targets.iter().find(|t| !t.trim().is_empty()))
                    .cloned()
            } else {
                m.fingerprint
                    .targets
                    .iter()
                    .find(|t| !t.trim().is_empty())
                    .cloned()
            };
            let Some(target) = target else {
                continue;
            };
            let source_ipv4 = self.resolve_source_ipv4(&m.fingerprint);
            by_rule.insert(
                m.fingerprint.rule_id,
                ProbeSpec {
                    rule_id: m.fingerprint.rule_id,
                    target,
                    protocol: *proto,
                    source_ipv4,
                },
            );
        }
        let mut specs: Vec<ProbeSpec> = by_rule.into_values().collect();
        specs.sort_by_key(|s| s.rule_id);
        specs
    }

    pub async fn shutdown(&mut self) {
        for (_, m) in self.listeners.drain() {
            m.handle.abort();
            let _ = m.handle.await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use conduit_deck_shared::models::ProxyProtocolVersion;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};

    fn test_cfg() -> NodeConfig {
        NodeConfig {
            panel_url: "http://127.0.0.1:18900".into(),
            token: "test-token".into(),
            poll_interval: 5,
            listen_ipv4: "127.0.0.1".into(),
            listen_ipv6: String::new(),
            default_outbound_ipv4: None,
            control_proxy: None,
            disable_terminal: false,
            cache_path: std::path::PathBuf::from("test-cache.json"),
        }
    }

    fn free_port() -> u16 {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        l.local_addr().unwrap().port()
    }

    #[tokio::test]
    async fn two_hop_ix_chain_forwards_tcp_with_proxy_protocol_v2() {
        // Echo server that verifies incoming PROXY protocol v2 header, strips it,
        // and echoes back both the parsed client IP presence and payload.
        let echo_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let echo_addr = echo_listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut s, _) = echo_listener.accept().await.unwrap();
            let pp = crate::forwarder::proxy_protocol::read_header(&mut s)
                .await
                .unwrap();
            assert!(pp.src.is_some());
            let mut payload = pp.leftover;
            let mut buf = [0u8; 64];
            if payload.is_empty() {
                let n = s.read(&mut buf).await.unwrap();
                payload.extend_from_slice(&buf[..n]);
            }
            s.write_all(&payload).await.unwrap();
        });

        let entry_port = free_port();
        let ix_port = free_port();

        let cfg = test_cfg();
        let entry_counter = Arc::new(TrafficCounter::new());
        let exit_counter = Arc::new(TrafficCounter::new());
        let mut entry_mgr =
            ForwarderManager::new(Arc::clone(&entry_counter), Arc::new(ConnectionTracker::new()), &cfg);
        let mut exit_mgr =
            ForwarderManager::new(Arc::clone(&exit_counter), Arc::new(ConnectionTracker::new()), &cfg);

        entry_mgr
            .apply_config(&NodeConfigResponse {
                revision: 1,
            peer_ips: Vec::new(),
            edge: None,
                listeners: vec![ListenerConfig {
                    rule_id: 7,
                    port: entry_port,
                    protocol: Protocol::Tcp,
                    targets: vec![format!("127.0.0.1:{ix_port}")],
                    load_balance_strategy: LoadBalanceStrategy::First,
                    outbound_bind_ipv4: Some("127.0.0.1".into()),
                    proxy_protocol: ProxyProtocolConfig {
                        send: ProxyProtocolVersion::V2,
                        accept: false,
                        trusted: vec![],
                    },
                    blocked_protocols: Vec::new(),
                }],
            })
            .await;

        exit_mgr
            .apply_config(&NodeConfigResponse {
                revision: 1,
            peer_ips: Vec::new(),
            edge: None,
                listeners: vec![ListenerConfig {
                    rule_id: 7,
                    port: ix_port,
                    protocol: Protocol::Tcp,
                    targets: vec![echo_addr.to_string()],
                    load_balance_strategy: LoadBalanceStrategy::First,
                    outbound_bind_ipv4: Some("127.0.0.1".into()),
                    proxy_protocol: ProxyProtocolConfig {
                        send: ProxyProtocolVersion::V2,
                        accept: true,
                        trusted: vec!["127.0.0.1".into()],
                    },
                    blocked_protocols: Vec::new(),
                }],
            })
            .await;

        let mut client = TcpStream::connect(format!("127.0.0.1:{entry_port}"))
            .await
            .unwrap();
        client.write_all(b"IX-TUNNEL-OK").await.unwrap();
        let mut reply = [0u8; 32];
        let n = client.read(&mut reply).await.unwrap();
        assert_eq!(&reply[..n], b"IX-TUNNEL-OK");

        let deltas = entry_counter.drain_deltas();
        assert_eq!(deltas.len(), 1);
        assert_eq!(deltas[0].rule_id, 7);
        assert_eq!(deltas[0].upload, 12);
        assert_eq!(deltas[0].download, 12);

        entry_mgr.shutdown().await;
        exit_mgr.shutdown().await;
    }

    #[tokio::test]
    async fn probe_specs_exempts_pure_udp_rules_while_keeping_tcp_and_dual_rules() {
        let cfg = test_cfg();
        let mut mgr = ForwarderManager::new(
            Arc::new(TrafficCounter::new()),
            Arc::new(ConnectionTracker::new()),
            &cfg,
        );
        let tcp_port = free_port();
        let udp_only_port = free_port();
        let dual_port = free_port();

        mgr.apply_config(&NodeConfigResponse {
            revision: 1,
            peer_ips: Vec::new(),
            edge: None,
            listeners: vec![
                ListenerConfig {
                    rule_id: 10,
                    port: tcp_port,
                    protocol: Protocol::Tcp,
                    targets: vec!["127.0.0.1:18080".into()],
                    load_balance_strategy: LoadBalanceStrategy::First,
                    outbound_bind_ipv4: None,
                    proxy_protocol: ProxyProtocolConfig::default(),
                    blocked_protocols: Vec::new(),
                },
                ListenerConfig {
                    rule_id: 20,
                    port: udp_only_port,
                    protocol: Protocol::Udp,
                    targets: vec!["127.0.0.1:51820".into()],
                    load_balance_strategy: LoadBalanceStrategy::First,
                    outbound_bind_ipv4: None,
                    proxy_protocol: ProxyProtocolConfig::default(),
                    blocked_protocols: Vec::new(),
                },
                ListenerConfig {
                    rule_id: 30,
                    port: dual_port,
                    protocol: Protocol::Tcp,
                    targets: vec!["127.0.0.1:8443".into()],
                    load_balance_strategy: LoadBalanceStrategy::First,
                    outbound_bind_ipv4: None,
                    proxy_protocol: ProxyProtocolConfig::default(),
                    blocked_protocols: Vec::new(),
                },
                ListenerConfig {
                    rule_id: 30,
                    port: dual_port,
                    protocol: Protocol::Udp,
                    targets: vec!["127.0.0.1:8443".into()],
                    load_balance_strategy: LoadBalanceStrategy::First,
                    outbound_bind_ipv4: None,
                    proxy_protocol: ProxyProtocolConfig::default(),
                    blocked_protocols: Vec::new(),
                },
            ],
        })
        .await;

        let specs = mgr.probe_specs();
        let ids: Vec<i64> = specs.iter().map(|s| s.rule_id).collect();
        assert_eq!(ids, vec![10, 30]);
        assert!(specs.iter().all(|s| s.protocol == Protocol::Tcp));

        mgr.shutdown().await;
    }

    #[tokio::test]
    async fn smart_probe_targets_links_tcp_udp_and_exempts_pure_udp_and_non_smart() {
        let cfg = test_cfg();
        let mut mgr = ForwarderManager::new(
            Arc::new(TrafficCounter::new()),
            Arc::new(ConnectionTracker::new()),
            &cfg,
        );
        let smart_dual_port = free_port();
        let smart_udp_only_port = free_port();
        let failover_tcp_port = free_port();

        mgr.apply_config(&NodeConfigResponse {
            revision: 1,
            peer_ips: Vec::new(),
            edge: None,
            listeners: vec![
                ListenerConfig {
                    rule_id: 1,
                    port: smart_dual_port,
                    protocol: Protocol::Tcp,
                    targets: vec!["127.0.0.1:9001".into(), "127.0.0.1:9002".into()],
                    load_balance_strategy: LoadBalanceStrategy::Smart,
                    outbound_bind_ipv4: None,
                    proxy_protocol: ProxyProtocolConfig::default(),
                    blocked_protocols: Vec::new(),
                },
                ListenerConfig {
                    rule_id: 1,
                    port: smart_dual_port,
                    protocol: Protocol::Udp,
                    targets: vec!["127.0.0.1:9001".into(), "127.0.0.1:9002".into()],
                    load_balance_strategy: LoadBalanceStrategy::Smart,
                    outbound_bind_ipv4: None,
                    proxy_protocol: ProxyProtocolConfig::default(),
                    blocked_protocols: Vec::new(),
                },
                ListenerConfig {
                    rule_id: 2,
                    port: smart_udp_only_port,
                    protocol: Protocol::Udp,
                    targets: vec!["127.0.0.1:51820".into(), "127.0.0.1:51821".into()],
                    load_balance_strategy: LoadBalanceStrategy::Smart,
                    outbound_bind_ipv4: None,
                    proxy_protocol: ProxyProtocolConfig::default(),
                    blocked_protocols: Vec::new(),
                },
                ListenerConfig {
                    rule_id: 3,
                    port: failover_tcp_port,
                    protocol: Protocol::Tcp,
                    targets: vec!["127.0.0.1:8080".into()],
                    load_balance_strategy: LoadBalanceStrategy::Failover,
                    outbound_bind_ipv4: None,
                    proxy_protocol: ProxyProtocolConfig::default(),
                    blocked_protocols: Vec::new(),
                },
            ],
        })
        .await;

        let smart = mgr.smart_probe_targets();
        assert_eq!(smart.len(), 1);
        assert_eq!(smart[0].rule_id, 1);
        assert_eq!(
            smart[0].targets,
            vec!["127.0.0.1:9001".to_string(), "127.0.0.1:9002".to_string()]
        );
        // Shares RTT updates across both TCP and UDP selectors for the dual-stack rule.
        assert_eq!(smart[0].selectors.len(), 2);

        mgr.shutdown().await;
    }

    #[tokio::test]
    async fn smart_listener_prefers_faster_probed_target_for_forwarding_and_probe_specs() {
        let spawn_echo = |tag: &'static [u8]| async move {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            let handle = tokio::spawn(async move {
                while let Ok((mut s, _)) = listener.accept().await {
                    let mut buf = [0u8; 32];
                    let n = s.read(&mut buf).await.unwrap_or(0);
                    let _ = s.write_all(tag).await;
                    if n > 0 {
                        let _ = s.write_all(&buf[..n]).await;
                    }
                }
            });
            (addr, handle)
        };

        let (addr_a, task_a) = spawn_echo(b"A:").await;
        let (addr_b, task_b) = spawn_echo(b"B:").await;
        let listen_port = free_port();

        let cfg = test_cfg();
        let mut mgr = ForwarderManager::new(
            Arc::new(TrafficCounter::new()),
            Arc::new(ConnectionTracker::new()),
            &cfg,
        );
        mgr.apply_config(&NodeConfigResponse {
            revision: 1,
            peer_ips: Vec::new(),
            edge: None,
            listeners: vec![ListenerConfig {
                rule_id: 77,
                port: listen_port,
                protocol: Protocol::Tcp,
                targets: vec![addr_a.to_string(), addr_b.to_string()],
                load_balance_strategy: LoadBalanceStrategy::Smart,
                outbound_bind_ipv4: Some("127.0.0.1".into()),
                proxy_protocol: ProxyProtocolConfig::default(),
                blocked_protocols: Vec::new(),
            }],
        })
        .await;

        let smart = mgr.smart_probe_targets();
        assert_eq!(smart.len(), 1);
        for sel in &smart[0].selectors {
            sel.record_probe_rtt(0, Some(80.0));
            sel.record_probe_rtt(1, Some(10.0));
        }

        let specs = mgr.probe_specs();
        assert_eq!(specs.len(), 1);
        assert_eq!(specs[0].target, addr_b.to_string());

        let mut client = TcpStream::connect(format!("127.0.0.1:{listen_port}"))
            .await
            .unwrap();
        client.write_all(b"ping").await.unwrap();
        let mut buf = [0u8; 32];
        let n = client.read(&mut buf).await.unwrap();
        assert_eq!(&buf[..n], b"B:ping");

        mgr.shutdown().await;
        task_a.abort();
        task_b.abort();
    }

    #[tokio::test]
    async fn blocked_protocols_rejects_before_dial_and_hot_reloads() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let target_accepts = Arc::new(AtomicUsize::new(0));
        let target_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let target_addr = target_listener.local_addr().unwrap();
        let accepts_ref = Arc::clone(&target_accepts);
        let target_task = tokio::spawn(async move {
            while let Ok((mut s, _)) = target_listener.accept().await {
                accepts_ref.fetch_add(1, Ordering::SeqCst);
                tokio::spawn(async move {
                    let mut buf = [0u8; 256];
                    while let Ok(n) = s.read(&mut buf).await {
                        if n == 0 {
                            break;
                        }
                        let _ = s.write_all(&buf[..n]).await;
                    }
                });
            }
        });

        let listen_port = free_port();
        let cfg = test_cfg();
        let mut mgr = ForwarderManager::new(
            Arc::new(TrafficCounter::new()),
            Arc::new(ConnectionTracker::new()),
            &cfg,
        );

        async fn apply_with_blocked(
            mgr: &mut ForwarderManager,
            port: u16,
            target: std::net::SocketAddr,
            rev: u64,
            blocked: Vec<BlockedProtocol>,
        ) {
            let listeners = vec![ListenerConfig {
                rule_id: 99,
                port,
                protocol: Protocol::Tcp,
                targets: vec![target.to_string()],
                load_balance_strategy: LoadBalanceStrategy::First,
                outbound_bind_ipv4: Some("127.0.0.1".into()),
                proxy_protocol: ProxyProtocolConfig::default(),
                blocked_protocols: blocked,
            }];
            mgr.apply_config(&NodeConfigResponse {
                revision: rev,
                listeners,
                peer_ips: Vec::new(),
            edge: None,
            })
                .await;
        }

        apply_with_blocked(
            &mut mgr,
            listen_port,
            target_addr,
            1,
            BlockedProtocol::ALL.to_vec(),
        )
        .await;

        async fn expect_blocked(port: u16, chunks: &[&[u8]]) {
            let mut c = TcpStream::connect(format!("127.0.0.1:{port}"))
                .await
                .unwrap();
            for chunk in chunks {
                c.write_all(chunk).await.unwrap();
                tokio::time::sleep(std::time::Duration::from_millis(15)).await;
            }
            let mut buf = [0u8; 64];
            let res = tokio::time::timeout(std::time::Duration::from_secs(2), c.read(&mut buf))
                .await
                .expect("blocked read timeout");
            match res {
                Ok(0) | Err(_) => {}
                Ok(n) => panic!("expected EOF/reset for blocked payload, got {n} bytes"),
            }
        }

        // 1. Block HTTP, TLS, SOCKS5, FET, and fragmented HTTP/TLS without dialing target
        expect_blocked(listen_port, &[b"GET / HTTP/1.1\r\nHost: a.com\r\n\r\n"]).await;
        let mut tls_hello = vec![0x16, 0x03, 0x01, 0x00, 0x20, 0x01, 0x00, 0x00, 0x1c, 0x03, 0x03];
        tls_hello.extend_from_slice(&[0xab; 26]);
        expect_blocked(listen_port, &[&tls_hello]).await;
        expect_blocked(listen_port, &[&[0x05, 0x01, 0x00]]).await;

        let fet: Vec<u8> = (0..48)
            .map(|i| {
                let raw = ((i * 73 + 19) & 0xff) as u8;
                if i % 2 == 0 {
                    raw & 0x1f | 0x80
                } else {
                    (!raw) & 0x1f | 0x80
                }
            })
            .collect();
        expect_blocked(listen_port, &[&fet]).await;

        // Fragmented HTTP & fragmented TLS across multiple TCP segments
        expect_blocked(listen_port, &[b"GET ", b"/path HTTP/1.1\r\n\r\n"]).await;
        expect_blocked(listen_port, &[&tls_hello[..4], &tls_hello[4..]]).await;

        // Immediate TCP health probe EOF closes cleanly without dialing target
        {
            let c = TcpStream::connect(format!("127.0.0.1:{listen_port}"))
                .await
                .unwrap();
            drop(c);
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        assert_eq!(
            target_accepts.load(Ordering::SeqCst),
            0,
            "blocked traffic and probes must never dial outbound target"
        );

        // Allowed non-blocked protocol (SSH banner) forwards cleanly
        {
            let mut c = TcpStream::connect(format!("127.0.0.1:{listen_port}"))
                .await
                .unwrap();
            c.write_all(b"SSH-2.0-OpenSSH_9.0\r\n").await.unwrap();
            let mut buf = [0u8; 64];
            let n = c.read(&mut buf).await.unwrap();
            assert_eq!(&buf[..n], b"SSH-2.0-OpenSSH_9.0\r\n");
        }
        assert_eq!(target_accepts.load(Ordering::SeqCst), 1);

        // Hot-reload removing TLS from blocked_protocols allows TLS while still blocking HTTP
        apply_with_blocked(
            &mut mgr,
            listen_port,
            target_addr,
            2,
            vec![BlockedProtocol::Socks, BlockedProtocol::Fet, BlockedProtocol::Http],
        )
        .await;
        expect_blocked(listen_port, &[b"CONNECT a.com:443 HTTP/1.1\r\n\r\n"]).await;
        {
            let mut c = TcpStream::connect(format!("127.0.0.1:{listen_port}"))
                .await
                .unwrap();
            c.write_all(&tls_hello).await.unwrap();
            let mut buf = [0u8; 64];
            let n = c.read(&mut buf).await.unwrap();
            assert_eq!(&buf[..n], tls_hello.as_slice());
        }
        assert_eq!(target_accepts.load(Ordering::SeqCst), 2);

        mgr.shutdown().await;
        target_task.abort();
    }

    #[tokio::test]
    async fn blocked_protocols_strips_proxy_protocol_v2_and_handles_server_speaks_first() {
        // Test 1: PROXY protocol v2 + blocked_protocols (strips PPv2 before inspecting inner payload)
        let echo_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let echo_addr = echo_listener.local_addr().unwrap();
        let echo_accepts = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let accepts_ref = Arc::clone(&echo_accepts);
        let echo_task = tokio::spawn(async move {
            while let Ok((mut s, _)) = echo_listener.accept().await {
                accepts_ref.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                tokio::spawn(async move {
                    let mut buf = [0u8; 128];
                    while let Ok(n) = s.read(&mut buf).await {
                        if n == 0 {
                            break;
                        }
                        let _ = s.write_all(&buf[..n]).await;
                    }
                });
            }
        });

        let pp_port = free_port();
        let cfg = test_cfg();
        let mut mgr = ForwarderManager::new(
            Arc::new(TrafficCounter::new()),
            Arc::new(ConnectionTracker::new()),
            &cfg,
        );
        mgr.apply_config(&NodeConfigResponse {
            revision: 1,
            peer_ips: Vec::new(),
            edge: None,
            listeners: vec![ListenerConfig {
                rule_id: 101,
                port: pp_port,
                protocol: Protocol::Tcp,
                targets: vec![echo_addr.to_string()],
                load_balance_strategy: LoadBalanceStrategy::First,
                outbound_bind_ipv4: Some("127.0.0.1".into()),
                proxy_protocol: ProxyProtocolConfig {
                    send: ProxyProtocolVersion::Off,
                    accept: true,
                    trusted: vec!["127.0.0.1".into()],
                },
                blocked_protocols: vec![BlockedProtocol::Http, BlockedProtocol::Tls],
            }],
        })
        .await;

        let pp_hdr = crate::forwarder::proxy_protocol::encode(
            ProxyProtocolVersion::V2,
            "1.2.3.4:12345".parse().unwrap(),
            "5.6.7.8:443".parse().unwrap(),
        );
        {
            let mut c = TcpStream::connect(format!("127.0.0.1:{pp_port}"))
                .await
                .unwrap();
            let mut combined = pp_hdr.clone();
            combined.extend_from_slice(b"GET / HTTP/1.1\r\n\r\n");
            c.write_all(&combined).await.unwrap();
            let mut buf = [0u8; 64];
            let n = c.read(&mut buf).await.unwrap_or(0);
            assert_eq!(n, 0);
        }
        assert_eq!(echo_accepts.load(std::sync::atomic::Ordering::SeqCst), 0);

        {
            let mut c = TcpStream::connect(format!("127.0.0.1:{pp_port}"))
                .await
                .unwrap();
            let mut combined = pp_hdr;
            combined.extend_from_slice(b"SSH-2.0-OpenSSH_9.0\r\n");
            c.write_all(&combined).await.unwrap();
            let mut buf = [0u8; 64];
            let n = c.read(&mut buf).await.unwrap();
            assert_eq!(&buf[..n], b"SSH-2.0-OpenSSH_9.0\r\n");
        }
        assert_eq!(echo_accepts.load(std::sync::atomic::Ordering::SeqCst), 1);

        // Test 2: Server-speaks-first protocol (banner sent before client writes, >500ms delay)
        let ssf_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let ssf_addr = ssf_listener.local_addr().unwrap();
        let ssf_client_bytes = Arc::new(tokio::sync::Mutex::new(Vec::<Vec<u8>>::new()));
        let seen_ref = Arc::clone(&ssf_client_bytes);
        let ssf_task = tokio::spawn(async move {
            while let Ok((mut s, _)) = ssf_listener.accept().await {
                let seen = Arc::clone(&seen_ref);
                tokio::spawn(async move {
                    let _ = s.write_all(b"220 ready\r\n").await;
                    let mut buf = [0u8; 128];
                    if let Ok(n) = s.read(&mut buf).await {
                        if n > 0 {
                            seen.lock().await.push(buf[..n].to_vec());
                            let _ = s.write_all(&buf[..n]).await;
                        }
                    }
                });
            }
        });

        let ssf_port = free_port();
        mgr.apply_config(&NodeConfigResponse {
            revision: 2,
            peer_ips: Vec::new(),
            edge: None,
            listeners: vec![ListenerConfig {
                rule_id: 102,
                port: ssf_port,
                protocol: Protocol::Tcp,
                targets: vec![ssf_addr.to_string()],
                load_balance_strategy: LoadBalanceStrategy::First,
                outbound_bind_ipv4: Some("127.0.0.1".into()),
                proxy_protocol: ProxyProtocolConfig::default(),
                blocked_protocols: vec![BlockedProtocol::Http],
            }],
        })
        .await;

        // Slow client receives server banner after 500ms pre-dial wait, then sends HTTP -> blocked before reaching server
        {
            let mut c = TcpStream::connect(format!("127.0.0.1:{ssf_port}"))
                .await
                .unwrap();
            let mut buf = [0u8; 64];
            let n = tokio::time::timeout(std::time::Duration::from_secs(2), c.read(&mut buf))
                .await
                .unwrap()
                .unwrap();
            assert_eq!(&buf[..n], b"220 ready\r\n");

            c.write_all(b"GET / HTTP/1.1\r\n\r\n").await.unwrap();
            let n2 = c.read(&mut buf).await.unwrap_or(0);
            assert_eq!(n2, 0);
        }
        assert!(ssf_client_bytes.lock().await.is_empty());

        // Slow client receives server banner, then sends allowed protocol -> forwarded cleanly
        {
            let mut c = TcpStream::connect(format!("127.0.0.1:{ssf_port}"))
                .await
                .unwrap();
            let mut buf = [0u8; 64];
            let n = tokio::time::timeout(std::time::Duration::from_secs(2), c.read(&mut buf))
                .await
                .unwrap()
                .unwrap();
            assert_eq!(&buf[..n], b"220 ready\r\n");

            c.write_all(b"EHLO client\r\n").await.unwrap();
            let n2 = c.read(&mut buf).await.unwrap();
            assert_eq!(&buf[..n2], b"EHLO client\r\n");
        }
        assert_eq!(ssf_client_bytes.lock().await.len(), 1);

        mgr.shutdown().await;
        echo_task.abort();
        ssf_task.abort();
    }

    #[tokio::test]
    async fn blocked_protocols_fails_closed_allows_fragmented_socks4a_under_fet_and_keeps_half_open() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        // 1. Fail-closed on slow-drip incomplete HTTP and >2KB URL prefix without dialing target
        let target_accepts = Arc::new(AtomicUsize::new(0));
        let target_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let target_addr = target_listener.local_addr().unwrap();
        let accepts_ref = Arc::clone(&target_accepts);
        let target_task = tokio::spawn(async move {
            while let Ok((mut s, _)) = target_listener.accept().await {
                accepts_ref.fetch_add(1, Ordering::SeqCst);
                tokio::spawn(async move {
                    let mut buf = [0u8; 256];
                    while let Ok(n) = s.read(&mut buf).await {
                        if n == 0 {
                            break;
                        }
                        let _ = s.write_all(&buf[..n]).await;
                    }
                });
            }
        });

        let cfg = test_cfg();
        let mut mgr = ForwarderManager::new(
            Arc::new(TrafficCounter::new()),
            Arc::new(ConnectionTracker::new()),
            &cfg,
        );
        let http_port = free_port();
        let fet_port = free_port();
        let half_open_port = free_port();

        // Server that immediately half-closes write side after sending banner, then echoes client payload
        let hc_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let hc_addr = hc_listener.local_addr().unwrap();
        let hc_received = Arc::new(tokio::sync::Mutex::new(Vec::<Vec<u8>>::new()));
        let hc_ref = Arc::clone(&hc_received);
        let hc_task = tokio::spawn(async move {
            while let Ok((mut s, _)) = hc_listener.accept().await {
                let rec = Arc::clone(&hc_ref);
                tokio::spawn(async move {
                    let _ = s.write_all(b"220 half-close-banner\r\n").await;
                    let _ = s.shutdown().await;
                    let mut buf = [0u8; 128];
                    if let Ok(n) = s.read(&mut buf).await {
                        if n > 0 {
                            rec.lock().await.push(buf[..n].to_vec());
                        }
                    }
                });
            }
        });

        mgr.apply_config(&NodeConfigResponse {
            revision: 1,
            peer_ips: Vec::new(),
            edge: None,
            listeners: vec![
                ListenerConfig {
                    rule_id: 201,
                    port: http_port,
                    protocol: Protocol::Tcp,
                    targets: vec![target_addr.to_string()],
                    load_balance_strategy: LoadBalanceStrategy::First,
                    outbound_bind_ipv4: Some("127.0.0.1".into()),
                    proxy_protocol: ProxyProtocolConfig::default(),
                    blocked_protocols: vec![BlockedProtocol::Http],
                },
                ListenerConfig {
                    rule_id: 202,
                    port: fet_port,
                    protocol: Protocol::Tcp,
                    targets: vec![target_addr.to_string()],
                    load_balance_strategy: LoadBalanceStrategy::First,
                    outbound_bind_ipv4: Some("127.0.0.1".into()),
                    proxy_protocol: ProxyProtocolConfig::default(),
                    blocked_protocols: vec![BlockedProtocol::Fet],
                },
                ListenerConfig {
                    rule_id: 203,
                    port: half_open_port,
                    protocol: Protocol::Tcp,
                    targets: vec![hc_addr.to_string()],
                    load_balance_strategy: LoadBalanceStrategy::First,
                    outbound_bind_ipv4: Some("127.0.0.1".into()),
                    proxy_protocol: ProxyProtocolConfig::default(),
                    blocked_protocols: vec![BlockedProtocol::Http],
                },
            ],
        })
        .await;

        // Slow-drip incomplete "GET " (>1s SNIFF_MORE_TIMEOUT) -> fails closed without dialing target
        {
            let mut c = TcpStream::connect(format!("127.0.0.1:{http_port}"))
                .await
                .unwrap();
            c.write_all(b"GET ").await.unwrap();
            let mut buf = [0u8; 32];
            let res = tokio::time::timeout(std::time::Duration::from_secs(3), c.read(&mut buf))
                .await
                .expect("slow-drip fail-closed timeout");
            assert!(matches!(res, Ok(0) | Err(_)));
        }

        // Over-2KB incomplete HTTP request prefix -> fails closed without dialing target
        {
            let mut c = TcpStream::connect(format!("127.0.0.1:{http_port}"))
                .await
                .unwrap();
            let mut big_get = b"GET /".to_vec();
            big_get.extend(std::iter::repeat_n(b'x', 2200));
            c.write_all(&big_get).await.unwrap();
            let mut buf = [0u8; 32];
            let res = tokio::time::timeout(std::time::Duration::from_secs(2), c.read(&mut buf))
                .await
                .expect("over-2KB fail-closed timeout");
            assert!(matches!(res, Ok(0) | Err(_)));
        }
        assert_eq!(target_accepts.load(Ordering::SeqCst), 0);

        // Fragmented >=16B SOCKS4a request with ONLY FET blocked -> allowed once trailing NUL arrives
        {
            let mut socks4a = vec![0x04, 0x01, 0x01, 0xbb, 0, 0, 0, 1, 0x00];
            socks4a.extend_from_slice(b"example.com\0");
            let mut c = TcpStream::connect(format!("127.0.0.1:{fet_port}"))
                .await
                .unwrap();
            c.write_all(&socks4a[..18]).await.unwrap();
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            c.write_all(&socks4a[18..]).await.unwrap();
            let mut buf = [0u8; 64];
            let n = tokio::time::timeout(std::time::Duration::from_secs(2), c.read(&mut buf))
                .await
                .unwrap()
                .unwrap();
            assert_eq!(&buf[..n], socks4a.as_slice());
        }
        assert_eq!(target_accepts.load(Ordering::SeqCst), 1);

        // Server half-close after banner + client waits >2.2s before sending allowed payload -> succeeds
        {
            let mut c = TcpStream::connect(format!("127.0.0.1:{half_open_port}"))
                .await
                .unwrap();
            let mut buf = [0u8; 64];
            let mut got = Vec::new();
            while let Ok(n) =
                tokio::time::timeout(std::time::Duration::from_secs(2), c.read(&mut buf))
                    .await
                    .unwrap()
            {
                if n == 0 {
                    break;
                }
                got.extend_from_slice(&buf[..n]);
            }
            assert_eq!(got, b"220 half-close-banner\r\n");

            tokio::time::sleep(std::time::Duration::from_millis(2200)).await;
            c.write_all(b"CLIENT-AFTER-HALF-CLOSE\r\n").await.unwrap();
            let _ = c.shutdown().await;
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
        assert_eq!(
            hc_received.lock().await.as_slice(),
            &[b"CLIENT-AFTER-HALF-CLOSE\r\n".to_vec()]
        );

        mgr.shutdown().await;
        target_task.abort();
        hc_task.abort();
    }
}
