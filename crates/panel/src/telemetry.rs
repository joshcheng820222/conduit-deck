use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::net::IpAddr;
use std::sync::Arc;

use chrono::Utc;
use conduit_deck_shared::models::NodeFlowSnapshot;
use conduit_deck_shared::protocol::{
    EgressCategorySummary, EgressNodeSource, EgressPortShare, HopLatencyHistorySeries,
    HopLatencyPoint, HopLatencyReport, InboundIspSummary, IspNodeFlow, LatencyHistoryResponse,
    LiveMeshSnapshotResponse, LiveTrafficResponse, MeasuredPeerLink, MeasuredRelayChain,
    NodeEgressTag, NodeFlowSummary, NodeLiveRate, NodeRuleLiveRate, NodeSecurityHealth, NodeView,
    RuleLatencyReport, RuleLiveRate, TrafficDelta, TrafficHistoryPoint,
};
use tokio::sync::Mutex;

use crate::egress_atlas::{classify_egress_category, classify_inbound_isp};

const BUCKET_SECS: u64 = 5;
const HISTORY_BUCKETS: usize = 120; // 10 minutes at 5s resolution
const STALE_CUTOFF_SECS: i64 = 15;
const FLOW_STALE_SECS: i64 = 25;
const LATENCY_STALE_SECS: i64 = 60;
const NIC_IDLE_NOISE_FLOOR_BPS: u64 = 2_048;
const HOP_HISTORY_INTERVAL_SECS: i64 = 10;
const HOP_HISTORY_MAX_POINTS: usize = 720; // ~2 hours at 10s intervals
const HOP_HISTORY_RETENTION_SECS: i64 = 7_200;
const HOP_HISTORY_MIN_WINDOW_SECS: u64 = 60;
const HOP_HISTORY_MAX_WINDOW_SECS: u64 = 7_200;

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
struct HopLatencyEntry {
    report: RuleLatencyReport,
    updated_at: i64,
}

#[derive(Debug, Clone, Default)]
struct HopLatencyHistoryState {
    target: String,
    last_recorded_at: Option<i64>,
    points: VecDeque<HopLatencyPoint>,
}

#[derive(Debug, Clone)]
struct SecurityHealthEntry {
    health: NodeSecurityHealth,
    updated_at: i64,
}

#[derive(Debug, Clone)]
struct FlowSnapshotEntry {
    snapshot: NodeFlowSnapshot,
    updated_at: i64,
}

pub struct NicTrafficContext<'a> {
    pub rx_bytes: u64,
    pub tx_bytes: u64,
    pub targeting_rule_ids: &'a HashSet<i64>,
}

#[derive(Debug, Clone)]
struct LandingNicEntry {
    rx_bps: u64,
    tx_bps: u64,
    targeting_rule_ids: Vec<i64>,
    updated_at: i64,
}

#[derive(Default)]
struct TelemetryInner {
    node_last_report_ts: HashMap<i64, i64>,
    node_rates: HashMap<i64, RateEntry>,
    node_rule_rates: HashMap<(i64, i64), RateEntry>,
    rule_entry_rates: HashMap<(i64, i64), RateEntry>,
    landing_nic_rates: HashMap<i64, LandingNicEntry>,
    rule_latencies: HashMap<i64, LatencyEntry>,
    hop_latencies: HashMap<(i64, i64), HopLatencyEntry>,
    hop_latency_history: HashMap<(i64, i64), HopLatencyHistoryState>,
    node_security_health: HashMap<i64, SecurityHealthEntry>,
    node_flow_snapshots: HashMap<i64, FlowSnapshotEntry>,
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
    #[allow(dead_code)]
    pub async fn record_node_report(
        &self,
        node_id: i64,
        all_deltas: &[TrafficDelta],
        applied_entry_deltas: &[TrafficDelta],
    ) {
        self.record_node_report_with_nic(node_id, all_deltas, applied_entry_deltas, None)
            .await;
    }

    pub async fn record_node_report_with_nic(
        &self,
        node_id: i64,
        all_deltas: &[TrafficDelta],
        applied_entry_deltas: &[TrafficDelta],
        nic_ctx: Option<NicTrafficContext<'_>>,
    ) {
        let now_ts = Utc::now().timestamp();
        self.record_node_report_with_nic_at(
            now_ts,
            node_id,
            all_deltas,
            applied_entry_deltas,
            nic_ctx,
        )
        .await;
    }

    #[cfg(test)]
    async fn record_node_report_at(
        &self,
        now_ts: i64,
        node_id: i64,
        all_deltas: &[TrafficDelta],
        applied_entry_deltas: &[TrafficDelta],
    ) {
        self.record_node_report_with_nic_at(now_ts, node_id, all_deltas, applied_entry_deltas, None)
            .await;
    }

    async fn record_node_report_with_nic_at(
        &self,
        now_ts: i64,
        node_id: i64,
        all_deltas: &[TrafficDelta],
        applied_entry_deltas: &[TrafficDelta],
        nic_ctx: Option<NicTrafficContext<'_>>,
    ) {
        let mut inner = self.inner.lock().await;
        let elapsed_secs = match inner.node_last_report_ts.get(&node_id) {
            Some(&prev) => (now_ts - prev).clamp(1, STALE_CUTOFF_SECS) as u64,
            None => BUCKET_SECS,
        };
        inner.node_last_report_ts.insert(node_id, now_ts);

        let (fwd_up_bytes, fwd_down_bytes) =
            all_deltas.iter().fold((0u64, 0u64), |(u, d), delta| {
                (u.saturating_add(delta.upload), d.saturating_add(delta.download))
            });
        let mut node_up_bps = fwd_up_bytes / elapsed_secs;
        let mut node_down_bps = fwd_down_bytes / elapsed_secs;
        let mut direct_up_bytes = 0u64;
        let mut direct_down_bytes = 0u64;

        if let Some(nic) = nic_ctx {
            let fwd_total_bytes = fwd_up_bytes.saturating_add(fwd_down_bytes);
            let extra_rx_bytes = nic.rx_bytes.saturating_sub(fwd_total_bytes);
            let extra_tx_bytes = nic.tx_bytes.saturating_sub(fwd_total_bytes);
            let extra_rx_bps = extra_rx_bytes / elapsed_secs;
            let extra_tx_bps = extra_tx_bytes / elapsed_secs;
            if extra_rx_bps.saturating_add(extra_tx_bps) >= NIC_IDLE_NOISE_FLOOR_BPS {
                node_up_bps = node_up_bps.saturating_add(extra_tx_bps);
                node_down_bps = node_down_bps.saturating_add(extra_rx_bps);
                let targeting_rule_ids: Vec<i64> = nic.targeting_rule_ids.iter().copied().collect();
                inner.landing_nic_rates.insert(
                    node_id,
                    LandingNicEntry {
                        rx_bps: extra_rx_bps,
                        tx_bps: extra_tx_bps,
                        targeting_rule_ids,
                        updated_at: now_ts,
                    },
                );
                let relayed_bps: u64 = inner
                    .rule_entry_rates
                    .iter()
                    .filter(|(&(rid, _), entry)| {
                        now_ts - entry.updated_at <= STALE_CUTOFF_SECS
                            && nic.targeting_rule_ids.contains(&rid)
                    })
                    .fold(0u64, |acc, (_, entry)| {
                        acc.saturating_add(entry.upload_bps)
                            .saturating_add(entry.download_bps)
                    });
                let covered_bps = relayed_bps.saturating_add(relayed_bps / 6);
                let direct_tx_bps = extra_tx_bps.saturating_sub(covered_bps);
                let direct_rx_bps = extra_rx_bps.saturating_sub(covered_bps);
                if direct_tx_bps.saturating_add(direct_rx_bps) >= NIC_IDLE_NOISE_FLOOR_BPS {
                    let covered_bytes = covered_bps.saturating_mul(elapsed_secs);
                    direct_up_bytes = extra_tx_bytes.saturating_sub(covered_bytes);
                    direct_down_bytes = extra_rx_bytes.saturating_sub(covered_bytes);
                }
            } else {
                inner.landing_nic_rates.remove(&node_id);
            }
        } else {
            inner.landing_nic_rates.remove(&node_id);
        }

        inner.node_rates.insert(
            node_id,
            RateEntry {
                upload_bps: node_up_bps,
                download_bps: node_down_bps,
                updated_at: now_ts,
            },
        );

        inner.node_rule_rates.retain(|&(nid, _), _| nid != node_id);
        let mut node_rule_sums: HashMap<i64, (u64, u64)> = HashMap::new();
        for d in all_deltas {
            let entry = node_rule_sums.entry(d.rule_id).or_insert((0, 0));
            entry.0 = entry.0.saturating_add(d.upload);
            entry.1 = entry.1.saturating_add(d.download);
        }
        for (rid, (up, down)) in node_rule_sums {
            inner.node_rule_rates.insert(
                (node_id, rid),
                RateEntry {
                    upload_bps: up / elapsed_secs,
                    download_bps: down / elapsed_secs,
                    updated_at: now_ts,
                },
            );
        }

        inner.rule_entry_rates.retain(|&(_, nid), _| nid != node_id);

        let mut rule_sums: HashMap<i64, (u64, u64)> = HashMap::new();
        let mut bucket_up_bytes = direct_up_bytes;
        let mut bucket_down_bytes = direct_down_bytes;
        for d in applied_entry_deltas {
            let entry = rule_sums.entry(d.rule_id).or_insert((0, 0));
            entry.0 = entry.0.saturating_add(d.upload);
            entry.1 = entry.1.saturating_add(d.download);
            bucket_up_bytes = bucket_up_bytes.saturating_add(d.upload);
            bucket_down_bytes = bucket_down_bytes.saturating_add(d.download);
        }

        for (rid, (up, down)) in rule_sums {
            inner.rule_entry_rates.insert(
                (rid, node_id),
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
            .rule_entry_rates
            .retain(|_, entry| now_ts - entry.updated_at <= STALE_CUTOFF_SECS);
        inner
            .node_rates
            .retain(|_, entry| now_ts - entry.updated_at <= STALE_CUTOFF_SECS);
        inner
            .node_rule_rates
            .retain(|_, entry| now_ts - entry.updated_at <= STALE_CUTOFF_SECS);
        inner
            .landing_nic_rates
            .retain(|_, entry| now_ts - entry.updated_at <= STALE_CUTOFF_SECS);

        let mut aggregated_rule_rates: HashMap<i64, (u64, u64)> = HashMap::new();
        for (&(rule_id, _), entry) in &inner.rule_entry_rates {
            let sums = aggregated_rule_rates.entry(rule_id).or_insert((0, 0));
            sums.0 = sums.0.saturating_add(entry.upload_bps);
            sums.1 = sums.1.saturating_add(entry.download_bps);
        }

        let mut direct_up_bps = 0u64;
        let mut direct_down_bps = 0u64;
        for entry in inner.landing_nic_rates.values() {
            let relayed_bps: u64 = entry
                .targeting_rule_ids
                .iter()
                .filter_map(|rid| aggregated_rule_rates.get(rid))
                .fold(0u64, |acc, &(up, down)| {
                    acc.saturating_add(up).saturating_add(down)
                });
            let covered_bps = relayed_bps.saturating_add(relayed_bps / 6);
            let direct_tx = entry.tx_bps.saturating_sub(covered_bps);
            let direct_rx = entry.rx_bps.saturating_sub(covered_bps);
            if direct_tx.saturating_add(direct_rx) >= NIC_IDLE_NOISE_FLOOR_BPS {
                direct_up_bps = direct_up_bps.saturating_add(direct_tx);
                direct_down_bps = direct_down_bps.saturating_add(direct_rx);
            }
        }

        let mut rule_rates: Vec<RuleLiveRate> = aggregated_rule_rates
            .into_iter()
            .filter(|(_, (up, down))| *up > 0 || *down > 0)
            .map(|(rule_id, (upload_bps, download_bps))| RuleLiveRate {
                rule_id,
                upload_bps,
                download_bps,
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

        let mut node_rule_rates: Vec<NodeRuleLiveRate> = inner
            .node_rule_rates
            .iter()
            .filter(|(_, entry)| entry.upload_bps > 0 || entry.download_bps > 0)
            .map(|(&(node_id, rule_id), entry)| NodeRuleLiveRate {
                node_id,
                rule_id,
                upload_bps: entry.upload_bps,
                download_bps: entry.download_bps,
            })
            .collect();
        node_rule_rates.sort_by_key(|r| (r.node_id, r.rule_id));

        let total_upload_bps = rule_rates
            .iter()
            .fold(0u64, |acc, r| acc.saturating_add(r.upload_bps))
            .saturating_add(direct_up_bps);
        let total_download_bps = rule_rates
            .iter()
            .fold(0u64, |acc, r| acc.saturating_add(r.download_bps))
            .saturating_add(direct_down_bps);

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
            node_rule_rates,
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

    pub async fn record_hop_latencies(
        &self,
        node_id: i64,
        reports: &[RuleLatencyReport],
        participating_rule_ids: &HashSet<i64>,
    ) {
        self.record_hop_latencies_at(
            Utc::now().timestamp(),
            node_id,
            reports,
            participating_rule_ids,
        )
        .await;
    }

    pub(crate) async fn record_hop_latencies_at(
        &self,
        now_ts: i64,
        node_id: i64,
        reports: &[RuleLatencyReport],
        participating_rule_ids: &HashSet<i64>,
    ) {
        let mut inner = self.inner.lock().await;
        let min_keep_ts = now_ts - HOP_HISTORY_RETENTION_SECS;

        for report in reports {
            if !participating_rule_ids.contains(&report.rule_id) {
                continue;
            }
            let key = (report.rule_id, node_id);
            inner.hop_latencies.insert(
                key,
                HopLatencyEntry {
                    report: report.clone(),
                    updated_at: now_ts,
                },
            );

            let hist = inner.hop_latency_history.entry(key).or_default();
            if !hist.target.is_empty() && hist.target != report.target {
                hist.points.clear();
                hist.last_recorded_at = None;
            }
            hist.target = report.target.clone();
            let should_record = hist
                .last_recorded_at
                .is_none_or(|prev| now_ts - prev >= HOP_HISTORY_INTERVAL_SECS);
            if should_record {
                hist.points.push_back(HopLatencyPoint {
                    ts: now_ts,
                    rtt_ms: report.last_ms,
                    loss_pct: report.loss_pct,
                });
                hist.last_recorded_at = Some(now_ts);
            }
            while hist.points.len() > HOP_HISTORY_MAX_POINTS
                || hist.points.front().is_some_and(|p| p.ts < min_keep_ts)
            {
                hist.points.pop_front();
            }
        }

        inner.hop_latency_history.retain(|_, state| {
            while state.points.front().is_some_and(|p| p.ts < min_keep_ts) {
                state.points.pop_front();
            }
            !state.points.is_empty()
        });
    }

    pub async fn snapshot_hop_latencies(&self) -> Vec<HopLatencyReport> {
        self.snapshot_hop_latencies_at(Utc::now().timestamp()).await
    }

    pub(crate) async fn snapshot_hop_latencies_at(&self, now_ts: i64) -> Vec<HopLatencyReport> {
        let mut inner = self.inner.lock().await;
        inner
            .hop_latencies
            .retain(|_, entry| now_ts - entry.updated_at <= LATENCY_STALE_SECS);
        let mut out: Vec<HopLatencyReport> = inner
            .hop_latencies
            .iter()
            .map(|(&(_, node_id), entry)| HopLatencyReport {
                rule_id: entry.report.rule_id,
                node_id,
                target: entry.report.target.clone(),
                last_ms: entry.report.last_ms,
                avg_ms: entry.report.avg_ms,
                samples: entry.report.samples,
                loss_pct: entry.report.loss_pct,
                updated_at: entry.updated_at,
            })
            .collect();
        out.sort_by_key(|r| (r.rule_id, r.node_id));
        out
    }

    pub async fn snapshot_latency_history(
        &self,
        window_secs: u64,
        rule_id: Option<i64>,
        node_id: Option<i64>,
    ) -> LatencyHistoryResponse {
        self.snapshot_latency_history_at(Utc::now().timestamp(), window_secs, rule_id, node_id)
            .await
    }

    pub(crate) async fn snapshot_latency_history_at(
        &self,
        now_ts: i64,
        window_secs: u64,
        rule_id: Option<i64>,
        node_id: Option<i64>,
    ) -> LatencyHistoryResponse {
        let clamped_window =
            window_secs.clamp(HOP_HISTORY_MIN_WINDOW_SECS, HOP_HISTORY_MAX_WINDOW_SECS);
        let min_keep_ts = now_ts - HOP_HISTORY_RETENTION_SECS;
        let window_start = now_ts - clamped_window as i64;

        let mut inner = self.inner.lock().await;
        inner.hop_latency_history.retain(|_, state| {
            while state.points.front().is_some_and(|p| p.ts < min_keep_ts) {
                state.points.pop_front();
            }
            !state.points.is_empty()
        });

        let mut series: Vec<HopLatencyHistorySeries> = inner
            .hop_latency_history
            .iter()
            .filter(|(&(rid, nid), _)| {
                rule_id.is_none_or(|want| rid == want) && node_id.is_none_or(|want| nid == want)
            })
            .filter_map(|(&(rid, nid), state)| {
                let points: Vec<HopLatencyPoint> = state
                    .points
                    .iter()
                    .filter(|p| p.ts >= window_start && p.ts <= now_ts)
                    .cloned()
                    .collect();
                if points.is_empty() {
                    None
                } else {
                    Some(HopLatencyHistorySeries {
                        rule_id: rid,
                        node_id: nid,
                        target: state.target.clone(),
                        points,
                    })
                }
            })
            .collect();
        series.sort_by_key(|s| (s.rule_id, s.node_id));

        LatencyHistoryResponse {
            generated_at: now_ts,
            window_secs: clamped_window,
            series,
        }
    }

    pub async fn record_node_security_health(&self, node_id: i64, health: NodeSecurityHealth) {
        self.record_node_security_health_at(Utc::now().timestamp(), node_id, health)
            .await;
    }

    pub async fn record_node_flow_snapshot(&self, node_id: i64, snapshot: NodeFlowSnapshot) {
        self.record_node_flow_snapshot_at(Utc::now().timestamp(), node_id, snapshot)
            .await;
    }

    pub(crate) async fn record_node_flow_snapshot_at(
        &self,
        now_ts: i64,
        node_id: i64,
        snapshot: NodeFlowSnapshot,
    ) {
        let mut inner = self.inner.lock().await;
        inner.node_flow_snapshots.insert(
            node_id,
            FlowSnapshotEntry {
                snapshot,
                updated_at: now_ts,
            },
        );
    }

    pub async fn build_mesh_snapshot(&self, nodes: &[NodeView]) -> LiveMeshSnapshotResponse {
        self.build_mesh_snapshot_at(Utc::now().timestamp(), nodes)
            .await
    }

    pub(crate) async fn build_mesh_snapshot_at(
        &self,
        now_ts: i64,
        nodes: &[NodeView],
    ) -> LiveMeshSnapshotResponse {
        let mut inner = self.inner.lock().await;
        inner
            .node_flow_snapshots
            .retain(|_, entry| now_ts - entry.updated_at <= FLOW_STALE_SECS);

        let node_map: HashMap<i64, &NodeView> = nodes.iter().map(|n| (n.node.id, n)).collect();

        // Build IP -> node_id index from configured public/private IPs, reported interfaces, and host_ips
        let mut ip_to_node: HashMap<String, i64> = HashMap::new();
        let mut register_ip = |raw: &str, nid: i64| {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return;
            }
            if let Ok(ip) = trimmed.parse::<IpAddr>() {
                let norm = match ip {
                    IpAddr::V6(v6) => v6
                        .to_ipv4_mapped()
                        .map(IpAddr::V4)
                        .unwrap_or(IpAddr::V6(v6)),
                    other => other,
                };
                ip_to_node.entry(norm.to_string()).or_insert(nid);
            }
        };

        for v in nodes {
            register_ip(&v.node.public_ip, v.node.id);
            register_ip(&v.node.private_ip, v.node.id);
            for iface in &v.runtime.interfaces {
                register_ip(&iface.ipv4, v.node.id);
            }
            if let Some(entry) = inner.node_flow_snapshots.get(&v.node.id) {
                for hip in &entry.snapshot.host_ips {
                    register_ip(hip, v.node.id);
                }
            }
        }

        let online_nodes = nodes.iter().filter(|n| n.runtime.online).count();
        let mut measured_nodes = 0usize;
        let mut total_ingress_bps = 0u64;
        let mut total_egress_bps = 0u64;
        let mut total_tcp_conns = 0u32;
        let mut total_udp_conns = 0u32;

        #[derive(Default)]
        struct IspAgg {
            label: &'static str,
            subtitle: &'static str,
            conns: u32,
            rx_bps: u64,
            tx_bps: u64,
            rtt_weighted_sum: f64,
            rtt_weight: u64,
            per_node: HashMap<i64, (u32, u64, u64, f64, u64)>,
        }

        #[derive(Default)]
        struct EgressAgg {
            label: &'static str,
            subtitle: &'static str,
            accent: &'static str,
            tx_bps: u64,
            rx_bps: u64,
            conns: u32,
            tcp_conns: u32,
            udp_conns: u32,
            rtt_weighted_sum: f64,
            rtt_weight: u64,
            retrans_weighted_sum: f64,
            retrans_weight: u64,
            port_weights: HashMap<u16, u64>,
            per_node: HashMap<i64, (u64, u64, u32, u32, u32, f64, u64, f64, u64)>,
        }

        let mut isp_map: HashMap<&'static str, IspAgg> = HashMap::new();
        let mut egress_map: HashMap<&'static str, EgressAgg> = HashMap::new();
        let mut peer_edge_map: HashMap<(i64, i64), MeasuredPeerLink> = HashMap::new();
        let mut node_summaries: Vec<NodeFlowSummary> = Vec::new();
        let mut node_top_egress_label: HashMap<i64, String> = HashMap::new();

        for v in nodes {
            let nid = v.node.id;
            let Some(entry) = inner.node_flow_snapshots.get(&nid) else {
                continue;
            };
            let snap = &entry.snapshot;
            if snap.kernel_diag_ready {
                measured_nodes += 1;
            }
            total_tcp_conns = total_tcp_conns.saturating_add(snap.tcp_established);
            total_udp_conns = total_udp_conns.saturating_add(snap.udp_active);

            let mut node_ingress_bps = 0u64;
            for inb in &snap.inbound_buckets {
                let meta = classify_inbound_isp(&inb.prefix);
                let agg = isp_map.entry(meta.key).or_insert_with(|| IspAgg {
                    label: meta.label,
                    subtitle: meta.subtitle,
                    ..Default::default()
                });
                let total_b = inb.rx_bps.saturating_add(inb.tx_bps);
                node_ingress_bps = node_ingress_bps.saturating_add(total_b);
                total_ingress_bps = total_ingress_bps.saturating_add(total_b);
                agg.conns = agg.conns.saturating_add(inb.connections);
                agg.rx_bps = agg.rx_bps.saturating_add(inb.rx_bps);
                agg.tx_bps = agg.tx_bps.saturating_add(inb.tx_bps);
                let w = inb.connections.max(1) as u64;
                if let Some(rtt) = inb.avg_rtt_ms {
                    agg.rtt_weighted_sum += (rtt as f64) * (w as f64);
                    agg.rtt_weight += w;
                }
                let pn = agg.per_node.entry(nid).or_default();
                pn.0 = pn.0.saturating_add(inb.connections);
                pn.1 = pn.1.saturating_add(inb.rx_bps);
                pn.2 = pn.2.saturating_add(inb.tx_bps);
                if let Some(rtt) = inb.avg_rtt_ms {
                    pn.3 += (rtt as f64) * (w as f64);
                    pn.4 += w;
                }
            }

            for peer in &snap.peer_links {
                let Some(&dst_id) = ip_to_node.get(peer.peer_ip.trim()) else {
                    continue;
                };
                if dst_id == nid {
                    continue;
                }
                let from_name = v.node.name.clone();
                let to_name = node_map
                    .get(&dst_id)
                    .map(|dst| dst.node.name.clone())
                    .unwrap_or_else(|| format!("节点 #{dst_id}"));
                let edge = peer_edge_map
                    .entry((nid, dst_id))
                    .or_insert_with(|| MeasuredPeerLink {
                        from_node_id: nid,
                        to_node_id: dst_id,
                        from_name,
                        to_name,
                        connections: 0,
                        tcp_conns: 0,
                        udp_conns: 0,
                        rx_bps: 0,
                        tx_bps: 0,
                        avg_rtt_ms: None,
                        retrans_pct: 0.0,
                        congested: false,
                    });
                edge.connections = edge.connections.saturating_add(peer.connections);
                edge.tcp_conns = edge.tcp_conns.saturating_add(peer.tcp_conns);
                edge.udp_conns = edge.udp_conns.saturating_add(peer.udp_conns);
                edge.rx_bps = edge.rx_bps.saturating_add(peer.rx_bps);
                edge.tx_bps = edge.tx_bps.saturating_add(peer.tx_bps);
                if let Some(rtt) = peer.avg_rtt_ms {
                    edge.avg_rtt_ms = Some(match edge.avg_rtt_ms {
                        Some(prev) => ((prev + rtt) * 5.0).round() / 10.0,
                        None => rtt,
                    });
                }
                if peer.retrans_pct > edge.retrans_pct {
                    edge.retrans_pct = peer.retrans_pct;
                }
                edge.congested =
                    edge.retrans_pct >= 2.0 || edge.avg_rtt_ms.is_some_and(|ms| ms >= 250.0);
            }

            let mut node_egress_bps = 0u64;
            let mut node_cat_bps: HashMap<&'static str, (&'static str, u64, u32)> = HashMap::new();
            for eg in &snap.egress_buckets {
                let meta = classify_egress_category(&eg.prefix, eg.dest_port);
                let agg = egress_map.entry(meta.key).or_insert_with(|| EgressAgg {
                    label: meta.label,
                    subtitle: meta.subtitle,
                    accent: meta.accent,
                    ..Default::default()
                });
                let total_b = eg.tx_bps.saturating_add(eg.rx_bps);
                node_egress_bps = node_egress_bps.saturating_add(total_b);
                total_egress_bps = total_egress_bps.saturating_add(total_b);

                agg.tx_bps = agg.tx_bps.saturating_add(eg.tx_bps);
                agg.rx_bps = agg.rx_bps.saturating_add(eg.rx_bps);
                agg.conns = agg.conns.saturating_add(eg.connections);
                let is_udp = eg.proto.eq_ignore_ascii_case("udp");
                if is_udp {
                    agg.udp_conns = agg.udp_conns.saturating_add(eg.connections);
                } else {
                    agg.tcp_conns = agg.tcp_conns.saturating_add(eg.connections);
                }
                let w = eg.connections.max(1) as u64;
                if let Some(rtt) = eg.avg_rtt_ms {
                    agg.rtt_weighted_sum += (rtt as f64) * (w as f64);
                    agg.rtt_weight += w;
                }
                agg.retrans_weighted_sum += (eg.retrans_pct as f64) * (w as f64);
                agg.retrans_weight += w;
                if eg.dest_port > 0 {
                    let pw = total_b.max(eg.connections as u64);
                    *agg.port_weights.entry(eg.dest_port).or_insert(0) += pw;
                }

                let pn = agg.per_node.entry(nid).or_default();
                pn.0 = pn.0.saturating_add(eg.tx_bps);
                pn.1 = pn.1.saturating_add(eg.rx_bps);
                pn.2 = pn.2.saturating_add(eg.connections);
                if is_udp {
                    pn.4 = pn.4.saturating_add(eg.connections);
                } else {
                    pn.3 = pn.3.saturating_add(eg.connections);
                }
                if let Some(rtt) = eg.avg_rtt_ms {
                    pn.5 += (rtt as f64) * (w as f64);
                    pn.6 += w;
                }
                pn.7 += (eg.retrans_pct as f64) * (w as f64);
                pn.8 += w;

                let nc = node_cat_bps.entry(meta.key).or_insert((meta.label, 0, 0));
                nc.1 = nc.1.saturating_add(total_b);
                nc.2 = nc.2.saturating_add(eg.connections);
            }

            let mut top_egress: Vec<NodeEgressTag> = node_cat_bps
                .into_iter()
                .map(|(k, (lbl, bps, conns))| NodeEgressTag {
                    key: k.to_string(),
                    label: lbl.to_string(),
                    bps,
                    connections: conns,
                })
                .collect();
            top_egress.sort_by(|a, b| b.bps.cmp(&a.bps).then(b.connections.cmp(&a.connections)));
            top_egress.truncate(3);
            if let Some(first) = top_egress.first() {
                node_top_egress_label.insert(nid, first.label.clone());
            }

            node_summaries.push(NodeFlowSummary {
                node_id: nid,
                kernel_diag_ready: snap.kernel_diag_ready,
                tcp_established: snap.tcp_established,
                udp_active: snap.udp_active,
                retrans_pct: snap.retrans_pct,
                ingress_bps: node_ingress_bps,
                egress_bps: node_egress_bps,
                top_egress,
            });
        }

        let mut inbound_isps: Vec<InboundIspSummary> = isp_map
            .into_iter()
            .map(|(key, agg)| {
                let mut node_edges: Vec<IspNodeFlow> = agg
                    .per_node
                    .into_iter()
                    .map(|(nid, (conns, rx, tx, rtt_sum, rtt_w))| IspNodeFlow {
                        node_id: nid,
                        node_name: node_map
                            .get(&nid)
                            .map(|v| v.node.name.clone())
                            .unwrap_or_else(|| format!("节点 #{nid}")),
                        connections: conns,
                        rx_bps: rx,
                        tx_bps: tx,
                        avg_rtt_ms: (rtt_w > 0)
                            .then_some(((rtt_sum / rtt_w as f64) * 10.0).round() as f32 / 10.0),
                    })
                    .collect();
                node_edges.sort_by(|a, b| {
                    (b.rx_bps + b.tx_bps)
                        .cmp(&(a.rx_bps + a.tx_bps))
                        .then(b.connections.cmp(&a.connections))
                });
                InboundIspSummary {
                    key: key.to_string(),
                    label: agg.label.to_string(),
                    subtitle: agg.subtitle.to_string(),
                    connections: agg.conns,
                    rx_bps: agg.rx_bps,
                    tx_bps: agg.tx_bps,
                    avg_rtt_ms: (agg.rtt_weight > 0).then_some(
                        ((agg.rtt_weighted_sum / agg.rtt_weight as f64) * 10.0).round() as f32
                            / 10.0,
                    ),
                    node_edges,
                }
            })
            .collect();
        inbound_isps.sort_by(|a, b| {
            (b.rx_bps + b.tx_bps)
                .cmp(&(a.rx_bps + a.tx_bps))
                .then(b.connections.cmp(&a.connections))
        });

        let mut mesh_links: Vec<MeasuredPeerLink> = peer_edge_map.into_values().collect();
        mesh_links.sort_by(|a, b| {
            (b.rx_bps + b.tx_bps)
                .cmp(&(a.rx_bps + a.tx_bps))
                .then(b.connections.cmp(&a.connections))
                .then(a.from_node_id.cmp(&b.from_node_id))
                .then(a.to_node_id.cmp(&b.to_node_id))
        });

        let mut congested_links: Vec<MeasuredPeerLink> = mesh_links
            .iter()
            .filter(|e| e.congested)
            .cloned()
            .collect();
        congested_links.sort_by(|a, b| {
            b.retrans_pct
                .total_cmp(&a.retrans_pct)
                .then_with(|| {
                    b.avg_rtt_ms
                        .unwrap_or(0.0)
                        .total_cmp(&a.avg_rtt_ms.unwrap_or(0.0))
                })
        });

        let total_egress_weight: u64 = egress_map
            .values()
            .map(|a| a.tx_bps.saturating_add(a.rx_bps))
            .sum();
        let total_egress_conns_sum: u64 = egress_map.values().map(|a| a.conns as u64).sum();

        let mut egress_categories: Vec<EgressCategorySummary> = egress_map
            .into_iter()
            .map(|(key, agg)| {
                let total_b = agg.tx_bps.saturating_add(agg.rx_bps);
                let share_pct = if total_egress_weight > 0 {
                    (((total_b as f64 * 100.0) / total_egress_weight as f64) * 10.0).round() as f32
                        / 10.0
                } else if total_egress_conns_sum > 0 {
                    (((agg.conns as f64 * 100.0) / total_egress_conns_sum as f64) * 10.0).round()
                        as f32
                        / 10.0
                } else {
                    0.0
                };

                let port_total: u64 = agg.port_weights.values().sum();
                let mut top_ports: Vec<EgressPortShare> = agg
                    .port_weights
                    .into_iter()
                    .map(|(port, w)| EgressPortShare {
                        port,
                        share_pct: if port_total > 0 {
                            (((w as f64 * 100.0) / port_total as f64) * 10.0).round() as f32 / 10.0
                        } else {
                            0.0
                        },
                    })
                    .collect();
                top_ports.sort_by(|a, b| b.share_pct.total_cmp(&a.share_pct));
                top_ports.truncate(4);

                let mut sources: Vec<EgressNodeSource> = agg
                    .per_node
                    .into_iter()
                    .map(|(nid, (tx, rx, conns, tcp_c, udp_c, rtt_s, rtt_w, ret_s, ret_w))| {
                        let nv = node_map.get(&nid);
                        EgressNodeSource {
                            node_id: nid,
                            node_name: nv
                                .map(|v| v.node.name.clone())
                                .unwrap_or_else(|| format!("节点 #{nid}")),
                            country: nv.map(|v| v.node.country.clone()).unwrap_or_default(),
                            tx_bps: tx,
                            rx_bps: rx,
                            connections: conns,
                            tcp_conns: tcp_c,
                            udp_conns: udp_c,
                            avg_rtt_ms: (rtt_w > 0)
                                .then_some(((rtt_s / rtt_w as f64) * 10.0).round() as f32 / 10.0),
                            retrans_pct: if ret_w > 0 {
                                ((ret_s / ret_w as f64) * 100.0).round() as f32 / 100.0
                            } else {
                                0.0
                            },
                        }
                    })
                    .collect();
                sources.sort_by(|a, b| {
                    (b.tx_bps + b.rx_bps)
                        .cmp(&(a.tx_bps + a.rx_bps))
                        .then(b.connections.cmp(&a.connections))
                });

                EgressCategorySummary {
                    key: key.to_string(),
                    label: agg.label.to_string(),
                    subtitle: agg.subtitle.to_string(),
                    accent: agg.accent.to_string(),
                    tx_bps: agg.tx_bps,
                    rx_bps: agg.rx_bps,
                    share_pct,
                    connections: agg.conns,
                    tcp_conns: agg.tcp_conns,
                    udp_conns: agg.udp_conns,
                    avg_rtt_ms: (agg.rtt_weight > 0).then_some(
                        ((agg.rtt_weighted_sum / agg.rtt_weight as f64) * 10.0).round() as f32
                            / 10.0,
                    ),
                    retrans_pct: if agg.retrans_weight > 0 {
                        ((agg.retrans_weighted_sum / agg.retrans_weight as f64) * 100.0).round()
                            as f32
                            / 100.0
                    } else {
                        0.0
                    },
                    top_ports,
                    sources,
                }
            })
            .collect();
        egress_categories.sort_by(|a, b| {
            (b.tx_bps + b.rx_bps)
                .cmp(&(a.tx_bps + a.rx_bps))
                .then(b.connections.cmp(&a.connections))
        });

        // Stitch end-to-end measured chains via DFS over active peer links
        let mut adj: HashMap<i64, Vec<&MeasuredPeerLink>> = HashMap::new();
        let mut in_deg: HashMap<i64, usize> = HashMap::new();
        for edge in &mesh_links {
            adj.entry(edge.from_node_id).or_default().push(edge);
            *in_deg.entry(edge.to_node_id).or_insert(0) += 1;
        }
        let mut roots: Vec<i64> = adj
            .keys()
            .copied()
            .filter(|nid| in_deg.get(nid).copied().unwrap_or(0) == 0)
            .collect();
        if roots.is_empty() {
            roots = adj.keys().copied().collect();
        }
        roots.sort_unstable();

        let mut measured_chains: Vec<MeasuredRelayChain> = Vec::new();
        for root in roots {
            let mut stack: Vec<(Vec<i64>, u64, f32, bool, f32)> =
                vec![(vec![root], u64::MAX, 0.0, true, 0.0)];
            while let Some((path, min_bps, sum_rtt, all_rtt, max_ret)) = stack.pop() {
                let last = *path.last().unwrap();
                let next_edges: Vec<&MeasuredPeerLink> = adj
                    .get(&last)
                    .map(|v| {
                        v.iter()
                            .copied()
                            .filter(|e| !path.contains(&e.to_node_id))
                            .collect()
                    })
                    .unwrap_or_default();

                if next_edges.is_empty() || path.len() >= 5 {
                    if path.len() >= 2 {
                        let node_names: Vec<String> = path
                            .iter()
                            .map(|nid| {
                                node_map
                                    .get(nid)
                                    .map(|v| v.node.name.clone())
                                    .unwrap_or_else(|| format!("节点 #{nid}"))
                            })
                            .collect();
                        measured_chains.push(MeasuredRelayChain {
                            hop_count: path.len(),
                            egress_label: node_top_egress_label.get(&last).cloned(),
                            node_ids: path,
                            node_names,
                            bottleneck_bps: if min_bps == u64::MAX { 0 } else { min_bps },
                            total_rtt_ms: all_rtt.then_some((sum_rtt * 10.0).round() / 10.0),
                            max_retrans_pct: max_ret,
                        });
                    }
                    continue;
                }

                for edge in next_edges {
                    let mut next_path = path.clone();
                    next_path.push(edge.to_node_id);
                    let edge_bps = edge.rx_bps.saturating_add(edge.tx_bps);
                    let next_min = min_bps.min(edge_bps);
                    let (next_rtt, next_all) = match edge.avg_rtt_ms {
                        Some(ms) => (sum_rtt + ms, all_rtt),
                        None => (sum_rtt, false),
                    };
                    let next_ret = max_ret.max(edge.retrans_pct);
                    stack.push((next_path, next_min, next_rtt, next_all, next_ret));
                }
            }
        }
        measured_chains.sort_by(|a, b| {
            b.bottleneck_bps
                .cmp(&a.bottleneck_bps)
                .then(b.hop_count.cmp(&a.hop_count))
        });
        measured_chains.truncate(20);
        node_summaries.sort_by_key(|s| s.node_id);

        LiveMeshSnapshotResponse {
            generated_at: now_ts,
            total_nodes: nodes.len(),
            online_nodes,
            measured_nodes,
            total_ingress_bps,
            total_egress_bps,
            total_tcp_conns,
            total_udp_conns,
            inbound_isps,
            mesh_links,
            egress_categories,
            node_summaries,
            measured_chains,
            congested_links,
        }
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

    fn hop_report(
        rule_id: i64,
        target: &str,
        last_ms: Option<f32>,
        avg_ms: Option<f32>,
        samples: u16,
        loss_pct: f32,
    ) -> RuleLatencyReport {
        RuleLatencyReport {
            rule_id,
            target: target.to_string(),
            last_ms,
            avg_ms,
            samples,
            loss_pct,
        }
    }

    #[tokio::test]
    async fn preserves_multi_hop_latencies_per_rule_and_node_and_expires_stale() {
        let telemetry = TrafficTelemetry::new();
        let participating: HashSet<i64> = [10].into_iter().collect();

        // Entry node (node 1) -> IX exit
        telemetry
            .record_hop_latencies_at(
                10_000,
                1,
                &[
                    hop_report(10, "10.0.1.1:30001", Some(11.2), Some(12.0), 10, 0.0),
                    hop_report(99, "1.2.3.4:443", Some(99.0), Some(99.0), 10, 0.0),
                ],
                &participating,
            )
            .await;

        // IX exit node (node 2) -> Egress node
        telemetry
            .record_hop_latencies_at(
                10_002,
                2,
                &[hop_report(10, "2.2.2.2:40001", Some(28.5), Some(29.8), 10, 0.0)],
                &participating,
            )
            .await;

        // Egress node (node 3) -> Landing target
        telemetry
            .record_hop_latencies_at(
                10_004,
                3,
                &[hop_report(10, "8.8.8.8:443", Some(4.1), Some(4.5), 10, 0.0)],
                &participating,
            )
            .await;

        let active = telemetry.snapshot_hop_latencies_at(10_060).await;
        assert_eq!(active.len(), 3);
        assert_eq!(
            active.iter().map(|h| (h.rule_id, h.node_id, h.target.as_str())).collect::<Vec<_>>(),
            vec![
                (10, 1, "10.0.1.1:30001"),
                (10, 2, "2.2.2.2:40001"),
                (10, 3, "8.8.8.8:443"),
            ]
        );
        assert_eq!(active[0].updated_at, 10_000);
        assert_eq!(active[1].updated_at, 10_002);
        assert_eq!(active[2].updated_at, 10_004);

        // At 10_061, node 1 is > 60s old and expires while nodes 2 and 3 remain
        let partial = telemetry.snapshot_hop_latencies_at(10_061).await;
        assert_eq!(partial.len(), 2);
        assert_eq!(partial.iter().map(|h| h.node_id).collect::<Vec<_>>(), vec![2, 3]);

        let all_expired = telemetry.snapshot_hop_latencies_at(10_065).await;
        assert!(all_expired.is_empty());
    }

    #[tokio::test]
    async fn throttles_hop_history_clears_on_target_change_caps_720_and_prunes_stale() {
        let telemetry = TrafficTelemetry::new();
        let participating: HashSet<i64> = [5].into_iter().collect();

        // t=1000 records history point; t=1005 (5s later) updates latest hop_latencies without adding duplicate history point;
        // t=1010 (10s after t=1000) records next history point.
        telemetry
            .record_hop_latencies_at(
                1_000,
                1,
                &[hop_report(5, "10.0.0.2:443", Some(10.0), Some(10.0), 1, 0.0)],
                &participating,
            )
            .await;
        telemetry
            .record_hop_latencies_at(
                1_005,
                1,
                &[hop_report(5, "10.0.0.2:443", Some(15.0), Some(12.5), 2, 0.0)],
                &participating,
            )
            .await;
        telemetry
            .record_hop_latencies_at(
                1_010,
                1,
                &[hop_report(5, "10.0.0.2:443", Some(12.0), Some(12.3), 3, 0.0)],
                &participating,
            )
            .await;

        let latest = telemetry.snapshot_hop_latencies_at(1_010).await;
        assert_eq!(latest.len(), 1);
        assert_eq!(latest[0].last_ms, Some(12.0));

        let hist_initial = telemetry
            .snapshot_latency_history_at(1_010, 600, Some(5), Some(1))
            .await;
        assert_eq!(hist_initial.series.len(), 1);
        assert_eq!(hist_initial.series[0].points.len(), 2);
        assert_eq!(hist_initial.series[0].points[0].ts, 1_000);
        assert_eq!(hist_initial.series[0].points[1].ts, 1_010);

        // Target change resets old target's points immediately even within 10s
        telemetry
            .record_hop_latencies_at(
                1_015,
                1,
                &[hop_report(5, "10.0.0.9:8443", Some(22.0), Some(22.0), 1, 0.0)],
                &participating,
            )
            .await;
        let after_target_change = telemetry
            .snapshot_latency_history_at(1_015, 600, Some(5), Some(1))
            .await;
        assert_eq!(after_target_change.series.len(), 1);
        assert_eq!(after_target_change.series[0].target, "10.0.0.9:8443");
        assert_eq!(after_target_change.series[0].points.len(), 1);
        assert_eq!(after_target_change.series[0].points[0].ts, 1_015);

        // Record a separate series on node 2 that will become stale (>7200s) later
        telemetry
            .record_hop_latencies_at(
                1_015,
                2,
                &[hop_report(5, "8.8.8.8:443", Some(5.0), Some(5.0), 1, 0.0)],
                &participating,
            )
            .await;

        // 730 samples at 10s intervals (total span 7300s > 7200s retention) on node 1
        // Caps at <= 720 points AND drops points > 7200s old, plus prunes node 2 stale series
        for i in 1..=730i64 {
            let ts = 1_015 + i * 10;
            telemetry
                .record_hop_latencies_at(
                    ts,
                    1,
                    &[hop_report(
                        5,
                        "10.0.0.9:8443",
                        Some(20.0 + (i % 5) as f32),
                        Some(21.0),
                        60,
                        0.0,
                    )],
                    &participating,
                )
                .await;
        }
        let end_ts = 1_015 + 730 * 10;
        let full_hist = telemetry
            .snapshot_latency_history_at(end_ts, 9_999, None, None)
            .await;
        assert_eq!(full_hist.window_secs, 7_200);
        assert_eq!(full_hist.series.len(), 1, "stale node 2 series must be pruned");
        assert_eq!(full_hist.series[0].node_id, 1);
        assert!(full_hist.series[0].points.len() <= 720);
        assert!(
            full_hist.series[0]
                .points
                .iter()
                .all(|p| p.ts >= end_ts - 7_200)
        );
    }

    #[tokio::test]
    async fn latency_history_clamps_window_and_filters_by_rule_and_node() {
        let telemetry = TrafficTelemetry::new();
        let rules: HashSet<i64> = [1, 2].into_iter().collect();

        for ts in [10_000i64, 10_500, 11_000, 11_950] {
            telemetry
                .record_hop_latencies_at(
                    ts,
                    1,
                    &[
                        hop_report(1, "10.0.0.2:1001", Some(10.0), Some(10.0), 10, 0.0),
                        hop_report(2, "10.0.0.3:1002", Some(30.0), Some(30.0), 10, 0.0),
                    ],
                    &rules,
                )
                .await;
            telemetry
                .record_hop_latencies_at(
                    ts,
                    2,
                    &[hop_report(1, "1.1.1.1:443", Some(5.0), Some(5.0), 10, 0.0)],
                    &rules,
                )
                .await;
        }

        // window_secs < 60 clamps to 60 -> only ts=11_950 falls in [11_940, 12_000]
        let clamped_min = telemetry
            .snapshot_latency_history_at(12_000, 10, None, None)
            .await;
        assert_eq!(clamped_min.window_secs, 60);
        assert_eq!(clamped_min.series.len(), 3);
        assert!(clamped_min.series.iter().all(|s| s.points.len() == 1 && s.points[0].ts == 11_950));

        // Filter by rule_id=1 and node_id=2 across 1800s window [10_200, 12_000]
        let filtered = telemetry
            .snapshot_latency_history_at(12_000, 1_800, Some(1), Some(2))
            .await;
        assert_eq!(filtered.window_secs, 1_800);
        assert_eq!(filtered.series.len(), 1);
        assert_eq!(filtered.series[0].node_id, 2);
        assert_eq!(
            filtered.series[0].points.iter().map(|p| p.ts).collect::<Vec<_>>(),
            vec![10_500, 11_000, 11_950]
        );
    }

    #[tokio::test]
    async fn multi_entry_telemetry_sums_parallel_entry_rates_without_overwrite() {
        let telemetry = TrafficTelemetry::new();

        // Entry node 1 and Entry node 2 both report traffic for rule 7;
        // IX exit node 3 reports wire traffic only (applied_entry_deltas = []).
        telemetry
            .record_node_report_at(1_000, 1, &[delta(7, 5_000, 15_000)], &[delta(7, 5_000, 15_000)])
            .await;
        telemetry
            .record_node_report_at(1_002, 2, &[delta(7, 10_000, 25_000)], &[delta(7, 10_000, 25_000)])
            .await;
        telemetry
            .record_node_report_at(1_002, 3, &[delta(7, 15_000, 40_000)], &[])
            .await;

        let s1 = telemetry.snapshot_at(1_006).await;
        assert_eq!(s1.total_upload_bps, 3_000);
        assert_eq!(s1.total_download_bps, 8_000);
        assert_eq!(
            s1.rule_rates,
            vec![RuleLiveRate {
                rule_id: 7,
                upload_bps: 3_000,
                download_bps: 8_000,
            }]
        );

        // Node 1 stops receiving traffic while Node 2 keeps forwarding
        telemetry.record_node_report_at(1_010, 1, &[], &[]).await;
        let s2 = telemetry.snapshot_at(1_012).await;
        assert_eq!(s2.total_upload_bps, 2_000);
        assert_eq!(s2.total_download_bps, 5_000);

        // Node 2 expires after >15s (1002 + 16 = 1018)
        let s3 = telemetry.snapshot_at(1_018).await;
        assert_eq!(s3.total_upload_bps, 0);
        assert_eq!(s3.total_download_bps, 0);
        assert!(s3.rule_rates.is_empty());

        // Bucket at 1_000 aggregated both entry nodes: up=(5000+10000)/5=3000, down=(15000+25000)/5=8000
        let last_bucket = s1.history.last().unwrap();
        assert_eq!(last_bucket.ts, 1_000);
        assert_eq!(last_bucket.upload_bps, 3_000);
        assert_eq!(last_bucket.download_bps, 8_000);
    }

    #[tokio::test]
    async fn records_per_node_rule_rates_for_active_hops_without_double_counting_totals() {
        let telemetry = TrafficTelemetry::new();

        // Entry node 1 and active exit node 2 forward rule 10; standby exit node 3 is idle.
        telemetry
            .record_node_report_at(2_000, 1, &[delta(10, 5_000, 20_000)], &[delta(10, 5_000, 20_000)])
            .await;
        telemetry
            .record_node_report_at(2_001, 2, &[delta(10, 5_000, 20_000)], &[])
            .await;
        telemetry
            .record_node_report_at(2_001, 3, &[], &[])
            .await;

        let snap = telemetry.snapshot_at(2_005).await;
        // Total rate equals entry node 1 only (no double counting across exit node 2)
        assert_eq!(snap.total_upload_bps, 1_000);
        assert_eq!(snap.total_download_bps, 4_000);
        assert_eq!(
            snap.node_rule_rates,
            vec![
                NodeRuleLiveRate {
                    node_id: 1,
                    rule_id: 10,
                    upload_bps: 1_000,
                    download_bps: 4_000,
                },
                NodeRuleLiveRate {
                    node_id: 2,
                    rule_id: 10,
                    upload_bps: 1_000,
                    download_bps: 4_000,
                },
            ]
        );

        // Stale entries expire after >15s (2001 + 16 = 2017)
        let expired = telemetry.snapshot_at(2_017).await;
        assert!(expired.node_rule_rates.is_empty());
    }

    #[tokio::test]
    async fn landing_nic_traffic_populates_direct_rates_history_and_filters_idle_noise() {
        let telemetry = TrafficTelemetry::new();
        let no_rules = HashSet::new();

        // 1. Sub-threshold idle chatter (< 2048 B/s combined over 5s = < 10_240 bytes) is filtered to 0.
        telemetry
            .record_node_report_with_nic_at(
                1_000,
                99,
                &[],
                &[],
                Some(NicTrafficContext {
                    rx_bytes: 3_000,
                    tx_bytes: 3_000,
                    targeting_rule_ids: &no_rules,
                }),
            )
            .await;
        let idle_snap = telemetry.snapshot_at(1_005).await;
        assert!(idle_snap.node_rates.is_empty());
        assert_eq!(idle_snap.total_upload_bps, 0);
        assert_eq!(idle_snap.total_download_bps, 0);

        // 2. Direct proxy traffic on landing node: 5s later, RX=25_000 (5_000 B/s), TX=75_000 (15_000 B/s).
        telemetry
            .record_node_report_with_nic_at(
                1_005,
                99,
                &[],
                &[],
                Some(NicTrafficContext {
                    rx_bytes: 25_000,
                    tx_bytes: 75_000,
                    targeting_rule_ids: &no_rules,
                }),
            )
            .await;
        let active_snap = telemetry.snapshot_at(1_010).await;
        assert_eq!(
            active_snap.node_rates,
            vec![NodeLiveRate {
                node_id: 99,
                upload_bps: 15_000,
                download_bps: 5_000,
            }]
        );
        assert_eq!(active_snap.total_upload_bps, 15_000);
        assert_eq!(active_snap.total_download_bps, 5_000);
        let last_bucket = active_snap.history.last().unwrap();
        assert_eq!(last_bucket.ts, 1_005);
        assert_eq!(last_bucket.upload_bps, 15_000);
        assert_eq!(last_bucket.download_bps, 5_000);

        // 3. Returning to idle chatter clears node_rates and totals immediately.
        telemetry
            .record_node_report_with_nic_at(
                1_010,
                99,
                &[],
                &[],
                Some(NicTrafficContext {
                    rx_bytes: 1_000,
                    tx_bytes: 1_000,
                    targeting_rule_ids: &no_rules,
                }),
            )
            .await;
        let cleared = telemetry.snapshot_at(1_012).await;
        assert!(cleared.node_rates.is_empty());
        assert_eq!(cleared.total_upload_bps, 0);
        assert_eq!(cleared.total_download_bps, 0);

        // 4. Stale landing entry expires after >15s.
        telemetry
            .record_node_report_with_nic_at(
                2_000,
                99,
                &[],
                &[],
                Some(NicTrafficContext {
                    rx_bytes: 50_000,
                    tx_bytes: 50_000,
                    targeting_rule_ids: &no_rules,
                }),
            )
            .await;
        assert_eq!(telemetry.snapshot_at(2_015).await.node_rates.len(), 1);
        let expired = telemetry.snapshot_at(2_016).await;
        assert!(expired.node_rates.is_empty());
        assert_eq!(expired.total_upload_bps, 0);
        assert_eq!(expired.total_download_bps, 0);
    }

    #[tokio::test]
    async fn landing_nic_dedups_relayed_traffic_and_counts_only_direct_excess() {
        let telemetry = TrafficTelemetry::new();
        let targeting: HashSet<i64> = [10].into_iter().collect();

        // Scenario A: Landing reports BEFORE Entry on first tick -> snapshot still avoids double-counting totals.
        telemetry
            .record_node_report_with_nic_at(
                1_000,
                20,
                &[],
                &[],
                Some(NicTrafficContext {
                    rx_bytes: 100_000,
                    tx_bytes: 100_000,
                    targeting_rule_ids: &targeting,
                }),
            )
            .await;
        telemetry
            .record_node_report_at(
                1_001,
                1,
                &[delta(10, 20_000, 80_000)],
                &[delta(10, 20_000, 80_000)],
            )
            .await;
        let out_of_order = telemetry.snapshot_at(1_004).await;
        assert_eq!(out_of_order.total_upload_bps, 4_000);
        assert_eq!(out_of_order.total_download_bps, 16_000);
        assert_eq!(
            out_of_order.node_rates,
            vec![
                NodeLiveRate {
                    node_id: 1,
                    upload_bps: 4_000,
                    download_bps: 16_000,
                },
                NodeLiveRate {
                    node_id: 20,
                    upload_bps: 20_000,
                    download_bps: 20_000,
                },
            ]
        );

        // Scenario B: Next tick (t=1_005 Landing, t=1_006 Entry) -> rule_entry_rates is fresh, so neither totals nor history double-count.
        telemetry
            .record_node_report_with_nic_at(
                1_005,
                20,
                &[],
                &[],
                Some(NicTrafficContext {
                    rx_bytes: 105_000,
                    tx_bytes: 105_000,
                    targeting_rule_ids: &targeting,
                }),
            )
            .await;
        telemetry
            .record_node_report_at(
                1_006,
                1,
                &[delta(10, 20_000, 80_000)],
                &[delta(10, 20_000, 80_000)],
            )
            .await;
        let steady = telemetry.snapshot_at(1_010).await;
        assert_eq!(steady.total_upload_bps, 4_000);
        assert_eq!(steady.total_download_bps, 16_000);
        let steady_bucket = steady.history.last().unwrap();
        assert_eq!(steady_bucket.ts, 1_005);
        assert_eq!(steady_bucket.upload_bps, 4_000);
        assert_eq!(steady_bucket.download_bps, 16_000);

        // Scenario C: Mixed traffic (relayed 20_000 B/s -> covered_bps 23_333 B/s, plus direct traffic pushing NIC to 40_000 B/s).
        // Entry at t=2_000 reports 20_000 up + 80_000 down (4_000 + 16_000 = 20_000 B/s).
        // Landing at t=2_001 reports 200_000 RX & 200_000 TX over 5s = 40_000 B/s each.
        // Excess = 40_000 - 23_333 = 16_667 B/s -> added on top of Entry's 4_000 / 16_000.
        let telemetry_mixed = TrafficTelemetry::new();
        telemetry_mixed
            .record_node_report_at(
                2_000,
                1,
                &[delta(10, 20_000, 80_000)],
                &[delta(10, 20_000, 80_000)],
            )
            .await;
        telemetry_mixed
            .record_node_report_with_nic_at(
                2_001,
                20,
                &[],
                &[],
                Some(NicTrafficContext {
                    rx_bytes: 200_000,
                    tx_bytes: 200_000,
                    targeting_rule_ids: &targeting,
                }),
            )
            .await;
        let mixed = telemetry_mixed.snapshot_at(2_005).await;
        // covered_bps = 20_000 + 20_000 / 6 = 23_333; excess = 40_000 - 23_333 = 16_667.
        assert_eq!(mixed.total_upload_bps, 4_000 + 16_667);
        assert_eq!(mixed.total_download_bps, 16_000 + 16_667);
        let mixed_bucket = mixed.history.last().unwrap();
        assert_eq!(mixed_bucket.ts, 2_000);
        // Entry (20_000, 80_000) + Landing excess (200_000 - 23_333*5 = 83_335) -> /5
        assert_eq!(mixed_bucket.upload_bps, (20_000 + 83_335) / 5);
        assert_eq!(mixed_bucket.download_bps, (80_000 + 83_335) / 5);
    }

    #[tokio::test]
    async fn mesh_snapshot_stitches_isps_peer_chains_and_egress_categories() {
        use conduit_deck_shared::models::{
            EgressBucketFlow, InboundPrefixFlow, IpStack, Node, NodeRole, PeerLinkFlow,
        };
        use conduit_deck_shared::protocol::{NodeRuntimeView, NodeTrafficQuotaUsage};

        let mk_view = |id: i64, name: &str, role: NodeRole, pub_ip: &str, priv_ip: &str| NodeView {
            node: Node {
                id,
                name: name.into(),
                role,
                ip_stack: IpStack::Ipv4,
                token: format!("tok-{id}"),
                public_ip: pub_ip.into(),
                private_ip: priv_ip.into(),
                region: "HK".into(),
                country: "HK".into(),
                line_tag: String::new(),
                port_range: "10000-60000".into(),
                remark: String::new(),
                is_po_intranet: false,
                proxy_protocol: String::new(),
                proxy_host: String::new(),
                proxy_port: None,
                proxy_username: String::new(),
                proxy_password: String::new(),
                disable_terminal: false,
                traffic_quota_cycle: Default::default(),
                traffic_limit_bytes: None,
                traffic_count_mode: Default::default(),
                traffic_reset_day: 1,
                traffic_reset_month: 1,
                blocked_protocols: vec![],
                landing_desired_protocols: vec![],
                tcp_tuning: None,
                edge_enabled: false,
                edge_region: None,
                edge_http_port: 80,
                edge_https_port: 443,
                created_at: String::new(),
            },
            runtime: NodeRuntimeView {
                online: true,
                ws_connected: true,
                last_seen: Some("2026-12-24T00:00:00Z".into()),
                node_version: Some("1.8.0".into()),
                cpu_usage: Some(5.0),
                mem_usage: Some(20.0),
                active_connections: 10,
                uptime_secs: Some(3600),
                interfaces: vec![],
                listener_errors: vec![],
                security_health: None,
                terminal_disabled: false,
                applied_revision: Some(1),
                landing_protocols: vec![],
                landing_deploy_job: None,
                tcp_state: None,
                edge_status: None,
            },
            rule_count: 1,
            traffic_quota: NodeTrafficQuotaUsage::default(),
            paired_ix_node_ids: vec![],
        };

        let nodes = vec![
            mk_view(1, "SZ-Entry", NodeRole::Entry, "198.51.100.1", "10.10.0.1"),
            mk_view(2, "HK-Landing", NodeRole::Landing, "203.0.113.2", "10.10.0.2"),
        ];

        let telemetry = TrafficTelemetry::new();
        telemetry
            .record_node_flow_snapshot_at(
                1000,
                1,
                NodeFlowSnapshot {
                    kernel_diag_ready: true,
                    tcp_established: 20,
                    udp_active: 2,
                    retrans_pct: 0.4,
                    host_ips: vec!["198.51.100.1".into()],
                    inbound_buckets: vec![InboundPrefixFlow {
                        prefix: "58.32.10.0/24".into(),
                        connections: 12,
                        rx_bps: 100_000,
                        tx_bps: 900_000,
                        avg_rtt_ms: Some(28.5),
                    }],
                    peer_links: vec![PeerLinkFlow {
                        peer_ip: "10.10.0.2".into(),
                        connections: 8,
                        tcp_conns: 8,
                        udp_conns: 0,
                        rx_bps: 850_000,
                        tx_bps: 120_000,
                        avg_rtt_ms: Some(14.2),
                        retrans_pct: 3.2, // congested >= 2.0%
                    }],
                    egress_buckets: vec![],
                },
            )
            .await;

        telemetry
            .record_node_flow_snapshot_at(
                1001,
                2,
                NodeFlowSnapshot {
                    kernel_diag_ready: true,
                    tcp_established: 15,
                    udp_active: 1,
                    retrans_pct: 0.1,
                    host_ips: vec!["203.0.113.2".into()],
                    inbound_buckets: vec![],
                    peer_links: vec![],
                    egress_buckets: vec![EgressBucketFlow {
                        prefix: "142.250.72.0/24".into(),
                        dest_port: 443,
                        proto: "tcp".into(),
                        connections: 6,
                        rx_bps: 800_000,
                        tx_bps: 90_000,
                        avg_rtt_ms: Some(2.4),
                        retrans_pct: 0.0,
                    }],
                },
            )
            .await;

        let mesh = telemetry.build_mesh_snapshot_at(1005, &nodes).await;
        assert_eq!(mesh.measured_nodes, 2);
        assert_eq!(mesh.inbound_isps.len(), 1);
        assert_eq!(mesh.inbound_isps[0].key, "ct");
        assert_eq!(mesh.mesh_links.len(), 1);
        assert!(mesh.mesh_links[0].congested);
        assert_eq!(mesh.congested_links.len(), 1);
        assert_eq!(mesh.egress_categories.len(), 1);
        assert_eq!(mesh.egress_categories[0].key, "google");
        assert_eq!(mesh.egress_categories[0].top_ports[0].port, 443);
        assert_eq!(mesh.measured_chains.len(), 1);
        assert_eq!(mesh.measured_chains[0].node_ids, vec![1, 2]);
        assert_eq!(
            mesh.measured_chains[0].egress_label.as_deref(),
            Some("Google 生态")
        );
    }
}
