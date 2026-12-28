import Foundation

public struct EdgeWafConfig: Codable, Sendable, Equatable, Hashable {
    public var enabled: Bool
    public var mode: EdgeWafMode
    public var rateLimitEnabled: Bool
    public var rateLimitRps: Int
    public var rateLimitBurst: Int
    public var rateLimitBanSecs: Int
    public var ipWhitelist: [String]
    public var ipBlacklist: [String]
    public var maxBodyBytes: UInt64
    public var blockSensitivePaths: Bool
    public var blockSqliXssTraversal: Bool
    public var blockBadUa: Bool
    public var customBlockedPaths: [String]
    public var customBlockedUas: [String]
    public var powEnabled: Bool
    public var powDifficulty: Int
    public var powTtlSecs: Int

    enum CodingKeys: String, CodingKey {
        case enabled, mode
        case rateLimitEnabled = "rate_limit_enabled"
        case rateLimitRps = "rate_limit_rps"
        case rateLimitBurst = "rate_limit_burst"
        case rateLimitBanSecs = "rate_limit_ban_secs"
        case ipWhitelist = "ip_whitelist"
        case ipBlacklist = "ip_blacklist"
        case maxBodyBytes = "max_body_bytes"
        case blockSensitivePaths = "block_sensitive_paths"
        case blockSqliXssTraversal = "block_sqli_xss_traversal"
        case blockBadUa = "block_bad_ua"
        case customBlockedPaths = "custom_blocked_paths"
        case customBlockedUas = "custom_blocked_uas"
        case powEnabled = "pow_enabled"
        case powDifficulty = "pow_difficulty"
        case powTtlSecs = "pow_ttl_secs"
    }

    public static let `default` = EdgeWafConfig()

    public init(
        enabled: Bool = false,
        mode: EdgeWafMode = .block,
        rateLimitEnabled: Bool = false,
        rateLimitRps: Int = 20,
        rateLimitBurst: Int = 40,
        rateLimitBanSecs: Int = 60,
        ipWhitelist: [String] = [],
        ipBlacklist: [String] = [],
        maxBodyBytes: UInt64 = 0,
        blockSensitivePaths: Bool = false,
        blockSqliXssTraversal: Bool = false,
        blockBadUa: Bool = false,
        customBlockedPaths: [String] = [],
        customBlockedUas: [String] = [],
        powEnabled: Bool = false,
        powDifficulty: Int = 4,
        powTtlSecs: Int = 3600
    ) {
        self.enabled = enabled
        self.mode = mode
        self.rateLimitEnabled = rateLimitEnabled
        self.rateLimitRps = rateLimitRps
        self.rateLimitBurst = rateLimitBurst
        self.rateLimitBanSecs = rateLimitBanSecs
        self.ipWhitelist = ipWhitelist
        self.ipBlacklist = ipBlacklist
        self.maxBodyBytes = maxBodyBytes
        self.blockSensitivePaths = blockSensitivePaths
        self.blockSqliXssTraversal = blockSqliXssTraversal
        self.blockBadUa = blockBadUa
        self.customBlockedPaths = customBlockedPaths
        self.customBlockedUas = customBlockedUas
        self.powEnabled = powEnabled
        self.powDifficulty = powDifficulty
        self.powTtlSecs = powTtlSecs
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        enabled = try c.decodeIfPresent(Bool.self, forKey: .enabled) ?? false
        mode = try c.decodeIfPresent(EdgeWafMode.self, forKey: .mode) ?? .block
        rateLimitEnabled = try c.decodeIfPresent(Bool.self, forKey: .rateLimitEnabled) ?? false
        rateLimitRps = try c.decodeIfPresent(Int.self, forKey: .rateLimitRps) ?? 20
        rateLimitBurst = try c.decodeIfPresent(Int.self, forKey: .rateLimitBurst) ?? 40
        rateLimitBanSecs = try c.decodeIfPresent(Int.self, forKey: .rateLimitBanSecs) ?? 60
        ipWhitelist = try c.decodeIfPresent([String].self, forKey: .ipWhitelist) ?? []
        ipBlacklist = try c.decodeIfPresent([String].self, forKey: .ipBlacklist) ?? []
        maxBodyBytes = try c.decodeIfPresent(UInt64.self, forKey: .maxBodyBytes) ?? 0
        blockSensitivePaths = try c.decodeIfPresent(Bool.self, forKey: .blockSensitivePaths) ?? false
        blockSqliXssTraversal = try c.decodeIfPresent(Bool.self, forKey: .blockSqliXssTraversal) ?? false
        blockBadUa = try c.decodeIfPresent(Bool.self, forKey: .blockBadUa) ?? false
        customBlockedPaths = try c.decodeIfPresent([String].self, forKey: .customBlockedPaths) ?? []
        customBlockedUas = try c.decodeIfPresent([String].self, forKey: .customBlockedUas) ?? []
        powEnabled = try c.decodeIfPresent(Bool.self, forKey: .powEnabled) ?? false
        powDifficulty = try c.decodeIfPresent(Int.self, forKey: .powDifficulty) ?? 4
        powTtlSecs = try c.decodeIfPresent(Int.self, forKey: .powTtlSecs) ?? 3600
    }
}

public struct EdgeWafEvent: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var id: Int64
    public var siteId: Int64
    public var siteName: String
    public var nodeId: Int64
    public var nodeName: String
    public var clientIp: String
    public var host: String
    public var method: String
    public var path: String
    public var rule: String
    public var action: String
    public var status: Int
    public var userAgent: String
    public var createdAt: String

    enum CodingKeys: String, CodingKey {
        case id
        case siteId = "site_id"
        case siteName = "site_name"
        case nodeId = "node_id"
        case nodeName = "node_name"
        case clientIp = "client_ip"
        case host, method, path, rule, action, status
        case userAgent = "user_agent"
        case createdAt = "created_at"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decodeIfPresent(Int64.self, forKey: .id) ?? 0
        siteId = try c.decode(Int64.self, forKey: .siteId)
        siteName = try c.decodeIfPresent(String.self, forKey: .siteName) ?? ""
        nodeId = try c.decodeIfPresent(Int64.self, forKey: .nodeId) ?? 0
        nodeName = try c.decodeIfPresent(String.self, forKey: .nodeName) ?? ""
        clientIp = try c.decode(String.self, forKey: .clientIp)
        host = try c.decode(String.self, forKey: .host)
        method = try c.decode(String.self, forKey: .method)
        path = try c.decode(String.self, forKey: .path)
        rule = try c.decode(String.self, forKey: .rule)
        action = try c.decode(String.self, forKey: .action)
        status = try c.decodeIfPresent(Int.self, forKey: .status) ?? 0
        userAgent = try c.decodeIfPresent(String.self, forKey: .userAgent) ?? ""
        createdAt = try c.decodeIfPresent(String.self, forKey: .createdAt) ?? ""
    }
}

public struct EdgeSiteTrafficDelta: Codable, Sendable, Equatable, Hashable {
    public var siteId: Int64
    public var requests: UInt64
    public var bytesIn: UInt64
    public var bytesOut: UInt64
    public var status2xx: UInt64
    public var status4xx: UInt64
    public var status5xx: UInt64
    public var wafBlocked: UInt64
    public var wafChallenged: UInt64
    public var wafObserved: UInt64

    enum CodingKeys: String, CodingKey {
        case siteId = "site_id"
        case requests
        case bytesIn = "bytes_in"
        case bytesOut = "bytes_out"
        case status2xx = "status_2xx"
        case status4xx = "status_4xx"
        case status5xx = "status_5xx"
        case wafBlocked = "waf_blocked"
        case wafChallenged = "waf_challenged"
        case wafObserved = "waf_observed"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        siteId = try c.decode(Int64.self, forKey: .siteId)
        requests = try c.decodeIfPresent(UInt64.self, forKey: .requests) ?? 0
        bytesIn = try c.decodeIfPresent(UInt64.self, forKey: .bytesIn) ?? 0
        bytesOut = try c.decodeIfPresent(UInt64.self, forKey: .bytesOut) ?? 0
        status2xx = try c.decodeIfPresent(UInt64.self, forKey: .status2xx) ?? 0
        status4xx = try c.decodeIfPresent(UInt64.self, forKey: .status4xx) ?? 0
        status5xx = try c.decodeIfPresent(UInt64.self, forKey: .status5xx) ?? 0
        wafBlocked = try c.decodeIfPresent(UInt64.self, forKey: .wafBlocked) ?? 0
        wafChallenged = try c.decodeIfPresent(UInt64.self, forKey: .wafChallenged) ?? 0
        wafObserved = try c.decodeIfPresent(UInt64.self, forKey: .wafObserved) ?? 0
    }
}

public struct NodeEdgeStatus: Codable, Sendable, Equatable, Hashable {
    public var running: Bool
    public var httpListening: Bool
    public var httpsListening: Bool
    public var activeRoutes: Int
    public var loadedCerts: Int
    public var lastError: String?
    public var siteDeltas: [EdgeSiteTrafficDelta]
    public var wafEvents: [EdgeWafEvent]

    enum CodingKeys: String, CodingKey {
        case running
        case httpListening = "http_listening"
        case httpsListening = "https_listening"
        case activeRoutes = "active_routes"
        case loadedCerts = "loaded_certs"
        case lastError = "last_error"
        case siteDeltas = "site_deltas"
        case wafEvents = "waf_events"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        running = try c.decodeIfPresent(Bool.self, forKey: .running) ?? false
        httpListening = try c.decodeIfPresent(Bool.self, forKey: .httpListening) ?? false
        httpsListening = try c.decodeIfPresent(Bool.self, forKey: .httpsListening) ?? false
        activeRoutes = try c.decodeIfPresent(Int.self, forKey: .activeRoutes) ?? 0
        loadedCerts = try c.decodeIfPresent(Int.self, forKey: .loadedCerts) ?? 0
        lastError = try c.decodeIfPresent(String.self, forKey: .lastError)
        siteDeltas = try c.decodeIfPresent([EdgeSiteTrafficDelta].self, forKey: .siteDeltas) ?? []
        wafEvents = try c.decodeIfPresent([EdgeWafEvent].self, forKey: .wafEvents) ?? []
    }
}

public struct EdgeTlsCertView: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var id: Int64
    public var domain: String
    public var dnsProvider: String
    public var notAfter: String?
    public var daysRemaining: Int64?
    public var status: String
    public var lastError: String
    public var createdAt: String
    public var updatedAt: String

    enum CodingKeys: String, CodingKey {
        case id, domain
        case dnsProvider = "dns_provider"
        case notAfter = "not_after"
        case daysRemaining = "days_remaining"
        case status
        case lastError = "last_error"
        case createdAt = "created_at"
        case updatedAt = "updated_at"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(Int64.self, forKey: .id)
        domain = try c.decode(String.self, forKey: .domain)
        dnsProvider = try c.decodeIfPresent(String.self, forKey: .dnsProvider) ?? ""
        notAfter = try c.decodeIfPresent(String.self, forKey: .notAfter)
        daysRemaining = try c.decodeIfPresent(Int64.self, forKey: .daysRemaining)
        status = try c.decodeIfPresent(String.self, forKey: .status) ?? ""
        lastError = try c.decodeIfPresent(String.self, forKey: .lastError) ?? ""
        createdAt = try c.decodeIfPresent(String.self, forKey: .createdAt) ?? ""
        updatedAt = try c.decodeIfPresent(String.self, forKey: .updatedAt) ?? ""
    }
}

public struct EdgeSiteView: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var id: Int64
    public var name: String
    public var enabled: Bool
    public var domains: [String]
    public var regions: [EdgeRegion]
    public var originUrl: String
    public var originNodeId: Int64?
    public var originHostHeader: String
    public var preserveHost: Bool
    public var originInsecureTls: Bool
    public var enableHttps: Bool
    public var forceHttps: Bool
    public var enableWebsocket: Bool
    public var basicAuthEnabled: Bool
    public var basicAuthUser: String
    public var basicAuthConfigured: Bool
    public var dnsSyncEnabled: Bool
    public var dnsSyncStatus: String
    public var dnsLastError: String
    public var dnsSyncedIps: [String]
    public var certId: Int64?
    public var certStatus: String
    public var certNotAfter: String?
    public var requestsTotal: UInt64
    public var bytesInTotal: UInt64
    public var bytesOutTotal: UInt64
    public var status2xxTotal: UInt64
    public var status4xxTotal: UInt64
    public var status5xxTotal: UInt64
    public var wafConfig: EdgeWafConfig
    public var wafBlockedTotal: UInt64
    public var wafChallengedTotal: UInt64
    public var wafObservedTotal: UInt64
    public var remark: String
    public var createdAt: String
    public var updatedAt: String

    enum CodingKeys: String, CodingKey {
        case id, name, enabled, domains, regions
        case originUrl = "origin_url"
        case originNodeId = "origin_node_id"
        case originHostHeader = "origin_host_header"
        case preserveHost = "preserve_host"
        case originInsecureTls = "origin_insecure_tls"
        case enableHttps = "enable_https"
        case forceHttps = "force_https"
        case enableWebsocket = "enable_websocket"
        case basicAuthEnabled = "basic_auth_enabled"
        case basicAuthUser = "basic_auth_user"
        case basicAuthConfigured = "basic_auth_configured"
        case dnsSyncEnabled = "dns_sync_enabled"
        case dnsSyncStatus = "dns_sync_status"
        case dnsLastError = "dns_last_error"
        case dnsSyncedIps = "dns_synced_ips"
        case certId = "cert_id"
        case certStatus = "cert_status"
        case certNotAfter = "cert_not_after"
        case requestsTotal = "requests_total"
        case bytesInTotal = "bytes_in_total"
        case bytesOutTotal = "bytes_out_total"
        case status2xxTotal = "status_2xx_total"
        case status4xxTotal = "status_4xx_total"
        case status5xxTotal = "status_5xx_total"
        case wafConfig = "waf_config"
        case wafBlockedTotal = "waf_blocked_total"
        case wafChallengedTotal = "waf_challenged_total"
        case wafObservedTotal = "waf_observed_total"
        case remark
        case createdAt = "created_at"
        case updatedAt = "updated_at"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(Int64.self, forKey: .id)
        name = try c.decode(String.self, forKey: .name)
        enabled = try c.decodeIfPresent(Bool.self, forKey: .enabled) ?? true
        domains = try c.decodeIfPresent([String].self, forKey: .domains) ?? []
        regions = try c.decodeIfPresent([EdgeRegion].self, forKey: .regions) ?? []
        originUrl = try c.decodeIfPresent(String.self, forKey: .originUrl) ?? ""
        originNodeId = try c.decodeIfPresent(Int64.self, forKey: .originNodeId)
        originHostHeader = try c.decodeIfPresent(String.self, forKey: .originHostHeader) ?? ""
        preserveHost = try c.decodeIfPresent(Bool.self, forKey: .preserveHost) ?? false
        originInsecureTls = try c.decodeIfPresent(Bool.self, forKey: .originInsecureTls) ?? false
        enableHttps = try c.decodeIfPresent(Bool.self, forKey: .enableHttps) ?? true
        forceHttps = try c.decodeIfPresent(Bool.self, forKey: .forceHttps) ?? true
        enableWebsocket = try c.decodeIfPresent(Bool.self, forKey: .enableWebsocket) ?? true
        basicAuthEnabled = try c.decodeIfPresent(Bool.self, forKey: .basicAuthEnabled) ?? false
        basicAuthUser = try c.decodeIfPresent(String.self, forKey: .basicAuthUser) ?? ""
        basicAuthConfigured = try c.decodeIfPresent(Bool.self, forKey: .basicAuthConfigured) ?? false
        dnsSyncEnabled = try c.decodeIfPresent(Bool.self, forKey: .dnsSyncEnabled) ?? false
        dnsSyncStatus = try c.decodeIfPresent(String.self, forKey: .dnsSyncStatus) ?? ""
        dnsLastError = try c.decodeIfPresent(String.self, forKey: .dnsLastError) ?? ""
        dnsSyncedIps = try c.decodeIfPresent([String].self, forKey: .dnsSyncedIps) ?? []
        certId = try c.decodeIfPresent(Int64.self, forKey: .certId)
        certStatus = try c.decodeIfPresent(String.self, forKey: .certStatus) ?? ""
        certNotAfter = try c.decodeIfPresent(String.self, forKey: .certNotAfter)
        requestsTotal = try c.decodeIfPresent(UInt64.self, forKey: .requestsTotal) ?? 0
        bytesInTotal = try c.decodeIfPresent(UInt64.self, forKey: .bytesInTotal) ?? 0
        bytesOutTotal = try c.decodeIfPresent(UInt64.self, forKey: .bytesOutTotal) ?? 0
        status2xxTotal = try c.decodeIfPresent(UInt64.self, forKey: .status2xxTotal) ?? 0
        status4xxTotal = try c.decodeIfPresent(UInt64.self, forKey: .status4xxTotal) ?? 0
        status5xxTotal = try c.decodeIfPresent(UInt64.self, forKey: .status5xxTotal) ?? 0
        wafConfig = try c.decodeIfPresent(EdgeWafConfig.self, forKey: .wafConfig) ?? .default
        wafBlockedTotal = try c.decodeIfPresent(UInt64.self, forKey: .wafBlockedTotal) ?? 0
        wafChallengedTotal = try c.decodeIfPresent(UInt64.self, forKey: .wafChallengedTotal) ?? 0
        wafObservedTotal = try c.decodeIfPresent(UInt64.self, forKey: .wafObservedTotal) ?? 0
        remark = try c.decodeIfPresent(String.self, forKey: .remark) ?? ""
        createdAt = try c.decodeIfPresent(String.self, forKey: .createdAt) ?? ""
        updatedAt = try c.decodeIfPresent(String.self, forKey: .updatedAt) ?? ""
    }
}

public struct EdgeRegionSummary: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var region: EdgeRegion
    public var label: String
    public var totalNodes: Int
    public var onlineNodes: Int
    public var healthyNodes: Int
    public var nodes: [NodeView]

    public var id: String { region.rawValue }

    enum CodingKeys: String, CodingKey {
        case region, label
        case totalNodes = "total_nodes"
        case onlineNodes = "online_nodes"
        case healthyNodes = "healthy_nodes"
        case nodes
    }
}

public struct EdgeOverviewResponse: Codable, Sendable, Equatable {
    public var regions: [EdgeRegionSummary]
    public var sites: [EdgeSiteView]
    public var certs: [EdgeTlsCertView]
    public var cfDnsConfigured: Bool
    public var totalRequests: UInt64
    public var totalBytesOut: UInt64
    public var totalWafBlocked: UInt64
    public var totalWafChallenged: UInt64

    enum CodingKeys: String, CodingKey {
        case regions, sites, certs
        case cfDnsConfigured = "cf_dns_configured"
        case totalRequests = "total_requests"
        case totalBytesOut = "total_bytes_out"
        case totalWafBlocked = "total_waf_blocked"
        case totalWafChallenged = "total_waf_challenged"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        regions = try c.decodeIfPresent([EdgeRegionSummary].self, forKey: .regions) ?? []
        sites = try c.decodeIfPresent([EdgeSiteView].self, forKey: .sites) ?? []
        certs = try c.decodeIfPresent([EdgeTlsCertView].self, forKey: .certs) ?? []
        cfDnsConfigured = try c.decodeIfPresent(Bool.self, forKey: .cfDnsConfigured) ?? false
        totalRequests = try c.decodeIfPresent(UInt64.self, forKey: .totalRequests) ?? 0
        totalBytesOut = try c.decodeIfPresent(UInt64.self, forKey: .totalBytesOut) ?? 0
        totalWafBlocked = try c.decodeIfPresent(UInt64.self, forKey: .totalWafBlocked) ?? 0
        totalWafChallenged = try c.decodeIfPresent(UInt64.self, forKey: .totalWafChallenged) ?? 0
    }
}

public struct CreateEdgeSiteRequest: Codable, Sendable, Equatable {
    public var name: String
    public var enabled: Bool
    public var domains: [String]
    public var regions: [EdgeRegion]
    public var originUrl: String
    public var originNodeId: Int64?
    public var originHostHeader: String
    public var preserveHost: Bool
    public var originInsecureTls: Bool
    public var enableHttps: Bool
    public var forceHttps: Bool
    public var enableWebsocket: Bool
    public var basicAuthEnabled: Bool
    public var basicAuthUser: String
    public var basicAuthPass: String?
    public var dnsSyncEnabled: Bool
    public var certId: Int64?
    public var wafConfig: EdgeWafConfig
    public var remark: String

    enum CodingKeys: String, CodingKey {
        case name, enabled, domains, regions
        case originUrl = "origin_url"
        case originNodeId = "origin_node_id"
        case originHostHeader = "origin_host_header"
        case preserveHost = "preserve_host"
        case originInsecureTls = "origin_insecure_tls"
        case enableHttps = "enable_https"
        case forceHttps = "force_https"
        case enableWebsocket = "enable_websocket"
        case basicAuthEnabled = "basic_auth_enabled"
        case basicAuthUser = "basic_auth_user"
        case basicAuthPass = "basic_auth_pass"
        case dnsSyncEnabled = "dns_sync_enabled"
        case certId = "cert_id"
        case wafConfig = "waf_config"
        case remark
    }

    public init(
        name: String,
        enabled: Bool = true,
        domains: [String],
        regions: [EdgeRegion],
        originUrl: String,
        originNodeId: Int64? = nil,
        originHostHeader: String = "",
        preserveHost: Bool = false,
        originInsecureTls: Bool = false,
        enableHttps: Bool = true,
        forceHttps: Bool = true,
        enableWebsocket: Bool = true,
        basicAuthEnabled: Bool = false,
        basicAuthUser: String = "",
        basicAuthPass: String? = nil,
        dnsSyncEnabled: Bool = false,
        certId: Int64? = nil,
        wafConfig: EdgeWafConfig = .default,
        remark: String = ""
    ) {
        self.name = name
        self.enabled = enabled
        self.domains = domains
        self.regions = regions
        self.originUrl = originUrl
        self.originNodeId = originNodeId
        self.originHostHeader = originHostHeader
        self.preserveHost = preserveHost
        self.originInsecureTls = originInsecureTls
        self.enableHttps = enableHttps
        self.forceHttps = forceHttps
        self.enableWebsocket = enableWebsocket
        self.basicAuthEnabled = basicAuthEnabled
        self.basicAuthUser = basicAuthUser
        self.basicAuthPass = basicAuthPass
        self.dnsSyncEnabled = dnsSyncEnabled
        self.certId = certId
        self.wafConfig = wafConfig
        self.remark = remark
    }
}

public struct UpdateNodeEdgeRequest: Codable, Sendable, Equatable {
    public var edgeEnabled: Bool
    public var edgeRegion: EdgeRegion?
    public var edgeHttpPort: Int
    public var edgeHttpsPort: Int

    enum CodingKeys: String, CodingKey {
        case edgeEnabled = "edge_enabled"
        case edgeRegion = "edge_region"
        case edgeHttpPort = "edge_http_port"
        case edgeHttpsPort = "edge_https_port"
    }

    public init(edgeEnabled: Bool, edgeRegion: EdgeRegion? = nil, edgeHttpPort: Int = 80, edgeHttpsPort: Int = 443) {
        self.edgeEnabled = edgeEnabled
        self.edgeRegion = edgeRegion
        self.edgeHttpPort = edgeHttpPort
        self.edgeHttpsPort = edgeHttpsPort
    }
}

public struct IssueEdgeCertRequest: Codable, Sendable, Equatable {
    public var domain: String
    public var dnsProvider: String?
    public var includeApex: Bool

    enum CodingKeys: String, CodingKey {
        case domain
        case dnsProvider = "dns_provider"
        case includeApex = "include_apex"
    }

    public init(domain: String, dnsProvider: String? = nil, includeApex: Bool = true) {
        self.domain = domain
        self.dnsProvider = dnsProvider
        self.includeApex = includeApex
    }
}

public struct UploadEdgeCertRequest: Codable, Sendable, Equatable {
    public var domain: String
    public var certPem: String
    public var keyPem: String

    enum CodingKeys: String, CodingKey {
        case domain
        case certPem = "cert_pem"
        case keyPem = "key_pem"
    }

    public init(domain: String, certPem: String, keyPem: String) {
        self.domain = domain
        self.certPem = certPem
        self.keyPem = keyPem
    }
}

public struct EdgeNodeUpdateResponse: Codable, Sendable, Equatable {
    public var node: NodeView
    public var warnings: [String]

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        node = try c.decode(NodeView.self, forKey: .node)
        warnings = try c.decodeIfPresent([String].self, forKey: .warnings) ?? []
    }
}
