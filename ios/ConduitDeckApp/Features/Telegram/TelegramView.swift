import SwiftUI
import ConduitDeckKit

struct TelegramView: View {
    @Environment(AppStore.self) private var store

    @State private var enabled = false
    @State private var botTokenInput = ""
    @State private var clearBotToken = false
    @State private var chatId = ""
    @State private var timezoneOffset = 8
    @State private var scheduleEnabled = false
    @State private var activeStartHour = 8
    @State private var activeEndHour = 23
    @State private var notifyOffline = true
    @State private var notifyRecovery = true
    @State private var offlineThresholdSecs = "60"
    @State private var alertCooldownMins = "15"
    @State private var notifyListenerError = true
    @State private var notifyDailyReport = false
    @State private var reportFrequency: TelegramReportFrequency = .daily
    @State private var reportTimesText = "09:00, 21:00"
    @State private var reportIntervalHours = 12
    @State private var notifyTrafficSpike = false
    @State private var trafficSpikeGb = "50"

    @State private var saving = false
    @State private var testing = false

    var body: some View {
        Form {
            Section("基础连接") {
                Toggle("启用 Telegram 通知", isOn: $enabled)
                if let masked = store.telegramSettings?.botTokenMasked, !masked.isEmpty {
                    LabeledContent("当前 Bot Token", value: masked)
                }
                SecureField("更新 Bot Token（留空保持不变）", text: $botTokenInput)
                    .asciiInputModifiers()
                Toggle("清除已保存 Token", isOn: $clearBotToken)
                TextField("Chat ID", text: $chatId)
                    .decimalOrIPInputModifiers()
                Stepper("时区：UTC\(timezoneOffset >= 0 ? "+" : "")\(timezoneOffset)", value: $timezoneOffset, in: -12...14)
            }

            Section("告警事件") {
                Toggle("节点离线告警", isOn: $notifyOffline)
                Toggle("节点恢复告警", isOn: $notifyRecovery)
                Toggle("监听端口异常告警", isOn: $notifyListenerError)
                LabeledContent("离线判定阈值 (秒)") {
                    TextField("60", text: $offlineThresholdSecs).numberInputModifiers().multilineTextAlignment(.trailing).frame(width: 72)
                }
                LabeledContent("告警冷却时间 (分钟)") {
                    TextField("15", text: $alertCooldownMins).numberInputModifiers().multilineTextAlignment(.trailing).frame(width: 72)
                }
                Toggle("仅在活跃时段发送告警", isOn: $scheduleEnabled)
                if scheduleEnabled {
                    Stepper("开始时间：\(activeStartHour):00", value: $activeStartHour, in: 0...23)
                    Stepper("结束时间：\(activeEndHour):00", value: $activeEndHour, in: 0...23)
                }
            }

            Section("流量日报与尖峰") {
                Toggle("启用定时流量汇总", isOn: $notifyDailyReport)
                if notifyDailyReport {
                    Picker("推送频率", selection: $reportFrequency) {
                        Text("每日").tag(TelegramReportFrequency.daily)
                        Text("每周").tag(TelegramReportFrequency.weekly)
                        Text("按小时间隔").tag(TelegramReportFrequency.intervalHours)
                    }
                    if reportFrequency == .intervalHours {
                        Stepper("每 \(reportIntervalHours) 小时推送", value: $reportIntervalHours, in: 1...24)
                    } else {
                        TextField("推送时刻（如 09:00, 21:00）", text: $reportTimesText)
                            .asciiInputModifiers()
                    }
                }
                Toggle("启用日流量突发告警", isOn: $notifyTrafficSpike)
                if notifyTrafficSpike {
                    LabeledContent("阈值 (GB)") {
                        TextField("50", text: $trafficSpikeGb).numberInputModifiers().multilineTextAlignment(.trailing).frame(width: 72)
                    }
                }
            }

            Section("操作") {
                Button {
                    Task { await save() }
                } label: {
                    HStack { Spacer(); Text(saving ? "保存中…" : "保存配置").fontWeight(.semibold); Spacer() }
                }
                .disabled(saving)

                Button {
                    Task { await sendTest() }
                } label: {
                    Label(testing ? "发送中…" : "发送测试消息", systemImage: "paperplane")
                }
                .disabled(testing)

                Button {
                    Task { await sendReportNow() }
                } label: {
                    Label("立即发送流量汇总", systemImage: "chart.bar.doc.horizontal")
                }
                .disabled(testing)
            }

            if let logs = store.telegramSettings?.logs, !logs.isEmpty {
                Section("最近发送记录") {
                    ForEach(logs.prefix(20)) { entry in
                        VStack(alignment: .leading, spacing: 3) {
                            HStack {
                                StatusPill(entry.status.uppercased(), tone: entry.status == "ok" ? .ok : .err)
                                Text(entry.eventType)
                                    .font(.system(size: 11.5, weight: .semibold, design: .monospaced))
                                Spacer()
                            }
                            Text(entry.summary)
                                .font(.system(size: 12))
                                .foregroundStyle(RackColors.textSecondary)
                            if !entry.error.isEmpty {
                                Text(entry.error)
                                    .font(.system(size: 11))
                                    .foregroundStyle(RackColors.errText)
                            }
                        }
                        .padding(.vertical, 2)
                    }
                }
            }
        }
        .navigationTitle("Telegram 通知")
        .inlineNavTitle()
        .task {
            await store.fetchTelegramSettings()
            populate()
        }
    }

    private func populate() {
        guard let s = store.telegramSettings else { return }
        enabled = s.enabled
        chatId = s.chatId
        timezoneOffset = s.timezoneOffsetHours
        scheduleEnabled = s.scheduleEnabled
        activeStartHour = s.activeStartHour
        activeEndHour = s.activeEndHour
        notifyOffline = s.notifyOffline
        notifyRecovery = s.notifyRecovery
        offlineThresholdSecs = String(s.offlineThresholdSecs)
        alertCooldownMins = String(s.alertCooldownMins)
        notifyListenerError = s.notifyListenerError
        notifyDailyReport = s.notifyDailyReport
        reportFrequency = s.reportFrequency
        reportIntervalHours = s.reportIntervalHours
        reportTimesText = s.reportTimes.isEmpty ? String(format: "%02d:00", s.reportHour) : s.reportTimes.joined(separator: ", ")
        notifyTrafficSpike = s.notifyTrafficSpike
        trafficSpikeGb = String(s.trafficSpikeGb)
    }

    private func save() async {
        guard let client = store.apiClient, var view = store.telegramSettings else { return }
        saving = true
        defer { saving = false }
        view.enabled = enabled
        view.chatId = chatId.trimmingCharacters(in: .whitespaces)
        view.timezoneOffsetHours = timezoneOffset
        view.scheduleEnabled = scheduleEnabled
        view.activeStartHour = activeStartHour
        view.activeEndHour = activeEndHour
        view.notifyOffline = notifyOffline
        view.notifyRecovery = notifyRecovery
        view.offlineThresholdSecs = Int(offlineThresholdSecs) ?? 60
        view.alertCooldownMins = Int(alertCooldownMins) ?? 15
        view.notifyListenerError = notifyListenerError
        view.notifyDailyReport = notifyDailyReport
        view.reportFrequency = reportFrequency
        view.reportIntervalHours = reportIntervalHours
        view.reportTimes = reportTimesText
            .components(separatedBy: CharacterSet(charactersIn: ", \n"))
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .filter { !$0.isEmpty }
        view.notifyTrafficSpike = notifyTrafficSpike
        view.trafficSpikeGb = Int(trafficSpikeGb) ?? 50

        let tokenUpdate = botTokenInput.trimmingCharacters(in: .whitespaces)
        let req = UpdateTelegramSettingsRequest(
            from: view,
            botToken: tokenUpdate.isEmpty ? nil : tokenUpdate,
            clearBotToken: clearBotToken
        )
        do {
            store.telegramSettings = try await client.updateTelegramSettings(req)
            botTokenInput = ""
            clearBotToken = false
            populate()
            store.notify("Telegram 配置已保存")
        } catch {
            store.handleError(error)
        }
    }

    private func sendTest() async {
        guard let client = store.apiClient else { return }
        testing = true
        defer { testing = false }
        do {
            let token = botTokenInput.trimmingCharacters(in: .whitespaces)
            store.telegramSettings = try await client.testTelegram(
                TestTelegramRequest(botToken: token.isEmpty ? nil : token, chatId: chatId.isEmpty ? nil : chatId)
            )
            store.notify("测试消息已发送")
        } catch {
            store.handleError(error)
        }
    }

    private func sendReportNow() async {
        guard let client = store.apiClient else { return }
        testing = true
        defer { testing = false }
        do {
            store.telegramSettings = try await client.sendTelegramReportNow()
            store.notify("流量汇总已发送")
        } catch {
            store.handleError(error)
        }
    }
}
