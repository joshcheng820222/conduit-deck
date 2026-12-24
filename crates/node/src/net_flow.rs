use std::collections::{HashMap, HashSet};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::time::Instant;

use conduit_deck_shared::models::{
    EgressBucketFlow, InboundPrefixFlow, NodeFlowSnapshot, NodeInterfaceInfo, PeerLinkFlow,
};

const MAX_INBOUND_BUCKETS: usize = 16;
const MAX_PEER_LINKS: usize = 32;
const MAX_EGRESS_BUCKETS: usize = 24;
const NEW_SOCKET_BYTES_SANITY_CAP: u64 = 256 * 1024 * 1024;

#[cfg(target_os = "linux")]
const NETLINK_SOCK_DIAG: libc::c_int = 4;
#[cfg(target_os = "linux")]
const SOCK_DIAG_BY_FAMILY: u16 = 20;
#[cfg(target_os = "linux")]
const NLM_F_REQUEST: u16 = 0x0001;
#[cfg(target_os = "linux")]
const NLM_F_DUMP: u16 = 0x0300;
#[cfg(target_os = "linux")]
const NLMSG_ERROR: u16 = 2;
#[cfg(target_os = "linux")]
const NLMSG_DONE: u16 = 3;
#[cfg(target_os = "linux")]
const INET_DIAG_INFO: u16 = 2;
#[cfg(target_os = "linux")]
const TCPF_ESTABLISHED: u32 = 1 << 1;

// Verified Linux UAPI offsets for `struct tcp_info`
const TCPI_OFF_RTT: usize = 68;
const TCPI_OFF_TOTAL_RETRANS: usize = 100;
const TCPI_OFF_BYTES_ACKED: usize = 120;
const TCPI_OFF_BYTES_RECEIVED: usize = 128;
const TCPI_OFF_SEGS_OUT: usize = 136;

#[derive(Debug, Clone)]
pub(crate) struct RawTcpSocket {
    pub cookie: u64,
    pub local_port: u16,
    pub remote_ip: IpAddr,
    pub remote_port: u16,
    pub rtt_us: u32,
    pub bytes_acked: u64,
    pub bytes_received: u64,
    pub total_retrans: u32,
    pub segs_out: u32,
}

#[derive(Debug, Clone)]
pub(crate) struct RawUdpSocket {
    #[allow(dead_code)]
    pub local_port: u16,
    pub remote_ip: IpAddr,
    pub remote_port: u16,
}

#[derive(Debug, Clone)]
struct PrevSocketCounters {
    local_port: u16,
    remote_ip: IpAddr,
    remote_port: u16,
    bytes_acked: u64,
    bytes_received: u64,
    total_retrans: u32,
    segs_out: u32,
}

#[derive(Default)]
struct BucketAccum {
    conns: u32,
    tcp_conns: u32,
    udp_conns: u32,
    rx_bytes: u64,
    tx_bytes: u64,
    rtt_sum_ms: f64,
    rtt_samples: u32,
    retrans_delta: u64,
    segs_delta: u64,
}

impl BucketAccum {
    fn avg_rtt_ms(&self) -> Option<f32> {
        if self.rtt_samples == 0 {
            None
        } else {
            Some(((self.rtt_sum_ms / self.rtt_samples as f64) * 10.0).round() as f32 / 10.0)
        }
    }

    fn retrans_pct(&self) -> f32 {
        if self.segs_delta == 0 {
            0.0
        } else {
            let pct = (self.retrans_delta as f64 * 100.0) / self.segs_delta as f64;
            ((pct.clamp(0.0, 100.0)) * 100.0).round() as f32 / 100.0
        }
    }
}

pub struct NetFlowCollector {
    seeded: bool,
    last_sample: Option<Instant>,
    prev_sockets: HashMap<u64, PrevSocketCounters>,
}

impl NetFlowCollector {
    pub fn new() -> Self {
        Self {
            seeded: false,
            last_sample: None,
            prev_sockets: HashMap::new(),
        }
    }

    pub fn sample(
        &mut self,
        listen_tcp_ports: &HashSet<u16>,
        known_peer_ips: &HashSet<IpAddr>,
        interfaces: &[NodeInterfaceInfo],
    ) -> NodeFlowSnapshot {
        let (kernel_diag_ready, tcp_sockets) = dump_established_tcp_sockets();
        let udp_sockets = read_active_udp_sockets();
        let host_ips = collect_host_ips(interfaces);
        self.aggregate_snapshot(
            Instant::now(),
            kernel_diag_ready,
            tcp_sockets,
            udp_sockets,
            listen_tcp_ports,
            known_peer_ips,
            host_ips,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn aggregate_snapshot(
        &mut self,
        now: Instant,
        kernel_diag_ready: bool,
        tcp_sockets: Vec<RawTcpSocket>,
        udp_sockets: Vec<RawUdpSocket>,
        listen_tcp_ports: &HashSet<u16>,
        known_peer_ips: &HashSet<IpAddr>,
        host_ips: Vec<String>,
    ) -> NodeFlowSnapshot {
        let elapsed_secs = self
            .last_sample
            .map(|prev| now.duration_since(prev).as_secs_f64().clamp(1.0, 30.0))
            .unwrap_or(5.0);
        let was_seeded = self.seeded;

        let mut next_prev = HashMap::with_capacity(tcp_sockets.len());
        let mut inbound_map: HashMap<String, BucketAccum> = HashMap::new();
        let mut peer_map: HashMap<String, BucketAccum> = HashMap::new();
        let mut egress_map: HashMap<(String, u16, &'static str), BucketAccum> = HashMap::new();

        let mut total_tcp_conns = 0u32;
        let mut total_retrans_delta = 0u64;
        let mut total_segs_delta = 0u64;

        for sock in tcp_sockets {
            let remote_ip = normalize_ip(sock.remote_ip);
            if should_ignore_remote_ip(remote_ip, known_peer_ips) {
                continue;
            }
            total_tcp_conns = total_tcp_conns.saturating_add(1);

            let (delta_tx, delta_rx, delta_retrans, delta_segs) = if !was_seeded {
                (0u64, 0u64, 0u64, 0u64)
            } else if let Some(prev) = self.prev_sockets.get(&sock.cookie).filter(|p| {
                p.local_port == sock.local_port
                    && p.remote_ip == remote_ip
                    && p.remote_port == sock.remote_port
            }) {
                (
                    sock.bytes_acked.saturating_sub(prev.bytes_acked),
                    sock.bytes_received.saturating_sub(prev.bytes_received),
                    sock.total_retrans.saturating_sub(prev.total_retrans) as u64,
                    sock.segs_out.saturating_sub(prev.segs_out) as u64,
                )
            } else {
                // Socket opened during this polling window
                (
                    sock.bytes_acked.min(NEW_SOCKET_BYTES_SANITY_CAP),
                    sock.bytes_received.min(NEW_SOCKET_BYTES_SANITY_CAP),
                    sock.total_retrans as u64,
                    sock.segs_out as u64,
                )
            };

            next_prev.insert(
                sock.cookie,
                PrevSocketCounters {
                    local_port: sock.local_port,
                    remote_ip,
                    remote_port: sock.remote_port,
                    bytes_acked: sock.bytes_acked,
                    bytes_received: sock.bytes_received,
                    total_retrans: sock.total_retrans,
                    segs_out: sock.segs_out,
                },
            );

            total_retrans_delta = total_retrans_delta.saturating_add(delta_retrans);
            total_segs_delta = total_segs_delta.saturating_add(delta_segs);

            let rtt_ms = (sock.rtt_us > 0 && sock.rtt_us < 30_000_000)
                .then_some(sock.rtt_us as f64 / 1000.0);

            let is_known_peer = known_peer_ips.contains(&remote_ip);
            let is_inbound = listen_tcp_ports.contains(&sock.local_port);

            if is_known_peer {
                // Only record outbound-initiated peer connections (or if neither side listens)
                // so a managed A -> B link is attributed with exact direction A -> B.
                if !is_inbound {
                    let entry = peer_map.entry(remote_ip.to_string()).or_default();
                    entry.conns += 1;
                    entry.tcp_conns += 1;
                    entry.tx_bytes = entry.tx_bytes.saturating_add(delta_tx);
                    entry.rx_bytes = entry.rx_bytes.saturating_add(delta_rx);
                    entry.retrans_delta = entry.retrans_delta.saturating_add(delta_retrans);
                    entry.segs_delta = entry.segs_delta.saturating_add(delta_segs);
                    if let Some(ms) = rtt_ms {
                        entry.rtt_sum_ms += ms;
                        entry.rtt_samples += 1;
                    }
                }
            } else if is_inbound {
                let prefix = ip_to_prefix(remote_ip);
                let entry = inbound_map.entry(prefix).or_default();
                entry.conns += 1;
                entry.tcp_conns += 1;
                entry.tx_bytes = entry.tx_bytes.saturating_add(delta_tx);
                entry.rx_bytes = entry.rx_bytes.saturating_add(delta_rx);
                if let Some(ms) = rtt_ms {
                    entry.rtt_sum_ms += ms;
                    entry.rtt_samples += 1;
                }
            } else if !is_private_ip(remote_ip) {
                let prefix = ip_to_prefix(remote_ip);
                let entry = egress_map
                    .entry((prefix, sock.remote_port, "tcp"))
                    .or_default();
                entry.conns += 1;
                entry.tcp_conns += 1;
                entry.tx_bytes = entry.tx_bytes.saturating_add(delta_tx);
                entry.rx_bytes = entry.rx_bytes.saturating_add(delta_rx);
                entry.retrans_delta = entry.retrans_delta.saturating_add(delta_retrans);
                entry.segs_delta = entry.segs_delta.saturating_add(delta_segs);
                if let Some(ms) = rtt_ms {
                    entry.rtt_sum_ms += ms;
                    entry.rtt_samples += 1;
                }
            }
        }

        let mut total_udp_conns = 0u32;
        for udp in udp_sockets {
            let remote_ip = normalize_ip(udp.remote_ip);
            if should_ignore_remote_ip(remote_ip, known_peer_ips) {
                continue;
            }
            total_udp_conns = total_udp_conns.saturating_add(1);
            if known_peer_ips.contains(&remote_ip) {
                let entry = peer_map.entry(remote_ip.to_string()).or_default();
                entry.conns += 1;
                entry.udp_conns += 1;
            } else if !is_private_ip(remote_ip) && udp.remote_port > 0 {
                let prefix = ip_to_prefix(remote_ip);
                let entry = egress_map
                    .entry((prefix, udp.remote_port, "udp"))
                    .or_default();
                entry.conns += 1;
                entry.udp_conns += 1;
            }
        }

        self.seeded = true;
        self.last_sample = Some(now);
        self.prev_sockets = next_prev;

        let to_bps = |bytes: u64| -> u64 { ((bytes as f64) / elapsed_secs).round() as u64 };

        let mut inbound_buckets: Vec<InboundPrefixFlow> = inbound_map
            .into_iter()
            .map(|(prefix, acc)| InboundPrefixFlow {
                prefix,
                connections: acc.conns,
                rx_bps: to_bps(acc.rx_bytes),
                tx_bps: to_bps(acc.tx_bytes),
                avg_rtt_ms: acc.avg_rtt_ms(),
            })
            .collect();
        inbound_buckets.sort_by(|a, b| {
            (b.rx_bps + b.tx_bps)
                .cmp(&(a.rx_bps + a.tx_bps))
                .then(b.connections.cmp(&a.connections))
                .then(a.prefix.cmp(&b.prefix))
        });
        inbound_buckets.truncate(MAX_INBOUND_BUCKETS);

        let mut peer_links: Vec<PeerLinkFlow> = peer_map
            .into_iter()
            .map(|(peer_ip, acc)| PeerLinkFlow {
                peer_ip,
                connections: acc.conns,
                tcp_conns: acc.tcp_conns,
                udp_conns: acc.udp_conns,
                rx_bps: to_bps(acc.rx_bytes),
                tx_bps: to_bps(acc.tx_bytes),
                avg_rtt_ms: acc.avg_rtt_ms(),
                retrans_pct: acc.retrans_pct(),
            })
            .collect();
        peer_links.sort_by(|a, b| {
            (b.rx_bps + b.tx_bps)
                .cmp(&(a.rx_bps + a.tx_bps))
                .then(b.connections.cmp(&a.connections))
                .then(a.peer_ip.cmp(&b.peer_ip))
        });
        peer_links.truncate(MAX_PEER_LINKS);

        let mut egress_all: Vec<EgressBucketFlow> = egress_map
            .into_iter()
            .map(|((prefix, dest_port, proto), acc)| EgressBucketFlow {
                prefix,
                dest_port,
                proto: proto.to_string(),
                connections: acc.conns,
                rx_bps: to_bps(acc.rx_bytes),
                tx_bps: to_bps(acc.tx_bytes),
                avg_rtt_ms: acc.avg_rtt_ms(),
                retrans_pct: acc.retrans_pct(),
            })
            .collect();
        egress_all.sort_by(|a, b| {
            (b.rx_bps + b.tx_bps)
                .cmp(&(a.rx_bps + a.tx_bps))
                .then(b.connections.cmp(&a.connections))
                .then(a.prefix.cmp(&b.prefix))
        });

        let egress_buckets = if egress_all.len() > MAX_EGRESS_BUCKETS {
            let overflow = egress_all.split_off(MAX_EGRESS_BUCKETS);
            let mut other = EgressBucketFlow {
                prefix: "other".to_string(),
                dest_port: 0,
                proto: "tcp".to_string(),
                connections: 0,
                rx_bps: 0,
                tx_bps: 0,
                avg_rtt_ms: None,
                retrans_pct: 0.0,
            };
            for item in overflow {
                other.connections = other.connections.saturating_add(item.connections);
                other.rx_bps = other.rx_bps.saturating_add(item.rx_bps);
                other.tx_bps = other.tx_bps.saturating_add(item.tx_bps);
            }
            if other.connections > 0 {
                egress_all.push(other);
            }
            egress_all
        } else {
            egress_all
        };

        let retrans_pct = if total_segs_delta == 0 {
            0.0
        } else {
            let pct = (total_retrans_delta as f64 * 100.0) / total_segs_delta as f64;
            ((pct.clamp(0.0, 100.0)) * 100.0).round() as f32 / 100.0
        };

        NodeFlowSnapshot {
            kernel_diag_ready,
            tcp_established: total_tcp_conns,
            udp_active: total_udp_conns,
            retrans_pct,
            host_ips,
            inbound_buckets,
            peer_links,
            egress_buckets,
        }
    }
}

pub fn normalize_ip(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                IpAddr::V4(v4)
            } else {
                IpAddr::V6(v6)
            }
        }
        v4 => v4,
    }
}

pub fn ip_to_prefix(ip: IpAddr) -> String {
    match normalize_ip(ip) {
        IpAddr::V4(v4) => {
            let [a, b, c, _] = v4.octets();
            format!("{a}.{b}.{c}.0/24")
        }
        IpAddr::V6(v6) => {
            let s = v6.segments();
            format!("{:x}:{:x}:{:x}::/48", s[0], s[1], s[2])
        }
    }
}

fn is_private_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            v4.is_private()
                || (o[0] == 100 && (64..=127).contains(&o[1]))
                || v4.is_link_local()
                || v4.is_loopback()
        }
        IpAddr::V6(v6) => {
            let s0 = v6.segments()[0];
            v6.is_loopback() || (s0 & 0xfe00) == 0xfc00 || (s0 & 0xffc0) == 0xfe80
        }
    }
}

fn should_ignore_remote_ip(ip: IpAddr, known_peer_ips: &HashSet<IpAddr>) -> bool {
    if known_peer_ips.contains(&ip) {
        return false;
    }
    match ip {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            v4.is_unspecified()
                || v4.is_loopback()
                || v4.is_link_local()
                || v4.is_multicast()
                || v4.is_broadcast()
                || o[0] == 0
                || o[0] >= 240
                || (o[0] == 172 && o[1] == 17) // default docker0 bridge
        }
        IpAddr::V6(v6) => {
            let s0 = v6.segments()[0];
            v6.is_unspecified()
                || v6.is_loopback()
                || v6.is_multicast()
                || (s0 & 0xffc0) == 0xfe80
        }
    }
}

fn collect_host_ips(interfaces: &[NodeInterfaceInfo]) -> Vec<String> {
    let mut set = HashSet::new();
    let mut out = Vec::new();
    for iface in interfaces {
        let ip = iface.ipv4.trim();
        if !ip.is_empty() && set.insert(ip.to_string()) {
            out.push(ip.to_string());
        }
    }
    if let Ok(addrs) = if_addrs::get_if_addrs() {
        for addr in addrs {
            if conduit_deck_shared::models::is_virtual_or_ignored_interface_name(&addr.name) {
                continue;
            }
            if let IpAddr::V6(v6) = addr.ip() {
                if !v6.is_loopback()
                    && !v6.is_multicast()
                    && !v6.is_unspecified()
                    && (v6.segments()[0] & 0xffc0) != 0xfe80
                    && (v6.segments()[0] & 0xfe00) != 0xfc00
                {
                    let s = v6.to_string();
                    if set.insert(s.clone()) {
                        out.push(s);
                    }
                }
            }
        }
    }
    out.sort();
    out
}

pub(crate) fn parse_tcp_info_payload(payload: &[u8]) -> (u32, u64, u64, u32, u32) {
    let read_u32 = |off: usize| -> u32 {
        payload
            .get(off..off + 4)
            .and_then(|s| s.try_into().ok())
            .map(u32::from_ne_bytes)
            .unwrap_or(0)
    };
    let read_u64 = |off: usize| -> u64 {
        payload
            .get(off..off + 8)
            .and_then(|s| s.try_into().ok())
            .map(u64::from_ne_bytes)
            .unwrap_or(0)
    };

    let rtt_us = read_u32(TCPI_OFF_RTT);
    let total_retrans = read_u32(TCPI_OFF_TOTAL_RETRANS);
    let bytes_acked = read_u64(TCPI_OFF_BYTES_ACKED);
    let bytes_received = read_u64(TCPI_OFF_BYTES_RECEIVED);
    let segs_out = read_u32(TCPI_OFF_SEGS_OUT);
    (rtt_us, bytes_acked, bytes_received, total_retrans, segs_out)
}

#[cfg(target_os = "linux")]
fn align4(n: usize) -> usize {
    (n + 3) & !3
}

#[cfg(target_os = "linux")]
fn dump_established_tcp_sockets() -> (bool, Vec<RawTcpSocket>) {
    let fd = unsafe {
        libc::socket(
            libc::AF_NETLINK,
            libc::SOCK_DGRAM | libc::SOCK_CLOEXEC,
            NETLINK_SOCK_DIAG,
        )
    };
    if fd < 0 {
        return (false, Vec::new());
    }

    // Set 500ms receive timeout so kernel dump can never stall the poll loop
    let tv = libc::timeval {
        tv_sec: 0,
        tv_usec: 500_000,
    };
    unsafe {
        libc::setsockopt(
            fd,
            libc::SOL_SOCKET,
            libc::SO_RCVTIMEO,
            (&tv as *const libc::timeval).cast(),
            std::mem::size_of::<libc::timeval>() as libc::socklen_t,
        );
    }

    let mut out = Vec::new();
    let v4_ok = query_inet_diag_family(fd, libc::AF_INET as u8, 1, &mut out);
    let v6_ok = query_inet_diag_family(fd, libc::AF_INET6 as u8, 2, &mut out);

    unsafe {
        libc::close(fd);
    }
    (v4_ok || v6_ok, out)
}

#[cfg(target_os = "linux")]
fn query_inet_diag_family(
    fd: libc::c_int,
    family: u8,
    seq: u32,
    out: &mut Vec<RawTcpSocket>,
) -> bool {
    // 16-byte nlmsghdr + 56-byte inet_diag_req_v2 = 72 bytes
    let mut req = [0u8; 72];
    req[0..4].copy_from_slice(&72u32.to_ne_bytes()); // nlmsg_len
    req[4..6].copy_from_slice(&SOCK_DIAG_BY_FAMILY.to_ne_bytes()); // nlmsg_type
    req[6..8].copy_from_slice(&(NLM_F_REQUEST | NLM_F_DUMP).to_ne_bytes()); // nlmsg_flags
    req[8..12].copy_from_slice(&seq.to_ne_bytes()); // nlmsg_seq
    // nlmsg_pid = 0 (bytes 12..16)

    // inet_diag_req_v2 starts at byte 16
    req[16] = family; // sdiag_family
    req[17] = libc::IPPROTO_TCP as u8; // sdiag_protocol
    req[18] = 1u8 << (INET_DIAG_INFO - 1); // idiag_ext = request TCP_INFO
    req[19] = 0; // pad
    req[20..24].copy_from_slice(&TCPF_ESTABLISHED.to_ne_bytes()); // idiag_states

    let sent = unsafe { libc::send(fd, req.as_ptr().cast(), req.len(), 0) };
    if sent != req.len() as isize {
        return false;
    }

    let mut buf = vec![0u8; 65536];
    let mut got_done = false;
    loop {
        let n = unsafe { libc::recv(fd, buf.as_mut_ptr().cast(), buf.len(), 0) };
        if n <= 0 {
            break;
        }
        let total = n as usize;
        let mut offset = 0usize;
        while offset + 16 <= total {
            let msg_len = u32::from_ne_bytes(buf[offset..offset + 4].try_into().unwrap()) as usize;
            let msg_type = u16::from_ne_bytes(buf[offset + 4..offset + 6].try_into().unwrap());
            if msg_len < 16 || offset + msg_len > total {
                break;
            }

            if msg_type == NLMSG_DONE {
                got_done = true;
                break;
            }
            if msg_type == NLMSG_ERROR {
                return false;
            }

            let payload = &buf[offset + 16..offset + msg_len];
            if payload.len() >= 72 {
                if let Some(sock) = parse_inet_diag_msg(payload) {
                    out.push(sock);
                }
            }

            let step = align4(msg_len);
            if step == 0 {
                break;
            }
            offset = offset.saturating_add(step);
        }
        if got_done {
            break;
        }
    }
    got_done
}

#[cfg(target_os = "linux")]
fn parse_inet_diag_msg(payload: &[u8]) -> Option<RawTcpSocket> {
    if payload.len() < 72 {
        return None;
    }
    let family = payload[0];
    // inet_diag_sockid starts at offset 4:
    // sport: 4..6 (be16), dport: 6..8 (be16), src: 8..24, dst: 24..40, if: 40..44, cookie: 44..52
    let local_port = u16::from_be_bytes([payload[4], payload[5]]);
    let remote_port = u16::from_be_bytes([payload[6], payload[7]]);
    let remote_ip = if family == libc::AF_INET as u8 {
        IpAddr::V4(Ipv4Addr::new(
            payload[24],
            payload[25],
            payload[26],
            payload[27],
        ))
    } else if family == libc::AF_INET6 as u8 {
        let mut octets = [0u8; 16];
        octets.copy_from_slice(&payload[24..40]);
        normalize_ip(IpAddr::V6(Ipv6Addr::from(octets)))
    } else {
        return None;
    };

    let c0 = u32::from_ne_bytes(payload[44..48].try_into().ok()?) as u64;
    let c1 = u32::from_ne_bytes(payload[48..52].try_into().ok()?) as u64;
    let cookie = (c1 << 32) | c0;

    let mut rtt_us = 0u32;
    let mut bytes_acked = 0u64;
    let mut bytes_received = 0u64;
    let mut total_retrans = 0u32;
    let mut segs_out = 0u32;

    let mut pos = 72usize;
    while pos + 4 <= payload.len() {
        let rta_len = u16::from_ne_bytes([payload[pos], payload[pos + 1]]) as usize;
        let rta_type = u16::from_ne_bytes([payload[pos + 2], payload[pos + 3]]);
        if rta_len < 4 || pos + rta_len > payload.len() {
            break;
        }
        if rta_type == INET_DIAG_INFO {
            let info = &payload[pos + 4..pos + rta_len];
            let (r, ack, rcv, ret, segs) = parse_tcp_info_payload(info);
            rtt_us = r;
            bytes_acked = ack;
            bytes_received = rcv;
            total_retrans = ret;
            segs_out = segs;
            break;
        }
        pos = pos.saturating_add(align4(rta_len));
    }

    Some(RawTcpSocket {
        cookie,
        local_port,
        remote_ip,
        remote_port,
        rtt_us,
        bytes_acked,
        bytes_received,
        total_retrans,
        segs_out,
    })
}

#[cfg(not(target_os = "linux"))]
fn dump_established_tcp_sockets() -> (bool, Vec<RawTcpSocket>) {
    (false, Vec::new())
}

fn parse_proc_hex_ipv4(hex: &str) -> Option<Ipv4Addr> {
    if hex.len() != 8 {
        return None;
    }
    let val = u32::from_str_radix(hex, 16).ok()?;
    Some(Ipv4Addr::from(val.to_ne_bytes()))
}

fn parse_proc_hex_ipv6(hex: &str) -> Option<Ipv6Addr> {
    if hex.len() != 32 {
        return None;
    }
    let mut bytes = [0u8; 16];
    for i in 0..4 {
        let word = u32::from_str_radix(&hex[i * 8..(i + 1) * 8], 16).ok()?;
        bytes[i * 4..(i + 1) * 4].copy_from_slice(&word.to_ne_bytes());
    }
    Some(Ipv6Addr::from(bytes))
}

fn parse_proc_udp_table(content: &str, is_v6: bool, out: &mut Vec<RawUdpSocket>) {
    for line in content.lines().skip(1) {
        let mut fields = line.split_whitespace();
        let _idx = fields.next();
        let Some(local_addr) = fields.next() else {
            continue;
        };
        let Some(rem_addr) = fields.next() else {
            continue;
        };
        let Some((_, lp_hex)) = local_addr.split_once(':') else {
            continue;
        };
        let Some((rip_hex, rp_hex)) = rem_addr.split_once(':') else {
            continue;
        };
        let Ok(local_port) = u16::from_str_radix(lp_hex, 16) else {
            continue;
        };
        let Ok(remote_port) = u16::from_str_radix(rp_hex, 16) else {
            continue;
        };
        if remote_port == 0 {
            continue;
        }
        let remote_ip = if is_v6 {
            let Some(v6) = parse_proc_hex_ipv6(rip_hex) else {
                continue;
            };
            normalize_ip(IpAddr::V6(v6))
        } else {
            let Some(v4) = parse_proc_hex_ipv4(rip_hex) else {
                continue;
            };
            IpAddr::V4(v4)
        };
        out.push(RawUdpSocket {
            local_port,
            remote_ip,
            remote_port,
        });
    }
}

fn read_active_udp_sockets() -> Vec<RawUdpSocket> {
    let mut out = Vec::new();
    if let Ok(raw) = std::fs::read_to_string("/proc/net/udp") {
        parse_proc_udp_table(&raw, false, &mut out);
    }
    if let Ok(raw) = std::fs::read_to_string("/proc/net/udp6") {
        parse_proc_udp_table(&raw, true, &mut out);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn tcp_info_parser_reads_expected_offsets() {
        let mut buf = vec![0u8; 160];
        buf[TCPI_OFF_RTT..TCPI_OFF_RTT + 4].copy_from_slice(&23_500u32.to_ne_bytes());
        buf[TCPI_OFF_TOTAL_RETRANS..TCPI_OFF_TOTAL_RETRANS + 4]
            .copy_from_slice(&7u32.to_ne_bytes());
        buf[TCPI_OFF_BYTES_ACKED..TCPI_OFF_BYTES_ACKED + 8]
            .copy_from_slice(&1_234_567u64.to_ne_bytes());
        buf[TCPI_OFF_BYTES_RECEIVED..TCPI_OFF_BYTES_RECEIVED + 8]
            .copy_from_slice(&9_876_543u64.to_ne_bytes());
        buf[TCPI_OFF_SEGS_OUT..TCPI_OFF_SEGS_OUT + 4].copy_from_slice(&500u32.to_ne_bytes());

        let (rtt, ack, rcv, retrans, segs) = parse_tcp_info_payload(&buf);
        assert_eq!(rtt, 23_500);
        assert_eq!(ack, 1_234_567);
        assert_eq!(rcv, 9_876_543);
        assert_eq!(retrans, 7);
        assert_eq!(segs, 500);
    }

    #[test]
    fn collector_seeds_without_spike_then_splits_inbound_peers_and_egress() {
        let mut collector = NetFlowCollector::new();
        let listen_ports: HashSet<u16> = [443, 8443].into_iter().collect();
        let peer_ip: IpAddr = "10.20.30.40".parse().unwrap();
        let known_peers: HashSet<IpAddr> = [peer_ip].into_iter().collect();

        let t0 = Instant::now();
        let tick0 = vec![
            RawTcpSocket {
                cookie: 1,
                local_port: 8443,
                remote_ip: "58.32.10.22".parse().unwrap(), // inbound CT client
                remote_port: 51234,
                rtt_us: 32_000,
                bytes_acked: 5_000_000,
                bytes_received: 1_000_000,
                total_retrans: 10,
                segs_out: 4000,
            },
            RawTcpSocket {
                cookie: 2,
                local_port: 49200,
                remote_ip: peer_ip, // managed downstream peer
                remote_port: 20001,
                rtt_us: 18_000,
                bytes_acked: 2_000_000,
                bytes_received: 3_000_000,
                total_retrans: 2,
                segs_out: 1000,
            },
            RawTcpSocket {
                cookie: 3,
                local_port: 50120,
                remote_ip: "142.250.72.14".parse().unwrap(), // Google egress
                remote_port: 443,
                rtt_us: 4_500,
                bytes_acked: 100_000,
                bytes_received: 500_000,
                total_retrans: 0,
                segs_out: 100,
            },
        ];

        // First tick seeds without reporting historical bytes
        let snap0 = collector.aggregate_snapshot(
            t0,
            true,
            tick0,
            vec![],
            &listen_ports,
            &known_peers,
            vec!["203.0.113.10".into()],
        );
        assert!(snap0.kernel_diag_ready);
        assert_eq!(snap0.tcp_established, 3);
        assert_eq!(snap0.inbound_buckets[0].tx_bps, 0);
        assert_eq!(snap0.peer_links[0].peer_ip, "10.20.30.40");
        assert_eq!(snap0.egress_buckets[0].prefix, "142.250.72.0/24");

        // Second tick 5 seconds later emits exact deltas
        let tick1 = vec![
            RawTcpSocket {
                cookie: 1,
                local_port: 8443,
                remote_ip: "58.32.10.22".parse().unwrap(),
                remote_port: 51234,
                rtt_us: 34_000,
                bytes_acked: 5_500_000, // +500KB / 5s = 100KB/s
                bytes_received: 1_050_000, // +50KB / 5s = 10KB/s
                total_retrans: 10,
                segs_out: 4500,
            },
            RawTcpSocket {
                cookie: 2,
                local_port: 49200,
                remote_ip: peer_ip,
                remote_port: 20001,
                rtt_us: 20_000,
                bytes_acked: 2_250_000, // +250KB / 5s = 50KB/s
                bytes_received: 3_500_000, // +500KB / 5s = 100KB/s
                total_retrans: 7, // +5 retrans on +200 segs = 2.5%
                segs_out: 1200,
            },
            RawTcpSocket {
                cookie: 3,
                local_port: 50120,
                remote_ip: "142.250.72.14".parse().unwrap(),
                remote_port: 443,
                rtt_us: 5_000,
                bytes_acked: 150_000, // +50KB / 5s = 10KB/s
                bytes_received: 1_500_000, // +1MB / 5s = 200KB/s
                total_retrans: 0,
                segs_out: 200,
            },
        ];

        let snap1 = collector.aggregate_snapshot(
            t0 + Duration::from_secs(5),
            true,
            tick1,
            vec![],
            &listen_ports,
            &known_peers,
            vec!["203.0.113.10".into()],
        );
        assert_eq!(snap1.inbound_buckets[0].prefix, "58.32.10.0/24");
        assert_eq!(snap1.inbound_buckets[0].tx_bps, 100_000);
        assert_eq!(snap1.inbound_buckets[0].rx_bps, 10_000);
        assert_eq!(snap1.peer_links[0].tx_bps, 50_000);
        assert_eq!(snap1.peer_links[0].rx_bps, 100_000);
        assert!((snap1.peer_links[0].retrans_pct - 2.5).abs() < 0.05);
        assert_eq!(snap1.egress_buckets[0].rx_bps, 200_000);
        assert_eq!(snap1.egress_buckets[0].dest_port, 443);
    }

    #[test]
    fn ipv4_mapped_v6_and_prefix_bucketing_normalize_cleanly() {
        let mapped: IpAddr = "::ffff:1.1.1.1".parse().unwrap();
        assert_eq!(normalize_ip(mapped), IpAddr::V4(Ipv4Addr::new(1, 1, 1, 1)));
        assert_eq!(ip_to_prefix(mapped), "1.1.1.0/24");
        let v6: IpAddr = "2606:4700:4700::1111".parse().unwrap();
        assert_eq!(ip_to_prefix(v6), "2606:4700:4700::/48");
    }
}
