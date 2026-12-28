import Foundation

public enum ConduitDeckAPIError: LocalizedError, Sendable, Equatable {
    case invalidURL(String)
    case unauthorized(String)
    case httpError(status: Int, message: String)
    case decodingFailed(String)
    case network(String)

    public var errorDescription: String? {
        switch self {
        case .invalidURL(let raw):
            return "无效的面板地址：\(raw)"
        case .unauthorized(let msg):
            return msg.isEmpty ? "登录已过期，请重新登录" : msg
        case .httpError(_, let msg):
            return msg
        case .decodingFailed(let msg):
            return "响应解析失败：\(msg)"
        case .network(let msg):
            return "网络错误：\(msg)"
        }
    }
}

public enum PanelURLNormalizer {
    public static func normalize(_ raw: String) -> URL? {
        var value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !value.isEmpty else { return nil }

        if !value.contains("://") {
            value = "https://\(value)"
        }

        while value.hasSuffix("/") {
            value.removeLast()
        }

        if value.lowercased().hasSuffix("/api/v1") {
            value = String(value.dropLast("/api/v1".count))
        }

        while value.hasSuffix("/") {
            value.removeLast()
        }

        guard let components = URLComponents(string: value),
              let scheme = components.scheme?.lowercased(),
              (scheme == "http" || scheme == "https"),
              let host = components.host,
              !host.isEmpty else {
            return nil
        }

        return components.url
    }
}

private struct ServerErrorEnvelope: Decodable {
    let error: String
}

private struct UpgradeNodeBody: Encodable {
    let panelURL: String

    enum CodingKeys: String, CodingKey {
        case panelURL = "panel_url"
    }
}

private struct EmptyBody: Encodable {}

public actor ConduitDeckAPIClient {
    private var baseURL: URL
    private var token: String?
    private let session: URLSession
    private let encoder: JSONEncoder
    private let decoder: JSONDecoder

    public init(baseURL: URL, token: String? = nil, session: URLSession = .shared) {
        self.baseURL = baseURL
        self.token = token
        self.session = session
        self.encoder = JSONEncoder()
        self.decoder = JSONDecoder()
    }

    public func setBaseURL(_ url: URL) {
        self.baseURL = url
    }

    public func currentBaseURL() -> URL {
        baseURL
    }

    public func setToken(_ token: String?) {
        self.token = token
    }

    public func currentToken() -> String? {
        token
    }

    // MARK: - Core Request Engine

    private func buildURL(path: String, queryItems: [URLQueryItem] = []) throws -> URL {
        let baseStr = baseURL.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let fullStr = "\(baseStr)/api/v1\(path)"
        guard var components = URLComponents(string: fullStr) else {
            throw ConduitDeckAPIError.invalidURL(fullStr)
        }
        if !queryItems.isEmpty {
            components.queryItems = queryItems
        }
        guard let url = components.url else {
            throw ConduitDeckAPIError.invalidURL(fullStr)
        }
        return url
    }

    private func perform<Response: Decodable>(
        method: String,
        path: String,
        queryItems: [URLQueryItem] = [],
        bodyData: Data? = nil,
        requiresAuth: Bool = true
    ) async throws -> Response {
        let url = try buildURL(path: path, queryItems: queryItems)
        var req = URLRequest(url: url)
        req.httpMethod = method
        req.timeoutInterval = 30
        if bodyData != nil {
            req.httpBody = bodyData
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        if requiresAuth, let token, !token.isEmpty {
            req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }

        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: req)
        } catch {
            throw ConduitDeckAPIError.network(error.localizedDescription)
        }

        guard let http = response as? HTTPURLResponse else {
            throw ConduitDeckAPIError.network("非 HTTP 响应")
        }

        if !(200...299).contains(http.statusCode) {
            let serverMsg = (try? decoder.decode(ServerErrorEnvelope.self, from: data))?.error
            let message = serverMsg ?? "请求失败 (HTTP \(http.statusCode))"
            if http.statusCode == 401 && path != "/auth/login" {
                throw ConduitDeckAPIError.unauthorized(message)
            }
            throw ConduitDeckAPIError.httpError(status: http.statusCode, message: message)
        }

        do {
            return try decoder.decode(Response.self, from: data)
        } catch {
            throw ConduitDeckAPIError.decodingFailed(String(describing: error))
        }
    }

    private func send<Body: Encodable, Response: Decodable>(
        method: String,
        path: String,
        body: Body,
        requiresAuth: Bool = true
    ) async throws -> Response {
        let payload = try encoder.encode(body)
        return try await perform(method: method, path: path, bodyData: payload, requiresAuth: requiresAuth)
    }

    // MARK: - Auth & Health

    public func health() async throws -> HealthResponse {
        try await perform(method: "GET", path: "/health", requiresAuth: false)
    }

    public func login(password: String) async throws -> LoginResponse {
        try await send(
            method: "POST",
            path: "/auth/login",
            body: LoginRequest(password: password),
            requiresAuth: false
        )
    }

    public func changePassword(currentPassword: String, newPassword: String) async throws -> OkResponse {
        try await send(
            method: "POST",
            path: "/auth/password",
            body: ChangePasswordRequest(currentPassword: currentPassword, newPassword: newPassword)
        )
    }

    // MARK: - Overview & Telemetry

    public func overview() async throws -> OverviewResponse {
        try await perform(method: "GET", path: "/overview")
    }

    public func liveTraffic() async throws -> LiveTrafficResponse {
        try await perform(method: "GET", path: "/traffic/live")
    }

    public func liveMesh() async throws -> LiveMeshSnapshotResponse {
        try await perform(method: "GET", path: "/traffic/mesh")
    }

    public func latencyHistory(windowSecs: Int? = nil, ruleId: Int64? = nil, nodeId: Int64? = nil) async throws -> LatencyHistoryResponse {
        var items: [URLQueryItem] = []
        if let windowSecs { items.append(URLQueryItem(name: "window_secs", value: String(windowSecs))) }
        if let ruleId { items.append(URLQueryItem(name: "rule_id", value: String(ruleId))) }
        if let nodeId { items.append(URLQueryItem(name: "node_id", value: String(nodeId))) }
        return try await perform(method: "GET", path: "/latency/history", queryItems: items)
    }

    // MARK: - Nodes & IX Pairs

    public func listNodes() async throws -> [NodeView] {
        try await perform(method: "GET", path: "/nodes")
    }

    public func createNode(_ payload: CreateNodeRequest) async throws -> NodeView {
        try await send(method: "POST", path: "/nodes", body: payload)
    }

    public func updateNode(id: Int64, payload: UpdateNodeRequest) async throws -> NodeView {
        try await send(method: "PUT", path: "/nodes/\(id)", body: payload)
    }

    public func deleteNode(id: Int64) async throws -> OkResponse {
        try await perform(method: "DELETE", path: "/nodes/\(id)")
    }

    public func rotateNodeToken(id: Int64) async throws -> NodeView {
        try await perform(method: "POST", path: "/nodes/\(id)/rotate-token")
    }

    public func upgradeNode(id: Int64, panelURL: String? = nil) async throws -> UpgradeNodeResponse {
        let origin = panelURL ?? baseURL.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        return try await send(method: "POST", path: "/nodes/\(id)/upgrade", body: UpgradeNodeBody(panelURL: origin))
    }

    public func applyNodeTcpTuning(id: Int64, tuning: TcpTuningConfig) async throws -> TcpTuningResult {
        try await send(method: "POST", path: "/nodes/\(id)/tcp-tuning", body: tuning)
    }

    public func listIxPairs() async throws -> IxPairsResponse {
        try await perform(method: "GET", path: "/ix-pairs")
    }

    public func updateIxPairs(_ pairs: [IxNodePair]) async throws -> IxPairsResponse {
        try await send(method: "PUT", path: "/ix-pairs", body: UpdateIxPairsRequest(pairs: pairs))
    }

    // MARK: - Landing Protocols

    public func getNodeLanding(id: Int64) async throws -> LandingNodeStateResponse {
        try await perform(method: "GET", path: "/nodes/\(id)/landing")
    }

    public func deployNodeLanding(id: Int64, specs: [LandingProtocolDeploySpec]) async throws -> LandingActionResult {
        try await send(method: "POST", path: "/nodes/\(id)/landing/deploy", body: LandingDeployBatchRequest(specs: specs))
    }

    public func controlNodeLandingService(id: Int64, protocol kind: LandingProtocolKind, op: LandingServiceOp) async throws -> LandingActionResult {
        try await send(
            method: "POST",
            path: "/nodes/\(id)/landing/service",
            body: LandingServiceControlRequest(protocol: kind, op: op)
        )
    }

    public func uninstallNodeLanding(id: Int64, protocol kind: LandingProtocolKind?) async throws -> LandingActionResult {
        try await send(
            method: "POST",
            path: "/nodes/\(id)/landing/uninstall",
            body: LandingUninstallRequest(protocol: kind)
        )
    }

    public func updateNodeLanding(id: Int64, protocol kind: LandingProtocolKind? = nil, force: Bool = false) async throws -> LandingActionResult {
        try await send(
            method: "POST",
            path: "/nodes/\(id)/landing/update",
            body: LandingUpdateRequest(protocol: kind, force: force)
        )
    }

    public func renewNodeAnytlsCert(id: Int64) async throws -> LandingActionResult {
        try await perform(method: "POST", path: "/nodes/\(id)/landing/anytls/renew")
    }

    public func addNodeLandingWgPeer(id: Int64, peerName: String?) async throws -> LandingActionResult {
        try await send(
            method: "POST",
            path: "/nodes/\(id)/landing/wg/peers",
            body: LandingWgPeerRequest(peerName: peerName)
        )
    }

    public func deleteNodeLandingWgPeer(id: Int64, peerName: String) async throws -> LandingActionResult {
        let encoded = peerName.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? peerName
        return try await perform(method: "DELETE", path: "/nodes/\(id)/landing/wg/peers/\(encoded)")
    }

    // MARK: - Rules & Diagnostics

    public func listRules() async throws -> [ForwardRule] {
        try await perform(method: "GET", path: "/rules")
    }

    public func createRule(_ payload: CreateRuleRequest) async throws -> ForwardRule {
        try await send(method: "POST", path: "/rules", body: payload)
    }

    public func updateRule(id: Int64, payload: UpdateRuleRequest) async throws -> ForwardRule {
        try await send(method: "PUT", path: "/rules/\(id)", body: payload)
    }

    public func deleteRule(id: Int64) async throws -> OkResponse {
        try await perform(method: "DELETE", path: "/rules/\(id)")
    }

    public func toggleRule(id: Int64) async throws -> ForwardRule {
        try await perform(method: "POST", path: "/rules/\(id)/toggle")
    }

    public func diagnoseRule(id: Int64) async throws -> RuleDiagResponse {
        try await perform(method: "POST", path: "/rules/\(id)/diagnose")
    }

    public func batchRules(ruleIds: [Int64], action: BatchRuleAction) async throws -> BatchRuleOperationResponse {
        try await send(
            method: "POST",
            path: "/rules/batch",
            body: BatchRuleOperationRequest(ruleIds: ruleIds, action: action)
        )
    }

    public func batchDiagnoseRules(ruleIds: [Int64]) async throws -> [RuleDiagResponse] {
        try await send(
            method: "POST",
            path: "/rules/batch-diagnose",
            body: BatchDiagnoseRequest(ruleIds: ruleIds)
        )
    }

    // MARK: - Looking Glass

    public func lookingGlassProbe(_ payload: LookingGlassRequest) async throws -> LookingGlassResponse {
        try await send(method: "POST", path: "/looking-glass/probe", body: payload)
    }

    // MARK: - Edge Reverse Proxy & WAF

    public func edgeOverview() async throws -> EdgeOverviewResponse {
        try await perform(method: "GET", path: "/edge/overview")
    }

    public func listEdgeSites() async throws -> [EdgeSiteView] {
        try await perform(method: "GET", path: "/edge/sites")
    }

    public func createEdgeSite(_ payload: CreateEdgeSiteRequest) async throws -> EdgeSiteView {
        try await send(method: "POST", path: "/edge/sites", body: payload)
    }

    public func updateEdgeSite(id: Int64, payload: CreateEdgeSiteRequest) async throws -> EdgeSiteView {
        try await send(method: "PUT", path: "/edge/sites/\(id)", body: payload)
    }

    public func toggleEdgeSite(id: Int64) async throws -> EdgeSiteView {
        try await perform(method: "POST", path: "/edge/sites/\(id)/toggle")
    }

    public func deleteEdgeSite(id: Int64) async throws -> OkResponse {
        try await perform(method: "DELETE", path: "/edge/sites/\(id)")
    }

    public func syncEdgeSiteDns(id: Int64) async throws -> EdgeSiteView {
        try await perform(method: "POST", path: "/edge/sites/\(id)/sync-dns")
    }

    public func listEdgeCerts() async throws -> [EdgeTlsCertView] {
        try await perform(method: "GET", path: "/edge/certs")
    }

    public func issueEdgeCert(_ payload: IssueEdgeCertRequest) async throws -> EdgeTlsCertView {
        try await send(method: "POST", path: "/edge/certs/issue", body: payload)
    }

    public func uploadEdgeCert(_ payload: UploadEdgeCertRequest) async throws -> EdgeTlsCertView {
        try await send(method: "POST", path: "/edge/certs/manual", body: payload)
    }

    public func renewEdgeCert(id: Int64) async throws -> EdgeTlsCertView {
        try await perform(method: "POST", path: "/edge/certs/\(id)/renew")
    }

    public func deleteEdgeCert(id: Int64) async throws -> OkResponse {
        try await perform(method: "DELETE", path: "/edge/certs/\(id)")
    }

    public func updateEdgeNode(id: Int64, payload: UpdateNodeEdgeRequest) async throws -> EdgeNodeUpdateResponse {
        try await send(method: "POST", path: "/edge/nodes/\(id)", body: payload)
    }

    public func listEdgeWafEvents(siteId: Int64? = nil, limit: Int? = nil) async throws -> [EdgeWafEvent] {
        var items: [URLQueryItem] = []
        if let siteId { items.append(URLQueryItem(name: "site_id", value: String(siteId))) }
        if let limit { items.append(URLQueryItem(name: "limit", value: String(limit))) }
        return try await perform(method: "GET", path: "/edge/waf/events", queryItems: items)
    }

    public func clearEdgeWafEvents(siteId: Int64? = nil) async throws -> OkResponse {
        var items: [URLQueryItem] = []
        if let siteId { items.append(URLQueryItem(name: "site_id", value: String(siteId))) }
        return try await perform(method: "POST", path: "/edge/waf/events/clear", queryItems: items)
    }

    // MARK: - Settings & Telegram

    public func getSiteSettings() async throws -> SiteSettingsView {
        try await perform(method: "GET", path: "/settings/site", requiresAuth: false)
    }

    public func updateSiteSettings(_ payload: SiteSettingsView) async throws -> SiteSettingsView {
        try await send(method: "PUT", path: "/settings/site", body: payload)
    }

    public func getAcmeSettings() async throws -> AcmeSettingsView {
        try await perform(method: "GET", path: "/settings/acme")
    }

    public func updateAcmeSettings(_ payload: UpdateAcmeSettingsRequest) async throws -> AcmeSettingsView {
        try await send(method: "PUT", path: "/settings/acme", body: payload)
    }

    public func getMcpSettings() async throws -> McpSettingsView {
        try await perform(method: "GET", path: "/settings/mcp")
    }

    public func updateMcpSettings(_ payload: UpdateMcpSettingsRequest) async throws -> McpSettingsView {
        try await send(method: "PUT", path: "/settings/mcp", body: payload)
    }

    public func rotateMcpToken() async throws -> McpSettingsView {
        try await perform(method: "POST", path: "/settings/mcp/rotate-token")
    }

    public func getTelegramSettings() async throws -> TelegramSettingsView {
        try await perform(method: "GET", path: "/notifications/telegram")
    }

    public func updateTelegramSettings(_ payload: UpdateTelegramSettingsRequest) async throws -> TelegramSettingsView {
        try await send(method: "PUT", path: "/notifications/telegram", body: payload)
    }

    public func testTelegram(_ payload: TestTelegramRequest) async throws -> TelegramSettingsView {
        try await send(method: "POST", path: "/notifications/telegram/test", body: payload)
    }

    public func sendTelegramReportNow() async throws -> TelegramSettingsView {
        try await send(method: "POST", path: "/notifications/telegram/report-now", body: EmptyBody())
    }
}
