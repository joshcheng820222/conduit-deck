use std::collections::HashSet;
use std::net::IpAddr;
use std::path::Path;
use std::sync::{Arc, RwLock};
use std::time::Duration;

use futures_util::{future::join_all, SinkExt, StreamExt};
use conduit_deck_shared::protocol::{
    NodeConfigResponse, NodeStatusReport, WsNodeMessage, WsServerMessage,
};
use reqwest::Client;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::{mpsc, Mutex};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::header::{HeaderValue, AUTHORIZATION};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::WebSocketStream;

use crate::config::NodeConfig;
use crate::edge::EdgeManager;
use crate::forwarder::manager::ForwarderManager;
use crate::metrics::{
    collect_established_tcp_on_ports, collect_interfaces, collect_occupied_ports,
    ConnectionTracker, MetricsCollector, NicTrafficCollector, TrafficCounter,
};
use crate::probe::LatencyProber;
use crate::proxy::{connect_tcp_via_proxy, ProxyConfig};
use crate::terminal::TerminalManager;

const WS_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const WS_CLIENT_PING_INTERVAL: Duration = Duration::from_secs(25);
const WS_READ_IDLE_TIMEOUT: Duration = Duration::from_secs(75);
const WS_WRITE_TIMEOUT: Duration = Duration::from_secs(15);
const WS_TCP_KEEPALIVE_IDLE: Duration = Duration::from_secs(30);
const WS_TCP_KEEPALIVE_INTERVAL: Duration = Duration::from_secs(10);
#[cfg_attr(
    not(any(
        target_os = "linux",
        target_os = "macos",
        target_os = "android",
        target_os = "freebsd",
        target_os = "netbsd",
        target_os = "ios"
    )),
    allow(dead_code)
)]
const WS_TCP_KEEPALIVE_RETRIES: u32 = 3;

fn configure_ws_tcp_socket(stream: &tokio::net::TcpStream) {
    let _ = stream.set_nodelay(true);
    let ka = socket2::TcpKeepalive::new()
        .with_time(WS_TCP_KEEPALIVE_IDLE)
        .with_interval(WS_TCP_KEEPALIVE_INTERVAL);
    #[cfg(any(
        target_os = "linux",
        target_os = "macos",
        target_os = "android",
        target_os = "freebsd",
        target_os = "netbsd",
        target_os = "ios"
    ))]
    let ka = ka.with_retries(WS_TCP_KEEPALIVE_RETRIES);
    if let Err(e) = socket2::SockRef::from(stream).set_tcp_keepalive(&ka) {
        tracing::debug!("failed to configure websocket TCP keepalive: {}", e);
    }
}

pub struct ControlClient {
    http: Client,
    pub(crate) cfg: NodeConfig,
    known_peer_ips: RwLock<HashSet<IpAddr>>,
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
        Self {
            http,
            cfg,
            known_peer_ips: RwLock::new(HashSet::new()),
        }
    }

    pub fn update_known_peer_ips(&self, raw_ips: &[String]) {
        if let Ok(mut guard) = self.known_peer_ips.write() {
            guard.clear();
            for s in raw_ips {
                if let Ok(ip) = s.trim().parse::<IpAddr>() {
                    guard.insert(crate::net_flow::normalize_ip(ip));
                }
            }
        }
    }

    pub fn snapshot_known_peer_ips(&self) -> HashSet<IpAddr> {
        self.known_peer_ips
            .read()
            .map(|g| g.clone())
            .unwrap_or_default()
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

    pub async fn fetch_ss_rust_script(&self) -> Result<String, String> {
        let url = format!("{}/api/v1/node/ss-rust.sh", self.cfg.panel_url);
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
        resp.text()
            .await
            .map_err(|e| format!("read ss-rust.sh body: {e}"))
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
    edge_manager: &Arc<Mutex<EdgeManager>>,
    cache_path: &Path,
    landing_op_lock: &Arc<Mutex<()>>,
) where
    S: AsyncRead + AsyncWrite + Unpin,
{
    handle_ws_stream_with_timeouts(
        ws_stream,
        client,
        manager,
        edge_manager,
        cache_path,
        landing_op_lock,
        WS_CLIENT_PING_INTERVAL,
        WS_READ_IDLE_TIMEOUT,
        WS_WRITE_TIMEOUT,
    )
    .await;
}

#[allow(clippy::too_many_arguments)]
async fn handle_ws_stream_with_timeouts<S>(
    ws_stream: WebSocketStream<S>,
    client: &Arc<ControlClient>,
    manager: &Arc<Mutex<ForwarderManager>>,
    edge_manager: &Arc<Mutex<EdgeManager>>,
    cache_path: &Path,
    landing_op_lock: &Arc<Mutex<()>>,
    ping_interval: Duration,
    read_idle_timeout: Duration,
    write_timeout: Duration,
) where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let (mut write, mut read) = ws_stream.split();
    let (node_tx, mut node_rx) = mpsc::unbounded_channel::<WsNodeMessage>();
    let diag_tx = node_tx.clone();
    let terminals = TerminalManager::new(node_tx, client.cfg.disable_terminal);

    let mut last_rx = tokio::time::Instant::now();
    let idle_deadline = tokio::time::sleep_until(last_rx + read_idle_timeout);
    tokio::pin!(idle_deadline);

    let mut ping_tick = tokio::time::interval(ping_interval);
    ping_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    ping_tick.tick().await;

    loop {
        tokio::select! {
            out = node_rx.recv() => {
                let Some(node_msg) = out else { break; };
                if let Ok(text) = serde_json::to_string(&node_msg) {
                    match tokio::time::timeout(write_timeout, write.send(Message::Text(text.into()))).await {
                        Ok(Ok(())) => {}
                        Ok(Err(e)) => {
                            tracing::warn!("websocket send error: {}", e);
                            break;
                        }
                        Err(_) => {
                            tracing::warn!("websocket send timed out after {:?}, forcing reconnect", write_timeout);
                            break;
                        }
                    }
                }
            }
            _ = ping_tick.tick() => {
                match tokio::time::timeout(write_timeout, write.send(Message::Ping(vec![1u8].into()))).await {
                    Ok(Ok(())) => {}
                    Ok(Err(e)) => {
                        tracing::warn!("websocket ping send error: {}", e);
                        break;
                    }
                    Err(_) => {
                        tracing::warn!("websocket ping write timed out after {:?}, forcing reconnect", write_timeout);
                        break;
                    }
                }
            }
            _ = &mut idle_deadline => {
                tracing::warn!(
                    "websocket read idle timeout ({:?} without server frame), forcing reconnect",
                    read_idle_timeout
                );
                break;
            }
            frame = read.next() => {
                match frame {
                    Some(Ok(Message::Text(text))) => {
                        last_rx = tokio::time::Instant::now();
                        idle_deadline.as_mut().reset(last_rx + read_idle_timeout);
                        match serde_json::from_str::<WsServerMessage>(&text) {
                            Ok(WsServerMessage::ConfigSnapshot(cfg)) => {
                                client.update_known_peer_ips(&cfg.peer_ips);
                                manager.lock().await.apply_config(&cfg).await;
                                edge_manager.lock().await.apply_config(cfg.edge.as_ref()).await;
                                save_cached_config(cache_path, &cfg);
                            }
                            Ok(WsServerMessage::ConfigChanged) => {
                                if let Ok(cfg) = client.fetch_config().await {
                                    client.update_known_peer_ips(&cfg.peer_ips);
                                    manager.lock().await.apply_config(&cfg).await;
                                    edge_manager.lock().await.apply_config(cfg.edge.as_ref()).await;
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
                                    let futures = targets.into_iter().map(|spec| {
                                        crate::probe::diagnose_target_spec(spec, Duration::from_secs(3))
                                    });
                                    let results = join_all(futures).await;
                                    let _ = tx.send(WsNodeMessage::DiagResult { request_id, results });
                                });
                            }
                            Ok(WsServerMessage::LandingRequest { request_id, action }) => {
                                let tx = diag_tx.clone();
                                let client_ref = Arc::clone(client);
                                let cache_buf = cache_path.to_path_buf();
                                let op_lock = Arc::clone(landing_op_lock);
                                let disable_term = client.cfg.disable_terminal;
                                tokio::spawn(async move {
                                    let result = crate::landing::execute_landing_action(
                                        &client_ref,
                                        &cache_buf,
                                        disable_term,
                                        &op_lock,
                                        action,
                                    )
                                    .await;
                                    let _ = tx.send(WsNodeMessage::LandingResult { request_id, result });
                                });
                            }
                            Ok(WsServerMessage::ApplyTcpTuning { request_id, tuning }) => {
                                let tx = diag_tx.clone();
                                let disable_term = client.cfg.disable_terminal;
                                tokio::spawn(async move {
                                    let result = tokio::task::spawn_blocking(move || {
                                        crate::tcp_tuning::apply_tcp_tuning(&tuning, disable_term)
                                    })
                                    .await
                                    .unwrap_or_else(|e| conduit_deck_shared::models::TcpTuningResult {
                                        ok: false,
                                        message: format!("执行 TCP 调优任务失败: {e}"),
                                        tcp_state: None,
                                    });
                                    let _ = tx.send(WsNodeMessage::TcpTuningResult {
                                        request_id,
                                        result,
                                    });
                                });
                            }
                            Err(e) => {
                                tracing::debug!("WS parse error: {}", e);
                            }
                        }
                    }
                    Some(Ok(Message::Ping(payload))) => {
                        last_rx = tokio::time::Instant::now();
                        idle_deadline.as_mut().reset(last_rx + read_idle_timeout);
                        match tokio::time::timeout(write_timeout, write.send(Message::Pong(payload))).await {
                            Ok(Ok(())) => {}
                            Ok(Err(e)) => {
                                tracing::warn!("websocket pong send error: {}", e);
                                break;
                            }
                            Err(_) => {
                                tracing::warn!("websocket pong write timed out after {:?}, forcing reconnect", write_timeout);
                                break;
                            }
                        }
                    }
                    Some(Ok(Message::Binary(_)))
                    | Some(Ok(Message::Pong(_)))
                    | Some(Ok(Message::Frame(_))) => {
                        last_rx = tokio::time::Instant::now();
                        idle_deadline.as_mut().reset(last_rx + read_idle_timeout);
                    }
                    Some(Ok(Message::Close(_))) | None => break,
                    Some(Err(e)) => {
                        tracing::warn!("websocket error: {}", e);
                        break;
                    }
                }
            }
        }
    }

    terminals.close_all().await;
}

async fn connect_ws_tcp(
    uri: &tokio_tungstenite::tungstenite::http::Uri,
    proxy_cfg: Option<&ProxyConfig>,
    ws_url: &str,
) -> Option<(tokio::net::TcpStream, bool)> {
    let is_tls = uri
        .scheme_str()
        .is_some_and(|s| s.eq_ignore_ascii_case("wss"));
    let host = uri.host().unwrap_or("").to_string();
    let port = uri.port_u16().unwrap_or(if is_tls { 443 } else { 80 });
    if host.is_empty() {
        tracing::error!("websocket URL missing host: {}", ws_url);
        return None;
    }

    let tcp_stream = if let Some(proxy) = proxy_cfg {
        match tokio::time::timeout(
            WS_CONNECT_TIMEOUT,
            connect_tcp_via_proxy(proxy, &host, port),
        )
        .await
        {
            Ok(Ok(stream)) => stream,
            Ok(Err(e)) => {
                tracing::warn!("websocket proxy tunnel failed: {}", e);
                return None;
            }
            Err(_) => {
                tracing::warn!(
                    "websocket proxy tunnel timed out after {:?}",
                    WS_CONNECT_TIMEOUT
                );
                return None;
            }
        }
    } else {
        let connect_host = host.trim_matches(|c| c == '[' || c == ']');
        match tokio::time::timeout(
            WS_CONNECT_TIMEOUT,
            tokio::net::TcpStream::connect((connect_host, port)),
        )
        .await
        {
            Ok(Ok(stream)) => stream,
            Ok(Err(e)) => {
                tracing::warn!("websocket TCP connect failed: {}", e);
                return None;
            }
            Err(_) => {
                tracing::warn!(
                    "websocket TCP connect timed out after {:?}",
                    WS_CONNECT_TIMEOUT
                );
                return None;
            }
        }
    };

    configure_ws_tcp_socket(&tcp_stream);
    Some((tcp_stream, is_tls))
}

#[allow(clippy::too_many_arguments)]
async fn handle_ws_handshake_outcome<S, R, E>(
    outcome: Result<Result<(WebSocketStream<S>, R), E>, tokio::time::error::Elapsed>,
    scheme: &str,
    ws_url: &str,
    via_label: &str,
    backoff_secs: &mut u64,
    client: &Arc<ControlClient>,
    manager: &Arc<Mutex<ForwarderManager>>,
    edge_manager: &Arc<Mutex<EdgeManager>>,
    cache_path: &Path,
    landing_op_lock: &Arc<Mutex<()>>,
) where
    S: AsyncRead + AsyncWrite + Unpin,
    E: std::fmt::Display,
{
    match outcome {
        Ok(Ok((ws_stream, _))) => {
            tracing::info!("websocket connected to {}{}", ws_url, via_label);
            *backoff_secs = 1;
            handle_ws_stream(
                ws_stream,
                client,
                manager,
                edge_manager,
                cache_path,
                landing_op_lock,
            )
            .await;
            tracing::warn!("websocket disconnected");
        }
        Ok(Err(e)) => {
            tracing::warn!("{} handshake failed{}: {}", scheme, via_label, e);
        }
        Err(_) => {
            tracing::warn!(
                "{} handshake timed out after {:?}{}",
                scheme,
                WS_CONNECT_TIMEOUT,
                via_label
            );
        }
    }
}

pub async fn run_ws_loop(
    client: Arc<ControlClient>,
    manager: Arc<Mutex<ForwarderManager>>,
    edge_manager: Arc<Mutex<EdgeManager>>,
    cache_path: std::path::PathBuf,
) {
    let mut backoff_secs = 1u64;
    let landing_op_lock = Arc::new(Mutex::new(()));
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
                if let Some((tcp_stream, is_tls)) =
                    connect_ws_tcp(req.uri(), client.cfg.control_proxy.as_ref(), &ws_url).await
                {
                    let via_label = client
                        .cfg
                        .control_proxy
                        .as_ref()
                        .map(|p| format!(" via {}", p.redacted_display()))
                        .unwrap_or_default();
                    if is_tls {
                        let outcome = tokio::time::timeout(
                            WS_CONNECT_TIMEOUT,
                            tokio_tungstenite::client_async_tls(req, tcp_stream),
                        )
                        .await;
                        handle_ws_handshake_outcome(
                            outcome,
                            "wss",
                            &ws_url,
                            &via_label,
                            &mut backoff_secs,
                            &client,
                            &manager,
                            &edge_manager,
                            &cache_path,
                            &landing_op_lock,
                        )
                        .await;
                    } else {
                        let outcome = tokio::time::timeout(
                            WS_CONNECT_TIMEOUT,
                            tokio_tungstenite::client_async(req, tcp_stream),
                        )
                        .await;
                        handle_ws_handshake_outcome(
                            outcome,
                            "ws",
                            &ws_url,
                            &via_label,
                            &mut backoff_secs,
                            &client,
                            &manager,
                            &edge_manager,
                            &cache_path,
                            &landing_op_lock,
                        )
                        .await;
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

#[allow(clippy::too_many_arguments)]
pub async fn run_poll_and_report_loop(
    client: Arc<ControlClient>,
    manager: Arc<Mutex<ForwarderManager>>,
    edge_manager: Arc<Mutex<EdgeManager>>,
    counter: Arc<TrafficCounter>,
    connections: Arc<ConnectionTracker>,
    prober: Arc<LatencyProber>,
    cache_path: std::path::PathBuf,
    poll_interval: u64,
) {
    let mut collector = MetricsCollector::new();
    let mut security = crate::security::SecurityHealthCollector::new();
    let mut nic_traffic = NicTrafficCollector::new();
    let mut net_flow = crate::net_flow::NetFlowCollector::new();
    let mut ticker = tokio::time::interval(Duration::from_secs(poll_interval));

    loop {
        ticker.tick().await;

        match client.fetch_config().await {
            Ok(cfg) => {
                client.update_known_peer_ips(&cfg.peer_ips);
                manager.lock().await.apply_config(&cfg).await;
                edge_manager.lock().await.apply_config(cfg.edge.as_ref()).await;
                save_cached_config(&cache_path, &cfg);
            }
            Err(e) => {
                tracing::warn!("config poll failed: {}", e);
            }
        }

        let (cpu_usage, mem_usage, uptime_secs) = collector.sample();
        let security_health = Some(security.sample());
        let (listener_errors, applied_revision) = {
            let mgr = manager.lock().await;
            let errs = mgr.take_listener_errors().await;
            (errs, mgr.applied_revision())
        };
        let traffic = counter.drain_deltas();
        let nic_delta = nic_traffic.peek_delta();
        let (occupied_tcp_ports, occupied_udp_ports) = collect_occupied_ports();
        let landing_protocols = crate::landing::collect_landing_protocol_summaries(
            &occupied_tcp_ports,
            &occupied_udp_ports,
        );
        let landing_tcp_ports: HashSet<u16> = landing_protocols
            .iter()
            .filter(|p| {
                p.installed
                    && p.running
                    && p.port > 0
                    && p.transport != conduit_deck_shared::models::Protocol::Udp
            })
            .map(|p| p.port)
            .collect();
        let active_connections = connections
            .count()
            .saturating_add(collect_established_tcp_on_ports(&landing_tcp_ports));
        let rule_latencies = prober.snapshot().await;
        let interfaces = collect_interfaces();
        let listen_tcp_set: HashSet<u16> = occupied_tcp_ports.iter().copied().collect();
        let known_peers = client.snapshot_known_peer_ips();
        let flow_snapshot = Some(net_flow.sample(&listen_tcp_set, &known_peers, &interfaces));
        let tcp_state = Some(crate::tcp_tuning::inspect_tcp_state());
        let edge_status = edge_manager.lock().await.snapshot_status();
        let report = NodeStatusReport {
            node_version: env!("CARGO_PKG_VERSION").to_string(),
            cpu_usage,
            mem_usage,
            active_connections,
            uptime_secs,
            interfaces,
            listener_errors,
            traffic,
            occupied_tcp_ports,
            occupied_udp_ports,
            rule_latencies,
            security_health,
            terminal_disabled: client.cfg.disable_terminal,
            applied_revision,
            nic_rx_delta: nic_delta.map(|(rx, _)| rx),
            nic_tx_delta: nic_delta.map(|(_, tx)| tx),
            landing_protocols,
            tcp_state,
            flow_snapshot,
            edge_status,
        };

        match client.report_status(&report).await {
            Ok(()) => {
                if let Some((rx, tx)) = nic_delta {
                    nic_traffic.commit_reported(rx, tx);
                }
            }
            Err(e) => {
                tracing::warn!("status report failed: {}", e);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::{TcpListener, TcpStream};
    use tokio::sync::oneshot;

    fn make_test_ws_deps() -> (
        Arc<ControlClient>,
        Arc<Mutex<ForwarderManager>>,
        Arc<Mutex<EdgeManager>>,
        std::path::PathBuf,
    ) {
        let cfg = NodeConfig {
            panel_url: "http://127.0.0.1:18900".to_string(),
            token: "test-token".to_string(),
            poll_interval: 5,
            listen_ipv4: "127.0.0.1".to_string(),
            listen_ipv6: "::1".to_string(),
            default_outbound_ipv4: None,
            control_proxy: None,
            disable_terminal: true,
            cache_path: std::env::temp_dir().join("conduit-deck-ws-test-cache.json"),
        };
        let cache_path = cfg.cache_path.clone();
        let manager = Arc::new(Mutex::new(ForwarderManager::new(
            Arc::new(TrafficCounter::new()),
            Arc::new(ConnectionTracker::new()),
            &cfg,
        )));
        let edge_manager = Arc::new(Mutex::new(EdgeManager::new(&cfg)));
        let client = Arc::new(ControlClient::new(cfg));
        (client, manager, edge_manager, cache_path)
    }

    #[tokio::test]
    async fn ws_client_disconnects_on_read_idle_timeout() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (stop_tx, stop_rx) = oneshot::channel::<()>();

        let server = tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            // Accept the WS handshake and intentionally do not poll `server_ws.next()`
            // so tokio-tungstenite cannot auto-reply with Pong — simulating a dead link.
            let _server_ws = tokio_tungstenite::accept_async(tcp).await.unwrap();
            let _ = stop_rx.await;
        });

        let (ws_stream, _) = tokio_tungstenite::connect_async(format!("ws://{addr}"))
            .await
            .unwrap();
        let (client, manager, edge_manager, cache_path) = make_test_ws_deps();
        let op_lock = Arc::new(Mutex::new(()));

        let started = tokio::time::Instant::now();
        let res = tokio::time::timeout(
            Duration::from_secs(1),
            handle_ws_stream_with_timeouts(
                ws_stream,
                &client,
                &manager,
                &edge_manager,
                &cache_path,
                &op_lock,
                Duration::from_millis(50),
                Duration::from_millis(180),
                Duration::from_secs(1),
            ),
        )
        .await;
        let elapsed = started.elapsed();

        assert!(res.is_ok(), "WS client hung instead of timing out idle read");
        assert!(
            elapsed >= Duration::from_millis(140),
            "exited too early ({elapsed:?}), idle deadline likely did not trigger"
        );
        let _ = stop_tx.send(());
        server.await.unwrap();
    }

    #[tokio::test]
    async fn ws_client_sends_periodic_ping_and_stays_alive_on_pong() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            let mut server_ws = tokio_tungstenite::accept_async(tcp).await.unwrap();
            let started = tokio::time::Instant::now();
            let mut ping_count = 0usize;
            while let Some(Ok(msg)) = server_ws.next().await {
                if let Message::Ping(payload) = msg {
                    ping_count += 1;
                    server_ws.send(Message::Pong(payload)).await.unwrap();
                    if ping_count >= 4 && started.elapsed() >= Duration::from_millis(280) {
                        server_ws.send(Message::Close(None)).await.unwrap();
                        break;
                    }
                }
            }
            ping_count
        });

        let (ws_stream, _) = tokio_tungstenite::connect_async(format!("ws://{addr}"))
            .await
            .unwrap();
        let (client, manager, edge_manager, cache_path) = make_test_ws_deps();
        let op_lock = Arc::new(Mutex::new(()));

        let started = tokio::time::Instant::now();
        let res = tokio::time::timeout(
            Duration::from_secs(2),
            handle_ws_stream_with_timeouts(
                ws_stream,
                &client,
                &manager,
                &edge_manager,
                &cache_path,
                &op_lock,
                Duration::from_millis(50),
                Duration::from_millis(180),
                Duration::from_secs(1),
            ),
        )
        .await;
        let elapsed = started.elapsed();

        assert!(res.is_ok(), "client did not exit promptly after Close");
        assert!(
            elapsed >= Duration::from_millis(250),
            "client disconnected prematurely ({elapsed:?}) despite Pong responses"
        );
        let ping_count = server.await.unwrap();
        assert!(
            ping_count >= 2,
            "expected at least 2 periodic pings, got {ping_count}"
        );
    }

    #[tokio::test]
    async fn ws_client_stays_alive_on_server_json_ping() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            let mut server_ws = tokio_tungstenite::accept_async(tcp).await.unwrap();
            let ping_json = serde_json::to_string(&WsServerMessage::Ping).unwrap();
            for _ in 0..6 {
                tokio::time::sleep(Duration::from_millis(60)).await;
                server_ws
                    .send(Message::Text(ping_json.clone().into()))
                    .await
                    .unwrap();
            }
            server_ws.send(Message::Close(None)).await.unwrap();
        });

        let (ws_stream, _) = tokio_tungstenite::connect_async(format!("ws://{addr}"))
            .await
            .unwrap();
        let (client, manager, edge_manager, cache_path) = make_test_ws_deps();
        let op_lock = Arc::new(Mutex::new(()));

        let started = tokio::time::Instant::now();
        let res = tokio::time::timeout(
            Duration::from_secs(2),
            handle_ws_stream_with_timeouts(
                ws_stream,
                &client,
                &manager,
                &edge_manager,
                &cache_path,
                &op_lock,
                Duration::from_secs(60),
                Duration::from_millis(180),
                Duration::from_secs(1),
            ),
        )
        .await;
        let elapsed = started.elapsed();

        assert!(res.is_ok(), "client did not exit promptly after Close");
        assert!(
            elapsed >= Duration::from_millis(300),
            "client disconnected early ({elapsed:?}) despite server JSON Ping frames"
        );
        server.await.unwrap();
    }

    #[tokio::test]
    async fn configure_ws_tcp_socket_sets_nodelay_and_keepalive() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let accept_task = tokio::spawn(async move { listener.accept().await.unwrap() });
        let stream = TcpStream::connect(addr).await.unwrap();

        configure_ws_tcp_socket(&stream);

        assert!(stream.nodelay().unwrap());
        assert!(socket2::SockRef::from(&stream).keepalive().unwrap());
        let _ = accept_task.await.unwrap();
    }
}
