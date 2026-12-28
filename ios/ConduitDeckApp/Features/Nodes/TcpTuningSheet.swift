import SwiftUI
import ConduitDeckKit

struct TcpTuningSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss

    let node: NodeView

    @State private var qdisc = "fq"
    @State private var cc = "bbr"
    @State private var bufferProfile: TcpBufferProfile = .balanced
    @State private var applying = false
    @State private var resultMessage: String?
    @State private var resultOK: Bool?

    private let qdiscOptions = ["fq", "fq_codel", "cake", "pfifo_fast", "keep"]
    private let commonCCs = ["bbr", "cubic", "reno", "bbr2", "bbr3", "hybla", "keep"]

    private var ccOptions: [String] {
        var list = node.tcpState?.availableCc ?? []
        for item in commonCCs where !list.contains(item) {
            list.append(item)
        }
        return list
    }

    var body: some View {
        NavigationStack {
            Form {
                if let state = node.tcpState {
                    Section("当前内核状态") {
                        LabeledContent("qdisc", value: state.qdisc.isEmpty ? "—" : state.qdisc)
                        LabeledContent("拥塞控制", value: state.congestionControl + (state.bbrV3 ? " (BBRv3)" : ""))
                        LabeledContent("rmem_max", value: ConduitFormatters.formatTcpBufferBytes(state.rmemMax))
                        LabeledContent("wmem_max", value: ConduitFormatters.formatTcpBufferBytes(state.wmemMax))
                        if !state.kernelVersion.isEmpty {
                            LabeledContent("内核版本", value: state.kernelVersion)
                        }
                    }
                }

                Section("应用调优配置") {
                    Picker("队列调度器 (qdisc)", selection: $qdisc) {
                        ForEach(qdiscOptions, id: \.self) { opt in
                            Text(opt).tag(opt)
                        }
                    }
                    Picker("拥塞控制算法", selection: $cc) {
                        ForEach(ccOptions, id: \.self) { opt in
                            Text(opt).tag(opt)
                        }
                    }
                    Picker("TCP 缓冲预设", selection: $bufferProfile) {
                        Text("中转均衡 (16 MB)").tag(TcpBufferProfile.balanced)
                        Text("跨洋高 BDP (32 MB)").tag(TcpBufferProfile.highBdp)
                        Text("超大带宽 (64 MB)").tag(TcpBufferProfile.ultra)
                        Text("保持系统现状").tag(TcpBufferProfile.keep)
                    }
                }

                if let resultMessage {
                    Section {
                        HStack(spacing: 8) {
                            StatusLED(tone: resultOK == true ? .ok : .err, size: 6)
                            Text(resultMessage)
                                .font(.system(size: 12.5))
                                .foregroundStyle(resultOK == true ? RackColors.okText : RackColors.errText)
                        }
                    }
                }

                Section {
                    Button {
                        Task { await apply() }
                    } label: {
                        HStack {
                            Spacer()
                            if applying { ProgressView().padding(.trailing, 4) }
                            Text(applying ? "正在下发…" : "立即应用到节点")
                                .fontWeight(.semibold)
                            Spacer()
                        }
                    }
                    .disabled(applying || !node.online)
                }
            }
            .navigationTitle("TCP 调优")
            .inlineNavTitle()
            .toolbar {
                ToolbarItem(placement: .cancelPlatform) {
                    Button("关闭") { dismiss() }
                }
            }
            .onAppear {
                let desired = node.tcpTuning ?? .defaultFor(role: node.role)
                qdisc = desired.qdisc
                cc = desired.congestionControl
                bufferProfile = desired.bufferProfile
            }
        }
    }

    private func apply() async {
        guard let client = store.apiClient else { return }
        applying = true
        resultMessage = nil
        defer { applying = false }
        do {
            let cfg = TcpTuningConfig(qdisc: qdisc, congestionControl: cc, bufferProfile: bufferProfile)
            let res = try await client.applyNodeTcpTuning(id: node.id, tuning: cfg)
            resultOK = res.ok
            resultMessage = res.message
            await store.fetchOverview(silent: true)
            if res.ok {
                store.notify("TCP 调优已应用")
            }
        } catch {
            resultOK = false
            resultMessage = error.localizedDescription
            store.handleError(error)
        }
    }
}
