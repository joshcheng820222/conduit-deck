import SwiftUI
import Charts
import ConduitDeckKit

struct LiveTrafficView: View {
    @Environment(AppStore.self) private var store

    var body: some View {
        ScrollView {
            VStack(spacing: 14) {
                summaryStrip
                chartCard
                if let mesh = store.liveMesh {
                    if !mesh.congestedLinks.isEmpty {
                        linksSection(title: "Congested Links", tone: .err, links: mesh.congestedLinks)
                    }
                    if !mesh.inboundIsps.isEmpty {
                        inboundIspsSection(mesh.inboundIsps)
                    }
                    if !mesh.meshLinks.isEmpty {
                        linksSection(title: "Measured Peer Links", tone: .accent, links: mesh.meshLinks)
                    }
                    if !mesh.measuredChains.isEmpty {
                        chainsSection(mesh.measuredChains)
                    }
                    if !mesh.egressCategories.isEmpty {
                        egressSection(mesh.egressCategories)
                    }
                } else {
                    EmptyStateCard(
                        systemImage: "network",
                        title: "正在采集内核 Mesh 拓扑",
                        message: "节点启用内核 sock_diag 后将自动汇总入站 ISP、跳间 RTT、重传率与出口分类。"
                    )
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
        }
        .background(RackColors.canvas)
        .navigationTitle("实时流量")
        .inlineNavTitle()
        .onAppear { store.setMeshPollingEnabled(true) }
        .onDisappear { store.setMeshPollingEnabled(false) }
        .refreshable {
            await store.fetchLiveTraffic()
            await store.fetchLiveMesh()
        }
    }

    private var summaryStrip: some View {
        let mesh = store.liveMesh
        return LazyVGrid(columns: [GridItem(.adaptive(minimum: 150), spacing: 10)], spacing: 10) {
            MetricTile(
                label: "入站吞吐",
                value: ConduitFormatters.formatMbps(mesh?.totalIngressBps ?? store.liveTraffic?.totalDownloadBps ?? 0),
                tone: .ok
            )
            MetricTile(
                label: "出站吞吐",
                value: ConduitFormatters.formatMbps(mesh?.totalEgressBps ?? store.liveTraffic?.totalUploadBps ?? 0),
                tone: .accent
            )
            MetricTile(
                label: "TCP 连接",
                value: "\(mesh?.totalTcpConns ?? 0)",
                sublabel: "UDP \(mesh?.totalUdpConns ?? 0)",
                tone: .info
            )
            MetricTile(
                label: "采集节点",
                value: "\(mesh?.measuredNodes ?? 0)",
                unit: "/ \(mesh?.onlineNodes ?? store.overview?.onlineNodes ?? 0)",
                tone: .ok
            )
        }
    }

    private var chartCard: some View {
        RackCard(padding: 14) {
            VStack(alignment: .leading, spacing: 10) {
                SectionKicker("Rolling Throughput", tone: .ok, code: "10M")
                if store.trafficHistory.count < 2 {
                    Text("等待更多采样点…")
                        .font(.system(size: 12))
                        .foregroundStyle(RackColors.textMuted)
                        .frame(maxWidth: .infinity, minHeight: 140)
                } else {
                    Chart(store.trafficHistory) { pt in
                        let date = Date(timeIntervalSince1970: TimeInterval(pt.ts))
                        LineMark(
                            x: .value("时间", date),
                            y: .value("下行", Double(pt.downloadBps) * 8 / 1_000_000),
                            series: .value("方向", "下行")
                        )
                        .foregroundStyle(RackColors.ok)
                        .interpolationMethod(.catmullRom)

                        LineMark(
                            x: .value("时间", date),
                            y: .value("上行", Double(pt.uploadBps) * 8 / 1_000_000),
                            series: .value("方向", "上行")
                        )
                        .foregroundStyle(RackColors.accent)
                        .interpolationMethod(.catmullRom)
                    }
                    .frame(height: 160)
                }
            }
        }
    }

    private func inboundIspsSection(_ isps: [InboundIspSummary]) -> some View {
        RackCard(padding: 14) {
            VStack(alignment: .leading, spacing: 10) {
                SectionKicker("Inbound ISPs", tone: .info, code: "\(isps.count)")
                ForEach(isps) { isp in
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(isp.label)
                                .font(.system(size: 13.5, weight: .semibold))
                                .foregroundStyle(RackColors.textPrimary)
                            Text("\(isp.connections) 连接\(isp.avgRttMs.map { String(format: " · %.1f ms", $0) } ?? "")")
                                .font(.system(size: 11, design: .monospaced))
                                .foregroundStyle(RackColors.textMuted)
                        }
                        Spacer()
                        VStack(alignment: .trailing, spacing: 2) {
                            Text("↓ \(ConduitFormatters.formatMbps(isp.rxBps))")
                                .font(.system(size: 11, design: .monospaced))
                                .foregroundStyle(RackColors.ok)
                            Text("↑ \(ConduitFormatters.formatMbps(isp.txBps))")
                                .font(.system(size: 11, design: .monospaced))
                                .foregroundStyle(RackColors.accent)
                        }
                    }
                    if isp.id != isps.last?.id {
                        Divider().background(RackColors.border)
                    }
                }
            }
        }
    }

    private func linksSection(title: String, tone: RackTone, links: [MeasuredPeerLink]) -> some View {
        RackCard(padding: 14) {
            VStack(alignment: .leading, spacing: 10) {
                SectionKicker(title, tone: tone, code: "\(links.count)")
                ForEach(links) { link in
                    VStack(alignment: .leading, spacing: 5) {
                        HStack {
                            Text("\(link.fromName) → \(link.toName)")
                                .font(.system(size: 13, weight: .semibold))
                                .foregroundStyle(RackColors.textPrimary)
                                .lineLimit(1)
                            Spacer()
                            if link.congested {
                                StatusPill("拥塞", tone: .err, showDot: true)
                            }
                        }
                        HStack(spacing: 10) {
                            Text("↓\(ConduitFormatters.formatMbps(link.rxBps))")
                                .foregroundStyle(RackColors.ok)
                            Text("↑\(ConduitFormatters.formatMbps(link.txBps))")
                                .foregroundStyle(RackColors.accent)
                            if let rtt = link.avgRttMs {
                                Text(String(format: "%.1fms", rtt))
                                    .foregroundStyle(RackColors.textSecondary)
                            }
                            Text(String(format: "重传 %.2f%%", link.retransPct))
                                .foregroundStyle(link.retransPct >= 2 ? RackColors.warnText : RackColors.textMuted)
                            Spacer()
                            Text("TCP \(link.tcpConns)/UDP \(link.udpConns)")
                                .foregroundStyle(RackColors.textFaint)
                        }
                        .font(.system(size: 10.5, design: .monospaced))
                    }
                    if link.id != links.last?.id {
                        Divider().background(RackColors.border)
                    }
                }
            }
        }
    }

    private func chainsSection(_ chains: [MeasuredRelayChain]) -> some View {
        RackCard(padding: 14) {
            VStack(alignment: .leading, spacing: 10) {
                SectionKicker("Measured Chains", tone: .ok, code: "\(chains.count)")
                ForEach(chains.prefix(10)) { chain in
                    VStack(alignment: .leading, spacing: 4) {
                        Text(chain.nodeNames.joined(separator: " → "))
                            .font(.system(size: 12.5, weight: .semibold))
                            .foregroundStyle(RackColors.textPrimary)
                        HStack(spacing: 10) {
                            StatusPill("\(chain.hopCount) 跳", tone: .accent)
                            Text("瓶颈 \(ConduitFormatters.formatMbps(chain.bottleneckBps))")
                            if let rtt = chain.totalRttMs {
                                Text(String(format: "总RTT %.1fms", rtt))
                            }
                            Spacer()
                            if let egress = chain.egressLabel {
                                Text(egress)
                                    .foregroundStyle(RackColors.infoText)
                            }
                        }
                        .font(.system(size: 10.5, design: .monospaced))
                        .foregroundStyle(RackColors.textSecondary)
                    }
                    if chain.id != chains.prefix(10).last?.id {
                        Divider().background(RackColors.border)
                    }
                }
            }
        }
    }

    private func egressSection(_ categories: [EgressCategorySummary]) -> some View {
        RackCard(padding: 14) {
            VStack(alignment: .leading, spacing: 10) {
                SectionKicker("Egress Categories", tone: .accent, code: "\(categories.count)")
                ForEach(categories) { cat in
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(cat.label)
                                .font(.system(size: 13, weight: .semibold))
                                .foregroundStyle(RackColors.textPrimary)
                            Text("\(cat.connections) 连接 · 占比 \(String(format: "%.1f%%", cat.sharePct))")
                                .font(.system(size: 10.5, design: .monospaced))
                                .foregroundStyle(RackColors.textMuted)
                        }
                        Spacer()
                        Text(ConduitFormatters.formatMbps(cat.txBps))
                            .font(.system(size: 12, weight: .semibold, design: .monospaced))
                            .foregroundStyle(RackColors.accent)
                    }
                    if cat.id != categories.last?.id {
                        Divider().background(RackColors.border)
                    }
                }
            }
        }
    }
}
