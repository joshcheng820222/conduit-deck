use std::collections::HashMap;
use std::path::Path;
use std::str::FromStr;

use chrono::{DateTime, NaiveDate, Utc};
use conduit_deck_shared::models::{
    filter_displayable_interfaces, infer_country_from_text, normalize_node_country,
    BlockedProtocol, EdgeRegion, EdgeSite, EdgeTlsCert, EdgeWafConfig, EdgeWafEvent, ForwardRule,
    IpStack, IxNodePair, LandingProtocolDeploySpec, LandingProtocolSummary, ListenerError,
    LoadBalanceStrategy, Node, NodeInterfaceInfo, NodeRole, NodeTcpState, Protocol,
    ProxyProtocolVersion, RuleGroup, RuleHopEndpoint, RuleHopStage, RuleMode, RuleTarget,
    TcpTuningConfig, TrafficCountMode, TrafficQuotaCycle,
};
use conduit_deck_shared::protocol::{
    CreateNodeRequest, CreateRuleRequest, EdgeSiteTrafficDelta, McpSettingsView, NodeEdgeStatus,
    NodeRuntimeView, NodeStatusReport, NodeView, SiteSettingsView, TelegramLogEntry, TrafficDelta,
};
use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
use sqlx::{Row, SqlitePool};

use crate::quota::{
    compute_active_cycle, compute_counted_bytes, compute_quota_usage, local_today,
};

const ONLINE_WINDOW_SECS: i64 = 20;

#[derive(Debug, Clone)]
pub struct AcmeSettingsRecord {
    pub provider: String,
    pub default_sni: String,
    pub default_wildcard: bool,
    pub credentials: HashMap<String, HashMap<String, String>>,
}

impl Default for AcmeSettingsRecord {
    fn default() -> Self {
        Self {
            provider: "dns_cf".to_string(),
            default_sni: String::new(),
            default_wildcard: false,
            credentials: HashMap::new(),
        }
    }
}

#[derive(Debug, Clone)]
pub struct TelegramSettingsRecord {
    pub enabled: bool,
    pub bot_token: String,
    pub chat_id: String,
    pub timezone_offset_hours: i32,
    pub schedule_enabled: bool,
    pub active_start_hour: u8,
    pub active_end_hour: u8,
    pub notify_offline: bool,
    pub notify_recovery: bool,
    pub offline_threshold_secs: u64,
    pub alert_cooldown_mins: u64,
    pub notify_listener_error: bool,
    pub notify_daily_report: bool,
    pub report_frequency: String,
    pub report_hour: u8,
    pub report_interval_hours: u8,
    pub report_times: Vec<String>,
    pub sent_report_slots: Vec<String>,
    pub last_report_total_bytes: Option<u64>,
    pub notify_traffic_spike: bool,
    pub traffic_spike_gb: u64,
}

impl Default for TelegramSettingsRecord {
    fn default() -> Self {
        Self {
            enabled: false,
            bot_token: String::new(),
            chat_id: String::new(),
            timezone_offset_hours: 8,
            schedule_enabled: true,
            active_start_hour: 8,
            active_end_hour: 23,
            notify_offline: true,
            notify_recovery: true,
            offline_threshold_secs: 60,
            alert_cooldown_mins: 60,
            notify_listener_error: true,
            notify_daily_report: true,
            report_frequency: "daily".to_string(),
            report_hour: 21,
            report_interval_hours: 12,
            report_times: vec!["21:00".to_string()],
            sent_report_slots: Vec::new(),
            last_report_total_bytes: None,
            notify_traffic_spike: false,
            traffic_spike_gb: 50,
        }
    }
}
const NODE_SELECT_COLS: &str = "id, name, role, ip_stack, token, public_ip, private_ip, region, country, line_tag, \
    port_range, remark, is_po_intranet, proxy_protocol, proxy_host, proxy_port, \
    proxy_username, proxy_password, disable_terminal, traffic_quota_cycle, traffic_limit_bytes, \
    traffic_count_mode, traffic_reset_day, traffic_reset_month, blocked_protocols_json, \
    landing_desired_protocols_json, tcp_tuning_json, edge_enabled, edge_region, edge_http_port, \
    edge_https_port, created_at";

const RULE_SELECT_COLS: &str = "id, name, enabled, mode, protocol, entry_node_id, listen_port, entry_outbound_ip, \
    exit_node_id, ix_port, exit_outbound_ip, egress_node_id, egress_port, egress_outbound_ip, \
    egress_proxy_protocol, entry_hops_json, exit_hops_json, ix_load_balance_strategy, egress_stages_json, \
    targets_json, load_balance_strategy, proxy_protocol_send, ix_proxy_protocol, \
    upload_bytes, download_bytes, rule_group, remark, created_at";

#[derive(Clone)]
pub struct Db {
    pool: SqlitePool,
}

impl Db {
    pub async fn connect(db_path: &str) -> Result<Self, sqlx::Error> {
        let pool = if db_path == ":memory:" {
            SqlitePoolOptions::new()
                .max_connections(1)
                .connect("sqlite::memory:")
                .await?
        } else {
            if let Some(parent) = Path::new(db_path).parent() {
                if !parent.as_os_str().is_empty() {
                    std::fs::create_dir_all(parent).map_err(sqlx::Error::Io)?;
                }
            }
            let opts = SqliteConnectOptions::from_str(&format!("sqlite://{db_path}"))?
                .create_if_missing(true)
                .journal_mode(sqlx::sqlite::SqliteJournalMode::Wal)
                .foreign_keys(true);
            SqlitePoolOptions::new()
                .max_connections(8)
                .connect_with(opts)
                .await?
        };

        let db = Self { pool };
        db.migrate().await?;
        Ok(db)
    }

    #[cfg(test)]
    pub fn pool(&self) -> &SqlitePool {
        &self.pool
    }

    async fn migrate(&self) -> Result<(), sqlx::Error> {
        sqlx::query(
            r#"
            CREATE TABLE IF NOT EXISTS admin_settings (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                password_hash TEXT NOT NULL,
                jwt_secret TEXT NOT NULL,
                updated_at TEXT NOT NULL DEFAULT (datetime('now'))
            );
            "#,
        )
        .execute(&self.pool)
        .await?;

        sqlx::query(
            r#"
            CREATE TABLE IF NOT EXISTS site_settings (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                site_title TEXT NOT NULL DEFAULT 'ConduitDeck',
                logo_data_url TEXT NOT NULL DEFAULT '',
                updated_at TEXT NOT NULL DEFAULT (datetime('now'))
            );
            "#,
        )
        .execute(&self.pool)
        .await?;

        sqlx::query(
            r#"
            CREATE TABLE IF NOT EXISTS mcp_settings (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                enabled INTEGER NOT NULL DEFAULT 0,
                read_only INTEGER NOT NULL DEFAULT 0,
                api_token TEXT NOT NULL DEFAULT '',
                updated_at TEXT NOT NULL DEFAULT (datetime('now'))
            );
            "#,
        )
        .execute(&self.pool)
        .await?;

        sqlx::query(
            r#"
            CREATE TABLE IF NOT EXISTS nodes (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                role TEXT NOT NULL DEFAULT 'entry',
                ip_stack TEXT NOT NULL DEFAULT 'ipv4',
                token TEXT NOT NULL UNIQUE,
                public_ip TEXT NOT NULL DEFAULT '',
                private_ip TEXT NOT NULL DEFAULT '',
                region TEXT NOT NULL DEFAULT '',
                country TEXT NOT NULL DEFAULT '',
                line_tag TEXT NOT NULL DEFAULT '',
                port_range TEXT NOT NULL DEFAULT '10000-60000',
                remark TEXT NOT NULL DEFAULT '',
                is_po_intranet INTEGER NOT NULL DEFAULT 0,
                proxy_protocol TEXT NOT NULL DEFAULT '',
                proxy_host TEXT NOT NULL DEFAULT '',
                proxy_port INTEGER,
                proxy_username TEXT NOT NULL DEFAULT '',
                proxy_password TEXT NOT NULL DEFAULT '',
                disable_terminal INTEGER NOT NULL DEFAULT 0,
                traffic_quota_cycle TEXT NOT NULL DEFAULT 'unlimited',
                traffic_limit_bytes INTEGER,
                traffic_count_mode TEXT NOT NULL DEFAULT 'bidirectional',
                traffic_reset_day INTEGER NOT NULL DEFAULT 1,
                traffic_reset_month INTEGER NOT NULL DEFAULT 1,
                blocked_protocols_json TEXT NOT NULL DEFAULT '[]',
                landing_desired_protocols_json TEXT NOT NULL DEFAULT '[]',
                tcp_tuning_json TEXT NOT NULL DEFAULT '',
                edge_enabled INTEGER NOT NULL DEFAULT 0,
                edge_region TEXT,
                edge_http_port INTEGER NOT NULL DEFAULT 80,
                edge_https_port INTEGER NOT NULL DEFAULT 443,
                created_at TEXT NOT NULL DEFAULT (datetime('now'))
            );
            "#,
        )
        .execute(&self.pool)
        .await?;

        sqlx::query(
            r#"
            CREATE TABLE IF NOT EXISTS rules (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                enabled INTEGER NOT NULL DEFAULT 1,
                mode TEXT NOT NULL DEFAULT 'direct',
                protocol TEXT NOT NULL DEFAULT 'tcp',
                entry_node_id INTEGER NOT NULL REFERENCES nodes(id),
                listen_port INTEGER NOT NULL,
                entry_outbound_ip TEXT,
                exit_node_id INTEGER REFERENCES nodes(id),
                ix_port INTEGER,
                exit_outbound_ip TEXT,
                egress_node_id INTEGER REFERENCES nodes(id),
                egress_port INTEGER,
                egress_outbound_ip TEXT,
                egress_proxy_protocol INTEGER NOT NULL DEFAULT 0,
                entry_hops_json TEXT NOT NULL DEFAULT '',
                exit_hops_json TEXT NOT NULL DEFAULT '',
                ix_load_balance_strategy TEXT NOT NULL DEFAULT 'first',
                egress_stages_json TEXT NOT NULL DEFAULT '',
                targets_json TEXT NOT NULL,
                load_balance_strategy TEXT NOT NULL DEFAULT 'first',
                proxy_protocol_send TEXT NOT NULL DEFAULT 'off',
                ix_proxy_protocol INTEGER NOT NULL DEFAULT 0,
                upload_bytes INTEGER NOT NULL DEFAULT 0,
                download_bytes INTEGER NOT NULL DEFAULT 0,
                rule_group TEXT NOT NULL DEFAULT 'other',
                remark TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL DEFAULT (datetime('now'))
            );
            "#,
        )
        .execute(&self.pool)
        .await?;

        sqlx::query(
            r#"
            CREATE TABLE IF NOT EXISTS node_runtime_status (
                node_id INTEGER PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
                last_seen TEXT NOT NULL,
                node_version TEXT NOT NULL DEFAULT '',
                cpu_usage REAL NOT NULL DEFAULT 0,
                mem_usage REAL NOT NULL DEFAULT 0,
                active_connections INTEGER NOT NULL DEFAULT 0,
                uptime_secs INTEGER NOT NULL DEFAULT 0,
                interfaces_json TEXT NOT NULL DEFAULT '[]',
                listener_errors_json TEXT NOT NULL DEFAULT '[]',
                occupied_tcp_ports_json TEXT NOT NULL DEFAULT '[]',
                occupied_udp_ports_json TEXT NOT NULL DEFAULT '[]',
                terminal_disabled INTEGER NOT NULL DEFAULT 0,
                applied_revision INTEGER,
                landing_protocols_json TEXT NOT NULL DEFAULT '[]',
                tcp_state_json TEXT NOT NULL DEFAULT '',
                edge_status_json TEXT NOT NULL DEFAULT ''
            );
            "#,
        )
        .execute(&self.pool)
        .await?;

        let cols = sqlx::query("PRAGMA table_info(node_runtime_status)")
            .fetch_all(&self.pool)
            .await?;
        let col_names: std::collections::HashSet<String> =
            cols.into_iter().map(|r| r.get::<String, _>("name")).collect();
        if !col_names.contains("occupied_tcp_ports_json") {
            sqlx::query(
                "ALTER TABLE node_runtime_status ADD COLUMN occupied_tcp_ports_json TEXT NOT NULL DEFAULT '[]'",
            )
            .execute(&self.pool)
            .await?;
        }
        if !col_names.contains("occupied_udp_ports_json") {
            sqlx::query(
                "ALTER TABLE node_runtime_status ADD COLUMN occupied_udp_ports_json TEXT NOT NULL DEFAULT '[]'",
            )
            .execute(&self.pool)
            .await?;
        }
        if !col_names.contains("terminal_disabled") {
            sqlx::query(
                "ALTER TABLE node_runtime_status ADD COLUMN terminal_disabled INTEGER NOT NULL DEFAULT 0",
            )
            .execute(&self.pool)
            .await?;
        }
        if !col_names.contains("applied_revision") {
            sqlx::query(
                "ALTER TABLE node_runtime_status ADD COLUMN applied_revision INTEGER",
            )
            .execute(&self.pool)
            .await?;
        }
        if !col_names.contains("landing_protocols_json") {
            sqlx::query(
                "ALTER TABLE node_runtime_status ADD COLUMN landing_protocols_json TEXT NOT NULL DEFAULT '[]'",
            )
            .execute(&self.pool)
            .await?;
        }
        if !col_names.contains("tcp_state_json") {
            sqlx::query(
                "ALTER TABLE node_runtime_status ADD COLUMN tcp_state_json TEXT NOT NULL DEFAULT ''",
            )
            .execute(&self.pool)
            .await?;
        }
        if !col_names.contains("edge_status_json") {
            sqlx::query(
                "ALTER TABLE node_runtime_status ADD COLUMN edge_status_json TEXT NOT NULL DEFAULT ''",
            )
            .execute(&self.pool)
            .await?;
        }

        let node_cols = sqlx::query("PRAGMA table_info(nodes)")
            .fetch_all(&self.pool)
            .await?;
        let node_col_names: std::collections::HashSet<String> =
            node_cols.into_iter().map(|r| r.get::<String, _>("name")).collect();
        let added_ip_stack = !node_col_names.contains("ip_stack");
        for (col, ddl) in [
            (
                "ip_stack",
                "ALTER TABLE nodes ADD COLUMN ip_stack TEXT NOT NULL DEFAULT 'ipv4'",
            ),
            (
                "is_po_intranet",
                "ALTER TABLE nodes ADD COLUMN is_po_intranet INTEGER NOT NULL DEFAULT 0",
            ),
            (
                "proxy_protocol",
                "ALTER TABLE nodes ADD COLUMN proxy_protocol TEXT NOT NULL DEFAULT ''",
            ),
            (
                "proxy_host",
                "ALTER TABLE nodes ADD COLUMN proxy_host TEXT NOT NULL DEFAULT ''",
            ),
            ("proxy_port", "ALTER TABLE nodes ADD COLUMN proxy_port INTEGER"),
            (
                "proxy_username",
                "ALTER TABLE nodes ADD COLUMN proxy_username TEXT NOT NULL DEFAULT ''",
            ),
            (
                "proxy_password",
                "ALTER TABLE nodes ADD COLUMN proxy_password TEXT NOT NULL DEFAULT ''",
            ),
            (
                "disable_terminal",
                "ALTER TABLE nodes ADD COLUMN disable_terminal INTEGER NOT NULL DEFAULT 0",
            ),
            (
                "traffic_quota_cycle",
                "ALTER TABLE nodes ADD COLUMN traffic_quota_cycle TEXT NOT NULL DEFAULT 'unlimited'",
            ),
            (
                "traffic_limit_bytes",
                "ALTER TABLE nodes ADD COLUMN traffic_limit_bytes INTEGER",
            ),
            (
                "traffic_count_mode",
                "ALTER TABLE nodes ADD COLUMN traffic_count_mode TEXT NOT NULL DEFAULT 'bidirectional'",
            ),
            (
                "traffic_reset_day",
                "ALTER TABLE nodes ADD COLUMN traffic_reset_day INTEGER NOT NULL DEFAULT 1",
            ),
            (
                "traffic_reset_month",
                "ALTER TABLE nodes ADD COLUMN traffic_reset_month INTEGER NOT NULL DEFAULT 1",
            ),
            (
                "blocked_protocols_json",
                "ALTER TABLE nodes ADD COLUMN blocked_protocols_json TEXT NOT NULL DEFAULT '[]'",
            ),
            (
                "country",
                "ALTER TABLE nodes ADD COLUMN country TEXT NOT NULL DEFAULT ''",
            ),
            (
                "landing_desired_protocols_json",
                "ALTER TABLE nodes ADD COLUMN landing_desired_protocols_json TEXT NOT NULL DEFAULT '[]'",
            ),
            (
                "tcp_tuning_json",
                "ALTER TABLE nodes ADD COLUMN tcp_tuning_json TEXT NOT NULL DEFAULT ''",
            ),
            (
                "edge_enabled",
                "ALTER TABLE nodes ADD COLUMN edge_enabled INTEGER NOT NULL DEFAULT 0",
            ),
            (
                "edge_region",
                "ALTER TABLE nodes ADD COLUMN edge_region TEXT",
            ),
            (
                "edge_http_port",
                "ALTER TABLE nodes ADD COLUMN edge_http_port INTEGER NOT NULL DEFAULT 80",
            ),
            (
                "edge_https_port",
                "ALTER TABLE nodes ADD COLUMN edge_https_port INTEGER NOT NULL DEFAULT 443",
            ),
        ] {
            if !node_col_names.contains(col) {
                sqlx::query(ddl).execute(&self.pool).await?;
            }
        }

        sqlx::query(
            r#"
            CREATE TABLE IF NOT EXISTS schema_migrations (
                name TEXT PRIMARY KEY,
                applied_at TEXT NOT NULL DEFAULT (datetime('now'))
            );
            "#,
        )
        .execute(&self.pool)
        .await?;

        {
            const DEFAULT_BLOCKED_PROTOCOLS_MIGRATION: &str =
                "20261213_default_exit_egress_blocked_protocols";
            const RELAX_DEFAULT_BLOCKED_PROTOCOLS_MIGRATION: &str =
                "20261213_relax_default_blocked_protocols_http_tls";
            let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
            let default_applied: Option<i64> =
                sqlx::query_scalar("SELECT 1 FROM schema_migrations WHERE name = ?")
                    .bind(DEFAULT_BLOCKED_PROTOCOLS_MIGRATION)
                    .fetch_optional(&mut *tx)
                    .await?;
            let relax_applied: Option<i64> =
                sqlx::query_scalar("SELECT 1 FROM schema_migrations WHERE name = ?")
                    .bind(RELAX_DEFAULT_BLOCKED_PROTOCOLS_MIGRATION)
                    .fetch_optional(&mut *tx)
                    .await?;
            let default_blocked_json = serde_json::to_string(&BlockedProtocol::DEFAULT_BLOCKED)
                .unwrap_or_else(|_| r#"["http","tls"]"#.to_string());
            if default_applied.is_none() {
                sqlx::query(
                    "UPDATE nodes SET blocked_protocols_json = ? \
                     WHERE role IN ('exit', 'egress') \
                       AND REPLACE(REPLACE(REPLACE(REPLACE(TRIM(blocked_protocols_json), ' ', ''), char(9), ''), char(10), ''), char(13), '') IN ('', '[]')",
                )
                .bind(&default_blocked_json)
                .execute(&mut *tx)
                .await?;
                sqlx::query("INSERT INTO schema_migrations (name) VALUES (?)")
                    .bind(DEFAULT_BLOCKED_PROTOCOLS_MIGRATION)
                    .execute(&mut *tx)
                    .await?;
                if relax_applied.is_none() {
                    sqlx::query("INSERT INTO schema_migrations (name) VALUES (?)")
                        .bind(RELAX_DEFAULT_BLOCKED_PROTOCOLS_MIGRATION)
                        .execute(&mut *tx)
                        .await?;
                }
            } else if relax_applied.is_none() {
                sqlx::query(
                    "UPDATE nodes SET blocked_protocols_json = ? \
                     WHERE role IN ('exit', 'egress') \
                       AND REPLACE(REPLACE(REPLACE(REPLACE(TRIM(blocked_protocols_json), ' ', ''), char(9), ''), char(10), ''), char(13), '') = '[\"socks\",\"fet\",\"http\",\"tls\"]'",
                )
                .bind(&default_blocked_json)
                .execute(&mut *tx)
                .await?;
                sqlx::query("INSERT INTO schema_migrations (name) VALUES (?)")
                    .bind(RELAX_DEFAULT_BLOCKED_PROTOCOLS_MIGRATION)
                    .execute(&mut *tx)
                    .await?;
            }
            tx.commit().await?;
        }

        {
            const BACKFILL_COUNTRY_MIGRATION: &str = "20261213_backfill_node_country";
            let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
            let applied: Option<i64> =
                sqlx::query_scalar("SELECT 1 FROM schema_migrations WHERE name = ?")
                    .bind(BACKFILL_COUNTRY_MIGRATION)
                    .fetch_optional(&mut *tx)
                    .await?;
            if applied.is_none() {
                let rows = sqlx::query(
                    "SELECT id, role, name, region, country FROM nodes WHERE TRIM(country) = ''",
                )
                .fetch_all(&mut *tx)
                .await?;
                for row in rows {
                    let id: i64 = row.get("id");
                    let role_str: String = row.get("role");
                    let name: String = row.get("name");
                    let region: String = row.get("region");
                    let inferred = infer_country_from_text(&region)
                        .or_else(|| infer_country_from_text(&name))
                        .or_else(|| (role_str == "entry").then_some("CN"));
                    if let Some(code) = inferred {
                        sqlx::query("UPDATE nodes SET country = ? WHERE id = ?")
                            .bind(code)
                            .bind(id)
                            .execute(&mut *tx)
                            .await?;
                    }
                }
                sqlx::query("INSERT INTO schema_migrations (name) VALUES (?)")
                    .bind(BACKFILL_COUNTRY_MIGRATION)
                    .execute(&mut *tx)
                    .await?;
            }
            tx.commit().await?;
        }

        if added_ip_stack {
            sqlx::query(
                "UPDATE nodes SET ip_stack = 'ipv6' \
                 WHERE ip_stack = 'ipv4' AND public_ip LIKE '%:%' AND (private_ip = '' OR private_ip LIKE '%:%')",
            )
            .execute(&self.pool)
            .await?;
        }

        let rule_cols = sqlx::query("PRAGMA table_info(rules)")
            .fetch_all(&self.pool)
            .await?;
        let rule_col_names: std::collections::HashSet<String> =
            rule_cols.into_iter().map(|r| r.get::<String, _>("name")).collect();
        for (col, ddl) in [
            (
                "rule_group",
                "ALTER TABLE rules ADD COLUMN rule_group TEXT NOT NULL DEFAULT 'other'",
            ),
            (
                "egress_node_id",
                "ALTER TABLE rules ADD COLUMN egress_node_id INTEGER REFERENCES nodes(id)",
            ),
            (
                "egress_port",
                "ALTER TABLE rules ADD COLUMN egress_port INTEGER",
            ),
            (
                "egress_outbound_ip",
                "ALTER TABLE rules ADD COLUMN egress_outbound_ip TEXT",
            ),
            (
                "egress_proxy_protocol",
                "ALTER TABLE rules ADD COLUMN egress_proxy_protocol INTEGER NOT NULL DEFAULT 0",
            ),
            (
                "entry_hops_json",
                "ALTER TABLE rules ADD COLUMN entry_hops_json TEXT NOT NULL DEFAULT ''",
            ),
            (
                "exit_hops_json",
                "ALTER TABLE rules ADD COLUMN exit_hops_json TEXT NOT NULL DEFAULT ''",
            ),
            (
                "ix_load_balance_strategy",
                "ALTER TABLE rules ADD COLUMN ix_load_balance_strategy TEXT NOT NULL DEFAULT 'first'",
            ),
            (
                "egress_stages_json",
                "ALTER TABLE rules ADD COLUMN egress_stages_json TEXT NOT NULL DEFAULT ''",
            ),
        ] {
            if !rule_col_names.contains(col) {
                sqlx::query(ddl).execute(&self.pool).await?;
            }
        }

        sqlx::query(
            r#"
            CREATE TABLE IF NOT EXISTS telegram_settings (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                enabled INTEGER NOT NULL DEFAULT 0,
                bot_token TEXT NOT NULL DEFAULT '',
                chat_id TEXT NOT NULL DEFAULT '',
                timezone_offset_hours INTEGER NOT NULL DEFAULT 8,
                schedule_enabled INTEGER NOT NULL DEFAULT 1,
                active_start_hour INTEGER NOT NULL DEFAULT 8,
                active_end_hour INTEGER NOT NULL DEFAULT 23,
                notify_offline INTEGER NOT NULL DEFAULT 1,
                notify_recovery INTEGER NOT NULL DEFAULT 1,
                offline_threshold_secs INTEGER NOT NULL DEFAULT 60,
                alert_cooldown_mins INTEGER NOT NULL DEFAULT 60,
                notify_listener_error INTEGER NOT NULL DEFAULT 1,
                notify_daily_report INTEGER NOT NULL DEFAULT 1,
                report_frequency TEXT NOT NULL DEFAULT 'daily',
                report_hour INTEGER NOT NULL DEFAULT 21,
                report_interval_hours INTEGER NOT NULL DEFAULT 12,
                report_times_json TEXT NOT NULL DEFAULT '["21:00"]',
                sent_report_slots_json TEXT NOT NULL DEFAULT '[]',
                last_report_total_bytes INTEGER,
                notify_traffic_spike INTEGER NOT NULL DEFAULT 0,
                traffic_spike_gb INTEGER NOT NULL DEFAULT 50,
                updated_at TEXT NOT NULL DEFAULT (datetime('now'))
            );
            "#,
        )
        .execute(&self.pool)
        .await?;

        let tg_cols = sqlx::query("PRAGMA table_info(telegram_settings)")
            .fetch_all(&self.pool)
            .await?;
        let tg_col_names: std::collections::HashSet<String> =
            tg_cols.into_iter().map(|r| r.get::<String, _>("name")).collect();
        for (col, ddl) in [
            (
                "report_times_json",
                "ALTER TABLE telegram_settings ADD COLUMN report_times_json TEXT NOT NULL DEFAULT '[]'",
            ),
            (
                "sent_report_slots_json",
                "ALTER TABLE telegram_settings ADD COLUMN sent_report_slots_json TEXT NOT NULL DEFAULT '[]'",
            ),
            (
                "last_report_total_bytes",
                "ALTER TABLE telegram_settings ADD COLUMN last_report_total_bytes INTEGER",
            ),
        ] {
            if !tg_col_names.contains(col) {
                sqlx::query(ddl).execute(&self.pool).await?;
            }
        }

        sqlx::query(
            r#"
            CREATE TABLE IF NOT EXISTS telegram_logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                event_type TEXT NOT NULL,
                status TEXT NOT NULL,
                summary TEXT NOT NULL,
                error TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL DEFAULT (datetime('now'))
            );
            "#,
        )
        .execute(&self.pool)
        .await?;

        sqlx::query(
            r#"
            CREATE TABLE IF NOT EXISTS node_traffic_cycles (
                node_id INTEGER NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
                cycle_key TEXT NOT NULL,
                cycle_start TEXT NOT NULL DEFAULT '',
                cycle_end TEXT NOT NULL DEFAULT '',
                rx_bytes INTEGER NOT NULL DEFAULT 0,
                tx_bytes INTEGER NOT NULL DEFAULT 0,
                offset_bytes INTEGER NOT NULL DEFAULT 0,
                source TEXT NOT NULL DEFAULT 'none',
                updated_at TEXT NOT NULL DEFAULT (datetime('now')),
                PRIMARY KEY (node_id, cycle_key)
            );
            "#,
        )
        .execute(&self.pool)
        .await?;

        sqlx::query(
            r#"
            CREATE TABLE IF NOT EXISTS acme_settings (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                provider TEXT NOT NULL DEFAULT 'dns_cf',
                default_sni TEXT NOT NULL DEFAULT '',
                default_wildcard INTEGER NOT NULL DEFAULT 0,
                credentials_json TEXT NOT NULL DEFAULT '{}',
                updated_at TEXT NOT NULL DEFAULT (datetime('now'))
            );
            "#,
        )
        .execute(&self.pool)
        .await?;

        sqlx::query(
            r#"
            CREATE TABLE IF NOT EXISTS ix_node_pairs (
                entry_node_id INTEGER NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
                exit_node_id INTEGER NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
                created_at TEXT NOT NULL DEFAULT (datetime('now')),
                PRIMARY KEY (entry_node_id, exit_node_id)
            );
            "#,
        )
        .execute(&self.pool)
        .await?;

        sqlx::query(
            r#"
            CREATE TABLE IF NOT EXISTS edge_certs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                domain TEXT NOT NULL UNIQUE,
                dns_provider TEXT NOT NULL DEFAULT 'dns_cf',
                cert_pem TEXT NOT NULL DEFAULT '',
                key_pem TEXT NOT NULL DEFAULT '',
                not_after TEXT,
                status TEXT NOT NULL DEFAULT 'pending',
                last_error TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL DEFAULT (datetime('now')),
                updated_at TEXT NOT NULL DEFAULT (datetime('now'))
            );
            "#,
        )
        .execute(&self.pool)
        .await?;

        sqlx::query(
            r#"
            CREATE TABLE IF NOT EXISTS edge_sites (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                enabled INTEGER NOT NULL DEFAULT 1,
                domains_json TEXT NOT NULL DEFAULT '[]',
                regions_json TEXT NOT NULL DEFAULT '[]',
                origin_url TEXT NOT NULL,
                origin_node_id INTEGER REFERENCES nodes(id) ON DELETE SET NULL,
                origin_host_header TEXT NOT NULL DEFAULT '',
                preserve_host INTEGER NOT NULL DEFAULT 0,
                origin_insecure_tls INTEGER NOT NULL DEFAULT 0,
                enable_https INTEGER NOT NULL DEFAULT 1,
                force_https INTEGER NOT NULL DEFAULT 1,
                enable_websocket INTEGER NOT NULL DEFAULT 1,
                basic_auth_enabled INTEGER NOT NULL DEFAULT 0,
                basic_auth_user TEXT NOT NULL DEFAULT '',
                basic_auth_pass TEXT NOT NULL DEFAULT '',
                dns_sync_enabled INTEGER NOT NULL DEFAULT 0,
                dns_sync_status TEXT NOT NULL DEFAULT 'off',
                dns_last_error TEXT NOT NULL DEFAULT '',
                dns_synced_ips_json TEXT NOT NULL DEFAULT '[]',
                cert_id INTEGER REFERENCES edge_certs(id) ON DELETE SET NULL,
                requests_total INTEGER NOT NULL DEFAULT 0,
                bytes_in_total INTEGER NOT NULL DEFAULT 0,
                bytes_out_total INTEGER NOT NULL DEFAULT 0,
                status_2xx_total INTEGER NOT NULL DEFAULT 0,
                status_4xx_total INTEGER NOT NULL DEFAULT 0,
                status_5xx_total INTEGER NOT NULL DEFAULT 0,
                waf_config_json TEXT NOT NULL DEFAULT '{}',
                waf_blocked_total INTEGER NOT NULL DEFAULT 0,
                waf_challenged_total INTEGER NOT NULL DEFAULT 0,
                waf_observed_total INTEGER NOT NULL DEFAULT 0,
                remark TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL DEFAULT (datetime('now')),
                updated_at TEXT NOT NULL DEFAULT (datetime('now'))
            );
            "#,
        )
        .execute(&self.pool)
        .await?;

        let edge_site_cols = sqlx::query("PRAGMA table_info(edge_sites)")
            .fetch_all(&self.pool)
            .await?;
        let edge_site_col_names: std::collections::HashSet<String> = edge_site_cols
            .into_iter()
            .map(|r| r.get::<String, _>("name"))
            .collect();
        for (col, ddl) in [
            (
                "waf_config_json",
                "ALTER TABLE edge_sites ADD COLUMN waf_config_json TEXT NOT NULL DEFAULT '{}'",
            ),
            (
                "waf_blocked_total",
                "ALTER TABLE edge_sites ADD COLUMN waf_blocked_total INTEGER NOT NULL DEFAULT 0",
            ),
            (
                "waf_challenged_total",
                "ALTER TABLE edge_sites ADD COLUMN waf_challenged_total INTEGER NOT NULL DEFAULT 0",
            ),
            (
                "waf_observed_total",
                "ALTER TABLE edge_sites ADD COLUMN waf_observed_total INTEGER NOT NULL DEFAULT 0",
            ),
        ] {
            if !edge_site_col_names.contains(col) {
                sqlx::query(ddl).execute(&self.pool).await?;
            }
        }

        sqlx::query(
            r#"
            CREATE TABLE IF NOT EXISTS edge_waf_events (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                site_id INTEGER NOT NULL REFERENCES edge_sites(id) ON DELETE CASCADE,
                node_id INTEGER NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
                client_ip TEXT NOT NULL DEFAULT '',
                host TEXT NOT NULL DEFAULT '',
                method TEXT NOT NULL DEFAULT '',
                path TEXT NOT NULL DEFAULT '',
                rule TEXT NOT NULL DEFAULT '',
                action TEXT NOT NULL DEFAULT '',
                status INTEGER NOT NULL DEFAULT 0,
                user_agent TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL DEFAULT (datetime('now'))
            );
            "#,
        )
        .execute(&self.pool)
        .await?;

        sqlx::query(
            "CREATE INDEX IF NOT EXISTS idx_edge_waf_events_site_id ON edge_waf_events(site_id, id DESC)",
        )
        .execute(&self.pool)
        .await?;

        Ok(())
    }

    pub async fn get_admin_settings(&self) -> Result<Option<(String, String)>, sqlx::Error> {
        let row = sqlx::query("SELECT password_hash, jwt_secret FROM admin_settings WHERE id = 1")
            .fetch_optional(&self.pool)
            .await?;
        Ok(row.map(|r| (r.get("password_hash"), r.get("jwt_secret"))))
    }

    pub async fn insert_admin_settings(
        &self,
        password_hash: &str,
        jwt_secret: &str,
    ) -> Result<(), sqlx::Error> {
        sqlx::query("INSERT INTO admin_settings (id, password_hash, jwt_secret) VALUES (1, ?, ?)")
            .bind(password_hash)
            .bind(jwt_secret)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    pub async fn update_admin_password(&self, password_hash: &str) -> Result<(), sqlx::Error> {
        sqlx::query(
            "UPDATE admin_settings SET password_hash = ?, updated_at = datetime('now') WHERE id = 1",
        )
        .bind(password_hash)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    pub async fn list_nodes(&self) -> Result<Vec<Node>, sqlx::Error> {
        let sql = format!("SELECT {NODE_SELECT_COLS} FROM nodes ORDER BY id ASC");
        let rows = sqlx::query(&sql).fetch_all(&self.pool).await?;
        Ok(rows.into_iter().map(row_to_node).collect())
    }

    pub async fn get_node(&self, id: i64) -> Result<Option<Node>, sqlx::Error> {
        let sql = format!("SELECT {NODE_SELECT_COLS} FROM nodes WHERE id = ?");
        let row = sqlx::query(&sql)
            .bind(id)
            .fetch_optional(&self.pool)
            .await?;
        Ok(row.map(row_to_node))
    }

    pub async fn find_node_by_token(&self, token: &str) -> Result<Option<Node>, sqlx::Error> {
        let sql = format!("SELECT {NODE_SELECT_COLS} FROM nodes WHERE token = ?");
        let row = sqlx::query(&sql)
            .bind(token)
            .fetch_optional(&self.pool)
            .await?;
        Ok(row.map(row_to_node))
    }

    pub async fn create_node(&self, req: &CreateNodeRequest, token: &str) -> Result<Node, sqlx::Error> {
        let normalized_blocked =
            BlockedProtocol::normalize_for_role(req.role, req.blocked_protocols.as_deref());
        let blocked_json =
            serde_json::to_string(&normalized_blocked).unwrap_or_else(|_| "[]".to_string());
        let normalized_country = normalize_node_country(req.role, req.country.as_deref());
        let desired_json = if req.role.supports_landing_protocols() {
            serde_json::to_string(&req.landing_desired_protocols)
                .unwrap_or_else(|_| "[]".to_string())
        } else {
            "[]".to_string()
        };
        let tcp_tuning_json = req
            .tcp_tuning
            .as_ref()
            .and_then(|cfg| serde_json::to_string(cfg).ok())
            .unwrap_or_default();
        let edge_http_port = if req.edge_http_port == 0 {
            80
        } else {
            req.edge_http_port
        };
        let edge_https_port = if req.edge_https_port == 0 {
            443
        } else {
            req.edge_https_port
        };
        let edge_region_str = req.edge_region.map(|r| r.as_str().to_string());
        let res = sqlx::query(
            "INSERT INTO nodes (name, role, ip_stack, token, public_ip, private_ip, region, country, line_tag, port_range, remark, \
             is_po_intranet, proxy_protocol, proxy_host, proxy_port, proxy_username, proxy_password, disable_terminal, \
             traffic_quota_cycle, traffic_limit_bytes, traffic_count_mode, traffic_reset_day, traffic_reset_month, blocked_protocols_json, landing_desired_protocols_json, tcp_tuning_json, \
             edge_enabled, edge_region, edge_http_port, edge_https_port) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(req.name.trim())
        .bind(req.role.as_str())
        .bind(req.ip_stack.as_str())
        .bind(token)
        .bind(req.public_ip.trim())
        .bind(req.private_ip.trim())
        .bind(req.region.trim())
        .bind(&normalized_country)
        .bind(req.line_tag.trim())
        .bind(req.port_range.trim())
        .bind(req.remark.trim())
        .bind(if req.is_po_intranet { 1i64 } else { 0i64 })
        .bind(req.proxy_protocol.trim())
        .bind(req.proxy_host.trim())
        .bind(req.proxy_port.map(|p| p as i64))
        .bind(req.proxy_username.trim())
        .bind(&req.proxy_password)
        .bind(if req.disable_terminal { 1i64 } else { 0i64 })
        .bind(req.traffic_quota_cycle.as_str())
        .bind(req.traffic_limit_bytes)
        .bind(req.traffic_count_mode.as_str())
        .bind(req.traffic_reset_day.clamp(1, 31) as i64)
        .bind(req.traffic_reset_month.clamp(1, 12) as i64)
        .bind(&blocked_json)
        .bind(&desired_json)
        .bind(&tcp_tuning_json)
        .bind(if req.edge_enabled { 1i64 } else { 0i64 })
        .bind(edge_region_str.as_deref())
        .bind(edge_http_port as i64)
        .bind(edge_https_port as i64)
        .execute(&self.pool)
        .await?;
        let id = res.last_insert_rowid();
        Ok(self.get_node(id).await?.expect("inserted node exists"))
    }

    pub async fn update_node_record(&self, node: &Node) -> Result<bool, sqlx::Error> {
        let normalized_blocked =
            BlockedProtocol::normalize_for_role(node.role, Some(&node.blocked_protocols));
        let blocked_json =
            serde_json::to_string(&normalized_blocked).unwrap_or_else(|_| "[]".to_string());
        let desired_json = if node.role.supports_landing_protocols() {
            serde_json::to_string(&node.landing_desired_protocols)
                .unwrap_or_else(|_| "[]".to_string())
        } else {
            "[]".to_string()
        };
        let tcp_tuning_json = node
            .tcp_tuning
            .as_ref()
            .and_then(|cfg| serde_json::to_string(cfg).ok())
            .unwrap_or_default();
        let edge_http_port = if node.edge_http_port == 0 {
            80
        } else {
            node.edge_http_port
        };
        let edge_https_port = if node.edge_https_port == 0 {
            443
        } else {
            node.edge_https_port
        };
        let edge_region_str = node.edge_region.map(|r| r.as_str().to_string());
        let res = sqlx::query(
            "UPDATE nodes SET name = ?, role = ?, ip_stack = ?, public_ip = ?, private_ip = ?, region = ?, country = ?, line_tag = ?, \
             port_range = ?, remark = ?, is_po_intranet = ?, proxy_protocol = ?, proxy_host = ?, proxy_port = ?, \
             proxy_username = ?, proxy_password = ?, disable_terminal = ?, \
             traffic_quota_cycle = ?, traffic_limit_bytes = ?, traffic_count_mode = ?, \
             traffic_reset_day = ?, traffic_reset_month = ?, blocked_protocols_json = ?, landing_desired_protocols_json = ?, tcp_tuning_json = ?, \
             edge_enabled = ?, edge_region = ?, edge_http_port = ?, edge_https_port = ? WHERE id = ?",
        )
        .bind(&node.name)
        .bind(node.role.as_str())
        .bind(node.ip_stack.as_str())
        .bind(&node.public_ip)
        .bind(&node.private_ip)
        .bind(&node.region)
        .bind(&node.country)
        .bind(&node.line_tag)
        .bind(&node.port_range)
        .bind(&node.remark)
        .bind(if node.is_po_intranet { 1i64 } else { 0i64 })
        .bind(&node.proxy_protocol)
        .bind(&node.proxy_host)
        .bind(node.proxy_port.map(|p| p as i64))
        .bind(&node.proxy_username)
        .bind(&node.proxy_password)
        .bind(if node.disable_terminal { 1i64 } else { 0i64 })
        .bind(node.traffic_quota_cycle.as_str())
        .bind(node.traffic_limit_bytes)
        .bind(node.traffic_count_mode.as_str())
        .bind(node.traffic_reset_day.clamp(1, 31) as i64)
        .bind(node.traffic_reset_month.clamp(1, 12) as i64)
        .bind(&blocked_json)
        .bind(&desired_json)
        .bind(&tcp_tuning_json)
        .bind(if node.edge_enabled { 1i64 } else { 0i64 })
        .bind(edge_region_str.as_deref())
        .bind(edge_http_port as i64)
        .bind(edge_https_port as i64)
        .bind(node.id)
        .execute(&self.pool)
        .await?;

        Ok(res.rows_affected() > 0)
    }

    pub async fn update_node_tcp_tuning(
        &self,
        id: i64,
        tuning: &TcpTuningConfig,
    ) -> Result<bool, sqlx::Error> {
        let json_str = serde_json::to_string(tuning).unwrap_or_default();
        let res = sqlx::query("UPDATE nodes SET tcp_tuning_json = ? WHERE id = ?")
            .bind(&json_str)
            .bind(id)
            .execute(&self.pool)
            .await?;
        Ok(res.rows_affected() > 0)
    }

    pub async fn update_node_edge_config(
        &self,
        id: i64,
        edge_enabled: bool,
        edge_region: Option<EdgeRegion>,
        edge_http_port: u16,
        edge_https_port: u16,
    ) -> Result<bool, sqlx::Error> {
        let http_port = if edge_http_port == 0 { 80 } else { edge_http_port };
        let https_port = if edge_https_port == 0 { 443 } else { edge_https_port };
        let region_str = edge_region.map(|r| r.as_str().to_string());
        let res = sqlx::query(
            "UPDATE nodes SET edge_enabled = ?, edge_region = ?, edge_http_port = ?, edge_https_port = ? WHERE id = ?",
        )
        .bind(if edge_enabled { 1i64 } else { 0i64 })
        .bind(region_str.as_deref())
        .bind(http_port as i64)
        .bind(https_port as i64)
        .bind(id)
        .execute(&self.pool)
        .await?;
        Ok(res.rows_affected() > 0)
    }

    pub async fn clear_node_landing_desired_protocols(&self, id: i64) -> Result<(), sqlx::Error> {
        sqlx::query("UPDATE nodes SET landing_desired_protocols_json = '[]' WHERE id = ?")
            .bind(id)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    pub async fn rotate_node_token(&self, id: i64, new_token: &str) -> Result<bool, sqlx::Error> {
        let res = sqlx::query("UPDATE nodes SET token = ? WHERE id = ?")
            .bind(new_token)
            .bind(id)
            .execute(&self.pool)
            .await?;
        Ok(res.rows_affected() > 0)
    }

    pub async fn count_rules_referencing_node(&self, node_id: i64) -> Result<i64, sqlx::Error> {
        let rules = self.list_rules().await?;
        let cnt = rules
            .iter()
            .filter(|r| r.referenced_node_ids().contains(&node_id))
            .count();
        Ok(cnt as i64)
    }

    pub async fn delete_node(&self, id: i64) -> Result<bool, sqlx::Error> {
        let mut tx = self.pool.begin().await?;
        sqlx::query("DELETE FROM ix_node_pairs WHERE entry_node_id = ? OR exit_node_id = ?")
            .bind(id)
            .bind(id)
            .execute(&mut *tx)
            .await?;
        let res = sqlx::query("DELETE FROM nodes WHERE id = ?")
            .bind(id)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(res.rows_affected() > 0)
    }

    pub async fn list_ix_pairs(&self) -> Result<Vec<IxNodePair>, sqlx::Error> {
        let rows = sqlx::query(
            "SELECT entry_node_id, exit_node_id FROM ix_node_pairs \
             ORDER BY entry_node_id ASC, exit_node_id ASC",
        )
        .fetch_all(&self.pool)
        .await?;
        Ok(rows
            .into_iter()
            .map(|r| IxNodePair {
                entry_node_id: r.get("entry_node_id"),
                exit_node_id: r.get("exit_node_id"),
            })
            .collect())
    }

    pub async fn replace_all_ix_pairs(
        &self,
        pairs: &[IxNodePair],
    ) -> Result<Vec<IxNodePair>, sqlx::Error> {
        let mut unique: Vec<IxNodePair> = pairs.to_vec();
        unique.sort();
        unique.dedup();
        let mut tx = self.pool.begin().await?;
        sqlx::query("DELETE FROM ix_node_pairs")
            .execute(&mut *tx)
            .await?;
        for pair in &unique {
            sqlx::query(
                "INSERT OR IGNORE INTO ix_node_pairs (entry_node_id, exit_node_id) VALUES (?, ?)",
            )
            .bind(pair.entry_node_id)
            .bind(pair.exit_node_id)
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
        Ok(unique)
    }

    pub async fn set_node_ix_pairs(
        &self,
        node_id: i64,
        role: NodeRole,
        target_ids: &[i64],
    ) -> Result<(), sqlx::Error> {
        let mut unique: Vec<i64> = target_ids
            .iter()
            .copied()
            .filter(|&tid| tid != node_id)
            .collect();
        unique.sort_unstable();
        unique.dedup();

        let mut tx = self.pool.begin().await?;
        match role {
            NodeRole::Entry => {
                sqlx::query("DELETE FROM ix_node_pairs WHERE entry_node_id = ?")
                    .bind(node_id)
                    .execute(&mut *tx)
                    .await?;
                for exit_id in unique {
                    sqlx::query(
                        "INSERT OR IGNORE INTO ix_node_pairs (entry_node_id, exit_node_id) VALUES (?, ?)",
                    )
                    .bind(node_id)
                    .bind(exit_id)
                    .execute(&mut *tx)
                    .await?;
                }
            }
            NodeRole::Exit => {
                sqlx::query("DELETE FROM ix_node_pairs WHERE exit_node_id = ?")
                    .bind(node_id)
                    .execute(&mut *tx)
                    .await?;
                for entry_id in unique {
                    sqlx::query(
                        "INSERT OR IGNORE INTO ix_node_pairs (entry_node_id, exit_node_id) VALUES (?, ?)",
                    )
                    .bind(entry_id)
                    .bind(node_id)
                    .execute(&mut *tx)
                    .await?;
                }
            }
            _ => {
                sqlx::query("DELETE FROM ix_node_pairs WHERE entry_node_id = ? OR exit_node_id = ?")
                    .bind(node_id)
                    .bind(node_id)
                    .execute(&mut *tx)
                    .await?;
            }
        }
        tx.commit().await?;
        Ok(())
    }

    pub async fn clear_invalid_ix_pairs_for_node(
        &self,
        node_id: i64,
        role: NodeRole,
    ) -> Result<(), sqlx::Error> {
        match role {
            NodeRole::Entry => {
                sqlx::query("DELETE FROM ix_node_pairs WHERE exit_node_id = ?")
                    .bind(node_id)
                    .execute(&self.pool)
                    .await?;
            }
            NodeRole::Exit => {
                sqlx::query("DELETE FROM ix_node_pairs WHERE entry_node_id = ?")
                    .bind(node_id)
                    .execute(&self.pool)
                    .await?;
            }
            _ => {
                sqlx::query("DELETE FROM ix_node_pairs WHERE entry_node_id = ? OR exit_node_id = ?")
                    .bind(node_id)
                    .bind(node_id)
                    .execute(&self.pool)
                    .await?;
            }
        }
        Ok(())
    }

    pub async fn list_rules(&self) -> Result<Vec<ForwardRule>, sqlx::Error> {
        let sql = format!("SELECT {RULE_SELECT_COLS} FROM rules ORDER BY id ASC");
        let rows = sqlx::query(&sql).fetch_all(&self.pool).await?;
        Ok(rows.into_iter().map(row_to_rule).collect())
    }

    pub async fn get_rule(&self, id: i64) -> Result<Option<ForwardRule>, sqlx::Error> {
        let sql = format!("SELECT {RULE_SELECT_COLS} FROM rules WHERE id = ?");
        let row = sqlx::query(&sql)
            .bind(id)
            .fetch_optional(&self.pool)
            .await?;
        Ok(row.map(row_to_rule))
    }

    pub async fn create_rule(
        &self,
        req: &CreateRuleRequest,
        listen_port: u16,
        ix_port: Option<u16>,
        egress_port: Option<u16>,
    ) -> Result<ForwardRule, sqlx::Error> {
        let (entry_hops_json, exit_hops_json, egress_stages_json) =
            serialize_rule_hops_for_create(req, listen_port, ix_port, egress_port);
        let targets_json = serde_json::to_string(&req.targets).unwrap_or_else(|_| "[]".into());
        let res = sqlx::query(
            "INSERT INTO rules (name, enabled, mode, protocol, entry_node_id, listen_port, entry_outbound_ip, \
             exit_node_id, ix_port, exit_outbound_ip, egress_node_id, egress_port, egress_outbound_ip, \
             egress_proxy_protocol, entry_hops_json, exit_hops_json, ix_load_balance_strategy, egress_stages_json, \
             targets_json, load_balance_strategy, proxy_protocol_send, ix_proxy_protocol, rule_group, remark) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(req.name.trim())
        .bind(if req.enabled { 1i64 } else { 0i64 })
        .bind(req.mode.as_str())
        .bind(req.protocol.as_str())
        .bind(req.entry_node_id)
        .bind(listen_port as i64)
        .bind(normalize_opt_ip(&req.entry_outbound_ip))
        .bind(req.exit_node_id)
        .bind(ix_port.map(|p| p as i64))
        .bind(normalize_opt_ip(&req.exit_outbound_ip))
        .bind(req.egress_node_id)
        .bind(egress_port.map(|p| p as i64))
        .bind(normalize_opt_ip(&req.egress_outbound_ip))
        .bind(if req.egress_proxy_protocol { 1i64 } else { 0i64 })
        .bind(&entry_hops_json)
        .bind(&exit_hops_json)
        .bind(req.ix_load_balance_strategy.as_str())
        .bind(&egress_stages_json)
        .bind(&targets_json)
        .bind(req.load_balance_strategy.as_str())
        .bind(req.proxy_protocol_send.as_str())
        .bind(if req.ix_proxy_protocol { 1i64 } else { 0i64 })
        .bind(req.rule_group.as_str())
        .bind(req.remark.trim())
        .execute(&self.pool)
        .await?;
        let id = res.last_insert_rowid();
        Ok(self.get_rule(id).await?.expect("inserted rule exists"))
    }

    pub async fn apply_batch_rule_creates(
        &self,
        items: &[(CreateRuleRequest, u16, Option<u16>, Option<u16>)],
    ) -> Result<Vec<ForwardRule>, sqlx::Error> {
        if items.is_empty() {
            return Ok(Vec::new());
        }
        let mut tx = self.pool.begin().await?;
        let mut ids = Vec::with_capacity(items.len());
        for (req, listen_port, ix_port, egress_port) in items {
            let (entry_hops_json, exit_hops_json, egress_stages_json) =
                serialize_rule_hops_for_create(req, *listen_port, *ix_port, *egress_port);
            let targets_json = serde_json::to_string(&req.targets).unwrap_or_else(|_| "[]".into());
            let res = sqlx::query(
                "INSERT INTO rules (name, enabled, mode, protocol, entry_node_id, listen_port, entry_outbound_ip, \
                 exit_node_id, ix_port, exit_outbound_ip, egress_node_id, egress_port, egress_outbound_ip, \
                 egress_proxy_protocol, entry_hops_json, exit_hops_json, ix_load_balance_strategy, egress_stages_json, \
                 targets_json, load_balance_strategy, proxy_protocol_send, ix_proxy_protocol, rule_group, remark) \
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .bind(req.name.trim())
            .bind(if req.enabled { 1i64 } else { 0i64 })
            .bind(req.mode.as_str())
            .bind(req.protocol.as_str())
            .bind(req.entry_node_id)
            .bind(*listen_port as i64)
            .bind(normalize_opt_ip(&req.entry_outbound_ip))
            .bind(req.exit_node_id)
            .bind(ix_port.map(|p| p as i64))
            .bind(normalize_opt_ip(&req.exit_outbound_ip))
            .bind(req.egress_node_id)
            .bind(egress_port.map(|p| p as i64))
            .bind(normalize_opt_ip(&req.egress_outbound_ip))
            .bind(if req.egress_proxy_protocol { 1i64 } else { 0i64 })
            .bind(&entry_hops_json)
            .bind(&exit_hops_json)
            .bind(req.ix_load_balance_strategy.as_str())
            .bind(&egress_stages_json)
            .bind(&targets_json)
            .bind(req.load_balance_strategy.as_str())
            .bind(req.proxy_protocol_send.as_str())
            .bind(if req.ix_proxy_protocol { 1i64 } else { 0i64 })
            .bind(req.rule_group.as_str())
            .bind(req.remark.trim())
            .execute(&mut *tx)
            .await?;
            ids.push(res.last_insert_rowid());
        }
        tx.commit().await?;

        let all = self.list_rules().await?;
        let id_set: std::collections::HashSet<i64> = ids.into_iter().collect();
        Ok(all.into_iter().filter(|r| id_set.contains(&r.id)).collect())
    }

    pub async fn update_rule_record(&self, rule: &ForwardRule) -> Result<(), sqlx::Error> {
        let (entry_hops_json, exit_hops_json, egress_stages_json) =
            serialize_rule_hops_for_rule(rule);
        let targets_json = serde_json::to_string(&rule.targets).unwrap_or_else(|_| "[]".into());
        sqlx::query(
            "UPDATE rules SET name = ?, enabled = ?, mode = ?, protocol = ?, entry_node_id = ?, listen_port = ?, \
             entry_outbound_ip = ?, exit_node_id = ?, ix_port = ?, exit_outbound_ip = ?, \
             egress_node_id = ?, egress_port = ?, egress_outbound_ip = ?, egress_proxy_protocol = ?, \
             entry_hops_json = ?, exit_hops_json = ?, ix_load_balance_strategy = ?, egress_stages_json = ?, \
             targets_json = ?, load_balance_strategy = ?, proxy_protocol_send = ?, ix_proxy_protocol = ?, \
             rule_group = ?, remark = ? WHERE id = ?",
        )
        .bind(&rule.name)
        .bind(if rule.enabled { 1i64 } else { 0i64 })
        .bind(rule.mode.as_str())
        .bind(rule.protocol.as_str())
        .bind(rule.entry_node_id)
        .bind(rule.listen_port as i64)
        .bind(&rule.entry_outbound_ip)
        .bind(rule.exit_node_id)
        .bind(rule.ix_port.map(|p| p as i64))
        .bind(&rule.exit_outbound_ip)
        .bind(rule.egress_node_id)
        .bind(rule.egress_port.map(|p| p as i64))
        .bind(&rule.egress_outbound_ip)
        .bind(if rule.egress_proxy_protocol { 1i64 } else { 0i64 })
        .bind(&entry_hops_json)
        .bind(&exit_hops_json)
        .bind(rule.ix_load_balance_strategy.as_str())
        .bind(&egress_stages_json)
        .bind(&targets_json)
        .bind(rule.load_balance_strategy.as_str())
        .bind(rule.proxy_protocol_send.as_str())
        .bind(if rule.ix_proxy_protocol { 1i64 } else { 0i64 })
        .bind(rule.rule_group.as_str())
        .bind(&rule.remark)
        .bind(rule.id)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    pub async fn apply_batch_rule_updates(&self, rules: &[ForwardRule]) -> Result<(), sqlx::Error> {
        if rules.is_empty() {
            return Ok(());
        }
        let mut tx = self.pool.begin().await?;
        for rule in rules {
            let (entry_hops_json, exit_hops_json, egress_stages_json) =
                serialize_rule_hops_for_rule(rule);
            let targets_json = serde_json::to_string(&rule.targets).unwrap_or_else(|_| "[]".into());
            sqlx::query(
                "UPDATE rules SET name = ?, enabled = ?, mode = ?, protocol = ?, entry_node_id = ?, listen_port = ?, \
                 entry_outbound_ip = ?, exit_node_id = ?, ix_port = ?, exit_outbound_ip = ?, \
                 egress_node_id = ?, egress_port = ?, egress_outbound_ip = ?, egress_proxy_protocol = ?, \
                 entry_hops_json = ?, exit_hops_json = ?, ix_load_balance_strategy = ?, egress_stages_json = ?, \
                 targets_json = ?, load_balance_strategy = ?, proxy_protocol_send = ?, ix_proxy_protocol = ?, \
                 rule_group = ?, remark = ? WHERE id = ?",
            )
            .bind(&rule.name)
            .bind(if rule.enabled { 1i64 } else { 0i64 })
            .bind(rule.mode.as_str())
            .bind(rule.protocol.as_str())
            .bind(rule.entry_node_id)
            .bind(rule.listen_port as i64)
            .bind(&rule.entry_outbound_ip)
            .bind(rule.exit_node_id)
            .bind(rule.ix_port.map(|p| p as i64))
            .bind(&rule.exit_outbound_ip)
            .bind(rule.egress_node_id)
            .bind(rule.egress_port.map(|p| p as i64))
            .bind(&rule.egress_outbound_ip)
            .bind(if rule.egress_proxy_protocol { 1i64 } else { 0i64 })
            .bind(&entry_hops_json)
            .bind(&exit_hops_json)
            .bind(rule.ix_load_balance_strategy.as_str())
            .bind(&egress_stages_json)
            .bind(&targets_json)
            .bind(rule.load_balance_strategy.as_str())
            .bind(rule.proxy_protocol_send.as_str())
            .bind(if rule.ix_proxy_protocol { 1i64 } else { 0i64 })
            .bind(rule.rule_group.as_str())
            .bind(&rule.remark)
            .bind(rule.id)
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
        Ok(())
    }

    pub async fn apply_batch_rule_deletes(&self, ids: &[i64]) -> Result<usize, sqlx::Error> {
        if ids.is_empty() {
            return Ok(0);
        }
        let mut tx = self.pool.begin().await?;
        let mut deleted = 0usize;
        for &id in ids {
            let res = sqlx::query("DELETE FROM rules WHERE id = ?")
                .bind(id)
                .execute(&mut *tx)
                .await?;
            if res.rows_affected() > 0 {
                deleted += 1;
            }
        }
        tx.commit().await?;
        Ok(deleted)
    }

    pub async fn toggle_rule(&self, id: i64) -> Result<Option<ForwardRule>, sqlx::Error> {
        let Some(mut rule) = self.get_rule(id).await? else {
            return Ok(None);
        };
        rule.enabled = !rule.enabled;
        sqlx::query("UPDATE rules SET enabled = ? WHERE id = ?")
            .bind(if rule.enabled { 1i64 } else { 0i64 })
            .bind(id)
            .execute(&self.pool)
            .await?;
        Ok(Some(rule))
    }

    pub async fn delete_rule(&self, id: i64) -> Result<bool, sqlx::Error> {
        let res = sqlx::query("DELETE FROM rules WHERE id = ?")
            .bind(id)
            .execute(&self.pool)
            .await?;
        Ok(res.rows_affected() > 0)
    }

    pub async fn upsert_node_status(
        &self,
        node_id: i64,
        report: &NodeStatusReport,
    ) -> Result<(), sqlx::Error> {
        let now = Utc::now().to_rfc3339();
        let filtered_interfaces = filter_displayable_interfaces(report.interfaces.iter().cloned());
        let interfaces_json =
            serde_json::to_string(&filtered_interfaces).unwrap_or_else(|_| "[]".into());
        let errors_json =
            serde_json::to_string(&report.listener_errors).unwrap_or_else(|_| "[]".into());
        let occupied_tcp_json =
            serde_json::to_string(&report.occupied_tcp_ports).unwrap_or_else(|_| "[]".into());
        let occupied_udp_json =
            serde_json::to_string(&report.occupied_udp_ports).unwrap_or_else(|_| "[]".into());
        let landing_json =
            serde_json::to_string(&report.landing_protocols).unwrap_or_else(|_| "[]".into());
        let tcp_state_json = report
            .tcp_state
            .as_ref()
            .and_then(|s| serde_json::to_string(s).ok())
            .unwrap_or_default();
        let edge_status_json = report
            .edge_status
            .as_ref()
            .map(|st| {
                let mut stripped = st.clone();
                stripped.site_deltas.clear();
                stripped.waf_events.clear();
                serde_json::to_string(&stripped).unwrap_or_default()
            })
            .unwrap_or_default();

        sqlx::query(
            r#"
            INSERT INTO node_runtime_status
                (node_id, last_seen, node_version, cpu_usage, mem_usage, active_connections, uptime_secs, interfaces_json, listener_errors_json, occupied_tcp_ports_json, occupied_udp_ports_json, terminal_disabled, applied_revision, landing_protocols_json, tcp_state_json, edge_status_json)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(node_id) DO UPDATE SET
                last_seen = excluded.last_seen,
                node_version = excluded.node_version,
                cpu_usage = excluded.cpu_usage,
                mem_usage = excluded.mem_usage,
                active_connections = excluded.active_connections,
                uptime_secs = excluded.uptime_secs,
                interfaces_json = excluded.interfaces_json,
                listener_errors_json = excluded.listener_errors_json,
                occupied_tcp_ports_json = excluded.occupied_tcp_ports_json,
                occupied_udp_ports_json = excluded.occupied_udp_ports_json,
                terminal_disabled = excluded.terminal_disabled,
                applied_revision = excluded.applied_revision,
                landing_protocols_json = excluded.landing_protocols_json,
                tcp_state_json = CASE
                    WHEN excluded.tcp_state_json != '' THEN excluded.tcp_state_json
                    ELSE node_runtime_status.tcp_state_json
                END,
                edge_status_json = excluded.edge_status_json
            "#,
        )
        .bind(node_id)
        .bind(&now)
        .bind(&report.node_version)
        .bind(report.cpu_usage as f64)
        .bind(report.mem_usage as f64)
        .bind(report.active_connections as i64)
        .bind(report.uptime_secs as i64)
        .bind(&interfaces_json)
        .bind(&errors_json)
        .bind(&occupied_tcp_json)
        .bind(&occupied_udp_json)
        .bind(if report.terminal_disabled { 1i64 } else { 0i64 })
        .bind(report.applied_revision.map(|r| r as i64))
        .bind(&landing_json)
        .bind(&tcp_state_json)
        .bind(&edge_status_json)
        .execute(&self.pool)
        .await?;

        if let Some(edge_status) = report.edge_status.as_ref() {
            if !edge_status.site_deltas.is_empty() {
                self.record_edge_site_deltas(&edge_status.site_deltas).await?;
            }
            if !edge_status.waf_events.is_empty() {
                self.insert_edge_waf_events(node_id, &edge_status.waf_events)
                    .await?;
            }
        }

        Ok(())
    }

    pub async fn update_node_tcp_state(
        &self,
        node_id: i64,
        tcp_state: &NodeTcpState,
    ) -> Result<(), sqlx::Error> {
        let json_str = serde_json::to_string(tcp_state).unwrap_or_default();
        sqlx::query("UPDATE node_runtime_status SET tcp_state_json = ? WHERE node_id = ?")
            .bind(&json_str)
            .bind(node_id)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    pub async fn update_node_landing_summaries(
        &self,
        node_id: i64,
        summaries: &[LandingProtocolSummary],
    ) -> Result<(), sqlx::Error> {
        let landing_json = serde_json::to_string(summaries).unwrap_or_else(|_| "[]".into());
        sqlx::query("UPDATE node_runtime_status SET landing_protocols_json = ? WHERE node_id = ?")
            .bind(&landing_json)
            .bind(node_id)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    pub async fn is_node_runtime_terminal_disabled(&self, node_id: i64) -> Result<bool, sqlx::Error> {
        let row = sqlx::query(
            "SELECT terminal_disabled FROM node_runtime_status WHERE node_id = ?",
        )
        .bind(node_id)
        .fetch_optional(&self.pool)
        .await?;
        Ok(row.is_some_and(|r| r.get::<i64, _>("terminal_disabled") != 0))
    }

    pub async fn get_node_version(&self, node_id: i64) -> Result<Option<String>, sqlx::Error> {
        let row = sqlx::query(
            "SELECT node_version FROM node_runtime_status WHERE node_id = ?",
        )
        .bind(node_id)
        .fetch_optional(&self.pool)
        .await?;
        Ok(row.map(|r| r.get::<String, _>("node_version")))
    }

    pub async fn get_node_occupied_ports(
        &self,
        node_id: i64,
    ) -> Result<(Vec<u16>, Vec<u16>), sqlx::Error> {
        let row = sqlx::query(
            "SELECT occupied_tcp_ports_json, occupied_udp_ports_json FROM node_runtime_status WHERE node_id = ?",
        )
        .bind(node_id)
        .fetch_optional(&self.pool)
        .await?;
        let Some(row) = row else {
            return Ok((Vec::new(), Vec::new()));
        };
        let tcp: Vec<u16> =
            serde_json::from_str(row.get::<String, _>("occupied_tcp_ports_json").as_str())
                .unwrap_or_default();
        let udp: Vec<u16> =
            serde_json::from_str(row.get::<String, _>("occupied_udp_ports_json").as_str())
                .unwrap_or_default();
        Ok((tcp, udp))
    }

    /// Record traffic reported by `reporting_node_id`.
    /// Only attributes traffic when `reporting_node_id` belongs to `rule.effective_entry_hops()`
    /// so multi-hop rules do not double-count bytes across IX or Egress hops, while parallel
    /// entry listeners accurately accumulate all real ingress traffic.
    /// Returns only the deltas accepted for an entry rule so live telemetry tracks
    /// single-counted rule rates and aggregate history.
    pub async fn apply_traffic(
        &self,
        reporting_node_id: i64,
        deltas: &[TrafficDelta],
    ) -> Result<Vec<TrafficDelta>, sqlx::Error> {
        let mut applied = Vec::new();
        if deltas.is_empty() {
            return Ok(applied);
        }
        let mut entry_cache: std::collections::HashMap<i64, bool> =
            std::collections::HashMap::new();
        for d in deltas {
            if d.upload == 0 && d.download == 0 {
                continue;
            }
            let is_entry = if let Some(&cached) = entry_cache.get(&d.rule_id) {
                cached
            } else {
                let flag = self
                    .get_rule(d.rule_id)
                    .await?
                    .is_some_and(|r| r.is_entry_node(reporting_node_id));
                entry_cache.insert(d.rule_id, flag);
                flag
            };
            if !is_entry {
                continue;
            }
            let res = sqlx::query(
                "UPDATE rules SET upload_bytes = upload_bytes + ?, download_bytes = download_bytes + ? \
                 WHERE id = ?",
            )
            .bind(d.upload as i64)
            .bind(d.download as i64)
            .bind(d.rule_id)
            .execute(&self.pool)
            .await?;
            if res.rows_affected() > 0 {
                applied.push(d.clone());
            }
        }
        Ok(applied)
    }

    pub async fn get_timezone_offset_hours(&self) -> Result<i32, sqlx::Error> {
        let row = sqlx::query("SELECT timezone_offset_hours FROM telegram_settings WHERE id = 1")
            .fetch_optional(&self.pool)
            .await?;
        Ok(row
            .map(|r| r.get::<i64, _>("timezone_offset_hours") as i32)
            .unwrap_or(8))
    }

    pub async fn record_node_traffic_delta(
        &self,
        node: &Node,
        rx_delta: u64,
        tx_delta: u64,
        source: &str,
    ) -> Result<(), sqlx::Error> {
        let tz_offset = self.get_timezone_offset_hours().await.unwrap_or(8);
        let today = local_today(Utc::now(), tz_offset);
        self.record_node_traffic_delta_on_date(node, today, rx_delta, tx_delta, source)
            .await
    }

    pub async fn record_node_traffic_delta_on_date(
        &self,
        node: &Node,
        today: NaiveDate,
        rx_delta: u64,
        tx_delta: u64,
        source: &str,
    ) -> Result<(), sqlx::Error> {
        let window = compute_active_cycle(
            today,
            node.traffic_quota_cycle,
            node.traffic_reset_day,
            node.traffic_reset_month,
        );
        let cycle_start = window.cycle_start.unwrap_or_default();
        let cycle_end = window.cycle_end.unwrap_or_default();
        let rx_i64 = i64::try_from(rx_delta).unwrap_or(i64::MAX);
        let tx_i64 = i64::try_from(tx_delta).unwrap_or(i64::MAX);

        sqlx::query(
            r#"
            INSERT INTO node_traffic_cycles
                (node_id, cycle_key, cycle_start, cycle_end, rx_bytes, tx_bytes, offset_bytes, source, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, 0, ?, datetime('now'))
            ON CONFLICT(node_id, cycle_key) DO UPDATE SET
                cycle_start = excluded.cycle_start,
                cycle_end = excluded.cycle_end,
                rx_bytes = node_traffic_cycles.rx_bytes + excluded.rx_bytes,
                tx_bytes = node_traffic_cycles.tx_bytes + excluded.tx_bytes,
                source = CASE
                    WHEN excluded.source = 'nic' THEN 'nic'
                    WHEN node_traffic_cycles.source = 'nic' THEN 'nic'
                    ELSE excluded.source
                END,
                updated_at = datetime('now')
            "#,
        )
        .bind(node.id)
        .bind(&window.cycle_key)
        .bind(&cycle_start)
        .bind(&cycle_end)
        .bind(rx_i64)
        .bind(tx_i64)
        .bind(source)
        .execute(&self.pool)
        .await?;

        Ok(())
    }

    pub async fn set_node_cycle_used_bytes(
        &self,
        node: &Node,
        desired_used_bytes: i64,
    ) -> Result<(), sqlx::Error> {
        let tz_offset = self.get_timezone_offset_hours().await.unwrap_or(8);
        let today = local_today(Utc::now(), tz_offset);
        self.set_node_cycle_used_bytes_on_date(node, today, desired_used_bytes)
            .await
    }

    pub async fn set_node_cycle_used_bytes_on_date(
        &self,
        node: &Node,
        today: NaiveDate,
        desired_used_bytes: i64,
    ) -> Result<(), sqlx::Error> {
        let window = compute_active_cycle(
            today,
            node.traffic_quota_cycle,
            node.traffic_reset_day,
            node.traffic_reset_month,
        );
        let cycle_start = window.cycle_start.unwrap_or_default();
        let cycle_end = window.cycle_end.unwrap_or_default();
        let clamped_desired = desired_used_bytes.max(0);

        if clamped_desired == 0 {
            sqlx::query(
                r#"
                INSERT INTO node_traffic_cycles
                    (node_id, cycle_key, cycle_start, cycle_end, rx_bytes, tx_bytes, offset_bytes, source, updated_at)
                VALUES (?, ?, ?, ?, 0, 0, 0, 'manual', datetime('now'))
                ON CONFLICT(node_id, cycle_key) DO UPDATE SET
                    cycle_start = excluded.cycle_start,
                    cycle_end = excluded.cycle_end,
                    rx_bytes = 0,
                    tx_bytes = 0,
                    offset_bytes = 0,
                    updated_at = datetime('now')
                "#,
            )
            .bind(node.id)
            .bind(&window.cycle_key)
            .bind(&cycle_start)
            .bind(&cycle_end)
            .execute(&self.pool)
            .await?;
            return Ok(());
        }

        let existing = sqlx::query(
            "SELECT rx_bytes, tx_bytes FROM node_traffic_cycles WHERE node_id = ? AND cycle_key = ?",
        )
        .bind(node.id)
        .bind(&window.cycle_key)
        .fetch_optional(&self.pool)
        .await?;

        let (rx_bytes, tx_bytes) = match existing {
            Some(r) => (r.get::<i64, _>("rx_bytes"), r.get::<i64, _>("tx_bytes")),
            None => (0, 0),
        };
        let raw_base = compute_counted_bytes(node.traffic_count_mode, rx_bytes, tx_bytes, 0);
        let offset_bytes = clamped_desired.saturating_sub(raw_base);

        sqlx::query(
            r#"
            INSERT INTO node_traffic_cycles
                (node_id, cycle_key, cycle_start, cycle_end, rx_bytes, tx_bytes, offset_bytes, source, updated_at)
            VALUES (?, ?, ?, ?, 0, 0, ?, 'manual', datetime('now'))
            ON CONFLICT(node_id, cycle_key) DO UPDATE SET
                cycle_start = excluded.cycle_start,
                cycle_end = excluded.cycle_end,
                offset_bytes = excluded.offset_bytes,
                updated_at = datetime('now')
            "#,
        )
        .bind(node.id)
        .bind(&window.cycle_key)
        .bind(&cycle_start)
        .bind(&cycle_end)
        .bind(offset_bytes)
        .execute(&self.pool)
        .await?;

        Ok(())
    }

    pub async fn list_node_views(&self) -> Result<Vec<NodeView>, sqlx::Error> {
        let tz_offset = self.get_timezone_offset_hours().await.unwrap_or(8);
        let today = local_today(Utc::now(), tz_offset);
        self.list_node_views_on_date(today).await
    }

    pub async fn list_node_views_on_date(
        &self,
        today: NaiveDate,
    ) -> Result<Vec<NodeView>, sqlx::Error> {
        let nodes = self.list_nodes().await?;
        let rules = self.list_rules().await?;
        let ix_pairs = self.list_ix_pairs().await?;
        let mut entry_to_exits: std::collections::HashMap<i64, Vec<i64>> =
            std::collections::HashMap::new();
        let mut exit_to_entries: std::collections::HashMap<i64, Vec<i64>> =
            std::collections::HashMap::new();
        for pair in ix_pairs {
            entry_to_exits
                .entry(pair.entry_node_id)
                .or_default()
                .push(pair.exit_node_id);
            exit_to_entries
                .entry(pair.exit_node_id)
                .or_default()
                .push(pair.entry_node_id);
        }
        let status_rows = sqlx::query(
            "SELECT node_id, last_seen, node_version, cpu_usage, mem_usage, active_connections, \
             uptime_secs, interfaces_json, listener_errors_json, terminal_disabled, applied_revision, landing_protocols_json, tcp_state_json, edge_status_json \
             FROM node_runtime_status",
        )
        .fetch_all(&self.pool)
        .await?;

        let cycle_rows = sqlx::query(
            "SELECT node_id, cycle_key, rx_bytes, tx_bytes, offset_bytes, source FROM node_traffic_cycles",
        )
        .fetch_all(&self.pool)
        .await?;
        let mut cycle_map: std::collections::HashMap<(i64, String), (i64, i64, i64, String)> =
            std::collections::HashMap::with_capacity(cycle_rows.len());
        for row in cycle_rows {
            let nid: i64 = row.get("node_id");
            let ckey: String = row.get("cycle_key");
            cycle_map.insert(
                (nid, ckey),
                (
                    row.get("rx_bytes"),
                    row.get("tx_bytes"),
                    row.get("offset_bytes"),
                    row.get("source"),
                ),
            );
        }

        let now = Utc::now();
        let mut status_map = std::collections::HashMap::new();
        for row in status_rows {
            let node_id: i64 = row.get("node_id");
            let last_seen: String = row.get("last_seen");
            let online = DateTime::parse_from_rfc3339(&last_seen)
                .map(|dt| (now - dt.with_timezone(&Utc)).num_seconds() <= ONLINE_WINDOW_SECS)
                .unwrap_or(false);
            let raw_interfaces: Vec<NodeInterfaceInfo> =
                serde_json::from_str(row.get::<String, _>("interfaces_json").as_str())
                    .unwrap_or_default();
            let interfaces = filter_displayable_interfaces(raw_interfaces);
            let listener_errors: Vec<ListenerError> =
                serde_json::from_str(row.get::<String, _>("listener_errors_json").as_str())
                    .unwrap_or_default();
            let terminal_disabled = row.get::<i64, _>("terminal_disabled") != 0;
            let applied_revision = row
                .get::<Option<i64>, _>("applied_revision")
                .and_then(|r| u64::try_from(r).ok());
            let landing_protocols: Vec<LandingProtocolSummary> = serde_json::from_str(
                row.get::<String, _>("landing_protocols_json").as_str(),
            )
            .unwrap_or_default();
            let tcp_state_raw: String = row.get("tcp_state_json");
            let tcp_state: Option<NodeTcpState> = if tcp_state_raw.trim().is_empty() {
                None
            } else {
                serde_json::from_str(&tcp_state_raw).ok()
            };
            let edge_status_raw: String = row.get("edge_status_json");
            let edge_status: Option<NodeEdgeStatus> = if edge_status_raw.trim().is_empty() {
                None
            } else {
                serde_json::from_str(&edge_status_raw).ok()
            };
            status_map.insert(
                node_id,
                NodeRuntimeView {
                    online,
                    ws_connected: false,
                    last_seen: Some(last_seen),
                    node_version: Some(row.get("node_version")),
                    cpu_usage: Some(row.get::<f64, _>("cpu_usage") as f32),
                    mem_usage: Some(row.get::<f64, _>("mem_usage") as f32),
                    active_connections: row.get::<i64, _>("active_connections").max(0) as u32,
                    uptime_secs: Some(row.get::<i64, _>("uptime_secs").max(0) as u64),
                    interfaces,
                    listener_errors,
                    security_health: None,
                    terminal_disabled,
                    applied_revision,
                    landing_protocols,
                    landing_deploy_job: None,
                    tcp_state,
                    edge_status,
                },
            );
        }

        let views = nodes
            .into_iter()
            .map(|node| {
                let rule_count = rules
                    .iter()
                    .filter(|r| r.referenced_node_ids().contains(&node.id))
                    .count();
                let window = compute_active_cycle(
                    today,
                    node.traffic_quota_cycle,
                    node.traffic_reset_day,
                    node.traffic_reset_month,
                );
                let cycle_row = cycle_map.remove(&(node.id, window.cycle_key));
                let traffic_quota = compute_quota_usage(&node, today, cycle_row);
                let default_term_disabled = node.disable_terminal;
                let runtime = status_map.remove(&node.id).unwrap_or(NodeRuntimeView {
                    online: false,
                    ws_connected: false,
                    last_seen: None,
                    node_version: None,
                    cpu_usage: None,
                    mem_usage: None,
                    active_connections: 0,
                    uptime_secs: None,
                    interfaces: vec![],
                    listener_errors: vec![],
                    security_health: None,
                    terminal_disabled: default_term_disabled,
                    applied_revision: None,
                    landing_protocols: vec![],
                    landing_deploy_job: None,
                    tcp_state: None,
                    edge_status: None,
                });
                let paired_ix_node_ids = match node.role {
                    NodeRole::Entry => entry_to_exits.remove(&node.id).unwrap_or_default(),
                    NodeRole::Exit => exit_to_entries.remove(&node.id).unwrap_or_default(),
                    _ => Vec::new(),
                };
                NodeView {
                    node,
                    runtime,
                    rule_count,
                    traffic_quota,
                    paired_ix_node_ids,
                }
            })
            .collect();

        Ok(views)
    }

    pub async fn get_acme_settings(&self) -> Result<AcmeSettingsRecord, sqlx::Error> {
        let row = sqlx::query(
            "SELECT provider, default_sni, default_wildcard, credentials_json \
             FROM acme_settings WHERE id = 1",
        )
        .fetch_optional(&self.pool)
        .await?;

        let Some(row) = row else {
            return Ok(AcmeSettingsRecord::default());
        };

        let provider_raw: String = row.get("provider");
        let provider = if provider_raw.trim().is_empty() {
            "dns_cf".to_string()
        } else {
            provider_raw.trim().to_string()
        };
        let default_sni: String = row.get("default_sni");
        let default_wildcard = row.get::<i64, _>("default_wildcard") != 0;
        let cred_json: String = row.get("credentials_json");
        let credentials: HashMap<String, HashMap<String, String>> =
            serde_json::from_str(&cred_json).unwrap_or_default();

        Ok(AcmeSettingsRecord {
            provider,
            default_sni,
            default_wildcard,
            credentials,
        })
    }

    pub async fn upsert_acme_settings(
        &self,
        rec: &AcmeSettingsRecord,
    ) -> Result<(), sqlx::Error> {
        let cred_json =
            serde_json::to_string(&rec.credentials).unwrap_or_else(|_| "{}".to_string());
        sqlx::query(
            "INSERT INTO acme_settings (id, provider, default_sni, default_wildcard, credentials_json, updated_at) \
             VALUES (1, ?, ?, ?, ?, datetime('now')) \
             ON CONFLICT(id) DO UPDATE SET \
               provider = excluded.provider, \
               default_sni = excluded.default_sni, \
               default_wildcard = excluded.default_wildcard, \
               credentials_json = excluded.credentials_json, \
               updated_at = datetime('now')",
        )
        .bind(rec.provider.trim())
        .bind(rec.default_sni.trim())
        .bind(if rec.default_wildcard { 1i64 } else { 0i64 })
        .bind(&cred_json)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    pub async fn get_telegram_settings(&self) -> Result<TelegramSettingsRecord, sqlx::Error> {
        let row = sqlx::query(
            "SELECT enabled, bot_token, chat_id, timezone_offset_hours, schedule_enabled, \
             active_start_hour, active_end_hour, notify_offline, notify_recovery, \
             offline_threshold_secs, alert_cooldown_mins, notify_listener_error, \
             notify_daily_report, report_frequency, report_hour, report_interval_hours, \
             report_times_json, sent_report_slots_json, last_report_total_bytes, \
             notify_traffic_spike, traffic_spike_gb \
             FROM telegram_settings WHERE id = 1",
        )
        .fetch_optional(&self.pool)
        .await?;

        let Some(row) = row else {
            return Ok(TelegramSettingsRecord::default());
        };

        let report_frequency: String = row.get("report_frequency");
        let report_hour = (row.get::<i64, _>("report_hour").clamp(0, 23)) as u8;
        let report_interval_hours = (row.get::<i64, _>("report_interval_hours").clamp(1, 24)) as u8;
        let report_times_raw_json: String = row.get("report_times_json");
        let stored_times: Vec<String> =
            serde_json::from_str(&report_times_raw_json).unwrap_or_default();
        let report_times = crate::notifier::resolve_effective_report_times(
            &stored_times,
            &report_frequency,
            report_hour,
            report_interval_hours,
        );
        let sent_slots_raw_json: String = row.get("sent_report_slots_json");
        let sent_report_slots: Vec<String> =
            serde_json::from_str(&sent_slots_raw_json).unwrap_or_default();
        let last_report_total_bytes = row
            .get::<Option<i64>, _>("last_report_total_bytes")
            .and_then(|v| u64::try_from(v).ok());

        Ok(TelegramSettingsRecord {
            enabled: row.get::<i64, _>("enabled") != 0,
            bot_token: row.get("bot_token"),
            chat_id: row.get("chat_id"),
            timezone_offset_hours: row.get::<i64, _>("timezone_offset_hours") as i32,
            schedule_enabled: row.get::<i64, _>("schedule_enabled") != 0,
            active_start_hour: (row.get::<i64, _>("active_start_hour").clamp(0, 23)) as u8,
            active_end_hour: (row.get::<i64, _>("active_end_hour").clamp(0, 23)) as u8,
            notify_offline: row.get::<i64, _>("notify_offline") != 0,
            notify_recovery: row.get::<i64, _>("notify_recovery") != 0,
            offline_threshold_secs: row.get::<i64, _>("offline_threshold_secs").max(15) as u64,
            alert_cooldown_mins: row.get::<i64, _>("alert_cooldown_mins").max(0) as u64,
            notify_listener_error: row.get::<i64, _>("notify_listener_error") != 0,
            notify_daily_report: row.get::<i64, _>("notify_daily_report") != 0,
            report_frequency,
            report_hour,
            report_interval_hours,
            report_times,
            sent_report_slots,
            last_report_total_bytes,
            notify_traffic_spike: row.get::<i64, _>("notify_traffic_spike") != 0,
            traffic_spike_gb: row.get::<i64, _>("traffic_spike_gb").max(1) as u64,
        })
    }

    pub async fn save_telegram_settings(
        &self,
        rec: &TelegramSettingsRecord,
    ) -> Result<(), sqlx::Error> {
        let now = Utc::now().to_rfc3339();
        let report_times_json =
            serde_json::to_string(&rec.report_times).unwrap_or_else(|_| "[\"21:00\"]".to_string());
        sqlx::query(
            r#"
            INSERT INTO telegram_settings (
                id, enabled, bot_token, chat_id, timezone_offset_hours, schedule_enabled,
                active_start_hour, active_end_hour, notify_offline, notify_recovery,
                offline_threshold_secs, alert_cooldown_mins, notify_listener_error,
                notify_daily_report, report_frequency, report_hour, report_interval_hours,
                report_times_json, notify_traffic_spike, traffic_spike_gb, updated_at
            )
            VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                enabled = excluded.enabled,
                bot_token = excluded.bot_token,
                chat_id = excluded.chat_id,
                timezone_offset_hours = excluded.timezone_offset_hours,
                schedule_enabled = excluded.schedule_enabled,
                active_start_hour = excluded.active_start_hour,
                active_end_hour = excluded.active_end_hour,
                notify_offline = excluded.notify_offline,
                notify_recovery = excluded.notify_recovery,
                offline_threshold_secs = excluded.offline_threshold_secs,
                alert_cooldown_mins = excluded.alert_cooldown_mins,
                notify_listener_error = excluded.notify_listener_error,
                notify_daily_report = excluded.notify_daily_report,
                report_frequency = excluded.report_frequency,
                report_hour = excluded.report_hour,
                report_interval_hours = excluded.report_interval_hours,
                report_times_json = excluded.report_times_json,
                notify_traffic_spike = excluded.notify_traffic_spike,
                traffic_spike_gb = excluded.traffic_spike_gb,
                updated_at = excluded.updated_at
            "#,
        )
        .bind(if rec.enabled { 1i64 } else { 0i64 })
        .bind(&rec.bot_token)
        .bind(&rec.chat_id)
        .bind(rec.timezone_offset_hours as i64)
        .bind(if rec.schedule_enabled { 1i64 } else { 0i64 })
        .bind(rec.active_start_hour as i64)
        .bind(rec.active_end_hour as i64)
        .bind(if rec.notify_offline { 1i64 } else { 0i64 })
        .bind(if rec.notify_recovery { 1i64 } else { 0i64 })
        .bind(rec.offline_threshold_secs as i64)
        .bind(rec.alert_cooldown_mins as i64)
        .bind(if rec.notify_listener_error { 1i64 } else { 0i64 })
        .bind(if rec.notify_daily_report { 1i64 } else { 0i64 })
        .bind(&rec.report_frequency)
        .bind(rec.report_hour as i64)
        .bind(rec.report_interval_hours as i64)
        .bind(&report_times_json)
        .bind(if rec.notify_traffic_spike { 1i64 } else { 0i64 })
        .bind(rec.traffic_spike_gb as i64)
        .bind(&now)
        .execute(&self.pool)
        .await?;

        Ok(())
    }

    pub async fn save_telegram_report_state(
        &self,
        sent_slots: &[String],
        last_total_bytes: u64,
    ) -> Result<(), sqlx::Error> {
        let sent_json = serde_json::to_string(sent_slots).unwrap_or_else(|_| "[]".to_string());
        let bytes_i64 = i64::try_from(last_total_bytes).unwrap_or(i64::MAX);
        sqlx::query(
            "UPDATE telegram_settings \
             SET sent_report_slots_json = ?, last_report_total_bytes = ? \
             WHERE id = 1",
        )
        .bind(&sent_json)
        .bind(bytes_i64)
        .execute(&self.pool)
        .await?;

        Ok(())
    }

    pub async fn insert_telegram_log(
        &self,
        event_type: &str,
        status: &str,
        summary: &str,
        error: &str,
    ) -> Result<(), sqlx::Error> {
        let now = Utc::now().to_rfc3339();
        sqlx::query(
            "INSERT INTO telegram_logs (event_type, status, summary, error, created_at) VALUES (?, ?, ?, ?, ?)",
        )
        .bind(event_type)
        .bind(status)
        .bind(summary)
        .bind(error)
        .bind(&now)
        .execute(&self.pool)
        .await?;

        sqlx::query(
            "DELETE FROM telegram_logs WHERE id NOT IN (SELECT id FROM telegram_logs ORDER BY id DESC LIMIT 50)",
        )
        .execute(&self.pool)
        .await?;

        Ok(())
    }

    pub async fn list_telegram_logs(&self, limit: i64) -> Result<Vec<TelegramLogEntry>, sqlx::Error> {
        let rows = sqlx::query(
            "SELECT id, event_type, status, summary, error, created_at \
             FROM telegram_logs ORDER BY id DESC LIMIT ?",
        )
        .bind(limit.max(1))
        .fetch_all(&self.pool)
        .await?;

        Ok(rows
            .into_iter()
            .map(|r| TelegramLogEntry {
                id: r.get("id"),
                event_type: r.get("event_type"),
                status: r.get("status"),
                summary: r.get("summary"),
                error: r.get("error"),
                created_at: r.get("created_at"),
            })
            .collect())
    }

    pub async fn get_site_settings(&self) -> Result<SiteSettingsView, sqlx::Error> {
        let row = sqlx::query("SELECT site_title, logo_data_url FROM site_settings WHERE id = 1")
            .fetch_optional(&self.pool)
            .await?;

        let Some(row) = row else {
            return Ok(SiteSettingsView {
                site_title: "ConduitDeck".to_string(),
                logo_data_url: String::new(),
            });
        };

        let title: String = row.get("site_title");
        Ok(SiteSettingsView {
            site_title: if title.trim().is_empty() {
                "ConduitDeck".to_string()
            } else {
                title
            },
            logo_data_url: row.get("logo_data_url"),
        })
    }

    pub async fn upsert_site_settings(
        &self,
        site_title: &str,
        logo_data_url: &str,
    ) -> Result<SiteSettingsView, sqlx::Error> {
        let now = Utc::now().to_rfc3339();
        sqlx::query(
            "INSERT INTO site_settings (id, site_title, logo_data_url, updated_at) \
             VALUES (1, ?, ?, ?) \
             ON CONFLICT(id) DO UPDATE SET \
             site_title = excluded.site_title, \
             logo_data_url = excluded.logo_data_url, \
             updated_at = excluded.updated_at",
        )
        .bind(site_title)
        .bind(logo_data_url)
        .bind(&now)
        .execute(&self.pool)
        .await?;

        self.get_site_settings().await
    }

    pub async fn get_mcp_settings(&self) -> Result<McpSettingsView, sqlx::Error> {
        let row = sqlx::query(
            "SELECT enabled, read_only, api_token FROM mcp_settings WHERE id = 1",
        )
        .fetch_optional(&self.pool)
        .await?;

        let Some(row) = row else {
            return Ok(McpSettingsView {
                enabled: false,
                read_only: false,
                api_token: String::new(),
                endpoint_path: "/mcp".to_string(),
            });
        };

        Ok(McpSettingsView {
            enabled: row.get::<i64, _>("enabled") != 0,
            read_only: row.get::<i64, _>("read_only") != 0,
            api_token: row.get("api_token"),
            endpoint_path: "/mcp".to_string(),
        })
    }

    pub async fn upsert_mcp_settings(
        &self,
        enabled: bool,
        read_only: bool,
        api_token: &str,
    ) -> Result<McpSettingsView, sqlx::Error> {
        let now = Utc::now().to_rfc3339();
        sqlx::query(
            "INSERT INTO mcp_settings (id, enabled, read_only, api_token, updated_at) \
             VALUES (1, ?, ?, ?, ?) \
             ON CONFLICT(id) DO UPDATE SET \
             enabled = excluded.enabled, \
             read_only = excluded.read_only, \
             api_token = excluded.api_token, \
             updated_at = excluded.updated_at",
        )
        .bind(if enabled { 1i64 } else { 0i64 })
        .bind(if read_only { 1i64 } else { 0i64 })
        .bind(api_token)
        .bind(&now)
        .execute(&self.pool)
        .await?;

        self.get_mcp_settings().await
    }

    // === Edge TLS Certs ===

    pub async fn list_edge_certs(&self) -> Result<Vec<EdgeTlsCert>, sqlx::Error> {
        let rows = sqlx::query(
            "SELECT id, domain, dns_provider, cert_pem, key_pem, not_after, status, last_error, created_at, updated_at \
             FROM edge_certs ORDER BY domain ASC, id ASC",
        )
        .fetch_all(&self.pool)
        .await?;
        Ok(rows.into_iter().map(row_to_edge_cert).collect())
    }

    pub async fn get_edge_cert(&self, id: i64) -> Result<Option<EdgeTlsCert>, sqlx::Error> {
        let row = sqlx::query(
            "SELECT id, domain, dns_provider, cert_pem, key_pem, not_after, status, last_error, created_at, updated_at \
             FROM edge_certs WHERE id = ?",
        )
        .bind(id)
        .fetch_optional(&self.pool)
        .await?;
        Ok(row.map(row_to_edge_cert))
    }

    pub async fn find_edge_cert_by_domain(
        &self,
        domain: &str,
    ) -> Result<Option<EdgeTlsCert>, sqlx::Error> {
        let row = sqlx::query(
            "SELECT id, domain, dns_provider, cert_pem, key_pem, not_after, status, last_error, created_at, updated_at \
             FROM edge_certs WHERE LOWER(domain) = LOWER(?)",
        )
        .bind(domain.trim())
        .fetch_optional(&self.pool)
        .await?;
        Ok(row.map(row_to_edge_cert))
    }

    pub async fn upsert_edge_cert(
        &self,
        domain: &str,
        dns_provider: &str,
        cert_pem: &str,
        key_pem: &str,
        not_after: Option<&str>,
        status: &str,
        last_error: &str,
    ) -> Result<EdgeTlsCert, sqlx::Error> {
        let now = Utc::now().to_rfc3339();
        let norm_domain = domain.trim().to_ascii_lowercase();
        sqlx::query(
            "INSERT INTO edge_certs (domain, dns_provider, cert_pem, key_pem, not_after, status, last_error, created_at, updated_at) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) \
             ON CONFLICT(domain) DO UPDATE SET \
               dns_provider = excluded.dns_provider, \
               cert_pem = CASE WHEN excluded.cert_pem != '' THEN excluded.cert_pem ELSE edge_certs.cert_pem END, \
               key_pem = CASE WHEN excluded.key_pem != '' THEN excluded.key_pem ELSE edge_certs.key_pem END, \
               not_after = COALESCE(excluded.not_after, edge_certs.not_after), \
               status = excluded.status, \
               last_error = excluded.last_error, \
               updated_at = excluded.updated_at",
        )
        .bind(&norm_domain)
        .bind(dns_provider.trim())
        .bind(cert_pem)
        .bind(key_pem)
        .bind(not_after)
        .bind(status.trim())
        .bind(last_error)
        .bind(&now)
        .bind(&now)
        .execute(&self.pool)
        .await?;
        Ok(self
            .find_edge_cert_by_domain(&norm_domain)
            .await?
            .expect("upserted edge cert exists"))
    }

    pub async fn update_edge_cert_error(
        &self,
        id: i64,
        status: &str,
        last_error: &str,
    ) -> Result<(), sqlx::Error> {
        let now = Utc::now().to_rfc3339();
        sqlx::query(
            "UPDATE edge_certs SET status = ?, last_error = ?, updated_at = ? WHERE id = ?",
        )
        .bind(status.trim())
        .bind(last_error)
        .bind(&now)
        .bind(id)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    pub async fn delete_edge_cert(&self, id: i64) -> Result<bool, sqlx::Error> {
        let res = sqlx::query("DELETE FROM edge_certs WHERE id = ?")
            .bind(id)
            .execute(&self.pool)
            .await?;
        Ok(res.rows_affected() > 0)
    }

    // === Edge Sites ===

    pub async fn list_edge_sites(&self) -> Result<Vec<EdgeSite>, sqlx::Error> {
        let rows = sqlx::query(
            "SELECT id, name, enabled, domains_json, regions_json, origin_url, origin_node_id, \
             origin_host_header, preserve_host, origin_insecure_tls, enable_https, force_https, \
             enable_websocket, basic_auth_enabled, basic_auth_user, basic_auth_pass, \
             dns_sync_enabled, dns_sync_status, dns_last_error, dns_synced_ips_json, cert_id, \
             requests_total, bytes_in_total, bytes_out_total, status_2xx_total, status_4xx_total, \
             status_5xx_total, waf_config_json, waf_blocked_total, waf_challenged_total, \
             waf_observed_total, remark, created_at, updated_at \
             FROM edge_sites ORDER BY id ASC",
        )
        .fetch_all(&self.pool)
        .await?;
        Ok(rows.into_iter().map(row_to_edge_site).collect())
    }

    pub async fn get_edge_site(&self, id: i64) -> Result<Option<EdgeSite>, sqlx::Error> {
        let row = sqlx::query(
            "SELECT id, name, enabled, domains_json, regions_json, origin_url, origin_node_id, \
             origin_host_header, preserve_host, origin_insecure_tls, enable_https, force_https, \
             enable_websocket, basic_auth_enabled, basic_auth_user, basic_auth_pass, \
             dns_sync_enabled, dns_sync_status, dns_last_error, dns_synced_ips_json, cert_id, \
             requests_total, bytes_in_total, bytes_out_total, status_2xx_total, status_4xx_total, \
             status_5xx_total, waf_config_json, waf_blocked_total, waf_challenged_total, \
             waf_observed_total, remark, created_at, updated_at \
             FROM edge_sites WHERE id = ?",
        )
        .bind(id)
        .fetch_optional(&self.pool)
        .await?;
        Ok(row.map(row_to_edge_site))
    }

    pub async fn create_edge_site(&self, site: &EdgeSite) -> Result<EdgeSite, sqlx::Error> {
        let now = Utc::now().to_rfc3339();
        let domains_json = serde_json::to_string(&site.domains).unwrap_or_else(|_| "[]".into());
        let regions_json = serde_json::to_string(&site.regions).unwrap_or_else(|_| "[]".into());
        let synced_ips_json =
            serde_json::to_string(&site.dns_synced_ips).unwrap_or_else(|_| "[]".into());
        let waf_config_json =
            serde_json::to_string(&site.waf_config).unwrap_or_else(|_| "{}".into());
        let res = sqlx::query(
            "INSERT INTO edge_sites (name, enabled, domains_json, regions_json, origin_url, origin_node_id, \
             origin_host_header, preserve_host, origin_insecure_tls, enable_https, force_https, \
             enable_websocket, basic_auth_enabled, basic_auth_user, basic_auth_pass, \
             dns_sync_enabled, dns_sync_status, dns_last_error, dns_synced_ips_json, cert_id, \
             waf_config_json, remark, created_at, updated_at) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(site.name.trim())
        .bind(if site.enabled { 1i64 } else { 0i64 })
        .bind(&domains_json)
        .bind(&regions_json)
        .bind(site.origin_url.trim())
        .bind(site.origin_node_id)
        .bind(site.origin_host_header.trim())
        .bind(if site.preserve_host { 1i64 } else { 0i64 })
        .bind(if site.origin_insecure_tls { 1i64 } else { 0i64 })
        .bind(if site.enable_https { 1i64 } else { 0i64 })
        .bind(if site.force_https { 1i64 } else { 0i64 })
        .bind(if site.enable_websocket { 1i64 } else { 0i64 })
        .bind(if site.basic_auth_enabled { 1i64 } else { 0i64 })
        .bind(site.basic_auth_user.trim())
        .bind(&site.basic_auth_pass)
        .bind(if site.dns_sync_enabled { 1i64 } else { 0i64 })
        .bind(if site.dns_sync_status.trim().is_empty() {
            if site.dns_sync_enabled {
                "pending"
            } else {
                "off"
            }
        } else {
            site.dns_sync_status.trim()
        })
        .bind(&site.dns_last_error)
        .bind(&synced_ips_json)
        .bind(site.cert_id)
        .bind(&waf_config_json)
        .bind(site.remark.trim())
        .bind(&now)
        .bind(&now)
        .execute(&self.pool)
        .await?;
        Ok(self
            .get_edge_site(res.last_insert_rowid())
            .await?
            .expect("inserted edge site exists"))
    }

    pub async fn update_edge_site(&self, site: &EdgeSite) -> Result<bool, sqlx::Error> {
        let now = Utc::now().to_rfc3339();
        let domains_json = serde_json::to_string(&site.domains).unwrap_or_else(|_| "[]".into());
        let regions_json = serde_json::to_string(&site.regions).unwrap_or_else(|_| "[]".into());
        let waf_config_json =
            serde_json::to_string(&site.waf_config).unwrap_or_else(|_| "{}".into());
        let res = sqlx::query(
            "UPDATE edge_sites SET name = ?, enabled = ?, domains_json = ?, regions_json = ?, \
             origin_url = ?, origin_node_id = ?, origin_host_header = ?, preserve_host = ?, \
             origin_insecure_tls = ?, enable_https = ?, force_https = ?, enable_websocket = ?, \
             basic_auth_enabled = ?, basic_auth_user = ?, basic_auth_pass = ?, \
             dns_sync_enabled = ?, cert_id = ?, waf_config_json = ?, remark = ?, updated_at = ? WHERE id = ?",
        )
        .bind(site.name.trim())
        .bind(if site.enabled { 1i64 } else { 0i64 })
        .bind(&domains_json)
        .bind(&regions_json)
        .bind(site.origin_url.trim())
        .bind(site.origin_node_id)
        .bind(site.origin_host_header.trim())
        .bind(if site.preserve_host { 1i64 } else { 0i64 })
        .bind(if site.origin_insecure_tls { 1i64 } else { 0i64 })
        .bind(if site.enable_https { 1i64 } else { 0i64 })
        .bind(if site.force_https { 1i64 } else { 0i64 })
        .bind(if site.enable_websocket { 1i64 } else { 0i64 })
        .bind(if site.basic_auth_enabled { 1i64 } else { 0i64 })
        .bind(site.basic_auth_user.trim())
        .bind(&site.basic_auth_pass)
        .bind(if site.dns_sync_enabled { 1i64 } else { 0i64 })
        .bind(site.cert_id)
        .bind(&waf_config_json)
        .bind(site.remark.trim())
        .bind(&now)
        .bind(site.id)
        .execute(&self.pool)
        .await?;
        Ok(res.rows_affected() > 0)
    }

    pub async fn toggle_edge_site(&self, id: i64) -> Result<Option<EdgeSite>, sqlx::Error> {
        let Some(mut site) = self.get_edge_site(id).await? else {
            return Ok(None);
        };
        site.enabled = !site.enabled;
        let now = Utc::now().to_rfc3339();
        sqlx::query("UPDATE edge_sites SET enabled = ?, updated_at = ? WHERE id = ?")
            .bind(if site.enabled { 1i64 } else { 0i64 })
            .bind(&now)
            .bind(id)
            .execute(&self.pool)
            .await?;
        Ok(Some(site))
    }

    pub async fn delete_edge_site(&self, id: i64) -> Result<bool, sqlx::Error> {
        let res = sqlx::query("DELETE FROM edge_sites WHERE id = ?")
            .bind(id)
            .execute(&self.pool)
            .await?;
        Ok(res.rows_affected() > 0)
    }

    pub async fn update_edge_site_dns_state(
        &self,
        id: i64,
        status: &str,
        last_error: &str,
        synced_ips: &[String],
    ) -> Result<(), sqlx::Error> {
        let now = Utc::now().to_rfc3339();
        let ips_json = serde_json::to_string(synced_ips).unwrap_or_else(|_| "[]".into());
        sqlx::query(
            "UPDATE edge_sites SET dns_sync_status = ?, dns_last_error = ?, dns_synced_ips_json = ?, updated_at = ? WHERE id = ?",
        )
        .bind(status.trim())
        .bind(last_error)
        .bind(&ips_json)
        .bind(&now)
        .bind(id)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    pub async fn record_edge_site_deltas(
        &self,
        deltas: &[EdgeSiteTrafficDelta],
    ) -> Result<(), sqlx::Error> {
        for d in deltas {
            if d.requests == 0
                && d.bytes_in == 0
                && d.bytes_out == 0
                && d.status_2xx == 0
                && d.status_4xx == 0
                && d.status_5xx == 0
                && d.waf_blocked == 0
                && d.waf_challenged == 0
                && d.waf_observed == 0
            {
                continue;
            }
            sqlx::query(
                "UPDATE edge_sites SET \
                 requests_total = requests_total + ?, \
                 bytes_in_total = bytes_in_total + ?, \
                 bytes_out_total = bytes_out_total + ?, \
                 status_2xx_total = status_2xx_total + ?, \
                 status_4xx_total = status_4xx_total + ?, \
                 status_5xx_total = status_5xx_total + ?, \
                 waf_blocked_total = waf_blocked_total + ?, \
                 waf_challenged_total = waf_challenged_total + ?, \
                 waf_observed_total = waf_observed_total + ? \
                 WHERE id = ?",
            )
            .bind(i64::try_from(d.requests).unwrap_or(i64::MAX))
            .bind(i64::try_from(d.bytes_in).unwrap_or(i64::MAX))
            .bind(i64::try_from(d.bytes_out).unwrap_or(i64::MAX))
            .bind(i64::try_from(d.status_2xx).unwrap_or(i64::MAX))
            .bind(i64::try_from(d.status_4xx).unwrap_or(i64::MAX))
            .bind(i64::try_from(d.status_5xx).unwrap_or(i64::MAX))
            .bind(i64::try_from(d.waf_blocked).unwrap_or(i64::MAX))
            .bind(i64::try_from(d.waf_challenged).unwrap_or(i64::MAX))
            .bind(i64::try_from(d.waf_observed).unwrap_or(i64::MAX))
            .bind(d.site_id)
            .execute(&self.pool)
            .await?;
        }
        Ok(())
    }

    pub async fn insert_edge_waf_events(
        &self,
        node_id: i64,
        events: &[EdgeWafEvent],
    ) -> Result<(), sqlx::Error> {
        if events.is_empty() {
            return Ok(());
        }
        for ev in events.iter().take(100) {
            let created_at = if ev.created_at.trim().is_empty() {
                Utc::now().to_rfc3339()
            } else {
                ev.created_at.clone()
            };
            let _ = sqlx::query(
                "INSERT INTO edge_waf_events \
                 (site_id, node_id, client_ip, host, method, path, rule, action, status, user_agent, created_at) \
                 SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? \
                 WHERE EXISTS (SELECT 1 FROM edge_sites WHERE id = ?)",
            )
            .bind(ev.site_id)
            .bind(node_id)
            .bind(ev.client_ip.trim())
            .bind(ev.host.trim())
            .bind(ev.method.trim())
            .bind(ev.path.chars().take(512).collect::<String>())
            .bind(ev.rule.trim())
            .bind(ev.action.trim())
            .bind(ev.status as i64)
            .bind(ev.user_agent.chars().take(256).collect::<String>())
            .bind(&created_at)
            .bind(ev.site_id)
            .execute(&self.pool)
            .await?;
        }
        sqlx::query(
            "DELETE FROM edge_waf_events WHERE id NOT IN (SELECT id FROM edge_waf_events ORDER BY id DESC LIMIT 1000)",
        )
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    pub async fn list_edge_waf_events(
        &self,
        site_id: Option<i64>,
        limit: i64,
    ) -> Result<Vec<EdgeWafEvent>, sqlx::Error> {
        let clamped = limit.clamp(1, 500);
        let rows = if let Some(sid) = site_id {
            sqlx::query(
                "SELECT e.id, e.site_id, COALESCE(s.name, '') AS site_name, e.node_id, COALESCE(n.name, '') AS node_name, \
                 e.client_ip, e.host, e.method, e.path, e.rule, e.action, e.status, e.user_agent, e.created_at \
                 FROM edge_waf_events e \
                 LEFT JOIN edge_sites s ON s.id = e.site_id \
                 LEFT JOIN nodes n ON n.id = e.node_id \
                 WHERE e.site_id = ? \
                 ORDER BY e.id DESC LIMIT ?",
            )
            .bind(sid)
            .bind(clamped)
            .fetch_all(&self.pool)
            .await?
        } else {
            sqlx::query(
                "SELECT e.id, e.site_id, COALESCE(s.name, '') AS site_name, e.node_id, COALESCE(n.name, '') AS node_name, \
                 e.client_ip, e.host, e.method, e.path, e.rule, e.action, e.status, e.user_agent, e.created_at \
                 FROM edge_waf_events e \
                 LEFT JOIN edge_sites s ON s.id = e.site_id \
                 LEFT JOIN nodes n ON n.id = e.node_id \
                 ORDER BY e.id DESC LIMIT ?",
            )
            .bind(clamped)
            .fetch_all(&self.pool)
            .await?
        };
        Ok(rows
            .into_iter()
            .map(|r| EdgeWafEvent {
                id: r.get("id"),
                site_id: r.get("site_id"),
                site_name: r.get("site_name"),
                node_id: r.get("node_id"),
                node_name: r.get("node_name"),
                client_ip: r.get("client_ip"),
                host: r.get("host"),
                method: r.get("method"),
                path: r.get("path"),
                rule: r.get("rule"),
                action: r.get("action"),
                status: r.get::<i64, _>("status").clamp(0, u16::MAX as i64) as u16,
                user_agent: r.get("user_agent"),
                created_at: r.get("created_at"),
            })
            .collect())
    }

    pub async fn clear_edge_waf_events(&self, site_id: Option<i64>) -> Result<(), sqlx::Error> {
        if let Some(sid) = site_id {
            sqlx::query("DELETE FROM edge_waf_events WHERE site_id = ?")
                .bind(sid)
                .execute(&self.pool)
                .await?;
        } else {
            sqlx::query("DELETE FROM edge_waf_events")
                .execute(&self.pool)
                .await?;
        }
        Ok(())
    }
}

fn row_to_edge_cert(row: sqlx::sqlite::SqliteRow) -> EdgeTlsCert {
    EdgeTlsCert {
        id: row.get("id"),
        domain: row.get("domain"),
        dns_provider: row.get("dns_provider"),
        cert_pem: row.get("cert_pem"),
        key_pem: row.get("key_pem"),
        not_after: row.get("not_after"),
        status: row.get("status"),
        last_error: row.get("last_error"),
        created_at: row.get("created_at"),
        updated_at: row.get("updated_at"),
    }
}

fn row_to_edge_site(row: sqlx::sqlite::SqliteRow) -> EdgeSite {
    let domains: Vec<String> =
        serde_json::from_str(row.get::<String, _>("domains_json").as_str()).unwrap_or_default();
    let regions: Vec<EdgeRegion> =
        serde_json::from_str(row.get::<String, _>("regions_json").as_str()).unwrap_or_default();
    let dns_synced_ips: Vec<String> =
        serde_json::from_str(row.get::<String, _>("dns_synced_ips_json").as_str())
            .unwrap_or_default();
    EdgeSite {
        id: row.get("id"),
        name: row.get("name"),
        enabled: row.get::<i64, _>("enabled") != 0,
        domains,
        regions,
        origin_url: row.get("origin_url"),
        origin_node_id: row.get("origin_node_id"),
        origin_host_header: row.get("origin_host_header"),
        preserve_host: row.get::<i64, _>("preserve_host") != 0,
        origin_insecure_tls: row.get::<i64, _>("origin_insecure_tls") != 0,
        enable_https: row.get::<i64, _>("enable_https") != 0,
        force_https: row.get::<i64, _>("force_https") != 0,
        enable_websocket: row.get::<i64, _>("enable_websocket") != 0,
        basic_auth_enabled: row.get::<i64, _>("basic_auth_enabled") != 0,
        basic_auth_user: row.get("basic_auth_user"),
        basic_auth_pass: row.get("basic_auth_pass"),
        dns_sync_enabled: row.get::<i64, _>("dns_sync_enabled") != 0,
        dns_sync_status: row.get("dns_sync_status"),
        dns_last_error: row.get("dns_last_error"),
        dns_synced_ips,
        cert_id: row.get("cert_id"),
        requests_total: row.get::<i64, _>("requests_total").max(0) as u64,
        bytes_in_total: row.get::<i64, _>("bytes_in_total").max(0) as u64,
        bytes_out_total: row.get::<i64, _>("bytes_out_total").max(0) as u64,
        status_2xx_total: row.get::<i64, _>("status_2xx_total").max(0) as u64,
        status_4xx_total: row.get::<i64, _>("status_4xx_total").max(0) as u64,
        status_5xx_total: row.get::<i64, _>("status_5xx_total").max(0) as u64,
        waf_config: {
            let raw: String = row.get("waf_config_json");
            serde_json::from_str::<EdgeWafConfig>(&raw).unwrap_or_default()
        },
        waf_blocked_total: row.get::<i64, _>("waf_blocked_total").max(0) as u64,
        waf_challenged_total: row.get::<i64, _>("waf_challenged_total").max(0) as u64,
        waf_observed_total: row.get::<i64, _>("waf_observed_total").max(0) as u64,
        remark: row.get("remark"),
        created_at: row.get("created_at"),
        updated_at: row.get("updated_at"),
    }
}

pub fn normalize_opt_ip(opt: &Option<String>) -> Option<String> {
    opt.as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn row_to_node(row: sqlx::sqlite::SqliteRow) -> Node {
    let role = NodeRole::from_db_str(row.get::<String, _>("role").as_str());
    let landing_desired_protocols = if role.supports_landing_protocols() {
        serde_json::from_str::<Vec<LandingProtocolDeploySpec>>(
            row.get::<String, _>("landing_desired_protocols_json")
                .as_str(),
        )
        .unwrap_or_default()
    } else {
        Vec::new()
    };
    Node {
        id: row.get("id"),
        name: row.get("name"),
        role,
        ip_stack: IpStack::from_db_str(row.get::<String, _>("ip_stack").as_str()),
        token: row.get("token"),
        public_ip: row.get("public_ip"),
        private_ip: row.get("private_ip"),
        region: row.get("region"),
        country: row.get("country"),
        line_tag: row.get("line_tag"),
        port_range: row.get("port_range"),
        remark: row.get("remark"),
        is_po_intranet: row.get::<i64, _>("is_po_intranet") != 0,
        proxy_protocol: row.get("proxy_protocol"),
        proxy_host: row.get("proxy_host"),
        proxy_port: row
            .get::<Option<i64>, _>("proxy_port")
            .and_then(|p| u16::try_from(p).ok()),
        proxy_username: row.get("proxy_username"),
        proxy_password: row.get("proxy_password"),
        disable_terminal: row.get::<i64, _>("disable_terminal") != 0,
        traffic_quota_cycle: TrafficQuotaCycle::from_db_str(
            row.get::<String, _>("traffic_quota_cycle").as_str(),
        ),
        traffic_limit_bytes: row.get("traffic_limit_bytes"),
        traffic_count_mode: TrafficCountMode::from_db_str(
            row.get::<String, _>("traffic_count_mode").as_str(),
        ),
        traffic_reset_day: row.get::<i64, _>("traffic_reset_day").clamp(1, 31) as u8,
        traffic_reset_month: row.get::<i64, _>("traffic_reset_month").clamp(1, 12) as u8,
        blocked_protocols: BlockedProtocol::normalize_for_role(
            role,
            Some(
                &serde_json::from_str::<Vec<BlockedProtocol>>(
                    row.get::<String, _>("blocked_protocols_json").as_str(),
                )
                .unwrap_or_default(),
            ),
        ),
        landing_desired_protocols,
        tcp_tuning: {
            let raw: String = row.get("tcp_tuning_json");
            if raw.trim().is_empty() {
                None
            } else {
                serde_json::from_str::<TcpTuningConfig>(&raw).ok()
            }
        },
        edge_enabled: row.get::<i64, _>("edge_enabled") != 0,
        edge_region: row
            .get::<Option<String>, _>("edge_region")
            .as_deref()
            .and_then(EdgeRegion::from_db_str),
        edge_http_port: u16::try_from(row.get::<i64, _>("edge_http_port"))
            .ok()
            .filter(|&p| p > 0)
            .unwrap_or(80),
        edge_https_port: u16::try_from(row.get::<i64, _>("edge_https_port"))
            .ok()
            .filter(|&p| p > 0)
            .unwrap_or(443),
        created_at: row.get("created_at"),
    }
}

fn serialize_rule_hops_for_create(
    req: &CreateRuleRequest,
    listen_port: u16,
    ix_port: Option<u16>,
    egress_port: Option<u16>,
) -> (String, String, String) {
    let entry_hops = if !req.entry_hops.is_empty() {
        req.entry_hops.clone()
    } else {
        vec![RuleHopEndpoint {
            node_id: req.entry_node_id,
            port: listen_port,
            outbound_ip: normalize_opt_ip(&req.entry_outbound_ip),
            enabled: true,
        }]
    };

    let exit_hops = if req.mode == RuleMode::Direct {
        Vec::new()
    } else if !req.exit_hops.is_empty() {
        req.exit_hops.clone()
    } else if let Some(exit_id) = req.exit_node_id {
        vec![RuleHopEndpoint {
            node_id: exit_id,
            port: ix_port.unwrap_or(0),
            outbound_ip: normalize_opt_ip(&req.exit_outbound_ip),
            enabled: true,
        }]
    } else {
        Vec::new()
    };

    let egress_stages = if !req.egress_stages.is_empty() {
        req.egress_stages.clone()
    } else if let Some(eg_id) = req.egress_node_id {
        vec![RuleHopStage {
            nodes: vec![RuleHopEndpoint {
                node_id: eg_id,
                port: egress_port.unwrap_or(0),
                outbound_ip: normalize_opt_ip(&req.egress_outbound_ip),
                enabled: true,
            }],
            load_balance_strategy: LoadBalanceStrategy::First,
            proxy_protocol: req.egress_proxy_protocol,
        }]
    } else {
        Vec::new()
    };

    (
        serde_json::to_string(&entry_hops).unwrap_or_else(|_| "[]".into()),
        serde_json::to_string(&exit_hops).unwrap_or_else(|_| "[]".into()),
        serde_json::to_string(&egress_stages).unwrap_or_else(|_| "[]".into()),
    )
}

fn serialize_rule_hops_for_rule(rule: &ForwardRule) -> (String, String, String) {
    let entry_hops = rule.effective_entry_hops();
    let exit_hops = rule.effective_exit_hops();
    let egress_stages = rule.effective_egress_stages();
    (
        serde_json::to_string(&entry_hops).unwrap_or_else(|_| "[]".into()),
        serde_json::to_string(&exit_hops).unwrap_or_else(|_| "[]".into()),
        serde_json::to_string(&egress_stages).unwrap_or_else(|_| "[]".into()),
    )
}

fn row_to_rule(row: sqlx::sqlite::SqliteRow) -> ForwardRule {
    let mode = RuleMode::from_db_str(row.get::<String, _>("mode").as_str());
    let entry_node_id: i64 = row.get("entry_node_id");
    let listen_port = row.get::<i64, _>("listen_port") as u16;
    let entry_outbound_ip: Option<String> = row.get("entry_outbound_ip");
    let exit_node_id: Option<i64> = row.get("exit_node_id");
    let ix_port: Option<u16> = row.get::<Option<i64>, _>("ix_port").map(|p| p as u16);
    let exit_outbound_ip: Option<String> = row.get("exit_outbound_ip");
    let egress_node_id: Option<i64> = row.get("egress_node_id");
    let egress_port: Option<u16> = row.get::<Option<i64>, _>("egress_port").map(|p| p as u16);
    let egress_outbound_ip: Option<String> = row.get("egress_outbound_ip");
    let egress_proxy_protocol = row.get::<i64, _>("egress_proxy_protocol") != 0;

    let entry_hops_raw: String = row.get("entry_hops_json");
    let mut entry_hops: Vec<RuleHopEndpoint> = if entry_hops_raw.trim().is_empty() {
        Vec::new()
    } else {
        serde_json::from_str(&entry_hops_raw).unwrap_or_default()
    };
    if entry_hops.is_empty() {
        entry_hops.push(RuleHopEndpoint {
            node_id: entry_node_id,
            port: listen_port,
            outbound_ip: entry_outbound_ip.clone(),
            enabled: true,
        });
    }

    let exit_hops_raw: String = row.get("exit_hops_json");
    let mut exit_hops: Vec<RuleHopEndpoint> = if mode == RuleMode::Direct || exit_hops_raw.trim().is_empty() {
        Vec::new()
    } else {
        serde_json::from_str(&exit_hops_raw).unwrap_or_default()
    };
    if mode == RuleMode::IxChain && exit_hops.is_empty() {
        if let Some(eid) = exit_node_id {
            exit_hops.push(RuleHopEndpoint {
                node_id: eid,
                port: ix_port.unwrap_or(0),
                outbound_ip: exit_outbound_ip.clone(),
                enabled: true,
            });
        }
    }

    let ix_load_balance_strategy = LoadBalanceStrategy::from_db_str(
        row.get::<String, _>("ix_load_balance_strategy").as_str(),
    );

    let egress_stages_raw: String = row.get("egress_stages_json");
    let mut egress_stages: Vec<RuleHopStage> = if egress_stages_raw.trim().is_empty() {
        Vec::new()
    } else {
        serde_json::from_str(&egress_stages_raw).unwrap_or_default()
    };
    if egress_stages.is_empty() {
        if let Some(eg_id) = egress_node_id {
            egress_stages.push(RuleHopStage {
                nodes: vec![RuleHopEndpoint {
                    node_id: eg_id,
                    port: egress_port.unwrap_or(0),
                    outbound_ip: egress_outbound_ip.clone(),
                    enabled: true,
                }],
                load_balance_strategy: LoadBalanceStrategy::First,
                proxy_protocol: egress_proxy_protocol,
            });
        }
    }

    let targets_json: String = row.get("targets_json");
    let targets: Vec<RuleTarget> = serde_json::from_str(&targets_json).unwrap_or_default();
    ForwardRule {
        id: row.get("id"),
        name: row.get("name"),
        enabled: row.get::<i64, _>("enabled") != 0,
        mode,
        protocol: Protocol::from_db_str(row.get::<String, _>("protocol").as_str()),
        entry_node_id,
        listen_port,
        entry_outbound_ip,
        exit_node_id,
        ix_port,
        exit_outbound_ip,
        egress_node_id,
        egress_port,
        egress_outbound_ip,
        egress_proxy_protocol,
        entry_hops,
        exit_hops,
        ix_load_balance_strategy,
        egress_stages,
        targets,
        load_balance_strategy: LoadBalanceStrategy::from_db_str(
            row.get::<String, _>("load_balance_strategy").as_str(),
        ),
        proxy_protocol_send: ProxyProtocolVersion::from_db_str(
            row.get::<String, _>("proxy_protocol_send").as_str(),
        ),
        ix_proxy_protocol: row.get::<i64, _>("ix_proxy_protocol") != 0,
        upload_bytes: row.get("upload_bytes"),
        download_bytes: row.get("download_bytes"),
        rule_group: RuleGroup::from_db_str(row.get::<String, _>("rule_group").as_str()),
        remark: row.get("remark"),
        created_at: row.get("created_at"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use conduit_deck_shared::{
        models::{
            IpStack, LoadBalanceStrategy, NodeRole, Protocol, ProxyProtocolVersion, RuleGroup,
            RuleHopEndpoint, RuleHopStage, RuleMode, RuleTarget,
        },
        protocol::{CreateNodeRequest, CreateRuleRequest, TrafficDelta},
    };
    use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};

    fn sample_node_req(name: &str, role: NodeRole, pub_ip: &str, priv_ip: &str) -> CreateNodeRequest {
        CreateNodeRequest {
            name: name.to_string(),
            role,
            ip_stack: IpStack::Ipv4,
            public_ip: pub_ip.to_string(),
            private_ip: priv_ip.to_string(),
            region: "HK".to_string(),
            country: None,
            line_tag: "IX".to_string(),
            port_range: "10000-60000".to_string(),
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
            initial_used_bytes: None,
            blocked_protocols: None,
            landing_desired_protocols: Vec::new(),
            paired_ix_node_ids: None,
            tcp_tuning: None,
            edge_enabled: false,
            edge_region: None,
            edge_http_port: 80,
            edge_https_port: 443,
        }
    }

    #[tokio::test]
    async fn legacy_sqlite_migration_hydrates_direct_ix_and_egress_rules_without_dropping_data() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let db_path = std::env::temp_dir().join(format!(
            "conduit_deck_legacy_mig_{}_{}.db",
            std::process::id(),
            nanos
        ));
        let path_str = db_path.to_str().unwrap();
        let _ = std::fs::remove_file(&db_path);

        // Initialize baseline schema and create participating nodes, then downgrade `rules`
        // to the pre-multi-hop schema (without the 4 structured hop columns).
        let entry_id;
        let exit_id;
        let egress_id;
        {
            let db = Db::connect(path_str).await.expect("initial sqlite open");
            entry_id = db
                .create_node(
                    &sample_node_req("Legacy-Entry", NodeRole::Entry, "1.1.1.1", "10.0.0.1"),
                    "tok-e",
                )
                .await
                .unwrap()
                .id;
            exit_id = db
                .create_node(
                    &sample_node_req("Legacy-Exit", NodeRole::Exit, "2.2.2.2", "10.0.1.2"),
                    "tok-x",
                )
                .await
                .unwrap()
                .id;
            egress_id = db
                .create_node(
                    &sample_node_req("Legacy-Egress", NodeRole::Egress, "3.3.3.3", ""),
                    "tok-g",
                )
                .await
                .unwrap()
                .id;
            db.pool().close().await;
        }

        {
            let opts = SqliteConnectOptions::new().filename(&db_path);
            let raw = SqlitePoolOptions::new()
                .max_connections(1)
                .connect_with(opts)
                .await
                .expect("raw sqlite open");

            for col in [
                "entry_hops_json",
                "exit_hops_json",
                "ix_load_balance_strategy",
                "egress_stages_json",
            ] {
                sqlx::query(&format!("ALTER TABLE rules DROP COLUMN {col}"))
                    .execute(&raw)
                    .await
                    .expect("drop migrated column");
            }

            let pre_cols: Vec<String> = sqlx::query("PRAGMA table_info(rules)")
                .fetch_all(&raw)
                .await
                .unwrap()
                .into_iter()
                .map(|r| r.get::<String, _>("name"))
                .collect();
            assert!(!pre_cols.iter().any(|c| c == "entry_hops_json"));
            assert!(!pre_cols.iter().any(|c| c == "exit_hops_json"));
            assert!(!pre_cols.iter().any(|c| c == "ix_load_balance_strategy"));
            assert!(!pre_cols.iter().any(|c| c == "egress_stages_json"));

            let targets_json = r#"[{"host":"9.9.9.9","port":443}]"#;
            // 1) Legacy Direct rule
            sqlx::query(
                "INSERT INTO rules (name, enabled, mode, protocol, entry_node_id, listen_port, entry_outbound_ip, \
                 targets_json, load_balance_strategy, proxy_protocol_send, upload_bytes, download_bytes, rule_group, remark) \
                 VALUES (?, 1, 'direct', 'tcp', ?, 10001, '10.0.0.1', ?, 'round_robin', 'v2', 111, 222, 'default', 'legacy-direct')",
            )
            .bind("Legacy-Direct")
            .bind(entry_id)
            .bind(targets_json)
            .execute(&raw)
            .await
            .unwrap();

            // 2) Legacy 2-hop IX Chain rule
            sqlx::query(
                "INSERT INTO rules (name, enabled, mode, protocol, entry_node_id, listen_port, exit_node_id, ix_port, \
                 exit_outbound_ip, ix_proxy_protocol, targets_json, load_balance_strategy, proxy_protocol_send) \
                 VALUES (?, 1, 'ix_chain', 'tcp+udp', ?, 10002, ?, 20002, '10.0.1.2', 1, ?, 'failover', 'off')",
            )
            .bind("Legacy-IX")
            .bind(entry_id)
            .bind(exit_id)
            .bind(targets_json)
            .execute(&raw)
            .await
            .unwrap();

            // 3) Legacy 3-hop IX + Egress rule
            sqlx::query(
                "INSERT INTO rules (name, enabled, mode, protocol, entry_node_id, listen_port, exit_node_id, ix_port, \
                 egress_node_id, egress_port, egress_outbound_ip, egress_proxy_protocol, ix_proxy_protocol, \
                 targets_json, load_balance_strategy, proxy_protocol_send) \
                 VALUES (?, 1, 'ix_chain', 'tcp', ?, 10003, ?, 20003, ?, 30003, '3.3.3.3', 1, 1, ?, 'first', 'v1')",
            )
            .bind("Legacy-3Hop")
            .bind(entry_id)
            .bind(exit_id)
            .bind(egress_id)
            .bind(targets_json)
            .execute(&raw)
            .await
            .unwrap();

            raw.close().await;
        }

        // Reconnect via Db::connect -> must apply ALTER TABLE migrations cleanly and hydrate rows
        let migrated = Db::connect(path_str).await.expect("migrate legacy db");
        let cols: Vec<String> = sqlx::query("PRAGMA table_info(rules)")
            .fetch_all(migrated.pool())
            .await
            .unwrap()
            .into_iter()
            .map(|r| r.get::<String, _>("name"))
            .collect();
        for expected in [
            "entry_hops_json",
            "exit_hops_json",
            "ix_load_balance_strategy",
            "egress_stages_json",
        ] {
            assert!(
                cols.iter().any(|c| c == expected),
                "missing migrated column {expected}"
            );
        }

        let rules = migrated.list_rules().await.unwrap();
        assert_eq!(rules.len(), 3);

        let r_direct = rules.iter().find(|r| r.name == "Legacy-Direct").unwrap();
        assert_eq!(
            r_direct.effective_entry_hops(),
            vec![RuleHopEndpoint {
                node_id: entry_id,
                port: 10001,
                outbound_ip: Some("10.0.0.1".into()),
                enabled: true,
            }]
        );
        assert!(r_direct.effective_exit_hops().is_empty());
        assert!(r_direct.effective_egress_stages().is_empty());
        assert_eq!(r_direct.upload_bytes, 111);
        assert_eq!(r_direct.download_bytes, 222);

        let r_ix = rules.iter().find(|r| r.name == "Legacy-IX").unwrap();
        assert_eq!(
            r_ix.effective_exit_hops(),
            vec![RuleHopEndpoint {
                node_id: exit_id,
                port: 20002,
                outbound_ip: Some("10.0.1.2".into()),
                enabled: true,
            }]
        );
        assert!(r_ix.ix_proxy_protocol);
        assert!(r_ix.effective_egress_stages().is_empty());

        let r_3hop = rules.iter().find(|r| r.name == "Legacy-3Hop").unwrap();
        assert_eq!(r_3hop.proxy_protocol_send, ProxyProtocolVersion::V1);
        assert_eq!(
            r_3hop.effective_egress_stages(),
            vec![RuleHopStage {
                nodes: vec![RuleHopEndpoint {
                    node_id: egress_id,
                    port: 30003,
                    outbound_ip: Some("3.3.3.3".into()),
                    enabled: true,
                }],
                load_balance_strategy: LoadBalanceStrategy::First,
                proxy_protocol: true,
            }]
        );

        migrated.pool().close().await;
        for suffix in ["", "-wal", "-shm"] {
            let _ = std::fs::remove_file(format!("{path_str}{suffix}"));
        }
    }

    #[tokio::test]
    async fn multi_entry_apply_traffic_sums_all_entry_hops_and_ignores_downstream_hops() {
        let db = Db::connect(":memory:").await.unwrap();
        let entry1 = db
            .create_node(&sample_node_req("E1", NodeRole::Entry, "1.1.1.1", ""), "t1")
            .await
            .unwrap();
        let entry2 = db
            .create_node(&sample_node_req("E2", NodeRole::Entry, "1.1.1.2", ""), "t2")
            .await
            .unwrap();
        let exit1 = db
            .create_node(
                &sample_node_req("X1", NodeRole::Exit, "2.2.2.1", "10.0.1.1"),
                "t3",
            )
            .await
            .unwrap();
        let egress1 = db
            .create_node(&sample_node_req("G1", NodeRole::Egress, "3.3.3.1", ""), "t4")
            .await
            .unwrap();

        let rule = db
            .create_rule(
                &CreateRuleRequest {
                    name: "Parallel-Entry".into(),
                    enabled: true,
                    mode: RuleMode::IxChain,
                    protocol: Protocol::Tcp,
                    entry_node_id: entry1.id,
                    listen_port: Some(10001),
                    entry_outbound_ip: None,
                    exit_node_id: Some(exit1.id),
                    ix_port: Some(20001),
                    exit_outbound_ip: None,
                    egress_node_id: Some(egress1.id),
                    egress_port: Some(30001),
                    egress_outbound_ip: None,
                    egress_proxy_protocol: true,
                    entry_hops: vec![
                        RuleHopEndpoint {
                            node_id: entry1.id,
                            port: 10001,
                            outbound_ip: None,
                            enabled: true,
                        },
                        RuleHopEndpoint {
                            node_id: entry2.id,
                            port: 10002,
                            outbound_ip: None,
                            enabled: true,
                        },
                    ],
                    exit_hops: vec![RuleHopEndpoint {
                        node_id: exit1.id,
                        port: 20001,
                        outbound_ip: None,
                        enabled: true,
                    }],
                    ix_load_balance_strategy: LoadBalanceStrategy::Failover,
                    egress_stages: vec![RuleHopStage {
                        nodes: vec![RuleHopEndpoint {
                            node_id: egress1.id,
                            port: 30001,
                            outbound_ip: None,
                            enabled: true,
                        }],
                        load_balance_strategy: LoadBalanceStrategy::First,
                        proxy_protocol: true,
                    }],
                    targets: vec![RuleTarget {
                        host: "8.8.8.8".into(),
                        port: 443,
                        enabled: true,
                        landing_node_id: None,
                        landing_protocol: None,
                    }],
                    load_balance_strategy: LoadBalanceStrategy::First,
                    proxy_protocol_send: ProxyProtocolVersion::Off,
                    ix_proxy_protocol: true,
                    rule_group: RuleGroup::default(),
                    remark: String::new(),
                },
                10001,
                Some(20001),
                Some(30001),
            )
            .await
            .unwrap();

        let d1 = db
            .apply_traffic(
                entry1.id,
                &[TrafficDelta {
                    rule_id: rule.id,
                    upload: 100,
                    download: 200,
                }],
            )
            .await
            .unwrap();
        assert_eq!(d1.len(), 1);

        let d2 = db
            .apply_traffic(
                entry2.id,
                &[TrafficDelta {
                    rule_id: rule.id,
                    upload: 300,
                    download: 400,
                }],
            )
            .await
            .unwrap();
        assert_eq!(d2.len(), 1);

        // Downstream IX and Egress hops must NOT add to rule bytes
        let dx = db
            .apply_traffic(
                exit1.id,
                &[TrafficDelta {
                    rule_id: rule.id,
                    upload: 9_999,
                    download: 9_999,
                }],
            )
            .await
            .unwrap();
        assert!(dx.is_empty());

        let dg = db
            .apply_traffic(
                egress1.id,
                &[TrafficDelta {
                    rule_id: rule.id,
                    upload: 8_888,
                    download: 8_888,
                }],
            )
            .await
            .unwrap();
        assert!(dg.is_empty());

        let updated = db.get_rule(rule.id).await.unwrap().unwrap();
        assert_eq!(updated.upload_bytes, 400);
        assert_eq!(updated.download_bytes, 600);
    }

    #[tokio::test]
    async fn count_rules_referencing_node_and_node_views_include_secondary_and_stage2_nodes() {
        let db = Db::connect(":memory:").await.unwrap();
        let e1 = db
            .create_node(&sample_node_req("E1", NodeRole::Entry, "1.1.1.1", ""), "t1")
            .await
            .unwrap();
        let e2 = db
            .create_node(&sample_node_req("E2", NodeRole::Entry, "1.1.1.2", ""), "t2")
            .await
            .unwrap();
        let x1 = db
            .create_node(
                &sample_node_req("X1", NodeRole::Exit, "2.2.2.1", "10.0.1.1"),
                "t3",
            )
            .await
            .unwrap();
        let x2 = db
            .create_node(
                &sample_node_req("X2", NodeRole::Exit, "2.2.2.2", "10.0.1.2"),
                "t4",
            )
            .await
            .unwrap();
        let g1 = db
            .create_node(&sample_node_req("G1", NodeRole::Egress, "3.3.3.1", ""), "t5")
            .await
            .unwrap();
        let g2 = db
            .create_node(&sample_node_req("G2", NodeRole::Egress, "3.3.3.2", ""), "t6")
            .await
            .unwrap();
        let unused = db
            .create_node(&sample_node_req("Spare", NodeRole::Relay, "4.4.4.4", ""), "t7")
            .await
            .unwrap();

        db.create_rule(
            &CreateRuleRequest {
                name: "Four-Stage".into(),
                enabled: true,
                mode: RuleMode::IxChain,
                protocol: Protocol::Tcp,
                entry_node_id: e1.id,
                listen_port: Some(10001),
                entry_outbound_ip: None,
                exit_node_id: Some(x1.id),
                ix_port: Some(20001),
                exit_outbound_ip: None,
                egress_node_id: Some(g1.id),
                egress_port: Some(30001),
                egress_outbound_ip: None,
                egress_proxy_protocol: false,
                entry_hops: vec![
                    RuleHopEndpoint {
                        node_id: e1.id,
                        port: 10001,
                        outbound_ip: None,
                        enabled: true,
                    },
                    RuleHopEndpoint {
                        node_id: e2.id,
                        port: 10002,
                        outbound_ip: None,
                        enabled: true,
                    },
                ],
                exit_hops: vec![
                    RuleHopEndpoint {
                        node_id: x1.id,
                        port: 20001,
                        outbound_ip: None,
                        enabled: true,
                    },
                    RuleHopEndpoint {
                        node_id: x2.id,
                        port: 20002,
                        outbound_ip: None,
                        enabled: true,
                    },
                ],
                ix_load_balance_strategy: LoadBalanceStrategy::RoundRobin,
                egress_stages: vec![
                    RuleHopStage {
                        nodes: vec![RuleHopEndpoint {
                            node_id: g1.id,
                            port: 30001,
                            outbound_ip: None,
                            enabled: true,
                        }],
                        load_balance_strategy: LoadBalanceStrategy::First,
                        proxy_protocol: false,
                    },
                    RuleHopStage {
                        nodes: vec![RuleHopEndpoint {
                            node_id: g2.id,
                            port: 30002,
                            outbound_ip: None,
                            enabled: true,
                        }],
                        load_balance_strategy: LoadBalanceStrategy::First,
                        proxy_protocol: false,
                    },
                ],
                targets: vec![RuleTarget {
                    host: "9.9.9.9".into(),
                    port: 443,
                    enabled: true,
                    landing_node_id: None,
                    landing_protocol: None,
                }],
                load_balance_strategy: LoadBalanceStrategy::First,
                proxy_protocol_send: ProxyProtocolVersion::Off,
                ix_proxy_protocol: false,
                rule_group: RuleGroup::default(),
                remark: String::new(),
            },
            10001,
            Some(20001),
            Some(30001),
        )
        .await
        .unwrap();

        for nid in [e1.id, e2.id, x1.id, x2.id, g1.id, g2.id] {
            assert_eq!(db.count_rules_referencing_node(nid).await.unwrap(), 1);
        }
        assert_eq!(db.count_rules_referencing_node(unused.id).await.unwrap(), 0);

        let views = db.list_node_views().await.unwrap();
        for nid in [e1.id, e2.id, x1.id, x2.id, g1.id, g2.id] {
            let v = views.iter().find(|v| v.node.id == nid).unwrap();
            assert_eq!(v.rule_count, 1, "node {nid} view rule_count");
        }
        assert_eq!(
            views.iter().find(|v| v.node.id == unused.id).unwrap().rule_count,
            0
        );
    }

    #[tokio::test]
    async fn node_role_overseas_direct_and_blocked_protocols_persist_and_migrate() {
        let db = Db::connect(":memory:").await.unwrap();

        let od = db
            .create_node(
                &sample_node_req("US-GIA-1", NodeRole::OverseasDirect, "9.9.9.9", ""),
                "tok-od",
            )
            .await
            .unwrap();
        assert_eq!(od.role, NodeRole::OverseasDirect);
        assert!(od.blocked_protocols.is_empty());

        // Exit/Egress with omitted blocked_protocols defaults to HTTP + TLS blocked
        let exit = db
            .create_node(
                &sample_node_req("HK-IX-1", NodeRole::Exit, "2.2.2.2", "10.0.0.2"),
                "tok-exit",
            )
            .await
            .unwrap();
        assert_eq!(
            exit.blocked_protocols,
            BlockedProtocol::DEFAULT_BLOCKED.to_vec()
        );

        // Explicit empty [] is preserved
        let mut egress_req = sample_node_req("JP-EG-1", NodeRole::Egress, "3.3.3.3", "");
        egress_req.blocked_protocols = Some(Vec::new());
        let egress = db.create_node(&egress_req, "tok-eg").await.unwrap();
        assert!(egress.blocked_protocols.is_empty());

        // Migrations backfill existing exit/egress nodes to HTTP + TLS default once:
        // (a) pre-v1.4.0 DB without blocked_protocols_json
        // (b) pre-backfill v1.4.0 DB with empty '[ ]' and custom subset
        // (c) previously all-4 migrated DB relaxed once to HTTP + TLS
        // while preserving custom subsets, empty [] and explicit all-4 on later restarts.
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let db_path = std::env::temp_dir().join(format!(
            "conduit_deck_bp_mig_{}_{}.db",
            std::process::id(),
            nanos
        ));
        let path_str = db_path.to_str().unwrap();
        let _ = std::fs::remove_file(&db_path);
        {
            let old = Db::connect(path_str).await.unwrap();
            old.create_node(
                &sample_node_req("Old-Exit", NodeRole::Exit, "4.4.4.4", "10.1.1.1"),
                "tok-old-exit",
            )
            .await
            .unwrap();
            let mut eg_req = sample_node_req("Old-Egress", NodeRole::Egress, "5.5.5.5", "");
            eg_req.blocked_protocols = Some(Vec::new());
            old.create_node(&eg_req, "tok-old-egress")
                .await
                .unwrap();
            old.create_node(
                &sample_node_req("Old-Entry", NodeRole::Entry, "6.6.6.6", ""),
                "tok-old-entry",
            )
            .await
            .unwrap();
            old.pool().close().await;
        }
        {
            let opts = SqliteConnectOptions::new().filename(&db_path);
            let raw = SqlitePoolOptions::new()
                .max_connections(1)
                .connect_with(opts)
                .await
                .unwrap();
            sqlx::query("ALTER TABLE nodes DROP COLUMN blocked_protocols_json")
                .execute(&raw)
                .await
                .unwrap();
            sqlx::query("DROP TABLE IF EXISTS schema_migrations")
                .execute(&raw)
                .await
                .unwrap();
            raw.close().await;
        }
        let migrated = Db::connect(path_str).await.unwrap();
        let nodes = migrated.list_nodes().await.unwrap();
        assert_eq!(nodes.len(), 3);
        let find_node = |list: &[Node], name: &str| -> Node {
            list.iter().find(|n| n.name == name).unwrap().clone()
        };
        assert_eq!(
            find_node(&nodes, "Old-Exit").blocked_protocols,
            BlockedProtocol::DEFAULT_BLOCKED.to_vec()
        );
        assert_eq!(
            find_node(&nodes, "Old-Egress").blocked_protocols,
            BlockedProtocol::DEFAULT_BLOCKED.to_vec()
        );
        assert!(find_node(&nodes, "Old-Entry").blocked_protocols.is_empty());
        migrated.pool().close().await;

        // Pre-backfill v1.4.0 DB: column already exists with untouched '[ ]' and custom subset
        {
            let opts = SqliteConnectOptions::new().filename(&db_path);
            let raw = SqlitePoolOptions::new()
                .max_connections(1)
                .connect_with(opts)
                .await
                .unwrap();
            sqlx::query("DROP TABLE IF EXISTS schema_migrations")
                .execute(&raw)
                .await
                .unwrap();
            sqlx::query("UPDATE nodes SET blocked_protocols_json = '[ ]' WHERE name = 'Old-Exit'")
                .execute(&raw)
                .await
                .unwrap();
            sqlx::query(
                r#"UPDATE nodes SET blocked_protocols_json = '["socks"]' WHERE name = 'Old-Egress'"#,
            )
            .execute(&raw)
            .await
            .unwrap();
            raw.close().await;
        }
        let backfilled = Db::connect(path_str).await.unwrap();
        let backfilled_nodes = backfilled.list_nodes().await.unwrap();
        assert_eq!(
            find_node(&backfilled_nodes, "Old-Exit").blocked_protocols,
            BlockedProtocol::DEFAULT_BLOCKED.to_vec()
        );
        assert_eq!(
            find_node(&backfilled_nodes, "Old-Egress").blocked_protocols,
            vec![BlockedProtocol::Socks]
        );
        assert!(find_node(&backfilled_nodes, "Old-Entry")
            .blocked_protocols
            .is_empty());
        backfilled.pool().close().await;

        // Previously all-4 migrated DB (only default migration recorded): relaxes all-4 rows to HTTP+TLS
        {
            let opts = SqliteConnectOptions::new().filename(&db_path);
            let raw = SqlitePoolOptions::new()
                .max_connections(1)
                .connect_with(opts)
                .await
                .unwrap();
            sqlx::query(
                "DELETE FROM schema_migrations WHERE name = '20261213_relax_default_blocked_protocols_http_tls'",
            )
            .execute(&raw)
            .await
            .unwrap();
            sqlx::query(
                r#"UPDATE nodes SET blocked_protocols_json = '["socks","fet","http","tls"]' WHERE name = 'Old-Exit'"#,
            )
            .execute(&raw)
            .await
            .unwrap();
            sqlx::query(
                r#"UPDATE nodes SET blocked_protocols_json = '["socks"]' WHERE name = 'Old-Egress'"#,
            )
            .execute(&raw)
            .await
            .unwrap();
            raw.close().await;
        }
        let relaxed = Db::connect(path_str).await.unwrap();
        let relaxed_nodes = relaxed.list_nodes().await.unwrap();
        assert_eq!(
            find_node(&relaxed_nodes, "Old-Exit").blocked_protocols,
            BlockedProtocol::DEFAULT_BLOCKED.to_vec()
        );
        assert_eq!(
            find_node(&relaxed_nodes, "Old-Egress").blocked_protocols,
            vec![BlockedProtocol::Socks]
        );
        assert!(find_node(&relaxed_nodes, "Old-Entry")
            .blocked_protocols
            .is_empty());

        // Subsequent restarts preserve both explicit [] and explicit all-4 overrides
        let mut cleared_exit = find_node(&relaxed_nodes, "Old-Exit");
        cleared_exit.blocked_protocols = Vec::new();
        assert!(relaxed.update_node_record(&cleared_exit).await.unwrap());
        let mut all_egress = find_node(&relaxed_nodes, "Old-Egress");
        all_egress.blocked_protocols = BlockedProtocol::ALL.to_vec();
        assert!(relaxed.update_node_record(&all_egress).await.unwrap());
        relaxed.pool().close().await;

        let reopened = Db::connect(path_str).await.unwrap();
        let reopened_nodes = reopened.list_nodes().await.unwrap();
        assert!(find_node(&reopened_nodes, "Old-Exit")
            .blocked_protocols
            .is_empty());
        assert_eq!(
            find_node(&reopened_nodes, "Old-Egress").blocked_protocols,
            BlockedProtocol::ALL.to_vec()
        );
        reopened.pool().close().await;
        for suffix in ["", "-wal", "-shm"] {
            let _ = std::fs::remove_file(format!("{path_str}{suffix}"));
        }
    }

    #[tokio::test]
    async fn node_status_filters_virtual_and_docker_interfaces_on_write_and_read() {
        let db = Db::connect(":memory:").await.unwrap();
        let node = db
            .create_node(
                &sample_node_req("Turin-Mix", NodeRole::OverseasDirect, "216.236.61.26", ""),
                "tok-iface-filter",
            )
            .await
            .unwrap();

        let report = NodeStatusReport {
            node_version: "1.4.0".into(),
            cpu_usage: 1.0,
            mem_usage: 2.0,
            active_connections: 0,
            uptime_secs: 60,
            interfaces: vec![
                NodeInterfaceInfo {
                    name: "docker0".into(),
                    ipv4: "172.17.0.1".into(),
                },
                NodeInterfaceInfo {
                    name: "br-35c1af5f8d90".into(),
                    ipv4: "172.19.0.1".into(),
                },
                NodeInterfaceInfo {
                    name: "virbr0".into(),
                    ipv4: "192.168.122.1".into(),
                },
                NodeInterfaceInfo {
                    name: "eth0".into(),
                    ipv4: "169.254.1.1".into(),
                },
                NodeInterfaceInfo {
                    name: "br0".into(),
                    ipv4: "138.252.162.111".into(),
                },
                NodeInterfaceInfo {
                    name: "eth0".into(),
                    ipv4: "216.236.61.26".into(),
                },
            ],
            listener_errors: vec![],
            traffic: vec![],
            occupied_tcp_ports: vec![],
            occupied_udp_ports: vec![],
            rule_latencies: vec![],
            security_health: None,
            terminal_disabled: false,
            applied_revision: Some(1),
            nic_rx_delta: None,
            nic_tx_delta: None,
            landing_protocols: vec![],
            tcp_state: None,
            flow_snapshot: None,
            edge_status: None,
        };

        db.upsert_node_status(node.id, &report).await.unwrap();

        let stored_raw: String =
            sqlx::query_scalar("SELECT interfaces_json FROM node_runtime_status WHERE node_id = ?")
                .bind(node.id)
                .fetch_one(db.pool())
                .await
                .unwrap();
        let stored_ifaces: Vec<NodeInterfaceInfo> = serde_json::from_str(&stored_raw).unwrap();
        assert_eq!(
            stored_ifaces,
            vec![
                NodeInterfaceInfo {
                    name: "br0".into(),
                    ipv4: "138.252.162.111".into(),
                },
                NodeInterfaceInfo {
                    name: "eth0".into(),
                    ipv4: "216.236.61.26".into(),
                },
            ]
        );

        // Simulate legacy dirty DB row directly before read
        let legacy_dirty = serde_json::to_string(&vec![
            NodeInterfaceInfo {
                name: "docker0".into(),
                ipv4: "172.17.0.1".into(),
            },
            NodeInterfaceInfo {
                name: "br-abc123".into(),
                ipv4: "172.24.0.1".into(),
            },
            NodeInterfaceInfo {
                name: "virbr0".into(),
                ipv4: "192.168.122.1".into(),
            },
            NodeInterfaceInfo {
                name: "br0".into(),
                ipv4: "193.227.109.112".into(),
            },
            NodeInterfaceInfo {
                name: "ens5".into(),
                ipv4: "10.0.16.10".into(),
            },
        ])
        .unwrap();
        sqlx::query("UPDATE node_runtime_status SET interfaces_json = ? WHERE node_id = ?")
            .bind(&legacy_dirty)
            .bind(node.id)
            .execute(db.pool())
            .await
            .unwrap();

        let views = db.list_node_views().await.unwrap();
        let view = views.into_iter().find(|v| v.node.id == node.id).unwrap();
        assert_eq!(
            view.runtime.interfaces,
            vec![
                NodeInterfaceInfo {
                    name: "br0".into(),
                    ipv4: "193.227.109.112".into(),
                },
                NodeInterfaceInfo {
                    name: "ens5".into(),
                    ipv4: "10.0.16.10".into(),
                },
            ]
        );
    }

    #[tokio::test]
    async fn ix_node_pairs_roundtrip_and_cleanup() {
        let db = Db::connect(":memory:").await.unwrap();
        let entry1 = db
            .create_node(
                &sample_node_req("Entry-1", NodeRole::Entry, "1.1.1.1", ""),
                "tok-e1",
            )
            .await
            .unwrap();
        let entry2 = db
            .create_node(
                &sample_node_req("Entry-2", NodeRole::Entry, "1.1.1.2", ""),
                "tok-e2",
            )
            .await
            .unwrap();
        let exit1 = db
            .create_node(
                &sample_node_req("Exit-1", NodeRole::Exit, "2.2.2.1", "10.0.0.1"),
                "tok-x1",
            )
            .await
            .unwrap();
        let exit2 = db
            .create_node(
                &sample_node_req("Exit-2", NodeRole::Exit, "2.2.2.2", "10.0.0.2"),
                "tok-x2",
            )
            .await
            .unwrap();

        // Initially empty (no automatic backfill)
        assert!(db.list_ix_pairs().await.unwrap().is_empty());

        let saved = db
            .replace_all_ix_pairs(&[
                IxNodePair {
                    entry_node_id: entry1.id,
                    exit_node_id: exit2.id,
                },
                IxNodePair {
                    entry_node_id: entry1.id,
                    exit_node_id: exit1.id,
                },
                IxNodePair {
                    entry_node_id: entry1.id,
                    exit_node_id: exit1.id,
                },
                IxNodePair {
                    entry_node_id: entry2.id,
                    exit_node_id: exit2.id,
                },
            ])
            .await
            .unwrap();
        assert_eq!(saved.len(), 3);

        let views = db.list_node_views().await.unwrap();
        let find = |id: i64| views.iter().find(|v| v.node.id == id).unwrap();
        assert_eq!(find(entry1.id).paired_ix_node_ids, vec![exit1.id, exit2.id]);
        assert_eq!(find(entry2.id).paired_ix_node_ids, vec![exit2.id]);
        assert_eq!(find(exit1.id).paired_ix_node_ids, vec![entry1.id]);
        assert_eq!(
            find(exit2.id).paired_ix_node_ids,
            vec![entry1.id, entry2.id]
        );

        // Per-node update from exit side replaces only that exit's entries
        db.set_node_ix_pairs(exit2.id, NodeRole::Exit, &[entry2.id])
            .await
            .unwrap();
        let views2 = db.list_node_views().await.unwrap();
        let find2 = |id: i64| views2.iter().find(|v| v.node.id == id).unwrap();
        assert_eq!(find2(entry1.id).paired_ix_node_ids, vec![exit1.id]);
        assert_eq!(find2(exit2.id).paired_ix_node_ids, vec![entry2.id]);

        // Deleting a node removes its pairs
        db.delete_node(exit1.id).await.unwrap();
        let pairs_after = db.list_ix_pairs().await.unwrap();
        assert_eq!(
            pairs_after,
            vec![IxNodePair {
                entry_node_id: entry2.id,
                exit_node_id: exit2.id,
            }]
        );
    }

    #[tokio::test]
    async fn edge_certs_sites_and_traffic_deltas_round_trip() {
        let db = Db::connect(":memory:").await.unwrap();
        let mut req = sample_node_req("JP-Edge-1", NodeRole::OverseasDirect, "203.0.113.10", "");
        req.edge_enabled = true;
        req.edge_region = Some(EdgeRegion::Jp);
        req.edge_http_port = 8080;
        req.edge_https_port = 8443;
        let node = db.create_node(&req, "tok-edge-1").await.unwrap();
        assert!(node.edge_enabled);
        assert_eq!(node.edge_region, Some(EdgeRegion::Jp));
        assert_eq!(node.edge_http_port, 8080);
        assert_eq!(node.edge_https_port, 8443);

        let cert = db
            .upsert_edge_cert(
                "*.example.com",
                "dns_cf",
                "CERT-PEM",
                "KEY-PEM",
                Some("2027-06-01T00:00:00Z"),
                "active",
                "",
            )
            .await
            .unwrap();
        assert_eq!(cert.domain, "*.example.com");
        assert_eq!(cert.status, "active");

        let site = db
            .create_edge_site(&EdgeSite {
                id: 0,
                name: "Demo Web".into(),
                enabled: true,
                domains: vec!["app.example.com".into()],
                regions: vec![EdgeRegion::Jp, EdgeRegion::Hk],
                origin_url: "https://198.51.100.20:8443".into(),
                origin_node_id: Some(node.id),
                origin_host_header: "app.example.com".into(),
                preserve_host: false,
                origin_insecure_tls: true,
                enable_https: true,
                force_https: true,
                enable_websocket: true,
                basic_auth_enabled: true,
                basic_auth_user: "admin".into(),
                basic_auth_pass: "secret123".into(),
                dns_sync_enabled: true,
                dns_sync_status: "pending".into(),
                dns_last_error: String::new(),
                dns_synced_ips: Vec::new(),
                cert_id: Some(cert.id),
                requests_total: 0,
                bytes_in_total: 0,
                bytes_out_total: 0,
                status_2xx_total: 0,
                status_4xx_total: 0,
                status_5xx_total: 0,
                waf_config: EdgeWafConfig {
                    enabled: true,
                    block_sensitive_paths: true,
                    ..EdgeWafConfig::default()
                },
                waf_blocked_total: 0,
                waf_challenged_total: 0,
                waf_observed_total: 0,
                remark: "edge test".into(),
                created_at: String::new(),
                updated_at: String::new(),
            })
            .await
            .unwrap();

        let report = NodeStatusReport {
            node_version: "1.9.0".into(),
            cpu_usage: 1.0,
            mem_usage: 2.0,
            active_connections: 0,
            uptime_secs: 10,
            interfaces: vec![],
            listener_errors: vec![],
            traffic: vec![],
            occupied_tcp_ports: vec![],
            occupied_udp_ports: vec![],
            rule_latencies: vec![],
            security_health: None,
            terminal_disabled: false,
            applied_revision: Some(1),
            nic_rx_delta: None,
            nic_tx_delta: None,
            landing_protocols: vec![],
            tcp_state: None,
            flow_snapshot: None,
            edge_status: Some(NodeEdgeStatus {
                running: true,
                http_listening: true,
                https_listening: true,
                active_routes: 1,
                loaded_certs: 1,
                last_error: None,
                site_deltas: vec![EdgeSiteTrafficDelta {
                    site_id: site.id,
                    requests: 42,
                    bytes_in: 1200,
                    bytes_out: 98000,
                    status_2xx: 40,
                    status_4xx: 2,
                    status_5xx: 0,
                    waf_blocked: 3,
                    waf_challenged: 1,
                    waf_observed: 2,
                }],
                waf_events: vec![EdgeWafEvent {
                    id: 0,
                    site_id: site.id,
                    site_name: String::new(),
                    node_id: node.id,
                    node_name: String::new(),
                    client_ip: "198.51.100.7".into(),
                    host: "app.example.com".into(),
                    method: "GET".into(),
                    path: "/.env".into(),
                    rule: "sensitive_path".into(),
                    action: "block".into(),
                    status: 403,
                    user_agent: "curl/8.0".into(),
                    created_at: String::new(),
                }],
            }),
        };
        db.upsert_node_status(node.id, &report).await.unwrap();

        let updated_site = db.get_edge_site(site.id).await.unwrap().unwrap();
        assert_eq!(updated_site.requests_total, 42);
        assert_eq!(updated_site.bytes_in_total, 1200);
        assert_eq!(updated_site.bytes_out_total, 98000);
        assert_eq!(updated_site.status_2xx_total, 40);
        assert_eq!(updated_site.status_4xx_total, 2);
        assert!(updated_site.waf_config.enabled);
        assert!(updated_site.waf_config.block_sensitive_paths);
        assert_eq!(updated_site.waf_blocked_total, 3);
        assert_eq!(updated_site.waf_challenged_total, 1);
        assert_eq!(updated_site.waf_observed_total, 2);

        let waf_events = db.list_edge_waf_events(Some(site.id), 20).await.unwrap();
        assert_eq!(waf_events.len(), 1);
        assert_eq!(waf_events[0].site_name, "Demo Web");
        assert_eq!(waf_events[0].node_name, "JP-Edge-1");
        assert_eq!(waf_events[0].rule, "sensitive_path");
        db.clear_edge_waf_events(Some(site.id)).await.unwrap();
        assert!(db
            .list_edge_waf_events(Some(site.id), 20)
            .await
            .unwrap()
            .is_empty());

        let views = db.list_node_views().await.unwrap();
        let edge_st = views
            .iter()
            .find(|v| v.node.id == node.id)
            .unwrap()
            .runtime
            .edge_status
            .as_ref()
            .unwrap();
        assert!(edge_st.running);
        assert!(edge_st.site_deltas.is_empty());
        assert!(edge_st.waf_events.is_empty());

        db.update_edge_site_dns_state(site.id, "synced", "", &["203.0.113.10".into()])
            .await
            .unwrap();
        let synced = db.get_edge_site(site.id).await.unwrap().unwrap();
        assert_eq!(synced.dns_sync_status, "synced");
        assert_eq!(synced.dns_synced_ips, vec!["203.0.113.10".to_string()]);
    }
}
