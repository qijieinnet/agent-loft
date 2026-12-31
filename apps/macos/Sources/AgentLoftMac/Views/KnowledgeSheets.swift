import LoftKit
import SwiftUI

struct WorkspaceNotebook: View {
    let store: WorkspaceSettingsStore
    @ViewState private var draft: String? = nil
    @ViewState private var base: ChannelNotebook? = nil
    @ViewState private var rollover = false
    @ViewState private var confirming = false
    @ViewState private var discarding = false
    private var notebook: ChannelNotebook { ChannelNotebook(store.entity["notebook"]) }
    private var text: String { draft ?? notebook.content }
    private var changed: Bool { base.map { $0 != notebook } ?? false }
    private var cleaned: String { text.trimmingCharacters(in: .whitespacesAndNewlines) }

    private func discard() {
        draft = nil
        base = nil
        store.error = nil
    }

    private func save() {
        let value = cleaned, rev = notebook.rev
        store.perform("工作状态本已保存") { api in
            if value != notebook.content {
                do {
                    _ = try await api.updateBotNotebook(botId: store.id, content: value, rev: rev)
                } catch let error as LoftAPIError {
                    // The Bot API reports revision mismatches as HTTP 400, not just 409.
                    switch error {
                    case .serverError(statusCode: 400, message: _), .conflict:
                        try await store.refreshDetail(api)
                        if notebook.content == value { break }
                        guard notebook.rev != rev else { throw error }
                        throw LoftAPIError.conflict("工作状态本已更新，请对照最新版本后再保存。")
                    default: throw error
                    }
                }
            }
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            WorkspaceField("内容", text: Binding(get: { text }, set: { value in
                if value == notebook.content { discard() }
                else {
                    if base == nil { base = notebook }
                    draft = value
                }
            }), placeholder: "记录进行中的待办、巡检结论和需要长期跟踪的上下文…", lines: 6, limit: 4000)
            HStack {
                let updated = store.entity["notebook"]["updatedAt"]
                Text((updated.int ?? 0) > 0 ? "版本 \(notebook.rev) · \(updated.personalDate)" : "空白")
                Spacer()
                Text("\(text.utf16.count) / 4000").monospacedDigit()
            }.font(.caption).foregroundStyle(SidebarPalette.soft)
            if changed {
                Text("最新工作状态本 · 版本 \(notebook.rev)").fontWeight(.medium)
                Text(notebook.content.isEmpty ? "（空）" : notebook.content).textSelection(.enabled)
            }
            if draft != nil {
                HStack {
                    Button(changed ? "载入最新版本" : "取消") { discarding = true }
                        .alert("放弃当前草稿？", isPresented: $discarding) {
                            Button("取消", role: .cancel) {}
                            Button("放弃草稿", role: .destructive) { discard() }
                        }
                    WorkspaceSave(dirty: true) {
                        if changed || cleaned.isEmpty { confirming = true } else { save() }
                    }.disabled(cleaned.utf16.count > 4000)
                        .alert(cleaned.isEmpty ? "清空工作状态本？" : "覆盖最新工作状态本？", isPresented: $confirming) {
                            Button("取消", role: .cancel) {}
                            Button(cleaned.isEmpty ? "清空" : "覆盖", role: .destructive) { save() }
                        }
                }
            }
        }
        if let key = store.convKey {
            WorkspaceRow("开启新话题", .chat, summary: "保留聊天记录和状态本") {
                rollover = true
            }.clipShape(RoundedRectangle(cornerRadius: 14))
                .overlay(RoundedRectangle(cornerRadius: 14).strokeBorder(SidebarPalette.border).allowsHitTesting(false))
                .alert("开启新话题（无感滚存上下文）？", isPresented: $rollover) {
                    Button("取消", role: .cancel) {}
                    Button("滚存上下文") {
                        store.fleet.startWorkspaceSession(.init(server: store.server, kind: .bot, id: store.id, convKey: key))
                        store.go(.overview)
                    }
                } message: { Text("聊天记录和工作状态本都会保留，仅将底层引擎上下文切换到全新会话。") }
                .disabled(draft != nil || store.fleet.workspaceActions.contains(WorkspaceSubject(server: store.server, kind: .bot, id: store.id, convKey: key).actionID))
            if draft != nil { Text("请先保存或放弃草稿，再开启新话题。").font(.caption).foregroundStyle(.secondary) }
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
            WorkspaceField("群组专属指令", text: $draft.agentText("instructions"), placeholder: "约定项目规范、术语或协作方式…", lines: 4, limit: 8000)
            WorkspaceGroup("记忆与路由") {
                WorkspaceToggle("群组记忆隔离", isOn: $draft.agentFlag("isolated"), detail: "成员在这里学到的记忆仅保存在本群组。")
                Divider()
                WorkspaceToggle("多 Bot 自动路由", isOn: $draft.agentFlag("autoRoute"), detail: "未 @ 点名时，由负责人决定直接处理或转交其他成员。")
            }
            WorkspaceSave(dirty: store.owner && draft != original) {
                var patch = draft.filter { original[$0.key] != $0.value }
                if let instructions = patch["instructions"]?.string {
                    patch["instructions"] = .string(instructions.trimmingCharacters(in: .whitespacesAndNewlines))
                }
                store.patch(patch)
            }
        }.disabled(!store.owner)
    }
}

struct WorkspaceFeishu: View {
    let store: WorkspaceSettingsStore
    @ViewState private var bot: String
    @ViewState private var chat: String
    @ViewState private var unbinding = false
    @ViewState private var confirming = false

    init(store: WorkspaceSettingsStore) {
        self.store = store
        _bot = ViewState(wrappedValue: store.entity["feishuBotId"].string ?? "")
        _chat = ViewState(wrappedValue: store.entity["feishuChatId"].string ?? "")
    }

    var body: some View {
        let choices = store.detail["feishuBots"].array
        let oldBot = store.entity["feishuBotId"].string ?? ""
        let oldChat = store.entity["feishuChatId"].string ?? ""
        let bound = !oldBot.isEmpty || !oldChat.isEmpty
        let value = chat.trimmingCharacters(in: .whitespacesAndNewlines)
        let changed = bot != oldBot || value != oldChat
        let missing = !bot.isEmpty && !choices.contains { $0.agentID == bot }
        let options = [("", "不指定飞书机器人")] + (missing ? [(bot, "\(bot)（不可用）")] : []) + choices.map { ($0.agentID, $0.agentName) }
        VStack(alignment: .leading, spacing: 18) {
            WorkspaceSelect("飞书机器人", selection: $bot, options: options)
                .disabled(choices.isEmpty)
            WorkspaceField("飞书群 chat_id", text: $chat, placeholder: "oc_…").disabled(choices.isEmpty || missing)
            if choices.isEmpty || missing {
                Text("没有可用的机器人或无权查看。已有绑定可由群组创建者解除。").foregroundStyle(.secondary)
            }
            if store.owner && bound {
                Button("解除绑定", role: .destructive) { unbinding = true }
                    .alert("解除飞书群聊绑定？", isPresented: $unbinding) {
                        Button("取消", role: .cancel) {}
                        Button("解除绑定", role: .destructive) {
                            store.patch(["feishuBotId": .null, "feishuChatId": .null])
                        }
                    } message: { Text("解除后不再接收该飞书群的消息，并将重置群组工具授权。") }
            }
            if store.owner && changed {
                WorkspaceSave(dirty: true) { confirming = true }
                    .disabled(missing || (!bot.isEmpty && value.isEmpty))
                if !bot.isEmpty && value.isEmpty { Text("请填写飞书群 chat_id。") }
            }
        }.disabled(!store.owner)
        .alert(value.isEmpty ? "解除飞书群聊绑定？" : "更改飞书群聊绑定？", isPresented: $confirming) {
            Button("取消", role: .cancel) {}
            Button(value.isEmpty ? "解除绑定" : "保存", role: value.isEmpty ? .destructive : nil) {
                store.patch(["feishuBotId": bot.isEmpty ? .null : .string(bot), "feishuChatId": value.isEmpty ? .null : .string(value)])
            }
        } message: {
            Text(value.isEmpty ? "解除后此群组不再接收该飞书群的消息。" : (bot.isEmpty ? "未指定机器人，任何匹配此 chat_id 的飞书机器人都可接入。" : "将接入飞书群 \(value)。") + "更改绑定会重置群组工具授权。")
        }
    }
}

struct WorkspaceHistory: View {
    let store: WorkspaceSettingsStore
    @ViewState private var clearing = false
    @ViewState private var resetting = false
    private var working: Bool { store.fleet.workspaceActions.contains(store.subject.actionID) }
    var body: some View {
        VStack(alignment: .leading, spacing: 7) {
            WorkspaceCaption(title: "会话")
            VStack(spacing: 0) {
                WorkspaceRow("开启新对话", .chat, summary: "主对话") { resetting = true }
                    .alert("开启新的群组主对话？", isPresented: $resetting) {
                        Button("取消", role: .cancel) {}
                        Button("开启新对话") { store.fleet.startWorkspaceSession(store.subject) }
                    } message: { Text("保留聊天记录，重置主对话上下文并清除主对话的未发送草稿和附件。并行话题不受影响。") }
                Divider().padding(.leading, 48)
                WorkspaceRow("压缩上下文", .outline, summary: "主对话") { store.fleet.startWorkspaceSession(store.subject, compact: true) }
            }.clipShape(RoundedRectangle(cornerRadius: 14))
                .overlay(RoundedRectangle(cornerRadius: 14).strokeBorder(SidebarPalette.border).allowsHitTesting(false))
            if working { ProgressView().controlSize(.small) }
            else if let feedback = store.fleet.sessionFeedback[store.subject.actionID] { Text(feedback).foregroundStyle(.secondary) }
        }.disabled(working)
        if store.owner {
            WorkspaceRow("清空历史", .trash, danger: true) { clearing = true }.disabled(working)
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
        let limit = store.isBot ? 20 : 30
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
                        Text(member.agentName + (me ? "（我）" : "")).lineLimit(1)
                        Text(creator ? (store.isBot ? "所有者" : "创建者") : "共享成员").font(.caption).foregroundStyle(SidebarPalette.soft)
                    }
                    Spacer()
                    if !creator && (store.owner || me) {
                        Button(me ? (store.isBot ? "退出共享" : "退出群组") : "移除", role: .destructive) { removing = member }.buttonBorderShape(.capsule)
                    }
                }
            }
        }
        if store.owner {
            WorkspaceGroup(store.isBot ? "邀请共享" : "邀请站内成员共享此群组") {
                if store.entity["sharingBlocked"].bool == true {
                    Text(store.isBot ? "使用个人专属账号引擎的 Bot 暂不支持多人共享。" : "群组中包含使用个人专属账号引擎的 Bot，暂不可多人共享。").foregroundStyle(.secondary)
                } else if members.count >= limit {
                    Text("已达到 \(limit) 人上限。").foregroundStyle(.secondary)
                } else if choices.isEmpty {
                    Text("暂无可邀请的其他活跃账号。管理员可在「设置 → 实例管理 → 成员与权限」中添加账号。").foregroundStyle(.secondary)
                } else {
                    HStack {
                        WorkspaceSelect("邀请成员", selection: $inviteID, options: [("", "选择站内用户…")] + choices.map { user in
                            (user.agentID, "\(user.agentName)（\(user["role"].string == "admin" ? "管理员" : "成员")）")
                        }, showLabel: false)
                        Button("邀请") {
                            store.perform("已邀请成员加入") { api in
                                try await api.settings(store.path + ["members"], method: "POST", body: ["userId": .string(inviteID)])
                            }
                        }.buttonStyle(WorkspaceButtonStyle(primary: true)).controlSize(.large)
                            .disabled(!choices.contains { $0.agentID == inviteID })
                    }
                }
            }
        }
        Color.clear.frame(height: 0).alert(removing?.workspaceUserID == store.user?.id ? (store.isBot ? "退出共享 Bot？" : "退出群组？") : "移除「\(removing?.agentName ?? "")」？",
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
