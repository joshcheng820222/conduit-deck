use std::collections::hash_map::{Entry, RandomState};
use std::collections::HashMap;
use std::hash::BuildHasher;
use std::net::{IpAddr, Ipv4Addr};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

const SOURCE_BUCKETS: usize = 16;

/// Canonical source grouping key: exact IPv4 (including IPv4-mapped IPv6) or IPv6 /64 prefix.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum SourceKey {
    V4(Ipv4Addr),
    V6Prefix64(u64),
}

impl SourceKey {
    #[inline]
    pub fn of(ip: IpAddr) -> Self {
        match ip {
            IpAddr::V4(v4) => Self::V4(v4),
            IpAddr::V6(v6) => match v6.to_ipv4_mapped() {
                Some(v4) => Self::V4(v4),
                None => Self::V6Prefix64((u128::from(v6) >> 64) as u64),
            },
        }
    }
}

#[repr(align(64))]
struct SourceBucket(Mutex<HashMap<SourceKey, usize, RandomState>>);

impl Default for SourceBucket {
    fn default() -> Self {
        Self(Mutex::new(HashMap::with_hasher(RandomState::new())))
    }
}

struct Inner {
    max_per_source: usize,
    max_total: usize,
    total_active: AtomicUsize,
    bucket_hash: RandomState,
    buckets: [SourceBucket; SOURCE_BUCKETS],
}

impl Inner {
    #[inline]
    fn bucket_index(&self, key: SourceKey) -> usize {
        (self.bucket_hash.hash_one(key) as usize) % SOURCE_BUCKETS
    }

    #[inline]
    fn lock_bucket(
        &self,
        index: usize,
    ) -> std::sync::MutexGuard<'_, HashMap<SourceKey, usize, RandomState>> {
        self.buckets[index]
            .0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

/// Sharded, cache-line-aligned `O(1)` per-source and total concurrency admission limiter.
///
/// Replaces `O(N)` full session-table scans and bounds live map entries strictly by
/// active RAII [`SourceAdmissionGuard`] instances.
#[derive(Clone)]
pub struct SourceAdmissionLimiter {
    inner: Arc<Inner>,
}

impl SourceAdmissionLimiter {
    pub fn new(max_per_source: usize, max_total: usize) -> Self {
        assert!(max_per_source > 0 && max_total > 0);
        Self {
            inner: Arc::new(Inner {
                max_per_source,
                max_total,
                total_active: AtomicUsize::new(0),
                bucket_hash: RandomState::new(),
                buckets: std::array::from_fn(|_| SourceBucket::default()),
            }),
        }
    }

    pub fn try_acquire(&self, ip: IpAddr) -> Option<SourceAdmissionGuard> {
        let mut cur = self.inner.total_active.load(Ordering::Acquire);
        loop {
            if cur >= self.inner.max_total {
                return None;
            }
            match self.inner.total_active.compare_exchange_weak(
                cur,
                cur + 1,
                Ordering::AcqRel,
                Ordering::Acquire,
            ) {
                Ok(_) => break,
                Err(actual) => cur = actual,
            }
        }

        let key = SourceKey::of(ip);
        let bucket_idx = self.inner.bucket_index(key);
        {
            let mut counts = self.inner.lock_bucket(bucket_idx);
            let count = counts.entry(key).or_insert(0);
            if *count >= self.inner.max_per_source {
                if *count == 0 {
                    counts.remove(&key);
                }
                drop(counts);
                self.inner.total_active.fetch_sub(1, Ordering::AcqRel);
                return None;
            }
            *count += 1;
        }

        Some(SourceAdmissionGuard {
            key,
            bucket_idx,
            inner: Arc::clone(&self.inner),
        })
    }

    #[cfg(test)]
    pub fn total_active(&self) -> usize {
        self.inner.total_active.load(Ordering::Acquire)
    }

    #[cfg(test)]
    pub fn source_count(&self, ip: IpAddr) -> usize {
        let key = SourceKey::of(ip);
        let bucket_idx = self.inner.bucket_index(key);
        self.inner
            .lock_bucket(bucket_idx)
            .get(&key)
            .copied()
            .unwrap_or(0)
    }
}

pub struct SourceAdmissionGuard {
    key: SourceKey,
    bucket_idx: usize,
    inner: Arc<Inner>,
}

impl Drop for SourceAdmissionGuard {
    fn drop(&mut self) {
        {
            let mut counts = self.inner.lock_bucket(self.bucket_idx);
            if let Entry::Occupied(mut entry) = counts.entry(self.key) {
                if *entry.get() <= 1 {
                    entry.remove();
                } else {
                    *entry.get_mut() -= 1;
                }
            }
        }
        self.inner.total_active.fetch_sub(1, Ordering::AcqRel);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::Ipv6Addr;

    #[test]
    fn enforces_per_source_and_global_limits_and_cleans_up_on_drop() {
        let limiter = SourceAdmissionLimiter::new(2, 3);
        let ip_a: IpAddr = "198.51.100.10".parse().unwrap();
        let ip_a_mapped: IpAddr = "::ffff:198.51.100.10".parse().unwrap();
        let ip_b1: IpAddr = Ipv6Addr::new(0x2001, 0xdb8, 0xabcd, 0x0001, 0, 0, 0, 1).into();
        let ip_b2: IpAddr = Ipv6Addr::new(0x2001, 0xdb8, 0xabcd, 0x0001, 0, 0, 0, 99).into();
        let ip_c: IpAddr = "203.0.113.5".parse().unwrap();

        let g1 = limiter.try_acquire(ip_a).expect("first from A");
        let g2 = limiter
            .try_acquire(ip_a_mapped)
            .expect("second from IPv4-mapped A shares bucket");
        assert!(
            limiter.try_acquire(ip_a).is_none(),
            "third from same IPv4 must be rejected"
        );
        assert_eq!(limiter.source_count(ip_a), 2);

        let g3 = limiter.try_acquire(ip_b1).expect("first from IPv6 /64 B");
        assert_eq!(limiter.total_active(), 3);
        assert!(
            limiter.try_acquire(ip_c).is_none(),
            "global limit 3 must reject C"
        );

        drop(g1);
        assert_eq!(limiter.total_active(), 2);
        let g4 = limiter
            .try_acquire(ip_b2)
            .expect("second from same IPv6 /64 B succeeds now");
        assert!(
            limiter.try_acquire(ip_b1).is_none(),
            "third in same IPv6 /64 B must be rejected"
        );

        drop(g2);
        drop(g3);
        drop(g4);
        assert_eq!(limiter.total_active(), 0);
        assert_eq!(limiter.source_count(ip_a), 0);
        assert_eq!(limiter.source_count(ip_b1), 0);
    }
}
