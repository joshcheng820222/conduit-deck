import SwiftUI

#if os(iOS)
import UIKit
#else
import AppKit
#endif

public enum AppThemeMode: String, CaseIterable, Identifiable, Sendable {
    case system
    case light
    case dark

    public var id: String { rawValue }

    public var label: String {
        switch self {
        case .system: return "跟随系统"
        case .light: return "浅色"
        case .dark: return "深色"
        }
    }

    public var colorScheme: ColorScheme? {
        switch self {
        case .system: return nil
        case .light: return .light
        case .dark: return .dark
        }
    }
}

public enum RackColors {
    private static func dynamic(light: UInt32, lightAlpha: CGFloat = 1, dark: UInt32, darkAlpha: CGFloat = 1) -> Color {
        #if os(iOS)
        Color(uiColor: UIColor { traits in
            let isDark = traits.userInterfaceStyle == .dark
            let hex = isDark ? dark : light
            let alpha = isDark ? darkAlpha : lightAlpha
            return UIColor(
                red: CGFloat((hex >> 16) & 0xFF) / 255.0,
                green: CGFloat((hex >> 8) & 0xFF) / 255.0,
                blue: CGFloat(hex & 0xFF) / 255.0,
                alpha: alpha
            )
        })
        #else
        Color(nsColor: NSColor(name: nil) { appearance in
            let isDark = appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            let hex = isDark ? dark : light
            let alpha = isDark ? darkAlpha : lightAlpha
            return NSColor(
                srgbRed: CGFloat((hex >> 16) & 0xFF) / 255.0,
                green: CGFloat((hex >> 8) & 0xFF) / 255.0,
                blue: CGFloat(hex & 0xFF) / 255.0,
                alpha: alpha
            )
        })
        #endif
    }

    // Surfaces (Swiss Lab Light / Obsidian Rack Dark)
    public static let canvas = dynamic(light: 0xE6E8EB, dark: 0x08090B)
    public static let canvasHigh = dynamic(light: 0xF2F3F5, dark: 0x0E1013)
    public static let surface = dynamic(light: 0xFCFCFD, lightAlpha: 0.94, dark: 0x131519, darkAlpha: 0.94)
    public static let surfaceSolid = dynamic(light: 0xFBFBFC, dark: 0x131519)
    public static let raised = dynamic(light: 0xFFFFFF, dark: 0x1C1F24)
    public static let well = dynamic(light: 0xECEEF1, dark: 0x0A0B0D)
    public static let border = dynamic(light: 0x111827, lightAlpha: 0.11, dark: 0xFFFFFF, darkAlpha: 0.085)
    public static let borderStrong = dynamic(light: 0x111827, lightAlpha: 0.2, dark: 0xFFFFFF, darkAlpha: 0.16)
    public static let specularTop = dynamic(light: 0xFFFFFF, lightAlpha: 0.95, dark: 0xFFFFFF, darkAlpha: 0.08)

    // Typography
    public static let textPrimary = dynamic(light: 0x0D1117, dark: 0xEEF1F5)
    public static let textSecondary = dynamic(light: 0x4B5563, dark: 0xA2A9B4)
    public static let textMuted = dynamic(light: 0x7B8494, dark: 0x6C7480)
    public static let textFaint = dynamic(light: 0xA3AAB5, dark: 0x4A5059)

    // Signal Accent (Ion Cyan)
    public static let accent = dynamic(light: 0x0B84C4, dark: 0x3CC6F2)
    public static let accentSoft = dynamic(light: 0x0B84C4, lightAlpha: 0.12, dark: 0x3CC6F2, darkAlpha: 0.14)
    public static let accentText = dynamic(light: 0x075C8C, dark: 0x9CE2FA)

    // Semantic LEDs
    public static let ok = dynamic(light: 0x0F9A62, dark: 0x34E09A)
    public static let okSoft = dynamic(light: 0x0F9A62, lightAlpha: 0.12, dark: 0x34E09A, darkAlpha: 0.13)
    public static let okText = dynamic(light: 0x0A6D45, dark: 0x8FF0C4)

    public static let warn = dynamic(light: 0xB7740F, dark: 0xF5B13D)
    public static let warnSoft = dynamic(light: 0xD68C14, lightAlpha: 0.14, dark: 0xF5B13D, darkAlpha: 0.14)
    public static let warnText = dynamic(light: 0x7F4F05, dark: 0xFCD38C)

    public static let err = dynamic(light: 0xD42A3C, dark: 0xFF5A6A)
    public static let errSoft = dynamic(light: 0xD42A3C, lightAlpha: 0.10, dark: 0xFF5A6A, darkAlpha: 0.14)
    public static let errText = dynamic(light: 0xA1182A, dark: 0xFFB0B8)

    public static let info = dynamic(light: 0x6A52E0, dark: 0xA594FF)
    public static let infoSoft = dynamic(light: 0x6A52E0, lightAlpha: 0.11, dark: 0xA594FF, darkAlpha: 0.14)
    public static let infoText = dynamic(light: 0x4B36B8, dark: 0xCDC3FF)
}

public enum RackRadius {
    public static let xs: CGFloat = 4
    public static let sm: CGFloat = 6
    public static let well: CGFloat = 8
    public static let card: CGFloat = 14
    public static let shell: CGFloat = 18
}
