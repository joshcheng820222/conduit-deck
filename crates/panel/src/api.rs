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
use conduit_deck_shared::models::{ForwardRule, IpStack, Node, NodeRole, Protocol, RuleMode};
use conduit_deck_shared::protocol::{
    ChangePasswordRequest, CreateNodeRequest, CreateRuleRequest, DiagTargetResult, DiagTargetSpec,
    LiveTrafficResponse, LoginRequest, LoginResponse, McpSettingsView, NodeConfigResponse,
    NodeStatusReport, NodeView, OverviewResponse, SiteSettingsView, TelegramSettingsView,
    TestTelegramRequest, UpdateMcpSettingsRequest, UpdateNodeRequest, UpdateRuleRequest,
    UpdateSiteSettingsRequest, UpdateTelegramSettingsRequest, WsNodeMessage, WsServerMessage,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::sync::Mutex;
use tower_http::cors::{Any, CorsLayer};
use tower_http::services::{ServeDir, ServeFile};

use crate::auth;
use crate::compiler::{
    auto_assign_port, check_port_available, compile_node_listeners, egress_hop_host,
    format_host_port, ix_hop_host, validate_optional_ipv4,
};
use crate::db::{normalize_opt_ip, Db, TelegramSettingsRecord};
use crate::hub::WsHub;
use crate::notifier::{mask_bot_token, TelegramNotifier};
use crate::telemetry::TrafficTelemetry;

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

#[derive(Clone)]
pub struct AppState {
    pub db: Db,
    pub hub: WsHub,
    pub jwt_secret: String,
    pub revision: Arc<AtomicU64>,
    pub login_throttle: LoginThrottle,
    pub install_script_path: PathBuf,
    pub telemetry: TrafficTelemetry,
    pub notifier: TelegramNotifier,
}

impl AppState {
    pub fn bump_revision(&self) -> u64 {
        self.revision.fetch_add(1, Ordering::SeqCst) + 1
    }

    pub fn current_revision(&self) -> u64 {
        self.revision.load(Ordering::SeqCst)
    }

    pub async fn build_node_config(&self, node_id: i64) -> Result<NodeConfigResponse, AppError> {
        let nodes = self.db.list_nodes().await?;
        let rules = self.db.list_rules().await?;
        let listeners = compile_node_listeners(node_id, &nodes, &rules);
        Ok(NodeConfigResponse {
            revision: self.current_revision(),
            listeners,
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
        .route(
            "/settings/site",
            get(get_site_settings).put(update_site_settings),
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
        .route("/nodes/{id}", axum::routing::put(update_node).delete(delete_node))
        .route("/nodes/{id}/rotate-token", post(rotate_node_token))
        .route("/nodes/{id}/upgrade", post(upgrade_node))
        .route("/nodes/{id}/terminal", get(node_terminal_ws))
        .route("/rules", get(list_rules).post(create_rule))
        .route("/rules/{id}", axum::routing::put(update_rule).delete(delete_rule))
        .route("/rules/{id}/toggle", post(toggle_rule))
        .route("/rules/{id}/diagnose", post(diagnose_rule))
        .route("/node/config", get(node_config))
        .route("/node/ws", get(node_ws))
        .route("/node/report", post(node_report));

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

async fn health() -> Json<serde_json::Value> {
    Json(json!({ "ok": true }))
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

pub(crate) async fn attach_node_security_health(state: &AppState, nodes: &mut [NodeView]) {
    let health_map = state.telemetry.snapshot_node_security_health().await;
    for node in nodes {
        if node.runtime.online {
            if let Some(health) = health_map.get(&node.node.id) {
                node.runtime.security_health = Some(health.clone());
            }
        }
    }
}

pub(crate) async fn build_overview_response(state: &AppState) -> Result<OverviewResponse, AppError> {
    let mut nodes = state.db.list_node_views().await?;
    attach_node_security_health(state, &mut nodes).await;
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
            )
        })
        .count();
    let exit_nodes = nodes
        .iter()
        .filter(|n| {
            matches!(
                n.node.role,
                conduit_deck_shared::models::NodeRole::Exit
                    | conduit_deck_shared::models::NodeRole::Egress
            )
        })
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
    if req.report_interval_hours < 1 || req.report_interval_hours > 24 {
        return Err(AppError::bad_request("间隔小时数必须在 1–24 之间"));
    }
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
        report_frequency: req.report_frequency,
        report_hour: req.report_hour,
        report_interval_hours: req.report_interval_hours,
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
    attach_node_security_health(&state, &mut nodes).await;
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
    let token = uuid::Uuid::new_v4().to_string();
    let node = state.db.create_node(&req, &token).await?;
    let views = state.db.list_node_views().await?;
    let view = views
        .into_iter()
        .find(|v| v.node.id == node.id)
        .ok_or_else(|| AppError::internal("created node disappeared"))?;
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

    validate_and_normalize_node_proxy(ProxyFields {
        is_po_intranet: node.is_po_intranet,
        proxy_protocol: &mut node.proxy_protocol,
        proxy_host: &mut node.proxy_host,
        proxy_port: &mut node.proxy_port,
        proxy_username: &mut node.proxy_username,
        proxy_password: &mut node.proxy_password,
    })?;

    state.db.update_node_record(&node).await?;
    let updated_id = node.id;

    // Changing a node's private_ip or public_ip affects entry nodes targeting it.
    let rules = state.db.list_rules().await?;
    let mut notify: HashSet<i64> = HashSet::new();
    notify.insert(updated_id);
    for r in &rules {
        if r.exit_node_id == Some(updated_id) {
            notify.insert(r.entry_node_id);
        }
        if r.egress_node_id == Some(updated_id) {
            notify.insert(r.entry_node_id);
            if let Some(eid) = r.exit_node_id {
                notify.insert(eid);
            }
        }
    }
    state.bump_revision();
    let ids: Vec<i64> = notify.into_iter().collect();
    state.hub.notify_nodes(&ids).await;

    let views = state.db.list_node_views().await?;
    let view = views
        .into_iter()
        .find(|v| v.node.id == id)
        .ok_or_else(|| AppError::not_found("节点不存在"))?;
    Ok(Json(view))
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
    if !state.db.delete_node(id).await? {
        return Err(AppError::not_found("节点不存在"));
    }
    Ok(Json(json!({ "ok": true })))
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
    let view = views
        .into_iter()
        .find(|v| v.node.id == id)
        .ok_or_else(|| AppError::not_found("节点不存在"))?;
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
    }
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
    let quoted_panel = shell_single_quote(panel_url);
    let quoted_script_url = shell_single_quote(&format!("{panel_url}/install.sh"));
    let quoted_token = shell_single_quote(&node.token);
    let quoted_service = shell_single_quote(service_name);

    if let Some(proxy_url) = build_node_proxy_url(node) {
        let quoted_proxy = shell_single_quote(&proxy_url);
        format!(
            "#!/usr/bin/env bash\nset -euo pipefail\nexport CONTROL_PROXY={quoted_proxy}\ncurl -fsSL --proxy \"$CONTROL_PROXY\" {quoted_script_url} | bash -s -- -u {quoted_panel} -t {quoted_token} -s {quoted_service} --proxy \"$CONTROL_PROXY\"{listen_args}\n"
        )
    } else {
        format!(
            "#!/usr/bin/env bash\nset -euo pipefail\ncurl -fsSL {quoted_script_url} | bash -s -- -u {quoted_panel} -t {quoted_token} -s {quoted_service}{listen_args}\n"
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
            Ok(Some(WsNodeMessage::DiagResult { .. })) => {}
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
            Ok(Some(WsNodeMessage::DiagResult { .. })) => {}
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

pub(crate) async fn create_rule_internal(
    state: &AppState,
    mut req: CreateRuleRequest,
) -> Result<ForwardRule, AppError> {
    if req.name.trim().is_empty() {
        return Err(AppError::bad_request("规则名称不能为空"));
    }
    validate_targets(&req.targets)?;

    req.entry_outbound_ip =
        validate_optional_ipv4(&req.entry_outbound_ip, "入口出站 IP").map_err(AppError::bad_request)?;
    req.exit_outbound_ip =
        validate_optional_ipv4(&req.exit_outbound_ip, "IX 出口出站 IP").map_err(AppError::bad_request)?;
    req.egress_outbound_ip =
        validate_optional_ipv4(&req.egress_outbound_ip, "出口节点出站 IP")
            .map_err(AppError::bad_request)?;

    let nodes = state.db.list_nodes().await?;
    let rules = state.db.list_rules().await?;

    let entry_node = nodes
        .iter()
        .find(|n| n.id == req.entry_node_id)
        .ok_or_else(|| AppError::bad_request("入口节点不存在"))?;

    let listen_port = match req.listen_port {
        Some(p) => {
            if !check_port_available(entry_node.id, p, req.protocol, &rules, None) {
                return Err(AppError::conflict(format!(
                    "入口节点 {} 的端口 {} 已被占用",
                    entry_node.name, p
                )));
            }
            p
        }
        None => {
            let (host_tcp, host_udp) = state.db.get_node_occupied_ports(entry_node.id).await?;
            auto_assign_port(entry_node, req.protocol, &rules, None, &host_tcp, &host_udp)
                .map_err(AppError::bad_request)?
        }
    };

    let ix_port = match req.mode {
        RuleMode::Direct => {
            req.exit_node_id = None;
            req.exit_outbound_ip = None;
            req.ix_proxy_protocol = false;
            None
        }
        RuleMode::IxChain => {
            let exit_id = req
                .exit_node_id
                .ok_or_else(|| AppError::bad_request("IX 专线模式必须选择出口节点"))?;
            if exit_id == req.entry_node_id {
                return Err(AppError::bad_request("入口节点和 IX 出口节点不能是同一台机器"));
            }
            let exit_node = nodes
                .iter()
                .find(|n| n.id == exit_id)
                .ok_or_else(|| AppError::bad_request("IX 出口节点不存在"))?;
            if exit_node.private_ip.trim().is_empty() && exit_node.public_ip.trim().is_empty() {
                return Err(AppError::bad_request(format!(
                    "IX 出口节点 {} 未填写内网专线 IP 或公网 IP，入口无法拨号",
                    exit_node.name
                )));
            }
            let p = match req.ix_port {
                Some(p) => {
                    if !check_port_available(exit_node.id, p, req.protocol, &rules, None) {
                        return Err(AppError::conflict(format!(
                            "IX 出口节点 {} 的端口 {} 已被占用",
                            exit_node.name, p
                        )));
                    }
                    p
                }
                None => {
                    let (host_tcp, host_udp) =
                        state.db.get_node_occupied_ports(exit_node.id).await?;
                    auto_assign_port(exit_node, req.protocol, &rules, None, &host_tcp, &host_udp)
                        .map_err(AppError::bad_request)?
                }
            };
            Some(p)
        }
    };

    let egress_port = match req.egress_node_id {
        None => {
            req.egress_outbound_ip = None;
            req.egress_proxy_protocol = false;
            None
        }
        Some(eg_id) => {
            if eg_id == req.entry_node_id {
                return Err(AppError::bad_request("入口节点和出口节点不能是同一台机器"));
            }
            if req.mode == RuleMode::IxChain && req.exit_node_id == Some(eg_id) {
                return Err(AppError::bad_request("IX 出口节点和出口节点不能是同一台机器"));
            }
            let egress_node = nodes
                .iter()
                .find(|n| n.id == eg_id)
                .ok_or_else(|| AppError::bad_request("出口节点不存在"))?;
            if egress_hop_host(egress_node).is_empty() {
                return Err(AppError::bad_request(format!(
                    "出口节点 {} 未填写公网 IP 或内网 IP，上一跳无法拨号",
                    egress_node.name
                )));
            }
            let p = match req.egress_port {
                Some(p) => {
                    if !check_port_available(egress_node.id, p, req.protocol, &rules, None) {
                        return Err(AppError::conflict(format!(
                            "出口节点 {} 的端口 {} 已被占用",
                            egress_node.name, p
                        )));
                    }
                    p
                }
                None => {
                    let (host_tcp, host_udp) =
                        state.db.get_node_occupied_ports(egress_node.id).await?;
                    auto_assign_port(egress_node, req.protocol, &rules, None, &host_tcp, &host_udp)
                        .map_err(AppError::bad_request)?
                }
            };
            Some(p)
        }
    };

    let created = state
        .db
        .create_rule(&req, listen_port, ix_port, egress_port)
        .await?;
    state.bump_revision();
    let mut affected = vec![created.entry_node_id];
    if let Some(eid) = created.exit_node_id {
        affected.push(eid);
    }
    if let Some(eg_id) = created.egress_node_id {
        affected.push(eg_id);
    }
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

    let mut affected: HashSet<i64> = HashSet::new();
    affected.insert(rule.entry_node_id);
    if let Some(eid) = rule.exit_node_id {
        affected.insert(eid);
    }
    if let Some(eg_id) = rule.egress_node_id {
        affected.insert(eg_id);
    }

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
    if let Some(entry_id) = req.entry_node_id {
        rule.entry_node_id = entry_id;
    }
    if let Some(port) = req.listen_port {
        rule.listen_port = port;
    }
    if let Some(ref ip_opt) = req.entry_outbound_ip {
        rule.entry_outbound_ip =
            validate_optional_ipv4(&normalize_opt_ip(ip_opt).into(), "入口出站 IP")
                .map_err(AppError::bad_request)?;
    }
    if let Some(exit_opt) = req.exit_node_id {
        rule.exit_node_id = exit_opt;
    }
    if let Some(ix_port_opt) = req.ix_port {
        rule.ix_port = ix_port_opt;
    }
    if let Some(ref ip_opt) = req.exit_outbound_ip {
        rule.exit_outbound_ip =
            validate_optional_ipv4(&normalize_opt_ip(ip_opt).into(), "IX 出口出站 IP")
                .map_err(AppError::bad_request)?;
    }
    if let Some(eg_opt) = req.egress_node_id {
        rule.egress_node_id = eg_opt;
    }
    if let Some(eg_port_opt) = req.egress_port {
        rule.egress_port = eg_port_opt;
    }
    if let Some(ref ip_opt) = req.egress_outbound_ip {
        rule.egress_outbound_ip =
            validate_optional_ipv4(&normalize_opt_ip(ip_opt).into(), "出口节点出站 IP")
                .map_err(AppError::bad_request)?;
    }
    if let Some(eg_pp) = req.egress_proxy_protocol {
        rule.egress_proxy_protocol = eg_pp;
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

    let entry_node = nodes
        .iter()
        .find(|n| n.id == rule.entry_node_id)
        .ok_or_else(|| AppError::bad_request("入口节点不存在"))?;

    if !check_port_available(
        entry_node.id,
        rule.listen_port,
        rule.protocol,
        &rules,
        Some(rule.id),
    ) {
        return Err(AppError::conflict(format!(
            "入口节点 {} 的端口 {} 已被占用",
            entry_node.name, rule.listen_port
        )));
    }

    match rule.mode {
        RuleMode::Direct => {
            rule.exit_node_id = None;
            rule.ix_port = None;
            rule.exit_outbound_ip = None;
            rule.ix_proxy_protocol = false;
        }
        RuleMode::IxChain => {
            let exit_id = rule
                .exit_node_id
                .ok_or_else(|| AppError::bad_request("IX 专线模式必须选择出口节点"))?;
            if exit_id == rule.entry_node_id {
                return Err(AppError::bad_request("入口节点和 IX 出口节点不能是同一台机器"));
            }
            let exit_node = nodes
                .iter()
                .find(|n| n.id == exit_id)
                .ok_or_else(|| AppError::bad_request("IX 出口节点不存在"))?;
            if exit_node.private_ip.trim().is_empty() && exit_node.public_ip.trim().is_empty() {
                return Err(AppError::bad_request(format!(
                    "IX 出口节点 {} 未填写内网专线 IP 或公网 IP",
                    exit_node.name
                )));
            }
            let ix_port = match rule.ix_port {
                Some(p) => {
                    if !check_port_available(exit_node.id, p, rule.protocol, &rules, Some(rule.id))
                    {
                        return Err(AppError::conflict(format!(
                            "IX 出口节点 {} 的端口 {} 已被占用",
                            exit_node.name, p
                        )));
                    }
                    p
                }
                None => {
                    let (host_tcp, host_udp) =
                        state.db.get_node_occupied_ports(exit_node.id).await?;
                    auto_assign_port(
                        exit_node,
                        rule.protocol,
                        &rules,
                        Some(rule.id),
                        &host_tcp,
                        &host_udp,
                    )
                    .map_err(AppError::bad_request)?
                }
            };
            rule.ix_port = Some(ix_port);
            affected.insert(exit_id);
        }
    }

    match rule.egress_node_id {
        None => {
            rule.egress_port = None;
            rule.egress_outbound_ip = None;
            rule.egress_proxy_protocol = false;
        }
        Some(eg_id) => {
            if eg_id == rule.entry_node_id {
                return Err(AppError::bad_request("入口节点和出口节点不能是同一台机器"));
            }
            if rule.mode == RuleMode::IxChain && rule.exit_node_id == Some(eg_id) {
                return Err(AppError::bad_request("IX 出口节点和出口节点不能是同一台机器"));
            }
            let egress_node = nodes
                .iter()
                .find(|n| n.id == eg_id)
                .ok_or_else(|| AppError::bad_request("出口节点不存在"))?;
            if egress_hop_host(egress_node).is_empty() {
                return Err(AppError::bad_request(format!(
                    "出口节点 {} 未填写公网 IP 或内网 IP",
                    egress_node.name
                )));
            }
            let eg_port = match rule.egress_port {
                Some(p) => {
                    if !check_port_available(
                        egress_node.id,
                        p,
                        rule.protocol,
                        &rules,
                        Some(rule.id),
                    ) {
                        return Err(AppError::conflict(format!(
                            "出口节点 {} 的端口 {} 已被占用",
                            egress_node.name, p
                        )));
                    }
                    p
                }
                None => {
                    let (host_tcp, host_udp) =
                        state.db.get_node_occupied_ports(egress_node.id).await?;
                    auto_assign_port(
                        egress_node,
                        rule.protocol,
                        &rules,
                        Some(rule.id),
                        &host_tcp,
                        &host_udp,
                    )
                    .map_err(AppError::bad_request)?
                }
            };
            rule.egress_port = Some(eg_port);
            affected.insert(eg_id);
        }
    }

    affected.insert(rule.entry_node_id);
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
    let mut affected = vec![rule.entry_node_id];
    if let Some(eid) = rule.exit_node_id {
        affected.push(eid);
    }
    if let Some(eg_id) = rule.egress_node_id {
        affected.push(eg_id);
    }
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
    let mut affected = vec![rule.entry_node_id];
    if let Some(eid) = rule.exit_node_id {
        affected.push(eid);
    }
    if let Some(eg_id) = rule.egress_node_id {
        affected.push(eg_id);
    }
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

    let egress_target_spec = |eg_id: i64, bind_ip: &Option<String>| -> (Vec<DiagTargetSpec>, Option<String>) {
        match (node_map.get(&eg_id), rule.egress_port) {
            (Some(eg_node), Some(port)) if port > 0 => {
                let host = egress_hop_host(eg_node);
                if host.is_empty() {
                    (
                        Vec::new(),
                        Some("出口节点未配置公网或内网 IP，无法定位下一跳".to_string()),
                    )
                } else {
                    (
                        vec![DiagTargetSpec {
                            target: format_host_port(host, port),
                            outbound_bind_ipv4: bind_ip.clone(),
                            protocol: rule_proto,
                        }],
                        None,
                    )
                }
            }
            (None, _) => (Vec::new(), Some("出口节点不存在".to_string())),
            (_, _) => (Vec::new(), Some("规则缺少出口节点中继端口".to_string())),
        }
    };

    struct PlannedHop {
        role: &'static str,
        hop_index: u8,
        node_id: i64,
        targets: Vec<DiagTargetSpec>,
        pre_err: Option<String>,
    }

    let mut plan: Vec<PlannedHop> = Vec::new();

    match rule.mode {
        RuleMode::Direct => match rule.egress_node_id {
            None => {
                let (targets, pre_err) = final_specs(&rule.entry_outbound_ip);
                plan.push(PlannedHop {
                    role: "inbound",
                    hop_index: 0,
                    node_id: rule.entry_node_id,
                    targets,
                    pre_err,
                });
            }
            Some(eg_id) => {
                let (in_targets, in_err) = egress_target_spec(eg_id, &rule.entry_outbound_ip);
                plan.push(PlannedHop {
                    role: "inbound",
                    hop_index: 0,
                    node_id: rule.entry_node_id,
                    targets: in_targets,
                    pre_err: in_err,
                });
                let (eg_targets, eg_err) = final_specs(&rule.egress_outbound_ip);
                plan.push(PlannedHop {
                    role: "outbound",
                    hop_index: 1,
                    node_id: eg_id,
                    targets: eg_targets,
                    pre_err: eg_err,
                });
            }
        },
        RuleMode::IxChain => {
            let Some(exit_id) = rule.exit_node_id else {
                return Err(AppError::bad_request("IX 专线规则缺少 IX 出口节点"));
            };
            let (in_targets, in_err) = match (node_map.get(&exit_id), rule.ix_port) {
                (Some(exit), Some(port)) if port > 0 => {
                    let ix_host = ix_hop_host(exit);
                    if ix_host.is_empty() {
                        (
                            Vec::new(),
                            Some("IX 出口节点未配置内网或公网 IP，无法定位下一跳".to_string()),
                        )
                    } else {
                        (
                            vec![DiagTargetSpec {
                                target: format_host_port(ix_host, port),
                                outbound_bind_ipv4: rule.entry_outbound_ip.clone(),
                                protocol: rule_proto,
                            }],
                            None,
                        )
                    }
                }
                (None, _) => (Vec::new(), Some("IX 出口节点不存在".to_string())),
                (_, _) => (Vec::new(), Some("IX 专线规则缺少 IX 端口".to_string())),
            };

            plan.push(PlannedHop {
                role: "inbound",
                hop_index: 0,
                node_id: rule.entry_node_id,
                targets: in_targets,
                pre_err: in_err,
            });

            match rule.egress_node_id {
                None => {
                    let (out_targets, out_err) = final_specs(&rule.exit_outbound_ip);
                    plan.push(PlannedHop {
                        role: "outbound",
                        hop_index: 1,
                        node_id: exit_id,
                        targets: out_targets,
                        pre_err: out_err,
                    });
                }
                Some(eg_id) => {
                    let (mid_targets, mid_err) = egress_target_spec(eg_id, &rule.exit_outbound_ip);
                    plan.push(PlannedHop {
                        role: "outbound",
                        hop_index: 1,
                        node_id: exit_id,
                        targets: mid_targets,
                        pre_err: mid_err,
                    });
                    let (eg_targets, eg_err) = final_specs(&rule.egress_outbound_ip);
                    plan.push(PlannedHop {
                        role: "outbound",
                        hop_index: 2,
                        node_id: eg_id,
                        targets: eg_targets,
                        pre_err: eg_err,
                    });
                }
            }
        }
    }

    let hop_futs = plan.into_iter().map(|h| {
        let hub = &state.hub;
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

    Ok(Json(RuleDiagResponse {
        rule_id: rule.id,
        rule_name: rule.name,
        mode: rule.mode,
        inbound,
        outbounds,
        backend: RuleDiagBackendSummary {
            sent,
            failed,
            received,
        },
    }))
}

async fn node_config(
    NodeAuth(node): NodeAuth,
    State(state): State<AppState>,
) -> Result<Json<NodeConfigResponse>, AppError> {
    Ok(Json(state.build_node_config(node.id).await?))
}

async fn node_report(
    NodeAuth(node): NodeAuth,
    State(state): State<AppState>,
    Json(report): Json<NodeStatusReport>,
) -> Result<Json<serde_json::Value>, AppError> {
    state.db.upsert_node_status(node.id, &report).await?;
    let applied = state.db.apply_traffic(node.id, &report.traffic).await?;
    state
        .telemetry
        .record_node_report(node.id, &report.traffic, &applied)
        .await;
    if let Some(health) = report.security_health.clone() {
        state
            .telemetry
            .record_node_security_health(node.id, health)
            .await;
    }
    if !report.rule_latencies.is_empty() {
        let rules = state.db.list_rules().await?;
        let entry_rule_ids: HashSet<i64> = rules
            .into_iter()
            .filter(|r| r.entry_node_id == node.id && r.protocol != Protocol::Udp)
            .map(|r| r.id)
            .collect();
        state
            .telemetry
            .record_rule_latencies(&report.rule_latencies, &entry_rule_ids)
            .await;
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

async fn handle_node_ws(socket: WebSocket, node_id: i64, state: AppState) {
    let (mut sender, mut receiver) = socket.split();
    let (conn_id, mut rx) = state.hub.register(node_id).await;

    if let Ok(cfg) = state.build_node_config(node_id).await {
        if let Ok(text) = serde_json::to_string(&WsServerMessage::ConfigSnapshot(cfg)) {
            if sender.send(Message::Text(text.into())).await.is_err() {
                state.hub.unregister(node_id, conn_id).await;
                return;
            }
        }
    }

    let mut ping_tick = tokio::time::interval(Duration::from_secs(25));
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
                if sender.send(Message::Text(text.into())).await.is_err() {
                    break;
                }
            }
            _ = ping_tick.tick() => {
                if let Ok(text) = serde_json::to_string(&WsServerMessage::Ping) {
                    if sender.send(Message::Text(text.into())).await.is_err() {
                        break;
                    }
                }
            }
            ws_in = receiver.next() => {
                match ws_in {
                    Some(Ok(Message::Text(text))) => {
                        if let Ok(msg) = serde_json::from_str::<WsNodeMessage>(&text) {
                            state.hub.dispatch_node_message(msg).await;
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

    let _node = state
        .db
        .get_node(id)
        .await?
        .ok_or_else(|| AppError::not_found("节点不存在"))?;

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
                    WsNodeMessage::DiagResult { .. } => {}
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
                    line_tag: String::new(),
                    port_range: "10000-60000".to_string(),
                    remark: String::new(),
                    is_po_intranet: false,
                    proxy_protocol: String::new(),
                    proxy_host: String::new(),
                    proxy_port: None,
                    proxy_username: String::new(),
                    proxy_password: String::new(),
                },
                "tok-v6",
            )
            .await
            .expect("create v6 node");
        assert_eq!(created.ip_stack, conduit_deck_shared::models::IpStack::Ipv6);

        let mut updated = created.clone();
        updated.ip_stack = conduit_deck_shared::models::IpStack::Dual;
        db.update_node_record(&updated)
            .await
            .expect("update dual node");
        let fetched = db.get_node(created.id).await.expect("get").unwrap();
        assert_eq!(fetched.ip_stack, conduit_deck_shared::models::IpStack::Dual);
    }

    #[test]
    fn builds_upgrade_scripts_respecting_role_ip_stack_and_proxy() {
        let base_node = Node {
            id: 1,
            name: "Entry-V4".into(),
            role: NodeRole::Entry,
            ip_stack: IpStack::Ipv4,
            token: "tok-entry".into(),
            public_ip: "1.1.1.1".into(),
            private_ip: String::new(),
            region: "HK".into(),
            line_tag: String::new(),
            port_range: "10000-60000".into(),
            remark: String::new(),
            is_po_intranet: false,
            proxy_protocol: String::new(),
            proxy_host: String::new(),
            proxy_port: None,
            proxy_username: String::new(),
            proxy_password: String::new(),
            created_at: String::new(),
        };

        let s_entry = build_node_upgrade_script(&base_node, "https://conduit.example.com/");
        assert!(s_entry.contains("-u 'https://conduit.example.com' -t 'tok-entry' -s 'conduit-deck-entry'"));
        assert!(!s_entry.contains("--listen6"));
        assert!(!s_entry.contains("--proxy"));

        let mut exit_v6 = base_node.clone();
        exit_v6.role = NodeRole::Exit;
        exit_v6.ip_stack = IpStack::Ipv6;
        exit_v6.token = "tok-v6".into();
        let s_v6 = build_node_upgrade_script(&exit_v6, "https://conduit.example.com");
        assert!(s_v6.contains("-s 'conduit-deck-exit' --listen \"\" --listen6 \"::\""));

        let mut relay_dual_po = base_node;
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
    }
}
