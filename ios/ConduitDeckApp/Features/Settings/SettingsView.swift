import SwiftUI
import ConduitDeckKit

struct SettingsView: View {
    @Environment(AppStore.self) private var store

    @State private var siteTitle = ""
    @State private var acmeProvider = "dns_cf"
    @State private var acmeDefaultSni = ""
    @State private var acmeDefaultWildcard = false
    @State private var acmeCredInputs: [String: String] = [:]

    @State private var currentPassword = ""
    @State private var newPassword = ""
    @State private var showSignOutConfirm = false
    @State private var showRotateMcpConfirm = false

    var body: some View {
        @Bindable var bindableStore = store

        Form {
            Section("外观与安全") {
                Picker("主题模式", selection: $bindableStore.themeMode) {
                    ForEach(AppThemeMode.allCases) { mode in
                        Text(mode.label).tag(mode)
                    }
                }
                Toggle("回到前台时使用 \(BiometricAuth.biometryLabel()) 解锁", isOn: $bindableStore.biometricLockEnabled)
            }

            Section("多面板配置") {
                ForEach(store.profiles) { profile in
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            HStack(spacing: 6) {
                                StatusLED(tone: profile.id == store.activeProfileId ? .ok : .idle, size: 6)
                                Text(profile.name)
                                    .font(.system(size: 13.5, weight: .semibold))
                            }
                            Text(profile.baseURLString)
                                .font(.system(size: 11, design: .monospaced))
                                .foregroundStyle(RackColors.textMuted)
                        }
                        Spacer()
                        if profile.id != store.activeProfileId {
                            Button("切换") {
                                Task { await store.switchProfile(profile) }
                            }
                            .buttonStyle(.bordered)
                        }
                    }
                    .swipeActions {
                        Button("删除", role: .destructive) {
                            store.deleteProfile(profile)
                        }
                    }
                }
                Button("退出当前会话并添加新面板") {
                    showSignOutConfirm = true
                }
                .foregroundStyle(RackColors.accentText)
            }

            Section("站点品牌") {
                TextField("控制台标题", text: $siteTitle)
                Button("保存站点标题") {
                    Task { await saveSiteSettings() }
                }
            }

            Section("ACME DNS 凭据") {
                Picker("默认 DNS 托管商", selection: $acmeProvider) {
                    ForEach(AcmeProvidersCatalog.all) { meta in
                        Text(meta.label).tag(meta.id)
                    }
                }
                TextField("默认 SNI 域名", text: $acmeDefaultSni).asciiInputModifiers()
                Toggle("默认签发泛域名", isOn: $acmeDefaultWildcard)

                let meta = AcmeProvidersCatalog.meta(for: acmeProvider)
                ForEach(meta.fields) { field in
                    if field.secret {
                        SecureField(field.label, text: Binding(
                            get: { acmeCredInputs[field.key] ?? "" },
                            set: { acmeCredInputs[field.key] = $0 }
                        ))
                        .asciiInputModifiers()
                    } else {
                        TextField(field.label, text: Binding(
                            get: { acmeCredInputs[field.key] ?? "" },
                            set: { acmeCredInputs[field.key] = $0 }
                        ))
                        .asciiInputModifiers()
                    }
                }
                Button("保存 ACME 配置") {
                    Task { await saveAcmeSettings() }
                }
            }

            Section("MCP Server") {
                if let mcp = store.mcpSettings {
                    Toggle("启用 MCP 端点", isOn: Binding(
                        get: { mcp.enabled },
                        set: { newVal in Task { await updateMcp(enabled: newVal, readOnly: mcp.readOnly) } }
                    ))
                    Toggle("只读锁定", isOn: Binding(
                        get: { mcp.readOnly },
                        set: { newVal in Task { await updateMcp(enabled: mcp.enabled, readOnly: newVal) } }
                    ))
                    LabeledContent("端点", value: mcp.endpointPath)
                    Button("复制 MCP Bearer Token") {
                        PlatformClipboard.copy(mcp.apiToken)
                        store.notify("已复制 MCP Token")
                    }
                    Button("轮换 MCP Token", role: .destructive) {
                        showRotateMcpConfirm = true
                    }
                } else {
                    Text("点击加载 MCP 配置…").foregroundStyle(RackColors.textMuted)
                }
            }

            Section("修改管理员密码") {
                SecureField("当前密码", text: $currentPassword)
                SecureField("新密码", text: $newPassword)
                Button("更新密码") {
                    Task { await changePassword() }
                }
                .disabled(currentPassword.isEmpty || newPassword.count < 6)
            }

            Section {
                Button("退出登录", role: .destructive) {
                    showSignOutConfirm = true
                }
            }
        }
        .navigationTitle("设置")
        .inlineNavTitle()
        .task {
            siteTitle = store.siteSettings.siteTitle
            await store.fetchAcmeSettings()
            if let acme = store.acmeSettings {
                acmeProvider = acme.provider
                acmeDefaultSni = acme.defaultSni
                acmeDefaultWildcard = acme.defaultWildcard
            }
            await store.fetchMcpSettings()
        }
        .confirmationDialog("确认退出当前登录会话？", isPresented: $showSignOutConfirm, titleVisibility: .visible) {
            Button("退出登录", role: .destructive) { store.signOut() }
            Button("取消", role: .cancel) {}
        }
        .confirmationDialog("轮换 MCP Token 后现有 Agent 客户端需更新 Token", isPresented: $showRotateMcpConfirm, titleVisibility: .visible) {
            Button("确认轮换", role: .destructive) {
                Task { await rotateMcpToken() }
            }
            Button("取消", role: .cancel) {}
        }
    }

    private func saveSiteSettings() async {
        guard let client = store.apiClient else { return }
        do {
            let payload = SiteSettingsView(siteTitle: siteTitle.trimmingCharacters(in: .whitespaces), logoDataUrl: store.siteSettings.logoDataUrl)
            store.siteSettings = try await client.updateSiteSettings(payload)
            store.notify("站点标题已更新")
        } catch {
            store.handleError(error)
        }
    }

    private func saveAcmeSettings() async {
        guard let client = store.apiClient else { return }
        let nonEmptyCreds = acmeCredInputs.filter { !$0.value.trimmingCharacters(in: .whitespaces).isEmpty }
        let req = UpdateAcmeSettingsRequest(
            provider: acmeProvider,
            defaultSni: acmeDefaultSni.trimmingCharacters(in: .whitespaces),
            defaultWildcard: acmeDefaultWildcard,
            credentials: nonEmptyCreds.isEmpty ? nil : nonEmptyCreds
        )
        do {
            store.acmeSettings = try await client.updateAcmeSettings(req)
            acmeCredInputs = [:]
            store.notify("ACME 设置已保存")
        } catch {
            store.handleError(error)
        }
    }

    private func updateMcp(enabled: Bool, readOnly: Bool) async {
        guard let client = store.apiClient else { return }
        do {
            store.mcpSettings = try await client.updateMcpSettings(UpdateMcpSettingsRequest(enabled: enabled, readOnly: readOnly))
            store.notify("MCP 配置已更新")
        } catch {
            store.handleError(error)
        }
    }

    private func rotateMcpToken() async {
        guard let client = store.apiClient else { return }
        do {
            store.mcpSettings = try await client.rotateMcpToken()
            store.notify("MCP Token 已轮换")
        } catch {
            store.handleError(error)
        }
    }

    private func changePassword() async {
        guard let client = store.apiClient else { return }
        do {
            _ = try await client.changePassword(currentPassword: currentPassword, newPassword: newPassword)
            currentPassword = ""
            newPassword = ""
            store.notify("管理员密码已修改")
        } catch {
            store.handleError(error)
        }
    }
}
