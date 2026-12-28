import Foundation

public struct LoginRequest: Codable, Sendable, Equatable {
    public var password: String
    public init(password: String) { self.password = password }
}

public struct LoginResponse: Codable, Sendable, Equatable {
    public var token: String
    public init(token: String) { self.token = token }
}

public struct ChangePasswordRequest: Codable, Sendable, Equatable {
    public var currentPassword: String
    public var newPassword: String

    enum CodingKeys: String, CodingKey {
        case currentPassword = "current_password"
        case newPassword = "new_password"
    }

    public init(currentPassword: String, newPassword: String) {
        self.currentPassword = currentPassword
        self.newPassword = newPassword
    }
}

public struct OkResponse: Codable, Sendable, Equatable {
    public var ok: Bool
    public init(ok: Bool) { self.ok = ok }
}

public struct HealthResponse: Codable, Sendable, Equatable {
    public var ok: Bool
    public init(ok: Bool) { self.ok = ok }
}

public struct SiteSettingsView: Codable, Sendable, Equatable {
    public var siteTitle: String
    public var logoDataUrl: String

    enum CodingKeys: String, CodingKey {
        case siteTitle = "site_title"
        case logoDataUrl = "logo_data_url"
    }

    public init(siteTitle: String = "ConduitDeck", logoDataUrl: String = "") {
        self.siteTitle = siteTitle
        self.logoDataUrl = logoDataUrl
    }
}

public struct AcmeSettingsView: Codable, Sendable, Equatable {
    public var provider: String
    public var defaultSni: String
    public var defaultWildcard: Bool
    public var configuredProviders: [String]
    public var maskedCredentials: [String: [String: String]]

    enum CodingKeys: String, CodingKey {
        case provider
        case defaultSni = "default_sni"
        case defaultWildcard = "default_wildcard"
        case configuredProviders = "configured_providers"
        case maskedCredentials = "masked_credentials"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        provider = try c.decodeIfPresent(String.self, forKey: .provider) ?? "dns_cf"
        defaultSni = try c.decodeIfPresent(String.self, forKey: .defaultSni) ?? ""
        defaultWildcard = try c.decodeIfPresent(Bool.self, forKey: .defaultWildcard) ?? false
        configuredProviders = try c.decodeIfPresent([String].self, forKey: .configuredProviders) ?? []
        maskedCredentials = try c.decodeIfPresent([String: [String: String]].self, forKey: .maskedCredentials) ?? [:]
    }
}

public struct UpdateAcmeSettingsRequest: Codable, Sendable, Equatable {
    public var provider: String?
    public var defaultSni: String?
    public var defaultWildcard: Bool?
    public var credentials: [String: String]?
    public var clearProviderCredentials: Bool

    enum CodingKeys: String, CodingKey {
        case provider
        case defaultSni = "default_sni"
        case defaultWildcard = "default_wildcard"
        case credentials
        case clearProviderCredentials = "clear_provider_credentials"
    }

    public init(
        provider: String? = nil,
        defaultSni: String? = nil,
        defaultWildcard: Bool? = nil,
        credentials: [String: String]? = nil,
        clearProviderCredentials: Bool = false
    ) {
        self.provider = provider
        self.defaultSni = defaultSni
        self.defaultWildcard = defaultWildcard
        self.credentials = credentials
        self.clearProviderCredentials = clearProviderCredentials
    }
}

public struct McpSettingsView: Codable, Sendable, Equatable {
    public var enabled: Bool
    public var readOnly: Bool
    public var apiToken: String
    public var endpointPath: String

    enum CodingKeys: String, CodingKey {
        case enabled
        case readOnly = "read_only"
        case apiToken = "api_token"
        case endpointPath = "endpoint_path"
    }
}

public struct UpdateMcpSettingsRequest: Codable, Sendable, Equatable {
    public var enabled: Bool
    public var readOnly: Bool

    enum CodingKeys: String, CodingKey {
        case enabled
        case readOnly = "read_only"
    }

    public init(enabled: Bool, readOnly: Bool) {
        self.enabled = enabled
        self.readOnly = readOnly
    }
}

public struct TelegramLogEntry: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var id: Int64
    public var eventType: String
    public var status: String
    public var summary: String
    public var error: String
    public var createdAt: String

    enum CodingKeys: String, CodingKey {
        case id
        case eventType = "event_type"
        case status, summary, error
        case createdAt = "created_at"
    }
}

public struct TelegramSettingsView: Codable, Sendable, Equatable {
    public var enabled: Bool
    public var hasBotToken: Bool
    public var botTokenMasked: String
    public var chatId: String
    public var timezoneOffsetHours: Int
    public var scheduleEnabled: Bool
    public var activeStartHour: Int
    public var activeEndHour: Int
    public var notifyOffline: Bool
    public var notifyRecovery: Bool
    public var offlineThresholdSecs: Int
    public var alertCooldownMins: Int
    public var notifyListenerError: Bool
    public var notifyDailyReport: Bool
    public var reportFrequency: TelegramReportFrequency
    public var reportHour: Int
    public var reportIntervalHours: Int
    public var reportTimes: [String]
    public var notifyTrafficSpike: Bool
    public var trafficSpikeGb: Int
    public var logs: [TelegramLogEntry]

    enum CodingKeys: String, CodingKey {
        case enabled
        case hasBotToken = "has_bot_token"
        case botTokenMasked = "bot_token_masked"
        case chatId = "chat_id"
        case timezoneOffsetHours = "timezone_offset_hours"
        case scheduleEnabled = "schedule_enabled"
        case activeStartHour = "active_start_hour"
        case activeEndHour = "active_end_hour"
        case notifyOffline = "notify_offline"
        case notifyRecovery = "notify_recovery"
        case offlineThresholdSecs = "offline_threshold_secs"
        case alertCooldownMins = "alert_cooldown_mins"
        case notifyListenerError = "notify_listener_error"
        case notifyDailyReport = "notify_daily_report"
        case reportFrequency = "report_frequency"
        case reportHour = "report_hour"
        case reportIntervalHours = "report_interval_hours"
        case reportTimes = "report_times"
        case notifyTrafficSpike = "notify_traffic_spike"
        case trafficSpikeGb = "traffic_spike_gb"
        case logs
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        enabled = try c.decodeIfPresent(Bool.self, forKey: .enabled) ?? false
        hasBotToken = try c.decodeIfPresent(Bool.self, forKey: .hasBotToken) ?? false
        botTokenMasked = try c.decodeIfPresent(String.self, forKey: .botTokenMasked) ?? ""
        chatId = try c.decodeIfPresent(String.self, forKey: .chatId) ?? ""
        timezoneOffsetHours = try c.decodeIfPresent(Int.self, forKey: .timezoneOffsetHours) ?? 8
        scheduleEnabled = try c.decodeIfPresent(Bool.self, forKey: .scheduleEnabled) ?? false
        activeStartHour = try c.decodeIfPresent(Int.self, forKey: .activeStartHour) ?? 8
        activeEndHour = try c.decodeIfPresent(Int.self, forKey: .activeEndHour) ?? 23
        notifyOffline = try c.decodeIfPresent(Bool.self, forKey: .notifyOffline) ?? true
        notifyRecovery = try c.decodeIfPresent(Bool.self, forKey: .notifyRecovery) ?? true
        offlineThresholdSecs = try c.decodeIfPresent(Int.self, forKey: .offlineThresholdSecs) ?? 60
        alertCooldownMins = try c.decodeIfPresent(Int.self, forKey: .alertCooldownMins) ?? 15
        notifyListenerError = try c.decodeIfPresent(Bool.self, forKey: .notifyListenerError) ?? true
        notifyDailyReport = try c.decodeIfPresent(Bool.self, forKey: .notifyDailyReport) ?? false
        reportFrequency = try c.decodeIfPresent(TelegramReportFrequency.self, forKey: .reportFrequency) ?? .daily
        reportHour = try c.decodeIfPresent(Int.self, forKey: .reportHour) ?? 21
        reportIntervalHours = try c.decodeIfPresent(Int.self, forKey: .reportIntervalHours) ?? 12
        reportTimes = try c.decodeIfPresent([String].self, forKey: .reportTimes) ?? []
        notifyTrafficSpike = try c.decodeIfPresent(Bool.self, forKey: .notifyTrafficSpike) ?? false
        trafficSpikeGb = try c.decodeIfPresent(Int.self, forKey: .trafficSpikeGb) ?? 50
        logs = try c.decodeIfPresent([TelegramLogEntry].self, forKey: .logs) ?? []
    }
}

public struct UpdateTelegramSettingsRequest: Codable, Sendable, Equatable {
    public var enabled: Bool
    public var botToken: String?
    public var clearBotToken: Bool
    public var chatId: String
    public var timezoneOffsetHours: Int
    public var scheduleEnabled: Bool
    public var activeStartHour: Int
    public var activeEndHour: Int
    public var notifyOffline: Bool
    public var notifyRecovery: Bool
    public var offlineThresholdSecs: Int
    public var alertCooldownMins: Int
    public var notifyListenerError: Bool
    public var notifyDailyReport: Bool
    public var reportFrequency: TelegramReportFrequency
    public var reportHour: Int
    public var reportIntervalHours: Int
    public var reportTimes: [String]
    public var notifyTrafficSpike: Bool
    public var trafficSpikeGb: Int

    enum CodingKeys: String, CodingKey {
        case enabled
        case botToken = "bot_token"
        case clearBotToken = "clear_bot_token"
        case chatId = "chat_id"
        case timezoneOffsetHours = "timezone_offset_hours"
        case scheduleEnabled = "schedule_enabled"
        case activeStartHour = "active_start_hour"
        case activeEndHour = "active_end_hour"
        case notifyOffline = "notify_offline"
        case notifyRecovery = "notify_recovery"
        case offlineThresholdSecs = "offline_threshold_secs"
        case alertCooldownMins = "alert_cooldown_mins"
        case notifyListenerError = "notify_listener_error"
        case notifyDailyReport = "notify_daily_report"
        case reportFrequency = "report_frequency"
        case reportHour = "report_hour"
        case reportIntervalHours = "report_interval_hours"
        case reportTimes = "report_times"
        case notifyTrafficSpike = "notify_traffic_spike"
        case trafficSpikeGb = "traffic_spike_gb"
    }

    public init(from view: TelegramSettingsView, botToken: String? = nil, clearBotToken: Bool = false) {
        self.enabled = view.enabled
        self.botToken = botToken
        self.clearBotToken = clearBotToken
        self.chatId = view.chatId
        self.timezoneOffsetHours = view.timezoneOffsetHours
        self.scheduleEnabled = view.scheduleEnabled
        self.activeStartHour = view.activeStartHour
        self.activeEndHour = view.activeEndHour
        self.notifyOffline = view.notifyOffline
        self.notifyRecovery = view.notifyRecovery
        self.offlineThresholdSecs = view.offlineThresholdSecs
        self.alertCooldownMins = view.alertCooldownMins
        self.notifyListenerError = view.notifyListenerError
        self.notifyDailyReport = view.notifyDailyReport
        self.reportFrequency = view.reportFrequency
        self.reportHour = view.reportHour
        self.reportIntervalHours = view.reportIntervalHours
        self.reportTimes = view.reportTimes
        self.notifyTrafficSpike = view.notifyTrafficSpike
        self.trafficSpikeGb = view.trafficSpikeGb
    }
}

public struct TestTelegramRequest: Codable, Sendable, Equatable {
    public var botToken: String?
    public var chatId: String?

    enum CodingKeys: String, CodingKey {
        case botToken = "bot_token"
        case chatId = "chat_id"
    }

    public init(botToken: String? = nil, chatId: String? = nil) {
        self.botToken = botToken
        self.chatId = chatId
    }
}

// MARK: - Client Profile

public struct PanelProfile: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var id: UUID
    public var name: String
    public var baseURLString: String
    public var createdAt: Date

    public init(id: UUID = UUID(), name: String, baseURLString: String, createdAt: Date = Date()) {
        self.id = id
        self.name = name
        self.baseURLString = baseURLString
        self.createdAt = createdAt
    }

    public var normalizedURL: URL? {
        PanelURLNormalizer.normalize(baseURLString)
    }
}
