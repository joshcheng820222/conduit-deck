import SwiftUI
import ConduitDeckKit

struct NodeDetailView: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss

    let nodeId: Int64

    @State private var showEdit = false
    @State private var showTcpTuning = false
    @State private var showLanding = false
    @State private var showDeleteConfirm = false
    @State private var showRotateConfirm = false

    private var node: NodeView? {
        store.node(for: nodeId)
    }

    var body: some View {
        Group {
            if let node {
                ScrollView {
                    VStack(spacing: 14) {
                        headerCard(node)
                        telemetryCard(node)
                        if node.trafficQuota.cycle != .unlimited {
                            quotaCard(node)
                        }
                        if !node.listenerErrors.isEmpty {
                            listenerErrorsCard(node)
                        }
                        if let health = node.securityHealth {
                            securityHealthCard(health)
                        }
                        if !node.interfaces.isEmpty {
                            interfacesCard(node)
                        }
                        deploymentCard(node)
                        actionsCard(node)
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 12)
                }
                .background(RackColors.canvas)
                .navigationTitle(node.name)
                .inlineNavTitle()
                .toolbar {
                    ToolbarItem(placement: .trailingPlatform) {
                        Button("编辑") { showEdit = true }
                    }
                }
                .sheet(isPresented: $showEdit) {
                    NodeEditorSheet(editing: node)
                }
                .sheet(isPresented: $showTcpTuning) {
                    TcpTuningSheet(node: node)
                }
                .sheet(isPresented: $showLanding) {
                    LandingProtocolsSheet(node: node)
                }
                .confirmationDialog("确认删除节点 \(node.name)？", isPresented: $showDeleteConfirm, titleVisibility: .visible) {
                    Button("删除节点", role: .destructive) {
                        Task {
                            if await store.deleteNode(id: node.id) {
                                dismiss()
                            }
                        }
                    }
                    Button("取消", role: .cancel) {}
                }
                .confirmationDialog("轮换 Token 后旧节点需重新安装脚本连接面板", isPresented: $showRotateConfirm, titleVisibility: .visible) {
                    Button("确认轮换", role: .destructive) {
                        Task { _ = await store.rotateNodeToken(id: node.id) }
                    }
                    Button("取消", role: .cancel) {}
                }
            } else {
                EmptyStateCard(systemImage: "questionmark.square", title: "节点不存在", message: "可能已被删除。")
                    .padding()
            }
        }
    }

    private func headerCard(_ node: NodeView) -> some View {
        RackCard(padding: 14) {
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 8) {
                    StatusLED(tone: node.online ? .ok : .err, size: 8, pulse: node.online)
                    Text(node.online ? "ONLINE" : "OFFLINE")
                        .font(.system(size: 11, weight: .semibold, design: .monospaced))
                        .foregroundStyle(node.online ? RackColors.okText : RackColors.errText)
                    RoleBadge(role: node.role)
                    Spacer()
                    if let ver = node.nodeVersion, !ver.isEmpty {
                        StatusPill("v\(ver.replacingOccurrences(of: "v", with: ""))", tone: .idle)
                    }
                }

                Grid(alignment: .leading, horizontalSpacing: 16, verticalSpacing: 6) {
                    infoRow("公网 IP", node.publicIp.isEmpty ? "—" : node.publicIp)
                    infoRow("内网 / IX IP", node.privateIp.isEmpty ? "—" : node.privateIp)
                    infoRow("地区 / 国家", [ConduitFormatters.countryFlagEmoji(node.country), node.region].filter { !$0.isEmpty }.joined(separator: " "))
                    infoRow("端口范围", node.portRange)
                    infoRow("协议栈", node.ipStack.rawValue.uppercased())
                    infoRow("规则数 / 配置修订", "\(node.ruleCount) 条 · Rev #\(node.appliedRevision ?? 0)")
                    if !node.remark.isEmpty {
                        infoRow("备注", node.remark)
                    }
                }
            }
        }
    }

    private func infoRow(_ label: String, _ value: String) -> some View {
        GridRow {
            Text(label)
                .font(.system(size: 11.5))
                .foregroundStyle(RackColors.textMuted)
            Text(value.isEmpty ? "—" : value)
                .font(.system(size: 12, weight: .medium, design: .monospaced))
                .foregroundStyle(RackColors.textPrimary)
                .textSelection(.enabled)
        }
    }

    private func telemetryCard(_ node: NodeView) -> some View {
        let rate = store.nodeRate(for: node.id)
        return RackCard(padding: 14) {
            VStack(alignment: .leading, spacing: 10) {
                SectionKicker("Telemetry", tone: .ok, code: node.wsConnected ? "WS" : "HTTP")
                HStack(spacing: 14) {
                    MeterBar(label: "CPU", percent: node.cpuUsage)
                    MeterBar(label: "MEM", percent: node.memUsage)
                }
                HStack {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("下行").font(.system(size: 10)).foregroundStyle(RackColors.textMuted)
                        Text(ConduitFormatters.formatMbps(rate?.downloadBps ?? 0))
                            .font(.system(size: 14, weight: .semibold, design: .monospaced))
                            .foregroundStyle(RackColors.ok)
                    }
                    Spacer()
                    VStack(alignment: .leading, spacing: 2) {
                        Text("上行").font(.system(size: 10)).foregroundStyle(RackColors.textMuted)
                        Text(ConduitFormatters.formatMbps(rate?.uploadBps ?? 0))
                            .font(.system(size: 14, weight: .semibold, design: .monospaced))
                            .foregroundStyle(RackColors.accent)
                    }
                    Spacer()
                    VStack(alignment: .trailing, spacing: 2) {
                        Text("运行时长").font(.system(size: 10)).foregroundStyle(RackColors.textMuted)
                        Text(ConduitFormatters.formatUptime(node.uptimeSecs))
                            .font(.system(size: 14, weight: .semibold, design: .monospaced))
                            .foregroundStyle(RackColors.textPrimary)
                    }
                }
            }
        }
    }

    private func quotaCard(_ node: NodeView) -> some View {
        RackCard(padding: 14) {
            VStack(alignment: .leading, spacing: 8) {
                SectionKicker("Traffic Quota", tone: .accent)
                QuotaBarView(quota: node.trafficQuota)
                Text(ConduitFormatters.formatQuotaSchedule(node.trafficQuota))
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(RackColors.textMuted)
            }
        }
    }

    private func listenerErrorsCard(_ node: NodeView) -> some View {
        RackCard(padding: 14) {
            VStack(alignment: .leading, spacing: 8) {
                SectionKicker("Listener Errors", tone: .err, code: "\(node.listenerErrors.count)")
                ForEach(node.listenerErrors) { err in
                    VStack(alignment: .leading, spacing: 2) {
                        Text(":\(err.port) (\(err.protocolName.uppercased()))")
                            .font(.system(size: 12, weight: .semibold, design: .monospaced))
                            .foregroundStyle(RackColors.errText)
                        Text(err.error)
                            .font(.system(size: 11.5))
                            .foregroundStyle(RackColors.textSecondary)
                    }
                }
            }
        }
    }

    private func securityHealthCard(_ health: NodeSecurityHealth) -> some View {
        let tone: RackTone = switch health.level {
        case .ok: .ok
        case .warn: .warn
        case .crit: .err
        }
        return RackCard(padding: 14) {
            VStack(alignment: .leading, spacing: 8) {
                SectionKicker("Security Health", tone: tone, code: health.level.rawValue.uppercased())
                if !health.reasons.isEmpty {
                    ForEach(health.reasons, id: \.self) { reason in
                        Text("• \(reason)")
                            .font(.system(size: 12))
                            .foregroundStyle(tone.softForeground)
                    }
                }
                Text("RX PPS \(health.rxPps)/s · 丢包 \(health.rxDropPerSec)/s · SYN_RECV \(health.synRecv) · SSH 扫段 \(health.sshScanPerMin)/分")
                    .font(.system(size: 10.5, design: .monospaced))
                    .foregroundStyle(RackColors.textSecondary)
            }
        }
    }

    private func interfacesCard(_ node: NodeView) -> some View {
        RackCard(padding: 14) {
            VStack(alignment: .leading, spacing: 8) {
                SectionKicker("Host Interfaces", tone: .info, code: "\(node.interfaces.count)")
                ForEach(node.interfaces) { iface in
                    HStack {
                        Text(iface.name)
                            .font(.system(size: 12, weight: .semibold, design: .monospaced))
                            .foregroundStyle(RackColors.textSecondary)
                        Spacer()
                        Text(iface.ipv4)
                            .font(.system(size: 12, design: .monospaced))
                            .foregroundStyle(RackColors.textPrimary)
                        Button {
                            PlatformClipboard.copy(iface.ipv4)
                            store.notify("已复制 \(iface.ipv4)")
                        } label: {
                            Image(systemName: "doc.on.doc")
                                .font(.system(size: 11))
                        }
                    }
                }
            }
        }
    }

    private func deploymentCard(_ node: NodeView) -> some View {
        let origin = store.activePanelOrigin.isEmpty ? "https://conduit.example.com" : store.activePanelOrigin
        let installCmd = DeploySnippetBuilder.buildNodeViewDeploySnippet(node: node, origin: origin)
        let uninstallCmd = DeploySnippetBuilder.buildNodeUninstallSnippet(role: node.role)

        return RackCard(padding: 14) {
            VStack(alignment: .leading, spacing: 10) {
                SectionKicker("Deployment", tone: .accent)
                HStack(spacing: 10) {
                    Button {
                        PlatformClipboard.copy(installCmd)
                        store.notify("已复制一键安装命令")
                    } label: {
                        Label("复制安装命令", systemImage: "terminal")
                            .font(.system(size: 12.5, weight: .medium))
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.bordered)

                    Button {
                        PlatformClipboard.copy(uninstallCmd)
                        store.notify("已复制卸载命令")
                    } label: {
                        Label("复制卸载", systemImage: "trash")
                            .font(.system(size: 12.5, weight: .medium))
                    }
                    .buttonStyle(.bordered)
                }
            }
        }
    }

    private func actionsCard(_ node: NodeView) -> some View {
        RackCard(padding: 14) {
            VStack(alignment: .leading, spacing: 10) {
                SectionKicker("Operations", tone: .accent)

                Button {
                    showTcpTuning = true
                } label: {
                    Label("TCP 调优 (BBR / qdisc)", systemImage: "speedometer")
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .buttonStyle(.bordered)

                if node.role.supportsLandingProtocols {
                    Button {
                        showLanding = true
                    } label: {
                        Label("落地协议管理 (SS / Snell / AnyTLS / WG)", systemImage: "network.badge.shield.half.filled")
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .buttonStyle(.bordered)
                }

                HStack(spacing: 10) {
                    Button {
                        Task { await store.upgradeNode(id: node.id) }
                    } label: {
                        Label("远程升级", systemImage: "arrow.up.circle")
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(RackColors.accent)
                    .disabled(!node.online || node.terminalDisabled)

                    Button {
                        showRotateConfirm = true
                    } label: {
                        Label("轮换 Token", systemImage: "key")
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.bordered)
                }

                Button(role: .destructive) {
                    showDeleteConfirm = true
                } label: {
                    Label("删除节点", systemImage: "trash")
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.bordered)
            }
        }
    }
}
