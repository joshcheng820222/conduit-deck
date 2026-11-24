use std::net::Ipv4Addr;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use futures_util::{future::join_all, SinkExt, StreamExt};
use conduit_deck_shared::protocol::{
    DiagTargetResult, NodeConfigResponse, NodeStatusReport, WsNodeMessage, WsServerMessage,
};
use reqwest::Client;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::{mpsc, Mutex};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::header::{HeaderValue, AUTHORIZATION};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::WebSocketStream;

use crate::config::NodeConfig;
use crate::forwarder::manager::ForwarderManager;
use crate::metrics::{
    collect_interfaces, collect_occupied_ports, ConnectionTracker, MetricsCollector, TrafficCounter,
};
use crate::probe::LatencyProber;
use crate::proxy::connect_tcp_via_proxy;
use crate::terminal::TerminalManager;

pub struct ControlClient {
    http: Client,
    cfg: NodeConfig,
}

impl ControlClient {
    pub fn new(cfg: NodeConfig) -> Self {
        let mut builder = Client::builder().timeout(Duration::from_secs(10));
        if let Some(ref proxy_cfg) = cfg.control_proxy {
            let proxy = reqwest::Proxy::all(proxy_cfg.reqwest_url()).unwrap_or_else(|e| {
                tracing::error!(
                    "invalid control proxy {}: {}",
                    proxy_cfg.redacted_display(),
                    e
                );
                std::process::exit(1);
            });
            builder = builder.proxy(proxy);
        }
        let http = builder.build().expect("reqwest client");
        Self { http, cfg }
    }

    pub async fn fetch_config(&self) -> Result<NodeConfigResponse, String> {
        let url = format!("{}/api/v1/node/config", self.cfg.panel_url);
        let resp = self
            .http
            .get(&url)
            .bearer_auth(&self.cfg.token)
            .send()
            .await
            .map_err(|e| format!("GET {url}: {e}"))?;
        if !resp.status().is_success() {
            return Err(format!("GET {url} returned HTTP {}", resp.status()));
        }
        resp.json::<NodeConfigResponse>()
            .await
            .map_err(|e| format!("decode config: {e}"))
    }

    pub async fn report_status(&self, report: &NodeStatusReport) -> Result<(), String> {
        let url = format!("{}/api/v1/node/report", self.cfg.panel_url);
        let resp = self
            .http
            .post(&url)
            .bearer_auth(&self.cfg.token)
            .json(report)
            .send()
            .await
            .map_err(|e| format!("POST {url}: {e}"))?;
        if !resp.status().is_success() {
            return Err(format!("POST {url} returned HTTP {}", resp.status()));
        }
        Ok(())
    }

    fn ws_url(&self) -> String {
        let base = if let Some(rest) = self.cfg.panel_url.strip_prefix("https://") {
            format!("wss://{rest}")
        } else if let Some(rest) = self.cfg.panel_url.strip_prefix("http://") {
            format!("ws://{rest}")
        } else {
            self.cfg.panel_url.clone()
        };
        format!("{base}/api/v1/node/ws")
    }
}

pub fn load_cached_config(path: &Path) -> Option<NodeConfigResponse> {
    let raw = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&raw).ok()
}

pub fn save_cached_config(path: &Path, cfg: &NodeConfigResponse) {
    if let Ok(json) = serde_json::to_string_pretty(cfg) {
        let _ = std::fs::write(path, json);
    }
}

async fn handle_ws_stream<S>(
    ws_stream: WebSocketStream<S>,
    client: &Arc<ControlClient>,
    manager: &Arc<Mutex<ForwarderManager>>,
    cache_path: &Path,
) where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let (mut write, mut read) = ws_stream.split();
    let (node_tx, mut node_rx) = mpsc::unbounded_channel::<WsNodeMessage>();
    let diag_tx = node_tx.clone();
    let terminals = TerminalManager::new(node_tx);

    loop {
        tokio::select! {
            out = node_rx.recv() => {
                let Some(node_msg) = out else { break; };
                if let Ok(text) = serde_json::to_string(&node_msg) {
                    if write.send(Message::Text(text.into())).await.is_err() {
                        break;
                    }
                }
            }
            frame = read.next() => {
                match frame {
                    Some(Ok(Message::Text(text))) => match serde_json::from_str::<WsServerMessage>(&text) {
                        Ok(WsServerMessage::ConfigSnapshot(cfg)) => {
                            manager.lock().await.apply_config(&cfg).await;
                            save_cached_config(cache_path, &cfg);
                        }
                        Ok(WsServerMessage::ConfigChanged) => {
                            if let Ok(cfg) = client.fetch_config().await {
                                manager.lock().await.apply_config(&cfg).await;
                                save_cached_config(cache_path, &cfg);
                            }
                        }
                        Ok(WsServerMessage::Ping) => {}
                        Ok(WsServerMessage::TermOpen { session_id, cols, rows }) => {
                            terminals.open(session_id, cols, rows).await;
                        }
                        Ok(WsServerMessage::TermInput { session_id, data_b64 }) => {
                            terminals.write(&session_id, &data_b64).await;
                        }
                        Ok(WsServerMessage::TermResize { session_id, cols, rows }) => {
                            terminals.resize(&session_id, cols, rows).await;
                        }
                        Ok(WsServerMessage::TermClose { session_id }) => {
                            terminals.close(&session_id).await;
                        }
                        Ok(WsServerMessage::DiagProbe { request_id, targets }) => {
                            let tx = diag_tx.clone();
                            tokio::spawn(async move {
                                let futures = targets.into_iter().map(|spec| async move {
                                    let bind_ip = match spec.outbound_bind_ipv4.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                                        Some(raw) => match raw.parse::<Ipv4Addr>() {
                                            Ok(ip) => Some(ip),
                                            Err(e) => {
                                                return DiagTargetResult {
                                                    target: spec.target,
                                                    ok: false,
                                                    latency_ms: None,
                                                    error: Some(format!("无效出站源 IPv4 '{raw}': {e}")),
                                                };
                                            }
                                        },
                                        None => None,
                                    };
                                    match crate::probe::probe_tcp_target_detailed(
                                        &spec.target,
                                        bind_ip,
                                        Duration::from_secs(3),
                                    )
                                    .await
                                    {
                                        Ok(ms) => DiagTargetResult {
                                            target: spec.target,
                                            ok: true,
                                            latency_ms: Some(ms.round().max(0.0) as u32),
                                            error: None,
                                        },
                                        Err(e) => DiagTargetResult {
                                            target: spec.target,
                                            ok: false,
                                            latency_ms: None,
                                            error: Some(e),
                                        },
                                    }
                                });
                                let results = join_all(futures).await;
                                let _ = tx.send(WsNodeMessage::DiagResult { request_id, results });
                            });
                        }
                        Err(e) => {
                            tracing::debug!("WS parse error: {}", e);
                        }
                    },
                    Some(Ok(Message::Ping(payload))) => {
                        if write.send(Message::Pong(payload)).await.is_err() {
                            break;
                        }
                    }
                    Some(Ok(Message::Close(_))) | None => break,
                    Some(Err(e)) => {
                        tracing::warn!("websocket error: {}", e);
                        break;
                    }
                    _ => {}
                }
            }
        }
    }

    terminals.close_all().await;
}

pub async fn run_ws_loop(
    client: Arc<ControlClient>,
    manager: Arc<Mutex<ForwarderManager>>,
    cache_path: std::path::PathBuf,
) {
    let mut backoff_secs = 1u64;
    loop {
        let ws_url = client.ws_url();
        let req_res = ws_url.clone().into_client_request().and_then(|mut req| {
            let val = HeaderValue::from_str(&format!("Bearer {}", client.cfg.token))
                .map_err(|e| tokio_tungstenite::tungstenite::Error::HttpFormat(e.into()))?;
            req.headers_mut().insert(AUTHORIZATION, val);
            Ok(req)
        });

        match req_res {
            Ok(req) => {
                if let Some(ref proxy_cfg) = client.cfg.control_proxy {
                    let uri = req.uri().clone();
                    let is_tls = uri
                        .scheme_str()
                        .is_some_and(|s| s.eq_ignore_ascii_case("wss"));
                    let host = uri.host().unwrap_or("").to_string();
                    let port = uri.port_u16().unwrap_or(if is_tls { 443 } else { 80 });
                    if host.is_empty() {
                        tracing::error!("websocket URL missing host: {}", ws_url);
                    } else {
                        match connect_tcp_via_proxy(proxy_cfg, &host, port).await {
                            Ok(tcp_stream) => {
                                if is_tls {
                                    match tokio_tungstenite::client_async_tls(req, tcp_stream).await
                                    {
                                        Ok((ws_stream, _)) => {
                                            tracing::info!(
                                                "websocket connected to {} via {}",
                                                ws_url,
                                                proxy_cfg.redacted_display()
                                            );
                                            backoff_secs = 1;
                                            handle_ws_stream(
                                                ws_stream,
                                                &client,
                                                &manager,
                                                &cache_path,
                                            )
                                            .await;
                                            tracing::warn!("websocket disconnected");
                                        }
                                        Err(e) => {
                                            tracing::warn!(
                                                "proxied wss handshake failed: {}",
                                                e
                                            );
                                        }
                                    }
                                } else {
                                    match tokio_tungstenite::client_async(req, tcp_stream).await {
                                        Ok((ws_stream, _)) => {
                                            tracing::info!(
                                                "websocket connected to {} via {}",
                                                ws_url,
                                                proxy_cfg.redacted_display()
                                            );
                                            backoff_secs = 1;
                                            handle_ws_stream(
                                                ws_stream,
                                                &client,
                                                &manager,
                                                &cache_path,
                                            )
                                            .await;
                                            tracing::warn!("websocket disconnected");
                                        }
                                        Err(e) => {
                                            tracing::warn!("proxied ws handshake failed: {}", e);
                                        }
                                    }
                                }
                            }
                            Err(e) => {
                                tracing::warn!("websocket proxy tunnel failed: {}", e);
                            }
                        }
                    }
                } else {
                    match tokio_tungstenite::connect_async(req).await {
                        Ok((ws_stream, _)) => {
                            tracing::info!("websocket connected to {}", ws_url);
                            backoff_secs = 1;
                            handle_ws_stream(ws_stream, &client, &manager, &cache_path).await;
                            tracing::warn!("websocket disconnected");
                        }
                        Err(e) => {
                            tracing::warn!("websocket connect failed: {}", e);
                        }
                    }
                }
            }
            Err(e) => {
                tracing::error!("invalid websocket request: {}", e);
            }
        }

        tokio::time::sleep(Duration::from_secs(backoff_secs)).await;
        backoff_secs = (backoff_secs * 2).min(30);
    }
}

pub async fn run_poll_and_report_loop(
    client: Arc<ControlClient>,
    manager: Arc<Mutex<ForwarderManager>>,
    counter: Arc<TrafficCounter>,
    connections: Arc<ConnectionTracker>,
    prober: Arc<LatencyProber>,
    cache_path: std::path::PathBuf,
    poll_interval: u64,
) {
    let mut collector = MetricsCollector::new();
    let mut security = crate::security::SecurityHealthCollector::new();
    let mut ticker = tokio::time::interval(Duration::from_secs(poll_interval));

    loop {
        ticker.tick().await;

        match client.fetch_config().await {
            Ok(cfg) => {
                manager.lock().await.apply_config(&cfg).await;
                save_cached_config(&cache_path, &cfg);
            }
            Err(e) => {
                tracing::warn!("config poll failed: {}", e);
            }
        }

        let (cpu_usage, mem_usage, uptime_secs) = collector.sample();
        let security_health = Some(security.sample());
        let listener_errors = manager.lock().await.take_listener_errors().await;
        let traffic = counter.drain_deltas();
        let (occupied_tcp_ports, occupied_udp_ports) = collect_occupied_ports();
        let rule_latencies = prober.snapshot().await;
        let report = NodeStatusReport {
            node_version: env!("CARGO_PKG_VERSION").to_string(),
            cpu_usage,
            mem_usage,
            active_connections: connections.count(),
            uptime_secs,
            interfaces: collect_interfaces(),
            listener_errors,
            traffic,
            occupied_tcp_ports,
            occupied_udp_ports,
            rule_latencies,
            security_health,
        };

        if let Err(e) = client.report_status(&report).await {
            tracing::warn!("status report failed: {}", e);
        }
    }
}
