use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{FromRequestParts, Path, Query, State};
use axum::http::request::Parts;
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use futures_util::{SinkExt, StreamExt};
use conduit_deck_shared::base64::{decode as base64_decode, encode as base64_encode};
use conduit_deck_shared::models::{
    acme_provider_env_keys, acme_provider_required_keys, cert_matches_domain, is_acme_cert_mode,
    is_supported_acme_dns_provider, normalize_country_code, normalize_edge_domain,
    normalize_node_country, validate_edge_waf_config, validate_landing_deploy_spec, validate_sni,
    validate_tcp_tuning, validate_wg_peer_name, BlockedProtocol, EdgeRegion, EdgeSite,
    EdgeSiteView, EdgeTlsCert, EdgeTlsCertView, EdgeWafEvent, ForwardRule, IpStack, IxNodePair,
    LandingProtocolDeploySpec,
    LandingProtocolKind, LandingProtocolSummary, LoadBalanceStrategy, Node, NodeRole, Protocol,
    RuleHopEndpoint, RuleHopStage, RuleMode, RuleTarget, TcpTuningConfig, TcpTuningResult,
    MAX_EXTRA_EGRESS_STAGES,
};
use conduit_deck_shared::protocol::{
    AcmeSettingsView, BatchCreateRulesRequest, BatchCreateRulesResponse, BatchDiagnoseRequest,
    BatchRuleAction, BatchRuleOperationRequest, BatchRuleOperationResponse, ChangePasswordRequest,
    CreateEdgeSiteRequest, CreateNodeRequest, CreateRuleRequest, DiagTargetResult, DiagTargetSpec,
    EdgeNodeUpdateResponse, EdgeOverviewResponse, EdgeRegionSummary, IssueEdgeCertRequest,
    IxPairsResponse, LandingAction, LandingActionResult, LandingDeployBatchRequest,
    LandingDeployJobStatus, LandingNodeStateResponse, LandingServiceControlRequest,
    LandingUninstallRequest, LandingUpdateRequest, LandingWgPeerRequest, LatencyHistoryResponse,
    LiveMeshSnapshotResponse, LiveTrafficResponse, LoginRequest, LoginResponse, LookingGlassRequest,
    LookingGlassResponse, LookingGlassResultItem, McpSettingsView, NodeConfigResponse,
    NodeStatusReport, NodeView, OverviewResponse, SiteSettingsView, TelegramSettingsView,
    TestTelegramRequest, UpdateAcmeSettingsRequest, UpdateIxPairsRequest, UpdateMcpSettingsRequest,
    UpdateNodeEdgeRequest, UpdateNodeRequest, UpdateRuleRequest, UpdateSiteSettingsRequest,
    UpdateTelegramSettingsRequest, UploadEdgeCertRequest, WsNodeMessage, WsServerMessage,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::sync::{Mutex, RwLock};
use tower_http::cors::{Any, CorsLayer};
use tower_http::services::{ServeDir, ServeFile};

use crate::auth;
use crate::compiler::{
    auto_assign_port, check_edge_port_conflicts, check_port_available, compile_node_edge_config,
    compile_node_listeners_for_version, egress_hop_host, format_host_port, ix_hop_host,
    node_supports_landing, node_supports_smart_lb, node_supports_tcp_tuning, validate_optional_ipv4,
};
use crate::db::{normalize_opt_ip, AcmeSettingsRecord, Db, TelegramSettingsRecord};
use crate::edge_acme::{
    days_remaining_from_not_after, issue_or_renew_cert, parse_cert_not_after_and_validate,
};
use crate::edge_dns::{is_cf_dns_configured, sync_site_dns};
use crate::hub::WsHub;
use crate::notifier::{
    mask_bot_token, normalize_report_times, parse_report_time, resolve_effective_report_times,
    TelegramNotifier,
};
use crate::telemetry::{NicTrafficContext, TrafficTelemetry};

const MAX_LOGIN_FAILURES: u32 = 5;
const LOGIN_LOCKOUT_SECS: u64 = 60;

#[derive(Default)]
struct LoginAttempt {
    failures: u32,
    locked_until: Option<Instant>,
}

#[derive(Clone, Default)]
pub struct LoginThrottle {
    inner: Arc<Mutex<HashMap<String, LoginAttempt>>>,
}

impl LoginThrottle {
    pub async fn check_locked(&self, key: &str) -> Option<u64> {
        let mut map = self.inner.lock().await;
        let now = Instant::now();
        if let Some(entry) = map.get_mut(key) {
            if let Some(until) = entry.locked_until {
                if until > now {
                    return Some((until - now).as_secs().max(1));
                }
                entry.locked_until = None;
                entry.failures = 0;
            }
        }
        None
    }

    pub async fn record_failure(&self, key: &str) -> Option<u64> {
        let mut map = self.inner.lock().await;
        if map.len() > 2048 {
            let now = Instant::now();
            map.retain(|_, v| v.locked_until.is_some_and(|u| u > now));
        }
        let entry = map.entry(key.to_string()).or_default();
        entry.failures += 1;
        if entry.failures >= MAX_LOGIN_FAILURES {
            entry.failures = 0;
            entry.locked_until = Some(Instant::now() + Duration::from_secs(LOGIN_LOCKOUT_SECS));
            return Some(LOGIN_LOCKOUT_SECS);
        }
        None
    }

    pub async fn clear(&self, key: &str) {
        self.inner.lock().await.remove(key);
    }
}

const EMBEDDED_SS_RUST_SCRIPT: &str = include_str!("../../../scripts/ss-rust.sh");

static UPSTREAM_AGENT_VERSION: std::sync::OnceLock<String> = std::sync::OnceLock::new();

fn parse_agent_version_output(raw: &str) -> Option<String> {
    let token = raw
        .lines()
        .find_map(|line| {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                None
            } else {
                trimmed
                    .strip_prefix("conduit-deck-node ")
                    .or_else(|| trimmed.strip_prefix("relay-desk-node "))
                    .or(Some(trimmed))
            }
        })?
        .trim();
    let cleaned = token
        .strip_prefix('v')
        .or_else(|| token.strip_prefix('V'))
        .unwrap_or(token)
        .trim();
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned.to_string())
    }
}

pub fn init_upstream_agent_version(downloads_dir: &std::path::Path) {
    let detected = ["conduit-deck-node-linux-amd64", "relay-desk-node-linux-amd64"]
        .into_iter()
        .find_map(|name| {
            let bin = downloads_dir.join(name);
            if !bin.is_file() {
                return None;
            }
            let out = std::process::Command::new(&bin)
                .arg("--version")
                .output()
                .ok()?;
            if !out.status.success() {
                return None;
            }
            let text = String::from_utf8_lossy(&out.stdout);
            parse_agent_version_output(&text)
        })
        .unwrap_or_else(|| env!("CARGO_PKG_VERSION").to_string());
    let _ = UPSTREAM_AGENT_VERSION.set(detected);
}

pub fn upstream_agent_version() -> String {
    UPSTREAM_AGENT_VERSION
        .get()
        .cloned()
        .unwrap_or_else(|| env!("CARGO_PKG_VERSION").to_string())
}

#[derive(Clone)]
pub struct AppState {
    pub db: Db,
    pub hub: WsHub,
    pub jwt_secret: String,
    pub revision: Arc<AtomicU64>,
    pub login_throttle: LoginThrottle,
    pub install_script_path: PathBuf,
    pub ss_rust_script_path: PathBuf,
    pub telemetry: TrafficTelemetry,
    pub notifier: TelegramNotifier,
    pub landing_jobs: Arc<RwLock<HashMap<i64, LandingDeployJobStatus>>>,
    pub landing_auto_deploying: Arc<Mutex<HashSet<i64>>>,
}

impl AppState {
    pub fn bump_revision(&self) -> u64 {
        self.revision.fetch_add(1, Ordering::SeqCst) + 1
    }

    pub fn current_revision(&self) -> u64 {
        self.revision.load(Ordering::SeqCst)
    }

    pub fn derive_edge_pow_secret(&self) -> String {
        use sha2::{Digest, Sha256};
        let digest = Sha256::digest(format!("conduit-deck-edge-pow:{}", self.jwt_secret).as_bytes());
        hex::encode(digest)
    }

    pub async fn build_node_config(&self, node_id: i64) -> Result<NodeConfigResponse, AppError> {
        let nodes = self.db.list_nodes().await?;
        let rules = self.db.list_rules().await?;
        let node_version = self.db.get_node_version(node_id).await?.unwrap_or_default();
        let listeners =
            compile_node_listeners_for_version(node_id, &node_version, &nodes, &rules);
        let mut peer_set = HashSet::new();
        for n in &nodes {
            if n.id == node_id {
                continue;
            }
            let pub_ip = n.public_ip.trim();
            if !pub_ip.is_empty() {
                peer_set.insert(pub_ip.to_string());
            }
            let priv_ip = n.private_ip.trim();
            if !priv_ip.is_empty() {
                peer_set.insert(priv_ip.to_string());
            }
        }
        let mut peer_ips: Vec<String> = peer_set.into_iter().collect();
        peer_ips.sort();
        let edge_sites = self.db.list_edge_sites().await?;
        let edge_certs = self.db.list_edge_certs().await?;
        let pow_secret = self.derive_edge_pow_secret();
        let edge = nodes
            .iter()
            .find(|n| n.id == node_id)
            .and_then(|n| compile_node_edge_config(n, &edge_sites, &edge_certs, &pow_secret));
        Ok(NodeConfigResponse {
            revision: self.current_revision(),
            listeners,
            peer_ips,
            edge,
        })
    }
}

#[derive(Debug)]
pub struct AppError {
    pub status: StatusCode,
    pub message: String,
}

impl AppError {
    pub fn bad_request(msg: impl Into<String>) -> Self {
        Self {
            status: StatusCode::BAD_REQUEST,
            message: msg.into(),
        }
    }

    pub fn unauthorized(msg: impl Into<String>) -> Self {
        Self {
            status: StatusCode::UNAUTHORIZED,
            message: msg.into(),
        }
    }

    pub fn forbidden(msg: impl Into<String>) -> Self {
        Self {
            status: StatusCode::FORBIDDEN,
            message: msg.into(),
        }
    }

    pub fn not_found(msg: impl Into<String>) -> Self {
        Self {
            status: StatusCode::NOT_FOUND,
            message: msg.into(),
        }
    }

    pub fn conflict(msg: impl Into<String>) -> Self {
        Self {
            status: StatusCode::CONFLICT,
            message: msg.into(),
        }
    }

    pub fn too_many_requests(msg: impl Into<String>) -> Self {
        Self {
            status: StatusCode::TOO_MANY_REQUESTS,
            message: msg.into(),
        }
    }

    pub fn internal(msg: impl Into<String>) -> Self {
        Self {
            status: StatusCode::INTERNAL_SERVER_ERROR,
            message: msg.into(),
        }
    }
}

impl From<sqlx::Error> for AppError {
    fn from(err: sqlx::Error) -> Self {
        tracing::error!("database error: {}", err);
        Self::internal(format!("database error: {err}"))
    }
}

impl IntoResponse for AppError {
    fn into_response(self) -> Response {
        (self.status, Json(json!({ "error": self.message }))).into_response()
    }
}

pub struct AdminAuth;

impl FromRequestParts<AppState> for AdminAuth {
    type Rejection = AppError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &AppState,
    ) -> Result<Self, Self::Rejection> {
        let token = extract_bearer(parts).ok_or_else(|| AppError::unauthorized("缺少认证令牌"))?;
        auth::verify_jwt(&state.jwt_secret, &token)
            .map_err(|_| AppError::unauthorized("登录已过期，请重新登录"))?;
        Ok(AdminAuth)
    }
}

pub struct NodeAuth(pub Node);

impl FromRequestParts<AppState> for NodeAuth {
    type Rejection = AppError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &AppState,
    ) -> Result<Self, Self::Rejection> {
        let token = extract_bearer(parts).ok_or_else(|| AppError::unauthorized("missing token"))?;
        let node = state
            .db
            .find_node_by_token(&token)
            .await?
            .ok_or_else(|| AppError::unauthorized("invalid node token"))?;
        Ok(NodeAuth(node))
    }
}

fn extract_bearer(parts: &Parts) -> Option<String> {
    let val = parts.headers.get(header::AUTHORIZATION)?.to_str().ok()?;
    val.strip_prefix("Bearer ").map(|s| s.trim().to_string())
}

pub fn build_router(
    state: AppState,
    static_dir: &std::path::Path,
    downloads_dir: &std::path::Path,
    cors_allow_origin: Option<&str>,
) -> Router {
    let api = Router::new()
        .route("/health", get(health))
        .route("/auth/login", post(login))
        .route("/auth/password", post(change_password))
        .route("/overview", get(overview))
        .route("/traffic/live", get(live_traffic))
        .route("/traffic/mesh", get(live_mesh_snapshot))
        .route("/latency/history", get(latency_history))
        .route(
            "/settings/site",
            get(get_site_settings).put(update_site_settings),
        )
        .route(
            "/settings/acme",
            get(get_acme_settings).put(update_acme_settings),
        )
        .route(
            "/settings/mcp",
            get(get_mcp_settings).put(update_mcp_settings),
        )
        .route("/settings/mcp/rotate-token", post(rotate_mcp_token))
        .route(
            "/mcp",
            post(crate::mcp::handle_mcp_post).options(crate::mcp::handle_mcp_options),
        )
        .route(
            "/notifications/telegram",
            get(get_telegram_settings).put(update_telegram_settings),
        )
        .route("/notifications/telegram/test", post(test_telegram))
        .route(
            "/notifications/telegram/report-now",
            post(send_telegram_report_now),
        )
        .route("/nodes", get(list_nodes).post(create_node))
        .route("/ix-pairs", get(list_ix_pairs).put(update_ix_pairs))
        .route("/nodes/{id}", axum::routing::put(update_node).delete(delete_node))
        .route("/nodes/{id}/rotate-token", post(rotate_node_token))
        .route("/nodes/{id}/upgrade", post(upgrade_node))
        .route("/nodes/{id}/tcp-tuning", post(apply_node_tcp_tuning))
        .route("/nodes/{id}/terminal", get(node_terminal_ws))
        .route("/nodes/{id}/landing", get(get_node_landing))
        .route("/nodes/{id}/landing/deploy", post(deploy_node_landing))
        .route("/nodes/{id}/landing/service", post(control_node_landing_service))
        .route("/nodes/{id}/landing/uninstall", post(uninstall_node_landing))
        .route("/nodes/{id}/landing/update", post(update_node_landing))
        .route("/nodes/{id}/landing/anytls/renew", post(renew_node_anytls_cert))
        .route("/nodes/{id}/landing/wg/peers", post(add_node_landing_wg_peer))
        .route(
            "/nodes/{id}/landing/wg/peers/{name}",
            axum::routing::delete(del_node_landing_wg_peer),
        )
        .route("/rules", get(list_rules).post(create_rule))
        .route("/rules/batch", post(batch_rule_operation))
        .route("/rules/batch-create", post(batch_create_rules))
        .route("/rules/batch-diagnose", post(batch_diagnose_rules))
        .route("/rules/{id}", axum::routing::put(update_rule).delete(delete_rule))
        .route("/rules/{id}/toggle", post(toggle_rule))
        .route("/rules/{id}/diagnose", post(diagnose_rule))
        .route("/looking-glass/probe", post(looking_glass_probe))
        .route("/edge/overview", get(edge_overview))
        .route("/edge/sites", get(list_edge_sites).post(create_edge_site))
        .route(
            "/edge/sites/{id}",
            axum::routing::put(update_edge_site).delete(delete_edge_site),
        )
        .route("/edge/sites/{id}/toggle", post(toggle_edge_site))
        .route("/edge/sites/{id}/sync-dns", post(sync_edge_site_dns))
        .route("/edge/certs", get(list_edge_certs))
        .route("/edge/certs/issue", post(issue_edge_cert))
        .route("/edge/certs/manual", post(upload_manual_edge_cert))
        .route("/edge/certs/{id}/renew", post(renew_edge_cert))
        .route("/edge/certs/{id}", axum::routing::delete(delete_edge_cert))
        .route("/edge/nodes/{id}", post(update_edge_node))
        .route("/edge/waf/events", get(list_edge_waf_events))
        .route("/edge/waf/events/clear", post(clear_edge_waf_events))
        .route("/node/config", get(node_config))
        .route("/node/ws", get(node_ws))
        .route("/node/report", post(node_report))
        .route("/node/ss-rust.sh", get(serve_ss_rust_script));

    let mut app = Router::new()
        .nest("/api/v1", api)
        .route(
            "/mcp",
            post(crate::mcp::handle_mcp_post).options(crate::mcp::handle_mcp_options),
        )
        .route("/install.sh", get(serve_install_script))
        .with_state(state);

    if downloads_dir.is_dir() {
        app = app.nest_service("/downloads", ServeDir::new(downloads_dir));
    }

    if let Some(origin) = cors_allow_origin {
        if let Ok(origin_val) = HeaderValue::from_str(origin) {
            app = app.layer(
                CorsLayer::new()
                    .allow_origin(origin_val)
                    .allow_methods(Any)
                    .allow_headers(Any),
            );
        }
    }

    let index_html = static_dir.join("index.html");
    if static_dir.is_dir() && index_html.is_file() {
        let serve = ServeDir::new(static_dir).not_found_service(ServeFile::new(index_html));
        app = app.fallback_service(serve);
    }

    app
}

async fn serve_install_script(State(state): State<AppState>) -> Result<Response, AppError> {
    let script = tokio::fs::read_to_string(&state.install_script_path)
        .await
        .map_err(|_| AppError::not_found("install.sh not available"))?;
    Ok((
        [(header::CONTENT_TYPE, "text/x-shellscript; charset=utf-8")],
        script,
    )
        .into_response())
}

async fn serve_ss_rust_script(
    NodeAuth(_node): NodeAuth,
    State(state): State<AppState>,
) -> Result<Response, AppError> {
    let script = match tokio::fs::read_to_string(&state.ss_rust_script_path).await {
        Ok(text) if !text.trim().is_empty() => text,
        _ => EMBEDDED_SS_RUST_SCRIPT.to_string(),
    };
    Ok((
        [(header::CONTENT_TYPE, "text/x-shellscript; charset=utf-8")],
        script,
    )
        .into_response())
}

async fn health() -> Json<serde_json::Value> {
    Json(json!({ "ok": true }))
}

// === Edge Reverse Proxy Admin API ===

fn build_edge_cert_view(cert: &EdgeTlsCert) -> EdgeTlsCertView {
    let days_remaining = days_remaining_from_not_after(cert.not_after.as_deref());
    let status = if cert.status == "active" {
        match days_remaining {
            Some(d) if d <= 0 => "expired".to_string(),
            Some(d) if d <= 30 => "expiring".to_string(),
            _ => "active".to_string(),
        }
    } else {
        cert.status.clone()
    };
    EdgeTlsCertView {
        id: cert.id,
        domain: cert.domain.clone(),
        dns_provider: cert.dns_provider.clone(),
        not_after: cert.not_after.clone(),
        days_remaining,
        status,
        last_error: cert.last_error.clone(),
        created_at: cert.created_at.clone(),
        updated_at: cert.updated_at.clone(),
    }
}

fn find_matching_edge_cert<'a>(
    site: &EdgeSite,
    certs: &'a [EdgeTlsCert],
) -> Option<&'a EdgeTlsCert> {
    if let Some(cid) = site.cert_id {
        if let Some(c) = certs.iter().find(|c| c.id == cid) {
            return Some(c);
        }
    }
    for domain in &site.domains {
        if let Some(c) = certs
            .iter()
            .find(|c| c.status == "active" && c.domain.eq_ignore_ascii_case(domain))
        {
            return Some(c);
        }
        if let Some(c) = certs
            .iter()
            .find(|c| c.status == "active" && cert_matches_domain(&c.domain, domain))
        {
            return Some(c);
        }
    }
    None
}

fn build_edge_site_view(site: &EdgeSite, certs: &[EdgeTlsCert]) -> EdgeSiteView {
    let (cert_status, cert_not_after) = if !site.enable_https {
        ("off".to_string(), None)
    } else if let Some(c) = find_matching_edge_cert(site, certs) {
        let view = build_edge_cert_view(c);
        (view.status, view.not_after)
    } else {
        ("missing".to_string(), None)
    };
    EdgeSiteView {
        id: site.id,
        name: site.name.clone(),
        enabled: site.enabled,
        domains: site.domains.clone(),
        regions: site.regions.clone(),
        origin_url: site.origin_url.clone(),
        origin_node_id: site.origin_node_id,
        origin_host_header: site.origin_host_header.clone(),
        preserve_host: site.preserve_host,
        origin_insecure_tls: site.origin_insecure_tls,
        enable_https: site.enable_https,
        force_https: site.force_https,
        enable_websocket: site.enable_websocket,
        basic_auth_enabled: site.basic_auth_enabled,
        basic_auth_user: site.basic_auth_user.clone(),
        basic_auth_configured: !site.basic_auth_pass.is_empty(),
        dns_sync_enabled: site.dns_sync_enabled,
        dns_sync_status: site.dns_sync_status.clone(),
        dns_last_error: site.dns_last_error.clone(),
        dns_synced_ips: site.dns_synced_ips.clone(),
        cert_id: site.cert_id,
        cert_status,
        cert_not_after,
        requests_total: site.requests_total,
        bytes_in_total: site.bytes_in_total,
        bytes_out_total: site.bytes_out_total,
        status_2xx_total: site.status_2xx_total,
        status_4xx_total: site.status_4xx_total,
        status_5xx_total: site.status_5xx_total,
        waf_config: site.waf_config.clone(),
        waf_blocked_total: site.waf_blocked_total,
        waf_challenged_total: site.waf_challenged_total,
        waf_observed_total: site.waf_observed_total,
        remark: site.remark.clone(),
        created_at: site.created_at.clone(),
        updated_at: site.updated_at.clone(),
    }
}

async fn notify_all_edge_nodes(state: &AppState, extra_ids: &[i64]) {
    state.bump_revision();
    let mut ids: HashSet<i64> = extra_ids.iter().copied().collect();
    if let Ok(nodes) = state.db.list_nodes().await {
        for n in nodes {
            if n.edge_enabled {
                ids.insert(n.id);
            }
        }
    }
    let list: Vec<i64> = ids.into_iter().collect();
    if !list.is_empty() {
        state.hub.notify_nodes(&list).await;
    }
}

fn spawn_dns_sync_for_site(state: AppState, site_id: i64) {
    tokio::spawn(async move {
        if !is_cf_dns_configured(&state.db).await {
            return;
        }
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(20))
            .build()
            .unwrap_or_default();
        if let Err(e) = sync_site_dns(&state.db, site_id, &client).await {
            tracing::warn!("edge DNS sync failed for site #{}: {}", site_id, e);
        }
    });
}

fn spawn_dns_sync_for_all_sites(state: AppState) {
    tokio::spawn(async move {
        if !is_cf_dns_configured(&state.db).await {
            return;
        }
        let Ok(sites) = state.db.list_edge_sites().await else {
            return;
        };
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(20))
            .build()
            .unwrap_or_default();
        for site in sites {
            if site.enabled && site.dns_sync_enabled {
                if let Err(e) = sync_site_dns(&state.db, site.id, &client).await {
                    tracing::warn!("edge DNS sync failed for site #{}: {}", site.id, e);
                }
            }
        }
    });
}

fn validate_edge_site_request(
    req: &CreateEdgeSiteRequest,
    existing_pass: Option<&str>,
) -> Result<(Vec<String>, Vec<EdgeRegion>, String), AppError> {
    if req.name.trim().is_empty() {
        return Err(AppError::bad_request("站点名称不能为空"));
    }
    let mut domains = Vec::new();
    for raw in &req.domains {
        let Some(norm) = normalize_edge_domain(raw) else {
            return Err(AppError::bad_request(format!("无效域名: '{}'", raw.trim())));
        };
        if !domains.contains(&norm) {
            domains.push(norm);
        }
    }
    if domains.is_empty() {
        return Err(AppError::bad_request("请至少填写一个有效域名"));
    }
    let mut regions = Vec::new();
    for &r in &req.regions {
        if !regions.contains(&r) {
            regions.push(r);
        }
    }
    if regions.is_empty() {
        return Err(AppError::bad_request(
            "请至少选择一个边缘区域（日本 / 香港 / 新加坡 / 美国 / 欧洲）",
        ));
    }
    let origin = req.origin_url.trim();
    if !(origin.starts_with("http://") || origin.starts_with("https://")) {
        return Err(AppError::bad_request(
            "源站地址必须以 http:// 或 https:// 开头",
        ));
    }
    if reqwest::Url::parse(origin)
        .ok()
        .and_then(|u| u.host_str().map(|h| !h.is_empty()))
        != Some(true)
    {
        return Err(AppError::bad_request(format!("无效源站地址: '{origin}'")));
    }

    let resolved_pass = if !req.basic_auth_enabled {
        match req.basic_auth_pass.as_deref() {
            Some(p) if !p.is_empty() => p.to_string(),
            _ => existing_pass.unwrap_or("").to_string(),
        }
    } else {
        if req.basic_auth_user.trim().is_empty() {
            return Err(AppError::bad_request("启用 Basic Auth 时必须填写用户名"));
        }
        let pass = match req.basic_auth_pass.as_deref() {
            Some(p) if !p.is_empty() => p.to_string(),
            _ => existing_pass.unwrap_or("").to_string(),
        };
        if pass.is_empty() {
            return Err(AppError::bad_request("启用 Basic Auth 时必须设置密码"));
        }
        pass
    };

    Ok((domains, regions, resolved_pass))
}

async fn edge_overview(
    _auth: AdminAuth,
    State(state): State<AppState>,
) -> Result<Json<EdgeOverviewResponse>, AppError> {
    let mut node_views = state.db.list_node_views().await?;
    attach_node_live_state(&state, &mut node_views).await;
    let sites = state.db.list_edge_sites().await?;
    let certs = state.db.list_edge_certs().await?;
    let cf_dns_configured = is_cf_dns_configured(&state.db).await;

    let mut regions = Vec::with_capacity(EdgeRegion::ALL.len());
    for region in EdgeRegion::ALL {
        let nodes_in_region: Vec<NodeView> = node_views
            .iter()
            .filter(|v| v.node.edge_enabled && v.node.edge_region == Some(region))
            .cloned()
            .collect();
        let total_nodes = nodes_in_region.len();
        let online_nodes = nodes_in_region.iter().filter(|v| v.runtime.online).count();
        let healthy_nodes = nodes_in_region
            .iter()
            .filter(|v| {
                v.runtime.online
                    && v.runtime
                        .edge_status
                        .as_ref()
                        .is_some_and(|st| st.running && (st.http_listening || st.https_listening))
            })
            .count();
        regions.push(EdgeRegionSummary {
            region,
            label: region.label().to_string(),
            total_nodes,
            online_nodes,
            healthy_nodes,
            nodes: nodes_in_region,
        });
    }

    let site_views: Vec<EdgeSiteView> = sites
        .iter()
        .map(|s| build_edge_site_view(s, &certs))
        .collect();
    let cert_views: Vec<EdgeTlsCertView> = certs.iter().map(build_edge_cert_view).collect();
    let total_requests = sites.iter().map(|s| s.requests_total).sum();
    let total_bytes_out = sites.iter().map(|s| s.bytes_out_total).sum();
    let total_waf_blocked = sites.iter().map(|s| s.waf_blocked_total).sum();
    let total_waf_challenged = sites.iter().map(|s| s.waf_challenged_total).sum();

    Ok(Json(EdgeOverviewResponse {
        regions,
        sites: site_views,
        certs: cert_views,
        cf_dns_configured,
        total_requests,
        total_bytes_out,
        total_waf_blocked,
        total_waf_challenged,
    }))
}

async fn list_edge_sites(
    _auth: AdminAuth,
    State(state): State<AppState>,
) -> Result<Json<Vec<EdgeSiteView>>, AppError> {
    let sites = state.db.list_edge_sites().await?;
    let certs = state.db.list_edge_certs().await?;
    Ok(Json(
        sites
            .iter()
            .map(|s| build_edge_site_view(s, &certs))
            .collect(),
    ))
}

async fn create_edge_site(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Json(req): Json<CreateEdgeSiteRequest>,
) -> Result<(StatusCode, Json<EdgeSiteView>), AppError> {
    let (domains, regions, resolved_pass) = validate_edge_site_request(&req, None)?;
    let waf_config = validate_edge_waf_config(&req.waf_config).map_err(AppError::bad_request)?;
    if let Some(cid) = req.cert_id {
        if state.db.get_edge_cert(cid).await?.is_none() {
            return Err(AppError::bad_request("指定的证书不存在"));
        }
    }
    let site = state
        .db
        .create_edge_site(&EdgeSite {
            id: 0,
            name: req.name.trim().to_string(),
            enabled: req.enabled,
            domains,
            regions,
            origin_url: req.origin_url.trim().to_string(),
            origin_node_id: req.origin_node_id,
            origin_host_header: req.origin_host_header.trim().to_string(),
            preserve_host: req.preserve_host,
            origin_insecure_tls: req.origin_insecure_tls,
            enable_https: req.enable_https,
            force_https: req.force_https,
            enable_websocket: req.enable_websocket,
            basic_auth_enabled: req.basic_auth_enabled,
            basic_auth_user: req.basic_auth_user.trim().to_string(),
            basic_auth_pass: resolved_pass,
            dns_sync_enabled: req.dns_sync_enabled,
            dns_sync_status: if req.dns_sync_enabled {
                "pending".to_string()
            } else {
                "off".to_string()
            },
            dns_last_error: String::new(),
            dns_synced_ips: Vec::new(),
            cert_id: req.cert_id,
            requests_total: 0,
            bytes_in_total: 0,
            bytes_out_total: 0,
            status_2xx_total: 0,
            status_4xx_total: 0,
            status_5xx_total: 0,
            waf_config,
            waf_blocked_total: 0,
            waf_challenged_total: 0,
            waf_observed_total: 0,
            remark: req.remark.trim().to_string(),
            created_at: String::new(),
            updated_at: String::new(),
        })
        .await?;

    notify_all_edge_nodes(&state, &[]).await;
    if site.enabled && site.dns_sync_enabled {
        spawn_dns_sync_for_site(state.clone(), site.id);
    }
    let certs = state.db.list_edge_certs().await?;
    Ok((StatusCode::CREATED, Json(build_edge_site_view(&site, &certs))))
}

async fn update_edge_site(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Path(id): Path<i64>,
    Json(req): Json<CreateEdgeSiteRequest>,
) -> Result<Json<EdgeSiteView>, AppError> {
    let Some(mut existing) = state.db.get_edge_site(id).await? else {
        return Err(AppError::not_found("站点不存在"));
    };
    let (domains, regions, resolved_pass) =
        validate_edge_site_request(&req, Some(&existing.basic_auth_pass))?;
    let waf_config = validate_edge_waf_config(&req.waf_config).map_err(AppError::bad_request)?;
    if let Some(cid) = req.cert_id {
        if state.db.get_edge_cert(cid).await?.is_none() {
            return Err(AppError::bad_request("指定的证书不存在"));
        }
    }
    existing.name = req.name.trim().to_string();
    existing.enabled = req.enabled;
    existing.domains = domains;
    existing.regions = regions;
    existing.origin_url = req.origin_url.trim().to_string();
    existing.origin_node_id = req.origin_node_id;
    existing.origin_host_header = req.origin_host_header.trim().to_string();
    existing.preserve_host = req.preserve_host;
    existing.origin_insecure_tls = req.origin_insecure_tls;
    existing.enable_https = req.enable_https;
    existing.force_https = req.force_https;
    existing.enable_websocket = req.enable_websocket;
    existing.basic_auth_enabled = req.basic_auth_enabled;
    existing.basic_auth_user = req.basic_auth_user.trim().to_string();
    existing.basic_auth_pass = resolved_pass;
    existing.dns_sync_enabled = req.dns_sync_enabled;
    existing.cert_id = req.cert_id;
    existing.waf_config = waf_config;
    existing.remark = req.remark.trim().to_string();

    state.db.update_edge_site(&existing).await?;
    notify_all_edge_nodes(&state, &[]).await;
    if existing.enabled && existing.dns_sync_enabled {
        spawn_dns_sync_for_site(state.clone(), existing.id);
    }
    let updated = state
        .db
        .get_edge_site(id)
        .await?
        .ok_or_else(|| AppError::not_found("站点不存在"))?;
    let certs = state.db.list_edge_certs().await?;
    Ok(Json(build_edge_site_view(&updated, &certs)))
}

async fn toggle_edge_site(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Path(id): Path<i64>,
) -> Result<Json<EdgeSiteView>, AppError> {
    let Some(site) = state.db.toggle_edge_site(id).await? else {
        return Err(AppError::not_found("站点不存在"));
    };
    notify_all_edge_nodes(&state, &[]).await;
    if site.enabled && site.dns_sync_enabled {
        spawn_dns_sync_for_site(state.clone(), site.id);
    }
    let certs = state.db.list_edge_certs().await?;
    Ok(Json(build_edge_site_view(&site, &certs)))
}

async fn delete_edge_site(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Path(id): Path<i64>,
) -> Result<Json<serde_json::Value>, AppError> {
    if !state.db.delete_edge_site(id).await? {
        return Err(AppError::not_found("站点不存在"));
    }
    notify_all_edge_nodes(&state, &[]).await;
    Ok(Json(json!({ "ok": true })))
}

async fn sync_edge_site_dns(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Path(id): Path<i64>,
) -> Result<Json<EdgeSiteView>, AppError> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .build()
        .unwrap_or_default();
    if let Err(e) = sync_site_dns(&state.db, id, &client).await {
        return Err(AppError::bad_request(e));
    }
    let updated = state
        .db
        .get_edge_site(id)
        .await?
        .ok_or_else(|| AppError::not_found("站点不存在"))?;
    let certs = state.db.list_edge_certs().await?;
    Ok(Json(build_edge_site_view(&updated, &certs)))
}

async fn list_edge_certs(
    _auth: AdminAuth,
    State(state): State<AppState>,
) -> Result<Json<Vec<EdgeTlsCertView>>, AppError> {
    let certs = state.db.list_edge_certs().await?;
    Ok(Json(certs.iter().map(build_edge_cert_view).collect()))
}

async fn issue_edge_cert(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Json(req): Json<IssueEdgeCertRequest>,
) -> Result<Json<EdgeTlsCertView>, AppError> {
    let cert = issue_or_renew_cert(
        &state.db,
        &req.domain,
        req.dns_provider.as_deref(),
        req.include_apex,
    )
    .await
    .map_err(AppError::bad_request)?;
    notify_all_edge_nodes(&state, &[]).await;
    Ok(Json(build_edge_cert_view(&cert)))
}

async fn upload_manual_edge_cert(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Json(req): Json<UploadEdgeCertRequest>,
) -> Result<Json<EdgeTlsCertView>, AppError> {
    let domain = normalize_edge_domain(&req.domain)
        .ok_or_else(|| AppError::bad_request(format!("无效域名: '{}'", req.domain.trim())))?;
    let not_after = parse_cert_not_after_and_validate(&req.cert_pem, &req.key_pem)
        .await
        .map_err(AppError::bad_request)?;
    let cert = state
        .db
        .upsert_edge_cert(
            &domain,
            "manual",
            req.cert_pem.trim(),
            req.key_pem.trim(),
            not_after.as_deref(),
            "active",
            "",
        )
        .await?;
    notify_all_edge_nodes(&state, &[]).await;
    Ok(Json(build_edge_cert_view(&cert)))
}

async fn renew_edge_cert(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Path(id): Path<i64>,
) -> Result<Json<EdgeTlsCertView>, AppError> {
    let Some(existing) = state.db.get_edge_cert(id).await? else {
        return Err(AppError::not_found("证书不存在"));
    };
    if existing.dns_provider == "manual" {
        return Err(AppError::bad_request(
            "手动上传的证书不支持自动续期，请重新上传新证书",
        ));
    }
    let cert = issue_or_renew_cert(&state.db, &existing.domain, Some(&existing.dns_provider), false)
        .await
        .map_err(AppError::bad_request)?;
    notify_all_edge_nodes(&state, &[]).await;
    Ok(Json(build_edge_cert_view(&cert)))
}

async fn delete_edge_cert(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Path(id): Path<i64>,
) -> Result<Json<serde_json::Value>, AppError> {
    if !state.db.delete_edge_cert(id).await? {
        return Err(AppError::not_found("证书不存在"));
    }
    notify_all_edge_nodes(&state, &[]).await;
    Ok(Json(json!({ "ok": true })))
}

#[derive(Debug, Deserialize)]
struct EdgeWafEventsQuery {
    site_id: Option<i64>,
    limit: Option<i64>,
}

async fn list_edge_waf_events(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Query(q): Query<EdgeWafEventsQuery>,
) -> Result<Json<Vec<EdgeWafEvent>>, AppError> {
    let events = state
        .db
        .list_edge_waf_events(q.site_id, q.limit.unwrap_or(100))
        .await?;
    Ok(Json(events))
}

async fn clear_edge_waf_events(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Query(q): Query<EdgeWafEventsQuery>,
) -> Result<Json<serde_json::Value>, AppError> {
    state.db.clear_edge_waf_events(q.site_id).await?;
    Ok(Json(json!({ "ok": true })))
}

async fn update_edge_node(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Path(id): Path<i64>,
    Json(req): Json<UpdateNodeEdgeRequest>,
) -> Result<Json<EdgeNodeUpdateResponse>, AppError> {
    let Some(node) = state.db.get_node(id).await? else {
        return Err(AppError::not_found("节点不存在"));
    };
    let http_port = if req.edge_http_port == 0 {
        80
    } else {
        req.edge_http_port
    };
    let https_port = if req.edge_https_port == 0 {
        443
    } else {
        req.edge_https_port
    };
    let region = if req.edge_enabled {
        let r = req
            .edge_region
            .or_else(|| EdgeRegion::infer_from_country(&node.country));
        if r.is_none() {
            return Err(AppError::bad_request(
                "启用边缘节点时必须选择所属区域（日本 / 香港 / 新加坡 / 美国 / 欧洲）",
            ));
        }
        if http_port == https_port {
            return Err(AppError::bad_request("边缘 HTTP 与 HTTPS 端口不能相同"));
        }
        r
    } else {
        req.edge_region
    };

    let mut warnings = Vec::new();
    if req.edge_enabled {
        let rules = state.db.list_rules().await?;
        let views_before = state.db.list_node_views().await?;
        let lp = views_before
            .iter()
            .find(|v| v.node.id == id)
            .map(|v| v.runtime.landing_protocols.clone())
            .unwrap_or_default();
        warnings = check_edge_port_conflicts(&node, http_port, https_port, &rules, &lp);
    }

    state
        .db
        .update_node_edge_config(id, req.edge_enabled, region, http_port, https_port)
        .await?;
    state.bump_revision();
    state.hub.notify_nodes(&[id]).await;
    spawn_dns_sync_for_all_sites(state.clone());

    let views = state.db.list_node_views().await?;
    let mut view = views
        .into_iter()
        .find(|v| v.node.id == id)
        .ok_or_else(|| AppError::not_found("节点不存在"))?;
    attach_node_live_state(&state, std::slice::from_mut(&mut view)).await;

    Ok(Json(EdgeNodeUpdateResponse {
        node: view,
        warnings,
    }))
}

fn client_ip_key(headers: &HeaderMap) -> String {
    if let Some(v) = headers.get("x-real-ip").and_then(|h| h.to_str().ok()) {
        let t = v.trim();
        if !t.is_empty() {
            return t.to_string();
        }
    }
    if let Some(v) = headers.get("x-forwarded-for").and_then(|h| h.to_str().ok()) {
        if let Some(first) = v.split(',').next().map(str::trim) {
            if !first.is_empty() {
                return first.to_string();
            }
        }
    }
    "unknown".to_string()
}

async fn login(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<LoginRequest>,
) -> Result<Json<LoginResponse>, AppError> {
    let client_key = client_ip_key(&headers);
    if let Some(wait_secs) = state.login_throttle.check_locked(&client_key).await {
        return Err(AppError::too_many_requests(format!(
            "连续登录失败次数过多，请 {wait_secs} 秒后再试"
        )));
    }

    let Some((hash, _)) = state.db.get_admin_settings().await? else {
        return Err(AppError::internal("admin settings not initialized"));
    };
    if !auth::verify_password(&req.password, &hash) {
        if let Some(lock_secs) = state.login_throttle.record_failure(&client_key).await {
            return Err(AppError::too_many_requests(format!(
                "连续登录失败次数过多，已锁定 {lock_secs} 秒"
            )));
        }
        return Err(AppError::unauthorized("密码错误"));
    }

    state.login_throttle.clear(&client_key).await;
    let token =
        auth::issue_jwt(&state.jwt_secret).map_err(|e| AppError::internal(e.to_string()))?;
    Ok(Json(LoginResponse { token }))
}

async fn change_password(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Json(req): Json<ChangePasswordRequest>,
) -> Result<Json<serde_json::Value>, AppError> {
    if req.new_password.trim().len() < 6 {
        return Err(AppError::bad_request("新密码至少需要 6 位字符"));
    }
    let Some((hash, _)) = state.db.get_admin_settings().await? else {
        return Err(AppError::internal("admin settings not initialized"));
    };
    if !auth::verify_password(&req.current_password, &hash) {
        return Err(AppError::bad_request("当前密码不正确"));
    }
    let new_hash =
        auth::hash_password(&req.new_password).map_err(|e| AppError::internal(e.to_string()))?;
    state.db.update_admin_password(&new_hash).await?;
    Ok(Json(json!({ "ok": true })))
}

pub(crate) async fn attach_node_live_state(state: &AppState, nodes: &mut [NodeView]) {
    let health_map = state.telemetry.snapshot_node_security_health().await;
    let connected_ids = state.hub.connected_node_ids().await;
    let landing_jobs = state.landing_jobs.read().await;
    for node in nodes {
        node.runtime.ws_connected = connected_ids.contains(&node.node.id);
        node.runtime.landing_deploy_job = landing_jobs.get(&node.node.id).cloned();
        if node.runtime.online {
            if let Some(health) = health_map.get(&node.node.id) {
                node.runtime.security_health = Some(health.clone());
            }
        }
    }
}

pub(crate) async fn build_overview_response(state: &AppState) -> Result<OverviewResponse, AppError> {
    let mut nodes = state.db.list_node_views().await?;
    attach_node_live_state(state, &mut nodes).await;
    let rules = state.db.list_rules().await?;

    let total_nodes = nodes.len();
    let online_nodes = nodes.iter().filter(|n| n.runtime.online).count();
    let entry_nodes = nodes
        .iter()
        .filter(|n| {
            matches!(
                n.node.role,
                conduit_deck_shared::models::NodeRole::Entry
                    | conduit_deck_shared::models::NodeRole::Relay
                    | conduit_deck_shared::models::NodeRole::OverseasDirect
            )
        })
        .count();
    let exit_nodes = nodes
        .iter()
        .filter(|n| n.node.role.is_exit_category())
        .count();
    let active_connections: u32 = nodes
        .iter()
        .filter(|n| n.runtime.online)
        .map(|n| n.runtime.active_connections)
        .sum();

    let total_rules = rules.len();
    let active_rules = rules.iter().filter(|r| r.enabled).count();
    let ix_chain_rules = rules
        .iter()
        .filter(|r| r.mode == RuleMode::IxChain)
        .count();
    let total_upload_bytes: i64 = rules.iter().map(|r| r.upload_bytes).sum();
    let total_download_bytes: i64 = rules.iter().map(|r| r.download_bytes).sum();
    let rule_latencies = state.telemetry.snapshot_latencies().await;
    let hop_latencies = state.telemetry.snapshot_hop_latencies().await;

    Ok(OverviewResponse {
        total_nodes,
        online_nodes,
        entry_nodes,
        exit_nodes,
        total_rules,
        active_rules,
        ix_chain_rules,
        active_connections,
        total_upload_bytes,
        total_download_bytes,
        nodes,
        rules,
        rule_latencies,
        hop_latencies,
        current_revision: state.current_revision(),
        target_node_version: Some(upstream_agent_version()),
    })
}

async fn overview(
    _auth: AdminAuth,
    State(state): State<AppState>,
) -> Result<Json<OverviewResponse>, AppError> {
    Ok(Json(build_overview_response(&state).await?))
}

async fn live_traffic(
    _auth: AdminAuth,
    State(state): State<AppState>,
) -> Json<LiveTrafficResponse> {
    Json(state.telemetry.snapshot().await)
}

async fn live_mesh_snapshot(
    _auth: AdminAuth,
    State(state): State<AppState>,
) -> Result<Json<LiveMeshSnapshotResponse>, AppError> {
    let mut nodes = state.db.list_node_views().await?;
    attach_node_live_state(&state, &mut nodes).await;
    Ok(Json(state.telemetry.build_mesh_snapshot(&nodes).await))
}

#[derive(Debug, Deserialize)]
struct LatencyHistoryQuery {
    window_secs: Option<u64>,
    rule_id: Option<i64>,
    node_id: Option<i64>,
}

async fn latency_history(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Query(query): Query<LatencyHistoryQuery>,
) -> Json<LatencyHistoryResponse> {
    let window_secs = query.window_secs.unwrap_or(1800);
    Json(
        state
            .telemetry
            .snapshot_latency_history(window_secs, query.rule_id, query.node_id)
            .await,
    )
}

fn validate_site_settings(req: UpdateSiteSettingsRequest) -> Result<SiteSettingsView, AppError> {
    let raw_title = req.site_title.trim();
    if raw_title.chars().count() > 60 {
        return Err(AppError::bad_request("页面标题不能超过 60 个字符"));
    }
    let site_title = if raw_title.is_empty() {
        "ConduitDeck".to_string()
    } else {
        raw_title.to_string()
    };

    let logo = req.logo_data_url.trim();
    if logo.len() > 512 * 1024 {
        return Err(AppError::bad_request("Logo 数据大小不能超过 512 KB"));
    }
    if !logo.is_empty() {
        let allowed_raster = logo.starts_with("data:image/png;base64,")
            || logo.starts_with("data:image/jpeg;base64,")
            || logo.starts_with("data:image/webp;base64,")
            || logo.starts_with("data:image/gif;base64,")
            || logo.starts_with("data:image/x-icon;base64,")
            || logo.starts_with("data:image/vnd.microsoft.icon;base64,");
        let allowed_url = (logo.starts_with("https://")
            || logo.starts_with("http://")
            || logo.starts_with('/'))
            && !logo.chars().any(char::is_whitespace);
        if !(allowed_raster || allowed_url) {
            return Err(AppError::bad_request(
                "Logo 仅支持 PNG / JPG / WebP / GIF / ICO 上传或 http(s):// 图片链接",
            ));
        }
    }

    Ok(SiteSettingsView {
        site_title,
        logo_data_url: logo.to_string(),
    })
}

async fn get_site_settings(
    State(state): State<AppState>,
) -> Result<Json<SiteSettingsView>, AppError> {
    Ok(Json(state.db.get_site_settings().await?))
}

async fn update_site_settings(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Json(req): Json<UpdateSiteSettingsRequest>,
) -> Result<Json<SiteSettingsView>, AppError> {
    let valid = validate_site_settings(req)?;
    let saved = state
        .db
        .upsert_site_settings(&valid.site_title, &valid.logo_data_url)
        .await?;
    Ok(Json(saved))
}

fn generate_mcp_token() -> String {
    format!(
        "rdm_{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    )
}

async fn get_mcp_settings(
    _auth: AdminAuth,
    State(state): State<AppState>,
) -> Result<Json<McpSettingsView>, AppError> {
    Ok(Json(state.db.get_mcp_settings().await?))
}

fn mask_secret_value(val: &str) -> String {
    let chars: Vec<char> = val.chars().collect();
    if chars.is_empty() {
        return String::new();
    }
    if chars.len() <= 8 {
        return "••••••••".to_string();
    }
    let head: String = chars[..4].iter().collect();
    let tail: String = chars[chars.len() - 4..].iter().collect();
    format!("{head}••••{tail}")
}

fn build_acme_settings_view(rec: &AcmeSettingsRecord) -> AcmeSettingsView {
    let mut configured_providers = Vec::new();
    let mut masked_credentials: HashMap<String, HashMap<String, String>> = HashMap::new();
    for (prov, kv) in &rec.credentials {
        if !is_supported_acme_dns_provider(prov) {
            continue;
        }
        let mut masked_kv = HashMap::new();
        for (k, v) in kv {
            if !v.trim().is_empty() {
                masked_kv.insert(k.clone(), mask_secret_value(v.trim()));
            }
        }
        if !masked_kv.is_empty() {
            let req_keys = acme_provider_required_keys(prov);
            if !req_keys.is_empty()
                && req_keys
                    .iter()
                    .all(|rk| kv.get(*rk).is_some_and(|v| !v.trim().is_empty()))
            {
                configured_providers.push(prov.clone());
            }
            masked_credentials.insert(prov.clone(), masked_kv);
        }
    }
    configured_providers.sort();
    AcmeSettingsView {
        provider: rec.provider.clone(),
        default_sni: rec.default_sni.clone(),
        default_wildcard: rec.default_wildcard,
        configured_providers,
        masked_credentials,
    }
}

async fn get_acme_settings(
    _auth: AdminAuth,
    State(state): State<AppState>,
) -> Result<Json<AcmeSettingsView>, AppError> {
    let rec = state.db.get_acme_settings().await?;
    Ok(Json(build_acme_settings_view(&rec)))
}

async fn update_acme_settings(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Json(req): Json<UpdateAcmeSettingsRequest>,
) -> Result<Json<AcmeSettingsView>, AppError> {
    let mut rec = state.db.get_acme_settings().await?;

    if let Some(ref p) = req.provider {
        let clean = p.trim();
        if !is_supported_acme_dns_provider(clean) {
            return Err(AppError::bad_request(format!(
                "不支持的 DNS 托管商: '{clean}'"
            )));
        }
        rec.provider = clean.to_string();
    }

    if let Some(ref sni_raw) = req.default_sni {
        let clean = sni_raw.trim();
        if clean.is_empty() {
            rec.default_sni.clear();
        } else {
            validate_sni(clean).map_err(AppError::bad_request)?;
            rec.default_sni = clean.to_string();
        }
    }

    if let Some(wc) = req.default_wildcard {
        rec.default_wildcard = wc;
    }

    let active_provider = rec.provider.clone();
    if req.clear_provider_credentials {
        rec.credentials.remove(&active_provider);
    } else if let Some(ref creds) = req.credentials {
        let allowed_keys = acme_provider_env_keys(&active_provider);
        let entry = rec.credentials.entry(active_provider.clone()).or_default();
        for (k, v) in creds {
            if !allowed_keys.contains(&k.as_str()) {
                return Err(AppError::bad_request(format!(
                    "托管商 {active_provider} 不支持凭据字段 '{k}'"
                )));
            }
            let trimmed = v.trim();
            if trimmed.is_empty() {
                continue;
            }
            if trimmed.chars().any(char::is_whitespace) || trimmed.chars().any(char::is_control) {
                return Err(AppError::bad_request(format!(
                    "凭据字段 '{k}' 不能包含空白或控制字符"
                )));
            }
            entry.insert(k.clone(), trimmed.to_string());
        }
        entry.retain(|_, v| !v.trim().is_empty());
        if entry.is_empty() {
            rec.credentials.remove(&active_provider);
        }
    }

    state.db.upsert_acme_settings(&rec).await?;
    Ok(Json(build_acme_settings_view(&rec)))
}

async fn update_mcp_settings(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Json(req): Json<UpdateMcpSettingsRequest>,
) -> Result<Json<McpSettingsView>, AppError> {
    let existing = state.db.get_mcp_settings().await?;
    let token = if req.enabled && existing.api_token.trim().is_empty() {
        generate_mcp_token()
    } else {
        existing.api_token
    };
    let saved = state
        .db
        .upsert_mcp_settings(req.enabled, req.read_only, &token)
        .await?;
    Ok(Json(saved))
}

async fn rotate_mcp_token(
    _auth: AdminAuth,
    State(state): State<AppState>,
) -> Result<Json<McpSettingsView>, AppError> {
    let existing = state.db.get_mcp_settings().await?;
    let next_token = generate_mcp_token();
    let saved = state
        .db
        .upsert_mcp_settings(existing.enabled, existing.read_only, &next_token)
        .await?;
    Ok(Json(saved))
}

async fn build_telegram_view(db: &Db) -> Result<TelegramSettingsView, AppError> {
    let rec = db.get_telegram_settings().await?;
    let logs = db.list_telegram_logs(20).await?;
    let masked = mask_bot_token(&rec.bot_token);
    Ok(TelegramSettingsView {
        enabled: rec.enabled,
        has_bot_token: !rec.bot_token.trim().is_empty(),
        bot_token_masked: masked,
        chat_id: rec.chat_id,
        timezone_offset_hours: rec.timezone_offset_hours,
        schedule_enabled: rec.schedule_enabled,
        active_start_hour: rec.active_start_hour,
        active_end_hour: rec.active_end_hour,
        notify_offline: rec.notify_offline,
        notify_recovery: rec.notify_recovery,
        offline_threshold_secs: rec.offline_threshold_secs,
        alert_cooldown_mins: rec.alert_cooldown_mins,
        notify_listener_error: rec.notify_listener_error,
        notify_daily_report: rec.notify_daily_report,
        report_frequency: rec.report_frequency,
        report_hour: rec.report_hour,
        report_interval_hours: rec.report_interval_hours,
        report_times: rec.report_times,
        notify_traffic_spike: rec.notify_traffic_spike,
        traffic_spike_gb: rec.traffic_spike_gb,
        logs,
    })
}

async fn get_telegram_settings(
    _auth: AdminAuth,
    State(state): State<AppState>,
) -> Result<Json<TelegramSettingsView>, AppError> {
    Ok(Json(build_telegram_view(&state.db).await?))
}

async fn update_telegram_settings(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Json(req): Json<UpdateTelegramSettingsRequest>,
) -> Result<Json<TelegramSettingsView>, AppError> {
    let existing = state.db.get_telegram_settings().await?;
    let next_token = if req.clear_bot_token {
        String::new()
    } else if let Some(ref t) = req.bot_token {
        let trimmed = t.trim();
        if trimmed.is_empty() {
            existing.bot_token
        } else {
            if trimmed.chars().any(char::is_whitespace) || !trimmed.contains(':') {
                return Err(AppError::bad_request("Bot Token 格式不正确（应包含 : 且无空格）"));
            }
            trimmed.to_string()
        }
    } else {
        existing.bot_token
    };

    let chat_id = req.chat_id.trim().to_string();
    if chat_id.chars().any(char::is_whitespace) {
        return Err(AppError::bad_request("Telegram ID 不能包含空格"));
    }

    if req.enabled {
        if next_token.is_empty() {
            return Err(AppError::bad_request("启用 Telegram 通知必须先填写 Bot Token"));
        }
        if chat_id.is_empty() {
            return Err(AppError::bad_request("启用 Telegram 通知必须填写个人 Telegram ID"));
        }
    }

    if !(-12..=14).contains(&req.timezone_offset_hours) {
        return Err(AppError::bad_request("时区偏移必须在 UTC-12 到 UTC+14 之间"));
    }
    if req.active_start_hour > 23 || req.active_end_hour > 23 {
        return Err(AppError::bad_request("通知时间段小时必须在 0–23 之间"));
    }
    if req.offline_threshold_secs < 15 || req.offline_threshold_secs > 86400 {
        return Err(AppError::bad_request("离线判定阈值必须在 15–86400 秒之间"));
    }

    let (report_frequency, report_hour, report_interval_hours, report_times) =
        if let Some(ref raw_times) = req.report_times {
            let times = normalize_report_times(raw_times).map_err(AppError::bad_request)?;
            let first_hour = parse_report_time(&times[0]).map(|(h, _)| h).unwrap_or(21);
            (
                "daily".to_string(),
                first_hour,
                req.report_interval_hours.clamp(6, 24),
                times,
            )
        } else {
            if !matches!(
                req.report_frequency.as_str(),
                "daily" | "weekly" | "interval_hours"
            ) {
                return Err(AppError::bad_request(
                    "报告频率必须为 daily、weekly 或 interval_hours",
                ));
            }
            if req.report_hour > 23 {
                return Err(AppError::bad_request("定时报告小时必须在 0–23 之间"));
            }
            if req.report_frequency == "interval_hours"
                && (req.report_interval_hours < 6 || req.report_interval_hours > 24)
            {
                return Err(AppError::bad_request(
                    "间隔小时数必须在 6–24 之间（每天最多 4 次）",
                ));
            }
            if req.report_interval_hours < 1 || req.report_interval_hours > 24 {
                return Err(AppError::bad_request("间隔小时数必须在 1–24 之间"));
            }
            let times = resolve_effective_report_times(
                &[],
                &req.report_frequency,
                req.report_hour,
                req.report_interval_hours,
            );
            let first_hour = parse_report_time(&times[0]).map(|(h, _)| h).unwrap_or(21);
            (
                "daily".to_string(),
                first_hour,
                req.report_interval_hours.clamp(6, 24),
                times,
            )
        };

    if req.notify_traffic_spike && req.traffic_spike_gb < 1 {
        return Err(AppError::bad_request("单日流量突增阈值至少为 1 GB"));
    }

    let next_rec = TelegramSettingsRecord {
        enabled: req.enabled,
        bot_token: next_token,
        chat_id,
        timezone_offset_hours: req.timezone_offset_hours,
        schedule_enabled: req.schedule_enabled,
        active_start_hour: req.active_start_hour,
        active_end_hour: req.active_end_hour,
        notify_offline: req.notify_offline,
        notify_recovery: req.notify_recovery,
        offline_threshold_secs: req.offline_threshold_secs,
        alert_cooldown_mins: req.alert_cooldown_mins,
        notify_listener_error: req.notify_listener_error,
        notify_daily_report: req.notify_daily_report,
        report_frequency,
        report_hour,
        report_interval_hours,
        report_times,
        sent_report_slots: existing.sent_report_slots,
        last_report_total_bytes: existing.last_report_total_bytes,
        notify_traffic_spike: req.notify_traffic_spike,
        traffic_spike_gb: req.traffic_spike_gb.max(1),
    };

    state.db.save_telegram_settings(&next_rec).await?;
    Ok(Json(build_telegram_view(&state.db).await?))
}

async fn test_telegram(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Json(req): Json<TestTelegramRequest>,
) -> Result<Json<TelegramSettingsView>, AppError> {
    state
        .notifier
        .send_test(&req.bot_token, &req.chat_id)
        .await
        .map_err(AppError::bad_request)?;
    Ok(Json(build_telegram_view(&state.db).await?))
}

async fn send_telegram_report_now(
    _auth: AdminAuth,
    State(state): State<AppState>,
) -> Result<Json<TelegramSettingsView>, AppError> {
    state
        .notifier
        .send_report_now()
        .await
        .map_err(AppError::bad_request)?;
    Ok(Json(build_telegram_view(&state.db).await?))
}

async fn list_nodes(
    _auth: AdminAuth,
    State(state): State<AppState>,
) -> Result<Json<Vec<NodeView>>, AppError> {
    let mut nodes = state.db.list_node_views().await?;
    attach_node_live_state(&state, &mut nodes).await;
    Ok(Json(nodes))
}

struct ProxyFields<'a> {
    is_po_intranet: bool,
    proxy_protocol: &'a mut String,
    proxy_host: &'a mut String,
    proxy_port: &'a mut Option<u16>,
    proxy_username: &'a mut String,
    proxy_password: &'a mut String,
}

fn validate_and_normalize_node_proxy(fields: ProxyFields<'_>) -> Result<(), AppError> {
    if !fields.is_po_intranet {
        fields.proxy_protocol.clear();
        fields.proxy_host.clear();
        *fields.proxy_port = None;
        fields.proxy_username.clear();
        fields.proxy_password.clear();
        return Ok(());
    }

    let proto = fields.proxy_protocol.trim().to_ascii_lowercase();
    if proto != "socks5" && proto != "http" {
        return Err(AppError::bad_request(
            "PO 内网机代理协议必须为 socks5 或 http",
        ));
    }
    *fields.proxy_protocol = proto;

    let host = fields.proxy_host.trim().to_string();
    if host.is_empty() || host.chars().any(char::is_whitespace) {
        return Err(AppError::bad_request(
            "PO 内网机代理服务器地址不能为空且不能包含空格",
        ));
    }
    *fields.proxy_host = host;

    match *fields.proxy_port {
        Some(p) if p >= 1 => {}
        _ => {
            return Err(AppError::bad_request(
                "PO 内网机代理端口必须在 1-65535 之间",
            ));
        }
    }

    *fields.proxy_username = fields.proxy_username.trim().to_string();
    // Preserve password verbatim except when completely empty/only spaces isn't assumed; keep raw
    Ok(())
}

struct QuotaFields<'a> {
    cycle: conduit_deck_shared::models::TrafficQuotaCycle,
    limit_bytes: &'a mut Option<i64>,
    reset_day: &'a mut u8,
    reset_month: &'a mut u8,
}

fn validate_and_normalize_node_quota(fields: QuotaFields<'_>) -> Result<(), AppError> {
    use conduit_deck_shared::models::TrafficQuotaCycle;
    match fields.cycle {
        TrafficQuotaCycle::Unlimited => {
            *fields.limit_bytes = None;
            if *fields.reset_day == 0 {
                *fields.reset_day = 1;
            } else {
                *fields.reset_day = (*fields.reset_day).clamp(1, 31);
            }
            if *fields.reset_month == 0 {
                *fields.reset_month = 1;
            } else {
                *fields.reset_month = (*fields.reset_month).clamp(1, 12);
            }
            Ok(())
        }
        TrafficQuotaCycle::Monthly => {
            if !fields.limit_bytes.is_some_and(|v| v > 0) {
                return Err(AppError::bad_request("月度流量额度必须大于 0"));
            }
            if !(1..=31).contains(fields.reset_day) {
                return Err(AppError::bad_request("账单周期重置日必须在 1-31 之间"));
            }
            if *fields.reset_month == 0 {
                *fields.reset_month = 1;
            } else {
                *fields.reset_month = (*fields.reset_month).clamp(1, 12);
            }
            Ok(())
        }
        TrafficQuotaCycle::Yearly => {
            if !fields.limit_bytes.is_some_and(|v| v > 0) {
                return Err(AppError::bad_request("年度流量额度必须大于 0"));
            }
            if !(1..=12).contains(fields.reset_month) {
                return Err(AppError::bad_request("年度账单重置月份必须在 1-12 之间"));
            }
            if !(1..=31).contains(fields.reset_day) {
                return Err(AppError::bad_request("账单周期重置日必须在 1-31 之间"));
            }
            Ok(())
        }
    }
}

fn strip_landing_spec_secrets(specs: &mut [LandingProtocolDeploySpec]) {
    for spec in specs {
        spec.anytls_acme_env = None;
    }
}

async fn resolve_landing_deploy_with_acme(
    state: &AppState,
    raw_spec: &LandingProtocolDeploySpec,
) -> Result<(LandingProtocolDeploySpec, HashMap<String, String>), AppError> {
    let mut spec = raw_spec.clone();
    let mut acme_env = HashMap::new();

    if spec.protocol != LandingProtocolKind::Anytls {
        spec.anytls_acme_env = None;
        return Ok((spec, acme_env));
    }

    let mode_raw = spec
        .anytls_cert_mode
        .as_deref()
        .map(str::trim)
        .unwrap_or("self-signed");
    if !is_acme_cert_mode(mode_raw) {
        spec.anytls_acme_env = None;
        return Ok((spec, acme_env));
    }

    let settings = state.db.get_acme_settings().await?;
    let dns_provider = spec
        .anytls_acme_dns
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&settings.provider)
        .to_string();
    if !is_supported_acme_dns_provider(&dns_provider) {
        return Err(AppError::bad_request(format!(
            "不支持的 ACME DNS 托管商: '{dns_provider}'"
        )));
    }

    let resolved_sni = spec
        .sni
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| settings.default_sni.trim().to_string());
    if resolved_sni.is_empty() || resolved_sni.eq_ignore_ascii_case("www.bing.com") {
        return Err(AppError::bad_request(
            "ACME 自动证书模式必须指定自有域名（可在「系统设置 → ACME 证书」配置默认 SNI，或在当前节点单独填写）",
        ));
    }
    validate_sni(&resolved_sni).map_err(AppError::bad_request)?;

    let resolved_wildcard = spec
        .anytls_acme_wildcard
        .unwrap_or(settings.default_wildcard);
    let allowed_keys = acme_provider_env_keys(&dns_provider);

    if let Some(saved_kv) = settings.credentials.get(&dns_provider) {
        for (k, v) in saved_kv {
            if allowed_keys.contains(&k.as_str()) && !v.trim().is_empty() {
                acme_env.insert(k.clone(), v.trim().to_string());
            }
        }
    }
    if let Some(override_kv) = spec.anytls_acme_env.take() {
        for (k, v) in override_kv {
            if !allowed_keys.contains(&k.as_str()) {
                return Err(AppError::bad_request(format!(
                    "托管商 {dns_provider} 不支持凭据字段 '{k}'"
                )));
            }
            let trimmed = v.trim();
            if !trimmed.is_empty() {
                acme_env.insert(k, trimmed.to_string());
            }
        }
    }

    spec.sni = Some(resolved_sni);
    spec.anytls_cert_mode = Some(if dns_provider == "dns_cf" {
        "acme-cf".to_string()
    } else {
        "acme-dns".to_string()
    });
    spec.anytls_acme_dns = Some(dns_provider);
    spec.anytls_acme_wildcard = Some(resolved_wildcard);
    spec.anytls_acme_env = None;

    Ok((spec, acme_env))
}

fn validate_landing_specs(specs: &[LandingProtocolDeploySpec]) -> Result<(), AppError> {
    let mut seen = HashSet::new();
    for spec in specs {
        validate_landing_deploy_spec(spec).map_err(AppError::bad_request)?;
        if !seen.insert(spec.protocol) {
            return Err(AppError::bad_request(format!(
                "落地协议 {} 存在重复配置",
                spec.protocol.as_str()
            )));
        }
    }
    Ok(())
}

async fn create_node(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Json(mut req): Json<CreateNodeRequest>,
) -> Result<(StatusCode, Json<conduit_deck_shared::protocol::NodeView>), AppError> {
    if req.name.trim().is_empty() {
        return Err(AppError::bad_request("节点名称不能为空"));
    }
    validate_and_normalize_node_proxy(ProxyFields {
        is_po_intranet: req.is_po_intranet,
        proxy_protocol: &mut req.proxy_protocol,
        proxy_host: &mut req.proxy_host,
        proxy_port: &mut req.proxy_port,
        proxy_username: &mut req.proxy_username,
        proxy_password: &mut req.proxy_password,
    })?;
    validate_and_normalize_node_quota(QuotaFields {
        cycle: req.traffic_quota_cycle,
        limit_bytes: &mut req.traffic_limit_bytes,
        reset_day: &mut req.traffic_reset_day,
        reset_month: &mut req.traffic_reset_month,
    })?;
    if req.initial_used_bytes.is_some_and(|v| v < 0) {
        return Err(AppError::bad_request("已用流量不能为负数"));
    }
    req.country = Some(normalize_node_country(req.role, req.country.as_deref()));
    req.blocked_protocols = Some(BlockedProtocol::normalize_for_role(
        req.role,
        req.blocked_protocols.as_deref(),
    ));
    if req.role.supports_landing_protocols() {
        validate_landing_specs(&req.landing_desired_protocols)?;
        strip_landing_spec_secrets(&mut req.landing_desired_protocols);
    } else {
        req.landing_desired_protocols.clear();
    }
    let resolved_tcp_tuning = match req.tcp_tuning.as_ref() {
        Some(cfg) => validate_tcp_tuning(cfg).map_err(AppError::bad_request)?,
        None => TcpTuningConfig::default_for_role(req.role),
    };
    req.tcp_tuning = Some(resolved_tcp_tuning);
    req.edge_http_port = if req.edge_http_port == 0 {
        80
    } else {
        req.edge_http_port
    };
    req.edge_https_port = if req.edge_https_port == 0 {
        443
    } else {
        req.edge_https_port
    };
    if req.edge_enabled {
        if req.edge_region.is_none() {
            req.edge_region = req
                .country
                .as_deref()
                .and_then(EdgeRegion::infer_from_country);
        }
        if req.edge_region.is_none() {
            return Err(AppError::bad_request(
                "启用边缘节点时必须选择所属区域（日本 / 香港 / 新加坡 / 美国 / 欧洲）",
            ));
        }
        if req.edge_http_port == req.edge_https_port {
            return Err(AppError::bad_request("边缘 HTTP 与 HTTPS 端口不能相同"));
        }
    }
    let validated_paired_ids = if let Some(ref target_ids) = req.paired_ix_node_ids {
        if matches!(req.role, NodeRole::Entry | NodeRole::Exit) {
            let all_nodes = state.db.list_nodes().await?;
            Some(validate_node_paired_ix_ids(&all_nodes, None, req.role, target_ids)?)
        } else {
            None
        }
    } else {
        None
    };
    let token = uuid::Uuid::new_v4().to_string();
    let node = state.db.create_node(&req, &token).await?;
    if let Some(ref paired_ids) = validated_paired_ids {
        state
            .db
            .set_node_ix_pairs(node.id, node.role, paired_ids)
            .await?;
    }
    if let Some(init) = req.initial_used_bytes.filter(|&v| v > 0) {
        state.db.set_node_cycle_used_bytes(&node, init).await?;
    }
    let views = state.db.list_node_views().await?;
    let mut view = views
        .into_iter()
        .find(|v| v.node.id == node.id)
        .ok_or_else(|| AppError::internal("created node disappeared"))?;
    attach_node_live_state(&state, std::slice::from_mut(&mut view)).await;
    Ok((StatusCode::CREATED, Json(view)))
}

async fn update_node(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Path(id): Path<i64>,
    Json(req): Json<UpdateNodeRequest>,
) -> Result<Json<conduit_deck_shared::protocol::NodeView>, AppError> {
    let Some(mut node) = state.db.get_node(id).await? else {
        return Err(AppError::not_found("节点不存在"));
    };
    let prev_role = node.role;
    let prev_landing_host = egress_hop_host(&node).to_string();

    if let Some(ref name) = req.name {
        if name.trim().is_empty() {
            return Err(AppError::bad_request("节点名称不能为空"));
        }
        node.name = name.trim().to_string();
    }
    if let Some(role) = req.role {
        node.role = role;
    }
    if let Some(ip_stack) = req.ip_stack {
        node.ip_stack = ip_stack;
    }
    if let Some(ref v) = req.public_ip {
        node.public_ip = v.trim().to_string();
    }
    if let Some(ref v) = req.private_ip {
        node.private_ip = v.trim().to_string();
    }
    if let Some(ref v) = req.region {
        node.region = v.trim().to_string();
    }
    if let Some(ref c) = req.country {
        node.country = normalize_country_code(c);
    } else if prev_role != NodeRole::Entry
        && node.role == NodeRole::Entry
        && node.country.trim().is_empty()
    {
        node.country = "CN".to_string();
    }
    if let Some(ref v) = req.line_tag {
        node.line_tag = v.trim().to_string();
    }
    if let Some(ref v) = req.port_range {
        node.port_range = v.trim().to_string();
    }
    if let Some(ref v) = req.remark {
        node.remark = v.trim().to_string();
    }
    if let Some(is_po) = req.is_po_intranet {
        node.is_po_intranet = is_po;
    }
    if let Some(ref v) = req.proxy_protocol {
        node.proxy_protocol = v.trim().to_string();
    }
    if let Some(ref v) = req.proxy_host {
        node.proxy_host = v.trim().to_string();
    }
    if let Some(port_opt) = req.proxy_port {
        node.proxy_port = port_opt;
    }
    if let Some(ref v) = req.proxy_username {
        node.proxy_username = v.trim().to_string();
    }
    if let Some(ref v) = req.proxy_password {
        node.proxy_password = v.clone();
    }
    if let Some(dt) = req.disable_terminal {
        node.disable_terminal = dt;
    }
    if let Some(cycle) = req.traffic_quota_cycle {
        node.traffic_quota_cycle = cycle;
    }
    if let Some(limit_opt) = req.traffic_limit_bytes {
        node.traffic_limit_bytes = limit_opt;
    }
    if let Some(mode) = req.traffic_count_mode {
        node.traffic_count_mode = mode;
    }
    if let Some(day) = req.traffic_reset_day {
        node.traffic_reset_day = day;
    }
    if let Some(month) = req.traffic_reset_month {
        node.traffic_reset_month = month;
    }
    if req.set_used_bytes.is_some_and(|v| v < 0) {
        return Err(AppError::bad_request("已用流量不能为负数"));
    }
    if let Some(ref blocked) = req.blocked_protocols {
        node.blocked_protocols = BlockedProtocol::normalize_for_role(node.role, Some(blocked));
    } else if !node.role.supports_blocked_protocols() {
        node.blocked_protocols.clear();
    } else if !prev_role.supports_blocked_protocols() && node.role.supports_blocked_protocols() {
        node.blocked_protocols = BlockedProtocol::default_blocked();
    } else {
        node.blocked_protocols =
            BlockedProtocol::normalize_for_role(node.role, Some(&node.blocked_protocols));
    }
    if !node.role.supports_landing_protocols() {
        node.landing_desired_protocols.clear();
    } else if let Some(ref specs) = req.landing_desired_protocols {
        validate_landing_specs(specs)?;
        let mut clean = specs.clone();
        strip_landing_spec_secrets(&mut clean);
        node.landing_desired_protocols = clean;
    }
    let tcp_tuning_submitted = req.tcp_tuning.is_some();
    if let Some(ref cfg) = req.tcp_tuning {
        let validated = validate_tcp_tuning(cfg).map_err(AppError::bad_request)?;
        node.tcp_tuning = Some(validated);
    }
    let prev_edge = (
        node.edge_enabled,
        node.edge_region,
        node.edge_http_port,
        node.edge_https_port,
        node.public_ip.clone(),
    );
    if let Some(en) = req.edge_enabled {
        node.edge_enabled = en;
    }
    if let Some(region_opt) = req.edge_region {
        node.edge_region = region_opt;
    }
    if let Some(hp) = req.edge_http_port {
        node.edge_http_port = if hp == 0 { 80 } else { hp };
    }
    if let Some(sp) = req.edge_https_port {
        node.edge_https_port = if sp == 0 { 443 } else { sp };
    }
    if node.edge_enabled {
        if node.edge_region.is_none() {
            node.edge_region = EdgeRegion::infer_from_country(&node.country);
        }
        if node.edge_region.is_none() {
            return Err(AppError::bad_request(
                "启用边缘节点时必须选择所属区域（日本 / 香港 / 新加坡 / 美国 / 欧洲）",
            ));
        }
        if node.edge_http_port == node.edge_https_port {
            return Err(AppError::bad_request("边缘 HTTP 与 HTTPS 端口不能相同"));
        }
    }
    let edge_changed = prev_edge
        != (
            node.edge_enabled,
            node.edge_region,
            node.edge_http_port,
            node.edge_https_port,
            node.public_ip.clone(),
        );

    validate_and_normalize_node_proxy(ProxyFields {
        is_po_intranet: node.is_po_intranet,
        proxy_protocol: &mut node.proxy_protocol,
        proxy_host: &mut node.proxy_host,
        proxy_port: &mut node.proxy_port,
        proxy_username: &mut node.proxy_username,
        proxy_password: &mut node.proxy_password,
    })?;
    validate_and_normalize_node_quota(QuotaFields {
        cycle: node.traffic_quota_cycle,
        limit_bytes: &mut node.traffic_limit_bytes,
        reset_day: &mut node.traffic_reset_day,
        reset_month: &mut node.traffic_reset_month,
    })?;

    let validated_paired_ids = if let Some(ref target_ids) = req.paired_ix_node_ids {
        if matches!(node.role, NodeRole::Entry | NodeRole::Exit) {
            let all_nodes = state.db.list_nodes().await?;
            Some(validate_node_paired_ix_ids(
                &all_nodes,
                Some(node.id),
                node.role,
                target_ids,
            )?)
        } else {
            Some(Vec::new())
        }
    } else {
        None
    };

    state.db.update_node_record(&node).await?;
    if let Some(ref paired_ids) = validated_paired_ids {
        state
            .db
            .clear_invalid_ix_pairs_for_node(node.id, node.role)
            .await?;
        state
            .db
            .set_node_ix_pairs(node.id, node.role, paired_ids)
            .await?;
    } else if prev_role != node.role {
        state
            .db
            .clear_invalid_ix_pairs_for_node(node.id, node.role)
            .await?;
    }
    if let Some(desired_used) = req.set_used_bytes {
        state
            .db
            .set_node_cycle_used_bytes(&node, desired_used)
            .await?;
    }
    let updated_id = node.id;

    // Changing a node's private_ip or public_ip affects all rules referencing it.
    let rules = state.db.list_rules().await?;
    let mut notify: HashSet<i64> = HashSet::new();
    notify.insert(updated_id);
    for r in &rules {
        let nids = r.all_node_ids();
        if nids.contains(&updated_id) {
            notify.extend(nids);
        }
    }
    state.bump_revision();
    let ids: Vec<i64> = notify.into_iter().collect();
    state.hub.notify_nodes(&ids).await;

    if egress_hop_host(&node) != prev_landing_host {
        sync_landing_targets_for_node(&state, &node, None).await?;
    }
    if edge_changed {
        spawn_dns_sync_for_all_sites(state.clone());
    }

    let views = state.db.list_node_views().await?;
    let mut view = views
        .into_iter()
        .find(|v| v.node.id == id)
        .ok_or_else(|| AppError::not_found("节点不存在"))?;
    attach_node_live_state(&state, std::slice::from_mut(&mut view)).await;
    if view.node.role.supports_landing_protocols()
        && !view.node.landing_desired_protocols.is_empty()
        && view.runtime.ws_connected
        && !view.runtime.terminal_disabled
        && !view.node.disable_terminal
        && view
            .runtime
            .node_version
            .as_deref()
            .is_some_and(node_supports_landing)
    {
        maybe_spawn_auto_deploy_landing(state.clone(), view.node.clone());
    }
    if tcp_tuning_submitted {
        if let Some(ref tuning) = view.node.tcp_tuning {
            let needs_apply = match view.runtime.tcp_state.as_ref() {
                Some(live) => !live.matches_config(tuning) || tuning.is_keep(),
                None => true,
            };
            if needs_apply
                && view.runtime.ws_connected
                && !view.runtime.terminal_disabled
                && !view.node.disable_terminal
                && view
                    .runtime
                    .node_version
                    .as_deref()
                    .is_some_and(node_supports_tcp_tuning)
            {
                if let Ok(res) = state
                    .hub
                    .request_tcp_tuning(view.node.id, tuning.clone(), Duration::from_secs(15))
                    .await
                {
                    if let Some(ref live_tcp) = res.tcp_state {
                        let _ = state.db.update_node_tcp_state(view.node.id, live_tcp).await;
                        view.runtime.tcp_state = Some(live_tcp.clone());
                    }
                }
            }
        }
    }
    Ok(Json(view))
}

async fn apply_node_tcp_tuning(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Path(id): Path<i64>,
    Json(req): Json<TcpTuningConfig>,
) -> Result<Json<TcpTuningResult>, AppError> {
    let Some(node) = state.db.get_node(id).await? else {
        return Err(AppError::not_found("节点不存在"));
    };
    let validated = validate_tcp_tuning(&req).map_err(AppError::bad_request)?;
    state.db.update_node_tcp_tuning(id, &validated).await?;

    if node.disable_terminal || state.db.is_node_runtime_terminal_disabled(id).await? {
        return Err(AppError::forbidden(
            "该节点已启用 DISABLE_TERMINAL 安全隔离，配置已保存但禁止远程执行调优",
        ));
    }
    if !state.hub.is_node_connected(id).await {
        return Err(AppError::conflict(
            "节点当前未在线或控制通道未连接，期望配置已保存，待节点上线后会自动应用",
        ));
    }
    let version = state.db.get_node_version(id).await?.unwrap_or_default();
    if !node_supports_tcp_tuning(&version) {
        return Err(AppError::conflict(format!(
            "节点当前版本 ({}) 低于 v1.7.0，请先点击「一键远程升级」后再下发 BBR 调优",
            if version.is_empty() { "未知" } else { &version }
        )));
    }

    let result = state
        .hub
        .request_tcp_tuning(id, validated, Duration::from_secs(20))
        .await
        .map_err(AppError::conflict)?;

    if let Some(ref tcp_state) = result.tcp_state {
        let _ = state.db.update_node_tcp_state(id, tcp_state).await;
    }

    Ok(Json(result))
}

async fn delete_node(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Path(id): Path<i64>,
) -> Result<Json<serde_json::Value>, AppError> {
    let refs = state.db.count_rules_referencing_node(id).await?;
    if refs > 0 {
        return Err(AppError::conflict(format!(
            "该节点正被 {refs} 条转发规则引用，请先删除或修改相关规则"
        )));
    }
    let was_edge = state
        .db
        .get_node(id)
        .await?
        .is_some_and(|n| n.edge_enabled);
    if !state.db.delete_node(id).await? {
        return Err(AppError::not_found("节点不存在"));
    }
    if was_edge {
        spawn_dns_sync_for_all_sites(state.clone());
    }
    Ok(Json(json!({ "ok": true })))
}

fn validate_node_paired_ix_ids(
    nodes: &[Node],
    self_id: Option<i64>,
    self_role: NodeRole,
    target_ids: &[i64],
) -> Result<Vec<i64>, AppError> {
    let expected_role = match self_role {
        NodeRole::Entry => NodeRole::Exit,
        NodeRole::Exit => NodeRole::Entry,
        _ => return Ok(Vec::new()),
    };
    let node_map: HashMap<i64, &Node> = nodes.iter().map(|n| (n.id, n)).collect();
    let mut out = Vec::with_capacity(target_ids.len());
    for &tid in target_ids {
        if self_id == Some(tid) {
            return Err(AppError::bad_request("节点不能与自身配对"));
        }
        let Some(target) = node_map.get(&tid) else {
            return Err(AppError::bad_request(format!("配对的目标节点 #{tid} 不存在")));
        };
        if target.role != expected_role {
            let expected_label = if expected_role == NodeRole::Exit {
                "IX 出口"
            } else {
                "前置入口"
            };
            return Err(AppError::bad_request(format!(
                "节点「{}」(#{tid}) 不是{expected_label}节点，无法配对",
                target.name
            )));
        }
        out.push(tid);
    }
    out.sort_unstable();
    out.dedup();
    Ok(out)
}

pub(crate) async fn replace_ix_pairs_internal(
    state: &AppState,
    pairs: &[IxNodePair],
) -> Result<Vec<IxNodePair>, AppError> {
    let nodes = state.db.list_nodes().await?;
    let node_map: HashMap<i64, &Node> = nodes.iter().map(|n| (n.id, n)).collect();
    for pair in pairs {
        if pair.entry_node_id == pair.exit_node_id {
            return Err(AppError::bad_request("前置入口与 IX 出口不能为同一节点"));
        }
        let Some(entry) = node_map.get(&pair.entry_node_id) else {
            return Err(AppError::bad_request(format!(
                "前置入口节点 #{} 不存在",
                pair.entry_node_id
            )));
        };
        if entry.role != NodeRole::Entry {
            return Err(AppError::bad_request(format!(
                "节点「{}」(#{}) 不是前置入口节点",
                entry.name, entry.id
            )));
        }
        let Some(exit) = node_map.get(&pair.exit_node_id) else {
            return Err(AppError::bad_request(format!(
                "IX 出口节点 #{} 不存在",
                pair.exit_node_id
            )));
        };
        if exit.role != NodeRole::Exit {
            return Err(AppError::bad_request(format!(
                "节点「{}」(#{}) 不是 IX 出口节点",
                exit.name, exit.id
            )));
        }
    }
    let saved = state.db.replace_all_ix_pairs(pairs).await?;
    Ok(saved)
}

async fn list_ix_pairs(
    _auth: AdminAuth,
    State(state): State<AppState>,
) -> Result<Json<IxPairsResponse>, AppError> {
    let pairs = state.db.list_ix_pairs().await?;
    Ok(Json(IxPairsResponse { pairs }))
}

async fn update_ix_pairs(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Json(req): Json<UpdateIxPairsRequest>,
) -> Result<Json<IxPairsResponse>, AppError> {
    let pairs = replace_ix_pairs_internal(&state, &req.pairs).await?;
    Ok(Json(IxPairsResponse { pairs }))
}

async fn rotate_node_token(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Path(id): Path<i64>,
) -> Result<Json<conduit_deck_shared::protocol::NodeView>, AppError> {
    let new_token = uuid::Uuid::new_v4().to_string();
    if !state.db.rotate_node_token(id, &new_token).await? {
        return Err(AppError::not_found("节点不存在"));
    }
    let views = state.db.list_node_views().await?;
    let mut view = views
        .into_iter()
        .find(|v| v.node.id == id)
        .ok_or_else(|| AppError::not_found("节点不存在"))?;
    attach_node_live_state(&state, std::slice::from_mut(&mut view)).await;
    Ok(Json(view))
}

#[derive(Debug, Default, Deserialize)]
struct UpgradeNodeRequest {
    #[serde(default)]
    panel_url: Option<String>,
}

#[derive(Debug, Serialize)]
struct UpgradeNodeResponse {
    ok: bool,
    node_id: i64,
    service_name: String,
    ip_stack: IpStack,
    message: String,
}

fn node_service_name(role: NodeRole) -> &'static str {
    match role {
        NodeRole::Entry => "conduit-deck-entry",
        NodeRole::Exit => "conduit-deck-exit",
        NodeRole::Relay => "conduit-deck-relay",
        NodeRole::Egress => "conduit-deck-egress",
        NodeRole::Landing => "conduit-deck-landing",
        NodeRole::OverseasDirect => "conduit-deck-overseas-direct",
    }
}

fn landing_public_ips(node: &Node) -> (Option<String>, Option<String>) {
    let raw = node.public_ip.trim();
    if let Ok(ip) = raw.parse::<std::net::IpAddr>() {
        match ip {
            std::net::IpAddr::V4(_) => return (Some(raw.to_string()), None),
            std::net::IpAddr::V6(_) => return (None, Some(raw.to_string())),
        }
    }
    (None, None)
}

async fn load_node_view_for_landing(
    state: &AppState,
    id: i64,
) -> Result<(Node, bool, bool, bool, bool), AppError> {
    let mut views = state.db.list_node_views().await?;
    attach_node_live_state(state, &mut views).await;
    let view = views
        .into_iter()
        .find(|v| v.node.id == id)
        .ok_or_else(|| AppError::not_found("节点不存在"))?;
    let supports_landing = view
        .runtime
        .node_version
        .as_deref()
        .is_some_and(node_supports_landing);
    let term_disabled = view.node.disable_terminal || view.runtime.terminal_disabled;
    Ok((
        view.node,
        view.runtime.online,
        view.runtime.ws_connected,
        supports_landing,
        term_disabled,
    ))
}

async fn ensure_landing_rpc_ready(state: &AppState, id: i64) -> Result<Node, AppError> {
    let (node, _online, ws_connected, supports_landing, term_disabled) =
        load_node_view_for_landing(state, id).await?;
    if !ws_connected {
        return Err(AppError::conflict("节点未在线或控制通道未连接"));
    }
    if !supports_landing {
        return Err(AppError::conflict(
            "节点 Agent 版本低于 v1.5.0，暂不支持落地协议管理，请先升级节点 Agent",
        ));
    }
    if term_disabled {
        return Err(AppError::forbidden(
            "节点已启用 --disable-terminal（禁止远程维护），无法远程部署或管理落地协议",
        ));
    }
    Ok(node)
}

pub(crate) async fn sync_landing_targets_for_node(
    state: &AppState,
    node: &Node,
    summaries: Option<&[LandingProtocolSummary]>,
) -> Result<usize, AppError> {
    let desired_host = egress_hop_host(node).trim().to_string();
    let mut port_by_proto: HashMap<LandingProtocolKind, u16> = HashMap::new();
    if let Some(items) = summaries {
        for s in items {
            if s.installed && s.port > 0 {
                port_by_proto.insert(s.protocol, s.port);
            }
        }
    }
    if desired_host.is_empty() && port_by_proto.is_empty() {
        return Ok(0);
    }

    let rules = state.db.list_rules().await?;
    let mut updated_count = 0usize;
    let mut affected: HashSet<i64> = HashSet::new();

    for mut rule in rules {
        let mut changed = false;
        for t in &mut rule.targets {
            if t.landing_node_id == Some(node.id) {
                if !desired_host.is_empty() && t.host != desired_host {
                    t.host = desired_host.clone();
                    changed = true;
                }
                if let Some(proto) = t.landing_protocol {
                    if let Some(&port) = port_by_proto.get(&proto) {
                        if t.port != port {
                            t.port = port;
                            changed = true;
                        }
                    }
                }
            }
        }
        if changed {
            state.db.update_rule_record(&rule).await?;
            affected.extend(rule.all_node_ids());
            updated_count += 1;
        }
    }

    if !affected.is_empty() {
        state.bump_revision();
        let notify_ids: Vec<i64> = affected.into_iter().collect();
        state.hub.notify_nodes(&notify_ids).await;
    }

    Ok(updated_count)
}

async fn run_landing_deploy_sequence(
    state: &AppState,
    node: &Node,
    specs: &[LandingProtocolDeploySpec],
    skip_installed: bool,
) -> (
    bool,
    String,
    String,
    Vec<conduit_deck_shared::models::LandingProtocolDetail>,
    Vec<LandingProtocolSummary>,
) {
    let (public_ipv4, public_ipv6) = landing_public_ips(node);
    let mut job = LandingDeployJobStatus {
        running: true,
        current_protocol: specs.first().map(|s| s.protocol),
        completed: Vec::new(),
        failed: Vec::new(),
        last_output: String::new(),
        updated_at: Some(chrono::Utc::now().to_rfc3339()),
    };
    state.landing_jobs.write().await.insert(node.id, job.clone());

    let mut installed_set: HashSet<LandingProtocolKind> = HashSet::new();
    let mut latest_protocols = Vec::new();
    let mut latest_summaries = Vec::new();
    let mut output_buf = String::new();

    if skip_installed {
        if let Ok(inspect_res) = state
            .hub
            .request_landing_action(node.id, LandingAction::Inspect, Duration::from_secs(20))
            .await
        {
            if !inspect_res.protocols.is_empty() {
                installed_set = inspect_res
                    .protocols
                    .iter()
                    .filter(|p| p.installed)
                    .map(|p| p.protocol)
                    .collect();
                latest_protocols = inspect_res.protocols;
            }
            if !inspect_res.summaries.is_empty() {
                latest_summaries = inspect_res.summaries;
            }
        }
    }

    for spec in specs {
        job.current_protocol = Some(spec.protocol);
        job.updated_at = Some(chrono::Utc::now().to_rfc3339());
        state.landing_jobs.write().await.insert(node.id, job.clone());

        if skip_installed && installed_set.contains(&spec.protocol) {
            job.completed.push(spec.protocol);
            output_buf.push_str(&format!("[{}] 已安装，跳过自动部署\n", spec.protocol.as_str()));
            job.last_output = output_buf.clone();
            state.landing_jobs.write().await.insert(node.id, job.clone());
            continue;
        }

        let (resolved_spec, acme_env) = match resolve_landing_deploy_with_acme(state, spec).await {
            Ok(v) => v,
            Err(err) => {
                output_buf.push_str(&format!("[{}] 参数校验失败: {}\n", spec.protocol.as_str(), err.message));
                job.failed.push(format!("{}: {}", spec.protocol.as_str(), err.message));
                job.last_output = output_buf.clone();
                job.updated_at = Some(chrono::Utc::now().to_rfc3339());
                state.landing_jobs.write().await.insert(node.id, job.clone());
                continue;
            }
        };

        let res = state
            .hub
            .request_landing_action(
                node.id,
                LandingAction::Deploy {
                    spec: resolved_spec,
                    public_ipv4: public_ipv4.clone(),
                    public_ipv6: public_ipv6.clone(),
                    acme_env,
                },
                Duration::from_secs(300),
            )
            .await;

        match res {
            Ok(action_res) => {
                if !action_res.output.trim().is_empty() {
                    output_buf.push_str(&format!(
                        "[{}]\n{}\n",
                        spec.protocol.as_str(),
                        action_res.output.trim()
                    ));
                } else if !action_res.message.trim().is_empty() {
                    output_buf.push_str(&format!(
                        "[{}] {}\n",
                        spec.protocol.as_str(),
                        action_res.message.trim()
                    ));
                }
                if !action_res.protocols.is_empty() {
                    latest_protocols = action_res.protocols;
                }
                if !action_res.summaries.is_empty() {
                    latest_summaries = action_res.summaries;
                }
                if action_res.ok {
                    job.completed.push(spec.protocol);
                } else {
                    let msg = if action_res.message.trim().is_empty() {
                        "部署失败".to_string()
                    } else {
                        action_res.message.trim().to_string()
                    };
                    job.failed.push(format!("{}: {msg}", spec.protocol.as_str()));
                }
            }
            Err(err) => {
                output_buf.push_str(&format!("[{}] 错误: {err}\n", spec.protocol.as_str()));
                job.failed.push(format!("{}: {err}", spec.protocol.as_str()));
            }
        }
        job.last_output = output_buf.clone();
        job.updated_at = Some(chrono::Utc::now().to_rfc3339());
        state.landing_jobs.write().await.insert(node.id, job.clone());
    }

    job.running = false;
    job.current_protocol = None;
    job.updated_at = Some(chrono::Utc::now().to_rfc3339());
    state.landing_jobs.write().await.insert(node.id, job.clone());

    if !latest_summaries.is_empty() {
        let _ = state
            .db
            .update_node_landing_summaries(node.id, &latest_summaries)
            .await;
        let _ = sync_landing_targets_for_node(state, node, Some(&latest_summaries)).await;
    }

    let ok = job.failed.is_empty();
    let message = if ok {
        format!("已完成 {} 项落地协议部署", job.completed.len())
    } else {
        format!(
            "部分协议部署失败（成功 {} / 失败 {}）：{}",
            job.completed.len(),
            job.failed.len(),
            job.failed.join("；")
        )
    };
    (ok, message, output_buf, latest_protocols, latest_summaries)
}

struct AutoDeployGuard {
    set: Arc<Mutex<HashSet<i64>>>,
    node_id: i64,
    released: bool,
}

impl AutoDeployGuard {
    async fn release(mut self) {
        self.set.lock().await.remove(&self.node_id);
        self.released = true;
    }
}

impl Drop for AutoDeployGuard {
    fn drop(&mut self) {
        if !self.released {
            let set = Arc::clone(&self.set);
            let node_id = self.node_id;
            if let Ok(handle) = tokio::runtime::Handle::try_current() {
                handle.spawn(async move {
                    set.lock().await.remove(&node_id);
                });
            }
        }
    }
}

fn maybe_spawn_auto_deploy_landing(state: AppState, node: Node) {
    if node.landing_desired_protocols.is_empty() {
        return;
    }
    tokio::spawn(async move {
        {
            let mut active = state.landing_auto_deploying.lock().await;
            if !active.insert(node.id) {
                return;
            }
        }
        let guard = AutoDeployGuard {
            set: Arc::clone(&state.landing_auto_deploying),
            node_id: node.id,
            released: false,
        };
        let specs = node.landing_desired_protocols.clone();
        let (_ok, _msg, _out, _protos, _sums) =
            run_landing_deploy_sequence(&state, &node, &specs, true).await;
        let _ = state.db.clear_node_landing_desired_protocols(node.id).await;
        guard.release().await;
    });
}

async fn get_node_landing(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Path(id): Path<i64>,
) -> Result<Json<LandingNodeStateResponse>, AppError> {
    let (node, online, ws_connected, supports_landing, terminal_disabled) =
        load_node_view_for_landing(&state, id).await?;
    let deploy_job = state.landing_jobs.read().await.get(&id).cloned();

    if !ws_connected || !supports_landing || terminal_disabled {
        let error = if !ws_connected {
            Some("节点未在线或控制通道未连接".to_string())
        } else if !supports_landing {
            Some("节点 Agent 版本低于 v1.5.0，请先升级节点".to_string())
        } else {
            Some("节点已启用 --disable-terminal（禁止远程维护）".to_string())
        };
        return Ok(Json(LandingNodeStateResponse {
            node_id: node.id,
            online,
            ws_connected,
            supports_landing,
            terminal_disabled,
            desired_protocols: node.landing_desired_protocols,
            deploy_job,
            protocols: Vec::new(),
            error,
        }));
    }

    match state
        .hub
        .request_landing_action(node.id, LandingAction::Inspect, Duration::from_secs(15))
        .await
    {
        Ok(res) => {
            if !res.summaries.is_empty() {
                let _ = state
                    .db
                    .update_node_landing_summaries(node.id, &res.summaries)
                    .await;
            }
            Ok(Json(LandingNodeStateResponse {
                node_id: node.id,
                online,
                ws_connected,
                supports_landing,
                terminal_disabled,
                desired_protocols: node.landing_desired_protocols,
                deploy_job,
                protocols: res.protocols,
                error: if res.ok { None } else { Some(res.message) },
            }))
        }
        Err(err) => Ok(Json(LandingNodeStateResponse {
            node_id: node.id,
            online,
            ws_connected,
            supports_landing,
            terminal_disabled,
            desired_protocols: node.landing_desired_protocols,
            deploy_job,
            protocols: Vec::new(),
            error: Some(err),
        })),
    }
}

async fn deploy_node_landing(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Path(id): Path<i64>,
    Json(req): Json<LandingDeployBatchRequest>,
) -> Result<Json<LandingActionResult>, AppError> {
    let node = ensure_landing_rpc_ready(&state, id).await?;
    let specs = req.into_specs();
    if specs.is_empty() {
        return Err(AppError::bad_request("请至少选择一个要部署的落地协议"));
    }
    validate_landing_specs(&specs)?;

    if specs.len() == 1 {
        let (spec, acme_env) = resolve_landing_deploy_with_acme(&state, &specs[0]).await?;
        let (public_ipv4, public_ipv6) = landing_public_ips(&node);
        let res = state
            .hub
            .request_landing_action(
                node.id,
                LandingAction::Deploy {
                    spec,
                    public_ipv4,
                    public_ipv6,
                    acme_env,
                },
                Duration::from_secs(300),
            )
            .await
            .map_err(AppError::conflict)?;
        if !res.summaries.is_empty() {
            let _ = state
                .db
                .update_node_landing_summaries(node.id, &res.summaries)
                .await;
            let _ = sync_landing_targets_for_node(&state, &node, Some(&res.summaries)).await;
        }
        return Ok(Json(res));
    }

    let (ok, message, output, protocols, summaries) =
        run_landing_deploy_sequence(&state, &node, &specs, false).await;
    Ok(Json(LandingActionResult {
        ok,
        exit_code: Some(if ok { 0 } else { 1 }),
        message,
        output,
        protocols,
        summaries,
    }))
}

async fn control_node_landing_service(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Path(id): Path<i64>,
    Json(req): Json<LandingServiceControlRequest>,
) -> Result<Json<LandingActionResult>, AppError> {
    let node = ensure_landing_rpc_ready(&state, id).await?;
    let res = state
        .hub
        .request_landing_action(
            node.id,
            LandingAction::ServiceControl {
                protocol: req.protocol,
                op: req.op,
            },
            Duration::from_secs(30),
        )
        .await
        .map_err(AppError::conflict)?;
    if !res.summaries.is_empty() {
        let _ = state
            .db
            .update_node_landing_summaries(node.id, &res.summaries)
            .await;
    }
    Ok(Json(res))
}

async fn uninstall_node_landing(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Path(id): Path<i64>,
    Json(req): Json<LandingUninstallRequest>,
) -> Result<Json<LandingActionResult>, AppError> {
    let node = ensure_landing_rpc_ready(&state, id).await?;
    let res = state
        .hub
        .request_landing_action(
            node.id,
            LandingAction::Uninstall {
                protocol: req.protocol,
            },
            Duration::from_secs(90),
        )
        .await
        .map_err(AppError::conflict)?;
    let _ = state
        .db
        .update_node_landing_summaries(node.id, &res.summaries)
        .await;
    Ok(Json(res))
}

async fn renew_node_anytls_cert(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Path(id): Path<i64>,
) -> Result<Json<LandingActionResult>, AppError> {
    let node = ensure_landing_rpc_ready(&state, id).await?;
    let res = state
        .hub
        .request_landing_action(
            node.id,
            LandingAction::RenewAnytlsCert,
            Duration::from_secs(180),
        )
        .await
        .map_err(AppError::conflict)?;
    if !res.summaries.is_empty() {
        let _ = state
            .db
            .update_node_landing_summaries(node.id, &res.summaries)
            .await;
    }
    Ok(Json(res))
}

async fn update_node_landing(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Path(id): Path<i64>,
    Json(req): Json<LandingUpdateRequest>,
) -> Result<Json<LandingActionResult>, AppError> {
    let node = ensure_landing_rpc_ready(&state, id).await?;
    let res = state
        .hub
        .request_landing_action(
            node.id,
            LandingAction::Update {
                protocol: req.protocol,
                force: req.force,
            },
            Duration::from_secs(300),
        )
        .await
        .map_err(AppError::conflict)?;
    if !res.summaries.is_empty() {
        let _ = state
            .db
            .update_node_landing_summaries(node.id, &res.summaries)
            .await;
        let _ = sync_landing_targets_for_node(&state, &node, Some(&res.summaries)).await;
    }
    Ok(Json(res))
}

async fn add_node_landing_wg_peer(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Path(id): Path<i64>,
    Json(req): Json<LandingWgPeerRequest>,
) -> Result<Json<LandingActionResult>, AppError> {
    let node = ensure_landing_rpc_ready(&state, id).await?;
    let peer_name = match req.peer_name.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(name) => {
            validate_wg_peer_name(name).map_err(AppError::bad_request)?;
            Some(name.to_string())
        }
        None => None,
    };
    let (public_ipv4, _) = landing_public_ips(&node);
    let res = state
        .hub
        .request_landing_action(
            node.id,
            LandingAction::WgAddPeer {
                peer_name,
                public_ipv4,
            },
            Duration::from_secs(30),
        )
        .await
        .map_err(AppError::conflict)?;
    if !res.summaries.is_empty() {
        let _ = state
            .db
            .update_node_landing_summaries(node.id, &res.summaries)
            .await;
    }
    Ok(Json(res))
}

async fn del_node_landing_wg_peer(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Path((id, name)): Path<(i64, String)>,
) -> Result<Json<LandingActionResult>, AppError> {
    let node = ensure_landing_rpc_ready(&state, id).await?;
    let clean_name = name.trim().to_string();
    validate_wg_peer_name(&clean_name).map_err(AppError::bad_request)?;
    let res = state
        .hub
        .request_landing_action(
            node.id,
            LandingAction::WgDelPeer {
                peer_name: clean_name,
            },
            Duration::from_secs(30),
        )
        .await
        .map_err(AppError::conflict)?;
    if !res.summaries.is_empty() {
        let _ = state
            .db
            .update_node_landing_summaries(node.id, &res.summaries)
            .await;
    }
    Ok(Json(res))
}

fn listen_args_for_stack(ip_stack: IpStack) -> &'static str {
    match ip_stack {
        IpStack::Ipv6 => " --listen \"\" --listen6 \"::\"",
        IpStack::Dual => " --listen \"0.0.0.0\" --listen6 \"::\"",
        IpStack::Ipv4 => "",
    }
}

fn shell_single_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

fn percent_encode_userinfo(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for &b in s.as_bytes() {
        let unreserved =
            b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~');
        if unreserved {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn build_node_proxy_url(node: &Node) -> Option<String> {
    if !node.is_po_intranet {
        return None;
    }
    let clean_host = node.proxy_host.trim();
    let port = node.proxy_port.filter(|&p| p >= 1)?;
    if clean_host.is_empty() {
        return None;
    }
    let scheme = if node.proxy_protocol.eq_ignore_ascii_case("http") {
        "http"
    } else {
        "socks5h"
    };
    let formatted_host = if clean_host.contains(':') && !clean_host.starts_with('[') {
        format!("[{clean_host}]")
    } else {
        clean_host.to_string()
    };
    let clean_user = node.proxy_username.trim();
    let auth = if !clean_user.is_empty() && !node.proxy_password.is_empty() {
        format!(
            "{}:{}@",
            percent_encode_userinfo(clean_user),
            percent_encode_userinfo(&node.proxy_password)
        )
    } else if !clean_user.is_empty() {
        format!("{}@", percent_encode_userinfo(clean_user))
    } else if !node.proxy_password.is_empty() {
        format!(":{}@", percent_encode_userinfo(&node.proxy_password))
    } else {
        String::new()
    };
    Some(format!("{scheme}://{auth}{formatted_host}:{port}"))
}

fn build_node_upgrade_script(node: &Node, panel_url: &str) -> String {
    let panel_url = panel_url.trim_end_matches('/');
    let service_name = node_service_name(node.role);
    let listen_args = listen_args_for_stack(node.ip_stack);
    let term_arg = if node.disable_terminal {
        " --disable-terminal"
    } else {
        ""
    };
    let quoted_panel = shell_single_quote(panel_url);
    let quoted_script_url = shell_single_quote(&format!("{panel_url}/install.sh"));
    let quoted_token = shell_single_quote(&node.token);
    let quoted_service = shell_single_quote(service_name);

    if let Some(proxy_url) = build_node_proxy_url(node) {
        let quoted_proxy = shell_single_quote(&proxy_url);
        format!(
            "#!/usr/bin/env bash\nset -euo pipefail\nexport CONTROL_PROXY={quoted_proxy}\ncurl -fsSL --proxy \"$CONTROL_PROXY\" {quoted_script_url} | bash -s -- -u {quoted_panel} -t {quoted_token} -s {quoted_service} --proxy \"$CONTROL_PROXY\"{listen_args}{term_arg}\n"
        )
    } else {
        format!(
            "#!/usr/bin/env bash\nset -euo pipefail\ncurl -fsSL {quoted_script_url} | bash -s -- -u {quoted_panel} -t {quoted_token} -s {quoted_service}{listen_args}{term_arg}\n"
        )
    }
}

fn is_valid_panel_origin(candidate: &str) -> bool {
    let valid_scheme = candidate.starts_with("https://") || candidate.starts_with("http://");
    valid_scheme
        && !candidate.chars().any(char::is_whitespace)
        && !candidate.contains(['\'', '"', '$', '`', ';', '&', '|', '<', '>'])
}

fn resolve_panel_url(headers: &HeaderMap, body_url: Option<&str>) -> Result<String, AppError> {
    if let Some(raw) = body_url {
        let trimmed = raw.trim().trim_end_matches('/');
        if !trimmed.is_empty() {
            if !is_valid_panel_origin(trimmed) {
                return Err(AppError::bad_request("无效的面板地址"));
            }
            return Ok(trimmed.to_string());
        }
    }

    if let Some(origin) = headers
        .get(header::ORIGIN)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().trim_end_matches('/'))
        .filter(|s| !s.is_empty() && is_valid_panel_origin(s))
    {
        return Ok(origin.to_string());
    }

    if let Some(host) = headers
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.chars().any(char::is_whitespace))
    {
        let proto = headers
            .get("x-forwarded-proto")
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.split(',').next())
            .map(str::trim)
            .filter(|&p| p == "http" || p == "https")
            .unwrap_or("https");
        let built = format!("{proto}://{host}");
        if is_valid_panel_origin(&built) {
            return Ok(built);
        }
    }

    Err(AppError::bad_request("无法识别面板地址，请传入 panel_url"))
}

async fn upgrade_node(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Path(id): Path<i64>,
    headers: HeaderMap,
    body: Option<Json<UpgradeNodeRequest>>,
) -> Result<Json<UpgradeNodeResponse>, AppError> {
    let Some(node) = state.db.get_node(id).await? else {
        return Err(AppError::not_found("节点不存在"));
    };

    if !state.hub.is_node_connected(node.id).await {
        return Err(AppError::bad_request(
            "节点未在线或控制通道未连接，无法远程升级",
        ));
    }

    if state.db.is_node_runtime_terminal_disabled(node.id).await? {
        return Err(AppError::forbidden(
            "该节点端已启用 DISABLE_TERMINAL 安全隔离，拒绝远程命令执行；请通过 SSH 手动执行安装命令升级",
        ));
    }

    let body_url = body.and_then(|Json(req)| req.panel_url);
    let panel_url = resolve_panel_url(&headers, body_url.as_deref())?;
    let service_name = node_service_name(node.role).to_string();
    let script = build_node_upgrade_script(&node, &panel_url);
    let script_b64 = base64_encode(script.as_bytes());
    let script_path = format!("/tmp/rd-upgrade-{}.sh", node.id);
    let log_path = format!("/tmp/rd-upgrade-{}.log", node.id);
    let unit_name = format!("rd-upgrade-{}-{}", node.id, chrono::Utc::now().timestamp());

    let dispatch_cmd = format!(
        "printf '%s' '{script_b64}' | base64 -d > {script_path} && chmod 700 {script_path} && (if command -v systemd-run >/dev/null 2>&1; then systemd-run --no-block --unit=\"{unit_name}\" --collect /bin/bash -c '{script_path} >{log_path} 2>&1; rm -f {script_path}'; else nohup /bin/bash -c '{script_path} >{log_path} 2>&1; rm -f {script_path}' >/dev/null 2>&1 </dev/null & fi) && printf '%s%s\\n' '__RD_UPGRADE_' 'OK__'"
    );

    let session_id = format!("upg-{}-{}", node.id, uuid::Uuid::new_v4().simple());
    let mut term_rx = state
        .hub
        .register_terminal(node.id, session_id.clone())
        .await;

    let open_ok = state
        .hub
        .send_to_node(
            node.id,
            WsServerMessage::TermOpen {
                session_id: session_id.clone(),
                cols: 220,
                rows: 30,
            },
        )
        .await;
    if !open_ok {
        state.hub.unregister_terminal(&session_id).await;
        return Err(AppError::conflict("节点控制通道发送失败，请稍后重试"));
    }

    let mut collected = String::new();
    let mut shell_closed = None::<String>;
    let init_deadline = tokio::time::Instant::now() + Duration::from_millis(1200);
    let min_settle = tokio::time::Instant::now() + Duration::from_millis(400);
    loop {
        let now = tokio::time::Instant::now();
        if now >= init_deadline {
            break;
        }
        let wait_for = (init_deadline - now).min(Duration::from_millis(300));
        match tokio::time::timeout(wait_for, term_rx.recv()).await {
            Ok(Some(WsNodeMessage::TermOutput { data_b64, .. })) => {
                if let Ok(bytes) = base64_decode(&data_b64) {
                    collected.push_str(&String::from_utf8_lossy(&bytes));
                }
                if tokio::time::Instant::now() >= min_settle {
                    break;
                }
            }
            Ok(Some(WsNodeMessage::TermClosed { reason, .. })) => {
                shell_closed = Some(reason);
                break;
            }
            Ok(Some(
                WsNodeMessage::DiagResult { .. }
                | WsNodeMessage::LandingResult { .. }
                | WsNodeMessage::TcpTuningResult { .. },
            )) => {}
            Ok(None) => {
                shell_closed = Some("控制通道已关闭".to_string());
                break;
            }
            Err(_) => {
                if tokio::time::Instant::now() >= min_settle && !collected.is_empty() {
                    break;
                }
            }
        }
    }

    if let Some(reason) = shell_closed {
        state.hub.unregister_terminal(&session_id).await;
        let _ = state
            .hub
            .send_to_node(node.id, WsServerMessage::TermClose { session_id })
            .await;
        return Err(AppError::internal(format!(
            "节点远程终端启动失败: {reason}"
        )));
    }

    let cmd_with_newline = format!("{dispatch_cmd}\n");
    let input_ok = state
        .hub
        .send_to_node(
            node.id,
            WsServerMessage::TermInput {
                session_id: session_id.clone(),
                data_b64: base64_encode(cmd_with_newline.as_bytes()),
            },
        )
        .await;
    if !input_ok {
        state.hub.unregister_terminal(&session_id).await;
        let _ = state
            .hub
            .send_to_node(node.id, WsServerMessage::TermClose { session_id })
            .await;
        return Err(AppError::conflict("发送升级指令失败，节点可能已断开"));
    }

    let mut marker_seen = collected.contains("__RD_UPGRADE_OK__");
    let mut disconnected_during_restart = false;
    let exec_deadline = tokio::time::Instant::now() + Duration::from_millis(5000);

    while !marker_seen && tokio::time::Instant::now() < exec_deadline {
        let remaining = exec_deadline.saturating_duration_since(tokio::time::Instant::now());
        match tokio::time::timeout(remaining, term_rx.recv()).await {
            Ok(Some(WsNodeMessage::TermOutput { data_b64, .. })) => {
                if let Ok(bytes) = base64_decode(&data_b64) {
                    collected.push_str(&String::from_utf8_lossy(&bytes));
                    if collected.contains("__RD_UPGRADE_OK__") {
                        marker_seen = true;
                        break;
                    }
                }
            }
            Ok(Some(WsNodeMessage::TermClosed { reason, .. })) => {
                if reason.contains("节点已断开连接") {
                    disconnected_during_restart = true;
                } else {
                    shell_closed = Some(reason);
                }
                break;
            }
            Ok(Some(
                WsNodeMessage::DiagResult { .. }
                | WsNodeMessage::LandingResult { .. }
                | WsNodeMessage::TcpTuningResult { .. },
            )) => {}
            Ok(None) | Err(_) => break,
        }
    }

    state.hub.unregister_terminal(&session_id).await;
    let _ = state
        .hub
        .send_to_node(node.id, WsServerMessage::TermClose { session_id })
        .await;

    if !marker_seen && !disconnected_during_restart {
        let tail: String = collected
            .lines()
            .rev()
            .take(4)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect::<Vec<_>>()
            .join(" | ");
        let detail = shell_closed
            .or_else(|| (!tail.is_empty()).then_some(tail))
            .unwrap_or_else(|| "超时未收到确认回执".to_string());
        return Err(AppError::internal(format!(
            "节点远程升级下发未确认: {detail}"
        )));
    }

    Ok(Json(UpgradeNodeResponse {
        ok: true,
        node_id: node.id,
        service_name,
        ip_stack: node.ip_stack,
        message: "已下发独立 systemd 升级任务，预计 5-10 秒后自动重启上线".to_string(),
    }))
}

async fn list_rules(
    _auth: AdminAuth,
    State(state): State<AppState>,
) -> Result<Json<Vec<ForwardRule>>, AppError> {
    Ok(Json(state.db.list_rules().await?))
}

fn validate_targets(targets: &[conduit_deck_shared::models::RuleTarget]) -> Result<(), AppError> {
    if targets.is_empty() {
        return Err(AppError::bad_request("至少需要一个目标地址"));
    }
    if targets.len() > 32 {
        return Err(AppError::bad_request("单条规则最多支持 32 个目标"));
    }
    let mut enabled_cnt = 0usize;
    for t in targets {
        let h = t.host.trim();
        if h.is_empty() || h.contains("://") || h.contains('/') || h.chars().any(char::is_whitespace)
        {
            return Err(AppError::bad_request(format!(
                "目标地址格式非法: '{}'",
                t.host
            )));
        }
        if t.port == 0 {
            return Err(AppError::bad_request("目标端口必须在 1-65535 之间"));
        }
        if t.enabled {
            enabled_cnt += 1;
        }
    }
    if enabled_cnt == 0 {
        return Err(AppError::bad_request("至少需要启用一个目标"));
    }
    Ok(())
}

async fn validate_and_resolve_rule_stages(
    db: &Db,
    nodes: &[Node],
    working_rules: &[ForwardRule],
    exclude_rule_id: Option<i64>,
    occupied_cache: &mut HashMap<i64, (Vec<u16>, Vec<u16>)>,
    rule: &mut ForwardRule,
    prefix: &str,
) -> Result<(), AppError> {
    let node_map: HashMap<i64, &Node> = nodes.iter().map(|n| (n.id, n)).collect();
    for t in &rule.targets {
        if let Some(lid) = t.landing_node_id {
            if !node_map.contains_key(&lid) {
                return Err(AppError::bad_request(format!(
                    "{prefix}关联的落地节点 #{lid} 不存在"
                )));
            }
        }
    }
    let mut seen_nodes_global: HashSet<i64> = HashSet::new();

    if rule.entry_hops.is_empty() {
        return Err(AppError::bad_request(format!(
            "{prefix}至少需要配置一个入口节点"
        )));
    }
    if !rule.entry_hops.iter().any(|ep| ep.enabled) {
        return Err(AppError::bad_request(format!(
            "{prefix}入口段至少需要启用一个节点"
        )));
    }

    let mut seen_entry = HashSet::new();
    for ep in &mut rule.entry_hops {
        let node = node_map
            .get(&ep.node_id)
            .copied()
            .ok_or_else(|| AppError::bad_request(format!("{prefix}入口节点不存在")))?;
        if !seen_entry.insert(node.id) {
            return Err(AppError::bad_request(format!(
                "{prefix}入口段不能重复添加相同节点（{}）",
                node.name
            )));
        }
        seen_nodes_global.insert(node.id);
        ep.outbound_ip = validate_optional_ipv4(&normalize_opt_ip(&ep.outbound_ip), "入口出站 IP")
            .map_err(|m| AppError::bad_request(format!("{prefix}{m}")))?;
        if ep.port > 0 {
            if !check_port_available(node.id, ep.port, rule.protocol, working_rules, exclude_rule_id)
            {
                return Err(AppError::conflict(format!(
                    "{prefix}入口节点 {} 的端口 {} 已被占用",
                    node.name, ep.port
                )));
            }
        } else {
            let (host_tcp, host_udp) =
                get_cached_occupied_ports(db, occupied_cache, node.id).await?;
            ep.port = auto_assign_port(
                node,
                rule.protocol,
                working_rules,
                exclude_rule_id,
                &host_tcp,
                &host_udp,
            )
            .map_err(|m| AppError::bad_request(format!("{prefix}{m}")))?;
        }
    }

    match rule.mode {
        RuleMode::Direct => {
            rule.exit_hops.clear();
            rule.ix_proxy_protocol = false;
            rule.ix_load_balance_strategy = LoadBalanceStrategy::First;
        }
        RuleMode::IxChain => {
            if rule.exit_hops.is_empty() {
                return Err(AppError::bad_request(format!(
                    "{prefix}IX 专线模式必须选择出口节点"
                )));
            }
            if !rule.exit_hops.iter().any(|ep| ep.enabled) {
                return Err(AppError::bad_request(format!(
                    "{prefix}IX 中继段至少需要启用一个出口节点"
                )));
            }
            let mut seen_exit = HashSet::new();
            for ep in &mut rule.exit_hops {
                let exit_node = node_map
                    .get(&ep.node_id)
                    .copied()
                    .ok_or_else(|| AppError::bad_request(format!("{prefix}IX 出口节点不存在")))?;
                if !seen_exit.insert(exit_node.id) {
                    return Err(AppError::bad_request(format!(
                        "{prefix}IX 中继段不能重复添加相同节点（{}）",
                        exit_node.name
                    )));
                }
                if !seen_nodes_global.insert(exit_node.id) {
                    return Err(AppError::bad_request(format!(
                        "{prefix}同一条规则的不同转发跳不能重复使用相同节点（{}）",
                        exit_node.name
                    )));
                }
                if ix_hop_host(exit_node).is_empty() {
                    return Err(AppError::bad_request(format!(
                        "{prefix}IX 出口节点 {} 未填写内网专线 IP 或公网 IP，入口无法拨号",
                        exit_node.name
                    )));
                }
                ep.outbound_ip =
                    validate_optional_ipv4(&normalize_opt_ip(&ep.outbound_ip), "IX 出口出站 IP")
                        .map_err(|m| AppError::bad_request(format!("{prefix}{m}")))?;
                if ep.port > 0 {
                    if !check_port_available(
                        exit_node.id,
                        ep.port,
                        rule.protocol,
                        working_rules,
                        exclude_rule_id,
                    ) {
                        return Err(AppError::conflict(format!(
                            "{prefix}IX 出口节点 {} 的端口 {} 已被占用",
                            exit_node.name, ep.port
                        )));
                    }
                } else {
                    let (host_tcp, host_udp) =
                        get_cached_occupied_ports(db, occupied_cache, exit_node.id).await?;
                    ep.port = auto_assign_port(
                        exit_node,
                        rule.protocol,
                        working_rules,
                        exclude_rule_id,
                        &host_tcp,
                        &host_udp,
                    )
                    .map_err(|m| AppError::bad_request(format!("{prefix}{m}")))?;
                }
            }
        }
    }

    if rule.egress_stages.len() > MAX_EXTRA_EGRESS_STAGES {
        return Err(AppError::bad_request(format!(
            "{prefix}最多支持 {MAX_EXTRA_EGRESS_STAGES} 跳额外出口节点"
        )));
    }

    for (stage_idx, stage) in rule.egress_stages.iter_mut().enumerate() {
        let stage_no = stage_idx + 1;
        if stage.nodes.is_empty() {
            return Err(AppError::bad_request(format!(
                "{prefix}出口跳 {stage_no} 至少需要选择一个出口节点"
            )));
        }
        if !stage.nodes.iter().any(|ep| ep.enabled) {
            return Err(AppError::bad_request(format!(
                "{prefix}出口跳 {stage_no} 至少需要启用一个出口节点"
            )));
        }
        let mut seen_stage = HashSet::new();
        for ep in &mut stage.nodes {
            let egress_node = node_map
                .get(&ep.node_id)
                .copied()
                .ok_or_else(|| AppError::bad_request(format!("{prefix}出口节点不存在")))?;
            if !seen_stage.insert(egress_node.id) {
                return Err(AppError::bad_request(format!(
                    "{prefix}出口跳 {stage_no} 不能重复添加相同节点（{}）",
                    egress_node.name
                )));
            }
            if !seen_nodes_global.insert(egress_node.id) {
                return Err(AppError::bad_request(format!(
                    "{prefix}同一条规则的不同转发跳不能重复使用相同节点（{}）",
                    egress_node.name
                )));
            }
            if egress_hop_host(egress_node).is_empty() {
                return Err(AppError::bad_request(format!(
                    "{prefix}出口节点 {} 未填写公网 IP 或内网 IP，上一跳无法拨号",
                    egress_node.name
                )));
            }
            ep.outbound_ip =
                validate_optional_ipv4(&normalize_opt_ip(&ep.outbound_ip), "出口节点出站 IP")
                    .map_err(|m| AppError::bad_request(format!("{prefix}{m}")))?;
            if ep.port > 0 {
                if !check_port_available(
                    egress_node.id,
                    ep.port,
                    rule.protocol,
                    working_rules,
                    exclude_rule_id,
                ) {
                    return Err(AppError::conflict(format!(
                        "{prefix}出口节点 {} 的端口 {} 已被占用",
                        egress_node.name, ep.port
                    )));
                }
            } else {
                let (host_tcp, host_udp) =
                    get_cached_occupied_ports(db, occupied_cache, egress_node.id).await?;
                ep.port = auto_assign_port(
                    egress_node,
                    rule.protocol,
                    working_rules,
                    exclude_rule_id,
                    &host_tcp,
                    &host_udp,
                )
                .map_err(|m| AppError::bad_request(format!("{prefix}{m}")))?;
            }
        }
    }

    rule.sync_legacy_fields();
    Ok(())
}

fn draft_rule_from_create_request(req: &CreateRuleRequest) -> ForwardRule {
    let entry_hops = if !req.entry_hops.is_empty() {
        req.entry_hops.clone()
    } else {
        vec![RuleHopEndpoint {
            node_id: req.entry_node_id,
            port: req.listen_port.unwrap_or(0),
            outbound_ip: normalize_opt_ip(&req.entry_outbound_ip),
            enabled: true,
        }]
    };

    let exit_hops = if req.mode == RuleMode::Direct {
        Vec::new()
    } else if !req.exit_hops.is_empty() {
        req.exit_hops.clone()
    } else if let Some(exit_id) = req.exit_node_id {
        vec![RuleHopEndpoint {
            node_id: exit_id,
            port: req.ix_port.unwrap_or(0),
            outbound_ip: normalize_opt_ip(&req.exit_outbound_ip),
            enabled: true,
        }]
    } else {
        Vec::new()
    };

    let egress_stages = if !req.egress_stages.is_empty() {
        req.egress_stages.clone()
    } else if let Some(eg_id) = req.egress_node_id {
        vec![RuleHopStage {
            nodes: vec![RuleHopEndpoint {
                node_id: eg_id,
                port: req.egress_port.unwrap_or(0),
                outbound_ip: normalize_opt_ip(&req.egress_outbound_ip),
                enabled: true,
            }],
            load_balance_strategy: LoadBalanceStrategy::First,
            proxy_protocol: req.egress_proxy_protocol,
        }]
    } else {
        Vec::new()
    };

    let mut rule = ForwardRule {
        id: 0,
        name: req.name.trim().to_string(),
        enabled: req.enabled,
        mode: req.mode,
        protocol: req.protocol,
        entry_node_id: req.entry_node_id,
        listen_port: req.listen_port.unwrap_or(0),
        entry_outbound_ip: normalize_opt_ip(&req.entry_outbound_ip),
        exit_node_id: req.exit_node_id,
        ix_port: req.ix_port.filter(|&p| p > 0),
        exit_outbound_ip: normalize_opt_ip(&req.exit_outbound_ip),
        egress_node_id: req.egress_node_id,
        egress_port: req.egress_port.filter(|&p| p > 0),
        egress_outbound_ip: normalize_opt_ip(&req.egress_outbound_ip),
        egress_proxy_protocol: req.egress_proxy_protocol,
        entry_hops,
        exit_hops,
        ix_load_balance_strategy: req.ix_load_balance_strategy,
        egress_stages,
        targets: req.targets.clone(),
        load_balance_strategy: req.load_balance_strategy,
        proxy_protocol_send: req.proxy_protocol_send,
        ix_proxy_protocol: req.ix_proxy_protocol,
        upload_bytes: 0,
        download_bytes: 0,
        rule_group: req.rule_group,
        remark: req.remark.trim().to_string(),
        created_at: String::new(),
    };
    rule.sync_legacy_fields();
    rule
}

fn sync_create_request_from_rule(req: &mut CreateRuleRequest, rule: &ForwardRule) {
    req.name = rule.name.clone();
    req.entry_node_id = rule.entry_node_id;
    req.listen_port = Some(rule.listen_port);
    req.entry_outbound_ip = rule.entry_outbound_ip.clone();
    req.exit_node_id = rule.exit_node_id;
    req.ix_port = rule.ix_port;
    req.exit_outbound_ip = rule.exit_outbound_ip.clone();
    req.egress_node_id = rule.egress_node_id;
    req.egress_port = rule.egress_port;
    req.egress_outbound_ip = rule.egress_outbound_ip.clone();
    req.egress_proxy_protocol = rule.egress_proxy_protocol;
    req.entry_hops = rule.entry_hops.clone();
    req.exit_hops = rule.exit_hops.clone();
    req.ix_load_balance_strategy = rule.ix_load_balance_strategy;
    req.egress_stages = rule.egress_stages.clone();
    req.ix_proxy_protocol = rule.ix_proxy_protocol;
}

fn update_primary_endpoint_index(eps: &[RuleHopEndpoint]) -> Option<usize> {
    eps.iter()
        .position(|e| e.enabled)
        .or_else(|| (!eps.is_empty()).then_some(0))
}

pub(crate) async fn create_rule_internal(
    state: &AppState,
    mut req: CreateRuleRequest,
) -> Result<ForwardRule, AppError> {
    if req.name.trim().is_empty() {
        return Err(AppError::bad_request("规则名称不能为空"));
    }
    validate_targets(&req.targets)?;

    let nodes = state.db.list_nodes().await?;
    let rules = state.db.list_rules().await?;
    let mut occupied_cache = HashMap::new();

    let mut draft = draft_rule_from_create_request(&req);
    validate_and_resolve_rule_stages(
        &state.db,
        &nodes,
        &rules,
        None,
        &mut occupied_cache,
        &mut draft,
        "",
    )
    .await?;
    sync_create_request_from_rule(&mut req, &draft);

    let created = state
        .db
        .create_rule(&req, draft.listen_port, draft.ix_port, draft.egress_port)
        .await?;
    state.bump_revision();
    let affected = created.all_node_ids();
    state.hub.notify_nodes(&affected).await;
    Ok(created)
}

async fn create_rule(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Json(req): Json<CreateRuleRequest>,
) -> Result<(StatusCode, Json<ForwardRule>), AppError> {
    let created = create_rule_internal(&state, req).await?;
    Ok((StatusCode::CREATED, Json(created)))
}

pub(crate) async fn update_rule_internal(
    state: &AppState,
    id: i64,
    req: UpdateRuleRequest,
) -> Result<ForwardRule, AppError> {
    let Some(mut rule) = state.db.get_rule(id).await? else {
        return Err(AppError::not_found("规则不存在"));
    };

    let mut affected: HashSet<i64> = rule.all_node_ids().into_iter().collect();

    if let Some(ref name) = req.name {
        if name.trim().is_empty() {
            return Err(AppError::bad_request("规则名称不能为空"));
        }
        rule.name = name.trim().to_string();
    }
    if let Some(enabled) = req.enabled {
        rule.enabled = enabled;
    }
    if let Some(mode) = req.mode {
        rule.mode = mode;
    }
    if let Some(proto) = req.protocol {
        rule.protocol = proto;
    }

    if let Some(entry_hops) = req.entry_hops {
        rule.entry_hops = entry_hops;
    } else {
        if rule.entry_hops.is_empty() {
            rule.entry_hops = rule.effective_entry_hops();
        }
        if let Some(idx) = update_primary_endpoint_index(&rule.entry_hops) {
            if let Some(entry_id) = req.entry_node_id {
                rule.entry_hops[idx].node_id = entry_id;
            }
            if let Some(port) = req.listen_port {
                rule.entry_hops[idx].port = port;
            }
            if let Some(ref ip_opt) = req.entry_outbound_ip {
                rule.entry_hops[idx].outbound_ip = normalize_opt_ip(ip_opt);
            }
        }
    }

    if let Some(exit_hops) = req.exit_hops {
        rule.exit_hops = exit_hops;
    } else {
        if let Some(exit_opt) = req.exit_node_id {
            match exit_opt {
                None => rule.exit_hops.clear(),
                Some(exit_id) => {
                    if rule.exit_hops.is_empty() {
                        rule.exit_hops.push(RuleHopEndpoint {
                            node_id: exit_id,
                            port: req.ix_port.flatten().unwrap_or(0),
                            outbound_ip: req
                                .exit_outbound_ip
                                .as_ref()
                                .and_then(normalize_opt_ip),
                            enabled: true,
                        });
                    } else if let Some(idx) = update_primary_endpoint_index(&rule.exit_hops) {
                        rule.exit_hops[idx].node_id = exit_id;
                    }
                }
            }
        }
        if let Some(ix_port_opt) = req.ix_port {
            if let Some(idx) = update_primary_endpoint_index(&rule.exit_hops) {
                rule.exit_hops[idx].port = ix_port_opt.unwrap_or(0);
            }
        }
        if let Some(ref ip_opt) = req.exit_outbound_ip {
            if let Some(idx) = update_primary_endpoint_index(&rule.exit_hops) {
                rule.exit_hops[idx].outbound_ip = normalize_opt_ip(ip_opt);
            }
        }
    }

    if let Some(ix_lb) = req.ix_load_balance_strategy {
        rule.ix_load_balance_strategy = ix_lb;
    }

    if let Some(egress_stages) = req.egress_stages {
        rule.egress_stages = egress_stages;
    } else {
        if let Some(eg_opt) = req.egress_node_id {
            match eg_opt {
                None => rule.egress_stages.clear(),
                Some(eg_id) => {
                    if rule.egress_stages.is_empty() {
                        rule.egress_stages.push(RuleHopStage {
                            nodes: vec![RuleHopEndpoint {
                                node_id: eg_id,
                                port: req.egress_port.flatten().unwrap_or(0),
                                outbound_ip: req
                                    .egress_outbound_ip
                                    .as_ref()
                                    .and_then(normalize_opt_ip),
                                enabled: true,
                            }],
                            load_balance_strategy: LoadBalanceStrategy::First,
                            proxy_protocol: req.egress_proxy_protocol.unwrap_or(false),
                        });
                    } else if let Some(idx) =
                        update_primary_endpoint_index(&rule.egress_stages[0].nodes)
                    {
                        rule.egress_stages[0].nodes[idx].node_id = eg_id;
                    }
                }
            }
        }
        if !rule.egress_stages.is_empty() {
            if let Some(eg_port_opt) = req.egress_port {
                if let Some(idx) = update_primary_endpoint_index(&rule.egress_stages[0].nodes) {
                    rule.egress_stages[0].nodes[idx].port = eg_port_opt.unwrap_or(0);
                }
            }
            if let Some(ref ip_opt) = req.egress_outbound_ip {
                if let Some(idx) = update_primary_endpoint_index(&rule.egress_stages[0].nodes) {
                    rule.egress_stages[0].nodes[idx].outbound_ip = normalize_opt_ip(ip_opt);
                }
            }
            if let Some(eg_pp) = req.egress_proxy_protocol {
                rule.egress_stages[0].proxy_protocol = eg_pp;
            }
        }
    }

    if let Some(targets) = req.targets {
        validate_targets(&targets)?;
        rule.targets = targets;
    }
    if let Some(lb) = req.load_balance_strategy {
        rule.load_balance_strategy = lb;
    }
    if let Some(pp) = req.proxy_protocol_send {
        rule.proxy_protocol_send = pp;
    }
    if let Some(ix_pp) = req.ix_proxy_protocol {
        rule.ix_proxy_protocol = ix_pp;
    }
    if let Some(group) = req.rule_group {
        rule.rule_group = group;
    }
    if let Some(ref remark) = req.remark {
        rule.remark = remark.trim().to_string();
    }

    let nodes = state.db.list_nodes().await?;
    let rules = state.db.list_rules().await?;
    let mut occupied_cache = HashMap::new();
    validate_and_resolve_rule_stages(
        &state.db,
        &nodes,
        &rules,
        Some(rule.id),
        &mut occupied_cache,
        &mut rule,
        "",
    )
    .await?;

    affected.extend(rule.all_node_ids());
    state.db.update_rule_record(&rule).await?;
    state.bump_revision();
    let ids: Vec<i64> = affected.into_iter().collect();
    state.hub.notify_nodes(&ids).await;
    Ok(rule)
}

async fn update_rule(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Path(id): Path<i64>,
    Json(req): Json<UpdateRuleRequest>,
) -> Result<Json<ForwardRule>, AppError> {
    Ok(Json(update_rule_internal(&state, id, req).await?))
}

pub(crate) async fn delete_rule_internal(state: &AppState, id: i64) -> Result<(), AppError> {
    let Some(rule) = state.db.get_rule(id).await? else {
        return Err(AppError::not_found("规则不存在"));
    };
    state.db.delete_rule(id).await?;
    state.bump_revision();
    let affected = rule.all_node_ids();
    state.hub.notify_nodes(&affected).await;
    Ok(())
}

async fn delete_rule(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Path(id): Path<i64>,
) -> Result<Json<serde_json::Value>, AppError> {
    delete_rule_internal(&state, id).await?;
    Ok(Json(json!({ "ok": true })))
}

pub(crate) async fn toggle_rule_internal(state: &AppState, id: i64) -> Result<ForwardRule, AppError> {
    let Some(rule) = state.db.toggle_rule(id).await? else {
        return Err(AppError::not_found("规则不存在"));
    };
    state.bump_revision();
    let affected = rule.all_node_ids();
    state.hub.notify_nodes(&affected).await;
    Ok(rule)
}

async fn toggle_rule(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Path(id): Path<i64>,
) -> Result<Json<ForwardRule>, AppError> {
    Ok(Json(toggle_rule_internal(&state, id).await?))
}

async fn get_cached_occupied_ports(
    db: &Db,
    cache: &mut HashMap<i64, (Vec<u16>, Vec<u16>)>,
    node_id: i64,
) -> Result<(Vec<u16>, Vec<u16>), AppError> {
    if let Some(entry) = cache.get(&node_id) {
        return Ok(entry.clone());
    }
    let ports = db.get_node_occupied_ports(node_id).await?;
    cache.insert(node_id, ports.clone());
    Ok(ports)
}

pub(crate) async fn batch_create_rules_internal(
    state: &AppState,
    mut batch_reqs: Vec<CreateRuleRequest>,
) -> Result<BatchCreateRulesResponse, AppError> {
    if batch_reqs.is_empty() {
        return Err(AppError::bad_request("批量创建列表不能为空"));
    }
    if batch_reqs.len() > 200 {
        return Err(AppError::bad_request("单次批量创建最多支持 200 条规则"));
    }

    let nodes = state.db.list_nodes().await?;
    let mut working_rules = state.db.list_rules().await?;
    let mut occupied_cache: HashMap<i64, (Vec<u16>, Vec<u16>)> = HashMap::new();
    let mut prepared: Vec<(CreateRuleRequest, u16, Option<u16>, Option<u16>)> =
        Vec::with_capacity(batch_reqs.len());
    let mut affected: HashSet<i64> = HashSet::new();

    for (idx, req) in batch_reqs.iter_mut().enumerate() {
        let row_label = format!("第 {} 条规则：", idx + 1);
        if req.name.trim().is_empty() {
            return Err(AppError::bad_request(format!("{row_label}规则名称不能为空")));
        }
        validate_targets(&req.targets)
            .map_err(|e| AppError::bad_request(format!("{row_label}({}): {}", req.name.trim(), e.message)))?;

        let mut draft = draft_rule_from_create_request(req);
        validate_and_resolve_rule_stages(
            &state.db,
            &nodes,
            &working_rules,
            None,
            &mut occupied_cache,
            &mut draft,
            &row_label,
        )
        .await?;
        sync_create_request_from_rule(req, &draft);

        affected.extend(draft.all_node_ids());
        let listen_port = draft.listen_port;
        let ix_port = draft.ix_port;
        let egress_port = draft.egress_port;
        draft.id = -((idx as i64) + 1);
        working_rules.push(draft);

        prepared.push((req.clone(), listen_port, ix_port, egress_port));
    }

    let created = state.db.apply_batch_rule_creates(&prepared).await?;
    state.bump_revision();
    let notify_ids: Vec<i64> = affected.into_iter().collect();
    state.hub.notify_nodes(&notify_ids).await;

    Ok(BatchCreateRulesResponse {
        created_count: created.len(),
        rules: created,
    })
}

async fn batch_create_rules(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Json(req): Json<BatchCreateRulesRequest>,
) -> Result<(StatusCode, Json<BatchCreateRulesResponse>), AppError> {
    let resp = batch_create_rules_internal(&state, req.rules).await?;
    Ok((StatusCode::CREATED, Json(resp)))
}

pub(crate) async fn batch_rule_operation_internal(
    state: &AppState,
    req: BatchRuleOperationRequest,
) -> Result<BatchRuleOperationResponse, AppError> {
    let mut seen_ids = HashSet::new();
    let target_ids: Vec<i64> = req
        .rule_ids
        .into_iter()
        .filter(|&id| id > 0 && seen_ids.insert(id))
        .collect();

    if target_ids.is_empty() {
        return Err(AppError::bad_request("请至少勾选一条转发规则"));
    }
    if target_ids.len() > 500 {
        return Err(AppError::bad_request("单次批量操作最多支持 500 条规则"));
    }

    let target_set: HashSet<i64> = target_ids.iter().copied().collect();
    let mut all_rules = state.db.list_rules().await?;

    let matched_count = all_rules.iter().filter(|r| target_set.contains(&r.id)).count();
    if matched_count == 0 {
        return Err(AppError::not_found("未找到选中的规则"));
    }

    if matches!(req.action, BatchRuleAction::Delete) {
        let mut affected: HashSet<i64> = HashSet::new();
        for r in all_rules.iter().filter(|r| target_set.contains(&r.id)) {
            affected.extend(r.all_node_ids());
        }
        let deleted = state.db.apply_batch_rule_deletes(&target_ids).await?;
        state.bump_revision();
        let notify_ids: Vec<i64> = affected.into_iter().collect();
        state.hub.notify_nodes(&notify_ids).await;
        return Ok(BatchRuleOperationResponse {
            affected_count: deleted,
            rules: Vec::new(),
        });
    }

    if let BatchRuleAction::ReplaceTargets {
        ref search_host,
        ref replace_host,
        replace_port,
        ref append_target,
        set_strategy,
    } = req.action
    {
        let s_trim = search_host.trim();
        let r_trim = replace_host.trim();
        if s_trim.is_empty()
            && replace_port.is_none()
            && append_target.is_none()
            && set_strategy.is_none()
        {
            return Err(AppError::bad_request(
                "批量修改目标时请至少指定查找主机、新端口、追加目标或调度策略中的一项",
            ));
        }
        if !s_trim.is_empty() && r_trim.is_empty() {
            return Err(AppError::bad_request("替换后的目标地址不能为空"));
        }
        if let Some(p) = replace_port {
            if p == 0 {
                return Err(AppError::bad_request("替换端口必须在 1-65535 之间"));
            }
        }
    }

    let nodes = state.db.list_nodes().await?;
    let mut occupied_cache: HashMap<i64, (Vec<u16>, Vec<u16>)> = HashMap::new();
    let mut affected: HashSet<i64> = HashSet::new();
    let mut updated_indices: Vec<usize> = Vec::new();

    for idx in 0..all_rules.len() {
        if !target_set.contains(&all_rules[idx].id) {
            continue;
        }

        affected.extend(all_rules[idx].all_node_ids());

        let mut candidate = all_rules[idx].clone();

        match &req.action {
            BatchRuleAction::Enable => {
                candidate.enabled = true;
            }
            BatchRuleAction::Disable => {
                candidate.enabled = false;
            }
            BatchRuleAction::Delete => unreachable!(),
            BatchRuleAction::SetGroup { rule_group } => {
                candidate.rule_group = *rule_group;
            }
            BatchRuleAction::SetLoadBalance {
                load_balance_strategy,
            } => {
                candidate.load_balance_strategy = *load_balance_strategy;
            }
            BatchRuleAction::SwitchNodes {
                entry_node_id,
                entry_outbound_ip,
                exit_node_id,
                exit_outbound_ip,
                egress_node_id,
                egress_outbound_ip,
                reassign_listen_port_on_conflict,
            } => {
                if candidate.entry_hops.is_empty() {
                    candidate.entry_hops = candidate.effective_entry_hops();
                }
                if candidate.mode == RuleMode::IxChain && candidate.exit_hops.is_empty() {
                    candidate.exit_hops = candidate.effective_exit_hops();
                }
                if candidate.egress_stages.is_empty() {
                    candidate.egress_stages = candidate.effective_egress_stages();
                }

                if let Some(idx_ep) = update_primary_endpoint_index(&candidate.entry_hops) {
                    if let Some(new_entry_id) = *entry_node_id {
                        let changed = candidate.entry_hops[idx_ep].node_id != new_entry_id;
                        candidate.entry_hops[idx_ep].node_id = new_entry_id;
                        if entry_outbound_ip.is_none() && changed {
                            candidate.entry_hops[idx_ep].outbound_ip = None;
                        }
                        if !check_port_available(
                            new_entry_id,
                            candidate.entry_hops[idx_ep].port,
                            candidate.protocol,
                            &all_rules,
                            Some(candidate.id),
                        ) {
                            if *reassign_listen_port_on_conflict {
                                candidate.entry_hops[idx_ep].port = 0;
                            } else {
                                let entry_name = nodes
                                    .iter()
                                    .find(|n| n.id == new_entry_id)
                                    .map(|n| n.name.as_str())
                                    .unwrap_or("目标节点");
                                return Err(AppError::conflict(format!(
                                    "规则「{}」在入口节点 {} 上的端口 {} 已被占用（可勾选冲突时自动重分配入口端口）",
                                    candidate.name, entry_name, candidate.entry_hops[idx_ep].port
                                )));
                            }
                        }
                    }
                    if let Some(ref ip_opt) = entry_outbound_ip {
                        candidate.entry_hops[idx_ep].outbound_ip = normalize_opt_ip(ip_opt);
                    }
                }

                if let Some(exit_opt) = *exit_node_id {
                    match exit_opt {
                        Some(new_exit_id) => {
                            if candidate.mode == RuleMode::IxChain {
                                if let Some(idx_ep) =
                                    update_primary_endpoint_index(&candidate.exit_hops)
                                {
                                    let changed =
                                        candidate.exit_hops[idx_ep].node_id != new_exit_id;
                                    candidate.exit_hops[idx_ep].node_id = new_exit_id;
                                    if exit_outbound_ip.is_none() && changed {
                                        candidate.exit_hops[idx_ep].outbound_ip = None;
                                    }
                                    if !check_port_available(
                                        new_exit_id,
                                        candidate.exit_hops[idx_ep].port,
                                        candidate.protocol,
                                        &all_rules,
                                        Some(candidate.id),
                                    ) {
                                        candidate.exit_hops[idx_ep].port = 0;
                                    }
                                }
                            }
                        }
                        None => {
                            candidate.mode = RuleMode::Direct;
                            candidate.exit_hops.clear();
                            candidate.ix_proxy_protocol = false;
                            candidate.ix_load_balance_strategy = LoadBalanceStrategy::First;
                        }
                    }
                }
                if let Some(ref ip_opt) = exit_outbound_ip {
                    if candidate.mode == RuleMode::IxChain {
                        if let Some(idx_ep) = update_primary_endpoint_index(&candidate.exit_hops) {
                            candidate.exit_hops[idx_ep].outbound_ip = normalize_opt_ip(ip_opt);
                        }
                    }
                }

                if let Some(eg_opt) = *egress_node_id {
                    match eg_opt {
                        None => candidate.egress_stages.clear(),
                        Some(new_eg_id) => {
                            if candidate.egress_stages.is_empty() {
                                candidate.egress_stages.push(RuleHopStage {
                                    nodes: vec![RuleHopEndpoint {
                                        node_id: new_eg_id,
                                        port: 0,
                                        outbound_ip: egress_outbound_ip
                                            .as_ref()
                                            .and_then(normalize_opt_ip),
                                        enabled: true,
                                    }],
                                    load_balance_strategy: LoadBalanceStrategy::First,
                                    proxy_protocol: false,
                                });
                            } else if let Some(idx_ep) =
                                update_primary_endpoint_index(&candidate.egress_stages[0].nodes)
                            {
                                let changed =
                                    candidate.egress_stages[0].nodes[idx_ep].node_id != new_eg_id;
                                candidate.egress_stages[0].nodes[idx_ep].node_id = new_eg_id;
                                if egress_outbound_ip.is_none() && changed {
                                    candidate.egress_stages[0].nodes[idx_ep].outbound_ip = None;
                                }
                                if !check_port_available(
                                    new_eg_id,
                                    candidate.egress_stages[0].nodes[idx_ep].port,
                                    candidate.protocol,
                                    &all_rules,
                                    Some(candidate.id),
                                ) {
                                    candidate.egress_stages[0].nodes[idx_ep].port = 0;
                                }
                            }
                        }
                    }
                }
                if let Some(ref ip_opt) = egress_outbound_ip {
                    if !candidate.egress_stages.is_empty() {
                        if let Some(idx_ep) =
                            update_primary_endpoint_index(&candidate.egress_stages[0].nodes)
                        {
                            candidate.egress_stages[0].nodes[idx_ep].outbound_ip =
                                normalize_opt_ip(ip_opt);
                        }
                    }
                }

                let rule_prefix = format!("规则「{}」：", candidate.name);
                validate_and_resolve_rule_stages(
                    &state.db,
                    &nodes,
                    &all_rules,
                    Some(candidate.id),
                    &mut occupied_cache,
                    &mut candidate,
                    &rule_prefix,
                )
                .await?;
            }
            BatchRuleAction::ReplaceTargets {
                search_host,
                replace_host,
                replace_port,
                append_target,
                set_strategy,
            } => {
                let s_trim = search_host.trim();
                let r_trim = replace_host.trim();
                for t in &mut candidate.targets {
                    if !s_trim.is_empty() {
                        if t.host.eq_ignore_ascii_case(s_trim) {
                            t.host = r_trim.to_string();
                            t.landing_node_id = None;
                            t.landing_protocol = None;
                            if let Some(rp) = *replace_port {
                                t.port = rp;
                            }
                        } else if t.host.contains(s_trim) {
                            t.host = t.host.replace(s_trim, r_trim);
                            t.landing_node_id = None;
                            t.landing_protocol = None;
                            if let Some(rp) = *replace_port {
                                t.port = rp;
                            }
                        }
                    } else if append_target.is_none() {
                        if let Some(rp) = *replace_port {
                            t.port = rp;
                        }
                    }
                }
                if let Some(extra) = append_target {
                    let clean_extra = RuleTarget {
                        host: extra.host.trim().to_string(),
                        port: extra.port,
                        enabled: extra.enabled,
                        landing_node_id: extra.landing_node_id,
                        landing_protocol: extra.landing_protocol,
                    };
                    let exists = candidate.targets.iter().any(|t| {
                        t.host.eq_ignore_ascii_case(&clean_extra.host)
                            && t.port == clean_extra.port
                    });
                    if !exists {
                        candidate.targets.push(clean_extra);
                    }
                }
                if let Some(strat) = *set_strategy {
                    candidate.load_balance_strategy = strat;
                }
                validate_targets(&candidate.targets).map_err(|e| {
                    AppError::bad_request(format!("规则「{}」: {}", candidate.name, e.message))
                })?;
            }
        }

        affected.extend(candidate.all_node_ids());

        all_rules[idx] = candidate;
        updated_indices.push(idx);
    }

    let updated_rules: Vec<ForwardRule> = updated_indices
        .into_iter()
        .map(|i| all_rules[i].clone())
        .collect();

    state.db.apply_batch_rule_updates(&updated_rules).await?;
    state.bump_revision();
    let notify_ids: Vec<i64> = affected.into_iter().collect();
    state.hub.notify_nodes(&notify_ids).await;

    Ok(BatchRuleOperationResponse {
        affected_count: updated_rules.len(),
        rules: updated_rules,
    })
}

async fn batch_rule_operation(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Json(req): Json<BatchRuleOperationRequest>,
) -> Result<Json<BatchRuleOperationResponse>, AppError> {
    Ok(Json(batch_rule_operation_internal(&state, req).await?))
}

#[derive(Debug, Serialize)]
struct RuleDiagHop {
    role: String,
    hop_index: u8,
    node_id: i64,
    node_name: String,
    node_region: String,
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    results: Vec<DiagTargetResult>,
}

#[derive(Debug, Serialize)]
struct RuleDiagBackendSummary {
    sent: u32,
    failed: u32,
    received: u32,
}

#[derive(Debug, Serialize)]
struct RuleDiagResponse {
    rule_id: i64,
    rule_name: String,
    mode: RuleMode,
    inbound: RuleDiagHop,
    outbounds: Vec<RuleDiagHop>,
    backend: RuleDiagBackendSummary,
}

async fn execute_diag_hop(
    hub: &WsHub,
    role: &str,
    hop_index: u8,
    node_id: i64,
    node_opt: Option<&Node>,
    targets: Vec<DiagTargetSpec>,
    pre_error: Option<String>,
) -> (RuleDiagHop, bool, bool) {
    let node_name = node_opt
        .map(|n| n.name.clone())
        .unwrap_or_else(|| format!("节点 #{node_id}"));
    let node_region = node_opt.map(|n| n.region.clone()).unwrap_or_default();

    if let Some(err) = pre_error {
        return (
            RuleDiagHop {
                role: role.to_string(),
                hop_index,
                node_id,
                node_name,
                node_region,
                ok: false,
                error: Some(err),
                results: Vec::new(),
            },
            false,
            false,
        );
    }

    if node_opt.is_none() {
        return (
            RuleDiagHop {
                role: role.to_string(),
                hop_index,
                node_id,
                node_name,
                node_region,
                ok: false,
                error: Some("节点记录不存在".to_string()),
                results: Vec::new(),
            },
            false,
            false,
        );
    }

    match hub.request_diag(node_id, targets, Duration::from_secs(6)).await {
        Ok(results) => {
            let ok = !results.is_empty() && results.iter().all(|r| r.ok);
            (
                RuleDiagHop {
                    role: role.to_string(),
                    hop_index,
                    node_id,
                    node_name,
                    node_region,
                    ok,
                    error: None,
                    results,
                },
                true,
                true,
            )
        }
        Err(err) => (
            RuleDiagHop {
                role: role.to_string(),
                hop_index,
                node_id,
                node_name,
                node_region,
                ok: false,
                error: Some(err),
                results: Vec::new(),
            },
            true,
            false,
        ),
    }
}

async fn diagnose_single_rule(
    hub: &WsHub,
    rule: &ForwardRule,
    node_map: &HashMap<i64, Node>,
) -> Result<RuleDiagResponse, AppError> {
    let enabled_targets: Vec<String> = rule
        .targets
        .iter()
        .filter(|t| t.enabled && !t.host.trim().is_empty() && t.port > 0)
        .map(|t| format_host_port(&t.host, t.port))
        .collect();

    let rule_proto = rule.protocol;
    let final_specs = |bind_ip: &Option<String>| -> (Vec<DiagTargetSpec>, Option<String>) {
        if enabled_targets.is_empty() {
            (
                Vec::new(),
                Some("规则未配置任何已启用的落地目标".to_string()),
            )
        } else {
            let specs = enabled_targets
                .iter()
                .map(|t| DiagTargetSpec {
                    target: t.clone(),
                    outbound_bind_ipv4: bind_ip.clone(),
                    protocol: rule_proto,
                })
                .collect();
            (specs, None)
        }
    };

    struct PlannedStage {
        role: &'static str,
        hop_index: u8,
        is_ix: bool,
        endpoints: Vec<RuleHopEndpoint>,
        stage_err: Option<String>,
    }

    struct PlannedHop {
        role: &'static str,
        hop_index: u8,
        node_id: i64,
        targets: Vec<DiagTargetSpec>,
        pre_err: Option<String>,
    }

    let entry_all = rule.effective_entry_hops();
    let entry_enabled: Vec<RuleHopEndpoint> =
        entry_all.iter().filter(|e| e.enabled).cloned().collect();
    let mut stages: Vec<PlannedStage> = Vec::new();
    if entry_enabled.is_empty() {
        let fallback_ep = entry_all.into_iter().next().unwrap_or(RuleHopEndpoint {
            node_id: rule.entry_node_id,
            port: rule.listen_port,
            outbound_ip: rule.entry_outbound_ip.clone(),
            enabled: false,
        });
        stages.push(PlannedStage {
            role: "inbound",
            hop_index: 0,
            is_ix: false,
            endpoints: vec![fallback_ep],
            stage_err: Some("规则未启用任何入口节点".to_string()),
        });
    } else {
        stages.push(PlannedStage {
            role: "inbound",
            hop_index: 0,
            is_ix: false,
            endpoints: entry_enabled,
            stage_err: None,
        });
    }

    if rule.mode == RuleMode::IxChain {
        let exit_all = rule.effective_exit_hops();
        let exit_enabled: Vec<RuleHopEndpoint> =
            exit_all.iter().filter(|e| e.enabled).cloned().collect();
        if exit_enabled.is_empty() {
            let fallback_id = exit_all
                .first()
                .map(|e| e.node_id)
                .or(rule.exit_node_id)
                .unwrap_or(0);
            stages.push(PlannedStage {
                role: "outbound",
                hop_index: 1,
                is_ix: true,
                endpoints: vec![RuleHopEndpoint {
                    node_id: fallback_id,
                    port: rule.ix_port.unwrap_or(0),
                    outbound_ip: rule.exit_outbound_ip.clone(),
                    enabled: false,
                }],
                stage_err: Some(if exit_all.is_empty() {
                    "IX 专线规则缺少 IX 出口节点".to_string()
                } else {
                    "IX 中继段未启用任何节点".to_string()
                }),
            });
        } else {
            stages.push(PlannedStage {
                role: "outbound",
                hop_index: 1,
                is_ix: true,
                endpoints: exit_enabled,
                stage_err: None,
            });
        }
    }

    for eg_stage in rule.effective_egress_stages() {
        let hop_index = stages.len() as u8;
        let eg_enabled: Vec<RuleHopEndpoint> = eg_stage
            .nodes
            .iter()
            .filter(|e| e.enabled)
            .cloned()
            .collect();
        if eg_enabled.is_empty() {
            if let Some(first_ep) = eg_stage.nodes.first() {
                stages.push(PlannedStage {
                    role: "outbound",
                    hop_index,
                    is_ix: false,
                    endpoints: vec![first_ep.clone()],
                    stage_err: Some(format!("出口跳 {} 未启用任何节点", hop_index)),
                });
            }
        } else {
            stages.push(PlannedStage {
                role: "outbound",
                hop_index,
                is_ix: false,
                endpoints: eg_enabled,
                stage_err: None,
            });
        }
    }

    let mut plan: Vec<PlannedHop> = Vec::new();
    for (s_idx, stage) in stages.iter().enumerate() {
        for ep in &stage.endpoints {
            if let Some(ref err) = stage.stage_err {
                plan.push(PlannedHop {
                    role: stage.role,
                    hop_index: stage.hop_index,
                    node_id: ep.node_id,
                    targets: Vec::new(),
                    pre_err: Some(err.clone()),
                });
                continue;
            }
            let (targets, pre_err) = if let Some(next_stage) = stages.get(s_idx + 1) {
                if let Some(ref next_err) = next_stage.stage_err {
                    (Vec::new(), Some(next_err.clone()))
                } else {
                    let mut specs = Vec::with_capacity(next_stage.endpoints.len());
                    let mut err = None;
                    for nep in &next_stage.endpoints {
                        match node_map.get(&nep.node_id) {
                            None => {
                                err = Some(if next_stage.is_ix {
                                    "IX 出口节点不存在".to_string()
                                } else {
                                    "出口节点不存在".to_string()
                                });
                                break;
                            }
                            Some(_) if nep.port == 0 => {
                                err = Some(if next_stage.is_ix {
                                    "IX 专线规则缺少 IX 端口".to_string()
                                } else {
                                    "规则缺少出口节点中继端口".to_string()
                                });
                                break;
                            }
                            Some(next_node) => {
                                let host = if next_stage.is_ix {
                                    ix_hop_host(next_node)
                                } else {
                                    egress_hop_host(next_node)
                                };
                                if host.is_empty() {
                                    err = Some(if next_stage.is_ix {
                                        "IX 出口节点未配置内网或公网 IP，无法定位下一跳"
                                            .to_string()
                                    } else {
                                        "出口节点未配置公网或内网 IP，无法定位下一跳"
                                            .to_string()
                                    });
                                    break;
                                }
                                specs.push(DiagTargetSpec {
                                    target: format_host_port(host, nep.port),
                                    outbound_bind_ipv4: ep.outbound_ip.clone(),
                                    protocol: rule_proto,
                                });
                            }
                        }
                    }
                    if err.is_some() {
                        (Vec::new(), err)
                    } else {
                        (specs, None)
                    }
                }
            } else {
                final_specs(&ep.outbound_ip)
            };

            plan.push(PlannedHop {
                role: stage.role,
                hop_index: stage.hop_index,
                node_id: ep.node_id,
                targets,
                pre_err,
            });
        }
    }

    let hop_futs = plan.into_iter().map(|h| {
        let node_opt = node_map.get(&h.node_id);
        execute_diag_hop(
            hub,
            h.role,
            h.hop_index,
            h.node_id,
            node_opt,
            h.targets,
            h.pre_err,
        )
    });
    let mut hop_results = futures_util::future::join_all(hop_futs).await;

    let mut sent = 0u32;
    let mut failed = 0u32;
    let mut received = 0u32;
    for (_, s, r) in &hop_results {
        if *s {
            sent += 1;
            if *r {
                received += 1;
            } else {
                failed += 1;
            }
        }
    }

    let inbound = hop_results.remove(0).0;
    let outbounds = hop_results.into_iter().map(|(hop, _, _)| hop).collect();

    Ok(RuleDiagResponse {
        rule_id: rule.id,
        rule_name: rule.name.clone(),
        mode: rule.mode,
        inbound,
        outbounds,
        backend: RuleDiagBackendSummary {
            sent,
            failed,
            received,
        },
    })
}

async fn diagnose_rule(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Path(id): Path<i64>,
) -> Result<Json<RuleDiagResponse>, AppError> {
    let rules = state.db.list_rules().await?;
    let Some(rule) = rules.into_iter().find(|r| r.id == id) else {
        return Err(AppError::not_found("规则不存在"));
    };
    let nodes = state.db.list_nodes().await?;
    let node_map: HashMap<i64, Node> = nodes.into_iter().map(|n| (n.id, n)).collect();
    let res = diagnose_single_rule(&state.hub, &rule, &node_map).await?;
    Ok(Json(res))
}

async fn batch_diagnose_rules(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Json(req): Json<BatchDiagnoseRequest>,
) -> Result<Json<Vec<RuleDiagResponse>>, AppError> {
    let mut seen = HashSet::new();
    let ids: Vec<i64> = req
        .rule_ids
        .into_iter()
        .filter(|&id| id > 0 && seen.insert(id))
        .collect();
    if ids.is_empty() {
        return Err(AppError::bad_request("请至少选择一条规则进行诊断"));
    }
    if ids.len() > 30 {
        return Err(AppError::bad_request("单次批量诊断最多支持 30 条规则"));
    }

    let rules = state.db.list_rules().await?;
    let rule_map: HashMap<i64, ForwardRule> = rules.into_iter().map(|r| (r.id, r)).collect();
    let nodes = state.db.list_nodes().await?;
    let node_map: HashMap<i64, Node> = nodes.into_iter().map(|n| (n.id, n)).collect();

    let target_rules: Vec<&ForwardRule> = ids.iter().filter_map(|id| rule_map.get(id)).collect();
    let futs = target_rules
        .into_iter()
        .map(|r| diagnose_single_rule(&state.hub, r, &node_map));
    let raw = futures_util::future::join_all(futs).await;
    let mut out = Vec::with_capacity(raw.len());
    for item in raw {
        out.push(item?);
    }
    Ok(Json(out))
}

pub(crate) fn normalize_looking_glass_target(
    raw: &str,
    default_port: Option<u16>,
) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("请输入需要测试的目标 IP 或域名".to_string());
    }
    if trimmed.chars().any(char::is_whitespace)
        || trimmed.contains("://")
        || trimmed.contains('/')
    {
        return Err(format!("目标地址格式不合法: '{trimmed}'"));
    }
    let fallback_port = match default_port {
        Some(0) => return Err("默认端口必须在 1-65535 之间".to_string()),
        Some(p) => p,
        None => 443,
    };

    if trimmed.starts_with('[') {
        let Some(close_idx) = trimmed.find(']') else {
            return Err("IPv6 地址缺少闭合右括号 ']'".to_string());
        };
        let host = &trimmed[1..close_idx];
        if host.parse::<std::net::Ipv6Addr>().is_err() {
            return Err(format!("括号内不是合法的 IPv6 地址: '{host}'"));
        }
        let rest = &trimmed[close_idx + 1..];
        if rest.is_empty() {
            return Ok(format!("[{host}]:{fallback_port}"));
        }
        if let Some(p_str) = rest.strip_prefix(':') {
            let port: u16 = p_str
                .parse()
                .ok()
                .filter(|&p| p >= 1)
                .ok_or_else(|| format!("目标端口不合法: '{p_str}'"))?;
            return Ok(format!("[{host}]:{port}"));
        }
        return Err(format!("IPv6 目标格式应为 [IPv6]:端口，当前为 '{trimmed}'"));
    }

    if trimmed.parse::<std::net::Ipv6Addr>().is_ok() {
        return Ok(format!("[{trimmed}]:{fallback_port}"));
    }

    if let Some((host_part, port_part)) = trimmed.rsplit_once(':') {
        if host_part.contains(':') || host_part.is_empty() {
            return Err(format!("目标地址格式不合法: '{trimmed}'"));
        }
        let port: u16 = port_part
            .parse()
            .ok()
            .filter(|&p| p >= 1)
            .ok_or_else(|| format!("目标端口不合法: '{port_part}' (需 1-65535)"))?;
        return Ok(format!("{host_part}:{port}"));
    }

    Ok(format!("{trimmed}:{fallback_port}"))
}

async fn looking_glass_probe(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Json(req): Json<LookingGlassRequest>,
) -> Result<Json<LookingGlassResponse>, AppError> {
    let normalized_target = normalize_looking_glass_target(&req.target, req.default_port)
        .map_err(AppError::bad_request)?;

    if req.probes.is_empty() {
        return Err(AppError::bad_request("请至少选择一台在线节点进行探测"));
    }
    if req.probes.len() > 64 {
        return Err(AppError::bad_request("单次 Looking Glass 探测最多支持 64 个节点/源 IP 组合"));
    }

    let mut dedup_probes = Vec::new();
    let mut seen = HashSet::new();
    for item in req.probes {
        let clean_ip = validate_optional_ipv4(&item.outbound_bind_ipv4, "探测源 IPv4")
            .map_err(AppError::bad_request)?;
        if seen.insert((item.node_id, clean_ip.clone())) {
            dedup_probes.push((item.node_id, clean_ip));
        }
    }

    let node_views = state.db.list_node_views().await?;
    let view_map: HashMap<i64, NodeView> = node_views.into_iter().map(|v| (v.node.id, v)).collect();

    let mut by_node: HashMap<i64, Vec<Option<String>>> = HashMap::new();
    for (nid, bind_ip) in &dedup_probes {
        by_node.entry(*nid).or_default().push(bind_ip.clone());
    }

    let protocol = req.protocol;
    let target_ref = &normalized_target;
    let hub = &state.hub;
    let view_map_ref = &view_map;

    let node_futs = by_node.into_iter().map(|(node_id, bind_ips)| async move {
        let Some(nv) = view_map_ref.get(&node_id) else {
            return bind_ips
                .into_iter()
                .map(|ip| LookingGlassResultItem {
                    node_id,
                    node_name: format!("节点 #{node_id}"),
                    node_role: NodeRole::Entry,
                    node_region: String::new(),
                    node_country: String::new(),
                    node_line_tag: String::new(),
                    outbound_bind_ipv4: ip,
                    interface_name: None,
                    ok: false,
                    latency_ms: None,
                    error: Some("节点不存在".to_string()),
                    detail: None,
                })
                .collect::<Vec<_>>();
        };

        let specs: Vec<DiagTargetSpec> = bind_ips
            .iter()
            .map(|ip| DiagTargetSpec {
                target: target_ref.clone(),
                outbound_bind_ipv4: ip.clone(),
                protocol,
            })
            .collect();

        match hub.request_diag(node_id, specs, Duration::from_secs(6)).await {
            Ok(diag_results) => bind_ips
                .into_iter()
                .enumerate()
                .map(|(i, bind_ip)| {
                    let iface_name = bind_ip.as_ref().and_then(|ip| {
                        nv.runtime
                            .interfaces
                            .iter()
                            .find(|iface| &iface.ipv4 == ip)
                            .map(|iface| iface.name.clone())
                    });
                    if let Some(res) = diag_results.get(i) {
                        LookingGlassResultItem {
                            node_id,
                            node_name: nv.node.name.clone(),
                            node_role: nv.node.role,
                            node_region: nv.node.region.clone(),
                            node_country: nv.node.country.clone(),
                            node_line_tag: nv.node.line_tag.clone(),
                            outbound_bind_ipv4: bind_ip,
                            interface_name: iface_name,
                            ok: res.ok,
                            latency_ms: res.latency_ms,
                            error: res.error.clone(),
                            detail: res.detail.clone(),
                        }
                    } else {
                        LookingGlassResultItem {
                            node_id,
                            node_name: nv.node.name.clone(),
                            node_role: nv.node.role,
                            node_region: nv.node.region.clone(),
                            node_country: nv.node.country.clone(),
                            node_line_tag: nv.node.line_tag.clone(),
                            outbound_bind_ipv4: bind_ip,
                            interface_name: iface_name,
                            ok: false,
                            latency_ms: None,
                            error: Some("节点未返回对应探测项结果".to_string()),
                            detail: None,
                        }
                    }
                })
                .collect(),
            Err(err) => bind_ips
                .into_iter()
                .map(|bind_ip| {
                    let iface_name = bind_ip.as_ref().and_then(|ip| {
                        nv.runtime
                            .interfaces
                            .iter()
                            .find(|iface| &iface.ipv4 == ip)
                            .map(|iface| iface.name.clone())
                    });
                    LookingGlassResultItem {
                        node_id,
                        node_name: nv.node.name.clone(),
                        node_role: nv.node.role,
                        node_region: nv.node.region.clone(),
                        node_country: nv.node.country.clone(),
                        node_line_tag: nv.node.line_tag.clone(),
                        outbound_bind_ipv4: bind_ip,
                        interface_name: iface_name,
                        ok: false,
                        latency_ms: None,
                        error: Some(err.clone()),
                        detail: None,
                    }
                })
                .collect(),
        }
    });

    let mut results: Vec<LookingGlassResultItem> = futures_util::future::join_all(node_futs)
        .await
        .into_iter()
        .flatten()
        .collect();

    results.sort_by(|a, b| {
        b.ok.cmp(&a.ok)
            .then_with(|| match (a.latency_ms, b.latency_ms) {
                (Some(la), Some(lb)) => la.cmp(&lb),
                (Some(_), None) => std::cmp::Ordering::Less,
                (None, Some(_)) => std::cmp::Ordering::Greater,
                (None, None) => std::cmp::Ordering::Equal,
            })
            .then_with(|| a.node_id.cmp(&b.node_id))
            .then_with(|| a.outbound_bind_ipv4.cmp(&b.outbound_bind_ipv4))
    });

    Ok(Json(LookingGlassResponse {
        target: normalized_target,
        protocol,
        results,
    }))
}

async fn node_config(
    NodeAuth(node): NodeAuth,
    State(state): State<AppState>,
) -> Result<Json<NodeConfigResponse>, AppError> {
    Ok(Json(state.build_node_config(node.id).await?))
}

fn normalize_match_host(raw: &str) -> Option<String> {
    let clean = raw
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_ascii_lowercase();
    if clean.is_empty() || matches!(clean.as_str(), "127.0.0.1" | "localhost" | "::1") {
        return None;
    }
    Some(clean)
}

fn collect_rules_targeting_node(node: &Node, rules: &[ForwardRule]) -> HashSet<i64> {
    let pub_host = normalize_match_host(&node.public_ip);
    let priv_host = normalize_match_host(&node.private_ip);
    let mut ids = HashSet::new();
    for rule in rules {
        if !rule.enabled {
            continue;
        }
        let matched = rule.targets.iter().any(|t| {
            if !t.enabled {
                return false;
            }
            if t.landing_node_id == Some(node.id) {
                return true;
            }
            if t.landing_node_id.is_none() {
                if let Some(target_host) = normalize_match_host(&t.host) {
                    return pub_host.as_deref() == Some(target_host.as_str())
                        || priv_host.as_deref() == Some(target_host.as_str());
                }
            }
            false
        });
        if matched {
            ids.insert(rule.id);
        }
    }
    ids
}

async fn node_report(
    NodeAuth(node): NodeAuth,
    State(state): State<AppState>,
    Json(report): Json<NodeStatusReport>,
) -> Result<Json<serde_json::Value>, AppError> {
    let prev_version = state.db.get_node_version(node.id).await?;
    state.db.upsert_node_status(node.id, &report).await?;
    if node_supports_smart_lb(prev_version.as_deref().unwrap_or(""))
        != node_supports_smart_lb(&report.node_version)
    {
        state.hub.notify_config_changed(node.id).await;
    }
    if node.role.supports_landing_protocols()
        && !node.landing_desired_protocols.is_empty()
        && !report.terminal_disabled
        && !node.disable_terminal
        && node_supports_landing(&report.node_version)
        && state.hub.is_node_connected(node.id).await
    {
        maybe_spawn_auto_deploy_landing(state.clone(), node.clone());
    }
    if let (Some(desired_tcp), Some(live_tcp)) =
        (node.tcp_tuning.as_ref(), report.tcp_state.as_ref())
    {
        if !desired_tcp.is_keep()
            && !live_tcp.matches_config(desired_tcp)
            && !report.terminal_disabled
            && !node.disable_terminal
            && node_supports_tcp_tuning(&report.node_version)
            && state.hub.is_node_connected(node.id).await
            && state
                .hub
                .should_auto_apply_tcp_tuning(node.id, desired_tcp)
                .await
        {
            let state_clone = state.clone();
            let node_id = node.id;
            let tuning = desired_tcp.clone();
            tokio::spawn(async move {
                match state_clone
                    .hub
                    .request_tcp_tuning(node_id, tuning, Duration::from_secs(20))
                    .await
                {
                    Ok(res) => {
                        if let Some(ref updated_state) = res.tcp_state {
                            let _ = state_clone
                                .db
                                .update_node_tcp_state(node_id, updated_state)
                                .await;
                        }
                        if !res.ok {
                            tracing::warn!(
                                "auto-apply TCP tuning on node {} failed: {}",
                                node_id,
                                res.message
                            );
                        }
                    }
                    Err(e) => {
                        tracing::warn!("auto-apply TCP tuning RPC on node {} failed: {}", node_id, e);
                    }
                }
            });
        }
    }
    let applied = state.db.apply_traffic(node.id, &report.traffic).await?;
    let (rx_delta, tx_delta, source) = match (report.nic_rx_delta, report.nic_tx_delta) {
        (Some(rx), Some(tx)) => (rx, tx, "nic"),
        _ => {
            let forwarded: u64 = report.traffic.iter().fold(0u64, |acc, d| {
                acc.saturating_add(d.upload).saturating_add(d.download)
            });
            (forwarded, forwarded, "forward_fallback")
        }
    };
    state
        .db
        .record_node_traffic_delta(&node, rx_delta, tx_delta, source)
        .await?;

    let mut cached_rules: Option<Vec<ForwardRule>> = None;
    let use_nic_live_rate =
        node.role == NodeRole::Landing || report.landing_protocols.iter().any(|p| p.running);
    if use_nic_live_rate {
        if let (Some(nic_rx), Some(nic_tx)) = (report.nic_rx_delta, report.nic_tx_delta) {
            let rules = state.db.list_rules().await?;
            let targeting_rule_ids = collect_rules_targeting_node(&node, &rules);
            cached_rules = Some(rules);
            state
                .telemetry
                .record_node_report_with_nic(
                    node.id,
                    &report.traffic,
                    &applied,
                    Some(NicTrafficContext {
                        rx_bytes: nic_rx,
                        tx_bytes: nic_tx,
                        targeting_rule_ids: &targeting_rule_ids,
                    }),
                )
                .await;
        } else {
            state
                .telemetry
                .record_node_report_with_nic(node.id, &report.traffic, &applied, None)
                .await;
        }
    } else {
        state
            .telemetry
            .record_node_report_with_nic(node.id, &report.traffic, &applied, None)
            .await;
    }

    if let Some(health) = report.security_health.clone() {
        state
            .telemetry
            .record_node_security_health(node.id, health)
            .await;
    }
    if let Some(flow) = report.flow_snapshot.clone() {
        state
            .telemetry
            .record_node_flow_snapshot(node.id, flow)
            .await;
    }
    if !report.rule_latencies.is_empty() {
        let rules = match cached_rules {
            Some(r) => r,
            None => state.db.list_rules().await?,
        };
        let mut entry_rule_ids = HashSet::new();
        let mut participating_rule_ids = HashSet::new();
        for r in rules {
            if r.protocol == Protocol::Udp {
                continue;
            }
            if r.all_node_ids().contains(&node.id) {
                participating_rule_ids.insert(r.id);
            }
            if r.entry_node_id == node.id {
                entry_rule_ids.insert(r.id);
            }
        }
        if !entry_rule_ids.is_empty() {
            state
                .telemetry
                .record_rule_latencies(&report.rule_latencies, &entry_rule_ids)
                .await;
        }
        if !participating_rule_ids.is_empty() {
            state
                .telemetry
                .record_hop_latencies(node.id, &report.rule_latencies, &participating_rule_ids)
                .await;
        }
    }
    Ok(Json(json!({ "ok": true })))
}

async fn node_ws(
    NodeAuth(node): NodeAuth,
    State(state): State<AppState>,
    ws: WebSocketUpgrade,
) -> Response {
    ws.on_upgrade(move |socket| handle_node_ws(socket, node.id, state))
}

const PANEL_WS_PING_INTERVAL: Duration = Duration::from_secs(25);
const PANEL_WS_READ_IDLE_TIMEOUT: Duration = Duration::from_secs(90);
const PANEL_WS_WRITE_TIMEOUT: Duration = Duration::from_secs(15);

async fn handle_node_ws(socket: WebSocket, node_id: i64, state: AppState) {
    handle_node_ws_with_timeouts(
        socket,
        node_id,
        state,
        PANEL_WS_PING_INTERVAL,
        PANEL_WS_READ_IDLE_TIMEOUT,
        PANEL_WS_WRITE_TIMEOUT,
    )
    .await;
}

async fn handle_node_ws_with_timeouts<S, E>(
    socket: S,
    node_id: i64,
    state: AppState,
    ping_interval: Duration,
    read_idle_timeout: Duration,
    write_timeout: Duration,
) where
    S: futures_util::Stream<Item = Result<Message, E>>
        + futures_util::Sink<Message, Error = E>
        + Unpin,
{
    let (mut sender, mut receiver) = socket.split();
    let (conn_id, mut rx) = state.hub.register(node_id).await;

    if let Ok(cfg) = state.build_node_config(node_id).await {
        if let Ok(text) = serde_json::to_string(&WsServerMessage::ConfigSnapshot(cfg)) {
            match tokio::time::timeout(write_timeout, sender.send(Message::Text(text.into()))).await
            {
                Ok(Ok(())) => {}
                Ok(Err(_)) | Err(_) => {
                    tracing::warn!(
                        "node {} websocket initial snapshot send failed or timed out, closing",
                        node_id
                    );
                    state.hub.unregister(node_id, conn_id).await;
                    return;
                }
            }
        }
    }

    let mut last_rx = tokio::time::Instant::now();
    let idle_deadline = tokio::time::sleep_until(last_rx + read_idle_timeout);
    tokio::pin!(idle_deadline);

    let mut ping_tick = tokio::time::interval(ping_interval);
    ping_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    ping_tick.tick().await;

    loop {
        tokio::select! {
            msg = rx.recv() => {
                let Some(server_msg) = msg else { break; };
                let out_msg = match server_msg {
                    WsServerMessage::ConfigChanged => {
                        match state.build_node_config(node_id).await {
                            Ok(cfg) => WsServerMessage::ConfigSnapshot(cfg),
                            Err(_) => WsServerMessage::ConfigChanged,
                        }
                    }
                    other => other,
                };
                let Ok(text) = serde_json::to_string(&out_msg) else { continue; };
                match tokio::time::timeout(write_timeout, sender.send(Message::Text(text.into()))).await {
                    Ok(Ok(())) => {}
                    Ok(Err(_)) | Err(_) => {
                        tracing::warn!("node {} websocket send failed or timed out, closing", node_id);
                        break;
                    }
                }
            }
            _ = ping_tick.tick() => {
                if let Ok(text) = serde_json::to_string(&WsServerMessage::Ping) {
                    match tokio::time::timeout(write_timeout, sender.send(Message::Text(text.into()))).await {
                        Ok(Ok(())) => {}
                        Ok(Err(_)) | Err(_) => {
                            tracing::warn!("node {} websocket JSON ping send failed or timed out, closing", node_id);
                            break;
                        }
                    }
                }
                match tokio::time::timeout(write_timeout, sender.send(Message::Ping(vec![1u8].into()))).await {
                    Ok(Ok(())) => {}
                    Ok(Err(_)) | Err(_) => {
                        tracing::warn!("node {} websocket protocol ping send failed or timed out, closing", node_id);
                        break;
                    }
                }
            }
            _ = &mut idle_deadline => {
                tracing::warn!(
                    "node {} websocket idle timeout ({:?} without response), closing stale connection",
                    node_id,
                    read_idle_timeout
                );
                break;
            }
            ws_in = receiver.next() => {
                match ws_in {
                    Some(Ok(Message::Text(text))) => {
                        last_rx = tokio::time::Instant::now();
                        idle_deadline.as_mut().reset(last_rx + read_idle_timeout);
                        if let Ok(msg) = serde_json::from_str::<WsNodeMessage>(&text) {
                            state.hub.dispatch_node_message(msg).await;
                        }
                    }
                    Some(Ok(Message::Binary(_))) | Some(Ok(Message::Pong(_))) => {
                        last_rx = tokio::time::Instant::now();
                        idle_deadline.as_mut().reset(last_rx + read_idle_timeout);
                    }
                    Some(Ok(Message::Ping(payload))) => {
                        last_rx = tokio::time::Instant::now();
                        idle_deadline.as_mut().reset(last_rx + read_idle_timeout);
                        match tokio::time::timeout(write_timeout, sender.send(Message::Pong(payload))).await {
                            Ok(Ok(())) => {}
                            Ok(Err(_)) | Err(_) => {
                                tracing::warn!("node {} websocket pong send failed or timed out, closing", node_id);
                                break;
                            }
                        }
                    }
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                }
            }
        }
    }

    state.hub.unregister(node_id, conn_id).await;
}

#[derive(Debug, Deserialize)]
struct TerminalWsQuery {
    token: Option<String>,
    cols: Option<u16>,
    rows: Option<u16>,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum AdminTerminalCmd {
    Input { data_b64: String },
    Resize { cols: u16, rows: u16 },
}

async fn node_terminal_ws(
    State(state): State<AppState>,
    Path(id): Path<i64>,
    Query(query): Query<TerminalWsQuery>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Result<Response, AppError> {
    let token = query
        .token
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| {
            headers
                .get(header::AUTHORIZATION)
                .and_then(|v| v.to_str().ok())
                .and_then(|v| v.strip_prefix("Bearer "))
                .map(|s| s.trim().to_string())
        })
        .ok_or_else(|| AppError::unauthorized("缺少认证令牌"))?;

    auth::verify_jwt(&state.jwt_secret, &token)
        .map_err(|_| AppError::unauthorized("登录已过期，请重新登录"))?;

    let node = state
        .db
        .get_node(id)
        .await?
        .ok_or_else(|| AppError::not_found("节点不存在"))?;

    if node.disable_terminal || state.db.is_node_runtime_terminal_disabled(id).await? {
        return Err(AppError::forbidden(
            "该节点已启用「禁用远程 Web 终端」安全隔离 (DISABLE_TERMINAL)",
        ));
    }

    if !state.hub.is_node_connected(id).await {
        return Err(AppError::conflict(
            "节点当前未建立 WebSocket 连接（若刚升级面板，请先重新执行节点安装命令以升级节点端）",
        ));
    }

    let cols = query.cols.unwrap_or(100).clamp(20, 400);
    let rows = query.rows.unwrap_or(30).clamp(10, 200);
    Ok(ws.on_upgrade(move |socket| handle_admin_terminal_ws(socket, id, cols, rows, state)))
}

async fn handle_admin_terminal_ws(
    socket: WebSocket,
    node_id: i64,
    cols: u16,
    rows: u16,
    state: AppState,
) {
    let (mut sender, mut receiver) = socket.split();
    let session_id = uuid::Uuid::new_v4().to_string();
    let mut term_rx = state
        .hub
        .register_terminal(node_id, session_id.clone())
        .await;

    if !state
        .hub
        .send_to_node(
            node_id,
            WsServerMessage::TermOpen {
                session_id: session_id.clone(),
                cols,
                rows,
            },
        )
        .await
    {
        let _ = sender
            .send(Message::Text(
                json!({ "type": "closed", "reason": "无法向节点下发终端指令" })
                    .to_string()
                    .into(),
            ))
            .await;
        state.hub.unregister_terminal(&session_id).await;
        return;
    }

    let mut ping_tick = tokio::time::interval(Duration::from_secs(25));
    ping_tick.tick().await;

    loop {
        tokio::select! {
            node_msg = term_rx.recv() => {
                let Some(msg) = node_msg else { break; };
                match msg {
                    WsNodeMessage::TermOutput { data_b64, .. } => {
                        let text = json!({ "type": "output", "data_b64": data_b64 }).to_string();
                        if sender.send(Message::Text(text.into())).await.is_err() {
                            break;
                        }
                    }
                    WsNodeMessage::TermClosed { reason, .. } => {
                        let text = json!({ "type": "closed", "reason": reason }).to_string();
                        let _ = sender.send(Message::Text(text.into())).await;
                        break;
                    }
                    WsNodeMessage::DiagResult { .. }
                    | WsNodeMessage::LandingResult { .. }
                    | WsNodeMessage::TcpTuningResult { .. } => {}
                }
            }
            _ = ping_tick.tick() => {
                if sender.send(Message::Ping(vec![1].into())).await.is_err() {
                    break;
                }
            }
            client_msg = receiver.next() => {
                match client_msg {
                    Some(Ok(Message::Text(text))) => {
                        if let Ok(cmd) = serde_json::from_str::<AdminTerminalCmd>(&text) {
                            match cmd {
                                AdminTerminalCmd::Input { data_b64 } => {
                                    let _ = state.hub.send_to_node(
                                        node_id,
                                        WsServerMessage::TermInput {
                                            session_id: session_id.clone(),
                                            data_b64,
                                        },
                                    ).await;
                                }
                                AdminTerminalCmd::Resize { cols, rows } => {
                                    let _ = state.hub.send_to_node(
                                        node_id,
                                        WsServerMessage::TermResize {
                                            session_id: session_id.clone(),
                                            cols: cols.clamp(20, 400),
                                            rows: rows.clamp(10, 200),
                                        },
                                    ).await;
                                }
                            }
                        }
                    }
                    Some(Ok(Message::Ping(payload))) => {
                        if sender.send(Message::Pong(payload)).await.is_err() {
                            break;
                        }
                    }
                    Some(Ok(Message::Close(_))) | None => break,
                    Some(Err(_)) => break,
                    _ => {}
                }
            }
        }
    }

    state.hub.unregister_terminal(&session_id).await;
    let _ = state
        .hub
        .send_to_node(node_id, WsServerMessage::TermClose { session_id })
        .await;
}

// Keep Protocol import active even when unused directly in some builds
const _: Protocol = Protocol::Tcp;

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn login_throttle_locks_after_five_failures_and_clears_on_success() {
        let throttle = LoginThrottle::default();
        for _ in 0..4 {
            assert!(throttle.record_failure("1.2.3.4").await.is_none());
            assert!(throttle.check_locked("1.2.3.4").await.is_none());
        }
        assert_eq!(throttle.record_failure("1.2.3.4").await, Some(60));
        assert!(throttle.check_locked("1.2.3.4").await.is_some());

        throttle.clear("1.2.3.4").await;
        assert!(throttle.check_locked("1.2.3.4").await.is_none());
    }

    #[tokio::test]
    async fn site_settings_default_upsert_and_validation() {
        let db = Db::connect(":memory:").await.expect("in-memory db");
        let def = db.get_site_settings().await.expect("default settings");
        assert_eq!(def.site_title, "ConduitDeck");
        assert_eq!(def.logo_data_url, "");

        let valid = validate_site_settings(UpdateSiteSettingsRequest {
            site_title: "  My IX Console  ".to_string(),
            logo_data_url: "data:image/png;base64,iVBORw0KGgo=".to_string(),
        })
        .expect("valid png data url");
        let saved = db
            .upsert_site_settings(&valid.site_title, &valid.logo_data_url)
            .await
            .expect("upsert site settings");
        assert_eq!(saved.site_title, "My IX Console");
        assert_eq!(saved.logo_data_url, "data:image/png;base64,iVBORw0KGgo=");

        assert!(validate_site_settings(UpdateSiteSettingsRequest {
            site_title: "Test".to_string(),
            logo_data_url: "data:image/svg+xml;base64,PHN2Zz4=".to_string(),
        })
        .is_err());

        assert!(validate_site_settings(UpdateSiteSettingsRequest {
            site_title: "Test".to_string(),
            logo_data_url: "javascript:alert(1)".to_string(),
        })
        .is_err());
    }

    #[tokio::test]
    async fn node_ip_stack_persists_through_create_and_update() {
        let db = Db::connect(":memory:").await.expect("in-memory db");
        let created = db
            .create_node(
                &CreateNodeRequest {
                    name: "VMSilo-V6-JP".to_string(),
                    role: conduit_deck_shared::models::NodeRole::Relay,
                    ip_stack: conduit_deck_shared::models::IpStack::Ipv6,
                    public_ip: "240e:96c:7100::5f".to_string(),
                    private_ip: String::new(),
                    region: "JP".to_string(),
                    country: Some("JP".to_string()),
                    line_tag: String::new(),
                    port_range: "10000-60000".to_string(),
                    remark: String::new(),
                    is_po_intranet: false,
                    proxy_protocol: String::new(),
                    proxy_host: String::new(),
                    proxy_port: None,
                    proxy_username: String::new(),
                    proxy_password: String::new(),
                    disable_terminal: true,
                    traffic_quota_cycle: Default::default(),
                    traffic_limit_bytes: None,
                    traffic_count_mode: Default::default(),
                    traffic_reset_day: 1,
                    traffic_reset_month: 1,
                    initial_used_bytes: None,
                    blocked_protocols: None,
            landing_desired_protocols: Vec::new(),
            paired_ix_node_ids: None,
            tcp_tuning: None,
            edge_enabled: false,
            edge_region: None,
            edge_http_port: 80,
            edge_https_port: 443,
                },
                "tok-v6",
            )
            .await
            .expect("create v6 node");
        assert_eq!(created.ip_stack, conduit_deck_shared::models::IpStack::Ipv6);
        assert!(created.disable_terminal);

        let mut updated = created.clone();
        updated.ip_stack = conduit_deck_shared::models::IpStack::Dual;
        updated.disable_terminal = false;
        db.update_node_record(&updated)
            .await
            .expect("update dual node");
        let fetched = db.get_node(created.id).await.expect("get").unwrap();
        assert_eq!(fetched.ip_stack, conduit_deck_shared::models::IpStack::Dual);
        assert!(!fetched.disable_terminal);
    }

    #[test]
    fn builds_upgrade_scripts_respecting_role_ip_stack_proxy_and_disable_terminal() {
        let base_node = Node {
            id: 1,
            name: "Entry-V4".into(),
            role: NodeRole::Entry,
            ip_stack: IpStack::Ipv4,
            token: "tok-entry".into(),
            public_ip: "1.1.1.1".into(),
            private_ip: String::new(),
            region: "HK".into(),
            country: "HK".into(),
            line_tag: String::new(),
            port_range: "10000-60000".into(),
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
        };

        let s_entry = build_node_upgrade_script(&base_node, "https://conduit.example.com/");
        assert!(s_entry.contains("-u 'https://conduit.example.com' -t 'tok-entry' -s 'conduit-deck-entry'"));
        assert!(!s_entry.contains("--listen6"));
        assert!(!s_entry.contains("--proxy"));
        assert!(!s_entry.contains("--disable-terminal"));

        let mut exit_v6 = base_node.clone();
        exit_v6.role = NodeRole::Exit;
        exit_v6.ip_stack = IpStack::Ipv6;
        exit_v6.disable_terminal = true;
        exit_v6.token = "tok-v6".into();
        let s_v6 = build_node_upgrade_script(&exit_v6, "https://conduit.example.com");
        assert!(s_v6.contains("-s 'conduit-deck-exit' --listen \"\" --listen6 \"::\" --disable-terminal"));

        let mut relay_dual_po = base_node.clone();
        relay_dual_po.role = NodeRole::Relay;
        relay_dual_po.ip_stack = IpStack::Dual;
        relay_dual_po.is_po_intranet = true;
        relay_dual_po.proxy_protocol = "socks5".into();
        relay_dual_po.proxy_host = "10.0.0.2".into();
        relay_dual_po.proxy_port = Some(1080);
        relay_dual_po.proxy_username = "u".into();
        relay_dual_po.proxy_password = "p@s".into();
        let s_dual = build_node_upgrade_script(&relay_dual_po, "https://conduit.example.com");
        assert!(s_dual.contains("export CONTROL_PROXY='socks5h://u:p%40s@10.0.0.2:1080'"));
        assert!(s_dual.contains("curl -fsSL --proxy \"$CONTROL_PROXY\" 'https://conduit.example.com/install.sh'"));
        assert!(s_dual.contains("-s 'conduit-deck-relay' --proxy \"$CONTROL_PROXY\" --listen \"0.0.0.0\" --listen6 \"::\""));

        let mut overseas = base_node;
        overseas.role = NodeRole::OverseasDirect;
        overseas.token = "tok-od".into();
        let s_od = build_node_upgrade_script(&overseas, "https://conduit.example.com");
        assert!(s_od.contains("-t 'tok-od' -s 'conduit-deck-overseas-direct'"));
    }

    #[test]
    fn normalizes_looking_glass_targets_across_ipv4_ipv6_and_domains() {
        assert_eq!(
            normalize_looking_glass_target("1.1.1.1:8443", None).unwrap(),
            "1.1.1.1:8443"
        );
        assert_eq!(
            normalize_looking_glass_target("1.1.1.1", Some(443)).unwrap(),
            "1.1.1.1:443"
        );
        assert_eq!(
            normalize_looking_glass_target("2606:4700:4700::1111", Some(53)).unwrap(),
            "[2606:4700:4700::1111]:53"
        );
        assert_eq!(
            normalize_looking_glass_target("[2606:4700:4700::1111]:853", None).unwrap(),
            "[2606:4700:4700::1111]:853"
        );
        assert_eq!(
            normalize_looking_glass_target("hk.example.com", None).unwrap(),
            "hk.example.com:443"
        );
        assert!(normalize_looking_glass_target("https://1.1.1.1", None).is_err());
        assert!(normalize_looking_glass_target("1.1.1.1:0", None).is_err());
        assert!(normalize_looking_glass_target("", None).is_err());
    }

    #[tokio::test]
    async fn batch_create_and_batch_operations_assign_unique_ports_switch_nodes_and_replace_targets() {
        use conduit_deck_shared::models::{
            LoadBalanceStrategy, ProxyProtocolVersion, RuleGroup,
        };

        let db = Db::connect(":memory:").await.expect("in-memory db");
        let notifier = TelegramNotifier::new(db.clone());
        let state = AppState {
            db: db.clone(),
            hub: WsHub::new(),
            jwt_secret: "test-secret".into(),
            revision: Arc::new(AtomicU64::new(1)),
            login_throttle: LoginThrottle::default(),
            install_script_path: PathBuf::from("scripts/install-node.sh"),
            ss_rust_script_path: PathBuf::from("scripts/ss-rust.sh"),
            telemetry: TrafficTelemetry::new(),
            notifier,
            landing_jobs: Arc::new(RwLock::new(HashMap::new())),
            landing_auto_deploying: Arc::new(Mutex::new(HashSet::new())),
        };

        let mk_node = |name: &str, role: NodeRole, pub_ip: &str, priv_ip: &str, range: &str| CreateNodeRequest {
            name: name.to_string(),
            role,
            ip_stack: IpStack::Ipv4,
            public_ip: pub_ip.to_string(),
            private_ip: priv_ip.to_string(),
            region: "HK".to_string(),
            country: None,
            line_tag: "IX".to_string(),
            port_range: range.to_string(),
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
            initial_used_bytes: None,
            blocked_protocols: None,
            landing_desired_protocols: Vec::new(),
            paired_ix_node_ids: None,
            tcp_tuning: None,
            edge_enabled: false,
            edge_region: None,
            edge_http_port: 80,
            edge_https_port: 443,
        };

        let entry1 = db.create_node(&mk_node("Entry-1", NodeRole::Entry, "1.1.1.1", "10.0.0.1", "20000-20005"), "t1").await.unwrap();
        let entry2 = db.create_node(&mk_node("Entry-2", NodeRole::Entry, "1.1.1.2", "10.0.0.2", "20000-20005"), "t2").await.unwrap();
        let exit1 = db.create_node(&mk_node("Exit-1", NodeRole::Exit, "2.2.2.1", "10.0.1.1", "30000-30005"), "t3").await.unwrap();
        let exit2 = db.create_node(&mk_node("Exit-2", NodeRole::Exit, "2.2.2.2", "10.0.1.2", "30000-30005"), "t4").await.unwrap();

        let mk_req = |name: &str, host: &str, port: u16| CreateRuleRequest {
            name: name.to_string(),
            enabled: true,
            mode: RuleMode::IxChain,
            protocol: Protocol::Tcp,
            entry_node_id: entry1.id,
            listen_port: Some(0), // 0 triggers collision-free auto assignment
            entry_outbound_ip: Some("10.0.0.1".into()),
            exit_node_id: Some(exit1.id),
            ix_port: None,
            exit_outbound_ip: Some("2.2.2.1".into()),
            egress_node_id: None,
            egress_port: None,
            egress_outbound_ip: None,
            egress_proxy_protocol: false,
            entry_hops: Vec::new(),
            exit_hops: Vec::new(),
            ix_load_balance_strategy: LoadBalanceStrategy::First,
            egress_stages: Vec::new(),
            targets: vec![RuleTarget {
                host: host.to_string(),
                port,
                enabled: true,
                landing_node_id: None,
                landing_protocol: None,
            }],
            load_balance_strategy: LoadBalanceStrategy::First,
            proxy_protocol_send: ProxyProtocolVersion::Off,
            ix_proxy_protocol: false,
            rule_group: RuleGroup::DedicatedOnly,
            remark: String::new(),
        };

        let batch_created = batch_create_rules_internal(
            &state,
            vec![
                mk_req("R1", "45.1.1.1", 443),
                mk_req("R2", "45.1.1.1", 8443),
                mk_req("R3", "45.1.1.2", 443),
            ],
        )
        .await
        .expect("batch create 3 rules");

        assert_eq!(batch_created.created_count, 3);
        let listen_ports: HashSet<u16> = batch_created.rules.iter().map(|r| r.listen_port).collect();
        let ix_ports: HashSet<u16> = batch_created.rules.iter().filter_map(|r| r.ix_port).collect();
        assert_eq!(listen_ports.len(), 3, "all 3 auto-assigned listen ports must be unique");
        assert_eq!(ix_ports.len(), 3, "all 3 auto-assigned ix ports must be unique");
        assert_eq!(state.current_revision(), 2, "batch create bumps revision once");

        let ids: Vec<i64> = batch_created.rules.iter().map(|r| r.id).collect();

        // Batch switch nodes: Entry-1 -> Entry-2, Exit-1 -> Exit-2 (clears old NIC IPs automatically)
        let switched = batch_rule_operation_internal(
            &state,
            BatchRuleOperationRequest {
                rule_ids: ids.clone(),
                action: BatchRuleAction::SwitchNodes {
                    entry_node_id: Some(entry2.id),
                    entry_outbound_ip: None,
                    exit_node_id: Some(Some(exit2.id)),
                    exit_outbound_ip: Some(Some("2.2.2.2".into())),
                    egress_node_id: None,
                    egress_outbound_ip: None,
                    reassign_listen_port_on_conflict: false,
                },
            },
        )
        .await
        .expect("batch switch nodes");
        assert_eq!(switched.affected_count, 3);
        assert!(switched.rules.iter().all(|r| r.entry_node_id == entry2.id && r.entry_outbound_ip.is_none()));
        assert!(switched.rules.iter().all(|r| r.exit_node_id == Some(exit2.id) && r.exit_outbound_ip.as_deref() == Some("2.2.2.2")));

        // Batch replace targets + append backup + set failover
        let replaced = batch_rule_operation_internal(
            &state,
            BatchRuleOperationRequest {
                rule_ids: ids.clone(),
                action: BatchRuleAction::ReplaceTargets {
                    search_host: "45.1.1.1".into(),
                    replace_host: "99.9.9.9".into(),
                    replace_port: None,
                    append_target: Some(RuleTarget {
                        host: "100.1.1.1".into(),
                        port: 443,
                        enabled: true,
                        landing_node_id: None,
                        landing_protocol: None,
                    }),
                    set_strategy: Some(LoadBalanceStrategy::Failover),
                },
            },
        )
        .await
        .expect("batch replace targets");
        assert_eq!(replaced.rules[0].targets[0].host, "99.9.9.9");
        assert_eq!(replaced.rules[0].targets[0].port, 443);
        assert_eq!(replaced.rules[1].targets[0].host, "99.9.9.9");
        assert_eq!(replaced.rules[1].targets[0].port, 8443);
        assert_eq!(replaced.rules[2].targets[0].host, "45.1.1.2");
        assert!(replaced.rules.iter().all(|r| r.targets.len() == 2 && r.load_balance_strategy == LoadBalanceStrategy::Failover));

        // Batch delete
        let deleted = batch_rule_operation_internal(
            &state,
            BatchRuleOperationRequest {
                rule_ids: ids,
                action: BatchRuleAction::Delete,
            },
        )
        .await
        .expect("batch delete");
        assert_eq!(deleted.affected_count, 3);
        assert!(db.list_rules().await.unwrap().is_empty());
    }

    #[test]
    fn validates_and_normalizes_node_quota_fields() {
        use conduit_deck_shared::models::TrafficQuotaCycle;

        let mut limit = Some(1_000);
        let mut day = 0;
        let mut month = 0;
        validate_and_normalize_node_quota(QuotaFields {
            cycle: TrafficQuotaCycle::Unlimited,
            limit_bytes: &mut limit,
            reset_day: &mut day,
            reset_month: &mut month,
        })
        .expect("unlimited clears limit and clamps dates");
        assert_eq!(limit, None);
        assert_eq!(day, 1);
        assert_eq!(month, 1);

        let mut bad_limit = Some(0);
        let mut d15 = 15;
        let mut m1 = 1;
        assert!(validate_and_normalize_node_quota(QuotaFields {
            cycle: TrafficQuotaCycle::Monthly,
            limit_bytes: &mut bad_limit,
            reset_day: &mut d15,
            reset_month: &mut m1,
        })
        .is_err());

        let mut bad_day = 32;
        let mut ok_limit = Some(1024);
        assert!(validate_and_normalize_node_quota(QuotaFields {
            cycle: TrafficQuotaCycle::Monthly,
            limit_bytes: &mut ok_limit,
            reset_day: &mut bad_day,
            reset_month: &mut m1,
        })
        .is_err());

        let mut bad_month = 13;
        assert!(validate_and_normalize_node_quota(QuotaFields {
            cycle: TrafficQuotaCycle::Yearly,
            limit_bytes: &mut ok_limit,
            reset_day: &mut d15,
            reset_month: &mut bad_month,
        })
        .is_err());
    }

    #[tokio::test]
    async fn node_quota_persists_tracks_nic_fallback_rollover_and_calibration() {
        use chrono::NaiveDate;
        use conduit_deck_shared::models::{TrafficCountMode, TrafficQuotaCycle};

        let db = Db::connect(":memory:").await.expect("in-memory db");
        let created = db
            .create_node(
                &CreateNodeRequest {
                    name: "VPS-Billing-15".into(),
                    role: NodeRole::Entry,
                    ip_stack: IpStack::Ipv4,
                    public_ip: "1.2.3.4".into(),
                    private_ip: String::new(),
                    region: "JP".into(),
                    country: None,
                    line_tag: String::new(),
                    port_range: "10000-60000".into(),
                    remark: String::new(),
                    is_po_intranet: false,
                    proxy_protocol: String::new(),
                    proxy_host: String::new(),
                    proxy_port: None,
                    proxy_username: String::new(),
                    proxy_password: String::new(),
                    disable_terminal: false,
                    traffic_quota_cycle: TrafficQuotaCycle::Monthly,
                    traffic_limit_bytes: Some(1_000),
                    traffic_count_mode: TrafficCountMode::Outbound,
                    traffic_reset_day: 15,
                    traffic_reset_month: 1,
                    initial_used_bytes: None,
                    blocked_protocols: None,
            landing_desired_protocols: Vec::new(),
            paired_ix_node_ids: None,
            tcp_tuning: None,
            edge_enabled: false,
            edge_region: None,
            edge_http_port: 80,
            edge_https_port: 443,
                },
                "tok-q",
            )
            .await
            .expect("create quota node");

        assert_eq!(created.traffic_quota_cycle, TrafficQuotaCycle::Monthly);
        assert_eq!(created.traffic_limit_bytes, Some(1_000));
        assert_eq!(created.traffic_count_mode, TrafficCountMode::Outbound);
        assert_eq!(created.traffic_reset_day, 15);

        let d1 = NaiveDate::from_ymd_opt(2025, 4, 20).unwrap();
        // Legacy fallback sample first
        db.record_node_traffic_delta_on_date(&created, d1, 100, 100, "forward_fallback")
            .await
            .unwrap();
        // Upgraded NIC sample later upgrades source to "nic" without reverting
        db.record_node_traffic_delta_on_date(&created, d1, 200, 300, "nic")
            .await
            .unwrap();
        db.record_node_traffic_delta_on_date(&created, d1, 50, 50, "forward_fallback")
            .await
            .unwrap();

        let views_c1 = db.list_node_views_on_date(d1).await.unwrap();
        let q1 = &views_c1[0].traffic_quota;
        assert_eq!(q1.source, "nic");
        assert_eq!(q1.rx_bytes, 350);
        assert_eq!(q1.tx_bytes, 450);
        assert_eq!(q1.used_bytes, 450); // Outbound counts TX only
        assert!((q1.usage_pct.unwrap() - 45.0).abs() < 1e-6);
        assert_eq!(q1.cycle_start.as_deref(), Some("2025-04-15"));
        assert_eq!(q1.cycle_end.as_deref(), Some("2025-05-15"));

        // Calibrate used bytes to 800 (450 + offset 350 = 800)
        db.set_node_cycle_used_bytes_on_date(&created, d1, 800)
            .await
            .unwrap();
        let views_cal = db.list_node_views_on_date(d1).await.unwrap();
        assert_eq!(views_cal[0].traffic_quota.used_bytes, 800);
        assert_eq!(views_cal[0].traffic_quota.offset_bytes, 350);

        // Next billing cycle automatically starts at 0
        let d2 = NaiveDate::from_ymd_opt(2025, 5, 15).unwrap();
        let views_c2 = db.list_node_views_on_date(d2).await.unwrap();
        assert_eq!(views_c2[0].traffic_quota.used_bytes, 0);
        assert_eq!(views_c2[0].traffic_quota.cycle_start.as_deref(), Some("2025-05-15"));
        assert_eq!(views_c2[0].traffic_quota.cycle_end.as_deref(), Some("2025-06-15"));

        // Reset calibration to 0 on cycle 1
        db.set_node_cycle_used_bytes_on_date(&created, d1, 0)
            .await
            .unwrap();
        let views_zero = db.list_node_views_on_date(d1).await.unwrap();
        assert_eq!(views_zero[0].traffic_quota.used_bytes, 0);
        assert_eq!(views_zero[0].traffic_quota.rx_bytes, 0);
        assert_eq!(views_zero[0].traffic_quota.tx_bytes, 0);
    }

    #[tokio::test]
    async fn telegram_settings_migrates_legacy_rows_and_preserves_runtime_state() {
        let db = Db::connect(":memory:").await.expect("in-memory db");

        // Simulate a legacy row where report_times_json is '[]' and report_hour = 7
        sqlx::query(
            "INSERT INTO telegram_settings (
                id, enabled, bot_token, chat_id, report_frequency, report_hour,
                report_interval_hours, report_times_json
             ) VALUES (1, 1, '12345:abc', '999', 'daily', 7, 12, '[]')",
        )
        .execute(db.pool())
        .await
        .expect("insert legacy telegram row");

        let migrated = db.get_telegram_settings().await.expect("get migrated settings");
        assert_eq!(migrated.report_times, vec!["07:00"]);

        // Persist runtime report tracking state
        db.save_telegram_report_state(&["2026-12-06@07:00".to_string()], 987_654)
            .await
            .expect("save report runtime state");

        let with_state = db.get_telegram_settings().await.expect("get with runtime state");
        assert_eq!(with_state.sent_report_slots, vec!["2026-12-06@07:00"]);
        assert_eq!(with_state.last_report_total_bytes, Some(987_654));

        // Saving user settings with 4 custom report_times updates config AND preserves runtime state
        let mut updated_cfg = with_state.clone();
        updated_cfg.report_times = vec![
            "08:15".to_string(),
            "12:30".to_string(),
            "18:45".to_string(),
            "22:00".to_string(),
        ];
        db.save_telegram_settings(&updated_cfg)
            .await
            .expect("save 4 custom times");

        let after_save = db.get_telegram_settings().await.expect("get after config save");
        assert_eq!(
            after_save.report_times,
            vec!["08:15", "12:30", "18:45", "22:00"]
        );
        assert_eq!(after_save.sent_report_slots, vec!["2026-12-06@07:00"]);
        assert_eq!(after_save.last_report_total_bytes, Some(987_654));

        // Also test update_telegram_settings handler validation (>4 slots rejected, 4 unsorted accepted)
        let state = AppState {
            db: db.clone(),
            hub: WsHub::new(),
            jwt_secret: "test-secret".into(),
            revision: Arc::new(AtomicU64::new(1)),
            login_throttle: LoginThrottle::default(),
            install_script_path: PathBuf::from("scripts/install-node.sh"),
            ss_rust_script_path: PathBuf::from("scripts/ss-rust.sh"),
            telemetry: TrafficTelemetry::new(),
            notifier: TelegramNotifier::new(db.clone()),
            landing_jobs: Arc::new(RwLock::new(HashMap::new())),
            landing_auto_deploying: Arc::new(Mutex::new(HashSet::new())),
        };

        let too_many_req = UpdateTelegramSettingsRequest {
            enabled: true,
            bot_token: None,
            clear_bot_token: false,
            chat_id: "999".to_string(),
            timezone_offset_hours: 8,
            schedule_enabled: true,
            active_start_hour: 8,
            active_end_hour: 23,
            notify_offline: true,
            notify_recovery: true,
            offline_threshold_secs: 60,
            alert_cooldown_mins: 60,
            notify_listener_error: true,
            notify_daily_report: true,
            report_frequency: "daily".to_string(),
            report_hour: 8,
            report_interval_hours: 12,
            report_times: Some(vec![
                "08:00".into(),
                "10:00".into(),
                "12:00".into(),
                "16:00".into(),
                "20:00".into(),
            ]),
            notify_traffic_spike: false,
            traffic_spike_gb: 50,
        };
        assert!(
            update_telegram_settings(AdminAuth, State(state.clone()), Json(too_many_req))
                .await
                .is_err()
        );

        let valid_req = UpdateTelegramSettingsRequest {
            enabled: true,
            bot_token: None,
            clear_bot_token: false,
            chat_id: "999".to_string(),
            timezone_offset_hours: 8,
            schedule_enabled: true,
            active_start_hour: 8,
            active_end_hour: 23,
            notify_offline: true,
            notify_recovery: true,
            offline_threshold_secs: 60,
            alert_cooldown_mins: 60,
            notify_listener_error: true,
            notify_daily_report: true,
            report_frequency: "daily".to_string(),
            report_hour: 22,
            report_interval_hours: 12,
            report_times: Some(vec![
                "22:10".into(),
                "9:05".into(),
                "14:20".into(),
            ]),
            notify_traffic_spike: false,
            traffic_spike_gb: 50,
        };
        let view = update_telegram_settings(AdminAuth, State(state), Json(valid_req))
            .await
            .expect("update telegram settings")
            .0;
        assert_eq!(view.report_times, vec!["09:05", "14:20", "22:10"]);
        let preserved = db.get_telegram_settings().await.unwrap();
        assert_eq!(preserved.sent_report_slots, vec!["2026-12-06@07:00"]);
        assert_eq!(preserved.last_report_total_bytes, Some(987_654));
    }

    #[tokio::test]
    async fn node_report_records_multi_hop_latencies_and_latency_history_handler_filters() {
        use conduit_deck_shared::models::{LoadBalanceStrategy, ProxyProtocolVersion, RuleGroup};
        use conduit_deck_shared::protocol::RuleLatencyReport;

        let db = Db::connect(":memory:").await.expect("in-memory db");
        let notifier = TelegramNotifier::new(db.clone());
        let state = AppState {
            db: db.clone(),
            hub: WsHub::new(),
            jwt_secret: "test-secret".into(),
            revision: Arc::new(AtomicU64::new(1)),
            login_throttle: LoginThrottle::default(),
            install_script_path: PathBuf::from("scripts/install-node.sh"),
            ss_rust_script_path: PathBuf::from("scripts/ss-rust.sh"),
            telemetry: TrafficTelemetry::new(),
            notifier,
            landing_jobs: Arc::new(RwLock::new(HashMap::new())),
            landing_auto_deploying: Arc::new(Mutex::new(HashSet::new())),
        };

        let mk_node = |name: &str, role: NodeRole, pub_ip: &str, priv_ip: &str| CreateNodeRequest {
            name: name.to_string(),
            role,
            ip_stack: IpStack::Ipv4,
            public_ip: pub_ip.to_string(),
            private_ip: priv_ip.to_string(),
            region: "HK".to_string(),
            country: None,
            line_tag: "IX".to_string(),
            port_range: "10000-60000".to_string(),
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
            initial_used_bytes: None,
            blocked_protocols: None,
            landing_desired_protocols: Vec::new(),
            paired_ix_node_ids: None,
            tcp_tuning: None,
            edge_enabled: false,
            edge_region: None,
            edge_http_port: 80,
            edge_https_port: 443,
        };

        let entry = db
            .create_node(&mk_node("Entry", NodeRole::Entry, "1.1.1.1", ""), "t-entry")
            .await
            .unwrap();
        let exit = db
            .create_node(&mk_node("Exit", NodeRole::Exit, "2.2.2.2", "10.0.1.2"), "t-exit")
            .await
            .unwrap();
        let egress = db
            .create_node(&mk_node("Egress", NodeRole::Egress, "3.3.3.3", ""), "t-egress")
            .await
            .unwrap();

        let tcp_rule = db
            .create_rule(
                &CreateRuleRequest {
                    name: "IX-3Hop".into(),
                    enabled: true,
                    mode: RuleMode::IxChain,
                    protocol: Protocol::TcpUdp,
                    entry_node_id: entry.id,
                    listen_port: Some(10001),
                    entry_outbound_ip: None,
                    exit_node_id: Some(exit.id),
                    ix_port: Some(20001),
                    exit_outbound_ip: None,
                    egress_node_id: Some(egress.id),
                    egress_port: Some(30001),
                    egress_outbound_ip: None,
                    egress_proxy_protocol: false,
                    entry_hops: Vec::new(),
                    exit_hops: Vec::new(),
                    ix_load_balance_strategy: LoadBalanceStrategy::First,
                    egress_stages: Vec::new(),
                    targets: vec![RuleTarget {
                        host: "9.9.9.9".into(),
                        port: 443,
                        enabled: true,
                        landing_node_id: None,
                        landing_protocol: None,
                    }],
                    load_balance_strategy: LoadBalanceStrategy::First,
                    proxy_protocol_send: ProxyProtocolVersion::Off,
                    ix_proxy_protocol: false,
                    rule_group: RuleGroup::DedicatedOnly,
                    remark: String::new(),
                },
                10001,
                Some(20001),
                Some(30001),
            )
            .await
            .unwrap();

        let udp_rule = db
            .create_rule(
                &CreateRuleRequest {
                    name: "Pure-UDP".into(),
                    enabled: true,
                    mode: RuleMode::Direct,
                    protocol: Protocol::Udp,
                    entry_node_id: entry.id,
                    listen_port: Some(10002),
                    entry_outbound_ip: None,
                    exit_node_id: None,
                    ix_port: None,
                    exit_outbound_ip: None,
                    egress_node_id: None,
                    egress_port: None,
                    egress_outbound_ip: None,
                    egress_proxy_protocol: false,
                    entry_hops: Vec::new(),
                    exit_hops: Vec::new(),
                    ix_load_balance_strategy: LoadBalanceStrategy::First,
                    egress_stages: Vec::new(),
                    targets: vec![RuleTarget {
                        host: "8.8.4.4".into(),
                        port: 53,
                        enabled: true,
                        landing_node_id: None,
                        landing_protocol: None,
                    }],
                    load_balance_strategy: LoadBalanceStrategy::First,
                    proxy_protocol_send: ProxyProtocolVersion::Off,
                    ix_proxy_protocol: false,
                    rule_group: RuleGroup::DnsRelay,
                    remark: String::new(),
                },
                10002,
                None,
                None,
            )
            .await
            .unwrap();

        let mk_report = |latencies: Vec<RuleLatencyReport>| NodeStatusReport {
            node_version: "1.2.0".into(),
            cpu_usage: 5.0,
            mem_usage: 20.0,
            active_connections: 1,
            uptime_secs: 100,
            interfaces: vec![],
            listener_errors: vec![],
            traffic: vec![],
            occupied_tcp_ports: vec![],
            occupied_udp_ports: vec![],
            rule_latencies: latencies,
            security_health: None,
            terminal_disabled: false,
            applied_revision: Some(1),
            nic_rx_delta: None,
            nic_tx_delta: None,
            landing_protocols: Vec::new(),
            tcp_state: None,
            flow_snapshot: None,
            edge_status: None,
        };

        let _ = node_report(
            NodeAuth(entry.clone()),
            State(state.clone()),
            Json(mk_report(vec![
                RuleLatencyReport {
                    rule_id: tcp_rule.id,
                    target: "10.0.1.2:20001".into(),
                    last_ms: Some(11.1),
                    avg_ms: Some(11.5),
                    samples: 10,
                    loss_pct: 0.0,
                },
                RuleLatencyReport {
                    rule_id: udp_rule.id,
                    target: "8.8.4.4:53".into(),
                    last_ms: Some(9.0),
                    avg_ms: Some(9.0),
                    samples: 10,
                    loss_pct: 0.0,
                },
            ])),
        )
        .await
        .expect("entry node_report");

        let _ = node_report(
            NodeAuth(exit.clone()),
            State(state.clone()),
            Json(mk_report(vec![RuleLatencyReport {
                rule_id: tcp_rule.id,
                target: "3.3.3.3:30001".into(),
                last_ms: Some(25.0),
                avg_ms: Some(26.2),
                samples: 10,
                loss_pct: 0.0,
            }])),
        )
        .await
        .expect("exit node_report");

        let _ = node_report(
            NodeAuth(egress.clone()),
            State(state.clone()),
            Json(mk_report(vec![RuleLatencyReport {
                rule_id: tcp_rule.id,
                target: "9.9.9.9:443".into(),
                last_ms: Some(4.2),
                avg_ms: Some(4.4),
                samples: 10,
                loss_pct: 0.0,
            }])),
        )
        .await
        .expect("egress node_report");

        let ov = build_overview_response(&state).await.expect("overview");
        assert_eq!(ov.rule_latencies.len(), 1);
        assert_eq!(ov.rule_latencies[0].rule_id, tcp_rule.id);
        assert_eq!(ov.rule_latencies[0].target, "10.0.1.2:20001");

        assert_eq!(ov.hop_latencies.len(), 3);
        assert_eq!(
            ov.hop_latencies
                .iter()
                .map(|h| (h.node_id, h.target.as_str()))
                .collect::<Vec<_>>(),
            vec![
                (entry.id, "10.0.1.2:20001"),
                (exit.id, "3.3.3.3:30001"),
                (egress.id, "9.9.9.9:443"),
            ]
        );

        let hist_all = latency_history(
            AdminAuth,
            State(state.clone()),
            Query(LatencyHistoryQuery {
                window_secs: Some(600),
                rule_id: Some(tcp_rule.id),
                node_id: None,
            }),
        )
        .await
        .0;
        assert_eq!(hist_all.series.len(), 3);

        let hist_exit = latency_history(
            AdminAuth,
            State(state),
            Query(LatencyHistoryQuery {
                window_secs: Some(600),
                rule_id: Some(tcp_rule.id),
                node_id: Some(exit.id),
            }),
        )
        .await
        .0;
        assert_eq!(hist_exit.series.len(), 1);
        assert_eq!(hist_exit.series[0].node_id, exit.id);
        assert_eq!(hist_exit.series[0].target, "3.3.3.3:30001");
    }

    fn drain_config_changed(rx: &mut tokio::sync::mpsc::UnboundedReceiver<WsServerMessage>) -> usize {
        let mut count = 0;
        while let Ok(msg) = rx.try_recv() {
            if matches!(msg, WsServerMessage::ConfigChanged) {
                count += 1;
            }
        }
        count
    }

    #[tokio::test]
    async fn multi_hop_create_update_toggle_delete_assigns_ports_syncs_scalars_and_notifies_all_nodes() {
        use conduit_deck_shared::models::{
            LoadBalanceStrategy, ProxyProtocolVersion, RuleGroup, RuleHopEndpoint, RuleHopStage,
        };

        let db = Db::connect(":memory:").await.unwrap();
        let state = AppState {
            db: db.clone(),
            hub: WsHub::new(),
            jwt_secret: "test-secret".into(),
            revision: Arc::new(AtomicU64::new(1)),
            login_throttle: LoginThrottle::default(),
            install_script_path: PathBuf::from("scripts/install-node.sh"),
            ss_rust_script_path: PathBuf::from("scripts/ss-rust.sh"),
            telemetry: TrafficTelemetry::new(),
            notifier: TelegramNotifier::new(db.clone()),
            landing_jobs: Arc::new(RwLock::new(HashMap::new())),
            landing_auto_deploying: Arc::new(Mutex::new(HashSet::new())),
        };

        let mk_node = |name: &str, role: NodeRole, pub_ip: &str, priv_ip: &str, pr: &str| {
            CreateNodeRequest {
                name: name.to_string(),
                role,
                ip_stack: IpStack::Ipv4,
                public_ip: pub_ip.to_string(),
                private_ip: priv_ip.to_string(),
                region: "HK".to_string(),
                country: None,
                line_tag: "IX".to_string(),
                port_range: pr.to_string(),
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
                initial_used_bytes: None,
                blocked_protocols: None,
            landing_desired_protocols: Vec::new(),
            paired_ix_node_ids: None,
            tcp_tuning: None,
            edge_enabled: false,
            edge_region: None,
            edge_http_port: 80,
            edge_https_port: 443,
            }
        };

        let e1 = db.create_node(&mk_node("E1", NodeRole::Entry, "1.1.1.1", "", "10000-10020"), "te1").await.unwrap();
        let e2 = db.create_node(&mk_node("E2", NodeRole::Entry, "1.1.1.2", "", "10050-10070"), "te2").await.unwrap();
        let x1 = db.create_node(&mk_node("X1", NodeRole::Exit, "2.2.2.1", "10.0.1.1", "20000-20020"), "tx1").await.unwrap();
        let x2 = db.create_node(&mk_node("X2", NodeRole::Exit, "2.2.2.2", "10.0.1.2", "20050-20070"), "tx2").await.unwrap();
        let g1a = db.create_node(&mk_node("G1A", NodeRole::Egress, "3.3.3.1", "", "30000-30020"), "tg1a").await.unwrap();
        let g1b = db.create_node(&mk_node("G1B", NodeRole::Egress, "3.3.3.2", "", "30050-30070"), "tg1b").await.unwrap();
        let g2 = db.create_node(&mk_node("G2", NodeRole::Egress, "4.4.4.1", "", "40000-40020"), "tg2").await.unwrap();
        let spare = db.create_node(&mk_node("Spare", NodeRole::Egress, "5.5.5.1", "", "50000-50020"), "tspare").await.unwrap();

        let mut rx_e1 = state.hub.register(e1.id).await.1;
        let mut rx_e2 = state.hub.register(e2.id).await.1;
        let mut rx_x1 = state.hub.register(x1.id).await.1;
        let mut rx_x2 = state.hub.register(x2.id).await.1;
        let mut rx_g1a = state.hub.register(g1a.id).await.1;
        let mut rx_g1b = state.hub.register(g1b.id).await.1;
        let mut rx_g2 = state.hub.register(g2.id).await.1;
        let mut rx_spare = state.hub.register(spare.id).await.1;

        let created = create_rule_internal(
            &state,
            CreateRuleRequest {
                name: "4-Stage-LB".into(),
                enabled: true,
                mode: RuleMode::IxChain,
                protocol: Protocol::TcpUdp,
                entry_node_id: e1.id,
                listen_port: None,
                entry_outbound_ip: None,
                exit_node_id: Some(x1.id),
                ix_port: None,
                exit_outbound_ip: None,
                egress_node_id: None,
                egress_port: None,
                egress_outbound_ip: None,
                egress_proxy_protocol: false,
                entry_hops: vec![
                    RuleHopEndpoint { node_id: e1.id, port: 0, outbound_ip: None, enabled: true },
                    RuleHopEndpoint { node_id: e2.id, port: 0, outbound_ip: None, enabled: true },
                ],
                exit_hops: vec![
                    RuleHopEndpoint { node_id: x1.id, port: 0, outbound_ip: None, enabled: true },
                    RuleHopEndpoint { node_id: x2.id, port: 0, outbound_ip: None, enabled: true },
                ],
                ix_load_balance_strategy: LoadBalanceStrategy::RoundRobin,
                egress_stages: vec![
                    RuleHopStage {
                        nodes: vec![
                            RuleHopEndpoint { node_id: g1a.id, port: 0, outbound_ip: None, enabled: true },
                            RuleHopEndpoint { node_id: g1b.id, port: 0, outbound_ip: None, enabled: true },
                        ],
                        load_balance_strategy: LoadBalanceStrategy::Failover,
                        proxy_protocol: true,
                    },
                    RuleHopStage {
                        nodes: vec![RuleHopEndpoint {
                            node_id: g2.id,
                            port: 0,
                            outbound_ip: None,
                            enabled: true,
                        }],
                        load_balance_strategy: LoadBalanceStrategy::First,
                        proxy_protocol: false,
                    },
                ],
                targets: vec![
                    RuleTarget { host: "9.9.9.9".into(), port: 443, enabled: true, landing_node_id: None, landing_protocol: None },
                    RuleTarget { host: "8.8.8.8".into(), port: 443, enabled: true, landing_node_id: None, landing_protocol: None },
                ],
                load_balance_strategy: LoadBalanceStrategy::RoundRobin,
                proxy_protocol_send: ProxyProtocolVersion::V2,
                ix_proxy_protocol: true,
                rule_group: RuleGroup::default(),
                remark: String::new(),
            },
        )
        .await
        .expect("create 4-stage rule");

        // Distinct per-node auto-assigned ports & synchronized legacy primary scalars
        assert_eq!(created.entry_hops.len(), 2);
        assert!((10000..=10020).contains(&created.entry_hops[0].port));
        assert!((10050..=10070).contains(&created.entry_hops[1].port));
        assert_eq!(created.entry_node_id, e1.id);
        assert_eq!(created.listen_port, created.entry_hops[0].port);

        assert_eq!(created.exit_hops.len(), 2);
        assert!((20000..=20020).contains(&created.exit_hops[0].port));
        assert!((20050..=20070).contains(&created.exit_hops[1].port));
        assert_eq!(created.exit_node_id, Some(x1.id));
        assert_eq!(created.ix_port, Some(created.exit_hops[0].port));

        assert_eq!(created.egress_stages.len(), 2);
        assert!((30000..=30020).contains(&created.egress_stages[0].nodes[0].port));
        assert!((30050..=30070).contains(&created.egress_stages[0].nodes[1].port));
        assert!((40000..=40020).contains(&created.egress_stages[1].nodes[0].port));
        assert_eq!(created.egress_node_id, Some(g1a.id));
        assert_eq!(created.egress_port, Some(created.egress_stages[0].nodes[0].port));
        assert!(created.egress_proxy_protocol);

        // Every participating node was notified; spare was not
        for rx in [&mut rx_e1, &mut rx_e2, &mut rx_x1, &mut rx_x2, &mut rx_g1a, &mut rx_g1b, &mut rx_g2] {
            assert_eq!(drain_config_changed(rx), 1);
        }
        assert_eq!(drain_config_changed(&mut rx_spare), 0);

        // Update rule: drop x2 & g2, add spare to stage 2 -> removed & added & kept nodes all get ConfigChanged
        let updated = update_rule_internal(
            &state,
            created.id,
            UpdateRuleRequest {
                name: None,
                enabled: None,
                mode: None,
                protocol: None,
                entry_node_id: None,
                listen_port: None,
                entry_outbound_ip: None,
                exit_node_id: None,
                ix_port: None,
                exit_outbound_ip: None,
                egress_node_id: None,
                egress_port: None,
                egress_outbound_ip: None,
                egress_proxy_protocol: None,
                entry_hops: None,
                exit_hops: Some(vec![RuleHopEndpoint {
                    node_id: x1.id,
                    port: created.exit_hops[0].port,
                    outbound_ip: None,
                    enabled: true,
                }]),
                ix_load_balance_strategy: Some(LoadBalanceStrategy::Failover),
                egress_stages: Some(vec![
                    RuleHopStage {
                        nodes: vec![
                            RuleHopEndpoint {
                                node_id: g1a.id,
                                port: created.egress_stages[0].nodes[0].port,
                                outbound_ip: None,
                                enabled: true,
                            },
                            RuleHopEndpoint {
                                node_id: g1b.id,
                                port: created.egress_stages[0].nodes[1].port,
                                outbound_ip: None,
                                enabled: true,
                            },
                        ],
                        load_balance_strategy: LoadBalanceStrategy::Failover,
                        proxy_protocol: true,
                    },
                    RuleHopStage {
                        nodes: vec![RuleHopEndpoint {
                            node_id: spare.id,
                            port: 0,
                            outbound_ip: None,
                            enabled: true,
                        }],
                        load_balance_strategy: LoadBalanceStrategy::First,
                        proxy_protocol: false,
                    },
                ]),
                targets: None,
                load_balance_strategy: None,
                proxy_protocol_send: None,
                ix_proxy_protocol: None,
                rule_group: None,
                remark: None,
            },
        )
        .await
        .expect("update multi-hop rule");

        assert_eq!(updated.exit_hops.len(), 1);
        assert_eq!(updated.egress_stages[1].nodes[0].node_id, spare.id);
        assert!((50000..=50020).contains(&updated.egress_stages[1].nodes[0].port));
        for rx in [&mut rx_e1, &mut rx_e2, &mut rx_x1, &mut rx_x2, &mut rx_g1a, &mut rx_g1b, &mut rx_g2, &mut rx_spare] {
            assert_eq!(drain_config_changed(rx), 1);
        }

        // Toggle notifies remaining 6 nodes, not removed x2/g2
        let toggled = toggle_rule_internal(&state, created.id).await.unwrap();
        assert!(!toggled.enabled);
        for rx in [&mut rx_e1, &mut rx_e2, &mut rx_x1, &mut rx_g1a, &mut rx_g1b, &mut rx_spare] {
            assert_eq!(drain_config_changed(rx), 1);
        }
        assert_eq!(drain_config_changed(&mut rx_x2), 0);
        assert_eq!(drain_config_changed(&mut rx_g2), 0);

        // Delete notifies remaining 6 nodes
        delete_rule_internal(&state, created.id).await.unwrap();
        for rx in [&mut rx_e1, &mut rx_e2, &mut rx_x1, &mut rx_g1a, &mut rx_g1b, &mut rx_spare] {
            assert_eq!(drain_config_changed(rx), 1);
        }
    }

    #[tokio::test]
    async fn multi_hop_validation_rejects_duplicates_over_max_stages_conflicts_and_node_delete() {
        use conduit_deck_shared::models::{
            LoadBalanceStrategy, ProxyProtocolVersion, RuleGroup, RuleHopEndpoint, RuleHopStage,
        };

        let db = Db::connect(":memory:").await.unwrap();
        let state = AppState {
            db: db.clone(),
            hub: WsHub::new(),
            jwt_secret: "test-secret".into(),
            revision: Arc::new(AtomicU64::new(1)),
            login_throttle: LoginThrottle::default(),
            install_script_path: PathBuf::from("scripts/install-node.sh"),
            ss_rust_script_path: PathBuf::from("scripts/ss-rust.sh"),
            telemetry: TrafficTelemetry::new(),
            notifier: TelegramNotifier::new(db.clone()),
            landing_jobs: Arc::new(RwLock::new(HashMap::new())),
            landing_auto_deploying: Arc::new(Mutex::new(HashSet::new())),
        };

        let mk_node = |name: &str, role: NodeRole, pub_ip: &str, priv_ip: &str| CreateNodeRequest {
            name: name.to_string(),
            role,
            ip_stack: IpStack::Ipv4,
            public_ip: pub_ip.to_string(),
            private_ip: priv_ip.to_string(),
            region: "HK".to_string(),
            country: None,
            line_tag: "IX".to_string(),
            port_range: "10000-60000".to_string(),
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
            initial_used_bytes: None,
            blocked_protocols: None,
            landing_desired_protocols: Vec::new(),
            paired_ix_node_ids: None,
            tcp_tuning: None,
            edge_enabled: false,
            edge_region: None,
            edge_http_port: 80,
            edge_https_port: 443,
        };

        let e1 = db.create_node(&mk_node("E1", NodeRole::Entry, "1.1.1.1", ""), "te1").await.unwrap();
        let e2 = db.create_node(&mk_node("E2", NodeRole::Entry, "1.1.1.2", ""), "te2").await.unwrap();
        let x1 = db.create_node(&mk_node("X1", NodeRole::Exit, "2.2.2.1", "10.0.1.1"), "tx1").await.unwrap();
        let g1 = db.create_node(&mk_node("G1", NodeRole::Egress, "3.3.3.1", ""), "tg1").await.unwrap();
        let g2 = db.create_node(&mk_node("G2", NodeRole::Egress, "3.3.3.2", ""), "tg2").await.unwrap();
        let g3 = db.create_node(&mk_node("G3", NodeRole::Egress, "3.3.3.3", ""), "tg3").await.unwrap();
        let g4 = db.create_node(&mk_node("G4", NodeRole::Egress, "3.3.3.4", ""), "tg4").await.unwrap();
        let g5 = db.create_node(&mk_node("G5", NodeRole::Egress, "3.3.3.5", ""), "tg5").await.unwrap();
        let g6 = db.create_node(&mk_node("G6", NodeRole::Egress, "3.3.3.6", ""), "tg6").await.unwrap();
        let g7 = db.create_node(&mk_node("G7", NodeRole::Egress, "3.3.3.7", ""), "tg7").await.unwrap();

        let base_req = |name: &str| CreateRuleRequest {
            name: name.into(),
            enabled: true,
            mode: RuleMode::IxChain,
            protocol: Protocol::Tcp,
            entry_node_id: e1.id,
            listen_port: Some(12000),
            entry_outbound_ip: None,
            exit_node_id: Some(x1.id),
            ix_port: Some(22000),
            exit_outbound_ip: None,
            egress_node_id: None,
            egress_port: None,
            egress_outbound_ip: None,
            egress_proxy_protocol: false,
            entry_hops: vec![],
            exit_hops: vec![],
            ix_load_balance_strategy: LoadBalanceStrategy::First,
            egress_stages: vec![],
            targets: vec![RuleTarget { host: "9.9.9.9".into(), port: 443, enabled: true, landing_node_id: None, landing_protocol: None }],
            load_balance_strategy: LoadBalanceStrategy::First,
            proxy_protocol_send: ProxyProtocolVersion::Off,
            ix_proxy_protocol: false,
            rule_group: RuleGroup::default(),
            remark: String::new(),
        };

        // 1) Duplicate node inside same stage
        let mut same_stage_dup = base_req("Dup-Same-Stage");
        same_stage_dup.entry_hops = vec![
            RuleHopEndpoint { node_id: e1.id, port: 12001, outbound_ip: None, enabled: true },
            RuleHopEndpoint { node_id: e1.id, port: 12002, outbound_ip: None, enabled: true },
        ];
        assert_eq!(
            create_rule_internal(&state, same_stage_dup).await.unwrap_err().status,
            StatusCode::BAD_REQUEST
        );

        // 2) Duplicate node across stages (entry + egress)
        let mut cross_stage_dup = base_req("Dup-Cross-Stage");
        cross_stage_dup.egress_stages = vec![RuleHopStage {
            nodes: vec![RuleHopEndpoint {
                node_id: e1.id,
                port: 32001,
                outbound_ip: None,
                enabled: true,
            }],
            load_balance_strategy: LoadBalanceStrategy::First,
            proxy_protocol: false,
        }];
        assert_eq!(
            create_rule_internal(&state, cross_stage_dup).await.unwrap_err().status,
            StatusCode::BAD_REQUEST
        );

        // 3) > MAX_EXTRA_EGRESS_STAGES (7 > 6)
        let mut over_limit = base_req("Over-Limit");
        over_limit.egress_stages = [g1.id, g2.id, g3.id, g4.id, g5.id, g6.id, g7.id]
            .into_iter()
            .enumerate()
            .map(|(i, nid)| RuleHopStage {
                nodes: vec![RuleHopEndpoint {
                    node_id: nid,
                    port: 31001 + i as u16,
                    outbound_ip: None,
                    enabled: true,
                }],
                load_balance_strategy: LoadBalanceStrategy::First,
                proxy_protocol: false,
            })
            .collect();
        assert_eq!(
            create_rule_internal(&state, over_limit).await.unwrap_err().status,
            StatusCode::BAD_REQUEST
        );

        // 4) Valid rule with secondary entry node e2 on port 15000
        let mut valid = base_req("Valid-MultiEntry");
        valid.entry_hops = vec![
            RuleHopEndpoint { node_id: e1.id, port: 15001, outbound_ip: None, enabled: true },
            RuleHopEndpoint { node_id: e2.id, port: 15000, outbound_ip: None, enabled: true },
        ];
        create_rule_internal(&state, valid).await.expect("create rule A");

        // Conflicting secondary port on e2 must fail with 409 CONFLICT
        let mut conflict = base_req("Port-Conflict-On-Secondary");
        conflict.mode = RuleMode::Direct;
        conflict.entry_node_id = e2.id;
        conflict.listen_port = Some(15000);
        conflict.exit_node_id = None;
        conflict.ix_port = None;
        assert_eq!(
            create_rule_internal(&state, conflict).await.unwrap_err().status,
            StatusCode::CONFLICT
        );

        // Deleting secondary node e2 must fail with 409 CONFLICT
        let del_err = delete_node(AdminAuth, State(state.clone()), Path(e2.id))
            .await
            .unwrap_err();
        assert_eq!(del_err.status, StatusCode::CONFLICT);
    }

    #[tokio::test]
    async fn multi_entry_node_report_aggregates_db_traffic_live_rates_and_multi_hop_latencies() {
        use conduit_deck_shared::models::{
            LoadBalanceStrategy, ProxyProtocolVersion, RuleGroup, RuleHopEndpoint, RuleHopStage,
        };
        use conduit_deck_shared::protocol::{RuleLatencyReport, TrafficDelta};

        let db = Db::connect(":memory:").await.unwrap();
        let state = AppState {
            db: db.clone(),
            hub: WsHub::new(),
            jwt_secret: "test-secret".into(),
            revision: Arc::new(AtomicU64::new(1)),
            login_throttle: LoginThrottle::default(),
            install_script_path: PathBuf::from("scripts/install-node.sh"),
            ss_rust_script_path: PathBuf::from("scripts/ss-rust.sh"),
            telemetry: TrafficTelemetry::new(),
            notifier: TelegramNotifier::new(db.clone()),
            landing_jobs: Arc::new(RwLock::new(HashMap::new())),
            landing_auto_deploying: Arc::new(Mutex::new(HashSet::new())),
        };

        let mk_node = |name: &str, role: NodeRole, pub_ip: &str, priv_ip: &str| CreateNodeRequest {
            name: name.to_string(),
            role,
            ip_stack: IpStack::Ipv4,
            public_ip: pub_ip.to_string(),
            private_ip: priv_ip.to_string(),
            region: "HK".to_string(),
            country: None,
            line_tag: "IX".to_string(),
            port_range: "10000-60000".to_string(),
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
            initial_used_bytes: None,
            blocked_protocols: None,
            landing_desired_protocols: Vec::new(),
            paired_ix_node_ids: None,
            tcp_tuning: None,
            edge_enabled: false,
            edge_region: None,
            edge_http_port: 80,
            edge_https_port: 443,
        };

        let e1 = db.create_node(&mk_node("E1", NodeRole::Entry, "1.1.1.1", ""), "te1").await.unwrap();
        let e2 = db.create_node(&mk_node("E2", NodeRole::Entry, "1.1.1.2", ""), "te2").await.unwrap();
        let x1 = db.create_node(&mk_node("X1", NodeRole::Exit, "2.2.2.1", "10.0.1.1"), "tx1").await.unwrap();
        let g1 = db.create_node(&mk_node("G1", NodeRole::Egress, "3.3.3.1", ""), "tg1").await.unwrap();

        let rule = create_rule_internal(
            &state,
            CreateRuleRequest {
                name: "Report-MultiEntry".into(),
                enabled: true,
                mode: RuleMode::IxChain,
                protocol: Protocol::Tcp,
                entry_node_id: e1.id,
                listen_port: Some(10001),
                entry_outbound_ip: None,
                exit_node_id: Some(x1.id),
                ix_port: Some(20001),
                exit_outbound_ip: None,
                egress_node_id: None,
                egress_port: None,
                egress_outbound_ip: None,
                egress_proxy_protocol: false,
                entry_hops: vec![
                    RuleHopEndpoint { node_id: e1.id, port: 10001, outbound_ip: None, enabled: true },
                    RuleHopEndpoint { node_id: e2.id, port: 10002, outbound_ip: None, enabled: true },
                ],
                exit_hops: vec![RuleHopEndpoint {
                    node_id: x1.id,
                    port: 20001,
                    outbound_ip: None,
                    enabled: true,
                }],
                ix_load_balance_strategy: LoadBalanceStrategy::Failover,
                egress_stages: vec![RuleHopStage {
                    nodes: vec![RuleHopEndpoint {
                        node_id: g1.id,
                        port: 30001,
                        outbound_ip: None,
                        enabled: true,
                    }],
                    load_balance_strategy: LoadBalanceStrategy::First,
                    proxy_protocol: true,
                }],
                targets: vec![RuleTarget { host: "9.9.9.9".into(), port: 443, enabled: true, landing_node_id: None, landing_protocol: None }],
                load_balance_strategy: LoadBalanceStrategy::First,
                proxy_protocol_send: ProxyProtocolVersion::Off,
                ix_proxy_protocol: true,
                rule_group: RuleGroup::default(),
                remark: String::new(),
            },
        )
        .await
        .unwrap();

        let mk_report = |traffic: Vec<TrafficDelta>, target: &str, rtt: f32| NodeStatusReport {
            node_version: "0.2.0".into(),
            cpu_usage: 5.0,
            mem_usage: 20.0,
            active_connections: 4,
            uptime_secs: 60,
            interfaces: vec![],
            listener_errors: vec![],
            traffic,
            occupied_tcp_ports: vec![],
            occupied_udp_ports: vec![],
            rule_latencies: vec![RuleLatencyReport {
                rule_id: rule.id,
                target: target.to_string(),
                last_ms: Some(rtt),
                avg_ms: Some(rtt),
                samples: 3,
                loss_pct: 0.0,
            }],
            security_health: None,
            terminal_disabled: false,
            applied_revision: Some(1),
            nic_rx_delta: None,
            nic_tx_delta: None,
            landing_protocols: Vec::new(),
            tcp_state: None,
            flow_snapshot: None,
            edge_status: None,
        };

        for (node, up, down, target, rtt) in [
            (e1.clone(), 5_000, 10_000, "10.0.1.1:20001", 12.0),
            (e2.clone(), 15_000, 30_000, "10.0.1.1:20001", 15.0),
            (x1.clone(), 99_999, 99_999, "3.3.3.1:30001", 25.0),
            (g1.clone(), 88_888, 88_888, "9.9.9.9:443", 40.0),
        ] {
            let _ = node_report(
                NodeAuth(node),
                State(state.clone()),
                Json(mk_report(
                    vec![TrafficDelta {
                        rule_id: rule.id,
                        upload: up,
                        download: down,
                    }],
                    target,
                    rtt,
                )),
            )
            .await
            .unwrap();
        }

        // DB traffic sums e1 + e2 ONLY (ignores x1 and g1 deltas)
        let saved = db.get_rule(rule.id).await.unwrap().unwrap();
        assert_eq!(saved.upload_bytes, 20_000);
        assert_eq!(saved.download_bytes, 40_000);

        // Live rate sums e1 (1000/2000) + e2 (3000/6000) over 5s default interval
        let live = state.telemetry.snapshot().await;
        assert_eq!(live.total_upload_bps, 4_000);
        assert_eq!(live.total_download_bps, 8_000);
        let rate = live.rule_rates.iter().find(|r| r.rule_id == rule.id).unwrap();
        assert_eq!(rate.upload_bps, 4_000);
        assert_eq!(rate.download_bps, 8_000);

        // Hop latencies recorded across all participating nodes (e1, e2, x1, g1)
        let ov = build_overview_response(&state).await.expect("overview");
        assert_eq!(ov.hop_latencies.len(), 4);
        for (nid, target) in [
            (e1.id, "10.0.1.1:20001"),
            (e2.id, "10.0.1.1:20001"),
            (x1.id, "3.3.3.1:30001"),
            (g1.id, "9.9.9.9:443"),
        ] {
            assert!(
                ov.hop_latencies.iter().any(|h| h.rule_id == rule.id && h.node_id == nid && h.target == target),
                "missing hop latency for node {nid} -> {target}"
            );
        }
    }

    #[tokio::test]
    async fn create_rule_supports_six_egress_stages_and_rejects_seventh() {
        use conduit_deck_shared::models::{
            LoadBalanceStrategy, ProxyProtocolVersion, RuleGroup, RuleHopEndpoint, RuleHopStage,
        };

        let db = Db::connect(":memory:").await.unwrap();
        let state = AppState {
            db: db.clone(),
            hub: WsHub::new(),
            jwt_secret: "test-secret".into(),
            revision: Arc::new(AtomicU64::new(1)),
            login_throttle: LoginThrottle::default(),
            install_script_path: PathBuf::from("scripts/install-node.sh"),
            ss_rust_script_path: PathBuf::from("scripts/ss-rust.sh"),
            telemetry: TrafficTelemetry::new(),
            notifier: TelegramNotifier::new(db.clone()),
            landing_jobs: Arc::new(RwLock::new(HashMap::new())),
            landing_auto_deploying: Arc::new(Mutex::new(HashSet::new())),
        };

        let mk_node = |name: &str, role: NodeRole, pub_ip: &str, priv_ip: &str| CreateNodeRequest {
            name: name.to_string(),
            role,
            ip_stack: IpStack::Ipv4,
            public_ip: pub_ip.to_string(),
            private_ip: priv_ip.to_string(),
            region: "HK".to_string(),
            country: None,
            line_tag: "IX".to_string(),
            port_range: "10000-60000".to_string(),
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
            initial_used_bytes: None,
            blocked_protocols: None,
            landing_desired_protocols: Vec::new(),
            paired_ix_node_ids: None,
            tcp_tuning: None,
            edge_enabled: false,
            edge_region: None,
            edge_http_port: 80,
            edge_https_port: 443,
        };

        let e1 = db.create_node(&mk_node("E1", NodeRole::Entry, "1.1.1.1", "10.0.0.1"), "te1").await.unwrap();
        let x1 = db.create_node(&mk_node("X1", NodeRole::Exit, "2.2.2.1", "10.0.0.2"), "tx1").await.unwrap();
        let mut egress_nodes = Vec::new();
        for i in 1..=7 {
            egress_nodes.push(
                db.create_node(
                    &mk_node(&format!("G{i}"), NodeRole::Egress, &format!("3.3.3.{i}"), ""),
                    &format!("tg{i}"),
                )
                .await
                .unwrap(),
            );
        }

        let six_stages: Vec<RuleHopStage> = egress_nodes[..6]
            .iter()
            .enumerate()
            .map(|(i, n)| RuleHopStage {
                nodes: vec![RuleHopEndpoint {
                    node_id: n.id,
                    port: 30001 + i as u16,
                    outbound_ip: None,
                    enabled: true,
                }],
                load_balance_strategy: LoadBalanceStrategy::Smart,
                proxy_protocol: true,
            })
            .collect();

        let created = create_rule_internal(
            &state,
            CreateRuleRequest {
                name: "Eight-Hop-Chain".into(),
                enabled: true,
                mode: RuleMode::IxChain,
                protocol: Protocol::Tcp,
                entry_node_id: e1.id,
                listen_port: Some(10001),
                entry_outbound_ip: None,
                exit_node_id: Some(x1.id),
                ix_port: Some(20001),
                exit_outbound_ip: None,
                egress_node_id: None,
                egress_port: None,
                egress_outbound_ip: None,
                egress_proxy_protocol: false,
                entry_hops: vec![],
                exit_hops: vec![],
                ix_load_balance_strategy: LoadBalanceStrategy::Smart,
                egress_stages: six_stages,
                targets: vec![RuleTarget { host: "9.9.9.9".into(), port: 443, enabled: true, landing_node_id: None, landing_protocol: None }],
                load_balance_strategy: LoadBalanceStrategy::Smart,
                proxy_protocol_send: ProxyProtocolVersion::V2,
                ix_proxy_protocol: true,
                rule_group: RuleGroup::WithLanding,
                remark: String::new(),
            },
        )
        .await
        .expect("6 extra egress stages should succeed");
        assert_eq!(created.egress_stages.len(), 6);
        let bindings = created.port_bindings();
        assert_eq!(bindings.len(), 8);
        let unique_ports: HashSet<u16> = bindings.iter().map(|&(_, p)| p).collect();
        assert_eq!(unique_ports.len(), 8);

        let seven_stages: Vec<RuleHopStage> = egress_nodes
            .iter()
            .enumerate()
            .map(|(i, n)| RuleHopStage {
                nodes: vec![RuleHopEndpoint {
                    node_id: n.id,
                    port: 40001 + i as u16,
                    outbound_ip: None,
                    enabled: true,
                }],
                load_balance_strategy: LoadBalanceStrategy::First,
                proxy_protocol: false,
            })
            .collect();
        let err = create_rule_internal(
            &state,
            CreateRuleRequest {
                name: "Nine-Hop-Over-Limit".into(),
                enabled: true,
                mode: RuleMode::IxChain,
                protocol: Protocol::Tcp,
                entry_node_id: e1.id,
                listen_port: Some(10002),
                entry_outbound_ip: None,
                exit_node_id: Some(x1.id),
                ix_port: Some(20002),
                exit_outbound_ip: None,
                egress_node_id: None,
                egress_port: None,
                egress_outbound_ip: None,
                egress_proxy_protocol: false,
                entry_hops: vec![],
                exit_hops: vec![],
                ix_load_balance_strategy: LoadBalanceStrategy::First,
                egress_stages: seven_stages,
                targets: vec![RuleTarget { host: "9.9.9.9".into(), port: 443, enabled: true, landing_node_id: None, landing_protocol: None }],
                load_balance_strategy: LoadBalanceStrategy::First,
                proxy_protocol_send: conduit_deck_shared::models::ProxyProtocolVersion::Off,
                ix_proxy_protocol: false,
                rule_group: conduit_deck_shared::models::RuleGroup::WithLanding,
                remark: String::new(),
            },
        )
        .await
        .unwrap_err();
        assert_eq!(err.status, StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn node_report_version_upgrade_triggers_smart_config_repush() {
        use conduit_deck_shared::models::{LoadBalanceStrategy, ProxyProtocolVersion, RuleGroup};
        use tokio::sync::mpsc::error::TryRecvError;

        let db = Db::connect(":memory:").await.unwrap();
        let state = AppState {
            db: db.clone(),
            hub: WsHub::new(),
            jwt_secret: "test-secret".into(),
            revision: Arc::new(AtomicU64::new(1)),
            login_throttle: LoginThrottle::default(),
            install_script_path: PathBuf::from("scripts/install-node.sh"),
            ss_rust_script_path: PathBuf::from("scripts/ss-rust.sh"),
            telemetry: TrafficTelemetry::new(),
            notifier: TelegramNotifier::new(db.clone()),
            landing_jobs: Arc::new(RwLock::new(HashMap::new())),
            landing_auto_deploying: Arc::new(Mutex::new(HashSet::new())),
        };

        let entry = db
            .create_node(
                &CreateNodeRequest {
                    name: "Smart-Entry".into(),
                    role: NodeRole::Relay,
                    ip_stack: IpStack::Ipv4,
                    public_ip: "1.1.1.1".into(),
                    private_ip: String::new(),
                    region: "HK".into(),
                    country: None,
                    line_tag: String::new(),
                    port_range: "10000-60000".into(),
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
                    initial_used_bytes: None,
                    blocked_protocols: None,
            landing_desired_protocols: Vec::new(),
            paired_ix_node_ids: None,
            tcp_tuning: None,
            edge_enabled: false,
            edge_region: None,
            edge_http_port: 80,
            edge_https_port: 443,
                },
                "tok-smart",
            )
            .await
            .unwrap();

        create_rule_internal(
            &state,
            CreateRuleRequest {
                name: "Smart-Rule".into(),
                enabled: true,
                mode: RuleMode::Direct,
                protocol: Protocol::Tcp,
                entry_node_id: entry.id,
                listen_port: Some(15000),
                entry_outbound_ip: None,
                exit_node_id: None,
                ix_port: None,
                exit_outbound_ip: None,
                egress_node_id: None,
                egress_port: None,
                egress_outbound_ip: None,
                egress_proxy_protocol: false,
                entry_hops: vec![],
                exit_hops: vec![],
                ix_load_balance_strategy: LoadBalanceStrategy::First,
                egress_stages: vec![],
                targets: vec![
                    RuleTarget { host: "8.8.8.8".into(), port: 443, enabled: true, landing_node_id: None, landing_protocol: None },
                    RuleTarget { host: "1.1.1.1".into(), port: 443, enabled: true, landing_node_id: None, landing_protocol: None },
                ],
                load_balance_strategy: LoadBalanceStrategy::Smart,
                proxy_protocol_send: ProxyProtocolVersion::Off,
                ix_proxy_protocol: false,
                rule_group: RuleGroup::Other,
                remark: String::new(),
            },
        )
        .await
        .unwrap();

        let (_conn_id, mut rx) = state.hub.register(entry.id).await;

        let mk_report = |ver: &str| NodeStatusReport {
            node_version: ver.to_string(),
            cpu_usage: 5.0,
            mem_usage: 20.0,
            active_connections: 0,
            uptime_secs: 30,
            interfaces: vec![],
            listener_errors: vec![],
            traffic: vec![],
            occupied_tcp_ports: vec![],
            occupied_udp_ports: vec![],
            rule_latencies: vec![],
            security_health: None,
            terminal_disabled: false,
            applied_revision: Some(1),
            nic_rx_delta: None,
            nic_tx_delta: None,
            landing_protocols: Vec::new(),
            tcp_state: None,
            flow_snapshot: None,
            edge_status: None,
        };

        // 1.2.0 node report -> downgraded to Failover, no ConfigChanged notification.
        let _ = node_report(NodeAuth(entry.clone()), State(state.clone()), Json(mk_report("1.2.0")))
            .await
            .unwrap();
        assert!(matches!(rx.try_recv(), Err(TryRecvError::Empty)));
        let cfg_legacy = state.build_node_config(entry.id).await.unwrap();
        assert_eq!(cfg_legacy.listeners[0].load_balance_strategy, LoadBalanceStrategy::Failover);

        // Upgrade report to 1.3.0 -> triggers ConfigChanged and upgrades listener to Smart!
        let _ = node_report(NodeAuth(entry.clone()), State(state.clone()), Json(mk_report("1.3.0")))
            .await
            .unwrap();
        assert!(matches!(rx.try_recv(), Ok(WsServerMessage::ConfigChanged)));
        let cfg_smart = state.build_node_config(entry.id).await.unwrap();
        assert_eq!(cfg_smart.listeners[0].load_balance_strategy, LoadBalanceStrategy::Smart);

        // Repeat 1.3.0 report -> does not re-notify unnecessarily.
        let _ = node_report(NodeAuth(entry), State(state.clone()), Json(mk_report("1.3.0")))
            .await
            .unwrap();
        assert!(matches!(rx.try_recv(), Err(TryRecvError::Empty)));
    }

    struct MockWs {
        in_rx: tokio::sync::mpsc::UnboundedReceiver<Result<Message, ()>>,
        out_tx: tokio::sync::mpsc::UnboundedSender<Message>,
    }

    impl futures_util::Stream for MockWs {
        type Item = Result<Message, ()>;

        fn poll_next(
            mut self: std::pin::Pin<&mut Self>,
            cx: &mut std::task::Context<'_>,
        ) -> std::task::Poll<Option<Self::Item>> {
            self.in_rx.poll_recv(cx)
        }
    }

    impl futures_util::Sink<Message> for MockWs {
        type Error = ();

        fn poll_ready(
            self: std::pin::Pin<&mut Self>,
            _cx: &mut std::task::Context<'_>,
        ) -> std::task::Poll<Result<(), Self::Error>> {
            std::task::Poll::Ready(Ok(()))
        }

        fn start_send(
            self: std::pin::Pin<&mut Self>,
            item: Message,
        ) -> Result<(), Self::Error> {
            self.out_tx.send(item).map_err(|_| ())
        }

        fn poll_flush(
            self: std::pin::Pin<&mut Self>,
            _cx: &mut std::task::Context<'_>,
        ) -> std::task::Poll<Result<(), Self::Error>> {
            std::task::Poll::Ready(Ok(()))
        }

        fn poll_close(
            self: std::pin::Pin<&mut Self>,
            _cx: &mut std::task::Context<'_>,
        ) -> std::task::Poll<Result<(), Self::Error>> {
            std::task::Poll::Ready(Ok(()))
        }
    }

    async fn setup_test_state_with_node(name: &str, token: &str) -> (AppState, Node) {
        let db = Db::connect("sqlite::memory:").await.unwrap();
        let state = AppState {
            db: db.clone(),
            hub: WsHub::new(),
            jwt_secret: "test-secret".into(),
            revision: Arc::new(AtomicU64::new(1)),
            login_throttle: LoginThrottle::default(),
            install_script_path: PathBuf::from("scripts/install-node.sh"),
            ss_rust_script_path: PathBuf::from("scripts/ss-rust.sh"),
            telemetry: TrafficTelemetry::new(),
            notifier: TelegramNotifier::new(db.clone()),
            landing_jobs: Arc::new(RwLock::new(HashMap::new())),
            landing_auto_deploying: Arc::new(Mutex::new(HashSet::new())),
        };
        let node = db
            .create_node(
                &CreateNodeRequest {
                    name: name.into(),
                    role: NodeRole::Relay,
                    ip_stack: IpStack::Ipv4,
                    public_ip: "1.1.1.1".into(),
                    private_ip: String::new(),
                    region: "HK".into(),
                    country: None,
                    line_tag: String::new(),
                    port_range: "10000-60000".into(),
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
                    initial_used_bytes: None,
                    blocked_protocols: None,
            landing_desired_protocols: Vec::new(),
            paired_ix_node_ids: None,
            tcp_tuning: None,
            edge_enabled: false,
            edge_region: None,
            edge_http_port: 80,
            edge_https_port: 443,
                },
                token,
            )
            .await
            .unwrap();
        (state, node)
    }

    #[tokio::test]
    async fn list_nodes_populates_ws_connected_from_hub() {
        let (state, node) = setup_test_state_with_node("WsStatus-Node", "tok-ws-status").await;

        let initial = list_nodes(AdminAuth, State(state.clone())).await.unwrap().0;
        assert_eq!(initial.len(), 1);
        assert!(!initial[0].runtime.ws_connected);
        let initial_json = serde_json::to_value(&initial[0]).unwrap();
        assert_eq!(initial_json["ws_connected"], serde_json::json!(false));

        let (conn_id, _rx) = state.hub.register(node.id).await;

        let connected = list_nodes(AdminAuth, State(state.clone())).await.unwrap().0;
        assert!(connected[0].runtime.ws_connected);
        let connected_json = serde_json::to_value(&connected[0]).unwrap();
        assert_eq!(connected_json["ws_connected"], serde_json::json!(true));

        let overview = build_overview_response(&state).await.unwrap();
        assert!(overview.nodes[0].runtime.ws_connected);

        state.hub.unregister(node.id, conn_id).await;

        let disconnected = list_nodes(AdminAuth, State(state.clone())).await.unwrap().0;
        assert!(!disconnected[0].runtime.ws_connected);
    }

    #[tokio::test]
    async fn handle_node_ws_closes_silent_connection_on_idle_timeout() {
        let (state, node) = setup_test_state_with_node("WsSilent-Node", "tok-ws-silent").await;
        let (in_tx, in_rx) = tokio::sync::mpsc::unbounded_channel();
        let (out_tx, mut out_rx) = tokio::sync::mpsc::unbounded_channel();
        let mock_ws = MockWs { in_rx, out_tx };

        let started = tokio::time::Instant::now();
        let state_clone = state.clone();
        let task = tokio::spawn(async move {
            handle_node_ws_with_timeouts(
                mock_ws,
                node.id,
                state_clone,
                Duration::from_millis(50),
                Duration::from_millis(180),
                Duration::from_secs(1),
            )
            .await;
        });

        let first = tokio::time::timeout(Duration::from_secs(1), out_rx.recv())
            .await
            .expect("timed out waiting for ConfigSnapshot")
            .expect("missing ConfigSnapshot");
        assert!(
            matches!(first, Message::Text(ref t) if serde_json::from_str::<WsServerMessage>(t).is_ok_and(|m| matches!(m, WsServerMessage::ConfigSnapshot(_))))
        );
        assert!(state.hub.is_node_connected(node.id).await);

        let mut saw_json_ping = false;
        let mut saw_ws_ping = false;
        let drain_res = tokio::time::timeout(Duration::from_millis(1500), async {
            while let Some(msg) = out_rx.recv().await {
                match msg {
                    Message::Text(t)
                        if serde_json::from_str::<WsServerMessage>(&t)
                            .is_ok_and(|m| matches!(m, WsServerMessage::Ping)) =>
                    {
                        saw_json_ping = true;
                    }
                    Message::Ping(_) => {
                        saw_ws_ping = true;
                    }
                    _ => {}
                }
            }
        })
        .await;
        assert!(drain_res.is_ok(), "panel WS did not close silent connection");

        tokio::time::timeout(Duration::from_secs(1), task)
            .await
            .expect("WS task did not finish")
            .expect("WS task panicked");
        let elapsed = started.elapsed();

        assert!(elapsed >= Duration::from_millis(140));
        assert!(saw_json_ping, "expected panel to emit WsServerMessage::Ping");
        assert!(saw_ws_ping, "expected panel to emit protocol Message::Ping");
        assert!(!state.hub.is_node_connected(node.id).await);
        drop(in_tx);
    }

    #[tokio::test]
    async fn handle_node_ws_keeps_pong_responding_connection_alive() {
        let (state, node) = setup_test_state_with_node("WsAlive-Node", "tok-ws-alive").await;
        let (in_tx, in_rx) = tokio::sync::mpsc::unbounded_channel();
        let (out_tx, mut out_rx) = tokio::sync::mpsc::unbounded_channel();
        let mock_ws = MockWs { in_rx, out_tx };

        let state_clone = state.clone();
        let task = tokio::spawn(async move {
            handle_node_ws_with_timeouts(
                mock_ws,
                node.id,
                state_clone,
                Duration::from_millis(50),
                Duration::from_millis(180),
                Duration::from_secs(1),
            )
            .await;
        });

        let started = tokio::time::Instant::now();
        let mut json_pings = 0usize;
        let mut ws_pings = 0usize;
        let loop_res = tokio::time::timeout(Duration::from_secs(2), async {
            while let Some(msg) = out_rx.recv().await {
                match msg {
                    Message::Text(t)
                        if serde_json::from_str::<WsServerMessage>(&t)
                            .is_ok_and(|m| matches!(m, WsServerMessage::Ping)) =>
                    {
                        json_pings += 1;
                    }
                    Message::Ping(payload) => {
                        ws_pings += 1;
                        in_tx.send(Ok(Message::Pong(payload))).unwrap();
                    }
                    _ => {}
                }
                if started.elapsed() >= Duration::from_millis(320)
                    && ws_pings >= 3
                    && json_pings >= 3
                {
                    break;
                }
            }
        })
        .await;
        assert!(loop_res.is_ok(), "timed out waiting for keepalive pings");
        assert!(ws_pings >= 3 && json_pings >= 3);
        assert!(!task.is_finished(), "healthy WS exited unexpectedly");
        assert!(state.hub.is_node_connected(node.id).await);

        in_tx.send(Ok(Message::Close(None))).unwrap();
        tokio::time::timeout(Duration::from_secs(1), task)
            .await
            .expect("WS task did not exit after Close")
            .expect("WS task panicked");
        assert!(!state.hub.is_node_connected(node.id).await);
    }

    #[tokio::test]
    async fn api_overseas_direct_role_and_blocked_protocols_lifecycle() {
        let db = Db::connect(":memory:").await.unwrap();
        let state = AppState {
            db: db.clone(),
            hub: WsHub::new(),
            jwt_secret: "test-secret".into(),
            revision: Arc::new(AtomicU64::new(1)),
            login_throttle: LoginThrottle::default(),
            install_script_path: PathBuf::from("scripts/install-node.sh"),
            ss_rust_script_path: PathBuf::from("scripts/ss-rust.sh"),
            telemetry: TrafficTelemetry::new(),
            notifier: TelegramNotifier::new(db.clone()),
            landing_jobs: Arc::new(RwLock::new(HashMap::new())),
            landing_auto_deploying: Arc::new(Mutex::new(HashSet::new())),
        };

        let base_req = |name: &str, role: NodeRole| CreateNodeRequest {
            name: name.into(),
            role,
            ip_stack: IpStack::Ipv4,
            public_ip: "1.1.1.1".into(),
            private_ip: "10.0.0.1".into(),
            region: "US".into(),
            country: Some("US".into()),
            line_tag: "CN2-GIA".into(),
            port_range: "10000-20000".into(),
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
            initial_used_bytes: None,
            blocked_protocols: None,
            landing_desired_protocols: Vec::new(),
            paired_ix_node_ids: None,
            tcp_tuning: None,
            edge_enabled: false,
            edge_region: None,
            edge_http_port: 80,
            edge_https_port: 443,
        };

        // 1. OverseasDirect defaults to empty blocked_protocols and counts under entry_nodes
        let (_, Json(od_view)) = create_node(
            AdminAuth,
            State(state.clone()),
            Json(base_req("US-GIA", NodeRole::OverseasDirect)),
        )
        .await
        .unwrap();
        assert_eq!(od_view.node.role, NodeRole::OverseasDirect);
        assert!(od_view.node.blocked_protocols.is_empty());

        // 2. Exit defaults to HTTP + TLS blocked protocols when omitted
        let (_, Json(exit_view)) = create_node(
            AdminAuth,
            State(state.clone()),
            Json(base_req("HK-IX", NodeRole::Exit)),
        )
        .await
        .unwrap();
        assert_eq!(
            exit_view.node.blocked_protocols,
            BlockedProtocol::DEFAULT_BLOCKED.to_vec()
        );

        // 3. Overview counts entry_nodes = 1 (OverseasDirect), exit_nodes = 1 (Exit)
        let ov = build_overview_response(&state).await.unwrap();
        assert_eq!(ov.total_nodes, 2);
        assert_eq!(ov.entry_nodes, 1);
        assert_eq!(ov.exit_nodes, 1);

        // 4. Create Direct rule on OverseasDirect -> Egress and verify build_node_config
        let mut eg_req = base_req("JP-Egress", NodeRole::Egress);
        eg_req.blocked_protocols = Some(vec![BlockedProtocol::Socks, BlockedProtocol::Http]);
        let (_, Json(eg_view)) = create_node(AdminAuth, State(state.clone()), Json(eg_req))
            .await
            .unwrap();
        assert_eq!(
            eg_view.node.blocked_protocols,
            vec![BlockedProtocol::Socks, BlockedProtocol::Http]
        );

        create_rule_internal(
            &state,
            CreateRuleRequest {
                name: "OD-to-Egress".into(),
                enabled: true,
                mode: RuleMode::Direct,
                protocol: Protocol::Tcp,
                entry_node_id: od_view.node.id,
                listen_port: Some(15001),
                entry_outbound_ip: None,
                exit_node_id: None,
                ix_port: None,
                exit_outbound_ip: None,
                egress_node_id: Some(eg_view.node.id),
                egress_port: Some(15002),
                egress_outbound_ip: None,
                egress_proxy_protocol: false,
                entry_hops: Vec::new(),
                exit_hops: Vec::new(),
                ix_load_balance_strategy: Default::default(),
                egress_stages: Vec::new(),
                targets: vec![RuleTarget {
                    host: "9.9.9.9".into(),
                    port: 443,
                    enabled: true,
                    landing_node_id: None,
                    landing_protocol: None,
                }],
                load_balance_strategy: Default::default(),
                proxy_protocol_send: Default::default(),
                ix_proxy_protocol: false,
                rule_group: Default::default(),
                remark: String::new(),
            },
        )
        .await
        .unwrap();

        let eg_cfg = state.build_node_config(eg_view.node.id).await.unwrap();
        assert_eq!(
            eg_cfg.listeners[0].blocked_protocols,
            vec![BlockedProtocol::Socks, BlockedProtocol::Http]
        );

        // 5. Updating blocked_protocols pushes ConfigChanged to connected node
        let (_conn, mut rx_eg) = state.hub.register(eg_view.node.id).await;
        let Json(updated_eg) = update_node(
            AdminAuth,
            State(state.clone()),
            Path(eg_view.node.id),
            Json(UpdateNodeRequest {
                blocked_protocols: Some(Vec::new()),
                ..Default::default()
            }),
        )
        .await
        .unwrap();
        assert!(updated_eg.node.blocked_protocols.is_empty());
        assert_eq!(drain_config_changed(&mut rx_eg), 1);

        // 6. Switching role from OverseasDirect -> Exit auto-defaults HTTP + TLS blocked;
        //    switching back Exit -> OverseasDirect clears blocked_protocols to []
        let Json(promoted) = update_node(
            AdminAuth,
            State(state.clone()),
            Path(od_view.node.id),
            Json(UpdateNodeRequest {
                role: Some(NodeRole::Exit),
                ..Default::default()
            }),
        )
        .await
        .unwrap();
        assert_eq!(
            promoted.node.blocked_protocols,
            BlockedProtocol::DEFAULT_BLOCKED.to_vec()
        );

        let Json(demoted) = update_node(
            AdminAuth,
            State(state.clone()),
            Path(od_view.node.id),
            Json(UpdateNodeRequest {
                role: Some(NodeRole::OverseasDirect),
                ..Default::default()
            }),
        )
        .await
        .unwrap();
        assert!(demoted.node.blocked_protocols.is_empty());
    }

    #[tokio::test]
    async fn landing_node_country_defaults_overview_counts_and_target_sync() {
        let db = Db::connect(":memory:").await.unwrap();
        let state = AppState {
            db: db.clone(),
            hub: WsHub::new(),
            jwt_secret: "test-secret".into(),
            revision: Arc::new(AtomicU64::new(1)),
            login_throttle: LoginThrottle::default(),
            install_script_path: PathBuf::from("scripts/install-node.sh"),
            ss_rust_script_path: PathBuf::from("missing/ss-rust.sh"),
            telemetry: TrafficTelemetry::new(),
            notifier: TelegramNotifier::new(db.clone()),
            landing_jobs: Arc::new(RwLock::new(HashMap::new())),
            landing_auto_deploying: Arc::new(Mutex::new(HashSet::new())),
        };

        let base_req = |name: &str, role: NodeRole, country: Option<&str>| CreateNodeRequest {
            name: name.into(),
            role,
            ip_stack: IpStack::Ipv4,
            public_ip: "45.67.89.10".into(),
            private_ip: String::new(),
            region: String::new(),
            country: country.map(str::to_string),
            line_tag: String::new(),
            port_range: "10000-20000".into(),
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
            initial_used_bytes: None,
            blocked_protocols: None,
            landing_desired_protocols: Vec::new(),
            paired_ix_node_ids: None,
            tcp_tuning: None,
            edge_enabled: false,
            edge_region: None,
            edge_http_port: 80,
            edge_https_port: 443,
        };

        // 1. Entry defaults to CN when country omitted; Landing defaults to "" when omitted.
        let (_, Json(entry_view)) = create_node(
            AdminAuth,
            State(state.clone()),
            Json(base_req("SZ-Entry", NodeRole::Entry, None)),
        )
        .await
        .unwrap();
        assert_eq!(entry_view.node.country, "CN");

        // 2. Landing normalizes country hint ("日本" -> "JP") and keeps blocked_protocols empty.
        let mut landing_req = base_req("JP-Landing-01", NodeRole::Landing, Some("日本"));
        landing_req.landing_desired_protocols = vec![LandingProtocolDeploySpec {
            protocol: LandingProtocolKind::Snell,
            port: Some(18443),
            ss_cipher: None,
            password: None,
            username: None,
            psk: Some("snell-psk-test-123".into()),
            snell_version: Some(6),
            sni: None,
            anytls_cert_mode: None,
            anytls_acme_dns: None,
            anytls_acme_wildcard: None,
            anytls_acme_env: None,
            wg_peer_name: None,
            wg_mtu: None,
        }];
        let (_, Json(landing_view)) = create_node(
            AdminAuth,
            State(state.clone()),
            Json(landing_req),
        )
        .await
        .unwrap();
        assert_eq!(landing_view.node.country, "JP");
        assert!(landing_view.node.blocked_protocols.is_empty());
        assert_eq!(landing_view.node.landing_desired_protocols.len(), 1);
        assert_eq!(node_service_name(NodeRole::Landing), "conduit-deck-landing");

        // 3. Overview counts Landing under exit_nodes.
        let overview = build_overview_response(&state).await.unwrap();
        assert_eq!(overview.entry_nodes, 1);
        assert_eq!(overview.exit_nodes, 1);

        // 4. serve_ss_rust_script falls back to embedded script when file path does not exist.
        let resp = serve_ss_rust_script(NodeAuth(landing_view.node.clone()), State(state.clone()))
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);

        // 5. Rule referencing the landing node syncs host on IP change and port on summary update.
        let (_conn, mut rx_entry) = state.hub.register(entry_view.node.id).await;
        let rule = create_rule_internal(
            &state,
            CreateRuleRequest {
                name: "JP-Dedicated".into(),
                enabled: true,
                mode: RuleMode::Direct,
                protocol: Protocol::Tcp,
                entry_node_id: entry_view.node.id,
                listen_port: Some(12000),
                entry_outbound_ip: None,
                exit_node_id: None,
                ix_port: None,
                exit_outbound_ip: None,
                egress_node_id: None,
                egress_port: None,
                egress_outbound_ip: None,
                egress_proxy_protocol: false,
                entry_hops: vec![],
                exit_hops: vec![],
                ix_load_balance_strategy: LoadBalanceStrategy::First,
                egress_stages: vec![],
                targets: vec![RuleTarget {
                    host: "45.67.89.10".into(),
                    port: 18443,
                    enabled: true,
                    landing_node_id: Some(landing_view.node.id),
                    landing_protocol: Some(LandingProtocolKind::Snell),
                }],
                load_balance_strategy: LoadBalanceStrategy::First,
                proxy_protocol_send: conduit_deck_shared::models::ProxyProtocolVersion::Off,
                ix_proxy_protocol: false,
                rule_group: conduit_deck_shared::models::RuleGroup::WithLanding,
                remark: String::new(),
            },
        )
        .await
        .unwrap();

        let _ = drain_config_changed(&mut rx_entry);

        let _ = update_node(
            AdminAuth,
            State(state.clone()),
            Path(landing_view.node.id),
            Json(UpdateNodeRequest {
                public_ip: Some("45.67.89.99".into()),
                ..Default::default()
            }),
        )
        .await
        .unwrap();

        let updated_rule = state.db.get_rule(rule.id).await.unwrap().unwrap();
        assert_eq!(updated_rule.targets[0].host, "45.67.89.99");
        assert_eq!(drain_config_changed(&mut rx_entry), 1);

        let changed = sync_landing_targets_for_node(
            &state,
            &state.db.get_node(landing_view.node.id).await.unwrap().unwrap(),
            Some(&[LandingProtocolSummary {
                protocol: LandingProtocolKind::Snell,
                installed: true,
                running: true,
                port: 19443,
                transport: Protocol::Tcp,
                detail: "Snell v6".into(),
            }]),
        )
        .await
        .unwrap();
        assert_eq!(changed, 1);
        let synced_rule = state.db.get_rule(rule.id).await.unwrap().unwrap();
        assert_eq!(synced_rule.targets[0].port, 19443);
        assert_eq!(drain_config_changed(&mut rx_entry), 1);
    }

    #[tokio::test]
    async fn landing_node_report_populates_live_rates_quota_and_avoids_relay_double_count() {
        let db = Db::connect(":memory:").await.expect("in-memory db");
        let state = AppState {
            db: db.clone(),
            hub: WsHub::new(),
            jwt_secret: "test-secret".into(),
            revision: Arc::new(AtomicU64::new(1)),
            login_throttle: LoginThrottle::default(),
            install_script_path: PathBuf::from("scripts/install-node.sh"),
            ss_rust_script_path: PathBuf::from("missing/ss-rust.sh"),
            telemetry: TrafficTelemetry::new(),
            notifier: TelegramNotifier::new(db.clone()),
            landing_jobs: Arc::new(RwLock::new(HashMap::new())),
            landing_auto_deploying: Arc::new(Mutex::new(HashSet::new())),
        };

        let mk_req = |name: &str, role: NodeRole, pub_ip: &str| CreateNodeRequest {
            name: name.into(),
            role,
            ip_stack: IpStack::Ipv4,
            public_ip: pub_ip.into(),
            private_ip: String::new(),
            region: String::new(),
            country: Some("JP".into()),
            line_tag: String::new(),
            port_range: "10000-20000".into(),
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
            initial_used_bytes: None,
            blocked_protocols: None,
            landing_desired_protocols: Vec::new(),
            paired_ix_node_ids: None,
            tcp_tuning: None,
            edge_enabled: false,
            edge_region: None,
            edge_http_port: 80,
            edge_https_port: 443,
        };

        let (_, Json(entry_view)) = create_node(
            AdminAuth,
            State(state.clone()),
            Json(mk_req("Entry-CN", NodeRole::Entry, "203.0.113.10")),
        )
        .await
        .unwrap();
        let (_, Json(landing_view)) = create_node(
            AdminAuth,
            State(state.clone()),
            Json(mk_req("SoftBank-Landing", NodeRole::Landing, "45.67.89.10")),
        )
        .await
        .unwrap();

        let mk_report = |traffic: Vec<conduit_deck_shared::protocol::TrafficDelta>,
                         nic_rx: u64,
                         nic_tx: u64,
                         conns: u32| {
            NodeStatusReport {
                node_version: "1.5.1".into(),
                cpu_usage: 5.0,
                mem_usage: 20.0,
                active_connections: conns,
                uptime_secs: 100,
                interfaces: vec![],
                listener_errors: vec![],
                traffic,
                occupied_tcp_ports: vec![],
                occupied_udp_ports: vec![],
                rule_latencies: vec![],
                security_health: None,
                terminal_disabled: false,
                applied_revision: Some(1),
                nic_rx_delta: Some(nic_rx),
                nic_tx_delta: Some(nic_tx),
                landing_protocols: vec![LandingProtocolSummary {
                    protocol: LandingProtocolKind::Ss,
                    installed: true,
                    running: true,
                    port: 8388,
                    transport: Protocol::TcpUdp,
                    detail: "ss".into(),
                }],
                tcp_state: None,
            flow_snapshot: None,
            edge_status: None,
            }
        };

        // 1. Direct landing node traffic (no rules pointing to it yet)
        let _ = node_report(
            NodeAuth(landing_view.node.clone()),
            State(state.clone()),
            Json(mk_report(vec![], 50_000, 150_000, 4)),
        )
        .await
        .unwrap();

        let snap1 = live_traffic(AdminAuth, State(state.clone())).await.0;
        assert_eq!(snap1.total_upload_bps, 30_000);
        assert_eq!(snap1.total_download_bps, 10_000);
        assert_eq!(
            snap1.node_rates,
            vec![conduit_deck_shared::protocol::NodeLiveRate {
                node_id: landing_view.node.id,
                upload_bps: 30_000,
                download_bps: 10_000,
            }]
        );
        let nodes_after_direct = list_nodes(AdminAuth, State(state.clone())).await.unwrap().0;
        let sb = nodes_after_direct
            .iter()
            .find(|n| n.node.id == landing_view.node.id)
            .unwrap();
        assert_eq!(sb.traffic_quota.used_bytes, 200_000);
        assert_eq!(sb.runtime.active_connections, 4);

        // 2. Relayed rule (Entry -> Landing via landing_node_id): Entry and Landing both appear in node_rates,
        // while total_upload_bps/total_download_bps match Entry's rule rate (no double-counting).
        let (_, Json(landing_relayed)) = create_node(
            AdminAuth,
            State(state.clone()),
            Json(mk_req("IIJ-Landing-Relayed", NodeRole::Landing, "45.67.89.11")),
        )
        .await
        .unwrap();

        let rule = create_rule_internal(
            &state,
            CreateRuleRequest {
                name: "JP-SoftBank".into(),
                enabled: true,
                mode: RuleMode::Direct,
                protocol: Protocol::Tcp,
                entry_node_id: entry_view.node.id,
                listen_port: Some(12000),
                entry_outbound_ip: None,
                exit_node_id: None,
                ix_port: None,
                exit_outbound_ip: None,
                egress_node_id: None,
                egress_port: None,
                egress_outbound_ip: None,
                egress_proxy_protocol: false,
                entry_hops: vec![],
                exit_hops: vec![],
                ix_load_balance_strategy: LoadBalanceStrategy::First,
                egress_stages: vec![],
                targets: vec![RuleTarget {
                    host: "45.67.89.11".into(),
                    port: 8388,
                    enabled: true,
                    landing_node_id: Some(landing_relayed.node.id),
                    landing_protocol: Some(LandingProtocolKind::Ss),
                }],
                load_balance_strategy: LoadBalanceStrategy::First,
                proxy_protocol_send: conduit_deck_shared::models::ProxyProtocolVersion::Off,
                ix_proxy_protocol: false,
                rule_group: conduit_deck_shared::models::RuleGroup::WithLanding,
                remark: String::new(),
            },
        )
        .await
        .unwrap();

        let _ = node_report(
            NodeAuth(entry_view.node.clone()),
            State(state.clone()),
            Json(mk_report(
                vec![conduit_deck_shared::protocol::TrafficDelta {
                    rule_id: rule.id,
                    upload: 10_000,
                    download: 40_000,
                }],
                50_000,
                50_000,
                2,
            )),
        )
        .await
        .unwrap();
        let _ = node_report(
            NodeAuth(landing_relayed.node.clone()),
            State(state.clone()),
            Json(mk_report(vec![], 50_000, 50_000, 3)),
        )
        .await
        .unwrap();

        let snap2 = live_traffic(AdminAuth, State(state.clone())).await.0;
        assert_eq!(snap2.total_upload_bps, 32_000);
        assert_eq!(snap2.total_download_bps, 18_000);
        assert_eq!(snap2.node_rates.len(), 3);
        let relayed_rate = snap2
            .node_rates
            .iter()
            .find(|r| r.node_id == landing_relayed.node.id)
            .unwrap();
        assert_eq!(relayed_rate.upload_bps, 10_000);
        assert_eq!(relayed_rate.download_bps, 10_000);
    }

    #[tokio::test]
    async fn overseas_direct_node_supports_protocol_deployment_and_telemetry() {
        let db = Db::connect(":memory:").await.expect("in-memory db");
        let state = AppState {
            db: db.clone(),
            hub: WsHub::new(),
            jwt_secret: "test-secret".into(),
            revision: Arc::new(AtomicU64::new(1)),
            login_throttle: LoginThrottle::default(),
            install_script_path: PathBuf::from("scripts/install-node.sh"),
            ss_rust_script_path: PathBuf::from("missing/ss-rust.sh"),
            telemetry: TrafficTelemetry::new(),
            notifier: TelegramNotifier::new(db.clone()),
            landing_jobs: Arc::new(RwLock::new(HashMap::new())),
            landing_auto_deploying: Arc::new(Mutex::new(HashSet::new())),
        };

        let ss_spec = LandingProtocolDeploySpec {
            protocol: LandingProtocolKind::Ss,
            port: Some(18388),
            ss_cipher: Some("2022-blake3-aes-128-gcm".into()),
            password: Some("AAAAAAAAAAAAAAAAAAAAAA==".into()),
            username: None,
            psk: None,
            snell_version: None,
            sni: None,
            anytls_cert_mode: None,
            anytls_acme_dns: None,
            anytls_acme_wildcard: None,
            anytls_acme_env: None,
            wg_peer_name: None,
            wg_mtu: None,
        };
        let snell_spec = LandingProtocolDeploySpec {
            protocol: LandingProtocolKind::Snell,
            port: Some(18443),
            ss_cipher: None,
            password: None,
            username: None,
            psk: Some("od-snell-psk-123".into()),
            snell_version: Some(6),
            sni: None,
            anytls_cert_mode: None,
            anytls_acme_dns: None,
            anytls_acme_wildcard: None,
            anytls_acme_env: None,
            wg_peer_name: None,
            wg_mtu: None,
        };

        // 1. Creating an overseas_direct node preserves landing_desired_protocols, keeps blocked_protocols empty,
        // keeps overseas-direct service name, and counts under entry_nodes (not exit_nodes).
        let create_req = CreateNodeRequest {
            name: "HK-Turin-OD".into(),
            role: NodeRole::OverseasDirect,
            ip_stack: IpStack::Ipv4,
            public_ip: "216.236.61.26".into(),
            private_ip: String::new(),
            region: "HK".into(),
            country: Some("HK".into()),
            line_tag: String::new(),
            port_range: "10000-20000".into(),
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
            initial_used_bytes: None,
            blocked_protocols: None,
            landing_desired_protocols: vec![ss_spec.clone(), snell_spec.clone()],
            paired_ix_node_ids: None,
            tcp_tuning: None,
            edge_enabled: false,
            edge_region: None,
            edge_http_port: 80,
            edge_https_port: 443,
        };
        let (_, Json(od_view)) = create_node(AdminAuth, State(state.clone()), Json(create_req))
            .await
            .unwrap();
        assert_eq!(od_view.node.role, NodeRole::OverseasDirect);
        assert!(od_view.node.blocked_protocols.is_empty());
        assert_eq!(od_view.node.landing_desired_protocols.len(), 2);
        assert_eq!(
            node_service_name(NodeRole::OverseasDirect),
            "conduit-deck-overseas-direct"
        );

        let views = state.db.list_node_views().await.unwrap();
        let reloaded = views.iter().find(|v| v.node.id == od_view.node.id).unwrap();
        assert_eq!(reloaded.node.landing_desired_protocols.len(), 2);

        let overview = build_overview_response(&state).await.unwrap();
        assert_eq!(overview.entry_nodes, 1);
        assert_eq!(overview.exit_nodes, 0);

        // 2. Updating landing_desired_protocols persists; switching role to Entry clears them.
        let Json(updated_od) = update_node(
            AdminAuth,
            State(state.clone()),
            Path(od_view.node.id),
            Json(UpdateNodeRequest {
                landing_desired_protocols: Some(vec![snell_spec.clone()]),
                ..Default::default()
            }),
        )
        .await
        .unwrap();
        assert_eq!(updated_od.node.landing_desired_protocols.len(), 1);
        assert_eq!(
            updated_od.node.landing_desired_protocols[0].protocol,
            LandingProtocolKind::Snell
        );

        let Json(as_entry) = update_node(
            AdminAuth,
            State(state.clone()),
            Path(od_view.node.id),
            Json(UpdateNodeRequest {
                role: Some(NodeRole::Entry),
                ..Default::default()
            }),
        )
        .await
        .unwrap();
        assert!(as_entry.node.landing_desired_protocols.is_empty());

        let Json(restored_od) = update_node(
            AdminAuth,
            State(state.clone()),
            Path(od_view.node.id),
            Json(UpdateNodeRequest {
                role: Some(NodeRole::OverseasDirect),
                landing_desired_protocols: Some(vec![ss_spec]),
                ..Default::default()
            }),
        )
        .await
        .unwrap();
        assert_eq!(restored_od.node.role, NodeRole::OverseasDirect);
        assert_eq!(restored_od.node.landing_desired_protocols.len(), 1);

        // 3. serve_ss_rust_script authorizes and serves script for overseas_direct nodes.
        let resp = serve_ss_rust_script(NodeAuth(restored_od.node.clone()), State(state.clone()))
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);

        // 4. Reporting running landing_protocols with NIC delta on overseas_direct populates live rates & quota.
        let _ = node_report(
            NodeAuth(restored_od.node.clone()),
            State(state.clone()),
            Json(NodeStatusReport {
                node_version: "1.5.1".into(),
                cpu_usage: 4.0,
                mem_usage: 18.0,
                active_connections: 5,
                uptime_secs: 200,
                interfaces: vec![],
                listener_errors: vec![],
                traffic: vec![],
                occupied_tcp_ports: vec![],
                occupied_udp_ports: vec![],
                rule_latencies: vec![],
                security_health: None,
                terminal_disabled: false,
                applied_revision: Some(1),
                nic_rx_delta: Some(50_000),
                nic_tx_delta: Some(150_000),
                landing_protocols: vec![LandingProtocolSummary {
                    protocol: LandingProtocolKind::Ss,
                    installed: true,
                    running: true,
                    port: 18388,
                    transport: Protocol::TcpUdp,
                    detail: "ss".into(),
                }],
                tcp_state: None,
            flow_snapshot: None,
            edge_status: None,
            }),
        )
        .await
        .unwrap();

        let snap = live_traffic(AdminAuth, State(state.clone())).await.0;
        assert_eq!(snap.total_upload_bps, 30_000);
        assert_eq!(snap.total_download_bps, 10_000);
        assert_eq!(
            snap.node_rates,
            vec![conduit_deck_shared::protocol::NodeLiveRate {
                node_id: restored_od.node.id,
                upload_bps: 30_000,
                download_bps: 10_000,
            }]
        );
        let nodes_after = list_nodes(AdminAuth, State(state.clone())).await.unwrap().0;
        let od_after = nodes_after
            .iter()
            .find(|n| n.node.id == restored_od.node.id)
            .unwrap();
        assert_eq!(od_after.traffic_quota.used_bytes, 200_000);
        assert_eq!(od_after.runtime.active_connections, 5);
    }

    #[tokio::test]
    async fn ix_pairs_api_validates_roles_and_syncs_via_node_endpoints() {
        let db = Db::connect(":memory:").await.unwrap();
        let state = AppState {
            db: db.clone(),
            hub: WsHub::new(),
            jwt_secret: "secret".into(),
            revision: Arc::new(AtomicU64::new(1)),
            login_throttle: LoginThrottle::default(),
            install_script_path: PathBuf::from("scripts/install-node.sh"),
            ss_rust_script_path: PathBuf::from("missing/ss-rust.sh"),
            telemetry: TrafficTelemetry::new(),
            notifier: TelegramNotifier::new(db.clone()),
            landing_jobs: Arc::new(RwLock::new(HashMap::new())),
            landing_auto_deploying: Arc::new(Mutex::new(HashSet::new())),
        };

        let mk_req = |name: &str, role: NodeRole, paired: Option<Vec<i64>>| CreateNodeRequest {
            name: name.into(),
            role,
            ip_stack: IpStack::Ipv4,
            public_ip: "1.2.3.4".into(),
            private_ip: String::new(),
            region: String::new(),
            country: None,
            line_tag: String::new(),
            port_range: "10000-60000".into(),
            remark: String::new(),
            is_po_intranet: false,
            proxy_protocol: String::new(),
            proxy_host: String::new(),
            proxy_port: None,
            proxy_username: String::new(),
            proxy_password: String::new(),
            disable_terminal: false,
            traffic_quota_cycle: conduit_deck_shared::models::TrafficQuotaCycle::Unlimited,
            traffic_limit_bytes: None,
            traffic_count_mode: conduit_deck_shared::models::TrafficCountMode::Bidirectional,
            traffic_reset_day: 1,
            traffic_reset_month: 1,
            initial_used_bytes: None,
            blocked_protocols: None,
            landing_desired_protocols: Vec::new(),
            paired_ix_node_ids: paired,
            tcp_tuning: None,
            edge_enabled: false,
            edge_region: None,
            edge_http_port: 80,
            edge_https_port: 443,
        };

        let (_, Json(exit1)) = create_node(
            AdminAuth,
            State(state.clone()),
            Json(mk_req("IX-HK-1", NodeRole::Exit, None)),
        )
        .await
        .unwrap();
        let (_, Json(exit2)) = create_node(
            AdminAuth,
            State(state.clone()),
            Json(mk_req("IX-JP-2", NodeRole::Exit, None)),
        )
        .await
        .unwrap();
        let (_, Json(relay)) = create_node(
            AdminAuth,
            State(state.clone()),
            Json(mk_req("Relay-1", NodeRole::Relay, None)),
        )
        .await
        .unwrap();

        // Creating an entry node with valid paired exit returns paired_ix_node_ids immediately
        let (_, Json(entry1)) = create_node(
            AdminAuth,
            State(state.clone()),
            Json(mk_req("Entry-SZ", NodeRole::Entry, Some(vec![exit1.node.id]))),
        )
        .await
        .unwrap();
        assert_eq!(entry1.paired_ix_node_ids, vec![exit1.node.id]);

        // Invalid role pair is rejected
        let bad = update_ix_pairs(
            AdminAuth,
            State(state.clone()),
            Json(UpdateIxPairsRequest {
                pairs: vec![IxNodePair {
                    entry_node_id: entry1.node.id,
                    exit_node_id: relay.node.id,
                }],
            }),
        )
        .await;
        assert!(bad.is_err());

        // Valid batch update replaces all pairs
        let Json(updated) = update_ix_pairs(
            AdminAuth,
            State(state.clone()),
            Json(UpdateIxPairsRequest {
                pairs: vec![IxNodePair {
                    entry_node_id: entry1.node.id,
                    exit_node_id: exit2.node.id,
                }],
            }),
        )
        .await
        .unwrap();
        assert_eq!(
            updated.pairs,
            vec![IxNodePair {
                entry_node_id: entry1.node.id,
                exit_node_id: exit2.node.id,
            }]
        );

        // Changing role away from Entry clears its pairs
        let Json(changed) = update_node(
            AdminAuth,
            State(state.clone()),
            Path(entry1.node.id),
            Json(UpdateNodeRequest {
                role: Some(NodeRole::Relay),
                ..Default::default()
            }),
        )
        .await
        .unwrap();
        assert!(changed.paired_ix_node_ids.is_empty());
        let Json(after_clear) = list_ix_pairs(AdminAuth, State(state.clone())).await.unwrap();
        assert!(after_clear.pairs.is_empty());
    }

    #[tokio::test]
    async fn acme_settings_masks_secrets_and_resolves_anytls_deploy_defaults_and_overrides() {
        let db = Db::connect(":memory:").await.unwrap();
        let state = AppState {
            db: db.clone(),
            hub: WsHub::new(),
            jwt_secret: "secret".into(),
            revision: Arc::new(AtomicU64::new(1)),
            login_throttle: LoginThrottle::default(),
            install_script_path: PathBuf::from("scripts/install-node.sh"),
            ss_rust_script_path: PathBuf::from("missing/ss-rust.sh"),
            telemetry: TrafficTelemetry::new(),
            notifier: TelegramNotifier::new(db.clone()),
            landing_jobs: Arc::new(RwLock::new(HashMap::new())),
            landing_auto_deploying: Arc::new(Mutex::new(HashSet::new())),
        };

        // 1. Save Cloudflare credentials + default SNI
        let mut cf_creds = HashMap::new();
        cf_creds.insert("CF_Token".to_string(), "cf_super_secret_token_9876".to_string());
        cf_creds.insert("CF_Zone_ID".to_string(), "0123456789abcdef0123456789abcdef".to_string());
        let Json(view1) = update_acme_settings(
            AdminAuth,
            State(state.clone()),
            Json(UpdateAcmeSettingsRequest {
                provider: Some("dns_cf".to_string()),
                default_sni: Some("example.com".to_string()),
                default_wildcard: Some(true),
                credentials: Some(cf_creds),
                clear_provider_credentials: false,
            }),
        )
        .await
        .unwrap();
        assert_eq!(view1.provider, "dns_cf");
        assert_eq!(view1.default_sni, "example.com");
        assert!(view1.default_wildcard);
        assert_eq!(view1.configured_providers, vec!["dns_cf".to_string()]);
        let masked_cf = view1.masked_credentials.get("dns_cf").unwrap();
        assert!(!masked_cf.get("CF_Token").unwrap().contains("super_secret"));
        assert!(masked_cf.get("CF_Token").unwrap().starts_with("cf_s"));

        // 2. Also configure Aliyun DNS credentials without losing CF credentials
        let mut ali_creds = HashMap::new();
        ali_creds.insert("Ali_Key".to_string(), "LTAI5tAliyunKey1234".to_string());
        ali_creds.insert("Ali_Secret".to_string(), "AliyunSecretValue5678".to_string());
        let Json(view2) = update_acme_settings(
            AdminAuth,
            State(state.clone()),
            Json(UpdateAcmeSettingsRequest {
                provider: Some("dns_ali".to_string()),
                default_sni: None,
                default_wildcard: None,
                credentials: Some(ali_creds),
                clear_provider_credentials: false,
            }),
        )
        .await
        .unwrap();
        assert_eq!(view2.provider, "dns_ali");
        assert_eq!(view2.default_sni, "example.com");
        assert_eq!(
            view2.configured_providers,
            vec!["dns_ali".to_string(), "dns_cf".to_string()]
        );

        // 3. Resolving an ACME deploy spec with empty SNI uses default_sni + active provider creds
        let spec_default = LandingProtocolDeploySpec {
            protocol: LandingProtocolKind::Anytls,
            port: Some(8443),
            ss_cipher: None,
            password: None,
            username: None,
            psk: None,
            snell_version: None,
            sni: None,
            anytls_cert_mode: Some("acme".to_string()),
            anytls_acme_dns: None,
            anytls_acme_wildcard: None,
            anytls_acme_env: None,
            wg_peer_name: None,
            wg_mtu: None,
        };
        let (resolved, env) = resolve_landing_deploy_with_acme(&state, &spec_default)
            .await
            .unwrap();
        assert_eq!(resolved.sni.as_deref(), Some("example.com"));
        assert_eq!(resolved.anytls_cert_mode.as_deref(), Some("acme-dns"));
        assert_eq!(resolved.anytls_acme_dns.as_deref(), Some("dns_ali"));
        assert_eq!(resolved.anytls_acme_wildcard, Some(true));
        assert_eq!(env.get("Ali_Key").map(String::as_str), Some("LTAI5tAliyunKey1234"));
        assert_eq!(env.get("Ali_Secret").map(String::as_str), Some("AliyunSecretValue5678"));

        // 4. Per-node custom SNI & provider override works cleanly
        let spec_custom = LandingProtocolDeploySpec {
            sni: Some("hk1.example.com".to_string()),
            anytls_acme_dns: Some("dns_cf".to_string()),
            anytls_acme_wildcard: Some(false),
            ..spec_default
        };
        let (resolved_cf, env_cf) = resolve_landing_deploy_with_acme(&state, &spec_custom)
            .await
            .unwrap();
        assert_eq!(resolved_cf.sni.as_deref(), Some("hk1.example.com"));
        assert_eq!(resolved_cf.anytls_cert_mode.as_deref(), Some("acme-cf"));
        assert_eq!(resolved_cf.anytls_acme_dns.as_deref(), Some("dns_cf"));
        assert_eq!(resolved_cf.anytls_acme_wildcard, Some(false));
        assert_eq!(
            env_cf.get("CF_Token").map(String::as_str),
            Some("cf_super_secret_token_9876")
        );
    }

    #[tokio::test]
    async fn tcp_tuning_defaults_by_role_persists_live_state_and_validates() {
        let db = Db::connect(":memory:").await.unwrap();
        let state = AppState {
            db: db.clone(),
            hub: WsHub::new(),
            jwt_secret: "secret".into(),
            revision: Arc::new(AtomicU64::new(1)),
            login_throttle: LoginThrottle::default(),
            install_script_path: PathBuf::from("scripts/install-node.sh"),
            ss_rust_script_path: PathBuf::from("missing/ss-rust.sh"),
            telemetry: TrafficTelemetry::new(),
            notifier: TelegramNotifier::new(db.clone()),
            landing_jobs: Arc::new(RwLock::new(HashMap::new())),
            landing_auto_deploying: Arc::new(Mutex::new(HashSet::new())),
        };

        let mk_req = |name: &str, role: NodeRole, tcp: Option<TcpTuningConfig>| CreateNodeRequest {
            name: name.into(),
            role,
            ip_stack: IpStack::Ipv4,
            public_ip: "203.0.113.10".into(),
            private_ip: String::new(),
            region: "HK".into(),
            country: Some("HK".into()),
            line_tag: String::new(),
            port_range: "10000-60000".into(),
            remark: String::new(),
            is_po_intranet: false,
            proxy_protocol: String::new(),
            proxy_host: String::new(),
            proxy_port: None,
            proxy_username: String::new(),
            proxy_password: String::new(),
            disable_terminal: false,
            traffic_quota_cycle: conduit_deck_shared::models::TrafficQuotaCycle::Unlimited,
            traffic_limit_bytes: None,
            traffic_count_mode: conduit_deck_shared::models::TrafficCountMode::Bidirectional,
            traffic_reset_day: 1,
            traffic_reset_month: 1,
            initial_used_bytes: None,
            blocked_protocols: None,
            landing_desired_protocols: Vec::new(),
            paired_ix_node_ids: None,
            tcp_tuning: tcp,
            edge_enabled: false,
            edge_region: None,
            edge_http_port: 80,
            edge_https_port: 443,
        };

        // Entry node defaults to fq + bbr + balanced (16MB)
        let (_, Json(entry_view)) = create_node(
            AdminAuth,
            State(state.clone()),
            Json(mk_req("Entry-BBR", NodeRole::Entry, None)),
        )
        .await
        .unwrap();
        assert_eq!(
            entry_view.node.tcp_tuning,
            Some(TcpTuningConfig {
                qdisc: "fq".into(),
                congestion_control: "bbr".into(),
                buffer_profile: "balanced".into(),
            })
        );

        // Landing node defaults to fq + bbr + high_bdp (32MB)
        let (_, Json(landing_view)) = create_node(
            AdminAuth,
            State(state.clone()),
            Json(mk_req("Landing-BBR", NodeRole::Landing, None)),
        )
        .await
        .unwrap();
        assert_eq!(
            landing_view.node.tcp_tuning,
            Some(TcpTuningConfig {
                qdisc: "fq".into(),
                congestion_control: "bbr".into(),
                buffer_profile: "high_bdp".into(),
            })
        );

        // Invalid qdisc is rejected
        let bad = create_node(
            AdminAuth,
            State(state.clone()),
            Json(mk_req(
                "Bad-BBR",
                NodeRole::Relay,
                Some(TcpTuningConfig {
                    qdisc: "rm -rf /".into(),
                    congestion_control: "bbr".into(),
                    buffer_profile: "balanced".into(),
                }),
            )),
        )
        .await;
        assert!(bad.is_err());

        // Node report persists tcp_state and returns it in list_nodes
        let live_state = conduit_deck_shared::models::NodeTcpState {
            qdisc: "fq".into(),
            congestion_control: "bbr".into(),
            available_cc: vec!["reno".into(), "cubic".into(), "bbr".into()],
            kernel_version: "6.8.0-generic".into(),
            rmem_max: Some(16_777_216),
            wmem_max: Some(16_777_216),
            bbr_v3: false,
        };
        assert!(live_state.matches_config(entry_view.node.tcp_tuning.as_ref().unwrap()));
        assert!(!live_state.matches_config(landing_view.node.tcp_tuning.as_ref().unwrap()));

        let _ = node_report(
            NodeAuth(entry_view.node.clone()),
            State(state.clone()),
            Json(NodeStatusReport {
                node_version: "1.7.0".into(),
                cpu_usage: 2.0,
                mem_usage: 15.0,
                active_connections: 1,
                uptime_secs: 300,
                interfaces: vec![],
                listener_errors: vec![],
                traffic: vec![],
                occupied_tcp_ports: vec![],
                occupied_udp_ports: vec![],
                rule_latencies: vec![],
                security_health: None,
                terminal_disabled: false,
                applied_revision: Some(1),
                nic_rx_delta: None,
                nic_tx_delta: None,
                landing_protocols: vec![],
                tcp_state: Some(live_state.clone()),
            flow_snapshot: None,
            edge_status: None,
            }),
        )
        .await
        .unwrap();

        let nodes = list_nodes(AdminAuth, State(state.clone())).await.unwrap().0;
        let found = nodes.iter().find(|n| n.node.id == entry_view.node.id).unwrap();
        assert_eq!(found.runtime.tcp_state, Some(live_state));
    }

    #[tokio::test]
    async fn edge_api_creates_sites_infers_region_and_compiles_node_edge_config() {
        let db = Db::connect(":memory:").await.unwrap();
        let state = AppState {
            db: db.clone(),
            hub: WsHub::new(),
            jwt_secret: "secret".into(),
            revision: Arc::new(AtomicU64::new(1)),
            login_throttle: LoginThrottle::default(),
            install_script_path: PathBuf::from("scripts/install-node.sh"),
            ss_rust_script_path: PathBuf::from("missing/ss-rust.sh"),
            telemetry: TrafficTelemetry::new(),
            notifier: TelegramNotifier::new(db.clone()),
            landing_jobs: Arc::new(RwLock::new(HashMap::new())),
            landing_auto_deploying: Arc::new(Mutex::new(HashSet::new())),
        };

        // Creating an overseas_direct node with edge_enabled=true and country="JP" auto-infers EdgeRegion::Jp
        let (_, Json(jp_view)) = create_node(
            AdminAuth,
            State(state.clone()),
            Json(CreateNodeRequest {
                name: "JP-Edge".into(),
                role: NodeRole::OverseasDirect,
                ip_stack: IpStack::Ipv4,
                public_ip: "203.0.113.10".into(),
                private_ip: String::new(),
                region: "JP".into(),
                country: Some("JP".into()),
                line_tag: String::new(),
                port_range: "10000-60000".into(),
                remark: String::new(),
                is_po_intranet: false,
                proxy_protocol: String::new(),
                proxy_host: String::new(),
                proxy_port: None,
                proxy_username: String::new(),
                proxy_password: String::new(),
                disable_terminal: false,
                traffic_quota_cycle: conduit_deck_shared::models::TrafficQuotaCycle::Unlimited,
                traffic_limit_bytes: None,
                traffic_count_mode: conduit_deck_shared::models::TrafficCountMode::Bidirectional,
                traffic_reset_day: 1,
                traffic_reset_month: 1,
                initial_used_bytes: None,
                blocked_protocols: None,
                landing_desired_protocols: Vec::new(),
                paired_ix_node_ids: None,
                tcp_tuning: None,
                edge_enabled: true,
                edge_region: None,
                edge_http_port: 80,
                edge_https_port: 443,
            }),
        )
        .await
        .unwrap();
        assert!(jp_view.node.edge_enabled);
        assert_eq!(jp_view.node.edge_region, Some(EdgeRegion::Jp));

        // Create edge site targeting JP only
        let (status, Json(site_view)) = create_edge_site(
            AdminAuth,
            State(state.clone()),
            Json(CreateEdgeSiteRequest {
                name: "Blog".into(),
                enabled: true,
                domains: vec!["Blog.Example.com.".into()],
                regions: vec![EdgeRegion::Jp],
                origin_url: "https://198.51.100.50:443".into(),
                origin_node_id: None,
                origin_host_header: "blog.example.com".into(),
                preserve_host: false,
                origin_insecure_tls: true,
                enable_https: true,
                force_https: true,
                enable_websocket: true,
                basic_auth_enabled: true,
                basic_auth_user: "owner".into(),
                basic_auth_pass: Some("s3cr3t".into()),
                dns_sync_enabled: false,
                cert_id: None,
                waf_config: conduit_deck_shared::models::EdgeWafConfig {
                    enabled: true,
                    block_sensitive_paths: true,
                    pow_enabled: true,
                    ip_blacklist: vec!["203.0.113.99/32".into()],
                    ..conduit_deck_shared::models::EdgeWafConfig::default()
                },
                remark: String::new(),
            }),
        )
        .await
        .unwrap();
        assert_eq!(status, StatusCode::CREATED);
        assert_eq!(site_view.domains, vec!["blog.example.com"]);
        assert!(site_view.basic_auth_configured);
        assert_eq!(site_view.cert_status, "missing");
        assert!(site_view.waf_config.enabled);
        assert!(site_view.waf_config.pow_enabled);

        // Node config includes the compiled edge route + derived PoW secret
        let cfg = state.build_node_config(jp_view.node.id).await.unwrap();
        let edge_cfg = cfg.edge.expect("edge config present");
        assert_eq!(edge_cfg.routes.len(), 1);
        assert_eq!(edge_cfg.routes[0].domains, vec!["blog.example.com"]);
        assert!(edge_cfg.routes[0].basic_auth_header.is_some());
        assert!(!edge_cfg.routes[0].pow_secret.is_empty());

        // Invalid CIDR in WAF config is rejected with 400
        let bad_waf = create_edge_site(
            AdminAuth,
            State(state.clone()),
            Json(CreateEdgeSiteRequest {
                name: "BadWaf".into(),
                enabled: true,
                domains: vec!["bad.example.com".into()],
                regions: vec![EdgeRegion::Jp],
                origin_url: "http://198.51.100.50:80".into(),
                origin_node_id: None,
                origin_host_header: String::new(),
                preserve_host: false,
                origin_insecure_tls: false,
                enable_https: false,
                force_https: false,
                enable_websocket: false,
                basic_auth_enabled: false,
                basic_auth_user: String::new(),
                basic_auth_pass: None,
                dns_sync_enabled: false,
                cert_id: None,
                waf_config: conduit_deck_shared::models::EdgeWafConfig {
                    enabled: true,
                    ip_blacklist: vec!["999.999.999.999".into()],
                    ..conduit_deck_shared::models::EdgeWafConfig::default()
                },
                remark: String::new(),
            }),
        )
        .await;
        assert!(bad_waf.is_err());

        // WAF events endpoint returns recorded events
        state
            .db
            .insert_edge_waf_events(
                jp_view.node.id,
                &[EdgeWafEvent {
                    id: 0,
                    site_id: site_view.id,
                    site_name: String::new(),
                    node_id: jp_view.node.id,
                    node_name: String::new(),
                    client_ip: "203.0.113.99".into(),
                    host: "blog.example.com".into(),
                    method: "GET".into(),
                    path: "/.env".into(),
                    rule: "sensitive_path".into(),
                    action: "block".into(),
                    status: 403,
                    user_agent: "curl".into(),
                    created_at: String::new(),
                }],
            )
            .await
            .unwrap();
        let Json(ev_list) = list_edge_waf_events(
            AdminAuth,
            State(state.clone()),
            Query(EdgeWafEventsQuery {
                site_id: Some(site_view.id),
                limit: Some(10),
            }),
        )
        .await
        .unwrap();
        assert_eq!(ev_list.len(), 1);
        assert_eq!(ev_list[0].rule, "sensitive_path");

        // Overview aggregates 5 regions cleanly
        let Json(overview) = edge_overview(AdminAuth, State(state.clone())).await.unwrap();
        assert_eq!(overview.regions.len(), 5);
        assert_eq!(overview.regions[0].region, EdgeRegion::Jp);
        assert_eq!(overview.regions[0].total_nodes, 1);
        assert_eq!(overview.regions[2].region, EdgeRegion::Sg);
        assert_eq!(overview.sites.len(), 1);

        // Updating without basic_auth_pass preserves the existing secret
        let Json(updated_view) = update_edge_site(
            AdminAuth,
            State(state.clone()),
            Path(site_view.id),
            Json(CreateEdgeSiteRequest {
                name: "Blog v2".into(),
                enabled: true,
                domains: vec!["blog.example.com".into()],
                regions: vec![EdgeRegion::Jp, EdgeRegion::Hk],
                origin_url: "https://198.51.100.50:443".into(),
                origin_node_id: None,
                origin_host_header: "blog.example.com".into(),
                preserve_host: false,
                origin_insecure_tls: true,
                enable_https: true,
                force_https: true,
                enable_websocket: true,
                basic_auth_enabled: true,
                basic_auth_user: "owner".into(),
                basic_auth_pass: None,
                dns_sync_enabled: false,
                cert_id: None,
                waf_config: conduit_deck_shared::models::EdgeWafConfig::default(),
                remark: String::new(),
            }),
        )
        .await
        .unwrap();
        assert_eq!(updated_view.name, "Blog v2");
        assert!(updated_view.basic_auth_configured);
        let stored = state.db.get_edge_site(site_view.id).await.unwrap().unwrap();
        assert_eq!(stored.basic_auth_pass, "s3cr3t");

        // Deleting removes the route from node config
        let _ = delete_edge_site(AdminAuth, State(state.clone()), Path(site_view.id))
            .await
            .unwrap();
        let cfg_after = state.build_node_config(jp_view.node.id).await.unwrap();
        assert!(cfg_after.edge.unwrap().routes.is_empty());
    }

    #[test]
    fn parse_agent_version_output_extracts_clean_semver() {
        assert_eq!(
            parse_agent_version_output("conduit-deck-node 1.9.0\n"),
            Some("1.9.0".to_string())
        );
        assert_eq!(
            parse_agent_version_output("relay-desk-node v1.8.2\n"),
            Some("1.8.2".to_string())
        );
        assert_eq!(
            parse_agent_version_output("v2.0.0"),
            Some("2.0.0".to_string())
        );
        assert_eq!(parse_agent_version_output("   \n  "), None);
    }
}
