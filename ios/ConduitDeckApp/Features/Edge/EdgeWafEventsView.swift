import SwiftUI
import ConduitDeckKit

struct EdgeWafEventsView: View {
    @Environment(AppStore.self) private var store
    @State private var selectedSiteId: Int64? = nil
    @State private var showClearConfirm = false

    var body: some View {
        ScrollView {
            VStack(spacing: 12) {
                HStack {
                    Picker("站点筛选", selection: $selectedSiteId) {
                        Text("全部站点").tag(Int64?.none)
                        ForEach(store.edgeOverview?.sites ?? []) { site in
                            Text(site.name).tag(Int64?.some(site.id))
                        }
                    }
                    Spacer()
                    Button(role: .destructive) {
                        showClearConfirm = true
                    } label: {
                        Label("清空", systemImage: "trash")
                            .font(.system(size: 12))
                    }
                    .buttonStyle(.bordered)
                }

                if store.wafEvents.isEmpty {
                    EmptyStateCard(
                        systemImage: "shield.checkmark",
                        title: "暂无 WAF 拦截事件",
                        message: "当边缘站点触发限流、规则拦截或 PoW 挑战时，事件将出现在此处。"
                    )
                } else {
                    ForEach(store.wafEvents) { ev in
                        RackCard(padding: 12) {
                            VStack(alignment: .leading, spacing: 6) {
                                HStack {
                                    StatusPill(ev.action.uppercased(), tone: ev.action == "block" ? .err : (ev.action == "challenge" ? .warn : .info))
                                    StatusPill("\(ev.status)", tone: .idle)
                                    Text(ev.clientIp)
                                        .font(.system(size: 12, weight: .semibold, design: .monospaced))
                                        .foregroundStyle(RackColors.textPrimary)
                                    Spacer()
                                }
                                Text("\(ev.method) \(ev.host)\(ev.path)")
                                    .font(.system(size: 11.5, design: .monospaced))
                                    .foregroundStyle(RackColors.accentText)
                                    .lineLimit(2)
                                HStack {
                                    Text("规则: \(ev.rule)")
                                    Spacer()
                                    Text(ev.nodeName.isEmpty ? ev.siteName : ev.nodeName)
                                }
                                .font(.system(size: 10.5, design: .monospaced))
                                .foregroundStyle(RackColors.textMuted)
                            }
                        }
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.bottom, 16)
        }
        .task(id: selectedSiteId) {
            await store.fetchWafEvents(siteId: selectedSiteId)
        }
        .refreshable {
            await store.fetchWafEvents(siteId: selectedSiteId)
        }
        .confirmationDialog("确认清空当前筛选范围的 WAF 日志？", isPresented: $showClearConfirm, titleVisibility: .visible) {
            Button("清空日志", role: .destructive) {
                Task { await store.clearWafEvents(siteId: selectedSiteId) }
            }
            Button("取消", role: .cancel) {}
        }
    }
}
