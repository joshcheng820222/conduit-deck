import SwiftUI
import Charts
import ConduitDeckKit

struct OverviewView: View {
    @Environment(AppStore.self) private var store
    var onOpenLiveTraffic: () -> Void

    @State private var showNodeCreator = false
    @State private var showRuleCreator = false

    private var gridColumns: [GridItem] {
        [GridItem(.adaptive(minimum: 155), spacing: 12)]
    }

    var body: some View {
        ScrollView {
            VStack(spacing: 14) {
                liveStripCard
                kpiGrid
                throughputChartCard
                alertBannersSection
                if let overview = store.overview, !overview.nodes.isEmpty {
                    topNodesSection(overview.nodes)
                }
                quickActionsSection
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
        }
        .background(RackColors.canvas)
        .navigationTitle(store.siteSettings.siteTitle.isEmpty ? "总览" : store.siteSettings.siteTitle)
        .refreshable {
            await store.refreshAllInitial()
        }
        .toolbar {
            ToolbarItem(placement: .trailingPlatform) {
                Menu {
                    Button {
                        showNodeCreator = true
                    } label: {
                        Label("新增节点", systemImage: "plus.square.on.square")
                    }
                    Button {
                        showRuleCreator = true
                    } label: {
                        Label("新增规则", systemImage: "plus.circle")
                    }
                    Button {
                        Task { await store.refreshAllInitial() }
                    } label: {
                        Label("立即刷新", systemImage: "arrow.clockwise")
                    }
                } label: {
                    Image(systemName: "plus.circle")
                }
            }
        }
        .sheet(isPresented: $showNodeCreator) {
            NodeEditorSheet(editing: nil)
        }
        .sheet(isPresented: $showRuleCreator) {
            RuleEditorSheet(editing: nil, prefill: nil)
        }
    }

    private var liveStripCard: some View {
        let downBps = store.liveTraffic?.totalDownloadBps ?? 0
        let upBps = store.liveTraffic?.totalUploadBps ?? 0
        let down = ConduitFormatters.splitRate(downBps)
        let up = ConduitFormatters.splitRate(upBps)
        let isActive = downBps + upBps > 0

        return RackCard(padding: 14) {
            VStack(alignment: .leading, spacing: 12) {
                HStack {
                    StatusLED(tone: isActive ? .ok : .idle, size: 7, pulse: isActive)
                    Text("LIVE THROUGHPUT")
                        .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
                        .tracking(1.3)
                        .foregroundStyle(RackColors.textMuted)
                    Spacer()
                    if let last = store.lastSyncDate {
                        Text(last, style: .time)
                            .font(.system(size: 10, design: .monospaced))
                            .foregroundStyle(RackColors.textFaint)
                    }
                }

                HStack(spacing: 12) {
                    TelemetryWell {
                        HStack(alignment: .firstTextBaseline, spacing: 5) {
                            Text("↓")
                                .font(.system(size: 13, weight: .semibold, design: .monospaced))
                                .foregroundStyle(RackColors.ok)
                            Text(down.value)
                                .font(.system(size: 22, weight: .bold, design: .monospaced))
                                .monospacedDigit()
                                .foregroundStyle(RackColors.textPrimary)
                            Text(down.unit)
                                .font(.system(size: 10.5, design: .monospaced))
                                .foregroundStyle(RackColors.textMuted)
                            Spacer(minLength: 0)
                        }
                    }

                    TelemetryWell {
                        HStack(alignment: .firstTextBaseline, spacing: 5) {
                            Text("↑")
                                .font(.system(size: 13, weight: .semibold, design: .monospaced))
                                .foregroundStyle(RackColors.accent)
                            Text(up.value)
                                .font(.system(size: 22, weight: .bold, design: .monospaced))
                                .monospacedDigit()
                                .foregroundStyle(RackColors.textPrimary)
                            Text(up.unit)
                                .font(.system(size: 10.5, design: .monospaced))
                                .foregroundStyle(RackColors.textMuted)
                            Spacer(minLength: 0)
                        }
                    }
                }
            }
        }
    }

    private var kpiGrid: some View {
        let ov = store.overview
        let online = ov?.onlineNodes ?? 0
        let totalN = ov?.totalNodes ?? 0
        let nodeTone: RackTone = totalN == 0 ? .idle : (online == totalN ? .ok : (online == 0 ? .err : .warn))
        let totalBytes = (ov?.totalDownloadBytes ?? 0) + (ov?.totalUploadBytes ?? 0)

        return LazyVGrid(columns: gridColumns, spacing: 12) {
            MetricTile(
                label: "在线节点",
                value: "\(online)",
                unit: "/ \(totalN)",
                sublabel: "入口 \(ov?.entryNodes ?? 0) · 出口 \(ov?.exitNodes ?? 0)",
                tone: nodeTone
            )
            MetricTile(
                label: "启用规则",
                value: "\(ov?.activeRules ?? 0)",
                unit: "/ \(ov?.totalRules ?? 0)",
                sublabel: "IX 专线 \(ov?.ixChainRules ?? 0)",
                tone: .accent
            )
            MetricTile(
                label: "活跃连接",
                value: "\(ov?.activeConnections ?? 0)",
                sublabel: "Rev #\(ov?.currentRevision ?? 0)",
                tone: .info
            )
            MetricTile(
                label: "累计流量",
                value: ConduitFormatters.formatBytes(totalBytes),
                sublabel: "↓\(ConduitFormatters.formatBytes(ov?.totalDownloadBytes ?? 0)) ↑\(ConduitFormatters.formatBytes(ov?.totalUploadBytes ?? 0))",
                tone: .ok
            )
        }
    }

    private var throughputChartCard: some View {
        RackCard(padding: 14) {
            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    SectionKicker("Throughput Timeline", tone: .ok, code: "Mbps")
                    Button("详情") {
                        onOpenLiveTraffic()
                    }
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(RackColors.accentText)
                }

                if store.trafficHistory.count < 2 {
                    Text("等待采样数据…")
                        .font(.system(size: 12, design: .monospaced))
                        .foregroundStyle(RackColors.textMuted)
                        .frame(maxWidth: .infinity, minHeight: 150)
                } else {
                    Chart {
                        ForEach(store.trafficHistory) { pt in
                            let date = Date(timeIntervalSince1970: TimeInterval(pt.ts))
                            let downMbps = Double(pt.downloadBps) * 8.0 / 1_000_000.0
                            let upMbps = Double(pt.uploadBps) * 8.0 / 1_000_000.0

                            AreaMark(
                                x: .value("时间", date),
                                y: .value("Mbps", downMbps),
                                series: .value("方向", "下行")
                            )
                            .foregroundStyle(
                                LinearGradient(
                                    colors: [RackColors.ok.opacity(0.32), RackColors.ok.opacity(0.02)],
                                    startPoint: .top,
                                    endPoint: .bottom
                                )
                            )
                            .interpolationMethod(.catmullRom)

                            LineMark(
                                x: .value("时间", date),
                                y: .value("Mbps", downMbps),
                                series: .value("方向", "下行")
                            )
                            .foregroundStyle(RackColors.ok)
                            .lineStyle(StrokeStyle(lineWidth: 2))
                            .interpolationMethod(.catmullRom)

                            LineMark(
                                x: .value("时间", date),
                                y: .value("Mbps", upMbps),
                                series: .value("方向", "上行")
                            )
                            .foregroundStyle(RackColors.accent)
                            .lineStyle(StrokeStyle(lineWidth: 1.75))
                            .interpolationMethod(.catmullRom)
                        }
                    }
                    .chartXAxis {
                        AxisMarks(values: .automatic(desiredCount: 4)) { _ in
                            AxisGridLine(stroke: StrokeStyle(lineWidth: 0.4))
                                .foregroundStyle(RackColors.border)
                            AxisValueLabel(format: .dateTime.hour().minute())
                                .font(.system(size: 9, design: .monospaced))
                                .foregroundStyle(RackColors.textMuted)
                        }
                    }
                    .chartYAxis {
                        AxisMarks(position: .leading, values: .automatic(desiredCount: 3)) { _ in
                            AxisGridLine(stroke: StrokeStyle(lineWidth: 0.4))
                                .foregroundStyle(RackColors.border)
                            AxisValueLabel()
                                .font(.system(size: 9, design: .monospaced))
                                .foregroundStyle(RackColors.textMuted)
                        }
                    }
                    .frame(height: 170)

                    HStack(spacing: 14) {
                        HStack(spacing: 5) {
                            StatusLED(tone: .ok, size: 6)
                            Text("下行 (Download)")
                                .font(.system(size: 11))
                                .foregroundStyle(RackColors.textSecondary)
                        }
                        HStack(spacing: 5) {
                            StatusLED(tone: .accent, size: 6)
                            Text("上行 (Upload)")
                                .font(.system(size: 11))
                                .foregroundStyle(RackColors.textSecondary)
                        }
                    }
                }
            }
        }
    }

    @ViewBuilder
    private var alertBannersSection: some View {
        let offline = store.nodes.filter { !$0.online }
        let secWarn = store.nodes.filter {
            ($0.securityHealth?.level ?? .ok) != .ok || !$0.listenerErrors.isEmpty
        }

        if !offline.isEmpty {
            RackCard(padding: 12) {
                VStack(alignment: .leading, spacing: 6) {
                    SectionKicker("Offline Alert", tone: .err, code: "\(offline.count)")
                    ForEach(offline.prefix(4)) { node in
                        NavigationLink(destination: NodeDetailView(nodeId: node.id)) {
                            HStack(spacing: 8) {
                                StatusLED(tone: .err, size: 6, pulse: true)
                                Text(node.name)
                                    .font(.system(size: 13, weight: .semibold))
                                    .foregroundStyle(RackColors.textPrimary)
                                RoleBadge(role: node.role)
                                Spacer()
                                Image(systemName: "chevron.right")
                                    .font(.system(size: 11))
                                    .foregroundStyle(RackColors.textFaint)
                            }
                        }
                    }
                }
            }
        }

        if !secWarn.isEmpty {
            RackCard(padding: 12) {
                VStack(alignment: .leading, spacing: 6) {
                    SectionKicker("Health / Listener Notice", tone: .warn, code: "\(secWarn.count)")
                    ForEach(secWarn.prefix(4)) { node in
                        NavigationLink(destination: NodeDetailView(nodeId: node.id)) {
                            HStack(spacing: 8) {
                                StatusLED(tone: node.securityHealth?.level == .crit ? .err : .warn, size: 6)
                                Text(node.name)
                                    .font(.system(size: 13, weight: .medium))
                                    .foregroundStyle(RackColors.textPrimary)
                                Spacer()
                                if !node.listenerErrors.isEmpty {
                                    StatusPill("\(node.listenerErrors.count) 监听异常", tone: .err)
                                } else if let reason = node.securityHealth?.reasons.first {
                                    Text(reason)
                                        .font(.system(size: 11))
                                        .foregroundStyle(RackColors.warnText)
                                        .lineLimit(1)
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    private func topNodesSection(_ allNodes: [NodeView]) -> some View {
        let sorted = allNodes.sorted { lhs, rhs in
            let lr = store.nodeRate(for: lhs.id)
            let rr = store.nodeRate(for: rhs.id)
            return ((lr?.downloadBps ?? 0) + (lr?.uploadBps ?? 0)) > ((rr?.downloadBps ?? 0) + (rr?.uploadBps ?? 0))
        }
        return RackCard(padding: 14) {
            VStack(alignment: .leading, spacing: 10) {
                SectionKicker("Active Nodes", tone: .accent, code: "TOP 5")
                ForEach(sorted.prefix(5)) { node in
                    let rate = store.nodeRate(for: node.id)
                    NavigationLink(destination: NodeDetailView(nodeId: node.id)) {
                        HStack(spacing: 8) {
                            StatusLED(tone: node.online ? .ok : .err, size: 6)
                            Text(ConduitFormatters.countryFlagEmoji(node.country))
                            Text(node.name)
                                .font(.system(size: 13, weight: .medium))
                                .foregroundStyle(RackColors.textPrimary)
                                .lineLimit(1)
                            Spacer()
                            Text("↓\(ConduitFormatters.formatMbps(rate?.downloadBps ?? 0))")
                                .font(.system(size: 10.5, design: .monospaced))
                                .monospacedDigit()
                                .foregroundStyle(RackColors.ok)
                            Text("↑\(ConduitFormatters.formatMbps(rate?.uploadBps ?? 0))")
                                .font(.system(size: 10.5, design: .monospaced))
                                .monospacedDigit()
                                .foregroundStyle(RackColors.accent)
                        }
                        .padding(.vertical, 3)
                    }
                }
            }
        }
    }

    private var quickActionsSection: some View {
        HStack(spacing: 10) {
            Button {
                showNodeCreator = true
            } label: {
                Label("新增节点", systemImage: "server.rack")
                    .font(.system(size: 13, weight: .semibold))
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 6)
            }
            .buttonStyle(.bordered)

            Button {
                showRuleCreator = true
            } label: {
                Label("新增规则", systemImage: "arrow.triangle.branch")
                    .font(.system(size: 13, weight: .semibold))
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 6)
            }
            .buttonStyle(.borderedProminent)
            .tint(RackColors.accent)
        }
    }
}
