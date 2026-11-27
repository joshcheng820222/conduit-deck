use std::net::{IpAddr, Ipv4Addr};
use std::path::PathBuf;

use crate::proxy::{parse_proxy_url, ProxyConfig};

#[derive(Debug, Clone)]
pub struct NodeConfig {
    pub panel_url: String,
    pub token: String,
    pub poll_interval: u64,
    pub listen_ipv4: String,
    pub listen_ipv6: String,
    pub default_outbound_ipv4: Option<Ipv4Addr>,
    pub control_proxy: Option<ProxyConfig>,
    pub disable_terminal: bool,
    pub cache_path: PathBuf,
}

fn parse_bool_flag(raw: &str, name: &str) -> Result<bool, String> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "" | "0" | "false" | "no" | "off" => Ok(false),
        "1" | "true" | "yes" | "on" => Ok(true),
        other => Err(format!("invalid boolean value '{other}' in {name}")),
    }
}

impl NodeConfig {
    /// Validate optional host/network environment variables during `--self-check`
    /// without binding sockets or requiring runtime panel credentials.
    pub fn validate_preflight_env() -> Result<(), String> {
        if let Ok(v4) = std::env::var("LISTEN_IPV4") {
            let trimmed = v4.trim();
            if !trimmed.is_empty() {
                let ip = trimmed
                    .parse::<IpAddr>()
                    .map_err(|e| format!("invalid LISTEN_IPV4 '{trimmed}': {e}"))?;
                if !ip.is_ipv4() {
                    return Err(format!("LISTEN_IPV4 '{trimmed}' must be an IPv4 address"));
                }
            }
        }

        if let Ok(v6) = std::env::var("LISTEN_IPV6") {
            let trimmed = v6.trim();
            if !trimmed.is_empty() {
                let ip = trimmed
                    .parse::<IpAddr>()
                    .map_err(|e| format!("invalid LISTEN_IPV6 '{trimmed}': {e}"))?;
                if !ip.is_ipv6() {
                    return Err(format!("LISTEN_IPV6 '{trimmed}' must be an IPv6 address"));
                }
            }
        }

        if let Ok(out_v4) = std::env::var("OUTBOUND_BIND_IPV4") {
            let trimmed = out_v4.trim();
            if !trimmed.is_empty() {
                trimmed
                    .parse::<Ipv4Addr>()
                    .map_err(|e| format!("invalid OUTBOUND_BIND_IPV4 '{trimmed}': {e}"))?;
            }
        }

        for key in ["DISABLE_TERMINAL", "DISABLE_EXECUTE"] {
            if let Ok(val) = std::env::var(key) {
                parse_bool_flag(&val, key)?;
            }
        }

        for key in ["CONTROL_PROXY", "ALL_PROXY", "HTTPS_PROXY", "HTTP_PROXY"] {
            if let Ok(raw) = std::env::var(key) {
                let trimmed = raw.trim();
                if !trimmed.is_empty() {
                    parse_proxy_url(trimmed)
                        .map_err(|e| format!("invalid proxy URL in {key}: {e}"))?;
                    break;
                }
            }
        }

        Ok(())
    }

    pub fn load() -> Self {
        let panel_url = std::env::var("PANEL_URL")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "http://127.0.0.1:18900".to_string())
            .trim_end_matches('/')
            .to_string();

        let token = std::env::var("NODE_TOKEN").unwrap_or_default().trim().to_string();
        if token.is_empty() {
            eprintln!("FATAL: NODE_TOKEN environment variable must be set");
            std::process::exit(1);
        }

        let poll_interval = std::env::var("POLL_INTERVAL")
            .ok()
            .and_then(|s| s.trim().parse::<u64>().ok())
            .filter(|&v| v >= 1)
            .unwrap_or(5);

        let listen_ipv4 = match std::env::var("LISTEN_IPV4") {
            Ok(v) => v.trim().to_string(),
            Err(_) => "0.0.0.0".to_string(),
        };

        let listen_ipv6 = match std::env::var("LISTEN_IPV6") {
            Ok(v) => v.trim().to_string(),
            Err(_) => "::".to_string(),
        };

        let default_outbound_ipv4 = std::env::var("OUTBOUND_BIND_IPV4")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .map(|s| {
                s.parse::<Ipv4Addr>().unwrap_or_else(|_| {
                    eprintln!("FATAL: invalid OUTBOUND_BIND_IPV4: {s}");
                    std::process::exit(1);
                })
            });

        let cache_path = std::env::var("CONFIG_CACHE_PATH")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("./config-cache.json"));

        let control_proxy = ["CONTROL_PROXY", "ALL_PROXY", "HTTPS_PROXY", "HTTP_PROXY"]
            .into_iter()
            .find_map(|key| {
                std::env::var(key)
                    .ok()
                    .map(|v| v.trim().to_string())
                    .filter(|v| !v.is_empty())
                    .map(|val| (key, val))
            })
            .map(|(key, val)| {
                parse_proxy_url(&val).unwrap_or_else(|e| {
                    eprintln!("FATAL: invalid proxy URL in {key}: {e}");
                    std::process::exit(1);
                })
            });

        let cli_disable_term = std::env::args()
            .skip(1)
            .any(|arg| arg == "--disable-terminal");
        let env_disable_term = ["DISABLE_TERMINAL", "DISABLE_EXECUTE"]
            .into_iter()
            .find_map(|key| {
                std::env::var(key)
                    .ok()
                    .map(|v| (key, v))
                    .filter(|(_, v)| !v.trim().is_empty())
            })
            .map(|(key, val)| {
                parse_bool_flag(&val, key).unwrap_or_else(|e| {
                    eprintln!("FATAL: {e}");
                    std::process::exit(1);
                })
            })
            .unwrap_or(false);
        let disable_terminal = cli_disable_term || env_disable_term;

        Self {
            panel_url,
            token,
            poll_interval,
            listen_ipv4,
            listen_ipv6,
            default_outbound_ipv4,
            control_proxy,
            disable_terminal,
            cache_path,
        }
    }
}
