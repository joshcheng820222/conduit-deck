import Foundation
import SwiftUI
import Observation
import ConduitDeckKit

@Observable
@MainActor
public final class AppStore {
    // MARK: - Persisted Preferences
    private enum Keys {
        static let profiles = "cd_profiles_v1"
        static let activeProfileId = "cd_active_profile_id_v1"
        static let themeMode = "cd_theme_mode_v1"
        static let biometricLock = "cd_biometric_lock_v1"
    }

    public var profiles: [PanelProfile] = []
    public var activeProfileId: UUID?
    public var themeMode: AppThemeMode = .system {
        didSet { UserDefaults.standard.set(themeMode.rawValue, forKey: Keys.themeMode) }
    }
    public var biometricLockEnabled: Bool = false {
        didSet { UserDefaults.standard.set(biometricLockEnabled, forKey: Keys.biometricLock) }
    }

    // MARK: - Auth & Lifecycle State
    public var isAuthenticated: Bool = false
    public var isLocked: Bool = false
    public var authError: String?
    public var isLoggingIn: Bool = false

    // MARK: - Navigation & Cross-Screen Triggers
    public var rulePrefillToPresent: RulePrefill?

    // MARK: - Server Data
    public var siteSettings: SiteSettingsView = SiteSettingsView()
    public var overview: OverviewResponse?
    public var liveTraffic: LiveTrafficResponse?
    public var liveMesh: LiveMeshSnapshotResponse?
    public var trafficHistory: [TrafficHistoryPoint] = []
    public var edgeOverview: EdgeOverviewResponse?
    public var wafEvents: [EdgeWafEvent] = []
    public var telegramSettings: TelegramSettingsView?
    public var acmeSettings: AcmeSettingsView?
    public var mcpSettings: McpSettingsView?
    public var ixPairs: [IxNodePair] = []

    // MARK: - UI Feedback
    public var isLoadingOverview: Bool = false
    public var lastSyncDate: Date?
    public var toasts: [RackToastMessage] = []

    private var client: ConduitDeckAPIClient?
    private var pollingTask: Task<Void, Never>?
    private var meshPollEnabled: Bool = false
    private let maxHistoryPoints = 60

    public init() {
        loadPreferences()
        restoreActiveSession()
    }

    public var activeProfile: PanelProfile? {
        profiles.first(where: { $0.id == activeProfileId })
    }

    public var activePanelOrigin: String {
        activeProfile?.normalizedURL?.absoluteString ?? ""
    }

    public var nodes: [NodeView] { overview?.nodes ?? [] }
    public var rules: [ForwardRule] { overview?.rules ?? [] }
    public var offlineNodesCount: Int { nodes.filter { !$0.online }.count }

    public var apiClient: ConduitDeckAPIClient? { client }

    // MARK: - Toast Helper

    public func notify(_ text: String, isError: Bool = false) {
        let toast = RackToastMessage(isError: isError, text: text)
        withAnimation(.spring(duration: 0.28)) {
            toasts.append(toast)
        }
        if isError {
            PlatformHaptics.error()
        } else {
            PlatformHaptics.success()
        }
        Task {
            try? await Task.sleep(for: .seconds(3.0))
            withAnimation(.easeOut(duration: 0.22)) {
                toasts.removeAll { $0.id == toast.id }
            }
        }
    }

    // MARK: - Persistence & Session

    private func loadPreferences() {
        let defaults = UserDefaults.standard
        if let rawTheme = defaults.string(forKey: Keys.themeMode),
           let parsed = AppThemeMode(rawValue: rawTheme) {
            themeMode = parsed
        }
        biometricLockEnabled = defaults.bool(forKey: Keys.biometricLock)
        if let data = defaults.data(forKey: Keys.profiles),
           let decoded = try? JSONDecoder().decode([PanelProfile].self, from: data) {
            profiles = decoded
        }
        if let idStr = defaults.string(forKey: Keys.activeProfileId),
           let id = UUID(uuidString: idStr) {
            activeProfileId = id
        } else {
            activeProfileId = profiles.first?.id
        }
    }

    private func persistProfiles() {
        let defaults = UserDefaults.standard
        if let data = try? JSONEncoder().encode(profiles) {
            defaults.set(data, forKey: Keys.profiles)
        }
        defaults.set(activeProfileId?.uuidString, forKey: Keys.activeProfileId)
    }

    private func restoreActiveSession() {
        guard let profile = activeProfile,
              let url = profile.normalizedURL,
              let token = KeychainStore.read(account: KeychainStore.tokenAccount(for: profile.id)),
              !token.isEmpty else {
            return
        }
        client = ConduitDeckAPIClient(baseURL: url, token: token)
        isAuthenticated = true
        isLocked = biometricLockEnabled
        if !isLocked {
            Task { await refreshAllInitial() }
        }
    }

    public func testHealth(rawURL: String) async -> Result<Bool, Error> {
        guard let url = PanelURLNormalizer.normalize(rawURL) else {
            return .failure(ConduitDeckAPIError.invalidURL(rawURL))
        }
        let tempClient = ConduitDeckAPIClient(baseURL: url)
        do {
            let resp = try await tempClient.health()
            return .success(resp.ok)
        } catch {
            return .failure(error)
        }
    }

    public func login(profileName: String, rawURL: String, password: String, savePassword: Bool) async {
        authError = nil
        guard let url = PanelURLNormalizer.normalize(rawURL) else {
            authError = "请输入有效的面板 URL（例如 https://relay.example.com）"
            return
        }
        guard !password.isEmpty else {
            authError = "请输入管理员密码"
            return
        }

        isLoggingIn = true
        defer { isLoggingIn = false }

        let tempClient = ConduitDeckAPIClient(baseURL: url)
        do {
            let resp = try await tempClient.login(password: password)
            await tempClient.setToken(resp.token)

            let resolvedName = profileName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                ? (url.host ?? "ConduitDeck")
                : profileName.trimmingCharacters(in: .whitespacesAndNewlines)

            let targetProfile: PanelProfile
            if let existingIdx = profiles.firstIndex(where: { $0.normalizedURL == url }) {
                profiles[existingIdx].name = resolvedName
                profiles[existingIdx].baseURLString = url.absoluteString
                targetProfile = profiles[existingIdx]
            } else {
                targetProfile = PanelProfile(name: resolvedName, baseURLString: url.absoluteString)
                profiles.append(targetProfile)
            }

            activeProfileId = targetProfile.id
            persistProfiles()
            KeychainStore.save(account: KeychainStore.tokenAccount(for: targetProfile.id), value: resp.token)
            if savePassword {
                KeychainStore.save(account: KeychainStore.passwordAccount(for: targetProfile.id), value: password)
            } else {
                KeychainStore.delete(account: KeychainStore.passwordAccount(for: targetProfile.id))
            }

            client = tempClient
            isAuthenticated = true
            isLocked = false
            await refreshAllInitial()
            startPolling()
            notify("已连接 \(targetProfile.name)")
        } catch {
            authError = error.localizedDescription
        }
    }

    public func savedPassword(for profile: PanelProfile) -> String {
        KeychainStore.read(account: KeychainStore.passwordAccount(for: profile.id)) ?? ""
    }

    public func switchProfile(_ profile: PanelProfile) async {
        guard let url = profile.normalizedURL else {
            notify("该配置 URL 无效", isError: true)
            return
        }
        activeProfileId = profile.id
        persistProfiles()
        resetCachedData()

        if let token = KeychainStore.read(account: KeychainStore.tokenAccount(for: profile.id)), !token.isEmpty {
            client = ConduitDeckAPIClient(baseURL: url, token: token)
            isAuthenticated = true
            await refreshAllInitial()
            startPolling()
            notify("已切换到 \(profile.name)")
        } else {
            client = nil
            isAuthenticated = false
        }
    }

    public func deleteProfile(_ profile: PanelProfile) {
        KeychainStore.delete(account: KeychainStore.tokenAccount(for: profile.id))
        KeychainStore.delete(account: KeychainStore.passwordAccount(for: profile.id))
        profiles.removeAll { $0.id == profile.id }
        if activeProfileId == profile.id {
            activeProfileId = profiles.first?.id
            signOut()
        }
        persistProfiles()
    }

    public func signOut() {
        stopPolling()
        if let id = activeProfileId {
            KeychainStore.delete(account: KeychainStore.tokenAccount(for: id))
        }
        client = nil
        isAuthenticated = false
        isLocked = false
        resetCachedData()
    }

    private func resetCachedData() {
        overview = nil
        liveTraffic = nil
        liveMesh = nil
        trafficHistory = []
        edgeOverview = nil
        wafEvents = []
        telegramSettings = nil
        acmeSettings = nil
        mcpSettings = nil
        ixPairs = []
        lastSyncDate = nil
    }

    public func lockIfNeededOnBackground() {
        stopPolling()
        if isAuthenticated && biometricLockEnabled {
            isLocked = true
        }
    }

    public func unlockWithBiometrics() async {
        let ok = await BiometricAuth.authenticate()
        if ok {
            isLocked = false
            await refreshAllInitial()
            startPolling()
        }
    }

    // MARK: - Polling

    public func setMeshPollingEnabled(_ enabled: Bool) {
        meshPollEnabled = enabled
        if enabled && isAuthenticated && !isLocked {
            Task { await fetchLiveMesh() }
        }
    }

    public func startPolling() {
        stopPolling()
        guard isAuthenticated, !isLocked else { return }
        pollingTask = Task { [weak self] in
            var tick = 0
            while !Task.isCancelled {
                guard let self else { break }
                if self.isAuthenticated && !self.isLocked {
                    await self.fetchLiveTraffic()
                    if tick % 2 == 0 {
                        await self.fetchOverview(silent: true)
                    }
                    if self.meshPollEnabled {
                        await self.fetchLiveMesh()
                    }
                }
                tick += 1
                try? await Task.sleep(for: .seconds(3))
            }
        }
    }

    public func stopPolling() {
        pollingTask?.cancel()
        pollingTask = nil
    }

    // MARK: - Error Handling

    @discardableResult
    public func handleError(_ error: Error, notifyUser: Bool = true) -> Bool {
        if case ConduitDeckAPIError.unauthorized(let msg) = error {
            signOut()
            authError = msg
            if notifyUser { notify("会话已过期，请重新登录", isError: true) }
            return true
        }
        if notifyUser {
            notify(error.localizedDescription, isError: true)
        }
        return false
    }

    // MARK: - Fetching

    public func refreshAllInitial() async {
        await withTaskGroup(of: Void.self) { group in
            group.addTask { await self.fetchSiteSettings() }
            group.addTask { await self.fetchOverview(silent: false) }
            group.addTask { await self.fetchLiveTraffic() }
            group.addTask { await self.fetchAcmeSettings() }
        }
    }

    public func fetchSiteSettings() async {
        guard let client else { return }
        if let settings = try? await client.getSiteSettings() {
            siteSettings = settings
        }
    }

    public func fetchOverview(silent: Bool = false) async {
        guard let client else { return }
        if !silent { isLoadingOverview = true }
        defer { if !silent { isLoadingOverview = false } }
        do {
            overview = try await client.overview()
            lastSyncDate = Date()
        } catch {
            if !silent { handleError(error) }
            else if case ConduitDeckAPIError.unauthorized = error { handleError(error) }
        }
    }

    public func fetchLiveTraffic() async {
        guard let client else { return }
        do {
            let live = try await client.liveTraffic()
            liveTraffic = live
            if !live.history.isEmpty {
                trafficHistory = Array(live.history.suffix(maxHistoryPoints))
            } else {
                let point = TrafficHistoryPoint(
                    ts: live.generatedAt > 0 ? live.generatedAt : Int64(Date().timeIntervalSince1970),
                    uploadBps: live.totalUploadBps,
                    downloadBps: live.totalDownloadBps
                )
                trafficHistory = Array((trafficHistory + [point]).suffix(maxHistoryPoints))
            }
        } catch {
            if case ConduitDeckAPIError.unauthorized = error { handleError(error) }
        }
    }

    public func fetchLiveMesh() async {
        guard let client else { return }
        do {
            liveMesh = try await client.liveMesh()
        } catch {
            if case ConduitDeckAPIError.unauthorized = error { handleError(error) }
        }
    }

    public func fetchEdgeOverview() async {
        guard let client else { return }
        do {
            edgeOverview = try await client.edgeOverview()
        } catch {
            handleError(error)
        }
    }

    public func fetchWafEvents(siteId: Int64? = nil, limit: Int = 100) async {
        guard let client else { return }
        do {
            wafEvents = try await client.listEdgeWafEvents(siteId: siteId, limit: limit)
        } catch {
            handleError(error)
        }
    }

    public func fetchTelegramSettings() async {
        guard let client else { return }
        do {
            telegramSettings = try await client.getTelegramSettings()
        } catch {
            handleError(error)
        }
    }

    public func fetchAcmeSettings() async {
        guard let client else { return }
        if let settings = try? await client.getAcmeSettings() {
            acmeSettings = settings
        }
    }

    public func fetchMcpSettings() async {
        guard let client else { return }
        do {
            mcpSettings = try await client.getMcpSettings()
        } catch {
            handleError(error)
        }
    }

    public func fetchIxPairs() async {
        guard let client else { return }
        do {
            ixPairs = try await client.listIxPairs().pairs
        } catch {
            handleError(error)
        }
    }

    // MARK: - Helpers

    public func node(for id: Int64?) -> NodeView? {
        guard let id else { return nil }
        return nodes.first(where: { $0.id == id })
    }

    public func nodeRate(for nodeId: Int64) -> NodeLiveRate? {
        liveTraffic?.nodeRates.first(where: { $0.nodeId == nodeId })
    }

    public func ruleRate(for ruleId: Int64) -> RuleLiveRate? {
        liveTraffic?.ruleRates.first(where: { $0.ruleId == ruleId })
    }

    public func ruleLatency(for ruleId: Int64) -> RuleLatencyReport? {
        overview?.ruleLatencies
            .filter { $0.ruleId == ruleId }
            .sorted { ($0.avgMs ?? .infinity) < ($1.avgMs ?? .infinity) }
            .first
    }

    // MARK: - Node Mutations

    public func createNode(_ req: CreateNodeRequest) async -> NodeView? {
        guard let client else { return nil }
        do {
            let created = try await client.createNode(req)
            await fetchOverview(silent: true)
            notify("节点 \(created.name) 已创建")
            return created
        } catch {
            handleError(error)
            return nil
        }
    }

    public func updateNode(id: Int64, _ req: UpdateNodeRequest) async -> Bool {
        guard let client else { return false }
        do {
            let updated = try await client.updateNode(id: id, payload: req)
            await fetchOverview(silent: true)
            notify("节点 \(updated.name) 已更新")
            return true
        } catch {
            handleError(error)
            return false
        }
    }

    public func deleteNode(id: Int64) async -> Bool {
        guard let client else { return false }
        do {
            _ = try await client.deleteNode(id: id)
            await fetchOverview(silent: true)
            notify("节点已删除")
            return true
        } catch {
            handleError(error)
            return false
        }
    }

    public func rotateNodeToken(id: Int64) async -> NodeView? {
        guard let client else { return nil }
        do {
            let updated = try await client.rotateNodeToken(id: id)
            await fetchOverview(silent: true)
            notify("节点 Token 已轮换")
            return updated
        } catch {
            handleError(error)
            return nil
        }
    }

    public func upgradeNode(id: Int64) async {
        guard let client else { return }
        do {
            let res = try await client.upgradeNode(id: id, panelURL: activePanelOrigin.isEmpty ? nil : activePanelOrigin)
            notify(res.message.isEmpty ? "已下发远程升级任务" : res.message)
        } catch {
            handleError(error)
        }
    }

    public func updateNodeEdge(id: Int64, payload: UpdateNodeEdgeRequest) async -> Bool {
        guard let client else { return false }
        do {
            let res = try await client.updateEdgeNode(id: id, payload: payload)
            await fetchOverview(silent: true)
            await fetchEdgeOverview()
            if let firstWarn = res.warnings.first {
                notify("已保存（提示：\(firstWarn)）")
            } else {
                notify("边缘配置已更新")
            }
            return true
        } catch {
            handleError(error)
            return false
        }
    }

    public func saveIxPairs(_ pairs: [IxNodePair]) async -> Bool {
        guard let client else { return false }
        do {
            ixPairs = try await client.updateIxPairs(pairs).pairs
            await fetchOverview(silent: true)
            notify("IX 配对关系已保存")
            return true
        } catch {
            handleError(error)
            return false
        }
    }

    // MARK: - Rule Mutations

    public func createRule(_ req: CreateRuleRequest) async -> Bool {
        guard let client else { return false }
        do {
            let created = try await client.createRule(req)
            await fetchOverview(silent: true)
            notify("规则 \(created.name) 已创建")
            return true
        } catch {
            handleError(error)
            return false
        }
    }

    public func updateRule(id: Int64, _ req: UpdateRuleRequest) async -> Bool {
        guard let client else { return false }
        do {
            let updated = try await client.updateRule(id: id, payload: req)
            await fetchOverview(silent: true)
            notify("规则 \(updated.name) 已更新")
            return true
        } catch {
            handleError(error)
            return false
        }
    }

    public func toggleRule(id: Int64) async {
        guard let client else { return }
        do {
            let updated = try await client.toggleRule(id: id)
            await fetchOverview(silent: true)
            notify(updated.enabled ? "已启用 \(updated.name)" : "已暂停 \(updated.name)")
        } catch {
            handleError(error)
        }
    }

    public func deleteRule(id: Int64) async -> Bool {
        guard let client else { return false }
        do {
            _ = try await client.deleteRule(id: id)
            await fetchOverview(silent: true)
            notify("规则已删除")
            return true
        } catch {
            handleError(error)
            return false
        }
    }

    public func diagnoseRule(id: Int64) async -> RuleDiagResponse? {
        guard let client else { return nil }
        do {
            return try await client.diagnoseRule(id: id)
        } catch {
            handleError(error)
            return nil
        }
    }

    public func batchRules(ruleIds: [Int64], action: BatchRuleAction) async -> Bool {
        guard let client, !ruleIds.isEmpty else { return false }
        do {
            let res = try await client.batchRules(ruleIds: ruleIds, action: action)
            await fetchOverview(silent: true)
            notify("已处理 \(res.affectedCount) 条规则")
            return true
        } catch {
            handleError(error)
            return false
        }
    }

    public func batchDiagnoseRules(ruleIds: [Int64]) async -> [RuleDiagResponse] {
        guard let client, !ruleIds.isEmpty else { return [] }
        do {
            return try await client.batchDiagnoseRules(ruleIds: ruleIds)
        } catch {
            handleError(error)
            return []
        }
    }

    // MARK: - Edge Mutations

    public func saveEdgeSite(id: Int64?, payload: CreateEdgeSiteRequest) async -> Bool {
        guard let client else { return false }
        do {
            if let id {
                _ = try await client.updateEdgeSite(id: id, payload: payload)
                notify("站点已更新")
            } else {
                _ = try await client.createEdgeSite(payload)
                notify("站点已创建")
            }
            await fetchEdgeOverview()
            return true
        } catch {
            handleError(error)
            return false
        }
    }

    public func toggleEdgeSite(id: Int64) async {
        guard let client else { return }
        do {
            let site = try await client.toggleEdgeSite(id: id)
            await fetchEdgeOverview()
            notify(site.enabled ? "已启用站点 \(site.name)" : "已停用站点 \(site.name)")
        } catch {
            handleError(error)
        }
    }

    public func syncEdgeSiteDns(id: Int64) async {
        guard let client else { return }
        do {
            _ = try await client.syncEdgeSiteDns(id: id)
            await fetchEdgeOverview()
            notify("DNS 同步完成")
        } catch {
            handleError(error)
        }
    }

    public func deleteEdgeSite(id: Int64) async -> Bool {
        guard let client else { return false }
        do {
            _ = try await client.deleteEdgeSite(id: id)
            await fetchEdgeOverview()
            notify("站点已删除")
            return true
        } catch {
            handleError(error)
            return false
        }
    }

    public func issueEdgeCert(_ req: IssueEdgeCertRequest) async -> Bool {
        guard let client else { return false }
        do {
            let cert = try await client.issueEdgeCert(req)
            await fetchEdgeOverview()
            notify("证书 \(cert.domain) 已签发")
            return true
        } catch {
            handleError(error)
            return false
        }
    }

    public func uploadEdgeCert(_ req: UploadEdgeCertRequest) async -> Bool {
        guard let client else { return false }
        do {
            let cert = try await client.uploadEdgeCert(req)
            await fetchEdgeOverview()
            notify("证书 \(cert.domain) 已上传")
            return true
        } catch {
            handleError(error)
            return false
        }
    }

    public func renewEdgeCert(id: Int64) async {
        guard let client else { return }
        do {
            let cert = try await client.renewEdgeCert(id: id)
            await fetchEdgeOverview()
            notify("证书 \(cert.domain) 已续期")
        } catch {
            handleError(error)
        }
    }

    public func deleteEdgeCert(id: Int64) async {
        guard let client else { return }
        do {
            _ = try await client.deleteEdgeCert(id: id)
            await fetchEdgeOverview()
            notify("证书已删除")
        } catch {
            handleError(error)
        }
    }

    public func clearWafEvents(siteId: Int64? = nil) async {
        guard let client else { return }
        do {
            _ = try await client.clearEdgeWafEvents(siteId: siteId)
            await fetchWafEvents(siteId: siteId)
            await fetchEdgeOverview()
            notify("WAF 日志已清空")
        } catch {
            handleError(error)
        }
    }
}
