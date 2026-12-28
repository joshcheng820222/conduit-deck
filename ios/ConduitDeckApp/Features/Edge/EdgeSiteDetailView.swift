import SwiftUI
import ConduitDeckKit

struct EdgeSiteDetailView: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss

    let siteId: Int64

    @State private var showEdit = false
    @State private var showDeleteConfirm = false
    @State private var syncingDns = false

    private var site: EdgeSiteView? {
        store.edgeOverview?.sites.first(where: { $0.id == siteId })
    }

    var body: some View {
        Group {
            if let site {
                ScrollView {
                    VStack(spacing: 14) {
                        RackCard(padding: 14) {
                            VStack(alignment: .leading, spacing: 8) {
                                HStack {
                                    StatusLED(tone: site.enabled ? .ok : .idle, size: 8)
                                    Text(site.enabled ? "运行中" : "已停用")
                                        .font(.system(size: 12, weight: .semibold, design: .monospaced))
                                    Spacer()
                                    Toggle("", isOn: Binding(
                                        get: { site.enabled },
                                        set: { _ in Task { await store.toggleEdgeSite(id: site.id) } }
                                    ))
                                    .labelsHidden()
                                    .tint(RackColors.ok)
                                }
                                Text(site.domains.joined(separator: "\n"))
                                    .font(.system(size: 13, weight: .semibold, design: .monospaced))
                                    .foregroundStyle(RackColors.accentText)
                                    .textSelection(.enabled)
                                Divider().background(RackColors.border)
                                LabeledContent("源站", value: site.originUrl)
                                if !site.originHostHeader.isEmpty {
                                    LabeledContent("Host/SNI 覆盖", value: site.originHostHeader)
                                }
                                LabeledContent("HTTPS / 强跳 / WS", value: "\(site.enableHttps ? "✓" : "✕") / \(site.forceHttps ? "✓" : "✕") / \(site.enableWebsocket ? "✓" : "✕")")
                                LabeledContent("证书状态", value: site.certStatus.isEmpty ? "自动匹配" : site.certStatus)
                                LabeledContent("DNS 状态", value: site.dnsSyncStatus.isEmpty ? "—" : site.dnsSyncStatus)
                            }
                            .font(.system(size: 12.5))
                        }

                        LazyVGrid(columns: [GridItem(.adaptive(minimum: 140), spacing: 10)], spacing: 10) {
                            MetricTile(label: "请求总数", value: "\(site.requestsTotal)", tone: .accent)
                            MetricTile(label: "出站流量", value: ConduitFormatters.formatBytes(site.bytesOutTotal), tone: .ok)
                            MetricTile(label: "2xx / 4xx / 5xx", value: "\(site.status2xxTotal)", sublabel: "4xx \(site.status4xxTotal) · 5xx \(site.status5xxTotal)", tone: site.status5xxTotal > 0 ? .err : .ok)
                            MetricTile(label: "WAF 统计", value: "\(site.wafBlockedTotal)", sublabel: "挑战 \(site.wafChallengedTotal) · 观察 \(site.wafObservedTotal)", tone: site.wafConfig.enabled ? .info : .idle)
                        }

                        RackCard(padding: 14) {
                            VStack(spacing: 10) {
                                Button {
                                    Task {
                                        syncingDns = true
                                        defer { syncingDns = false }
                                        await store.syncEdgeSiteDns(id: site.id)
                                    }
                                } label: {
                                    Label(syncingDns ? "同步中…" : "立即同步 DNS 解析", systemImage: "arrow.triangle.2.circlepath")
                                        .frame(maxWidth: .infinity)
                                }
                                .buttonStyle(.borderedProminent)
                                .tint(RackColors.accent)
                                .disabled(syncingDns)

                                Button(role: .destructive) {
                                    showDeleteConfirm = true
                                } label: {
                                    Label("删除站点", systemImage: "trash")
                                        .frame(maxWidth: .infinity)
                                }
                                .buttonStyle(.bordered)
                            }
                        }
                    }
                    .padding(16)
                }
                .background(RackColors.canvas)
                .navigationTitle(site.name)
                .inlineNavTitle()
                .toolbar {
                    ToolbarItem(placement: .trailingPlatform) {
                        Button("编辑") { showEdit = true }
                    }
                }
                .sheet(isPresented: $showEdit) {
                    EdgeSiteEditorSheet(editing: site)
                }
                .confirmationDialog("确认删除站点 \(site.name)？", isPresented: $showDeleteConfirm, titleVisibility: .visible) {
                    Button("删除", role: .destructive) {
                        Task {
                            if await store.deleteEdgeSite(id: site.id) { dismiss() }
                        }
                    }
                    Button("取消", role: .cancel) {}
                }
            } else {
                EmptyStateCard(systemImage: "questionmark.square", title: "站点不存在", message: "可能已被删除。")
                    .padding()
            }
        }
    }
}
