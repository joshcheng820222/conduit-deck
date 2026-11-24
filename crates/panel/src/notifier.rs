use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use chrono::{DateTime, Datelike, FixedOffset, Timelike, Utc, Weekday};
use conduit_deck_shared::models::ForwardRule;
use conduit_deck_shared::protocol::NodeView;
use serde::Deserialize;
use tokio::sync::Mutex;

use crate::db::Db;

const TICK_INTERVAL_SECS: u64 = 15;

#[derive(Debug, Default, Clone)]
struct OfflineAlertState {
    alerted: bool,
    last_alert_ts: i64,
}

#[derive(Default)]
struct NotifierState {
    offline_alerts: HashMap<i64, OfflineAlertState>,
    listener_error_fingerprints: HashMap<i64, String>,
    last_report_date: Option<String>,
    last_report_week: Option<String>,
    last_interval_report_ts: Option<i64>,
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
        let iso_week = local_now.iso_week();
        let week_key = format!("{}-W{:02}", iso_week.year(), iso_week.week());

        let (total_up, total_down) = total_rule_bytes(&rules);
        let total_bytes = total_up.saturating_add(total_down);
        let live_node_ids: HashSet<i64> = nodes.iter().map(|n| n.node.id).collect();

        let mut pending: Vec<(&'static str, String, String)> = Vec::new();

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
            if settings.report_frequency == "interval_hours"
                && st.last_interval_report_ts.is_none()
            {
                st.last_interval_report_ts = Some(now_ts);
                st.last_report_total_bytes.get_or_insert(total_bytes);
            }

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

            // 3. Scheduled traffic report
            if allowed && settings.notify_daily_report {
                let due = match settings.report_frequency.as_str() {
                    "weekly" => {
                        local_now.weekday() == Weekday::Mon
                            && (local_now.hour() as u8) == settings.report_hour
                            && st.last_report_week.as_deref() != Some(week_key.as_str())
                    }
                    "interval_hours" => {
                        let interval_secs =
                            (settings.report_interval_hours.clamp(1, 24) as i64) * 3600;
                        st.last_interval_report_ts
                            .is_some_and(|prev| now_ts - prev >= interval_secs)
                    }
                    _ => {
                        (local_now.hour() as u8) == settings.report_hour
                            && st.last_report_date.as_deref() != Some(local_date.as_str())
                    }
                };
                if due {
                    let delta = st
                        .last_report_total_bytes
                        .map(|prev| total_bytes.saturating_sub(prev));
                    st.last_report_total_bytes = Some(total_bytes);
                    st.last_report_date = Some(local_date.clone());
                    st.last_report_week = Some(week_key);
                    st.last_interval_report_ts = Some(now_ts);

                    let title = match settings.report_frequency.as_str() {
                        "weekly" => "每周流量周报",
                        "interval_hours" => "定时流量简报",
                        _ => "每日流量日报",
                    };
                    let html = build_traffic_report_html(
                        title,
                        &local_time_str,
                        &nodes,
                        &rules,
                        delta,
                    );
                    pending.push(("report", format!("{title}（{local_date}）"), html));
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
}
