import LoftKit
import SwiftUI

struct BotNotificationsPage: View {
    let store: WorkspaceSettingsStore
    @Environment(\.controlActiveState) private var activeState
    @ViewState private var awaitingSettings = false

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            Button("刷新绑定与记忆", systemImage: "arrow.clockwise") { store.reload() }
            BotRecordDelivery(store: store, openSettings: openSettings)
            BotRecordConnections(store: store, openSettings: openSettings)
            BotRecordMemory(store: store)
        }
        .buttonBorderShape(.capsule)
        .onChange(of: activeState) { _, state in
            guard state == .key, awaitingSettings else { return }
            awaitingSettings = false
            store.perform("已刷新绑定", reload: false) { api in try await store.refreshDetail(api) }
        }
    }

    private func openSettings(_ page: String) {
        awaitingSettings = true
        store.openSettings(page: page)
    }
}

extension PersonalDeliveryDraft {
    // Unlinking a channel disables its checkbox, not the stored preference. Rebinding re-enables it.
    static func botRecord(_ bot: SettingValue, options: SettingValue) -> Self {
        var draft = Self(bot, isBot: true, options: options)
        let policy = bot["notifyPolicy"]
        if policy["channels"] != .null { draft.channels = policy["channels"].array }
        draft.feishuBot = policy["feishuBot"].string ?? ""
        return draft
    }

    // This page lets members choose a Feishu bot independently of the delivery checkbox.
    var botRecordPatch: AgentFields {
        let fields = patch(isBot: true)
        guard !feishuBot.isEmpty, !channels.contains(.string("feishu")) else { return fields }
        var policy = fields["notifyPolicy"]!.object
        policy["feishuBot"] = .string(feishuBot)
        return ["notifyPolicy": .object(policy)]
    }
}

private struct BotRecordDelivery: View {
    let store: WorkspaceSettingsStore
    let openSettings: (String) -> Void
    @ViewState private var edited: PersonalDeliveryDraft? = nil

    var body: some View {
        let options = store.detail["pushOptions"]
        let feishu = options["feishu"].array
        let weixin = options["weixin"].bool == true
        let initial = PersonalDeliveryDraft.botRecord(store.entity, options: options)
        let draft = Binding(get: { edited ?? initial }, set: { edited = $0.botRecordPatch == initial.botRecordPatch ? nil : $0 })
        let dirty = edited.map { $0.botRecordPatch != initial.botRecordPatch } ?? false
        WorkspaceGroup("我的通知与安静时段") {
            if store.entity["isShared"].bool == true {
                Text("仅对你生效，不影响其他成员的通知设置。").font(.callout).foregroundStyle(SidebarPalette.soft)
            }
            HStack {
                channel("Web / 桌面", "web", draft)
                channel("飞书", "feishu", draft).disabled(feishu.isEmpty)
                channel("微信", "weixin", draft).disabled(!weixin)
            }
            let selected = draft.wrappedValue.feishuBot
            let missing = !selected.isEmpty && !feishu.contains { $0.agentID == selected }
            if feishu.count > 1 || !selected.isEmpty {
                let extra = missing ? [(selected, "\(selected)（暂不可用）")] : []
                WorkspaceSelect("飞书机器人", selection: draft.feishuBot,
                                options: [("", "自动（第一个在线）")] + extra + feishu.map { ($0.agentID, $0.agentName) })
            }
            WorkspaceToggle("开启安静时段", isOn: draft.quiet, detail: "此时段内仅提醒紧急事件。")
            if draft.wrappedValue.quiet {
                HStack(spacing: 16) {
                    WorkspaceClock(label: "开始", value: draft.start)
                    WorkspaceClock(label: "结束", value: draft.end)
                }
            }
            WorkspaceToggle("渠道失败自动降级", isOn: draft.fallback, detail: "例如微信 24 小时过期后改推 Web 或飞书。")
            if feishu.isEmpty || !weixin {
                Text("飞书或微信未绑定前无法勾选。").font(.callout).foregroundStyle(SidebarPalette.soft)
                HStack {
                    if feishu.isEmpty { Button("绑定飞书") { openSettings("bindings") } }
                    if !weixin { Button("绑定微信") { openSettings("weixin") } }
                }
            }
            WorkspaceSave(dirty: dirty) {
                let body = draft.wrappedValue.botRecordPatch
                store.performBotChange("通知偏好已保存") { api in
                    try await api.settings(store.path, method: "PATCH", body: body)
                    edited = nil
                }
            }
        }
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

struct BotRecordWeixin {
    let bot: SettingValue
    let binding: SettingValue
    var linked: Bool { binding["linked"].bool == true }
    var bound: Bool { binding["bound"].bool == true }
    var previous: String? { binding["boundBotName"].string ?? binding["boundBotId"].string }
    var body: AgentFields? {
        guard linked else { return nil }
        if bound { return ["botId": .null] }
        guard bot["unavailable"].string == nil else { return nil }
        return ["botId": bot["id"], "convKey": bot["defaultConvKey"]]
    }
}

private struct BotRecordConnections: View {
    let store: WorkspaceSettingsStore
    let openSettings: (String) -> Void
    @ViewState private var confirm = false

    var body: some View {
        let bots = store.detail["boundFeishuBots"].array
        let wx = BotRecordWeixin(bot: store.entity, binding: store.detail["weixinBinding"])
        WorkspaceGroup("聊天渠道接入") {
            HStack { MessageGlyph.feishu.image(17); Text("飞书 1:1 专属接入").fontWeight(.medium) }
            if bots.isEmpty {
                ConnectionCaption("在已绑定账号的飞书私聊发送 /bot 可随时切换到此 Bot；也可由管理员配置 1:1 专属飞书机器人。")
            } else {
                let names = bots.map { $0.agentName + ($0["enabled"].bool == true ? "" : "（已停用）") }
                ConnectionCaption("已绑定专属飞书机器人：\(names.joined(separator: "、"))。打开对应飞书机器人私聊即可直接对话。")
            }
            if store.detail["isAdmin"].bool == true {
                Button("前往飞书机器人管理") { openSettings("feishu") }
            }
            Divider()
            HStack {
                MessageGlyph.weixin.image(17)
                Text("微信 ClawBot 接入").fontWeight(.medium)
                if wx.bound { Text("已绑定").font(.caption).foregroundStyle(SidebarPalette.soft) }
            }
            weixin(wx)
        }
    }

    @ViewBuilder private func weixin(_ wx: BotRecordWeixin) -> some View {
        if !wx.linked {
            ConnectionCaption("先连接你的微信 ClawBot，即可绑定到此 Bot 对话，或在微信发送 /bot 随时切换。")
            Button("前往微信扫码连接") { openSettings("weixin") }
        } else {
            if wx.bound {
                ConnectionCaption("你的微信 ClawBot 已绑定到此 Bot，发消息即可直接对话；发 /bot 可切换其他 Bot，发 /detach 可退回普通微信对话。")
            } else {
                let current = wx.previous.map { "绑定在「\($0)」" } ?? "使用普通微信对话"
                ConnectionCaption("你的微信 ClawBot 当前\(current)。可绑定到此 Bot，或在微信发 /bot 切换。")
                if let reason = wx.bot["unavailable"].string { ConnectionCaption(reason) }
            }
            Button(wx.bound ? "解除微信绑定" : "绑定到我的微信 ClawBot") {
                if wx.bound || wx.previous != nil { confirm = true }
                else { change(wx) }
            }
            .disabled(wx.body == nil)
            .confirmationDialog(wx.bound ? "解除微信绑定？" : "切换微信消息去向？", isPresented: $confirm, titleVisibility: .visible) {
                if wx.bound { Button("解除绑定", role: .destructive) { change(wx) } }
                else { Button("切换绑定") { change(wx) } }
            } message: {
                if wx.bound { Text("微信消息将回到普通微信对话，原对话保留。") }
                else { Text("将从「\(wx.previous ?? "")」切换到「\(wx.bot.agentName)」，原对话保留。") }
            }
        }
    }

    private func change(_ wx: BotRecordWeixin) {
        guard let body = wx.body else { return }
        store.performBotChange(wx.bound ? "已解除微信绑定" : "已绑定到微信 ClawBot") { api in
            try await api.settings(["account", "weixin"], method: "PATCH", body: body)
        }
    }
}

private struct BotRecordMemory: View {
    let store: WorkspaceSettingsStore
    @ViewState private var text = ""
    @ViewState private var deleting: String? = nil
    @ViewState private var editing: SettingValue? = nil
    @ViewState private var revision = ""

    private var trimmed: String { text.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var valid: Bool { !trimmed.isEmpty && text.utf16.count <= 200 }

    var body: some View {
        let rows = store.detail["memories"].array
        WorkspaceGroup("Bot 专属记忆（\(rows.count)）") {
            ConnectionCaption("仅归你本人可见，只在你与本 Bot 聊天时注入和检索，不会与其他成员共享。")
            HStack(alignment: .bottom) {
                WorkspaceField("添加记忆", text: $text, placeholder: "回车直接保存", limit: 200).onSubmit(add)
                Button("记住", action: add).buttonStyle(WorkspaceButtonStyle(primary: true)).controlSize(.large).disabled(!valid)
            }
            if text.utf16.count > 200 { Text("记忆超过长度限制，请缩短内容。").font(.caption) }
            if rows.isEmpty { WorkspaceEmpty("bookmark", "暂无记忆条目") }
            LazyVStack(alignment: .leading, spacing: 10) {
                ForEach(rows, id: \.personalID) { item in
                    Divider()
                    VStack(alignment: .leading, spacing: 6) {
                        Text(verbatim: item["text"].string ?? "").textSelection(.enabled)
                        HStack {
                            Button("编辑") { editing = item; revision = item["text"].string ?? "" }
                            Button("删除", role: .destructive) { deleting = item.personalID }
                        }.controlSize(.small).disabled(editing != nil)
                    }
                }
            }
        }
        .preference(key: SettingsDirty.self, value: !trimmed.isEmpty || editing != nil)
        .sheet(isPresented: Binding(get: { editing != nil }, set: { if !$0 { editing = nil } })) {
            if let item = editing {
                VStack(alignment: .leading, spacing: 14) {
                    WorkspaceField("编辑 Bot 专属记忆", text: $revision, lines: 4, limit: 500)
                    if let error = store.error { Text(error).foregroundStyle(.red).textSelection(.enabled) }
                    let updated = revision.trimmingCharacters(in: .whitespacesAndNewlines)
                    WorkspaceSheetActions(cancel: { editing = nil; store.error = nil }, busy: store.busy) {
                        Button("保存") {
                            store.performBotChange("已更新记忆") { api in
                                try await api.settings(store.path + ["memories", item.personalID], method: "PATCH", body: ["text": .string(updated)])
                                editing = nil
                            }
                        }.keyboardShortcut(.defaultAction).disabled(updated.isEmpty || updated == item["text"].string)
                    }
                }.padding(20).frame(width: 420).workspaceForm().disabled(store.busy).interactiveDismissDisabled()
            }
        }
        .confirmationDialog("删除这条 Bot 专属记忆？", isPresented: Binding(get: { deleting != nil }, set: { if !$0 { deleting = nil } }),
                            titleVisibility: .visible, presenting: deleting) { id in
            Button("删除", role: .destructive) {
                store.performBotChange("已删除记忆") { api in
                    try await api.settings(store.path + ["memories", id], method: "DELETE")
                }
            }
        } message: { _ in Text("该记忆将移入你的回收站。") }
    }

    private func add() {
        guard !store.busy, valid else { return }
        let content = trimmed
        store.performBotChange("已记住") { api in
            try await api.settings(store.path + ["memories"], method: "POST", body: ["text": .string(content)])
            text = ""
        }
    }
}
