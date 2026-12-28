import SwiftUI
import ConduitDeckKit

struct EdgeSiteEditorSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss

    let editing: EdgeSiteView?

    @State private var name = ""
    @State private var enabled = true
    @State private var domainsText = ""
    @State private var selectedRegions: Set<EdgeRegion> = [.hk]
    @State private var originUrl = ""
    @State private var originHostHeader = ""
    @State private var preserveHost = false
    @State private var originInsecureTls = false
    @State private var enableHttps = true
    @State private var forceHttps = true
    @State private var enableWebsocket = true
    @State private var dnsSyncEnabled = false
    @State private var selectedCertId: Int64 = 0
    @State private var remark = ""

    @State private var wafEnabled = false
    @State private var wafMode: EdgeWafMode = .block
    @State private var rateLimitEnabled = false
    @State private var rateLimitRps = "20"
    @State private var rateLimitBurst = "40"
    @State private var rateLimitBanSecs = "60"
    @State private var blockSensitivePaths = false
    @State private var blockSqliXss = false
    @State private var blockBadUa = false
    @State private var powEnabled = false
    @State private var powDifficulty = 4
    @State private var ipWhitelistText = ""
    @State private var ipBlacklistText = ""

    @State private var saving = false
    @State private var validationError: String?

    var body: some View {
        NavigationStack {
            Form {
                if let validationError {
                    Section { ErrorInlineBanner(validationError) }
                }

                Section("站点信息") {
                    TextField("站点名称（必填）", text: $name)
                    Toggle("启用站点", isOn: $enabled)
                    TextField("域名（每行或逗号分隔）", text: $domainsText, axis: .vertical)
                        .lineLimit(2...4)
                        .asciiInputModifiers()
                    TextField("源站 URL（如 http://127.0.0.1:8787）", text: $originUrl)
                        .urlInputModifiers()
                    TextField("Origin Host / SNI 覆盖（可选）", text: $originHostHeader)
                        .asciiInputModifiers()
                    Toggle("透传客户端 Host", isOn: $preserveHost)
                    Toggle("忽略源站 TLS 证书校验", isOn: $originInsecureTls)
                }

                Section("调度区域") {
                    ForEach(EdgeRegion.allCases) { region in
                        Toggle("\(region.label) (\(region.shortCode))", isOn: Binding(
                            get: { selectedRegions.contains(region) },
                            set: { on in
                                if on { selectedRegions.insert(region) }
                                else { selectedRegions.remove(region) }
                            }
                        ))
                    }
                }

                Section("HTTPS 与协议") {
                    Toggle("启用 HTTPS", isOn: $enableHttps)
                    Toggle("HTTP 强制跳转 HTTPS", isOn: $forceHttps)
                    Toggle("启用 WebSocket", isOn: $enableWebsocket)
                    Toggle("启用 Cloudflare DNS 自动同步", isOn: $dnsSyncEnabled)
                    Picker("TLS 证书", selection: $selectedCertId) {
                        Text("自动匹配").tag(Int64(0))
                        ForEach(store.edgeOverview?.certs ?? []) { cert in
                            Text(cert.domain).tag(cert.id)
                        }
                    }
                }

                Section("内置 WAF 防护") {
                    Toggle("启用 WAF", isOn: $wafEnabled)
                    if wafEnabled {
                        Picker("动作模式", selection: $wafMode) {
                            Text("拦截 (Block)").tag(EdgeWafMode.block)
                            Text("仅观察 (Observe)").tag(EdgeWafMode.observe)
                        }
                        Toggle("启用速率限制", isOn: $rateLimitEnabled)
                        if rateLimitEnabled {
                            TextField("RPS 阈值", text: $rateLimitRps).numberInputModifiers()
                            TextField("Burst 突发", text: $rateLimitBurst).numberInputModifiers()
                            TextField("封禁时长 (秒)", text: $rateLimitBanSecs).numberInputModifiers()
                        }
                        Toggle("拦截敏感路径 (.env / .git 等)", isOn: $blockSensitivePaths)
                        Toggle("拦截 SQLi / XSS / 路径穿越", isOn: $blockSqliXss)
                        Toggle("拦截恶意 User-Agent", isOn: $blockBadUa)
                        Toggle("启用 PoW 人机挑战", isOn: $powEnabled)
                        if powEnabled {
                            Stepper("PoW 难度：\(powDifficulty)", value: $powDifficulty, in: 1...6)
                        }
                        TextField("IP 白名单（逗号/换行分隔）", text: $ipWhitelistText, axis: .vertical)
                            .lineLimit(2...3)
                            .asciiInputModifiers()
                        TextField("IP 黑名单（逗号/换行分隔）", text: $ipBlacklistText, axis: .vertical)
                            .lineLimit(2...3)
                            .asciiInputModifiers()
                    }
                }

                Section("备注") {
                    TextField("备注", text: $remark, axis: .vertical).lineLimit(2...4)
                }
            }
            .navigationTitle(editing == nil ? "新建边缘站点" : "编辑边缘站点")
            .inlineNavTitle()
            .toolbar {
                ToolbarItem(placement: .cancelPlatform) { Button("取消") { dismiss() } }
                ToolbarItem(placement: .confirmPlatform) {
                    Button(saving ? "保存中…" : "保存") { Task { await save() } }
                        .disabled(saving)
                }
            }
            .onAppear(perform: populate)
        }
    }

    private func splitList(_ raw: String) -> [String] {
        raw.components(separatedBy: CharacterSet(charactersIn: ",\n "))
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
    }

    private func populate() {
        guard let editing else { return }
        name = editing.name
        enabled = editing.enabled
        domainsText = editing.domains.joined(separator: "\n")
        selectedRegions = Set(editing.regions)
        originUrl = editing.originUrl
        originHostHeader = editing.originHostHeader
        preserveHost = editing.preserveHost
        originInsecureTls = editing.originInsecureTls
        enableHttps = editing.enableHttps
        forceHttps = editing.forceHttps
        enableWebsocket = editing.enableWebsocket
        dnsSyncEnabled = editing.dnsSyncEnabled
        selectedCertId = editing.certId ?? 0
        remark = editing.remark

        let w = editing.wafConfig
        wafEnabled = w.enabled
        wafMode = w.mode
        rateLimitEnabled = w.rateLimitEnabled
        rateLimitRps = String(w.rateLimitRps)
        rateLimitBurst = String(w.rateLimitBurst)
        rateLimitBanSecs = String(w.rateLimitBanSecs)
        blockSensitivePaths = w.blockSensitivePaths
        blockSqliXss = w.blockSqliXssTraversal
        blockBadUa = w.blockBadUa
        powEnabled = w.powEnabled
        powDifficulty = w.powDifficulty
        ipWhitelistText = w.ipWhitelist.joined(separator: "\n")
        ipBlacklistText = w.ipBlacklist.joined(separator: "\n")
    }

    private func save() async {
        validationError = nil
        let domains = splitList(domainsText)
        guard !name.trimmingCharacters(in: .whitespaces).isEmpty else {
            validationError = "请输入站点名称"
            return
        }
        guard !domains.isEmpty else {
            validationError = "请至少输入一个域名"
            return
        }
        guard !selectedRegions.isEmpty else {
            validationError = "请至少选择一个调度区域"
            return
        }
        guard !originUrl.trimmingCharacters(in: .whitespaces).isEmpty else {
            validationError = "请输入源站 URL"
            return
        }

        let waf = EdgeWafConfig(
            enabled: wafEnabled,
            mode: wafMode,
            rateLimitEnabled: rateLimitEnabled,
            rateLimitRps: Int(rateLimitRps) ?? 20,
            rateLimitBurst: Int(rateLimitBurst) ?? 40,
            rateLimitBanSecs: Int(rateLimitBanSecs) ?? 60,
            ipWhitelist: splitList(ipWhitelistText),
            ipBlacklist: splitList(ipBlacklistText),
            blockSensitivePaths: blockSensitivePaths,
            blockSqliXssTraversal: blockSqliXss,
            blockBadUa: blockBadUa,
            powEnabled: powEnabled,
            powDifficulty: powDifficulty
        )

        let payload = CreateEdgeSiteRequest(
            name: name.trimmingCharacters(in: .whitespaces),
            enabled: enabled,
            domains: domains,
            regions: EdgeRegion.allCases.filter { selectedRegions.contains($0) },
            originUrl: originUrl.trimmingCharacters(in: .whitespaces),
            originHostHeader: originHostHeader.trimmingCharacters(in: .whitespaces),
            preserveHost: preserveHost,
            originInsecureTls: originInsecureTls,
            enableHttps: enableHttps,
            forceHttps: forceHttps,
            enableWebsocket: enableWebsocket,
            dnsSyncEnabled: dnsSyncEnabled,
            certId: selectedCertId > 0 ? selectedCertId : nil,
            wafConfig: waf,
            remark: remark
        )

        saving = true
        defer { saving = false }
        if await store.saveEdgeSite(id: editing?.id, payload: payload) {
            dismiss()
        }
    }
}
