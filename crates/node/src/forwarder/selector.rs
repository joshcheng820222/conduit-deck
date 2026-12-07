use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicUsize, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use conduit_deck_shared::models::LoadBalanceStrategy;

const TARGET_FAILURE_THRESHOLD: u32 = 3;
const TARGET_CIRCUIT_BREAK_SECS: u64 = 30;
const SMART_PROBE_STALE_MS: u64 = 45_000;
const SMART_HYSTERESIS_MIN_DELTA_TENTHS: u32 = 50; // 5.0 ms
const SMART_HYSTERESIS_RATIO_PCT: u64 = 85; // >= 15% faster

#[derive(Debug, Default)]
struct TargetHealth {
    failure_count: AtomicU32,
    circuit_until_ms: AtomicU64,
    rtt_tenths_ms: AtomicU32,
    probe_failed: AtomicBool,
    last_probe_ms: AtomicU64,
}

#[derive(Debug)]
pub struct TargetSelector {
    strategy: LoadBalanceStrategy,
    len: usize,
    cursor: AtomicUsize,
    active_idx: AtomicUsize,
    health: Vec<TargetHealth>,
}

impl TargetSelector {
    pub fn new(strategy: LoadBalanceStrategy, len: usize) -> Self {
        let mut health = Vec::with_capacity(len);
        for _ in 0..len {
            health.push(TargetHealth::default());
        }
        Self {
            strategy,
            len,
            cursor: AtomicUsize::new(0),
            active_idx: AtomicUsize::new(usize::MAX),
            health,
        }
    }

    pub fn report(&self, idx: usize, success: bool) {
        let Some(h) = self.health.get(idx) else {
            return;
        };
        if success {
            h.failure_count.store(0, Ordering::Relaxed);
            h.circuit_until_ms.store(0, Ordering::Relaxed);
        } else {
            let count = h.failure_count.fetch_add(1, Ordering::Relaxed) + 1;
            if count >= TARGET_FAILURE_THRESHOLD {
                let until = now_millis().saturating_add(TARGET_CIRCUIT_BREAK_SECS * 1000);
                h.circuit_until_ms.store(until, Ordering::Relaxed);
            }
        }
    }

    pub fn record_probe_rtt(&self, idx: usize, rtt_ms: Option<f32>) {
        let Some(h) = self.health.get(idx) else {
            return;
        };
        let now = now_millis();
        match rtt_ms {
            Some(ms) if ms.is_finite() && ms >= 0.0 => {
                let sample = (ms * 10.0).round().max(1.0).min(u32::MAX as f32) as u32;
                let prev_rtt = h.rtt_tenths_ms.load(Ordering::Relaxed);
                let prev_failed = h.probe_failed.load(Ordering::Relaxed);
                let prev_ms = h.last_probe_ms.load(Ordering::Relaxed);
                let prev_fresh = prev_rtt > 0
                    && !prev_failed
                    && prev_ms > 0
                    && now.saturating_sub(prev_ms) <= SMART_PROBE_STALE_MS;
                let next_rtt = if prev_fresh {
                    (((prev_rtt as u64) * 3 + (sample as u64) * 7 + 5) / 10).max(1) as u32
                } else {
                    sample
                };
                h.rtt_tenths_ms.store(next_rtt, Ordering::Relaxed);
                h.probe_failed.store(false, Ordering::Relaxed);
                h.last_probe_ms.store(now, Ordering::Relaxed);
            }
            _ => {
                h.probe_failed.store(true, Ordering::Relaxed);
                h.last_probe_ms.store(now, Ordering::Relaxed);
            }
        }
    }

    pub fn preferred_index(&self) -> usize {
        self.order().into_iter().next().unwrap_or(0)
    }

    fn is_circuit_open(&self, idx: usize) -> bool {
        let Some(h) = self.health.get(idx) else {
            return false;
        };
        let until = h.circuit_until_ms.load(Ordering::Relaxed);
        until != 0 && now_millis() < until
    }

    #[cfg(test)]
    fn set_last_probe_ms_for_test(&self, idx: usize, ts_ms: u64) {
        if let Some(h) = self.health.get(idx) {
            h.last_probe_ms.store(ts_ms, Ordering::Relaxed);
        }
    }

    fn order_smart(&self) -> Vec<usize> {
        let now_ms = now_millis();
        let mut tier1: Vec<(u32, usize)> = Vec::new();
        let mut tier2: Vec<usize> = Vec::new();
        let mut tier3: Vec<usize> = Vec::new();
        let mut tier4: Vec<usize> = Vec::new();

        for i in 0..self.len {
            let h = &self.health[i];
            let until = h.circuit_until_ms.load(Ordering::Relaxed);
            if until != 0 && now_ms < until {
                tier4.push(i);
                continue;
            }
            let failed = h.probe_failed.load(Ordering::Relaxed);
            if failed {
                tier3.push(i);
                continue;
            }
            let rtt = h.rtt_tenths_ms.load(Ordering::Relaxed);
            let last = h.last_probe_ms.load(Ordering::Relaxed);
            if rtt > 0 && last > 0 && now_ms.saturating_sub(last) <= SMART_PROBE_STALE_MS {
                tier1.push((rtt, i));
            } else {
                tier2.push(i);
            }
        }

        if !tier1.is_empty() {
            tier1.sort_unstable();
            let (best_rtt, best_idx) = tier1[0];
            let cur = self.active_idx.load(Ordering::Relaxed);
            let chosen = if let Some(&(cur_rtt, _)) = tier1.iter().find(|&&(_, idx)| idx == cur) {
                let exceeds_delta =
                    best_rtt.saturating_add(SMART_HYSTERESIS_MIN_DELTA_TENTHS) <= cur_rtt;
                let exceeds_ratio =
                    (best_rtt as u64) * 100 <= (cur_rtt as u64) * SMART_HYSTERESIS_RATIO_PCT;
                if best_idx != cur && exceeds_delta && exceeds_ratio {
                    best_idx
                } else {
                    cur
                }
            } else {
                best_idx
            };

            self.active_idx.store(chosen, Ordering::Relaxed);
            let mut out = Vec::with_capacity(self.len);
            out.push(chosen);
            for &(_, idx) in &tier1 {
                if idx != chosen {
                    out.push(idx);
                }
            }
            out.extend(tier2);
            out.extend(tier3);
            return out;
        }

        let mut out = Vec::with_capacity(tier2.len() + tier3.len());
        out.extend(tier2);
        out.extend(tier3);
        if !out.is_empty() {
            self.active_idx.store(out[0], Ordering::Relaxed);
            out
        } else {
            tier4
        }
    }

    pub fn order(&self) -> Vec<usize> {
        if self.len == 0 {
            return Vec::new();
        }
        if self.strategy == LoadBalanceStrategy::Smart {
            return self.order_smart();
        }
        let candidates: Vec<usize> = match self.strategy {
            LoadBalanceStrategy::First => vec![0],
            LoadBalanceStrategy::Failover => (0..self.len).collect(),
            LoadBalanceStrategy::RoundRobin => {
                let start = self.cursor.fetch_add(1, Ordering::Relaxed) % self.len;
                (0..self.len).map(|i| (start + i) % self.len).collect()
            }
            LoadBalanceStrategy::Smart => unreachable!(),
        };
        let alive: Vec<usize> = candidates
            .iter()
            .copied()
            .filter(|&i| !self.is_circuit_open(i))
            .collect();
        if alive.is_empty() {
            candidates
        } else {
            alive
        }
    }
}

fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_robin_advances_and_wraps() {
        let s = TargetSelector::new(LoadBalanceStrategy::RoundRobin, 3);
        assert_eq!(s.order(), vec![0, 1, 2]);
        assert_eq!(s.order(), vec![1, 2, 0]);
        assert_eq!(s.order(), vec![2, 0, 1]);
        assert_eq!(s.order(), vec![0, 1, 2]);
    }

    #[test]
    fn circuit_breaker_skips_after_three_failures_and_fail_opens() {
        let s = TargetSelector::new(LoadBalanceStrategy::Failover, 2);
        for _ in 0..3 {
            s.report(0, false);
        }
        assert_eq!(s.order(), vec![1]);

        for _ in 0..3 {
            s.report(1, false);
        }
        assert_eq!(s.order(), vec![0, 1]);
    }

    #[test]
    fn smart_picks_lowest_rtt_when_healthy_probes_exist() {
        let s = TargetSelector::new(LoadBalanceStrategy::Smart, 3);
        s.record_probe_rtt(0, Some(60.0));
        s.record_probe_rtt(1, Some(15.0));
        s.record_probe_rtt(2, Some(30.0));
        assert_eq!(s.order(), vec![1, 2, 0]);
        assert_eq!(s.preferred_index(), 1);
    }

    #[test]
    fn smart_enforces_hysteresis_requiring_both_delta_and_ratio() {
        // Case 1: Active target at 20.0ms vs challenger at 16.0ms -> 20% faster (ratio passes),
        // but only 4.0ms delta (< 5.0ms min delta) => must NOT switch.
        let s1 = TargetSelector::new(LoadBalanceStrategy::Smart, 2);
        s1.record_probe_rtt(0, Some(20.0));
        assert_eq!(s1.order(), vec![0, 1]);
        s1.record_probe_rtt(1, Some(16.0));
        assert_eq!(s1.order(), vec![0, 1]);

        // Case 2: Active target at 100.0ms vs challenger at 90.0ms -> 10.0ms delta (>= 5.0ms passes),
        // but only 10% faster (90 > 85) => must NOT switch.
        let s2 = TargetSelector::new(LoadBalanceStrategy::Smart, 2);
        s2.record_probe_rtt(0, Some(100.0));
        assert_eq!(s2.order(), vec![0, 1]);
        s2.record_probe_rtt(1, Some(90.0));
        assert_eq!(s2.order(), vec![0, 1]);

        // Case 3: Active target at 40.0ms vs challenger at 34.0ms -> 6.0ms delta (>= 5.0ms)
        // AND 34.0 <= 40.0 * 0.85 (= 34.0) => MUST switch immediately!
        let s3 = TargetSelector::new(LoadBalanceStrategy::Smart, 2);
        s3.record_probe_rtt(0, Some(40.0));
        assert_eq!(s3.order(), vec![0, 1]);
        s3.record_probe_rtt(1, Some(34.0));
        assert_eq!(s3.order(), vec![1, 0]);
    }

    #[test]
    fn smart_switches_immediately_on_probe_failure_circuit_open_and_stale() {
        let s = TargetSelector::new(LoadBalanceStrategy::Smart, 3);
        s.record_probe_rtt(0, Some(10.0));
        s.record_probe_rtt(1, Some(40.0));
        // Target 2 remains unprobed (Tier 2).
        assert_eq!(s.order(), vec![0, 1, 2]);

        // 1) Active target 0 fails probe -> demoted to Tier 3; target 1 (Tier 1) wins immediately.
        s.record_probe_rtt(0, None);
        assert_eq!(s.order(), vec![1, 2, 0]);

        // 2) Active target 1 becomes stale -> demoted to Tier 2; target 1 still leads Tier 2 before unprobed 2,
        // then failed target 0 is in Tier 3.
        let old_ts = now_millis().saturating_sub(SMART_PROBE_STALE_MS + 5_000);
        s.set_last_probe_ms_for_test(1, old_ts);
        assert_eq!(s.order(), vec![1, 2, 0]);

        // Recover target 0 with fresh probe -> back to Tier 1 and preferred immediately.
        s.record_probe_rtt(0, Some(12.0));
        assert_eq!(s.order(), vec![0, 1, 2]);

        // 3) Circuit-break target 0 -> demoted to Tier 4 (omitted while Tiers 1-3 non-empty).
        for _ in 0..3 {
            s.report(0, false);
        }
        assert_eq!(s.order(), vec![1, 2]);

        // 4) Circuit-break remaining targets -> Tier 4 fail-open preserves config order.
        for _ in 0..3 {
            s.report(1, false);
            s.report(2, false);
        }
        assert_eq!(s.order(), vec![0, 1, 2]);
    }

    #[test]
    fn smart_unprobed_behaves_like_failover_with_circuit_breaker() {
        let s = TargetSelector::new(LoadBalanceStrategy::Smart, 3);
        assert_eq!(s.order(), vec![0, 1, 2]);
        for _ in 0..3 {
            s.report(0, false);
        }
        assert_eq!(s.order(), vec![1, 2]);
    }

    #[test]
    fn smart_ewma_smoothing_and_sub_millisecond_clamp() {
        let s = TargetSelector::new(LoadBalanceStrategy::Smart, 2);
        // Sub-millisecond 0.02ms clamps to at least 1 tenth-ms (0.1ms).
        s.record_probe_rtt(0, Some(0.02));
        assert_eq!(s.health[0].rtt_tenths_ms.load(Ordering::Relaxed), 1);

        // Fresh EWMA: prev=100 (10.0ms), sample=200 (20.0ms) -> (100*3 + 200*7 + 5)/10 = 170
        s.record_probe_rtt(1, Some(10.0));
        assert_eq!(s.health[1].rtt_tenths_ms.load(Ordering::Relaxed), 100);
        s.record_probe_rtt(1, Some(20.0));
        assert_eq!(s.health[1].rtt_tenths_ms.load(Ordering::Relaxed), 170);
    }
}
