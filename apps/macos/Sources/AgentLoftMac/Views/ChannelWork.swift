import LoftKit
import SwiftUI

private extension SettingValue {
    var channelWorkBotID: String { self["botId"].string ?? "" }
}

struct ChannelBotJoin: Equatable {
    var id = ""
    var role = ""

    func payload(in detail: SettingValue) -> AgentFields? {
        let channel = detail["channel"]
        let bots = channel["bots"].array
        guard channel["isOwner"].bool == true, bots.count < 12, !id.isEmpty,
              detail["availableBots"].array.contains(where: { $0.agentID == id }),
              !bots.contains(where: { $0.channelWorkBotID == id }), role.utf16.count <= 400 else { return nil }
        return ["botId": .string(id), "roleNote": .string(role)]
    }
}

struct ChannelBotsPage: View {
    let store: WorkspaceSettingsStore
    @ViewState private var join = ChannelBotJoin()
    @ViewState private var editing: String? = nil
    @ViewState private var role = ""
    @ViewState private var removing: SettingValue? = nil

    private var joining: Bool { join != ChannelBotJoin() }
    private var bots: [SettingValue] { store.entity["bots"].array }
    private var available: [SettingValue] { store.detail["availableBots"].array }
    private var path: [String] { store.path + ["bots"] }

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            WorkspaceGroup("成员 Bot（\(bots.count)）") {
                if bots.isEmpty { WorkspaceEmpty("person.2", "暂无成员 Bot") }
                ForEach(bots, id: \.channelWorkBotID) { bot in
                    if bot.channelWorkBotID != bots.first?.channelWorkBotID { Divider() }
                    member(bot)
                }
            }
            if store.owner { addMember.disabled(editing != nil) }
        }
        .buttonBorderShape(.capsule)
        .preference(key: SettingsDirty.self, value: joining || editing != nil)
        .alert("移出「\(removing?.agentName ?? "")」？", isPresented: Binding(
            get: { removing != nil }, set: { if !$0 { removing = nil } }
        ), presenting: removing) { bot in
            Button("取消", role: .cancel) {}
            Button("移出", role: .destructive) {
                store.perform("已移出「\(bot.agentName)」") { api in
                    try await api.settings(path + [bot.channelWorkBotID], method: "DELETE")
                }
            }
        } message: { bot in
            Text("将删除该 Bot 在本群的专属会话。" + (bot["isLead"].bool == true ? "负责人将由最早加入的剩余 Bot 接任。" : ""))
        }
    }

    @ViewBuilder private func member(_ bot: SettingValue) -> some View {
        let id = bot.channelWorkBotID
        let lead = bot["isLead"].bool == true
        let note = bot["roleNote"].string ?? ""
        let source = bot["avatar"].string ?? bot["expert"]["icon"].string
        let fallback = source?.hasPrefix("data:image/") == false ? source : nil
        HStack(spacing: 10) {
            SidebarAvatar(source: source, fallback: fallback ?? String(bot.agentName.prefix(1)), size: 30)
            VStack(alignment: .leading, spacing: 3) {
                Text(bot.agentName + (lead ? " · 负责人" : "")).fontWeight(.medium)
                if let reason = bot["unavailableReason"].string, !reason.isEmpty {
                    Label(reason, systemImage: "exclamationmark.triangle").font(.caption)
                } else {
                    Text("已同步至 #\(bot["throughSeq"].int ?? 0)").font(.caption).foregroundStyle(SidebarPalette.soft)
                }
            }
            Spacer(minLength: 0)
            if store.owner {
                Menu {
                    if !lead {
                        Button("设为负责人") {
                            store.perform("已将「\(bot.agentName)」设为负责人") { api in
                                try await api.settings(path + [id], method: "PATCH", body: ["isLead": .bool(true)])
                            }
                        }
                    }
                    Button("移出群组", role: .destructive) { removing = bot }
                } label: {
                    MessageGlyph.more.image(17).frame(width: 30, height: 30).background(ChatColor.soft, in: Circle())
                }.menuStyle(.button).menuIndicator(.hidden).buttonStyle(.plain).accessibilityLabel("管理" + bot.agentName)
                    .disabled(joining || editing != nil)
            }
        }
        if store.owner {
            WorkspaceField("职责分工", text: Binding(
                get: { editing == id ? role : note },
                set: { role = $0; editing = $0 == note ? nil : id }
            ), placeholder: "例如：负责前端 UI", limit: 400)
            .disabled(joining || (editing != nil && editing != id))
            if editing == id {
                HStack {
                    Button("取消") { editing = nil }
                    WorkspaceSave(dirty: true) {
                        store.perform("已更新职责备注") { api in
                            try await api.settings(path + [id], method: "PATCH", body: ["roleNote": .string(role)])
                        }
                    }.disabled(role.utf16.count > 400)
                }
            }
        } else if !note.isEmpty {
            Text(note).foregroundStyle(SidebarPalette.soft).textSelection(.enabled)
        }
    }

    private var addMember: some View {
        WorkspaceGroup("添加 Bot 到群组") {
            if bots.count >= 12 {
                Text("每个群组最多添加 12 个 Bot").foregroundStyle(SidebarPalette.soft)
            } else if available.isEmpty {
                Text("没有更多可添加的 Bot").foregroundStyle(SidebarPalette.soft)
            } else {
                WorkspaceSelect("选择 Bot", selection: $join.id, options: [("", "选择要加入的 Bot…")] + available.map { ($0.agentID, $0.agentName) }, showLabel: false)
                WorkspaceField("职责分工", text: $join.role, placeholder: "可选：该 Bot 在本群组的分工说明", limit: 400)
                HStack {
                    if joining { Button("取消") { join = ChannelBotJoin() } }
                    Button("添加成员") {
                        guard let fields = join.payload(in: store.detail) else { return }
                        store.perform("已添加到群组") { api in
                            try await api.settings(path, method: "POST", body: fields)
                        }
                    }.buttonStyle(WorkspaceButtonStyle(primary: true)).disabled(join.payload(in: store.detail) == nil)
                }
            }
        }
    }
}

struct ChannelDailyDraft: Equatable {
    var title = ""
    var prompt = ""
    var hour = 9
    var minute = 0
    var botID = ""

    func payload(bots: [SettingValue]) -> AgentFields? {
        let prompt = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !prompt.isEmpty, prompt.utf16.count <= 4000, title.utf16.count <= 60,
              (0...23).contains(hour), (0...59).contains(minute),
              botID.isEmpty || bots.contains(where: { $0.channelWorkBotID == botID }) else { return nil }
        // This is a wall time in the task owner's configured zone, not an instant on this Mac.
        let time = String(format: "%02d:%02d", hour, minute)
        var fields: AgentFields = ["title": .string(title), "prompt": .string(prompt), "notify": .string("smart"),
                                   "schedule": .object(["kind": .string("daily"), "time": .string(time)])]
        if !botID.isEmpty { fields["botId"] = .string(botID) }
        return fields
    }

    static func canRun(_ task: SettingValue, userID: String?) -> Bool {
        // /tasks/:id/run looks up the task by its creator, independently of channel ownership.
        guard let userID else { return false }
        return task["owner"].string == userID
    }
}

struct ChannelTasksPage: View {
    let store: WorkspaceSettingsStore
    @ViewState private var draft = ChannelDailyDraft()
    @ViewState private var run: SettingValue? = nil

    private var bots: [SettingValue] { store.entity["bots"].array }
    private var scheduled: [SettingValue] { store.detail["scheduledTasks"].array }
    private var tasks: [SettingValue] { store.detail["tasks"].array }

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            WorkspaceGroup("群组定时任务（\(scheduled.count)）") {
                if scheduled.isEmpty { WorkspaceEmpty("clock", "暂无定时任务") }
                ForEach(scheduled, id: \.agentID) { task in
                    HStack {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(task["title"].string ?? "").fontWeight(.medium)
                            Text(task["enabled"].bool == true ? "已启用" : "已暂停")
                                .font(.caption).foregroundStyle(SidebarPalette.soft)
                        }
                        Spacer(minLength: 0)
                        if ChannelDailyDraft.canRun(task, userID: store.user?.id) {
                            Button("立即运行") { run = task }.fixedSize()
                        } else {
                            Text("仅创建者可运行").font(.caption).foregroundStyle(SidebarPalette.soft)
                        }
                    }
                }
            }
            createTask
            WorkspaceGroup("近期群组协作任务（\(tasks.count)）") {
                if tasks.isEmpty { WorkspaceEmpty("checklist", "暂无协作任务记录") }
                ForEach(tasks.prefix(15), id: \.agentID) { task in
                    let id = task["ownerBotId"].string
                    let name = bots.first { $0.channelWorkBotID == id }?.agentName
                    if task.agentID != tasks.first?.agentID { Divider() }
                    HStack {
                        Text(name ?? id ?? "未分配").fontWeight(.medium)
                        Spacer()
                        let state = task["state"].string ?? ""
                        Text(["completed": "已完成", "running": "进行中", "cancelled": "已取消", "failed": "失败", "queued": "排队中"][state] ?? state)
                            .font(.caption).foregroundStyle(SidebarPalette.soft)
                    }
                    Text(String((task["instruction"].string ?? "").prefix(120)))
                        .foregroundStyle(SidebarPalette.soft).textSelection(.enabled)
                }
            }
        }
        .buttonBorderShape(.capsule)
        .preference(key: SettingsDirty.self, value: draft != ChannelDailyDraft())
        .alert("立即运行「\(run?["title"].string ?? "")」？", isPresented: Binding(
            get: { run != nil }, set: { if !$0 { run = nil } }
        ), presenting: run) { task in
            Button("取消", role: .cancel) {}
            Button("立即运行") {
                store.perform("已触发运行", reload: false) { api in
                    try await api.settings(["tasks", task.agentID, "run"], method: "POST")
                }
            }
        } message: { _ in Text("本次执行会将任务发送到群组，不改变原定计划。") }
    }

    private var createTask: some View {
        WorkspaceGroup("新建每日群组定时任务") {
            WorkspaceField("任务名称", text: $draft.title, placeholder: "可选，例如：每日代码与依赖健康巡检", limit: 60)
            WorkspaceField("执行指令", text: $draft.prompt, placeholder: "到点时在群组内执行的指令…", lines: 3, limit: 4000)
            HStack {
                WorkspaceCaption(title: "每天执行时间")
                Spacer()
                WorkspaceTime(label: "执行时间", hour: $draft.hour, minute: $draft.minute)
            }
            WorkspaceSelect("执行 Bot", selection: $draft.botID,
                            options: [("", "默认由群组负责人执行")] + bots.map { ($0.channelWorkBotID, $0.agentName) })
            Button("创建群组定时任务") {
                guard let fields = draft.payload(bots: bots) else { return }
                store.perform("已创建群组定时任务") { api in
                    try await api.settings(store.path + ["tasks"], method: "POST", body: fields)
                }
            }.buttonStyle(WorkspaceButtonStyle(primary: true)).disabled(draft.payload(bots: bots) == nil)
        }
    }
}
