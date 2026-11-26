use std::collections::HashMap;
use std::net::{Ipv4Addr, SocketAddr};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use dashmap::mapref::entry::Entry;
use dashmap::DashMap;
use tokio::net::UdpSocket;
use tokio::sync::oneshot;

use super::admission::{SourceAdmissionGuard, SourceAdmissionLimiter};
use super::outbound;
use super::selector::TargetSelector;
use super::udp_batch::{self, UdpConnectedBatch, UdpInboundBatch};
use crate::metrics::{ConnectionTracker, TrafficCounter};

const UDP_SESSION_TIMEOUT: Duration = Duration::from_secs(60);
const CLEANUP_INTERVAL: Duration = Duration::from_secs(15);
const MAX_SESSIONS_PER_IP: usize = 1024;
const MAX_TOTAL_SESSIONS: usize = 16384;

struct UdpSession {
    outbound: Arc<UdpSocket>,
    last_active_ms: Arc<AtomicU64>,
    _admission: SourceAdmissionGuard,
    _stop: oneshot::Sender<()>,
}

pub async fn serve_udp_listener(
    inbound: Arc<UdpSocket>,
    targets: Vec<String>,
    selector: Arc<TargetSelector>,
    counter: Arc<TrafficCounter>,
    connections: Arc<ConnectionTracker>,
    rule_id: i64,
    source_ipv4: Option<Ipv4Addr>,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let listen_addr = inbound
        .local_addr()
        .unwrap_or_else(|_| SocketAddr::from(([0, 0, 0, 0], 0)));
    tracing::info!(
        "UDP listening on {} (rule {}, bind_ipv4={:?})",
        listen_addr,
        rule_id,
        source_ipv4
    );

    let epoch = Instant::now();
    let admission = SourceAdmissionLimiter::new(MAX_SESSIONS_PER_IP, MAX_TOTAL_SESSIONS);
    let sessions: Arc<DashMap<SocketAddr, UdpSession>> = Arc::new(DashMap::new());
    let sessions_cleanup = Arc::clone(&sessions);
    let timeout_ms = UDP_SESSION_TIMEOUT.as_millis() as u64;
    let sweeper = tokio::spawn(async move {
        let mut tick = tokio::time::interval(CLEANUP_INTERVAL);
        loop {
            tick.tick().await;
            let now_ms = epoch.elapsed().as_millis() as u64;
            sessions_cleanup.retain(|_, s| {
                now_ms.saturating_sub(s.last_active_ms.load(Ordering::Relaxed)) < timeout_ms
            });
        }
    });

    struct Guard(tokio::task::AbortHandle, Arc<DashMap<SocketAddr, UdpSession>>);
    impl Drop for Guard {
        fn drop(&mut self) {
            self.0.abort();
            self.1.clear();
        }
    }
    let _guard = Guard(sweeper.abort_handle(), Arc::clone(&sessions));

    let bytes = counter.handle(rule_id);
    let mut rx_batch = UdpInboundBatch::new();

    loop {
        let count = rx_batch.recv_batch(&inbound).await?;
        if count == 0 {
            continue;
        }
        let now_ms = epoch.elapsed().as_millis() as u64;
        let mut idx = 0usize;

        while idx < count {
            let (_, client_addr) = rx_batch.packet(idx);
            let run_start = idx;
            idx += 1;

            while idx < count && rx_batch.packet(idx).1 == client_addr {
                idx += 1;
            }

            let existing = sessions.get(&client_addr).map(|entry| {
                entry.last_active_ms.store(now_ms, Ordering::Relaxed);
                Arc::clone(&entry.outbound)
            });

            let out_sock = if let Some(sock) = existing {
                sock
            } else {
                let Some(admission_guard) = admission.try_acquire(client_addr.ip()) else {
                    continue;
                };
                let Some(sock) = create_session(
                    &inbound,
                    client_addr,
                    &targets,
                    &selector,
                    source_ipv4,
                    &sessions,
                    epoch,
                    now_ms,
                    admission_guard,
                    bytes.clone(),
                    Arc::clone(&connections),
                )
                .await
                else {
                    continue;
                };
                sock
            };

            let sent =
                udp_batch::send_connected_range(&out_sock, &rx_batch, run_start..idx).await;
            if sent > 0 {
                bytes.add_upload(sent);
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn create_session(
    inbound: &Arc<UdpSocket>,
    client_addr: SocketAddr,
    targets: &[String],
    selector: &TargetSelector,
    source_ipv4: Option<Ipv4Addr>,
    sessions: &Arc<DashMap<SocketAddr, UdpSession>>,
    epoch: Instant,
    now_ms: u64,
    admission_guard: SourceAdmissionGuard,
    bytes: crate::metrics::RuleTrafficHandle,
    connections: Arc<ConnectionTracker>,
) -> Option<Arc<UdpSocket>> {
    let mut chosen_sock: Option<UdpSocket> = None;
    let mut resolved_cache: HashMap<usize, SocketAddr> = HashMap::new();

    for idx in selector.order() {
        let Some(target_str) = targets.get(idx) else {
            continue;
        };
        let addrs = match outbound::resolve_cached(target_str).await {
            Ok(a) if !a.is_empty() => a,
            _ => {
                selector.report(idx, false);
                continue;
            }
        };
        let target_addr = match source_ipv4 {
            Some(_) => addrs
                .iter()
                .copied()
                .find(SocketAddr::is_ipv4)
                .unwrap_or(addrs[0]),
            None => addrs[0],
        };
        resolved_cache.insert(idx, target_addr);
        match outbound::udp_outbound_socket(target_addr, source_ipv4).await {
            Ok(sock) => {
                if sock.connect(target_addr).await.is_ok() {
                    selector.report(idx, true);
                    chosen_sock = Some(sock);
                    break;
                } else {
                    selector.report(idx, false);
                }
            }
            Err(_) => {
                selector.report(idx, false);
            }
        }
    }

    let sock = Arc::new(chosen_sock?);
    let last_active_ms = Arc::new(AtomicU64::new(now_ms));
    let (stop_tx, mut stop_rx) = oneshot::channel();

    match sessions.entry(client_addr) {
        Entry::Occupied(e) => {
            e.get().last_active_ms.store(now_ms, Ordering::Relaxed);
            return Some(Arc::clone(&e.get().outbound));
        }
        Entry::Vacant(e) => {
            e.insert(UdpSession {
                outbound: Arc::clone(&sock),
                last_active_ms: Arc::clone(&last_active_ms),
                _admission: admission_guard,
                _stop: stop_tx,
            });
        }
    }

    let inbound_reply = Arc::clone(inbound);
    let outbound_read = Arc::clone(&sock);

    tokio::spawn(async move {
        let _conn_guard = connections.enter();
        let mut reply_batch = UdpConnectedBatch::new();
        loop {
            tokio::select! {
                _ = &mut stop_rx => break,
                res = reply_batch.recv_batch(&outbound_read) => {
                    match res {
                        Ok(0) => continue,
                        Ok(_) => {
                            let active_ms = epoch.elapsed().as_millis() as u64;
                            last_active_ms.store(active_ms, Ordering::Relaxed);
                            let sent = udp_batch::send_to_burst(&inbound_reply, &reply_batch, client_addr).await;
                            if sent > 0 {
                                bytes.add_download(sent);
                            }
                        }
                        Err(_) => break,
                    }
                }
            }
        }
    });

    Some(sock)
}

#[cfg(test)]
mod tests {
    use super::*;
    use conduit_deck_shared::models::LoadBalanceStrategy;

    #[tokio::test]
    async fn forwards_udp_bursts_and_tracks_exact_upload_download_bytes() {
        let echo = Arc::new(UdpSocket::bind("127.0.0.1:0").await.expect("bind echo"));
        let echo_addr = echo.local_addr().unwrap();
        let echo_task = {
            let echo = Arc::clone(&echo);
            tokio::spawn(async move {
                let mut buf = [0u8; 2048];
                while let Ok((n, peer)) = echo.recv_from(&mut buf).await {
                    let _ = echo.send_to(&buf[..n], peer).await;
                }
            })
        };

        let relay = Arc::new(UdpSocket::bind("127.0.0.1:0").await.expect("bind relay"));
        let relay_addr = relay.local_addr().unwrap();
        let counter = Arc::new(TrafficCounter::new());
        let connections = Arc::new(ConnectionTracker::new());
        let selector = Arc::new(TargetSelector::new(LoadBalanceStrategy::First, 1));

        let relay_task = tokio::spawn(serve_udp_listener(
            Arc::clone(&relay),
            vec![echo_addr.to_string()],
            selector,
            Arc::clone(&counter),
            connections,
            42,
            None,
        ));

        let client = UdpSocket::bind("127.0.0.1:0").await.expect("bind client");
        let payloads: Vec<Vec<u8>> = (0..8)
            .map(|i| format!("packet-burst-{i:02}-payload").into_bytes())
            .collect();
        let expected_bytes: u64 = payloads.iter().map(|p| p.len() as u64).sum();

        for p in &payloads {
            client.send_to(p, relay_addr).await.unwrap();
        }

        let mut received = 0usize;
        let mut total_rx_bytes = 0u64;
        let mut buf = [0u8; 2048];
        for _ in 0..payloads.len() {
            let (n, _) = tokio::time::timeout(Duration::from_secs(2), client.recv_from(&mut buf))
                .await
                .expect("udp echo timeout")
                .expect("udp recv");
            received += 1;
            total_rx_bytes += n as u64;
        }

        assert_eq!(received, payloads.len());
        assert_eq!(total_rx_bytes, expected_bytes);

        let deltas = counter.drain_deltas();
        assert_eq!(deltas.len(), 1);
        assert_eq!(deltas[0].rule_id, 42);
        assert_eq!(deltas[0].upload, expected_bytes);
        assert_eq!(deltas[0].download, expected_bytes);

        relay_task.abort();
        echo_task.abort();
    }
}
