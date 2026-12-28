import SwiftUI
import ConduitDeckKit

struct ToolsHubView: View {
    @Environment(AppStore.self) private var store

    var body: some View {
        List {
            Section("Monitor · 实时遥测") {
                NavigationLink(destination: LiveTrafficView()) {
                    Label("实时流量与内核 Mesh", systemImage: "dot.radiowaves.left.and.right")
                }
            }
            Section("Tools · 诊断与通知") {
                NavigationLink(destination: LookingGlassView()) {
                    Label("Looking Glass 探测", systemImage: "safari")
                }
                NavigationLink(destination: IxPairsView()) {
                    Label("IX 节点配对管理", systemImage: "link")
                }
                NavigationLink(destination: TelegramView()) {
                    Label("Telegram 通知告警", systemImage: "paperplane")
                }
            }
            Section("System · 控制面") {
                NavigationLink(destination: SettingsView()) {
                    Label("面板设置与多面板切换", systemImage: "gearshape")
                }
            }
            Section {
                HStack {
                    Text("当前面板")
                        .foregroundStyle(RackColors.textMuted)
                    Spacer()
                    Text(store.activeProfile?.name ?? "—")
                        .font(.system(size: 13, weight: .medium, design: .monospaced))
                }
            }
        }
        .rackListStyle()
        .navigationTitle("工具")
    }
}
