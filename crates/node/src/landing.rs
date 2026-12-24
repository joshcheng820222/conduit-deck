use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use conduit_deck_shared::models::{
    is_acme_cert_mode, validate_landing_deploy_spec, validate_wg_peer_name, LandingProtocolDetail,
    LandingProtocolKind, LandingProtocolSummary, LandingWgPeerInfo, Protocol,
};
use conduit_deck_shared::protocol::{
    LandingAction, LandingActionResult, LandingServiceOp,
};
use tokio::process::Command;
use tokio::sync::Mutex;

use crate::client::ControlClient;
use crate::metrics::collect_occupied_ports;

const MAX_OUTPUT_BYTES: usize = 32 * 1024;
const SCRIPT_TIMEOUT_SECS: u64 = 270;

#[derive(Debug, Clone)]
pub struct SsRustPaths {
    pub cfg_dir: PathBuf,
    pub bin_dir: PathBuf,
    pub unit_dir: PathBuf,
    pub wg_sysconf_dir: PathBuf,
    pub skip_systemd: bool,
}

impl SsRustPaths {
    pub fn from_env() -> Self {
        let env_path = |key: &str, default: &str| {
            std::env::var(key)
                .ok()
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty())
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from(default))
        };
        let skip_systemd = std::env::var("SS_RUST_SKIP_SYSTEMD")
            .ok()
            .is_some_and(|v| v.trim() == "1");
        Self {
            cfg_dir: env_path("SS_RUST_CFGDIR", "/etc/ss-rust"),
            bin_dir: env_path("SS_RUST_BINDIR", "/usr/local/bin"),
            unit_dir: env_path("SS_RUST_UNITDIR", "/etc/systemd/system"),
            wg_sysconf_dir: env_path("SS_RUST_WG_SYSCONFDIR", "/etc/wireguard"),
            skip_systemd,
        }
    }

    fn ss_cfg(&self) -> PathBuf {
        self.cfg_dir.join("config.json")
    }
    fn ss_unit(&self) -> PathBuf {
        self.unit_dir.join("ss-rust.service")
    }
    fn ss_bin_svc(&self) -> PathBuf {
        self.bin_dir.join("ssservice")
    }
    fn ss_bin_server(&self) -> PathBuf {
        self.bin_dir.join("ssserver")
    }
    fn ss_bin_local(&self) -> PathBuf {
        self.bin_dir.join("sslocal")
    }
    fn socks_cfg(&self) -> PathBuf {
        self.cfg_dir.join("socks.json")
    }
    fn socks_auth(&self) -> PathBuf {
        self.cfg_dir.join("socks-auth.json")
    }
    fn snell_bin(&self) -> PathBuf {
        self.bin_dir.join("snell-server")
    }
    fn snell_cfg(&self) -> PathBuf {
        self.cfg_dir.join("snell.conf")
    }
    fn snell_meta(&self) -> PathBuf {
        self.cfg_dir.join("snell.meta")
    }
    fn anytls_bin(&self) -> PathBuf {
        self.bin_dir.join("ss-rust-anytls")
    }
    fn anytls_cfg(&self) -> PathBuf {
        self.cfg_dir.join("anytls.json")
    }
    fn anytls_crt(&self) -> PathBuf {
        self.cfg_dir.join("anytls.crt")
    }
    fn anytls_meta(&self) -> PathBuf {
        self.cfg_dir.join("anytls.meta")
    }
    fn wg_dir(&self) -> PathBuf {
        self.cfg_dir.join("wg")
    }
    fn wg_server_meta(&self) -> PathBuf {
        self.wg_dir().join("server.meta")
    }
    fn wg_singbox_cfg(&self) -> PathBuf {
        self.wg_dir().join("wg-singbox.json")
    }
    fn wg_kernel_cfg(&self) -> PathBuf {
        self.wg_sysconf_dir.join("wg-ssrust.conf")
    }
    fn wg_peers_dir(&self) -> PathBuf {
        self.wg_dir().join("peers")
    }
    fn wg_clients_dir(&self) -> PathBuf {
        self.wg_dir().join("clients")
    }
}

fn is_executable(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        (meta.permissions().mode() & 0o111) != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

fn systemd_exec_first_token(unit_path: &Path) -> Option<String> {
    let raw = std::fs::read_to_string(unit_path).ok()?;
    for line in raw.lines() {
        let trimmed = line.trim();
        let Some((k, v)) = trimmed.split_once('=') else {
            continue;
        };
        if !k.trim().eq_ignore_ascii_case("ExecStart") {
            continue;
        }
        let mut cmd = v.trim();
        cmd = cmd.trim_start_matches(['@', ':', '+', '!', '-']).trim_start();
        if cmd.is_empty() {
            return None;
        }
        let tok = if let Some(rest) = cmd.strip_prefix('"') {
            rest.split('"').next().unwrap_or("")
        } else if let Some(rest) = cmd.strip_prefix('\'') {
            rest.split('\'').next().unwrap_or("")
        } else {
            cmd.split_whitespace().next().unwrap_or("")
        };
        if !tok.is_empty() {
            return Some(tok.to_string());
        }
    }
    None
}

fn ss_unit_is_managed(paths: &SsRustPaths) -> bool {
    let unit = paths.ss_unit();
    if !unit.is_file() {
        return false;
    }
    let Some(tok) = systemd_exec_first_token(&unit) else {
        return false;
    };
    let base = Path::new(&tok)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(&tok);
    matches!(base, "ssserver" | "ssservice")
}

fn parse_kv_file(path: &Path) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let Ok(content) = std::fs::read_to_string(path) else {
        return map;
    };
    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') || trimmed.starts_with('[') {
            continue;
        }
        if let Some((k, v)) = trimmed.split_once('=') {
            map.insert(k.trim().to_string(), v.trim().to_string());
        }
    }
    map
}

fn parse_snell_listen_port(raw: &str) -> u16 {
    let first = raw.split(',').next().unwrap_or(raw).trim();
    first
        .rsplit_once(':')
        .and_then(|(_, p)| p.trim().parse::<u16>().ok())
        .unwrap_or(0)
}

fn detect_snell_version_fast(paths: &SsRustPaths, conf_raw: &str) -> u8 {
    let meta = parse_kv_file(&paths.snell_meta());
    if let Some(v) = meta.get("SNELL_VERSION").and_then(|s| s.parse::<u8>().ok()) {
        if v == 5 || v == 6 {
            return v;
        }
    }
    if conf_raw.contains("dns-ip-preference") {
        6
    } else if conf_raw.contains("obfs") {
        5
    } else {
        6
    }
}

fn count_wg_peers(paths: &SsRustPaths) -> usize {
    let Ok(rd) = std::fs::read_dir(paths.wg_peers_dir()) else {
        return 0;
    };
    rd.filter_map(Result::ok)
        .filter(|e| e.path().extension().and_then(|x| x.to_str()) == Some("meta"))
        .count()
}

fn wg_unit_name(backend: &str) -> &'static str {
    if backend == "kernel" {
        "wg-quick@wg-ssrust.service"
    } else {
        "ss-rust-wg.service"
    }
}

pub fn collect_landing_protocol_summaries(
    occupied_tcp: &[u16],
    occupied_udp: &[u16],
) -> Vec<LandingProtocolSummary> {
    let paths = SsRustPaths::from_env();
    collect_landing_protocol_summaries_at(&paths, occupied_tcp, occupied_udp)
}

pub fn collect_landing_protocol_summaries_at(
    paths: &SsRustPaths,
    occupied_tcp: &[u16],
    occupied_udp: &[u16],
) -> Vec<LandingProtocolSummary> {
    if !paths.cfg_dir.exists() && !paths.wg_kernel_cfg().exists() {
        return Vec::new();
    }
    let details = inspect_details_sync(paths, occupied_tcp, occupied_udp, None);
    summaries_from_details(&details)
}

fn summaries_from_details(details: &[LandingProtocolDetail]) -> Vec<LandingProtocolSummary> {
    details
        .iter()
        .filter(|d| d.installed)
        .map(|d| LandingProtocolSummary {
            protocol: d.protocol,
            installed: true,
            running: d.running,
            port: d.port,
            transport: d.transport,
            detail: d.detail.clone(),
        })
        .collect()
}

fn inspect_details_sync(
    paths: &SsRustPaths,
    occupied_tcp: &[u16],
    occupied_udp: &[u16],
    systemd_active: Option<&HashMap<&'static str, bool>>,
) -> Vec<LandingProtocolDetail> {
    let mut out = Vec::with_capacity(5);
    let is_running = |unit: &'static str, port: u16, is_udp: bool, wg_kernel: bool| -> bool {
        if let Some(map) = systemd_active {
            if let Some(&active) = map.get(unit) {
                return active;
            }
        }
        if is_udp {
            (port > 0 && occupied_udp.contains(&port))
                || (wg_kernel && Path::new("/sys/class/net/wg-ssrust").exists())
        } else {
            port > 0 && occupied_tcp.contains(&port)
        }
    };

    // 1. Shadowsocks / SS2022
    {
        let installed = is_executable(&paths.ss_bin_svc())
            && is_executable(&paths.ss_bin_server())
            && paths.ss_cfg().is_file()
            && ss_unit_is_managed(paths);
        let mut port = 0u16;
        let mut cipher = None;
        let mut password = None;
        let mut tfo = None;
        if installed {
            if let Ok(raw) = std::fs::read_to_string(paths.ss_cfg()) {
                if let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) {
                    port = v
                        .get("server_port")
                        .and_then(|x| x.as_u64())
                        .and_then(|n| u16::try_from(n).ok())
                        .unwrap_or(0);
                    cipher = v
                        .get("method")
                        .and_then(|x| x.as_str())
                        .map(|s| s.to_string());
                    password = v
                        .get("password")
                        .and_then(|x| x.as_str())
                        .map(|s| s.to_string());
                    tfo = v.get("fast_open").and_then(|x| x.as_bool());
                }
            }
        }
        let running = installed && is_running("ss-rust.service", port, false, false);
        let detail = cipher.clone().unwrap_or_default();
        out.push(LandingProtocolDetail {
            protocol: LandingProtocolKind::Ss,
            installed,
            running,
            port,
            transport: Protocol::TcpUdp,
            detail,
            ss_cipher: cipher,
            ss_tfo: tfo,
            password,
            username: None,
            psk: None,
            snell_version: None,
            sni: None,
            cert_mode: None,
            cert_sha256: None,
            acme_dns: None,
            acme_wildcard: None,
            cert_issuer: None,
            cert_expires_at: None,
            acme_renew_timer_active: None,
            wg_backend: None,
            wg_mtu: None,
            wg_server_pub: None,
            wg_peers: Vec::new(),
        });
    }

    // 2. SOCKS5
    {
        let installed = is_executable(&paths.ss_bin_svc())
            && is_executable(&paths.ss_bin_local())
            && paths.socks_cfg().is_file()
            && paths.socks_auth().is_file();
        let mut port = 0u16;
        let mut username = None;
        let mut password = None;
        if installed {
            if let Ok(raw) = std::fs::read_to_string(paths.socks_cfg()) {
                if let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) {
                    port = v
                        .get("locals")
                        .and_then(|l| l.as_array())
                        .and_then(|arr| arr.first())
                        .and_then(|first| first.get("local_port"))
                        .and_then(|x| x.as_u64())
                        .and_then(|n| u16::try_from(n).ok())
                        .unwrap_or(0);
                }
            }
            if let Ok(raw) = std::fs::read_to_string(paths.socks_auth()) {
                if let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) {
                    if let Some(u0) = v
                        .get("password")
                        .and_then(|p| p.get("users"))
                        .and_then(|u| u.as_array())
                        .and_then(|arr| arr.first())
                    {
                        username = u0
                            .get("user_name")
                            .and_then(|x| x.as_str())
                            .map(|s| s.to_string());
                        password = u0
                            .get("password")
                            .and_then(|x| x.as_str())
                            .map(|s| s.to_string());
                    }
                }
            }
        }
        let running = installed && is_running("ss-rust-socks.service", port, false, false);
        let detail = username
            .as_deref()
            .filter(|u| !u.is_empty())
            .map(|u| format!("auth: {u}"))
            .unwrap_or_default();
        out.push(LandingProtocolDetail {
            protocol: LandingProtocolKind::Socks,
            installed,
            running,
            port,
            transport: Protocol::TcpUdp,
            detail,
            ss_cipher: None,
            ss_tfo: None,
            password,
            username,
            psk: None,
            snell_version: None,
            sni: None,
            cert_mode: None,
            cert_sha256: None,
            acme_dns: None,
            acme_wildcard: None,
            cert_issuer: None,
            cert_expires_at: None,
            acme_renew_timer_active: None,
            wg_backend: None,
            wg_mtu: None,
            wg_server_pub: None,
            wg_peers: Vec::new(),
        });
    }

    // 3. Snell
    {
        let installed = is_executable(&paths.snell_bin()) && paths.snell_cfg().is_file();
        let mut port = 0u16;
        let mut psk = None;
        let mut ver = None;
        if installed {
            if let Ok(raw) = std::fs::read_to_string(paths.snell_cfg()) {
                let kv = parse_kv_file(&paths.snell_cfg());
                if let Some(listen) = kv.get("listen") {
                    port = parse_snell_listen_port(listen);
                }
                if let Some(raw_psk) = kv.get("psk") {
                    let clean = raw_psk
                        .split('#')
                        .next()
                        .unwrap_or(raw_psk)
                        .trim()
                        .to_string();
                    if !clean.is_empty() {
                        psk = Some(clean);
                    }
                }
                ver = Some(detect_snell_version_fast(paths, &raw));
            }
        }
        let running = installed && is_running("ss-rust-snell.service", port, false, false);
        let detail = ver.map(|v| format!("v{v}")).unwrap_or_default();
        out.push(LandingProtocolDetail {
            protocol: LandingProtocolKind::Snell,
            installed,
            running,
            port,
            transport: Protocol::TcpUdp,
            detail,
            ss_cipher: None,
            ss_tfo: None,
            password: None,
            username: None,
            psk,
            snell_version: ver,
            sni: None,
            cert_mode: None,
            cert_sha256: None,
            acme_dns: None,
            acme_wildcard: None,
            cert_issuer: None,
            cert_expires_at: None,
            acme_renew_timer_active: None,
            wg_backend: None,
            wg_mtu: None,
            wg_server_pub: None,
            wg_peers: Vec::new(),
        });
    }

    // 4. AnyTLS
    {
        let installed = is_executable(&paths.anytls_bin()) && paths.anytls_cfg().is_file();
        let mut port = 0u16;
        let mut password = None;
        let mut sni = None;
        let mut cert_mode = None;
        let mut acme_dns = None;
        let mut acme_wildcard = None;
        if installed {
            if let Ok(raw) = std::fs::read_to_string(paths.anytls_cfg()) {
                if let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) {
                    if let Some(inb) = v
                        .get("inbounds")
                        .and_then(|x| x.as_array())
                        .and_then(|arr| arr.first())
                    {
                        port = inb
                            .get("listen_port")
                            .and_then(|x| x.as_u64())
                            .and_then(|n| u16::try_from(n).ok())
                            .unwrap_or(0);
                        password = inb
                            .get("users")
                            .and_then(|x| x.as_array())
                            .and_then(|arr| arr.first())
                            .and_then(|u| u.get("password"))
                            .and_then(|x| x.as_str())
                            .map(|s| s.to_string());
                        sni = inb
                            .get("tls")
                            .and_then(|t| t.get("server_name"))
                            .and_then(|x| x.as_str())
                            .map(|s| s.to_string());
                        let crt_path = inb
                            .get("tls")
                            .and_then(|t| t.get("certificate_path"))
                            .and_then(|x| x.as_str())
                            .unwrap_or("");
                        let meta = parse_kv_file(&paths.anytls_meta());
                        if let Some(m) = meta.get("CERT_MODE").filter(|m| !m.is_empty()) {
                            cert_mode = Some(m.clone());
                        } else if !crt_path.is_empty() && Path::new(crt_path) != paths.anytls_crt()
                        {
                            cert_mode = Some("custom".to_string());
                        } else {
                            cert_mode = Some("self-signed".to_string());
                        }
                        if let Some(d) = meta.get("ACME_DNS").filter(|s| !s.is_empty()) {
                            acme_dns = Some(d.clone());
                        } else if cert_mode.as_deref() == Some("acme-cf") {
                            acme_dns = Some("dns_cf".to_string());
                        }
                        if let Some(w) = meta.get("ACME_WILDCARD").filter(|s| !s.is_empty()) {
                            acme_wildcard = Some(w == "1" || w.eq_ignore_ascii_case("true"));
                        }
                    }
                }
            }
        }
        let running = installed && is_running("ss-rust-anytls.service", port, false, false);
        let detail = match (sni.as_deref(), cert_mode.as_deref()) {
            (Some(s), Some(m)) if is_acme_cert_mode(m) => format!("{s} · ACME"),
            (Some(s), _) => s.to_string(),
            _ => String::new(),
        };
        out.push(LandingProtocolDetail {
            protocol: LandingProtocolKind::Anytls,
            installed,
            running,
            port,
            transport: Protocol::Tcp,
            detail,
            ss_cipher: None,
            ss_tfo: None,
            password,
            username: None,
            psk: None,
            snell_version: None,
            sni,
            cert_mode,
            cert_sha256: None,
            acme_dns,
            acme_wildcard,
            cert_issuer: None,
            cert_expires_at: None,
            acme_renew_timer_active: None,
            wg_backend: None,
            wg_mtu: None,
            wg_server_pub: None,
            wg_peers: Vec::new(),
        });
    }

    // 5. WireGuard
    {
        let meta = parse_kv_file(&paths.wg_server_meta());
        let backend = meta.get("WG_BACKEND").cloned().unwrap_or_default();
        let installed = paths.wg_server_meta().is_file()
            && match backend.as_str() {
                "kernel" => paths.wg_kernel_cfg().is_file(),
                "userspace" => {
                    is_executable(&paths.anytls_bin()) && paths.wg_singbox_cfg().is_file()
                }
                _ => false,
            };
        let port = if installed {
            meta.get("WG_PORT")
                .and_then(|s| s.parse::<u16>().ok())
                .unwrap_or(0)
        } else {
            0
        };
        let wg_mtu = if installed {
            meta.get("WG_MTU").and_then(|s| s.parse::<u16>().ok())
        } else {
            None
        };
        let wg_server_pub = if installed {
            meta.get("WG_SERVER_PUB").cloned().filter(|s| !s.is_empty())
        } else {
            None
        };
        let peer_cnt = if installed { count_wg_peers(paths) } else { 0 };
        let unit = wg_unit_name(&backend);
        let running = installed && is_running(unit, port, true, backend == "kernel");
        let detail = if installed {
            format!("{backend} · {peer_cnt} peers")
        } else {
            String::new()
        };
        out.push(LandingProtocolDetail {
            protocol: LandingProtocolKind::Wg,
            installed,
            running,
            port,
            transport: Protocol::Udp,
            detail,
            ss_cipher: None,
            ss_tfo: None,
            password: None,
            username: None,
            psk: None,
            snell_version: None,
            sni: None,
            cert_mode: None,
            cert_sha256: None,
            acme_dns: None,
            acme_wildcard: None,
            cert_issuer: None,
            cert_expires_at: None,
            acme_renew_timer_active: None,
            wg_backend: installed.then_some(backend),
            wg_mtu,
            wg_server_pub,
            wg_peers: Vec::new(),
        });
    }

    out
}

fn read_wg_peers(paths: &SsRustPaths) -> Vec<LandingWgPeerInfo> {
    let Ok(rd) = std::fs::read_dir(paths.wg_peers_dir()) else {
        return Vec::new();
    };
    let mut raw_peers: Vec<(u32, LandingWgPeerInfo)> = Vec::new();
    for entry in rd.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("meta") {
            continue;
        }
        let kv = parse_kv_file(&path);
        let Some(name) = kv.get("PEER_NAME").cloned().filter(|s| !s.is_empty()) else {
            continue;
        };
        let id = kv
            .get("PEER_ID")
            .and_then(|s| s.parse::<u32>().ok())
            .unwrap_or(999);
        let client_conf = std::fs::read_to_string(paths.wg_clients_dir().join(format!("{name}.conf")))
            .unwrap_or_default();
        raw_peers.push((
            id,
            LandingWgPeerInfo {
                name,
                ipv4: kv.get("PEER_IPV4").cloned().unwrap_or_default(),
                ipv6: kv.get("PEER_IPV6").cloned().unwrap_or_default(),
                public_key: kv.get("PEER_PUB").cloned().unwrap_or_default(),
                private_key: kv.get("PEER_PRIV").cloned().unwrap_or_default(),
                preshared_key: kv.get("PEER_PSK").cloned().unwrap_or_default(),
                client_conf,
            },
        ));
    }
    raw_peers.sort_by(|a, b| a.0.cmp(&b.0).then(a.1.name.cmp(&b.1.name)));
    raw_peers.into_iter().map(|(_, p)| p).collect()
}

async fn check_systemd_active(unit: &'static str) -> Option<bool> {
    let out = tokio::time::timeout(
        Duration::from_secs(3),
        Command::new("systemctl")
            .arg("is-active")
            .arg(unit)
            .stdin(Stdio::null())
            .output(),
    )
    .await
    .ok()?
    .ok()?;
    let stdout = String::from_utf8_lossy(&out.stdout);
    Some(stdout.trim() == "active")
}

struct AnytlsCertInfo {
    sha256: Option<String>,
    issuer: Option<String>,
    expires_at: Option<String>,
}

async fn read_anytls_cert_info(paths: &SsRustPaths) -> AnytlsCertInfo {
    let mut info = AnytlsCertInfo {
        sha256: None,
        issuer: None,
        expires_at: None,
    };
    let mut crt_path = paths.anytls_crt();
    if let Ok(raw) = std::fs::read_to_string(paths.anytls_cfg()) {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) {
            if let Some(p) = v
                .get("inbounds")
                .and_then(|x| x.as_array())
                .and_then(|arr| arr.first())
                .and_then(|i| i.get("tls"))
                .and_then(|t| t.get("certificate_path"))
                .and_then(|x| x.as_str())
                .filter(|s| !s.is_empty())
            {
                crt_path = PathBuf::from(p);
            }
        }
    }
    if !crt_path.is_file() {
        return info;
    }
    let Ok(Ok(out)) = tokio::time::timeout(
        Duration::from_secs(5),
        Command::new("openssl")
            .arg("x509")
            .arg("-in")
            .arg(&crt_path)
            .arg("-noout")
            .arg("-fingerprint")
            .arg("-sha256")
            .arg("-issuer")
            .arg("-enddate")
            .stdin(Stdio::null())
            .output(),
    )
    .await
    else {
        return info;
    };
    if !out.status.success() {
        return info;
    }
    let stdout = String::from_utf8_lossy(&out.stdout);
    for line in stdout.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed
            .strip_prefix("sha256 Fingerprint=")
            .or_else(|| trimmed.strip_prefix("SHA256 Fingerprint="))
        {
            let fp: String = rest
                .chars()
                .filter(|c| c.is_ascii_hexdigit())
                .map(|c| c.to_ascii_lowercase())
                .collect();
            if fp.len() == 64 {
                info.sha256 = Some(fp);
            }
        } else if let Some(rest) = trimmed.strip_prefix("issuer=") {
            let clean = rest.trim();
            if !clean.is_empty() {
                info.issuer = Some(clean.to_string());
            }
        } else if let Some(rest) = trimmed.strip_prefix("notAfter=") {
            let clean = rest.trim();
            if !clean.is_empty() {
                info.expires_at = Some(clean.to_string());
            }
        }
    }
    info
}

pub async fn inspect_landing_protocols_at(paths: &SsRustPaths) -> Vec<LandingProtocolDetail> {
    let (occupied_tcp, occupied_udp) = collect_occupied_ports();
    let mut systemd_map: HashMap<&'static str, bool> = HashMap::new();
    if !paths.skip_systemd {
        let wg_meta = parse_kv_file(&paths.wg_server_meta());
        let wg_backend = wg_meta.get("WG_BACKEND").map(String::as_str).unwrap_or("");
        let units = [
            "ss-rust.service",
            "ss-rust-socks.service",
            "ss-rust-snell.service",
            "ss-rust-anytls.service",
            wg_unit_name(wg_backend),
        ];
        for u in units {
            if let Some(active) = check_systemd_active(u).await {
                systemd_map.insert(u, active);
            }
        }
    }
    let mut details = inspect_details_sync(
        paths,
        &occupied_tcp,
        &occupied_udp,
        (!systemd_map.is_empty()).then_some(&systemd_map),
    );
    for d in &mut details {
        if !d.installed {
            continue;
        }
        match d.protocol {
            LandingProtocolKind::Anytls => {
                let cert_info = read_anytls_cert_info(paths).await;
                let is_ca_verified = d
                    .cert_mode
                    .as_deref()
                    .is_some_and(|m| m == "custom" || is_acme_cert_mode(m));
                // Do not expose leaf cert SHA-256 fingerprint for CA-verified / ACME certs
                // so clients never pin a rotating leaf cert.
                d.cert_sha256 = if is_ca_verified {
                    None
                } else {
                    cert_info.sha256
                };
                d.cert_issuer = cert_info.issuer;
                d.cert_expires_at = cert_info.expires_at;
                if d.cert_mode.as_deref().is_some_and(is_acme_cert_mode) {
                    d.acme_renew_timer_active = if paths.skip_systemd {
                        Some(paths.unit_dir.join("ss-rust-anytls-renew.timer").is_file())
                    } else {
                        check_systemd_active("ss-rust-anytls-renew.timer").await
                    };
                }
            }
            LandingProtocolKind::Wg => {
                d.wg_peers = read_wg_peers(paths);
                d.detail = format!(
                    "{} · {} peers",
                    d.wg_backend.as_deref().unwrap_or("userspace"),
                    d.wg_peers.len()
                );
            }
            _ => {}
        }
    }
    details
}

pub fn strip_ansi_and_truncate(raw: &[u8]) -> String {
    let text = String::from_utf8_lossy(raw);
    let mut cleaned = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\x1b' {
            if chars.peek() == Some(&'[') {
                chars.next();
                for inner in chars.by_ref() {
                    if inner.is_ascii_alphabetic() || inner == '@' || inner == '`' {
                        break;
                    }
                }
            }
            continue;
        }
        if c == '\r' {
            continue;
        }
        cleaned.push(c);
    }
    if cleaned.len() <= MAX_OUTPUT_BYTES {
        return cleaned;
    }
    let mut start = cleaned.len() - MAX_OUTPUT_BYTES;
    while !cleaned.is_char_boundary(start) && start < cleaned.len() {
        start += 1;
    }
    format!("...[truncated]...\n{}", &cleaned[start..])
}

async fn ensure_ss_rust_script(client: &ControlClient, cache_path: &Path) -> Result<PathBuf, String> {
    let base_dir = cache_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let script_path = base_dir.join("ss-rust.sh");

    match client.fetch_ss_rust_script().await {
        Ok(content) if content.contains("SH_VER=") && content.starts_with("#!/usr/bin/env bash") => {
            std::fs::create_dir_all(base_dir)
                .map_err(|e| format!("创建脚本目录失败: {e}"))?;
            let tmp_path = base_dir.join(format!("ss-rust.sh.tmp.{}", std::process::id()));
            std::fs::write(&tmp_path, content.as_bytes())
                .map_err(|e| format!("写入 ss-rust.sh 失败: {e}"))?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = std::fs::set_permissions(&tmp_path, std::fs::Permissions::from_mode(0o700));
            }
            std::fs::rename(&tmp_path, &script_path)
                .map_err(|e| format!("保存 ss-rust.sh 失败: {e}"))?;
            Ok(script_path)
        }
        Ok(_) => {
            if script_path.is_file() {
                Ok(script_path)
            } else {
                Err("面板返回的 ss-rust.sh 内容格式校验失败".to_string())
            }
        }
        Err(err) => {
            if script_path.is_file() {
                tracing::warn!("failed to refresh ss-rust.sh from panel ({err}), using cached copy");
                Ok(script_path)
            } else {
                Err(format!("从面板拉取 ss-rust.sh 失败: {err}"))
            }
        }
    }
}

async fn run_ss_rust_script(
    client: &ControlClient,
    script_path: &Path,
    args: Vec<String>,
    public_ipv4: Option<&str>,
    public_ipv6: Option<&str>,
    extra_envs: &HashMap<String, String>,
) -> Result<(bool, Option<i32>, String), String> {
    let mut cmd = Command::new("bash");
    cmd.arg(script_path);
    for arg in &args {
        cmd.arg(arg);
    }
    cmd.stdin(Stdio::null());
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());
    cmd.env("DEBIAN_FRONTEND", "noninteractive");
    cmd.env("SS_RUST_AUTO_CLEAN_LEGACY", "1");
    if let Some(ip4) = public_ipv4.map(str::trim).filter(|s| !s.is_empty()) {
        cmd.env("SS_RUST_PUBLIC_IPV4", ip4);
    }
    if let Some(ip6) = public_ipv6.map(str::trim).filter(|s| !s.is_empty()) {
        cmd.env("SS_RUST_PUBLIC_IPV6", ip6);
    }
    for (k, v) in extra_envs {
        if !k.trim().is_empty() && !v.is_empty() {
            cmd.env(k, v);
        }
    }
    if let Some(ref proxy) = client.cfg.control_proxy {
        let url = proxy.reqwest_url();
        cmd.env("ALL_PROXY", &url);
        cmd.env("HTTPS_PROXY", &url);
        cmd.env("HTTP_PROXY", &url);
    }

    let child = cmd
        .spawn()
        .map_err(|e| format!("启动 ss-rust.sh 失败: {e}"))?;
    let output_res =
        tokio::time::timeout(Duration::from_secs(SCRIPT_TIMEOUT_SECS), child.wait_with_output())
            .await;

    match output_res {
        Ok(Ok(out)) => {
            let mut combined = Vec::with_capacity(out.stdout.len() + out.stderr.len() + 2);
            combined.extend_from_slice(&out.stdout);
            if !out.stdout.is_empty() && !out.stderr.is_empty() {
                combined.push(b'\n');
            }
            combined.extend_from_slice(&out.stderr);
            let mut cleaned = strip_ansi_and_truncate(&combined);
            for secret in extra_envs.values() {
                if secret.len() >= 6 {
                    cleaned = cleaned.replace(secret, "[REDACTED]");
                }
            }
            Ok((out.status.success(), out.status.code(), cleaned))
        }
        Ok(Err(e)) => Err(format!("等待 ss-rust.sh 执行失败: {e}")),
        Err(_) => Err(format!(
            "ss-rust.sh 执行超时（超过 {SCRIPT_TIMEOUT_SECS} 秒）"
        )),
    }
}

fn validate_opt_ip_override(raw: &Option<String>) -> Result<Option<String>, String> {
    let Some(s) = raw.as_deref().map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    if s.chars().any(char::is_whitespace) || s.chars().any(|c| c.is_control()) {
        return Err("无效的公网 IP 覆盖参数".to_string());
    }
    Ok(Some(s.to_string()))
}

pub async fn execute_landing_action(
    client: &ControlClient,
    cache_path: &Path,
    disable_terminal: bool,
    op_lock: &Mutex<()>,
    action: LandingAction,
) -> LandingActionResult {
    let paths = SsRustPaths::from_env();

    if matches!(action, LandingAction::Inspect) {
        let details = inspect_landing_protocols_at(&paths).await;
        let summaries = summaries_from_details(&details);
        return LandingActionResult {
            ok: true,
            exit_code: Some(0),
            message: "已读取落地协议配置".to_string(),
            output: String::new(),
            protocols: details,
            summaries,
        };
    }

    if disable_terminal {
        let details = inspect_landing_protocols_at(&paths).await;
        let summaries = summaries_from_details(&details);
        return LandingActionResult {
            ok: false,
            exit_code: None,
            message: "该节点已启用 DISABLE_TERMINAL 安全隔离，拒绝远程安装或修改落地协议"
                .to_string(),
            output: String::new(),
            protocols: details,
            summaries,
        };
    }

    let _guard = op_lock.lock().await;

    match action {
        LandingAction::Inspect => unreachable!(),
        LandingAction::ServiceControl { protocol, op } => {
            if paths.skip_systemd {
                let details = inspect_landing_protocols_at(&paths).await;
                let summaries = summaries_from_details(&details);
                return LandingActionResult {
                    ok: false,
                    exit_code: None,
                    message: "当前节点处于 SS_RUST_SKIP_SYSTEMD=1 模式，无法操作 systemd 服务"
                        .to_string(),
                    output: String::new(),
                    protocols: details,
                    summaries,
                };
            }
            let unit = match protocol {
                LandingProtocolKind::Ss => "ss-rust.service",
                LandingProtocolKind::Socks => "ss-rust-socks.service",
                LandingProtocolKind::Snell => "ss-rust-snell.service",
                LandingProtocolKind::Anytls => "ss-rust-anytls.service",
                LandingProtocolKind::Wg => {
                    let wg_meta = parse_kv_file(&paths.wg_server_meta());
                    let backend = wg_meta.get("WG_BACKEND").map(String::as_str).unwrap_or("");
                    if backend != "kernel" && backend != "userspace" {
                        let details = inspect_landing_protocols_at(&paths).await;
                        let summaries = summaries_from_details(&details);
                        return LandingActionResult {
                            ok: false,
                            exit_code: None,
                            message: "WireGuard 尚未安装，无法控制服务".to_string(),
                            output: String::new(),
                            protocols: details,
                            summaries,
                        };
                    }
                    wg_unit_name(backend)
                }
            };
            let cmd_res = tokio::time::timeout(
                Duration::from_secs(20),
                Command::new("systemctl")
                    .arg(op.as_str())
                    .arg(unit)
                    .stdin(Stdio::null())
                    .output(),
            )
            .await;
            let (ok, code, output, msg) = match cmd_res {
                Ok(Ok(out)) => {
                    let mut buf = out.stdout;
                    buf.extend_from_slice(&out.stderr);
                    let text = strip_ansi_and_truncate(&buf);
                    let success = out.status.success();
                    let msg = if success {
                        format!(
                            "已{} {} ({unit})",
                            match op {
                                LandingServiceOp::Start => "启动",
                                LandingServiceOp::Stop => "停止",
                                LandingServiceOp::Restart => "重启",
                            },
                            protocol.display_name()
                        )
                    } else {
                        format!("systemctl {} {unit} 失败", op.as_str())
                    };
                    (success, out.status.code(), text, msg)
                }
                Ok(Err(e)) => (false, None, e.to_string(), format!("执行 systemctl 失败: {e}")),
                Err(_) => (false, None, String::new(), "systemctl 执行超时".to_string()),
            };
            let details = inspect_landing_protocols_at(&paths).await;
            let summaries = summaries_from_details(&details);
            LandingActionResult {
                ok,
                exit_code: code,
                message: msg,
                output,
                protocols: details,
                summaries,
            }
        }
        LandingAction::Deploy {
            spec,
            public_ipv4,
            public_ipv6,
            acme_env,
        } => {
            if let Err(err) = validate_landing_deploy_spec(&spec) {
                let details = inspect_landing_protocols_at(&paths).await;
                let summaries = summaries_from_details(&details);
                return LandingActionResult {
                    ok: false,
                    exit_code: None,
                    message: err,
                    output: String::new(),
                    protocols: details,
                    summaries,
                };
            }
            let ip4 = match validate_opt_ip_override(&public_ipv4) {
                Ok(v) => v,
                Err(err) => {
                    let details = inspect_landing_protocols_at(&paths).await;
                    let summaries = summaries_from_details(&details);
                    return LandingActionResult {
                        ok: false,
                        exit_code: None,
                        message: err,
                        output: String::new(),
                        protocols: details,
                        summaries,
                    };
                }
            };
            let ip6 = match validate_opt_ip_override(&public_ipv6) {
                Ok(v) => v,
                Err(err) => {
                    let details = inspect_landing_protocols_at(&paths).await;
                    let summaries = summaries_from_details(&details);
                    return LandingActionResult {
                        ok: false,
                        exit_code: None,
                        message: err,
                        output: String::new(),
                        protocols: details,
                        summaries,
                    };
                }
            };

            let script_path = match ensure_ss_rust_script(client, cache_path).await {
                Ok(p) => p,
                Err(err) => {
                    let details = inspect_landing_protocols_at(&paths).await;
                    let summaries = summaries_from_details(&details);
                    return LandingActionResult {
                        ok: false,
                        exit_code: None,
                        message: err,
                        output: String::new(),
                        protocols: details,
                        summaries,
                    };
                }
            };

            let port_arg = spec.port.map(|p| p.to_string()).unwrap_or_default();
            let args = match spec.protocol {
                LandingProtocolKind::Ss => vec![
                    "ss".to_string(),
                    port_arg,
                    spec.ss_cipher
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or("aes-256-gcm")
                        .to_string(),
                    spec.password.unwrap_or_default(),
                ],
                LandingProtocolKind::Socks => vec![
                    "socks".to_string(),
                    port_arg,
                    spec.username.unwrap_or_default(),
                    spec.password.unwrap_or_default(),
                ],
                LandingProtocolKind::Snell => vec![
                    "snell".to_string(),
                    port_arg,
                    spec.psk.unwrap_or_default(),
                    spec.snell_version.unwrap_or(6).to_string(),
                ],
                LandingProtocolKind::Anytls => {
                    let mut v = vec![
                        "anytls".to_string(),
                        port_arg,
                        spec.password.unwrap_or_default(),
                        spec.sni
                            .as_deref()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .unwrap_or("www.bing.com")
                            .to_string(),
                    ];
                    if spec
                        .anytls_cert_mode
                        .as_deref()
                        .map(str::trim)
                        .is_some_and(is_acme_cert_mode)
                    {
                        let provider = spec
                            .anytls_acme_dns
                            .as_deref()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .unwrap_or("dns_cf");
                        if provider == "dns_cf" {
                            v.push("--acme-cf".to_string());
                        } else {
                            v.push("--acme-dns".to_string());
                            v.push(provider.to_string());
                        }
                        if spec.anytls_acme_wildcard.unwrap_or(false) {
                            v.push("--wildcard".to_string());
                        }
                    }
                    v
                }
                LandingProtocolKind::Wg => vec![
                    "wg".to_string(),
                    port_arg,
                    spec.wg_peer_name
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or("peer1")
                        .to_string(),
                    spec.wg_mtu.unwrap_or(1280).to_string(),
                ],
            };

            match run_ss_rust_script(
                client,
                &script_path,
                args,
                ip4.as_deref(),
                ip6.as_deref(),
                &acme_env,
            )
            .await
            {
                Ok((ok, code, output)) => {
                    let details = inspect_landing_protocols_at(&paths).await;
                    let summaries = summaries_from_details(&details);
                    let message = if ok {
                        format!("{} 部署完成", spec.protocol.display_name())
                    } else {
                        format!(
                            "{} 部署失败 (exit={})",
                            spec.protocol.display_name(),
                            code.map(|c| c.to_string()).unwrap_or_else(|| "?".to_string())
                        )
                    };
                    LandingActionResult {
                        ok,
                        exit_code: code,
                        message,
                        output,
                        protocols: details,
                        summaries,
                    }
                }
                Err(err) => {
                    let details = inspect_landing_protocols_at(&paths).await;
                    let summaries = summaries_from_details(&details);
                    LandingActionResult {
                        ok: false,
                        exit_code: None,
                        message: err,
                        output: String::new(),
                        protocols: details,
                        summaries,
                    }
                }
            }
        }
        LandingAction::Uninstall { protocol } => {
            let script_path = match ensure_ss_rust_script(client, cache_path).await {
                Ok(p) => p,
                Err(err) => {
                    let details = inspect_landing_protocols_at(&paths).await;
                    let summaries = summaries_from_details(&details);
                    return LandingActionResult {
                        ok: false,
                        exit_code: None,
                        message: err,
                        output: String::new(),
                        protocols: details,
                        summaries,
                    };
                }
            };
            let target = protocol.map(|p| p.as_str()).unwrap_or("all").to_string();
            let args = vec!["uninstall".to_string(), target.clone()];
            let empty_env = HashMap::new();
            match run_ss_rust_script(client, &script_path, args, None, None, &empty_env).await {
                Ok((ok, code, output)) => {
                    let details = inspect_landing_protocols_at(&paths).await;
                    let summaries = summaries_from_details(&details);
                    let label = protocol
                        .map(|p| p.display_name())
                        .unwrap_or("全部落地协议");
                    let message = if ok {
                        format!("已卸载 {label}")
                    } else {
                        format!("卸载 {label} 失败")
                    };
                    LandingActionResult {
                        ok,
                        exit_code: code,
                        message,
                        output,
                        protocols: details,
                        summaries,
                    }
                }
                Err(err) => {
                    let details = inspect_landing_protocols_at(&paths).await;
                    let summaries = summaries_from_details(&details);
                    LandingActionResult {
                        ok: false,
                        exit_code: None,
                        message: err,
                        output: String::new(),
                        protocols: details,
                        summaries,
                    }
                }
            }
        }
        LandingAction::Update { protocol, force } => {
            let script_path = match ensure_ss_rust_script(client, cache_path).await {
                Ok(p) => p,
                Err(err) => {
                    let details = inspect_landing_protocols_at(&paths).await;
                    let summaries = summaries_from_details(&details);
                    return LandingActionResult {
                        ok: false,
                        exit_code: None,
                        message: err,
                        output: String::new(),
                        protocols: details,
                        summaries,
                    };
                }
            };
            let target = protocol.map(|p| p.as_str()).unwrap_or("all").to_string();
            let mut args = vec!["update".to_string(), target];
            if force {
                args.push("--force".to_string());
            }
            let empty_env = HashMap::new();
            match run_ss_rust_script(client, &script_path, args, None, None, &empty_env).await {
                Ok((ok, code, output)) => {
                    let details = inspect_landing_protocols_at(&paths).await;
                    let summaries = summaries_from_details(&details);
                    let label = protocol
                        .map(|p| p.display_name())
                        .unwrap_or("全部协议内核");
                    let message = if ok {
                        format!("{label} 更新检查与升级完成")
                    } else {
                        format!("{label} 更新失败")
                    };
                    LandingActionResult {
                        ok,
                        exit_code: code,
                        message,
                        output,
                        protocols: details,
                        summaries,
                    }
                }
                Err(err) => {
                    let details = inspect_landing_protocols_at(&paths).await;
                    let summaries = summaries_from_details(&details);
                    LandingActionResult {
                        ok: false,
                        exit_code: None,
                        message: err,
                        output: String::new(),
                        protocols: details,
                        summaries,
                    }
                }
            }
        }
        LandingAction::RenewAnytlsCert => {
            let script_path = match ensure_ss_rust_script(client, cache_path).await {
                Ok(p) => p,
                Err(err) => {
                    let details = inspect_landing_protocols_at(&paths).await;
                    let summaries = summaries_from_details(&details);
                    return LandingActionResult {
                        ok: false,
                        exit_code: None,
                        message: err,
                        output: String::new(),
                        protocols: details,
                        summaries,
                    };
                }
            };
            let args = vec!["anytls-renew".to_string()];
            let empty_env = HashMap::new();
            match run_ss_rust_script(client, &script_path, args, None, None, &empty_env).await {
                Ok((ok, code, output)) => {
                    let details = inspect_landing_protocols_at(&paths).await;
                    let summaries = summaries_from_details(&details);
                    let message = if ok {
                        "AnyTLS 证书检查/续期完成".to_string()
                    } else {
                        "AnyTLS 证书续期失败".to_string()
                    };
                    LandingActionResult {
                        ok,
                        exit_code: code,
                        message,
                        output,
                        protocols: details,
                        summaries,
                    }
                }
                Err(err) => {
                    let details = inspect_landing_protocols_at(&paths).await;
                    let summaries = summaries_from_details(&details);
                    LandingActionResult {
                        ok: false,
                        exit_code: None,
                        message: err,
                        output: String::new(),
                        protocols: details,
                        summaries,
                    }
                }
            }
        }
        LandingAction::WgAddPeer {
            peer_name,
            public_ipv4,
        } => {
            if let Some(ref name) = peer_name {
                let trimmed = name.trim();
                if !trimmed.is_empty() {
                    if let Err(err) = validate_wg_peer_name(trimmed) {
                        let details = inspect_landing_protocols_at(&paths).await;
                        let summaries = summaries_from_details(&details);
                        return LandingActionResult {
                            ok: false,
                            exit_code: None,
                            message: err,
                            output: String::new(),
                            protocols: details,
                            summaries,
                        };
                    }
                }
            }
            let ip4 = match validate_opt_ip_override(&public_ipv4) {
                Ok(v) => v,
                Err(err) => {
                    let details = inspect_landing_protocols_at(&paths).await;
                    let summaries = summaries_from_details(&details);
                    return LandingActionResult {
                        ok: false,
                        exit_code: None,
                        message: err,
                        output: String::new(),
                        protocols: details,
                        summaries,
                    };
                }
            };
            let script_path = match ensure_ss_rust_script(client, cache_path).await {
                Ok(p) => p,
                Err(err) => {
                    let details = inspect_landing_protocols_at(&paths).await;
                    let summaries = summaries_from_details(&details);
                    return LandingActionResult {
                        ok: false,
                        exit_code: None,
                        message: err,
                        output: String::new(),
                        protocols: details,
                        summaries,
                    };
                }
            };
            let mut args = vec!["wg-add".to_string()];
            if let Some(name) = peer_name.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                args.push(name.to_string());
            }
            let empty_env = HashMap::new();
            match run_ss_rust_script(client, &script_path, args, ip4.as_deref(), None, &empty_env)
                .await
            {
                Ok((ok, code, output)) => {
                    let details = inspect_landing_protocols_at(&paths).await;
                    let summaries = summaries_from_details(&details);
                    let message = if ok {
                        "已新增 WireGuard Peer".to_string()
                    } else {
                        "新增 WireGuard Peer 失败".to_string()
                    };
                    LandingActionResult {
                        ok,
                        exit_code: code,
                        message,
                        output,
                        protocols: details,
                        summaries,
                    }
                }
                Err(err) => {
                    let details = inspect_landing_protocols_at(&paths).await;
                    let summaries = summaries_from_details(&details);
                    LandingActionResult {
                        ok: false,
                        exit_code: None,
                        message: err,
                        output: String::new(),
                        protocols: details,
                        summaries,
                    }
                }
            }
        }
        LandingAction::WgDelPeer { peer_name } => {
            let trimmed = peer_name.trim().to_string();
            if let Err(err) = validate_wg_peer_name(&trimmed) {
                let details = inspect_landing_protocols_at(&paths).await;
                let summaries = summaries_from_details(&details);
                return LandingActionResult {
                    ok: false,
                    exit_code: None,
                    message: err,
                    output: String::new(),
                    protocols: details,
                    summaries,
                };
            }
            let script_path = match ensure_ss_rust_script(client, cache_path).await {
                Ok(p) => p,
                Err(err) => {
                    let details = inspect_landing_protocols_at(&paths).await;
                    let summaries = summaries_from_details(&details);
                    return LandingActionResult {
                        ok: false,
                        exit_code: None,
                        message: err,
                        output: String::new(),
                        protocols: details,
                        summaries,
                    };
                }
            };
            let args = vec!["wg-del".to_string(), trimmed.clone()];
            let empty_env = HashMap::new();
            match run_ss_rust_script(client, &script_path, args, None, None, &empty_env).await {
                Ok((ok, code, output)) => {
                    let details = inspect_landing_protocols_at(&paths).await;
                    let summaries = summaries_from_details(&details);
                    let message = if ok {
                        format!("已删除 WireGuard Peer '{trimmed}'")
                    } else {
                        format!("删除 WireGuard Peer '{trimmed}' 失败")
                    };
                    LandingActionResult {
                        ok,
                        exit_code: code,
                        message,
                        output,
                        protocols: details,
                        summaries,
                    }
                }
                Err(err) => {
                    let details = inspect_landing_protocols_at(&paths).await;
                    let summaries = summaries_from_details(&details);
                    LandingActionResult {
                        ok: false,
                        exit_code: None,
                        message: err,
                        output: String::new(),
                        protocols: details,
                        summaries,
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_executable(path: &Path) {
        if let Some(p) = path.parent() {
            std::fs::create_dir_all(p).unwrap();
        }
        std::fs::write(path, b"#!/bin/sh\nexit 0\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
    }

    #[test]
    fn strip_ansi_removes_csi_sequences_and_truncates_utf8_safely() {
        let input = b"\x1b[32mOK\x1b[0m \r\n\x1b[1;33mWarn\x1b[0m \xe4\xb8\xad\xe6\x96\x87";
        assert_eq!(strip_ansi_and_truncate(input), "OK \nWarn 中文");

        let long = "中".repeat(20_000);
        let truncated = strip_ansi_and_truncate(long.as_bytes());
        assert!(truncated.starts_with("...[truncated]..."));
        assert!(truncated.len() <= MAX_OUTPUT_BYTES + 64);
    }

    #[tokio::test]
    async fn inspects_all_five_ss_rust_protocols_in_sandbox() {
        let root = std::env::temp_dir().join(format!("ss-rust-inspect-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let paths = SsRustPaths {
            cfg_dir: root.join("etc/ss-rust"),
            bin_dir: root.join("usr/local/bin"),
            unit_dir: root.join("etc/systemd/system"),
            wg_sysconf_dir: root.join("etc/wireguard"),
            skip_systemd: true,
        };
        std::fs::create_dir_all(paths.cfg_dir.join("wg/peers")).unwrap();
        std::fs::create_dir_all(paths.cfg_dir.join("wg/clients")).unwrap();
        std::fs::create_dir_all(&paths.unit_dir).unwrap();
        std::fs::create_dir_all(&paths.wg_sysconf_dir).unwrap();

        mk_executable(&paths.ss_bin_svc());
        mk_executable(&paths.ss_bin_server());
        mk_executable(&paths.ss_bin_local());
        mk_executable(&paths.snell_bin());
        mk_executable(&paths.anytls_bin());

        // SS
        std::fs::write(
            paths.ss_cfg(),
            r#"{"server":"0.0.0.0","server_port":2525,"password":"test-ss-pass","method":"2022-blake3-aes-256-gcm","fast_open":true}"#,
        )
        .unwrap();
        std::fs::write(
            paths.ss_unit(),
            "[Service]\nExecStart=/usr/local/bin/ssserver -c /etc/ss-rust/config.json\n",
        )
        .unwrap();

        // SOCKS5
        std::fs::write(
            paths.socks_cfg(),
            r#"{"locals":[{"protocol":"socks","local_address":"0.0.0.0","local_port":10808}]}"#,
        )
        .unwrap();
        std::fs::write(
            paths.socks_auth(),
            r#"{"password":{"users":[{"user_name":"alice","password":"secret123"}]}}"#,
        )
        .unwrap();

        // Snell
        std::fs::write(
            paths.snell_cfg(),
            "[snell-server]\nlisten = 0.0.0.0:6160,[::]:6160\npsk = supersecretpsk123\ndns-ip-preference = default\n",
        )
        .unwrap();
        std::fs::write(paths.snell_meta(), "SNELL_VERSION=6\nSNELL_FULL_VER=v6.0.0\n").unwrap();

        // AnyTLS
        std::fs::write(
            paths.anytls_cfg(),
            r#"{"inbounds":[{"type":"anytls","listen":"::","listen_port":8443,"users":[{"name":"default","password":"anytlspass"}],"tls":{"enabled":true,"server_name":"www.bing.com","certificate_path":"/tmp/nonexistent.crt","key_path":"/tmp/nonexistent.key"}}]}"#,
        )
        .unwrap();
        std::fs::write(paths.anytls_meta(), "CERT_MODE=self-signed\n").unwrap();

        // WireGuard (userspace)
        std::fs::write(
            paths.wg_server_meta(),
            "WG_BACKEND=userspace\nWG_PORT=51820\nWG_MTU=1280\nWG_SERVER_PUB=SERVERPUBKEY==\n",
        )
        .unwrap();
        std::fs::write(paths.wg_singbox_cfg(), "{}").unwrap();
        std::fs::write(
            paths.wg_peers_dir().join("peer1.meta"),
            "PEER_NAME=peer1\nPEER_ID=2\nPEER_IPV4=10.66.66.2\nPEER_IPV6=fd42:66:66::2\nPEER_PRIV=PRIV1\nPEER_PUB=PUB1\nPEER_PSK=PSK1\n",
        )
        .unwrap();
        std::fs::write(
            paths.wg_clients_dir().join("peer1.conf"),
            "[Interface]\nPrivateKey = PRIV1\n",
        )
        .unwrap();

        let summaries =
            collect_landing_protocol_summaries_at(&paths, &[2525, 8443], &[51820]);
        assert_eq!(summaries.len(), 5);
        assert!(summaries.iter().find(|s| s.protocol == LandingProtocolKind::Ss).unwrap().running);
        assert!(!summaries.iter().find(|s| s.protocol == LandingProtocolKind::Socks).unwrap().running);
        assert!(summaries.iter().find(|s| s.protocol == LandingProtocolKind::Wg).unwrap().running);

        let details = inspect_landing_protocols_at(&paths).await;
        assert_eq!(details.len(), 5);
        let ss = details.iter().find(|d| d.protocol == LandingProtocolKind::Ss).unwrap();
        assert_eq!(ss.port, 2525);
        assert_eq!(ss.ss_cipher.as_deref(), Some("2022-blake3-aes-256-gcm"));
        assert_eq!(ss.password.as_deref(), Some("test-ss-pass"));
        assert_eq!(ss.ss_tfo, Some(true));

        let socks = details.iter().find(|d| d.protocol == LandingProtocolKind::Socks).unwrap();
        assert_eq!(socks.port, 10808);
        assert_eq!(socks.username.as_deref(), Some("alice"));
        assert_eq!(socks.password.as_deref(), Some("secret123"));

        let snell = details.iter().find(|d| d.protocol == LandingProtocolKind::Snell).unwrap();
        assert_eq!(snell.port, 6160);
        assert_eq!(snell.snell_version, Some(6));
        assert_eq!(snell.psk.as_deref(), Some("supersecretpsk123"));

        let anytls = details.iter().find(|d| d.protocol == LandingProtocolKind::Anytls).unwrap();
        assert_eq!(anytls.port, 8443);
        assert_eq!(anytls.sni.as_deref(), Some("www.bing.com"));
        assert_eq!(anytls.password.as_deref(), Some("anytlspass"));

        let wg = details.iter().find(|d| d.protocol == LandingProtocolKind::Wg).unwrap();
        assert_eq!(wg.port, 51820);
        assert_eq!(wg.wg_mtu, Some(1280));
        assert_eq!(wg.wg_backend.as_deref(), Some("userspace"));
        assert_eq!(wg.wg_peers.len(), 1);
        assert_eq!(wg.wg_peers[0].name, "peer1");
        assert!(wg.wg_peers[0].client_conf.contains("PrivateKey = PRIV1"));

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn auto_clean_legacy_removes_only_matching_protocol_in_sandbox() {
        let root = std::env::temp_dir().join(format!(
            "cd-ssrust-autoclean-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        let fs_root = root.join("fs");
        let managed = root.join("managed");
        let cfg_dir = managed.join("etc/ss-rust");
        let bin_dir = managed.join("usr/local/bin");
        let unit_dir = managed.join("etc/systemd/system");
        let wg_dir = managed.join("etc/wireguard");
        std::fs::create_dir_all(&cfg_dir).unwrap();
        std::fs::create_dir_all(&bin_dir).unwrap();
        std::fs::create_dir_all(&unit_dir).unwrap();
        std::fs::create_dir_all(&wg_dir).unwrap();

        let legacy_snell_unit = fs_root.join("etc/systemd/system/snell-server.service");
        let legacy_snell_bin = fs_root.join("usr/local/bin/snell-server");
        let legacy_snell_dir = fs_root.join("etc/snell");
        let legacy_snell_cfg = legacy_snell_dir.join("config.conf");

        let legacy_ss_unit = fs_root.join("etc/systemd/system/shadowsocks-libev.service");
        let legacy_ss_cfg_dir = fs_root.join("etc/shadowsocks-libev");
        let legacy_ss_cfg = legacy_ss_cfg_dir.join("config.json");

        let legacy_xray_unit = fs_root.join("etc/systemd/system/xray.service");
        let legacy_xray_cfg_dir = fs_root.join("etc/xray");
        let legacy_xray_cfg = legacy_xray_cfg_dir.join("config.json");

        std::fs::create_dir_all(legacy_snell_unit.parent().unwrap()).unwrap();
        std::fs::create_dir_all(legacy_snell_bin.parent().unwrap()).unwrap();
        std::fs::create_dir_all(&legacy_snell_dir).unwrap();
        std::fs::create_dir_all(&legacy_ss_cfg_dir).unwrap();
        std::fs::create_dir_all(&legacy_xray_cfg_dir).unwrap();

        std::fs::write(
            &legacy_snell_unit,
            "[Service]\nExecStart=/usr/local/bin/snell-server -c /etc/snell/config.conf\n",
        )
        .unwrap();
        std::fs::write(&legacy_snell_bin, b"#!/bin/sh\necho snell\n").unwrap();
        std::fs::write(
            &legacy_snell_cfg,
            "[snell-server]\nlisten = 0.0.0.0:48888\npsk = testpsk\n",
        )
        .unwrap();

        std::fs::write(
            &legacy_ss_unit,
            "[Service]\nExecStart=/usr/local/bin/ss-server -c /etc/shadowsocks-libev/config.json\n",
        )
        .unwrap();
        std::fs::write(&legacy_ss_cfg, r#"{"server_port":8388}"#).unwrap();

        std::fs::write(
            &legacy_xray_unit,
            "[Service]\nExecStart=/usr/local/bin/xray run -config /etc/xray/config.json\n",
        )
        .unwrap();
        std::fs::write(&legacy_xray_cfg, "{}").unwrap();

        let script_path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../scripts/ss-rust.sh");
        let raw_script = std::fs::read_to_string(&script_path).expect("read scripts/ss-rust.sh");
        let marker = "\nif [[ $# -gt 0 ]]; then\n";
        let cut_idx = raw_script
            .find(marker)
            .expect("main dispatch guard in ss-rust.sh");
        let lib_script = format!(
            "{}\ncheck_legacy_conflict_for_proto snell 0 48888\n",
            &raw_script[..cut_idx]
        );
        let runner_path = root.join("run_legacy_check.sh");
        std::fs::write(&runner_path, lib_script).unwrap();

        // 1. Opt-out (SS_RUST_AUTO_CLEAN_LEGACY=0) warns only and leaves everything untouched.
        let out_disabled = std::process::Command::new("bash")
            .arg(&runner_path)
            .env("SS_RUST_LEGACY_ROOT", &fs_root)
            .env("SS_RUST_CFGDIR", &cfg_dir)
            .env("SS_RUST_BINDIR", &bin_dir)
            .env("SS_RUST_UNITDIR", &unit_dir)
            .env("SS_RUST_WG_SYSCONFDIR", &wg_dir)
            .env("SS_RUST_SKIP_SYSTEMD", "1")
            .env("SS_RUST_SKIP_FIREWALL", "1")
            .env("SS_RUST_AUTO_CLEAN_LEGACY", "0")
            .output()
            .expect("run ss-rust legacy check with auto clean disabled");
        assert!(
            out_disabled.status.success(),
            "disabled mode failed: stdout={} stderr={}",
            String::from_utf8_lossy(&out_disabled.stdout),
            String::from_utf8_lossy(&out_disabled.stderr)
        );
        let stdout_disabled = String::from_utf8_lossy(&out_disabled.stdout);
        assert!(stdout_disabled.contains("clean-legacy"), "{stdout_disabled}");
        assert!(legacy_snell_unit.exists());
        assert!(legacy_snell_bin.exists());
        assert!(legacy_snell_dir.exists());
        assert!(legacy_ss_unit.exists());
        assert!(legacy_xray_unit.exists());

        // 2. Default (unset -> SS_RUST_AUTO_CLEAN_LEGACY=1) auto-uninstalls snell-3p while keeping ss/xray untouched.
        let out_enabled = std::process::Command::new("bash")
            .arg(&runner_path)
            .env("SS_RUST_LEGACY_ROOT", &fs_root)
            .env("SS_RUST_CFGDIR", &cfg_dir)
            .env("SS_RUST_BINDIR", &bin_dir)
            .env("SS_RUST_UNITDIR", &unit_dir)
            .env("SS_RUST_WG_SYSCONFDIR", &wg_dir)
            .env("SS_RUST_SKIP_SYSTEMD", "1")
            .env("SS_RUST_SKIP_FIREWALL", "1")
            .env_remove("SS_RUST_AUTO_CLEAN_LEGACY")
            .output()
            .expect("run ss-rust legacy check with auto clean enabled");
        assert!(
            out_enabled.status.success(),
            "enabled mode failed: stdout={} stderr={}",
            String::from_utf8_lossy(&out_enabled.stdout),
            String::from_utf8_lossy(&out_enabled.stderr)
        );
        let stdout_enabled = String::from_utf8_lossy(&out_enabled.stdout);
        assert!(
            stdout_enabled.contains("正在自动卸载上述冲突的第三方/旧版 Snell 组件")
                && stdout_enabled.contains("snell-3p"),
            "{stdout_enabled}"
        );
        assert!(!legacy_snell_unit.exists());
        assert!(!legacy_snell_bin.exists());
        assert!(!legacy_snell_dir.exists());
        assert!(legacy_ss_unit.exists());
        assert!(legacy_ss_cfg.exists());
        assert!(legacy_xray_unit.exists());
        assert!(legacy_xray_cfg.exists());

        let _ = std::fs::remove_dir_all(&root);
    }
}
