use chrono::{DateTime, Datelike, FixedOffset, NaiveDate, Utc};
use conduit_deck_shared::models::{Node, TrafficCountMode, TrafficQuotaCycle};
use conduit_deck_shared::protocol::NodeTrafficQuotaUsage;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActiveCycleWindow {
    pub cycle_key: String,
    pub cycle_start: Option<String>,
    pub cycle_end: Option<String>,
    pub days_until_reset: Option<i64>,
}

pub fn local_today(now_utc: DateTime<Utc>, timezone_offset_hours: i32) -> NaiveDate {
    let clamped = timezone_offset_hours.clamp(-12, 14);
    let offset = FixedOffset::east_opt(clamped * 3600)
        .unwrap_or_else(|| FixedOffset::east_opt(8 * 3600).expect("UTC+8 valid"));
    now_utc.with_timezone(&offset).date_naive()
}

fn is_leap_year(year: i32) -> bool {
    (year % 4 == 0 && year % 100 != 0) || (year % 400 == 0)
}

fn days_in_month(year: i32, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if is_leap_year(year) {
                29
            } else {
                28
            }
        }
        _ => 30,
    }
}

fn clamp_ymd(year: i32, month: u32, day: u8) -> NaiveDate {
    let m = month.clamp(1, 12);
    let d = (day as u32).clamp(1, days_in_month(year, m));
    NaiveDate::from_ymd_opt(year, m, d).expect("clamped valid date")
}

fn prev_month(year: i32, month: u32) -> (i32, u32) {
    if month <= 1 {
        (year - 1, 12)
    } else {
        (year, month - 1)
    }
}

fn next_month(year: i32, month: u32) -> (i32, u32) {
    if month >= 12 {
        (year + 1, 1)
    } else {
        (year, month + 1)
    }
}

pub fn compute_active_cycle(
    today: NaiveDate,
    cycle: TrafficQuotaCycle,
    reset_day: u8,
    reset_month: u8,
) -> ActiveCycleWindow {
    match cycle {
        TrafficQuotaCycle::Unlimited => ActiveCycleWindow {
            cycle_key: "ALL".to_string(),
            cycle_start: None,
            cycle_end: None,
            days_until_reset: None,
        },
        TrafficQuotaCycle::Monthly => {
            let d = reset_day.clamp(1, 31);
            let this_reset = clamp_ymd(today.year(), today.month(), d);
            let (start, end) = if today >= this_reset {
                let (ny, nm) = next_month(today.year(), today.month());
                (this_reset, clamp_ymd(ny, nm, d))
            } else {
                let (py, pm) = prev_month(today.year(), today.month());
                (clamp_ymd(py, pm, d), this_reset)
            };
            let start_s = start.format("%Y-%m-%d").to_string();
            let end_s = end.format("%Y-%m-%d").to_string();
            ActiveCycleWindow {
                cycle_key: format!("M:{start_s}"),
                cycle_start: Some(start_s),
                cycle_end: Some(end_s),
                days_until_reset: Some((end - today).num_days().max(0)),
            }
        }
        TrafficQuotaCycle::Yearly => {
            let m = (reset_month.clamp(1, 12)) as u32;
            let d = reset_day.clamp(1, 31);
            let this_reset = clamp_ymd(today.year(), m, d);
            let (start, end) = if today >= this_reset {
                (this_reset, clamp_ymd(today.year() + 1, m, d))
            } else {
                (clamp_ymd(today.year() - 1, m, d), this_reset)
            };
            let start_s = start.format("%Y-%m-%d").to_string();
            let end_s = end.format("%Y-%m-%d").to_string();
            ActiveCycleWindow {
                cycle_key: format!("Y:{start_s}"),
                cycle_start: Some(start_s),
                cycle_end: Some(end_s),
                days_until_reset: Some((end - today).num_days().max(0)),
            }
        }
    }
}

pub fn compute_counted_bytes(
    mode: TrafficCountMode,
    rx_bytes: i64,
    tx_bytes: i64,
    offset_bytes: i64,
) -> i64 {
    let raw = match mode {
        TrafficCountMode::Bidirectional => rx_bytes.saturating_add(tx_bytes),
        TrafficCountMode::Outbound => tx_bytes,
        TrafficCountMode::Inbound => rx_bytes,
    };
    raw.saturating_add(offset_bytes).max(0)
}

pub fn compute_quota_usage(
    node: &Node,
    today: NaiveDate,
    row: Option<(i64, i64, i64, String)>,
) -> NodeTrafficQuotaUsage {
    let (rx_bytes, tx_bytes, offset_bytes, source) =
        row.unwrap_or_else(|| (0, 0, 0, "none".to_string()));
    let window = compute_active_cycle(
        today,
        node.traffic_quota_cycle,
        node.traffic_reset_day,
        node.traffic_reset_month,
    );
    let used_bytes =
        compute_counted_bytes(node.traffic_count_mode, rx_bytes, tx_bytes, offset_bytes);
    let limit_bytes = if node.traffic_quota_cycle == TrafficQuotaCycle::Unlimited {
        None
    } else {
        node.traffic_limit_bytes.filter(|&v| v > 0)
    };
    let usage_pct = limit_bytes.map(|limit| (used_bytes as f64 / limit as f64) * 100.0);

    NodeTrafficQuotaUsage {
        cycle: node.traffic_quota_cycle,
        count_mode: node.traffic_count_mode,
        limit_bytes,
        used_bytes,
        rx_bytes,
        tx_bytes,
        offset_bytes,
        usage_pct,
        reset_day: node.traffic_reset_day.clamp(1, 31),
        reset_month: node.traffic_reset_month.clamp(1, 12),
        cycle_start: window.cycle_start,
        cycle_end: window.cycle_end,
        days_until_reset: window.days_until_reset,
        source,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use conduit_deck_shared::models::{IpStack, NodeRole};

    fn d(y: i32, m: u32, day: u32) -> NaiveDate {
        NaiveDate::from_ymd_opt(y, m, day).expect("valid test date")
    }

    fn sample_node(
        cycle: TrafficQuotaCycle,
        limit: Option<i64>,
        mode: TrafficCountMode,
        reset_day: u8,
        reset_month: u8,
    ) -> Node {
        Node {
            id: 1,
            name: "test".into(),
            role: NodeRole::Entry,
            ip_stack: IpStack::Ipv4,
            token: "tok".into(),
            public_ip: "1.1.1.1".into(),
            private_ip: String::new(),
            region: "HK".into(),
            country: "CN".into(),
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
            traffic_quota_cycle: cycle,
            traffic_limit_bytes: limit,
            traffic_count_mode: mode,
            traffic_reset_day: reset_day,
            traffic_reset_month: reset_month,
            blocked_protocols: Vec::new(),
            landing_desired_protocols: Vec::new(),
            tcp_tuning: None,
            edge_enabled: false,
            edge_region: None,
            edge_http_port: 80,
            edge_https_port: 443,
            created_at: String::new(),
        }
    }

    #[test]
    fn monthly_cycle_handles_mid_month_year_boundary_and_day_31_clamping() {
        // Before reset day 15 -> previous month 15th to this month 15th
        let w1 = compute_active_cycle(d(2025, 1, 10), TrafficQuotaCycle::Monthly, 15, 1);
        assert_eq!(w1.cycle_key, "M:2024-12-15");
        assert_eq!(w1.cycle_start.as_deref(), Some("2024-12-15"));
        assert_eq!(w1.cycle_end.as_deref(), Some("2025-01-15"));
        assert_eq!(w1.days_until_reset, Some(5));

        // On reset day 15 -> rolls immediately to new cycle
        let w2 = compute_active_cycle(d(2025, 1, 15), TrafficQuotaCycle::Monthly, 15, 1);
        assert_eq!(w2.cycle_key, "M:2025-01-15");
        assert_eq!(w2.cycle_start.as_deref(), Some("2025-01-15"));
        assert_eq!(w2.cycle_end.as_deref(), Some("2025-02-15"));
        assert_eq!(w2.days_until_reset, Some(31));

        // Day 31 clamping across Jan -> Feb (non-leap 2025 -> Feb 28) -> Mar 31 -> Apr 30
        let w_jan31 = compute_active_cycle(d(2025, 1, 31), TrafficQuotaCycle::Monthly, 31, 1);
        assert_eq!(w_jan31.cycle_key, "M:2025-01-31");
        assert_eq!(w_jan31.cycle_end.as_deref(), Some("2025-02-28"));

        // On Feb 28 with reset_day=31, cycle rolls to M:2025-02-28 -> 2025-03-31
        let w_feb28 = compute_active_cycle(d(2025, 2, 28), TrafficQuotaCycle::Monthly, 31, 1);
        assert_eq!(w_feb28.cycle_key, "M:2025-02-28");
        assert_eq!(w_feb28.cycle_end.as_deref(), Some("2025-03-31"));

        // Leap year Feb 2024 clamps day 31 to Feb 29
        let w_leap = compute_active_cycle(d(2024, 2, 20), TrafficQuotaCycle::Monthly, 31, 1);
        assert_eq!(w_leap.cycle_key, "M:2024-01-31");
        assert_eq!(w_leap.cycle_end.as_deref(), Some("2024-02-29"));
    }

    #[test]
    fn yearly_and_unlimited_cycles_behave_accurately() {
        let w_before = compute_active_cycle(d(2025, 3, 9), TrafficQuotaCycle::Yearly, 10, 3);
        assert_eq!(w_before.cycle_key, "Y:2024-03-10");
        assert_eq!(w_before.cycle_end.as_deref(), Some("2025-03-10"));
        assert_eq!(w_before.days_until_reset, Some(1));

        let w_on = compute_active_cycle(d(2025, 3, 10), TrafficQuotaCycle::Yearly, 10, 3);
        assert_eq!(w_on.cycle_key, "Y:2025-03-10");
        assert_eq!(w_on.cycle_end.as_deref(), Some("2026-03-10"));

        // Feb 29 billing anniversary clamps cleanly across non-leap years
        let w_leap_yr = compute_active_cycle(d(2025, 2, 28), TrafficQuotaCycle::Yearly, 29, 2);
        assert_eq!(w_leap_yr.cycle_key, "Y:2025-02-28");
        assert_eq!(w_leap_yr.cycle_end.as_deref(), Some("2026-02-28"));

        let w_unlim = compute_active_cycle(d(2025, 5, 1), TrafficQuotaCycle::Unlimited, 1, 1);
        assert_eq!(w_unlim.cycle_key, "ALL");
        assert_eq!(w_unlim.cycle_start, None);
        assert_eq!(w_unlim.cycle_end, None);
        assert_eq!(w_unlim.days_until_reset, None);
    }

    #[test]
    fn quota_usage_computes_directions_offsets_and_overruns() {
        let node_out = sample_node(
            TrafficQuotaCycle::Monthly,
            Some(1_000),
            TrafficCountMode::Outbound,
            1,
            1,
        );
        let usage_out =
            compute_quota_usage(&node_out, d(2025, 6, 1), Some((300, 750, 50, "nic".into())));
        assert_eq!(usage_out.used_bytes, 800);
        assert!((usage_out.usage_pct.unwrap() - 80.0).abs() < 1e-6);

        let node_in = sample_node(
            TrafficQuotaCycle::Monthly,
            Some(1_000),
            TrafficCountMode::Inbound,
            1,
            1,
        );
        let usage_in =
            compute_quota_usage(&node_in, d(2025, 6, 1), Some((1_200, 200, 0, "nic".into())));
        assert_eq!(usage_in.used_bytes, 1_200);
        assert!((usage_in.usage_pct.unwrap() - 120.0).abs() < 1e-6);

        let node_bi = sample_node(
            TrafficQuotaCycle::Yearly,
            Some(2_000),
            TrafficCountMode::Bidirectional,
            15,
            4,
        );
        let usage_bi =
            compute_quota_usage(&node_bi, d(2025, 6, 1), Some((400, 600, -200, "nic".into())));
        assert_eq!(usage_bi.used_bytes, 800);
        assert!((usage_bi.usage_pct.unwrap() - 40.0).abs() < 1e-6);

        let node_unlim = sample_node(
            TrafficQuotaCycle::Unlimited,
            Some(9999),
            TrafficCountMode::Bidirectional,
            1,
            1,
        );
        let usage_unlim =
            compute_quota_usage(&node_unlim, d(2025, 6, 1), Some((100, 200, 0, "nic".into())));
        assert_eq!(usage_unlim.used_bytes, 300);
        assert_eq!(usage_unlim.limit_bytes, None);
        assert_eq!(usage_unlim.usage_pct, None);
    }
}
