use std::collections::HashSet;
use std::path::Path;
use std::process::Command;

use conduit_deck_shared::models::{
    validate_tcp_tuning, NodeTcpState, TcpTuningConfig, TcpTuningResult,
};

pub const SYSCTL_CONF_PATH: &str = "/etc/sysctl.d/99-conduit-deck-tcp.conf";

fn read_proc_trimmed(path: &str) -> String {
    std::fs::read_to_string(path)
        .map(|s| s.trim().to_string())
        .unwrap_or_default()
}

fn read_proc_u64(path: &str) -> Option<u64> {
    read_proc_trimmed(path).parse::<u64>().ok()
}

fn detect_bbr_v3(kernel_version: &str, available_cc: &[String]) -> bool {
    if available_cc
        .iter()
        .any(|c| c.eq_ignore_ascii_case("bbr3") || c.eq_ignore_ascii_case("bbr_v3"))
    {
        return true;
    }
    let mod_ver = read_proc_trimmed("/sys/module/tcp_bbr/version");
    if mod_ver.starts_with("3.") || mod_ver.to_ascii_lowercase().contains("v3") {
        return true;
    }
    let lower_k = kernel_version.to_ascii_lowercase();
    (lower_k.contains("xanmod") || lower_k.contains("bbrv3") || lower_k.contains("bbr3"))
        && available_cc.iter().any(|c| c == "bbr")
}

/// Inspect live kernel TCP congestion control, qdisc, and socket buffer parameters.
pub fn inspect_tcp_state() -> NodeTcpState {
    let qdisc = read_proc_trimmed("/proc/sys/net/core/default_qdisc");
    let congestion_control = read_proc_trimmed("/proc/sys/net/ipv4/tcp_congestion_control");
    let available_cc: Vec<String> =
        read_proc_trimmed("/proc/sys/net/ipv4/tcp_available_congestion_control")
            .split_whitespace()
            .map(str::to_string)
            .collect();
    let kernel_version = read_proc_trimmed("/proc/sys/kernel/osrelease");
    let rmem_max = read_proc_u64("/proc/sys/net/core/rmem_max");
    let wmem_max = read_proc_u64("/proc/sys/net/core/wmem_max");
    let bbr_v3 = detect_bbr_v3(&kernel_version, &available_cc);

    NodeTcpState {
        qdisc,
        congestion_control,
        available_cc,
        kernel_version,
        rmem_max,
        wmem_max,
        bbr_v3,
    }
}

pub fn sysctl_entries_for_config(cfg: &TcpTuningConfig) -> Vec<(&'static str, String)> {
    let n = cfg.normalized();
    let mut entries: Vec<(&'static str, String)> = Vec::new();
    if n.qdisc != "keep" {
        entries.push(("net.core.default_qdisc", n.qdisc.clone()));
    }
    if n.congestion_control != "keep" {
        entries.push(("net.ipv4.tcp_congestion_control", n.congestion_control.clone()));
    }
    match n.buffer_profile.as_str() {
        "balanced" => {
            entries.push(("net.core.rmem_max", "16777216".to_string()));
            entries.push(("net.core.wmem_max", "16777216".to_string()));
            entries.push(("net.ipv4.tcp_rmem", "4096 131072 16777216".to_string()));
            entries.push(("net.ipv4.tcp_wmem", "4096 65536 16777216".to_string()));
            entries.push(("net.ipv4.tcp_mtu_probing", "1".to_string()));
        }
        "high_bdp" => {
            entries.push(("net.core.rmem_max", "33554432".to_string()));
            entries.push(("net.core.wmem_max", "33554432".to_string()));
            entries.push(("net.ipv4.tcp_rmem", "4096 262144 33554432".to_string()));
            entries.push(("net.ipv4.tcp_wmem", "4096 131072 33554432".to_string()));
            entries.push(("net.ipv4.tcp_mtu_probing", "1".to_string()));
        }
        "ultra" => {
            entries.push(("net.core.rmem_max", "67108864".to_string()));
            entries.push(("net.core.wmem_max", "67108864".to_string()));
            entries.push(("net.ipv4.tcp_rmem", "4096 262144 67108864".to_string()));
            entries.push(("net.ipv4.tcp_wmem", "4096 262144 67108864".to_string()));
            entries.push(("net.ipv4.tcp_mtu_probing", "1".to_string()));
        }
        _ => {}
    }
    entries
}

pub fn render_sysctl_conf(cfg: &TcpTuningConfig) -> String {
    let entries = sysctl_entries_for_config(cfg);
    let mut out = String::from("# Managed by ConduitDeck — TCP congestion control & buffer tuning\n");
    for (k, v) in entries {
        out.push_str(&format!("{k} = {v}\n"));
    }
    out
}

fn sysctl_key_to_proc_path(key: &str) -> String {
    format!("/proc/sys/{}", key.replace('.', "/"))
}

fn write_sysctl_value(key: &str, value: &str) -> Result<(), String> {
    let path = sysctl_key_to_proc_path(key);
    std::fs::write(&path, format!("{value}\n"))
        .map_err(|e| format!("写入 {key} = {value} 失败 ({path}): {e}"))
}

fn best_effort_modprobe(module: &str) {
    let _ = Command::new("modprobe").arg(module).output();
}

fn best_effort_apply_tc_qdisc(qdisc: &str) -> usize {
    if qdisc == "keep" || qdisc == "pfifo_fast" {
        return 0;
    }
    let ifaces: HashSet<String> = crate::metrics::collect_interfaces()
        .into_iter()
        .map(|i| i.name)
        .filter(|n| !n.is_empty())
        .collect();
    let mut applied = 0usize;
    for iface in ifaces {
        if let Ok(output) = Command::new("tc")
            .args(["qdisc", "replace", "dev", &iface, "root", qdisc])
            .output()
        {
            if output.status.success() {
                applied += 1;
            }
        }
    }
    applied
}

fn buffer_profile_label(profile: &str) -> &'static str {
    match profile {
        "balanced" => "16MB (balanced)",
        "high_bdp" => "32MB (high_bdp)",
        "ultra" => "64MB (ultra)",
        _ => "保持现状",
    }
}

/// Apply TCP congestion control, qdisc, and buffer tuning safely on the local host.
pub fn apply_tcp_tuning(tuning: &TcpTuningConfig, disable_terminal: bool) -> TcpTuningResult {
    if disable_terminal {
        return TcpTuningResult {
            ok: false,
            message: "该节点已启用 DISABLE_TERMINAL 安全隔离，禁止远程修改内核网络参数"
                .to_string(),
            tcp_state: Some(inspect_tcp_state()),
        };
    }

    let cfg = match validate_tcp_tuning(tuning) {
        Ok(c) => c,
        Err(err) => {
            return TcpTuningResult {
                ok: false,
                message: err,
                tcp_state: Some(inspect_tcp_state()),
            };
        }
    };

    if cfg.is_keep() {
        if Path::new(SYSCTL_CONF_PATH).exists() {
            if let Err(e) = std::fs::remove_file(SYSCTL_CONF_PATH) {
                return TcpTuningResult {
                    ok: false,
                    message: format!("清理 {SYSCTL_CONF_PATH} 失败: {e}"),
                    tcp_state: Some(inspect_tcp_state()),
                };
            }
        }
        return TcpTuningResult {
            ok: true,
            message: "已设为「保持系统现状」（已移除面板托管的 TCP 调优配置）".to_string(),
            tcp_state: Some(inspect_tcp_state()),
        };
    }

    let prev = inspect_tcp_state();

    if cfg.qdisc != "keep" && cfg.qdisc != "pfifo_fast" {
        best_effort_modprobe(&format!("sch_{}", cfg.qdisc));
    }
    if cfg.congestion_control != "keep" {
        best_effort_modprobe(&format!("tcp_{}", cfg.congestion_control));
    }

    let entries = sysctl_entries_for_config(&cfg);
    for (key, value) in &entries {
        if let Err(err) = write_sysctl_value(key, value) {
            // Rollback qdisc & congestion control if partially applied
            if !prev.qdisc.is_empty() {
                let _ = write_sysctl_value("net.core.default_qdisc", &prev.qdisc);
            }
            if !prev.congestion_control.is_empty() {
                let _ =
                    write_sysctl_value("net.ipv4.tcp_congestion_control", &prev.congestion_control);
            }
            let live = inspect_tcp_state();
            let avail_hint = if live.available_cc.is_empty() {
                String::new()
            } else {
                format!("；当前内核可用算法: {}", live.available_cc.join(", "))
            };
            return TcpTuningResult {
                ok: false,
                message: format!("{err}{avail_hint}（已回滚到原配置）"),
                tcp_state: Some(live),
            };
        }
    }

    if let Some(parent) = Path::new(SYSCTL_CONF_PATH).parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let conf_text = render_sysctl_conf(&cfg);
    if let Err(e) = std::fs::write(SYSCTL_CONF_PATH, conf_text) {
        return TcpTuningResult {
            ok: false,
            message: format!("运行时已生效，但持久化写入 {SYSCTL_CONF_PATH} 失败: {e}"),
            tcp_state: Some(inspect_tcp_state()),
        };
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(SYSCTL_CONF_PATH, std::fs::Permissions::from_mode(0o644));
    }

    let tc_applied = best_effort_apply_tc_qdisc(&cfg.qdisc);
    let after = inspect_tcp_state();

    let mut summary_parts = Vec::new();
    let qdisc_display = if after.qdisc.is_empty() {
        cfg.qdisc.as_str()
    } else {
        after.qdisc.as_str()
    };
    let cc_display = if after.congestion_control.is_empty() {
        cfg.congestion_control.as_str()
    } else {
        after.congestion_control.as_str()
    };
    summary_parts.push(format!("{qdisc_display} + {cc_display}"));
    if cfg.buffer_profile != "keep" {
        summary_parts.push(format!("缓冲 {}", buffer_profile_label(&cfg.buffer_profile)));
    }
    if tc_applied > 0 {
        summary_parts.push(format!("已即时切换 {tc_applied} 张网卡队列"));
    }

    TcpTuningResult {
        ok: true,
        message: format!("已生效并持久化：{}", summary_parts.join(" · ")),
        tcp_state: Some(after),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use conduit_deck_shared::models::NodeRole;

    #[test]
    fn render_sysctl_conf_covers_all_profiles() {
        let balanced = TcpTuningConfig::default_for_role(NodeRole::Entry);
        assert_eq!(balanced.qdisc, "fq");
        assert_eq!(balanced.congestion_control, "bbr");
        assert_eq!(balanced.buffer_profile, "balanced");
        let text = render_sysctl_conf(&balanced);
        assert!(text.contains("net.core.default_qdisc = fq\n"));
        assert!(text.contains("net.ipv4.tcp_congestion_control = bbr\n"));
        assert!(text.contains("net.core.rmem_max = 16777216\n"));
        assert!(text.contains("net.ipv4.tcp_mtu_probing = 1\n"));

        let high = TcpTuningConfig::default_for_role(NodeRole::Landing);
        assert_eq!(high.buffer_profile, "high_bdp");
        let high_text = render_sysctl_conf(&high);
        assert!(high_text.contains("net.core.rmem_max = 33554432\n"));
        assert!(high_text.contains("net.ipv4.tcp_rmem = 4096 262144 33554432\n"));

        let ultra = TcpTuningConfig {
            qdisc: "fq_codel".into(),
            congestion_control: "bbr".into(),
            buffer_profile: "ultra".into(),
        };
        let ultra_text = render_sysctl_conf(&ultra);
        assert!(ultra_text.contains("net.core.default_qdisc = fq_codel\n"));
        assert!(ultra_text.contains("net.core.rmem_max = 67108864\n"));
    }

    #[test]
    fn apply_tcp_tuning_respects_disable_terminal_and_validation() {
        let cfg = TcpTuningConfig::default_for_role(NodeRole::Entry);
        let denied = apply_tcp_tuning(&cfg, true);
        assert!(!denied.ok);
        assert!(denied.message.contains("DISABLE_TERMINAL"));

        let bad = TcpTuningConfig {
            qdisc: "invalid_qdisc".into(),
            congestion_control: "bbr".into(),
            buffer_profile: "balanced".into(),
        };
        let invalid = apply_tcp_tuning(&bad, false);
        assert!(!invalid.ok);
        assert!(invalid.message.contains("qdisc"));
    }

    #[test]
    fn sysctl_key_maps_to_proc_path() {
        assert_eq!(
            sysctl_key_to_proc_path("net.ipv4.tcp_congestion_control"),
            "/proc/sys/net/ipv4/tcp_congestion_control"
        );
    }
}
