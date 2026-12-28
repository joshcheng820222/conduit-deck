import SwiftUI
import ConduitDeckKit

public enum RackTone: Sendable {
    case ok
    case warn
    case err
    case accent
    case info
    case idle

    public var color: Color {
        switch self {
        case .ok: RackColors.ok
        case .warn: RackColors.warn
        case .err: RackColors.err
        case .accent: RackColors.accent
        case .info: RackColors.info
        case .idle: RackColors.textFaint
        }
    }

    public var softBackground: Color {
        switch self {
        case .ok: RackColors.okSoft
        case .warn: RackColors.warnSoft
        case .err: RackColors.errSoft
        case .accent: RackColors.accentSoft
        case .info: RackColors.infoSoft
        case .idle: RackColors.well
        }
    }

    public var softForeground: Color {
        switch self {
        case .ok: RackColors.okText
        case .warn: RackColors.warnText
        case .err: RackColors.errText
        case .accent: RackColors.accentText
        case .info: RackColors.infoText
        case .idle: RackColors.textSecondary
        }
    }
}

public struct StatusLED: View {
    public let tone: RackTone
    public var size: CGFloat = 7
    public var pulse: Bool = false

    @State private var pulsing = false

    public init(tone: RackTone, size: CGFloat = 7, pulse: Bool = false) {
        self.tone = tone
        self.size = size
        self.pulse = pulse
    }

    public var body: some View {
        ZStack {
            if pulse && tone != .idle {
                Circle()
                    .fill(tone.color.opacity(0.45))
                    .frame(width: size, height: size)
                    .scaleEffect(pulsing ? 2.2 : 1.0)
                    .opacity(pulsing ? 0 : 0.7)
            }
            Circle()
                .fill(tone.color)
                .frame(width: size, height: size)
                .shadow(color: tone == .idle ? .clear : tone.color.opacity(0.55), radius: size * 0.6)
        }
        .frame(width: size + 2, height: size + 2)
        .onAppear {
            guard pulse else { return }
            withAnimation(.easeOut(duration: 1.6).repeatForever(autoreverses: false)) {
                pulsing = true
            }
        }
    }
}

public struct RackCard<Content: View>: View {
    public var padding: CGFloat
    public var content: Content

    public init(padding: CGFloat = 14, @ViewBuilder content: () -> Content) {
        self.padding = padding
        self.content = content()
    }

    public var body: some View {
        content
            .padding(padding)
            .background(
                RoundedRectangle(cornerRadius: RackRadius.card, style: .continuous)
                    .fill(RackColors.surface)
                    .overlay(
                        RoundedRectangle(cornerRadius: RackRadius.card, style: .continuous)
                            .stroke(RackColors.border, lineWidth: 1)
                    )
                    .overlay(alignment: .top) {
                        RoundedRectangle(cornerRadius: RackRadius.card, style: .continuous)
                            .stroke(RackColors.specularTop, lineWidth: 0.5)
                            .mask(Rectangle().frame(height: 12).frame(maxHeight: .infinity, alignment: .top))
                    }
            )
    }
}

public struct TelemetryWell<Content: View>: View {
    public var content: Content

    public init(@ViewBuilder content: () -> Content) {
        self.content = content()
    }

    public var body: some View {
        content
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(
                RoundedRectangle(cornerRadius: RackRadius.well, style: .continuous)
                    .fill(RackColors.well)
                    .overlay(
                        RoundedRectangle(cornerRadius: RackRadius.well, style: .continuous)
                            .stroke(RackColors.border, lineWidth: 0.75)
                    )
            )
    }
}

public struct SectionKicker: View {
    public let title: String
    public var tone: RackTone = .accent
    public var code: String? = nil

    public init(_ title: String, tone: RackTone = .accent, code: String? = nil) {
        self.title = title
        self.tone = tone
        self.code = code
    }

    public var body: some View {
        HStack(spacing: 6) {
            StatusLED(tone: tone, size: 5)
            Text(title.uppercased())
                .font(.system(size: 10, weight: .semibold, design: .monospaced))
                .tracking(1.2)
                .foregroundStyle(RackColors.textMuted)
            Spacer()
            if let code {
                Text(code)
                    .font(.system(size: 9.5, weight: .medium, design: .monospaced))
                    .foregroundStyle(RackColors.textFaint)
            }
        }
    }
}

public struct StatusPill: View {
    public let text: String
    public let tone: RackTone
    public var showDot: Bool = false

    public init(_ text: String, tone: RackTone, showDot: Bool = false) {
        self.text = text
        self.tone = tone
        self.showDot = showDot
    }

    public var body: some View {
        HStack(spacing: 4) {
            if showDot {
                StatusLED(tone: tone, size: 5)
            }
            Text(text)
                .font(.system(size: 10.5, weight: .medium, design: .monospaced))
                .lineLimit(1)
        }
        .foregroundStyle(tone.softForeground)
        .padding(.horizontal, 7)
        .padding(.vertical, 3)
        .background(
            RoundedRectangle(cornerRadius: RackRadius.xs, style: .continuous)
                .fill(tone.softBackground)
                .overlay(
                    RoundedRectangle(cornerRadius: RackRadius.xs, style: .continuous)
                        .stroke(tone.color.opacity(0.28), lineWidth: 0.7)
                )
        )
    }
}

public struct RoleBadge: View {
    public let role: NodeRole

    public init(role: NodeRole) {
        self.role = role
    }

    private var tone: RackTone {
        switch role {
        case .entry: .idle
        case .exit: .accent
        case .relay: .warn
        case .egress, .landing: .ok
        case .overseasDirect: .info
        }
    }

    public var body: some View {
        StatusPill(ConduitFormatters.roleLabel(role), tone: tone)
    }
}

public struct MetricTile: View {
    public let label: String
    public let value: String
    public var unit: String? = nil
    public var sublabel: String? = nil
    public var tone: RackTone = .accent

    public init(
        label: String,
        value: String,
        unit: String? = nil,
        sublabel: String? = nil,
        tone: RackTone = .accent
    ) {
        self.label = label
        self.value = value
        self.unit = unit
        self.sublabel = sublabel
        self.tone = tone
    }

    public var body: some View {
        RackCard(padding: 12) {
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 5) {
                    StatusLED(tone: tone, size: 5)
                    Text(label)
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(RackColors.textMuted)
                        .lineLimit(1)
                }
                HStack(alignment: .firstTextBaseline, spacing: 4) {
                    Text(value)
                        .font(.system(size: 20, weight: .semibold, design: .monospaced))
                        .monospacedDigit()
                        .foregroundStyle(RackColors.textPrimary)
                        .lineLimit(1)
                        .minimumScaleFactor(0.75)
                    if let unit {
                        Text(unit)
                            .font(.system(size: 10.5, weight: .medium, design: .monospaced))
                            .foregroundStyle(RackColors.textMuted)
                    }
                }
                if let sublabel {
                    Text(sublabel)
                        .font(.system(size: 10.5, design: .monospaced))
                        .foregroundStyle(RackColors.textSecondary)
                        .lineLimit(1)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

public struct MeterBar: View {
    public let label: String
    public let percent: Double?

    public init(label: String, percent: Double?) {
        self.label = label
        self.percent = percent
    }

    private var clamped: Double {
        guard let percent, percent.isFinite else { return 0 }
        return min(max(percent, 0), 100)
    }

    private var barColor: Color {
        if clamped >= 90 { return RackColors.err }
        if clamped >= 75 { return RackColors.warn }
        return RackColors.accent
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack {
                Text(label)
                    .font(.system(size: 9.5, weight: .medium, design: .monospaced))
                    .foregroundStyle(RackColors.textMuted)
                Spacer()
                Text(percent.map { String(format: "%.0f%%", $0) } ?? "—")
                    .font(.system(size: 9.5, weight: .semibold, design: .monospaced))
                    .monospacedDigit()
                    .foregroundStyle(RackColors.textSecondary)
            }
            GeometryReader { geo in
                ZStack(alignment: .leading) {
                    RoundedRectangle(cornerRadius: 2.5)
                        .fill(RackColors.well)
                    RoundedRectangle(cornerRadius: 2.5)
                        .fill(barColor)
                        .frame(width: max(0, geo.size.width * clamped / 100.0))
                }
            }
            .frame(height: 5)
        }
    }
}

public struct QuotaBarView: View {
    public let quota: NodeTrafficQuotaUsage

    public init(quota: NodeTrafficQuotaUsage) {
        self.quota = quota
    }

    private var barColor: Color {
        guard let pct = quota.usagePct else { return RackColors.borderStrong }
        if pct >= 90 { return RackColors.err }
        if pct >= 75 { return RackColors.warn }
        return RackColors.ok
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text(ConduitFormatters.trafficCycleLabel(quota.cycle) + "流量")
                    .font(.system(size: 10, weight: .medium))
                    .foregroundStyle(RackColors.textMuted)
                Spacer()
                if let limit = quota.limitBytes {
                    Text("\(ConduitFormatters.formatBytes(quota.usedBytes)) / \(ConduitFormatters.formatBytes(limit))")
                        .font(.system(size: 10, weight: .semibold, design: .monospaced))
                        .monospacedDigit()
                        .foregroundStyle(RackColors.textSecondary)
                } else {
                    Text(ConduitFormatters.formatBytes(quota.usedBytes))
                        .font(.system(size: 10, weight: .semibold, design: .monospaced))
                        .monospacedDigit()
                        .foregroundStyle(RackColors.textSecondary)
                }
            }
            if let pct = quota.usagePct {
                GeometryReader { geo in
                    ZStack(alignment: .leading) {
                        RoundedRectangle(cornerRadius: 3)
                            .fill(RackColors.well)
                        RoundedRectangle(cornerRadius: 3)
                            .fill(barColor)
                            .frame(width: max(0, geo.size.width * min(max(pct, 0), 100) / 100.0))
                    }
                }
                .frame(height: 5)
            }
        }
    }
}

public struct EmptyStateCard: View {
    public let systemImage: String
    public let title: String
    public let message: String
    public var actionTitle: String? = nil
    public var action: (() -> Void)? = nil

    public init(
        systemImage: String,
        title: String,
        message: String,
        actionTitle: String? = nil,
        action: (() -> Void)? = nil
    ) {
        self.systemImage = systemImage
        self.title = title
        self.message = message
        self.actionTitle = actionTitle
        self.action = action
    }

    public var body: some View {
        RackCard(padding: 24) {
            VStack(spacing: 10) {
                Image(systemName: systemImage)
                    .font(.system(size: 28, weight: .light))
                    .foregroundStyle(RackColors.textMuted)
                Text(title)
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(RackColors.textPrimary)
                Text(message)
                    .font(.system(size: 12.5))
                    .foregroundStyle(RackColors.textSecondary)
                    .multilineTextAlignment(.center)
                if let actionTitle, let action {
                    Button(actionTitle, action: action)
                        .buttonStyle(.borderedProminent)
                        .tint(RackColors.accent)
                        .padding(.top, 4)
                }
            }
            .frame(maxWidth: .infinity)
        }
    }
}

public struct ErrorInlineBanner: View {
    public let message: String

    public init(_ message: String) {
        self.message = message
    }

    public var body: some View {
        HStack(alignment: .top, spacing: 8) {
            StatusLED(tone: .err, size: 6)
                .padding(.top, 4)
            Text(message)
                .font(.system(size: 12))
                .foregroundStyle(RackColors.errText)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .background(
            RoundedRectangle(cornerRadius: RackRadius.well, style: .continuous)
                .fill(RackColors.errSoft)
                .overlay(
                    RoundedRectangle(cornerRadius: RackRadius.well, style: .continuous)
                        .stroke(RackColors.err.opacity(0.32), lineWidth: 0.8)
                )
        )
    }
}

public struct RackToastMessage: Identifiable, Sendable, Equatable {
    public let id = UUID()
    public let isError: Bool
    public let text: String
}

public struct ToastOverlay: View {
    public let toasts: [RackToastMessage]

    public init(toasts: [RackToastMessage]) {
        self.toasts = toasts
    }

    public var body: some View {
        VStack(spacing: 8) {
            ForEach(toasts) { toast in
                HStack(spacing: 8) {
                    StatusLED(tone: toast.isError ? .err : .ok, size: 6)
                    Text(toast.text)
                        .font(.system(size: 12.5, weight: .medium))
                        .foregroundStyle(RackColors.textPrimary)
                        .lineLimit(2)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .background(
                    Capsule()
                        .fill(RackColors.surfaceSolid)
                        .overlay(
                            Capsule()
                                .stroke(toast.isError ? RackColors.err.opacity(0.45) : RackColors.borderStrong, lineWidth: 1)
                        )
                        .shadow(color: .black.opacity(0.18), radius: 14, y: 6)
                )
                .transition(.move(edge: .top).combined(with: .opacity))
            }
        }
        .padding(.horizontal, 16)
        .padding(.top, 8)
        .allowsHitTesting(false)
    }
}
