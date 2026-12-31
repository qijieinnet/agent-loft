import LoftKit
import SwiftUI
@preconcurrency import UserNotifications

extension PersonalSettings {
    static func notificationsEnabled(_ server: String) -> Bool {
        UserDefaults.standard.object(forKey: "notifications.enabled.\(server)") as? Bool ?? true
    }
}

struct PersonalNotifications: View {
    let context: PersonalContext
    @Environment(\.openSettingsPage) private var openPage
    @ViewState private var action = PersonalAction()
    @ViewState private var enabled = false
    @ViewState private var authorization: UNAuthorizationStatus? = nil
    @ViewState private var subscriptions: [SettingValue]? = nil
    @ViewState private var bots: SettingValue = .null
    @ViewState private var tasks: SettingValue = .null
    @ViewState private var managingTasks = false
    @Environment(\.controlActiveState) private var activeState
    private var allowed: Bool { authorization == .authorized || authorization == .provisional }
    private var testID: String { "loft.test.\(context.server)" }

    var body: some View {
        PersonalForm(action: action, load: load) {
            Section("这台 Mac") {
                if let authorization {
                    Toggle("接收此服务器的通知", isOn: Binding(get: { enabled && allowed }, set: { next in
                        action.save {
                            if next && !allowed { try await requestAuthorization() }
                            guard !next || allowed else { return }
                            if !next { UNUserNotificationCenter.current().removePendingNotificationRequests(withIdentifiers: [testID]) }
                            UserDefaults.standard.set(next, forKey: "notifications.enabled.\(context.server)")
                            enabled = next
                        }
                    })).toggleStyle(.switch).disabled(authorization == .denied)
                    Text("本机通过应用连接接收提醒，应用在前台时不弹出。网页设备的推送需在对应浏览器开启。")
                        .font(.caption).foregroundStyle(.secondary)
                    HStack {
                        switch authorization {
                        case .notDetermined:
                            Button("允许系统通知") { action.run(requestAuthorization) }
                        case .denied:
                            Text("系统已阻止通知，请在 macOS 的「系统设置 → 通知」中允许 Agent Loft。")
                            Button("打开系统设置") {
                                if let url = URL(string: "x-apple.systempreferences:com.apple.Notifications-Settings.extension") {
                                    NSWorkspace.shared.open(url)
                                }
                            }
                        default:
                            Button("测试本机通知") { action.run(sendLocalTest) }.disabled(!enabled)
                        }
                        Spacer()
                        Button("刷新权限") { action.run(refreshAuthorization) }
                    }
                } else if Bundle.main.bundleIdentifier == nil {
                    Text("请从应用程序包启动以使用 macOS 系统通知。").foregroundStyle(.secondary)
                }
            }
            Section("已订阅的网页设备") {
                if let subscriptions {
                    if subscriptions.isEmpty { Text("还没有已订阅的设备").foregroundStyle(.secondary) }
                    ForEach(subscriptions.indices, id: \.self) { index in subscriptionRow(subscriptions[index]) }
                } else if !action.busy {
                    Text("当前服务器未提供订阅列表。").foregroundStyle(.secondary)
                }
                HStack {
                    Button("向已订阅设备发送测试") {
                        action.run {
                            let result = try await context.api.settings(["push", "test"], method: "POST")
                            action.notice = "已发送到 \(result["sent"].int ?? 0) 台设备"
                            try await loadSubscriptions()
                        }
                    }.disabled(subscriptions?.isEmpty != false)
                    Spacer()
                    Button("刷新设备") { action.run(loadSubscriptions) }
                }
            }
            if bots != .null {
                PersonalDelivery(context: context, action: action, isBot: true,
                                 items: bots["bots"].array.filter { $0["defaultConvKey"].string?.isEmpty == false },
                                 options: bots["pushOptions"], reload: loadBots)
                    .settingsSection("bots")
            }
            if tasks != .null {
                PersonalDelivery(context: context, action: action, isBot: false,
                                 items: tasks["tasks"].array, options: tasks["channels"], reload: loadTasks)
                    .settingsSection("tasks")
            }
            Button("管理定时任务") { managingTasks = true }
            HStack {
                Button("微信连接") { openPage("weixin") }
                Button("飞书绑定") { openPage("bindings") }
            }
        }
        .loftWindow("定时任务 · \(context.profile?.name ?? context.server)", isPresented: $managingTasks,
                    onDismiss: { action.run(loadTasks) }) {
            TasksMemorySheet(fleet: context.fleet, serverProfileId: context.server)
        }
        .onChange(of: activeState) { _, state in
            if state == .key { Task { await refreshAuthorization() } }
        }
    }

    private func subscriptionRow(_ item: SettingValue) -> some View {
        let name = item["label"].string ?? "网页设备"
        return HStack {
            VStack(alignment: .leading, spacing: 3) {
                Text(name)
                Text("开启于 \(item["createdAt"].personalDate)" + (item["lastOkAt"].double == nil ? "" : " · 上次送达 \(item["lastOkAt"].personalDate)"))
                    .font(.caption).foregroundStyle(.secondary)
            }
            Spacer()
            Button("移除", role: .destructive) {
                action.confirm("移除通知订阅？", "「\(name)」将不再收到此服务器的工作台推送。", "移除") {
                    _ = try await context.api.settings(["push", "unsubscribe"], method: "POST", body: [
                        "endpoint": item["endpoint"], "purpose": .string("workbench")
                    ])
                    action.notice = "已移除「\(name)」的通知订阅"
                    try await loadSubscriptions()
                }
            }
        }
    }

    private func load() async throws {
        enabled = PersonalSettings.notificationsEnabled(context.server)
        await refreshAuthorization()
        try await action.loadSections([loadSubscriptions, loadBots, loadTasks])
    }

    private func loadSubscriptions() async throws {
        subscriptions = try await context.api.settings(["push"])["subscriptions"].array
    }
    private func loadBots() async throws { bots = try await context.api.settings(["bots"]) }
    private func loadTasks() async throws { tasks = try await context.api.settings(["tasks"]) }

    private func refreshAuthorization() async {
        guard Bundle.main.bundleIdentifier != nil else { return }
        authorization = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
    }

    private func requestAuthorization() async throws {
        let granted = try await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge])
        await refreshAuthorization()
        if !granted { action.error = "未获系统通知权限，请在系统设置中允许通知。" }
    }

    private func sendLocalTest() async throws {
        let content = UNMutableNotificationContent()
        content.title = context.profile?.name ?? "Agent Loft"
        content.body = "这是一条本机测试通知。"
        content.sound = .default
        let request = UNNotificationRequest(identifier: testID, content: content,
                                            trigger: UNTimeIntervalNotificationTrigger(timeInterval: 5, repeats: false))
        try await UNUserNotificationCenter.current().add(request)
        action.notice = "已安排 5 秒后测试，请切换到其他应用以查看通知。"
    }
}

struct PersonalDeliveryDraft: Equatable {
    var channels: [SettingValue]
    var feishuBot: String
    var quiet: Bool
    var start: String
    var end: String
    var fallback: Bool
    var notify: String

    init(_ item: SettingValue, isBot: Bool, options: SettingValue) {
        let policy = isBot ? item["notifyPolicy"] : item
        let list = policy[isBot ? "channels" : "push"]
        channels = list == .null ? [.string("web")] : list.array
        let feishu = options["feishu"].array
        if feishu.isEmpty { channels.removeAll { $0 == .string("feishu") } }
        if options["weixin"].bool != true { channels.removeAll { $0 == .string("weixin") } }
        let bot = policy["feishuBot"].string ?? ""
        feishuBot = feishu.contains { $0.personalID == bot } ? bot : ""
        quiet = policy["quietHours"]["enabled"].bool == true
        start = policy["quietHours"]["start"].string ?? "23:00"
        end = policy["quietHours"]["end"].string ?? "08:00"
        fallback = policy["fallback"].bool != false
        notify = policy["notify"].string ?? "smart"
    }

    func patch(isBot: Bool) -> [String: SettingValue] {
        let bot: SettingValue = .string(channels.contains(.string("feishu")) ? feishuBot : "")
        if !isBot { return ["push": .array(channels), "notify": .string(notify), "feishuBot": bot] }
        return ["notifyPolicy": .object([
            "channels": .array(channels), "fallback": .bool(fallback), "feishuBot": bot,
            "quietHours": .object(["enabled": .bool(quiet), "start": .string(start), "end": .string(end)])
        ])]
    }
}

private struct PersonalDelivery: View {
    let context: PersonalContext
    let action: PersonalAction
    let isBot: Bool
    let items: [SettingValue]
    let options: SettingValue
    let reload: PersonalAction.Operation
    @ViewState private var selected = ""
    @ViewState private var draft: PersonalDeliveryDraft? = nil
    @ViewState private var saved: PersonalDeliveryDraft? = nil
    @Environment(\.openSettingsPage) private var openPage
    private var dirty: Bool { draft != saved }

    var body: some View {
        Section(isBot ? "Bot 通知与安静时段" : "定时任务投递") {
            if items.isEmpty {
                Text(isBot ? "没有可配置的 Bot" : "暂无定时任务").foregroundStyle(.secondary)
            } else {
                Picker(isBot ? "Bot" : "任务", selection: Binding(get: { selected }, set: { next in
                    guard next != selected else { return }
                    if dirty {
                        action.confirm("有修改还没保存", "切换后将丢弃当前通知设置的修改。", "不保存") { select(next) }
                    } else { select(next) }
                })) {
                    if selected.isEmpty { Text("请选择").tag("") }
                    ForEach(items, id: \.personalID) { item in
                        Text(item[isBot ? "name" : "title"].string ?? item.personalID).tag(item.personalID)
                    }
                }
                if isBot && !selected.isEmpty {
                    Button("打开 Bot 通知与记忆") { openPage("bots/\(selected)/memory") }
                    Text("通知偏好只对自己生效，不影响其他成员。 ").font(.caption).foregroundStyle(.secondary)
                }
                if let value = Binding($draft) { editor(value) }
            }
        }
        .preference(key: SettingsDirty.self, value: dirty)
        .onChange(of: items, initial: true) { _, list in
            if !list.contains(where: { $0.personalID == selected }) { select(list.first?.personalID ?? "") }
            else if !dirty { select(selected) }
        }
        .onChange(of: options) { _, next in
            let edited = dirty ? draft : nil
            select(selected)
            if let edited {
                let patch = isBot ? edited.botRecordPatch : edited.patch(isBot: false)
                draft = isBot ? .botRecord(.object(patch), options: next) : PersonalDeliveryDraft(.object(patch), isBot: false, options: next)
            }
        }
    }

    private func select(_ id: String) {
        selected = id
        draft = items.first { $0.personalID == id }.map {
            isBot ? .botRecord($0, options: options) : PersonalDeliveryDraft($0, isBot: false, options: options)
        }
        saved = draft
    }

    @ViewBuilder private func editor(_ value: Binding<PersonalDeliveryDraft>) -> some View {
        if !isBot {
            Picker("提醒方式", selection: value.notify) {
                Text("有需要才提醒").tag("smart")
                Text("每次都提醒").tag("always")
            }
        }
        let feishu = options["feishu"].array
        HStack {
            channel("Web / 桌面", "web", value)
            channel("飞书", "feishu", value).disabled(feishu.isEmpty)
            channel("微信", "weixin", value).disabled(options["weixin"].bool != true)
        }.toggleStyle(.checkbox)
        Text("都不选时不推送。飞书、微信需先在设置中绑定。 ").font(.caption).foregroundStyle(.secondary)
        let selectedBot = value.wrappedValue.feishuBot
        if (isBot && (feishu.count > 1 || !selectedBot.isEmpty)) || value.wrappedValue.channels.contains(.string("feishu")) {
            Picker("飞书机器人", selection: value.feishuBot) {
                Text("自动（第一个在线）").tag("")
                if !selectedBot.isEmpty && !feishu.contains(where: { $0.personalID == selectedBot }) {
                    Text(selectedBot + "（暂不可用）").tag(selectedBot)
                }
                ForEach(feishu, id: \.personalID) { bot in Text(bot["name"].string ?? bot.personalID).tag(bot.personalID) }
            }
        }
        if isBot {
            Toggle("安静时段（仅紧急事件提醒）", isOn: value.quiet)
            if value.wrappedValue.quiet {
                HStack(spacing: 16) {
                    WorkspaceClock(label: "开始", value: value.start)
                    WorkspaceClock(label: "结束", value: value.end)
                }
            }
            Toggle("投递失败时自动改用其他渠道", isOn: value.fallback)
        }
        if dirty { Button("放弃修改") { select(selected) } }
        Button(isBot ? "保存通知设置" : "保存任务投递") {
            let current = value.wrappedValue
            let patch = isBot ? current.botRecordPatch : current.patch(isBot: false)
            let id = selected
            action.save {
                _ = try await context.api.settings([isBot ? "bots" : "tasks", id], method: "PATCH", body: patch)
                saved = current
                action.notice = "通知偏好已保存"
                try await reload()
            }
        }.disabled(!dirty || isBot && value.wrappedValue.quiet && ![value.wrappedValue.start, value.wrappedValue.end].allSatisfy {
            $0.range(of: #"^(?:[01][0-9]|2[0-3]):[0-5][0-9]$"#, options: .regularExpression) != nil
        })
    }

    private func channel(_ name: String, _ id: String, _ draft: Binding<PersonalDeliveryDraft>) -> some View {
        Toggle(name, isOn: Binding(get: { draft.wrappedValue.channels.contains(.string(id)) }, set: { enabled in
            let selected = draft.wrappedValue.channels
            draft.wrappedValue.channels = ["web", "feishu", "weixin"].compactMap { channel in
                let on = channel == id ? enabled : selected.contains(.string(channel))
                return on ? .string(channel) : nil
            }
        }))
    }
}
