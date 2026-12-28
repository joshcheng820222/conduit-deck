import Foundation

public enum ConduitFormatters {
    public static func formatBytes(_ bytes: Double) -> String {
        guard bytes.isFinite, bytes > 0 else { return "0 B" }
        let units = ["B", "KB", "MB", "GB", "TB", "PB"]
        var idx = 0
        var val = bytes
        while val >= 1024 && idx < units.count - 1 {
            val /= 1024
            idx += 1
        }
        let format = (val >= 100 || idx == 0) ? "%.0f %@" : "%.1f %@"
        return String(format: format, val, units[idx])
    }

    public static func formatBytes(_ bytes: Int64) -> String {
        formatBytes(Double(max(0, bytes)))
    }

    public static func formatBytes(_ bytes: UInt64) -> String {
        formatBytes(Double(bytes))
    }

    public static func formatRate(_ bytesPerSec: Double) -> String {
        "\(formatBytes(bytesPerSec))/s"
    }

    public static func formatMbps(_ bytesPerSec: UInt64) -> String {
        formatMbps(Double(bytesPerSec))
    }

    public static func formatMbps(_ bytesPerSec: Double) -> String {
        guard bytesPerSec.isFinite, bytesPerSec > 0 else { return "0.00 Mbps" }
        let mbps = (bytesPerSec * 8.0) / 1_000_000.0
        return mbps >= 100 ? String(format: "%.1f Mbps", mbps) : String(format: "%.2f Mbps", mbps)
    }

    public static func splitRate(_ bytesPerSec: UInt64) -> (value: String, unit: String) {
        let mbps = (Double(bytesPerSec) * 8.0) / 1_000_000.0
        if mbps >= 1000 {
            return (String(format: "%.2f", mbps / 1000.0), "Gbps")
        }
        if mbps >= 100 {
            return (String(format: "%.1f", mbps), "Mbps")
        }
        if mbps >= 1 || bytesPerSec == 0 {
            return (String(format: "%.2f", mbps), "Mbps")
        }
        let kbps = (Double(bytesPerSec) * 8.0) / 1000.0
        return (String(format: "%.0f", kbps), "Kbps")
    }

    public static func formatUptime(_ secs: Int64?) -> String {
        guard let secs, secs >= 0 else { return "—" }
        if secs < 60 { return "\(secs)s" }
        let m = secs / 60
        if m < 60 { return "\(m)m" }
        let h = m / 60
        if h < 48 { return "\(h)h \(m % 60)m" }
        let d = h / 24
        return "\(d)d \(h % 24)h"
    }

    public static func formatQuotaPct(_ pct: Double) -> String {
        guard pct.isFinite, pct > 0 else { return "0.0%" }
        return pct >= 100 ? String(format: "%.0f%%", pct) : String(format: "%.1f%%", pct)
    }

    public static func formatQuotaSchedule(_ usage: NodeTrafficQuotaUsage) -> String {
        switch usage.cycle {
        case .unlimited: return "不限额 · 持续累计"
        case .yearly: return "每年 \(usage.resetMonth)月\(usage.resetDay)日重置"
        case .monthly: return "每月 \(usage.resetDay)日重置"
        }
    }

    public static func formatTcpBufferBytes(_ bytes: UInt64?) -> String {
        guard let bytes, bytes > 0 else { return "—" }
        let mb = Double(bytes) / (1024.0 * 1024.0)
        if mb >= 1 {
            return mb.rounded() == mb ? String(format: "%.0fMB", mb) : String(format: "%.1fMB", mb)
        }
        return String(format: "%.0fKB", Double(bytes) / 1024.0)
    }

    public static func roleLabel(_ role: NodeRole) -> String {
        switch role {
        case .entry: return "前置入口"
        case .exit: return "IX 出口"
        case .relay: return "通用节点"
        case .egress: return "出口"
        case .landing: return "落地"
        case .overseasDirect: return "海外直连机"
        }
    }

    public static func protocolLabel(_ proto: ForwardProtocol) -> String {
        switch proto {
        case .tcp: return "TCP"
        case .udp: return "UDP"
        case .tcpUdp: return "TCP+UDP"
        }
    }

    public static func lbLabel(_ lb: LoadBalanceStrategy) -> String {
        switch lb {
        case .first: return "主目标"
        case .failover: return "故障转移"
        case .roundRobin: return "轮询"
        case .smart: return "智能选路"
        }
    }

    public static func ruleGroupLabel(_ group: RuleGroup) -> String {
        switch group {
        case .dedicatedOnly: return "仅专线"
        case .withLanding: return "套落地"
        case .dnsRelay: return "DNS 中转"
        case .telegramRelay: return "Telegram 转发"
        case .other: return "其他"
        }
    }

    public static func ruleGroupEmoji(_ group: RuleGroup) -> String {
        switch group {
        case .dedicatedOnly: return "⚡"
        case .withLanding: return "🌐"
        case .dnsRelay: return "🧭"
        case .telegramRelay: return "✈️"
        case .other: return "📦"
        }
    }

    public static func trafficCycleLabel(_ cycle: TrafficQuotaCycle) -> String {
        switch cycle {
        case .monthly: return "月度"
        case .yearly: return "年度"
        case .unlimited: return "无限"
        }
    }

    public static func trafficCountModeLabel(_ mode: TrafficCountMode) -> String {
        switch mode {
        case .outbound: return "单向 · 出站"
        case .inbound: return "单向 · 入站"
        case .bidirectional: return "双向 (出+入)"
        }
    }

    public static func blockedProtocolShortLabel(_ proto: BlockedProtocol) -> String {
        proto.rawValue.uppercased()
    }

    public static func countryFlagEmoji(_ rawCode: String) -> String {
        let code = rawCode.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        guard code.count == 2, code.utf8.allSatisfy({ (65...90).contains($0) }) else {
            return ""
        }
        let base: UInt32 = 0x1F1E6
        let scalars = code.unicodeScalars.compactMap { UnicodeScalar(base + $0.value - 65) }
        return String(String.UnicodeScalarView(scalars))
    }

    public static func worstHealthLevel(_ levels: HealthLevel?...) -> HealthLevel {
        var worst: HealthLevel = .ok
        for level in levels {
            if let level, level.rank > worst.rank {
                worst = level
            }
        }
        return worst
    }

    public static func isNewerVersion(current: String?, target: String?) -> Bool {
        guard let cur = parseSemver(current), let tgt = parseSemver(target) else { return false }
        if tgt.0 != cur.0 { return tgt.0 > cur.0 }
        if tgt.1 != cur.1 { return tgt.1 > cur.1 }
        return tgt.2 > cur.2
    }

    private static func parseSemver(_ raw: String?) -> (Int, Int, Int)? {
        guard var value = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !value.isEmpty else {
            return nil
        }
        if value.hasPrefix("v") || value.hasPrefix("V") {
            value.removeFirst()
        }
        let core = value.split(whereSeparator: { $0 == "-" || $0 == "+" }).first.map(String.init) ?? value
        let parts = core.split(separator: ".").compactMap { Int($0) }
        guard parts.count == 3 else { return nil }
        return (parts[0], parts[1], parts[2])
    }
}

public struct AcmeProviderFieldMeta: Sendable, Identifiable, Equatable {
    public var key: String
    public var label: String
    public var placeholder: String
    public var required: Bool
    public var secret: Bool

    public var id: String { key }
}

public struct AcmeProviderMeta: Sendable, Identifiable, Equatable {
    public var id: String
    public var label: String
    public var hint: String
    public var fields: [AcmeProviderFieldMeta]
}

public enum AcmeProvidersCatalog {
    public static let all: [AcmeProviderMeta] = [
        AcmeProviderMeta(
            id: "dns_cf",
            label: "Cloudflare",
            hint: "API Token 至少需要 Zone:DNS:Edit（建议含 Zone:Zone:Read；否则可填 Zone ID）。",
            fields: [
                .init(key: "CF_Token", label: "API Token", placeholder: "粘贴 Cloudflare API Token", required: true, secret: true),
                .init(key: "CF_Zone_ID", label: "Zone ID（可选）", placeholder: "32 位十六进制 Zone ID", required: false, secret: false),
                .init(key: "CF_Account_ID", label: "Account ID（可选）", placeholder: "Cloudflare Account ID", required: false, secret: false),
            ]
        ),
        AcmeProviderMeta(
            id: "dns_ali",
            label: "阿里云 DNS",
            hint: "使用 RAM 子账号 AccessKey（仅授予 AliyunDNSFullAccess 权限）。",
            fields: [
                .init(key: "Ali_Key", label: "AccessKey ID", placeholder: "LTAI...", required: true, secret: false),
                .init(key: "Ali_Secret", label: "AccessKey Secret", placeholder: "粘贴 AccessKey Secret", required: true, secret: true),
            ]
        ),
        AcmeProviderMeta(
            id: "dns_tencent",
            label: "腾讯云 DNS / DNSPod",
            hint: "使用腾讯云 CAM 子账号密钥（授予域名解析权限）。",
            fields: [
                .init(key: "Tencent_SecretId", label: "SecretId", placeholder: "AKID...", required: true, secret: false),
                .init(key: "Tencent_SecretKey", label: "SecretKey", placeholder: "粘贴 SecretKey", required: true, secret: true),
            ]
        ),
        AcmeProviderMeta(
            id: "dns_dp",
            label: "DNSPod（经典 Token）",
            hint: "DNSPod 控制台生成的传统 ID + Token。",
            fields: [
                .init(key: "DP_Id", label: "Token ID", placeholder: "123456", required: true, secret: false),
                .init(key: "DP_Key", label: "Token Key", placeholder: "粘贴 DNSPod Token Key", required: true, secret: true),
            ]
        ),
        AcmeProviderMeta(
            id: "dns_huaweicloud",
            label: "华为云 DNS",
            hint: "使用华为云 IAM 访问密钥 AK / SK。",
            fields: [
                .init(key: "HUAWEICLOUD_ACCESS_KEY", label: "Access Key", placeholder: "粘贴 AK", required: true, secret: false),
                .init(key: "HUAWEICLOUD_SECRET_KEY", label: "Secret Key", placeholder: "粘贴 SK", required: true, secret: true),
            ]
        ),
        AcmeProviderMeta(
            id: "dns_aws",
            label: "AWS Route 53",
            hint: "使用 IAM 最小权限密钥。",
            fields: [
                .init(key: "AWS_ACCESS_KEY_ID", label: "Access Key ID", placeholder: "AKIA...", required: true, secret: false),
                .init(key: "AWS_SECRET_ACCESS_KEY", label: "Secret Access Key", placeholder: "粘贴 Secret Key", required: true, secret: true),
            ]
        ),
        AcmeProviderMeta(
            id: "dns_porkbun",
            label: "Porkbun",
            hint: "开启 API Access 后填写 API Key 与 Secret API Key。",
            fields: [
                .init(key: "PORKBUN_API_KEY", label: "API Key", placeholder: "pk1_...", required: true, secret: false),
                .init(key: "PORKBUN_SECRET_API_KEY", label: "Secret API Key", placeholder: "sk1_...", required: true, secret: true),
            ]
        ),
        AcmeProviderMeta(
            id: "dns_gd",
            label: "GoDaddy",
            hint: "填写 GoDaddy Production API Key 与 Secret。",
            fields: [
                .init(key: "GD_Key", label: "API Key", placeholder: "粘贴 Key", required: true, secret: false),
                .init(key: "GD_Secret", label: "API Secret", placeholder: "粘贴 Secret", required: true, secret: true),
            ]
        ),
        AcmeProviderMeta(
            id: "dns_dgon",
            label: "DigitalOcean DNS",
            hint: "填写具备 DNS 读写权限的 Personal Access Token。",
            fields: [
                .init(key: "DO_API_KEY", label: "API Token", placeholder: "dop_v1_...", required: true, secret: true),
            ]
        ),
        AcmeProviderMeta(
            id: "dns_namesilo",
            label: "NameSilo",
            hint: "在 NameSilo API Manager 生成的 API Key。",
            fields: [
                .init(key: "Namesilo_Key", label: "API Key", placeholder: "粘贴 API Key", required: true, secret: true),
            ]
        ),
        AcmeProviderMeta(
            id: "dns_hetzner",
            label: "Hetzner DNS",
            hint: "在 Hetzner DNS Console 创建的 API Token。",
            fields: [
                .init(key: "HETZNER_Token", label: "API Token", placeholder: "粘贴 Token", required: true, secret: true),
            ]
        ),
        AcmeProviderMeta(
            id: "dns_vultr",
            label: "Vultr DNS",
            hint: "填写 Vultr API Key。",
            fields: [
                .init(key: "VULTR_API_KEY", label: "API Key", placeholder: "粘贴 API Key", required: true, secret: true),
            ]
        ),
    ]

    public static func meta(for id: String) -> AcmeProviderMeta {
        all.first(where: { $0.id == id }) ?? all[0]
    }
}
