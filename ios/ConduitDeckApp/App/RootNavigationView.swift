import SwiftUI
import ConduitDeckKit

enum AppSection: String, CaseIterable, Identifiable, Hashable {
    case overview
    case flow
    case nodes
    case rules
    case edge
    case lookingGlass
    case telegram
    case ixPairs
    case settings

    var id: String { rawValue }

    var title: String {
        switch self {
        case .overview: "总览"
        case .flow: "实时流量"
        case .nodes: "节点管理"
        case .rules: "专线规则"
        case .edge: "边缘反代"
        case .lookingGlass: "Looking Glass"
        case .telegram: "Telegram 通知"
        case .ixPairs: "IX 配对"
        case .settings: "设置"
        }
    }

    var systemImage: String {
        switch self {
        case .overview: "waveform.path.ecg"
        case .flow: "dot.radiowaves.left.and.right"
        case .nodes: "server.rack"
        case .rules: "arrow.triangle.branch"
        case .edge: "globe"
        case .lookingGlass: "safari"
        case .telegram: "paperplane"
        case .ixPairs: "link"
        case .settings: "gearshape"
        }
    }

    var code: String {
        switch self {
        case .overview: "01"
        case .flow: "02"
        case .nodes: "03"
        case .rules: "04"
        case .edge: "05"
        case .lookingGlass: "06"
        case .telegram: "07"
        case .ixPairs: "08"
        case .settings: "09"
        }
    }
}

enum PhoneTab: String, CaseIterable, Identifiable, Hashable {
    case overview
    case nodes
    case rules
    case edge
    case tools

    var id: String { rawValue }

    var title: String {
        switch self {
        case .overview: "总览"
        case .nodes: "节点"
        case .rules: "规则"
        case .edge: "边缘"
        case .tools: "工具"
        }
    }

    var systemImage: String {
        switch self {
        case .overview: "waveform.path.ecg"
        case .nodes: "server.rack"
        case .rules: "arrow.triangle.branch"
        case .edge: "globe"
        case .tools: "wrench.and.screwdriver"
        }
    }
}

struct RootNavigationView: View {
    @Environment(AppStore.self) private var store
    @Environment(\.horizontalSizeClass) private var sizeClass

    @State private var selectedTab: PhoneTab = .overview
    @State private var selectedSection: AppSection? = .overview

    var body: some View {
        ZStack(alignment: .top) {
            Group {
                if !store.isAuthenticated {
                    LoginView()
                } else if store.isLocked {
                    BiometricLockView()
                } else if sizeClass == .regular {
                    iPadShell
                } else {
                    iPhoneShell
                }
            }

            if !store.toasts.isEmpty {
                ToastOverlay(toasts: store.toasts)
                    .zIndex(999)
            }
        }
        .sheet(item: Binding(
            get: { store.rulePrefillToPresent },
            set: { store.rulePrefillToPresent = $0 }
        )) { prefill in
            RuleEditorSheet(editing: nil, prefill: prefill)
        }
    }

    private var iPhoneShell: some View {
        TabView(selection: $selectedTab) {
            NavigationStack {
                OverviewView(onOpenLiveTraffic: { selectedTab = .tools })
            }
            .tabItem { Label(PhoneTab.overview.title, systemImage: PhoneTab.overview.systemImage) }
            .tag(PhoneTab.overview)

            NavigationStack {
                NodesView()
            }
            .badge(store.offlineNodesCount > 0 ? store.offlineNodesCount : 0)
            .tabItem { Label(PhoneTab.nodes.title, systemImage: PhoneTab.nodes.systemImage) }
            .tag(PhoneTab.nodes)

            NavigationStack {
                RulesView()
            }
            .tabItem { Label(PhoneTab.rules.title, systemImage: PhoneTab.rules.systemImage) }
            .tag(PhoneTab.rules)

            NavigationStack {
                EdgeView()
            }
            .tabItem { Label(PhoneTab.edge.title, systemImage: PhoneTab.edge.systemImage) }
            .tag(PhoneTab.edge)

            NavigationStack {
                ToolsHubView()
            }
            .tabItem { Label(PhoneTab.tools.title, systemImage: PhoneTab.tools.systemImage) }
            .tag(PhoneTab.tools)
        }
    }

    private var iPadShell: some View {
        NavigationSplitView {
            List(selection: $selectedSection) {
                Section("Monitor · 监控") {
                    sidebarRow(.overview)
                    sidebarRow(.flow)
                }
                Section("Fabric · 资源") {
                    sidebarRow(.nodes)
                    sidebarRow(.rules)
                    sidebarRow(.edge)
                }
                Section("Tools · 工具") {
                    sidebarRow(.lookingGlass)
                    sidebarRow(.telegram)
                    sidebarRow(.ixPairs)
                    sidebarRow(.settings)
                }
            }
            .navigationTitle(store.siteSettings.siteTitle.isEmpty ? "ConduitDeck" : store.siteSettings.siteTitle)
            .safeAreaInset(edge: .bottom) {
                sidebarTelemetryFooter
            }
        } detail: {
            NavigationStack {
                switch selectedSection ?? .overview {
                case .overview:
                    OverviewView(onOpenLiveTraffic: { selectedSection = .flow })
                case .flow:
                    LiveTrafficView()
                case .nodes:
                    NodesView()
                case .rules:
                    RulesView()
                case .edge:
                    EdgeView()
                case .lookingGlass:
                    LookingGlassView()
                case .telegram:
                    TelegramView()
                case .ixPairs:
                    IxPairsView()
                case .settings:
                    SettingsView()
                }
            }
        }
    }

    private func sidebarRow(_ section: AppSection) -> some View {
        NavigationLink(value: section) {
            HStack(spacing: 10) {
                Image(systemName: section.systemImage)
                    .frame(width: 20)
                Text(section.title)
                Spacer()
                if section == .nodes && store.offlineNodesCount > 0 {
                    StatusPill("\(store.offlineNodesCount)", tone: .err, showDot: true)
                } else {
                    Text(section.code)
                        .font(.system(size: 10, design: .monospaced))
                        .foregroundStyle(RackColors.textFaint)
                }
            }
        }
    }

    private var sidebarTelemetryFooter: some View {
        let down = ConduitFormatters.splitRate(store.liveTraffic?.totalDownloadBps ?? 0)
        let up = ConduitFormatters.splitRate(store.liveTraffic?.totalUploadBps ?? 0)
        let active = ((store.liveTraffic?.totalDownloadBps ?? 0) + (store.liveTraffic?.totalUploadBps ?? 0)) > 0
        return TelemetryWell {
            HStack(spacing: 10) {
                StatusLED(tone: active ? .ok : .idle, size: 6, pulse: active)
                Text("↓ \(down.value) \(down.unit)")
                    .font(.system(size: 11, weight: .semibold, design: .monospaced))
                    .monospacedDigit()
                    .foregroundStyle(RackColors.ok)
                Text("↑ \(up.value) \(up.unit)")
                    .font(.system(size: 11, weight: .semibold, design: .monospaced))
                    .monospacedDigit()
                    .foregroundStyle(RackColors.accent)
                Spacer()
            }
        }
        .padding(.horizontal, 12)
        .padding(.bottom, 10)
    }
}

struct BiometricLockView: View {
    @Environment(AppStore.self) private var store

    var body: some View {
        ZStack {
            RackColors.canvas.ignoresSafeArea()
            RackCard(padding: 28) {
                VStack(spacing: 16) {
                    Image(systemName: "lock.shield")
                        .font(.system(size: 40, weight: .light))
                        .foregroundStyle(RackColors.accent)
                    Text("控制台已锁定")
                        .font(.system(size: 19, weight: .semibold))
                        .foregroundStyle(RackColors.textPrimary)
                    Text("使用 \(BiometricAuth.biometryLabel()) 验证以继续管理节点与转发规则")
                        .font(.system(size: 13))
                        .foregroundStyle(RackColors.textSecondary)
                        .multilineTextAlignment(.center)
                    Button {
                        Task { await store.unlockWithBiometrics() }
                    } label: {
                        Label("使用 \(BiometricAuth.biometryLabel()) 解锁", systemImage: "faceid")
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(RackColors.accent)

                    Button("切换账号或退出") {
                        store.signOut()
                    }
                    .font(.system(size: 13))
                    .foregroundStyle(RackColors.textMuted)
                }
                .frame(maxWidth: 320)
            }
            .padding(24)
        }
        .task {
            await store.unlockWithBiometrics()
        }
    }
}
