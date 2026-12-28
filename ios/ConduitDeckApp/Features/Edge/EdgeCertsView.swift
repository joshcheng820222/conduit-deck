import SwiftUI
import ConduitDeckKit

struct EdgeCertsView: View {
    @Environment(AppStore.self) private var store

    @State private var showIssueSheet = false
    @State private var showUploadSheet = false

    var body: some View {
        ScrollView {
            VStack(spacing: 12) {
                HStack(spacing: 10) {
                    Button { showIssueSheet = true } label: {
                        Label("ACME 签发", systemImage: "checkmark.seal")
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(RackColors.accent)

                    Button { showUploadSheet = true } label: {
                        Label("上传 PEM", systemImage: "square.and.arrow.up")
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.bordered)
                }

                let certs = store.edgeOverview?.certs ?? []
                if certs.isEmpty {
                    EmptyStateCard(
                        systemImage: "lock.shield",
                        title: "暂无 TLS 证书",
                        message: "通过 ACME DNS-01 一键签发泛域名或单域名证书，或手动上传 PEM。"
                    )
                } else {
                    ForEach(certs) { cert in
                        certCard(cert)
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.bottom, 16)
        }
        .refreshable { await store.fetchEdgeOverview() }
        .sheet(isPresented: $showIssueSheet) { IssueCertSheet() }
        .sheet(isPresented: $showUploadSheet) { UploadCertSheet() }
    }

    private func certCard(_ cert: EdgeTlsCertView) -> some View {
        let tone: RackTone = switch cert.status {
        case "active": .ok
        case "expiring": .warn
        case "expired", "error": .err
        default: .idle
        }
        return RackCard(padding: 13) {
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    StatusLED(tone: tone, size: 7)
                    Text(cert.domain)
                        .font(.system(size: 13.5, weight: .semibold, design: .monospaced))
                        .foregroundStyle(RackColors.textPrimary)
                    Spacer()
                    if let days = cert.daysRemaining {
                        StatusPill("\(days) 天", tone: tone)
                    }
                }
                Text("签发方式：\(cert.dnsProvider.isEmpty ? "manual" : cert.dnsProvider) · 状态：\(cert.status)")
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(RackColors.textMuted)
                if !cert.lastError.isEmpty {
                    Text(cert.lastError)
                        .font(.system(size: 11.5))
                        .foregroundStyle(RackColors.errText)
                }
                HStack(spacing: 10) {
                    if cert.dnsProvider != "manual" {
                        Button("续期") {
                            Task { await store.renewEdgeCert(id: cert.id) }
                        }
                        .buttonStyle(.bordered)
                    }
                    Spacer()
                    Button("删除", role: .destructive) {
                        Task { await store.deleteEdgeCert(id: cert.id) }
                    }
                    .buttonStyle(.bordered)
                }
                .font(.system(size: 12))
            }
        }
    }
}

private struct IssueCertSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss

    @State private var domain = ""
    @State private var provider = "dns_cf"
    @State private var includeApex = true
    @State private var issuing = false

    var body: some View {
        NavigationStack {
            Form {
                Section("ACME DNS-01 签发") {
                    TextField("域名（如 *.example.com）", text: $domain).asciiInputModifiers()
                    Picker("DNS 托管商", selection: $provider) {
                        ForEach(AcmeProvidersCatalog.all) { meta in
                            Text(meta.label).tag(meta.id)
                        }
                    }
                    Toggle("同时包含根域名 (Apex)", isOn: $includeApex)
                }
            }
            .navigationTitle("签发 TLS 证书")
            .inlineNavTitle()
            .toolbar {
                ToolbarItem(placement: .cancelPlatform) { Button("取消") { dismiss() } }
                ToolbarItem(placement: .confirmPlatform) {
                    Button(issuing ? "签发中…" : "签发") {
                        Task {
                            issuing = true
                            defer { issuing = false }
                            let req = IssueEdgeCertRequest(domain: domain.trimmingCharacters(in: .whitespaces), dnsProvider: provider, includeApex: includeApex)
                            if await store.issueEdgeCert(req) { dismiss() }
                        }
                    }
                    .disabled(issuing || domain.trimmingCharacters(in: .whitespaces).isEmpty)
                }
            }
        }
    }
}

private struct UploadCertSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss

    @State private var domain = ""
    @State private var certPem = ""
    @State private var keyPem = ""
    @State private var uploading = false

    var body: some View {
        NavigationStack {
            Form {
                Section("证书信息") {
                    TextField("域名", text: $domain).asciiInputModifiers()
                }
                Section("Fullchain Certificate PEM") {
                    TextEditor(text: $certPem)
                        .font(.system(size: 11, design: .monospaced))
                        .frame(minHeight: 110)
                }
                Section("Private Key PEM") {
                    TextEditor(text: $keyPem)
                        .font(.system(size: 11, design: .monospaced))
                        .frame(minHeight: 110)
                }
            }
            .navigationTitle("上传 PEM 证书")
            .inlineNavTitle()
            .toolbar {
                ToolbarItem(placement: .cancelPlatform) { Button("取消") { dismiss() } }
                ToolbarItem(placement: .confirmPlatform) {
                    Button(uploading ? "上传中…" : "上传") {
                        Task {
                            uploading = true
                            defer { uploading = false }
                            let req = UploadEdgeCertRequest(domain: domain.trimmingCharacters(in: .whitespaces), certPem: certPem, keyPem: keyPem)
                            if await store.uploadEdgeCert(req) { dismiss() }
                        }
                    }
                    .disabled(uploading || domain.isEmpty || certPem.isEmpty || keyPem.isEmpty)
                }
            }
        }
    }
}
