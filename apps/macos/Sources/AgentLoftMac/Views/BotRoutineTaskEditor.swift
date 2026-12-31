import LoftKit
import SwiftUI

struct BotRoutineTaskEditor: View {
    let store: WorkspaceSettingsStore
    let cancel: () -> Void
    @ViewState private var draft: BotRoutineTask
    @ViewState private var experts: [SettingValue] = []
    @ViewState private var models: [ConversationModelItem] = []
    @ViewState private var warnings = ""

    init(store: WorkspaceSettingsStore, initial: BotRoutineTask, cancel: @escaping () -> Void) {
        self.store = store
        self.cancel = cancel
        _draft = ViewState(wrappedValue: initial)
    }

    private var admin: Bool { store.detail["isAdmin"].bool == true }
    private var choice: SettingValue { experts.first { $0.agentID == draft.expert } ?? .null }
    private var levels: [String] { draft.permissions(expert: choice, admin: admin) }
    private var engine: String { choice["engine"].string ?? "" }
    private let labels = ["ask": "逐次询问", "edit": "自动改文件", "auto": "自动判断", "full": "完全允许"]

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text(draft.editing ? "编辑定时/目标任务" : "新建定时/目标任务").font(.headline)
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    WorkspaceField("名称", text: $draft.title, placeholder: "比如：检查更新", limit: 60)
                    WorkspaceField("要做的事", text: $draft.prompt, placeholder: "写成完整的指令，说明如何判断是否有变化。", lines: 4, limit: 4000)
                    WorkspaceField("目标达成条件（留空为普通定时任务）", text: $draft.goal, placeholder: "例如：v1.2 发布完成", lines: 2, limit: 400)
                    WorkspaceGroup("执行时间") { schedule }
                    WorkspaceGroup("提醒与推送") { notifications }
                    WorkspaceGroup("结果与运行环境") { destination }
                }.padding(4)
            }
            if let error = store.error { Text(error).foregroundStyle(.red).textSelection(.enabled) }
            HStack {
                Spacer()
                Button("取消", action: cancel).keyboardShortcut(.cancelAction)
                Button(draft.editing ? "保存" : "创建") { save() }.keyboardShortcut(.defaultAction)
            }
        }
        .padding(20).frame(width: 510, height: 630)
        .alert("确认任务设置？", isPresented: Binding(get: { !warnings.isEmpty }, set: { if !$0 { warnings = "" } })) {
            Button("取消", role: .cancel) {}
            Button("确认", role: .destructive) { save(confirmed: true) }
        } message: { Text(warnings) }
    }

    @ViewBuilder private var schedule: some View {
        Picker("频率", selection: $draft.schedule.kind) {
            Text("一次").tag("once")
            Text("每天").tag("daily")
            Text("工作日（周一到周五）").tag("weekdays")
            Text("每周").tag("weekly")
            Text("每月").tag("monthly")
            Text("每隔几小时").tag("hourly")
            Text("自定义（cron）").tag("cron")
        }.onChange(of: draft.schedule.kind) { _, _ in draft.schedule.applyPreset() }
        switch draft.schedule.kind {
        case "once":
            DatePicker("执行时刻", selection: $draft.schedule.once, displayedComponents: [.date, .hourAndMinute])
                .environment(\.timeZone, TimeZone(identifier: draft.zone) ?? .current)
        case "hourly":
            Picker("间隔小时数", selection: $draft.schedule.every) {
                ForEach(1...23, id: \.self) { Text("\($0)").tag($0) }
            }
            Stepper("第 \(draft.schedule.minute) 分钟", value: $draft.schedule.minute, in: 0...59)
        case "cron": WorkspaceField("cron 表达式", text: $draft.schedule.expression, placeholder: "分 时 日 月 周")
        default:
            if draft.schedule.kind == "monthly" {
                Stepper("每月 \(draft.schedule.day) 日", value: $draft.schedule.day, in: 1...31)
            } else {
                HStack(spacing: 5) {
                    ForEach(BotRoutineSchedule.week, id: \.self) { day in
                        let selected = draft.schedule.days.contains(day)
                        Button("周" + ["日", "一", "二", "三", "四", "五", "六"][day]) {
                            draft.schedule.kind = "weekly"
                            if selected { draft.schedule.days.remove(day) } else { draft.schedule.days.insert(day) }
                        }.buttonStyle(.borderedProminent).tint(selected ? SidebarPalette.text : SidebarPalette.faint)
                    }
                }.controlSize(.small)
            }
            ForEach(draft.schedule.times.indices, id: \.self) { index in
                HStack {
                    DatePicker("执行时刻 \(index + 1)", selection: clock(index), displayedComponents: .hourAndMinute)
                        .environment(\.timeZone, .gmt)
                    if draft.schedule.times.count > 1 {
                        Button("删除") { draft.schedule.times.remove(at: index) }
                    }
                }
            }
            Button("添加时间") { draft.schedule.addTime() }.disabled(draft.schedule.times.count >= 24)
        }
        Text("任务时区：\(draft.zone.isEmpty ? "服务端本地时间" : draft.zone)。两次运行至少隔 15 分钟。")
            .font(.caption).foregroundStyle(.secondary)
    }

    // Recurring times are wall-clock minutes, independent of the Mac's time zone and DST.
    private func clock(_ index: Int) -> Binding<Date> {
        let minutes = draft.schedule.times[index]
        return Binding(get: { Date(timeIntervalSince1970: Double(minutes * 60)) }, set: { date in
            draft.schedule.times[index] = (Int(date.timeIntervalSince1970 / 60) % 1440 + 1440) % 1440
        })
    }

    @ViewBuilder private var notifications: some View {
        Picker("提醒", selection: $draft.notify) {
            Text("有需要才提醒（agent 判断）").tag("smart")
            Text("每次都提醒").tag("always")
        }
        HStack {
            ForEach(draft.availablePush, id: \.self) { channel in
                Toggle(["web": "Web", "feishu": "飞书", "weixin": "微信"][channel] ?? channel, isOn: Binding(
                    get: { draft.push.contains(channel) }, set: { enabled in
                        if enabled { draft.push.insert(channel) } else { draft.push.remove(channel) }
                    }))
            }
        }
        Text("都不选就只留在对话里。飞书、微信需先在设置里绑定。").font(.caption).foregroundStyle(.secondary)
        let bots = draft.channels["feishu"].array
        if draft.push.contains("feishu") && bots.count > 1 {
            Picker("飞书机器人", selection: $draft.feishuBot) {
                Text("自动（第一个在线的）").tag("")
                ForEach(bots, id: \.agentID) { Text($0.agentName).tag($0.agentID) }
            }
            Text("选定的机器人不在线时不会改用别的。").font(.caption).foregroundStyle(.secondary)
        }
    }

    @ViewBuilder private var destination: some View {
        Picker("结果发到", selection: $draft.target) {
            Text("专用对话（首次运行时新建，之后复用）").tag("")
            ForEach(draft.conversations.indices, id: \.self) { index in
                let item = draft.conversations[index]
                let title = item["title"].string ?? ""
                Text(title.isEmpty ? "未命名对话" : title).tag(item["key"].string ?? "")
            }
        }.onChange(of: draft.target) { _, _ in draft.convPermission = "" }
        if draft.dedicated { dedicatedFields } else { conversationFields }
        WorkspaceToggle("每次从头开始，不携带上下文", isOn: $draft.fresh,
                        detail: draft.dedicated ? "结果保留在对话里，但无法和上次对比。" : "在独立会话运行，结果仍显示在这条对话里。")
    }

    @ViewBuilder private var conversationFields: some View {
        let conversation = draft.conversation
        Text("专家：\(conversation["expert"]["name"].string ?? conversation["agent"].string ?? "跟随对话")")
        if conversation["expert"]["access"].string != "web", let cwd = conversation["cwd"].string { Text("工作目录：\(cwd)").textSelection(.enabled) }
        let current = labels[conversation["permission"].string ?? ""] ?? "默认"
        if levels.count > 1 {
            Picker("对话权限", selection: $draft.convPermission) {
                Text("保持当前（\(current)）").tag("")
                ForEach(levels, id: \.self) { Text(labels[$0] ?? $0).tag($0) }
            }
            Text("修改的是对话本身的权限，在这条对话中聊天也按这一级。").font(.caption).foregroundStyle(.secondary)
        } else { Text("权限：\(current)（跟随对话）") }
    }

    @ViewBuilder private var dedicatedFields: some View {
        Picker("专家", selection: $draft.expert) {
            if choice == .null { Text("请选择可用专家").tag(draft.expert) }
            ForEach(experts, id: \.agentID) { Text($0.agentName).tag($0.agentID) }
        }
        .task {
            guard experts.isEmpty else { return }
            do {
                let data = try await store.api.settings(["experts"])
                let order = data["expertOrder"].agentStrings
                experts = (data["builtin"].array + data["experts"].array).sorted {
                    (order.firstIndex(of: $0.agentID) ?? .max) < (order.firstIndex(of: $1.agentID) ?? .max)
                }
                if !draft.editing && choice == .null { draft.expert = experts.first?.agentID ?? "" }
                if !levels.contains(draft.permission) { draft.permission = "" }
            } catch { if !Task.isCancelled { store.error = error.localizedDescription } }
        }
        .onChange(of: draft.expert) { _, _ in
            draft.model = ""
            draft.effort = ""
            if !levels.contains(draft.permission) { draft.permission = "" }
        }
        if choice != .null {
            AgentModelPicker(models: models, model: $draft.model, effort: $draft.effort,
                             defaultLabel: choice["model"].string ?? "默认", strict: true)
                .task(id: engine) {
                    models = []
                    do {
                        let items = try await store.api.fetchAgentModels(agent: engine)
                        if !Task.isCancelled { models = items }
                    } catch { if !Task.isCancelled { store.error = error.localizedDescription } }
                }
            if choice["access"].string != "web" {
                WorkspaceDirectory(server: store.server, fleet: store.fleet, path: $draft.cwd, disabled: false)
            }
            if !levels.isEmpty {
                Picker("权限", selection: $draft.permission) {
                    Text("默认（跟随引擎设置）").tag("")
                    ForEach(levels, id: \.self) { Text(labels[$0] ?? $0).tag($0) }
                }
                Text(draft.permission == "full" ? "无人值守执行，不会询问任何操作。" : "需要授权时会推送给你，没人处理就按拒绝。")
                    .font(.caption).foregroundStyle(.secondary)
            }
        }
    }

    private func save(confirmed: Bool = false) {
        do {
            let body = try draft.payload(expert: choice, admin: admin)
            if !confirmed {
                var messages: [String] = []
                if (body["permission"] == .string("full") && draft.original["permission"] != .string("full")) || body["convPermission"] == .string("full") {
                    messages.append("完全允许会让 agent 无人值守地执行命令、改写或删除文件。只给信得过的任务使用。")
                }
                if draft.original["freshContext"].bool == true && !draft.fresh {
                    messages.append("改回携带上下文后，之前独立运行的内容不会恢复。之后将接着这条对话运行。")
                }
                if draft.original["goalCondition"].string != nil && body["goalCondition"] == .string("") {
                    messages.append("清空目标条件会删除目标进展，改为普通定时任务。")
                }
                if !messages.isEmpty { warnings = messages.joined(separator: "\n\n"); return }
            }
            let editing = draft.editing
            let path = editing ? ["tasks", draft.original.agentID] : ["tasks"]
            store.perform(editing ? "已保存" : "已创建") { api in
                try await api.settings(path, method: editing ? "PATCH" : "POST", body: body)
                cancel()
            }
        } catch { store.error = error.localizedDescription }
    }
}
