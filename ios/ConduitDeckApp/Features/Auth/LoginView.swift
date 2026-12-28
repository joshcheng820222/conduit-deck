import SwiftUI
import ConduitDeckKit

struct LoginView: View {
    @Environment(AppStore.self) private var store

    @State private var profileName = ""
    @State private var serverURL = ""
    @State private var password = ""
    @State private var savePassword = true
    @State private var healthStatus: String?
    @State private var healthOK: Bool?
    @State private var checkingHealth = false

    var body: some View {
        ZStack {
            RackColors.canvas.ignoresSafeArea()

            ScrollView {
                VStack(spacing: 20) {
                    Spacer(minLength: 24)

                    RackCard(padding: 24) {
                        VStack(alignment: .leading, spacing: 18) {
                            SectionKicker("AUTH · ACCESS GATE", tone: .accent, code: "CD·01")

                            brandHeader

                            if !store.profiles.isEmpty {
                                savedProfilesSection
                            }

                            VStack(alignment: .leading, spacing: 12) {
                                urlInputSection
                                nameInputSection
                                passwordInputSection
                                Toggle(isOn: $savePassword) {
                                    Text("在 Keychain 中记住密码（便于快速重连）")
                                        .font(.system(size: 12.5))
                                        .foregroundStyle(RackColors.textSecondary)
                                }
                                .tint(RackColors.accent)
                            }

                            if let error = store.authError {
                                ErrorInlineBanner(error)
                            }

                            if let healthStatus {
                                HStack(spacing: 6) {
                                    StatusLED(tone: healthOK == true ? .ok : .err, size: 6)
                                    Text(healthStatus)
                                        .font(.system(size: 12, design: .monospaced))
                                        .foregroundStyle(healthOK == true ? RackColors.okText : RackColors.errText)
                                }
                            }

                            loginButton
                        }
                    }
                    .frame(maxWidth: 440)

                    HStack(spacing: 12) {
                        ForEach(AppThemeMode.allCases) { mode in
                            Button {
                                store.themeMode = mode
                            } label: {
                                Text(mode.label)
                                    .font(.system(size: 11.5, weight: store.themeMode == mode ? .semibold : .regular))
                                    .foregroundStyle(store.themeMode == mode ? RackColors.accentText : RackColors.textMuted)
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 5)
                                    .background(
                                        Capsule()
                                            .fill(store.themeMode == mode ? RackColors.accentSoft : .clear)
                                    )
                            }
                        }
                    }

                    Text("ConduitDeck · Native SwiftUI Control Plane")
                        .font(.system(size: 10.5, design: .monospaced))
                        .foregroundStyle(RackColors.textFaint)
                        .padding(.bottom, 20)
                }
                .padding(.horizontal, 20)
                .frame(maxWidth: .infinity)
            }
        }
        .onAppear {
            if serverURL.isEmpty, let active = store.activeProfile {
                profileName = active.name
                serverURL = active.baseURLString
                password = store.savedPassword(for: active)
            }
        }
    }

    private var brandHeader: some View {
        HStack(spacing: 12) {
            ZStack {
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .fill(RackColors.well)
                    .overlay(
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .stroke(RackColors.borderStrong, lineWidth: 1)
                    )
                    .frame(width: 48, height: 48)
                Image(systemName: "arrow.triangle.swap")
                    .font(.system(size: 20, weight: .semibold))
                    .foregroundStyle(RackColors.accent)
            }
            VStack(alignment: .leading, spacing: 2) {
                Text(store.siteSettings.siteTitle.isEmpty ? "ConduitDeck" : store.siteSettings.siteTitle)
                    .font(.system(size: 22, weight: .bold))
                    .foregroundStyle(RackColors.textPrimary)
                Text("Relay · L4 Control Plane")
                    .font(.system(size: 11.5, design: .monospaced))
                    .foregroundStyle(RackColors.textMuted)
            }
        }
    }

    private var savedProfilesSection: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("已保存面板")
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(RackColors.textMuted)
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    ForEach(store.profiles) { profile in
                        Button {
                            profileName = profile.name
                            serverURL = profile.baseURLString
                            password = store.savedPassword(for: profile)
                            healthStatus = nil
                        } label: {
                            HStack(spacing: 6) {
                                StatusLED(tone: serverURL == profile.baseURLString ? .accent : .idle, size: 5)
                                Text(profile.name)
                                    .font(.system(size: 12, weight: .medium))
                            }
                            .foregroundStyle(RackColors.textPrimary)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .background(
                                RoundedRectangle(cornerRadius: RackRadius.sm, style: .continuous)
                                    .fill(RackColors.well)
                                    .overlay(
                                        RoundedRectangle(cornerRadius: RackRadius.sm, style: .continuous)
                                            .stroke(serverURL == profile.baseURLString ? RackColors.accent : RackColors.border, lineWidth: 1)
                                    )
                            )
                        }
                    }
                }
            }
        }
    }

    private var urlInputSection: some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack {
                Text("面板地址 (URL)")
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(RackColors.textSecondary)
                Spacer()
                Button {
                    Task { await runHealthCheck() }
                } label: {
                    HStack(spacing: 4) {
                        if checkingHealth {
                            ProgressView().controlSize(.mini)
                        } else {
                            Image(systemName: "bolt.horizontal")
                        }
                        Text("测试连通")
                    }
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(RackColors.accentText)
                }
                .disabled(checkingHealth || serverURL.trimmingCharacters(in: .whitespaces).isEmpty)
            }
            TextField("https://relay.example.com", text: $serverURL)
                .urlInputModifiers()
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
                .background(
                    RoundedRectangle(cornerRadius: RackRadius.well, style: .continuous)
                        .fill(RackColors.well)
                        .overlay(
                            RoundedRectangle(cornerRadius: RackRadius.well, style: .continuous)
                                .stroke(RackColors.border, lineWidth: 1)
                        )
                )
        }
    }

    private var nameInputSection: some View {
        VStack(alignment: .leading, spacing: 5) {
            Text("备注名称（可选）")
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(RackColors.textSecondary)
            TextField("主面板", text: $profileName)
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
                .background(
                    RoundedRectangle(cornerRadius: RackRadius.well, style: .continuous)
                        .fill(RackColors.well)
                        .overlay(
                            RoundedRectangle(cornerRadius: RackRadius.well, style: .continuous)
                                .stroke(RackColors.border, lineWidth: 1)
                        )
                )
        }
    }

    private var passwordInputSection: some View {
        VStack(alignment: .leading, spacing: 5) {
            Text("管理员密码")
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(RackColors.textSecondary)
            SecureField("输入管理密码", text: $password)
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
                .background(
                    RoundedRectangle(cornerRadius: RackRadius.well, style: .continuous)
                        .fill(RackColors.well)
                        .overlay(
                            RoundedRectangle(cornerRadius: RackRadius.well, style: .continuous)
                                .stroke(RackColors.border, lineWidth: 1)
                        )
                )
        }
    }

    private var loginButton: some View {
        Button {
            Task {
                await store.login(
                    profileName: profileName,
                    rawURL: serverURL,
                    password: password,
                    savePassword: savePassword
                )
            }
        } label: {
            HStack {
                if store.isLoggingIn {
                    ProgressView()
                        .tint(.white)
                        .padding(.trailing, 4)
                    Text("正在验证凭据…")
                } else {
                    Image(systemName: "shield.checkmark")
                    Text("进入控制台")
                }
                Spacer()
                Image(systemName: "arrow.right")
            }
            .font(.system(size: 14, weight: .semibold))
            .frame(maxWidth: .infinity)
            .padding(.vertical, 6)
        }
        .buttonStyle(.borderedProminent)
        .tint(RackColors.accent)
        .disabled(store.isLoggingIn)
    }

    private func runHealthCheck() async {
        checkingHealth = true
        healthStatus = nil
        defer { checkingHealth = false }
        let res = await store.testHealth(rawURL: serverURL)
        switch res {
        case .success(let ok):
            healthOK = ok
            healthStatus = ok ? "面板在线 (/api/v1/health OK)" : "健康检查返回异常"
        case .failure(let err):
            healthOK = false
            healthStatus = err.localizedDescription
        }
    }
}
