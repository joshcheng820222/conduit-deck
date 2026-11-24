use std::collections::HashSet;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Instant;

use dashmap::DashMap;
use if_addrs::IfAddr;
use conduit_deck_shared::models::NodeInterfaceInfo;
use conduit_deck_shared::protocol::TrafficDelta;
use sysinfo::System;

#[derive(Default)]
struct RuleTrafficAtomic {
    upload: AtomicU64,
    download: AtomicU64,
}

#[derive(Default)]
pub struct TrafficCounter {
    rules: DashMap<i64, Arc<RuleTrafficAtomic>>,
}

impl TrafficCounter {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn handle(&self, rule_id: i64) -> RuleTrafficHandle {
        let entry = self
            .rules
            .entry(rule_id)
            .or_insert_with(|| Arc::new(RuleTrafficAtomic::default()))
            .clone();
        RuleTrafficHandle { inner: entry }
    }

    pub fn prune_rule(&self, rule_id: i64) {
        self.rules.remove(&rule_id);
    }

    pub fn drain_deltas(&self) -> Vec<TrafficDelta> {
        let mut out = Vec::new();
        for r in self.rules.iter() {
            let up = r.value().upload.swap(0, Ordering::Relaxed);
            let down = r.value().download.swap(0, Ordering::Relaxed);
            if up > 0 || down > 0 {
                out.push(TrafficDelta {
                    rule_id: *r.key(),
                    upload: up,
                    download: down,
                });
            }
        }
        out
    }
}

#[derive(Clone)]
pub struct RuleTrafficHandle {
    inner: Arc<RuleTrafficAtomic>,
}

impl RuleTrafficHandle {
    pub fn add_upload(&self, bytes: u64) {
        self.inner.upload.fetch_add(bytes, Ordering::Relaxed);
    }

    pub fn add_download(&self, bytes: u64) {
        self.inner.download.fetch_add(bytes, Ordering::Relaxed);
    }
}

#[derive(Default)]
pub struct ConnectionTracker {
    active: AtomicU32,
}

impl ConnectionTracker {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn enter(self: &Arc<Self>) -> ConnectionGuard {
        self.active.fetch_add(1, Ordering::Relaxed);
        ConnectionGuard {
            tracker: Arc::clone(self),
        }
    }

    pub fn count(&self) -> u32 {
        self.active.load(Ordering::Relaxed)
    }
}

pub struct ConnectionGuard {
    tracker: Arc<ConnectionTracker>,
}

impl Drop for ConnectionGuard {
    fn drop(&mut self) {
        self.tracker.active.fetch_sub(1, Ordering::Relaxed);
    }
}

pub fn collect_interfaces() -> Vec<NodeInterfaceInfo> {
    let Ok(addrs) = if_addrs::get_if_addrs() else {
        return Vec::new();
    };
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for iface in addrs {
        if iface.is_loopback() {
            continue;
        }
        if let IfAddr::V4(v4) = iface.addr {
            let ip = v4.ip.to_string();
            let key = (iface.name.clone(), ip.clone());
            if seen.insert(key) {
                out.push(NodeInterfaceInfo {
                    name: iface.name,
                    ipv4: ip,
                });
            }
        }
    }
    out.sort_by(|a, b| a.name.cmp(&b.name).then(a.ipv4.cmp(&b.ipv4)));
    out
}

pub fn parse_proc_net_ports(content: &str, listen_only: bool) -> Vec<u16> {
    let mut ports = Vec::new();
    for line in content.lines() {
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() < 4 || cols[0] == "sl" {
            continue;
        }
        if listen_only && cols[3] != "0A" {
            continue;
        }
        if let Some((_, port_hex)) = cols[1].rsplit_once(':') {
            if let Ok(port) = u16::from_str_radix(port_hex, 16) {
                if port > 0 {
                    ports.push(port);
                }
            }
        }
    }
    ports
}

pub fn collect_occupied_ports() -> (Vec<u16>, Vec<u16>) {
    #[cfg(target_os = "linux")]
    {
        let mut tcp_set = HashSet::new();
        for path in ["/proc/net/tcp", "/proc/net/tcp6"] {
            if let Ok(content) = std::fs::read_to_string(path) {
                tcp_set.extend(parse_proc_net_ports(&content, true));
            }
        }
        let mut udp_set = HashSet::new();
        for path in ["/proc/net/udp", "/proc/net/udp6"] {
            if let Ok(content) = std::fs::read_to_string(path) {
                udp_set.extend(parse_proc_net_ports(&content, false));
            }
        }
        let mut tcp: Vec<u16> = tcp_set.into_iter().collect();
        let mut udp: Vec<u16> = udp_set.into_iter().collect();
        tcp.sort_unstable();
        udp.sort_unstable();
        (tcp, udp)
    }
    #[cfg(not(target_os = "linux"))]
    {
        (Vec::new(), Vec::new())
    }
}

pub struct MetricsCollector {
    sys: System,
    started: Instant,
}

impl MetricsCollector {
    pub fn new() -> Self {
        let mut sys = System::new_all();
        sys.refresh_cpu_usage();
        sys.refresh_memory();
        Self {
            sys,
            started: Instant::now(),
        }
    }

    pub fn sample(&mut self) -> (f32, f32, u64) {
        self.sys.refresh_cpu_usage();
        self.sys.refresh_memory();
        let cpu = self.sys.global_cpu_usage();
        let total_mem = self.sys.total_memory();
        let used_mem = self.sys.used_memory();
        let mem = if total_mem > 0 {
            ((used_mem as f64 / total_mem as f64) * 100.0) as f32
        } else {
            0.0
        };
        (cpu, mem, self.started.elapsed().as_secs())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_proc_net_ports_filters_tcp_listen_and_extracts_udp() {
        let tcp_sample = "\
  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 00000000:0016 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 12345 1
   1: 0100007F:49D4 0100007F:C123 01 00000000:00000000 00:00000000 00000000     0        0 12346 1
   2: 00000000:2710 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 12347 1
";
        assert_eq!(parse_proc_net_ports(tcp_sample, true), vec![22, 10000]);

        let udp_sample = "\
  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 00000000:0035 00000000:0000 07 00000000:00000000 00:00000000 00000000     0        0 20001 2
   1: 00000000:0000 00000000:0000 07 00000000:00000000 00:00000000 00000000     0        0 20002 2
";
        assert_eq!(parse_proc_net_ports(udp_sample, false), vec![53]);
    }
}
