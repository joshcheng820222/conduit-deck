import Foundation

public struct RuleLatencyReport: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var ruleId: Int64
    public var target: String
    public var lastMs: Double?
    public var avgMs: Double?
    public var samples: Int
    public var lossPct: Double

    public var id: String { "\(ruleId)-\(target)" }

    enum CodingKeys: String, CodingKey {
        case ruleId = "rule_id"
        case target
        case lastMs = "last_ms"
        case avgMs = "avg_ms"
        case samples
        case lossPct = "loss_pct"
    }
}

public struct HopLatencyReport: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var ruleId: Int64
    public var nodeId: Int64
    public var target: String
    public var lastMs: Double?
    public var avgMs: Double?
    public var samples: Int
    public var lossPct: Double
    public var updatedAt: Int64

    public var id: String { "\(ruleId)-\(nodeId)-\(target)" }

    enum CodingKeys: String, CodingKey {
        case ruleId = "rule_id"
        case nodeId = "node_id"
        case target
        case lastMs = "last_ms"
        case avgMs = "avg_ms"
        case samples
        case lossPct = "loss_pct"
        case updatedAt = "updated_at"
    }
}

public struct HopLatencyPoint: Codable, Sendable, Equatable, Hashable {
    public var ts: Int64
    public var rttMs: Double?
    public var lossPct: Double

    enum CodingKeys: String, CodingKey {
        case ts
        case rttMs = "rtt_ms"
        case lossPct = "loss_pct"
    }
}

public struct HopLatencyHistorySeries: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var ruleId: Int64
    public var nodeId: Int64
    public var target: String
    public var points: [HopLatencyPoint]

    public var id: String { "\(ruleId)-\(nodeId)-\(target)" }

    enum CodingKeys: String, CodingKey {
        case ruleId = "rule_id"
        case nodeId = "node_id"
        case target, points
    }
}

public struct LatencyHistoryResponse: Codable, Sendable, Equatable {
    public var generatedAt: Int64
    public var windowSecs: UInt64
    public var series: [HopLatencyHistorySeries]

    enum CodingKeys: String, CodingKey {
        case generatedAt = "generated_at"
        case windowSecs = "window_secs"
        case series
    }
}

public struct OverviewResponse: Codable, Sendable, Equatable {
    public var totalNodes: Int
    public var onlineNodes: Int
    public var entryNodes: Int
    public var exitNodes: Int
    public var totalRules: Int
    public var activeRules: Int
    public var ixChainRules: Int
    public var activeConnections: Int
    public var totalUploadBytes: Int64
    public var totalDownloadBytes: Int64
    public var nodes: [NodeView]
    public var rules: [ForwardRule]
    public var ruleLatencies: [RuleLatencyReport]
    public var hopLatencies: [HopLatencyReport]
    public var currentRevision: UInt64
    public var targetNodeVersion: String?

    enum CodingKeys: String, CodingKey {
        case totalNodes = "total_nodes"
        case onlineNodes = "online_nodes"
        case entryNodes = "entry_nodes"
        case exitNodes = "exit_nodes"
        case totalRules = "total_rules"
        case activeRules = "active_rules"
        case ixChainRules = "ix_chain_rules"
        case activeConnections = "active_connections"
        case totalUploadBytes = "total_upload_bytes"
        case totalDownloadBytes = "total_download_bytes"
        case nodes, rules
        case ruleLatencies = "rule_latencies"
        case hopLatencies = "hop_latencies"
        case currentRevision = "current_revision"
        case targetNodeVersion = "target_node_version"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        totalNodes = try c.decodeIfPresent(Int.self, forKey: .totalNodes) ?? 0
        onlineNodes = try c.decodeIfPresent(Int.self, forKey: .onlineNodes) ?? 0
        entryNodes = try c.decodeIfPresent(Int.self, forKey: .entryNodes) ?? 0
        exitNodes = try c.decodeIfPresent(Int.self, forKey: .exitNodes) ?? 0
        totalRules = try c.decodeIfPresent(Int.self, forKey: .totalRules) ?? 0
        activeRules = try c.decodeIfPresent(Int.self, forKey: .activeRules) ?? 0
        ixChainRules = try c.decodeIfPresent(Int.self, forKey: .ixChainRules) ?? 0
        activeConnections = try c.decodeIfPresent(Int.self, forKey: .activeConnections) ?? 0
        totalUploadBytes = try c.decodeIfPresent(Int64.self, forKey: .totalUploadBytes) ?? 0
        totalDownloadBytes = try c.decodeIfPresent(Int64.self, forKey: .totalDownloadBytes) ?? 0
        nodes = try c.decodeIfPresent([NodeView].self, forKey: .nodes) ?? []
        rules = try c.decodeIfPresent([ForwardRule].self, forKey: .rules) ?? []
        ruleLatencies = try c.decodeIfPresent([RuleLatencyReport].self, forKey: .ruleLatencies) ?? []
        hopLatencies = try c.decodeIfPresent([HopLatencyReport].self, forKey: .hopLatencies) ?? []
        currentRevision = try c.decodeIfPresent(UInt64.self, forKey: .currentRevision) ?? 0
        targetNodeVersion = try c.decodeIfPresent(String.self, forKey: .targetNodeVersion)
    }
}

public struct RuleLiveRate: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var ruleId: Int64
    public var uploadBps: UInt64
    public var downloadBps: UInt64

    public var id: Int64 { ruleId }

    enum CodingKeys: String, CodingKey {
        case ruleId = "rule_id"
        case uploadBps = "upload_bps"
        case downloadBps = "download_bps"
    }
}

public struct NodeLiveRate: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var nodeId: Int64
    public var uploadBps: UInt64
    public var downloadBps: UInt64

    public var id: Int64 { nodeId }

    enum CodingKeys: String, CodingKey {
        case nodeId = "node_id"
        case uploadBps = "upload_bps"
        case downloadBps = "download_bps"
    }
}

public struct NodeRuleLiveRate: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var nodeId: Int64
    public var ruleId: Int64
    public var uploadBps: UInt64
    public var downloadBps: UInt64

    public var id: String { "\(nodeId)-\(ruleId)" }

    enum CodingKeys: String, CodingKey {
        case nodeId = "node_id"
        case ruleId = "rule_id"
        case uploadBps = "upload_bps"
        case downloadBps = "download_bps"
    }
}

public struct TrafficHistoryPoint: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var ts: Int64
    public var uploadBps: UInt64
    public var downloadBps: UInt64

    public var id: Int64 { ts }

    enum CodingKeys: String, CodingKey {
        case ts
        case uploadBps = "upload_bps"
        case downloadBps = "download_bps"
    }

    public init(ts: Int64, uploadBps: UInt64, downloadBps: UInt64) {
        self.ts = ts
        self.uploadBps = uploadBps
        self.downloadBps = downloadBps
    }
}

public struct LiveTrafficResponse: Codable, Sendable, Equatable {
    public var generatedAt: Int64
    public var windowSecs: UInt64
    public var totalUploadBps: UInt64
    public var totalDownloadBps: UInt64
    public var ruleRates: [RuleLiveRate]
    public var nodeRates: [NodeLiveRate]
    public var nodeRuleRates: [NodeRuleLiveRate]
    public var history: [TrafficHistoryPoint]

    enum CodingKeys: String, CodingKey {
        case generatedAt = "generated_at"
        case windowSecs = "window_secs"
        case totalUploadBps = "total_upload_bps"
        case totalDownloadBps = "total_download_bps"
        case ruleRates = "rule_rates"
        case nodeRates = "node_rates"
        case nodeRuleRates = "node_rule_rates"
        case history
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        generatedAt = try c.decodeIfPresent(Int64.self, forKey: .generatedAt) ?? 0
        windowSecs = try c.decodeIfPresent(UInt64.self, forKey: .windowSecs) ?? 600
        totalUploadBps = try c.decodeIfPresent(UInt64.self, forKey: .totalUploadBps) ?? 0
        totalDownloadBps = try c.decodeIfPresent(UInt64.self, forKey: .totalDownloadBps) ?? 0
        ruleRates = try c.decodeIfPresent([RuleLiveRate].self, forKey: .ruleRates) ?? []
        nodeRates = try c.decodeIfPresent([NodeLiveRate].self, forKey: .nodeRates) ?? []
        nodeRuleRates = try c.decodeIfPresent([NodeRuleLiveRate].self, forKey: .nodeRuleRates) ?? []
        history = try c.decodeIfPresent([TrafficHistoryPoint].self, forKey: .history) ?? []
    }
}

// MARK: - Live Mesh

public struct IspNodeFlow: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var nodeId: Int64
    public var nodeName: String
    public var connections: Int
    public var rxBps: UInt64
    public var txBps: UInt64
    public var avgRttMs: Double?

    public var id: Int64 { nodeId }

    enum CodingKeys: String, CodingKey {
        case nodeId = "node_id"
        case nodeName = "node_name"
        case connections
        case rxBps = "rx_bps"
        case txBps = "tx_bps"
        case avgRttMs = "avg_rtt_ms"
    }
}

public struct InboundIspSummary: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var key: String
    public var label: String
    public var subtitle: String
    public var connections: Int
    public var rxBps: UInt64
    public var txBps: UInt64
    public var avgRttMs: Double?
    public var nodeEdges: [IspNodeFlow]

    public var id: String { key }

    enum CodingKeys: String, CodingKey {
        case key, label, subtitle, connections
        case rxBps = "rx_bps"
        case txBps = "tx_bps"
        case avgRttMs = "avg_rtt_ms"
        case nodeEdges = "node_edges"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        key = try c.decode(String.self, forKey: .key)
        label = try c.decode(String.self, forKey: .label)
        subtitle = try c.decodeIfPresent(String.self, forKey: .subtitle) ?? ""
        connections = try c.decodeIfPresent(Int.self, forKey: .connections) ?? 0
        rxBps = try c.decodeIfPresent(UInt64.self, forKey: .rxBps) ?? 0
        txBps = try c.decodeIfPresent(UInt64.self, forKey: .txBps) ?? 0
        avgRttMs = try c.decodeIfPresent(Double.self, forKey: .avgRttMs)
        nodeEdges = try c.decodeIfPresent([IspNodeFlow].self, forKey: .nodeEdges) ?? []
    }
}

public struct MeasuredPeerLink: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var fromNodeId: Int64
    public var toNodeId: Int64
    public var fromName: String
    public var toName: String
    public var connections: Int
    public var tcpConns: Int
    public var udpConns: Int
    public var rxBps: UInt64
    public var txBps: UInt64
    public var avgRttMs: Double?
    public var retransPct: Double
    public var congested: Bool

    public var id: String { "\(fromNodeId)->\(toNodeId)" }

    enum CodingKeys: String, CodingKey {
        case fromNodeId = "from_node_id"
        case toNodeId = "to_node_id"
        case fromName = "from_name"
        case toName = "to_name"
        case connections
        case tcpConns = "tcp_conns"
        case udpConns = "udp_conns"
        case rxBps = "rx_bps"
        case txBps = "tx_bps"
        case avgRttMs = "avg_rtt_ms"
        case retransPct = "retrans_pct"
        case congested
    }
}

public struct EgressPortShare: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var port: Int
    public var sharePct: Double

    public var id: Int { port }

    enum CodingKeys: String, CodingKey {
        case port
        case sharePct = "share_pct"
    }
}

public struct EgressNodeSource: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var nodeId: Int64
    public var nodeName: String
    public var country: String
    public var txBps: UInt64
    public var rxBps: UInt64
    public var connections: Int
    public var tcpConns: Int
    public var udpConns: Int
    public var avgRttMs: Double?
    public var retransPct: Double

    public var id: Int64 { nodeId }

    enum CodingKeys: String, CodingKey {
        case nodeId = "node_id"
        case nodeName = "node_name"
        case country
        case txBps = "tx_bps"
        case rxBps = "rx_bps"
        case connections
        case tcpConns = "tcp_conns"
        case udpConns = "udp_conns"
        case avgRttMs = "avg_rtt_ms"
        case retransPct = "retrans_pct"
    }
}

public struct EgressCategorySummary: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var key: String
    public var label: String
    public var subtitle: String
    public var accent: String
    public var txBps: UInt64
    public var rxBps: UInt64
    public var sharePct: Double
    public var connections: Int
    public var tcpConns: Int
    public var udpConns: Int
    public var avgRttMs: Double?
    public var retransPct: Double
    public var topPorts: [EgressPortShare]
    public var sources: [EgressNodeSource]

    public var id: String { key }

    enum CodingKeys: String, CodingKey {
        case key, label, subtitle, accent
        case txBps = "tx_bps"
        case rxBps = "rx_bps"
        case sharePct = "share_pct"
        case connections
        case tcpConns = "tcp_conns"
        case udpConns = "udp_conns"
        case avgRttMs = "avg_rtt_ms"
        case retransPct = "retrans_pct"
        case topPorts = "top_ports"
        case sources
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        key = try c.decode(String.self, forKey: .key)
        label = try c.decode(String.self, forKey: .label)
        subtitle = try c.decodeIfPresent(String.self, forKey: .subtitle) ?? ""
        accent = try c.decodeIfPresent(String.self, forKey: .accent) ?? ""
        txBps = try c.decodeIfPresent(UInt64.self, forKey: .txBps) ?? 0
        rxBps = try c.decodeIfPresent(UInt64.self, forKey: .rxBps) ?? 0
        sharePct = try c.decodeIfPresent(Double.self, forKey: .sharePct) ?? 0
        connections = try c.decodeIfPresent(Int.self, forKey: .connections) ?? 0
        tcpConns = try c.decodeIfPresent(Int.self, forKey: .tcpConns) ?? 0
        udpConns = try c.decodeIfPresent(Int.self, forKey: .udpConns) ?? 0
        avgRttMs = try c.decodeIfPresent(Double.self, forKey: .avgRttMs)
        retransPct = try c.decodeIfPresent(Double.self, forKey: .retransPct) ?? 0
        topPorts = try c.decodeIfPresent([EgressPortShare].self, forKey: .topPorts) ?? []
        sources = try c.decodeIfPresent([EgressNodeSource].self, forKey: .sources) ?? []
    }
}

public struct NodeEgressTag: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var key: String
    public var label: String
    public var bps: UInt64
    public var connections: Int

    public var id: String { key }
}

public struct NodeFlowSummary: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var nodeId: Int64
    public var kernelDiagReady: Bool
    public var tcpEstablished: Int
    public var udpActive: Int
    public var retransPct: Double
    public var ingressBps: UInt64
    public var egressBps: UInt64
    public var topEgress: [NodeEgressTag]

    public var id: Int64 { nodeId }

    enum CodingKeys: String, CodingKey {
        case nodeId = "node_id"
        case kernelDiagReady = "kernel_diag_ready"
        case tcpEstablished = "tcp_established"
        case udpActive = "udp_active"
        case retransPct = "retrans_pct"
        case ingressBps = "ingress_bps"
        case egressBps = "egress_bps"
        case topEgress = "top_egress"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        nodeId = try c.decode(Int64.self, forKey: .nodeId)
        kernelDiagReady = try c.decodeIfPresent(Bool.self, forKey: .kernelDiagReady) ?? false
        tcpEstablished = try c.decodeIfPresent(Int.self, forKey: .tcpEstablished) ?? 0
        udpActive = try c.decodeIfPresent(Int.self, forKey: .udpActive) ?? 0
        retransPct = try c.decodeIfPresent(Double.self, forKey: .retransPct) ?? 0
        ingressBps = try c.decodeIfPresent(UInt64.self, forKey: .ingressBps) ?? 0
        egressBps = try c.decodeIfPresent(UInt64.self, forKey: .egressBps) ?? 0
        topEgress = try c.decodeIfPresent([NodeEgressTag].self, forKey: .topEgress) ?? []
    }
}

public struct MeasuredRelayChain: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var nodeIds: [Int64]
    public var nodeNames: [String]
    public var hopCount: Int
    public var bottleneckBps: UInt64
    public var totalRttMs: Double?
    public var maxRetransPct: Double
    public var egressLabel: String?

    public var id: String { nodeIds.map(String.init).joined(separator: "-") + (egressLabel ?? "") }

    enum CodingKeys: String, CodingKey {
        case nodeIds = "node_ids"
        case nodeNames = "node_names"
        case hopCount = "hop_count"
        case bottleneckBps = "bottleneck_bps"
        case totalRttMs = "total_rtt_ms"
        case maxRetransPct = "max_retrans_pct"
        case egressLabel = "egress_label"
    }
}

public struct LiveMeshSnapshotResponse: Codable, Sendable, Equatable {
    public var generatedAt: Int64
    public var totalNodes: Int
    public var onlineNodes: Int
    public var measuredNodes: Int
    public var totalIngressBps: UInt64
    public var totalEgressBps: UInt64
    public var totalTcpConns: Int
    public var totalUdpConns: Int
    public var inboundIsps: [InboundIspSummary]
    public var meshLinks: [MeasuredPeerLink]
    public var egressCategories: [EgressCategorySummary]
    public var nodeSummaries: [NodeFlowSummary]
    public var measuredChains: [MeasuredRelayChain]
    public var congestedLinks: [MeasuredPeerLink]

    enum CodingKeys: String, CodingKey {
        case generatedAt = "generated_at"
        case totalNodes = "total_nodes"
        case onlineNodes = "online_nodes"
        case measuredNodes = "measured_nodes"
        case totalIngressBps = "total_ingress_bps"
        case totalEgressBps = "total_egress_bps"
        case totalTcpConns = "total_tcp_conns"
        case totalUdpConns = "total_udp_conns"
        case inboundIsps = "inbound_isps"
        case meshLinks = "mesh_links"
        case egressCategories = "egress_categories"
        case nodeSummaries = "node_summaries"
        case measuredChains = "measured_chains"
        case congestedLinks = "congested_links"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        generatedAt = try c.decodeIfPresent(Int64.self, forKey: .generatedAt) ?? 0
        totalNodes = try c.decodeIfPresent(Int.self, forKey: .totalNodes) ?? 0
        onlineNodes = try c.decodeIfPresent(Int.self, forKey: .onlineNodes) ?? 0
        measuredNodes = try c.decodeIfPresent(Int.self, forKey: .measuredNodes) ?? 0
        totalIngressBps = try c.decodeIfPresent(UInt64.self, forKey: .totalIngressBps) ?? 0
        totalEgressBps = try c.decodeIfPresent(UInt64.self, forKey: .totalEgressBps) ?? 0
        totalTcpConns = try c.decodeIfPresent(Int.self, forKey: .totalTcpConns) ?? 0
        totalUdpConns = try c.decodeIfPresent(Int.self, forKey: .totalUdpConns) ?? 0
        inboundIsps = try c.decodeIfPresent([InboundIspSummary].self, forKey: .inboundIsps) ?? []
        meshLinks = try c.decodeIfPresent([MeasuredPeerLink].self, forKey: .meshLinks) ?? []
        egressCategories = try c.decodeIfPresent([EgressCategorySummary].self, forKey: .egressCategories) ?? []
        nodeSummaries = try c.decodeIfPresent([NodeFlowSummary].self, forKey: .nodeSummaries) ?? []
        measuredChains = try c.decodeIfPresent([MeasuredRelayChain].self, forKey: .measuredChains) ?? []
        congestedLinks = try c.decodeIfPresent([MeasuredPeerLink].self, forKey: .congestedLinks) ?? []
    }
}
