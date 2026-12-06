use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use chrono::{DateTime, FixedOffset, Timelike, Utc};
use conduit_deck_shared::models::ForwardRule;
use conduit_deck_shared::protocol::NodeView;
use serde::Deserialize;
use tokio::sync::Mutex;

use crate::db::Db;

const TICK_INTERVAL_SECS: u64 = 15;
pub const MAX_DAILY_REPORT_TIMES: usize = 4;
const REPORT_GRACE_MINUTES: u16 = 5;

#[derive(Debug, Default, Clone)]
struct OfflineAlertState {
    alerted: bool,
    last_alert_ts: i64,
}

#[derive(Default)]
struct NotifierState {
    offline_alerts: HashMap<i64, OfflineAlertState>,
    listener_error_fingerprints: HashMap<i64, String>,
    sent_report_slots: HashSet<String>,
    report_state_loaded: bool,
    last_report_total_bytes: Option<u64>,
    daily_spike_date: Option<String>,
    daily_spike_baseline_bytes: u64,
    daily_spike_alerted: bool,
}

#[derive(Clone)]
pub struct TelegramNotifier {
    db: Db,
    http: reqwest::Client,
    state: Arc<Mutex<NotifierState>>,
}

#[derive(Debug, Deserialize)]
struct TelegramApiResponse {
    ok: bool,
    #[serde(default)]
    description: Option<String>,
}

pub fn mask_bot_token(token: &str) -> String {
    let trimmed = token.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if let Some((bot_id, secret)) = trimmed.split_once(':') {
        let chars: Vec<char> = secret.chars().collect();
        if chars.len() <= 6 {
            return format!("{bot_id}:****");
        }
        let prefix: String = chars.iter().take(2).collect();
        let suffix: String = chars.iter().skip(chars.len() - 4).collect();
        return format!("{bot_id}:{prefix}****{suffix}");
    }
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() <= 8 {
        return "****".to_string();
    }
    let prefix: String = chars.iter().take(4).collect();
    let suffix: String = chars.iter().skip(chars.len() - 4).collect();
    format!("{prefix}****{suffix}")
}

pub fn is_within_active_window(hour: u32, start_hour: u8, end_hour: u8) -> bool {
    let h = (hour % 24) as u8;
    let start = start_hour.min(23);
    let end = end_hour.min(23);
    if start == end {
        return true;
    }
    if start < end {
        h >= start && h < end
    } else {
        h >= start || h < end
    }
}

pub fn parse_report_time(raw: &str) -> Option<(u8, u8)> {
    let trimmed = raw.trim();
    let (h_str, m_str) = trimmed.split_once(':')?;
    if !(1..=2).contains(&h_str.len())
        || m_str.len() != 2
        || !h_str.bytes().all(|b| b.is_ascii_digit())
        || !m_str.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let hour: u8 = h_str.parse().ok()?;
    let minute: u8 = m_str.parse().ok()?;
    if hour > 23 || minute > 59 {
        return None;
    }
    Some((hour, minute))
}

pub fn normalize_report_times(raw_times: &[String]) -> Result<Vec<String>, String> {
    if raw_times.is_empty() {
        return Err("至少需要配置 1 个定时报告推送时刻".to_string());
    }
    if raw_times.len() > MAX_DAILY_REPORT_TIMES {
        return Err(format!(
            "定时流量报告每天最多支持 {} 次推送",
            MAX_DAILY_REPORT_TIMES
        ));
    }

    let mut seen = HashSet::new();
    let mut parsed = Vec::with_capacity(raw_times.len());
    for raw in raw_times {
        let Some((h, m)) = parse_report_time(raw) else {
            return Err(format!("推送时刻格式不正确（需为 HH:MM）：{}", raw.trim()));
        };
        if !seen.insert((h, m)) {
            return Err("定时报告推送时刻不能重复".to_string());
        }
        parsed.push((h, m));
    }

    parsed.sort_unstable();
    Ok(parsed
        .into_iter()
        .map(|(h, m)| format!("{h:02}:{m:02}"))
        .collect())
}

pub fn resolve_effective_report_times(
    stored_times: &[String],
    report_frequency: &str,
    report_hour: u8,
    report_interval_hours: u8,
) -> Vec<String> {
    let mut parsed: Vec<(u8, u8)> = Vec::new();
    let mut seen = HashSet::new();
    for raw in stored_times {
        if let Some(hm) = parse_report_time(raw) {
            if seen.insert(hm) {
                parsed.push(hm);
            }
        }
    }
    if !parsed.is_empty() {
        parsed.sort_unstable();
        parsed.truncate(MAX_DAILY_REPORT_TIMES);
        return parsed
            .into_iter()
            .map(|(h, m)| format!("{h:02}:{m:02}"))
            .collect();
    }

    if report_frequency == "interval_hours" {
        match report_interval_hours {
            0..=6 => vec![
                "08:00".to_string(),
                "12:00".to_string(),
                "18:00".to_string(),
                "22:00".to_string(),
            ],
            7..=8 => vec![
                "09:00".to_string(),
                "15:00".to_string(),
                "21:00".to_string(),
            ],
            9..=12 => vec!["09:00".to_string(), "21:00".to_string()],
            _ => vec![format!("{:02}:00", report_hour.min(23))],
        }
    } else {
        vec![format!("{:02}:00", report_hour.min(23))]
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct DueReportSlot {
    slot_key: String,
    time_str: String,
    slot_index: usize,
    total_slots: usize,
}

fn prune_sent_slots_for_date(sent_slots: &mut HashSet<String>, local_date: &str) {
    let prefix = format!("{local_date}@");
    sent_slots.retain(|slot| slot.starts_with(&prefix));
}

fn find_due_report_slots(
    local_now: DateTime<FixedOffset>,
    report_times: &[String],
    sent_slots: &HashSet<String>,
    schedule_enabled: bool,
    active_start_hour: u8,
    active_end_hour: u8,
) -> Vec<DueReportSlot> {
    if schedule_enabled
        && !is_within_active_window(local_now.hour(), active_start_hour, active_end_hour)
    {
        return Vec::new();
    }

    let local_date = local_now.format("%Y-%m-%d").to_string();
    let now_minutes = (local_now.hour() as u16) * 60 + (local_now.minute() as u16);

    let mut parsed: Vec<(u8, u8)> = Vec::new();
    let mut seen = HashSet::new();
    for raw in report_times {
        if let Some(hm) = parse_report_time(raw) {
            if seen.insert(hm) {
                parsed.push(hm);
            }
        }
    }
    parsed.sort_unstable();
    parsed.truncate(MAX_DAILY_REPORT_TIMES);

    let total_slots = parsed.len();
    let mut due = Vec::new();
    for (idx, (h, m)) in parsed.into_iter().enumerate() {
        if schedule_enabled
            && !is_within_active_window(h as u32, active_start_hour, active_end_hour)
        {
            continue;
        }
        let slot_minutes = (h as u16) * 60 + (m as u16);
        if now_minutes >= slot_minutes && now_minutes - slot_minutes < REPORT_GRACE_MINUTES {
            let time_str = format!("{h:02}:{m:02}");
            let slot_key = format!("{local_date}@{time_str}");
            if !sent_slots.contains(&slot_key) {
                due.push(DueReportSlot {
                    slot_key,
                    time_str,
                    slot_index: idx + 1,
                    total_slots,
                });
            }
        }
    }
    due
}

pub fn escape_html(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            _ => out.push(ch),
        }
    }
    out
}

pub fn format_bytes_human(bytes: u64) -> String {
    if bytes == 0 {
        return "0 B".to_string();
    }
    const UNITS: [&str; 5] = ["B", "KB", "MB", "GB", "TB"];
    let mut val = bytes as f64;
    let mut idx = 0usize;
    while val >= 1024.0 && idx < UNITS.len() - 1 {
        val /= 1024.0;
        idx += 1;
    }
    if idx == 0 || val >= 100.0 {
        format!("{val:.0} {}", UNITS[idx])
    } else {
        format!("{val:.2} {}", UNITS[idx])
    }
}

fn local_now_for_offset(now_utc: DateTime<Utc>, offset_hours: i32) -> DateTime<FixedOffset> {
    let clamped = offset_hours.clamp(-12, 14);
    let offset = FixedOffset::east_opt(clamped * 3600)
        .unwrap_or_else(|| FixedOffset::east_opt(8 * 3600).expect("UTC+8 valid"));
    now_utc.with_timezone(&offset)
}

fn total_rule_bytes(rules: &[ForwardRule]) -> (u64, u64) {
    let mut up = 0u64;
    let mut down = 0u64;
    for r in rules {
        up = up.saturating_add(r.upload_bytes.max(0) as u64);
        down = down.saturating_add(r.download_bytes.max(0) as u64);
    }
    (up, down)
}

fn build_traffic_report_html(
    title: &str,
    local_time_str: &str,
    nodes: &[NodeView],
    rules: &[ForwardRule],
    period_delta_bytes: Option<u64>,
) -> String {
    let online_cnt = nodes.iter().filter(|n| n.runtime.online).count();
    let offline_names: Vec<String> = nodes
        .iter()
        .filter(|n| !n.runtime.online)
        .map(|n| escape_html(&n.node.name))
        .collect();
    let active_conns: u32 = nodes
        .iter()
        .filter(|n| n.runtime.online)
        .map(|n| n.runtime.active_connections)
        .sum();
    let active_rules = rules.iter().filter(|r| r.enabled).count();
    let (total_up, total_down) = total_rule_bytes(rules);

    let mut ranked: Vec<&ForwardRule> = rules.iter().collect();
    ranked.sort_by_key(|r| {
        let sum = (r.upload_bytes.max(0) as u64).saturating_add(r.download_bytes.max(0) as u64);
        std::cmp::Reverse(sum)
    });

    let mut msg = format!(
        "<b>ConduitDeck · {title}</b>\n\
         统计时间：<code>{}</code>\n\
         在线节点：<b>{}/{}</b> 台 · 活跃连接：<b>{}</b> · 启用规则：<b>{}/{}</b>",
        escape_html(local_time_str),
        online_cnt,
        nodes.len(),
        active_conns,
        active_rules,
        rules.len()
    );

    if !offline_names.is_empty() {
        msg.push_str(&format!("\n离线节点：{}", offline_names.join("、")));
    }

    if let Some(delta) = period_delta_bytes {
        msg.push_str(&format!("\n本周期增量：<b>{}</b>", format_bytes_human(delta)));
    }
    msg.push_str(&format!(
        "\n累计总流量：<b>{}</b>（↓ {} / ↑ {}）",
        format_bytes_human(total_up.saturating_add(total_down)),
        format_bytes_human(total_down),
        format_bytes_human(total_up),
    ));

    if !ranked.is_empty() {
        msg.push_str("\n\n<b>规则流量 Top 5</b>");
        for (idx, r) in ranked.iter().take(5).enumerate() {
            let sum =
                (r.upload_bytes.max(0) as u64).saturating_add(r.download_bytes.max(0) as u64);
            msg.push_str(&format!(
                "\n{}. {} — <code>{}</code>",
                idx + 1,
                escape_html(&r.name),
                format_bytes_human(sum)
            ));
        }
    }

    msg
}

impl TelegramNotifier {
    pub fn new(db: Db) -> Self {
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(15))
            .build()
            .expect("telegram reqwest client");
        Self {
            db,
            http,
            state: Arc::new(Mutex::new(NotifierState::default())),
        }
    }

    pub async fn send_message(
        &self,
        bot_token: &str,
        chat_id: &str,
        html_text: &str,
    ) -> Result<(), String> {
        let token = bot_token.trim();
        let target = chat_id.trim();
        if token.is_empty() {
            return Err("未配置 Telegram Bot Token".to_string());
        }
        if target.is_empty() {
            return Err("未配置接收人 Telegram ID".to_string());
        }

        let url = format!("https://api.telegram.org/bot{token}/sendMessage");
        let resp = self
            .http
            .post(&url)
            .json(&serde_json::json!({
                "chat_id": target,
                "text": html_text,
                "parse_mode": "HTML",
                "disable_web_page_preview": true,
            }))
            .send()
            .await
            .map_err(|e| format!("请求 Telegram API 失败: {}", e.without_url()))?;

        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        if let Ok(parsed) = serde_json::from_str::<TelegramApiResponse>(&body) {
            if parsed.ok && status.is_success() {
                return Ok(());
            }
            let desc = parsed
                .description
                .unwrap_or_else(|| format!("HTTP {status}"));
            return Err(format!("Telegram 返回错误: {desc}"));
        }
        if !status.is_success() {
            return Err(format!("Telegram HTTP {status}"));
        }
        Ok(())
    }

    async fn send_and_log(
        &self,
        bot_token: &str,
        chat_id: &str,
        event_type: &str,
        summary: &str,
        html_text: &str,
    ) -> Result<(), String> {
        let res = self.send_message(bot_token, chat_id, html_text).await;
        match &res {
            Ok(()) => {
                let _ = self
                    .db
                    .insert_telegram_log(event_type, "ok", summary, "")
                    .await;
            }
            Err(err) => {
                tracing::warn!("telegram delivery ({}) failed: {}", event_type, err);
                let _ = self
                    .db
                    .insert_telegram_log(event_type, "err", summary, err)
                    .await;
            }
        }
        res
    }

    pub async fn send_test(&self, bot_token_override: &str, chat_id_override: &str) -> Result<(), String> {
        let saved = self
            .db
            .get_telegram_settings()
            .await
            .map_err(|e| format!("读取配置失败: {e}"))?;
        let token = if bot_token_override.trim().is_empty() {
            saved.bot_token
        } else {
            bot_token_override.trim().to_string()
        };
        let chat_id = if chat_id_override.trim().is_empty() {
            saved.chat_id
        } else {
            chat_id_override.trim().to_string()
        };

        let local_now = local_now_for_offset(Utc::now(), saved.timezone_offset_hours);
        let msg = format!(
            "<b>ConduitDeck · Telegram 测试通知</b>\n\
             连接校验成功，定向通知通道已就绪。\n\
             当前时间：<code>{}</code>（UTC{:+}）",
            local_now.format("%Y-%m-%d %H:%M:%S"),
            saved.timezone_offset_hours
        );

        self.send_and_log(
            &token,
            &chat_id,
            "test",
            &format!("测试消息 -> {chat_id}"),
            &msg,
        )
        .await
    }

    pub async fn send_report_now(&self) -> Result<(), String> {
        let settings = self
            .db
            .get_telegram_settings()
            .await
            .map_err(|e| format!("读取配置失败: {e}"))?;
        let nodes = self
            .db
            .list_node_views()
            .await
            .map_err(|e| format!("读取节点列表失败: {e}"))?;
        let rules = self
            .db
            .list_rules()
            .await
            .map_err(|e| format!("读取规则列表失败: {e}"))?;

        let local_now = local_now_for_offset(Utc::now(), settings.timezone_offset_hours);
        let time_str = local_now.format("%Y-%m-%d %H:%M:%S").to_string();
        let html = build_traffic_report_html("即时流量报告", &time_str, &nodes, &rules, None);

        self.send_and_log(
            &settings.bot_token,
            &settings.chat_id,
            "report",
            "手动触发即时流量报告",
            &html,
        )
        .await
    }

    pub fn spawn_background_loop(self) {
        tokio::spawn(async move {
            let mut ticker = tokio::time::interval(Duration::from_secs(TICK_INTERVAL_SECS));
            ticker.tick().await;
            loop {
                ticker.tick().await;
                if let Err(e) = self.tick_once().await {
                    tracing::warn!("telegram notifier tick error: {}", e);
                }
            }
        });
    }

    async fn tick_once(&self) -> Result<(), String> {
        let settings = self
            .db
            .get_telegram_settings()
            .await
            .map_err(|e| e.to_string())?;
        if !settings.enabled
            || settings.bot_token.trim().is_empty()
            || settings.chat_id.trim().is_empty()
        {
            return Ok(());
        }

        let nodes = self.db.list_node_views().await.map_err(|e| e.to_string())?;
        let rules = self.db.list_rules().await.map_err(|e| e.to_string())?;

        let now_utc = Utc::now();
        let now_ts = now_utc.timestamp();
        let local_now = local_now_for_offset(now_utc, settings.timezone_offset_hours);
        let allowed = !settings.schedule_enabled
            || is_within_active_window(
                local_now.hour(),
                settings.active_start_hour,
                settings.active_end_hour,
            );

        let local_date = local_now.format("%Y-%m-%d").to_string();
        let local_time_str = local_now.format("%Y-%m-%d %H:%M:%S").to_string();

        let (total_up, total_down) = total_rule_bytes(&rules);
        let total_bytes = total_up.saturating_add(total_down);
        let live_node_ids: HashSet<i64> = nodes.iter().map(|n| n.node.id).collect();

        let mut pending: Vec<(&'static str, String, String)> = Vec::new();
        let mut report_state_to_persist: Option<(Vec<String>, u64)> = None;

        {
            let mut st = self.state.lock().await;
            st.offline_alerts.retain(|id, _| live_node_ids.contains(id));
            st.listener_error_fingerprints
                .retain(|id, _| live_node_ids.contains(id));

            // Initialize baselines cleanly on first run
            if st.daily_spike_date.as_deref() != Some(local_date.as_str()) {
                st.daily_spike_date = Some(local_date.clone());
                st.daily_spike_baseline_bytes = total_bytes;
                st.daily_spike_alerted = false;
            }
            if !st.report_state_loaded {
                let prefix = format!("{local_date}@");
                for slot in &settings.sent_report_slots {
                    if slot.starts_with(&prefix) {
                        st.sent_report_slots.insert(slot.clone());
                    }
                }
                st.last_report_total_bytes = settings.last_report_total_bytes;
                st.report_state_loaded = true;
            }
            prune_sent_slots_for_date(&mut st.sent_report_slots, &local_date);

            // 1. Offline & Recovery notifications
            for nv in &nodes {
                let Some(ref last_seen_str) = nv.runtime.last_seen else {
                    continue;
                };
                let Ok(last_seen_dt) = DateTime::parse_from_rfc3339(last_seen_str) else {
                    continue;
                };
                let offline_secs = (now_utc - last_seen_dt.with_timezone(&Utc))
                    .num_seconds()
                    .max(0) as u64;
                let entry = st.offline_alerts.entry(nv.node.id).or_default();

                if nv.runtime.online {
                    if entry.alerted {
                        entry.alerted = false;
                        entry.last_alert_ts = 0;
                        if allowed && settings.notify_recovery {
                            let summary = format!("节点恢复上线：{}", nv.node.name);
                            let html = format!(
                                "<b>ConduitDeck · 节点恢复上线</b>\n\
                                 节点：<b>{}</b>\n\
                                 公网/内网：<code>{}</code>\n\
                                 恢复时间：<code>{}</code>",
                                escape_html(&nv.node.name),
                                escape_html(if !nv.node.public_ip.is_empty() {
                                    &nv.node.public_ip
                                } else {
                                    &nv.node.private_ip
                                }),
                                escape_html(&local_time_str),
                            );
                            pending.push(("recovery", summary, html));
                        }
                    }
                } else if settings.notify_offline
                    && offline_secs >= settings.offline_threshold_secs.max(15)
                {
                    let cooldown_secs = settings.alert_cooldown_mins.saturating_mul(60) as i64;
                    let should_alert = if !entry.alerted {
                        true
                    } else if cooldown_secs > 0 {
                        now_ts - entry.last_alert_ts >= cooldown_secs
                    } else {
                        false
                    };
                    if allowed && should_alert {
                        entry.alerted = true;
                        entry.last_alert_ts = now_ts;
                        let summary = format!(
                            "节点离线：{}（已失联 {}s）",
                            nv.node.name, offline_secs
                        );
                        let html = format!(
                            "<b>ConduitDeck · 节点离线告警</b>\n\
                             节点：<b>{}</b>\n\
                             公网/内网：<code>{}</code>\n\
                             已失联：<b>{} 秒</b>（判定阈值 {}s）\n\
                             告警时间：<code>{}</code>",
                            escape_html(&nv.node.name),
                            escape_html(if !nv.node.public_ip.is_empty() {
                                &nv.node.public_ip
                            } else {
                                &nv.node.private_ip
                            }),
                            offline_secs,
                            settings.offline_threshold_secs,
                            escape_html(&local_time_str),
                        );
                        pending.push(("offline", summary, html));
                    }
                }
            }

            // 2. Listener Error notifications
            if settings.notify_listener_error {
                for nv in &nodes {
                    if nv.runtime.listener_errors.is_empty() {
                        st.listener_error_fingerprints.remove(&nv.node.id);
                        continue;
                    }
                    let fp = nv
                        .runtime
                        .listener_errors
                        .iter()
                        .map(|e| format!("{}/{}:{}", e.protocol, e.port, e.error))
                        .collect::<Vec<_>>()
                        .join(";");
                    let changed = st
                        .listener_error_fingerprints
                        .get(&nv.node.id)
                        .is_none_or(|prev| prev != &fp);
                    if allowed && changed {
                        st.listener_error_fingerprints
                            .insert(nv.node.id, fp);
                        let details = nv
                            .runtime
                            .listener_errors
                            .iter()
                            .take(5)
                            .map(|e| {
                                format!(
                                    "• <code>{}:{}</code> — {}",
                                    escape_html(&e.protocol),
                                    e.port,
                                    escape_html(&e.error)
                                )
                            })
                            .collect::<Vec<_>>()
                            .join("\n");
                        let summary = format!(
                            "端口监听异常：{}（{} 项）",
                            nv.node.name,
                            nv.runtime.listener_errors.len()
                        );
                        let html = format!(
                            "<b>ConduitDeck · 端口监听异常</b>\n\
                             节点：<b>{}</b>\n\
                             {}\n\
                             时间：<code>{}</code>",
                            escape_html(&nv.node.name),
                            details,
                            escape_html(&local_time_str),
                        );
                        pending.push(("listener_error", summary, html));
                    }
                }
            }

            // 3. Scheduled traffic report (up to 4 custom daily times)
            if settings.notify_daily_report {
                let due_slots = find_due_report_slots(
                    local_now,
                    &settings.report_times,
                    &st.sent_report_slots,
                    settings.schedule_enabled,
                    settings.active_start_hour,
                    settings.active_end_hour,
                );
                for due in due_slots {
                    let delta = st
                        .last_report_total_bytes
                        .map(|prev| total_bytes.saturating_sub(prev));
                    st.last_report_total_bytes = Some(total_bytes);
                    st.sent_report_slots.insert(due.slot_key.clone());

                    let html = build_traffic_report_html(
                        "定时流量报告",
                        &local_time_str,
                        &nodes,
                        &rules,
                        delta,
                    );
                    let summary = if due.total_slots > 1 {
                        format!(
                            "定时流量报告（{} {} · 第 {}/{} 次）",
                            local_date, due.time_str, due.slot_index, due.total_slots
                        )
                    } else {
                        format!("定时流量报告（{} {}）", local_date, due.time_str)
                    };
                    pending.push(("report", summary, html));

                    let mut persisted_slots: Vec<String> =
                        st.sent_report_slots.iter().cloned().collect();
                    persisted_slots.sort();
                    report_state_to_persist = Some((persisted_slots, total_bytes));
                }
            }

            // 4. Daily traffic spike threshold alert
            if allowed && settings.notify_traffic_spike && !st.daily_spike_alerted {
                let today_bytes = total_bytes.saturating_sub(st.daily_spike_baseline_bytes);
                let threshold_bytes = settings
                    .traffic_spike_gb
                    .max(1)
                    .saturating_mul(1024 * 1024 * 1024);
                if today_bytes >= threshold_bytes {
                    st.daily_spike_alerted = true;
                    let summary = format!(
                        "单日流量突增：已达 {}（阈值 {} GB）",
                        format_bytes_human(today_bytes),
                        settings.traffic_spike_gb
                    );
                    let html = format!(
                        "<b>ConduitDeck · 单日流量突增预警</b>\n\
                         今日新增流量：<b>{}</b>\n\
                         设定阈值：<b>{} GB</b>\n\
                         当前累计总流量：<code>{}</code>\n\
                         时间：<code>{}</code>",
                        format_bytes_human(today_bytes),
                        settings.traffic_spike_gb,
                        format_bytes_human(total_bytes),
                        escape_html(&local_time_str),
                    );
                    pending.push(("traffic_spike", summary, html));
                }
            }
        }

        if let Some((slots, bytes)) = report_state_to_persist {
            if let Err(e) = self.db.save_telegram_report_state(&slots, bytes).await {
                tracing::warn!("failed to persist telegram report state: {}", e);
            }
        }

        for (event_type, summary, html) in pending {
            let _ = self
                .send_and_log(
                    &settings.bot_token,
                    &settings.chat_id,
                    event_type,
                    &summary,
                    &html,
                )
                .await;
        }

        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn active_window_handles_daytime_overnight_and_all_day() {
        // Daytime 08:00..23:00
        assert!(!is_within_active_window(7, 8, 23));
        assert!(is_within_active_window(8, 8, 23));
        assert!(is_within_active_window(22, 8, 23));
        assert!(!is_within_active_window(23, 8, 23));

        // Overnight 22:00..06:00
        assert!(is_within_active_window(22, 22, 6));
        assert!(is_within_active_window(0, 22, 6));
        assert!(is_within_active_window(5, 22, 6));
        assert!(!is_within_active_window(6, 22, 6));
        assert!(!is_within_active_window(15, 22, 6));

        // Equal start & end -> 24h allowed
        assert!(is_within_active_window(0, 9, 9));
        assert!(is_within_active_window(23, 9, 9));
    }

    #[test]
    fn masks_bot_tokens_without_exposing_secret() {
        assert_eq!(mask_bot_token(""), "");
        assert_eq!(
            mask_bot_token("7123456789:AAHxyzSecretToken1234"),
            "7123456789:AA****1234"
        );
        assert_eq!(mask_bot_token("123456:abcdef"), "123456:****");
        assert!(!mask_bot_token("7123456789:AAHxyzSecretToken1234").contains("SecretToken"));
    }

    #[test]
    fn escapes_html_and_formats_bytes() {
        assert_eq!(
            escape_html("<script>&\"test\"</script>"),
            "&lt;script&gt;&amp;\"test\"&lt;/script&gt;"
        );
        assert_eq!(format_bytes_human(0), "0 B");
        assert_eq!(format_bytes_human(1536), "1.50 KB");
        assert_eq!(format_bytes_human(10 * 1024 * 1024 * 1024), "10.00 GB");
    }

    #[test]
    fn parse_and_normalize_report_times_validates_and_sorts() {
        assert_eq!(parse_report_time("08:05"), Some((8, 5)));
        assert_eq!(parse_report_time(" 9:00 "), Some((9, 0)));
        assert_eq!(parse_report_time("23:59"), Some((23, 59)));
        assert_eq!(parse_report_time("24:00"), None);
        assert_eq!(parse_report_time("12:60"), None);
        assert_eq!(parse_report_time("12:5"), None);
        assert_eq!(parse_report_time("abc"), None);

        let normalized = normalize_report_times(&[
            "22:30".to_string(),
            "9:05".to_string(),
            "18:00".to_string(),
            "08:15".to_string(),
        ])
        .expect("4 valid distinct slots");
        assert_eq!(normalized, vec!["08:15", "09:05", "18:00", "22:30"]);

        // Empty list rejected
        assert!(normalize_report_times(&[]).is_err());

        // > 4 times rejected
        assert!(normalize_report_times(&[
            "08:00".to_string(),
            "10:00".to_string(),
            "12:00".to_string(),
            "18:00".to_string(),
            "21:00".to_string(),
        ])
        .is_err());

        // Duplicate times rejected even with different padding
        assert!(normalize_report_times(&["9:00".to_string(), "09:00".to_string()]).is_err());

        // Invalid time rejected
        assert!(normalize_report_times(&["25:00".to_string()]).is_err());
    }

    #[test]
    fn resolve_effective_report_times_handles_stored_and_legacy_rows() {
        // Explicit stored times take precedence, are sorted, deduped, and truncated to 4
        assert_eq!(
            resolve_effective_report_times(
                &[
                    "22:00".to_string(),
                    "08:30".to_string(),
                    "8:30".to_string(),
                    "12:00".to_string(),
                    "18:00".to_string(),
                    "23:30".to_string(),
                ],
                "daily",
                21,
                12
            ),
            vec!["08:30", "12:00", "18:00", "22:00"]
        );

        // Legacy daily & weekly with custom report_hour
        assert_eq!(
            resolve_effective_report_times(&[], "daily", 7, 12),
            vec!["07:00"]
        );
        assert_eq!(
            resolve_effective_report_times(&[], "weekly", 10, 12),
            vec!["10:00"]
        );

        // Legacy interval_hours migration
        assert_eq!(
            resolve_effective_report_times(&[], "interval_hours", 21, 6),
            vec!["08:00", "12:00", "18:00", "22:00"]
        );
        assert_eq!(
            resolve_effective_report_times(&[], "interval_hours", 21, 8),
            vec!["09:00", "15:00", "21:00"]
        );
        assert_eq!(
            resolve_effective_report_times(&[], "interval_hours", 21, 12),
            vec!["09:00", "21:00"]
        );
        assert_eq!(
            resolve_effective_report_times(&[], "interval_hours", 21, 24),
            vec!["21:00"]
        );
    }

    #[test]
    fn find_due_report_slots_fires_up_to_4_slots_with_grace_window_quiet_hours_and_pruning() {
        use chrono::TimeZone;

        let tz = FixedOffset::east_opt(8 * 3600).unwrap();
        let slots = vec![
            "08:00".to_string(),
            "12:15".to_string(),
            "18:30".to_string(),
            "22:45".to_string(),
        ];
        let mut sent = HashSet::new();

        // Fire all 4 slots across one day, each once
        let checks = [
            (8, 0, Some("2026-12-06@08:00"), 1),
            (12, 16, Some("2026-12-06@12:15"), 2),
            (18, 30, Some("2026-12-06@18:30"), 3),
            (22, 49, Some("2026-12-06@22:45"), 4),
        ];
        for (h, m, expected_key, expected_idx) in checks {
            let now = tz.with_ymd_and_hms(2026, 12, 6, h, m, 0).unwrap();
            let due = find_due_report_slots(now, &slots, &sent, false, 8, 23);
            assert_eq!(due.len(), 1);
            assert_eq!(due[0].slot_key, expected_key.unwrap());
            assert_eq!(due[0].slot_index, expected_idx);
            assert_eq!(due[0].total_slots, 4);
            sent.insert(due[0].slot_key.clone());

            // Repeating immediately should not duplicate
            let again = find_due_report_slots(now, &slots, &sent, false, 8, 23);
            assert!(again.is_empty());
        }

        // Next day: pruning old date drops yesterday's slots so they fire again
        prune_sent_slots_for_date(&mut sent, "2026-12-07");
        assert!(sent.is_empty());
        let next_day = tz.with_ymd_and_hms(2026, 12, 7, 8, 0, 0).unwrap();
        assert_eq!(
            find_due_report_slots(next_day, &slots, &sent, false, 8, 23).len(),
            1
        );

        // Grace window boundary for 09:00: 08:59 (no), 09:00 (yes), 09:04 (yes), 09:05 (no)
        let nine = vec!["09:00".to_string()];
        let empty = HashSet::new();
        assert!(find_due_report_slots(
            tz.with_ymd_and_hms(2026, 12, 6, 8, 59, 59).unwrap(),
            &nine,
            &empty,
            false,
            8,
            23
        )
        .is_empty());
        assert_eq!(
            find_due_report_slots(
                tz.with_ymd_and_hms(2026, 12, 6, 9, 4, 30).unwrap(),
                &nine,
                &empty,
                false,
                8,
                23
            )
            .len(),
            1
        );
        assert!(find_due_report_slots(
            tz.with_ymd_and_hms(2026, 12, 6, 9, 5, 0).unwrap(),
            &nine,
            &empty,
            false,
            8,
            23
        )
        .is_empty());

        // Close slots (09:00 and 09:02) fire independently without duplicate 09:00 at 09:03
        let close = vec!["09:00".to_string(), "09:02".to_string()];
        let mut close_sent = HashSet::new();
        let d1 = find_due_report_slots(
            tz.with_ymd_and_hms(2026, 12, 6, 9, 0, 15).unwrap(),
            &close,
            &close_sent,
            false,
            8,
            23,
        );
        assert_eq!(d1.len(), 1);
        assert_eq!(d1[0].time_str, "09:00");
        close_sent.insert(d1[0].slot_key.clone());

        let d2 = find_due_report_slots(
            tz.with_ymd_and_hms(2026, 12, 6, 9, 3, 0).unwrap(),
            &close,
            &close_sent,
            false,
            8,
            23,
        );
        assert_eq!(d2.len(), 1);
        assert_eq!(d2[0].time_str, "09:02");

        // Quiet hours suppression (08:00..23:00):
        // 02:00 suppressed; 07:58 suppressed even when ticked at 08:01 (no grace-window leak)
        let quiet_slots = vec!["02:00".to_string(), "07:58".to_string()];
        assert!(find_due_report_slots(
            tz.with_ymd_and_hms(2026, 12, 6, 2, 0, 0).unwrap(),
            &quiet_slots,
            &empty,
            true,
            8,
            23
        )
        .is_empty());
        assert!(find_due_report_slots(
            tz.with_ymd_and_hms(2026, 12, 6, 8, 1, 0).unwrap(),
            &quiet_slots,
            &empty,
            true,
            8,
            23
        )
        .is_empty());

        // Overnight active window (22:00..06:00) permits 23:30 and 05:30, blocks 06:00
        let overnight_slots = vec!["05:30".to_string(), "06:00".to_string(), "23:30".to_string()];
        assert_eq!(
            find_due_report_slots(
                tz.with_ymd_and_hms(2026, 12, 6, 23, 30, 0).unwrap(),
                &overnight_slots,
                &empty,
                true,
                22,
                6
            )
            .len(),
            1
        );
        assert_eq!(
            find_due_report_slots(
                tz.with_ymd_and_hms(2026, 12, 6, 5, 30, 0).unwrap(),
                &overnight_slots,
                &empty,
                true,
                22,
                6
            )
            .len(),
            1
        );
        assert!(find_due_report_slots(
            tz.with_ymd_and_hms(2026, 12, 6, 6, 0, 0).unwrap(),
            &overnight_slots,
            &empty,
            true,
            22,
            6
        )
        .is_empty());
    }
}
