use std::net::{Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

use conduit_deck_shared::models::{BlockedProtocol, ProxyProtocolVersion};
use conduit_deck_shared::protocol::ProxyProtocolConfig;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

use super::admission::SourceAdmissionLimiter;
use super::outbound;
use super::protocol_filter::{self, SniffDecision, SNIFF_MAX_BYTES};
use super::proxy_protocol;
use super::selector::TargetSelector;
use super::splice;
use crate::metrics::{ConnectionTracker, RuleTrafficHandle, TrafficCounter};

const PROXY_HEADER_TIMEOUT: Duration = Duration::from_secs(5);
const SINGLE_TARGET_DIAL_BUDGET: Duration = Duration::from_secs(5);
const TOTAL_DIAL_BUDGET: Duration = Duration::from_secs(12);
const PRE_DIAL_SNIFF_WAIT: Duration = Duration::from_millis(500);
const SNIFF_MORE_TIMEOUT: Duration = Duration::from_millis(1000);
const SNIFF_TOTAL_BUDGET: Duration = Duration::from_secs(3);
const MAX_CONNS_PER_IP: usize = 1024;
const MAX_TOTAL_CONNS: usize = 16384;

#[allow(clippy::too_many_arguments)]
pub async fn serve_tcp_listener(
    listener: TcpListener,
    targets: Vec<String>,
    selector: Arc<TargetSelector>,
    counter: Arc<TrafficCounter>,
    connections: Arc<ConnectionTracker>,
    rule_id: i64,
    source_ipv4: Option<Ipv4Addr>,
    proxy_protocol: Arc<ProxyProtocolConfig>,
    blocked_protocols: Arc<Vec<BlockedProtocol>>,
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
                let blocked_protocols = Arc::clone(&blocked_protocols);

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
                        &blocked_protocols,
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

enum PreDialSniff {
    Allowed,
    ClientEof,
    Blocked(BlockedProtocol),
    DeferredToPostDial,
}

async fn sniff_pre_dial(
    inbound: &mut TcpStream,
    buf: &mut Vec<u8>,
    blocked: &[BlockedProtocol],
) -> Result<PreDialSniff, Box<dyn std::error::Error + Send + Sync>> {
    let mut chunk = [0u8; 2048];
    if buf.is_empty() {
        match tokio::time::timeout(PRE_DIAL_SNIFF_WAIT, inbound.read(&mut chunk)).await {
            Ok(Ok(0)) => return Ok(PreDialSniff::ClientEof),
            Ok(Ok(n)) => buf.extend_from_slice(&chunk[..n]),
            Ok(Err(e)) => return Err(e.into()),
            Err(_) => return Ok(PreDialSniff::DeferredToPostDial),
        }
    }

    let deadline = tokio::time::Instant::now() + SNIFF_TOTAL_BUDGET;
    loop {
        let inspect = &buf[..buf.len().min(SNIFF_MAX_BYTES)];
        match protocol_filter::classify_partial(inspect, blocked) {
            SniffDecision::Block(p) => return Ok(PreDialSniff::Blocked(p)),
            SniffDecision::Allow => return Ok(PreDialSniff::Allowed),
            SniffDecision::NeedMore(pending_proto) => {
                if buf.len() >= SNIFF_MAX_BYTES {
                    let proto = protocol_filter::classify_final(inspect, blocked)
                        .unwrap_or(pending_proto);
                    return Ok(PreDialSniff::Blocked(proto));
                }
                let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
                if remaining.is_zero() {
                    let proto = protocol_filter::classify_final(inspect, blocked)
                        .unwrap_or(pending_proto);
                    return Ok(PreDialSniff::Blocked(proto));
                }
                match tokio::time::timeout(
                    SNIFF_MORE_TIMEOUT.min(remaining),
                    inbound.read(&mut chunk),
                )
                .await
                {
                    Ok(Ok(0)) => {
                        if let Some(p) = protocol_filter::classify_final(inspect, blocked) {
                            return Ok(PreDialSniff::Blocked(p));
                        }
                        return Ok(PreDialSniff::Allowed);
                    }
                    Ok(Ok(n)) => buf.extend_from_slice(&chunk[..n]),
                    Ok(Err(e)) => return Err(e.into()),
                    Err(_) => {
                        let proto = protocol_filter::classify_final(inspect, blocked)
                            .unwrap_or(pending_proto);
                        return Ok(PreDialSniff::Blocked(proto));
                    }
                }
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn forward_until_client_classified(
    inbound: TcpStream,
    outbound: TcpStream,
    buf: &mut Vec<u8>,
    blocked: &[BlockedProtocol],
    bytes: &RuleTrafficHandle,
    rule_id: i64,
    real_client: SocketAddr,
) -> Result<Option<(TcpStream, TcpStream)>, Box<dyn std::error::Error + Send + Sync>> {
    let (mut in_r, mut in_w) = inbound.into_split();
    let (out_r, out_w) = outbound.into_split();

    let mut in_buf = [0u8; 2048];
    let mut s2c_buf = [0u8; 16 * 1024];
    let mut s2c_pos = 0usize;
    let mut s2c_len = 0usize;
    let mut server_eof = false;
    let mut in_w_shutdown_sent = false;
    let mut total_deadline: Option<tokio::time::Instant> = None;
    let mut more_deadline: Option<tokio::time::Instant> = None;
    let mut pending_proto: Option<BlockedProtocol> = None;

    loop {
        tokio::select! {
            res = in_r.read(&mut in_buf) => {
                match res {
                    Ok(0) => {
                        if buf.is_empty() {
                            if server_eof && s2c_pos == s2c_len {
                                return Ok(None);
                            }
                            break;
                        }
                        let inspect = &buf[..buf.len().min(SNIFF_MAX_BYTES)];
                        if let Some(p) = protocol_filter::classify_final(inspect, blocked) {
                            tracing::info!(
                                "TCP rule {}: blocked protocol '{}' from {}",
                                rule_id,
                                p.as_str(),
                                real_client
                            );
                            return Err(format!("blocked protocol: {}", p.as_str()).into());
                        }
                        break;
                    }
                    Ok(n) => {
                        buf.extend_from_slice(&in_buf[..n]);
                        let total_dl = *total_deadline.get_or_insert_with(|| {
                            tokio::time::Instant::now() + SNIFF_TOTAL_BUDGET
                        });
                        let inspect = &buf[..buf.len().min(SNIFF_MAX_BYTES)];
                        match protocol_filter::classify_partial(inspect, blocked) {
                            SniffDecision::Block(p) => {
                                tracing::info!(
                                    "TCP rule {}: blocked protocol '{}' from {}",
                                    rule_id,
                                    p.as_str(),
                                    real_client
                                );
                                return Err(format!("blocked protocol: {}", p.as_str()).into());
                            }
                            SniffDecision::Allow => break,
                            SniffDecision::NeedMore(p) => {
                                let now = tokio::time::Instant::now();
                                if buf.len() >= SNIFF_MAX_BYTES || now >= total_dl {
                                    let final_proto = protocol_filter::classify_final(inspect, blocked)
                                        .unwrap_or(p);
                                    tracing::info!(
                                        "TCP rule {}: blocked protocol '{}' from {}",
                                        rule_id,
                                        final_proto.as_str(),
                                        real_client
                                    );
                                    return Err(format!("blocked protocol: {}", final_proto.as_str()).into());
                                }
                                pending_proto = Some(p);
                                more_deadline = Some((now + SNIFF_MORE_TIMEOUT).min(total_dl));
                            }
                        }
                    }
                    Err(e) => return Err(e.into()),
                }
            }
            _ = async {
                if let Some(dl) = more_deadline {
                    tokio::time::sleep_until(dl).await;
                } else {
                    std::future::pending::<()>().await;
                }
            } => {
                let inspect = &buf[..buf.len().min(SNIFF_MAX_BYTES)];
                let p = pending_proto.expect("more_deadline set alongside pending_proto");
                let final_proto = protocol_filter::classify_final(inspect, blocked).unwrap_or(p);
                tracing::info!(
                    "TCP rule {}: blocked protocol '{}' from {}",
                    rule_id,
                    final_proto.as_str(),
                    real_client
                );
                return Err(format!("blocked protocol: {}", final_proto.as_str()).into());
            }
            res = out_r.readable(), if !server_eof && s2c_pos == s2c_len => {
                res?;
                match out_r.try_read(&mut s2c_buf) {
                    Ok(0) => {
                        server_eof = true;
                        if !in_w_shutdown_sent {
                            let _ = in_w.shutdown().await;
                            in_w_shutdown_sent = true;
                        }
                    }
                    Ok(n) => {
                        s2c_pos = 0;
                        s2c_len = n;
                    }
                    Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => continue,
                    Err(e) => return Err(e.into()),
                }
            }
            res = in_w.writable(), if s2c_pos < s2c_len => {
                res?;
                match in_w.try_write(&s2c_buf[s2c_pos..s2c_len]) {
                    Ok(0) => {
                        return Err(std::io::Error::new(
                            std::io::ErrorKind::WriteZero,
                            "inbound write zero",
                        )
                        .into());
                    }
                    Ok(w) => {
                        s2c_pos += w;
                        bytes.add_download(w as u64);
                        if s2c_pos == s2c_len && server_eof && !in_w_shutdown_sent {
                            let _ = in_w.shutdown().await;
                            in_w_shutdown_sent = true;
                        }
                    }
                    Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => continue,
                    Err(e) => return Err(e.into()),
                }
            }
        }
    }

    if s2c_pos < s2c_len {
        let remaining = &s2c_buf[s2c_pos..s2c_len];
        in_w.write_all(remaining).await?;
        bytes.add_download(remaining.len() as u64);
    }
    if server_eof && !in_w_shutdown_sent {
        let _ = in_w.shutdown().await;
    }

    let inbound = in_r
        .reunite(in_w)
        .map_err(|_| "failed to reunite inbound TCP stream")?;
    let outbound = out_r
        .reunite(out_w)
        .map_err(|_| "failed to reunite outbound TCP stream")?;
    Ok(Some((inbound, outbound)))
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
    blocked_protocols: &[BlockedProtocol],
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let local_addr = inbound.local_addr()?;
    let (real_client, real_dst, mut initial_payload) = if proxy_protocol.accept {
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

    let deferred = if blocked_protocols.is_empty() {
        false
    } else {
        match sniff_pre_dial(&mut inbound, &mut initial_payload, blocked_protocols).await? {
            PreDialSniff::Allowed => false,
            PreDialSniff::ClientEof => return Ok(()),
            PreDialSniff::Blocked(proto) => {
                tracing::info!(
                    "TCP rule {}: blocked protocol '{}' from {}",
                    rule_id,
                    proto.as_str(),
                    real_client
                );
                return Err(format!("blocked protocol: {}", proto.as_str()).into());
            }
            PreDialSniff::DeferredToPostDial => true,
        }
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
    if deferred {
        let Some((reunited_in, reunited_out)) = forward_until_client_classified(
            inbound,
            outbound,
            &mut initial_payload,
            blocked_protocols,
            &bytes,
            rule_id,
            real_client,
        )
        .await?
        else {
            return Ok(());
        };
        inbound = reunited_in;
        outbound = reunited_out;
    }

    if !initial_payload.is_empty() {
        outbound.write_all(&initial_payload).await?;
        bytes.add_upload(initial_payload.len() as u64);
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
