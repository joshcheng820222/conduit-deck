use std::collections::{HashMap, HashSet, VecDeque};
use std::net::Ipv4Addr;
use std::sync::Arc;
use std::time::{Duration, Instant};

use futures_util::future::join_all;
use conduit_deck_shared::protocol::RuleLatencyReport;
use tokio::sync::Mutex;

use crate::forwarder::manager::{ForwarderManager, ProbeSpec};
use crate::forwarder::outbound::tcp_connect_with_budget;

const PROBE_INTERVAL_SECS: u64 = 10;
const MAX_SAMPLES: usize = 60;
const PROBE_TIMEOUT: Duration = Duration::from_secs(3);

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
        let active_ids: HashSet<i64> = active_specs.iter().map(|s| s.rule_id).collect();
        let mut map = self.inner.lock().await;
        map.retain(|id, _| active_ids.contains(id));

        for (rule_id, target, sample) in results {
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

pub async fn run_probe_loop(manager: Arc<Mutex<ForwarderManager>>, prober: Arc<LatencyProber>) {
    let mut ticker = tokio::time::interval(Duration::from_secs(PROBE_INTERVAL_SECS));
    loop {
        ticker.tick().await;
        let specs = { manager.lock().await.probe_specs() };
        if specs.is_empty() {
            prober.record_batch(&specs, Vec::new()).await;
            continue;
        }

        let unique_targets: Vec<(Option<Ipv4Addr>, String)> = specs
            .iter()
            .map(|s| (s.source_ipv4, s.target.clone()))
            .collect::<HashSet<_>>()
            .into_iter()
            .collect();

        let target_probes = unique_targets.into_iter().map(|(src, target)| async move {
            let rtt = probe_tcp_target_detailed(&target, src, PROBE_TIMEOUT)
                .await
                .ok();
            ((src, target), rtt)
        });
        let probe_map: HashMap<(Option<Ipv4Addr>, String), Option<f32>> =
            join_all(target_probes).await.into_iter().collect();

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

fn round_tenth(v: f32) -> f32 {
    (v * 10.0).round() / 10.0
}

#[cfg(test)]
mod tests {
    use super::*;
    use conduit_deck_shared::models::Protocol;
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
        assert!(rtt >= 0.0 && rtt < 500.0);

        let prober = LatencyProber::new();
        for i in 0..65 {
            let sample = if i < 5 { Some(100.0) } else if i == 64 { None } else { Some(20.0) };
            prober
                .record_batch(&[spec.clone()], vec![(7, spec.target.clone(), sample)])
                .await;
        }
        let snap = prober.snapshot().await;
        assert_eq!(snap.len(), 1);
        assert_eq!(snap[0].rule_id, 7);
        assert_eq!(snap[0].samples, 60);
        // Old 5 values of 100.0 were evicted; window holds 59x 20.0 + 1x None
        assert_eq!(snap[0].avg_ms, Some(20.0));
        assert_eq!(snap[0].last_ms, None);
        assert_eq!(snap[0].loss_pct, 1.7);
    }
}
