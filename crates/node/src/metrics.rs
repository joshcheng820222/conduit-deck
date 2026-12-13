use std::collections::HashSet;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Instant;

use dashmap::DashMap;
use if_addrs::IfAddr;
use conduit_deck_shared::models::{
    filter_displayable_interfaces, is_virtual_or_ignored_interface_name, NodeInterfaceInfo,
};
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
    let raw = addrs.into_iter().filter_map(|iface| {
        if iface.is_loopback() {
            return None;
        }
        match iface.addr {
            IfAddr::V4(v4) => Some(NodeInterfaceInfo {
                name: iface.name,
                ipv4: v4.ip.to_string(),
            }),
            _ => None,
        }
    });
    filter_displayable_interfaces(raw)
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

pub fn count_proc_net_tcp_established_on_ports(content: &str, local_ports: &HashSet<u16>) -> u32 {
    if local_ports.is_empty() {
        return 0;
    }
    let mut count = 0u32;
    for line in content.lines() {
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() < 4 || cols[0] == "sl" {
            continue;
        }
        if cols[3] != "01" {
            continue;
        }
        if let Some((_, port_hex)) = cols[1].rsplit_once(':') {
            if let Ok(port) = u16::from_str_radix(port_hex, 16) {
                if local_ports.contains(&port) {
                    count = count.saturating_add(1);
                }
            }
        }
    }
    count
}

pub fn collect_established_tcp_on_ports(local_ports: &HashSet<u16>) -> u32 {
    if local_ports.is_empty() {
        return 0;
    }
    #[cfg(target_os = "linux")]
    {
        let mut total = 0u32;
        for path in ["/proc/net/tcp", "/proc/net/tcp6"] {
            if let Ok(content) = std::fs::read_to_string(path) {
                total = total.saturating_add(count_proc_net_tcp_established_on_ports(
                    &content,
                    local_ports,
                ));
            }
        }
        total
    }
    #[cfg(not(target_os = "linux"))]
    {
        0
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

fn is_ignored_quota_interface(iface: &str) -> bool {
    is_virtual_or_ignored_interface_name(iface)
}

pub fn parse_proc_net_dev_bytes(content: &str) -> (u64, u64) {
    let mut rx_total = 0u64;
    let mut tx_total = 0u64;
    let mut primary_count = 0usize;
    let mut fallback_rx = 0u64;
    let mut fallback_tx = 0u64;
    for line in content.lines() {
        let Some((iface, rest)) = line.split_once(':') else {
            continue;
        };
        let cols: Vec<&str> = rest.split_whitespace().collect();
        if cols.len() < 9 {
            continue;
        }
        let rx = cols[0].parse::<u64>().unwrap_or(0);
        let tx = cols[8].parse::<u64>().unwrap_or(0);
        let lower = iface.trim().to_ascii_lowercase();
        if lower.is_empty() || lower == "lo" || lower.starts_with("lo:") {
            continue;
        }
        fallback_rx = fallback_rx.saturating_add(rx);
        fallback_tx = fallback_tx.saturating_add(tx);
        if is_ignored_quota_interface(iface) {
            continue;
        }
        primary_count += 1;
        rx_total = rx_total.saturating_add(rx);
        tx_total = tx_total.saturating_add(tx);
    }
    if primary_count > 0 {
        (rx_total, tx_total)
    } else {
        (fallback_rx, fallback_tx)
    }
}

#[derive(Debug, Default)]
pub struct NicTrafficCollector {
    initialized: bool,
    last_rx: u64,
    last_tx: u64,
    pending_rx: u64,
    pending_tx: u64,
}

impl NicTrafficCollector {
    pub fn new() -> Self {
        let mut collector = Self::default();
        #[cfg(target_os = "linux")]
        if let Ok(content) = std::fs::read_to_string("/proc/net/dev") {
            let (rx, tx) = parse_proc_net_dev_bytes(&content);
            collector.last_rx = rx;
            collector.last_tx = tx;
            collector.initialized = true;
        }
        collector
    }

    pub fn sample_from_totals(&mut self, cur_rx: u64, cur_tx: u64) -> (u64, u64) {
        if !self.initialized {
            self.last_rx = cur_rx;
            self.last_tx = cur_tx;
            self.initialized = true;
            return (self.pending_rx, self.pending_tx);
        }
        let delta_rx = cur_rx.saturating_sub(self.last_rx);
        let delta_tx = cur_tx.saturating_sub(self.last_tx);
        self.last_rx = cur_rx;
        self.last_tx = cur_tx;
        self.pending_rx = self.pending_rx.saturating_add(delta_rx);
        self.pending_tx = self.pending_tx.saturating_add(delta_tx);
        (self.pending_rx, self.pending_tx)
    }

    pub fn peek_delta(&mut self) -> Option<(u64, u64)> {
        #[cfg(target_os = "linux")]
        {
            let content = std::fs::read_to_string("/proc/net/dev").ok()?;
            let (cur_rx, cur_tx) = parse_proc_net_dev_bytes(&content);
            Some(self.sample_from_totals(cur_rx, cur_tx))
        }
        #[cfg(not(target_os = "linux"))]
        {
            None
        }
    }

    pub fn commit_reported(&mut self, rx: u64, tx: u64) {
        self.pending_rx = self.pending_rx.saturating_sub(rx);
        self.pending_tx = self.pending_tx.saturating_sub(tx);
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

    #[test]
    fn parse_proc_net_dev_bytes_ignores_virtual_and_loopback_interfaces() {
        let sample = "\
Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 99999999   1000    0    0    0     0          0         0 99999999   1000    0    0    0     0       0          0
  eth0: 1000000     500    0    0    0     0          0         0 2500000     800    0    0    0     0       0          0
  ens3:  500000     200    0    0    0     0          0         0  750000     300    0    0    0     0       0          0
docker0: 888888     100    0    0    0     0          0         0  777777     100    0    0    0     0       0          0
veth12a: 444444     100    0    0    0     0          0         0  333333     100    0    0    0     0       0          0
br-abc1: 222222     100    0    0    0     0          0         0  111111     100    0    0    0     0       0          0
   wg0:  666666     100    0    0    0     0          0         0  555555     100    0    0    0     0       0          0
tailscale0: 333333  100    0    0    0     0          0         0  222222     100    0    0    0     0       0          0
";
        assert_eq!(parse_proc_net_dev_bytes(sample), (1_500_000, 3_250_000));
    }

    #[test]
    fn nic_traffic_collector_seeds_accumulates_commits_and_handles_resets() {
        let mut c = NicTrafficCollector::default();
        // Initial seed produces 0 delta instead of boot totals
        assert_eq!(c.sample_from_totals(10_000, 20_000), (0, 0));

        // First report delta
        assert_eq!(c.sample_from_totals(11_500, 24_000), (1_500, 4_000));
        // Report failed (not committed) -> next tick accumulates on top
        assert_eq!(c.sample_from_totals(12_000, 25_000), (2_000, 5_000));

        // Commit clears pending
        c.commit_reported(2_000, 5_000);
        assert_eq!(c.sample_from_totals(12_000, 25_000), (0, 0));

        // Counter wrap / NIC reset (cur < last) -> 0 delta via saturating_sub, re-anchors cleanly
        assert_eq!(c.sample_from_totals(300, 400), (0, 0));
        assert_eq!(c.sample_from_totals(800, 1_400), (500, 1_000));
    }

    #[test]
    fn parse_proc_net_dev_bytes_falls_back_to_non_loopback_if_only_virtual_nics_exist() {
        let container_only = "\
Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 99999999   1000    0    0    0     0          0         0 99999999   1000    0    0    0       0       0          0
 veth0: 1234567     500    0    0    0     0          0         0  7654321     800    0    0    0       0       0          0
";
        assert_eq!(parse_proc_net_dev_bytes(container_only), (1_234_567, 7_654_321));
    }

    #[test]
    fn count_proc_net_tcp_established_on_ports_counts_only_established_inbound_ports() {
        let sample = "\
  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 00000000:20C4 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 10001 1
   1: 01010101:20C4 02020202:C001 01 00000000:00000000 00:00000000 00000000     0        0 10002 1
   2: 01010101:20C4 02020202:C002 01 00000000:00000000 00:00000000 00000000     0        0 10003 1
   3: 01010101:20C4 02020202:C003 06 00000000:00000000 00:00000000 00000000     0        0 10004 1
   4: 01010101:B123 03030303:01BB 01 00000000:00000000 00:00000000 00000000     0        0 10005 1
   5: 01010101:1F90 04040404:D001 01 00000000:00000000 00:00000000 00000000     0        0 10006 1
";
        let ports: HashSet<u16> = [8388, 8080].into_iter().collect();
        assert_eq!(count_proc_net_tcp_established_on_ports(sample, &ports), 3);
        assert_eq!(count_proc_net_tcp_established_on_ports(sample, &HashSet::new()), 0);
    }
}
