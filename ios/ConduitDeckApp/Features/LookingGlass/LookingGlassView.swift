import SwiftUI
import ConduitDeckKit

struct LookingGlassView: View {
    @Environment(AppStore.self) private var store

    @State private var target = "1.1.1.1:443"
    @State private var proto: ForwardProtocol = .tcp
    @State private var selectedNodeIds: Set<Int64> = []
    @State private var includeAllNICs = false
    @State private var probing = false
    @State private var response: LookingGlassResponse?

    private var onlineNodes: [NodeView] {
        store.nodes.filter(\.online)
    }

    var body: some View {
        ScrollView {
            VStack(spacing: 14) {
                configCard
                nodesSelectionCard
                if let response {
                    resultsCard(response)
                }
            }
            .padding(16)
        }
        .background(RackColors.canvas)
        .navigationTitle("Looking Glass")
        .inlineNavTitle()
        .onAppear {
            if selectedNodeIds.isEmpty {
                selectedNodeIds = Set(onlineNodes.map(\.id))
            }
        }
    }

    private var configCard: some View {
        RackCard(padding: 14) {
            VStack(alignment: .leading, spacing: 10) {
                SectionKicker("Probe Target", tone: .accent)
                TextField("目标主机:端口 (如 1.1.1.1:443)", text: $target)
                    .asciiInputModifiers()
                    .padding(.horizontal, 12)
                    .padding(.vertical, 9)
                    .background(
                        RoundedRectangle(cornerRadius: RackRadius.well, style: .continuous)
                            .fill(RackColors.well)
                            .overlay(RoundedRectangle(cornerRadius: RackRadius.well, style: .continuous).stroke(RackColors.border, lineWidth: 1))
                    )

                Picker("协议", selection: $proto) {
                    ForEach(ForwardProtocol.allCases) { p in
                        Text(ConduitFormatters.protocolLabel(p)).tag(p)
                    }
                }
                .pickerStyle(.segmented)

                Toggle("展开所有网卡源 IP 分别探测", isOn: $includeAllNICs)
                    .font(.system(size: 12.5))

                Button {
                    Task { await runProbe() }
                } label: {
                    HStack {
                        if probing { ProgressView().tint(.white).padding(.trailing, 4) }
                        Image(systemName: "safari")
                        Text(probing ? "正在并发探测…" : "发起路由探测")
                    }
                    .font(.system(size: 13.5, weight: .semibold))
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 5)
                }
                .buttonStyle(.borderedProminent)
                .tint(RackColors.accent)
                .disabled(probing || selectedNodeIds.isEmpty || target.trimmingCharacters(in: .whitespaces).isEmpty)
            }
        }
    }

    private var nodesSelectionCard: some View {
        RackCard(padding: 14) {
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    SectionKicker("Probe Nodes", tone: .info, code: "\(selectedNodeIds.count)/\(onlineNodes.count)")
                    Button(selectedNodeIds.count == onlineNodes.count ? "全不选" : "全选") {
                        if selectedNodeIds.count == onlineNodes.count {
                            selectedNodeIds.removeAll()
                        } else {
                            selectedNodeIds = Set(onlineNodes.map(\.id))
                        }
                    }
                    .font(.system(size: 11.5))
                }
                if onlineNodes.isEmpty {
                    Text("当前无在线节点")
                        .font(.system(size: 12))
                        .foregroundStyle(RackColors.textMuted)
                } else {
                    ForEach(onlineNodes) { node in
                        Button {
                            if selectedNodeIds.contains(node.id) { selectedNodeIds.remove(node.id) }
                            else { selectedNodeIds.insert(node.id) }
                        } label: {
                            HStack {
                                Image(systemName: selectedNodeIds.contains(node.id) ? "checkmark.circle.fill" : "circle")
                                    .foregroundStyle(selectedNodeIds.contains(node.id) ? RackColors.accent : RackColors.textMuted)
                                Text(node.name)
                                    .font(.system(size: 13, weight: .medium))
                                    .foregroundStyle(RackColors.textPrimary)
                                RoleBadge(role: node.role)
                                Spacer()
                                if !node.interfaces.isEmpty {
                                    Text("\(node.interfaces.count) NIC")
                                        .font(.system(size: 10, design: .monospaced))
                                        .foregroundStyle(RackColors.textFaint)
                                }
                            }
                            .padding(.vertical, 2)
                        }
                    }
                }
            }
        }
    }

    private func resultsCard(_ resp: LookingGlassResponse) -> some View {
        let sorted = resp.results.sorted { lhs, rhs in
            if lhs.ok != rhs.ok { return lhs.ok }
            return (lhs.latencyMs ?? Int.max) < (rhs.latencyMs ?? Int.max)
        }
        return RackCard(padding: 14) {
            VStack(alignment: .leading, spacing: 10) {
                SectionKicker("Results · \(resp.target)", tone: .ok, code: "\(sorted.count)")
                ForEach(sorted) { item in
                    TelemetryWell {
                        VStack(alignment: .leading, spacing: 6) {
                            HStack {
                                StatusLED(tone: item.ok ? .ok : .err, size: 6)
                                Text(item.nodeName)
                                    .font(.system(size: 13, weight: .semibold))
                                    .foregroundStyle(RackColors.textPrimary)
                                RoleBadge(role: item.nodeRole)
                                Spacer()
                                if item.ok, let ms = item.latencyMs {
                                    StatusPill("\(ms) ms", tone: ms < 60 ? .ok : (ms < 150 ? .warn : .err))
                                } else {
                                    StatusPill("不可达", tone: .err)
                                }
                            }
                            HStack {
                                if let ip = item.outboundBindIpv4, !ip.isEmpty {
                                    Text("源 IP: \(ip) \(item.interfaceName.map { "(\($0))" } ?? "")")
                                        .font(.system(size: 10.5, design: .monospaced))
                                        .foregroundStyle(RackColors.textMuted)
                                }
                                Spacer()
                                if item.ok {
                                    Button("从此探测创建规则") {
                                        openRulePrefill(from: item, target: resp.target, proto: resp.protocol)
                                    }
                                    .font(.system(size: 11, weight: .semibold))
                                    .foregroundStyle(RackColors.accentText)
                                } else if let err = item.error {
                                    Text(err)
                                        .font(.system(size: 10.5))
                                        .foregroundStyle(RackColors.errText)
                                        .lineLimit(1)
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    private func runProbe() async {
        guard let client = store.apiClient else { return }
        probing = true
        defer { probing = false }

        var specs: [LookingGlassProbeSpec] = []
        for node in onlineNodes where selectedNodeIds.contains(node.id) {
            if includeAllNICs && !node.interfaces.isEmpty {
                for iface in node.interfaces {
                    specs.append(LookingGlassProbeSpec(nodeId: node.id, outboundBindIpv4: iface.ipv4))
                }
            } else {
                specs.append(LookingGlassProbeSpec(nodeId: node.id, outboundBindIpv4: nil))
            }
        }

        let trimmed = target.trimmingCharacters(in: .whitespacesAndNewlines)
        do {
            response = try await client.lookingGlassProbe(
                LookingGlassRequest(target: trimmed, defaultPort: 443, protocol: proto, probes: specs)
            )
        } catch {
            store.handleError(error)
        }
    }

    private func openRulePrefill(from item: LookingGlassResultItem, target: String, proto: ForwardProtocol) {
        let parts = target.split(separator: ":")
        let host = parts.count >= 2 ? parts.dropLast().joined(separator: ":") : target
        let port = parts.count >= 2 ? (Int(parts.last ?? "443") ?? 443) : 443
        store.rulePrefillToPresent = RulePrefill(
            name: "\(item.nodeName) → \(host)",
            mode: item.nodeRole == .exit ? .ixChain : .direct,
            protocol: proto,
            entryNodeId: item.nodeRole == .exit ? nil : item.nodeId,
            entryOutboundIp: item.nodeRole == .exit ? nil : item.outboundBindIpv4,
            exitNodeId: item.nodeRole == .exit ? item.nodeId : nil,
            exitOutboundIp: item.nodeRole == .exit ? item.outboundBindIpv4 : nil,
            targets: [RuleTarget(host: host.replacingOccurrences(of: "[", with: "").replacingOccurrences(of: "]", with: ""), port: port)]
        )
    }
}
