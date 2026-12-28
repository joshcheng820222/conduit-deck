import SwiftUI
import ConduitDeckKit

struct RuleDiagnosticsSheet: View {
    @Environment(\.dismiss) private var dismiss
    let results: [RuleDiagResponse]

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 12) {
                    ForEach(results) { diag in
                        RackCard(padding: 14) {
                            VStack(alignment: .leading, spacing: 10) {
                                HStack {
                                    StatusLED(tone: diag.overallOK ? .ok : .err, size: 7)
                                    Text(diag.ruleName)
                                        .font(.system(size: 14, weight: .semibold))
                                        .foregroundStyle(RackColors.textPrimary)
                                    Spacer()
                                    StatusPill(diag.overallOK ? "连通正常" : "存在异常", tone: diag.overallOK ? .ok : .err)
                                }

                                hopView(label: "INBOUND", hop: diag.inbound)
                                ForEach(diag.outbounds) { hop in
                                    hopView(label: "OUTBOUND #\(hop.hopIndex)", hop: hop)
                                }
                            }
                        }
                    }
                }
                .padding(16)
            }
            .background(RackColors.canvas)
            .navigationTitle("链路诊断结果")
            .inlineNavTitle()
            .toolbar {
                ToolbarItem(placement: .cancelPlatform) {
                    Button("关闭") { dismiss() }
                }
            }
        }
    }

    private func hopView(label: String, hop: RuleDiagHop) -> some View {
        TelemetryWell {
            VStack(alignment: .leading, spacing: 6) {
                HStack {
                    StatusLED(tone: hop.ok ? .ok : .err, size: 6)
                    Text("\(label) · \(hop.nodeName)")
                        .font(.system(size: 12, weight: .semibold, design: .monospaced))
                        .foregroundStyle(RackColors.textPrimary)
                    Spacer()
                    Text(hop.role.uppercased())
                        .font(.system(size: 9.5, design: .monospaced))
                        .foregroundStyle(RackColors.textMuted)
                }
                if let err = hop.error, !err.isEmpty {
                    Text(err)
                        .font(.system(size: 11.5))
                        .foregroundStyle(RackColors.errText)
                }
                ForEach(hop.results) { res in
                    HStack {
                        Text(res.target)
                            .font(.system(size: 11, design: .monospaced))
                            .foregroundStyle(RackColors.textSecondary)
                        Spacer()
                        if res.ok {
                            Text(res.latencyMs.map { "\($0) ms" } ?? "OK")
                                .font(.system(size: 11, weight: .semibold, design: .monospaced))
                                .foregroundStyle(RackColors.ok)
                        } else {
                            Text(res.error ?? "失败")
                                .font(.system(size: 11))
                                .foregroundStyle(RackColors.errText)
                                .lineLimit(1)
                        }
                    }
                }
            }
        }
    }
}
