mod client;
mod config;
mod edge;
mod edge_waf;
mod forwarder;
mod landing;
mod metrics;
mod net_flow;
mod probe;
mod proxy;
mod security;
mod systemd;
mod tcp_tuning;
mod terminal;

use std::sync::Arc;
use std::time::Duration;

use tokio::sync::Mutex;
use tracing_subscriber::EnvFilter;

use crate::client::{
    load_cached_config, run_poll_and_report_loop, run_ws_loop, ControlClient,
};
use crate::config::NodeConfig;
use crate::edge::EdgeManager;
use crate::forwarder::manager::ForwarderManager;
use crate::metrics::{ConnectionTracker, TrafficCounter};
use crate::probe::{run_probe_loop, LatencyProber};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let _ = rustls::crypto::ring::default_provider().install_default();

    for arg in std::env::args().skip(1) {
        match arg.as_str() {
            "--version" | "-V" => {
                println!("conduit-deck-node {}", env!("CARGO_PKG_VERSION"));
                return Ok(());
            }
            "--self-check" => {
                if let Err(err) = NodeConfig::validate_preflight_env() {
                    eprintln!("conduit-deck-node self-check failed: {err}");
                    std::process::exit(1);
                }
                println!(
                    "conduit-deck-node {} self-check ok",
                    env!("CARGO_PKG_VERSION")
                );
                return Ok(());
            }
            _ => {}
        }
    }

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
        "conduit-deck-node {} starting, panel={}, listen_v4={}, listen_v6={}, default_outbound_v4={:?}, control_proxy={:?}, disable_terminal={}",
        env!("CARGO_PKG_VERSION"),
        cfg.panel_url,
        cfg.listen_ipv4,
        cfg.listen_ipv6,
        cfg.default_outbound_ipv4,
        redacted_proxy,
        cfg.disable_terminal
    );

    let counter = Arc::new(TrafficCounter::new());
    let connections = Arc::new(ConnectionTracker::new());
    let manager = Arc::new(Mutex::new(ForwarderManager::new(
        Arc::clone(&counter),
        Arc::clone(&connections),
        &cfg,
    )));
    let edge_manager = Arc::new(Mutex::new(EdgeManager::new(&cfg)));

    if let Some(cached) = load_cached_config(&cfg.cache_path) {
        tracing::info!(
            "loaded {} listener(s) from {}",
            cached.listeners.len(),
            cfg.cache_path.display()
        );
        manager.lock().await.apply_config(&cached).await;
        edge_manager.lock().await.apply_config(cached.edge.as_ref()).await;
    }

    let client = Arc::new(ControlClient::new(cfg.clone()));
    let prober = Arc::new(LatencyProber::new());
    let smart_notify = manager.lock().await.smart_probe_notify();

    let ws_task = tokio::spawn(run_ws_loop(
        Arc::clone(&client),
        Arc::clone(&manager),
        Arc::clone(&edge_manager),
        cfg.cache_path.clone(),
    ));
    let probe_task = tokio::spawn(run_probe_loop(
        Arc::clone(&manager),
        Arc::clone(&prober),
        smart_notify,
    ));
    let poll_task = tokio::spawn(run_poll_and_report_loop(
        Arc::clone(&client),
        Arc::clone(&manager),
        Arc::clone(&edge_manager),
        Arc::clone(&counter),
        Arc::clone(&connections),
        Arc::clone(&prober),
        cfg.cache_path.clone(),
        cfg.poll_interval,
    ));

    if let Err(e) = systemd::notify_ready(&format!(
        "Forwarding active (v{})",
        env!("CARGO_PKG_VERSION")
    )) {
        tracing::warn!("systemd READY notification failed: {}", e);
    }

    let watchdog_task = systemd::watchdog_ping_interval().map(|interval| {
        let manager_ref = Arc::clone(&manager);
        let conns_ref = Arc::clone(&connections);
        let ws_abort = ws_task.abort_handle();
        let probe_abort = probe_task.abort_handle();
        let poll_abort = poll_task.abort_handle();
        tokio::spawn(async move {
            let mut ticker = tokio::time::interval(interval);
            loop {
                ticker.tick().await;
                if ws_abort.is_finished() || probe_abort.is_finished() || poll_abort.is_finished() {
                    tracing::error!(
                        "core loop terminated unexpectedly; withholding systemd watchdog heartbeat"
                    );
                    break;
                }
                match tokio::time::timeout(Duration::from_secs(5), manager_ref.lock()).await {
                    Ok(_guard) => {
                        let status = format!(
                            "Forwarding active (v{}, conns={})",
                            env!("CARGO_PKG_VERSION"),
                            conns_ref.count()
                        );
                        if let Err(e) = systemd::notify_watchdog(&status) {
                            tracing::warn!("systemd WATCHDOG ping failed: {}", e);
                        }
                    }
                    Err(_) => {
                        tracing::error!(
                            "ForwarderManager mutex wedged >5s; withholding systemd watchdog heartbeat"
                        );
                        break;
                    }
                }
            }
        })
    });

    wait_shutdown().await;
    let _ = systemd::notify_stopping();
    tracing::info!("shutting down conduit-deck-node");
    if let Some(wd) = watchdog_task {
        wd.abort();
    }
    ws_task.abort();
    probe_task.abort();
    poll_task.abort();
    edge_manager.lock().await.shutdown().await;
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
