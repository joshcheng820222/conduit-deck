use std::collections::HashMap;

use crate::models::{
    default_edge_http_port, default_edge_https_port, BlockedProtocol, EdgeRegion, EdgeSiteView,
    EdgeTlsCertView, EdgeWafConfig, EdgeWafEvent, ForwardRule, IpStack, IxNodePair,
    LandingProtocolDeploySpec, LandingProtocolDetail, LandingProtocolKind, LandingProtocolSummary,
    ListenerError, LoadBalanceStrategy, Node, NodeFlowSnapshot, NodeInterfaceInfo, NodeRole,
    NodeTcpState, Protocol, ProxyProtocolVersion, RuleGroup, RuleHopEndpoint, RuleHopStage,
    RuleMode, RuleTarget, TcpTuningConfig, TcpTuningResult, TrafficCountMode, TrafficQuotaCycle,
};
use serde::{Deserialize, Serialize};

pub const CONFIG_PROTOCOL_VERSION: u32 = 1;

// === Node <-> Panel Wire Protocol ===

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct ProxyProtocolConfig {
    #[serde(default)]
    pub send: ProxyProtocolVersion,
    #[serde(default)]
    pub accept: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub trusted: Vec<String>,
}

impl ProxyProtocolConfig {
    pub fn is_off(&self) -> bool {
        self.send == ProxyProtocolVersion::Off && !self.accept
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ListenerConfig {
    pub rule_id: i64,
    pub port: u16,
    pub protocol: Protocol,
    pub targets: Vec<String>,
    #[serde(default)]
    pub load_balance_strategy: LoadBalanceStrategy,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outbound_bind_ipv4: Option<String>,
    #[serde(default, skip_serializing_if = "ProxyProtocolConfig::is_off")]
    pub proxy_protocol: ProxyProtocolConfig,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub blocked_protocols: Vec<BlockedProtocol>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NodeEdgeCertBundle {
    pub domains: Vec<String>,
    pub cert_pem: String,
    pub key_pem: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NodeEdgeRoute {
    pub site_id: i64,
    pub domains: Vec<String>,
    pub origin_url: String,
    #[serde(default)]
    pub origin_host_header: String,
    #[serde(default)]
    pub preserve_host: bool,
    #[serde(default)]
    pub origin_insecure_tls: bool,
    #[serde(default = "default_true_proto")]
    pub enable_https: bool,
    #[serde(default = "default_true_proto")]
    pub force_https: bool,
    #[serde(default = "default_true_proto")]
    pub enable_websocket: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub basic_auth_header: Option<String>,
    #[serde(default)]
    pub waf: EdgeWafConfig,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub pow_secret: String,
}

fn default_true_proto() -> bool {
    true
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NodeEdgeConfig {
    #[serde(default = "default_edge_http_port")]
    pub http_port: u16,
    #[serde(default = "default_edge_https_port")]
    pub https_port: u16,
    #[serde(default)]
    pub routes: Vec<NodeEdgeRoute>,
    #[serde(default)]
    pub certs: Vec<NodeEdgeCertBundle>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct EdgeSiteTrafficDelta {
    pub site_id: i64,
    pub requests: u64,
    pub bytes_in: u64,
    pub bytes_out: u64,
    pub status_2xx: u64,
    pub status_4xx: u64,
    pub status_5xx: u64,
    #[serde(default)]
    pub waf_blocked: u64,
    #[serde(default)]
    pub waf_challenged: u64,
    #[serde(default)]
    pub waf_observed: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct NodeEdgeStatus {
    pub running: bool,
    pub http_listening: bool,
    pub https_listening: bool,
    pub active_routes: u32,
    pub loaded_certs: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub site_deltas: Vec<EdgeSiteTrafficDelta>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub waf_events: Vec<EdgeWafEvent>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NodeConfigResponse {
    pub revision: u64,
    pub listeners: Vec<ListenerConfig>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub peer_ips: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub edge: Option<NodeEdgeConfig>,
}

fn default_diag_protocol() -> Protocol {
    Protocol::Tcp
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiagTargetSpec {
    pub target: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outbound_bind_ipv4: Option<String>,
    #[serde(default = "default_diag_protocol")]
    pub protocol: Protocol,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiagTargetResult {
    pub target: String,
    pub ok: bool,
    pub latency_ms: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LandingServiceOp {
    Start,
    Stop,
    Restart,
}

impl LandingServiceOp {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Start => "start",
            Self::Stop => "stop",
            Self::Restart => "restart",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum LandingAction {
    Inspect,
    Deploy {
        spec: LandingProtocolDeploySpec,
        #[serde(default)]
        public_ipv4: Option<String>,
        #[serde(default)]
        public_ipv6: Option<String>,
        #[serde(default, skip_serializing_if = "HashMap::is_empty")]
        acme_env: HashMap<String, String>,
    },
    Uninstall {
        #[serde(default)]
        protocol: Option<LandingProtocolKind>,
    },
    ServiceControl {
        protocol: LandingProtocolKind,
        op: LandingServiceOp,
    },
    Update {
        #[serde(default)]
        protocol: Option<LandingProtocolKind>,
        #[serde(default)]
        force: bool,
    },
    RenewAnytlsCert,
    WgAddPeer {
        #[serde(default)]
        peer_name: Option<String>,
        #[serde(default)]
        public_ipv4: Option<String>,
    },
    WgDelPeer {
        peer_name: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct LandingActionResult {
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    #[serde(default)]
    pub message: String,
    #[serde(default)]
    pub output: String,
    #[serde(default)]
    pub protocols: Vec<LandingProtocolDetail>,
    #[serde(default)]
    pub summaries: Vec<LandingProtocolSummary>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct LandingDeployJobStatus {
    pub running: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_protocol: Option<LandingProtocolKind>,
    #[serde(default)]
    pub completed: Vec<LandingProtocolKind>,
    #[serde(default)]
    pub failed: Vec<String>,
    #[serde(default)]
    pub last_output: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", content = "data", rename_all = "snake_case")]
pub enum WsServerMessage {
    ConfigChanged,
    ConfigSnapshot(NodeConfigResponse),
    Ping,
    TermOpen {
        session_id: String,
        cols: u16,
        rows: u16,
    },
    TermInput {
        session_id: String,
        data_b64: String,
    },
    TermResize {
        session_id: String,
        cols: u16,
        rows: u16,
    },
    TermClose {
        session_id: String,
    },
    DiagProbe {
        request_id: String,
        targets: Vec<DiagTargetSpec>,
    },
    LandingRequest {
        request_id: String,
        action: LandingAction,
    },
    ApplyTcpTuning {
        request_id: String,
        tuning: TcpTuningConfig,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", content = "data", rename_all = "snake_case")]
pub enum WsNodeMessage {
    TermOutput {
        session_id: String,
        data_b64: String,
    },
    TermClosed {
        session_id: String,
        reason: String,
    },
    DiagResult {
        request_id: String,
        results: Vec<DiagTargetResult>,
    },
    LandingResult {
        request_id: String,
        result: LandingActionResult,
    },
    TcpTuningResult {
        request_id: String,
        result: TcpTuningResult,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TrafficDelta {
    pub rule_id: i64,
    pub upload: u64,
    pub download: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RuleLatencyReport {
    pub rule_id: i64,
    pub target: String,
    pub last_ms: Option<f32>,
    pub avg_ms: Option<f32>,
    pub samples: u16,
    pub loss_pct: f32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HopLatencyReport {
    pub rule_id: i64,
    pub node_id: i64,
    pub target: String,
    pub last_ms: Option<f32>,
    pub avg_ms: Option<f32>,
    pub samples: u16,
    pub loss_pct: f32,
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HopLatencyPoint {
    pub ts: i64,
    pub rtt_ms: Option<f32>,
    pub loss_pct: f32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HopLatencyHistorySeries {
    pub rule_id: i64,
    pub node_id: i64,
    pub target: String,
    pub points: Vec<HopLatencyPoint>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LatencyHistoryResponse {
    pub generated_at: i64,
    pub window_secs: u64,
    pub series: Vec<HopLatencyHistorySeries>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum HealthLevel {
    #[default]
    Ok,
    Warn,
    Crit,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct NodeSecurityHealth {
    pub level: HealthLevel,
    pub rx_pps: u64,
    pub rx_drop_per_sec: u64,
    pub syn_recv: u32,
    pub syncookies_per_sec: u64,
    pub udp_no_ports_per_sec: u64,
    pub tcp_attempt_fails_per_sec: u64,
    pub ssh_scan_per_min: u32,
    #[serde(default)]
    pub reasons: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NodeStatusReport {
    pub node_version: String,
    pub cpu_usage: f32,
    pub mem_usage: f32,
    pub active_connections: u32,
    pub uptime_secs: u64,
    #[serde(default)]
    pub interfaces: Vec<NodeInterfaceInfo>,
    #[serde(default)]
    pub listener_errors: Vec<ListenerError>,
    #[serde(default)]
    pub traffic: Vec<TrafficDelta>,
    #[serde(default)]
    pub occupied_tcp_ports: Vec<u16>,
    #[serde(default)]
    pub occupied_udp_ports: Vec<u16>,
    #[serde(default)]
    pub rule_latencies: Vec<RuleLatencyReport>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub security_health: Option<NodeSecurityHealth>,
    #[serde(default)]
    pub terminal_disabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub applied_revision: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub nic_rx_delta: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub nic_tx_delta: Option<u64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub landing_protocols: Vec<LandingProtocolSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tcp_state: Option<NodeTcpState>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub flow_snapshot: Option<NodeFlowSnapshot>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub edge_status: Option<NodeEdgeStatus>,
}

// === Admin Auth API ===

#[derive(Debug, Serialize, Deserialize)]
pub struct LoginRequest {
    pub password: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct LoginResponse {
    pub token: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ChangePasswordRequest {
    pub current_password: String,
    pub new_password: String,
}

// === Admin Nodes API ===

fn default_reset_day() -> u8 {
    1
}

fn default_reset_month() -> u8 {
    1
}

#[derive(Debug, Serialize, Deserialize)]
pub struct CreateNodeRequest {
    pub name: String,
    pub role: NodeRole,
    #[serde(default)]
    pub ip_stack: IpStack,
    #[serde(default)]
    pub public_ip: String,
    #[serde(default)]
    pub private_ip: String,
    #[serde(default)]
    pub region: String,
    #[serde(default)]
    pub country: Option<String>,
    #[serde(default)]
    pub line_tag: String,
    #[serde(default = "default_port_range")]
    pub port_range: String,
    #[serde(default)]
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
    pub initial_used_bytes: Option<i64>,
    #[serde(default)]
    pub blocked_protocols: Option<Vec<BlockedProtocol>>,
    #[serde(default)]
    pub landing_desired_protocols: Vec<LandingProtocolDeploySpec>,
    #[serde(default)]
    pub paired_ix_node_ids: Option<Vec<i64>>,
    #[serde(default)]
    pub tcp_tuning: Option<TcpTuningConfig>,
    #[serde(default)]
    pub edge_enabled: bool,
    #[serde(default)]
    pub edge_region: Option<EdgeRegion>,
    #[serde(default = "default_edge_http_port")]
    pub edge_http_port: u16,
    #[serde(default = "default_edge_https_port")]
    pub edge_https_port: u16,
}

fn default_port_range() -> String {
    "10000-60000".to_string()
}

#[derive(Debug, Default, Serialize, Deserialize)]
pub struct UpdateNodeRequest {
    pub name: Option<String>,
    pub role: Option<NodeRole>,
    pub ip_stack: Option<IpStack>,
    pub public_ip: Option<String>,
    pub private_ip: Option<String>,
    pub region: Option<String>,
    pub country: Option<String>,
    pub line_tag: Option<String>,
    pub port_range: Option<String>,
    pub remark: Option<String>,
    pub is_po_intranet: Option<bool>,
    pub proxy_protocol: Option<String>,
    pub proxy_host: Option<String>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub proxy_port: Option<Option<u16>>,
    pub proxy_username: Option<String>,
    pub proxy_password: Option<String>,
    pub disable_terminal: Option<bool>,
    pub traffic_quota_cycle: Option<TrafficQuotaCycle>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub traffic_limit_bytes: Option<Option<i64>>,
    pub traffic_count_mode: Option<TrafficCountMode>,
    pub traffic_reset_day: Option<u8>,
    pub traffic_reset_month: Option<u8>,
    #[serde(default)]
    pub set_used_bytes: Option<i64>,
    #[serde(default)]
    pub blocked_protocols: Option<Vec<BlockedProtocol>>,
    #[serde(default)]
    pub landing_desired_protocols: Option<Vec<LandingProtocolDeploySpec>>,
    #[serde(default)]
    pub paired_ix_node_ids: Option<Vec<i64>>,
    #[serde(default)]
    pub tcp_tuning: Option<TcpTuningConfig>,
    #[serde(default)]
    pub edge_enabled: Option<bool>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub edge_region: Option<Option<EdgeRegion>>,
    #[serde(default)]
    pub edge_http_port: Option<u16>,
    #[serde(default)]
    pub edge_https_port: Option<u16>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IxPairsResponse {
    pub pairs: Vec<IxNodePair>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateIxPairsRequest {
    pub pairs: Vec<IxNodePair>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct NodeTrafficQuotaUsage {
    pub cycle: TrafficQuotaCycle,
    pub count_mode: TrafficCountMode,
    pub limit_bytes: Option<i64>,
    pub used_bytes: i64,
    pub rx_bytes: i64,
    pub tx_bytes: i64,
    pub offset_bytes: i64,
    pub usage_pct: Option<f64>,
    pub reset_day: u8,
    pub reset_month: u8,
    pub cycle_start: Option<String>,
    pub cycle_end: Option<String>,
    pub days_until_reset: Option<i64>,
    pub source: String,
}

impl Default for NodeTrafficQuotaUsage {
    fn default() -> Self {
        Self {
            cycle: TrafficQuotaCycle::Unlimited,
            count_mode: TrafficCountMode::Bidirectional,
            limit_bytes: None,
            used_bytes: 0,
            rx_bytes: 0,
            tx_bytes: 0,
            offset_bytes: 0,
            usage_pct: None,
            reset_day: 1,
            reset_month: 1,
            cycle_start: None,
            cycle_end: None,
            days_until_reset: None,
            source: "none".to_string(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NodeRuntimeView {
    pub online: bool,
    #[serde(default)]
    pub ws_connected: bool,
    pub last_seen: Option<String>,
    pub node_version: Option<String>,
    pub cpu_usage: Option<f32>,
    pub mem_usage: Option<f32>,
    pub active_connections: u32,
    pub uptime_secs: Option<u64>,
    pub interfaces: Vec<NodeInterfaceInfo>,
    pub listener_errors: Vec<ListenerError>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub security_health: Option<NodeSecurityHealth>,
    #[serde(default)]
    pub terminal_disabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub applied_revision: Option<u64>,
    #[serde(default)]
    pub landing_protocols: Vec<LandingProtocolSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub landing_deploy_job: Option<LandingDeployJobStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tcp_state: Option<NodeTcpState>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub edge_status: Option<NodeEdgeStatus>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NodeView {
    #[serde(flatten)]
    pub node: Node,
    #[serde(flatten)]
    pub runtime: NodeRuntimeView,
    pub rule_count: usize,
    #[serde(default)]
    pub traffic_quota: NodeTrafficQuotaUsage,
    /// For `entry` nodes: paired `exit` node IDs.
    /// For `exit` nodes: paired `entry` node IDs.
    /// Empty for other roles or unpaired nodes.
    #[serde(default)]
    pub paired_ix_node_ids: Vec<i64>,
}

// === Admin Edge Reverse Proxy API ===

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreateEdgeSiteRequest {
    pub name: String,
    #[serde(default = "default_true_proto")]
    pub enabled: bool,
    pub domains: Vec<String>,
    pub regions: Vec<EdgeRegion>,
    pub origin_url: String,
    #[serde(default)]
    pub origin_node_id: Option<i64>,
    #[serde(default)]
    pub origin_host_header: String,
    #[serde(default)]
    pub preserve_host: bool,
    #[serde(default)]
    pub origin_insecure_tls: bool,
    #[serde(default = "default_true_proto")]
    pub enable_https: bool,
    #[serde(default = "default_true_proto")]
    pub force_https: bool,
    #[serde(default = "default_true_proto")]
    pub enable_websocket: bool,
    #[serde(default)]
    pub basic_auth_enabled: bool,
    #[serde(default)]
    pub basic_auth_user: String,
    #[serde(default)]
    pub basic_auth_pass: Option<String>,
    #[serde(default)]
    pub dns_sync_enabled: bool,
    #[serde(default)]
    pub cert_id: Option<i64>,
    #[serde(default)]
    pub waf_config: EdgeWafConfig,
    #[serde(default)]
    pub remark: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateNodeEdgeRequest {
    pub edge_enabled: bool,
    #[serde(default)]
    pub edge_region: Option<EdgeRegion>,
    #[serde(default = "default_edge_http_port")]
    pub edge_http_port: u16,
    #[serde(default = "default_edge_https_port")]
    pub edge_https_port: u16,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IssueEdgeCertRequest {
    pub domain: String,
    #[serde(default)]
    pub dns_provider: Option<String>,
    #[serde(default)]
    pub include_apex: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UploadEdgeCertRequest {
    pub domain: String,
    pub cert_pem: String,
    pub key_pem: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EdgeRegionSummary {
    pub region: EdgeRegion,
    pub label: String,
    pub total_nodes: usize,
    pub online_nodes: usize,
    pub healthy_nodes: usize,
    pub nodes: Vec<NodeView>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EdgeOverviewResponse {
    pub regions: Vec<EdgeRegionSummary>,
    pub sites: Vec<EdgeSiteView>,
    pub certs: Vec<EdgeTlsCertView>,
    pub cf_dns_configured: bool,
    pub total_requests: u64,
    pub total_bytes_out: u64,
    #[serde(default)]
    pub total_waf_blocked: u64,
    #[serde(default)]
    pub total_waf_challenged: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EdgeNodeUpdateResponse {
    pub node: NodeView,
    #[serde(default)]
    pub warnings: Vec<String>,
}

// === Admin Rules API ===

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreateRuleRequest {
    pub name: String,
    #[serde(default = "default_enabled")]
    pub enabled: bool,
    pub mode: RuleMode,
    pub protocol: Protocol,
    #[serde(default)]
    pub entry_node_id: i64,
    #[serde(default)]
    pub listen_port: Option<u16>,
    #[serde(default)]
    pub entry_outbound_ip: Option<String>,
    #[serde(default)]
    pub exit_node_id: Option<i64>,
    #[serde(default)]
    pub ix_port: Option<u16>,
    #[serde(default)]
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
    #[serde(default)]
    pub load_balance_strategy: LoadBalanceStrategy,
    #[serde(default)]
    pub proxy_protocol_send: ProxyProtocolVersion,
    #[serde(default)]
    pub ix_proxy_protocol: bool,
    #[serde(default)]
    pub rule_group: RuleGroup,
    #[serde(default)]
    pub remark: String,
}

fn default_enabled() -> bool {
    true
}

fn deserialize_double_option<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: serde::Deserializer<'de>,
{
    Deserialize::deserialize(deserializer).map(Some)
}

#[derive(Debug, Default, Serialize, Deserialize)]
pub struct UpdateRuleRequest {
    pub name: Option<String>,
    pub enabled: Option<bool>,
    pub mode: Option<RuleMode>,
    pub protocol: Option<Protocol>,
    pub entry_node_id: Option<i64>,
    pub listen_port: Option<u16>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub entry_outbound_ip: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub exit_node_id: Option<Option<i64>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub ix_port: Option<Option<u16>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub exit_outbound_ip: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub egress_node_id: Option<Option<i64>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub egress_port: Option<Option<u16>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub egress_outbound_ip: Option<Option<String>>,
    pub egress_proxy_protocol: Option<bool>,
    #[serde(default)]
    pub entry_hops: Option<Vec<RuleHopEndpoint>>,
    #[serde(default)]
    pub exit_hops: Option<Vec<RuleHopEndpoint>>,
    #[serde(default)]
    pub ix_load_balance_strategy: Option<LoadBalanceStrategy>,
    #[serde(default)]
    pub egress_stages: Option<Vec<RuleHopStage>>,
    pub targets: Option<Vec<RuleTarget>>,
    pub load_balance_strategy: Option<LoadBalanceStrategy>,
    pub proxy_protocol_send: Option<ProxyProtocolVersion>,
    pub ix_proxy_protocol: Option<bool>,
    pub rule_group: Option<RuleGroup>,
    pub remark: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum BatchRuleAction {
    Enable,
    Disable,
    Delete,
    SetGroup {
        rule_group: RuleGroup,
    },
    SetLoadBalance {
        load_balance_strategy: LoadBalanceStrategy,
    },
    SwitchNodes {
        #[serde(default)]
        entry_node_id: Option<i64>,
        #[serde(default, deserialize_with = "deserialize_double_option")]
        entry_outbound_ip: Option<Option<String>>,
        #[serde(default, deserialize_with = "deserialize_double_option")]
        exit_node_id: Option<Option<i64>>,
        #[serde(default, deserialize_with = "deserialize_double_option")]
        exit_outbound_ip: Option<Option<String>>,
        #[serde(default, deserialize_with = "deserialize_double_option")]
        egress_node_id: Option<Option<i64>>,
        #[serde(default, deserialize_with = "deserialize_double_option")]
        egress_outbound_ip: Option<Option<String>>,
        #[serde(default)]
        reassign_listen_port_on_conflict: bool,
    },
    ReplaceTargets {
        #[serde(default)]
        search_host: String,
        #[serde(default)]
        replace_host: String,
        #[serde(default)]
        replace_port: Option<u16>,
        #[serde(default)]
        append_target: Option<RuleTarget>,
        #[serde(default)]
        set_strategy: Option<LoadBalanceStrategy>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BatchRuleOperationRequest {
    pub rule_ids: Vec<i64>,
    pub action: BatchRuleAction,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BatchRuleOperationResponse {
    pub affected_count: usize,
    pub rules: Vec<ForwardRule>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BatchCreateRulesRequest {
    pub rules: Vec<CreateRuleRequest>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BatchCreateRulesResponse {
    pub created_count: usize,
    pub rules: Vec<ForwardRule>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BatchDiagnoseRequest {
    pub rule_ids: Vec<i64>,
}

// === Looking Glass API ===

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LookingGlassProbeSpec {
    pub node_id: i64,
    #[serde(default)]
    pub outbound_bind_ipv4: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LookingGlassRequest {
    pub target: String,
    #[serde(default)]
    pub default_port: Option<u16>,
    #[serde(default = "default_diag_protocol")]
    pub protocol: Protocol,
    pub probes: Vec<LookingGlassProbeSpec>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LandingNodeStateResponse {
    pub node_id: i64,
    pub online: bool,
    pub ws_connected: bool,
    pub supports_landing: bool,
    pub terminal_disabled: bool,
    #[serde(default)]
    pub desired_protocols: Vec<LandingProtocolDeploySpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deploy_job: Option<LandingDeployJobStatus>,
    #[serde(default)]
    pub protocols: Vec<LandingProtocolDetail>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum LandingDeployBatchRequest {
    Batch {
        specs: Vec<LandingProtocolDeploySpec>,
    },
    Single(LandingProtocolDeploySpec),
}

impl LandingDeployBatchRequest {
    pub fn into_specs(self) -> Vec<LandingProtocolDeploySpec> {
        match self {
            Self::Batch { specs } => specs,
            Self::Single(spec) => vec![spec],
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LandingServiceControlRequest {
    pub protocol: LandingProtocolKind,
    pub op: LandingServiceOp,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LandingUninstallRequest {
    #[serde(default)]
    pub protocol: Option<LandingProtocolKind>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LandingUpdateRequest {
    #[serde(default)]
    pub protocol: Option<LandingProtocolKind>,
    #[serde(default)]
    pub force: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LandingWgPeerRequest {
    #[serde(default)]
    pub peer_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LookingGlassResultItem {
    pub node_id: i64,
    pub node_name: String,
    pub node_role: NodeRole,
    pub node_region: String,
    #[serde(default)]
    pub node_country: String,
    pub node_line_tag: String,
    pub outbound_bind_ipv4: Option<String>,
    pub interface_name: Option<String>,
    pub ok: bool,
    pub latency_ms: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LookingGlassResponse {
    pub target: String,
    pub protocol: Protocol,
    pub results: Vec<LookingGlassResultItem>,
}

// === Overview ===

#[derive(Debug, Serialize, Deserialize)]
pub struct OverviewResponse {
    pub total_nodes: usize,
    pub online_nodes: usize,
    pub entry_nodes: usize,
    pub exit_nodes: usize,
    pub total_rules: usize,
    pub active_rules: usize,
    pub ix_chain_rules: usize,
    pub active_connections: u32,
    pub total_upload_bytes: i64,
    pub total_download_bytes: i64,
    pub nodes: Vec<NodeView>,
    pub rules: Vec<ForwardRule>,
    #[serde(default)]
    pub rule_latencies: Vec<RuleLatencyReport>,
    #[serde(default)]
    pub hop_latencies: Vec<HopLatencyReport>,
    #[serde(default)]
    pub current_revision: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_node_version: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RuleLiveRate {
    pub rule_id: i64,
    pub upload_bps: u64,
    pub download_bps: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NodeLiveRate {
    pub node_id: i64,
    pub upload_bps: u64,
    pub download_bps: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NodeRuleLiveRate {
    pub node_id: i64,
    pub rule_id: i64,
    pub upload_bps: u64,
    pub download_bps: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TrafficHistoryPoint {
    pub ts: i64,
    pub upload_bps: u64,
    pub download_bps: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LiveTrafficResponse {
    pub generated_at: i64,
    pub window_secs: u64,
    pub total_upload_bps: u64,
    pub total_download_bps: u64,
    pub rule_rates: Vec<RuleLiveRate>,
    pub node_rates: Vec<NodeLiveRate>,
    #[serde(default)]
    pub node_rule_rates: Vec<NodeRuleLiveRate>,
    pub history: Vec<TrafficHistoryPoint>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct IspNodeFlow {
    pub node_id: i64,
    pub node_name: String,
    pub connections: u32,
    pub rx_bps: u64,
    pub tx_bps: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avg_rtt_ms: Option<f32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct InboundIspSummary {
    pub key: String,
    pub label: String,
    pub subtitle: String,
    pub connections: u32,
    pub rx_bps: u64,
    pub tx_bps: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avg_rtt_ms: Option<f32>,
    #[serde(default)]
    pub node_edges: Vec<IspNodeFlow>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MeasuredPeerLink {
    pub from_node_id: i64,
    pub to_node_id: i64,
    pub from_name: String,
    pub to_name: String,
    pub connections: u32,
    pub tcp_conns: u32,
    pub udp_conns: u32,
    pub rx_bps: u64,
    pub tx_bps: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avg_rtt_ms: Option<f32>,
    pub retrans_pct: f32,
    pub congested: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EgressPortShare {
    pub port: u16,
    pub share_pct: f32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EgressNodeSource {
    pub node_id: i64,
    pub node_name: String,
    pub country: String,
    pub tx_bps: u64,
    pub rx_bps: u64,
    pub connections: u32,
    pub tcp_conns: u32,
    pub udp_conns: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avg_rtt_ms: Option<f32>,
    pub retrans_pct: f32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EgressCategorySummary {
    pub key: String,
    pub label: String,
    pub subtitle: String,
    pub accent: String,
    pub tx_bps: u64,
    pub rx_bps: u64,
    pub share_pct: f32,
    pub connections: u32,
    pub tcp_conns: u32,
    pub udp_conns: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avg_rtt_ms: Option<f32>,
    pub retrans_pct: f32,
    #[serde(default)]
    pub top_ports: Vec<EgressPortShare>,
    #[serde(default)]
    pub sources: Vec<EgressNodeSource>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct NodeEgressTag {
    pub key: String,
    pub label: String,
    pub bps: u64,
    pub connections: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct NodeFlowSummary {
    pub node_id: i64,
    pub kernel_diag_ready: bool,
    pub tcp_established: u32,
    pub udp_active: u32,
    pub retrans_pct: f32,
    pub ingress_bps: u64,
    pub egress_bps: u64,
    #[serde(default)]
    pub top_egress: Vec<NodeEgressTag>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MeasuredRelayChain {
    pub node_ids: Vec<i64>,
    pub node_names: Vec<String>,
    pub hop_count: usize,
    pub bottleneck_bps: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_rtt_ms: Option<f32>,
    pub max_retrans_pct: f32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub egress_label: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LiveMeshSnapshotResponse {
    pub generated_at: i64,
    pub total_nodes: usize,
    pub online_nodes: usize,
    pub measured_nodes: usize,
    pub total_ingress_bps: u64,
    pub total_egress_bps: u64,
    pub total_tcp_conns: u32,
    pub total_udp_conns: u32,
    #[serde(default)]
    pub inbound_isps: Vec<InboundIspSummary>,
    #[serde(default)]
    pub mesh_links: Vec<MeasuredPeerLink>,
    #[serde(default)]
    pub egress_categories: Vec<EgressCategorySummary>,
    #[serde(default)]
    pub node_summaries: Vec<NodeFlowSummary>,
    #[serde(default)]
    pub measured_chains: Vec<MeasuredRelayChain>,
    #[serde(default)]
    pub congested_links: Vec<MeasuredPeerLink>,
}

// === Telegram Notifications ===

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TelegramLogEntry {
    pub id: i64,
    pub event_type: String,
    pub status: String,
    pub summary: String,
    pub error: String,
    pub created_at: String,
}

fn default_report_frequency() -> String {
    "daily".to_string()
}

fn default_report_hour() -> u8 {
    21
}

fn default_report_interval_hours() -> u8 {
    12
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AcmeSettingsView {
    pub provider: String,
    pub default_sni: String,
    pub default_wildcard: bool,
    #[serde(default)]
    pub configured_providers: Vec<String>,
    #[serde(default)]
    pub masked_credentials: HashMap<String, HashMap<String, String>>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct UpdateAcmeSettingsRequest {
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub default_sni: Option<String>,
    #[serde(default)]
    pub default_wildcard: Option<bool>,
    #[serde(default)]
    pub credentials: Option<HashMap<String, String>>,
    #[serde(default)]
    pub clear_provider_credentials: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TelegramSettingsView {
    pub enabled: bool,
    pub has_bot_token: bool,
    pub bot_token_masked: String,
    pub chat_id: String,
    pub timezone_offset_hours: i32,
    pub schedule_enabled: bool,
    pub active_start_hour: u8,
    pub active_end_hour: u8,
    pub notify_offline: bool,
    pub notify_recovery: bool,
    pub offline_threshold_secs: u64,
    pub alert_cooldown_mins: u64,
    pub notify_listener_error: bool,
    pub notify_daily_report: bool,
    pub report_frequency: String,
    pub report_hour: u8,
    pub report_interval_hours: u8,
    #[serde(default)]
    pub report_times: Vec<String>,
    pub notify_traffic_spike: bool,
    pub traffic_spike_gb: u64,
    pub logs: Vec<TelegramLogEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateTelegramSettingsRequest {
    pub enabled: bool,
    #[serde(default)]
    pub bot_token: Option<String>,
    #[serde(default)]
    pub clear_bot_token: bool,
    pub chat_id: String,
    pub timezone_offset_hours: i32,
    pub schedule_enabled: bool,
    pub active_start_hour: u8,
    pub active_end_hour: u8,
    pub notify_offline: bool,
    pub notify_recovery: bool,
    pub offline_threshold_secs: u64,
    pub alert_cooldown_mins: u64,
    pub notify_listener_error: bool,
    pub notify_daily_report: bool,
    #[serde(default = "default_report_frequency")]
    pub report_frequency: String,
    #[serde(default = "default_report_hour")]
    pub report_hour: u8,
    #[serde(default = "default_report_interval_hours")]
    pub report_interval_hours: u8,
    #[serde(default)]
    pub report_times: Option<Vec<String>>,
    pub notify_traffic_spike: bool,
    pub traffic_spike_gb: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct TestTelegramRequest {
    #[serde(default)]
    pub bot_token: String,
    #[serde(default)]
    pub chat_id: String,
}

// === Site / Branding Settings ===

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SiteSettingsView {
    pub site_title: String,
    pub logo_data_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateSiteSettingsRequest {
    pub site_title: String,
    #[serde(default)]
    pub logo_data_url: String,
}

// === MCP Server Settings ===

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct McpSettingsView {
    pub enabled: bool,
    pub read_only: bool,
    pub api_token: String,
    pub endpoint_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateMcpSettingsRequest {
    pub enabled: bool,
    #[serde(default)]
    pub read_only: bool,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn update_rule_request_distinguishes_omitted_null_and_value() {
        let req: UpdateRuleRequest = serde_json::from_str(
            r#"{
                "exit_outbound_ip": null,
                "entry_outbound_ip": "1.2.3.4",
                "ix_port": 12345
            }"#,
        )
        .expect("valid UpdateRuleRequest JSON");

        assert_eq!(req.exit_node_id, None);
        assert_eq!(req.exit_outbound_ip, Some(None));
        assert_eq!(req.entry_outbound_ip, Some(Some("1.2.3.4".to_string())));
        assert_eq!(req.ix_port, Some(Some(12345)));

        let clear_all: UpdateRuleRequest = serde_json::from_str(
            r#"{
                "entry_outbound_ip": null,
                "exit_node_id": null,
                "ix_port": null,
                "exit_outbound_ip": null
            }"#,
        )
        .expect("valid clear-all UpdateRuleRequest JSON");

        assert_eq!(clear_all.entry_outbound_ip, Some(None));
        assert_eq!(clear_all.exit_node_id, Some(None));
        assert_eq!(clear_all.ix_port, Some(None));
        assert_eq!(clear_all.exit_outbound_ip, Some(None));
    }

    #[test]
    fn hop_latency_and_overview_serde_backward_compatible() {
        let legacy_json = r#"{
            "total_nodes": 1,
            "online_nodes": 1,
            "entry_nodes": 1,
            "exit_nodes": 0,
            "total_rules": 0,
            "active_rules": 0,
            "ix_chain_rules": 0,
            "active_connections": 0,
            "total_upload_bytes": 0,
            "total_download_bytes": 0,
            "nodes": [],
            "rules": []
        }"#;
        let legacy: OverviewResponse =
            serde_json::from_str(legacy_json).expect("legacy OverviewResponse JSON");
        assert!(legacy.hop_latencies.is_empty());
        assert!(legacy.rule_latencies.is_empty());

        let resp = LatencyHistoryResponse {
            generated_at: 1_700_000_000,
            window_secs: 1_800,
            series: vec![HopLatencyHistorySeries {
                rule_id: 7,
                node_id: 2,
                target: "10.0.0.2:443".into(),
                points: vec![
                    HopLatencyPoint {
                        ts: 1_699_999_990,
                        rtt_ms: Some(12.4),
                        loss_pct: 0.0,
                    },
                    HopLatencyPoint {
                        ts: 1_700_000_000,
                        rtt_ms: None,
                        loss_pct: 5.0,
                    },
                ],
            }],
        };
        let encoded = serde_json::to_string(&resp).expect("serialize LatencyHistoryResponse");
        let decoded: LatencyHistoryResponse =
            serde_json::from_str(&encoded).expect("deserialize LatencyHistoryResponse");
        assert_eq!(decoded, resp);

        let hop = HopLatencyReport {
            rule_id: 7,
            node_id: 2,
            target: "10.0.0.2:443".into(),
            last_ms: Some(12.4),
            avg_ms: Some(13.1),
            samples: 12,
            loss_pct: 0.0,
            updated_at: 1_700_000_000,
        };
        let hop_json = serde_json::to_string(&hop).expect("serialize HopLatencyReport");
        let hop_decoded: HopLatencyReport =
            serde_json::from_str(&hop_json).expect("deserialize HopLatencyReport");
        assert_eq!(hop_decoded, hop);
    }

    #[test]
    fn rule_requests_support_both_legacy_and_structured_multihop_payloads() {
        let legacy_create: CreateRuleRequest = serde_json::from_str(
            r#"{
                "name": "legacy-create",
                "mode": "direct",
                "protocol": "tcp",
                "entry_node_id": 1,
                "listen_port": 10001,
                "targets": [{"host": "1.1.1.1", "port": 443}]
            }"#,
        )
        .expect("legacy CreateRuleRequest JSON");
        assert!(legacy_create.entry_hops.is_empty());
        assert!(legacy_create.exit_hops.is_empty());
        assert_eq!(
            legacy_create.ix_load_balance_strategy,
            LoadBalanceStrategy::First
        );
        assert!(legacy_create.egress_stages.is_empty());

        let structured_create: CreateRuleRequest = serde_json::from_str(
            r#"{
                "name": "multi-hop-create",
                "mode": "ix_chain",
                "protocol": "tcp_udp",
                "entry_hops": [{"node_id": 1, "port": 10001}, {"node_id": 2}],
                "exit_hops": [{"node_id": 3}, {"node_id": 4, "enabled": false}],
                "ix_load_balance_strategy": "round_robin",
                "egress_stages": [{
                    "nodes": [{"node_id": 5}],
                    "load_balance_strategy": "failover",
                    "proxy_protocol": true
                }],
                "targets": [{"host": "8.8.8.8", "port": 443}]
            }"#,
        )
        .expect("structured CreateRuleRequest JSON");
        assert_eq!(structured_create.entry_hops.len(), 2);
        assert_eq!(structured_create.entry_hops[1].port, 0);
        assert!(structured_create.entry_hops[1].enabled);
        assert_eq!(structured_create.exit_hops.len(), 2);
        assert!(!structured_create.exit_hops[1].enabled);
        assert_eq!(
            structured_create.ix_load_balance_strategy,
            LoadBalanceStrategy::RoundRobin
        );
        assert_eq!(structured_create.egress_stages.len(), 1);
        assert!(structured_create.egress_stages[0].proxy_protocol);

        let structured_update: UpdateRuleRequest = serde_json::from_str(
            r#"{
                "ix_load_balance_strategy": "failover",
                "egress_stages": []
            }"#,
        )
        .expect("structured UpdateRuleRequest JSON");
        assert_eq!(
            structured_update.ix_load_balance_strategy,
            Some(LoadBalanceStrategy::Failover)
        );
        assert_eq!(structured_update.egress_stages, Some(Vec::new()));
    }

    #[test]
    fn listener_and_node_requests_handle_blocked_protocols_compatibly() {
        let legacy_listener: ListenerConfig = serde_json::from_str(
            r#"{
                "rule_id": 1,
                "port": 10000,
                "protocol": "tcp",
                "targets": ["1.1.1.1:443"]
            }"#,
        )
        .expect("legacy ListenerConfig JSON");
        assert!(legacy_listener.blocked_protocols.is_empty());

        let with_blocked = ListenerConfig {
            rule_id: 2,
            port: 10001,
            protocol: Protocol::Tcp,
            targets: vec!["1.1.1.1:443".into()],
            load_balance_strategy: LoadBalanceStrategy::First,
            outbound_bind_ipv4: None,
            proxy_protocol: ProxyProtocolConfig::default(),
            blocked_protocols: vec![BlockedProtocol::Socks, BlockedProtocol::Tls],
        };
        let json = serde_json::to_string(&with_blocked).unwrap();
        assert!(json.contains(r#""blocked_protocols":["socks","tls"]"#));

        let req: CreateNodeRequest = serde_json::from_str(
            r#"{
                "name": "overseas-1",
                "role": "overseas_direct"
            }"#,
        )
        .expect("CreateNodeRequest overseas_direct");
        assert_eq!(req.role, NodeRole::OverseasDirect);
        assert_eq!(req.blocked_protocols, None);

        let legacy_live: LiveTrafficResponse = serde_json::from_str(
            r#"{
                "generated_at": 1000,
                "window_secs": 600,
                "total_upload_bps": 10,
                "total_download_bps": 20,
                "rule_rates": [],
                "node_rates": [],
                "history": []
            }"#,
        )
        .expect("legacy LiveTrafficResponse JSON without node_rule_rates");
        assert!(legacy_live.node_rule_rates.is_empty());

        let landing_req: CreateNodeRequest = serde_json::from_str(
            r#"{
                "name": "jp-landing",
                "role": "landing",
                "country": "JP",
                "landing_desired_protocols": [
                    {"protocol": "ss", "port": 2525, "ss_cipher": "2022-blake3-aes-256-gcm"},
                    {"protocol": "snell", "snell_version": 6}
                ]
            }"#,
        )
        .expect("CreateNodeRequest landing");
        assert_eq!(landing_req.role, NodeRole::Landing);
        assert_eq!(landing_req.country.as_deref(), Some("JP"));
        assert_eq!(landing_req.landing_desired_protocols.len(), 2);

        let rpc_msg = WsServerMessage::LandingRequest {
            request_id: "req-1".into(),
            action: LandingAction::Inspect,
        };
        let encoded = serde_json::to_string(&rpc_msg).unwrap();
        let decoded: WsServerMessage = serde_json::from_str(&encoded).unwrap();
        match decoded {
            WsServerMessage::LandingRequest { request_id, action } => {
                assert_eq!(request_id, "req-1");
                assert_eq!(action, LandingAction::Inspect);
            }
            other => panic!("unexpected WsServerMessage: {other:?}"),
        }

        let batch: LandingDeployBatchRequest = serde_json::from_str(
            r#"{"specs":[{"protocol":"ss","port":2525},{"protocol":"anytls"}]}"#,
        )
        .expect("batch LandingDeployBatchRequest");
        assert_eq!(batch.into_specs().len(), 2);

        let single: LandingDeployBatchRequest =
            serde_json::from_str(r#"{"protocol":"snell","port":6160,"snell_version":6}"#)
                .expect("single LandingDeployBatchRequest");
        assert_eq!(single.into_specs().len(), 1);
    }
}
