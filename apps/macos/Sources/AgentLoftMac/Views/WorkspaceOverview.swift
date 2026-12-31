import AppKit
import LoftKit
import SwiftUI
import UniformTypeIdentifiers

struct WorkspaceProfile: Equatable {
    var name: String
    var summary: String
    var avatar: String?

    init(_ entity: SettingValue, bot: Bool) {
        name = entity.agentName
        summary = entity[bot ? "description" : "title"].string ?? ""
    }

    func patch(bot: Bool) throws -> AgentFields {
        let name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty else { throw LoftAPIError.conflict(bot ? "Bot 名称不能为空" : "群组名称不能为空") }
        var result: AgentFields = ["name": .string(name), bot ? "description" : "title": .string(summary.trimmingCharacters(in: .whitespacesAndNewlines))]
        if let avatar { result["avatar"] = .string(avatar) }
        return result
    }
}

struct WorkspaceOverview: View {
    let store: WorkspaceSettingsStore
    private let original: WorkspaceProfile
    @ViewState private var draft: WorkspaceProfile
    @ViewState private var importing = false
    @ViewState private var deleting = false

    init(store: WorkspaceSettingsStore) {
        self.store = store
        original = WorkspaceProfile(store.entity, bot: store.isBot)
        _draft = ViewState(wrappedValue: original)
    }

    var body: some View {
        if let issue = store.entity["unavailable"].string, !issue.isEmpty {
            Label(issue, systemImage: "exclamationmark.triangle").foregroundStyle(.orange).font(.callout)
        }
        VStack(alignment: .leading, spacing: 14) {
            avatar
            WorkspaceField(store.isBot ? "名称" : "群组名称", text: $draft.name, limit: store.isBot ? 40 : 60)
            WorkspaceField(store.isBot ? "简介" : "群组简介", text: $draft.summary,
                placeholder: store.isBot ? "一句话介绍这个 Bot" : "一句话介绍这个群组", lines: 2, limit: store.isBot ? 120 : 160)
            WorkspaceSave(dirty: store.owner && draft != original) {
                do { store.patch(try draft.patch(bot: store.isBot), success: store.isBot ? "Bot 资料已保存" : "群组设置已保存") }
                catch { store.error = error.localizedDescription }
            }
        }.disabled(!store.owner)
        if store.isBot { botLinks } else { channelLinks }
        if store.owner {
            let title = store.isBot ? "删除 Bot" : "删除群组"
            WorkspaceRow(title, .trash, danger: true) { deleting = true }
                .clipShape(RoundedRectangle(cornerRadius: 16))
                .alert("\(title)「\(original.name)」？", isPresented: $deleting) {
                    Button("取消", role: .cancel) {}
                    Button("删除", role: .destructive) { store.remove(leave: false) }
                } message: {
                    Text(store.isBot ? "将吊销所有事件监听凭据、清理事件记录并解除共享成员关系。已有聊天记录和定时任务会保留。" : "将彻底删除群组和群组历史，群组内的 Bot 不会被删除。")
                }
        }
    }

    private var avatar: some View {
        let source = draft.avatar ?? store.entity["avatar"].string
        return Button { importing = true } label: {
            ZStack {
                Circle().fill(ChatColor.soft)
                if let source, source.hasPrefix("data:image/") {
                    SidebarAvatar(source: source, fallback: String(draft.name.prefix(1)), size: 72)
                } else if let symbol = source ?? store.entity["icon"].string, !symbol.isEmpty {
                    Text(symbol).font(.system(size: 34, weight: .medium)).foregroundStyle(SidebarPalette.soft)
                } else if store.isBot {
                    let bot = store.fleet.botsByServer[store.server]?.first { $0.id == store.id }
                    ExpertMark(fleet: store.fleet, server: store.server, expert: bot?.expert,
                               agent: bot?.agent ?? store.entity["agent"].string ?? "claude", size: 46, engineSize: 38)
                } else { Text("#").font(.system(size: 34, weight: .medium)).foregroundStyle(SidebarPalette.soft) }
            }.frame(width: 72, height: 72).contentShape(Circle())
                .overlay(alignment: .bottomTrailing) {
                    if store.owner {
                        MessageGlyph.edit.image(12).frame(width: 25, height: 25).background(SidebarPalette.hover, in: Circle())
                            .overlay(Circle().stroke(ChatColor.background, lineWidth: 2)).offset(x: 4, y: 2)
                    }
                }
        }.buttonStyle(.plain).frame(maxWidth: .infinity).padding(.vertical, 4)
            .accessibilityLabel(store.isBot ? "更换头像" : "更换群组图标")
            .fileImporter(isPresented: $importing, allowedContentTypes: [.image]) { result in
                do {
                    let url = try result.get()
                    let scoped = url.startAccessingSecurityScopedResource()
                    defer { if scoped { url.stopAccessingSecurityScopedResource() } }
                    guard let image = NSImage(contentsOf: url) else { throw CocoaError(.fileReadCorruptFile) }
                    draft.avatar = try avatarDataURL(image)
                } catch { store.error = error.localizedDescription }
            }
    }

    private var commandSummary: String {
        let commands = store.entity["commands"].array
        if commands.isEmpty { return "未配置" }
        let preview = commands.prefix(2).map { "/" + $0.agentName }.joined(separator: " ")
        return commands.count > 2 ? "\(commands.count) 条 · \(preview)" : preview
    }

    @ViewBuilder private var botLinks: some View {
        let bot = store.entity
        let heartbeat = bot["heartbeat"]
        let identity = [bot["expert"]["name"].string ?? bot["expertId"].string ?? bot["engine"].string, bot["cwd"].string]
            .compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
        let runner = heartbeat["enabled"].bool == true ? "每 \(heartbeat["intervalMin"].int ?? 60) 分钟" : "未启用"
        let ops = bot["autoRollover"]["enabled"].bool == true ? "已开启自动滚存" : "手动滚存"
        WorkspaceRows(title: "运行设置", store: store, links: [
            .init(.identity, .spark, identity), .init(.commands, .bolt, commandSummary),
            .init(.runner, .gauge, runner), .init(.ops, .terminal, ops)
        ])
        let tasks = bot["taskCount"].int ?? store.detail["tasks"].array.count
        let triggers = bot["triggerCount"].int ?? store.detail["triggers"].array.count
        let pending = bot["openRequestCount"].int ?? store.detail["requests"].array.filter { $0["state"].string == "open" }.count
        let updated = bot["notebook"]["updatedAt"].double.flatMap { ms -> String? in
            guard ms > 0 else { return nil }
            let formatter = RelativeDateTimeFormatter()
            formatter.locale = Locale(identifier: "zh_CN")
            return formatter.localizedString(for: Date(timeIntervalSince1970: ms / 1000), relativeTo: Date())
        }
        WorkspaceRows(title: "工作与记录", store: store, links: [
            .init(.notebook, .notebook, updated), .init(.routines, .clock, "\(tasks) 个定时任务 · \(triggers) 个事件监听"),
            .init(.requests, .inbox, "\(pending) 个待处理"), .init(.activity, .outline)
        ])
        let names = store.detail["boundFeishuBots"].array.map(\.agentName) + (store.detail["weixinBinding"]["bound"].bool == true ? ["微信 ClawBot"] : [])
        WorkspaceRows(title: "共享与通知", store: store, links: [
            .init(.members, .chat, bot["isShared"].bool == true ? "\(bot["members"].array.count) 位成员" : "个人私有"),
            .init(.memory, .bookmark, names.joined(separator: "、"))
        ])
    }

    @ViewBuilder private var channelLinks: some View {
        let channel = store.entity
        let count = channel["botCount"].int ?? channel["bots"].array.count
        let members = channel["userCount"].int ?? store.detail["members"].array.count
        WorkspaceRows(title: "协作", store: store, links: [
            .init(.bots, .spark, "\(count) 个 Bot"), .init(.members, .chat, "\(members) 位成员"),
            .init(.tasks, .clock), .init(.memory, .notebook)
        ])
        let bound = channel["feishuChatId"].string?.isEmpty == false || channel["feishuBotId"].string?.isEmpty == false
        let feishu: [WorkspaceLink] = !bound && store.detail["feishuBots"].array.isEmpty ? [] : [
            .init(.feishu, .plug, bound ? "已绑定群聊" : "未绑定")
        ]
        WorkspaceRows(title: "规则", store: store, links: [
            .init(.commands, .bolt, commandSummary),
            .init(.rules, .shield, channel["autoRoute"].bool == true ? "自动路由已开启" : "自动路由已关闭"),
            .init(.folders, .folder, channel["cwd"].string ?? "工作区默认目录")
        ] + feishu)
        WorkspaceRows(title: "", store: store, links: [.init(.history, .outline)])
    }
}
