use std::collections::{HashMap, HashSet, VecDeque};
use std::net::{Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::time::{Duration, Instant};

use conduit_deck_shared::models::Protocol;
use conduit_deck_shared::protocol::{DiagTargetResult, DiagTargetSpec, RuleLatencyReport};
use futures_util::future::join_all;
use tokio::net::UdpSocket;
use tokio::sync::{Mutex, Notify};

use crate::forwarder::manager::{ForwarderManager, ProbeSpec, SmartProbeTarget};
use crate::forwarder::outbound::{self, tcp_connect_with_budget};

const PROBE_INTERVAL_SECS: u64 = 10;
const MAX_SAMPLES: usize = 60;
const PROBE_TIMEOUT: Duration = Duration::from_secs(3);
const UDP_SETTLE_WAIT: Duration = Duration::from_millis(250);
const UDP_MTU_PROBE_STD: usize = 1400;
const UDP_MTU_PROBE_MIN: usize = 1200;

#[derive(Debug, Clone)]
pub struct UdpProbeOutcome {
    pub latency_ms: Option<u32>,
    pub detail: String,
}

#[derive(Debug, Default)]
struct RuleProbeWindow {
    target: String,
    samples: VecDeque<Option<f32>>,
}

#[derive(Clone, Default)]
pub struct LatencyProber {
    inner: Arc<Mutex<HashMap<i64, RuleProbeWindow>>>,
}

impl LatencyProber {
    pub fn new() -> Self {
        Self::default()
    }

    pub async fn record_batch(
        &self,
        active_specs: &[ProbeSpec],
        results: Vec<(i64, String, Option<f32>)>,
    ) {
        let active_ids: HashSet<i64> = active_specs
            .iter()
            .filter(|s| s.protocol == Protocol::Tcp)
            .map(|s| s.rule_id)
            .collect();
        let mut map = self.inner.lock().await;
        map.retain(|id, _| active_ids.contains(id));

        for (rule_id, target, sample) in results {
            if !active_ids.contains(&rule_id) {
                continue;
            }
            let entry = map.entry(rule_id).or_default();
            if entry.target != target {
                entry.target = target;
                entry.samples.clear();
            }
            if entry.samples.len() >= MAX_SAMPLES {
                entry.samples.pop_front();
            }
            entry.samples.push_back(sample);
        }
    }

    pub async fn snapshot(&self) -> Vec<RuleLatencyReport> {
        let map = self.inner.lock().await;
        let mut out: Vec<RuleLatencyReport> = map
            .iter()
            .filter(|(_, w)| !w.samples.is_empty())
            .map(|(&rule_id, w)| {
                let total = w.samples.len();
                let mut ok_sum = 0.0f64;
                let mut ok_count = 0usize;
                for s in &w.samples {
                    if let Some(ms) = s {
                        ok_sum += *ms as f64;
                        ok_count += 1;
                    }
                }
                let failed = total.saturating_sub(ok_count);
                let last_ms = w.samples.back().copied().flatten().map(round_tenth);
                let avg_ms = if ok_count > 0 {
                    Some(round_tenth((ok_sum / ok_count as f64) as f32))
                } else {
                    None
                };
                let loss_pct = if total > 0 {
                    round_tenth((failed as f32 / total as f32) * 100.0)
                } else {
                    0.0
                };
                RuleLatencyReport {
                    rule_id,
                    target: w.target.clone(),
                    last_ms,
                    avg_ms,
                    samples: total.min(u16::MAX as usize) as u16,
                    loss_pct,
                }
            })
            .collect();
        out.sort_by_key(|r| r.rule_id);
        out
    }
}

async fn probe_target_set(
    unique_targets: HashSet<(Option<Ipv4Addr>, String)>,
) -> HashMap<(Option<Ipv4Addr>, String), Option<f32>> {
    let target_probes = unique_targets.into_iter().map(|(src, target)| async move {
        let rtt = probe_tcp_target_detailed(&target, src, PROBE_TIMEOUT)
            .await
            .ok();
        ((src, target), rtt)
    });
    join_all(target_probes).await.into_iter().collect()
}

fn apply_smart_probe_results(
    smart_targets: &[SmartProbeTarget],
    probe_map: &HashMap<(Option<Ipv4Addr>, String), Option<f32>>,
) {
    for st in smart_targets {
        for (idx, target) in st.targets.iter().enumerate() {
            let rtt = if target.trim().is_empty() {
                None
            } else {
                probe_map
                    .get(&(st.source_ipv4, target.clone()))
                    .copied()
                    .flatten()
            };
            for sel in &st.selectors {
                sel.record_probe_rtt(idx, rtt);
            }
        }
    }
}

pub async fn probe_smart_targets_once(smart_targets: &[SmartProbeTarget]) {
    let mut unique_targets: HashSet<(Option<Ipv4Addr>, String)> = HashSet::new();
    for st in smart_targets {
        for t in &st.targets {
            if !t.trim().is_empty() {
                unique_targets.insert((st.source_ipv4, t.clone()));
            }
        }
    }
    if unique_targets.is_empty() {
        return;
    }
    let probe_map = probe_target_set(unique_targets).await;
    apply_smart_probe_results(smart_targets, &probe_map);
}

pub async fn run_probe_loop(
    manager: Arc<Mutex<ForwarderManager>>,
    prober: Arc<LatencyProber>,
    smart_notify: Arc<Notify>,
) {
    let mut ticker = tokio::time::interval(Duration::from_secs(PROBE_INTERVAL_SECS));
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        tokio::select! {
            _ = ticker.tick() => {
                let (mut specs, smart_targets) = {
                    let mgr = manager.lock().await;
                    let specs: Vec<ProbeSpec> = mgr
                        .probe_specs()
                        .into_iter()
                        .filter(|s| s.protocol == Protocol::Tcp)
                        .collect();
                    let smart = mgr.smart_probe_targets();
                    (specs, smart)
                };
                if specs.is_empty() && smart_targets.is_empty() {
                    prober.record_batch(&specs, Vec::new()).await;
                    continue;
                }

                let mut unique_targets: HashSet<(Option<Ipv4Addr>, String)> = specs
                    .iter()
                    .map(|s| (s.source_ipv4, s.target.clone()))
                    .collect();
                for st in &smart_targets {
                    for t in &st.targets {
                        if !t.trim().is_empty() {
                            unique_targets.insert((st.source_ipv4, t.clone()));
                        }
                    }
                }

                let probe_map = probe_target_set(unique_targets).await;
                if !smart_targets.is_empty() {
                    apply_smart_probe_results(&smart_targets, &probe_map);
                    for spec in &mut specs {
                        if let Some(st) = smart_targets
                            .iter()
                            .find(|st| st.rule_id == spec.rule_id && st.source_ipv4 == spec.source_ipv4)
                        {
                            if let Some(sel) = st.selectors.first() {
                                if let Some(preferred) = st
                                    .targets
                                    .get(sel.preferred_index())
                                    .filter(|t| !t.trim().is_empty())
                                {
                                    if probe_map.contains_key(&(spec.source_ipv4, preferred.clone())) {
                                        spec.target = preferred.clone();
                                    }
                                }
                            }
                        }
                    }
                }

                let results = specs
                    .iter()
                    .map(|spec| {
                        let rtt = probe_map
                            .get(&(spec.source_ipv4, spec.target.clone()))
                            .copied()
                            .flatten();
                        (spec.rule_id, spec.target.clone(), rtt)
                    })
                    .collect();
                prober.record_batch(&specs, results).await;
            }
            _ = smart_notify.notified() => {
                tokio::time::sleep(Duration::from_millis(50)).await;
                let smart_targets = manager.lock().await.smart_probe_targets();
                if !smart_targets.is_empty() {
                    probe_smart_targets_once(&smart_targets).await;
                }
            }
        }
    }
}

pub async fn probe_tcp_target_detailed(
    target: &str,
    source_ipv4: Option<Ipv4Addr>,
    timeout: Duration,
) -> Result<f32, String> {
    let started = Instant::now();
    match tcp_connect_with_budget(target, source_ipv4, timeout).await {
        Ok(stream) => {
            drop(stream);
            let ms = (started.elapsed().as_secs_f64() * 1000.0) as f32;
            Ok(round_tenth(ms))
        }
        Err(e) => Err(e.to_string()),
    }
}

/// Probe a UDP target with Don't-Fragment (DF) enabled to detect:
/// 1. DNS/route/source-IP bind failures,
/// 2. ICMP Port Unreachable (`ECONNREFUSED`) from closed UDP endpoints,
/// 3. Path MTU bottlenecks (`1400B` vs `1200B` DF datagram ceiling),
/// 4. Optional active UDP echo RTT when the peer responds.
pub async fn probe_udp_target_detailed(
    target: &str,
    source_ipv4: Option<Ipv4Addr>,
    timeout: Duration,
) -> Result<UdpProbeOutcome, String> {
    let deadline = tokio::time::Instant::now() + timeout;
    let addrs = match tokio::time::timeout_at(deadline, outbound::resolve_cached(target)).await {
        Ok(Ok(a)) if !a.is_empty() => a,
        Ok(Ok(_)) => return Err("无法解析目标地址".to_string()),
        Ok(Err(e)) => return Err(format!("DNS 解析失败: {e}")),
        Err(_) => return Err(format!("DNS 解析超时: {target}")),
    };

    let target_addr = match source_ipv4 {
        Some(_) => addrs
            .iter()
            .copied()
            .find(SocketAddr::is_ipv4)
            .unwrap_or(addrs[0]),
        None => addrs[0],
    };

    let sock = outbound::udp_outbound_socket(target_addr, source_ipv4)
        .await
        .map_err(|e| e.to_string())?;
    sock.connect(target_addr)
        .await
        .map_err(|e| format!("UDP 路由连接失败: {e}"))?;

    let df_enabled = enable_udp_dont_fragment(&sock, target_addr.is_ipv6());

    match send_and_observe_udp(&sock, UDP_MTU_PROBE_STD, deadline, df_enabled).await {
        Ok(outcome) => Ok(outcome),
        Err(UdpAttemptErr::MsgSize) => {
            match send_and_observe_udp(&sock, UDP_MTU_PROBE_MIN, deadline, df_enabled).await {
                Ok(mut fallback) => {
                    fallback.detail = format!(
                        "UDP 可达 · 注意: DF {UDP_MTU_PROBE_STD}B 受限，{UDP_MTU_PROBE_MIN}B 通过 (链路存在低 MTU 瓶颈)"
                    );
                    Ok(fallback)
                }
                Err(UdpAttemptErr::MsgSize) => {
                    Err(format!("链路 Path MTU 过低 (<{UDP_MTU_PROBE_MIN}B DF 投递被拒)"))
                }
                Err(UdpAttemptErr::Fatal(msg)) => Err(msg),
            }
        }
        Err(UdpAttemptErr::Fatal(msg)) => Err(msg),
    }
}

pub async fn diagnose_target_spec(spec: DiagTargetSpec, timeout: Duration) -> DiagTargetResult {
    let bind_ip = match spec
        .outbound_bind_ipv4
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(raw) => match raw.parse::<Ipv4Addr>() {
            Ok(ip) => Some(ip),
            Err(e) => {
                return DiagTargetResult {
                    target: spec.target,
                    ok: false,
                    latency_ms: None,
                    error: Some(format!("无效出站源 IPv4 '{raw}': {e}")),
                    detail: None,
                };
            }
        },
        None => None,
    };

    match spec.protocol {
        Protocol::Tcp => match probe_tcp_target_detailed(&spec.target, bind_ip, timeout).await {
            Ok(ms) => DiagTargetResult {
                target: spec.target,
                ok: true,
                latency_ms: Some(ms.round().max(0.0) as u32),
                error: None,
                detail: Some("TCP 握手通过".to_string()),
            },
            Err(e) => DiagTargetResult {
                target: spec.target,
                ok: false,
                latency_ms: None,
                error: Some(e),
                detail: None,
            },
        },
        Protocol::Udp => match probe_udp_target_detailed(&spec.target, bind_ip, timeout).await {
            Ok(udp_ok) => DiagTargetResult {
                target: spec.target,
                ok: true,
                latency_ms: udp_ok.latency_ms,
                error: None,
                detail: Some(udp_ok.detail),
            },
            Err(e) => DiagTargetResult {
                target: spec.target,
                ok: false,
                latency_ms: None,
                error: Some(e),
                detail: None,
            },
        },
        Protocol::TcpUdp => {
            let (tcp_res, udp_res) = tokio::join!(
                probe_tcp_target_detailed(&spec.target, bind_ip, timeout),
                probe_udp_target_detailed(&spec.target, bind_ip, timeout),
            );
            match (tcp_res, udp_res) {
                (Ok(ms), Ok(udp_ok)) => DiagTargetResult {
                    target: spec.target,
                    ok: true,
                    latency_ms: Some(ms.round().max(0.0) as u32),
                    error: None,
                    detail: Some(format!("TCP 握手通过 · {}", udp_ok.detail)),
                },
                (Ok(ms), Err(udp_err)) => DiagTargetResult {
                    target: spec.target,
                    ok: false,
                    latency_ms: Some(ms.round().max(0.0) as u32),
                    error: Some(format!("TCP 正常 ({:.0}ms) 但 UDP 异常: {udp_err}", ms)),
                    detail: None,
                },
                (Err(tcp_err), Ok(udp_ok)) => DiagTargetResult {
                    target: spec.target,
                    ok: false,
                    latency_ms: udp_ok.latency_ms,
                    error: Some(format!("UDP 正常 ({}) 但 TCP 异常: {tcp_err}", udp_ok.detail)),
                    detail: None,
                },
                (Err(tcp_err), Err(udp_err)) => DiagTargetResult {
                    target: spec.target,
                    ok: false,
                    latency_ms: None,
                    error: Some(format!("TCP: {tcp_err}; UDP: {udp_err}")),
                    detail: None,
                },
            }
        }
    }
}

enum UdpAttemptErr {
    MsgSize,
    Fatal(String),
}

async fn send_and_observe_udp(
    sock: &UdpSocket,
    payload_len: usize,
    deadline: tokio::time::Instant,
    df_enabled: bool,
) -> Result<UdpProbeOutcome, UdpAttemptErr> {
    let payload = vec![0u8; payload_len];
    let started = Instant::now();
    if let Err(e) = sock.send(&payload).await {
        if is_msgsize_error(&e) {
            return Err(UdpAttemptErr::MsgSize);
        }
        if e.kind() == std::io::ErrorKind::ConnectionRefused {
            return Err(UdpAttemptErr::Fatal(
                "UDP 端口不可达 (ICMP Port Unreachable)".to_string(),
            ));
        }
        return Err(UdpAttemptErr::Fatal(format!("UDP 发送失败: {e}")));
    }

    let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
    let wait_window = UDP_SETTLE_WAIT.min(remaining);
    let mut reply_buf = [0u8; 256];
    let df_label = if df_enabled {
        format!("DF {payload_len}B")
    } else {
        format!("{payload_len}B")
    };

    match tokio::time::timeout(wait_window, sock.recv(&mut reply_buf)).await {
        Ok(Ok(_)) => {
            let rtt_ms = (started.elapsed().as_secs_f64() * 1000.0)
                .round()
                .max(0.0) as u32;
            let mtu_suffix = query_socket_mtu(sock)
                .map(|m| format!(", Path MTU {m}"))
                .unwrap_or_default();
            Ok(UdpProbeOutcome {
                latency_ms: Some(rtt_ms),
                detail: format!("UDP 往返响应 · {df_label} 通过{mtu_suffix}"),
            })
        }
        Ok(Err(e)) => {
            if is_msgsize_error(&e) {
                Err(UdpAttemptErr::MsgSize)
            } else if e.kind() == std::io::ErrorKind::ConnectionRefused {
                Err(UdpAttemptErr::Fatal(
                    "UDP 端口不可达 (ICMP Port Unreachable)".to_string(),
                ))
            } else {
                Err(UdpAttemptErr::Fatal(format!("UDP 接收异常: {e}")))
            }
        }
        Err(_) => {
            let mtu_suffix = query_socket_mtu(sock)
                .map(|m| format!(", Path MTU {m}"))
                .unwrap_or_default();
            Ok(UdpProbeOutcome {
                latency_ms: None,
                detail: format!("UDP 路由与 {df_label} 投递正常{mtu_suffix} (无 ICMP 拒收)"),
            })
        }
    }
}

fn is_msgsize_error(err: &std::io::Error) -> bool {
    #[cfg(unix)]
    {
        if err.raw_os_error() == Some(libc::EMSGSIZE) {
            return true;
        }
    }
    let _ = err;
    false
}

fn enable_udp_dont_fragment(sock: &UdpSocket, is_ipv6: bool) -> bool {
    #[cfg(target_os = "linux")]
    {
        use std::os::fd::AsRawFd;
        let fd = sock.as_raw_fd();
        if is_ipv6 {
            let val: libc::c_int = libc::IPV6_PMTUDISC_DO;
            // SAFETY: Valid socket fd and integer sockopt value for IPV6_MTU_DISCOVER.
            unsafe {
                libc::setsockopt(
                    fd,
                    libc::IPPROTO_IPV6,
                    libc::IPV6_MTU_DISCOVER,
                    (&val as *const libc::c_int).cast(),
                    std::mem::size_of::<libc::c_int>() as libc::socklen_t,
                ) == 0
            }
        } else {
            let val: libc::c_int = libc::IP_PMTUDISC_DO;
            // SAFETY: Valid socket fd and integer sockopt value for IP_MTU_DISCOVER.
            unsafe {
                libc::setsockopt(
                    fd,
                    libc::IPPROTO_IP,
                    libc::IP_MTU_DISCOVER,
                    (&val as *const libc::c_int).cast(),
                    std::mem::size_of::<libc::c_int>() as libc::socklen_t,
                ) == 0
            }
        }
    }
    #[cfg(target_os = "macos")]
    {
        use std::os::fd::AsRawFd;
        let fd = sock.as_raw_fd();
        let val: libc::c_int = 1;
        if is_ipv6 {
            // IPV6_DONTFRAG = 62 on Darwin
            const IPV6_DONTFRAG_DARWIN: libc::c_int = 62;
            // SAFETY: Valid socket fd and integer sockopt value on macOS.
            unsafe {
                libc::setsockopt(
                    fd,
                    libc::IPPROTO_IPV6,
                    IPV6_DONTFRAG_DARWIN,
                    (&val as *const libc::c_int).cast(),
                    std::mem::size_of::<libc::c_int>() as libc::socklen_t,
                ) == 0
            }
        } else {
            // SAFETY: Valid socket fd and integer sockopt value for IP_DONTFRAG on macOS.
            unsafe {
                libc::setsockopt(
                    fd,
                    libc::IPPROTO_IP,
                    libc::IP_DONTFRAG,
                    (&val as *const libc::c_int).cast(),
                    std::mem::size_of::<libc::c_int>() as libc::socklen_t,
                ) == 0
            }
        }
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = (sock, is_ipv6);
        false
    }
}

fn query_socket_mtu(sock: &UdpSocket) -> Option<u32> {
    #[cfg(target_os = "linux")]
    {
        use std::os::fd::AsRawFd;
        let mut mtu: libc::c_int = 0;
        let mut len = std::mem::size_of::<libc::c_int>() as libc::socklen_t;
        // SAFETY: Valid socket fd and properly sized output integer for IP_MTU.
        let rc = unsafe {
            libc::getsockopt(
                sock.as_raw_fd(),
                libc::IPPROTO_IP,
                libc::IP_MTU,
                (&mut mtu as *mut libc::c_int).cast(),
                &mut len,
            )
        };
        if rc == 0 && mtu > 0 {
            return Some(mtu as u32);
        }
        None
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = sock;
        None
    }
}

fn round_tenth(v: f32) -> f32 {
    (v * 10.0).round() / 10.0
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;

    #[tokio::test]
    async fn probes_tcp_target_and_maintains_60_sample_rolling_window() {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let _accept_task = tokio::spawn(async move {
            while let Ok((_sock, _)) = listener.accept().await {}
        });

        let rtt = probe_tcp_target_detailed(&addr.to_string(), None, PROBE_TIMEOUT)
            .await
            .expect("local TCP probe succeeds");
        assert!(rtt >= 0.0 && rtt < 500.0);

        let closed = TcpListener::bind("127.0.0.1:0").await.expect("bind unused");
        let closed_addr = closed.local_addr().expect("addr");
        drop(closed);
        assert!(
            probe_tcp_target_detailed(&closed_addr.to_string(), None, PROBE_TIMEOUT)
                .await
                .is_err()
        );

        let spec = ProbeSpec {
            rule_id: 7,
            target: addr.to_string(),
            protocol: Protocol::Tcp,
            source_ipv4: None,
        };

        let prober = LatencyProber::new();
        for i in 0..65 {
            let sample = if i < 5 {
                Some(100.0)
            } else if i == 64 {
                None
            } else {
                Some(20.0)
            };
            prober
                .record_batch(&[spec.clone()], vec![(7, spec.target.clone(), sample)])
                .await;
        }
        let snap = prober.snapshot().await;
        assert_eq!(snap.len(), 1);
        assert_eq!(snap[0].rule_id, 7);
        assert_eq!(snap[0].samples, 60);
        assert_eq!(snap[0].avg_ms, Some(20.0));
        assert_eq!(snap[0].last_ms, None);
        assert_eq!(snap[0].loss_pct, 1.7);

        // Pure UDP specs must never pollute TCP latency rolling windows.
        let udp_spec = ProbeSpec {
            rule_id: 99,
            target: "127.0.0.1:53535".to_string(),
            protocol: Protocol::Udp,
            source_ipv4: None,
        };
        prober
            .record_batch(&[udp_spec], vec![(99, "127.0.0.1:53535".to_string(), None)])
            .await;
        assert!(prober.snapshot().await.is_empty());
    }

    #[tokio::test]
    async fn diagnoses_udp_echo_silent_and_icmp_refused_endpoints() {
        let echo_sock = Arc::new(UdpSocket::bind("127.0.0.1:0").await.unwrap());
        let echo_addr = echo_sock.local_addr().unwrap();
        let _echo_task = {
            let s = Arc::clone(&echo_sock);
            tokio::spawn(async move {
                let mut buf = [0u8; 2048];
                while let Ok((n, peer)) = s.recv_from(&mut buf).await {
                    let _ = s.send_to(&buf[..n.min(32)], peer).await;
                }
            })
        };

        let echo_res = diagnose_target_spec(
            DiagTargetSpec {
                target: echo_addr.to_string(),
                outbound_bind_ipv4: None,
                protocol: Protocol::Udp,
            },
            Duration::from_secs(2),
        )
        .await;
        assert!(echo_res.ok);
        assert!(echo_res.latency_ms.is_some());
        assert!(echo_res.detail.as_deref().unwrap_or("").contains("1400B"));

        // Silent open UDP socket (like WireGuard/QUIC dropping unexpected datagrams)
        let silent_sock = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let silent_addr = silent_sock.local_addr().unwrap();
        let silent_res = diagnose_target_spec(
            DiagTargetSpec {
                target: silent_addr.to_string(),
                outbound_bind_ipv4: None,
                protocol: Protocol::Udp,
            },
            Duration::from_secs(2),
        )
        .await;
        assert!(silent_res.ok);
        assert!(silent_res.latency_ms.is_none());
        assert!(silent_res
            .detail
            .as_deref()
            .unwrap_or("")
            .contains("无 ICMP 拒收"));

        // Closed UDP port triggers ICMP Port Unreachable -> ECONNREFUSED
        drop(silent_sock);
        let closed_res = diagnose_target_spec(
            DiagTargetSpec {
                target: silent_addr.to_string(),
                outbound_bind_ipv4: None,
                protocol: Protocol::Udp,
            },
            Duration::from_secs(2),
        )
        .await;
        assert!(!closed_res.ok);
        assert!(closed_res.error.is_some());
    }

    #[tokio::test]
    async fn smart_notify_triggers_immediate_probe_and_avoids_closed_target() {
        use conduit_deck_shared::models::LoadBalanceStrategy;
        use conduit_deck_shared::protocol::{ListenerConfig, NodeConfigResponse, ProxyProtocolConfig};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpStream;

        use crate::config::NodeConfig;
        use crate::metrics::{ConnectionTracker, TrafficCounter};

        let closed = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let closed_addr = closed.local_addr().unwrap();
        drop(closed);

        let echo = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let echo_addr = echo.local_addr().unwrap();
        let echo_task = tokio::spawn(async move {
            while let Ok((mut s, _)) = echo.accept().await {
                let mut buf = [0u8; 32];
                if let Ok(n) = s.read(&mut buf).await {
                    let _ = s.write_all(b"LIVE:").await;
                    let _ = s.write_all(&buf[..n]).await;
                }
            }
        });

        let listen_probe = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let listen_port = listen_probe.local_addr().unwrap().port();
        drop(listen_probe);

        let cfg = NodeConfig {
            panel_url: "http://127.0.0.1:18900".into(),
            token: "test-token".into(),
            poll_interval: 5,
            listen_ipv4: "127.0.0.1".into(),
            listen_ipv6: String::new(),
            default_outbound_ipv4: None,
            control_proxy: None,
            disable_terminal: false,
            cache_path: std::path::PathBuf::from("test-cache.json"),
        };

        let mgr = Arc::new(Mutex::new(ForwarderManager::new(
            Arc::new(TrafficCounter::new()),
            Arc::new(ConnectionTracker::new()),
            &cfg,
        )));
        let prober = Arc::new(LatencyProber::new());
        let smart_notify = mgr.lock().await.smart_probe_notify();
        let loop_task = tokio::spawn(run_probe_loop(
            Arc::clone(&mgr),
            Arc::clone(&prober),
            smart_notify,
        ));

        mgr.lock()
            .await
            .apply_config(&NodeConfigResponse {
                revision: 1,
            peer_ips: Vec::new(),
            edge: None,
                listeners: vec![ListenerConfig {
                    rule_id: 88,
                    port: listen_port,
                    protocol: Protocol::Tcp,
                    targets: vec![closed_addr.to_string(), echo_addr.to_string()],
                    load_balance_strategy: LoadBalanceStrategy::Smart,
                    outbound_bind_ipv4: Some("127.0.0.1".into()),
                    proxy_protocol: ProxyProtocolConfig::default(),
                    blocked_protocols: Vec::new(),
                }],
            })
            .await;

        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        loop {
            let specs = mgr.lock().await.probe_specs();
            if specs.first().is_some_and(|s| s.target == echo_addr.to_string()) {
                break;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "expected smart_notify to switch probe_specs to live echo target"
            );
            tokio::time::sleep(Duration::from_millis(25)).await;
        }

        let mut client = TcpStream::connect(format!("127.0.0.1:{listen_port}"))
            .await
            .unwrap();
        client.write_all(b"hi").await.unwrap();
        let mut buf = [0u8; 32];
        let n = client.read(&mut buf).await.unwrap();
        assert_eq!(&buf[..n], b"LIVE:hi");

        loop_task.abort();
        mgr.lock().await.shutdown().await;
        echo_task.abort();
    }
}
