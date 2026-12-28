import SwiftUI

@main
struct ConduitDeckApp: App {
    @State private var store = AppStore()
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
        WindowGroup {
            RootNavigationView()
                .environment(store)
                .preferredColorScheme(store.themeMode.colorScheme)
                .tint(RackColors.accent)
        }
        .onChange(of: scenePhase) { _, phase in
            switch phase {
            case .active:
                if store.isAuthenticated && !store.isLocked {
                    store.startPolling()
                }
            case .background:
                store.lockIfNeededOnBackground()
            case .inactive:
                break
            @unknown default:
                break
            }
        }
    }
}
