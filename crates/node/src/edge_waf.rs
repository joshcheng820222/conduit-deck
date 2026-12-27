use std::collections::VecDeque;
use std::io::Read;
use std::net::IpAddr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use conduit_deck_shared::models::{EdgeWafConfig, EdgeWafEvent, EdgeWafMode};
use dashmap::DashMap;
use hmac::{Hmac, Mac};
use http::header::{CONTENT_LENGTH, COOKIE, USER_AGENT};
use http::{HeaderMap, StatusCode};
use ipnet::IpNet;
use percent_encoding::percent_decode_str;
use serde::Deserialize;
use sha2::{Digest, Sha256};

type HmacSha256 = Hmac<Sha256>;

pub const POW_VERIFY_PATH: &str = "/__cd_edge_pow";
const POW_COOKIE_NAME: &str = "__cd_pow";
const POW_CHALLENGE_TTL_SECS: u64 = 300;
const MAX_BUFFERED_EVENTS: usize = 50;
const MAX_RATE_BUCKETS: usize = 20_000;

const SENSITIVE_PATHS: &[&str] = &[
    "/.env",
    "/.git",
    "/.svn",
    "/.hg",
    "/.htaccess",
    "/.htpasswd",
    "/.aws",
    "/.docker",
    "/wp-login.php",
    "/wp-config.php",
    "/xmlrpc.php",
    "/phpmyadmin",
    "/pma",
    "/adminer",
    "/actuator",
    "/server-status",
    "/cgi-bin/",
];

const ATTACK_PATTERNS: &[&str] = &[
    "../",
    "..\\",
    "/etc/passwd",
    "/proc/self/environ",
    "union select",
    "union all select",
    "or 1=1",
    "' or '1'='1",
    "sleep(",
    "benchmark(",
    "waitfor delay",
    "information_schema",
    "load_file(",
    "into outfile",
    "extractvalue(",
    "updatexml(",
    "<script",
    "javascript:",
    "onerror=",
    "onload=",
    "document.cookie",
    "<iframe",
    "<svg/onload",
    ";cat ",
    "|cat ",
    "$(whoami)",
    ";wget ",
    ";curl ",
];

const BAD_UAS: &[&str] = &[
    "sqlmap",
    "nikto",
    "nessus",
    "acunetix",
    "netsparker",
    "nuclei",
    "masscan",
    "zgrab",
    "gobuster",
    "dirbuster",
    "feroxbuster",
    "ffuf",
    "wpscan",
    "havij",
    "arachni",
    "hydra",
    "censysinspect",
];

#[derive(Debug, Clone)]
pub struct CompiledSiteWaf {
    pub site_id: i64,
    pub cfg: EdgeWafConfig,
    whitelist: Vec<IpNet>,
    blacklist: Vec<IpNet>,
    custom_paths: Vec<String>,
    custom_uas: Vec<String>,
    pow_secret: Vec<u8>,
}

fn parse_ip_net_list(items: &[String]) -> Vec<IpNet> {
    let mut out = Vec::new();
    for raw in items {
        let t = raw.trim();
        if t.is_empty() {
            continue;
        }
        if let Ok(net) = t.parse::<IpNet>() {
            out.push(net);
        } else if let Ok(ip) = t.parse::<IpAddr>() {
            out.push(IpNet::from(ip));
        }
    }
    out
}

impl CompiledSiteWaf {
    pub fn compile(site_id: i64, cfg: &EdgeWafConfig, pow_secret: &str) -> Self {
        Self {
            site_id,
            cfg: cfg.clone(),
            whitelist: parse_ip_net_list(&cfg.ip_whitelist),
            blacklist: parse_ip_net_list(&cfg.ip_blacklist),
            custom_paths: cfg
                .custom_blocked_paths
                .iter()
                .map(|s| s.trim().to_ascii_lowercase())
                .filter(|s| !s.is_empty())
                .collect(),
            custom_uas: cfg
                .custom_blocked_uas
                .iter()
                .map(|s| s.trim().to_ascii_lowercase())
                .filter(|s| !s.is_empty())
                .collect(),
            pow_secret: pow_secret.as_bytes().to_vec(),
        }
    }

    pub fn is_pow_active(&self) -> bool {
        self.cfg.enabled && self.cfg.pow_enabled && !self.pow_secret.is_empty()
    }
}

struct RateBucket {
    tokens: f64,
    last_refill: Instant,
    banned_until: Option<Instant>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WafDecision {
    Allow,
    Observe {
        rule: &'static str,
    },
    Block {
        rule: &'static str,
        status: StatusCode,
        body: &'static str,
        retry_after: Option<u32>,
    },
    PowChallenge {
        html: String,
    },
    PowVerifyEndpoint,
}

#[derive(Debug, Deserialize)]
pub struct PowVerifyRequest {
    pub challenge: String,
    pub counter: serde_json::Value,
}

#[derive(Default)]
pub struct EdgeWafEngine {
    buckets: DashMap<(i64, IpAddr), RateBucket>,
    events: Arc<Mutex<VecDeque<EdgeWafEvent>>>,
}

impl EdgeWafEngine {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn drain_events(&self) -> Vec<EdgeWafEvent> {
        let Ok(mut q) = self.events.lock() else {
            return Vec::new();
        };
        q.drain(..).collect()
    }

    pub fn record_event(
        &self,
        site_id: i64,
        client_ip: IpAddr,
        host: &str,
        method: &str,
        path: &str,
        rule: &str,
        action: &str,
        status: u16,
        user_agent: &str,
    ) {
        let ev = EdgeWafEvent {
            id: 0,
            site_id,
            site_name: String::new(),
            node_id: 0,
            node_name: String::new(),
            client_ip: normalize_ip(client_ip).to_string(),
            host: host.chars().take(128).collect(),
            method: method.chars().take(16).collect(),
            path: path.chars().take(512).collect(),
            rule: rule.to_string(),
            action: action.to_string(),
            status,
            user_agent: user_agent.chars().take(256).collect(),
            created_at: format_rfc3339_utc(unix_now_secs()),
        };
        if let Ok(mut q) = self.events.lock() {
            if q.len() >= MAX_BUFFERED_EVENTS {
                q.pop_front();
            }
            q.push_back(ev);
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn evaluate_request(
        &self,
        waf: &CompiledSiteWaf,
        client_ip: IpAddr,
        host: &str,
        method: &str,
        path_and_query: &str,
        headers: &HeaderMap,
    ) -> WafDecision {
        if !waf.cfg.enabled {
            return WafDecision::Allow;
        }
        let ip = normalize_ip(client_ip);

        // 1) Whitelist bypasses all WAF checks
        if waf.whitelist.iter().any(|net| net.contains(&ip)) {
            return WafDecision::Allow;
        }

        let observe_only = waf.cfg.mode == EdgeWafMode::Observe;
        let path_only = path_and_query.split('?').next().unwrap_or(path_and_query);
        let ua = headers
            .get(USER_AGENT)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");

        // 2) PoW verification endpoint (bypass L7 rules & rate limit when PoW active)
        if waf.is_pow_active() && method.eq_ignore_ascii_case("POST") && path_only == POW_VERIFY_PATH
        {
            return WafDecision::PowVerifyEndpoint;
        }

        let emit = |rule: &'static str, status: StatusCode, body: &'static str, retry_after: Option<u32>| {
            if observe_only {
                self.record_event(
                    waf.site_id,
                    ip,
                    host,
                    method,
                    path_and_query,
                    rule,
                    "observe",
                    status.as_u16(),
                    ua,
                );
                WafDecision::Observe { rule }
            } else {
                self.record_event(
                    waf.site_id,
                    ip,
                    host,
                    method,
                    path_and_query,
                    rule,
                    "block",
                    status.as_u16(),
                    ua,
                );
                WafDecision::Block {
                    rule,
                    status,
                    body,
                    retry_after,
                }
            }
        };

        // 3) IP / CIDR blacklist
        if waf.blacklist.iter().any(|net| net.contains(&ip)) {
            return emit(
                "ip_blacklist",
                StatusCode::FORBIDDEN,
                "Blocked by WAF (IP blacklist)\n",
                None,
            );
        }

        // 4) Request body size guard via Content-Length
        if waf.cfg.max_body_bytes > 0 {
            if let Some(len) = headers
                .get(CONTENT_LENGTH)
                .and_then(|v| v.to_str().ok())
                .and_then(|s| s.trim().parse::<u64>().ok())
            {
                if len > waf.cfg.max_body_bytes {
                    return emit(
                        "body_too_large",
                        StatusCode::PAYLOAD_TOO_LARGE,
                        "Request body too large\n",
                        None,
                    );
                }
            }
        }

        // 5) Rate limiting + optional auto-ban
        if waf.cfg.rate_limit_enabled && waf.cfg.rate_limit_rps > 0 {
            if let Some((rule, retry_after)) = self.check_rate_limit(waf, ip, observe_only) {
                return emit(
                    rule,
                    StatusCode::TOO_MANY_REQUESTS,
                    "Too Many Requests\n",
                    Some(retry_after),
                );
            }
        }

        // 6) ACME HTTP-01 challenge path is always exempt from L7 rules & PoW
        if path_only.starts_with("/.well-known/acme-challenge/") {
            return WafDecision::Allow;
        }

        // 7) L7 request rules (decode up to 2 passes for double-encoded evasion)
        let decoded_pq = decode_twice_lower(path_and_query);
        let decoded_path = decoded_pq.split('?').next().unwrap_or(&decoded_pq);

        if waf.cfg.block_sensitive_paths && SENSITIVE_PATHS.iter().any(|p| path_matches(decoded_path, p))
        {
            return emit(
                "sensitive_path",
                StatusCode::FORBIDDEN,
                "Blocked by WAF (sensitive path)\n",
                None,
            );
        }

        if !waf.custom_paths.is_empty()
            && waf
                .custom_paths
                .iter()
                .any(|p| decoded_path.starts_with(p.as_str()))
        {
            return emit(
                "custom_path",
                StatusCode::FORBIDDEN,
                "Blocked by WAF (blocked path)\n",
                None,
            );
        }

        if waf.cfg.block_sqli_xss_traversal
            && ATTACK_PATTERNS.iter().any(|pat| decoded_pq.contains(pat))
        {
            return emit(
                "attack_pattern",
                StatusCode::FORBIDDEN,
                "Blocked by WAF (malicious pattern)\n",
                None,
            );
        }

        let ua_lower = ua.trim().to_ascii_lowercase();
        if waf.cfg.block_bad_ua
            && (ua_lower.is_empty() || BAD_UAS.iter().any(|sig| ua_lower.contains(sig)))
        {
            return emit(
                "bad_ua",
                StatusCode::FORBIDDEN,
                "Blocked by WAF (disallowed User-Agent)\n",
                None,
            );
        }

        if !waf.custom_uas.is_empty()
            && waf
                .custom_uas
                .iter()
                .any(|sig| ua_lower.contains(sig.as_str()))
        {
            return emit(
                "custom_ua",
                StatusCode::FORBIDDEN,
                "Blocked by WAF (blocked User-Agent)\n",
                None,
            );
        }

        // 8) Stateless PoW challenge
        if waf.is_pow_active() {
            if !verify_pow_cookie(&waf.pow_secret, waf.site_id, ip, headers) {
                if observe_only {
                    self.record_event(
                        waf.site_id,
                        ip,
                        host,
                        method,
                        path_and_query,
                        "pow_challenge",
                        "observe",
                        StatusCode::SERVICE_UNAVAILABLE.as_u16(),
                        ua,
                    );
                    return WafDecision::Observe {
                        rule: "pow_challenge",
                    };
                }
                let challenge = generate_pow_challenge(&waf.pow_secret, waf.site_id, ip);
                self.record_event(
                    waf.site_id,
                    ip,
                    host,
                    method,
                    path_and_query,
                    "pow_challenge",
                    "challenge",
                    StatusCode::SERVICE_UNAVAILABLE.as_u16(),
                    ua,
                );
                let html = render_pow_html(&challenge, waf.cfg.pow_difficulty);
                return WafDecision::PowChallenge { html };
            }
        }

        WafDecision::Allow
    }

    fn check_rate_limit(
        &self,
        waf: &CompiledSiteWaf,
        ip: IpAddr,
        observe_only: bool,
    ) -> Option<(&'static str, u32)> {
        let now = Instant::now();
        if self.buckets.len() > MAX_RATE_BUCKETS {
            self.buckets.retain(|_, b| {
                b.banned_until.is_some_and(|u| u > now)
                    || now.duration_since(b.last_refill) < Duration::from_secs(300)
            });
        }

        let rps = waf.cfg.rate_limit_rps.max(1) as f64;
        let burst = waf.cfg.rate_limit_burst.max(waf.cfg.rate_limit_rps).max(1) as f64;
        let ban_secs = waf.cfg.rate_limit_ban_secs;

        let mut entry = self.buckets.entry((waf.site_id, ip)).or_insert(RateBucket {
            tokens: burst,
            last_refill: now,
            banned_until: None,
        });

        if let Some(until) = entry.banned_until {
            if until > now {
                let rem = (until - now).as_secs().max(1).min(u32::MAX as u64) as u32;
                return Some(("rate_limit_ban", rem));
            }
            entry.banned_until = None;
            entry.tokens = burst;
            entry.last_refill = now;
        }

        let elapsed = now.duration_since(entry.last_refill).as_secs_f64();
        entry.last_refill = now;
        entry.tokens = (entry.tokens + elapsed * rps).min(burst);

        if entry.tokens >= 1.0 {
            entry.tokens -= 1.0;
            return None;
        }

        if !observe_only && ban_secs > 0 {
            entry.banned_until = Some(now + Duration::from_secs(ban_secs as u64));
            return Some(("rate_limit_ban", ban_secs));
        }
        Some(("rate_limit", 1))
    }

    /// Validates a PoW solution submitted to `POST /__cd_edge_pow`.
    /// Returns `Ok(set_cookie_header_value)` on success.
    pub fn verify_pow_submission(
        &self,
        waf: &CompiledSiteWaf,
        client_ip: IpAddr,
        is_https: bool,
        body: &[u8],
    ) -> Result<String, &'static str> {
        if !waf.is_pow_active() {
            return Err("PoW disabled");
        }
        let ip = normalize_ip(client_ip);
        let parsed: PowVerifyRequest = serde_json::from_slice(body).map_err(|_| "Invalid JSON")?;
        let counter_str = match parsed.counter {
            serde_json::Value::String(s) => s,
            serde_json::Value::Number(n) => n.to_string(),
            _ => return Err("Invalid counter"),
        };
        if counter_str.len() > 32 {
            return Err("Counter too long");
        }
        if !verify_pow_challenge_token(&waf.pow_secret, waf.site_id, ip, &parsed.challenge) {
            return Err("Invalid or expired challenge");
        }
        if !has_leading_zero_hex_nibbles(
            &format!("{}:{counter_str}", parsed.challenge),
            waf.cfg.pow_difficulty,
        ) {
            return Err("Proof of work insufficient");
        }
        let cookie = build_pow_cookie(&waf.pow_secret, waf.site_id, ip, waf.cfg.pow_ttl_secs, is_https);
        Ok(cookie)
    }
}

fn normalize_ip(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V6(v6) => v6.to_ipv4_mapped().map(IpAddr::V4).unwrap_or(IpAddr::V6(v6)),
        other => other,
    }
}

fn decode_twice_lower(raw: &str) -> String {
    let once = percent_decode_str(raw).decode_utf8_lossy().into_owned();
    let twice = percent_decode_str(&once).decode_utf8_lossy().into_owned();
    twice.to_ascii_lowercase()
}

fn path_matches(decoded_path: &str, prefix: &str) -> bool {
    if !decoded_path.starts_with(prefix) {
        return false;
    }
    if prefix.ends_with('/') || decoded_path.len() == prefix.len() {
        return true;
    }
    let next = decoded_path.as_bytes()[prefix.len()];
    matches!(next, b'/' | b'?' | b'.' | b';' | b'&' | b'=' | b'-' | b'_')
}

fn unix_now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn compute_hmac_hex(secret: &[u8], payload: &str) -> String {
    let mut mac = HmacSha256::new_from_slice(secret).expect("HMAC accepts any key length");
    mac.update(payload.as_bytes());
    hex::encode(mac.finalize().into_bytes())
}

fn verify_hmac_hex(secret: &[u8], payload: &str, sig_hex: &str) -> bool {
    let Ok(sig_bytes) = hex::decode(sig_hex.trim()) else {
        return false;
    };
    let Ok(mut mac) = HmacSha256::new_from_slice(secret) else {
        return false;
    };
    mac.update(payload.as_bytes());
    mac.verify_slice(&sig_bytes).is_ok()
}

static POW_SEQ: AtomicU64 = AtomicU64::new(1);

fn format_rfc3339_utc(secs: u64) -> String {
    let days = (secs / 86_400) as i64;
    let sod = secs % 86_400;
    let hour = sod / 3600;
    let min = (sod % 3600) / 60;
    let sec = sod % 60;
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!("{y:04}-{m:02}-{d:02}T{hour:02}:{min:02}:{sec:02}Z")
}

fn random_8_bytes() -> [u8; 8] {
    let mut buf = [0u8; 8];
    if let Ok(mut f) = std::fs::File::open("/dev/urandom") {
        if f.read_exact(&mut buf).is_ok() {
            return buf;
        }
    }
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    let seq = POW_SEQ.fetch_add(1, Ordering::Relaxed);
    (nanos ^ seq.rotate_left(17)).to_le_bytes()
}

pub fn generate_pow_challenge(secret: &[u8], site_id: i64, ip: IpAddr) -> String {
    let ts = unix_now_secs();
    let rand_bytes = random_8_bytes();
    let nonce = format!("{ts}.{}", hex::encode(rand_bytes));
    let sig = compute_hmac_hex(secret, &format!("{site_id}|challenge|{ip}|{nonce}"));
    format!("{nonce}.{sig}")
}

fn verify_pow_challenge_token(secret: &[u8], site_id: i64, ip: IpAddr, token: &str) -> bool {
    let mut parts = token.splitn(3, '.');
    let (Some(ts_s), Some(rand_s), Some(sig_s)) = (parts.next(), parts.next(), parts.next()) else {
        return false;
    };
    let Ok(ts) = ts_s.parse::<u64>() else {
        return false;
    };
    let now = unix_now_secs();
    if ts > now + 60 || now.saturating_sub(ts) > POW_CHALLENGE_TTL_SECS {
        return false;
    }
    let nonce = format!("{ts_s}.{rand_s}");
    verify_hmac_hex(secret, &format!("{site_id}|challenge|{ip}|{nonce}"), sig_s)
}

fn build_pow_cookie(
    secret: &[u8],
    site_id: i64,
    ip: IpAddr,
    ttl_secs: u32,
    is_https: bool,
) -> String {
    let exp = unix_now_secs().saturating_add(ttl_secs as u64);
    let sig = compute_hmac_hex(secret, &format!("{site_id}|cookie|{ip}|{exp}"));
    let secure = if is_https { "; Secure" } else { "" };
    format!(
        "{POW_COOKIE_NAME}={exp}.{sig}; Path=/; HttpOnly; SameSite=Lax; Max-Age={ttl_secs}{secure}"
    )
}

fn verify_pow_cookie(secret: &[u8], site_id: i64, ip: IpAddr, headers: &HeaderMap) -> bool {
    let cookie_val = headers
        .get_all(COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|s| s.split(';'))
        .find_map(|pair| {
            let (k, v) = pair.trim().split_once('=')?;
            (k.trim() == POW_COOKIE_NAME).then_some(v.trim())
        });
    let Some(token) = cookie_val else {
        return false;
    };
    let Some((exp_s, sig_s)) = token.split_once('.') else {
        return false;
    };
    let Ok(exp) = exp_s.parse::<u64>() else {
        return false;
    };
    if exp <= unix_now_secs() {
        return false;
    }
    verify_hmac_hex(secret, &format!("{site_id}|cookie|{ip}|{exp}"), sig_s)
}

fn has_leading_zero_hex_nibbles(input: &str, difficulty: u8) -> bool {
    let digest = Sha256::digest(input.as_bytes());
    let mut rem = difficulty.min(64) as usize;
    for byte in digest {
        if rem == 0 {
            return true;
        }
        if rem >= 2 {
            if byte != 0 {
                return false;
            }
            rem -= 2;
        } else {
            return (byte >> 4) == 0;
        }
    }
    true
}

fn render_pow_html(challenge: &str, difficulty: u8) -> String {
    let prefix = "0".repeat(difficulty.clamp(1, 6) as usize);
    format!(
        r#"<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>安全验证 · ConduitDeck Edge</title><style>
body{{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#08090b;color:#eef1f5;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}}
.card{{width:min(420px,92vw);background:#131519;border:1px solid rgba(255,255,255,.1);border-radius:14px;padding:28px;box-shadow:0 24px 60px -20px rgba(0,0,0,.9)}}
.kicker{{font-family:ui-monospace,monospace;font-size:10px;letter-spacing:.14em;color:#3cc6f2;text-transform:uppercase;display:flex;align-items:center;gap:7px}}
.dot{{width:6px;height:6px;border-radius:50%;background:#3cc6f2;box-shadow:0 0 8px #3cc6f2}}
h1{{margin:12px 0 8px;font-size:18px;font-weight:600}}
p{{margin:0;font-size:13px;color:#a2a9b4;line-height:1.5}}
.bar{{margin-top:18px;height:4px;border-radius:99px;background:rgba(255,255,255,.08);overflow:hidden}}
.fill{{height:100%;width:40%;background:#3cc6f2;animation:mv 1.2s ease-in-out infinite}}
@keyframes mv{{0%{{transform:translateX(-100%)}}100%{{transform:translateX(260%)}}}}
.st{{margin-top:12px;font-family:ui-monospace,monospace;font-size:11.5px;color:#6c7480}}
</style></head><body><div class="card"><div class="kicker"><span class="dot"></span>CONDUITDECK EDGE WAF</div><h1>正在验证您的浏览器</h1><p>为防止恶意自动化流量，请稍候片刻，验证通过后将自动跳转。</p><div class="bar"><div class="fill"></div></div><div id="st" class="st">正在执行安全计算…</div></div>
<script>
const C={challenge:?},P={prefix:?};
function sha256js(str){{
  const enc=new TextEncoder().encode(str),l=enc.length,bl=((l+9+63)&~63),buf=new Uint8Array(bl);
  buf.set(enc);buf[l]=0x80;const dv=new DataView(buf.buffer);dv.setUint32(bl-4,(l*8)>>>0,false);dv.setUint32(bl-8,Math.floor(l/0x20000000),false);
  const K=[0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2];
  let h0=0x6a09e667,h1=0xbb67ae85,h2=0x3c6ef372,h3=0xa54ff53a,h4=0x510e527f,h5=0x9b05688c,h6=0x1f83d9ab,h7=0x5be0cd19;
  const w=new Uint32Array(64),r=(x,n)=>(x>>>n)|(x<<(32-n));
  for(let i=0;i<bl;i+=64){{
    for(let j=0;j<16;j++)w[j]=dv.getUint32(i+j*4,false);
    for(let j=16;j<64;j++){{const s0=r(w[j-15],7)^r(w[j-15],18)^(w[j-15]>>>3),s1=r(w[j-2],17)^r(w[j-2],19)^(w[j-2]>>>10);w[j]=(w[j-16]+s0+w[j-7]+s1)>>>0;}}
    let a=h0,b=h1,c=h2,d=h3,e=h4,f=h5,g=h6,h=h7;
    for(let j=0;j<64;j++){{const S1=r(e,6)^r(e,11)^r(e,25),ch=(e&f)^(~e&g),t1=(h+S1+ch+K[j]+w[j])>>>0,S0=r(a,2)^r(a,13)^r(a,22),maj=(a&b)^(a&c)^(b&c),t2=(S0+maj)>>>0;h=g;g=f;f=e;e=(d+t1)>>>0;d=c;c=b;b=a;a=(t1+t2)>>>0;}}
    h0=(h0+a)>>>0;h1=(h1+b)>>>0;h2=(h2+c)>>>0;h3=(h3+d)>>>0;h4=(h4+e)>>>0;h5=(h5+f)>>>0;h6=(h6+g)>>>0;h7=(h7+h)>>>0;
  }}
  return [h0,h1,h2,h3,h4,h5,h6,h7].map(x=>x.toString(16).padStart(8,'0')).join('');
}}
async function hashHex(s){{
  if(window.crypto&&window.crypto.subtle){{
    const buf=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(s));
    return Array.from(new Uint8Array(buf)).map(b=>b.toString(16).padStart(2,'0')).join('');
  }}
  return sha256js(s);
}}
(async()=>{{
  const st=document.getElementById('st');
  for(let n=0;n<20000000;n++){{
    const h=await hashHex(C+':'+n);
    if(h.startsWith(P)){{
      st.textContent='验证通过，正在跳转…';
      const r=await fetch('{POW_VERIFY_PATH}',{{method:'POST',headers:{{'Content-Type':'application/json'}},body:JSON.stringify({{challenge:C,counter:n}})}});
      if(r.ok){{location.reload();return;}}
      st.textContent='验证提交失败，请刷新重试';return;
    }}
    if(n%500===0)st.textContent='正在执行安全计算… ('+n+')';
  }}
}})();
</script></body></html>"#
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use http::HeaderValue;
    use std::net::Ipv4Addr;

    fn ip(a: u8, b: u8, c: u8, d: u8) -> IpAddr {
        IpAddr::V4(Ipv4Addr::new(a, b, c, d))
    }

    #[test]
    fn disabled_waf_allows_everything() {
        let engine = EdgeWafEngine::new();
        let waf = CompiledSiteWaf::compile(1, &EdgeWafConfig::default(), "");
        let mut h = HeaderMap::new();
        h.insert(USER_AGENT, HeaderValue::from_static("sqlmap/1.0"));
        let dec = engine.evaluate_request(&waf, ip(1, 2, 3, 4), "a.test", "GET", "/.env", &h);
        assert_eq!(dec, WafDecision::Allow);
        assert!(engine.drain_events().is_empty());
    }

    #[test]
    fn whitelist_bypasses_blacklist_and_rules() {
        let engine = EdgeWafEngine::new();
        let cfg = EdgeWafConfig {
            enabled: true,
            ip_whitelist: vec!["10.0.0.0/8".into()],
            ip_blacklist: vec!["10.0.0.5".into()],
            block_sensitive_paths: true,
            ..EdgeWafConfig::default()
        };
        let waf = CompiledSiteWaf::compile(1, &cfg, "");
        let dec = engine.evaluate_request(&waf, ip(10, 0, 0, 5), "a.test", "GET", "/.env", &HeaderMap::new());
        assert_eq!(dec, WafDecision::Allow);
    }

    #[test]
    fn blacklist_and_observe_mode_behave_accurately() {
        let engine = EdgeWafEngine::new();
        let mut cfg = EdgeWafConfig {
            enabled: true,
            mode: EdgeWafMode::Block,
            ip_blacklist: vec!["198.51.100.0/24".into()],
            ..EdgeWafConfig::default()
        };
        let waf_block = CompiledSiteWaf::compile(1, &cfg, "");
        match engine.evaluate_request(&waf_block, ip(198, 51, 100, 9), "a.test", "GET", "/", &HeaderMap::new()) {
            WafDecision::Block { rule, status, .. } => {
                assert_eq!(rule, "ip_blacklist");
                assert_eq!(status, StatusCode::FORBIDDEN);
            }
            other => panic!("expected block, got {other:?}"),
        }

        cfg.mode = EdgeWafMode::Observe;
        let waf_obs = CompiledSiteWaf::compile(1, &cfg, "");
        assert_eq!(
            engine.evaluate_request(&waf_obs, ip(198, 51, 100, 9), "a.test", "GET", "/", &HeaderMap::new()),
            WafDecision::Observe { rule: "ip_blacklist" }
        );
        let evs = engine.drain_events();
        assert_eq!(evs.len(), 2);
        assert_eq!(evs[0].action, "block");
        assert_eq!(evs[1].action, "observe");
    }

    #[test]
    fn rate_limit_and_auto_ban_work() {
        let engine = EdgeWafEngine::new();
        let cfg = EdgeWafConfig {
            enabled: true,
            rate_limit_enabled: true,
            rate_limit_rps: 1,
            rate_limit_burst: 2,
            rate_limit_ban_secs: 30,
            ..EdgeWafConfig::default()
        };
        let waf = CompiledSiteWaf::compile(2, &cfg, "");
        assert_eq!(engine.evaluate_request(&waf, ip(2, 2, 2, 2), "a.test", "GET", "/", &HeaderMap::new()), WafDecision::Allow);
        assert_eq!(engine.evaluate_request(&waf, ip(2, 2, 2, 2), "a.test", "GET", "/", &HeaderMap::new()), WafDecision::Allow);
        match engine.evaluate_request(&waf, ip(2, 2, 2, 2), "a.test", "GET", "/", &HeaderMap::new()) {
            WafDecision::Block { rule, status, retry_after, .. } => {
                assert_eq!(rule, "rate_limit_ban");
                assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
                assert!(retry_after.unwrap_or(0) >= 1);
            }
            other => panic!("expected 429 ban, got {other:?}"),
        }
    }

    #[test]
    fn l7_rules_block_probes_attacks_bad_ua_and_exempt_acme() {
        let engine = EdgeWafEngine::new();
        let cfg = EdgeWafConfig {
            enabled: true,
            max_body_bytes: 1024,
            block_sensitive_paths: true,
            block_sqli_xss_traversal: true,
            block_bad_ua: true,
            custom_blocked_paths: vec!["/internal/".into()],
            custom_blocked_uas: vec!["myscraper".into()],
            ..EdgeWafConfig::default()
        };
        let waf = CompiledSiteWaf::compile(3, &cfg, "");
        let mut ok_h = HeaderMap::new();
        ok_h.insert(USER_AGENT, HeaderValue::from_static("Mozilla/5.0"));

        // ACME exemption even with empty UA
        assert_eq!(
            engine.evaluate_request(&waf, ip(3, 3, 3, 3), "a.test", "GET", "/.well-known/acme-challenge/abc", &HeaderMap::new()),
            WafDecision::Allow
        );
        // Sensitive path
        assert!(matches!(
            engine.evaluate_request(&waf, ip(3, 3, 3, 3), "a.test", "GET", "/.env", &ok_h),
            WafDecision::Block { rule: "sensitive_path", .. }
        ));
        // Double URL-encoded path traversal
        assert!(matches!(
            engine.evaluate_request(&waf, ip(3, 3, 3, 3), "a.test", "GET", "/files/%252e%252e%252fetc/passwd", &ok_h),
            WafDecision::Block { rule: "attack_pattern", .. }
        ));
        // SQLi
        assert!(matches!(
            engine.evaluate_request(&waf, ip(3, 3, 3, 3), "a.test", "GET", "/search?q=1%20UNION%20SELECT%20*", &ok_h),
            WafDecision::Block { rule: "attack_pattern", .. }
        ));
        // Bad UA
        let mut bad_h = HeaderMap::new();
        bad_h.insert(USER_AGENT, HeaderValue::from_static("sqlmap/1.7"));
        assert!(matches!(
            engine.evaluate_request(&waf, ip(3, 3, 3, 3), "a.test", "GET", "/", &bad_h),
            WafDecision::Block { rule: "bad_ua", .. }
        ));
        // Custom path & UA
        assert!(matches!(
            engine.evaluate_request(&waf, ip(3, 3, 3, 3), "a.test", "GET", "/internal/debug", &ok_h),
            WafDecision::Block { rule: "custom_path", .. }
        ));
        let mut c_ua = HeaderMap::new();
        c_ua.insert(USER_AGENT, HeaderValue::from_static("MyScraper/2.0"));
        assert!(matches!(
            engine.evaluate_request(&waf, ip(3, 3, 3, 3), "a.test", "GET", "/", &c_ua),
            WafDecision::Block { rule: "custom_ua", .. }
        ));
        // Body too large
        let mut big_h = ok_h.clone();
        big_h.insert(CONTENT_LENGTH, HeaderValue::from_static("2048"));
        assert!(matches!(
            engine.evaluate_request(&waf, ip(3, 3, 3, 3), "a.test", "POST", "/upload", &big_h),
            WafDecision::Block { rule: "body_too_large", status: StatusCode::PAYLOAD_TOO_LARGE, .. }
        ));
    }

    #[test]
    fn pow_challenge_verify_and_cookie_roundtrip() {
        let engine = EdgeWafEngine::new();
        let cfg = EdgeWafConfig {
            enabled: true,
            pow_enabled: true,
            pow_difficulty: 2,
            pow_ttl_secs: 600,
            ..EdgeWafConfig::default()
        };
        let waf = CompiledSiteWaf::compile(7, &cfg, "super-secret-pow-key");
        let client = ip(203, 0, 113, 42);

        // No cookie -> challenge HTML
        match engine.evaluate_request(&waf, client, "a.test", "GET", "/", &HeaderMap::new()) {
            WafDecision::PowChallenge { html } => assert!(html.contains(POW_VERIFY_PATH)),
            other => panic!("expected PowChallenge, got {other:?}"),
        }

        // Generate challenge and solve it
        let challenge = generate_pow_challenge(&waf.pow_secret, waf.site_id, client);
        let mut found = None;
        for n in 0u64..100_000 {
            if has_leading_zero_hex_nibbles(&format!("{challenge}:{n}"), 2) {
                found = Some(n);
                break;
            }
        }
        let counter = found.expect("found difficulty-2 nonce");
        let body = serde_json::json!({ "challenge": challenge, "counter": counter }).to_string();
        let set_cookie = engine
            .verify_pow_submission(&waf, client, true, body.as_bytes())
            .expect("valid PoW solution");
        assert!(set_cookie.contains("Secure"));

        // Extract cookie pair and verify subsequent request passes
        let cookie_pair = set_cookie.split(';').next().unwrap();
        let mut h = HeaderMap::new();
        h.insert(COOKIE, HeaderValue::from_str(cookie_pair).unwrap());
        assert_eq!(engine.evaluate_request(&waf, client, "a.test", "GET", "/", &h), WafDecision::Allow);

        // Cookie bound to a different IP is rejected
        assert!(matches!(
            engine.evaluate_request(&waf, ip(203, 0, 113, 99), "a.test", "GET", "/", &h),
            WafDecision::PowChallenge { .. }
        ));
    }
}
