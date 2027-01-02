import Foundation
import LoftKit
import Observation

struct WorkspaceSubject: Hashable {
    enum Kind: String { case bot = "bots", channel = "channels" }
    let server: String
    let kind: Kind
    let id: String
    var convKey: String? = nil
    var isBot: Bool { kind == .bot }
    var subpages: [WorkspacePage] {
        isBot ? [.identity, .commands, .runner, .ops, .notebook, .routines, .requests, .activity, .members, .memory]
              : [.bots, .members, .tasks, .memory, .commands, .rules, .folders, .feishu, .history]
    }
    var path: [String] { [kind.rawValue, id] }
    var actionID: String { "\(server)::\(kind.rawValue)::\(convKey ?? id)" }
}

enum WorkspacePage: String, Identifiable {
    case overview, identity, commands, runner, ops, notebook, routines, requests, activity, memory, members
    case bots, tasks, rules, folders, feishu, history
    var id: String { rawValue }

    func title(bot: Bool) -> String {
        switch self {
        case .overview: bot ? "Bot 信息" : "群组信息"
        case .identity: "引擎与工具"
        case .commands: "快捷指令"
        case .runner: "后台巡检"
        case .ops: "自动化与滚存"
        case .notebook: "工作状态本"
        case .routines: "例行与监听"
        case .requests: "请求"
        case .activity: "活动"
        case .memory: bot ? "通知与记忆" : "状态本与记忆"
        case .members: "共享成员"
        case .bots: "成员 Bot"
        case .tasks: "定时与任务"
        case .rules: "协作规则"
        case .folders: "工作目录"
        case .feishu: "飞书群聊绑定"
        case .history: "会话与历史"
        }
    }
}

struct SettingsDestination: Equatable {
    let server: String
    var page: String? = nil
    var engine: String? = nil
}

@MainActor @Observable
final class WorkspaceSettingsStore {
    let fleet: FleetStore
    let subject: WorkspaceSubject
    let account: String?
    var server: String { subject.server }
    var id: String { subject.id }
    var isBot: Bool { subject.isBot }
    var convKey: String? { subject.convKey ?? entity["defaultConvKey"].string }
    var path: [String] { subject.path }
    var user: PublicUser? { fleet.currentUserByServer[server] }
    var api: LoftAPIClient {
        get throws {
            guard account == user?.id else { throw LoftAPIError.missingCredentials }
            return try fleet.sessionClient(server)
        }
    }
    private(set) var detail: SettingValue = .null
    var entity: SettingValue { detail[isBot ? "bot" : "channel"] }
    var owner: Bool { entity["isOwner"].bool == true }
    private(set) var page: WorkspacePage
    private(set) var revision = 0
    private(set) var busy = false
    private(set) var needsRefresh = false
    private(set) var closed = false
    private(set) var returnTo: WorkspacePage?
    var error: String?
    var notice: String?
    var dirty = false
    var pending: (() -> Void)?

    init(fleet: FleetStore, subject: WorkspaceSubject, page: WorkspacePage = .overview) {
        self.fleet = fleet
        self.subject = subject
        self.account = fleet.currentUserByServer[subject.server]?.id
        self.page = page
    }

    func leave(_ action: @escaping () -> Void) {
        guard !busy else { return }
        if dirty { pending = action } else { action() }
    }

    func go(_ next: WorkspacePage) {
        guard next != page else { return }
        leave { [weak self] in
            guard let self else { return }
            returnTo = next == .overview ? page : nil
            page = next
            if !needsRefresh { error = nil }
            notice = nil
        }
    }

    func close() { leave { [weak self] in self?.closed = true } }

    func openDefaults(engine: String) {
        fleet.settingsDestination = SettingsDestination(server: server, page: "defaults", engine: engine)
    }

    func openSettings(page: String) {
        fleet.settingsDestination = SettingsDestination(server: server, page: page)
    }

    func openConversation(key: String) {
        leave { [weak self] in
            guard let self else { return }
            closed = true
            Task { await fleet.openConversation(serverProfileId: server, convKey: key) }
        }
    }

    @ObservationIgnored private var refreshing = false
    @ObservationIgnored private var arrivals: [LoftWSEvent] = []

    func receiveWork(_ event: LoftWSEvent, server source: String) {
        guard !isBot, server == source, account == user?.id, !closed else { return }
        var fields = detail.object
        switch event {
        case .channelTask(let channel, let task) where channel == id:
            var tasks = detail["tasks"].array
            if let index = tasks.firstIndex(where: { $0.agentID == task.agentID }) { tasks[index] = task }
            else { tasks.insert(task, at: 0); if tasks.count > 40 { tasks.removeLast() } }
            fields["tasks"] = .array(tasks)
        case .channelSchedule(let channel, _, let runs) where channel == id:
            if let runs { fields["delegations"] = .array(runs) }
        default: return
        }
        if refreshing { arrivals.append(event) }
        if detail != .null { detail = .object(fields) }
    }

    func refreshDetail(_ api: LoftAPIClient) async throws {
        refreshing = !isBot
        defer { refreshing = false; arrivals.removeAll() }
        let data = try await api.settings(path, query: isBot ? [] : [.init(name: "topicId", value: "main")])
        try Task.checkCancellation()
        try apply(data, client: api)
        // Do not roll back a task that finished while the detail request was in flight.
        refreshing = false
        for event in arrivals { receiveWork(event, server: server) }
    }

    private func apply(_ data: SettingValue, client: LoftAPIClient) throws {
        guard try api === client else { throw CancellationError() }
        let value = data[isBot ? "bot" : "channel"]
        guard value.agentID == id else { throw LoftAPIError.invalidResponse }
        // Keep the lightweight projections used by sidebar, composer and title bar current without reloading every server.
        let bytes = try JSONEncoder().encode(value)
        if isBot {
            let bot = try JSONDecoder().decode(BotSummary.self, from: bytes)
            if let i = fleet.botsByServer[server]?.firstIndex(where: { $0.id == id }) {
                fleet.botsByServer[server]?[i] = bot
            }
            if let cwd = bot.cwd {
                for i in fleet.conversations.indices where fleet.conversations[i].serverProfileId == server &&
                    fleet.conversations[i].botId == id && fleet.conversations[i].botRole != "thread" && fleet.conversations[i].cwd != cwd {
                    fleet.conversations[i].cwd = cwd
                }
            }
        } else {
            let channel = try JSONDecoder().decode(ChannelSummary.self, from: bytes)
            if let i = fleet.channelsByServer[server]?.firstIndex(where: { $0.id == id }) {
                fleet.channelsByServer[server]?[i] = channel
            }
        }
        detail = data
    }

    func load() async {
        guard !busy else { return }
        busy = true
        error = nil
        defer { busy = false }
        do {
            try await refreshDetail(api)
            if needsRefresh { needsRefresh = false; didSave() }
        } catch { if !Task.isCancelled { self.error = error.localizedDescription } }
    }

    func reload() { Task { await load() } }

    func patch(_ fields: AgentFields, success: String = "已保存") {
        guard owner || (isBot && Set(fields.keys).isSubset(of: ["tools", "notifyPolicy"])) else { return }
        let changedPrimary = isBot && fields["isPrimary"] == .bool(true) && entity["isPrimary"].bool != true
        perform(success, reload: false) { [self] api in
            let result = try await api.settings(path, method: "PATCH", body: fields)
            if isBot {
                var updated = detail.object
                updated["bot"] = result["bot"]
                try apply(.object(updated), client: api)
                if changedPrimary {
                    do {
                        let list = try await api.settings(["bots"])["bots"]
                        let summaries = try JSONDecoder().decode([BotSummary].self, from: JSONEncoder().encode(list))
                        guard try self.api === api else { return }
                        fleet.botsByServer[server] = summaries
                    } catch { self.error = "已保存，主 Bot 列表刷新失败：\(error.localizedDescription)" }
                }
            } else {
                try apply(result, client: api)
            }
            didSave()
        }
    }

    private func didSave() {
        dirty = false
        revision += 1
    }

    func perform(_ success: String, reload: Bool = true, operation: @escaping @MainActor (LoftAPIClient) async throws -> Void) {
        guard !busy else { return }
        busy = true
        error = nil
        notice = nil
        Task {
            defer { busy = false }
            do {
                let client = try api
                try await operation(client)
                guard try api === client else { return }
                if reload && !closed {
                    do { try await refreshDetail(client); didSave() }
                    catch {
                        needsRefresh = true
                        self.error = "操作已完成，重新加载失败：\(error.localizedDescription)"
                        return
                    }
                }
                if !success.isEmpty { notice = success }
            } catch { self.error = error.localizedDescription }
        }
    }

    func remove(leave: Bool) {
        guard leave ? !owner : owner else { return }
        guard let account else { return }
        let endpoint = leave ? path + ["members", account] : path
        perform("", reload: false) { [self] client in
            try await client.settings(endpoint, method: "DELETE")
            guard try api === client else { return }
            closed = true
            if isBot {
                let botKeys = fleet.botsByServer[server]?.first(where: { $0.id == id })?.allConvKeys ?? []
                fleet.botsByServer[server]?.removeAll { $0.id == id }
                await fleet.forgetBotConversations(server: server, keys: botKeys)
            } else {
                fleet.discardChannelHistory(server: server, channel: id)
                fleet.channelsByServer[server]?.removeAll { $0.id == id }
                fleet.closeTab(.channel(serverProfileId: server, channelId: id))
            }
            await fleet.refreshBootstrap(for: server, api: client)
        }
    }
}
