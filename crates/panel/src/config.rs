use std::path::PathBuf;

#[derive(Debug, Clone)]
pub struct PanelConfig {
    pub listen_addr: String,
    pub db_path: String,
    pub admin_password: Option<String>,
    pub static_dir: PathBuf,
    pub downloads_dir: PathBuf,
    pub install_script_path: PathBuf,
    pub ss_rust_script_path: PathBuf,
    pub cors_allow_origin: Option<String>,
}

impl PanelConfig {
    pub fn load() -> Self {
        let listen_addr = std::env::var("LISTEN_ADDR")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "0.0.0.0:18900".to_string());
        let db_path = std::env::var("DB_PATH")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "./data/conduit-deck.db".to_string());
        let admin_password = std::env::var("ADMIN_PASSWORD")
            .ok()
            .filter(|s| !s.trim().is_empty());
        let static_dir = std::env::var("STATIC_DIR")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("./frontend/dist"));
        let downloads_dir = std::env::var("DOWNLOADS_DIR")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("./downloads"));
        let install_script_path = std::env::var("INSTALL_SCRIPT_PATH")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("./scripts/install-node.sh"));
        let ss_rust_script_path = std::env::var("SS_RUST_SCRIPT_PATH")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("./scripts/ss-rust.sh"));
        let cors_allow_origin = std::env::var("CORS_ALLOW_ORIGIN")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        Self {
            listen_addr,
            db_path,
            admin_password,
            static_dir,
            downloads_dir,
            install_script_path,
            ss_rust_script_path,
            cors_allow_origin,
        }
    }
}
