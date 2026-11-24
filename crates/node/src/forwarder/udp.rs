use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::time::{Duration, Instant};

use dashmap::mapref::entry::Entry;
use dashmap::DashMap;
use tokio::net::UdpSocket;
use tokio::sync::oneshot;

use super::outbound;
use super::selector::TargetSelector;
use crate::metrics::{ConnectionTracker, TrafficCounter};

const UDP_BUF_SIZE: usize = 65535;
const UDP_SESSION_TIMEOUT: Duration = Duration::from_secs(60);
const CLEANUP_INTERVAL: Duration = Duration::from_secs(15);
const MAX_SESSIONS_PER_IP: usize = 1024;
const MAX_TOTAL_SESSIONS: usize = 16384;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum SourceKey {
    V4(Ipv4Addr),
    V6Prefix64(u64),
}

impl SourceKey {
    fn of(ip: IpAddr) -> Self {
        match ip {
            IpAddr::V4(v4) => Self::V4(v4),
            IpAddr::V6(v6) => match v6.to_ipv4_mapped() {
                Some(v4) => Self::V4(v4),
                None => Self::V6Prefix64((u128::from(v6) >> 64) as u64),
            },
        }
    }
}

struct UdpSession {
    outbound: Arc<UdpSocket>,
    last_active: Instant,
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

    let sessions: Arc<DashMap<SocketAddr, UdpSession>> = Arc::new(DashMap::new());
    let sessions_cleanup = Arc::clone(&sessions);
    let sweeper = tokio::spawn(async move {
        let mut tick = tokio::time::interval(CLEANUP_INTERVAL);
        loop {
            tick.tick().await;
            sessions_cleanup.retain(|_, s| s.last_active.elapsed() < UDP_SESSION_TIMEOUT);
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
    let mut buf = vec![0u8; UDP_BUF_SIZE];

    loop {
        let (n, client_addr) = inbound.recv_from(&mut buf).await?;
        let payload = &buf[..n];

        let existing = sessions.get_mut(&client_addr).map(|mut entry| {
            entry.last_active = Instant::now();
            Arc::clone(&entry.outbound)
        });

        let out_sock = if let Some(sock) = existing {
            sock
        } else {
            if sessions.len() >= MAX_TOTAL_SESSIONS {
                continue;
            }
            let src_key = SourceKey::of(client_addr.ip());
            let same_ip_count = sessions
                .iter()
                .filter(|r| SourceKey::of(r.key().ip()) == src_key)
                .count();
            if same_ip_count >= MAX_SESSIONS_PER_IP {
                continue;
            }

            let Some(sock) = create_session(
                &inbound,
                client_addr,
                &targets,
                &selector,
                source_ipv4,
                &sessions,
                bytes.clone(),
                Arc::clone(&connections),
            )
            .await
            else {
                continue;
            };
            sock
        };

        if let Err(e) = out_sock.send(payload).await {
            tracing::debug!("UDP rule {} send err for {}: {}", rule_id, client_addr, e);
        } else {
            bytes.add_upload(n as u64);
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
            Some(_) => addrs.iter().copied().find(SocketAddr::is_ipv4).unwrap_or(addrs[0]),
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
    let (stop_tx, mut stop_rx) = oneshot::channel();

    match sessions.entry(client_addr) {
        Entry::Occupied(mut e) => {
            e.get_mut().last_active = Instant::now();
            return Some(Arc::clone(&e.get().outbound));
        }
        Entry::Vacant(e) => {
            e.insert(UdpSession {
                outbound: Arc::clone(&sock),
                last_active: Instant::now(),
                _stop: stop_tx,
            });
        }
    }

    let inbound_reply = Arc::clone(inbound);
    let outbound_read = Arc::clone(&sock);
    let sessions_ref = Arc::clone(sessions);

    tokio::spawn(async move {
        let _conn_guard = connections.enter();
        let mut reply_buf = vec![0u8; UDP_BUF_SIZE];
        loop {
            tokio::select! {
                _ = &mut stop_rx => break,
                res = outbound_read.recv(&mut reply_buf) => {
                    match res {
                        Ok(n) => {
                            if let Some(mut s) = sessions_ref.get_mut(&client_addr) {
                                s.last_active = Instant::now();
                            }
                            if inbound_reply.send_to(&reply_buf[..n], client_addr).await.is_ok() {
                                bytes.add_download(n as u64);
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
