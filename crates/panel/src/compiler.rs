use std::collections::{HashMap, HashSet};
use std::net::Ipv4Addr;

use conduit_deck_shared::models::{
    cert_matches_domain, BlockedProtocol, EdgeSite, EdgeTlsCert, ForwardRule,
    LandingProtocolSummary, LoadBalanceStrategy, Node, Protocol, ProxyProtocolVersion,
    RuleHopEndpoint, RuleMode,
};
use conduit_deck_shared::protocol::{
    ListenerConfig, NodeEdgeCertBundle, NodeEdgeConfig, NodeEdgeRoute, ProxyProtocolConfig,
};

pub fn format_host_port(host: &str, port: u16) -> String {
    let h = host.trim();
    if h.contains(':') && !h.starts_with('[') {
        format!("[{h}]:{port}")
    } else {
        format!("{h}:{port}")
    }
}

pub fn parse_port_range(raw: &str) -> (u16, u16) {
    let trimmed = raw.trim();
    if let Some((a, b)) = trimmed.split_once('-') {
        if let (Ok(lo), Ok(hi)) = (a.trim().parse::<u16>(), b.trim().parse::<u16>()) {
            if lo >= 1 && lo <= hi {
                return (lo, hi);
            }
        }
    }
    (10000, 60000)
}

pub fn protocols_conflict(a: Protocol, b: Protocol) -> bool {
    let a_tcp = matches!(a, Protocol::Tcp | Protocol::TcpUdp);
    let a_udp = matches!(a, Protocol::Udp | Protocol::TcpUdp);
    let b_tcp = matches!(b, Protocol::Tcp | Protocol::TcpUdp);
    let b_udp = matches!(b, Protocol::Udp | Protocol::TcpUdp);
    (a_tcp && b_tcp) || (a_udp && b_udp)
}

pub fn check_port_available(
    node_id: i64,
    port: u16,
    protocol: Protocol,
    rules: &[ForwardRule],
    exclude_rule_id: Option<i64>,
) -> bool {
    if port == 0 {
        return false;
    }
    for r in rules {
        if Some(r.id) == exclude_rule_id {
            continue;
        }
        if !protocols_conflict(r.protocol, protocol) {
            continue;
        }
        if r.port_bindings()
            .into_iter()
            .any(|(nid, p)| nid == node_id && p == port)
        {
            return false;
        }
    }
    true
}

pub fn auto_assign_port(
    node: &Node,
    protocol: Protocol,
    rules: &[ForwardRule],
    exclude_rule_id: Option<i64>,
    host_occupied_tcp: &[u16],
    host_occupied_udp: &[u16],
) -> Result<u16, String> {
    let (lo, hi) = parse_port_range(&node.port_range);
    let mut unavailable = HashSet::new();

    for r in rules {
        if Some(r.id) == exclude_rule_id {
            continue;
        }
        if !protocols_conflict(r.protocol, protocol) {
            continue;
        }
        for (nid, p) in r.port_bindings() {
            if nid == node.id {
                unavailable.insert(p);
            }
        }
    }

    if matches!(protocol, Protocol::Tcp | Protocol::TcpUdp) {
        unavailable.extend(host_occupied_tcp.iter().copied());
    }
    if matches!(protocol, Protocol::Udp | Protocol::TcpUdp) {
        unavailable.extend(host_occupied_udp.iter().copied());
    }

    let span = (hi as u32) - (lo as u32) + 1;
    let mut rand_bytes = [0u8; 4];
    let start_offset = if getrandom::getrandom(&mut rand_bytes).is_ok() {
        u32::from_le_bytes(rand_bytes) % span
    } else {
        0
    };

    for i in 0..span {
        let candidate = (lo as u32 + (start_offset + i) % span) as u16;
        if !unavailable.contains(&candidate) {
            return Ok(candidate);
        }
    }

    Err(format!(
        "节点 {} 端口范围 {}-{} 已无可用空闲端口（已避开已有规则与宿主机占用端口）",
        node.name, lo, hi
    ))
}

pub fn validate_optional_ipv4(raw: &Option<String>, field: &str) -> Result<Option<String>, String> {
    let Some(val) = raw.as_deref().map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    val.parse::<Ipv4Addr>()
        .map_err(|_| format!("{field}: '{val}' 不是合法的 IPv4 地址"))?;
    Ok(Some(val.to_string()))
}

fn dedup_non_empty(items: &[Option<&str>]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for item in items.iter().flatten() {
        let s = item.trim();
        if !s.is_empty() && seen.insert(s.to_string()) {
            out.push(s.to_string());
        }
    }
    out
}

pub fn ix_hop_host(node: &Node) -> &str {
    if !node.private_ip.trim().is_empty() {
        node.private_ip.trim()
    } else {
        node.public_ip.trim()
    }
}

pub fn egress_hop_host(node: &Node) -> &str {
    if !node.public_ip.trim().is_empty() {
        node.public_ip.trim()
    } else {
        node.private_ip.trim()
    }
}

#[allow(clippy::too_many_arguments)]
fn push_hop_listeners(
    out: &mut Vec<ListenerConfig>,
    rule: &ForwardRule,
    port: u16,
    targets: Vec<String>,
    lb: LoadBalanceStrategy,
    outbound_bind_ipv4: Option<String>,
    tcp_send: ProxyProtocolVersion,
    tcp_accept: bool,
    trusted: Vec<String>,
    blocked_protocols: &[BlockedProtocol],
) {
    for proto in rule.protocol.expand() {
        let (pp, bp) = if proto == Protocol::Tcp {
            (
                ProxyProtocolConfig {
                    send: tcp_send,
                    accept: tcp_accept,
                    trusted: if tcp_accept { trusted.clone() } else { Vec::new() },
                },
                blocked_protocols.to_vec(),
            )
        } else {
            (ProxyProtocolConfig::default(), Vec::new())
        };
        out.push(ListenerConfig {
            rule_id: rule.id,
            port,
            protocol: proto,
            targets: targets.clone(),
            load_balance_strategy: lb,
            outbound_bind_ipv4: outbound_bind_ipv4.clone(),
            proxy_protocol: pp,
            blocked_protocols: bp,
        });
    }
}

struct CompiledStage {
    endpoints: Vec<RuleHopEndpoint>,
    lb_strategy: LoadBalanceStrategy,
    proxy_protocol: bool,
    use_ix_host: bool,
}

fn collect_trusted_ips_from_stage(
    endpoints: &[RuleHopEndpoint],
    node_map: &HashMap<i64, &Node>,
) -> Vec<String> {
    let mut items: Vec<Option<&str>> = Vec::with_capacity(endpoints.len() * 3);
    for ep in endpoints {
        let node = node_map.get(&ep.node_id).copied();
        items.push(ep.outbound_ip.as_deref());
        items.push(node.map(|n| n.private_ip.as_str()));
        items.push(node.map(|n| n.public_ip.as_str()));
    }
    dedup_non_empty(&items)
}

fn parse_u64_digits(s: &str) -> Option<u64> {
    if s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    s.parse::<u64>().ok()
}

pub fn node_supports_semver_at_least(version: &str, min: (u64, u64, u64)) -> bool {
    let trimmed = version.trim();
    let stripped = trimmed
        .strip_prefix('v')
        .or_else(|| trimmed.strip_prefix('V'))
        .unwrap_or(trimmed);
    let core = stripped.split(['-', '+']).next().unwrap_or("").trim();
    let mut parts = core.split('.');
    let (Some(maj_s), Some(min_s), Some(pat_s), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return false;
    };
    let (Some(maj), Some(min_v), Some(pat)) = (
        parse_u64_digits(maj_s),
        parse_u64_digits(min_s),
        parse_u64_digits(pat_s),
    ) else {
        return false;
    };
    (maj, min_v, pat) >= min
}

pub fn node_supports_smart_lb(version: &str) -> bool {
    node_supports_semver_at_least(version, (1, 3, 0))
}

pub fn node_supports_landing(version: &str) -> bool {
    node_supports_semver_at_least(version, (1, 5, 0))
}

pub fn node_supports_tcp_tuning(version: &str) -> bool {
    node_supports_semver_at_least(version, (1, 7, 0))
}

/// Compile all active listener configs that `node_id` must serve.
#[allow(dead_code)]
pub fn compile_node_listeners(
    node_id: i64,
    nodes: &[Node],
    rules: &[ForwardRule],
) -> Vec<ListenerConfig> {
    compile_node_listeners_for_version(node_id, "1.3.0", nodes, rules)
}

/// Compile active listener configs for `node_id`, downgrading `Smart` to
/// `Failover` when the target node agent version does not yet support Smart LB.
pub fn compile_node_listeners_for_version(
    node_id: i64,
    node_version: &str,
    nodes: &[Node],
    rules: &[ForwardRule],
) -> Vec<ListenerConfig> {
    let node_map: HashMap<i64, &Node> = nodes.iter().map(|n| (n.id, n)).collect();
    let self_blocked = node_map
        .get(&node_id)
        .map(|n| BlockedProtocol::normalize_for_role(n.role, Some(&n.blocked_protocols)))
        .unwrap_or_default();
    let mut listeners = Vec::new();

    'rule_loop: for rule in rules {
        if !rule.enabled {
            continue;
        }

        let enabled_targets: Vec<String> = rule
            .targets
            .iter()
            .filter(|t| t.enabled && !t.host.trim().is_empty() && t.port > 0)
            .map(|t| format_host_port(&t.host, t.port))
            .collect();

        if enabled_targets.is_empty() {
            continue;
        }

        let entry_eps: Vec<RuleHopEndpoint> = rule
            .effective_entry_hops()
            .into_iter()
            .filter(|ep| ep.enabled && ep.port > 0)
            .collect();
        if entry_eps.is_empty() {
            continue;
        }

        let mut stages = vec![CompiledStage {
            endpoints: entry_eps,
            lb_strategy: LoadBalanceStrategy::First,
            proxy_protocol: false,
            use_ix_host: false,
        }];

        if rule.mode == RuleMode::IxChain {
            let mut exit_eps = Vec::new();
            for ep in rule.effective_exit_hops() {
                if !ep.enabled || ep.port == 0 {
                    continue;
                }
                let Some(&exit_node) = node_map.get(&ep.node_id) else {
                    continue;
                };
                if ix_hop_host(exit_node).is_empty() {
                    tracing::warn!(
                        "rule {} exit node {} skipped: neither private_ip nor public_ip configured",
                        rule.id,
                        ep.node_id
                    );
                    continue;
                }
                exit_eps.push(ep);
            }
            if exit_eps.is_empty() {
                continue 'rule_loop;
            }
            stages.push(CompiledStage {
                endpoints: exit_eps,
                lb_strategy: rule.ix_load_balance_strategy,
                proxy_protocol: rule.ix_proxy_protocol,
                use_ix_host: true,
            });
        }

        for eg_stage in rule.effective_egress_stages() {
            let mut eg_eps = Vec::new();
            for ep in eg_stage.nodes {
                if !ep.enabled || ep.port == 0 {
                    continue;
                }
                let Some(&eg_node) = node_map.get(&ep.node_id) else {
                    continue;
                };
                if egress_hop_host(eg_node).is_empty() {
                    tracing::warn!(
                        "rule {} egress node {} skipped: neither public_ip nor private_ip configured",
                        rule.id,
                        ep.node_id
                    );
                    continue;
                }
                eg_eps.push(ep);
            }
            if eg_eps.is_empty() {
                continue 'rule_loop;
            }
            stages.push(CompiledStage {
                endpoints: eg_eps,
                lb_strategy: eg_stage.load_balance_strategy,
                proxy_protocol: eg_stage.proxy_protocol,
                use_ix_host: false,
            });
        }

        for (stage_idx, stage) in stages.iter().enumerate() {
            let (next_targets, next_lb, tcp_send) = if let Some(next_stage) = stages.get(stage_idx + 1) {
                let mut targets = Vec::with_capacity(next_stage.endpoints.len());
                for nep in &next_stage.endpoints {
                    if let Some(&next_node) = node_map.get(&nep.node_id) {
                        let host = if next_stage.use_ix_host {
                            ix_hop_host(next_node)
                        } else {
                            egress_hop_host(next_node)
                        };
                        if !host.is_empty() {
                            targets.push(format_host_port(host, nep.port));
                        }
                    }
                }
                let send = if next_stage.proxy_protocol {
                    ProxyProtocolVersion::V2
                } else {
                    ProxyProtocolVersion::Off
                };
                (targets, next_stage.lb_strategy, send)
            } else {
                (
                    enabled_targets.clone(),
                    rule.load_balance_strategy,
                    rule.proxy_protocol_send,
                )
            };

            if next_targets.is_empty() {
                continue;
            }

            let (tcp_accept, trusted) = if stage_idx == 0 || !stage.proxy_protocol {
                (false, Vec::new())
            } else {
                (
                    true,
                    collect_trusted_ips_from_stage(&stages[stage_idx - 1].endpoints, &node_map),
                )
            };

            for ep in &stage.endpoints {
                if ep.node_id == node_id {
                    push_hop_listeners(
                        &mut listeners,
                        rule,
                        ep.port,
                        next_targets.clone(),
                        next_lb,
                        ep.outbound_ip.clone(),
                        tcp_send,
                        tcp_accept,
                        trusted.clone(),
                        &self_blocked,
                    );
                }
            }
        }
    }

    if !node_supports_smart_lb(node_version) {
        for listener in &mut listeners {
            if listener.load_balance_strategy == LoadBalanceStrategy::Smart {
                listener.load_balance_strategy = LoadBalanceStrategy::Failover;
            }
        }
    }

    listeners
}

/// Compile the active Edge L7 reverse-proxy configuration for a node.
/// Returns `None` if edge mode is disabled or no region is assigned.
pub fn compile_node_edge_config(
    node: &Node,
    sites: &[EdgeSite],
    certs: &[EdgeTlsCert],
    pow_secret: &str,
) -> Option<NodeEdgeConfig> {
    if !node.edge_enabled {
        return None;
    }
    let region = node.edge_region?;
    let http_port = if node.edge_http_port == 0 {
        80
    } else {
        node.edge_http_port
    };
    let https_port = if node.edge_https_port == 0 {
        443
    } else {
        node.edge_https_port
    };

    let mut routes = Vec::new();
    let mut included_cert_idx: HashMap<i64, usize> = HashMap::new();
    let mut cert_bundles: Vec<NodeEdgeCertBundle> = Vec::new();

    for site in sites {
        if !site.enabled || !site.regions.contains(&region) || site.domains.is_empty() {
            continue;
        }
        let basic_auth_header = if site.basic_auth_enabled
            && !site.basic_auth_user.trim().is_empty()
        {
            let creds = format!("{}:{}", site.basic_auth_user, site.basic_auth_pass);
            Some(format!(
                "Basic {}",
                conduit_deck_shared::base64::encode(creds.as_bytes())
            ))
        } else {
            None
        };

        let route_pow_secret = if site.waf_config.enabled && site.waf_config.pow_enabled {
            pow_secret.to_string()
        } else {
            String::new()
        };

        routes.push(NodeEdgeRoute {
            site_id: site.id,
            domains: site.domains.clone(),
            origin_url: site.origin_url.clone(),
            origin_host_header: site.origin_host_header.clone(),
            preserve_host: site.preserve_host,
            origin_insecure_tls: site.origin_insecure_tls,
            enable_https: site.enable_https,
            force_https: site.force_https,
            enable_websocket: site.enable_websocket,
            basic_auth_header,
            waf: site.waf_config.clone(),
            pow_secret: route_pow_secret,
        });

        if site.enable_https {
            for domain in &site.domains {
                let matched = site
                    .cert_id
                    .and_then(|cid| {
                        certs
                            .iter()
                            .find(|c| c.id == cid && !c.cert_pem.is_empty() && !c.key_pem.is_empty())
                    })
                    .or_else(|| {
                        certs.iter().find(|c| {
                            c.status == "active"
                                && !c.cert_pem.is_empty()
                                && !c.key_pem.is_empty()
                                && c.domain.eq_ignore_ascii_case(domain)
                        })
                    })
                    .or_else(|| {
                        certs.iter().find(|c| {
                            c.status == "active"
                                && !c.cert_pem.is_empty()
                                && !c.key_pem.is_empty()
                                && cert_matches_domain(&c.domain, domain)
                        })
                    });

                if let Some(cert) = matched {
                    let dom_lower = domain.to_ascii_lowercase();
                    if let Some(&idx) = included_cert_idx.get(&cert.id) {
                        if !cert_bundles[idx]
                            .domains
                            .iter()
                            .any(|d| d.eq_ignore_ascii_case(&dom_lower))
                        {
                            cert_bundles[idx].domains.push(dom_lower);
                        }
                    } else {
                        let mut bundle_domains = vec![cert.domain.to_ascii_lowercase()];
                        if !bundle_domains
                            .iter()
                            .any(|d| d.eq_ignore_ascii_case(&dom_lower))
                        {
                            bundle_domains.push(dom_lower);
                        }
                        let idx = cert_bundles.len();
                        included_cert_idx.insert(cert.id, idx);
                        cert_bundles.push(NodeEdgeCertBundle {
                            domains: bundle_domains,
                            cert_pem: cert.cert_pem.clone(),
                            key_pem: cert.key_pem.clone(),
                        });
                    }
                }
            }
        }
    }

    Some(NodeEdgeConfig {
        http_port,
        https_port,
        routes,
        certs: cert_bundles,
    })
}

/// Detect port conflicts between Edge HTTP/HTTPS ports and existing forwarding
/// rules or installed landing protocols on the same node.
pub fn check_edge_port_conflicts(
    node: &Node,
    http_port: u16,
    https_port: u16,
    rules: &[ForwardRule],
    landing_protocols: &[LandingProtocolSummary],
) -> Vec<String> {
    let mut conflicts = Vec::new();
    let check_ports = if http_port == https_port {
        vec![http_port]
    } else {
        vec![http_port, https_port]
    };

    for port in &check_ports {
        for r in rules {
            if !r.enabled || !matches!(r.protocol, Protocol::Tcp | Protocol::TcpUdp) {
                continue;
            }
            if r.port_bindings()
                .into_iter()
                .any(|(nid, p)| nid == node.id && p == *port)
            {
                conflicts.push(format!(
                    "端口 {port} 已被转发规则「{}」(#{}) 占用",
                    r.name, r.id
                ));
            }
        }
        for lp in landing_protocols {
            if lp.installed && lp.port == *port {
                conflicts.push(format!(
                    "端口 {port} 已被本机协议 {:?} 占用",
                    lp.protocol
                ));
            }
        }
    }
    conflicts
}

#[cfg(test)]
mod tests {
    use super::*;
    use conduit_deck_shared::models::{IpStack, NodeRole, RuleGroup, RuleHopStage, RuleTarget};

    fn sample_node(id: i64, role: NodeRole, pub_ip: &str, priv_ip: &str) -> Node {
        Node {
            id,
            name: format!("node-{id}"),
            role,
            ip_stack: IpStack::Ipv4,
            token: format!("tok-{id}"),
            public_ip: pub_ip.into(),
            private_ip: priv_ip.into(),
            region: "HK".into(),
            country: "HK".into(),
            line_tag: "IX".into(),
            port_range: "20000-20010".into(),
            remark: String::new(),
            is_po_intranet: false,
            proxy_protocol: String::new(),
            proxy_host: String::new(),
            proxy_port: None,
            proxy_username: String::new(),
            proxy_password: String::new(),
            disable_terminal: false,
            traffic_quota_cycle: Default::default(),
            traffic_limit_bytes: None,
            traffic_count_mode: Default::default(),
            traffic_reset_day: 1,
            traffic_reset_month: 1,
            blocked_protocols: Vec::new(),
            landing_desired_protocols: Vec::new(),
            tcp_tuning: None,
            edge_enabled: false,
            edge_region: None,
            edge_http_port: 80,
            edge_https_port: 443,
            created_at: String::new(),
        }
    }

    fn sample_rule(id: i64, mode: RuleMode) -> ForwardRule {
        ForwardRule {
            id,
            name: format!("rule-{id}"),
            enabled: true,
            mode,
            protocol: Protocol::TcpUdp,
            entry_node_id: 1,
            listen_port: 20001,
            entry_outbound_ip: Some("10.10.0.1".into()),
            exit_node_id: Some(2),
            ix_port: Some(20002),
            exit_outbound_ip: Some("203.0.113.55".into()),
            egress_node_id: None,
            egress_port: None,
            egress_outbound_ip: None,
            egress_proxy_protocol: false,
            entry_hops: Vec::new(),
            exit_hops: Vec::new(),
            ix_load_balance_strategy: LoadBalanceStrategy::First,
            egress_stages: Vec::new(),
            targets: vec![
                RuleTarget {
                    host: "198.51.100.10".into(),
                    port: 443,
                    enabled: true,
                    landing_node_id: None,
                    landing_protocol: None,
                },
                RuleTarget {
                    host: "198.51.100.11".into(),
                    port: 443,
                    enabled: true,
                    landing_node_id: None,
                    landing_protocol: None,
                },
            ],
            load_balance_strategy: LoadBalanceStrategy::Failover,
            proxy_protocol_send: ProxyProtocolVersion::V1,
            ix_proxy_protocol: true,
            upload_bytes: 0,
            download_bytes: 0,
            rule_group: RuleGroup::Other,
            remark: String::new(),
            created_at: String::new(),
        }
    }

    #[test]
    fn direct_rule_compiles_only_for_entry_with_per_rule_bind() {
        let nodes = vec![
            sample_node(1, NodeRole::Entry, "1.1.1.1", ""),
            sample_node(2, NodeRole::Exit, "2.2.2.2", "10.10.0.2"),
        ];
        let mut rule = sample_rule(10, RuleMode::Direct);
        rule.exit_node_id = None;
        rule.ix_port = None;
        rule.ix_proxy_protocol = false;

        let entry_cfg = compile_node_listeners(1, &nodes, &[rule.clone()]);
        assert_eq!(entry_cfg.len(), 2); // tcp + udp
        assert_eq!(entry_cfg[0].protocol, Protocol::Tcp);
        assert_eq!(entry_cfg[0].port, 20001);
        assert_eq!(entry_cfg[0].outbound_bind_ipv4.as_deref(), Some("10.10.0.1"));
        assert_eq!(entry_cfg[0].proxy_protocol.send, ProxyProtocolVersion::V1);
        assert!(!entry_cfg[0].proxy_protocol.accept);
        assert_eq!(entry_cfg[1].protocol, Protocol::Udp);
        assert!(entry_cfg[1].proxy_protocol.is_off());

        let exit_cfg = compile_node_listeners(2, &nodes, &[rule]);
        assert!(exit_cfg.is_empty());
    }

    #[test]
    fn ix_chain_compiles_entry_and_exit_with_private_hop_and_pp_v2() {
        let nodes = vec![
            sample_node(1, NodeRole::Entry, "1.1.1.1", "10.10.0.1"),
            sample_node(2, NodeRole::Exit, "2.2.2.2", "10.10.0.2"),
        ];
        let rule = sample_rule(42, RuleMode::IxChain);

        let entry_cfg = compile_node_listeners(1, &nodes, &[rule.clone()]);
        assert_eq!(entry_cfg.len(), 2);
        assert_eq!(entry_cfg[0].port, 20001);
        assert_eq!(entry_cfg[0].targets, vec!["10.10.0.2:20002"]);
        assert_eq!(entry_cfg[0].outbound_bind_ipv4.as_deref(), Some("10.10.0.1"));
        assert_eq!(entry_cfg[0].proxy_protocol.send, ProxyProtocolVersion::V2);
        assert!(!entry_cfg[0].proxy_protocol.accept);
        assert!(entry_cfg[1].proxy_protocol.is_off());

        let exit_cfg = compile_node_listeners(2, &nodes, &[rule]);
        assert_eq!(exit_cfg.len(), 2);
        assert_eq!(exit_cfg[0].port, 20002);
        assert_eq!(
            exit_cfg[0].targets,
            vec!["198.51.100.10:443", "198.51.100.11:443"]
        );
        assert_eq!(exit_cfg[0].load_balance_strategy, LoadBalanceStrategy::Failover);
        assert_eq!(
            exit_cfg[0].outbound_bind_ipv4.as_deref(),
            Some("203.0.113.55")
        );
        assert!(exit_cfg[0].proxy_protocol.accept);
        assert_eq!(exit_cfg[0].proxy_protocol.send, ProxyProtocolVersion::V1);
        assert_eq!(
            exit_cfg[0].proxy_protocol.trusted,
            vec!["10.10.0.1", "1.1.1.1"]
        );
        assert!(exit_cfg[1].proxy_protocol.is_off());
    }

    #[test]
    fn port_conflict_detects_both_entry_and_ix_ports() {
        let nodes = vec![sample_node(2, NodeRole::Exit, "2.2.2.2", "10.10.0.2")];
        let rule = sample_rule(1, RuleMode::IxChain);
        assert!(!check_port_available(2, 20002, Protocol::Tcp, &[rule.clone()], None));
        assert!(check_port_available(2, 20002, Protocol::Tcp, &[rule.clone()], Some(1)));
        let next = auto_assign_port(&nodes[0], Protocol::Tcp, &[rule], None, &[], &[]).unwrap();
        assert!((20000..=20010).contains(&next));
        assert_ne!(next, 20002);
    }

    #[test]
    fn auto_assign_port_avoids_host_occupied_and_errors_when_full() {
        let mut node = sample_node(2, NodeRole::Exit, "2.2.2.2", "10.10.0.2");
        node.port_range = "20000-20004".into();
        let rule = sample_rule(1, RuleMode::IxChain); // occupies 20002 on node 2
        let host_tcp = vec![20000, 20001, 20004];
        let host_udp = vec![20003];

        // TCP rule leaves only 20003 free
        let picked = auto_assign_port(&node, Protocol::Tcp, &[rule.clone()], None, &host_tcp, &host_udp).unwrap();
        assert_eq!(picked, 20003);

        // TcpUdp rule checks both TCP and UDP -> 0 free ports
        let err = auto_assign_port(&node, Protocol::TcpUdp, &[rule], None, &host_tcp, &host_udp)
            .unwrap_err();
        assert!(err.contains("已无可用空闲端口"));
    }

    #[test]
    fn compiles_direct_plus_egress_2hop_and_ix_plus_egress_3hop() {
        let nodes = vec![
            sample_node(1, NodeRole::Entry, "1.1.1.1", "10.10.0.1"),
            sample_node(2, NodeRole::Exit, "2.2.2.2", "10.10.0.2"),
            sample_node(3, NodeRole::Egress, "103.129.182.38", ""),
            sample_node(4, NodeRole::Relay, "8.8.4.4", ""),
        ];

        // 3-hop: Entry (1) -> IX Exit (2) -> Egress (3) -> 127.0.0.1:62525
        let mut r3 = sample_rule(100, RuleMode::IxChain);
        r3.egress_node_id = Some(3);
        r3.egress_port = Some(20005);
        r3.egress_outbound_ip = Some("103.129.182.38".into());
        r3.egress_proxy_protocol = true;
        r3.targets = vec![RuleTarget {
            host: "127.0.0.1".into(),
            port: 62525,
            enabled: true,
            landing_node_id: None,
            landing_protocol: None,
        }];

        let n1 = compile_node_listeners(1, &nodes, &[r3.clone()]);
        assert_eq!(n1[0].targets, vec!["10.10.0.2:20002"]);
        assert_eq!(n1[0].proxy_protocol.send, ProxyProtocolVersion::V2);

        let n2 = compile_node_listeners(2, &nodes, &[r3.clone()]);
        assert_eq!(n2[0].port, 20002);
        assert_eq!(n2[0].targets, vec!["103.129.182.38:20005"]);
        assert!(n2[0].proxy_protocol.accept);
        assert_eq!(n2[0].proxy_protocol.send, ProxyProtocolVersion::V2);

        let n3 = compile_node_listeners(3, &nodes, &[r3.clone()]);
        assert_eq!(n3[0].port, 20005);
        assert_eq!(n3[0].targets, vec!["127.0.0.1:62525"]);
        assert!(n3[0].proxy_protocol.accept);
        assert_eq!(
            n3[0].proxy_protocol.trusted,
            vec!["203.0.113.55", "10.10.0.2", "2.2.2.2"]
        );
        assert_eq!(n3[0].proxy_protocol.send, ProxyProtocolVersion::V1);
        assert!(!check_port_available(3, 20005, Protocol::Tcp, &[r3], None));

        // 2-hop: Relay (4) -> Egress (3) -> 127.0.0.1:62525
        let mut r2 = sample_rule(101, RuleMode::Direct);
        r2.entry_node_id = 4;
        r2.entry_outbound_ip = None;
        r2.exit_node_id = None;
        r2.ix_port = None;
        r2.ix_proxy_protocol = false;
        r2.egress_node_id = Some(3);
        r2.egress_port = Some(20006);
        r2.egress_proxy_protocol = false;
        r2.targets = vec![RuleTarget {
            host: "127.0.0.1".into(),
            port: 62525,
            enabled: true,
            landing_node_id: None,
            landing_protocol: None,
        }];

        let n4 = compile_node_listeners(4, &nodes, &[r2.clone()]);
        assert_eq!(n4[0].targets, vec!["103.129.182.38:20006"]);
        assert_eq!(n4[0].proxy_protocol.send, ProxyProtocolVersion::Off);

        let n3_r2 = compile_node_listeners(3, &nodes, &[r2]);
        assert_eq!(n3_r2[0].port, 20006);
        assert_eq!(n3_r2[0].targets, vec!["127.0.0.1:62525"]);
        assert!(!n3_r2[0].proxy_protocol.accept);
    }

    #[test]
    fn compiles_multi_entry_multi_ix_and_two_egress_stages_with_per_stage_lb_and_pp_trust() {
        let nodes = vec![
            sample_node(1, NodeRole::Entry, "1.1.1.1", "10.10.0.1"),
            sample_node(2, NodeRole::Entry, "1.1.1.2", "10.10.0.2"),
            sample_node(3, NodeRole::Exit, "2.2.2.1", "10.20.0.1"),
            sample_node(4, NodeRole::Exit, "2.2.2.2", "10.20.0.2"),
            sample_node(5, NodeRole::Egress, "3.3.3.1", ""),
            sample_node(6, NodeRole::Egress, "3.3.3.2", ""),
            sample_node(7, NodeRole::Egress, "4.4.4.1", ""),
        ];

        // 1) Multi-entry Direct sharing final targets
        let mut r_direct_multi_entry = sample_rule(200, RuleMode::Direct);
        r_direct_multi_entry.protocol = Protocol::Tcp;
        r_direct_multi_entry.exit_node_id = None;
        r_direct_multi_entry.ix_port = None;
        r_direct_multi_entry.ix_proxy_protocol = false;
        r_direct_multi_entry.entry_hops = vec![
            RuleHopEndpoint {
                node_id: 1,
                port: 20001,
                outbound_ip: Some("10.10.0.1".into()),
                enabled: true,
            },
            RuleHopEndpoint {
                node_id: 2,
                port: 20002,
                outbound_ip: None,
                enabled: true,
            },
        ];
        let e1 = compile_node_listeners(1, &nodes, &[r_direct_multi_entry.clone()]);
        let e2 = compile_node_listeners(2, &nodes, &[r_direct_multi_entry.clone()]);
        assert_eq!(e1.len(), 1);
        assert_eq!(e1[0].port, 20001);
        assert_eq!(e1[0].targets, vec!["198.51.100.10:443", "198.51.100.11:443"]);
        assert_eq!(e1[0].load_balance_strategy, LoadBalanceStrategy::Failover);
        assert_eq!(e2.len(), 1);
        assert_eq!(e2[0].port, 20002);
        assert_eq!(e2[0].targets, vec!["198.51.100.10:443", "198.51.100.11:443"]);
        assert_eq!(e2[0].load_balance_strategy, LoadBalanceStrategy::Failover);

        // 2) 4-hop IX Chain:
        // 2 Entries (1, 2) -> [RoundRobin, PPv2] 2 IX (3, 4) -> [Failover, PPv2] 2 Egress1 (5, 6)
        // -> [First, PPv1] 1 Egress2 (7) -> [Failover, PPv1] Targets
        let mut r4 = sample_rule(201, RuleMode::IxChain);
        r4.protocol = Protocol::Tcp;
        r4.entry_hops = vec![
            RuleHopEndpoint {
                node_id: 1,
                port: 20001,
                outbound_ip: Some("10.10.0.99".into()),
                enabled: true,
            },
            RuleHopEndpoint {
                node_id: 2,
                port: 20002,
                outbound_ip: None,
                enabled: true,
            },
        ];
        r4.exit_hops = vec![
            RuleHopEndpoint {
                node_id: 3,
                port: 20003,
                outbound_ip: Some("2.2.2.1".into()),
                enabled: true,
            },
            RuleHopEndpoint {
                node_id: 4,
                port: 20004,
                outbound_ip: Some("2.2.2.2".into()),
                enabled: true,
            },
        ];
        r4.ix_load_balance_strategy = LoadBalanceStrategy::RoundRobin;
        r4.ix_proxy_protocol = true;
        r4.egress_stages = vec![
            RuleHopStage {
                nodes: vec![
                    RuleHopEndpoint {
                        node_id: 5,
                        port: 20005,
                        outbound_ip: Some("3.3.3.1".into()),
                        enabled: true,
                    },
                    RuleHopEndpoint {
                        node_id: 6,
                        port: 20006,
                        outbound_ip: None,
                        enabled: true,
                    },
                ],
                load_balance_strategy: LoadBalanceStrategy::Failover,
                proxy_protocol: true,
            },
            RuleHopStage {
                nodes: vec![RuleHopEndpoint {
                    node_id: 7,
                    port: 20007,
                    outbound_ip: Some("4.4.4.1".into()),
                    enabled: true,
                }],
                load_balance_strategy: LoadBalanceStrategy::First,
                proxy_protocol: false,
            },
        ];

        // Entry 1 & 2 target both IX nodes with RoundRobin + PPv2
        let l1 = compile_node_listeners(1, &nodes, &[r4.clone()]);
        assert_eq!(l1[0].targets, vec!["10.20.0.1:20003", "10.20.0.2:20004"]);
        assert_eq!(l1[0].load_balance_strategy, LoadBalanceStrategy::RoundRobin);
        assert_eq!(l1[0].proxy_protocol.send, ProxyProtocolVersion::V2);
        assert!(!l1[0].proxy_protocol.accept);

        let l2 = compile_node_listeners(2, &nodes, &[r4.clone()]);
        assert_eq!(l2[0].targets, vec!["10.20.0.1:20003", "10.20.0.2:20004"]);
        assert_eq!(l2[0].load_balance_strategy, LoadBalanceStrategy::RoundRobin);

        // IX node 3 trusts ALL Entry nodes (1 & 2 outbound/private/public IPs) and targets Egress1 (5 & 6) with Failover + PPv2
        let l3 = compile_node_listeners(3, &nodes, &[r4.clone()]);
        assert_eq!(l3[0].port, 20003);
        assert!(l3[0].proxy_protocol.accept);
        assert_eq!(
            l3[0].proxy_protocol.trusted,
            vec![
                "10.10.0.99",
                "10.10.0.1",
                "1.1.1.1",
                "10.10.0.2",
                "1.1.1.2"
            ]
        );
        assert_eq!(l3[0].targets, vec!["3.3.3.1:20005", "3.3.3.2:20006"]);
        assert_eq!(l3[0].load_balance_strategy, LoadBalanceStrategy::Failover);
        assert_eq!(l3[0].proxy_protocol.send, ProxyProtocolVersion::V2);

        // Egress1 node 5 trusts both IX nodes (3 & 4) and targets Egress2 (7) with First + PP Off
        let l5 = compile_node_listeners(5, &nodes, &[r4.clone()]);
        assert_eq!(l5[0].port, 20005);
        assert!(l5[0].proxy_protocol.accept);
        assert_eq!(
            l5[0].proxy_protocol.trusted,
            vec!["2.2.2.1", "10.20.0.1", "2.2.2.2", "10.20.0.2"]
        );
        assert_eq!(l5[0].targets, vec!["4.4.4.1:20007"]);
        assert_eq!(l5[0].load_balance_strategy, LoadBalanceStrategy::First);
        assert_eq!(l5[0].proxy_protocol.send, ProxyProtocolVersion::Off);

        // Egress2 node 7 does not accept PP (egress2.proxy_protocol = false), forwards to targets with Failover + PPv1
        let l7 = compile_node_listeners(7, &nodes, &[r4.clone()]);
        assert_eq!(l7[0].port, 20007);
        assert!(!l7[0].proxy_protocol.accept);
        assert!(l7[0].proxy_protocol.trusted.is_empty());
        assert_eq!(l7[0].targets, vec!["198.51.100.10:443", "198.51.100.11:443"]);
        assert_eq!(l7[0].load_balance_strategy, LoadBalanceStrategy::Failover);
        assert_eq!(l7[0].proxy_protocol.send, ProxyProtocolVersion::V1);

        // Port checks detect secondary and stage-2 ports
        assert!(!check_port_available(2, 20002, Protocol::Tcp, &[r4.clone()], None));
        assert!(!check_port_available(4, 20004, Protocol::Tcp, &[r4.clone()], None));
        assert!(!check_port_available(6, 20006, Protocol::Tcp, &[r4.clone()], None));
        assert!(!check_port_available(7, 20007, Protocol::Tcp, &[r4], None));
    }

    #[test]
    fn compiles_direct_three_hop_entry_egress1_egress2() {
        let nodes = vec![
            sample_node(1, NodeRole::Relay, "1.1.1.1", ""),
            sample_node(2, NodeRole::Egress, "2.2.2.2", ""),
            sample_node(3, NodeRole::Egress, "3.3.3.3", ""),
        ];
        let mut r = sample_rule(202, RuleMode::Direct);
        r.protocol = Protocol::Tcp;
        r.exit_node_id = None;
        r.ix_port = None;
        r.ix_proxy_protocol = false;
        r.entry_hops = vec![RuleHopEndpoint {
            node_id: 1,
            port: 20001,
            outbound_ip: None,
            enabled: true,
        }];
        r.egress_stages = vec![
            RuleHopStage {
                nodes: vec![RuleHopEndpoint {
                    node_id: 2,
                    port: 20002,
                    outbound_ip: None,
                    enabled: true,
                }],
                load_balance_strategy: LoadBalanceStrategy::First,
                proxy_protocol: true,
            },
            RuleHopStage {
                nodes: vec![RuleHopEndpoint {
                    node_id: 3,
                    port: 20003,
                    outbound_ip: None,
                    enabled: true,
                }],
                load_balance_strategy: LoadBalanceStrategy::First,
                proxy_protocol: true,
            },
        ];

        let n1 = compile_node_listeners(1, &nodes, &[r.clone()]);
        assert_eq!(n1[0].targets, vec!["2.2.2.2:20002"]);
        assert_eq!(n1[0].proxy_protocol.send, ProxyProtocolVersion::V2);

        let n2 = compile_node_listeners(2, &nodes, &[r.clone()]);
        assert_eq!(n2[0].targets, vec!["3.3.3.3:20003"]);
        assert!(n2[0].proxy_protocol.accept);
        assert_eq!(n2[0].proxy_protocol.trusted, vec!["1.1.1.1"]);
        assert_eq!(n2[0].proxy_protocol.send, ProxyProtocolVersion::V2);

        let n3 = compile_node_listeners(3, &nodes, &[r]);
        assert_eq!(n3[0].targets, vec!["198.51.100.10:443", "198.51.100.11:443"]);
        assert!(n3[0].proxy_protocol.accept);
        assert_eq!(n3[0].proxy_protocol.trusted, vec!["2.2.2.2"]);
        assert_eq!(n3[0].proxy_protocol.send, ProxyProtocolVersion::V1);
    }

    #[test]
    fn node_supports_smart_lb_parses_semver_edges() {
        for ver in [
            "1.3.0",
            "v1.3.0",
            "V1.3.1",
            "1.3.0-rc1",
            "1.3.0+build.42",
            "1.10.0",
            "2.0.0",
        ] {
            assert!(node_supports_smart_lb(ver), "expected {ver} to support smart LB");
        }
        for ver in [
            "",
            "   ",
            "dev",
            "1.2",
            "1.2.0",
            "1.2.9",
            "v1.2.9",
            "0.9.9",
            "1.3.0.1",
            "1.3.x",
            "+1.3.0",
        ] {
            assert!(
                !node_supports_smart_lb(ver),
                "expected {ver} NOT to support smart LB"
            );
        }
    }

    #[test]
    fn compile_node_listeners_for_version_downgrades_smart_for_older_nodes() {
        let nodes = vec![
            sample_node(1, NodeRole::Entry, "1.1.1.1", "10.10.0.1"),
            sample_node(2, NodeRole::Exit, "2.2.2.2", "10.10.0.2"),
        ];
        let mut smart_rule = sample_rule(301, RuleMode::IxChain);
        smart_rule.protocol = Protocol::Tcp;
        smart_rule.ix_load_balance_strategy = LoadBalanceStrategy::Smart;
        smart_rule.load_balance_strategy = LoadBalanceStrategy::Smart;

        let mut rr_rule = sample_rule(302, RuleMode::Direct);
        rr_rule.protocol = Protocol::Tcp;
        rr_rule.listen_port = 20005;
        rr_rule.exit_node_id = None;
        rr_rule.ix_port = None;
        rr_rule.load_balance_strategy = LoadBalanceStrategy::RoundRobin;

        let legacy = compile_node_listeners_for_version(
            1,
            "1.2.0",
            &nodes,
            &[smart_rule.clone(), rr_rule.clone()],
        );
        assert_eq!(legacy.len(), 2);
        assert_eq!(legacy[0].load_balance_strategy, LoadBalanceStrategy::Failover);
        assert_eq!(legacy[1].load_balance_strategy, LoadBalanceStrategy::RoundRobin);

        let unknown = compile_node_listeners_for_version(2, "", &nodes, &[smart_rule.clone()]);
        assert_eq!(unknown.len(), 1);
        assert_eq!(unknown[0].load_balance_strategy, LoadBalanceStrategy::Failover);

        let upgraded =
            compile_node_listeners_for_version(1, "1.3.0", &nodes, &[smart_rule.clone(), rr_rule]);
        assert_eq!(upgraded[0].load_balance_strategy, LoadBalanceStrategy::Smart);
        assert_eq!(
            upgraded[1].load_balance_strategy,
            LoadBalanceStrategy::RoundRobin
        );

        let upgraded_exit = compile_node_listeners_for_version(2, "v1.3.0", &nodes, &[smart_rule]);
        assert_eq!(
            upgraded_exit[0].load_balance_strategy,
            LoadBalanceStrategy::Smart
        );
    }

    #[test]
    fn compiles_full_8_hop_ix_chain_with_six_egress_stages_and_pp_v2_trust() {
        let nodes = vec![
            sample_node(1, NodeRole::Entry, "1.1.1.1", "10.0.0.1"),
            sample_node(2, NodeRole::Exit, "2.2.2.2", "10.0.0.2"),
            sample_node(3, NodeRole::Egress, "3.3.3.3", ""),
            sample_node(4, NodeRole::Egress, "4.4.4.4", ""),
            sample_node(5, NodeRole::Egress, "5.5.5.5", ""),
            sample_node(6, NodeRole::Egress, "6.6.6.6", ""),
            sample_node(7, NodeRole::Egress, "7.7.7.7", ""),
            sample_node(8, NodeRole::Egress, "8.8.8.8", ""),
        ];

        let mut rule = sample_rule(800, RuleMode::IxChain);
        rule.protocol = Protocol::Tcp;
        rule.entry_outbound_ip = Some("10.0.0.1".into());
        rule.exit_outbound_ip = Some("2.2.2.2".into());
        rule.ix_load_balance_strategy = LoadBalanceStrategy::Smart;
        rule.ix_proxy_protocol = true;
        rule.load_balance_strategy = LoadBalanceStrategy::Smart;
        rule.proxy_protocol_send = ProxyProtocolVersion::V2;
        rule.egress_stages = (3i64..=8i64)
            .map(|nid| RuleHopStage {
                nodes: vec![RuleHopEndpoint {
                    node_id: nid,
                    port: 20000 + nid as u16,
                    outbound_ip: Some(format!("{nid}.{nid}.{nid}.{nid}")),
                    enabled: true,
                }],
                load_balance_strategy: LoadBalanceStrategy::Smart,
                proxy_protocol: true,
            })
            .collect();

        let n1 = compile_node_listeners(1, &nodes, &[rule.clone()]);
        assert_eq!(n1[0].port, 20001);
        assert_eq!(n1[0].targets, vec!["10.0.0.2:20002"]);
        assert_eq!(n1[0].load_balance_strategy, LoadBalanceStrategy::Smart);
        assert!(!n1[0].proxy_protocol.accept);
        assert_eq!(n1[0].proxy_protocol.send, ProxyProtocolVersion::V2);

        let n2 = compile_node_listeners(2, &nodes, &[rule.clone()]);
        assert_eq!(n2[0].port, 20002);
        assert_eq!(n2[0].targets, vec!["3.3.3.3:20003"]);
        assert!(n2[0].proxy_protocol.accept);
        assert_eq!(n2[0].proxy_protocol.trusted, vec!["10.0.0.1", "1.1.1.1"]);
        assert_eq!(n2[0].proxy_protocol.send, ProxyProtocolVersion::V2);

        for nid in 3i64..=7i64 {
            let listeners = compile_node_listeners(nid, &nodes, &[rule.clone()]);
            assert_eq!(listeners.len(), 1);
            assert_eq!(listeners[0].port, 20000 + nid as u16);
            let next_id = nid + 1;
            assert_eq!(
                listeners[0].targets,
                vec![format!("{next_id}.{next_id}.{next_id}.{next_id}:{}", 20000 + next_id)]
            );
            assert_eq!(listeners[0].load_balance_strategy, LoadBalanceStrategy::Smart);
            assert!(listeners[0].proxy_protocol.accept);
            assert_eq!(listeners[0].proxy_protocol.send, ProxyProtocolVersion::V2);
            let prev = nid - 1;
            if prev == 2 {
                assert_eq!(
                    listeners[0].proxy_protocol.trusted,
                    vec!["2.2.2.2", "10.0.0.2"]
                );
            } else {
                assert_eq!(
                    listeners[0].proxy_protocol.trusted,
                    vec![format!("{prev}.{prev}.{prev}.{prev}")]
                );
            }
        }

        let n8 = compile_node_listeners(8, &nodes, &[rule]);
        assert_eq!(n8[0].port, 20008);
        assert_eq!(
            n8[0].targets,
            vec!["198.51.100.10:443", "198.51.100.11:443"]
        );
        assert_eq!(n8[0].load_balance_strategy, LoadBalanceStrategy::Smart);
        assert!(n8[0].proxy_protocol.accept);
        assert_eq!(n8[0].proxy_protocol.trusted, vec!["7.7.7.7"]);
        assert_eq!(n8[0].proxy_protocol.send, ProxyProtocolVersion::V2);
    }

    #[test]
    fn blocked_protocols_emitted_only_for_tcp_on_exit_and_egress_and_overseas_direct_compiles() {
        let mut overseas = sample_node(1, NodeRole::OverseasDirect, "1.1.1.1", "");
        overseas.blocked_protocols = BlockedProtocol::ALL.to_vec(); // defensive: non-exit/egress ignored

        let mut exit = sample_node(2, NodeRole::Exit, "2.2.2.2", "10.0.0.2");
        exit.blocked_protocols = vec![BlockedProtocol::Socks, BlockedProtocol::Http];

        let mut egress = sample_node(3, NodeRole::Egress, "3.3.3.3", "");
        egress.blocked_protocols = BlockedProtocol::ALL.to_vec();

        let nodes = vec![overseas, exit, egress];

        // Direct rule: OverseasDirect -> Egress -> Target (TcpUdp)
        let mut r_direct = sample_rule(901, RuleMode::Direct);
        r_direct.protocol = Protocol::TcpUdp;
        r_direct.entry_node_id = 1;
        r_direct.exit_node_id = None;
        r_direct.ix_port = None;
        r_direct.egress_node_id = Some(3);
        r_direct.egress_port = Some(30001);

        let l_overseas = compile_node_listeners(1, &nodes, &[r_direct.clone()]);
        assert_eq!(l_overseas.len(), 2);
        assert_eq!(l_overseas[0].targets, vec!["3.3.3.3:30001"]);
        assert!(l_overseas[0].blocked_protocols.is_empty());
        assert!(l_overseas[1].blocked_protocols.is_empty());

        let l_egress = compile_node_listeners(3, &nodes, &[r_direct]);
        assert_eq!(l_egress.len(), 2);
        assert_eq!(l_egress[0].protocol, Protocol::Tcp);
        assert_eq!(l_egress[0].blocked_protocols, BlockedProtocol::ALL.to_vec());
        assert_eq!(l_egress[1].protocol, Protocol::Udp);
        assert!(l_egress[1].blocked_protocols.is_empty());

        // IX rule: Entry (1) -> Exit (2) -> Target (TcpUdp)
        let mut r_ix = sample_rule(902, RuleMode::IxChain);
        r_ix.protocol = Protocol::TcpUdp;
        let l_exit = compile_node_listeners(2, &nodes, &[r_ix]);
        assert_eq!(l_exit.len(), 2);
        assert_eq!(
            l_exit[0].blocked_protocols,
            vec![BlockedProtocol::Socks, BlockedProtocol::Http]
        );
        assert!(l_exit[1].blocked_protocols.is_empty());
    }

    #[test]
    fn compile_node_edge_config_filters_by_region_matches_wildcard_certs_and_encodes_auth() {
        use conduit_deck_shared::models::EdgeRegion;

        let mut jp = sample_node(10, NodeRole::OverseasDirect, "203.0.113.10", "");
        jp.edge_enabled = true;
        jp.edge_region = Some(EdgeRegion::Jp);
        let mut us = sample_node(11, NodeRole::OverseasDirect, "203.0.113.11", "");
        us.edge_enabled = true;
        us.edge_region = Some(EdgeRegion::Us);
        let plain = sample_node(12, NodeRole::OverseasDirect, "203.0.113.12", "");

        let certs = vec![EdgeTlsCert {
            id: 1,
            domain: "*.example.com".into(),
            dns_provider: "dns_cf".into(),
            cert_pem: "CERT".into(),
            key_pem: "KEY".into(),
            not_after: None,
            status: "active".into(),
            last_error: String::new(),
            created_at: String::new(),
            updated_at: String::new(),
        }];
        let sites = vec![EdgeSite {
            id: 100,
            name: "Web".into(),
            enabled: true,
            domains: vec!["app.example.com".into()],
            regions: vec![EdgeRegion::Jp],
            origin_url: "http://198.51.100.5:8080".into(),
            origin_node_id: None,
            origin_host_header: String::new(),
            preserve_host: false,
            origin_insecure_tls: false,
            enable_https: true,
            force_https: true,
            enable_websocket: true,
            basic_auth_enabled: true,
            basic_auth_user: "ops".into(),
            basic_auth_pass: "pw".into(),
            dns_sync_enabled: false,
            dns_sync_status: "off".into(),
            dns_last_error: String::new(),
            dns_synced_ips: vec![],
            cert_id: None,
            requests_total: 0,
            bytes_in_total: 0,
            bytes_out_total: 0,
            status_2xx_total: 0,
            status_4xx_total: 0,
            status_5xx_total: 0,
            waf_config: conduit_deck_shared::models::EdgeWafConfig::default(),
            waf_blocked_total: 0,
            waf_challenged_total: 0,
            waf_observed_total: 0,
            remark: String::new(),
            created_at: String::new(),
            updated_at: String::new(),
        }];

        assert!(compile_node_edge_config(&plain, &sites, &certs, "pow-sec").is_none());

        let jp_cfg = compile_node_edge_config(&jp, &sites, &certs, "pow-sec").unwrap();
        assert_eq!(jp_cfg.http_port, 80);
        assert_eq!(jp_cfg.https_port, 443);
        assert_eq!(jp_cfg.routes.len(), 1);
        assert!(jp_cfg.routes[0].pow_secret.is_empty());
        assert_eq!(jp_cfg.certs.len(), 1);
        assert_eq!(
            jp_cfg.certs[0].domains,
            vec!["*.example.com".to_string(), "app.example.com".to_string()]
        );
        assert_eq!(
            jp_cfg.routes[0].basic_auth_header.as_deref(),
            Some("Basic b3BzOnB3")
        );

        // Explicit cert_id pointing to a wildcard cert also includes the apex domain
        let mut apex_site = sites[0].clone();
        apex_site.id = 101;
        apex_site.domains = vec!["example.com".into()];
        apex_site.cert_id = Some(1);
        apex_site.waf_config.enabled = true;
        apex_site.waf_config.pow_enabled = true;
        let jp_apex_cfg =
            compile_node_edge_config(&jp, &[sites[0].clone(), apex_site], &certs, "pow-sec")
                .unwrap();
        assert_eq!(jp_apex_cfg.certs.len(), 1);
        assert!(jp_apex_cfg.certs[0]
            .domains
            .contains(&"example.com".to_string()));
        assert_eq!(jp_apex_cfg.routes[1].pow_secret, "pow-sec");

        let us_cfg = compile_node_edge_config(&us, &sites, &certs, "pow-sec").unwrap();
        assert!(us_cfg.routes.is_empty());
        assert!(us_cfg.certs.is_empty());

        let lp = LandingProtocolSummary {
            protocol: conduit_deck_shared::models::LandingProtocolKind::Anytls,
            installed: true,
            running: true,
            port: 443,
            transport: Protocol::Tcp,
            detail: String::new(),
        };
        let conflicts = check_edge_port_conflicts(&jp, 80, 443, &[], &[lp]);
        assert_eq!(conflicts.len(), 1);
        assert!(conflicts[0].contains("443"));
    }
}
