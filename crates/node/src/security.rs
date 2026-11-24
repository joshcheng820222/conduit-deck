use std::collections::{HashSet, VecDeque};
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::PathBuf;
#[cfg(target_os = "linux")]
use std::time::Duration;
use std::time::Instant;

use conduit_deck_shared::protocol::{HealthLevel, NodeSecurityHealth};

const AUTH_LOG_CANDIDATES: &[&str] = &["/var/log/auth.log", "/var/log/secure"];
const MAX_LOG_READ_BYTES: u64 = 256 * 1024;
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
const SSH_WINDOW_SECS: u64 = 60;

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
#[derive(Debug, Clone, Copy, Default)]
struct ProcCounters {
    rx_packets: u64,
    rx_drops: u64,
    syncookies_sent: u64,
    udp_no_ports: u64,
    tcp_attempt_fails: u64,
}

#[derive(Debug, Default)]
struct AuthLogTailer {
    path: Option<PathBuf>,
    offset: u64,
}

impl AuthLogTailer {
    fn new() -> Self {
        let mut tailer = Self::default();
        tailer.init_offset();
        tailer
    }

    fn init_offset(&mut self) {
        for candidate in AUTH_LOG_CANDIDATES {
            let p = PathBuf::from(candidate);
            if let Ok(meta) = fs::metadata(&p) {
                self.path = Some(p);
                self.offset = meta.len();
                return;
            }
        }
    }

    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    fn poll_failures(&mut self) -> u32 {
        if self.path.is_none() {
            for candidate in AUTH_LOG_CANDIDATES {
                let p = PathBuf::from(candidate);
                if fs::metadata(&p).is_ok() {
                    self.path = Some(p);
                    self.offset = 0;
                    break;
                }
            }
        }
        let Some(ref path) = self.path else {
            return 0;
        };
        let Ok(mut file) = File::open(path) else {
            return 0;
        };
        let Ok(len) = file.metadata().map(|m| m.len()) else {
            return 0;
        };
        if len < self.offset {
            // Log rotated or truncated; read from the start of the new file.
            self.offset = 0;
        }
        if len == self.offset {
            return 0;
        }
        let start = if len.saturating_sub(self.offset) > MAX_LOG_READ_BYTES {
            len - MAX_LOG_READ_BYTES
        } else {
            self.offset
        };
        if file.seek(SeekFrom::Start(start)).is_err() {
            return 0;
        }
        let mut buf = Vec::new();
        if file.read_to_end(&mut buf).is_err() {
            return 0;
        }
        self.offset = len;
        let text = String::from_utf8_lossy(&buf);
        count_ssh_auth_failures(&text)
    }
}

/// Sums `rx_packets` and `rx_drop + rx_fifo` across all non-loopback interfaces in `/proc/net/dev`.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn parse_proc_net_dev(content: &str) -> (u64, u64) {
    let mut rx_packets = 0u64;
    let mut rx_drops = 0u64;
    for line in content.lines() {
        let Some((iface, rest)) = line.split_once(':') else {
            continue;
        };
        let iface = iface.trim();
        if iface.is_empty() || iface == "lo" {
            continue;
        }
        let cols: Vec<&str> = rest.split_whitespace().collect();
        if cols.len() < 5 {
            continue;
        }
        rx_packets = rx_packets.saturating_add(cols[1].parse::<u64>().unwrap_or(0));
        let drop_cnt = cols[3].parse::<u64>().unwrap_or(0);
        let fifo_cnt = cols[4].parse::<u64>().unwrap_or(0);
        rx_drops = rx_drops.saturating_add(drop_cnt.saturating_add(fifo_cnt));
    }
    (rx_packets, rx_drops)
}

/// Counts `SYN_RECV` (`st == "03"`) sockets and collects distinct remote IP hex strings
/// targeting SSH port 22 (`:0016`) in `SYN_RECV` (`03`) or `TIME_WAIT` (`06`).
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn parse_proc_net_tcp_syn_and_ssh(content: &str) -> (u32, HashSet<String>) {
    let mut syn_recv = 0u32;
    let mut ssh_remotes = HashSet::new();
    for line in content.lines() {
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() < 4 || cols[0] == "sl" {
            continue;
        }
        let st = cols[3];
        if st == "03" {
            syn_recv = syn_recv.saturating_add(1);
        }
        if st == "03" || st == "06" {
            if let Some((_, local_port)) = cols[1].rsplit_once(':') {
                if local_port.eq_ignore_ascii_case("0016") {
                    if let Some((rem_ip, _)) = cols[2].rsplit_once(':') {
                        if !rem_ip.chars().all(|c| c == '0') {
                            ssh_remotes.insert(rem_ip.to_string());
                        }
                    }
                }
            }
        }
    }
    (syn_recv, ssh_remotes)
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn extract_proc_table_sum(content: &str, prefix: &str, keys: &[&str]) -> u64 {
    let mut pending_headers: Option<Vec<&str>> = None;
    for line in content.lines() {
        let mut cols = line.split_whitespace();
        if cols.next() != Some(prefix) {
            continue;
        }
        let fields: Vec<&str> = cols.collect();
        if fields.is_empty() {
            continue;
        }
        if let Some(headers) = pending_headers.take() {
            let mut sum = 0u64;
            for key in keys {
                if let Some(idx) = headers.iter().position(|h| h == key) {
                    if let Some(val_str) = fields.get(idx) {
                        sum = sum.saturating_add(val_str.parse::<u64>().unwrap_or(0));
                    }
                }
            }
            return sum;
        } else if fields[0].parse::<i64>().is_err() {
            pending_headers = Some(fields);
        }
    }
    0
}

/// Extracts `(Tcp AttemptFails, Udp NoPorts + InErrors)` from `/proc/net/snmp`.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn parse_proc_net_snmp(content: &str) -> (u64, u64) {
    let tcp_attempt_fails = extract_proc_table_sum(content, "Tcp:", &["AttemptFails"]);
    let udp_errors = extract_proc_table_sum(content, "Udp:", &["NoPorts", "InErrors"]);
    (tcp_attempt_fails, udp_errors)
}

/// Extracts `TcpExt SyncookiesSent` from `/proc/net/netstat`.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn parse_proc_net_netstat(content: &str) -> u64 {
    extract_proc_table_sum(content, "TcpExt:", &["SyncookiesSent"])
}

/// Counts failed SSH authentication / scan lines in an auth log slice.
pub fn count_ssh_auth_failures(chunk: &str) -> u32 {
    const PATTERNS: &[&str] = &[
        "Failed password",
        "Invalid user",
        "Connection closed by authenticating user",
        "Did not receive identification string",
        "Disconnected from invalid user",
        "maximum authentication attempts exceeded",
    ];
    let mut count = 0u32;
    for line in chunk.lines() {
        if line.contains("sshd") && PATTERNS.iter().any(|p| line.contains(p)) {
            count = count.saturating_add(1);
        }
    }
    count
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn bump_level(current: &mut HealthLevel, candidate: HealthLevel) {
    let rank = |lvl| match lvl {
        HealthLevel::Ok => 0,
        HealthLevel::Warn => 1,
        HealthLevel::Crit => 2,
    };
    if rank(candidate) > rank(*current) {
        *current = candidate;
    }
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn evaluate_security_health(
    rx_pps: u64,
    rx_drop_per_sec: u64,
    syn_recv: u32,
    syncookies_per_sec: u64,
    udp_no_ports_per_sec: u64,
    tcp_attempt_fails_per_sec: u64,
    ssh_scan_per_min: u32,
) -> NodeSecurityHealth {
    let mut level = HealthLevel::Ok;
    let mut reasons = Vec::new();

    if syncookies_per_sec >= 20 {
        bump_level(&mut level, HealthLevel::Crit);
        reasons.push(format!("触发 SYN Cookie 洪水防御 ({syncookies_per_sec}/s)"));
    } else if syncookies_per_sec >= 3 {
        bump_level(&mut level, HealthLevel::Warn);
        reasons.push(format!("出现 SYN Cookie 触发 ({syncookies_per_sec}/s)"));
    }

    if syn_recv >= 120 {
        bump_level(&mut level, HealthLevel::Crit);
        reasons.push(format!("SYN 半连接激增 ({syn_recv})"));
    } else if syn_recv >= 35 {
        bump_level(&mut level, HealthLevel::Warn);
        reasons.push(format!("SYN 半连接偏高 ({syn_recv})"));
    }

    if rx_drop_per_sec >= 50 {
        bump_level(&mut level, HealthLevel::Crit);
        reasons.push(format!("网卡丢包激增 ({rx_drop_per_sec}/s)"));
    } else if rx_drop_per_sec >= 5 {
        bump_level(&mut level, HealthLevel::Warn);
        reasons.push(format!("网卡出现丢包 ({rx_drop_per_sec}/s)"));
    }

    if udp_no_ports_per_sec >= 300 {
        bump_level(&mut level, HealthLevel::Crit);
        reasons.push(format!("UDP 异常包洪水 ({udp_no_ports_per_sec}/s)"));
    } else if udp_no_ports_per_sec >= 60 {
        bump_level(&mut level, HealthLevel::Warn);
        reasons.push(format!("UDP 异常包偏高 ({udp_no_ports_per_sec}/s)"));
    }

    if tcp_attempt_fails_per_sec >= 40 {
        bump_level(&mut level, HealthLevel::Warn);
        reasons.push(format!("TCP 异常连接尝试偏高 ({tcp_attempt_fails_per_sec}/s)"));
    }

    if rx_pps >= 40_000 {
        bump_level(&mut level, HealthLevel::Crit);
        reasons.push(format!("入站 PPS 极高 ({rx_pps}/s)"));
    } else if rx_pps >= 15_000 {
        bump_level(&mut level, HealthLevel::Warn);
        reasons.push(format!("入站 PPS 偏高 ({rx_pps}/s)"));
    }

    if ssh_scan_per_min >= 60 {
        bump_level(&mut level, HealthLevel::Crit);
        reasons.push(format!("SSH 强扫段/爆破 ({ssh_scan_per_min}次/分)"));
    } else if ssh_scan_per_min >= 12 {
        bump_level(&mut level, HealthLevel::Warn);
        reasons.push(format!("检测到 SSH 扫段 ({ssh_scan_per_min}次/分)"));
    }

    NodeSecurityHealth {
        level,
        rx_pps,
        rx_drop_per_sec,
        syn_recv,
        syncookies_per_sec,
        udp_no_ports_per_sec,
        tcp_attempt_fails_per_sec,
        ssh_scan_per_min,
        reasons,
    }
}

pub struct SecurityHealthCollector {
    prev: Option<(Instant, ProcCounters)>,
    auth_tailer: AuthLogTailer,
    ssh_events: VecDeque<(Instant, u32)>,
}

impl SecurityHealthCollector {
    pub fn new() -> Self {
        Self {
            prev: None,
            auth_tailer: AuthLogTailer::new(),
            ssh_events: VecDeque::new(),
        }
    }

    #[cfg(target_os = "linux")]
    pub fn sample(&mut self) -> NodeSecurityHealth {
        let now = Instant::now();
        let (rx_packets, rx_drops) = fs::read_to_string("/proc/net/dev")
            .map(|c| parse_proc_net_dev(&c))
            .unwrap_or((0, 0));

        let mut syn_recv = 0u32;
        let mut ssh_remotes = HashSet::new();
        for path in ["/proc/net/tcp", "/proc/net/tcp6"] {
            if let Ok(content) = fs::read_to_string(path) {
                let (s, rem) = parse_proc_net_tcp_syn_and_ssh(&content);
                syn_recv = syn_recv.saturating_add(s);
                ssh_remotes.extend(rem);
            }
        }

        let (tcp_attempt_fails, udp_no_ports) = fs::read_to_string("/proc/net/snmp")
            .map(|c| parse_proc_net_snmp(&c))
            .unwrap_or((0, 0));
        let syncookies_sent = fs::read_to_string("/proc/net/netstat")
            .map(|c| parse_proc_net_netstat(&c))
            .unwrap_or(0);

        let cur = ProcCounters {
            rx_packets,
            rx_drops,
            syncookies_sent,
            udp_no_ports,
            tcp_attempt_fails,
        };

        let (rx_pps, rx_drop_per_sec, syncookies_per_sec, udp_no_ports_per_sec, tcp_attempt_fails_per_sec) =
            if let Some((prev_at, prev_cnt)) = self.prev {
                let elapsed = now.duration_since(prev_at).as_secs_f64().max(1.0);
                let rate = |after: u64, before: u64| -> u64 {
                    (after.saturating_sub(before) as f64 / elapsed).round() as u64
                };
                (
                    rate(cur.rx_packets, prev_cnt.rx_packets),
                    rate(cur.rx_drops, prev_cnt.rx_drops),
                    rate(cur.syncookies_sent, prev_cnt.syncookies_sent),
                    rate(cur.udp_no_ports, prev_cnt.udp_no_ports),
                    rate(cur.tcp_attempt_fails, prev_cnt.tcp_attempt_fails),
                )
            } else {
                (0, 0, 0, 0, 0)
            };
        self.prev = Some((now, cur));

        let new_log_hits = self.auth_tailer.poll_failures();
        if new_log_hits > 0 {
            self.ssh_events.push_back((now, new_log_hits));
        }
        let cutoff = Duration::from_secs(SSH_WINDOW_SECS);
        while let Some((ts, _)) = self.ssh_events.front() {
            if now.duration_since(*ts) > cutoff {
                self.ssh_events.pop_front();
            } else {
                break;
            }
        }
        let log_ssh_per_min: u32 = self.ssh_events.iter().map(|(_, n)| *n).sum();
        let sock_ssh_est = (ssh_remotes.len() as u32).saturating_mul(2);
        let ssh_scan_per_min = log_ssh_per_min.max(sock_ssh_est);

        evaluate_security_health(
            rx_pps,
            rx_drop_per_sec,
            syn_recv,
            syncookies_per_sec,
            udp_no_ports_per_sec,
            tcp_attempt_fails_per_sec,
            ssh_scan_per_min,
        )
    }

    #[cfg(not(target_os = "linux"))]
    pub fn sample(&mut self) -> NodeSecurityHealth {
        let _ = (&self.prev, &mut self.auth_tailer, &mut self.ssh_events);
        NodeSecurityHealth::default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_proc_net_dev_ignoring_loopback() {
        let sample = "\
Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo:  999999    9999    0   99    0     0          0         0   999999    9999    0    0    0     0       0          0
  eth0: 1234567   50000    0   12    3     0          0         0  2345678   40000    0    0    0     0       0          0
  ens3:  100000    2500    1    5    0     0          0         0   100000    1200    0    0    0     0       0          0
";
        assert_eq!(parse_proc_net_dev(sample), (52_500, 20));
    }

    #[test]
    fn parses_proc_net_tcp_syn_recv_and_ssh_remotes() {
        let sample = "\
  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 00000000:0016 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 100 1
   1: 0100000A:0016 0A0000C0:C001 03 00000000:00000000 00:00000000 00000000     0        0 101 1
   2: 0100000A:0016 0B0000C0:C002 06 00000000:00000000 00:00000000 00000000     0        0 102 1
   3: 0100000A:0016 0B0000C0:C003 06 00000000:00000000 00:00000000 00000000     0        0 103 1
   4: 0100000A:2710 0C0000C0:C004 03 00000000:00000000 00:00000000 00000000     0        0 104 1
";
        let (syn_recv, ssh_remotes) = parse_proc_net_tcp_syn_and_ssh(sample);
        assert_eq!(syn_recv, 2);
        assert_eq!(ssh_remotes.len(), 2);
        assert!(ssh_remotes.contains("0A0000C0"));
        assert!(ssh_remotes.contains("0B0000C0"));
    }

    #[test]
    fn parses_snmp_and_netstat_counters() {
        let snmp = "\
Tcp: RtoAlgorithm RtoMin RtoMax MaxConn ActiveOpens PassiveOpens AttemptFails EstabResets CurrEstab InSegs OutSegs RetransSegs InErrs OutRsts InCsumErrors
Tcp: 1 200 120000 -1 420 118 37 5 9 10000 8000 2 0 1 0
Udp: InDatagrams NoPorts InErrors OutDatagrams RcvbufErrors SndbufErrors
Udp: 9000 150 9 8500 0 0
";
        assert_eq!(parse_proc_net_snmp(snmp), (37, 159));

        let netstat = "\
TcpExt: SyncookiesSent SyncookiesRecv SyncookiesFailed EmbryonicRsts
TcpExt: 88 12 0 4
";
        assert_eq!(parse_proc_net_netstat(netstat), 88);
    }

    #[test]
    fn counts_ssh_auth_failure_lines() {
        let log = "\
Nov 24 20:00:01 node sshd[101]: Invalid user admin from 1.2.3.4 port 5555
Nov 24 20:00:02 node sshd[102]: Failed password for root from 1.2.3.5 port 5556 ssh2
Nov 24 20:00:03 node sshd[103]: Accepted publickey for root from 1.2.3.6 port 5557 ssh2
Nov 24 20:00:04 node systemd[1]: Started cron.service
Nov 24 20:00:05 node sshd[104]: Did not receive identification string from 1.2.3.7 port 5558
";
        assert_eq!(count_ssh_auth_failures(log), 3);
    }

    #[test]
    fn evaluates_ok_warn_and_crit_thresholds() {
        let ok = evaluate_security_health(120, 0, 2, 0, 1, 0, 0);
        assert_eq!(ok.level, HealthLevel::Ok);
        assert!(ok.reasons.is_empty());

        let warn = evaluate_security_health(16_000, 5, 10, 0, 5, 0, 15);
        assert_eq!(warn.level, HealthLevel::Warn);
        assert_eq!(warn.reasons.len(), 3);

        let crit = evaluate_security_health(45_000, 60, 130, 25, 320, 50, 70);
        assert_eq!(crit.level, HealthLevel::Crit);
        assert!(crit.reasons.len() >= 6);
    }
}
