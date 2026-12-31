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

    var body: some View {
        PersonalForm(action: action, load: load) {
            Section("这台 Mac") {
                if let authorization {
                    Toggle("接收此服务器的通知", isOn: Binding(get: { enabled }, set: { next in
                        action.run {
                            if next { try await requestAuthorization() }
                            UserDefaults.standard.set(next, forKey: "notifications.enabled.\(context.server)")
                            enabled = next
                        }
                    })).toggleStyle(.switch)
                    HStack {
                        switch authorization {
                        case .notDetermined:
                            Button("允许系统通知") { action.run(requestAuthorization) }
                        case .denied:
                            Text("系统已阻止通知，请在 macOS 的「系统设置 → 通知」中允许 Agent Loft。")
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
                    }.disabled(subscriptions?.isEmpty == true)
                    Spacer()
                    Button("刷新设备") { action.run(loadSubscriptions) }
                }
            }
            if bots != .null {
                PersonalDelivery(context: context, action: action, isBot: true,
                                 items: bots["bots"].array.filter { $0["defaultConvKey"].string != nil },
                                 options: bots["pushOptions"], reload: loadBots)
            }
            if tasks != .null {
                PersonalDelivery(context: context, action: action, isBot: false,
                                 items: tasks["tasks"].array, options: tasks["channels"], reload: loadTasks)
            }
            HStack {
                Button("微信连接") { openPage("weixin") }
                Button("飞书绑定") { openPage("bindings") }
            }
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
                    try await loadSubscriptions()
                }
            }
        }
    }

    private func load() async throws {
        enabled = PersonalSettings.notificationsEnabled(context.server)
        await refreshAuthorization()
        try await loadBots()
        try await loadTasks()
        try await loadSubscriptions()
    }

    private func loadSubscriptions() async throws {
        do { subscriptions = try await context.api.settings(["push"])["subscriptions"].array }
        catch LoftAPIError.unauthorized { subscriptions = nil } // Older servers require a browser cookie.
    }
    private func loadBots() async throws { bots = try await context.api.settings(["bots"]) }
    private func loadTasks() async throws { tasks = try await context.api.settings(["tasks"]) }

    private func refreshAuthorization() async {
        guard Bundle.main.bundleIdentifier != nil else { return }
        authorization = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
    }

    private func requestAuthorization() async throws {
        _ = try await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge])
        await refreshAuthorization()
    }

    private func sendLocalTest() async throws {
        let content = UNMutableNotificationContent()
        content.title = context.profile?.name ?? "Agent Loft"
        content.body = "这是一条本机测试通知。"
        content.sound = .default
        let request = UNNotificationRequest(identifier: "loft.test.\(context.server)", content: content,
                                            trigger: UNTimeIntervalNotificationTrigger(timeInterval: 5, repeats: false))
        try await UNUserNotificationCenter.current().add(request)
        action.notice = "已安排 5 秒后测试，请切换到其他应用以查看通知。"
    }
}

struct PersonalDeliveryDraft {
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

    var body: some View {
        Section(isBot ? "Bot 通知与安静时段" : "定时任务投递") {
            if items.isEmpty {
                Text(isBot ? "没有可配置的 Bot" : "暂无定时任务").foregroundStyle(.secondary)
            } else {
                Picker(isBot ? "Bot" : "任务", selection: Binding(get: { selected }, set: { select($0) })) {
                    if selected.isEmpty { Text("请选择").tag("") }
                    ForEach(items, id: \.personalID) { item in
                        Text(item[isBot ? "name" : "title"].string ?? item.personalID).tag(item.personalID)
                    }
                }
                if let value = Binding($draft) { editor(value) }
            }
        }
        .onChange(of: items, initial: true) { _, list in
            select(list.contains { $0.personalID == selected } ? selected : list.first?.personalID ?? "")
        }
    }

    private func select(_ id: String) {
        selected = id
        draft = items.first { $0.personalID == id }.map { PersonalDeliveryDraft($0, isBot: isBot, options: options) }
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
        if value.wrappedValue.channels.contains(.string("feishu")) {
            Picker("飞书机器人", selection: value.feishuBot) {
                Text("自动（第一个在线）").tag("")
                ForEach(feishu, id: \.personalID) { bot in Text(bot["name"].string ?? bot.personalID).tag(bot.personalID) }
            }
        }
        if isBot {
            Toggle("安静时段（仅紧急事件提醒）", isOn: value.quiet)
            if value.wrappedValue.quiet {
                HStack {
                    TextField("开始", text: value.start).frame(maxWidth: 130)
                    TextField("结束", text: value.end).frame(maxWidth: 130)
                    Text("24 小时制，HH:mm").font(.caption).foregroundStyle(.secondary)
                }
            }
            Toggle("投递失败时自动改用其他渠道", isOn: value.fallback)
        }
        Button(isBot ? "保存通知设置" : "保存任务投递") {
            let patch = value.wrappedValue.patch(isBot: isBot)
            let id = selected
            action.run {
                _ = try await context.api.settings([isBot ? "bots" : "tasks", id], method: "PATCH", body: patch)
                action.notice = "通知偏好已保存"
                try await reload()
            }
        }.disabled(isBot && value.wrappedValue.quiet && ![value.wrappedValue.start, value.wrappedValue.end].allSatisfy {
            $0.range(of: #"^(?:[01][0-9]|2[0-3]):[0-5][0-9]$"#, options: .regularExpression) != nil
        })
    }

    private func channel(_ name: String, _ id: String, _ draft: Binding<PersonalDeliveryDraft>) -> some View {
        Toggle(name, isOn: Binding(get: { draft.wrappedValue.channels.contains(.string(id)) }, set: { enabled in
            if enabled { draft.wrappedValue.channels.append(.string(id)) }
            else { draft.wrappedValue.channels.removeAll { $0 == .string(id) } }
        }))
    }
}
