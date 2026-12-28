import Foundation

public struct RuleTarget: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var host: String
    public var port: Int
    public var enabled: Bool
    public var landingNodeId: Int64?
    public var landingProtocol: LandingProtocolKind?

    public var id: String { "\(host):\(port):\(landingNodeId ?? 0):\(landingProtocol?.rawValue ?? "")" }

    enum CodingKeys: String, CodingKey {
        case host, port, enabled
        case landingNodeId = "landing_node_id"
        case landingProtocol = "landing_protocol"
    }

    public init(
        host: String,
        port: Int,
        enabled: Bool = true,
        landingNodeId: Int64? = nil,
        landingProtocol: LandingProtocolKind? = nil
    ) {
        self.host = host
        self.port = port
        self.enabled = enabled
        self.landingNodeId = landingNodeId
        self.landingProtocol = landingProtocol
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        host = try c.decode(String.self, forKey: .host)
        port = try c.decode(Int.self, forKey: .port)
        enabled = try c.decodeIfPresent(Bool.self, forKey: .enabled) ?? true
        landingNodeId = try c.decodeIfPresent(Int64.self, forKey: .landingNodeId)
        landingProtocol = try c.decodeIfPresent(LandingProtocolKind.self, forKey: .landingProtocol)
    }

    public var displayAddress: String {
        host.contains(":") && !host.hasPrefix("[") ? "[\(host)]:\(port)" : "\(host):\(port)"
    }
}

public struct RuleHopEndpoint: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var nodeId: Int64
    public var port: Int
    public var outboundIp: String?
    public var enabled: Bool

    public var id: String { "\(nodeId):\(port):\(outboundIp ?? "")" }

    enum CodingKeys: String, CodingKey {
        case nodeId = "node_id"
        case port
        case outboundIp = "outbound_ip"
        case enabled
    }

    public init(nodeId: Int64, port: Int = 0, outboundIp: String? = nil, enabled: Bool = true) {
        self.nodeId = nodeId
        self.port = port
        self.outboundIp = outboundIp
        self.enabled = enabled
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        nodeId = try c.decode(Int64.self, forKey: .nodeId)
        port = try c.decodeIfPresent(Int.self, forKey: .port) ?? 0
        outboundIp = try c.decodeIfPresent(String.self, forKey: .outboundIp)
        enabled = try c.decodeIfPresent(Bool.self, forKey: .enabled) ?? true
    }
}

public struct RuleHopStage: Codable, Sendable, Equatable, Hashable {
    public var nodes: [RuleHopEndpoint]
    public var loadBalanceStrategy: LoadBalanceStrategy
    public var proxyProtocol: Bool

    enum CodingKeys: String, CodingKey {
        case nodes
        case loadBalanceStrategy = "load_balance_strategy"
        case proxyProtocol = "proxy_protocol"
    }

    public init(
        nodes: [RuleHopEndpoint] = [],
        loadBalanceStrategy: LoadBalanceStrategy = .first,
        proxyProtocol: Bool = false
    ) {
        self.nodes = nodes
        self.loadBalanceStrategy = loadBalanceStrategy
        self.proxyProtocol = proxyProtocol
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        nodes = try c.decodeIfPresent([RuleHopEndpoint].self, forKey: .nodes) ?? []
        loadBalanceStrategy = try c.decodeIfPresent(LoadBalanceStrategy.self, forKey: .loadBalanceStrategy) ?? .first
        proxyProtocol = try c.decodeIfPresent(Bool.self, forKey: .proxyProtocol) ?? false
    }
}

public struct ForwardRule: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var id: Int64
    public var name: String
    public var enabled: Bool
    public var mode: RuleMode
    public var `protocol`: ForwardProtocol
    public var entryNodeId: Int64
    public var listenPort: Int
    public var entryOutboundIp: String?
    public var exitNodeId: Int64?
    public var ixPort: Int?
    public var exitOutboundIp: String?
    public var egressNodeId: Int64?
    public var egressPort: Int?
    public var egressOutboundIp: String?
    public var egressProxyProtocol: Bool
    public var entryHops: [RuleHopEndpoint]
    public var exitHops: [RuleHopEndpoint]
    public var ixLoadBalanceStrategy: LoadBalanceStrategy
    public var egressStages: [RuleHopStage]
    public var targets: [RuleTarget]
    public var loadBalanceStrategy: LoadBalanceStrategy
    public var proxyProtocolSend: ProxyProtocolVersion
    public var ixProxyProtocol: Bool
    public var uploadBytes: Int64
    public var downloadBytes: Int64
    public var ruleGroup: RuleGroup
    public var remark: String
    public var createdAt: String

    enum CodingKeys: String, CodingKey {
        case id, name, enabled, mode
        case `protocol`
        case entryNodeId = "entry_node_id"
        case listenPort = "listen_port"
        case entryOutboundIp = "entry_outbound_ip"
        case exitNodeId = "exit_node_id"
        case ixPort = "ix_port"
        case exitOutboundIp = "exit_outbound_ip"
        case egressNodeId = "egress_node_id"
        case egressPort = "egress_port"
        case egressOutboundIp = "egress_outbound_ip"
        case egressProxyProtocol = "egress_proxy_protocol"
        case entryHops = "entry_hops"
        case exitHops = "exit_hops"
        case ixLoadBalanceStrategy = "ix_load_balance_strategy"
        case egressStages = "egress_stages"
        case targets
        case loadBalanceStrategy = "load_balance_strategy"
        case proxyProtocolSend = "proxy_protocol_send"
        case ixProxyProtocol = "ix_proxy_protocol"
        case uploadBytes = "upload_bytes"
        case downloadBytes = "download_bytes"
        case ruleGroup = "rule_group"
        case remark
        case createdAt = "created_at"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(Int64.self, forKey: .id)
        name = try c.decode(String.self, forKey: .name)
        enabled = try c.decodeIfPresent(Bool.self, forKey: .enabled) ?? true
        mode = try c.decodeIfPresent(RuleMode.self, forKey: .mode) ?? .direct
        `protocol` = try c.decodeIfPresent(ForwardProtocol.self, forKey: .protocol) ?? .tcp
        entryNodeId = try c.decodeIfPresent(Int64.self, forKey: .entryNodeId) ?? 0
        listenPort = try c.decodeIfPresent(Int.self, forKey: .listenPort) ?? 0
        entryOutboundIp = try c.decodeIfPresent(String.self, forKey: .entryOutboundIp)
        exitNodeId = try c.decodeIfPresent(Int64.self, forKey: .exitNodeId)
        ixPort = try c.decodeIfPresent(Int.self, forKey: .ixPort)
        exitOutboundIp = try c.decodeIfPresent(String.self, forKey: .exitOutboundIp)
        egressNodeId = try c.decodeIfPresent(Int64.self, forKey: .egressNodeId)
        egressPort = try c.decodeIfPresent(Int.self, forKey: .egressPort)
        egressOutboundIp = try c.decodeIfPresent(String.self, forKey: .egressOutboundIp)
        egressProxyProtocol = try c.decodeIfPresent(Bool.self, forKey: .egressProxyProtocol) ?? false
        entryHops = try c.decodeIfPresent([RuleHopEndpoint].self, forKey: .entryHops) ?? []
        exitHops = try c.decodeIfPresent([RuleHopEndpoint].self, forKey: .exitHops) ?? []
        ixLoadBalanceStrategy = try c.decodeIfPresent(LoadBalanceStrategy.self, forKey: .ixLoadBalanceStrategy) ?? .first
        egressStages = try c.decodeIfPresent([RuleHopStage].self, forKey: .egressStages) ?? []
        targets = try c.decodeIfPresent([RuleTarget].self, forKey: .targets) ?? []
        loadBalanceStrategy = try c.decodeIfPresent(LoadBalanceStrategy.self, forKey: .loadBalanceStrategy) ?? .first
        proxyProtocolSend = try c.decodeIfPresent(ProxyProtocolVersion.self, forKey: .proxyProtocolSend) ?? .off
        ixProxyProtocol = try c.decodeIfPresent(Bool.self, forKey: .ixProxyProtocol) ?? false
        uploadBytes = try c.decodeIfPresent(Int64.self, forKey: .uploadBytes) ?? 0
        downloadBytes = try c.decodeIfPresent(Int64.self, forKey: .downloadBytes) ?? 0
        ruleGroup = try c.decodeIfPresent(RuleGroup.self, forKey: .ruleGroup) ?? .other
        remark = try c.decodeIfPresent(String.self, forKey: .remark) ?? ""
        createdAt = try c.decodeIfPresent(String.self, forKey: .createdAt) ?? ""
    }

    public var effectiveEntryHops: [RuleHopEndpoint] {
        if !entryHops.isEmpty { return entryHops }
        return [RuleHopEndpoint(nodeId: entryNodeId, port: listenPort, outboundIp: entryOutboundIp, enabled: true)]
    }

    public var effectiveExitHops: [RuleHopEndpoint] {
        guard mode == .ixChain else { return [] }
        if !exitHops.isEmpty { return exitHops }
        guard let exitNodeId else { return [] }
        return [RuleHopEndpoint(nodeId: exitNodeId, port: ixPort ?? 0, outboundIp: exitOutboundIp, enabled: true)]
    }

    public var effectiveEgressStages: [RuleHopStage] {
        if !egressStages.isEmpty { return egressStages }
        guard let egressNodeId else { return [] }
        return [
            RuleHopStage(
                nodes: [RuleHopEndpoint(nodeId: egressNodeId, port: egressPort ?? 0, outboundIp: egressOutboundIp, enabled: true)],
                loadBalanceStrategy: .first,
                proxyProtocol: egressProxyProtocol
            )
        ]
    }

    public var allNodeIds: [Int64] {
        var ids: [Int64] = []
        func appendUnique(_ id: Int64) {
            if id > 0 && !ids.contains(id) { ids.append(id) }
        }
        effectiveEntryHops.forEach { appendUnique($0.nodeId) }
        effectiveExitHops.forEach { appendUnique($0.nodeId) }
        effectiveEgressStages.forEach { stage in
            stage.nodes.forEach { appendUnique($0.nodeId) }
        }
        return ids
    }
}

public struct CreateRuleRequest: Codable, Sendable, Equatable {
    public var name: String
    public var enabled: Bool
    public var mode: RuleMode
    public var `protocol`: ForwardProtocol
    public var entryNodeId: Int64
    public var listenPort: Int?
    public var entryOutboundIp: String?
    public var exitNodeId: Int64?
    public var ixPort: Int?
    public var exitOutboundIp: String?
    public var egressNodeId: Int64?
    public var egressPort: Int?
    public var egressOutboundIp: String?
    public var egressProxyProtocol: Bool
    public var entryHops: [RuleHopEndpoint]
    public var exitHops: [RuleHopEndpoint]
    public var ixLoadBalanceStrategy: LoadBalanceStrategy
    public var egressStages: [RuleHopStage]
    public var targets: [RuleTarget]
    public var loadBalanceStrategy: LoadBalanceStrategy
    public var proxyProtocolSend: ProxyProtocolVersion
    public var ixProxyProtocol: Bool
    public var ruleGroup: RuleGroup
    public var remark: String

    enum CodingKeys: String, CodingKey {
        case name, enabled, mode
        case `protocol`
        case entryNodeId = "entry_node_id"
        case listenPort = "listen_port"
        case entryOutboundIp = "entry_outbound_ip"
        case exitNodeId = "exit_node_id"
        case ixPort = "ix_port"
        case exitOutboundIp = "exit_outbound_ip"
        case egressNodeId = "egress_node_id"
        case egressPort = "egress_port"
        case egressOutboundIp = "egress_outbound_ip"
        case egressProxyProtocol = "egress_proxy_protocol"
        case entryHops = "entry_hops"
        case exitHops = "exit_hops"
        case ixLoadBalanceStrategy = "ix_load_balance_strategy"
        case egressStages = "egress_stages"
        case targets
        case loadBalanceStrategy = "load_balance_strategy"
        case proxyProtocolSend = "proxy_protocol_send"
        case ixProxyProtocol = "ix_proxy_protocol"
        case ruleGroup = "rule_group"
        case remark
    }

    public init(
        name: String,
        enabled: Bool = true,
        mode: RuleMode = .direct,
        protocol kind: ForwardProtocol = .tcp,
        entryNodeId: Int64,
        listenPort: Int? = nil,
        entryOutboundIp: String? = nil,
        exitNodeId: Int64? = nil,
        ixPort: Int? = nil,
        exitOutboundIp: String? = nil,
        egressNodeId: Int64? = nil,
        egressPort: Int? = nil,
        egressOutboundIp: String? = nil,
        egressProxyProtocol: Bool = false,
        entryHops: [RuleHopEndpoint] = [],
        exitHops: [RuleHopEndpoint] = [],
        ixLoadBalanceStrategy: LoadBalanceStrategy = .first,
        egressStages: [RuleHopStage] = [],
        targets: [RuleTarget],
        loadBalanceStrategy: LoadBalanceStrategy = .first,
        proxyProtocolSend: ProxyProtocolVersion = .off,
        ixProxyProtocol: Bool = true,
        ruleGroup: RuleGroup = .dedicatedOnly,
        remark: String = ""
    ) {
        self.name = name
        self.enabled = enabled
        self.mode = mode
        self.`protocol` = kind
        self.entryNodeId = entryNodeId
        self.listenPort = listenPort
        self.entryOutboundIp = entryOutboundIp
        self.exitNodeId = exitNodeId
        self.ixPort = ixPort
        self.exitOutboundIp = exitOutboundIp
        self.egressNodeId = egressNodeId
        self.egressPort = egressPort
        self.egressOutboundIp = egressOutboundIp
        self.egressProxyProtocol = egressProxyProtocol
        self.entryHops = entryHops
        self.exitHops = exitHops
        self.ixLoadBalanceStrategy = ixLoadBalanceStrategy
        self.egressStages = egressStages
        self.targets = targets
        self.loadBalanceStrategy = loadBalanceStrategy
        self.proxyProtocolSend = proxyProtocolSend
        self.ixProxyProtocol = ixProxyProtocol
        self.ruleGroup = ruleGroup
        self.remark = remark
    }
}

public struct UpdateRuleRequest: Encodable, Sendable, Equatable {
    public var name: String?
    public var enabled: Bool?
    public var mode: RuleMode?
    public var `protocol`: ForwardProtocol?
    public var entryNodeId: Int64?
    public var listenPort: Int?
    public var entryOutboundIp: PatchField<String> = .unchanged
    public var exitNodeId: PatchField<Int64> = .unchanged
    public var ixPort: PatchField<Int> = .unchanged
    public var exitOutboundIp: PatchField<String> = .unchanged
    public var egressNodeId: PatchField<Int64> = .unchanged
    public var egressPort: PatchField<Int> = .unchanged
    public var egressOutboundIp: PatchField<String> = .unchanged
    public var egressProxyProtocol: Bool?
    public var entryHops: [RuleHopEndpoint]?
    public var exitHops: [RuleHopEndpoint]?
    public var ixLoadBalanceStrategy: LoadBalanceStrategy?
    public var egressStages: [RuleHopStage]?
    public var targets: [RuleTarget]?
    public var loadBalanceStrategy: LoadBalanceStrategy?
    public var proxyProtocolSend: ProxyProtocolVersion?
    public var ixProxyProtocol: Bool?
    public var ruleGroup: RuleGroup?
    public var remark: String?

    public init() {}

    enum CodingKeys: String, CodingKey {
        case name, enabled, mode
        case `protocol`
        case entryNodeId = "entry_node_id"
        case listenPort = "listen_port"
        case entryOutboundIp = "entry_outbound_ip"
        case exitNodeId = "exit_node_id"
        case ixPort = "ix_port"
        case exitOutboundIp = "exit_outbound_ip"
        case egressNodeId = "egress_node_id"
        case egressPort = "egress_port"
        case egressOutboundIp = "egress_outbound_ip"
        case egressProxyProtocol = "egress_proxy_protocol"
        case entryHops = "entry_hops"
        case exitHops = "exit_hops"
        case ixLoadBalanceStrategy = "ix_load_balance_strategy"
        case egressStages = "egress_stages"
        case targets
        case loadBalanceStrategy = "load_balance_strategy"
        case proxyProtocolSend = "proxy_protocol_send"
        case ixProxyProtocol = "ix_proxy_protocol"
        case ruleGroup = "rule_group"
        case remark
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encodeIfPresent(name, forKey: .name)
        try c.encodeIfPresent(enabled, forKey: .enabled)
        try c.encodeIfPresent(mode, forKey: .mode)
        try c.encodeIfPresent(`protocol`, forKey: .protocol)
        try c.encodeIfPresent(entryNodeId, forKey: .entryNodeId)
        try c.encodeIfPresent(listenPort, forKey: .listenPort)
        try entryOutboundIp.encode(to: &c, forKey: .entryOutboundIp)
        try exitNodeId.encode(to: &c, forKey: .exitNodeId)
        try ixPort.encode(to: &c, forKey: .ixPort)
        try exitOutboundIp.encode(to: &c, forKey: .exitOutboundIp)
        try egressNodeId.encode(to: &c, forKey: .egressNodeId)
        try egressPort.encode(to: &c, forKey: .egressPort)
        try egressOutboundIp.encode(to: &c, forKey: .egressOutboundIp)
        try c.encodeIfPresent(egressProxyProtocol, forKey: .egressProxyProtocol)
        try c.encodeIfPresent(entryHops, forKey: .entryHops)
        try c.encodeIfPresent(exitHops, forKey: .exitHops)
        try c.encodeIfPresent(ixLoadBalanceStrategy, forKey: .ixLoadBalanceStrategy)
        try c.encodeIfPresent(egressStages, forKey: .egressStages)
        try c.encodeIfPresent(targets, forKey: .targets)
        try c.encodeIfPresent(loadBalanceStrategy, forKey: .loadBalanceStrategy)
        try c.encodeIfPresent(proxyProtocolSend, forKey: .proxyProtocolSend)
        try c.encodeIfPresent(ixProxyProtocol, forKey: .ixProxyProtocol)
        try c.encodeIfPresent(ruleGroup, forKey: .ruleGroup)
        try c.encodeIfPresent(remark, forKey: .remark)
    }
}

public enum BatchRuleAction: Encodable, Sendable, Equatable {
    case enable
    case disable
    case delete
    case setGroup(RuleGroup)
    case setLoadBalance(LoadBalanceStrategy)

    enum CodingKeys: String, CodingKey {
        case op
        case ruleGroup = "rule_group"
        case loadBalanceStrategy = "load_balance_strategy"
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .enable:
            try c.encode("enable", forKey: .op)
        case .disable:
            try c.encode("disable", forKey: .op)
        case .delete:
            try c.encode("delete", forKey: .op)
        case .setGroup(let group):
            try c.encode("set_group", forKey: .op)
            try c.encode(group, forKey: .ruleGroup)
        case .setLoadBalance(let strategy):
            try c.encode("set_load_balance", forKey: .op)
            try c.encode(strategy, forKey: .loadBalanceStrategy)
        }
    }
}

public struct BatchRuleOperationRequest: Encodable, Sendable, Equatable {
    public var ruleIds: [Int64]
    public var action: BatchRuleAction

    enum CodingKeys: String, CodingKey {
        case ruleIds = "rule_ids"
        case action
    }

    public init(ruleIds: [Int64], action: BatchRuleAction) {
        self.ruleIds = ruleIds
        self.action = action
    }
}

public struct BatchRuleOperationResponse: Codable, Sendable, Equatable {
    public var affectedCount: Int
    public var rules: [ForwardRule]

    enum CodingKeys: String, CodingKey {
        case affectedCount = "affected_count"
        case rules
    }
}

public struct BatchDiagnoseRequest: Codable, Sendable, Equatable {
    public var ruleIds: [Int64]

    enum CodingKeys: String, CodingKey {
        case ruleIds = "rule_ids"
    }

    public init(ruleIds: [Int64]) {
        self.ruleIds = ruleIds
    }
}

// MARK: - Diagnostics & Looking Glass

public struct DiagTargetResult: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var target: String
    public var ok: Bool
    public var latencyMs: Int?
    public var error: String?
    public var detail: String?

    public var id: String { target }

    enum CodingKeys: String, CodingKey {
        case target, ok
        case latencyMs = "latency_ms"
        case error, detail
    }
}

public struct RuleDiagHop: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var role: String
    public var hopIndex: Int
    public var nodeId: Int64
    public var nodeName: String
    public var nodeRegion: String
    public var ok: Bool
    public var error: String?
    public var results: [DiagTargetResult]

    public var id: String { "\(role)-\(hopIndex)-\(nodeId)" }

    enum CodingKeys: String, CodingKey {
        case role
        case hopIndex = "hop_index"
        case nodeId = "node_id"
        case nodeName = "node_name"
        case nodeRegion = "node_region"
        case ok, error, results
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        role = try c.decode(String.self, forKey: .role)
        hopIndex = try c.decodeIfPresent(Int.self, forKey: .hopIndex) ?? 0
        nodeId = try c.decode(Int64.self, forKey: .nodeId)
        nodeName = try c.decode(String.self, forKey: .nodeName)
        nodeRegion = try c.decodeIfPresent(String.self, forKey: .nodeRegion) ?? ""
        ok = try c.decodeIfPresent(Bool.self, forKey: .ok) ?? false
        error = try c.decodeIfPresent(String.self, forKey: .error)
        results = try c.decodeIfPresent([DiagTargetResult].self, forKey: .results) ?? []
    }
}

public struct RuleDiagBackendSummary: Codable, Sendable, Equatable, Hashable {
    public var sent: Int
    public var failed: Int
    public var received: Int
}

public struct RuleDiagResponse: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var ruleId: Int64
    public var ruleName: String
    public var mode: RuleMode
    public var inbound: RuleDiagHop
    public var outbounds: [RuleDiagHop]
    public var backend: RuleDiagBackendSummary

    public var id: Int64 { ruleId }

    enum CodingKeys: String, CodingKey {
        case ruleId = "rule_id"
        case ruleName = "rule_name"
        case mode, inbound, outbounds, backend
    }

    public var overallOK: Bool {
        inbound.ok && outbounds.allSatisfy(\.ok)
    }
}

public struct LookingGlassProbeSpec: Codable, Sendable, Equatable, Hashable {
    public var nodeId: Int64
    public var outboundBindIpv4: String?

    enum CodingKeys: String, CodingKey {
        case nodeId = "node_id"
        case outboundBindIpv4 = "outbound_bind_ipv4"
    }

    public init(nodeId: Int64, outboundBindIpv4: String? = nil) {
        self.nodeId = nodeId
        self.outboundBindIpv4 = outboundBindIpv4
    }
}

public struct LookingGlassRequest: Codable, Sendable, Equatable {
    public var target: String
    public var defaultPort: Int?
    public var `protocol`: ForwardProtocol
    public var probes: [LookingGlassProbeSpec]

    enum CodingKeys: String, CodingKey {
        case target
        case defaultPort = "default_port"
        case `protocol`
        case probes
    }

    public init(
        target: String,
        defaultPort: Int? = nil,
        protocol kind: ForwardProtocol = .tcp,
        probes: [LookingGlassProbeSpec]
    ) {
        self.target = target
        self.defaultPort = defaultPort
        self.`protocol` = kind
        self.probes = probes
    }
}

public struct LookingGlassResultItem: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var nodeId: Int64
    public var nodeName: String
    public var nodeRole: NodeRole
    public var nodeRegion: String
    public var nodeCountry: String
    public var nodeLineTag: String
    public var outboundBindIpv4: String?
    public var interfaceName: String?
    public var ok: Bool
    public var latencyMs: Int?
    public var error: String?
    public var detail: String?

    public var id: String { "\(nodeId)-\(outboundBindIpv4 ?? "auto")" }

    enum CodingKeys: String, CodingKey {
        case nodeId = "node_id"
        case nodeName = "node_name"
        case nodeRole = "node_role"
        case nodeRegion = "node_region"
        case nodeCountry = "node_country"
        case nodeLineTag = "node_line_tag"
        case outboundBindIpv4 = "outbound_bind_ipv4"
        case interfaceName = "interface_name"
        case ok
        case latencyMs = "latency_ms"
        case error, detail
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        nodeId = try c.decode(Int64.self, forKey: .nodeId)
        nodeName = try c.decode(String.self, forKey: .nodeName)
        nodeRole = try c.decode(NodeRole.self, forKey: .nodeRole)
        nodeRegion = try c.decodeIfPresent(String.self, forKey: .nodeRegion) ?? ""
        nodeCountry = try c.decodeIfPresent(String.self, forKey: .nodeCountry) ?? ""
        nodeLineTag = try c.decodeIfPresent(String.self, forKey: .nodeLineTag) ?? ""
        outboundBindIpv4 = try c.decodeIfPresent(String.self, forKey: .outboundBindIpv4)
        interfaceName = try c.decodeIfPresent(String.self, forKey: .interfaceName)
        ok = try c.decodeIfPresent(Bool.self, forKey: .ok) ?? false
        latencyMs = try c.decodeIfPresent(Int.self, forKey: .latencyMs)
        error = try c.decodeIfPresent(String.self, forKey: .error)
        detail = try c.decodeIfPresent(String.self, forKey: .detail)
    }
}

public struct LookingGlassResponse: Codable, Sendable, Equatable {
    public var target: String
    public var `protocol`: ForwardProtocol
    public var results: [LookingGlassResultItem]
}

public struct RulePrefill: Sendable, Equatable, Identifiable {
    public let id = UUID()
    public var name: String?
    public var mode: RuleMode?
    public var `protocol`: ForwardProtocol?
    public var entryNodeId: Int64?
    public var entryOutboundIp: String?
    public var exitNodeId: Int64?
    public var exitOutboundIp: String?
    public var egressNodeId: Int64?
    public var egressOutboundIp: String?
    public var targets: [RuleTarget]?
    public var ruleGroup: RuleGroup?

    public init(
        name: String? = nil,
        mode: RuleMode? = nil,
        protocol kind: ForwardProtocol? = nil,
        entryNodeId: Int64? = nil,
        entryOutboundIp: String? = nil,
        exitNodeId: Int64? = nil,
        exitOutboundIp: String? = nil,
        egressNodeId: Int64? = nil,
        egressOutboundIp: String? = nil,
        targets: [RuleTarget]? = nil,
        ruleGroup: RuleGroup? = nil
    ) {
        self.name = name
        self.mode = mode
        self.`protocol` = kind
        self.entryNodeId = entryNodeId
        self.entryOutboundIp = entryOutboundIp
        self.exitNodeId = exitNodeId
        self.exitOutboundIp = exitOutboundIp
        self.egressNodeId = egressNodeId
        self.egressOutboundIp = egressOutboundIp
        self.targets = targets
        self.ruleGroup = ruleGroup
    }
}
