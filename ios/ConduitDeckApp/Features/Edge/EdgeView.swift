import SwiftUI
import ConduitDeckKit

struct EdgeView: View {
    @Environment(AppStore.self) private var store

    @State private var segment: EdgeSegment = .sites
    @State private var showSiteEditor = false
    @State private var editingNode: NodeView?

    enum EdgeSegment: String, CaseIterable, Identifiable {
        case sites = "站点"
        case nodes = "节点"
        case certs = "证书"
        case waf = "WAF"
        var id: String { rawValue }
    }

    var body: some View {
        VStack(spacing: 0) {
            Picker("边缘模块", selection: $segment) {
                ForEach(EdgeSegment.allCases) { seg in
                    Text(seg.rawValue).tag(seg)
                }
            }
            .pickerStyle(.segmented)
            .padding(.horizontal, 16)
            .padding(.vertical, 10)
            .background(RackColors.canvas)

            switch segment {
            case .sites:
                sitesContent
            case .nodes:
                nodesContent
            case .certs:
                EdgeCertsView()
            case .waf:
                EdgeWafEventsView()
            }
        }
        .background(RackColors.canvas)
        .navigationTitle("边缘反代")
        .toolbar {
            if segment == .sites {
                ToolbarItem(placement: .trailingPlatform) {
                    Button { showSiteEditor = true } label: { Image(systemName: "plus") }
                }
            }
        }
        .task {
            await store.fetchEdgeOverview()
        }
        .sheet(isPresented: $showSiteEditor) {
            EdgeSiteEditorSheet(editing: nil)
        }
        .sheet(item: $editingNode) { node in
            EdgeNodeConfigSheet(node: node)
        }
    }

    private var sitesContent: some View {
        ScrollView {
            VStack(spacing: 12) {
                if let ov = store.edgeOverview {
                    LazyVGrid(columns: [GridItem(.adaptive(minimum: 150), spacing: 10)], spacing: 10) {
                        MetricTile(label: "总请求数", value: "\(ov.totalRequests)", tone: .accent)
                        MetricTile(label: "出站字节", value: ConduitFormatters.formatBytes(ov.totalBytesOut), tone: .ok)
                        MetricTile(label: "WAF 拦截", value: "\(ov.totalWafBlocked)", sublabel: "挑战 \(ov.totalWafChallenged)", tone: ov.totalWafBlocked > 0 ? .warn : .idle)
                        MetricTile(label: "CF DNS 同步", value: ov.cfDnsConfigured ? "就绪" : "未配置", tone: ov.cfDnsConfigured ? .ok : .idle)
                    }

                    if ov.sites.isEmpty {
                        EmptyStateCard(
                            systemImage: "globe",
                            title: "暂无边缘站点",
                            message: "添加反向代理站点并绑定边缘节点与 TLS 证书。",
                            actionTitle: "新建站点",
                            action: { showSiteEditor = true }
                        )
                    } else {
                        ForEach(ov.sites) { site in
                            NavigationLink(destination: EdgeSiteDetailView(siteId: site.id)) {
                                siteCard(site)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                } else {
                    ProgressView("加载边缘概览…").padding(.top, 40)
                }
            }
            .padding(.horizontal, 16)
            .padding(.bottom, 16)
        }
        .refreshable { await store.fetchEdgeOverview() }
    }

    private func siteCard(_ site: EdgeSiteView) -> some View {
        RackCard(padding: 13) {
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 8) {
                    StatusLED(tone: site.enabled ? .ok : .idle, size: 7)
                    Text(site.name)
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(RackColors.textPrimary)
                    Spacer()
                    if site.wafConfig.enabled {
                        StatusPill("WAF", tone: .info)
                    }
                    Toggle("", isOn: Binding(
                        get: { site.enabled },
                        set: { _ in Task { await store.toggleEdgeSite(id: site.id) } }
                    ))
                    .labelsHidden()
                    .tint(RackColors.ok)
                }
                Text(site.domains.joined(separator: ", "))
                    .font(.system(size: 12, design: .monospaced))
                    .foregroundStyle(RackColors.accentText)
                    .lineLimit(1)
                HStack(spacing: 8) {
                    ForEach(site.regions) { r in
                        StatusPill(r.shortCode, tone: .idle)
                    }
                    Spacer()
                    Text("\(site.requestsTotal) req · \(ConduitFormatters.formatBytes(site.bytesOutTotal))")
                        .font(.system(size: 10.5, design: .monospaced))
                        .foregroundStyle(RackColors.textMuted)
                }
            }
        }
    }

    private var nodesContent: some View {
        ScrollView {
            VStack(spacing: 12) {
                if let regions = store.edgeOverview?.regions {
                    ForEach(regions) { summary in
                        RackCard(padding: 13) {
                            VStack(alignment: .leading, spacing: 8) {
                                SectionKicker(
                                    "\(summary.label) (\(summary.region.shortCode))",
                                    tone: summary.healthyNodes > 0 ? .ok : (summary.onlineNodes > 0 ? .warn : .idle),
                                    code: "\(summary.onlineNodes)/\(summary.totalNodes)"
                                )
                                if summary.nodes.isEmpty {
                                    Text("该区域暂无启用 Edge 的节点")
                                        .font(.system(size: 12))
                                        .foregroundStyle(RackColors.textMuted)
                                } else {
                                    ForEach(summary.nodes) { node in
                                        HStack {
                                            StatusLED(tone: node.edgeStatus?.running == true ? .ok : (node.online ? .warn : .err), size: 6)
                                            VStack(alignment: .leading, spacing: 2) {
                                                Text(node.name)
                                                    .font(.system(size: 13, weight: .semibold))
                                                Text(":\(node.edgeHttpPort) / :\(node.edgeHttpsPort) · \(node.edgeStatus?.activeRoutes ?? 0) 路由")
                                                    .font(.system(size: 10.5, design: .monospaced))
                                                    .foregroundStyle(RackColors.textMuted)
                                            }
                                            Spacer()
                                            Button("配置") { editingNode = node }
                                                .buttonStyle(.bordered)
                                                .font(.system(size: 11.5))
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                RackCard(padding: 13) {
                    VStack(alignment: .leading, spacing: 8) {
                        SectionKicker("Quick Enable", tone: .accent)
                        ForEach(store.nodes.filter { !$0.edgeEnabled }) { node in
                            HStack {
                                Text(node.name)
                                    .font(.system(size: 13))
                                Spacer()
                                Button("启用 Edge") { editingNode = node }
                                    .buttonStyle(.bordered)
                                    .font(.system(size: 11.5))
                            }
                        }
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.bottom, 16)
        }
        .refreshable { await store.fetchEdgeOverview() }
    }
}

private struct EdgeNodeConfigSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss

    let node: NodeView
    @State private var enabled = false
    @State private var region: EdgeRegion = .hk
    @State private var httpPort = "80"
    @State private var httpsPort = "443"
    @State private var saving = false

    var body: some View {
        NavigationStack {
            Form {
                Section("节点：\(node.name)") {
                    Toggle("启用 Native Edge", isOn: $enabled)
                    Picker("边缘区域", selection: $region) {
                        ForEach(EdgeRegion.allCases) { r in
                            Text("\(r.label) (\(r.shortCode))").tag(r)
                        }
                    }
                    TextField("HTTP 端口", text: $httpPort).numberInputModifiers()
                    TextField("HTTPS 端口", text: $httpsPort).numberInputModifiers()
                }
            }
            .navigationTitle("边缘节点配置")
            .inlineNavTitle()
            .toolbar {
                ToolbarItem(placement: .cancelPlatform) { Button("取消") { dismiss() } }
                ToolbarItem(placement: .confirmPlatform) {
                    Button(saving ? "保存中…" : "保存") {
                        Task {
                            saving = true
                            defer { saving = false }
                            let payload = UpdateNodeEdgeRequest(
                                edgeEnabled: enabled,
                                edgeRegion: enabled ? region : nil,
                                edgeHttpPort: Int(httpPort) ?? 80,
                                edgeHttpsPort: Int(httpsPort) ?? 443
                            )
                            if await store.updateNodeEdge(id: node.id, payload: payload) {
                                dismiss()
                            }
                        }
                    }
                    .disabled(saving)
                }
            }
            .onAppear {
                enabled = node.edgeEnabled
                region = node.edgeRegion ?? .hk
                httpPort = String(node.edgeHttpPort)
                httpsPort = String(node.edgeHttpsPort)
            }
        }
    }
}
