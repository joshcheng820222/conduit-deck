import SwiftUI
import ConduitDeckKit

struct NodeEditorSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss

    let editing: NodeView?

    @State private var name = ""
    @State private var role: NodeRole = .entry
    @State private var ipStack: IpStack = .ipv4
    @State private var publicIp = ""
    @State private var privateIp = ""
    @State private var region = ""
    @State private var country = ""
    @State private var lineTag = ""
    @State private var portRange = "10000-60000"
    @State private var remark = ""
    @State private var disableTerminal = false

    @State private var isPoIntranet = false
    @State private var proxyProtocol: ProxyProtocol = .socks5
    @State private var proxyHost = ""
    @State private var proxyPort = ""
    @State private var proxyUsername = ""
    @State private var proxyPassword = ""

    @State private var quotaCycle: TrafficQuotaCycle = .unlimited
    @State private var quotaLimitGB = ""
    @State private var quotaCountMode: TrafficCountMode = .bidirectional
    @State private var resetDay = 1
    @State private var resetMonth = 1

    @State private var blockedProtocols: Set<BlockedProtocol> = Set(BlockedProtocol.defaultBlocked)
    @State private var edgeEnabled = false
    @State private var edgeRegion: EdgeRegion = .hk
    @State private var edgeHttpPort = "80"
    @State private var edgeHttpsPort = "443"

    @State private var saving = false
    @State private var validationError: String?

    var body: some View {
        NavigationStack {
            Form {
                if let validationError {
                    Section {
                        ErrorInlineBanner(validationError)
                    }
                }

                Section("基础信息") {
                    TextField("节点名称（必填）", text: $name)
                    Picker("角色", selection: $role) {
                        ForEach(NodeRole.allCases) { r in
                            Text(ConduitFormatters.roleLabel(r)).tag(r)
                        }
                    }
                    Picker("IP 协议栈", selection: $ipStack) {
                        ForEach(IpStack.allCases) { stack in
                            Text(stack.rawValue.uppercased()).tag(stack)
                        }
                    }
                    TextField("公网 IP", text: $publicIp).decimalOrIPInputModifiers()
                    TextField("内网 / IX 对等 IP", text: $privateIp).decimalOrIPInputModifiers()
                    TextField("国家代码（如 CN/HK/JP/SG/US）", text: $country).asciiInputModifiers()
                    TextField("地区描述（如 香港 / 东京）", text: $region)
                    TextField("线路标签（如 BGP / CN2）", text: $lineTag)
                    TextField("端口范围", text: $portRange).decimalOrIPInputModifiers()
                }

                if role.supportsBlockedProtocols {
                    Section("出站协议屏蔽") {
                        ForEach(BlockedProtocol.allCases) { proto in
                            Toggle(proto.rawValue.uppercased(), isOn: Binding(
                                get: { blockedProtocols.contains(proto) },
                                set: { enabled in
                                    if enabled { blockedProtocols.insert(proto) }
                                    else { blockedProtocols.remove(proto) }
                                }
                            ))
                        }
                    }
                }

                Section("流量配额") {
                    Picker("重置周期", selection: $quotaCycle) {
                        ForEach(TrafficQuotaCycle.allCases) { c in
                            Text(ConduitFormatters.trafficCycleLabel(c)).tag(c)
                        }
                    }
                    if quotaCycle != .unlimited {
                        TextField("限额 (GB)", text: $quotaLimitGB).numberInputModifiers()
                        Picker("统计方式", selection: $quotaCountMode) {
                            ForEach(TrafficCountMode.allCases) { m in
                                Text(ConduitFormatters.trafficCountModeLabel(m)).tag(m)
                            }
                        }
                        Stepper("重置日：每月 \(resetDay) 日", value: $resetDay, in: 1...28)
                        if quotaCycle == .yearly {
                            Stepper("重置月：\(resetMonth) 月", value: $resetMonth, in: 1...12)
                        }
                    }
                }

                Section("控制面代理（内网 / IX 无公网节点）") {
                    Toggle("启用控制代理", isOn: $isPoIntranet)
                    if isPoIntranet {
                        Picker("代理协议", selection: $proxyProtocol) {
                            Text("SOCKS5").tag(ProxyProtocol.socks5)
                            Text("HTTP").tag(ProxyProtocol.http)
                        }
                        TextField("代理主机", text: $proxyHost).asciiInputModifiers()
                        TextField("代理端口", text: $proxyPort).numberInputModifiers()
                        TextField("用户名（可选）", text: $proxyUsername).asciiInputModifiers()
                        SecureField("密码（可选）", text: $proxyPassword)
                    }
                }

                Section("边缘反代 (Native Edge)") {
                    Toggle("启用 Edge 反向代理", isOn: $edgeEnabled)
                    if edgeEnabled {
                        Picker("边缘区域", selection: $edgeRegion) {
                            ForEach(EdgeRegion.allCases) { r in
                                Text("\(r.label) (\(r.shortCode))").tag(r)
                            }
                        }
                        TextField("HTTP 端口", text: $edgeHttpPort).numberInputModifiers()
                        TextField("HTTPS 端口", text: $edgeHttpsPort).numberInputModifiers()
                    }
                }

                Section("安全与备注") {
                    Toggle("禁用远程终端与命令执行 (DISABLE_TERMINAL)", isOn: $disableTerminal)
                    TextField("备注", text: $remark, axis: .vertical)
                        .lineLimit(2...4)
                }
            }
            .navigationTitle(editing == nil ? "新增节点" : "编辑节点")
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

    private func populate() {
        guard let editing else { return }
        name = editing.name
        role = editing.role
        ipStack = editing.ipStack
        publicIp = editing.publicIp
        privateIp = editing.privateIp
        region = editing.region
        country = editing.country
        lineTag = editing.lineTag
        portRange = editing.portRange
        remark = editing.remark
        disableTerminal = editing.disableTerminal
        isPoIntranet = editing.isPoIntranet
        proxyProtocol = editing.proxyProtocol == .none ? .socks5 : editing.proxyProtocol
        proxyHost = editing.proxyHost
        proxyPort = editing.proxyPort.map(String.init) ?? ""
        proxyUsername = editing.proxyUsername
        proxyPassword = editing.proxyPassword
        quotaCycle = editing.trafficQuotaCycle
        if let bytes = editing.trafficLimitBytes {
            quotaLimitGB = String(format: "%.0f", Double(bytes) / 1_073_741_824.0)
        }
        quotaCountMode = editing.trafficCountMode
        resetDay = editing.trafficResetDay
        resetMonth = editing.trafficResetMonth
        blockedProtocols = Set(editing.blockedProtocols)
        edgeEnabled = editing.edgeEnabled
        edgeRegion = editing.edgeRegion ?? .hk
        edgeHttpPort = String(editing.edgeHttpPort)
        edgeHttpsPort = String(editing.edgeHttpsPort)
    }

    private func save() async {
        validationError = nil
        let trimmedName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedName.isEmpty else {
            validationError = "请输入节点名称"
            return
        }
        let limitBytes: Int64? = {
            guard quotaCycle != .unlimited, let gb = Double(quotaLimitGB), gb > 0 else { return nil }
            return Int64(gb * 1_073_741_824.0)
        }()
        let parsedProxyPort = Int(proxyPort.trimmingCharacters(in: .whitespaces))
        let httpPort = Int(edgeHttpPort) ?? 80
        let httpsPort = Int(edgeHttpsPort) ?? 443

        saving = true
        defer { saving = false }

        if let editing {
            var req = UpdateNodeRequest()
            req.name = trimmedName
            req.role = role
            req.ipStack = ipStack
            req.publicIp = publicIp.trimmingCharacters(in: .whitespaces)
            req.privateIp = privateIp.trimmingCharacters(in: .whitespaces)
            req.region = region.trimmingCharacters(in: .whitespaces)
            req.country = country.trimmingCharacters(in: .whitespaces).uppercased()
            req.lineTag = lineTag.trimmingCharacters(in: .whitespaces)
            req.portRange = portRange.trimmingCharacters(in: .whitespaces)
            req.remark = remark
            req.disableTerminal = disableTerminal
            req.isPoIntranet = isPoIntranet
            req.proxyProtocol = isPoIntranet ? proxyProtocol : .none
            req.proxyHost = proxyHost.trimmingCharacters(in: .whitespaces)
            req.proxyPort = isPoIntranet ? (parsedProxyPort.map { .value($0) } ?? .clear) : .clear
            req.proxyUsername = proxyUsername
            req.proxyPassword = proxyPassword
            req.trafficQuotaCycle = quotaCycle
            req.trafficLimitBytes = limitBytes.map { .value($0) } ?? .clear
            req.trafficCountMode = quotaCountMode
            req.trafficResetDay = resetDay
            req.trafficResetMonth = resetMonth
            if role.supportsBlockedProtocols {
                req.blockedProtocols = BlockedProtocol.allCases.filter { blockedProtocols.contains($0) }
            }
            req.edgeEnabled = edgeEnabled
            req.edgeRegion = edgeEnabled ? .value(edgeRegion) : .clear
            req.edgeHttpPort = httpPort
            req.edgeHttpsPort = httpsPort

            if await store.updateNode(id: editing.id, req) {
                dismiss()
            }
        } else {
            let req = CreateNodeRequest(
                name: trimmedName,
                role: role,
                ipStack: ipStack,
                publicIp: publicIp.trimmingCharacters(in: .whitespaces),
                privateIp: privateIp.trimmingCharacters(in: .whitespaces),
                region: region.trimmingCharacters(in: .whitespaces),
                country: country.trimmingCharacters(in: .whitespaces).isEmpty ? nil : country.trimmingCharacters(in: .whitespaces).uppercased(),
                lineTag: lineTag.trimmingCharacters(in: .whitespaces),
                portRange: portRange.trimmingCharacters(in: .whitespaces).isEmpty ? "10000-60000" : portRange.trimmingCharacters(in: .whitespaces),
                remark: remark,
                isPoIntranet: isPoIntranet,
                proxyProtocol: isPoIntranet ? proxyProtocol : .none,
                proxyHost: proxyHost.trimmingCharacters(in: .whitespaces),
                proxyPort: isPoIntranet ? parsedProxyPort : nil,
                proxyUsername: proxyUsername,
                proxyPassword: proxyPassword,
                disableTerminal: disableTerminal,
                trafficQuotaCycle: quotaCycle,
                trafficLimitBytes: limitBytes,
                trafficCountMode: quotaCountMode,
                trafficResetDay: resetDay,
                trafficResetMonth: resetMonth,
                blockedProtocols: role.supportsBlockedProtocols ? BlockedProtocol.allCases.filter { blockedProtocols.contains($0) } : nil,
                tcpTuning: .defaultFor(role: role),
                edgeEnabled: edgeEnabled,
                edgeRegion: edgeEnabled ? edgeRegion : nil,
                edgeHttpPort: httpPort,
                edgeHttpsPort: httpsPort
            )
            if await store.createNode(req) != nil {
                dismiss()
            }
        }
    }
}
