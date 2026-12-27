mod api;
mod auth;
mod compiler;
mod config;
mod db;
mod edge_acme;
mod edge_dns;
mod egress_atlas;
mod hub;
mod mcp;
mod notifier;
mod quota;
mod telemetry;

use std::sync::atomic::AtomicU64;
use std::sync::Arc;

use tokio::sync::{Mutex, RwLock};
use tracing_subscriber::EnvFilter;

use crate::api::{build_router, AppState, LoginThrottle};
use crate::config::PanelConfig;
use crate::db::Db;
use crate::hub::WsHub;
use crate::notifier::TelegramNotifier;
use crate::telemetry::TrafficTelemetry;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .init();

    let cfg = PanelConfig::load();
    crate::api::init_upstream_agent_version(&cfg.downloads_dir);
    let db = Db::connect(&cfg.db_path).await?;
    let jwt_secret =
        auth::ensure_admin_initialized(&db, cfg.admin_password.as_deref()).await?;

    let notifier = TelegramNotifier::new(db.clone());
    notifier.clone().spawn_background_loop();

    let state = AppState {
        db,
        hub: WsHub::new(),
        jwt_secret,
        revision: Arc::new(AtomicU64::new(1)),
        login_throttle: LoginThrottle::default(),
        install_script_path: cfg.install_script_path.clone(),
        ss_rust_script_path: cfg.ss_rust_script_path.clone(),
        telemetry: TrafficTelemetry::new(),
        notifier,
        landing_jobs: Arc::new(RwLock::new(std::collections::HashMap::new())),
        landing_auto_deploying: Arc::new(Mutex::new(std::collections::HashSet::new())),
    };

    edge_acme::spawn_edge_cert_renew_loop(state.clone());
    edge_dns::spawn_edge_dns_reconcile_loop(state.clone());

    let app = build_router(
        state,
        &cfg.static_dir,
        &cfg.downloads_dir,
        cfg.cors_allow_origin.as_deref(),
    );
    let listener = tokio::net::TcpListener::bind(&cfg.listen_addr).await?;
    tracing::info!(
        "conduit-deck-panel listening on {} (db={}, static={}, downloads={})",
        cfg.listen_addr,
        cfg.db_path,
        cfg.static_dir.display(),
        cfg.downloads_dir.display()
    );

    axum::serve(listener, app).await?;
    Ok(())
}
