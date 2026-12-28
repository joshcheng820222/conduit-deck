import SwiftUI
import ConduitDeckKit

struct LandingProtocolsSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss

    let node: NodeView

    @State private var state: LandingNodeStateResponse?
    @State private var loading = false
    @State private var busy = false
    @State private var deployKind: LandingProtocolKind = .ss
    @State private var deployPort = ""
    @State private var deploySsCipher = "2022-blake3-aes-256-gcm"
    @State private var deploySnellVersion = 6
    @State private var deploySni = ""
    @State private var newWgPeerName = ""

    private let ssCiphers = [
        "2022-blake3-aes-256-gcm",
        "2022-blake3-aes-128-gcm",
        "2022-blake3-chacha20-poly1305",
        "aes-256-gcm",
        "chacha20-ietf-poly1305",
    ]

    var body: some View {
        NavigationStack {
            List {
                if loading && state == nil {
                    Section {
                        HStack {
                            Spacer()
                            ProgressView("正在检查节点落地协议…")
                            Spacer()
                        }
                    }
                } else if let err = state?.error, !err.isEmpty {
                    Section { ErrorInlineBanner(err) }
                }

                if let protocols = state?.protocols, !protocols.isEmpty {
                    Section("已检测协议") {
                        ForEach(protocols) { proto in
                            protocolRow(proto)
                        }
                    }
                }

                Section("部署 / 重装单个协议") {
                    Picker("协议", selection: $deployKind) {
                        ForEach(LandingProtocolKind.allCases) { kind in
                            Text(kind.displayName).tag(kind)
                        }
                    }
                    TextField("端口（留空使用默认 \(deployKind.defaultPort)）", text: $deployPort)
                        .numberInputModifiers()
                    if deployKind == .ss {
                        Picker("加密方式", selection: $deploySsCipher) {
                            ForEach(ssCiphers, id: \.self) { Text($0).tag($0) }
                        }
                    } else if deployKind == .snell {
                        Picker("Snell 版本", selection: $deploySnellVersion) {
                            Text("v6").tag(6)
                            Text("v5").tag(5)
                        }
                    } else if deployKind == .anytls {
                        TextField("SNI 域名（可选）", text: $deploySni).asciiInputModifiers()
                    }
                    Button {
                        Task { await deploySelected() }
                    } label: {
                        HStack {
                            Spacer()
                            Text(busy ? "执行中…" : "下发部署")
                                .fontWeight(.semibold)
                            Spacer()
                        }
                    }
                    .disabled(busy || !node.online)
                }

                if let wg = state?.protocols.first(where: { $0.protocol == .wg && $0.installed }) {
                    Section("WireGuard Peers") {
                        HStack {
                            TextField("新 Peer 名称", text: $newWgPeerName).asciiInputModifiers()
                            Button("添加") {
                                Task { await addWgPeer() }
                            }
                            .disabled(busy)
                        }
                        ForEach(wg.wgPeers) { peer in
                            VStack(alignment: .leading, spacing: 4) {
                                HStack {
                                    Text(peer.name)
                                        .font(.system(size: 13, weight: .semibold, design: .monospaced))
                                    Spacer()
                                    Text(peer.ipv4)
                                        .font(.system(size: 11, design: .monospaced))
                                        .foregroundStyle(RackColors.textMuted)
                                }
                                HStack(spacing: 12) {
                                    Button("复制配置") {
                                        PlatformClipboard.copy(peer.clientConf)
                                        store.notify("已复制 \(peer.name) WireGuard 配置")
                                    }
                                    .font(.system(size: 12))
                                    Button("删除", role: .destructive) {
                                        Task { await delWgPeer(peer.name) }
                                    }
                                    .font(.system(size: 12))
                                }
                            }
                            .padding(.vertical, 2)
                        }
                    }
                }
            }
            .navigationTitle("落地协议 · \(node.name)")
            .inlineNavTitle()
            .toolbar {
                ToolbarItem(placement: .cancelPlatform) {
                    Button("关闭") { dismiss() }
                }
                ToolbarItem(placement: .trailingPlatform) {
                    Button {
                        Task { await loadState() }
                    } label: {
                        Image(systemName: "arrow.clockwise")
                    }
                    .disabled(loading || busy)
                }
            }
            .task { await loadState() }
        }
    }

    private func protocolRow(_ proto: LandingProtocolDetail) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                StatusLED(tone: proto.running ? .ok : (proto.installed ? .warn : .idle), size: 7)
                Text(proto.protocol.displayName)
                    .font(.system(size: 14, weight: .semibold))
                if proto.port > 0 {
                    StatusPill(":\(proto.port)", tone: .idle)
                }
                Spacer()
                Text(proto.installed ? (proto.running ? "运行中" : "已停止") : "未安装")
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(RackColors.textMuted)
            }
            if !proto.detail.isEmpty {
                Text(proto.detail)
                    .font(.system(size: 11.5))
                    .foregroundStyle(RackColors.textSecondary)
            }
            if proto.installed {
                HStack(spacing: 8) {
                    Button(proto.running ? "重启" : "启动") {
                        Task { await controlService(proto.protocol, op: proto.running ? .restart : .start) }
                    }
                    .buttonStyle(.bordered)
                    if proto.running {
                        Button("停止") {
                            Task { await controlService(proto.protocol, op: .stop) }
                        }
                        .buttonStyle(.bordered)
                    }
                    if proto.protocol == .anytls {
                        Button("续签证书") {
                            Task { await renewAnytls() }
                        }
                        .buttonStyle(.bordered)
                    }
                    Spacer()
                    Button("卸载", role: .destructive) {
                        Task { await uninstall(proto.protocol) }
                    }
                    .buttonStyle(.bordered)
                }
                .font(.system(size: 11.5))
                .disabled(busy)
            }
        }
        .padding(.vertical, 4)
    }

    private func loadState() async {
        guard let client = store.apiClient else { return }
        loading = true
        defer { loading = false }
        do {
            state = try await client.getNodeLanding(id: node.id)
        } catch {
            store.handleError(error)
        }
    }

    private func deploySelected() async {
        guard let client = store.apiClient else { return }
        busy = true
        defer { busy = false }
        let spec = LandingProtocolDeploySpec(
            protocol: deployKind,
            port: Int(deployPort.trimmingCharacters(in: .whitespaces)),
            ssCipher: deployKind == .ss ? deploySsCipher : nil,
            snellVersion: deployKind == .snell ? deploySnellVersion : nil,
            sni: deployKind == .anytls && !deploySni.isEmpty ? deploySni.trimmingCharacters(in: .whitespaces) : nil
        )
        do {
            let res = try await client.deployNodeLanding(id: node.id, specs: [spec])
            store.notify(res.message.isEmpty ? "部署完成" : res.message, isError: !res.ok)
            await loadState()
            await store.fetchOverview(silent: true)
        } catch {
            store.handleError(error)
        }
    }

    private func controlService(_ kind: LandingProtocolKind, op: LandingServiceOp) async {
        guard let client = store.apiClient else { return }
        busy = true
        defer { busy = false }
        do {
            let res = try await client.controlNodeLandingService(id: node.id, protocol: kind, op: op)
            store.notify(res.message.isEmpty ? "操作已完成" : res.message, isError: !res.ok)
            await loadState()
        } catch {
            store.handleError(error)
        }
    }

    private func uninstall(_ kind: LandingProtocolKind) async {
        guard let client = store.apiClient else { return }
        busy = true
        defer { busy = false }
        do {
            let res = try await client.uninstallNodeLanding(id: node.id, protocol: kind)
            store.notify(res.message.isEmpty ? "已卸载" : res.message, isError: !res.ok)
            await loadState()
        } catch {
            store.handleError(error)
        }
    }

    private func renewAnytls() async {
        guard let client = store.apiClient else { return }
        busy = true
        defer { busy = false }
        do {
            let res = try await client.renewNodeAnytlsCert(id: node.id)
            store.notify(res.message.isEmpty ? "证书已续期" : res.message, isError: !res.ok)
            await loadState()
        } catch {
            store.handleError(error)
        }
    }

    private func addWgPeer() async {
        guard let client = store.apiClient else { return }
        busy = true
        defer { busy = false }
        let name = newWgPeerName.trimmingCharacters(in: .whitespaces)
        do {
            let res = try await client.addNodeLandingWgPeer(id: node.id, peerName: name.isEmpty ? nil : name)
            store.notify(res.message.isEmpty ? "Peer 已添加" : res.message, isError: !res.ok)
            newWgPeerName = ""
            await loadState()
        } catch {
            store.handleError(error)
        }
    }

    private func delWgPeer(_ name: String) async {
        guard let client = store.apiClient else { return }
        busy = true
        defer { busy = false }
        do {
            let res = try await client.deleteNodeLandingWgPeer(id: node.id, peerName: name)
            store.notify(res.message.isEmpty ? "Peer 已删除" : res.message, isError: !res.ok)
            await loadState()
        } catch {
            store.handleError(error)
        }
    }
}
