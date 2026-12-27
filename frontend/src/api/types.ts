export type NodeRole =
  | 'entry'
  | 'exit'
  | 'relay'
  | 'egress'
  | 'overseas_direct'
  | 'landing';
export type BlockedProtocol = 'socks' | 'fet' | 'http' | 'tls';
export type TcpBufferProfile = 'keep' | 'balanced' | 'high_bdp' | 'ultra';

export interface TcpTuningConfig {
  qdisc: string;
  congestion_control: string;
  buffer_profile: TcpBufferProfile;
}

export interface NodeTcpState {
  qdisc: string;
  congestion_control: string;
  available_cc: string[];
  kernel_version: string;
  rmem_max?: number | null;
  wmem_max?: number | null;
  bbr_v3: boolean;
}

export interface TcpTuningResult {
  ok: boolean;
  message: string;
  tcp_state?: NodeTcpState | null;
}
export type LandingProtocolKind = 'ss' | 'socks' | 'snell' | 'anytls' | 'wg';
export type LandingServiceOp = 'start' | 'stop' | 'restart';
export type EdgeRegion = 'jp' | 'hk' | 'sg' | 'us' | 'eu';
export type EdgeWafMode = 'block' | 'observe';

export interface EdgeWafConfig {
  enabled: boolean;
  mode: EdgeWafMode;
  rate_limit_enabled: boolean;
  rate_limit_rps: number;
  rate_limit_burst: number;
  rate_limit_ban_secs: number;
  ip_whitelist: string[];
  ip_blacklist: string[];
  max_body_bytes: number;
  block_sensitive_paths: boolean;
  block_sqli_xss_traversal: boolean;
  block_bad_ua: boolean;
  custom_blocked_paths: string[];
  custom_blocked_uas: string[];
  pow_enabled: boolean;
  pow_difficulty: number;
  pow_ttl_secs: number;
}

export interface EdgeWafEvent {
  id: number;
  site_id: number;
  site_name: string;
  node_id: number;
  node_name: string;
  client_ip: string;
  host: string;
  method: string;
  path: string;
  rule: string;
  action: string;
  status: number;
  user_agent: string;
  created_at: string;
}

export interface EdgeSiteTrafficDelta {
  site_id: number;
  requests: number;
  bytes_in: number;
  bytes_out: number;
  status_2xx: number;
  status_4xx: number;
  status_5xx: number;
  waf_blocked?: number;
  waf_challenged?: number;
  waf_observed?: number;
}

export interface NodeEdgeStatus {
  running: boolean;
  http_listening: boolean;
  https_listening: boolean;
  active_routes: number;
  loaded_certs: number;
  last_error?: string | null;
  site_deltas?: EdgeSiteTrafficDelta[];
  waf_events?: EdgeWafEvent[];
}

export interface EdgeTlsCertView {
  id: number;
  domain: string;
  dns_provider: string;
  not_after?: string | null;
  days_remaining?: number | null;
  status: string;
  last_error: string;
  created_at: string;
  updated_at: string;
}

export interface EdgeSiteView {
  id: number;
  name: string;
  enabled: boolean;
  domains: string[];
  regions: EdgeRegion[];
  origin_url: string;
  origin_node_id?: number | null;
  origin_host_header: string;
  preserve_host: boolean;
  origin_insecure_tls: boolean;
  enable_https: boolean;
  force_https: boolean;
  enable_websocket: boolean;
  basic_auth_enabled: boolean;
  basic_auth_user: string;
  basic_auth_configured: boolean;
  dns_sync_enabled: boolean;
  dns_sync_status: string;
  dns_last_error: string;
  dns_synced_ips: string[];
  cert_id?: number | null;
  cert_status: string;
  cert_not_after?: string | null;
  requests_total: number;
  bytes_in_total: number;
  bytes_out_total: number;
  status_2xx_total: number;
  status_4xx_total: number;
  status_5xx_total: number;
  waf_config?: EdgeWafConfig;
  waf_blocked_total?: number;
  waf_challenged_total?: number;
  waf_observed_total?: number;
  remark: string;
  created_at: string;
  updated_at: string;
}

export interface EdgeRegionSummary {
  region: EdgeRegion;
  label: string;
  total_nodes: number;
  online_nodes: number;
  healthy_nodes: number;
  nodes: NodeView[];
}

export interface EdgeOverviewResponse {
  regions: EdgeRegionSummary[];
  sites: EdgeSiteView[];
  certs: EdgeTlsCertView[];
  cf_dns_configured: boolean;
  total_requests: number;
  total_bytes_out: number;
  total_waf_blocked?: number;
  total_waf_challenged?: number;
}

export interface CreateEdgeSitePayload {
  name: string;
  enabled: boolean;
  domains: string[];
  regions: EdgeRegion[];
  origin_url: string;
  origin_node_id?: number | null;
  origin_host_header: string;
  preserve_host: boolean;
  origin_insecure_tls: boolean;
  enable_https: boolean;
  force_https: boolean;
  enable_websocket: boolean;
  basic_auth_enabled: boolean;
  basic_auth_user: string;
  basic_auth_pass?: string | null;
  dns_sync_enabled: boolean;
  cert_id?: number | null;
  waf_config?: EdgeWafConfig;
  remark: string;
}

export interface UpdateNodeEdgePayload {
  edge_enabled: boolean;
  edge_region?: EdgeRegion | null;
  edge_http_port: number;
  edge_https_port: number;
}

export interface IssueEdgeCertPayload {
  domain: string;
  dns_provider?: string | null;
  include_apex?: boolean;
}

export interface UploadEdgeCertPayload {
  domain: string;
  cert_pem: string;
  key_pem: string;
}

export interface EdgeNodeUpdateResponse {
  node: NodeView;
  warnings: string[];
}

export interface LandingProtocolDeploySpec {
  protocol: LandingProtocolKind;
  port?: number | null;
  ss_cipher?: string | null;
  password?: string | null;
  username?: string | null;
  psk?: string | null;
  snell_version?: number | null;
  sni?: string | null;
  anytls_cert_mode?: string | null;
  anytls_acme_dns?: string | null;
  anytls_acme_wildcard?: boolean | null;
  anytls_acme_env?: Record<string, string> | null;
  wg_peer_name?: string | null;
  wg_mtu?: number | null;
}

export interface LandingProtocolSummary {
  protocol: LandingProtocolKind;
  installed: boolean;
  running: boolean;
  port: number;
  transport: Protocol;
  detail: string;
}

export interface LandingWgPeerInfo {
  name: string;
  ipv4: string;
  ipv6: string;
  public_key: string;
  private_key: string;
  preshared_key: string;
  client_conf: string;
}

export interface LandingProtocolDetail {
  protocol: LandingProtocolKind;
  installed: boolean;
  running: boolean;
  port: number;
  transport: Protocol;
  detail: string;
  ss_cipher?: string | null;
  ss_tfo?: boolean | null;
  password?: string | null;
  username?: string | null;
  psk?: string | null;
  snell_version?: number | null;
  sni?: string | null;
  cert_mode?: string | null;
  cert_sha256?: string | null;
  acme_dns?: string | null;
  acme_wildcard?: boolean | null;
  cert_issuer?: string | null;
  cert_expires_at?: string | null;
  acme_renew_timer_active?: boolean | null;
  wg_backend?: string | null;
  wg_mtu?: number | null;
  wg_server_pub?: string | null;
  wg_peers?: LandingWgPeerInfo[];
}

export interface LandingDeployJobStatus {
  running: boolean;
  current_protocol?: LandingProtocolKind | null;
  completed: LandingProtocolKind[];
  failed: string[];
  last_output: string;
  updated_at?: string | null;
}

export interface LandingActionResult {
  ok: boolean;
  exit_code?: number | null;
  message: string;
  output: string;
  protocols: LandingProtocolDetail[];
  summaries: LandingProtocolSummary[];
}

export interface LandingNodeStateResponse {
  node_id: number;
  online: boolean;
  ws_connected: boolean;
  supports_landing: boolean;
  terminal_disabled: boolean;
  desired_protocols: LandingProtocolDeploySpec[];
  deploy_job?: LandingDeployJobStatus | null;
  protocols: LandingProtocolDetail[];
  error?: string | null;
}

export type LandingDeployBatchRequest =
  | { specs: LandingProtocolDeploySpec[] }
  | LandingProtocolDeploySpec;

export interface LandingServiceControlRequest {
  protocol: LandingProtocolKind;
  op: LandingServiceOp;
}

export interface LandingUninstallRequest {
  protocol?: LandingProtocolKind | null;
}

export interface LandingUpdateRequest {
  protocol?: LandingProtocolKind | null;
  force?: boolean;
}

export interface LandingWgPeerRequest {
  peer_name?: string | null;
}
export type IpStack = 'ipv4' | 'ipv6' | 'dual';
export type ProxyProtocol = '' | 'socks5' | 'http';
export type TrafficQuotaCycle = 'unlimited' | 'monthly' | 'yearly';
export type TrafficCountMode = 'bidirectional' | 'outbound' | 'inbound';
export type RuleMode = 'direct' | 'ix_chain';
export type RuleGroup =
  | 'dedicated_only'
  | 'with_landing'
  | 'dns_relay'
  | 'telegram_relay'
  | 'other';
export type Protocol = 'tcp' | 'udp' | 'tcp_udp';
export type LoadBalanceStrategy = 'first' | 'failover' | 'round_robin' | 'smart';
export type ProxyProtocolVersion = 'off' | 'v1' | 'v2';

export interface NodeInterfaceInfo {
  name: string;
  ipv4: string;
}

export interface ListenerError {
  port: number;
  protocol: string;
  error: string;
}

export type HealthLevel = 'ok' | 'warn' | 'crit';

export interface NodeSecurityHealth {
  level: HealthLevel;
  rx_pps: number;
  rx_drop_per_sec: number;
  syn_recv: number;
  syncookies_per_sec: number;
  udp_no_ports_per_sec: number;
  tcp_attempt_fails_per_sec: number;
  ssh_scan_per_min: number;
  reasons: string[];
}

export interface NodeTrafficQuotaUsage {
  cycle: TrafficQuotaCycle;
  count_mode: TrafficCountMode;
  limit_bytes: number | null;
  used_bytes: number;
  rx_bytes: number;
  tx_bytes: number;
  offset_bytes: number;
  usage_pct: number | null;
  reset_day: number;
  reset_month: number;
  cycle_start: string | null;
  cycle_end: string | null;
  days_until_reset: number | null;
  source: string;
}

export interface NodeView {
  id: number;
  name: string;
  role: NodeRole;
  ip_stack: IpStack;
  token: string;
  public_ip: string;
  private_ip: string;
  region: string;
  country?: string;
  line_tag: string;
  port_range: string;
  remark: string;
  is_po_intranet: boolean;
  proxy_protocol: ProxyProtocol;
  proxy_host: string;
  proxy_port: number | null;
  proxy_username: string;
  proxy_password: string;
  disable_terminal: boolean;
  traffic_quota_cycle: TrafficQuotaCycle;
  traffic_limit_bytes: number | null;
  traffic_count_mode: TrafficCountMode;
  traffic_reset_day: number;
  traffic_reset_month: number;
  blocked_protocols?: BlockedProtocol[];
  landing_desired_protocols?: LandingProtocolDeploySpec[];
  tcp_tuning?: TcpTuningConfig | null;
  edge_enabled?: boolean;
  edge_region?: EdgeRegion | null;
  edge_http_port?: number;
  edge_https_port?: number;
  created_at: string;
  online: boolean;
  ws_connected?: boolean;
  last_seen: string | null;
  node_version: string | null;
  cpu_usage: number | null;
  mem_usage: number | null;
  active_connections: number;
  uptime_secs: number | null;
  interfaces: NodeInterfaceInfo[];
  listener_errors: ListenerError[];
  security_health?: NodeSecurityHealth | null;
  terminal_disabled?: boolean;
  applied_revision?: number | null;
  landing_protocols?: LandingProtocolSummary[];
  landing_deploy_job?: LandingDeployJobStatus | null;
  tcp_state?: NodeTcpState | null;
  edge_status?: NodeEdgeStatus | null;
  rule_count: number;
  traffic_quota: NodeTrafficQuotaUsage;
  paired_ix_node_ids?: number[];
}

export interface IxNodePair {
  entry_node_id: number;
  exit_node_id: number;
}

export interface IxPairsResponse {
  pairs: IxNodePair[];
}

export interface RuleTarget {
  host: string;
  port: number;
  enabled: boolean;
  landing_node_id?: number | null;
  landing_protocol?: LandingProtocolKind | null;
}

export interface RuleHopEndpoint {
  node_id: number;
  port: number;
  outbound_ip: string | null;
  enabled: boolean;
}

export interface RuleHopStage {
  nodes: RuleHopEndpoint[];
  load_balance_strategy: LoadBalanceStrategy;
  proxy_protocol: boolean;
}

export interface ForwardRule {
  id: number;
  name: string;
  enabled: boolean;
  mode: RuleMode;
  protocol: Protocol;
  entry_node_id: number;
  listen_port: number;
  entry_outbound_ip: string | null;
  exit_node_id: number | null;
  ix_port: number | null;
  exit_outbound_ip: string | null;
  egress_node_id: number | null;
  egress_port: number | null;
  egress_outbound_ip: string | null;
  egress_proxy_protocol: boolean;
  entry_hops?: RuleHopEndpoint[];
  exit_hops?: RuleHopEndpoint[];
  ix_load_balance_strategy?: LoadBalanceStrategy;
  egress_stages?: RuleHopStage[];
  targets: RuleTarget[];
  load_balance_strategy: LoadBalanceStrategy;
  proxy_protocol_send: ProxyProtocolVersion;
  ix_proxy_protocol: boolean;
  upload_bytes: number;
  download_bytes: number;
  rule_group: RuleGroup;
  remark: string;
  created_at: string;
}

export interface RuleLatencyReport {
  rule_id: number;
  target: string;
  last_ms: number | null;
  avg_ms: number | null;
  samples: number;
  loss_pct: number;
}

export interface HopLatencyReport {
  rule_id: number;
  node_id: number;
  target: string;
  last_ms: number | null;
  avg_ms: number | null;
  samples: number;
  loss_pct: number;
  updated_at: number;
}

export interface HopLatencyPoint {
  ts: number;
  rtt_ms: number | null;
  loss_pct: number;
}

export interface HopLatencyHistorySeries {
  rule_id: number;
  node_id: number;
  target: string;
  points: HopLatencyPoint[];
}

export interface LatencyHistoryResponse {
  generated_at: number;
  window_secs: number;
  series: HopLatencyHistorySeries[];
}

export interface OverviewResponse {
  total_nodes: number;
  online_nodes: number;
  entry_nodes: number;
  exit_nodes: number;
  total_rules: number;
  active_rules: number;
  ix_chain_rules: number;
  active_connections: number;
  total_upload_bytes: number;
  total_download_bytes: number;
  nodes: NodeView[];
  rules: ForwardRule[];
  rule_latencies?: RuleLatencyReport[];
  hop_latencies?: HopLatencyReport[];
  current_revision?: number;
  target_node_version?: string | null;
}

export interface RuleLiveRate {
  rule_id: number;
  upload_bps: number;
  download_bps: number;
}

export interface NodeLiveRate {
  node_id: number;
  upload_bps: number;
  download_bps: number;
}

export interface NodeRuleLiveRate {
  node_id: number;
  rule_id: number;
  upload_bps: number;
  download_bps: number;
}

export interface TrafficHistoryPoint {
  ts: number;
  upload_bps: number;
  download_bps: number;
}

export interface LiveTrafficResponse {
  generated_at: number;
  window_secs: number;
  total_upload_bps: number;
  total_download_bps: number;
  rule_rates: RuleLiveRate[];
  node_rates: NodeLiveRate[];
  node_rule_rates?: NodeRuleLiveRate[];
  history: TrafficHistoryPoint[];
}

export interface IspNodeFlow {
  node_id: number;
  node_name: string;
  connections: number;
  rx_bps: number;
  tx_bps: number;
  avg_rtt_ms?: number | null;
}

export interface InboundIspSummary {
  key: string;
  label: string;
  subtitle: string;
  connections: number;
  rx_bps: number;
  tx_bps: number;
  avg_rtt_ms?: number | null;
  node_edges: IspNodeFlow[];
}

export interface MeasuredPeerLink {
  from_node_id: number;
  to_node_id: number;
  from_name: string;
  to_name: string;
  connections: number;
  tcp_conns: number;
  udp_conns: number;
  rx_bps: number;
  tx_bps: number;
  avg_rtt_ms?: number | null;
  retrans_pct: number;
  congested: boolean;
}

export interface EgressPortShare {
  port: number;
  share_pct: number;
}

export interface EgressNodeSource {
  node_id: number;
  node_name: string;
  country: string;
  tx_bps: number;
  rx_bps: number;
  connections: number;
  tcp_conns: number;
  udp_conns: number;
  avg_rtt_ms?: number | null;
  retrans_pct: number;
}

export interface EgressCategorySummary {
  key: string;
  label: string;
  subtitle: string;
  accent: string;
  tx_bps: number;
  rx_bps: number;
  share_pct: number;
  connections: number;
  tcp_conns: number;
  udp_conns: number;
  avg_rtt_ms?: number | null;
  retrans_pct: number;
  top_ports: EgressPortShare[];
  sources: EgressNodeSource[];
}

export interface NodeEgressTag {
  key: string;
  label: string;
  bps: number;
  connections: number;
}

export interface NodeFlowSummary {
  node_id: number;
  kernel_diag_ready: boolean;
  tcp_established: number;
  udp_active: number;
  retrans_pct: number;
  ingress_bps: number;
  egress_bps: number;
  top_egress: NodeEgressTag[];
}

export interface MeasuredRelayChain {
  node_ids: number[];
  node_names: string[];
  hop_count: number;
  bottleneck_bps: number;
  total_rtt_ms?: number | null;
  max_retrans_pct: number;
  egress_label?: string | null;
}

export interface LiveMeshSnapshotResponse {
  generated_at: number;
  total_nodes: number;
  online_nodes: number;
  measured_nodes: number;
  total_ingress_bps: number;
  total_egress_bps: number;
  total_tcp_conns: number;
  total_udp_conns: number;
  inbound_isps: InboundIspSummary[];
  mesh_links: MeasuredPeerLink[];
  egress_categories: EgressCategorySummary[];
  node_summaries: NodeFlowSummary[];
  measured_chains: MeasuredRelayChain[];
  congested_links: MeasuredPeerLink[];
}

export interface CreateNodePayload {
  name: string;
  role: NodeRole;
  ip_stack: IpStack;
  public_ip: string;
  private_ip: string;
  region: string;
  country?: string;
  line_tag: string;
  port_range: string;
  remark: string;
  is_po_intranet: boolean;
  proxy_protocol: ProxyProtocol;
  proxy_host: string;
  proxy_port: number | null;
  proxy_username: string;
  proxy_password: string;
  disable_terminal: boolean;
  traffic_quota_cycle: TrafficQuotaCycle;
  traffic_limit_bytes: number | null;
  traffic_count_mode: TrafficCountMode;
  traffic_reset_day: number;
  traffic_reset_month: number;
  initial_used_bytes?: number | null;
  set_used_bytes?: number | null;
  blocked_protocols?: BlockedProtocol[];
  landing_desired_protocols?: LandingProtocolDeploySpec[];
  paired_ix_node_ids?: number[];
  tcp_tuning?: TcpTuningConfig;
  edge_enabled?: boolean;
  edge_region?: EdgeRegion | null;
  edge_http_port?: number;
  edge_https_port?: number;
}

export interface CreateRulePayload {
  name: string;
  enabled: boolean;
  mode: RuleMode;
  protocol: Protocol;
  entry_node_id: number;
  listen_port: number | null;
  entry_outbound_ip: string | null;
  exit_node_id: number | null;
  ix_port: number | null;
  exit_outbound_ip: string | null;
  egress_node_id: number | null;
  egress_port: number | null;
  egress_outbound_ip: string | null;
  egress_proxy_protocol: boolean;
  entry_hops?: RuleHopEndpoint[];
  exit_hops?: RuleHopEndpoint[];
  ix_load_balance_strategy?: LoadBalanceStrategy;
  egress_stages?: RuleHopStage[];
  targets: RuleTarget[];
  load_balance_strategy: LoadBalanceStrategy;
  proxy_protocol_send: ProxyProtocolVersion;
  ix_proxy_protocol: boolean;
  rule_group: RuleGroup;
  remark: string;
}

export type BatchRuleAction =
  | { op: 'enable' }
  | { op: 'disable' }
  | { op: 'delete' }
  | { op: 'set_group'; rule_group: RuleGroup }
  | { op: 'set_load_balance'; load_balance_strategy: LoadBalanceStrategy }
  | {
      op: 'switch_nodes';
      entry_node_id?: number;
      entry_outbound_ip?: string | null;
      exit_node_id?: number | null;
      exit_outbound_ip?: string | null;
      egress_node_id?: number | null;
      egress_outbound_ip?: string | null;
      reassign_listen_port_on_conflict?: boolean;
    }
  | {
      op: 'replace_targets';
      search_host?: string;
      replace_host?: string;
      replace_port?: number | null;
      append_target?: RuleTarget | null;
      set_strategy?: LoadBalanceStrategy | null;
    };

export interface BatchRuleOperationPayload {
  rule_ids: number[];
  action: BatchRuleAction;
}

export interface BatchRuleOperationResponse {
  affected_count: number;
  rules: ForwardRule[];
}

export interface BatchCreateRulesResponse {
  created_count: number;
  rules: ForwardRule[];
}

export interface LookingGlassProbeSpec {
  node_id: number;
  outbound_bind_ipv4?: string | null;
}

export interface LookingGlassRequest {
  target: string;
  default_port?: number | null;
  protocol: Protocol;
  probes: LookingGlassProbeSpec[];
}

export interface LookingGlassResultItem {
  node_id: number;
  node_name: string;
  node_role: NodeRole;
  node_region: string;
  node_country?: string;
  node_line_tag: string;
  outbound_bind_ipv4: string | null;
  interface_name: string | null;
  ok: boolean;
  latency_ms: number | null;
  error?: string | null;
  detail?: string | null;
}

export interface LookingGlassResponse {
  target: string;
  protocol: Protocol;
  results: LookingGlassResultItem[];
}

export interface RulePrefill {
  name?: string;
  mode?: RuleMode;
  protocol?: Protocol;
  entry_node_id?: number;
  entry_outbound_ip?: string;
  exit_node_id?: number;
  exit_outbound_ip?: string;
  use_egress_hop?: boolean;
  egress_node_id?: number;
  egress_outbound_ip?: string;
  targets?: RuleTarget[];
  rule_group?: RuleGroup;
  target_country?: string;
}

export type TelegramReportFrequency = 'daily' | 'weekly' | 'interval_hours';

export interface TelegramLogEntry {
  id: number;
  event_type: string;
  status: string;
  summary: string;
  error: string;
  created_at: string;
}

export interface TelegramSettingsView {
  enabled: boolean;
  has_bot_token: boolean;
  bot_token_masked: string;
  chat_id: string;
  timezone_offset_hours: number;
  schedule_enabled: boolean;
  active_start_hour: number;
  active_end_hour: number;
  notify_offline: boolean;
  notify_recovery: boolean;
  offline_threshold_secs: number;
  alert_cooldown_mins: number;
  notify_listener_error: boolean;
  notify_daily_report: boolean;
  report_frequency: TelegramReportFrequency;
  report_hour: number;
  report_interval_hours: number;
  report_times: string[];
  notify_traffic_spike: boolean;
  traffic_spike_gb: number;
  logs: TelegramLogEntry[];
}

export interface UpdateTelegramSettingsPayload {
  enabled: boolean;
  bot_token?: string | null;
  clear_bot_token?: boolean;
  chat_id: string;
  timezone_offset_hours: number;
  schedule_enabled: boolean;
  active_start_hour: number;
  active_end_hour: number;
  notify_offline: boolean;
  notify_recovery: boolean;
  offline_threshold_secs: number;
  alert_cooldown_mins: number;
  notify_listener_error: boolean;
  notify_daily_report: boolean;
  report_frequency: TelegramReportFrequency;
  report_hour: number;
  report_interval_hours: number;
  report_times: string[];
  notify_traffic_spike: boolean;
  traffic_spike_gb: number;
}

export interface TestTelegramPayload {
  bot_token?: string;
  chat_id?: string;
}

export interface SiteSettingsView {
  site_title: string;
  logo_data_url: string;
}

export interface UpgradeNodeResponse {
  ok: boolean;
  node_id: number;
  service_name: string;
  ip_stack: IpStack;
  message: string;
}

export interface DiagTargetResult {
  target: string;
  ok: boolean;
  latency_ms: number | null;
  error?: string | null;
  detail?: string | null;
}

export interface RuleDiagHop {
  role: string;
  hop_index: number;
  node_id: number;
  node_name: string;
  node_region: string;
  ok: boolean;
  error?: string | null;
  results: DiagTargetResult[];
}

export interface RuleDiagBackendSummary {
  sent: number;
  failed: number;
  received: number;
}

export interface RuleDiagResponse {
  rule_id: number;
  rule_name: string;
  mode: RuleMode;
  inbound: RuleDiagHop;
  outbounds: RuleDiagHop[];
  backend: RuleDiagBackendSummary;
}

export interface McpSettingsView {
  enabled: boolean;
  read_only: boolean;
  api_token: string;
  endpoint_path: string;
}

export interface UpdateMcpSettingsPayload {
  enabled: boolean;
  read_only: boolean;
}

export interface AcmeSettingsView {
  provider: string;
  default_sni: string;
  default_wildcard: boolean;
  configured_providers: string[];
  masked_credentials: Record<string, Record<string, string>>;
}

export interface UpdateAcmeSettingsPayload {
  provider?: string;
  default_sni?: string;
  default_wildcard?: boolean;
  credentials?: Record<string, string>;
  clear_provider_credentials?: boolean;
}
