import SwiftUI
import ConduitDeckKit

struct NodesView: View {
    @Environment(AppStore.self) private var store

    @State private var searchText = ""
    @State private var selectedRole: NodeRole? = nil
    @State private var offlineOnly = false
    @State private var showCreateSheet = false

    private var filteredNodes: [NodeView] {
        store.nodes.filter { node in
            if offlineOnly && node.online { return false }
            if let role = selectedRole, node.role != role { return false }
            let q = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if q.isEmpty { return true }
            return node.name.lowercased().contains(q)
                || node.publicIp.lowercased().contains(q)
                || node.privateIp.lowercased().contains(q)
                || node.region.lowercased().contains(q)
                || node.lineTag.lowercased().contains(q)
        }
    }

    private var offlineNodes: [NodeView] {
        filteredNodes.filter { !$0.online }
    }

    private var onlineNodes: [NodeView] {
        filteredNodes.filter { $0.online }
    }

    var body: some View {
        ScrollView {
            VStack(spacing: 12) {
                filterBar

                if filteredNodes.isEmpty {
                    EmptyStateCard(
                        systemImage: "server.rack",
                        title: "没有匹配的节点",
                        message: "尝试清空筛选条件，或点击右上角新增节点。",
                        actionTitle: "新增节点",
                        action: { showCreateSheet = true }
                    )
                    .padding(.top, 12)
                } else {
                    if !offlineNodes.isEmpty {
                        SectionKicker("Offline Nodes", tone: .err, code: "\(offlineNodes.count)")
                            .padding(.top, 4)
                        ForEach(offlineNodes) { node in
                            NavigationLink(destination: NodeDetailView(nodeId: node.id)) {
                                nodeCard(node)
                            }
                            .buttonStyle(.plain)
                        }
                    }

                    if !onlineNodes.isEmpty {
                        SectionKicker("Online Fleet", tone: .ok, code: "\(onlineNodes.count)")
                            .padding(.top, offlineNodes.isEmpty ? 4 : 8)
                        ForEach(onlineNodes) { node in
                            NavigationLink(destination: NodeDetailView(nodeId: node.id)) {
                                nodeCard(node)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
        }
        .background(RackColors.canvas)
        .navigationTitle("节点管理")
        .searchable(text: $searchText, prompt: "搜索节点名 / IP / 地区 / 线路")
        .refreshable { await store.fetchOverview(silent: false) }
        .toolbar {
            ToolbarItem(placement: .trailingPlatform) {
                Button {
                    showCreateSheet = true
                } label: {
                    Image(systemName: "plus")
                }
            }
        }
        .sheet(isPresented: $showCreateSheet) {
            NodeEditorSheet(editing: nil)
        }
    }

    private var filterBar: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                filterChip(title: "全部", active: selectedRole == nil && !offlineOnly) {
                    selectedRole = nil
                    offlineOnly = false
                }
                filterChip(
                    title: "离线 (\(store.offlineNodesCount))",
                    active: offlineOnly,
                    tone: .err
                ) {
                    offlineOnly.toggle()
                }
                ForEach(NodeRole.allCases) { role in
                    filterChip(title: ConduitFormatters.roleLabel(role), active: selectedRole == role) {
                        selectedRole = selectedRole == role ? nil : role
                    }
                }
            }
        }
    }

    private func filterChip(title: String, active: Bool, tone: RackTone = .accent, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title)
                .font(.system(size: 12, weight: active ? .semibold : .medium))
                .foregroundStyle(active ? tone.softForeground : RackColors.textSecondary)
                .padding(.horizontal, 11)
                .padding(.vertical, 6)
                .background(
                    Capsule()
                        .fill(active ? tone.softBackground : RackColors.surface)
                        .overlay(
                            Capsule()
                                .stroke(active ? tone.color.opacity(0.45) : RackColors.border, lineWidth: 1)
                        )
                )
        }
    }

    private func nodeCard(_ node: NodeView) -> some View {
        let rate = store.nodeRate(for: node.id)
        let needsUpgrade = ConduitFormatters.isNewerVersion(
            current: node.nodeVersion,
            target: store.overview?.targetNodeVersion
        )
        let flag = ConduitFormatters.countryFlagEmoji(node.country)

        return RackCard(padding: 13) {
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 8) {
                    StatusLED(tone: node.online ? .ok : .err, size: 7, pulse: node.online)
                    if !flag.isEmpty {
                        Text(flag)
                    }
                    Text(node.name)
                        .font(.system(size: 14.5, weight: .semibold))
                        .foregroundStyle(RackColors.textPrimary)
                        .lineLimit(1)
                    Spacer()
                    RoleBadge(role: node.role)
                }

                HStack(spacing: 8) {
                    if !node.publicIp.isEmpty {
                        Text(node.publicIp)
                            .font(.system(size: 11, design: .monospaced))
                            .foregroundStyle(RackColors.textSecondary)
                    }
                    if !node.region.isEmpty {
                        StatusPill(node.region, tone: .idle)
                    }
                    if needsUpgrade {
                        StatusPill("可升级", tone: .warn)
                    }
                    if node.edgeEnabled {
                        StatusPill("EDGE", tone: .info)
                    }
                    if !node.listenerErrors.isEmpty {
                        StatusPill("\(node.listenerErrors.count) 异常", tone: .err)
                    }
                    Spacer()
                }

                if node.online {
                    HStack(spacing: 12) {
                        MeterBar(label: "CPU", percent: node.cpuUsage)
                        MeterBar(label: "MEM", percent: node.memUsage)
                    }
                    HStack(spacing: 12) {
                        Text("↓ \(ConduitFormatters.formatMbps(rate?.downloadBps ?? 0))")
                            .foregroundStyle(RackColors.ok)
                        Text("↑ \(ConduitFormatters.formatMbps(rate?.uploadBps ?? 0))")
                            .foregroundStyle(RackColors.accent)
                        Spacer()
                        Text("\(node.activeConnections) 连接")
                            .foregroundStyle(RackColors.textMuted)
                        Text(ConduitFormatters.formatUptime(node.uptimeSecs))
                            .foregroundStyle(RackColors.textFaint)
                    }
                    .font(.system(size: 10.5, weight: .medium, design: .monospaced))
                    .monospacedDigit()
                }

                if node.trafficQuota.cycle != .unlimited {
                    QuotaBarView(quota: node.trafficQuota)
                }
            }
        }
    }
}
