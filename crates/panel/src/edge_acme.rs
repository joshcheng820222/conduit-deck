use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use chrono::{DateTime, NaiveDateTime, Utc};
use conduit_deck_shared::models::{
    acme_provider_env_keys, acme_provider_required_keys, is_supported_acme_dns_provider,
    normalize_edge_domain, EdgeTlsCert,
};
use tokio::io::AsyncWriteExt;
use tokio::process::Command;

use crate::api::AppState;
use crate::db::Db;

const ACME_SH_RAW_BASE: &str =
    "https://raw.githubusercontent.com/acmesh-official/acme.sh/master";
const RENEW_CHECK_INTERVAL_SECS: u64 = 6 * 3600;
const RENEW_BEFORE_DAYS: i64 = 30;

pub fn edge_acme_dir() -> PathBuf {
    std::env::var("EDGE_ACME_DIR")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/data/edge-acme"))
}

pub fn days_remaining_from_not_after(not_after: Option<&str>) -> Option<i64> {
    let raw = not_after?.trim();
    if raw.is_empty() {
        return None;
    }
    let dt = DateTime::parse_from_rfc3339(raw).ok()?;
    Some((dt.with_timezone(&Utc) - Utc::now()).num_days())
}

fn redact_secrets(text: &str, secrets: &[String]) -> String {
    let mut out = text.to_string();
    for secret in secrets {
        if secret.len() >= 4 {
            out = out.replace(secret, "[REDACTED]");
        }
    }
    out
}

fn safe_domain_slug(domain: &str) -> String {
    domain
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '.' || c == '-' {
                c.to_ascii_lowercase()
            } else if c == '*' {
                'w'
            } else {
                '_'
            }
        })
        .collect()
}

fn parse_openssl_enddate(raw: &str) -> Option<String> {
    let val = raw
        .lines()
        .find_map(|l| l.trim().strip_prefix("notAfter="))?
        .trim();
    let cleaned = val
        .strip_suffix("GMT")
        .or_else(|| val.strip_suffix("UTC"))
        .unwrap_or(val)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let naive = NaiveDateTime::parse_from_str(&cleaned, "%b %d %H:%M:%S %Y").ok()?;
    Some(naive.and_utc().to_rfc3339())
}

async fn write_private_file(path: &Path, content: &[u8], executable: bool) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(|e| format!("创建目录 {} 失败: {e}", parent.display()))?;
    }
    let mut file = tokio::fs::File::create(path)
        .await
        .map_err(|e| format!("写入文件 {} 失败: {e}", path.display()))?;
    file.write_all(content)
        .await
        .map_err(|e| format!("写入内容 {} 失败: {e}", path.display()))?;
    file.flush()
        .await
        .map_err(|e| format!("刷新文件 {} 失败: {e}", path.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = if executable { 0o700 } else { 0o600 };
        let perms = std::fs::Permissions::from_mode(mode);
        tokio::fs::set_permissions(path, perms)
            .await
            .map_err(|e| format!("设置文件权限 {} 失败: {e}", path.display()))?;
    }
    #[cfg(not(unix))]
    let _ = executable;
    Ok(())
}

/// Validates PEM certificate and private key match via `openssl` and extracts
/// the certificate expiration time (`notAfter`) as an RFC3339 timestamp.
pub async fn parse_cert_not_after_and_validate(
    cert_pem: &str,
    key_pem: &str,
) -> Result<Option<String>, String> {
    let cert_trimmed = cert_pem.trim();
    let key_trimmed = key_pem.trim();
    if !cert_trimmed.contains("BEGIN CERTIFICATE") {
        return Err("证书 PEM 格式无效（缺少 BEGIN CERTIFICATE）".to_string());
    }
    if !key_trimmed.contains("PRIVATE KEY") {
        return Err("私钥 PEM 格式无效（缺少 PRIVATE KEY）".to_string());
    }

    let tmp_dir = std::env::temp_dir().join(format!("cd-edge-cert-{}", uuid::Uuid::new_v4()));
    tokio::fs::create_dir_all(&tmp_dir)
        .await
        .map_err(|e| format!("创建临时证书校验目录失败: {e}"))?;
    let cert_path = tmp_dir.join("cert.pem");
    let key_path = tmp_dir.join("key.pem");

    let result = async {
        write_private_file(&cert_path, cert_trimmed.as_bytes(), false).await?;
        write_private_file(&key_path, key_trimmed.as_bytes(), false).await?;

        let enddate_out = Command::new("openssl")
            .args(["x509", "-in"])
            .arg(&cert_path)
            .args(["-noout", "-enddate"])
            .output()
            .await
            .map_err(|e| format!("执行 openssl 校验失败: {e}"))?;
        if !enddate_out.status.success() {
            let stderr = String::from_utf8_lossy(&enddate_out.stderr);
            return Err(format!("无法解析证书内容: {}", stderr.trim()));
        }
        let stdout_end = String::from_utf8_lossy(&enddate_out.stdout);
        let not_after = parse_openssl_enddate(&stdout_end);

        let cert_pub = Command::new("openssl")
            .args(["x509", "-in"])
            .arg(&cert_path)
            .args(["-noout", "-pubkey"])
            .output()
            .await
            .map_err(|e| format!("读取证书公钥失败: {e}"))?;
        if !cert_pub.status.success() {
            return Err("无法从证书提取公钥".to_string());
        }

        let key_pub = Command::new("openssl")
            .args(["pkey", "-in"])
            .arg(&key_path)
            .arg("-pubout")
            .output()
            .await
            .map_err(|e| format!("校验私钥失败: {e}"))?;
        if !key_pub.status.success() {
            let stderr = String::from_utf8_lossy(&key_pub.stderr);
            return Err(format!("私钥解析失败: {}", stderr.trim()));
        }

        if cert_pub.stdout != key_pub.stdout {
            return Err("证书与私钥不匹配".to_string());
        }

        Ok(not_after)
    }
    .await;

    let _ = tokio::fs::remove_dir_all(&tmp_dir).await;
    result
}

async fn ensure_acme_sh(base_dir: &Path, provider: &str) -> Result<PathBuf, String> {
    if !provider
        .bytes()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
    {
        return Err(format!("无效的 ACME DNS 托管商标识: '{provider}'"));
    }

    tokio::fs::create_dir_all(base_dir.join("dnsapi"))
        .await
        .map_err(|e| format!("创建 ACME 目录失败: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = tokio::fs::set_permissions(base_dir, std::fs::Permissions::from_mode(0o700)).await;
    }

    let acme_bin = base_dir.join("acme.sh");
    let dns_script = base_dir.join("dnsapi").join(format!("{provider}.sh"));

    let need_bin = !acme_bin.is_file();
    let need_dns = !dns_script.is_file();
    if !need_bin && !need_dns {
        return Ok(acme_bin);
    }

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|e| format!("初始化 HTTP 客户端失败: {e}"))?;

    if need_bin {
        let url = format!("{ACME_SH_RAW_BASE}/acme.sh");
        let resp = client
            .get(&url)
            .send()
            .await
            .map_err(|e| format!("下载 acme.sh 失败: {e}"))?;
        if !resp.status().is_success() {
            return Err(format!("下载 acme.sh 失败 (HTTP {})", resp.status()));
        }
        let body = resp
            .bytes()
            .await
            .map_err(|e| format!("读取 acme.sh 内容失败: {e}"))?;
        write_private_file(&acme_bin, &body, true).await?;
    }

    if need_dns {
        let url = format!("{ACME_SH_RAW_BASE}/dnsapi/{provider}.sh");
        let resp = client
            .get(&url)
            .send()
            .await
            .map_err(|e| format!("下载 dnsapi/{provider}.sh 失败: {e}"))?;
        if !resp.status().is_success() {
            return Err(format!(
                "下载 dnsapi/{provider}.sh 失败 (HTTP {})",
                resp.status()
            ));
        }
        let body = resp
            .bytes()
            .await
            .map_err(|e| format!("读取 dnsapi/{provider}.sh 内容失败: {e}"))?;
        write_private_file(&dns_script, &body, true).await?;
    }

    Ok(acme_bin)
}

pub async fn issue_or_renew_cert(
    db: &Db,
    raw_domain: &str,
    dns_provider_override: Option<&str>,
    include_apex: bool,
) -> Result<EdgeTlsCert, String> {
    let domain = normalize_edge_domain(raw_domain)
        .ok_or_else(|| format!("无效的域名: '{}'", raw_domain.trim()))?;

    let settings = db
        .get_acme_settings()
        .await
        .map_err(|e| format!("读取 ACME 配置失败: {e}"))?;
    let provider = dns_provider_override
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(settings.provider.trim())
        .to_string();
    let provider = if provider.is_empty() {
        "dns_cf".to_string()
    } else {
        provider
    };
    if !is_supported_acme_dns_provider(&provider) {
        return Err(format!("不支持的 ACME DNS 托管商: '{provider}'"));
    }

    let allowed_keys = acme_provider_env_keys(&provider);
    let required_keys = acme_provider_required_keys(&provider);
    let mut env_pairs: Vec<(String, String)> = Vec::new();
    let mut secret_values: Vec<String> = Vec::new();
    if let Some(saved) = settings.credentials.get(&provider) {
        for (k, v) in saved {
            if allowed_keys.contains(&k.as_str()) {
                let tv = v.trim();
                if !tv.is_empty() {
                    env_pairs.push((k.clone(), tv.to_string()));
                    secret_values.push(tv.to_string());
                }
            }
        }
    }
    let missing: Vec<&&str> = required_keys
        .iter()
        .filter(|rk| !env_pairs.iter().any(|(k, _)| k == *rk))
        .collect();
    if !missing.is_empty() {
        let joined = missing
            .into_iter()
            .copied()
            .collect::<Vec<_>>()
            .join(", ");
        let err = format!(
            "托管商 {provider} 缺少必填凭据 ({joined})，请先在「系统设置 → ACME 证书」配置"
        );
        let _ = db
            .upsert_edge_cert(&domain, &provider, "", "", None, "error", &err)
            .await;
        return Err(err);
    }

    let base_dir = edge_acme_dir();
    let acme_bin = match ensure_acme_sh(&base_dir, &provider).await {
        Ok(p) => p,
        Err(e) => {
            let _ = db
                .upsert_edge_cert(&domain, &provider, "", "", None, "error", &e)
                .await;
            return Err(e);
        }
    };

    let cert_home = base_dir.join("cert-home");
    let out_dir = base_dir.join("certs").join(safe_domain_slug(&domain));
    let fullchain_path = out_dir.join("fullchain.pem");
    let key_path = out_dir.join("privkey.pem");
    let _ = tokio::fs::create_dir_all(&cert_home).await;
    let _ = tokio::fs::create_dir_all(&out_dir).await;

    let mut cmd = Command::new("sh");
    cmd.arg(&acme_bin)
        .arg("--issue")
        .arg("--dns")
        .arg(&provider)
        .arg("-d")
        .arg(&domain);
    if include_apex {
        if let Some(apex) = domain.strip_prefix("*.") {
            cmd.arg("-d").arg(apex);
        }
    }
    cmd.arg("--home")
        .arg(&base_dir)
        .arg("--config-home")
        .arg(&base_dir)
        .arg("--cert-home")
        .arg(&cert_home)
        .arg("--keylength")
        .arg("ec-384")
        .arg("--server")
        .arg("letsencrypt")
        .arg("--force")
        .env("LE_WORKING_DIR", &base_dir)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for (k, v) in &env_pairs {
        cmd.env(k, v);
    }

    let issue_output = match tokio::time::timeout(Duration::from_secs(180), cmd.output()).await {
        Ok(Ok(out)) => out,
        Ok(Err(e)) => {
            let err = format!("启动 acme.sh 失败: {e}");
            let _ = db
                .upsert_edge_cert(&domain, &provider, "", "", None, "error", &err)
                .await;
            return Err(err);
        }
        Err(_) => {
            let err = "acme.sh 申请证书超时 (180s)".to_string();
            let _ = db
                .upsert_edge_cert(&domain, &provider, "", "", None, "error", &err)
                .await;
            return Err(err);
        }
    };

    let code = issue_output.status.code().unwrap_or(-1);
    if !issue_output.status.success() && code != 2 {
        let combined = format!(
            "{}\n{}",
            String::from_utf8_lossy(&issue_output.stdout),
            String::from_utf8_lossy(&issue_output.stderr)
        );
        let tail: String = combined
            .lines()
            .rev()
            .take(12)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect::<Vec<_>>()
            .join("\n");
        let redacted = redact_secrets(&tail, &secret_values);
        let err = format!("ACME DNS-01 签发失败 (退出码 {code}): {redacted}");
        let _ = db
            .upsert_edge_cert(&domain, &provider, "", "", None, "error", &err)
            .await;
        return Err(err);
    }

    let mut inst = Command::new("sh");
    inst.arg(&acme_bin)
        .arg("--install-cert")
        .arg("-d")
        .arg(&domain)
        .arg("--ecc")
        .arg("--home")
        .arg(&base_dir)
        .arg("--config-home")
        .arg(&base_dir)
        .arg("--cert-home")
        .arg(&cert_home)
        .arg("--fullchain-file")
        .arg(&fullchain_path)
        .arg("--key-file")
        .arg(&key_path)
        .env("LE_WORKING_DIR", &base_dir)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let inst_out = inst
        .output()
        .await
        .map_err(|e| format!("安装 ACME 证书失败: {e}"))?;
    if !inst_out.status.success() {
        let stderr = redact_secrets(&String::from_utf8_lossy(&inst_out.stderr), &secret_values);
        let err = format!("acme.sh 导出证书失败: {}", stderr.trim());
        let _ = db
            .upsert_edge_cert(&domain, &provider, "", "", None, "error", &err)
            .await;
        return Err(err);
    }

    let cert_pem = tokio::fs::read_to_string(&fullchain_path)
        .await
        .map_err(|e| format!("读取已签发证书失败: {e}"))?;
    let key_pem = tokio::fs::read_to_string(&key_path)
        .await
        .map_err(|e| format!("读取已签发私钥失败: {e}"))?;
    let not_after = parse_cert_not_after_and_validate(&cert_pem, &key_pem).await?;

    let saved = db
        .upsert_edge_cert(
            &domain,
            &provider,
            &cert_pem,
            &key_pem,
            not_after.as_deref(),
            "active",
            "",
        )
        .await
        .map_err(|e| format!("保存证书到数据库失败: {e}"))?;

    tracing::info!(
        "edge cert issued/renewed for {} via {} (not_after={:?})",
        domain,
        provider,
        saved.not_after
    );
    Ok(saved)
}

pub fn spawn_edge_cert_renew_loop(state: AppState) {
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(60)).await;
        let mut tick = tokio::time::interval(Duration::from_secs(RENEW_CHECK_INTERVAL_SECS));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tick.tick().await;
            let certs = match state.db.list_edge_certs().await {
                Ok(c) => c,
                Err(e) => {
                    tracing::warn!("edge cert renew loop failed to list certs: {}", e);
                    continue;
                }
            };
            let mut renewed_any = false;
            for cert in certs {
                if cert.dns_provider == "manual" {
                    continue;
                }
                let due = match days_remaining_from_not_after(cert.not_after.as_deref()) {
                    Some(days) => days <= RENEW_BEFORE_DAYS,
                    None => cert.status == "pending" || cert.status == "error",
                };
                if !due {
                    continue;
                }
                match issue_or_renew_cert(&state.db, &cert.domain, Some(&cert.dns_provider), false)
                    .await
                {
                    Ok(_) => {
                        renewed_any = true;
                    }
                    Err(e) => {
                        tracing::warn!("auto-renew edge cert {} failed: {}", cert.domain, e);
                        let _ = state.db.update_edge_cert_error(cert.id, "error", &e).await;
                    }
                }
            }
            if renewed_any {
                state.bump_revision();
                if let Ok(nodes) = state.db.list_nodes().await {
                    let edge_ids: Vec<i64> = nodes
                        .into_iter()
                        .filter(|n| n.edge_enabled)
                        .map(|n| n.id)
                        .collect();
                    let unique: HashSet<i64> = edge_ids.into_iter().collect();
                    let ids: Vec<i64> = unique.into_iter().collect();
                    if !ids.is_empty() {
                        state.hub.notify_nodes(&ids).await;
                    }
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_openssl_enddate_with_single_and_double_digit_days() {
        assert_eq!(
            parse_openssl_enddate("notAfter=Jan  5 08:30:00 2027 GMT"),
            Some("2027-01-05T08:30:00+00:00".to_string())
        );
        assert_eq!(
            parse_openssl_enddate("notAfter=Dec 27 12:00:00 2027 GMT"),
            Some("2027-12-27T12:00:00+00:00".to_string())
        );
    }

    #[test]
    fn redacts_secret_values_without_touching_short_tokens() {
        let out = redact_secrets(
            "failed token=supersecret12345 code=1",
            &["supersecret12345".to_string(), "1".to_string()],
        );
        assert_eq!(out, "failed token=[REDACTED] code=1");
    }
}
