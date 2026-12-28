import Foundation

// MARK: - Double-Option PATCH Field (mirrors Rust deserialize_double_option)

/// Represents a tri-state JSON patch field:
/// - `.unchanged`: omitted from JSON payload (server leaves field untouched)
/// - `.clear`: explicitly encoded as `null` (server clears nullable field)
/// - `.value(T)`: encoded as the wrapped value
public enum PatchField<T: Codable & Sendable & Equatable>: Sendable, Equatable {
    case unchanged
    case clear
    case value(T)

    public func encode<Key: CodingKey>(
        to container: inout KeyedEncodingContainer<Key>,
        forKey key: Key
    ) throws {
        switch self {
        case .unchanged:
            return
        case .clear:
            try container.encodeNil(forKey: key)
        case .value(let wrapped):
            try container.encode(wrapped, forKey: key)
        }
    }
}

// MARK: - Node & Forwarding Enums

public enum NodeRole: String, Codable, CaseIterable, Identifiable, Sendable, Hashable {
    case entry
    case exit
    case relay
    case egress
    case overseasDirect = "overseas_direct"
    case landing

    public var id: String { rawValue }

    public var supportsBlockedProtocols: Bool {
        self == .exit || self == .egress
    }

    public var supportsLandingProtocols: Bool {
        self == .landing || self == .overseasDirect
    }

    public var isExitCategory: Bool {
        self == .exit || self == .egress || self == .landing
    }

    public var serviceName: String {
        switch self {
        case .entry: return "conduit-deck-entry"
        case .exit: return "conduit-deck-exit"
        case .relay: return "conduit-deck-relay"
        case .egress: return "conduit-deck-egress"
        case .landing: return "conduit-deck-landing"
        case .overseasDirect: return "conduit-deck-overseas-direct"
        }
    }
}

public enum BlockedProtocol: String, Codable, CaseIterable, Identifiable, Sendable, Hashable {
    case socks
    case fet
    case http
    case tls

    public var id: String { rawValue }

    public static let defaultBlocked: [BlockedProtocol] = [.http, .tls]
}

public enum IpStack: String, Codable, CaseIterable, Identifiable, Sendable, Hashable {
    case ipv4
    case ipv6
    case dual

    public var id: String { rawValue }
}

public enum ProxyProtocol: String, Codable, CaseIterable, Identifiable, Sendable, Hashable {
    case none = ""
    case socks5
    case http

    public var id: String { rawValue }
}

public enum TrafficQuotaCycle: String, Codable, CaseIterable, Identifiable, Sendable, Hashable {
    case unlimited
    case monthly
    case yearly

    public var id: String { rawValue }
}

public enum TrafficCountMode: String, Codable, CaseIterable, Identifiable, Sendable, Hashable {
    case bidirectional
    case outbound
    case inbound

    public var id: String { rawValue }
}

public enum RuleMode: String, Codable, CaseIterable, Identifiable, Sendable, Hashable {
    case direct
    case ixChain = "ix_chain"

    public var id: String { rawValue }
}

public enum RuleGroup: String, Codable, CaseIterable, Identifiable, Sendable, Hashable {
    case dedicatedOnly = "dedicated_only"
    case withLanding = "with_landing"
    case dnsRelay = "dns_relay"
    case telegramRelay = "telegram_relay"
    case other

    public var id: String { rawValue }
}

/// Named `ForwardProtocol` to avoid collision with Objective-C/Swift `Protocol`.
public enum ForwardProtocol: String, Codable, CaseIterable, Identifiable, Sendable, Hashable {
    case tcp
    case udp
    case tcpUdp = "tcp_udp"

    public var id: String { rawValue }
}

public enum LoadBalanceStrategy: String, Codable, CaseIterable, Identifiable, Sendable, Hashable {
    case first
    case failover
    case roundRobin = "round_robin"
    case smart

    public var id: String { rawValue }
}

public enum ProxyProtocolVersion: String, Codable, CaseIterable, Identifiable, Sendable, Hashable {
    case off
    case v1
    case v2

    public var id: String { rawValue }
}

public enum HealthLevel: String, Codable, CaseIterable, Identifiable, Sendable, Hashable {
    case ok
    case warn
    case crit

    public var id: String { rawValue }

    public var rank: Int {
        switch self {
        case .ok: return 0
        case .warn: return 1
        case .crit: return 2
        }
    }
}

public enum EdgeRegion: String, Codable, CaseIterable, Identifiable, Sendable, Hashable {
    case jp
    case hk
    case sg
    case us
    case eu

    public var id: String { rawValue }

    public var label: String {
        switch self {
        case .jp: return "日本"
        case .hk: return "香港"
        case .sg: return "新加坡"
        case .us: return "美国"
        case .eu: return "欧洲"
        }
    }

    public var shortCode: String { rawValue.uppercased() }
}

public enum EdgeWafMode: String, Codable, CaseIterable, Identifiable, Sendable, Hashable {
    case block
    case observe

    public var id: String { rawValue }
}

public enum LandingProtocolKind: String, Codable, CaseIterable, Identifiable, Sendable, Hashable {
    case ss
    case socks
    case snell
    case anytls
    case wg

    public var id: String { rawValue }

    public var displayName: String {
        switch self {
        case .ss: return "Shadowsocks"
        case .socks: return "SOCKS5"
        case .snell: return "Snell"
        case .anytls: return "AnyTLS"
        case .wg: return "WireGuard"
        }
    }

    public var defaultPort: Int {
        switch self {
        case .ss: return 2525
        case .socks: return 1080
        case .snell: return 6160
        case .anytls: return 8443
        case .wg: return 51820
        }
    }
}

public enum LandingServiceOp: String, Codable, CaseIterable, Identifiable, Sendable, Hashable {
    case start
    case stop
    case restart

    public var id: String { rawValue }
}

public enum TcpBufferProfile: String, Codable, CaseIterable, Identifiable, Sendable, Hashable {
    case keep
    case balanced
    case highBdp = "high_bdp"
    case ultra

    public var id: String { rawValue }
}

public enum TelegramReportFrequency: String, Codable, CaseIterable, Identifiable, Sendable, Hashable {
    case daily
    case weekly
    case intervalHours = "interval_hours"

    public var id: String { rawValue }
}
