use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum NodeRole {
    #[default]
    Entry,
    Exit,
    Relay,
    Egress,
    OverseasDirect,
}

impl NodeRole {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Entry => "entry",
            Self::Exit => "exit",
            Self::Relay => "relay",
            Self::Egress => "egress",
            Self::OverseasDirect => "overseas_direct",
        }
    }

    pub fn from_db_str(s: &str) -> Self {
        match s {
            "exit" => Self::Exit,
            "relay" => Self::Relay,
            "egress" => Self::Egress,
            "overseas_direct" => Self::OverseasDirect,
            _ => Self::Entry,
        }
    }

    pub fn supports_blocked_protocols(self) -> bool {
        matches!(self, Self::Exit | Self::Egress)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BlockedProtocol {
    Socks,
    Fet,
    Http,
    Tls,
}

impl BlockedProtocol {
    pub const ALL: [Self; 4] = [Self::Socks, Self::Fet, Self::Http, Self::Tls];
    pub const DEFAULT_BLOCKED: [Self; 2] = [Self::Http, Self::Tls];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Socks => "socks",
            Self::Fet => "fet",
            Self::Http => "http",
            Self::Tls => "tls",
        }
    }

    pub fn default_blocked() -> Vec<Self> {
        Self::DEFAULT_BLOCKED.to_vec()
    }

    pub fn normalize_for_role(role: NodeRole, raw: Option<&[Self]>) -> Vec<Self> {
        if !role.supports_blocked_protocols() {
            return Vec::new();
        }
        match raw {
            None => Self::default_blocked(),
            Some(items) => Self::ALL
                .into_iter()
                .filter(|p| items.contains(p))
                .collect(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum IpStack {
    #[default]
    Ipv4,
    Ipv6,
    Dual,
}

impl IpStack {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ipv4 => "ipv4",
            Self::Ipv6 => "ipv6",
            Self::Dual => "dual",
        }
    }

    pub fn from_db_str(s: &str) -> Self {
        match s {
            "ipv6" => Self::Ipv6,
            "dual" => Self::Dual,
            _ => Self::Ipv4,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum TrafficQuotaCycle {
    #[default]
    Unlimited,
    Monthly,
    Yearly,
}

impl TrafficQuotaCycle {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Unlimited => "unlimited",
            Self::Monthly => "monthly",
            Self::Yearly => "yearly",
        }
    }

    pub fn from_db_str(s: &str) -> Self {
        match s {
            "monthly" => Self::Monthly,
            "yearly" => Self::Yearly,
            _ => Self::Unlimited,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum TrafficCountMode {
    #[default]
    Bidirectional,
    Outbound,
    Inbound,
}

impl TrafficCountMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Bidirectional => "bidirectional",
            Self::Outbound => "outbound",
            Self::Inbound => "inbound",
        }
    }

    pub fn from_db_str(s: &str) -> Self {
        match s {
            "outbound" => Self::Outbound,
            "inbound" => Self::Inbound,
            _ => Self::Bidirectional,
        }
    }
}

fn default_reset_day() -> u8 {
    1
}

fn default_reset_month() -> u8 {
    1
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Node {
    pub id: i64,
    pub name: String,
    pub role: NodeRole,
    #[serde(default)]
    pub ip_stack: IpStack,
    pub token: String,
    pub public_ip: String,
    /// Private / dedicated-line / IX LAN IP used for Entry -> Exit hops.
    pub private_ip: String,
    pub region: String,
    pub line_tag: String,
    pub port_range: String,
    pub remark: String,
    #[serde(default)]
    pub is_po_intranet: bool,
    #[serde(default)]
    pub proxy_protocol: String,
    #[serde(default)]
    pub proxy_host: String,
    #[serde(default)]
    pub proxy_port: Option<u16>,
    #[serde(default)]
    pub proxy_username: String,
    #[serde(default)]
    pub proxy_password: String,
    #[serde(default)]
    pub disable_terminal: bool,
    #[serde(default)]
    pub traffic_quota_cycle: TrafficQuotaCycle,
    #[serde(default)]
    pub traffic_limit_bytes: Option<i64>,
    #[serde(default)]
    pub traffic_count_mode: TrafficCountMode,
    #[serde(default = "default_reset_day")]
    pub traffic_reset_day: u8,
    #[serde(default = "default_reset_month")]
    pub traffic_reset_month: u8,
    #[serde(default)]
    pub blocked_protocols: Vec<BlockedProtocol>,
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NodeInterfaceInfo {
    pub name: String,
    pub ipv4: String,
}

/// Returns true for loopback, container/Docker/CNI/LXC bridges and veths,
/// hypervisor virtual NAT/TAP devices, and pseudo/tunnel interfaces that
/// should be excluded from node address display and host NIC quota billing.
///
/// Matches `"br-"` (Docker custom bridges like `br-35c1af5f8d90`) while
/// intentionally keeping host bridges such as `br0` and `vmbr0`.
pub fn is_virtual_or_ignored_interface_name(name: &str) -> bool {
    let lower = name.trim().to_ascii_lowercase();
    if lower.is_empty() || lower == "lo" || lower.starts_with("lo:") {
        return true;
    }
    const IGNORED_PREFIXES: &[&str] = &[
        // Container / Docker / Podman / K8s / CNI / LXC bridges & veths
        // Note: "br-" matches Docker custom bridges (br-35c1af5f8d90) while
        // preserving real host bridges like br0 / vmbr0.
        "docker",
        "br-",
        "veth",
        "podman",
        "nerdctl",
        "cni",
        "flannel",
        "cali",
        "cilium",
        "kube",
        "weave",
        "lxc",
        "lxdbr",
        "incusbr",
        "nodelocaldns",
        // Hypervisor / VM virtual NAT bridges & TAPs
        "virbr",
        "vboxnet",
        "vmnet",
        "vnet",
        "tap",
        // Kernel pseudo / dummy / overlay / tunnel devices
        "dummy",
        "ifb",
        "teql",
        "tun",
        "utun",
        "wg",
        "tailscale",
        "zt",
        "sit",
        "gre",
        "ip6tnl",
        "ip6gre",
        "ip_vti",
        "erspan",
        "vxlan",
        "geneve",
        "ipip",
    ];
    IGNORED_PREFIXES.iter().any(|p| lower.starts_with(p))
}

/// Returns true for non-routable / local / benchmark (Fake-IP) IPv4 addresses
/// that have no meaning as forwarding bind or inspection addresses.
///
/// Preserves RFC1918 (`10/8`, `172.16/12`, `192.168/16`) and CGNAT (`100.64/10`)
/// because cloud VPC and IX nodes legitimately bind those on physical NICs.
pub fn is_ignored_interface_ipv4(ipv4: &str) -> bool {
    let Ok(ip) = ipv4.trim().parse::<std::net::Ipv4Addr>() else {
        return true;
    };
    let octets = ip.octets();
    let is_this_network = octets[0] == 0;
    let is_reserved_class_e = octets[0] >= 240;
    let is_benchmark_or_fake_ip = octets[0] == 198 && (octets[1] == 18 || octets[1] == 19);
    is_this_network
        || is_reserved_class_e
        || ip.is_loopback()
        || ip.is_link_local()
        || ip.is_multicast()
        || is_benchmark_or_fake_ip
}

impl NodeInterfaceInfo {
    /// Returns true if both the interface name and IPv4 address are meaningful to display.
    pub fn is_displayable(&self) -> bool {
        !is_virtual_or_ignored_interface_name(&self.name) && !is_ignored_interface_ipv4(&self.ipv4)
    }
}

/// Trims, filters out meaningless virtual/non-routable interfaces, deduplicates,
/// and sorts deterministically by `(name, ipv4)`.
pub fn filter_displayable_interfaces(
    interfaces: impl IntoIterator<Item = NodeInterfaceInfo>,
) -> Vec<NodeInterfaceInfo> {
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for iface in interfaces {
        let cleaned = NodeInterfaceInfo {
            name: iface.name.trim().to_string(),
            ipv4: iface.ipv4.trim().to_string(),
        };
        if !cleaned.is_displayable() {
            continue;
        }
        let key = (cleaned.name.clone(), cleaned.ipv4.clone());
        if seen.insert(key) {
            out.push(cleaned);
        }
    }
    out.sort_by(|a, b| a.name.cmp(&b.name).then(a.ipv4.cmp(&b.ipv4)));
    out
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ListenerError {
    pub port: u16,
    pub protocol: String,
    pub error: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum RuleMode {
    #[default]
    Direct,
    IxChain,
}

impl RuleMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Direct => "direct",
            Self::IxChain => "ix_chain",
        }
    }

    pub fn from_db_str(s: &str) -> Self {
        match s {
            "ix_chain" => Self::IxChain,
            _ => Self::Direct,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum Protocol {
    #[default]
    Tcp,
    Udp,
    TcpUdp,
}

impl Protocol {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Tcp => "tcp",
            Self::Udp => "udp",
            Self::TcpUdp => "tcp_udp",
        }
    }

    pub fn from_db_str(s: &str) -> Self {
        match s {
            "udp" => Self::Udp,
            "tcp_udp" => Self::TcpUdp,
            _ => Self::Tcp,
        }
    }

    pub fn expand(self) -> Vec<Self> {
        match self {
            Self::Tcp => vec![Self::Tcp],
            Self::Udp => vec![Self::Udp],
            Self::TcpUdp => vec![Self::Tcp, Self::Udp],
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum LoadBalanceStrategy {
    #[default]
    First,
    Failover,
    RoundRobin,
    Smart,
}

impl LoadBalanceStrategy {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::First => "first",
            Self::Failover => "failover",
            Self::RoundRobin => "round_robin",
            Self::Smart => "smart",
        }
    }

    pub fn from_db_str(s: &str) -> Self {
        match s {
            "failover" => Self::Failover,
            "round_robin" => Self::RoundRobin,
            "smart" => Self::Smart,
            _ => Self::First,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum ProxyProtocolVersion {
    #[default]
    Off,
    V1,
    V2,
}

impl ProxyProtocolVersion {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Off => "off",
            Self::V1 => "v1",
            Self::V2 => "v2",
        }
    }

    pub fn from_db_str(s: &str) -> Self {
        match s {
            "v1" => Self::V1,
            "v2" => Self::V2,
            _ => Self::Off,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum RuleGroup {
    DedicatedOnly,
    WithLanding,
    DnsRelay,
    TelegramRelay,
    #[default]
    Other,
}

impl RuleGroup {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::DedicatedOnly => "dedicated_only",
            Self::WithLanding => "with_landing",
            Self::DnsRelay => "dns_relay",
            Self::TelegramRelay => "telegram_relay",
            Self::Other => "other",
        }
    }

    pub fn from_db_str(s: &str) -> Self {
        match s {
            "dedicated_only" => Self::DedicatedOnly,
            "with_landing" => Self::WithLanding,
            "dns_relay" => Self::DnsRelay,
            "telegram_relay" => Self::TelegramRelay,
            _ => Self::Other,
        }
    }
}

pub const MAX_EXTRA_EGRESS_STAGES: usize = 6;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RuleTarget {
    pub host: String,
    pub port: u16,
    #[serde(default = "default_true")]
    pub enabled: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RuleHopEndpoint {
    pub node_id: i64,
    #[serde(default)]
    pub port: u16,
    #[serde(default)]
    pub outbound_ip: Option<String>,
    #[serde(default = "default_true")]
    pub enabled: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RuleHopStage {
    #[serde(default)]
    pub nodes: Vec<RuleHopEndpoint>,
    #[serde(default)]
    pub load_balance_strategy: LoadBalanceStrategy,
    #[serde(default)]
    pub proxy_protocol: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ForwardRule {
    pub id: i64,
    pub name: String,
    pub enabled: bool,
    pub mode: RuleMode,
    pub protocol: Protocol,
    pub entry_node_id: i64,
    pub listen_port: u16,
    pub entry_outbound_ip: Option<String>,
    pub exit_node_id: Option<i64>,
    pub ix_port: Option<u16>,
    pub exit_outbound_ip: Option<String>,
    #[serde(default)]
    pub egress_node_id: Option<i64>,
    #[serde(default)]
    pub egress_port: Option<u16>,
    #[serde(default)]
    pub egress_outbound_ip: Option<String>,
    #[serde(default)]
    pub egress_proxy_protocol: bool,
    #[serde(default)]
    pub entry_hops: Vec<RuleHopEndpoint>,
    #[serde(default)]
    pub exit_hops: Vec<RuleHopEndpoint>,
    #[serde(default)]
    pub ix_load_balance_strategy: LoadBalanceStrategy,
    #[serde(default)]
    pub egress_stages: Vec<RuleHopStage>,
    pub targets: Vec<RuleTarget>,
    pub load_balance_strategy: LoadBalanceStrategy,
    pub proxy_protocol_send: ProxyProtocolVersion,
    pub ix_proxy_protocol: bool,
    pub upload_bytes: i64,
    pub download_bytes: i64,
    #[serde(default)]
    pub rule_group: RuleGroup,
    pub remark: String,
    pub created_at: String,
}

fn primary_hop_endpoint(eps: &[RuleHopEndpoint]) -> Option<&RuleHopEndpoint> {
    eps.iter().find(|e| e.enabled).or_else(|| eps.first())
}

impl ForwardRule {
    pub fn effective_entry_hops(&self) -> Vec<RuleHopEndpoint> {
        if !self.entry_hops.is_empty() {
            return self.entry_hops.clone();
        }
        vec![RuleHopEndpoint {
            node_id: self.entry_node_id,
            port: self.listen_port,
            outbound_ip: self.entry_outbound_ip.clone(),
            enabled: true,
        }]
    }

    pub fn effective_exit_hops(&self) -> Vec<RuleHopEndpoint> {
        if self.mode == RuleMode::Direct {
            return Vec::new();
        }
        if !self.exit_hops.is_empty() {
            return self.exit_hops.clone();
        }
        if let Some(exit_id) = self.exit_node_id {
            vec![RuleHopEndpoint {
                node_id: exit_id,
                port: self.ix_port.unwrap_or(0),
                outbound_ip: self.exit_outbound_ip.clone(),
                enabled: true,
            }]
        } else {
            Vec::new()
        }
    }

    pub fn effective_egress_stages(&self) -> Vec<RuleHopStage> {
        if !self.egress_stages.is_empty() {
            return self.egress_stages.clone();
        }
        if let Some(eg_id) = self.egress_node_id {
            vec![RuleHopStage {
                nodes: vec![RuleHopEndpoint {
                    node_id: eg_id,
                    port: self.egress_port.unwrap_or(0),
                    outbound_ip: self.egress_outbound_ip.clone(),
                    enabled: true,
                }],
                load_balance_strategy: LoadBalanceStrategy::First,
                proxy_protocol: self.egress_proxy_protocol,
            }]
        } else {
            Vec::new()
        }
    }

    pub fn is_entry_node(&self, node_id: i64) -> bool {
        self.effective_entry_hops()
            .iter()
            .any(|ep| ep.node_id == node_id)
    }

    pub fn all_node_ids(&self) -> Vec<i64> {
        let mut ids = Vec::new();
        let mut push_unique = |nid: i64| {
            if !ids.contains(&nid) {
                ids.push(nid);
            }
        };
        for ep in self.effective_entry_hops() {
            push_unique(ep.node_id);
        }
        for ep in self.effective_exit_hops() {
            push_unique(ep.node_id);
        }
        for stage in self.effective_egress_stages() {
            for ep in stage.nodes {
                push_unique(ep.node_id);
            }
        }
        ids
    }

    pub fn port_bindings(&self) -> Vec<(i64, u16)> {
        let mut out = Vec::new();
        for ep in self.effective_entry_hops() {
            if ep.port > 0 {
                out.push((ep.node_id, ep.port));
            }
        }
        for ep in self.effective_exit_hops() {
            if ep.port > 0 {
                out.push((ep.node_id, ep.port));
            }
        }
        for stage in self.effective_egress_stages() {
            for ep in stage.nodes {
                if ep.port > 0 {
                    out.push((ep.node_id, ep.port));
                }
            }
        }
        out
    }

    pub fn sync_legacy_fields(&mut self) {
        if let Some(ep) = primary_hop_endpoint(&self.entry_hops) {
            self.entry_node_id = ep.node_id;
            self.listen_port = ep.port;
            self.entry_outbound_ip = ep.outbound_ip.clone();
        }

        if self.mode == RuleMode::Direct {
            self.exit_hops.clear();
            self.exit_node_id = None;
            self.ix_port = None;
            self.exit_outbound_ip = None;
            self.ix_proxy_protocol = false;
            self.ix_load_balance_strategy = LoadBalanceStrategy::First;
        } else if let Some(ep) = primary_hop_endpoint(&self.exit_hops) {
            self.exit_node_id = Some(ep.node_id);
            self.ix_port = (ep.port > 0).then_some(ep.port);
            self.exit_outbound_ip = ep.outbound_ip.clone();
        } else {
            self.exit_node_id = None;
            self.ix_port = None;
            self.exit_outbound_ip = None;
        }

        if let Some(stage0) = self.egress_stages.first() {
            if let Some(ep) = primary_hop_endpoint(&stage0.nodes) {
                self.egress_node_id = Some(ep.node_id);
                self.egress_port = (ep.port > 0).then_some(ep.port);
                self.egress_outbound_ip = ep.outbound_ip.clone();
                self.egress_proxy_protocol = stage0.proxy_protocol;
            } else {
                self.egress_node_id = None;
                self.egress_port = None;
                self.egress_outbound_ip = None;
                self.egress_proxy_protocol = false;
            }
        } else {
            self.egress_node_id = None;
            self.egress_port = None;
            self.egress_outbound_ip = None;
            self.egress_proxy_protocol = false;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn legacy_rule(mode: RuleMode) -> ForwardRule {
        ForwardRule {
            id: 1,
            name: "legacy".into(),
            enabled: true,
            mode,
            protocol: Protocol::Tcp,
            entry_node_id: 10,
            listen_port: 10001,
            entry_outbound_ip: Some("1.1.1.1".into()),
            exit_node_id: Some(20),
            ix_port: Some(20001),
            exit_outbound_ip: Some("2.2.2.2".into()),
            egress_node_id: Some(30),
            egress_port: Some(30001),
            egress_outbound_ip: Some("3.3.3.3".into()),
            egress_proxy_protocol: true,
            entry_hops: Vec::new(),
            exit_hops: Vec::new(),
            ix_load_balance_strategy: LoadBalanceStrategy::First,
            egress_stages: Vec::new(),
            targets: vec![RuleTarget {
                host: "9.9.9.9".into(),
                port: 443,
                enabled: true,
            }],
            load_balance_strategy: LoadBalanceStrategy::Failover,
            proxy_protocol_send: ProxyProtocolVersion::Off,
            ix_proxy_protocol: true,
            upload_bytes: 0,
            download_bytes: 0,
            rule_group: RuleGroup::Other,
            remark: String::new(),
            created_at: String::new(),
        }
    }

    #[test]
    fn effective_helpers_fall_back_to_legacy_scalars_and_respect_direct_mode() {
        let ix = legacy_rule(RuleMode::IxChain);
        assert_eq!(
            ix.effective_entry_hops(),
            vec![RuleHopEndpoint {
                node_id: 10,
                port: 10001,
                outbound_ip: Some("1.1.1.1".into()),
                enabled: true,
            }]
        );
        assert_eq!(
            ix.effective_exit_hops(),
            vec![RuleHopEndpoint {
                node_id: 20,
                port: 20001,
                outbound_ip: Some("2.2.2.2".into()),
                enabled: true,
            }]
        );
        assert_eq!(
            ix.effective_egress_stages(),
            vec![RuleHopStage {
                nodes: vec![RuleHopEndpoint {
                    node_id: 30,
                    port: 30001,
                    outbound_ip: Some("3.3.3.3".into()),
                    enabled: true,
                }],
                load_balance_strategy: LoadBalanceStrategy::First,
                proxy_protocol: true,
            }]
        );
        assert!(ix.is_entry_node(10));
        assert!(!ix.is_entry_node(20));
        assert_eq!(ix.all_node_ids(), vec![10, 20, 30]);
        assert_eq!(
            ix.port_bindings(),
            vec![(10, 10001), (20, 20001), (30, 30001)]
        );

        let direct = legacy_rule(RuleMode::Direct);
        assert!(direct.effective_exit_hops().is_empty());
        assert_eq!(direct.all_node_ids(), vec![10, 30]);
    }

    #[test]
    fn sync_legacy_fields_mirrors_primary_enabled_and_clears_when_empty_or_direct() {
        let mut r = legacy_rule(RuleMode::IxChain);
        r.entry_hops = vec![
            RuleHopEndpoint {
                node_id: 11,
                port: 11001,
                outbound_ip: None,
                enabled: false,
            },
            RuleHopEndpoint {
                node_id: 12,
                port: 12001,
                outbound_ip: Some("10.0.0.12".into()),
                enabled: true,
            },
        ];
        r.exit_hops = vec![
            RuleHopEndpoint {
                node_id: 21,
                port: 21001,
                outbound_ip: None,
                enabled: false,
            },
            RuleHopEndpoint {
                node_id: 22,
                port: 22001,
                outbound_ip: Some("10.0.0.22".into()),
                enabled: false,
            },
        ];
        r.egress_stages = vec![
            RuleHopStage {
                nodes: vec![RuleHopEndpoint {
                    node_id: 31,
                    port: 31001,
                    outbound_ip: Some("10.0.0.31".into()),
                    enabled: true,
                }],
                load_balance_strategy: LoadBalanceStrategy::RoundRobin,
                proxy_protocol: false,
            },
            RuleHopStage {
                nodes: vec![RuleHopEndpoint {
                    node_id: 32,
                    port: 32001,
                    outbound_ip: None,
                    enabled: true,
                }],
                load_balance_strategy: LoadBalanceStrategy::Failover,
                proxy_protocol: true,
            },
        ];

        r.sync_legacy_fields();
        assert_eq!(r.entry_node_id, 12);
        assert_eq!(r.listen_port, 12001);
        assert_eq!(r.entry_outbound_ip.as_deref(), Some("10.0.0.12"));
        // All exit hops disabled -> falls back to index 0
        assert_eq!(r.exit_node_id, Some(21));
        assert_eq!(r.ix_port, Some(21001));
        assert_eq!(r.exit_outbound_ip, None);
        // Egress mirrors stage 0
        assert_eq!(r.egress_node_id, Some(31));
        assert_eq!(r.egress_port, Some(31001));
        assert_eq!(r.egress_outbound_ip.as_deref(), Some("10.0.0.31"));
        assert!(!r.egress_proxy_protocol);

        assert!(r.is_entry_node(11));
        assert!(r.is_entry_node(12));
        assert_eq!(r.all_node_ids(), vec![11, 12, 21, 22, 31, 32]);

        r.mode = RuleMode::Direct;
        r.egress_stages.clear();
        r.sync_legacy_fields();
        assert!(r.exit_hops.is_empty());
        assert_eq!(r.exit_node_id, None);
        assert_eq!(r.ix_port, None);
        assert_eq!(r.exit_outbound_ip, None);
        assert!(!r.ix_proxy_protocol);
        assert_eq!(r.ix_load_balance_strategy, LoadBalanceStrategy::First);
        assert_eq!(r.egress_node_id, None);
        assert_eq!(r.egress_port, None);
        assert_eq!(r.egress_outbound_ip, None);
        assert!(!r.egress_proxy_protocol);
    }

    #[test]
    fn forward_rule_deserializes_legacy_json_without_structured_fields() {
        let raw = r#"{
            "id": 7,
            "name": "legacy-json",
            "enabled": true,
            "mode": "direct",
            "protocol": "tcp",
            "entry_node_id": 1,
            "listen_port": 10000,
            "entry_outbound_ip": null,
            "exit_node_id": null,
            "ix_port": null,
            "exit_outbound_ip": null,
            "targets": [{"host": "1.1.1.1", "port": 443, "enabled": true}],
            "load_balance_strategy": "first",
            "proxy_protocol_send": "off",
            "ix_proxy_protocol": false,
            "upload_bytes": 0,
            "download_bytes": 0,
            "remark": "",
            "created_at": ""
        }"#;
        let parsed: ForwardRule = serde_json::from_str(raw).expect("legacy ForwardRule JSON");
        assert!(parsed.entry_hops.is_empty());
        assert!(parsed.exit_hops.is_empty());
        assert_eq!(parsed.ix_load_balance_strategy, LoadBalanceStrategy::First);
        assert!(parsed.egress_stages.is_empty());
        assert_eq!(parsed.effective_entry_hops().len(), 1);
    }

    #[test]
    fn smart_strategy_serde_db_roundtrip_and_six_stage_cap() {
        assert_eq!(MAX_EXTRA_EGRESS_STAGES, 6);
        assert_eq!(LoadBalanceStrategy::Smart.as_str(), "smart");
        assert_eq!(
            LoadBalanceStrategy::from_db_str("smart"),
            LoadBalanceStrategy::Smart
        );
        let serialized = serde_json::to_string(&LoadBalanceStrategy::Smart).unwrap();
        assert_eq!(serialized, "\"smart\"");
        let parsed: LoadBalanceStrategy = serde_json::from_str(&serialized).unwrap();
        assert_eq!(parsed, LoadBalanceStrategy::Smart);
    }

    #[test]
    fn overseas_direct_role_and_blocked_protocol_normalization() {
        assert_eq!(NodeRole::OverseasDirect.as_str(), "overseas_direct");
        assert_eq!(
            NodeRole::from_db_str("overseas_direct"),
            NodeRole::OverseasDirect
        );
        let role_json = serde_json::to_string(&NodeRole::OverseasDirect).unwrap();
        assert_eq!(role_json, "\"overseas_direct\"");
        assert_eq!(
            serde_json::from_str::<NodeRole>(&role_json).unwrap(),
            NodeRole::OverseasDirect
        );

        assert!(!NodeRole::Entry.supports_blocked_protocols());
        assert!(!NodeRole::Relay.supports_blocked_protocols());
        assert!(!NodeRole::OverseasDirect.supports_blocked_protocols());
        assert!(NodeRole::Exit.supports_blocked_protocols());
        assert!(NodeRole::Egress.supports_blocked_protocols());

        assert_eq!(
            BlockedProtocol::normalize_for_role(NodeRole::Exit, None),
            BlockedProtocol::DEFAULT_BLOCKED.to_vec()
        );
        assert_eq!(
            BlockedProtocol::normalize_for_role(NodeRole::Egress, None),
            BlockedProtocol::DEFAULT_BLOCKED.to_vec()
        );
        assert_eq!(
            BlockedProtocol::normalize_for_role(NodeRole::Exit, Some(&BlockedProtocol::ALL)),
            BlockedProtocol::ALL.to_vec()
        );
        assert!(BlockedProtocol::normalize_for_role(
            NodeRole::OverseasDirect,
            Some(&BlockedProtocol::ALL)
        )
        .is_empty());
        assert!(BlockedProtocol::normalize_for_role(NodeRole::Exit, Some(&[])).is_empty());

        let deduped = BlockedProtocol::normalize_for_role(
            NodeRole::Egress,
            Some(&[
                BlockedProtocol::Tls,
                BlockedProtocol::Http,
                BlockedProtocol::Tls,
            ]),
        );
        assert_eq!(deduped, vec![BlockedProtocol::Http, BlockedProtocol::Tls]);

        let encoded = serde_json::to_string(&BlockedProtocol::ALL).unwrap();
        assert_eq!(encoded, r#"["socks","fet","http","tls"]"#);
        let decoded: Vec<BlockedProtocol> = serde_json::from_str(&encoded).unwrap();
        assert_eq!(decoded, BlockedProtocol::ALL.to_vec());
    }

    #[test]
    fn filter_displayable_interfaces_strips_docker_virtual_and_non_routable_ips() {
        let nic = |name: &str, ipv4: &str| NodeInterfaceInfo {
            name: name.to_string(),
            ipv4: ipv4.to_string(),
        };

        // Turin-like host: strip docker0 and br-*, keep eth0
        let turin = filter_displayable_interfaces(vec![
            nic("br-35c1af5f8d90", "172.19.0.1"),
            nic("docker0", "172.17.0.1"),
            nic("eth0", "216.236.61.26"),
        ]);
        assert_eq!(turin, vec![nic("eth0", "216.236.61.26")]);

        // [V5] CNIX HK-like host: preserve real host bridge br0 while stripping br-*, docker0, virbr0
        let v5_cnix = filter_displayable_interfaces(vec![
            nic("br-1d6cb359c316", "172.24.0.1"),
            nic("docker0", "172.17.0.1"),
            nic("virbr0", "192.168.122.1"),
            nic("br0", "138.252.162.111"),
            nic("br0", "193.227.109.112"),
        ]);
        assert_eq!(
            v5_cnix,
            vec![
                nic("br0", "138.252.162.111"),
                nic("br0", "193.227.109.112"),
            ]
        );

        // Preserve legitimate VPC/IX RFC1918 and host NICs
        let valid_vpc = vec![
            nic("bond0", "203.0.113.5"),
            nic("ens5", "10.0.16.10"),
            nic("eth0", "172.30.5.227"),
            nic("eth2", "192.168.80.143"),
            nic("venet0", "198.51.100.20"),
            nic("vmbr0", "198.51.100.10"),
        ];
        assert_eq!(filter_displayable_interfaces(valid_vpc.clone()), valid_vpc);

        // Filter all ignored virtual/container/hypervisor/tunnel interface prefixes
        let ignored_ifaces = [
            "lo",
            "lo:0",
            "docker_gwbridge",
            "veth12a",
            "podman0",
            "cni0",
            "flannel.1",
            "cali123",
            "cilium_host",
            "kube-ipvs0",
            "lxcbr0",
            "lxdbr0",
            "incusbr0",
            "vboxnet0",
            "vmnet8",
            "vnet0",
            "tap0",
            "dummy0",
            "tun0",
            "utun0",
            "wg0",
            "tailscale0",
            "zt1234",
            "sit0",
            "gre0",
            "ip6tnl0",
            "ip_vti0",
            "vxlan0",
            "geneve0",
            "ipip0",
        ]
        .into_iter()
        .map(|name| nic(name, "10.99.0.1"))
        .collect::<Vec<_>>();
        assert!(filter_displayable_interfaces(ignored_ifaces).is_empty());

        // Filter non-routable / Fake-IP / malformed IPv4s even on eth0
        let bad_ips = [
            "0.0.0.0",
            "0.1.2.3",
            "127.0.0.1",
            "169.254.169.254",
            "198.18.0.1",
            "198.19.255.1",
            "224.0.0.1",
            "240.0.0.1",
            "255.255.255.255",
            "not-an-ip",
        ]
        .into_iter()
        .map(|ip| nic("eth0", ip))
        .collect::<Vec<_>>();
        assert!(filter_displayable_interfaces(bad_ips).is_empty());

        // Deduplicates and sorts deterministically
        let dupes = filter_displayable_interfaces(vec![
            nic(" eth1 ", " 10.0.0.2 "),
            nic("eth0", "10.0.0.3"),
            nic("eth0", "10.0.0.1"),
            nic("eth1", "10.0.0.2"),
        ]);
        assert_eq!(
            dupes,
            vec![
                nic("eth0", "10.0.0.1"),
                nic("eth0", "10.0.0.3"),
                nic("eth1", "10.0.0.2"),
            ]
        );
    }
}
