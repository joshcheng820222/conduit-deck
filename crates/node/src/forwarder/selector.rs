use std::sync::atomic::{AtomicU32, AtomicU64, AtomicUsize, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use conduit_deck_shared::models::LoadBalanceStrategy;

const TARGET_FAILURE_THRESHOLD: u32 = 3;
const TARGET_CIRCUIT_BREAK_SECS: u64 = 30;

#[derive(Debug, Default)]
struct TargetHealth {
    failure_count: AtomicU32,
    circuit_until_ms: AtomicU64,
}

#[derive(Debug)]
pub struct TargetSelector {
    strategy: LoadBalanceStrategy,
    len: usize,
    cursor: AtomicUsize,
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

    fn is_circuit_open(&self, idx: usize) -> bool {
        let Some(h) = self.health.get(idx) else {
            return false;
        };
        let until = h.circuit_until_ms.load(Ordering::Relaxed);
        until != 0 && now_millis() < until
    }

    pub fn order(&self) -> Vec<usize> {
        if self.len == 0 {
            return Vec::new();
        }
        let candidates: Vec<usize> = match self.strategy {
            LoadBalanceStrategy::First => vec![0],
            LoadBalanceStrategy::Failover => (0..self.len).collect(),
            LoadBalanceStrategy::RoundRobin => {
                let start = self.cursor.fetch_add(1, Ordering::Relaxed) % self.len;
                (0..self.len).map(|i| (start + i) % self.len).collect()
            }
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
}
