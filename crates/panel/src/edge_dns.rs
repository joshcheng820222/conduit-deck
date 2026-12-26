use std::collections::HashSet;
use std::net::IpAddr;
use std::time::Duration;

use conduit_deck_shared::models::{normalize_edge_domain, EdgeSite};
use conduit_deck_shared::protocol::NodeView;
use serde::Deserialize;
use serde_json::json;

use crate::api::AppState;
use crate::db::{AcmeSettingsRecord, Db};

const CF_API_BASE: &str = "https://api.cloudflare.com/client/v4";
const DNS_RECONCILE_INTERVAL_SECS: u64 = 15;

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct CfDnsRecord {
    pub id: String,
    #[serde(rename = "type")]
    pub record_type: String,
    pub name: String,
    pub content: String,
    #[serde(default)]
    pub proxied: bool,
    #[serde(default)]
    pub ttl: u32,
}

#[derive(Debug, Deserialize)]
struct CfResponse<T> {
    success: bool,
    #[serde(default)]
    result: Option<T>,
    #[serde(default)]
    errors: Vec<CfErrorItem>,
}

#[derive(Debug, Deserialize)]
struct CfErrorItem {
    #[serde(default)]
    message: String,
}

#[derive(Debug, Deserialize)]
struct CfZone {
    id: String,
    #[allow(dead_code)]
    name: String,
}

fn format_cf_errors(errors: &[CfErrorItem]) -> String {
    if errors.is_empty() {
        "Cloudflare API 返回失败".to_string()
    } else {
        errors
            .iter()
            .map(|e| e.message.trim())
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join("; ")
    }
}

pub fn extract_cf_creds(acme: &AcmeSettingsRecord) -> Option<(String, Option<String>)> {
    let kv = acme.credentials.get("dns_cf")?;
    let token = kv.get("CF_Token")?.trim();
    if token.is_empty() {
        return None;
    }
    let zone_id = kv
        .get("CF_Zone_ID")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    Some((token.to_string(), zone_id))
}

pub async fn is_cf_dns_configured(db: &Db) -> bool {
    db.get_acme_settings()
        .await
        .ok()
        .and_then(|s| extract_cf_creds(&s))
        .is_some()
}

/// Computes `(healthy_v4, healthy_v6, owned_v4, owned_v6)` for a site.
///
/// - `healthy_*` are public IPs of online, edge-enabled nodes in `site.regions`
///   whose built-in edge engine is running.
/// - `owned_*` are public IPs of all edge-enabled nodes plus previously synced
///   IPs recorded on the site, so stale ConduitDeck records can be removed safely
///   without ever touching unrelated third-party DNS records.
pub fn collect_site_ip_sets(
    site: &EdgeSite,
    node_views: &[NodeView],
) -> (Vec<String>, Vec<String>, HashSet<String>, HashSet<String>) {
    let mut healthy_v4 = Vec::new();
    let mut healthy_v6 = Vec::new();
    let mut owned_v4 = HashSet::new();
    let mut owned_v6 = HashSet::new();

    for ip_str in &site.dns_synced_ips {
        if let Ok(ip) = ip_str.trim().parse::<IpAddr>() {
            match ip {
                IpAddr::V4(v4) => {
                    owned_v4.insert(v4.to_string());
                }
                IpAddr::V6(v6) => {
                    owned_v6.insert(v6.to_string());
                }
            }
        }
    }

    for view in node_views {
        if !view.node.edge_enabled {
            continue;
        }
        let Ok(ip) = view.node.public_ip.trim().parse::<IpAddr>() else {
            continue;
        };
        let ip_s = ip.to_string();
        match ip {
            IpAddr::V4(_) => {
                owned_v4.insert(ip_s.clone());
            }
            IpAddr::V6(_) => {
                owned_v6.insert(ip_s.clone());
            }
        }

        let in_region = view
            .node
            .edge_region
            .is_some_and(|r| site.regions.contains(&r));
        let edge_running = view
            .runtime
            .edge_status
            .as_ref()
            .is_some_and(|st| st.running && (st.http_listening || st.https_listening));
        if in_region && view.runtime.online && edge_running {
            match ip {
                IpAddr::V4(_) => {
                    if !healthy_v4.contains(&ip_s) {
                        healthy_v4.push(ip_s);
                    }
                }
                IpAddr::V6(_) => {
                    if !healthy_v6.contains(&ip_s) {
                        healthy_v6.push(ip_s);
                    }
                }
            }
        }
    }

    healthy_v4.sort();
    healthy_v6.sort();
    (healthy_v4, healthy_v6, owned_v4, owned_v6)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DnsReconcilePlan {
    pub to_create: Vec<String>,
    pub to_unproxy: Vec<CfDnsRecord>,
    pub to_delete: Vec<CfDnsRecord>,
}

/// Pure reconciliation planner:
/// - Ensures every desired IP has a gray-cloud (`proxied=false`) record.
/// - Only deletes stale records whose IP belongs to `owned_ips`.
/// - When `allow_delete_when_empty` is `false` and `desired_ips` is empty,
///   preserves all existing records (zero-healthy safety guard).
/// - When `allow_delete_when_empty` is `true` (i.e. the other address family
///   still has healthy IPs), stale records in `owned_ips` are removed cleanly.
pub fn reconcile_dns_plan(
    existing: &[CfDnsRecord],
    desired_ips: &[String],
    owned_ips: &HashSet<String>,
    allow_delete_when_empty: bool,
) -> DnsReconcilePlan {
    if desired_ips.is_empty() && !allow_delete_when_empty {
        return DnsReconcilePlan {
            to_create: Vec::new(),
            to_unproxy: Vec::new(),
            to_delete: Vec::new(),
        };
    }

    let desired_set: HashSet<&str> = desired_ips.iter().map(String::as_str).collect();
    let mut existing_ips: HashSet<&str> = HashSet::new();
    let mut to_unproxy = Vec::new();
    let mut to_delete = Vec::new();

    for rec in existing {
        let content = rec.content.trim();
        existing_ips.insert(content);
        if desired_set.contains(content) {
            if rec.proxied {
                to_unproxy.push(rec.clone());
            }
        } else if owned_ips.contains(content) {
            to_delete.push(rec.clone());
        }
    }

    let to_create: Vec<String> = desired_ips
        .iter()
        .filter(|ip| !existing_ips.contains(ip.as_str()))
        .cloned()
        .collect();

    DnsReconcilePlan {
        to_create,
        to_unproxy,
        to_delete,
    }
}

async fn resolve_cf_zone_id(
    client: &reqwest::Client,
    token: &str,
    domain: &str,
    configured_zone_id: Option<&str>,
) -> Result<String, String> {
    if let Some(zid) = configured_zone_id {
        return Ok(zid.to_string());
    }
    let clean = domain.strip_prefix("*.").unwrap_or(domain);
    let labels: Vec<&str> = clean.split('.').collect();
    for i in 0..labels.len().saturating_sub(1) {
        let candidate = labels[i..].join(".");
        let url = format!("{CF_API_BASE}/zones?name={candidate}&status=active");
        let resp = client
            .get(&url)
            .bearer_auth(token)
            .send()
            .await
            .map_err(|e| format!("查询 Cloudflare Zone 失败: {e}"))?;
        let parsed: CfResponse<Vec<CfZone>> = resp
            .json()
            .await
            .map_err(|e| format!("解析 Cloudflare Zone 响应失败: {e}"))?;
        if !parsed.success {
            return Err(format_cf_errors(&parsed.errors));
        }
        if let Some(zones) = parsed.result {
            if let Some(first) = zones.into_iter().next() {
                return Ok(first.id);
            }
        }
    }
    Err(format!("未在 Cloudflare 找到域名 {domain} 对应的 Zone"))
}

async fn list_cf_records(
    client: &reqwest::Client,
    token: &str,
    zone_id: &str,
    record_type: &str,
    name: &str,
) -> Result<Vec<CfDnsRecord>, String> {
    let url = format!(
        "{CF_API_BASE}/zones/{zone_id}/dns_records?type={record_type}&name={name}&per_page=100"
    );
    let resp = client
        .get(&url)
        .bearer_auth(token)
        .send()
        .await
        .map_err(|e| format!("查询 Cloudflare DNS 记录失败: {e}"))?;
    let parsed: CfResponse<Vec<CfDnsRecord>> = resp
        .json()
        .await
        .map_err(|e| format!("解析 Cloudflare DNS 记录失败: {e}"))?;
    if !parsed.success {
        return Err(format_cf_errors(&parsed.errors));
    }
    Ok(parsed.result.unwrap_or_default())
}

async fn sync_record_type(
    client: &reqwest::Client,
    token: &str,
    zone_id: &str,
    domain: &str,
    record_type: &str,
    desired: &[String],
    owned: &HashSet<String>,
    allow_delete_when_empty: bool,
) -> Result<(), String> {
    let existing = list_cf_records(client, token, zone_id, record_type, domain).await?;
    let plan = reconcile_dns_plan(&existing, desired, owned, allow_delete_when_empty);

    for ip in &plan.to_create {
        let url = format!("{CF_API_BASE}/zones/{zone_id}/dns_records");
        let resp = client
            .post(&url)
            .bearer_auth(token)
            .json(&json!({
                "type": record_type,
                "name": domain,
                "content": ip,
                "ttl": 60,
                "proxied": false
            }))
            .send()
            .await
            .map_err(|e| format!("创建 {record_type} 记录 {ip} 失败: {e}"))?;
        let parsed: CfResponse<serde_json::Value> = resp
            .json()
            .await
            .map_err(|e| format!("解析创建 DNS 响应失败: {e}"))?;
        if !parsed.success {
            return Err(format!(
                "创建 {record_type} 记录 {ip} 失败: {}",
                format_cf_errors(&parsed.errors)
            ));
        }
    }

    for rec in &plan.to_unproxy {
        let url = format!("{CF_API_BASE}/zones/{zone_id}/dns_records/{}", rec.id);
        let resp = client
            .patch(&url)
            .bearer_auth(token)
            .json(&json!({ "proxied": false, "ttl": 60 }))
            .send()
            .await
            .map_err(|e| format!("更新 {record_type} 记录 {} 为灰云失败: {e}", rec.content))?;
        let parsed: CfResponse<serde_json::Value> = resp
            .json()
            .await
            .map_err(|e| format!("解析更新 DNS 响应失败: {e}"))?;
        if !parsed.success {
            return Err(format!(
                "更新 {record_type} 记录 {} 失败: {}",
                rec.content,
                format_cf_errors(&parsed.errors)
            ));
        }
    }

    for rec in &plan.to_delete {
        let url = format!("{CF_API_BASE}/zones/{zone_id}/dns_records/{}", rec.id);
        let resp = client
            .delete(&url)
            .bearer_auth(token)
            .send()
            .await
            .map_err(|e| format!("删除过期 {record_type} 记录 {} 失败: {e}", rec.content))?;
        let parsed: CfResponse<serde_json::Value> = resp
            .json()
            .await
            .map_err(|e| format!("解析删除 DNS 响应失败: {e}"))?;
        if !parsed.success {
            return Err(format!(
                "删除过期 {record_type} 记录 {} 失败: {}",
                rec.content,
                format_cf_errors(&parsed.errors)
            ));
        }
    }

    Ok(())
}

pub async fn sync_site_dns(
    db: &Db,
    site_id: i64,
    client: &reqwest::Client,
) -> Result<(String, String, Vec<String>), String> {
    let site = db
        .get_edge_site(site_id)
        .await
        .map_err(|e| format!("读取站点失败: {e}"))?
        .ok_or_else(|| "站点不存在".to_string())?;

    if !site.dns_sync_enabled {
        let _ = db
            .update_edge_site_dns_state(site.id, "off", "", &site.dns_synced_ips)
            .await;
        return Ok(("off".to_string(), String::new(), site.dns_synced_ips));
    }

    let acme = db
        .get_acme_settings()
        .await
        .map_err(|e| format!("读取 DNS 凭据失败: {e}"))?;
    let Some((token, zone_id_opt)) = extract_cf_creds(&acme) else {
        let msg = "未配置 Cloudflare API Token（请在「系统设置 → ACME 证书」填入 dns_cf 凭据）"
            .to_string();
        let _ = db
            .update_edge_site_dns_state(site.id, "error", &msg, &site.dns_synced_ips)
            .await;
        return Err(msg);
    };

    let node_views = db
        .list_node_views()
        .await
        .map_err(|e| format!("读取节点列表失败: {e}"))?;
    let (healthy_v4, healthy_v6, owned_v4, owned_v6) = collect_site_ip_sets(&site, &node_views);
    if healthy_v4.is_empty() && healthy_v6.is_empty() {
        let msg = "所选区域暂无健康在线边缘节点，已保留现有 DNS 记录避免全站中断".to_string();
        let _ = db
            .update_edge_site_dns_state(site.id, "degraded", &msg, &site.dns_synced_ips)
            .await;
        return Ok(("degraded".to_string(), msg, site.dns_synced_ips));
    }

    let mut errors = Vec::new();
    for raw_domain in &site.domains {
        let Some(domain) = normalize_edge_domain(raw_domain) else {
            errors.push(format!("无效域名: {raw_domain}"));
            continue;
        };
        let zone_id = match resolve_cf_zone_id(client, &token, &domain, zone_id_opt.as_deref()).await
        {
            Ok(z) => z,
            Err(e) => {
                errors.push(e);
                continue;
            }
        };

        if !healthy_v4.is_empty() || !owned_v4.is_empty() {
            if let Err(e) = sync_record_type(
                client,
                &token,
                &zone_id,
                &domain,
                "A",
                &healthy_v4,
                &owned_v4,
                true,
            )
            .await
            {
                errors.push(e);
            }
        }
        if !healthy_v6.is_empty() || !owned_v6.is_empty() {
            if let Err(e) = sync_record_type(
                client,
                &token,
                &zone_id,
                &domain,
                "AAAA",
                &healthy_v6,
                &owned_v6,
                true,
            )
            .await
            {
                errors.push(e);
            }
        }
    }

    let mut combined_desired = healthy_v4;
    combined_desired.extend(healthy_v6);
    combined_desired.sort();

    if !errors.is_empty() {
        let joined = errors.join("; ").replace(&token, "[REDACTED]");
        let _ = db
            .update_edge_site_dns_state(site.id, "error", &joined, &site.dns_synced_ips)
            .await;
        return Err(joined);
    }

    let _ = db
        .update_edge_site_dns_state(site.id, "synced", "", &combined_desired)
        .await;
    Ok(("synced".to_string(), String::new(), combined_desired))
}

pub fn spawn_edge_dns_reconcile_loop(state: AppState) {
    tokio::spawn(async move {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(20))
            .build()
            .unwrap_or_default();
        let mut tick = tokio::time::interval(Duration::from_secs(DNS_RECONCILE_INTERVAL_SECS));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut last_attempt: std::collections::HashMap<i64, std::time::Instant> =
            std::collections::HashMap::new();
        loop {
            tick.tick().await;
            if !is_cf_dns_configured(&state.db).await {
                continue;
            }
            let Ok(sites) = state.db.list_edge_sites().await else {
                continue;
            };
            let Ok(node_views) = state.db.list_node_views().await else {
                continue;
            };
            for site in sites {
                if !site.enabled || !site.dns_sync_enabled {
                    continue;
                }
                let (v4, v6, _, _) = collect_site_ip_sets(&site, &node_views);
                let mut desired = v4;
                desired.extend(v6);
                desired.sort();

                let mut current = site.dns_synced_ips.clone();
                current.sort();

                let needs_sync = desired != current || site.dns_sync_status == "pending";
                let retry_err = site.dns_sync_status == "error"
                    && last_attempt
                        .get(&site.id)
                        .is_none_or(|t| t.elapsed() >= Duration::from_secs(60));
                if !needs_sync && !retry_err {
                    continue;
                }
                last_attempt.insert(site.id, std::time::Instant::now());
                if let Err(e) = sync_site_dns(&state.db, site.id, &client).await {
                    tracing::warn!("edge DNS sync failed for site #{}: {}", site.id, e);
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reconcile_plan_keeps_unrelated_records_and_enforces_gray_cloud() {
        let existing = vec![
            CfDnsRecord {
                id: "r1".into(),
                record_type: "A".into(),
                name: "app.example.com".into(),
                content: "203.0.113.10".into(),
                proxied: true,
                ttl: 1,
            },
            CfDnsRecord {
                id: "r2".into(),
                record_type: "A".into(),
                name: "app.example.com".into(),
                content: "203.0.113.20".into(), // stale edge node
                proxied: false,
                ttl: 60,
            },
            CfDnsRecord {
                id: "r3".into(),
                record_type: "A".into(),
                name: "app.example.com".into(),
                content: "198.51.100.99".into(), // third-party external record
                proxied: false,
                ttl: 120,
            },
        ];
        let desired = vec!["203.0.113.10".to_string(), "203.0.113.30".to_string()];
        let owned: HashSet<String> = ["203.0.113.10", "203.0.113.20", "203.0.113.30"]
            .into_iter()
            .map(String::from)
            .collect();

        let plan = reconcile_dns_plan(&existing, &desired, &owned, false);
        assert_eq!(plan.to_create, vec!["203.0.113.30"]);
        assert_eq!(plan.to_unproxy.len(), 1);
        assert_eq!(plan.to_unproxy[0].id, "r1");
        assert_eq!(plan.to_delete.len(), 1);
        assert_eq!(plan.to_delete[0].id, "r2"); // r3 untouched
    }

    #[test]
    fn reconcile_plan_preserves_all_records_when_zero_healthy() {
        let existing = vec![CfDnsRecord {
            id: "r1".into(),
            record_type: "A".into(),
            name: "app.example.com".into(),
            content: "203.0.113.10".into(),
            proxied: false,
            ttl: 60,
        }];
        let owned: HashSet<String> = ["203.0.113.10"].into_iter().map(String::from).collect();
        let plan = reconcile_dns_plan(&existing, &[], &owned, false);
        assert!(plan.to_create.is_empty());
        assert!(plan.to_unproxy.is_empty());
        assert!(plan.to_delete.is_empty());
    }

    #[test]
    fn reconcile_plan_cleans_stale_family_when_other_family_is_healthy() {
        let existing = vec![
            CfDnsRecord {
                id: "r_owned".into(),
                record_type: "AAAA".into(),
                name: "app.example.com".into(),
                content: "2001:db8::10".into(),
                proxied: false,
                ttl: 60,
            },
            CfDnsRecord {
                id: "r_ext".into(),
                record_type: "AAAA".into(),
                name: "app.example.com".into(),
                content: "2001:db8::99".into(),
                proxied: false,
                ttl: 60,
            },
        ];
        let owned: HashSet<String> = ["2001:db8::10"].into_iter().map(String::from).collect();
        let plan = reconcile_dns_plan(&existing, &[], &owned, true);
        assert!(plan.to_create.is_empty());
        assert!(plan.to_unproxy.is_empty());
        assert_eq!(plan.to_delete.len(), 1);
        assert_eq!(plan.to_delete[0].id, "r_owned");
    }
}
