use std::collections::{HashMap, HashSet};
use std::net::Ipv4Addr;

use conduit_deck_shared::models::{
    ForwardRule, LoadBalanceStrategy, Node, Protocol, ProxyProtocolVersion, RuleMode,
};
use conduit_deck_shared::protocol::{ListenerConfig, ProxyProtocolConfig};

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
        if r.entry_node_id == node_id && r.listen_port == port && protocols_conflict(r.protocol, protocol) {
            return false;
        }
        if r.mode == RuleMode::IxChain
            && r.exit_node_id == Some(node_id)
            && r.ix_port == Some(port)
            && protocols_conflict(r.protocol, protocol)
        {
            return false;
        }
        if r.egress_node_id == Some(node_id)
            && r.egress_port == Some(port)
            && protocols_conflict(r.protocol, protocol)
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
        if r.entry_node_id == node.id && protocols_conflict(r.protocol, protocol) {
            unavailable.insert(r.listen_port);
        }
        if r.mode == RuleMode::IxChain && r.exit_node_id == Some(node.id) {
            if let Some(p) = r.ix_port {
                if protocols_conflict(r.protocol, protocol) {
                    unavailable.insert(p);
                }
            }
        }
        if r.egress_node_id == Some(node.id) {
            if let Some(p) = r.egress_port {
                if protocols_conflict(r.protocol, protocol) {
                    unavailable.insert(p);
                }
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
) {
    for proto in rule.protocol.expand() {
        let pp = if proto == Protocol::Tcp {
            ProxyProtocolConfig {
                send: tcp_send,
                accept: tcp_accept,
                trusted: if tcp_accept { trusted.clone() } else { Vec::new() },
            }
        } else {
            ProxyProtocolConfig::default()
        };
        out.push(ListenerConfig {
            rule_id: rule.id,
            port,
            protocol: proto,
            targets: targets.clone(),
            load_balance_strategy: lb,
            outbound_bind_ipv4: outbound_bind_ipv4.clone(),
            proxy_protocol: pp,
        });
    }
}

/// Compile all active listener configs that `node_id` must serve.
pub fn compile_node_listeners(
    node_id: i64,
    nodes: &[Node],
    rules: &[ForwardRule],
) -> Vec<ListenerConfig> {
    let node_map: HashMap<i64, &Node> = nodes.iter().map(|n| (n.id, n)).collect();
    let mut listeners = Vec::new();

    for rule in rules {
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

        let resolved_egress = if let Some(eg_id) = rule.egress_node_id {
            let Some(eg_port) = rule.egress_port else {
                continue;
            };
            let Some(eg_node) = node_map.get(&eg_id) else {
                continue;
            };
            let eg_host = egress_hop_host(eg_node);
            if eg_host.is_empty() {
                tracing::warn!(
                    "rule {} skipped: egress node {} has neither public_ip nor private_ip",
                    rule.id,
                    eg_id
                );
                continue;
            }
            Some((eg_id, eg_port, format_host_port(eg_host, eg_port)))
        } else {
            None
        };

        let entry_node = node_map.get(&rule.entry_node_id).copied();

        match rule.mode {
            RuleMode::Direct => match resolved_egress {
                None => {
                    if rule.entry_node_id == node_id {
                        push_hop_listeners(
                            &mut listeners,
                            rule,
                            rule.listen_port,
                            enabled_targets,
                            rule.load_balance_strategy,
                            rule.entry_outbound_ip.clone(),
                            rule.proxy_protocol_send,
                            false,
                            Vec::new(),
                        );
                    }
                }
                Some((eg_id, eg_port, eg_target)) => {
                    if rule.entry_node_id == node_id {
                        let send = if rule.egress_proxy_protocol {
                            ProxyProtocolVersion::V2
                        } else {
                            ProxyProtocolVersion::Off
                        };
                        push_hop_listeners(
                            &mut listeners,
                            rule,
                            rule.listen_port,
                            vec![eg_target],
                            LoadBalanceStrategy::First,
                            rule.entry_outbound_ip.clone(),
                            send,
                            false,
                            Vec::new(),
                        );
                    }
                    if eg_id == node_id {
                        let trusted = dedup_non_empty(&[
                            rule.entry_outbound_ip.as_deref(),
                            entry_node.map(|n| n.private_ip.as_str()),
                            entry_node.map(|n| n.public_ip.as_str()),
                        ]);
                        push_hop_listeners(
                            &mut listeners,
                            rule,
                            eg_port,
                            enabled_targets,
                            rule.load_balance_strategy,
                            rule.egress_outbound_ip.clone(),
                            rule.proxy_protocol_send,
                            rule.egress_proxy_protocol,
                            trusted,
                        );
                    }
                }
            },
            RuleMode::IxChain => {
                let Some(exit_id) = rule.exit_node_id else {
                    continue;
                };
                let Some(ix_port) = rule.ix_port else {
                    continue;
                };
                let Some(&exit_node) = node_map.get(&exit_id) else {
                    continue;
                };
                let ix_host = ix_hop_host(exit_node);
                if ix_host.is_empty() {
                    tracing::warn!(
                        "rule {} skipped on entry node {}: exit node {} has neither private_ip nor public_ip",
                        rule.id,
                        node_id,
                        exit_id
                    );
                    continue;
                }
                let ix_target = format_host_port(ix_host, ix_port);

                if rule.entry_node_id == node_id {
                    let send = if rule.ix_proxy_protocol {
                        ProxyProtocolVersion::V2
                    } else {
                        ProxyProtocolVersion::Off
                    };
                    push_hop_listeners(
                        &mut listeners,
                        rule,
                        rule.listen_port,
                        vec![ix_target],
                        LoadBalanceStrategy::First,
                        rule.entry_outbound_ip.clone(),
                        send,
                        false,
                        Vec::new(),
                    );
                }

                let entry_trusted = dedup_non_empty(&[
                    rule.entry_outbound_ip.as_deref(),
                    entry_node.map(|n| n.private_ip.as_str()),
                    entry_node.map(|n| n.public_ip.as_str()),
                ]);

                match resolved_egress {
                    None => {
                        if exit_id == node_id {
                            push_hop_listeners(
                                &mut listeners,
                                rule,
                                ix_port,
                                enabled_targets,
                                rule.load_balance_strategy,
                                rule.exit_outbound_ip.clone(),
                                rule.proxy_protocol_send,
                                rule.ix_proxy_protocol,
                                entry_trusted,
                            );
                        }
                    }
                    Some((eg_id, eg_port, eg_target)) => {
                        if exit_id == node_id {
                            let send = if rule.egress_proxy_protocol {
                                ProxyProtocolVersion::V2
                            } else {
                                ProxyProtocolVersion::Off
                            };
                            push_hop_listeners(
                                &mut listeners,
                                rule,
                                ix_port,
                                vec![eg_target],
                                LoadBalanceStrategy::First,
                                rule.exit_outbound_ip.clone(),
                                send,
                                rule.ix_proxy_protocol,
                                entry_trusted,
                            );
                        }
                        if eg_id == node_id {
                            let exit_trusted = dedup_non_empty(&[
                                rule.exit_outbound_ip.as_deref(),
                                Some(exit_node.private_ip.as_str()),
                                Some(exit_node.public_ip.as_str()),
                            ]);
                            push_hop_listeners(
                                &mut listeners,
                                rule,
                                eg_port,
                                enabled_targets,
                                rule.load_balance_strategy,
                                rule.egress_outbound_ip.clone(),
                                rule.proxy_protocol_send,
                                rule.egress_proxy_protocol,
                                exit_trusted,
                            );
                        }
                    }
                }
            }
        }
    }

    listeners
}

#[cfg(test)]
mod tests {
    use super::*;
    use conduit_deck_shared::models::{IpStack, NodeRole, RuleGroup, RuleTarget};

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
            targets: vec![
                RuleTarget {
                    host: "198.51.100.10".into(),
                    port: 443,
                    enabled: true,
                },
                RuleTarget {
                    host: "198.51.100.11".into(),
                    port: 443,
                    enabled: true,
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
        }];

        let n4 = compile_node_listeners(4, &nodes, &[r2.clone()]);
        assert_eq!(n4[0].targets, vec!["103.129.182.38:20006"]);
        assert_eq!(n4[0].proxy_protocol.send, ProxyProtocolVersion::Off);

        let n3_r2 = compile_node_listeners(3, &nodes, &[r2]);
        assert_eq!(n3_r2[0].port, 20006);
        assert_eq!(n3_r2[0].targets, vec!["127.0.0.1:62525"]);
        assert!(!n3_r2[0].proxy_protocol.accept);
    }
}
