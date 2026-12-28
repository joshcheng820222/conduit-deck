import SwiftUI
import ConduitDeckKit

struct RuleEditorSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss

    let editing: ForwardRule?
    let prefill: RulePrefill?

    @State private var name = ""
    @State private var enabled = true
    @State private var mode: RuleMode = .direct
    @State private var proto: ForwardProtocol = .tcpUdp
    @State private var ruleGroup: RuleGroup = .dedicatedOnly
    @State private var loadBalance: LoadBalanceStrategy = .first
    @State private var proxyProtocolSend: ProxyProtocolVersion = .off

    @State private var entryNodeId: Int64 = 0
    @State private var listenPortText = ""
    @State private var entryOutboundIp = ""

    @State private var exitNodeId: Int64 = 0
    @State private var ixPortText = ""
    @State private var exitOutboundIp = ""
    @State private var ixProxyProtocol = true

    @State private var useEgress = false
    @State private var egressNodeId: Int64 = 0
    @State private var egressPortText = ""
    @State private var egressOutboundIp = ""
    @State private var egressProxyProtocol = true

    @State private var targets: [EditableTarget] = [EditableTarget(host: "", portText: "443", enabled: true)]
    @State private var remark = ""
    @State private var saving = false
    @State private var validationError: String?

    struct EditableTarget: Identifiable {
        let id = UUID()
        var host: String
        var portText: String
        var enabled: Bool
    }

    private var entryCandidates: [NodeView] {
        store.nodes
    }

    private var exitCandidates: [NodeView] {
        store.nodes.filter { $0.role == .exit || $0.role == .relay }
    }

    private var egressCandidates: [NodeView] {
        store.nodes.filter { $0.role == .egress || $0.role == .relay || $0.role == .landing }
    }

    var body: some View {
        NavigationStack {
            Form {
                if let validationError {
                    Section { ErrorInlineBanner(validationError) }
                }

                Section("基础配置") {
                    TextField("规则名称（必填）", text: $name)
                    Toggle("启用规则", isOn: $enabled)
                    Picker("模式", selection: $mode) {
                        Text("直连 (Direct)").tag(RuleMode.direct)
                        Text("IX 专线 (IX Chain)").tag(RuleMode.ixChain)
                    }
                    Picker("传输协议", selection: $proto) {
                        ForEach(ForwardProtocol.allCases) { p in
                            Text(ConduitFormatters.protocolLabel(p)).tag(p)
                        }
                    }
                    Picker("分组", selection: $ruleGroup) {
                        ForEach(RuleGroup.allCases) { g in
                            Text("\(ConduitFormatters.ruleGroupEmoji(g)) \(ConduitFormatters.ruleGroupLabel(g))").tag(g)
                        }
                    }
                    Picker("负载均衡", selection: $loadBalance) {
                        ForEach(LoadBalanceStrategy.allCases) { lb in
                            Text(ConduitFormatters.lbLabel(lb)).tag(lb)
                        }
                    }
                    Picker("对最终目标发送 Proxy Protocol", selection: $proxyProtocolSend) {
                        Text("关闭").tag(ProxyProtocolVersion.off)
                        Text("PP v1").tag(ProxyProtocolVersion.v1)
                        Text("PP v2").tag(ProxyProtocolVersion.v2)
                    }
                }

                Section("前置入口 (Hop 1)") {
                    Picker("入口节点", selection: $entryNodeId) {
                        Text("请选择节点").tag(Int64(0))
                        ForEach(entryCandidates) { n in
                            Text("\(n.name) (\(ConduitFormatters.roleLabel(n.role)))").tag(n.id)
                        }
                    }
                    TextField("监听端口（留空自动分配）", text: $listenPortText)
                        .numberInputModifiers()
                    outboundIpPicker(node: store.node(for: entryNodeId), selection: $entryOutboundIp)
                }

                if mode == .ixChain {
                    Section("IX 出口 (Hop 2)") {
                        Picker("IX 出口节点", selection: $exitNodeId) {
                            Text("请选择节点").tag(Int64(0))
                            ForEach(exitCandidates) { n in
                                Text(n.name).tag(n.id)
                            }
                        }
                        TextField("IX 监听端口（留空自动分配）", text: $ixPortText)
                            .numberInputModifiers()
                        outboundIpPicker(node: store.node(for: exitNodeId), selection: $exitOutboundIp)
                        Toggle("入口 → IX 启用 PPv2", isOn: $ixProxyProtocol)
                    }
                }

                Section("独立出口 (可选附加跳)") {
                    Toggle("串联独立出口节点", isOn: $useEgress)
                    if useEgress {
                        Picker("出口节点", selection: $egressNodeId) {
                            Text("请选择节点").tag(Int64(0))
                            ForEach(egressCandidates) { n in
                                Text("\(n.name) (\(ConduitFormatters.roleLabel(n.role)))").tag(n.id)
                            }
                        }
                        TextField("出口监听端口（留空自动分配）", text: $egressPortText)
                            .numberInputModifiers()
                        outboundIpPicker(node: store.node(for: egressNodeId), selection: $egressOutboundIp)
                        Toggle("启用 PPv2 透传源 IP", isOn: $egressProxyProtocol)
                    }
                }

                Section("最终目标") {
                    ForEach($targets) { $item in
                        HStack(spacing: 8) {
                            Toggle("", isOn: $item.enabled)
                                .labelsHidden()
                            TextField("IP 或域名", text: $item.host)
                                .asciiInputModifiers()
                            Text(":")
                                .foregroundStyle(RackColors.textMuted)
                            TextField("端口", text: $item.portText)
                                .numberInputModifiers()
                                .frame(width: 68)
                        }
                    }
                    .onDelete { offsets in
                        targets.remove(atOffsets: offsets)
                    }
                    Button {
                        targets.append(EditableTarget(host: "", portText: "443", enabled: true))
                    } label: {
                        Label("添加目标", systemImage: "plus.circle")
                    }
                }

                Section("备注") {
                    TextField("备注", text: $remark, axis: .vertical).lineLimit(2...4)
                }
            }
            .navigationTitle(editing == nil ? "新增规则" : "编辑规则")
            .inlineNavTitle()
            .toolbar {
                ToolbarItem(placement: .cancelPlatform) {
                    Button("取消") { dismiss() }
                }
                ToolbarItem(placement: .confirmPlatform) {
                    Button(saving ? "保存中…" : "保存") {
                        Task { await save() }
                    }
                    .disabled(saving)
                }
            }
            .onAppear(perform: populate)
        }
    }

    @ViewBuilder
    private func outboundIpPicker(node: NodeView?, selection: Binding<String>) -> some View {
        let ifaces = node?.interfaces ?? []
        if !ifaces.isEmpty {
            Picker("出站绑定源 IP", selection: selection) {
                Text("默认（系统路由）").tag("")
                ForEach(ifaces) { iface in
                    Text("\(iface.name) · \(iface.ipv4)").tag(iface.ipv4)
                }
            }
        } else {
            TextField("出站绑定源 IP（可选）", text: selection)
                .decimalOrIPInputModifiers()
        }
    }

    private func populate() {
        if let editing {
            name = editing.name
            enabled = editing.enabled
            mode = editing.mode
            proto = editing.protocol
            ruleGroup = editing.ruleGroup
            loadBalance = editing.loadBalanceStrategy
            proxyProtocolSend = editing.proxyProtocolSend
            entryNodeId = editing.entryNodeId
            listenPortText = editing.listenPort > 0 ? String(editing.listenPort) : ""
            entryOutboundIp = editing.entryOutboundIp ?? ""
            exitNodeId = editing.exitNodeId ?? 0
            ixPortText = editing.ixPort.map(String.init) ?? ""
            exitOutboundIp = editing.exitOutboundIp ?? ""
            ixProxyProtocol = editing.ixProxyProtocol
            useEgress = editing.egressNodeId != nil
            egressNodeId = editing.egressNodeId ?? 0
            egressPortText = editing.egressPort.map(String.init) ?? ""
            egressOutboundIp = editing.egressOutboundIp ?? ""
            egressProxyProtocol = editing.egressProxyProtocol
            targets = editing.targets.map { EditableTarget(host: $0.host, portText: String($0.port), enabled: $0.enabled) }
            remark = editing.remark
        } else if let prefill {
            name = prefill.name ?? ""
            mode = prefill.mode ?? .direct
            proto = prefill.protocol ?? .tcpUdp
            ruleGroup = prefill.ruleGroup ?? .dedicatedOnly
            entryNodeId = prefill.entryNodeId ?? (store.nodes.first?.id ?? 0)
            entryOutboundIp = prefill.entryOutboundIp ?? ""
            if let ex = prefill.exitNodeId {
                exitNodeId = ex
                exitOutboundIp = prefill.exitOutboundIp ?? ""
            }
            if let eg = prefill.egressNodeId {
                useEgress = true
                egressNodeId = eg
                egressOutboundIp = prefill.egressOutboundIp ?? ""
            }
            if let pfTargets = prefill.targets, !pfTargets.isEmpty {
                targets = pfTargets.map { EditableTarget(host: $0.host, portText: String($0.port), enabled: $0.enabled) }
            }
        } else {
            entryNodeId = store.nodes.first?.id ?? 0
        }
    }

    private func save() async {
        validationError = nil
        let trimmedName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedName.isEmpty else {
            validationError = "请输入规则名称"
            return
        }
        guard entryNodeId > 0 else {
            validationError = "请选择前置入口节点"
            return
        }
        if mode == .ixChain && exitNodeId <= 0 {
            validationError = "IX 专线模式请选择 IX 出口节点"
            return
        }
        let parsedTargets: [RuleTarget] = targets.compactMap { item in
            let host = item.host.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !host.isEmpty, let port = Int(item.portText.trimmingCharacters(in: .whitespaces)), (1...65535).contains(port) else {
                return nil
            }
            return RuleTarget(host: host, port: port, enabled: item.enabled)
        }
        guard !parsedTargets.isEmpty else {
            validationError = "请至少填写一个有效目标 (主机 + 1–65535 端口)"
            return
        }

        let listenPort = Int(listenPortText.trimmingCharacters(in: .whitespaces))
        let ixPort = Int(ixPortText.trimmingCharacters(in: .whitespaces))
        let egressPort = Int(egressPortText.trimmingCharacters(in: .whitespaces))
        let cleanEntryIp = entryOutboundIp.trimmingCharacters(in: .whitespaces)
        let cleanExitIp = exitOutboundIp.trimmingCharacters(in: .whitespaces)
        let cleanEgressIp = egressOutboundIp.trimmingCharacters(in: .whitespaces)

        saving = true
        defer { saving = false }

        if let editing {
            var req = UpdateRuleRequest()
            req.name = trimmedName
            req.enabled = enabled
            req.mode = mode
            req.protocol = proto
            req.entryNodeId = entryNodeId
            req.listenPort = listenPort
            req.entryOutboundIp = cleanEntryIp.isEmpty ? .clear : .value(cleanEntryIp)
            req.exitNodeId = mode == .ixChain ? .value(exitNodeId) : .clear
            req.ixPort = mode == .ixChain ? (ixPort.map { .value($0) } ?? .clear) : .clear
            req.exitOutboundIp = (mode == .ixChain && !cleanExitIp.isEmpty) ? .value(cleanExitIp) : .clear
            req.ixProxyProtocol = mode == .ixChain ? ixProxyProtocol : false
            if useEgress && egressNodeId > 0 {
                req.egressNodeId = .value(egressNodeId)
                req.egressPort = egressPort.map { .value($0) } ?? .clear
                req.egressOutboundIp = cleanEgressIp.isEmpty ? .clear : .value(cleanEgressIp)
                req.egressProxyProtocol = egressProxyProtocol
            } else {
                req.egressNodeId = .clear
                req.egressPort = .clear
                req.egressOutboundIp = .clear
                req.egressProxyProtocol = false
            }
            req.targets = parsedTargets
            req.loadBalanceStrategy = loadBalance
            req.proxyProtocolSend = proxyProtocolSend
            req.ruleGroup = ruleGroup
            req.remark = remark

            if await store.updateRule(id: editing.id, req) {
                dismiss()
            }
        } else {
            let req = CreateRuleRequest(
                name: trimmedName,
                enabled: enabled,
                mode: mode,
                protocol: proto,
                entryNodeId: entryNodeId,
                listenPort: listenPort,
                entryOutboundIp: cleanEntryIp.isEmpty ? nil : cleanEntryIp,
                exitNodeId: mode == .ixChain ? exitNodeId : nil,
                ixPort: mode == .ixChain ? ixPort : nil,
                exitOutboundIp: (mode == .ixChain && !cleanExitIp.isEmpty) ? cleanExitIp : nil,
                egressNodeId: (useEgress && egressNodeId > 0) ? egressNodeId : nil,
                egressPort: (useEgress && egressNodeId > 0) ? egressPort : nil,
                egressOutboundIp: (useEgress && !cleanEgressIp.isEmpty) ? cleanEgressIp : nil,
                egressProxyProtocol: useEgress ? egressProxyProtocol : false,
                targets: parsedTargets,
                loadBalanceStrategy: loadBalance,
                proxyProtocolSend: proxyProtocolSend,
                ixProxyProtocol: mode == .ixChain ? ixProxyProtocol : false,
                ruleGroup: ruleGroup,
                remark: remark
            )
            if await store.createRule(req) {
                dismiss()
            }
        }
    }
}
