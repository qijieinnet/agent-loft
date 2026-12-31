import LoftKit
import SwiftUI

struct HandoffChoice: Identifiable {
    let id, name, engine: String
    let icon: String?

    static func choices(agents: [AgentDescriptor], experts: [BotExpertBadge], order: [String]) -> [Self] {
        let enabled = agents.filter(\.enabled)
        let usable = enabled.filter { $0.available != false }
        let engines = usable.isEmpty ? enabled : usable
        var result = engines.filter { $0.allowed != false }.map {
            Self(id: $0.id, name: $0.label, engine: $0.id, icon: nil)
        }
        for expert in experts {
            guard let id = expert.id, let name = expert.name, let engine = expert.engine,
                  engines.contains(where: { $0.id == engine }) else { continue }
            result.append(Self(id: id, name: name, engine: engine, icon: expert.icon))
        }
        return result.sorted { (order.firstIndex(of: $0.id) ?? .max) < (order.firstIndex(of: $1.id) ?? .max) }
    }
}

struct SessionPermissions {
    let files, terminal, workspace, botSessions, feishu, history: Bool
    init(fleetUser: PublicUser?, remote: SidebarRemoteAccess?, conv: ConversationSummary,
         info: BootstrapConversationDTO?, hasFeishu: Bool) {
        files = fleetUser?.files == true
        workspace = files && (conv.botId == nil || conv.botRole == "thread")
        terminal = remote?.terminal?.allowed == true && conv.cwd?.isEmpty == false && info?.hidden != true
        botSessions = conv.botId != nil && conv.botRole != "analysis" && conv.botRole != "delegation"
        feishu = conv.channel == "web" && hasFeishu
        history = (conv.channel == "feishu" || conv.channel == "weixin") && conv.channelId != nil
    }
}

enum ConversationPanel: String, Identifiable {
    case settings = "Bot 设置", knowledge = "Bot 状态本与记忆", terminal = "打开终端", schedule = "定时发送"
    case archive = "已归档窗口", history = "历史会话", feishu = "在飞书继续", task = "编辑定时任务", files = "文件"
    var id: String { rawValue }
}

struct ConversationActions: View {
    let fleet: FleetStore
    let conv: ConversationSummary
    let bot: BotSummary?
    let detached: Bool
    @ViewState private var panel: ConversationPanel? = nil
    @ViewState private var worktree = false
    @ViewState private var renaming = false
    @ViewState private var newTitle = ""
    @ViewState private var deleting = false
    @ViewState private var rollover = false
    @ViewState private var pending: HandoffChoice? = nil
    @ViewState private var taskId = ""
    @ViewState private var busy = false
    @ViewState private var notice: String? = nil

    private var server: String { conv.serverProfileId }
    private var info: BootstrapConversationDTO? { fleet.sessionInfo[conv.id] }
    private var permissions: SessionPermissions {
        SessionPermissions(fleetUser: fleet.currentUserByServer[server], remote: fleet.sidebarRemoteByServer[server],
                           conv: conv, info: info, hasFeishu: fleet.feishuBotsByServer[server]?.isEmpty == false)
    }

    var body: some View {
        if permissions.workspace {
            ChatIcon("sidebar.right", "文件", size: 30, action: toggleFiles)
        }
        SessionMenu {
            botActions
            commonActions
            conversationActions
        }
        .disabled(busy)
        .task(id: bot?.cwd) {
            worktree = false
            guard permissions.files, permissions.botSessions, let path = bot?.cwd, !path.isEmpty else { return }
            let allowed = try? await fleet.sessionClient(server).worktreeEligible(cwd: path)
            if !Task.isCancelled { worktree = allowed == true }
        }
        .sheet(item: $panel) { item in
            switch item {
            case .settings: AdminCenterSheet(serverProfileId: server, initialBotId: bot?.id, fleet: fleet)
            case .knowledge:
                if let bot { BotKnowledgeSheet(fleet: fleet, serverProfileId: server, bot: bot, convKey: conv.key) }
            case .files:
                SessionFiles(fleet: fleet, conv: conv)
            case .terminal: TerminalSheetView(fleet: fleet, serverProfileId: server, defaultCwd: conv.cwd)
            case .schedule: ScheduleSheet(fleet: fleet, conv: conv)
            case .task: EditSessionTask(fleet: fleet, server: server, id: taskId)
            default: SessionPicker(fleet: fleet, conv: conv, panel: item)
            }
        }
        .alert("重命名会话", isPresented: $renaming) {
            TextField("名称", text: $newTitle)
            Button("取消", role: .cancel) {}
            Button("保存") {
                let name = newTitle.trimmingCharacters(in: .whitespacesAndNewlines)
                Task { await fleet.renameConversation(conv, title: name) }
            }.disabled(newTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
        .alert("删除「\(conv.title)」？", isPresented: $deleting) {
            Button("取消", role: .cancel) {}
            Button("删除", role: .destructive) { Task { await fleet.deleteConversation(conv) } }
        }
        .alert("开启新话题？", isPresented: $rollover) {
            Button("取消", role: .cancel) {}
            Button("开启") {
                guard let bot else { return }
                perform { api in
                    let result = try await api.rolloverBotConversation(botId: bot.id, convKey: conv.key)
                    if !result.rolled { notice = "当前没有需要滚存的上下文。" }
                    await fleet.syncConversationDelta(serverProfileId: server, convKey: conv.key)
                }
            }
        }
        .alert("停止并交接给 \(pending?.name ?? "")？", isPresented: Binding(get: { pending != nil }, set: { if !$0 { pending = nil } }),
               presenting: pending) { choice in
            Button("取消", role: .cancel) {}
            Button("停止并交接", role: .destructive) { handoff(choice, worktree: false, stop: true) }
        } message: { _ in Text("交接前会停止当前回复和排队中的消息。") }
        .alert(notice ?? "", isPresented: Binding(get: { notice != nil }, set: { if !$0 { notice = nil } })) { Button("好") {} }
    }

    @ViewBuilder private var botActions: some View {
        if let bot {
            if permissions.botSessions {
                Button("新建并行窗口", systemImage: "plus") { thread(bot, isolated: false) }
                if worktree && permissions.files {
                    Button("新建隔离分支窗口", systemImage: "arrow.triangle.branch") { thread(bot, isolated: true) }
                }
                if let n = bot.archivedThreadCount, n > 0 {
                    Button("已归档窗口（\(n)）", systemImage: "clock") { panel = .archive }
                }
                Divider()
            }
            Button(bot.unavailable == nil ? "Bot 设置" : "Bot 设置（需修复）", systemImage: "gearshape") { panel = .settings }
            if permissions.botSessions {
                Button("开启新话题", systemImage: "arrow.clockwise") { rollover = true }
            }
            Button("Bot 状态本与记忆", systemImage: "book.closed") { panel = .knowledge }
            Divider()
        }
    }

    @ViewBuilder private var commonActions: some View {
        if permissions.history {
            Button("历史会话", systemImage: "clock.arrow.circlepath") { panel = .history }
            Divider()
        }
        if permissions.workspace { Button("文件", systemImage: "sidebar.right") { toggleFiles() } }
        if permissions.terminal { Button("打开终端", systemImage: "terminal") { panel = .terminal } }
        Button("定时发送", systemImage: "clock") {
            if fleet.stagedUploadsByConv[conv.id]?.isEmpty == false {
                notice = "定时发送仅支持文字，请先移除附件。"
            } else { panel = .schedule }
        }
        Button(fleet.voiceCall.isActive ? "挂断语音通话" : "原生语音通话", systemImage: fleet.voiceCall.isActive ? "phone.down" : "phone") {
            Task {
                if fleet.voiceCall.isActive { await fleet.stopVoiceCall() }
                else { await fleet.startVoiceCall(for: conv) }
            }
        }
    }

    @ViewBuilder private var conversationActions: some View {
        if conv.botId == nil {
            Divider()
            taskActions
            Button("分叉", systemImage: "arrow.triangle.branch") { Task { await fleet.forkConversation(conv) } }
            handoffs
            Button("重命名", systemImage: "pencil") { newTitle = conv.title; renaming = true }
        }
        if permissions.feishu { Button("在飞书继续", systemImage: "paperplane") { panel = .feishu } }
        if conv.botId == nil && conv.channel == "web" {
            Button("删除", systemImage: "trash", role: .destructive) { deleting = true }
        }
    }

    @ViewBuilder private var taskActions: some View {
        let tasks = info?.tasks ?? []
        if tasks.count == 1, let task = tasks.first { taskButtons(task) }
        else if tasks.count > 1 {
            Menu("定时任务（\(tasks.count) 个）", systemImage: "clock") {
                ForEach(tasks) { task in Menu(task.displayTitle) { taskButtons(task) } }
            }
        }
    }

    @ViewBuilder private func taskButtons(_ task: ScheduledTaskItem) -> some View {
        Button("编辑定时任务", systemImage: "pencil") { taskId = task.id; panel = .task }
        Button("立即运行", systemImage: "play") {
            perform { api in try await api.runTaskNow(id: task.id); notice = "已提交运行「\(task.displayTitle)」" }
        }
    }

    @ViewBuilder private var handoffs: some View {
        let all = HandoffChoice.choices(agents: fleet.agentsByServer[server] ?? [],
                                        experts: fleet.expertsByServer[server] ?? [], order: fleet.expertOrderByServer[server] ?? [])
        let others = all.filter { $0.id != (info?.expert?.id ?? conv.agent) }
        if !others.isEmpty {
            Menu("交接给", systemImage: "arrow.right") { destinations(others, isolated: false) }
                .disabled(info?.canHandoff != true)
        }
        if permissions.files && conv.channel == "web" && !all.isEmpty {
            Menu("交接到隔离工作树", systemImage: "arrow.triangle.branch") { destinations(all, isolated: true) }
                .disabled(info?.canHandoff != true)
        }
    }

    private func destinations(_ choices: [HandoffChoice], isolated: Bool) -> some View {
        ForEach(choices) { choice in
            Button {
                if conv.busy && !isolated { pending = choice }
                else { handoff(choice, worktree: isolated, stop: false) }
            } label: {
                Label { Text(choice.name) } icon: {
                    if let icon = choice.icon, !icon.isEmpty { Text(icon) }
                    else { EngineBrandIcon(agent: choice.engine, size: 16) }
                }
            }
        }
    }

    private func handoff(_ choice: HandoffChoice, worktree: Bool, stop: Bool) {
        perform { api in
            let dto = try await api.handoff(key: conv.key, expert: choice.id, stop: stop, worktree: worktree)
            await fleet.openSession(dto, server: server)
        }
    }

    private func thread(_ bot: BotSummary, isolated: Bool) {
        perform { api in
            let result = try await api.openThread(bot: bot.id, worktree: isolated)
            await fleet.openThread(result, server: server)
        }
    }

    private func perform(_ action: @escaping @MainActor (LoftAPIClient) async throws -> Void) {
        busy = true
        Task {
            defer { busy = false }
            do { try await action(fleet.sessionClient(server)) }
            catch { notice = error.localizedDescription }
        }
    }

    private func toggleFiles() {
        if detached { panel = .files } else { fleet.inspectorVisible.toggle() }
    }
}

extension FleetStore {
    func openThread(_ result: ThreadResponse, server: String) async {
        if let i = botsByServer[server]?.firstIndex(where: { $0.id == result.bot.id }) {
            botsByServer[server]?[i] = result.bot
        }
        await openSession(result.info, server: server)
    }
}

private struct SessionFiles: View {
    @Environment(\.dismiss) private var dismiss
    let fleet: FleetStore
    let conv: ConversationSummary
    var body: some View {
        VStack {
            HStack { Text(conv.title).lineLimit(1); Spacer(); Button("关闭") { dismiss() }.keyboardShortcut(.cancelAction) }.padding()
            WorkspaceInspectorView(fleet: fleet, windowConversation: conv)
        }.frame(width: 420, height: 480)
    }
}
