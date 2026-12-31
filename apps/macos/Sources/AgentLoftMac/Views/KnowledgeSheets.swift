import LoftKit
import SwiftUI

struct WorkspaceNotebook: View {
    let store: WorkspaceSettingsStore
    @ViewState private var text: String
    @ViewState private var rollover = false
    private var notebook: SettingValue { store.entity["notebook"] }

    init(store: WorkspaceSettingsStore) {
        self.store = store
        _text = ViewState(wrappedValue: store.entity["notebook"]["content"].string ?? "")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            WorkspaceField("内容", text: $text, placeholder: "记录进行中的待办、巡检结论和需要长期跟踪的上下文…", lines: 6, limit: 4000)
            HStack {
                Text(notebook["rev"].int.map { "版本 \($0)" } ?? "空白")
                Spacer()
                Text("\(text.utf16.count) / 4000").monospacedDigit()
            }.font(.caption).foregroundStyle(SidebarPalette.soft)
            WorkspaceSave(dirty: text != (notebook["content"].string ?? "")) {
                store.perform("工作状态本已保存") { api in
                    _ = try await api.updateBotNotebook(botId: store.id, content: text, rev: notebook["rev"].int)
                }
            }
        }
        if let key = store.convKey {
            WorkspaceRow("开启新话题", .chat, summary: "保留聊天记录和状态本") {
                store.leave { rollover = true }
            }.clipShape(RoundedRectangle(cornerRadius: 14))
                .overlay(RoundedRectangle(cornerRadius: 14).strokeBorder(SidebarPalette.border).allowsHitTesting(false))
                .alert("开启新话题（无感滚存上下文）？", isPresented: $rollover) {
                    Button("取消", role: .cancel) {}
                    Button("滚存上下文") {
                        store.fleet.startWorkspaceSession(.init(server: store.server, kind: .bot, id: store.id, convKey: key))
                        store.go(.overview)
                    }
                } message: { Text("聊天记录和工作状态本都会保留，仅将底层引擎上下文切换到全新会话。") }
        }
    }
}

struct WorkspaceRules: View {
    let store: WorkspaceSettingsStore
    @ViewState private var draft: AgentFields
    private let original: AgentFields

    init(store: WorkspaceSettingsStore) {
        self.store = store
        let group = store.entity
        original = ["instructions": .string(group["instructions"].string ?? ""), "isolated": .bool(group["isolated"].bool == true),
                    "autoRoute": .bool(group["autoRoute"].bool == true)]
        _draft = ViewState(wrappedValue: original)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            WorkspaceField("群组专属指令", text: $draft.agentText("instructions"), placeholder: "约定项目规范、术语或协作方式…", lines: 4)
            WorkspaceGroup("记忆与路由") {
                WorkspaceToggle("群组记忆隔离", isOn: $draft.agentFlag("isolated"), detail: "成员在这里学到的记忆仅保存在本群组。")
                Divider()
                WorkspaceToggle("多 Bot 自动路由", isOn: $draft.agentFlag("autoRoute"), detail: "未 @ 点名时，由负责人决定直接处理或转交其他成员。")
            }
            WorkspaceSave(dirty: draft != original) {
                var patch = draft
                patch["instructions"] = .string(draft["instructions"]?.string?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "")
                store.patch(patch)
            }
        }.disabled(!store.owner)
    }
}

struct WorkspaceFeishu: View {
    let store: WorkspaceSettingsStore
    @ViewState private var bot: String
    @ViewState private var chat: String

    init(store: WorkspaceSettingsStore) {
        self.store = store
        _bot = ViewState(wrappedValue: store.entity["feishuBotId"].string ?? "")
        _chat = ViewState(wrappedValue: store.entity["feishuChatId"].string ?? "")
    }

    var body: some View {
        let choices = store.detail["feishuBots"].array
        let changed = bot != (store.entity["feishuBotId"].string ?? "") || chat != (store.entity["feishuChatId"].string ?? "")
        let missing = !bot.isEmpty && !choices.contains { $0.agentID == bot }
        let options = [("", "不绑定飞书机器人")] + (missing ? [(bot, "\(bot)（不可用）")] : []) + choices.map { ($0.agentID, $0.agentName) }
        VStack(alignment: .leading, spacing: 18) {
            WorkspaceSelect("飞书机器人", selection: $bot, options: options)
                .onChange(of: bot) { if bot.isEmpty { chat = "" } }
            WorkspaceField("飞书群 chat_id", text: $chat, placeholder: "oc_…")
            WorkspaceSave(dirty: changed) {
                let value = chat.trimmingCharacters(in: .whitespacesAndNewlines)
                store.patch(["feishuBotId": bot.isEmpty ? .null : .string(bot), "feishuChatId": value.isEmpty ? .null : .string(value)])
            }
        }.disabled(!store.owner || choices.isEmpty)
    }
}

struct WorkspaceHistory: View {
    let store: WorkspaceSettingsStore
    @ViewState private var clearing = false
    var body: some View {
        VStack(alignment: .leading, spacing: 7) {
            WorkspaceCaption(title: "会话")
            VStack(spacing: 0) {
                WorkspaceRow("开启新对话", .chat) { store.fleet.startWorkspaceSession(store.subject) }
                Divider().padding(.leading, 48)
                WorkspaceRow("压缩上下文", .outline) { store.fleet.startWorkspaceSession(store.subject, compact: true) }
            }.clipShape(RoundedRectangle(cornerRadius: 14))
                .overlay(RoundedRectangle(cornerRadius: 14).strokeBorder(SidebarPalette.border).allowsHitTesting(false))
        }
        if store.owner {
            WorkspaceRow("清空历史", .trash, danger: true) { clearing = true }
                .clipShape(RoundedRectangle(cornerRadius: 16))
                .alert("清空群组历史？", isPresented: $clearing) {
                    Button("取消", role: .cancel) {}
                    Button("清空", role: .destructive) {
                        store.perform("已清空历史") { api in
                            try await api.settings(store.path + ["clear-history"], method: "POST")
                            guard try store.api === api else { return }
                            store.fleet.discardChannelHistory(server: store.server, channel: store.id)
                        }
                    }
                } message: { Text("将删除本群组全部聊天记录、并行话题和任务历史。群组配置、记忆、状态本和定时任务保留。") }
        }
    }
}

struct WorkspaceMembers: View {
    let store: WorkspaceSettingsStore
    @ViewState private var inviteID = ""
    @ViewState private var removing: SettingValue? = nil
    var body: some View {
        let members = (store.isBot ? store.entity : store.detail)["members"].array
        let choices = store.detail["shareableUsers"].array
        WorkspaceGroup("\(store.isBot ? "共享成员" : "群组成员")（\(members.count) 人）") {
            Text(store.isBot ? "共享成员各自拥有独立私聊、记忆、状态本和工具配置。" : "私人记忆彼此隔离。群组指令、目录、状态本和群组记忆共享。")
                .font(.callout).foregroundStyle(SidebarPalette.soft).fixedSize(horizontal: false, vertical: true)
            ForEach(members, id: \.workspaceUserID) { member in
                let creator = member["role"].string == "owner"
                let me = member.workspaceUserID == store.user?.id
                Divider()
                HStack(spacing: 10) {
                    Text(String(member.agentName.prefix(1))).frame(width: 30, height: 30).background(SidebarPalette.hover, in: Circle())
                    VStack(alignment: .leading, spacing: 3) {
                        Text(member.agentName).lineLimit(1)
                        Text(creator ? (store.isBot ? "所有者" : "创建者") : "共享成员").font(.caption).foregroundStyle(SidebarPalette.soft)
                    }
                    Spacer()
                    if !creator && (store.owner || me) {
                        Button(me ? "退出共享" : "移除", role: .destructive) { removing = member }.buttonBorderShape(.capsule)
                    }
                }
            }
        }
        if store.owner {
            WorkspaceGroup(store.isBot ? "邀请共享" : "邀请站内成员共享此群组") {
                if store.entity["sharingBlocked"].bool == true {
                    Text("使用个人专属账号引擎的 Bot 暂不支持多人共享。").foregroundStyle(.secondary)
                } else if choices.isEmpty {
                    Text("暂无可邀请的其他用户").foregroundStyle(.secondary)
                } else {
                    HStack {
                        WorkspaceSelect("邀请成员", selection: $inviteID, options: [("", "选择站内用户…")] + choices.map { user in
                            (user.agentID, "\(user.agentName)（\(user["role"].string == "admin" ? "管理员" : "成员")）")
                        }, showLabel: false)
                        Button("邀请") {
                            store.perform("已邀请成员加入") { api in
                                try await api.settings(store.path + ["members"], method: "POST", body: ["userId": .string(inviteID)])
                            }
                        }.buttonStyle(WorkspaceButtonStyle(primary: true)).controlSize(.large).disabled(inviteID.isEmpty)
                    }
                }
            }
        }
        Color.clear.frame(height: 0).alert(removing?.workspaceUserID == store.user?.id ? "退出共享？" : "移除「\(removing?.agentName ?? "")」？",
            isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } }), presenting: removing) { member in
            Button("取消", role: .cancel) {}
            Button("确认", role: .destructive) {
                if member.workspaceUserID == store.user?.id { store.remove(leave: true) }
                else if store.owner {
                    store.perform("已移除成员") { api in
                        try await api.settings(store.path + ["members", member.workspaceUserID], method: "DELETE")
                    }
                }
            }
        } message: { _ in
            Text(store.isBot ? "移除后将失去该 Bot 的访问权限，成员在此 Bot 下的工作状态本也会被清理。" : "退出或移除后将无法继续访问此群组。")
        }
    }
}

private extension SettingValue {
    var workspaceUserID: String { self["userId"].string ?? "" }
}
