mod client;
mod config;
mod forwarder;
mod metrics;
mod probe;
mod proxy;
mod security;
mod terminal;

use std::sync::Arc;

use tokio::sync::Mutex;
use tracing_subscriber::EnvFilter;

use crate::client::{
    load_cached_config, run_poll_and_report_loop, run_ws_loop, ControlClient,
};
use crate::config::NodeConfig;
use crate::forwarder::manager::ForwarderManager;
use crate::metrics::{ConnectionTracker, TrafficCounter};
use crate::probe::{run_probe_loop, LatencyProber};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let _ = rustls::crypto::ring::default_provider().install_default();

    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .init();

    let cfg = NodeConfig::load();
    let redacted_proxy = cfg
        .control_proxy
        .as_ref()
        .map(|p| p.redacted_display());
    tracing::info!(
        "conduit-deck-node {} starting, panel={}, listen_v4={}, listen_v6={}, default_outbound_v4={:?}, control_proxy={:?}",
        env!("CARGO_PKG_VERSION"),
        cfg.panel_url,
        cfg.listen_ipv4,
        cfg.listen_ipv6,
        cfg.default_outbound_ipv4,
        redacted_proxy
    );

    let counter = Arc::new(TrafficCounter::new());
    let connections = Arc::new(ConnectionTracker::new());
    let manager = Arc::new(Mutex::new(ForwarderManager::new(
        Arc::clone(&counter),
        Arc::clone(&connections),
        &cfg,
    )));

    if let Some(cached) = load_cached_config(&cfg.cache_path) {
        tracing::info!(
            "loaded {} listener(s) from {}",
            cached.listeners.len(),
            cfg.cache_path.display()
        );
        manager.lock().await.apply_config(&cached).await;
    }

    let client = Arc::new(ControlClient::new(cfg.clone()));
    let prober = Arc::new(LatencyProber::new());

    let ws_task = tokio::spawn(run_ws_loop(
        Arc::clone(&client),
        Arc::clone(&manager),
        cfg.cache_path.clone(),
    ));
    let probe_task = tokio::spawn(run_probe_loop(Arc::clone(&manager), Arc::clone(&prober)));
    let poll_task = tokio::spawn(run_poll_and_report_loop(
        Arc::clone(&client),
        Arc::clone(&manager),
        Arc::clone(&counter),
        Arc::clone(&connections),
        Arc::clone(&prober),
        cfg.cache_path.clone(),
        cfg.poll_interval,
    ));

    wait_shutdown().await;
    tracing::info!("shutting down conduit-deck-node");
    ws_task.abort();
    probe_task.abort();
    poll_task.abort();
    manager.lock().await.shutdown().await;
    Ok(())
}

async fn wait_shutdown() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        let mut sigterm = signal(SignalKind::terminate()).expect("SIGTERM handler");
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = sigterm.recv() => {}
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}
