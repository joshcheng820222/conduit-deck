use std::net::{Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

use conduit_deck_shared::models::ProxyProtocolVersion;
use conduit_deck_shared::protocol::ProxyProtocolConfig;
use tokio::io::AsyncWriteExt;
use tokio::net::{TcpListener, TcpStream};

use super::admission::SourceAdmissionLimiter;
use super::outbound;
use super::proxy_protocol;
use super::selector::TargetSelector;
use super::splice;
use crate::metrics::{ConnectionTracker, TrafficCounter};

const PROXY_HEADER_TIMEOUT: Duration = Duration::from_secs(5);
const SINGLE_TARGET_DIAL_BUDGET: Duration = Duration::from_secs(5);
const TOTAL_DIAL_BUDGET: Duration = Duration::from_secs(12);
const MAX_CONNS_PER_IP: usize = 1024;
const MAX_TOTAL_CONNS: usize = 16384;

pub async fn serve_tcp_listener(
    listener: TcpListener,
    targets: Vec<String>,
    selector: Arc<TargetSelector>,
    counter: Arc<TrafficCounter>,
    connections: Arc<ConnectionTracker>,
    rule_id: i64,
    source_ipv4: Option<Ipv4Addr>,
    proxy_protocol: Arc<ProxyProtocolConfig>,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let listen_addr = listener
        .local_addr()
        .unwrap_or_else(|_| SocketAddr::from(([0, 0, 0, 0], 0)));
    tracing::info!(
        "TCP listening on {} (rule {}, bind_ipv4={:?})",
        listen_addr,
        rule_id,
        source_ipv4
    );

    let admission = SourceAdmissionLimiter::new(MAX_CONNS_PER_IP, MAX_TOTAL_CONNS);

    loop {
        match listener.accept().await {
            Ok((inbound, client_addr)) => {
                let Some(admission_guard) = admission.try_acquire(client_addr.ip()) else {
                    tracing::debug!(
                        "TCP rule {} admission limit reached for {}, dropping connection",
                        rule_id,
                        client_addr
                    );
                    drop(inbound);
                    continue;
                };

                let _ = inbound.set_nodelay(true);
                outbound::apply_keepalive(&inbound);

                let targets = targets.clone();
                let selector = Arc::clone(&selector);
                let counter = Arc::clone(&counter);
                let connections = Arc::clone(&connections);
                let proxy_protocol = Arc::clone(&proxy_protocol);

                tokio::spawn(async move {
                    let _admission = admission_guard;
                    let _conn_guard = connections.enter();
                    if let Err(e) = handle_tcp_connection(
                        inbound,
                        client_addr,
                        targets,
                        selector,
                        counter,
                        rule_id,
                        source_ipv4,
                        &proxy_protocol,
                    )
                    .await
                    {
                        tracing::debug!("TCP rule {} conn {} ended: {}", rule_id, client_addr, e);
                    }
                });
            }
            Err(e) => {
                if is_transient_accept_error(&e) {
                    tracing::warn!(
                        "TCP accept transient error on {} (rule {}): {}; retrying",
                        listen_addr,
                        rule_id,
                        e
                    );
                    tokio::time::sleep(Duration::from_millis(100)).await;
                } else {
                    return Err(Box::new(e));
                }
            }
        }
    }
}

fn is_transient_accept_error(e: &std::io::Error) -> bool {
    use std::io::ErrorKind;
    matches!(
        e.kind(),
        ErrorKind::Interrupted
            | ErrorKind::WouldBlock
            | ErrorKind::TimedOut
            | ErrorKind::ResourceBusy
    ) || e
        .raw_os_error()
        .is_some_and(|c| matches!(c, 24 | 23 | 105 | 12))
}

async fn dial_targets_with_budget<'a>(
    targets: &'a [String],
    selector: &TargetSelector,
    source_ipv4: Option<Ipv4Addr>,
) -> Result<TcpStream, Vec<String>> {
    let total_deadline = tokio::time::Instant::now() + TOTAL_DIAL_BUDGET;
    let mut failures = Vec::new();
    for idx in selector.order() {
        let Some(target) = targets.get(idx) else {
            continue;
        };
        let remaining = total_deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            failures.push("total dial budget exhausted".to_string());
            break;
        }
        let budget = SINGLE_TARGET_DIAL_BUDGET.min(remaining);
        match tokio::time::timeout(
            budget,
            outbound::tcp_connect_with_budget(target, source_ipv4, budget),
        )
        .await
        {
            Ok(Ok(stream)) => {
                selector.report(idx, true);
                return Ok(stream);
            }
            Ok(Err(e)) => {
                selector.report(idx, false);
                failures.push(format!("{target} -> {e}"));
            }
            Err(_) => {
                selector.report(idx, false);
                failures.push(format!("{target} -> timed out after {budget:?}"));
            }
        }
    }
    Err(failures)
}

#[allow(clippy::too_many_arguments)]
async fn handle_tcp_connection(
    mut inbound: TcpStream,
    client_addr: SocketAddr,
    targets: Vec<String>,
    selector: Arc<TargetSelector>,
    counter: Arc<TrafficCounter>,
    rule_id: i64,
    source_ipv4: Option<Ipv4Addr>,
    proxy_protocol: &ProxyProtocolConfig,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let local_addr = inbound.local_addr()?;
    let (real_client, real_dst, leftover) = if proxy_protocol.accept {
        if !proxy_protocol::peer_trusted(client_addr.ip(), &proxy_protocol.trusted) {
            tracing::warn!(
                "TCP rule {}: {} rejected by PROXY protocol trusted list",
                rule_id,
                client_addr
            );
            return Err("untrusted PROXY protocol peer".into());
        }
        match tokio::time::timeout(
            PROXY_HEADER_TIMEOUT,
            proxy_protocol::read_header(&mut inbound),
        )
        .await
        {
            Ok(Ok(h)) => (
                h.src.unwrap_or(client_addr),
                h.dst.unwrap_or(local_addr),
                h.leftover,
            ),
            Ok(Err(e)) => {
                tracing::warn!(
                    "TCP rule {}: invalid PROXY header from {}: {}",
                    rule_id,
                    client_addr,
                    e
                );
                return Err(e.into());
            }
            Err(_) => {
                return Err("PROXY header timed out".into());
            }
        }
    } else {
        (client_addr, local_addr, Vec::new())
    };

    let mut outbound = dial_targets_with_budget(&targets, &selector, source_ipv4)
        .await
        .map_err(|failures| {
            let msg = failures.join("; ");
            tracing::warn!(
                "TCP rule {}: dial failed for {} — {}",
                rule_id,
                real_client,
                msg
            );
            format!("dial failed: {msg}")
        })?;

    if proxy_protocol.send != ProxyProtocolVersion::Off {
        let hdr = proxy_protocol::encode(proxy_protocol.send, real_client, real_dst);
        outbound.write_all(&hdr).await?;
    }

    let bytes = counter.handle(rule_id);
    if !leftover.is_empty() {
        outbound.write_all(&leftover).await?;
        bytes.add_upload(leftover.len() as u64);
    }

    let up_bytes = bytes.clone();
    let down_bytes = bytes;
    splice::bidirectional_copy(
        inbound,
        outbound,
        move |n| up_bytes.add_upload(n),
        move |n| down_bytes.add_download(n),
    )
    .await?;

    Ok(())
}
