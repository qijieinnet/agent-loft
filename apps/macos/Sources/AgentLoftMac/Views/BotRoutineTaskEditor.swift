import LoftKit
import SwiftUI

struct BotRoutineTaskEditor: View {
    let store: WorkspaceSettingsStore
    let cancel: () -> Void
    private let initial: BotRoutineTask
    @ViewState private var discard = false
    @ViewState private var expertRetry = 0
    @ViewState private var expertError: String? = nil
    @ViewState private var loadingExperts = false
    @ViewState private var loadingModels = false
    @ViewState private var modelError: String? = nil
    @ViewState private var modelRetry = 0
    @ViewState private var draft: BotRoutineTask
    @ViewState private var experts: [SettingValue] = []
    @ViewState private var models: [ConversationModelItem] = []
    @ViewState private var warnings = ""

    init(store: WorkspaceSettingsStore, initial: BotRoutineTask, cancel: @escaping () -> Void) {
        self.store = store
        self.cancel = cancel
        self.initial = initial
        _draft = ViewState(wrappedValue: initial)
    }

    private var admin: Bool { store.detail["isAdmin"].bool == true }
    private var choice: SettingValue { experts.first { $0.agentID == draft.expert } ?? .null }
    private var levels: [String] { draft.permissions(expert: choice, admin: admin) }
    private var engine: String { choice["engine"].string ?? "" }
    private var permissionChoices: [(String, String)] {
        let agent = draft.dedicated ? engine : draft.conversationEngine ?? ""
        return levels.map { ($0, ChatPermissionRule.label(for: $0) + "：" + ChatPermissionRule.description(agent: agent, level: $0)) }
    }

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
            WorkspaceSheetActions(cancel: {
                if draft != initial { discard = true } else { cancel() }
            }, busy: store.busy) {
                Button(draft.editing ? "保存" : "创建") { save() }.keyboardShortcut(.defaultAction)
                    .disabled(draft.dedicated && (choice == .null || loadingExperts || loadingModels))
            }
        }
        .padding(20).frame(width: 510, height: 630)
        .confirmationDialog("放弃未保存的任务修改？", isPresented: $discard, titleVisibility: .visible) {
            Button("放弃修改", role: .destructive, action: cancel)
        }
        .alert("确认任务设置？", isPresented: Binding(get: { !warnings.isEmpty }, set: { if !$0 { warnings = "" } })) {
            Button("取消", role: .cancel) {}
            Button("确认", role: .destructive) { save(confirmed: true) }
        } message: { Text(warnings) }
    }

    @ViewBuilder private var schedule: some View {
        WorkspaceSelect("频率", selection: $draft.schedule.kind, options: [
            ("once", "一次"), ("daily", "每天"), ("weekdays", "工作日（周一到周五）"), ("weekly", "每周"),
            ("monthly", "每月"), ("hourly", "每隔几小时"), ("cron", "自定义（cron）")
        ]).onChange(of: draft.schedule.kind) { _, _ in draft.schedule.applyPreset() }
        switch draft.schedule.kind {
        case "once":
            DatePicker("执行时刻", selection: $draft.schedule.once, displayedComponents: [.date, .hourAndMinute])
                .environment(\.timeZone, TimeZone(identifier: draft.zone) ?? .current)
        case "hourly":
            WorkspaceSelect("间隔小时数", selection: $draft.schedule.every, options: (1...23).map { ($0, "\($0) 小时") })
            Text("从每天零点起算。选择 1、2、3、4、6、8 或 12 小时可保持跨天间隔一致。").font(.caption).foregroundStyle(.secondary)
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
                        }.buttonStyle(WorkspaceButtonStyle(primary: selected)).accessibilityAddTraits(selected ? .isSelected : [])
                    }
                }.controlSize(.small)
            }
            ForEach(draft.schedule.times.indices, id: \.self) { index in
                HStack {
                    let label = "执行时刻 \(index + 1)"
                    WorkspaceCaption(title: label)
                    Spacer()
                    WorkspaceTime(label: label, hour: clock(index, hours: true), minute: clock(index, hours: false))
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
    private func clock(_ index: Int, hours: Bool) -> Binding<Int> {
        Binding(get: {
            let time = draft.schedule.times[index]
            return hours ? time / 60 : time % 60
        }, set: { part in
            let time = draft.schedule.times[index]
            draft.schedule.times[index] = hours ? part * 60 + time % 60 : time / 60 * 60 + part
        })
    }

    @ViewBuilder private var notifications: some View {
        WorkspaceSelect("提醒", selection: $draft.notify, options: [("smart", "有需要才提醒（Agent 判断）"), ("always", "每次都提醒")])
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
            WorkspaceSelect("飞书机器人", selection: $draft.feishuBot, options: [("", "自动（第一个在线的）")] + bots.map { ($0.agentID, $0.agentName) })
            Text("选定的机器人不在线时不会改用别的。").font(.caption).foregroundStyle(.secondary)
        }
    }

    @ViewBuilder private var destination: some View {
        let conversations = draft.conversations.map { item in
            let title = item["title"].string ?? ""
            return (item["key"].string ?? "", title.isEmpty ? "未命名对话" : title)
        }
        let existing = draft.original["target"]["kind"].string == "dedicated" && draft.original["convKey"].string != nil
        let dedicated = existing ? "专用对话「\(draft.original["convTitle"].string ?? "对话")」" : "专用对话（首次运行时新建，之后复用）"
        WorkspaceSelect("结果发到", selection: $draft.target, options: [("", dedicated)] + conversations)
            .onChange(of: draft.target) { _, _ in draft.convPermission = "" }
        if draft.dedicated { dedicatedFields } else { conversationFields }
        WorkspaceToggle("每次从头开始，不携带上下文", isOn: $draft.fresh,
                        detail: draft.dedicated ? "结果保留在对话里，但无法和上次对比。改回携带只能接上最后一次运行。" : "在独立会话运行，不读聊天上下文；结果仍显示在对话里，下条消息会带给 Agent。运行期间消息需排队，可打断。")
    }

    @ViewBuilder private var conversationFields: some View {
        let conversation = draft.conversation
        Text("专家：\(conversation["expert"]["name"].string ?? conversation["agent"].string ?? "跟随对话")")
        if conversation["expert"]["access"].string != "web", let cwd = conversation["cwd"].string { Text("工作目录：\(cwd)").textSelection(.enabled) }
        let current = ChatPermissionRule.label(for: conversation["permission"].string)
        if levels.count > 1 {
            WorkspaceSelect("对话权限", selection: $draft.convPermission,
                            options: [("", "保持当前（\(current)）")] + permissionChoices)
            Text("修改的是对话本身的权限，在这条对话中聊天也按这一级。").font(.caption).foregroundStyle(.secondary)
        } else { Text("权限：\(current)（跟随对话）") }
    }

    @ViewBuilder private var dedicatedFields: some View {
        let entries = experts.map { ($0.agentID, $0.agentName) }
        WorkspaceSelect("专家", selection: $draft.expert, options: choice == .null ? [(draft.expert, "请选择可用专家")] + entries : entries)
            .task(id: expertRetry) { await loadExperts() }
            .onChange(of: draft.expert) { old, _ in
                if experts.first(where: { $0.agentID == old })?["engine"].string != engine {
                    draft.model = ""
                    draft.effort = ""
                }
                if !levels.contains(draft.permission) { draft.permission = "" }
            }
        if loadingExperts { ProgressView("加载专家").controlSize(.small) }
        else if let expertError {
            Text(expertError).foregroundStyle(.red)
            Button("重试加载专家") { expertRetry += 1 }
        } else if experts.isEmpty { Text("暂无可用专家") }
        else if choice == .null { Text("原专家已删除或不可用，请重新选择。").foregroundStyle(.secondary) }
        if choice != .null {
            let fallback = choice["model"].string ?? ""
            let defaultModel = models.first { $0.isDefault == true || $0.id == "default" }
            let name = fallback.isEmpty ? defaultModel?.label ?? "" : fallback
            AgentModelPicker(models: models, model: $draft.model, effort: $draft.effort,
                             defaultLabel: name.isEmpty ? "默认" : "默认（\(name)）", expert: true, strict: true)
                .disabled(loadingModels)
                .task(id: "\(engine):\(modelRetry)") { await loadModels() }
            if loadingModels { ProgressView("加载模型").controlSize(.small) }
            if let modelError {
                Text(modelError).foregroundStyle(.red)
                Button("重试加载模型") { modelRetry += 1 }
            }
            if choice["access"].string != "web" {
                WorkspaceCaption(title: "工作目录（留空使用专家默认目录）")
                WorkspaceDirectory(server: store.server, fleet: store.fleet, path: $draft.cwd, disabled: false)
            }
            if !levels.isEmpty {
                WorkspaceSelect("权限", selection: $draft.permission,
                                options: [("", "默认（跟随引擎设置）")] + permissionChoices)
                Text(draft.permission == "full" ? "无人值守执行，不会询问任何操作。" : "需要授权时会推送给你，没人处理就按拒绝。")
                    .font(.caption).foregroundStyle(.secondary)
            }
        }
    }

    private func loadExperts() async {
        guard experts.isEmpty else { return }
        loadingExperts = true
        expertError = nil
        do {
            let data = try await store.api.settings(["experts"])
            try Task.checkCancellation()
            experts = BotRoutineTask.choices(data, agents: store.fleet.agentsByServer[store.server] ?? [])
            if !draft.editing && choice == .null { draft.expert = experts.first?.agentID ?? "" }
            if !levels.contains(draft.permission) { draft.permission = "" }
        } catch {
            guard !Task.isCancelled else { return }
            expertError = error.localizedDescription
        }
        loadingExperts = false
    }

    private func loadModels() async {
        loadingModels = true
        modelError = nil
        models = []
        do {
            let items = try await store.api.fetchAgentModels(agent: engine)
            try Task.checkCancellation()
            models = items
        } catch {
            guard !Task.isCancelled else { return }
            modelError = error.localizedDescription
        }
        loadingModels = false
    }

    private func save(confirmed: Bool = false) {
        do {
            let body = try draft.payload(expert: choice, admin: admin)
            if !confirmed {
                var messages: [String] = []
                if (body["permission"] == .string("full") && draft.original["permission"] != .string("full")) || body["convPermission"] == .string("full") {
                    let conversation = body["convPermission"] != nil
                    let scope = conversation ? "此修改也会作用于这条对话的日常聊天。" : ""
                    let agent = conversation ? draft.conversationEngine ?? "" : engine
                    messages.append(scope + ChatPermissionRule.fullWarning(agent: agent).message)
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
            store.performBotChange(editing ? "已保存" : "已创建") { api in
                let latest = try await api.settings(["tasks"])
                try draft.validateSubmission(latest, schedule: body["schedule"] ?? .null)
                try await api.settings(path, method: editing ? "PATCH" : "POST", body: body)
                cancel()
            }
        } catch { store.error = error.localizedDescription }
    }
}
