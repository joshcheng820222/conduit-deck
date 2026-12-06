use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum NodeRole {
    #[default]
    Entry,
    Exit,
    Relay,
    Egress,
}

impl NodeRole {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Entry => "entry",
            Self::Exit => "exit",
            Self::Relay => "relay",
            Self::Egress => "egress",
        }
    }

    pub fn from_db_str(s: &str) -> Self {
        match s {
            "exit" => Self::Exit,
            "relay" => Self::Relay,
            "egress" => Self::Egress,
            _ => Self::Entry,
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
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NodeInterfaceInfo {
    pub name: String,
    pub ipv4: String,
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
}

impl LoadBalanceStrategy {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::First => "first",
            Self::Failover => "failover",
            Self::RoundRobin => "round_robin",
        }
    }

    pub fn from_db_str(s: &str) -> Self {
        match s {
            "failover" => Self::Failover,
            "round_robin" => Self::RoundRobin,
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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RuleTarget {
    pub host: String,
    pub port: u16,
    #[serde(default = "default_true")]
    pub enabled: bool,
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
