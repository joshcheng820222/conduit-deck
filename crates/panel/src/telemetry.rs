use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;

use chrono::Utc;
use conduit_deck_shared::protocol::{
    LiveTrafficResponse, NodeLiveRate, NodeSecurityHealth, RuleLatencyReport, RuleLiveRate,
    TrafficDelta, TrafficHistoryPoint,
};
use tokio::sync::Mutex;

const BUCKET_SECS: u64 = 5;
const HISTORY_BUCKETS: usize = 120; // 10 minutes at 5s resolution
const STALE_CUTOFF_SECS: i64 = 15;
const LATENCY_STALE_SECS: i64 = 60;

#[derive(Debug, Clone, Copy)]
struct RateEntry {
    upload_bps: u64,
    download_bps: u64,
    updated_at: i64,
}

#[derive(Debug, Default, Clone, Copy)]
struct BucketBytes {
    upload_bytes: u64,
    download_bytes: u64,
}

#[derive(Debug, Clone)]
struct LatencyEntry {
    report: RuleLatencyReport,
    updated_at: i64,
}

#[derive(Debug, Clone)]
struct SecurityHealthEntry {
    health: NodeSecurityHealth,
    updated_at: i64,
}

#[derive(Default)]
struct TelemetryInner {
    node_last_report_ts: HashMap<i64, i64>,
    node_rates: HashMap<i64, RateEntry>,
    rule_entry_node: HashMap<i64, i64>,
    rule_rates: HashMap<i64, RateEntry>,
    rule_latencies: HashMap<i64, LatencyEntry>,
    node_security_health: HashMap<i64, SecurityHealthEntry>,
    buckets: BTreeMap<i64, BucketBytes>,
}

#[derive(Clone, Default)]
pub struct TrafficTelemetry {
    inner: Arc<Mutex<TelemetryInner>>,
}

impl TrafficTelemetry {
    pub fn new() -> Self {
        Self::default()
    }

    /// Record a node's periodic traffic report into instant rate maps and the 5s bucket history.
    ///
    /// `all_deltas` reflects wire traffic traversing `node_id` (both Entry and Exit hops), while
    /// `applied_entry_deltas` only contains deltas accepted for the rule's entry node so rule
    /// rates and aggregate history do not double-count `ix_chain` paths.
    pub async fn record_node_report(
        &self,
        node_id: i64,
        all_deltas: &[TrafficDelta],
        applied_entry_deltas: &[TrafficDelta],
    ) {
        let now_ts = Utc::now().timestamp();
        self.record_node_report_at(now_ts, node_id, all_deltas, applied_entry_deltas)
            .await;
    }

    async fn record_node_report_at(
        &self,
        now_ts: i64,
        node_id: i64,
        all_deltas: &[TrafficDelta],
        applied_entry_deltas: &[TrafficDelta],
    ) {
        let mut inner = self.inner.lock().await;
        let elapsed_secs = match inner.node_last_report_ts.get(&node_id) {
            Some(&prev) => (now_ts - prev).clamp(1, STALE_CUTOFF_SECS) as u64,
            None => BUCKET_SECS,
        };
        inner.node_last_report_ts.insert(node_id, now_ts);

        let (node_up_bytes, node_down_bytes) =
            all_deltas.iter().fold((0u64, 0u64), |(u, d), delta| {
                (u.saturating_add(delta.upload), d.saturating_add(delta.download))
            });
        inner.node_rates.insert(
            node_id,
            RateEntry {
                upload_bps: node_up_bytes / elapsed_secs,
                download_bps: node_down_bytes / elapsed_secs,
                updated_at: now_ts,
            },
        );

        let owned_rule_ids: Vec<i64> = inner
            .rule_entry_node
            .iter()
            .filter_map(|(&rid, &owner)| (owner == node_id).then_some(rid))
            .collect();
        for rid in owned_rule_ids {
            inner.rule_rates.insert(
                rid,
                RateEntry {
                    upload_bps: 0,
                    download_bps: 0,
                    updated_at: now_ts,
                },
            );
        }

        let mut rule_sums: HashMap<i64, (u64, u64)> = HashMap::new();
        let mut bucket_up_bytes = 0u64;
        let mut bucket_down_bytes = 0u64;
        for d in applied_entry_deltas {
            let entry = rule_sums.entry(d.rule_id).or_insert((0, 0));
            entry.0 = entry.0.saturating_add(d.upload);
            entry.1 = entry.1.saturating_add(d.download);
            bucket_up_bytes = bucket_up_bytes.saturating_add(d.upload);
            bucket_down_bytes = bucket_down_bytes.saturating_add(d.download);
        }

        for (rid, (up, down)) in rule_sums {
            inner.rule_entry_node.insert(rid, node_id);
            inner.rule_rates.insert(
                rid,
                RateEntry {
                    upload_bps: up / elapsed_secs,
                    download_bps: down / elapsed_secs,
                    updated_at: now_ts,
                },
            );
        }

        let bucket_ts = bucket_floor(now_ts);
        if bucket_up_bytes > 0 || bucket_down_bytes > 0 {
            let bucket = inner.buckets.entry(bucket_ts).or_default();
            bucket.upload_bytes = bucket.upload_bytes.saturating_add(bucket_up_bytes);
            bucket.download_bytes = bucket.download_bytes.saturating_add(bucket_down_bytes);
        }

        let min_keep_ts = bucket_ts - ((HISTORY_BUCKETS as i64 + 5) * BUCKET_SECS as i64);
        inner.buckets.retain(|&ts, _| ts >= min_keep_ts);
    }

    pub async fn snapshot(&self) -> LiveTrafficResponse {
        self.snapshot_at(Utc::now().timestamp()).await
    }

    async fn snapshot_at(&self, now_ts: i64) -> LiveTrafficResponse {
        let mut inner = self.inner.lock().await;

        inner
            .rule_rates
            .retain(|_, entry| now_ts - entry.updated_at <= STALE_CUTOFF_SECS);
        inner
            .node_rates
            .retain(|_, entry| now_ts - entry.updated_at <= STALE_CUTOFF_SECS);

        let mut rule_rates: Vec<RuleLiveRate> = inner
            .rule_rates
            .iter()
            .filter(|(_, entry)| entry.upload_bps > 0 || entry.download_bps > 0)
            .map(|(&rule_id, entry)| RuleLiveRate {
                rule_id,
                upload_bps: entry.upload_bps,
                download_bps: entry.download_bps,
            })
            .collect();
        rule_rates.sort_by_key(|r| r.rule_id);

        let mut node_rates: Vec<NodeLiveRate> = inner
            .node_rates
            .iter()
            .filter(|(_, entry)| entry.upload_bps > 0 || entry.download_bps > 0)
            .map(|(&node_id, entry)| NodeLiveRate {
                node_id,
                upload_bps: entry.upload_bps,
                download_bps: entry.download_bps,
            })
            .collect();
        node_rates.sort_by_key(|n| n.node_id);

        let total_upload_bps = rule_rates.iter().fold(0u64, |acc, r| acc.saturating_add(r.upload_bps));
        let total_download_bps = rule_rates
            .iter()
            .fold(0u64, |acc, r| acc.saturating_add(r.download_bps));

        // End at the most recent completed 5s bucket so the trailing edge never dips mid-bucket.
        let end_bucket = ((now_ts.div_euclid(BUCKET_SECS as i64)) - 1) * BUCKET_SECS as i64;
        let start_bucket = end_bucket - ((HISTORY_BUCKETS as i64 - 1) * BUCKET_SECS as i64);
        let mut history = Vec::with_capacity(HISTORY_BUCKETS);
        for i in 0..HISTORY_BUCKETS {
            let ts = start_bucket + (i as i64) * BUCKET_SECS as i64;
            let bucket = inner.buckets.get(&ts).copied().unwrap_or_default();
            history.push(TrafficHistoryPoint {
                ts,
                upload_bps: bucket.upload_bytes / BUCKET_SECS,
                download_bps: bucket.download_bytes / BUCKET_SECS,
            });
        }

        LiveTrafficResponse {
            generated_at: now_ts,
            window_secs: (HISTORY_BUCKETS as u64) * BUCKET_SECS,
            total_upload_bps,
            total_download_bps,
            rule_rates,
            node_rates,
            history,
        }
    }

    pub async fn record_rule_latencies(
        &self,
        reports: &[RuleLatencyReport],
        entry_rule_ids: &HashSet<i64>,
    ) {
        self.record_rule_latencies_at(Utc::now().timestamp(), reports, entry_rule_ids)
            .await;
    }

    async fn record_rule_latencies_at(
        &self,
        now_ts: i64,
        reports: &[RuleLatencyReport],
        entry_rule_ids: &HashSet<i64>,
    ) {
        let mut inner = self.inner.lock().await;
        for report in reports {
            if entry_rule_ids.contains(&report.rule_id) {
                inner.rule_latencies.insert(
                    report.rule_id,
                    LatencyEntry {
                        report: report.clone(),
                        updated_at: now_ts,
                    },
                );
            }
        }
    }

    pub async fn snapshot_latencies(&self) -> Vec<RuleLatencyReport> {
        self.snapshot_latencies_at(Utc::now().timestamp()).await
    }

    async fn snapshot_latencies_at(&self, now_ts: i64) -> Vec<RuleLatencyReport> {
        let mut inner = self.inner.lock().await;
        inner
            .rule_latencies
            .retain(|_, entry| now_ts - entry.updated_at <= LATENCY_STALE_SECS);
        let mut out: Vec<RuleLatencyReport> = inner
            .rule_latencies
            .values()
            .map(|entry| entry.report.clone())
            .collect();
        out.sort_by_key(|r| r.rule_id);
        out
    }

    pub async fn record_node_security_health(&self, node_id: i64, health: NodeSecurityHealth) {
        self.record_node_security_health_at(Utc::now().timestamp(), node_id, health)
            .await;
    }

    async fn record_node_security_health_at(
        &self,
        now_ts: i64,
        node_id: i64,
        health: NodeSecurityHealth,
    ) {
        let mut inner = self.inner.lock().await;
        inner.node_security_health.insert(
            node_id,
            SecurityHealthEntry {
                health,
                updated_at: now_ts,
            },
        );
    }

    pub async fn snapshot_node_security_health(&self) -> HashMap<i64, NodeSecurityHealth> {
        self.snapshot_node_security_health_at(Utc::now().timestamp())
            .await
    }

    async fn snapshot_node_security_health_at(
        &self,
        now_ts: i64,
    ) -> HashMap<i64, NodeSecurityHealth> {
        let mut inner = self.inner.lock().await;
        inner
            .node_security_health
            .retain(|_, entry| now_ts - entry.updated_at <= LATENCY_STALE_SECS);
        inner
            .node_security_health
            .iter()
            .map(|(&node_id, entry)| (node_id, entry.health.clone()))
            .collect()
    }
}

fn bucket_floor(ts: i64) -> i64 {
    ts.div_euclid(BUCKET_SECS as i64) * BUCKET_SECS as i64
}

#[cfg(test)]
mod tests {
    use super::*;

    fn delta(rule_id: i64, upload: u64, download: u64) -> TrafficDelta {
        TrafficDelta {
            rule_id,
            upload,
            download,
        }
    }

    #[tokio::test]
    async fn computes_rates_between_reports_and_resets_on_empty_report() {
        let telemetry = TrafficTelemetry::new();

        // First report uses default 5s interval -> 5_000 / 5 = 1_000, 25_000 / 5 = 5_000
        let d1 = vec![delta(1, 5_000, 25_000)];
        telemetry.record_node_report_at(1_000, 10, &d1, &d1).await;

        let s1 = telemetry.snapshot_at(1_002).await;
        assert_eq!(s1.total_upload_bps, 1_000);
        assert_eq!(s1.total_download_bps, 5_000);
        assert_eq!(
            s1.rule_rates,
            vec![RuleLiveRate {
                rule_id: 1,
                upload_bps: 1_000,
                download_bps: 5_000
            }]
        );
        assert_eq!(
            s1.node_rates,
            vec![NodeLiveRate {
                node_id: 10,
                upload_bps: 1_000,
                download_bps: 5_000
            }]
        );

        // Second report 10s later -> 20_000 / 10 = 2_000, 60_000 / 10 = 6_000
        let d2 = vec![delta(1, 20_000, 60_000)];
        telemetry.record_node_report_at(1_010, 10, &d2, &d2).await;
        let s2 = telemetry.snapshot_at(1_012).await;
        assert_eq!(s2.total_upload_bps, 2_000);
        assert_eq!(s2.total_download_bps, 6_000);

        // Empty report from node 10 immediately resets both node 10 and rule 1 to 0
        telemetry.record_node_report_at(1_015, 10, &[], &[]).await;
        let s3 = telemetry.snapshot_at(1_016).await;
        assert_eq!(s3.total_upload_bps, 0);
        assert_eq!(s3.total_download_bps, 0);
        assert!(s3.rule_rates.is_empty());
        assert!(s3.node_rates.is_empty());
    }

    #[tokio::test]
    async fn expires_stale_rates_after_cutoff_without_double_counting_exit_hop() {
        let telemetry = TrafficTelemetry::new();

        // Entry node 1 reports applied traffic; Exit node 2 reports wire traffic only
        let d_entry = vec![delta(3, 5_000, 15_000)];
        let d_exit = vec![delta(3, 5_000, 15_000)];
        telemetry
            .record_node_report_at(2_000, 1, &d_entry, &d_entry)
            .await;
        telemetry.record_node_report_at(2_000, 2, &d_exit, &[]).await;

        let active = telemetry.snapshot_at(2_015).await;
        assert_eq!(active.total_upload_bps, 1_000);
        assert_eq!(active.total_download_bps, 3_000);
        assert_eq!(active.rule_rates.len(), 1);
        assert_eq!(active.node_rates.len(), 2);

        // 16 seconds since update (>15s stale cutoff) -> expired to empty/zero
        let expired = telemetry.snapshot_at(2_016).await;
        assert_eq!(expired.total_upload_bps, 0);
        assert_eq!(expired.total_download_bps, 0);
        assert!(expired.rule_rates.is_empty());
        assert!(expired.node_rates.is_empty());
    }

    #[tokio::test]
    async fn emits_120_ordered_5s_buckets_ending_at_last_completed_bucket() {
        let telemetry = TrafficTelemetry::new();

        // Populate a bucket at 3_000 and an older bucket beyond the retention window at 1_000
        let old = vec![delta(1, 10_000, 20_000)];
        telemetry.record_node_report_at(1_000, 1, &old, &old).await;

        let recent_a = vec![delta(1, 2_500, 7_500)];
        let recent_b = vec![delta(2, 2_500, 2_500)];
        telemetry
            .record_node_report_at(3_001, 1, &recent_a, &recent_a)
            .await;
        telemetry
            .record_node_report_at(3_004, 1, &recent_b, &recent_b)
            .await;

        // Current time 3_007 -> active bucket is 3_005, last completed bucket is 3_000
        let snap = telemetry.snapshot_at(3_007).await;
        assert_eq!(snap.window_secs, 600);
        assert_eq!(snap.history.len(), 120);
        assert_eq!(snap.history.last().unwrap().ts, 3_000);
        assert_eq!(snap.history.first().unwrap().ts, 3_000 - 119 * 5);

        // Bucket 3_000 combined: up = 5_000 / 5 = 1_000 B/s, down = 10_000 / 5 = 2_000 B/s
        assert_eq!(snap.history.last().unwrap().upload_bps, 1_000);
        assert_eq!(snap.history.last().unwrap().download_bps, 2_000);
        assert!(snap.history.windows(2).all(|w| w[1].ts - w[0].ts == 5));
    }

    #[tokio::test]
    async fn records_only_entry_rule_latencies_and_expires_stale_entries() {
        let telemetry = TrafficTelemetry::new();
        let entry_ids: HashSet<i64> = [1, 2].into_iter().collect();
        let reports = vec![
            RuleLatencyReport {
                rule_id: 1,
                target: "10.0.0.2:30443".into(),
                last_ms: Some(12.3),
                avg_ms: Some(14.1),
                samples: 60,
                loss_pct: 0.0,
            },
            // Exit node also listening on rule 99 should not pollute if not owned by this entry
            RuleLatencyReport {
                rule_id: 99,
                target: "hk.example.com:443".into(),
                last_ms: Some(1.2),
                avg_ms: Some(1.3),
                samples: 60,
                loss_pct: 0.0,
            },
        ];

        telemetry
            .record_rule_latencies_at(5_000, &reports, &entry_ids)
            .await;

        let active = telemetry.snapshot_latencies_at(5_060).await;
        assert_eq!(active.len(), 1);
        assert_eq!(active[0].rule_id, 1);
        assert_eq!(active[0].avg_ms, Some(14.1));

        let expired = telemetry.snapshot_latencies_at(5_061).await;
        assert!(expired.is_empty());
    }

    #[tokio::test]
    async fn records_and_expires_node_security_health() {
        use conduit_deck_shared::protocol::HealthLevel;

        let telemetry = TrafficTelemetry::new();
        let sample = NodeSecurityHealth {
            level: HealthLevel::Warn,
            rx_pps: 18_500,
            rx_drop_per_sec: 8,
            syn_recv: 42,
            syncookies_per_sec: 4,
            udp_no_ports_per_sec: 12,
            tcp_attempt_fails_per_sec: 3,
            ssh_scan_per_min: 18,
            reasons: vec!["检测到 SSH 扫段 (18次/分)".into()],
        };

        telemetry
            .record_node_security_health_at(6_000, 7, sample.clone())
            .await;

        let active = telemetry.snapshot_node_security_health_at(6_060).await;
        assert_eq!(active.get(&7), Some(&sample));

        let expired = telemetry.snapshot_node_security_health_at(6_061).await;
        assert!(expired.is_empty());
    }
}
