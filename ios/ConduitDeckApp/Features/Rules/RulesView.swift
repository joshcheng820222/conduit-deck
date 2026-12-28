import SwiftUI
import ConduitDeckKit

struct RulesView: View {
    @Environment(AppStore.self) private var store

    @State private var searchText = ""
    @State private var statusFilter: RuleStatusFilter = .all
    @State private var modeFilter: RuleMode? = nil
    @State private var groupFilter: RuleGroup? = nil

    @State private var batchMode = false
    @State private var selectedIds: Set<Int64> = []
    @State private var showCreateSheet = false
    @State private var diagResults: [RuleDiagResponse]?
    @State private var showBatchDeleteConfirm = false

    enum RuleStatusFilter: String, CaseIterable, Identifiable {
        case all = "全部"
        case enabled = "启用"
        case paused = "暂停"
        var id: String { rawValue }
    }

    private var filteredRules: [ForwardRule] {
        store.rules.filter { rule in
            switch statusFilter {
            case .all: break
            case .enabled: if !rule.enabled { return false }
            case .paused: if rule.enabled { return false }
            }
            if let modeFilter, rule.mode != modeFilter { return false }
            if let groupFilter, rule.ruleGroup != groupFilter { return false }
            let q = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if q.isEmpty { return true }
            let entryName = store.node(for: rule.entryNodeId)?.name.lowercased() ?? ""
            let exitName = store.node(for: rule.exitNodeId)?.name.lowercased() ?? ""
            let targetText = rule.targets.map(\.displayAddress).joined(separator: " ").lowercased()
            return rule.name.lowercased().contains(q)
                || String(rule.listenPort).contains(q)
                || entryName.contains(q)
                || exitName.contains(q)
                || targetText.contains(q)
                || rule.remark.lowercased().contains(q)
        }
    }

    var body: some View {
        ScrollView {
            VStack(spacing: 12) {
                filterBar

                if filteredRules.isEmpty {
                    EmptyStateCard(
                        systemImage: "arrow.triangle.branch",
                        title: "没有匹配的转发规则",
                        message: "尝试调整筛选条件，或创建新的专线转发规则。",
                        actionTitle: "新增规则",
                        action: { showCreateSheet = true }
                    )
                    .padding(.top, 12)
                } else {
                    ForEach(filteredRules) { rule in
                        if batchMode {
                            Button {
                                toggleSelection(rule.id)
                            } label: {
                                HStack(spacing: 10) {
                                    Image(systemName: selectedIds.contains(rule.id) ? "checkmark.circle.fill" : "circle")
                                        .font(.system(size: 20))
                                        .foregroundStyle(selectedIds.contains(rule.id) ? RackColors.accent : RackColors.textMuted)
                                    ruleCard(rule)
                                }
                            }
                            .buttonStyle(.plain)
                        } else {
                            NavigationLink(destination: RuleDetailView(ruleId: rule.id)) {
                                ruleCard(rule)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
            .padding(.bottom, batchMode && !selectedIds.isEmpty ? 72 : 12)
        }
        .background(RackColors.canvas)
        .navigationTitle("专线规则")
        .searchable(text: $searchText, prompt: "搜索规则名 / 端口 / 节点 / 目标")
        .refreshable { await store.fetchOverview(silent: false) }
        .safeAreaInset(edge: .bottom) {
            if batchMode && !selectedIds.isEmpty {
                batchActionBar
            }
        }
        .toolbar {
            ToolbarItem(placement: .leadingPlatform) {
                Button(batchMode ? "完成" : "批量") {
                    batchMode.toggle()
                    if !batchMode { selectedIds.removeAll() }
                }
            }
            ToolbarItem(placement: .trailingPlatform) {
                Button {
                    showCreateSheet = true
                } label: {
                    Image(systemName: "plus")
                }
            }
        }
        .sheet(isPresented: $showCreateSheet) {
            RuleEditorSheet(editing: nil, prefill: nil)
        }
        .sheet(isPresented: Binding(
            get: { diagResults != nil },
            set: { if !$0 { diagResults = nil } }
        )) {
            if let diagResults {
                RuleDiagnosticsSheet(results: diagResults)
            }
        }
        .confirmationDialog("确认删除选中的 \(selectedIds.count) 条规则？", isPresented: $showBatchDeleteConfirm, titleVisibility: .visible) {
            Button("删除", role: .destructive) {
                let ids = Array(selectedIds)
                Task {
                    if await store.batchRules(ruleIds: ids, action: .delete) {
                        selectedIds.removeAll()
                        batchMode = false
                    }
                }
            }
            Button("取消", role: .cancel) {}
        }
    }

    private var filterBar: some View {
        VStack(spacing: 8) {
            Picker("状态", selection: $statusFilter) {
                ForEach(RuleStatusFilter.allCases) { f in
                    Text(f.rawValue).tag(f)
                }
            }
            .pickerStyle(.segmented)

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    chip("全部模式", active: modeFilter == nil) { modeFilter = nil }
                    chip("直连", active: modeFilter == .direct) { modeFilter = modeFilter == .direct ? nil : .direct }
                    chip("IX 专线", active: modeFilter == .ixChain) { modeFilter = modeFilter == .ixChain ? nil : .ixChain }
                    ForEach(RuleGroup.allCases) { grp in
                        chip(ConduitFormatters.ruleGroupLabel(grp), active: groupFilter == grp) {
                            groupFilter = groupFilter == grp ? nil : grp
                        }
                    }
                }
            }
        }
    }

    private func chip(_ title: String, active: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title)
                .font(.system(size: 11.5, weight: active ? .semibold : .medium))
                .foregroundStyle(active ? RackColors.accentText : RackColors.textSecondary)
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .background(
                    Capsule()
                        .fill(active ? RackColors.accentSoft : RackColors.surface)
                        .overlay(
                            Capsule()
                                .stroke(active ? RackColors.accent.opacity(0.45) : RackColors.border, lineWidth: 1)
                        )
                )
        }
    }

    private func ruleCard(_ rule: ForwardRule) -> some View {
        let entryName = store.node(for: rule.entryNodeId)?.name ?? "#\(rule.entryNodeId)"
        let exitName = rule.exitNodeId.map { store.node(for: $0)?.name ?? "#\($0)" }
        let egressName = rule.egressNodeId.map { store.node(for: $0)?.name ?? "#\($0)" }
        let firstTarget = rule.targets.first?.displayAddress ?? "—"
        let rate = store.ruleRate(for: rule.id)
        let lat = store.ruleLatency(for: rule.id)

        let hops: [String] = {
            var list = ["\(entryName):\(rule.listenPort)"]
            if rule.mode == .ixChain, let exitName {
                list.append(exitName)
            }
            if let egressName {
                list.append(egressName)
            }
            list.append(rule.targets.count > 1 ? "\(firstTarget) (+\(rule.targets.count - 1))" : firstTarget)
            return list
        }()

        return RackCard(padding: 13) {
            VStack(alignment: .leading, spacing: 9) {
                HStack(spacing: 8) {
                    StatusLED(tone: rule.enabled ? .ok : .idle, size: 7)
                    Text(rule.name)
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(RackColors.textPrimary)
                        .lineLimit(1)
                    Spacer()
                    StatusPill(ConduitFormatters.protocolLabel(rule.protocol), tone: .accent)
                    StatusPill(rule.mode == .ixChain ? "IX" : "直连", tone: rule.mode == .ixChain ? .info : .idle)
                }

                Text(hops.joined(separator: " → "))
                    .font(.system(size: 11.5, design: .monospaced))
                    .foregroundStyle(RackColors.textSecondary)
                    .lineLimit(2)

                HStack(spacing: 10) {
                    Text(ConduitFormatters.ruleGroupEmoji(rule.ruleGroup) + " " + ConduitFormatters.ruleGroupLabel(rule.ruleGroup))
                        .font(.system(size: 10.5))
                        .foregroundStyle(RackColors.textMuted)
                    if let avg = lat?.avgMs {
                        StatusPill(String(format: "%.0f ms", avg), tone: avg < 80 ? .ok : (avg < 180 ? .warn : .err))
                    }
                    Spacer()
                    if let rate, (rate.downloadBps + rate.uploadBps) > 0 {
                        Text("↓\(ConduitFormatters.formatMbps(rate.downloadBps)) ↑\(ConduitFormatters.formatMbps(rate.uploadBps))")
                            .font(.system(size: 10.5, design: .monospaced))
                            .foregroundStyle(RackColors.ok)
                    } else {
                        Text(ConduitFormatters.formatBytes(rule.downloadBytes + rule.uploadBytes))
                            .font(.system(size: 10.5, design: .monospaced))
                            .foregroundStyle(RackColors.textFaint)
                    }
                    if !batchMode {
                        Toggle("", isOn: Binding(
                            get: { rule.enabled },
                            set: { _ in Task { await store.toggleRule(id: rule.id) } }
                        ))
                        .labelsHidden()
                        .tint(RackColors.ok)
                    }
                }
            }
        }
    }

    private var batchActionBar: some View {
        HStack(spacing: 10) {
            Text("已选 \(selectedIds.count)")
                .font(.system(size: 12, weight: .semibold, design: .monospaced))
                .foregroundStyle(RackColors.textPrimary)
            Spacer()
            Button("启用") {
                let ids = Array(selectedIds)
                Task { _ = await store.batchRules(ruleIds: ids, action: .enable) }
            }
            .buttonStyle(.bordered)
            Button("暂停") {
                let ids = Array(selectedIds)
                Task { _ = await store.batchRules(ruleIds: ids, action: .disable) }
            }
            .buttonStyle(.bordered)
            Button("诊断") {
                let ids = Array(selectedIds)
                Task {
                    let res = await store.batchDiagnoseRules(ruleIds: ids)
                    if !res.isEmpty { diagResults = res }
                }
            }
            .buttonStyle(.borderedProminent)
            .tint(RackColors.accent)
            Button(role: .destructive) {
                showBatchDeleteConfirm = true
            } label: {
                Image(systemName: "trash")
            }
            .buttonStyle(.bordered)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .background(RackColors.surfaceSolid)
        .overlay(alignment: .top) { Divider().background(RackColors.borderStrong) }
    }

    private func toggleSelection(_ id: Int64) {
        if selectedIds.contains(id) { selectedIds.remove(id) }
        else { selectedIds.insert(id) }
    }
}
