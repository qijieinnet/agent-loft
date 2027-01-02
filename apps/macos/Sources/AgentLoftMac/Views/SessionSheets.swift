import LoftKit
import SwiftUI

struct SessionPicker: View {
    @Environment(\.closeLoftWindow) private var dismiss
    let fleet: FleetStore
    let conv: ConversationSummary
    let panel: ConversationPanel
    @ViewState private var targets: [FeishuTargets.Bot] = []
    @ViewState private var threads: [BotThreadSummary] = []
    @ViewState private var cursor: ConversationCursor? = nil
    @ViewState private var busy = false
    @ViewState private var error: String? = nil
    @ViewState private var result: String? = nil
    private var server: String { conv.serverProfileId }
    private var history: [ConversationSummary] {
        fleet.conversations.filter {
            $0.serverProfileId == server && $0.channel == conv.channel && $0.channelId == conv.channelId &&
            fleet.sessionInfo[$0.id]?.hidden != true
        }.sorted { $0.updatedAt > $1.updatedAt }
    }

    var body: some View {
        SessionSheet(title: panel.rawValue, busy: busy, error: error) {
            if let result { Text(result) }
            else if panel == .feishu {
                if targets.isEmpty && !busy { Text("暂无可用的飞书聊天，请先在飞书里与机器人交谈。") }
                ForEach(targets) { bot in
                    Section(bot.name) {
                        ForEach(bot.chats, id: \.chatId) { chat in
                            Button {
                                perform { api in result = try await api.continueInFeishu(key: conv.key, bot: bot.id, chat: chat.chatId) }
                            } label: {
                                HStack {
                                    Text(chat.label)
                                    Spacer()
                                    if let key = chat.attached {
                                        Text(key == conv.key ? "已接入" : "将替换原会话").foregroundStyle(.secondary)
                                    }
                                }.contentShape(Rectangle())
                            }.buttonStyle(.plain)
                        }
                    }
                }
            } else if panel == .archive {
                if threads.isEmpty && !busy { Text("暂无已归档窗口") }
                ForEach(threads.reversed()) { item in
                    LabeledContent(item.title ?? item.key) {
                        Button("恢复") {
                            guard let id = conv.botId else { return }
                            perform { api in
                                let response = try await api.openThread(bot: id, restore: item.key)
                                dismiss()
                                await fleet.openThread(response, server: server)
                            }
                        }
                    }
                }
            } else {
                ForEach(history) { row in
                    Button {
                        dismiss()
                        Task { await fleet.openConversation(serverProfileId: server, convKey: row.key) }
                    } label: {
                        HStack {
                            if row.busy { ProgressView().controlSize(.small) }
                            Text(row.title).lineLimit(1)
                            Spacer()
                            Text(Date(timeIntervalSince1970: Double(row.updatedAt) / 1000), style: .relative)
                                .font(.caption).foregroundStyle(.secondary)
                            if row.id == conv.id { Image(systemName: "checkmark") }
                        }.contentShape(Rectangle())
                    }.buttonStyle(.plain)
                }
                if cursor != nil || error != nil { Button(error == nil ? "加载更多" : "重试") { load() } }
            }
        }.onAppear { load() }
    }

    private func load() {
        perform { api in
            if panel == .feishu {
                targets = try await api.feishuTargets().bots.filter { !$0.chats.isEmpty }
                if targets.count == 1, let bot = targets.first, bot.chats.count == 1, let chat = bot.chats.first {
                    result = try await api.continueInFeishu(key: conv.key, bot: bot.id, chat: chat.chatId)
                }
            } else if panel == .archive, let bot = conv.botId { threads = try await api.archivedThreads(bot: bot) }
            else if panel == .history, let id = conv.channelId {
                let feishu = conv.channel == "feishu"
                let page = try await api.fetchConversationsPage(scope: feishu ? "bot" : "weixin", bot: feishu ? id : nil,
                    user: feishu ? nil : id, cursor: cursor, limit: 20)
                cursor = page.next
                await fleet.importSessions(page.conversations, server: server)
            }
        }
    }

    private func perform(_ action: @escaping @MainActor (LoftAPIClient) async throws -> Void) {
        busy = true
        error = nil
        Task {
            defer { busy = false }
            do { try await action(fleet.sessionClient(server)) }
            catch { self.error = error.localizedDescription }
        }
    }
}

struct ScheduleSheet: View {
    @Environment(\.closeLoftWindow) private var dismiss
    let fleet: FleetStore
    let conv: ConversationSummary
    var edit: ScheduledMessageDTO? = nil
    @ViewState private var text = ""
    @ViewState private var when = Date()
    @ViewState private var busy = false
    @ViewState private var error: String? = nil

    private var windows: [QuotaWindowDTO] {
        let all = fleet.quotasByServer[conv.serverProfileId]?.first { $0.agent == conv.agent }?.windows ?? []
        return all.filter { ($0.short == "5h" || $0.short == "7d") && Double($0.resetsAt ?? 0) > Date().timeIntervalSince1970 * 1000 }
    }

    var body: some View {
        SessionSheet(title: "定时发送 · " + conv.title, busy: busy, error: error) {
            Section("消息内容") { TextEditor(text: $text).frame(minHeight: 116) }
            DatePicker("发送时间", selection: $when, displayedComponents: [.date, .hourAndMinute])
            if !windows.isEmpty {
                Section("额度重置后 5 分钟") {
                    ForEach(windows) { window in
                        let date = Date(timeIntervalSince1970: Double(window.resetsAt ?? 0) / 1000 + 300)
                        Button { when = date } label: {
                            LabeledContent(window.short ?? "", value: date.formatted(date: .abbreviated, time: .shortened))
                        }
                    }
                }
            }
            Button(edit == nil ? "定时发送" : "保存更改") { submit() }
                .buttonStyle(.borderedProminent).disabled(text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }.onAppear {
            text = edit?.text ?? fleet.draftTextByConv[conv.id] ?? ""
            if let edit { when = Date(timeIntervalSince1970: Double(edit.at) / 1000) }
            else if let reset = windows.first(where: { $0.short == "5h" })?.resetsAt {
                when = Date(timeIntervalSince1970: Double(reset) / 1000 + 300)
            } else { when = Date().addingTimeInterval(5 * 3600) }
        }
    }

    private func submit() {
        guard when > Date() else { error = "请选择未来的发送时间"; return }
        error = nil
        busy = true
        let submitted = text
        Task {
            defer { busy = false }
            do {
                if let edit {
                    // Cancel before re-scheduling so editing at SCHEDULED_MAX (20) does not hit the limit.
                    await fleet.cancelScheduledMessage(conv: conv, scheduledId: edit.id)
                    try await fleet.scheduleMessage(conv: conv, text: submitted, at: when)
                } else {
                    try await fleet.scheduleMessage(conv: conv, text: submitted, at: when)
                    if fleet.draftTextByConv[conv.id] == submitted { fleet.draftTextByConv[conv.id] = "" }
                }
                dismiss()
            } catch { self.error = error.localizedDescription }
        }
    }
}

struct ScheduledRows: View {
    let fleet: FleetStore
    let conv: ConversationSummary
    @ViewState private var edit: ScheduledMessageDTO? = nil

    var body: some View {
        VStack(spacing: 4) {
            ForEach(fleet.scheduledByConv[conv.id] ?? []) { message in
                HStack(spacing: 8) {
                    Image(systemName: "clock")
                    Text(Date(timeIntervalSince1970: Double(message.at) / 1000).formatted(date: .abbreviated, time: .shortened))
                    Text(message.text).lineLimit(1).foregroundStyle(.secondary)
                    Spacer()
                    Button("编辑") { edit = message }
                    Button("取消") { Task { await fleet.cancelScheduledMessage(conv: conv, scheduledId: message.id) } }
                }.font(.callout).buttonStyle(.link).padding(.horizontal, 12)
            }
        }.loftWindow("编辑定时发送", item: $edit) { ScheduleSheet(fleet: fleet, conv: conv, edit: $0) }
    }
}

struct EditSessionTask: View {
    @Environment(\.closeLoftWindow) private var dismiss
    let fleet: FleetStore
    let server, id: String
    @ViewState private var title = ""
    @ViewState private var prompt = ""
    @ViewState private var schedule = TaskScheduleDTO(kind: "daily", time: "09:00")
    @ViewState private var busy = false
    @ViewState private var error: String? = nil
    @ViewState private var tz = ""

    var body: some View {
        SessionSheet(title: "编辑定时任务", busy: busy, error: error) {
            TextField("标题", text: $title)
            Section("执行内容") { TextEditor(text: $prompt).frame(minHeight: 86) }
            Section(tz) {
                Picker("周期", selection: Binding(get: { schedule.kind }, set: { kind in
                    schedule = TaskScheduleDTO(kind: kind, time: "09:00")
                    if kind == "once" { schedule.at = Int64(Date().addingTimeInterval(3600).timeIntervalSince1970 * 1000) }
                    if kind == "weekly" { schedule.days = [1] }
                    if kind == "monthly" { schedule.day = 1 }
                    if kind == "hourly" { schedule.every = 1; schedule.minute = 0 }
                })) {
                    Text("一次").tag("once")
                    Text("每天").tag("daily")
                    Text("工作日").tag("weekdays")
                    Text("每周").tag("weekly")
                    Text("每月").tag("monthly")
                    Text("每小时").tag("hourly")
                    Text("自定义").tag("cron")
                }
                scheduleFields
            }
            Button("保存") {
                error = nil
                if schedule.kind == "cron", (schedule.expr?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true) {
                    error = "请填写 Cron 表达式"
                    return
                }
                if schedule.kind == "weekly", (schedule.days?.isEmpty ?? true) {
                    error = "请至少选择一天"
                    return
                }
                busy = true
                Task {
                    defer { busy = false }
                    do {
                        try await fleet.sessionClient(server).editTask(id, title: title, prompt: prompt, schedule: schedule)
                        await fleet.refreshBootstrap(for: server)
                        dismiss()
                    } catch { self.error = error.localizedDescription }
                }
            }.buttonStyle(.borderedProminent).disabled(title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }.task {
            busy = true
            defer { busy = false }
            do {
                let list = try await fleet.sessionClient(server).listTasks()
                guard let task = list.tasks.first(where: { $0.id == id }), let plan = task.schedule else {
                    error = "未找到任务或没有编辑权限"; return
                }
                title = task.displayTitle
                prompt = task.prompt ?? ""
                schedule = plan
                tz = list.tz ?? ""
            } catch { self.error = error.localizedDescription }
        }
    }

    @ViewBuilder private var scheduleFields: some View {
        switch schedule.kind {
        case "once":
            DatePicker("运行时间", selection: Binding(get: { Date(timeIntervalSince1970: Double(schedule.at ?? 0) / 1000) },
                set: { schedule.at = Int64($0.timeIntervalSince1970 * 1000) })).environment(\.timeZone, TimeZone(identifier: tz) ?? .current)
        case "cron": TextField("Cron", text: Binding(get: { schedule.expr ?? "" }, set: { schedule.expr = $0 }))
        case "hourly":
            Stepper("每 \(schedule.every ?? 1) 小时", value: Binding(get: { schedule.every ?? 1 }, set: { schedule.every = $0 }), in: 1...24)
            Stepper("第 \(schedule.minute ?? 0) 分", value: Binding(get: { schedule.minute ?? 0 }, set: { schedule.minute = $0 }), in: 0...59)
        default:
            if schedule.kind == "monthly" {
                Stepper("每月 \(schedule.day ?? 1) 日", value: Binding(get: { schedule.day ?? 1 }, set: { schedule.day = $0 }), in: 1...31)
            }
            if schedule.kind == "weekly" {
                HStack {
                    ForEach(0..<7, id: \.self) { day in
                        let selected = schedule.days?.contains(day) == true
                        Button(["日","一","二","三","四","五","六"][day]) {
                            if selected { schedule.days?.removeAll { $0 == day } }
                            else { schedule.days = (schedule.days ?? []) + [day] }
                        }.tint(selected ? SidebarPalette.text : .secondary).buttonStyle(.borderedProminent)
                    }
                }
            }
            TextField("时间（逗号分隔）", text: Binding(get: { schedule.times?.joined(separator: ",") ?? schedule.time ?? "" }, set: {
                let values = $0.components(separatedBy: CharacterSet(charactersIn: ",，"))
                    .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                    .filter { !$0.isEmpty }
                schedule.time = values.first
                schedule.times = values.count > 1 ? values : nil
            }))
        }
    }
}
