import Foundation

public struct NodeInterfaceInfo: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var name: String
    public var ipv4: String

    public var id: String { "\(name):\(ipv4)" }

    public init(name: String, ipv4: String) {
        self.name = name
        self.ipv4 = ipv4
    }
}

public struct ListenerError: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var port: Int
    public var protocolName: String
    public var error: String

    public var id: String { "\(port)-\(protocolName)-\(error)" }

    enum CodingKeys: String, CodingKey {
        case port
        case protocolName = "protocol"
        case error
    }

    public init(port: Int, protocolName: String, error: String) {
        self.port = port
        self.protocolName = protocolName
        self.error = error
    }
}

public struct NodeSecurityHealth: Codable, Sendable, Equatable, Hashable {
    public var level: HealthLevel
    public var rxPps: Int64
    public var rxDropPerSec: Int64
    public var synRecv: Int
    public var syncookiesPerSec: Int64
    public var udpNoPortsPerSec: Int64
    public var tcpAttemptFailsPerSec: Int64
    public var sshScanPerMin: Int
    public var reasons: [String]

    enum CodingKeys: String, CodingKey {
        case level
        case rxPps = "rx_pps"
        case rxDropPerSec = "rx_drop_per_sec"
        case synRecv = "syn_recv"
        case syncookiesPerSec = "syncookies_per_sec"
        case udpNoPortsPerSec = "udp_no_ports_per_sec"
        case tcpAttemptFailsPerSec = "tcp_attempt_fails_per_sec"
        case sshScanPerMin = "ssh_scan_per_min"
        case reasons
    }

    public init(
        level: HealthLevel = .ok,
        rxPps: Int64 = 0,
        rxDropPerSec: Int64 = 0,
        synRecv: Int = 0,
        syncookiesPerSec: Int64 = 0,
        udpNoPortsPerSec: Int64 = 0,
        tcpAttemptFailsPerSec: Int64 = 0,
        sshScanPerMin: Int = 0,
        reasons: [String] = []
    ) {
        self.level = level
        self.rxPps = rxPps
        self.rxDropPerSec = rxDropPerSec
        self.synRecv = synRecv
        self.syncookiesPerSec = syncookiesPerSec
        self.udpNoPortsPerSec = udpNoPortsPerSec
        self.tcpAttemptFailsPerSec = tcpAttemptFailsPerSec
        self.sshScanPerMin = sshScanPerMin
        self.reasons = reasons
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        level = try c.decodeIfPresent(HealthLevel.self, forKey: .level) ?? .ok
        rxPps = try c.decodeIfPresent(Int64.self, forKey: .rxPps) ?? 0
        rxDropPerSec = try c.decodeIfPresent(Int64.self, forKey: .rxDropPerSec) ?? 0
        synRecv = try c.decodeIfPresent(Int.self, forKey: .synRecv) ?? 0
        syncookiesPerSec = try c.decodeIfPresent(Int64.self, forKey: .syncookiesPerSec) ?? 0
        udpNoPortsPerSec = try c.decodeIfPresent(Int64.self, forKey: .udpNoPortsPerSec) ?? 0
        tcpAttemptFailsPerSec = try c.decodeIfPresent(Int64.self, forKey: .tcpAttemptFailsPerSec) ?? 0
        sshScanPerMin = try c.decodeIfPresent(Int.self, forKey: .sshScanPerMin) ?? 0
        reasons = try c.decodeIfPresent([String].self, forKey: .reasons) ?? []
    }
}

public struct NodeTrafficQuotaUsage: Codable, Sendable, Equatable, Hashable {
    public var cycle: TrafficQuotaCycle
    public var countMode: TrafficCountMode
    public var limitBytes: Int64?
    public var usedBytes: Int64
    public var rxBytes: Int64
    public var txBytes: Int64
    public var offsetBytes: Int64
    public var usagePct: Double?
    public var resetDay: Int
    public var resetMonth: Int
    public var cycleStart: String?
    public var cycleEnd: String?
    public var daysUntilReset: Int64?
    public var source: String

    enum CodingKeys: String, CodingKey {
        case cycle
        case countMode = "count_mode"
        case limitBytes = "limit_bytes"
        case usedBytes = "used_bytes"
        case rxBytes = "rx_bytes"
        case txBytes = "tx_bytes"
        case offsetBytes = "offset_bytes"
        case usagePct = "usage_pct"
        case resetDay = "reset_day"
        case resetMonth = "reset_month"
        case cycleStart = "cycle_start"
        case cycleEnd = "cycle_end"
        case daysUntilReset = "days_until_reset"
        case source
    }

    public static let empty = NodeTrafficQuotaUsage()

    public init(
        cycle: TrafficQuotaCycle = .unlimited,
        countMode: TrafficCountMode = .bidirectional,
        limitBytes: Int64? = nil,
        usedBytes: Int64 = 0,
        rxBytes: Int64 = 0,
        txBytes: Int64 = 0,
        offsetBytes: Int64 = 0,
        usagePct: Double? = nil,
        resetDay: Int = 1,
        resetMonth: Int = 1,
        cycleStart: String? = nil,
        cycleEnd: String? = nil,
        daysUntilReset: Int64? = nil,
        source: String = "none"
    ) {
        self.cycle = cycle
        self.countMode = countMode
        self.limitBytes = limitBytes
        self.usedBytes = usedBytes
        self.rxBytes = rxBytes
        self.txBytes = txBytes
        self.offsetBytes = offsetBytes
        self.usagePct = usagePct
        self.resetDay = resetDay
        self.resetMonth = resetMonth
        self.cycleStart = cycleStart
        self.cycleEnd = cycleEnd
        self.daysUntilReset = daysUntilReset
        self.source = source
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        cycle = try c.decodeIfPresent(TrafficQuotaCycle.self, forKey: .cycle) ?? .unlimited
        countMode = try c.decodeIfPresent(TrafficCountMode.self, forKey: .countMode) ?? .bidirectional
        limitBytes = try c.decodeIfPresent(Int64.self, forKey: .limitBytes)
        usedBytes = try c.decodeIfPresent(Int64.self, forKey: .usedBytes) ?? 0
        rxBytes = try c.decodeIfPresent(Int64.self, forKey: .rxBytes) ?? 0
        txBytes = try c.decodeIfPresent(Int64.self, forKey: .txBytes) ?? 0
        offsetBytes = try c.decodeIfPresent(Int64.self, forKey: .offsetBytes) ?? 0
        usagePct = try c.decodeIfPresent(Double.self, forKey: .usagePct)
        resetDay = try c.decodeIfPresent(Int.self, forKey: .resetDay) ?? 1
        resetMonth = try c.decodeIfPresent(Int.self, forKey: .resetMonth) ?? 1
        cycleStart = try c.decodeIfPresent(String.self, forKey: .cycleStart)
        cycleEnd = try c.decodeIfPresent(String.self, forKey: .cycleEnd)
        daysUntilReset = try c.decodeIfPresent(Int64.self, forKey: .daysUntilReset)
        source = try c.decodeIfPresent(String.self, forKey: .source) ?? "none"
    }
}

public struct TcpTuningConfig: Codable, Sendable, Equatable, Hashable {
    public var qdisc: String
    public var congestionControl: String
    public var bufferProfile: TcpBufferProfile

    enum CodingKeys: String, CodingKey {
        case qdisc
        case congestionControl = "congestion_control"
        case bufferProfile = "buffer_profile"
    }

    public init(
        qdisc: String = "fq",
        congestionControl: String = "bbr",
        bufferProfile: TcpBufferProfile = .balanced
    ) {
        self.qdisc = qdisc
        self.congestionControl = congestionControl
        self.bufferProfile = bufferProfile
    }

    public static func defaultFor(role: NodeRole) -> TcpTuningConfig {
        let profile: TcpBufferProfile = switch role {
        case .overseasDirect, .egress, .landing: .highBdp
        case .entry, .exit, .relay: .balanced
        }
        return TcpTuningConfig(qdisc: "fq", congestionControl: "bbr", bufferProfile: profile)
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        qdisc = try c.decodeIfPresent(String.self, forKey: .qdisc) ?? "fq"
        congestionControl = try c.decodeIfPresent(String.self, forKey: .congestionControl) ?? "bbr"
        bufferProfile = try c.decodeIfPresent(TcpBufferProfile.self, forKey: .bufferProfile) ?? .balanced
    }
}

public struct NodeTcpState: Codable, Sendable, Equatable, Hashable {
    public var qdisc: String
    public var congestionControl: String
    public var availableCc: [String]
    public var kernelVersion: String
    public var rmemMax: UInt64?
    public var wmemMax: UInt64?
    public var bbrV3: Bool

    enum CodingKeys: String, CodingKey {
        case qdisc
        case congestionControl = "congestion_control"
        case availableCc = "available_cc"
        case kernelVersion = "kernel_version"
        case rmemMax = "rmem_max"
        case wmemMax = "wmem_max"
        case bbrV3 = "bbr_v3"
    }

    public init(
        qdisc: String = "",
        congestionControl: String = "",
        availableCc: [String] = [],
        kernelVersion: String = "",
        rmemMax: UInt64? = nil,
        wmemMax: UInt64? = nil,
        bbrV3: Bool = false
    ) {
        self.qdisc = qdisc
        self.congestionControl = congestionControl
        self.availableCc = availableCc
        self.kernelVersion = kernelVersion
        self.rmemMax = rmemMax
        self.wmemMax = wmemMax
        self.bbrV3 = bbrV3
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        qdisc = try c.decodeIfPresent(String.self, forKey: .qdisc) ?? ""
        congestionControl = try c.decodeIfPresent(String.self, forKey: .congestionControl) ?? ""
        availableCc = try c.decodeIfPresent([String].self, forKey: .availableCc) ?? []
        kernelVersion = try c.decodeIfPresent(String.self, forKey: .kernelVersion) ?? ""
        rmemMax = try c.decodeIfPresent(UInt64.self, forKey: .rmemMax)
        wmemMax = try c.decodeIfPresent(UInt64.self, forKey: .wmemMax)
        bbrV3 = try c.decodeIfPresent(Bool.self, forKey: .bbrV3) ?? false
    }
}

public struct TcpTuningResult: Codable, Sendable, Equatable {
    public var ok: Bool
    public var message: String
    public var tcpState: NodeTcpState?

    enum CodingKeys: String, CodingKey {
        case ok
        case message
        case tcpState = "tcp_state"
    }

    public init(ok: Bool, message: String = "", tcpState: NodeTcpState? = nil) {
        self.ok = ok
        self.message = message
        self.tcpState = tcpState
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ok = try c.decode(Bool.self, forKey: .ok)
        message = try c.decodeIfPresent(String.self, forKey: .message) ?? ""
        tcpState = try c.decodeIfPresent(NodeTcpState.self, forKey: .tcpState)
    }
}

// MARK: - Landing Protocol Models

public struct LandingProtocolDeploySpec: Codable, Sendable, Equatable, Hashable {
    public var `protocol`: LandingProtocolKind
    public var port: Int?
    public var ssCipher: String?
    public var password: String?
    public var username: String?
    public var psk: String?
    public var snellVersion: Int?
    public var sni: String?
    public var anytlsCertMode: String?
    public var anytlsAcmeDns: String?
    public var anytlsAcmeWildcard: Bool?
    public var anytlsAcmeEnv: [String: String]?
    public var wgPeerName: String?
    public var wgMtu: Int?

    enum CodingKeys: String, CodingKey {
        case `protocol`
        case port
        case ssCipher = "ss_cipher"
        case password
        case username
        case psk
        case snellVersion = "snell_version"
        case sni
        case anytlsCertMode = "anytls_cert_mode"
        case anytlsAcmeDns = "anytls_acme_dns"
        case anytlsAcmeWildcard = "anytls_acme_wildcard"
        case anytlsAcmeEnv = "anytls_acme_env"
        case wgPeerName = "wg_peer_name"
        case wgMtu = "wg_mtu"
    }

    public init(
        protocol kind: LandingProtocolKind,
        port: Int? = nil,
        ssCipher: String? = nil,
        password: String? = nil,
        username: String? = nil,
        psk: String? = nil,
        snellVersion: Int? = nil,
        sni: String? = nil,
        anytlsCertMode: String? = nil,
        anytlsAcmeDns: String? = nil,
        anytlsAcmeWildcard: Bool? = nil,
        anytlsAcmeEnv: [String: String]? = nil,
        wgPeerName: String? = nil,
        wgMtu: Int? = nil
    ) {
        self.`protocol` = kind
        self.port = port
        self.ssCipher = ssCipher
        self.password = password
        self.username = username
        self.psk = psk
        self.snellVersion = snellVersion
        self.sni = sni
        self.anytlsCertMode = anytlsCertMode
        self.anytlsAcmeDns = anytlsAcmeDns
        self.anytlsAcmeWildcard = anytlsAcmeWildcard
        self.anytlsAcmeEnv = anytlsAcmeEnv
        self.wgPeerName = wgPeerName
        self.wgMtu = wgMtu
    }
}

public struct LandingProtocolSummary: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var `protocol`: LandingProtocolKind
    public var installed: Bool
    public var running: Bool
    public var port: Int
    public var transport: ForwardProtocol
    public var detail: String

    public var id: String { `protocol`.rawValue }

    public init(
        protocol kind: LandingProtocolKind,
        installed: Bool,
        running: Bool,
        port: Int,
        transport: ForwardProtocol,
        detail: String = ""
    ) {
        self.`protocol` = kind
        self.installed = installed
        self.running = running
        self.port = port
        self.transport = transport
        self.detail = detail
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        `protocol` = try c.decode(LandingProtocolKind.self, forKey: .protocol)
        installed = try c.decodeIfPresent(Bool.self, forKey: .installed) ?? false
        running = try c.decodeIfPresent(Bool.self, forKey: .running) ?? false
        port = try c.decodeIfPresent(Int.self, forKey: .port) ?? 0
        transport = try c.decodeIfPresent(ForwardProtocol.self, forKey: .transport) ?? .tcp
        detail = try c.decodeIfPresent(String.self, forKey: .detail) ?? ""
    }
}

public struct LandingWgPeerInfo: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var name: String
    public var ipv4: String
    public var ipv6: String
    public var publicKey: String
    public var privateKey: String
    public var presharedKey: String
    public var clientConf: String

    public var id: String { name }

    enum CodingKeys: String, CodingKey {
        case name
        case ipv4
        case ipv6
        case publicKey = "public_key"
        case privateKey = "private_key"
        case presharedKey = "preshared_key"
        case clientConf = "client_conf"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        name = try c.decode(String.self, forKey: .name)
        ipv4 = try c.decodeIfPresent(String.self, forKey: .ipv4) ?? ""
        ipv6 = try c.decodeIfPresent(String.self, forKey: .ipv6) ?? ""
        publicKey = try c.decodeIfPresent(String.self, forKey: .publicKey) ?? ""
        privateKey = try c.decodeIfPresent(String.self, forKey: .privateKey) ?? ""
        presharedKey = try c.decodeIfPresent(String.self, forKey: .presharedKey) ?? ""
        clientConf = try c.decodeIfPresent(String.self, forKey: .clientConf) ?? ""
    }
}

public struct LandingProtocolDetail: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var `protocol`: LandingProtocolKind
    public var installed: Bool
    public var running: Bool
    public var port: Int
    public var transport: ForwardProtocol
    public var detail: String
    public var ssCipher: String?
    public var ssTfo: Bool?
    public var password: String?
    public var username: String?
    public var psk: String?
    public var snellVersion: Int?
    public var sni: String?
    public var certMode: String?
    public var certSha256: String?
    public var acmeDns: String?
    public var acmeWildcard: Bool?
    public var certIssuer: String?
    public var certExpiresAt: String?
    public var acmeRenewTimerActive: Bool?
    public var wgBackend: String?
    public var wgMtu: Int?
    public var wgServerPub: String?
    public var wgPeers: [LandingWgPeerInfo]

    public var id: String { `protocol`.rawValue }

    enum CodingKeys: String, CodingKey {
        case `protocol`
        case installed
        case running
        case port
        case transport
        case detail
        case ssCipher = "ss_cipher"
        case ssTfo = "ss_tfo"
        case password
        case username
        case psk
        case snellVersion = "snell_version"
        case sni
        case certMode = "cert_mode"
        case certSha256 = "cert_sha256"
        case acmeDns = "acme_dns"
        case acmeWildcard = "acme_wildcard"
        case certIssuer = "cert_issuer"
        case certExpiresAt = "cert_expires_at"
        case acmeRenewTimerActive = "acme_renew_timer_active"
        case wgBackend = "wg_backend"
        case wgMtu = "wg_mtu"
        case wgServerPub = "wg_server_pub"
        case wgPeers = "wg_peers"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        `protocol` = try c.decode(LandingProtocolKind.self, forKey: .protocol)
        installed = try c.decodeIfPresent(Bool.self, forKey: .installed) ?? false
        running = try c.decodeIfPresent(Bool.self, forKey: .running) ?? false
        port = try c.decodeIfPresent(Int.self, forKey: .port) ?? 0
        transport = try c.decodeIfPresent(ForwardProtocol.self, forKey: .transport) ?? .tcp
        detail = try c.decodeIfPresent(String.self, forKey: .detail) ?? ""
        ssCipher = try c.decodeIfPresent(String.self, forKey: .ssCipher)
        ssTfo = try c.decodeIfPresent(Bool.self, forKey: .ssTfo)
        password = try c.decodeIfPresent(String.self, forKey: .password)
        username = try c.decodeIfPresent(String.self, forKey: .username)
        psk = try c.decodeIfPresent(String.self, forKey: .psk)
        snellVersion = try c.decodeIfPresent(Int.self, forKey: .snellVersion)
        sni = try c.decodeIfPresent(String.self, forKey: .sni)
        certMode = try c.decodeIfPresent(String.self, forKey: .certMode)
        certSha256 = try c.decodeIfPresent(String.self, forKey: .certSha256)
        acmeDns = try c.decodeIfPresent(String.self, forKey: .acmeDns)
        acmeWildcard = try c.decodeIfPresent(Bool.self, forKey: .acmeWildcard)
        certIssuer = try c.decodeIfPresent(String.self, forKey: .certIssuer)
        certExpiresAt = try c.decodeIfPresent(String.self, forKey: .certExpiresAt)
        acmeRenewTimerActive = try c.decodeIfPresent(Bool.self, forKey: .acmeRenewTimerActive)
        wgBackend = try c.decodeIfPresent(String.self, forKey: .wgBackend)
        wgMtu = try c.decodeIfPresent(Int.self, forKey: .wgMtu)
        wgServerPub = try c.decodeIfPresent(String.self, forKey: .wgServerPub)
        wgPeers = try c.decodeIfPresent([LandingWgPeerInfo].self, forKey: .wgPeers) ?? []
    }
}

public struct LandingDeployJobStatus: Codable, Sendable, Equatable, Hashable {
    public var running: Bool
    public var currentProtocol: LandingProtocolKind?
    public var completed: [LandingProtocolKind]
    public var failed: [String]
    public var lastOutput: String
    public var updatedAt: String?

    enum CodingKeys: String, CodingKey {
        case running
        case currentProtocol = "current_protocol"
        case completed
        case failed
        case lastOutput = "last_output"
        case updatedAt = "updated_at"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        running = try c.decodeIfPresent(Bool.self, forKey: .running) ?? false
        currentProtocol = try c.decodeIfPresent(LandingProtocolKind.self, forKey: .currentProtocol)
        completed = try c.decodeIfPresent([LandingProtocolKind].self, forKey: .completed) ?? []
        failed = try c.decodeIfPresent([String].self, forKey: .failed) ?? []
        lastOutput = try c.decodeIfPresent(String.self, forKey: .lastOutput) ?? ""
        updatedAt = try c.decodeIfPresent(String.self, forKey: .updatedAt)
    }
}

public struct LandingActionResult: Codable, Sendable, Equatable {
    public var ok: Bool
    public var exitCode: Int?
    public var message: String
    public var output: String
    public var protocols: [LandingProtocolDetail]
    public var summaries: [LandingProtocolSummary]

    enum CodingKeys: String, CodingKey {
        case ok
        case exitCode = "exit_code"
        case message
        case output
        case protocols
        case summaries
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ok = try c.decode(Bool.self, forKey: .ok)
        exitCode = try c.decodeIfPresent(Int.self, forKey: .exitCode)
        message = try c.decodeIfPresent(String.self, forKey: .message) ?? ""
        output = try c.decodeIfPresent(String.self, forKey: .output) ?? ""
        protocols = try c.decodeIfPresent([LandingProtocolDetail].self, forKey: .protocols) ?? []
        summaries = try c.decodeIfPresent([LandingProtocolSummary].self, forKey: .summaries) ?? []
    }
}

public struct LandingNodeStateResponse: Codable, Sendable, Equatable {
    public var nodeId: Int64
    public var online: Bool
    public var wsConnected: Bool
    public var supportsLanding: Bool
    public var terminalDisabled: Bool
    public var desiredProtocols: [LandingProtocolDeploySpec]
    public var deployJob: LandingDeployJobStatus?
    public var protocols: [LandingProtocolDetail]
    public var error: String?

    enum CodingKeys: String, CodingKey {
        case nodeId = "node_id"
        case online
        case wsConnected = "ws_connected"
        case supportsLanding = "supports_landing"
        case terminalDisabled = "terminal_disabled"
        case desiredProtocols = "desired_protocols"
        case deployJob = "deploy_job"
        case protocols
        case error
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        nodeId = try c.decode(Int64.self, forKey: .nodeId)
        online = try c.decodeIfPresent(Bool.self, forKey: .online) ?? false
        wsConnected = try c.decodeIfPresent(Bool.self, forKey: .wsConnected) ?? false
        supportsLanding = try c.decodeIfPresent(Bool.self, forKey: .supportsLanding) ?? false
        terminalDisabled = try c.decodeIfPresent(Bool.self, forKey: .terminalDisabled) ?? false
        desiredProtocols = try c.decodeIfPresent([LandingProtocolDeploySpec].self, forKey: .desiredProtocols) ?? []
        deployJob = try c.decodeIfPresent(LandingDeployJobStatus.self, forKey: .deployJob)
        protocols = try c.decodeIfPresent([LandingProtocolDetail].self, forKey: .protocols) ?? []
        error = try c.decodeIfPresent(String.self, forKey: .error)
    }
}

public struct LandingDeployBatchRequest: Codable, Sendable, Equatable {
    public var specs: [LandingProtocolDeploySpec]

    public init(specs: [LandingProtocolDeploySpec]) {
        self.specs = specs
    }
}

public struct LandingServiceControlRequest: Codable, Sendable, Equatable {
    public var `protocol`: LandingProtocolKind
    public var op: LandingServiceOp

    public init(protocol kind: LandingProtocolKind, op: LandingServiceOp) {
        self.`protocol` = kind
        self.op = op
    }
}

public struct LandingUninstallRequest: Codable, Sendable, Equatable {
    public var `protocol`: LandingProtocolKind?

    public init(protocol kind: LandingProtocolKind? = nil) {
        self.`protocol` = kind
    }
}

public struct LandingUpdateRequest: Codable, Sendable, Equatable {
    public var `protocol`: LandingProtocolKind?
    public var force: Bool

    public init(protocol kind: LandingProtocolKind? = nil, force: Bool = false) {
        self.`protocol` = kind
        self.force = force
    }
}

public struct LandingWgPeerRequest: Codable, Sendable, Equatable {
    public var peerName: String?

    enum CodingKeys: String, CodingKey {
        case peerName = "peer_name"
    }

    public init(peerName: String? = nil) {
        self.peerName = peerName
    }
}

// MARK: - NodeView & CRUD

public struct NodeView: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var id: Int64
    public var name: String
    public var role: NodeRole
    public var ipStack: IpStack
    public var token: String
    public var publicIp: String
    public var privateIp: String
    public var region: String
    public var country: String
    public var lineTag: String
    public var portRange: String
    public var remark: String
    public var isPoIntranet: Bool
    public var proxyProtocol: ProxyProtocol
    public var proxyHost: String
    public var proxyPort: Int?
    public var proxyUsername: String
    public var proxyPassword: String
    public var disableTerminal: Bool
    public var trafficQuotaCycle: TrafficQuotaCycle
    public var trafficLimitBytes: Int64?
    public var trafficCountMode: TrafficCountMode
    public var trafficResetDay: Int
    public var trafficResetMonth: Int
    public var blockedProtocols: [BlockedProtocol]
    public var landingDesiredProtocols: [LandingProtocolDeploySpec]
    public var tcpTuning: TcpTuningConfig?
    public var edgeEnabled: Bool
    public var edgeRegion: EdgeRegion?
    public var edgeHttpPort: Int
    public var edgeHttpsPort: Int
    public var createdAt: String

    // Runtime fields
    public var online: Bool
    public var wsConnected: Bool
    public var lastSeen: String?
    public var nodeVersion: String?
    public var cpuUsage: Double?
    public var memUsage: Double?
    public var activeConnections: Int
    public var uptimeSecs: Int64?
    public var interfaces: [NodeInterfaceInfo]
    public var listenerErrors: [ListenerError]
    public var securityHealth: NodeSecurityHealth?
    public var terminalDisabled: Bool
    public var appliedRevision: UInt64?
    public var landingProtocols: [LandingProtocolSummary]
    public var landingDeployJob: LandingDeployJobStatus?
    public var tcpState: NodeTcpState?
    public var edgeStatus: NodeEdgeStatus?

    public var ruleCount: Int
    public var trafficQuota: NodeTrafficQuotaUsage
    public var pairedIxNodeIds: [Int64]

    enum CodingKeys: String, CodingKey {
        case id, name, role
        case ipStack = "ip_stack"
        case token
        case publicIp = "public_ip"
        case privateIp = "private_ip"
        case region, country
        case lineTag = "line_tag"
        case portRange = "port_range"
        case remark
        case isPoIntranet = "is_po_intranet"
        case proxyProtocol = "proxy_protocol"
        case proxyHost = "proxy_host"
        case proxyPort = "proxy_port"
        case proxyUsername = "proxy_username"
        case proxyPassword = "proxy_password"
        case disableTerminal = "disable_terminal"
        case trafficQuotaCycle = "traffic_quota_cycle"
        case trafficLimitBytes = "traffic_limit_bytes"
        case trafficCountMode = "traffic_count_mode"
        case trafficResetDay = "traffic_reset_day"
        case trafficResetMonth = "traffic_reset_month"
        case blockedProtocols = "blocked_protocols"
        case landingDesiredProtocols = "landing_desired_protocols"
        case tcpTuning = "tcp_tuning"
        case edgeEnabled = "edge_enabled"
        case edgeRegion = "edge_region"
        case edgeHttpPort = "edge_http_port"
        case edgeHttpsPort = "edge_https_port"
        case createdAt = "created_at"
        case online
        case wsConnected = "ws_connected"
        case lastSeen = "last_seen"
        case nodeVersion = "node_version"
        case cpuUsage = "cpu_usage"
        case memUsage = "mem_usage"
        case activeConnections = "active_connections"
        case uptimeSecs = "uptime_secs"
        case interfaces
        case listenerErrors = "listener_errors"
        case securityHealth = "security_health"
        case terminalDisabled = "terminal_disabled"
        case appliedRevision = "applied_revision"
        case landingProtocols = "landing_protocols"
        case landingDeployJob = "landing_deploy_job"
        case tcpState = "tcp_state"
        case edgeStatus = "edge_status"
        case ruleCount = "rule_count"
        case trafficQuota = "traffic_quota"
        case pairedIxNodeIds = "paired_ix_node_ids"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(Int64.self, forKey: .id)
        name = try c.decode(String.self, forKey: .name)
        role = try c.decode(NodeRole.self, forKey: .role)
        ipStack = try c.decodeIfPresent(IpStack.self, forKey: .ipStack) ?? .ipv4
        token = try c.decodeIfPresent(String.self, forKey: .token) ?? ""
        publicIp = try c.decodeIfPresent(String.self, forKey: .publicIp) ?? ""
        privateIp = try c.decodeIfPresent(String.self, forKey: .privateIp) ?? ""
        region = try c.decodeIfPresent(String.self, forKey: .region) ?? ""
        country = try c.decodeIfPresent(String.self, forKey: .country) ?? ""
        lineTag = try c.decodeIfPresent(String.self, forKey: .lineTag) ?? ""
        portRange = try c.decodeIfPresent(String.self, forKey: .portRange) ?? "10000-60000"
        remark = try c.decodeIfPresent(String.self, forKey: .remark) ?? ""
        isPoIntranet = try c.decodeIfPresent(Bool.self, forKey: .isPoIntranet) ?? false
        if let rawProxy = try c.decodeIfPresent(String.self, forKey: .proxyProtocol),
           let parsed = ProxyProtocol(rawValue: rawProxy) {
            proxyProtocol = parsed
        } else {
            proxyProtocol = .none
        }
        proxyHost = try c.decodeIfPresent(String.self, forKey: .proxyHost) ?? ""
        proxyPort = try c.decodeIfPresent(Int.self, forKey: .proxyPort)
        proxyUsername = try c.decodeIfPresent(String.self, forKey: .proxyUsername) ?? ""
        proxyPassword = try c.decodeIfPresent(String.self, forKey: .proxyPassword) ?? ""
        disableTerminal = try c.decodeIfPresent(Bool.self, forKey: .disableTerminal) ?? false
        trafficQuotaCycle = try c.decodeIfPresent(TrafficQuotaCycle.self, forKey: .trafficQuotaCycle) ?? .unlimited
        trafficLimitBytes = try c.decodeIfPresent(Int64.self, forKey: .trafficLimitBytes)
        trafficCountMode = try c.decodeIfPresent(TrafficCountMode.self, forKey: .trafficCountMode) ?? .bidirectional
        trafficResetDay = try c.decodeIfPresent(Int.self, forKey: .trafficResetDay) ?? 1
        trafficResetMonth = try c.decodeIfPresent(Int.self, forKey: .trafficResetMonth) ?? 1
        blockedProtocols = try c.decodeIfPresent([BlockedProtocol].self, forKey: .blockedProtocols) ?? []
        landingDesiredProtocols = try c.decodeIfPresent([LandingProtocolDeploySpec].self, forKey: .landingDesiredProtocols) ?? []
        tcpTuning = try c.decodeIfPresent(TcpTuningConfig.self, forKey: .tcpTuning)
        edgeEnabled = try c.decodeIfPresent(Bool.self, forKey: .edgeEnabled) ?? false
        edgeRegion = try c.decodeIfPresent(EdgeRegion.self, forKey: .edgeRegion)
        edgeHttpPort = try c.decodeIfPresent(Int.self, forKey: .edgeHttpPort) ?? 80
        edgeHttpsPort = try c.decodeIfPresent(Int.self, forKey: .edgeHttpsPort) ?? 443
        createdAt = try c.decodeIfPresent(String.self, forKey: .createdAt) ?? ""

        online = try c.decodeIfPresent(Bool.self, forKey: .online) ?? false
        wsConnected = try c.decodeIfPresent(Bool.self, forKey: .wsConnected) ?? false
        lastSeen = try c.decodeIfPresent(String.self, forKey: .lastSeen)
        nodeVersion = try c.decodeIfPresent(String.self, forKey: .nodeVersion)
        cpuUsage = try c.decodeIfPresent(Double.self, forKey: .cpuUsage)
        memUsage = try c.decodeIfPresent(Double.self, forKey: .memUsage)
        activeConnections = try c.decodeIfPresent(Int.self, forKey: .activeConnections) ?? 0
        uptimeSecs = try c.decodeIfPresent(Int64.self, forKey: .uptimeSecs)
        interfaces = try c.decodeIfPresent([NodeInterfaceInfo].self, forKey: .interfaces) ?? []
        listenerErrors = try c.decodeIfPresent([ListenerError].self, forKey: .listenerErrors) ?? []
        securityHealth = try c.decodeIfPresent(NodeSecurityHealth.self, forKey: .securityHealth)
        terminalDisabled = try c.decodeIfPresent(Bool.self, forKey: .terminalDisabled) ?? false
        appliedRevision = try c.decodeIfPresent(UInt64.self, forKey: .appliedRevision)
        landingProtocols = try c.decodeIfPresent([LandingProtocolSummary].self, forKey: .landingProtocols) ?? []
        landingDeployJob = try c.decodeIfPresent(LandingDeployJobStatus.self, forKey: .landingDeployJob)
        tcpState = try c.decodeIfPresent(NodeTcpState.self, forKey: .tcpState)
        edgeStatus = try c.decodeIfPresent(NodeEdgeStatus.self, forKey: .edgeStatus)
        ruleCount = try c.decodeIfPresent(Int.self, forKey: .ruleCount) ?? 0
        trafficQuota = try c.decodeIfPresent(NodeTrafficQuotaUsage.self, forKey: .trafficQuota) ?? .empty
        pairedIxNodeIds = try c.decodeIfPresent([Int64].self, forKey: .pairedIxNodeIds) ?? []
    }
}

public struct CreateNodeRequest: Codable, Sendable, Equatable {
    public var name: String
    public var role: NodeRole
    public var ipStack: IpStack
    public var publicIp: String
    public var privateIp: String
    public var region: String
    public var country: String?
    public var lineTag: String
    public var portRange: String
    public var remark: String
    public var isPoIntranet: Bool
    public var proxyProtocol: ProxyProtocol
    public var proxyHost: String
    public var proxyPort: Int?
    public var proxyUsername: String
    public var proxyPassword: String
    public var disableTerminal: Bool
    public var trafficQuotaCycle: TrafficQuotaCycle
    public var trafficLimitBytes: Int64?
    public var trafficCountMode: TrafficCountMode
    public var trafficResetDay: Int
    public var trafficResetMonth: Int
    public var initialUsedBytes: Int64?
    public var blockedProtocols: [BlockedProtocol]?
    public var landingDesiredProtocols: [LandingProtocolDeploySpec]
    public var pairedIxNodeIds: [Int64]?
    public var tcpTuning: TcpTuningConfig?
    public var edgeEnabled: Bool
    public var edgeRegion: EdgeRegion?
    public var edgeHttpPort: Int
    public var edgeHttpsPort: Int

    enum CodingKeys: String, CodingKey {
        case name, role
        case ipStack = "ip_stack"
        case publicIp = "public_ip"
        case privateIp = "private_ip"
        case region, country
        case lineTag = "line_tag"
        case portRange = "port_range"
        case remark
        case isPoIntranet = "is_po_intranet"
        case proxyProtocol = "proxy_protocol"
        case proxyHost = "proxy_host"
        case proxyPort = "proxy_port"
        case proxyUsername = "proxy_username"
        case proxyPassword = "proxy_password"
        case disableTerminal = "disable_terminal"
        case trafficQuotaCycle = "traffic_quota_cycle"
        case trafficLimitBytes = "traffic_limit_bytes"
        case trafficCountMode = "traffic_count_mode"
        case trafficResetDay = "traffic_reset_day"
        case trafficResetMonth = "traffic_reset_month"
        case initialUsedBytes = "initial_used_bytes"
        case blockedProtocols = "blocked_protocols"
        case landingDesiredProtocols = "landing_desired_protocols"
        case pairedIxNodeIds = "paired_ix_node_ids"
        case tcpTuning = "tcp_tuning"
        case edgeEnabled = "edge_enabled"
        case edgeRegion = "edge_region"
        case edgeHttpPort = "edge_http_port"
        case edgeHttpsPort = "edge_https_port"
    }

    public init(
        name: String,
        role: NodeRole,
        ipStack: IpStack = .ipv4,
        publicIp: String = "",
        privateIp: String = "",
        region: String = "",
        country: String? = nil,
        lineTag: String = "",
        portRange: String = "10000-60000",
        remark: String = "",
        isPoIntranet: Bool = false,
        proxyProtocol: ProxyProtocol = .none,
        proxyHost: String = "",
        proxyPort: Int? = nil,
        proxyUsername: String = "",
        proxyPassword: String = "",
        disableTerminal: Bool = false,
        trafficQuotaCycle: TrafficQuotaCycle = .unlimited,
        trafficLimitBytes: Int64? = nil,
        trafficCountMode: TrafficCountMode = .bidirectional,
        trafficResetDay: Int = 1,
        trafficResetMonth: Int = 1,
        initialUsedBytes: Int64? = nil,
        blockedProtocols: [BlockedProtocol]? = nil,
        landingDesiredProtocols: [LandingProtocolDeploySpec] = [],
        pairedIxNodeIds: [Int64]? = nil,
        tcpTuning: TcpTuningConfig? = nil,
        edgeEnabled: Bool = false,
        edgeRegion: EdgeRegion? = nil,
        edgeHttpPort: Int = 80,
        edgeHttpsPort: Int = 443
    ) {
        self.name = name
        self.role = role
        self.ipStack = ipStack
        self.publicIp = publicIp
        self.privateIp = privateIp
        self.region = region
        self.country = country
        self.lineTag = lineTag
        self.portRange = portRange
        self.remark = remark
        self.isPoIntranet = isPoIntranet
        self.proxyProtocol = proxyProtocol
        self.proxyHost = proxyHost
        self.proxyPort = proxyPort
        self.proxyUsername = proxyUsername
        self.proxyPassword = proxyPassword
        self.disableTerminal = disableTerminal
        self.trafficQuotaCycle = trafficQuotaCycle
        self.trafficLimitBytes = trafficLimitBytes
        self.trafficCountMode = trafficCountMode
        self.trafficResetDay = trafficResetDay
        self.trafficResetMonth = trafficResetMonth
        self.initialUsedBytes = initialUsedBytes
        self.blockedProtocols = blockedProtocols
        self.landingDesiredProtocols = landingDesiredProtocols
        self.pairedIxNodeIds = pairedIxNodeIds
        self.tcpTuning = tcpTuning
        self.edgeEnabled = edgeEnabled
        self.edgeRegion = edgeRegion
        self.edgeHttpPort = edgeHttpPort
        self.edgeHttpsPort = edgeHttpsPort
    }
}

public struct UpdateNodeRequest: Encodable, Sendable, Equatable {
    public var name: String?
    public var role: NodeRole?
    public var ipStack: IpStack?
    public var publicIp: String?
    public var privateIp: String?
    public var region: String?
    public var country: String?
    public var lineTag: String?
    public var portRange: String?
    public var remark: String?
    public var isPoIntranet: Bool?
    public var proxyProtocol: ProxyProtocol?
    public var proxyHost: String?
    public var proxyPort: PatchField<Int> = .unchanged
    public var proxyUsername: String?
    public var proxyPassword: String?
    public var disableTerminal: Bool?
    public var trafficQuotaCycle: TrafficQuotaCycle?
    public var trafficLimitBytes: PatchField<Int64> = .unchanged
    public var trafficCountMode: TrafficCountMode?
    public var trafficResetDay: Int?
    public var trafficResetMonth: Int?
    public var setUsedBytes: Int64?
    public var blockedProtocols: [BlockedProtocol]?
    public var landingDesiredProtocols: [LandingProtocolDeploySpec]?
    public var pairedIxNodeIds: [Int64]?
    public var tcpTuning: TcpTuningConfig?
    public var edgeEnabled: Bool?
    public var edgeRegion: PatchField<EdgeRegion> = .unchanged
    public var edgeHttpPort: Int?
    public var edgeHttpsPort: Int?

    public init() {}

    enum CodingKeys: String, CodingKey {
        case name, role
        case ipStack = "ip_stack"
        case publicIp = "public_ip"
        case privateIp = "private_ip"
        case region, country
        case lineTag = "line_tag"
        case portRange = "port_range"
        case remark
        case isPoIntranet = "is_po_intranet"
        case proxyProtocol = "proxy_protocol"
        case proxyHost = "proxy_host"
        case proxyPort = "proxy_port"
        case proxyUsername = "proxy_username"
        case proxyPassword = "proxy_password"
        case disableTerminal = "disable_terminal"
        case trafficQuotaCycle = "traffic_quota_cycle"
        case trafficLimitBytes = "traffic_limit_bytes"
        case trafficCountMode = "traffic_count_mode"
        case trafficResetDay = "traffic_reset_day"
        case trafficResetMonth = "traffic_reset_month"
        case setUsedBytes = "set_used_bytes"
        case blockedProtocols = "blocked_protocols"
        case landingDesiredProtocols = "landing_desired_protocols"
        case pairedIxNodeIds = "paired_ix_node_ids"
        case tcpTuning = "tcp_tuning"
        case edgeEnabled = "edge_enabled"
        case edgeRegion = "edge_region"
        case edgeHttpPort = "edge_http_port"
        case edgeHttpsPort = "edge_https_port"
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encodeIfPresent(name, forKey: .name)
        try c.encodeIfPresent(role, forKey: .role)
        try c.encodeIfPresent(ipStack, forKey: .ipStack)
        try c.encodeIfPresent(publicIp, forKey: .publicIp)
        try c.encodeIfPresent(privateIp, forKey: .privateIp)
        try c.encodeIfPresent(region, forKey: .region)
        try c.encodeIfPresent(country, forKey: .country)
        try c.encodeIfPresent(lineTag, forKey: .lineTag)
        try c.encodeIfPresent(portRange, forKey: .portRange)
        try c.encodeIfPresent(remark, forKey: .remark)
        try c.encodeIfPresent(isPoIntranet, forKey: .isPoIntranet)
        try c.encodeIfPresent(proxyProtocol, forKey: .proxyProtocol)
        try c.encodeIfPresent(proxyHost, forKey: .proxyHost)
        try proxyPort.encode(to: &c, forKey: .proxyPort)
        try c.encodeIfPresent(proxyUsername, forKey: .proxyUsername)
        try c.encodeIfPresent(proxyPassword, forKey: .proxyPassword)
        try c.encodeIfPresent(disableTerminal, forKey: .disableTerminal)
        try c.encodeIfPresent(trafficQuotaCycle, forKey: .trafficQuotaCycle)
        try trafficLimitBytes.encode(to: &c, forKey: .trafficLimitBytes)
        try c.encodeIfPresent(trafficCountMode, forKey: .trafficCountMode)
        try c.encodeIfPresent(trafficResetDay, forKey: .trafficResetDay)
        try c.encodeIfPresent(trafficResetMonth, forKey: .trafficResetMonth)
        try c.encodeIfPresent(setUsedBytes, forKey: .setUsedBytes)
        try c.encodeIfPresent(blockedProtocols, forKey: .blockedProtocols)
        try c.encodeIfPresent(landingDesiredProtocols, forKey: .landingDesiredProtocols)
        try c.encodeIfPresent(pairedIxNodeIds, forKey: .pairedIxNodeIds)
        try c.encodeIfPresent(tcpTuning, forKey: .tcpTuning)
        try c.encodeIfPresent(edgeEnabled, forKey: .edgeEnabled)
        try edgeRegion.encode(to: &c, forKey: .edgeRegion)
        try c.encodeIfPresent(edgeHttpPort, forKey: .edgeHttpPort)
        try c.encodeIfPresent(edgeHttpsPort, forKey: .edgeHttpsPort)
    }
}

public struct UpgradeNodeResponse: Codable, Sendable, Equatable {
    public var ok: Bool
    public var nodeId: Int64
    public var serviceName: String
    public var ipStack: IpStack
    public var message: String

    enum CodingKeys: String, CodingKey {
        case ok
        case nodeId = "node_id"
        case serviceName = "service_name"
        case ipStack = "ip_stack"
        case message
    }
}

public struct IxNodePair: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var entryNodeId: Int64
    public var exitNodeId: Int64

    public var id: String { "\(entryNodeId)->\(exitNodeId)" }

    enum CodingKeys: String, CodingKey {
        case entryNodeId = "entry_node_id"
        case exitNodeId = "exit_node_id"
    }

    public init(entryNodeId: Int64, exitNodeId: Int64) {
        self.entryNodeId = entryNodeId
        self.exitNodeId = exitNodeId
    }
}

public struct IxPairsResponse: Codable, Sendable, Equatable {
    public var pairs: [IxNodePair]

    public init(pairs: [IxNodePair]) {
        self.pairs = pairs
    }
}

public struct UpdateIxPairsRequest: Codable, Sendable, Equatable {
    public var pairs: [IxNodePair]

    public init(pairs: [IxNodePair]) {
        self.pairs = pairs
    }
}
