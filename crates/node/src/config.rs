use std::net::Ipv4Addr;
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
    pub cache_path: PathBuf,
}

impl NodeConfig {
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

        Self {
            panel_url,
            token,
            poll_interval,
            listen_ipv4,
            listen_ipv6,
            default_outbound_ipv4,
            control_proxy,
            cache_path,
        }
    }
}
