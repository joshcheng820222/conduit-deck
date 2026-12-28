import SwiftUI
import ConduitDeckKit

struct RuleDetailView: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss

    let ruleId: Int64

    @State private var showEdit = false
    @State private var showDeleteConfirm = false
    @State private var diagnosing = false
    @State private var diagResults: [RuleDiagResponse]?

    private var rule: ForwardRule? {
        store.rules.first(where: { $0.id == ruleId })
    }

    var body: some View {
        Group {
            if let rule {
                ScrollView {
                    VStack(spacing: 14) {
                        headerCard(rule)
                        hopsCard(rule)
                        targetsCard(rule)
                        trafficCard(rule)
                        actionsCard(rule)
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 12)
                }
                .background(RackColors.canvas)
                .navigationTitle(rule.name)
                .inlineNavTitle()
                .toolbar {
                    ToolbarItem(placement: .trailingPlatform) {
                        Button("编辑") { showEdit = true }
                    }
                }
                .sheet(isPresented: $showEdit) {
                    RuleEditorSheet(editing: rule, prefill: nil)
                }
                .sheet(isPresented: Binding(
                    get: { diagResults != nil },
                    set: { if !$0 { diagResults = nil } }
                )) {
                    if let diagResults {
                        RuleDiagnosticsSheet(results: diagResults)
                    }
                }
                .confirmationDialog("确认删除规则 \(rule.name)？", isPresented: $showDeleteConfirm, titleVisibility: .visible) {
                    Button("删除规则", role: .destructive) {
                        Task {
                            if await store.deleteRule(id: rule.id) { dismiss() }
                        }
                    }
                    Button("取消", role: .cancel) {}
                }
            } else {
                EmptyStateCard(systemImage: "questionmark.square", title: "规则不存在", message: "可能已被删除。")
                    .padding()
            }
        }
    }

    private func headerCard(_ rule: ForwardRule) -> some View {
        RackCard(padding: 14) {
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 8) {
                    StatusLED(tone: rule.enabled ? .ok : .idle, size: 8)
                    Text(rule.enabled ? "已启用" : "已暂停")
                        .font(.system(size: 12, weight: .semibold, design: .monospaced))
                        .foregroundStyle(rule.enabled ? RackColors.okText : RackColors.textMuted)
                    Spacer()
                    Toggle("", isOn: Binding(
                        get: { rule.enabled },
                        set: { _ in Task { await store.toggleRule(id: rule.id) } }
                    ))
                    .labelsHidden()
                    .tint(RackColors.ok)
                }
                HStack(spacing: 8) {
                    StatusPill(rule.mode == .ixChain ? "IX 专线" : "直连", tone: rule.mode == .ixChain ? .info : .idle)
                    StatusPill(ConduitFormatters.protocolLabel(rule.protocol), tone: .accent)
                    StatusPill(ConduitFormatters.lbLabel(rule.loadBalanceStrategy), tone: .idle)
                    StatusPill("PP: \(rule.proxyProtocolSend.rawValue.uppercased())", tone: .idle)
                }
                Text("分组：\(ConduitFormatters.ruleGroupEmoji(rule.ruleGroup)) \(ConduitFormatters.ruleGroupLabel(rule.ruleGroup))")
                    .font(.system(size: 12))
                    .foregroundStyle(RackColors.textSecondary)
                if !rule.remark.isEmpty {
                    Text(rule.remark)
                        .font(.system(size: 12))
                        .foregroundStyle(RackColors.textMuted)
                }
            }
        }
    }

    private func hopsCard(_ rule: ForwardRule) -> some View {
        RackCard(padding: 14) {
            VStack(alignment: .leading, spacing: 10) {
                SectionKicker("Forwarding Path", tone: .accent)
                hopRow(
                    step: "01",
                    title: "前置入口",
                    nodeName: store.node(for: rule.entryNodeId)?.name ?? "#\(rule.entryNodeId)",
                    port: rule.listenPort,
                    outboundIp: rule.entryOutboundIp
                )
                if rule.mode == .ixChain, let exitId = rule.exitNodeId {
                    hopRow(
                        step: "02",
                        title: "IX 出口" + (rule.ixProxyProtocol ? " (PPv2)" : ""),
                        nodeName: store.node(for: exitId)?.name ?? "#\(exitId)",
                        port: rule.ixPort ?? 0,
                        outboundIp: rule.exitOutboundIp
                    )
                }
                if let egressId = rule.egressNodeId {
                    hopRow(
                        step: rule.mode == .ixChain ? "03" : "02",
                        title: "独立出口" + (rule.egressProxyProtocol ? " (PPv2)" : ""),
                        nodeName: store.node(for: egressId)?.name ?? "#\(egressId)",
                        port: rule.egressPort ?? 0,
                        outboundIp: rule.egressOutboundIp
                    )
                }
            }
        }
    }

    private func hopRow(step: String, title: String, nodeName: String, port: Int, outboundIp: String?) -> some View {
        TelemetryWell {
            HStack {
                Text(step)
                    .font(.system(size: 10, weight: .bold, design: .monospaced))
                    .foregroundStyle(RackColors.accent)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title)
                        .font(.system(size: 10.5))
                        .foregroundStyle(RackColors.textMuted)
                    Text(port > 0 ? "\(nodeName):\(port)" : nodeName)
                        .font(.system(size: 13, weight: .semibold, design: .monospaced))
                        .foregroundStyle(RackColors.textPrimary)
                }
                Spacer()
                if let outboundIp, !outboundIp.isEmpty {
                    StatusPill("源 \(outboundIp)", tone: .idle)
                }
            }
        }
    }

    private func targetsCard(_ rule: ForwardRule) -> some View {
        RackCard(padding: 14) {
            VStack(alignment: .leading, spacing: 8) {
                SectionKicker("Final Targets", tone: .ok, code: "\(rule.targets.count)")
                ForEach(rule.targets) { target in
                    HStack {
                        StatusLED(tone: target.enabled ? .ok : .idle, size: 6)
                        Text(target.displayAddress)
                            .font(.system(size: 13, weight: .medium, design: .monospaced))
                            .foregroundStyle(RackColors.textPrimary)
                            .textSelection(.enabled)
                        Spacer()
                        if let lp = target.landingProtocol {
                            StatusPill(lp.displayName, tone: .info)
                        }
                    }
                }
            }
        }
    }

    private func trafficCard(_ rule: ForwardRule) -> some View {
        let rate = store.ruleRate(for: rule.id)
        return RackCard(padding: 14) {
            VStack(alignment: .leading, spacing: 8) {
                SectionKicker("Traffic", tone: .accent)
                HStack {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("实时下行").font(.system(size: 10)).foregroundStyle(RackColors.textMuted)
                        Text(ConduitFormatters.formatMbps(rate?.downloadBps ?? 0))
                            .font(.system(size: 14, weight: .semibold, design: .monospaced))
                            .foregroundStyle(RackColors.ok)
                    }
                    Spacer()
                    VStack(alignment: .leading, spacing: 2) {
                        Text("实时上行").font(.system(size: 10)).foregroundStyle(RackColors.textMuted)
                        Text(ConduitFormatters.formatMbps(rate?.uploadBps ?? 0))
                            .font(.system(size: 14, weight: .semibold, design: .monospaced))
                            .foregroundStyle(RackColors.accent)
                    }
                    Spacer()
                    VStack(alignment: .trailing, spacing: 2) {
                        Text("累计").font(.system(size: 10)).foregroundStyle(RackColors.textMuted)
                        Text(ConduitFormatters.formatBytes(rule.downloadBytes + rule.uploadBytes))
                            .font(.system(size: 14, weight: .semibold, design: .monospaced))
                            .foregroundStyle(RackColors.textPrimary)
                    }
                }
            }
        }
    }

    private func actionsCard(_ rule: ForwardRule) -> some View {
        RackCard(padding: 14) {
            VStack(spacing: 10) {
                Button {
                    Task {
                        diagnosing = true
                        defer { diagnosing = false }
                        if let res = await store.diagnoseRule(id: rule.id) {
                            diagResults = [res]
                        }
                    }
                } label: {
                    HStack {
                        if diagnosing { ProgressView().tint(.white).padding(.trailing, 4) }
                        Image(systemName: "stethoscope")
                        Text(diagnosing ? "正在探测链路…" : "一键多跳链路诊断")
                    }
                    .font(.system(size: 13.5, weight: .semibold))
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 4)
                }
                .buttonStyle(.borderedProminent)
                .tint(RackColors.accent)
                .disabled(diagnosing)

                Button(role: .destructive) {
                    showDeleteConfirm = true
                } label: {
                    Label("删除规则", systemImage: "trash")
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.bordered)
            }
        }
    }
}
