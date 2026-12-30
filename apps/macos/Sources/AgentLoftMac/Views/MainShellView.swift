import AppKit
import LoftKit
import SwiftUI
import UniformTypeIdentifiers

struct MainShellView: View {
    @Bindable var fleet: FleetStore
    @ViewState private var showTerminalSheet = false
    @ViewState private var showDesktopSheet = false
    @ViewState private var showMemosSheet = false
    @ViewState private var showTasksMemorySheet = false
    @ViewState private var showBotKnowledgeSheet = false

    var body: some View {
        NavigationSplitView {
            SidebarView(fleet: fleet)
                .navigationSplitViewColumnWidth(min: 240, ideal: 274, max: 350)
        } detail: {
            VStack(spacing: 0) {
                if let err = fleet.lastActionError {
                    HStack(spacing: 8) {
                        Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.red).font(.caption)
                        Text(err).font(.caption).lineLimit(2)
                        Spacer()
                        Button {
                            fleet.lastActionError = nil
                        } label: {
                            Image(systemName: "xmark.circle.fill").font(.caption)
                        }
                        .buttonStyle(.plain)
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 6)
                    .background(Color.red.opacity(0.1))
                    Divider()
                }
                if !fleet.openTabs.isEmpty {
                    SessionTabStrip(fleet: fleet)
                    Divider()
                }
                if fleet.voiceCall.isActive {
                    HStack(spacing: 10) {
                        Image(systemName: "waveform.circle.fill")
                            .foregroundStyle(.green)
                        Text(fleet.voiceCall.liveTranscript.isEmpty ? fleet.voiceCall.statusText : fleet.voiceCall.liveTranscript)
                            .font(.caption)
                            .lineLimit(1)
                        Spacer()
                        Button(fleet.voiceCall.isMuted ? "取消静音" : "静音") {
                            fleet.voiceCall.toggleMute()
                        }
                        .controlSize(.small)
                        Button("挂断") {
                            Task { await fleet.stopVoiceCall() }
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(.red)
                        .controlSize(.small)
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 6)
                    .background(Color.green.opacity(0.12))
                    Divider()
                }
                if let activeChannel = fleet.activeChannel {
                    ChannelDetailView(
                        serverProfileId: activeChannel.serverProfileId,
                        channel: activeChannel.channel,
                        fleet: fleet
                    )
                } else if let conv = fleet.activeConversation {
                    ConversationDetailView(fleet: fleet, conversation: conv)
                } else {
                    EmptyCanvasView(fleet: fleet)
                }
            }
            .inspector(isPresented: $fleet.inspectorVisible) {
                WorkspaceInspectorView(fleet: fleet)
                    .inspectorColumnWidth(min: 260, ideal: 300, max: 380)
            }
        }
        .toolbar {
            ToolbarItemGroup(placement: .primaryAction) {
                if fleet.totalPendingApprovals > 0 {
                    HStack(spacing: 4) {
                        Image(systemName: "hand.raised.fill")
                            .foregroundStyle(.orange)
                        Text("\(fleet.totalPendingApprovals)")
                            .font(.caption.monospacedDigit().weight(.semibold))
                    }
                    .padding(.horizontal, 8)
                    .padding(.vertical, 4)
                    .background(Capsule().fill(Color.orange.opacity(0.14)))
                }

                Button {
                    fleet.showNewConversationSheet = true
                } label: {
                    Label("新建会话", systemImage: "square.and.pencil")
                }
                .help("新建项目或专家会话")

                Button {
                    fleet.showCommandPalette = true
                } label: {
                    Label("快速跳转", systemImage: "command")
                }
                .help("全局快速跳转与命令面板（⌘K）")

                Button {
                    showMemosSheet = true
                } label: {
                    Label("备忘录", systemImage: "note.text")
                }
                .help("打开原生备忘录工作台")
                .disabled(activeServerIdForTerminal == nil)

                Button {
                    fleet.showLibrarySheet = true
                } label: {
                    Label("资料库", systemImage: "photo.on.rectangle.angled")
                }
                .help("浏览图片相册与历史文件（⌘⇧L）")
                .disabled(activeServerIdForTerminal == nil)

                Button {
                    showTasksMemorySheet = true
                } label: {
                    Label("任务与记忆", systemImage: "brain")
                }
                .help("管理定时任务与长期记忆")
                .disabled(activeServerIdForTerminal == nil)

                if let conv = fleet.activeConversation {
                    Button {
                        Task {
                            if fleet.voiceCall.isActive {
                                await fleet.stopVoiceCall()
                            } else {
                                await fleet.startVoiceCall(for: conv)
                            }
                        }
                    } label: {
                        Label("语音通话", systemImage: fleet.voiceCall.isActive ? "phone.down.fill" : "phone")
                    }
                    .tint(fleet.voiceCall.isActive ? .red : nil)
                    .help("原生 24kHz 实时语音通话")
                }

                if let activeBot = activeBotForConversation {
                    Button {
                        showBotKnowledgeSheet = true
                    } label: {
                        Label("Bot 状态本", systemImage: "book.closed")
                    }
                    .help("管理 \(activeBot.bot.name) 的工作状态本、记忆与上下文滚存")
                }

                Button {
                    showTerminalSheet = true
                } label: {
                    Label("终端", systemImage: "terminal")
                }
                .help("打开当前服务器的交互式原生终端")
                .disabled(activeServerIdForTerminal == nil)

                Button {
                    showDesktopSheet = true
                } label: {
                    Label("远程桌面", systemImage: "display")
                }
                .help("原生 RFB 远程桌面控制（零 WebView）")
                .disabled(activeServerIdForTerminal == nil)

                Button {
                    fleet.openQuickAsk()
                } label: {
                    Label("快速提问", systemImage: "bolt.circle")
                }
                .help("轻量级快速提问浮窗（⌘⇧Q）")
                .disabled(activeServerIdForTerminal == nil)

                Button {
                    fleet.showAdminCenterSheet = true
                } label: {
                    Label("管理中心", systemImage: "slider.horizontal.3")
                }
                .help("管理 Bots、Skills、MCP 与服务端状态（⌘⇧M）")
                .disabled(activeServerIdForTerminal == nil)

                Button {
                    fleet.editingServerProfile = nil
                    fleet.showAddServerSheet = true
                } label: {
                    Label("添加服务器", systemImage: "plus.circle")
                }
                .help("添加或配置服务器多地址")

                Button {
                    fleet.inspectorVisible.toggle()
                } label: {
                    Label("工作区", systemImage: "sidebar.right")
                }
                .help("展开文件、Git Diff 与网络路由面板")
            }
        }
        .sheet(isPresented: $fleet.showAddServerSheet, onDismiss: {
            fleet.editingServerProfile = nil
        }) {
            AddServerSheet(fleet: fleet, editingProfile: fleet.editingServerProfile)
        }
        .sheet(isPresented: $fleet.showLocalSetupSheet) {
            LocalServerSetupSheet(fleet: fleet)
        }
        .sheet(isPresented: $fleet.showLegacyImportSheet) {
            LegacyDesktopImportSheet(fleet: fleet)
        }
        .sheet(item: $fleet.pendingGatewayLogin) { pending in
            GatewayLoginSheet(
                serverName: pending.profile.name,
                serverIcon: pending.profile.icon,
                startURL: pending.startURL,
                trustedCertPins: pending.profile.trustedTLSCertFingerprints,
                onUseServiceToken: {
                    fleet.editingServerProfile = pending.profile
                    fleet.showAddServerSheet = true
                },
                onCookiesCaptured: { cookies in
                    Task { await fleet.applyGatewayCookies(cookies, for: pending.profile) }
                }
            )
        }
        .sheet(item: $fleet.pendingServerUpgradeProfile) { profile in
            LegacyServerUpgradeSheet(fleet: fleet, profile: profile)
        }
        .sheet(isPresented: $fleet.showNewConversationSheet) {
            NewConversationSheet(fleet: fleet)
        }
        .sheet(isPresented: $fleet.showCommandPalette) {
            CommandPaletteSheet(
                fleet: fleet,
                onOpenMemos: { showMemosSheet = true },
                onOpenTerminal: { showTerminalSheet = true },
                onOpenDesktop: { showDesktopSheet = true },
                onOpenTasksMemory: { showTasksMemorySheet = true }
            )
        }
        .sheet(isPresented: $showDesktopSheet) {
            if let srvId = activeServerIdForTerminal {
                RemoteDesktopSheet(fleet: fleet, serverProfileId: srvId)
            }
        }
        .sheet(isPresented: $fleet.showQuickAskSheet) {
            QuickAskSheet(fleet: fleet)
        }
        .sheet(isPresented: $fleet.showAdminCenterSheet) {
            if let srvId = activeServerIdForTerminal {
                AdminCenterSheet(serverProfileId: srvId, fleet: fleet)
            }
        }
        .sheet(isPresented: $fleet.showLibrarySheet) {
            if let srvId = activeServerIdForTerminal {
                LibrarySheet(serverProfileId: srvId, fleet: fleet)
            }
        }
        .sheet(isPresented: $showBotKnowledgeSheet) {
            if let active = activeBotForConversation {
                BotKnowledgeSheet(fleet: fleet, serverProfileId: active.serverProfileId, bot: active.bot, convKey: active.convKey)
            }
        }
        .sheet(isPresented: $fleet.showCreateBotSheet) {
            CreateBotSheet(fleet: fleet)
        }
        .sheet(isPresented: $fleet.showCreateChannelSheet) {
            CreateChannelSheet(fleet: fleet)
        }
        .sheet(isPresented: $showMemosSheet) {
            if let srvId = activeServerIdForTerminal {
                MemosWorkbenchView(fleet: fleet, serverProfileId: srvId)
            }
        }
        .sheet(isPresented: $showTasksMemorySheet) {
            if let srvId = activeServerIdForTerminal {
                TasksMemorySheet(fleet: fleet, serverProfileId: srvId)
            }
        }
        .sheet(isPresented: $showTerminalSheet) {
            if let srvId = activeServerIdForTerminal {
                TerminalSheetView(fleet: fleet, serverProfileId: srvId, defaultCwd: fleet.activeConversation?.cwd)
            }
        }
        .alert(
            "确认信任自签名 TLS 证书",
            isPresented: Binding(
                get: { fleet.pendingTLSTrustPrompt != nil },
                set: { if !$0 { fleet.pendingTLSTrustPrompt = nil } }
            ),
            presenting: fleet.pendingTLSTrustPrompt
        ) { prompt in
            Button("取消", role: .cancel) { fleet.pendingTLSTrustPrompt = nil }
            Button("信任此指纹并重连") {
                Task { await fleet.trustObservedTLSCertificate(prompt) }
            }
        } message: { prompt in
            Text("服务器「\(prompt.serverName)」(\(prompt.host)) 返回了未受系统信任的 TLS 证书。\nSHA-256 指纹：\n\(prompt.fingerprint)")
        }
    }

    private var activeServerIdForTerminal: String? {
        fleet.activeTab?.serverProfileId ?? fleet.selectedServerFilterId ?? fleet.profiles.first?.id
    }

    private var activeBotForConversation: (serverProfileId: String, bot: BotSummary, convKey: String)? {
        guard let conv = fleet.activeConversation, let botId = conv.botId,
              let bot = fleet.botsByServer[conv.serverProfileId]?.first(where: { $0.id == botId }) else {
            return nil
        }
        return (conv.serverProfileId, bot, conv.key)
    }
}

private struct SidebarView: View {
    @Bindable var fleet: FleetStore
    @Environment(\.openWindow) private var openWindow
    @ViewState private var renamingConv: ConversationSummary? = nil
    @ViewState private var renameText: String = ""

    private var groupedConversationsByDir: [(dirName: String, items: [ConversationSummary])] {
        let grouped = Dictionary(grouping: fleet.filteredConversations) { conv -> String in
            guard let cwd = conv.cwd, !cwd.isEmpty else { return "常规会话" }
            let base = (cwd as NSString).lastPathComponent
            return base.isEmpty ? cwd : base
        }
        return grouped
            .map { (dirName: $0.key, items: $0.value) }
            .sorted { lhs, rhs in
                (lhs.items.first?.updatedAt ?? 0) > (rhs.items.first?.updatedAt ?? 0)
            }
    }

    var body: some View {
        VStack(spacing: 0) {
            // Compact federated server switcher capsules
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    ServerFilterPill(
                        title: "全部",
                        icon: "square.stack.3d.up",
                        dotColor: fleet.connectedCount > 0 ? .green : .secondary,
                        selected: fleet.selectedServerFilterId == nil
                    ) {
                        fleet.selectedServerFilterId = nil
                    }

                    ForEach(fleet.profiles) { profile in
                        ServerFilterPill(
                            title: profile.name,
                            emoji: profile.icon,
                            dotColor: statusColor(fleet.statuses[profile.id]),
                            selected: fleet.selectedServerFilterId == profile.id
                        ) {
                            fleet.selectedServerFilterId = profile.id
                        }
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
            }

            HStack(spacing: 6) {
                Image(systemName: "magnifyingglass")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                TextField("搜索 Bot、群组或会话", text: $fleet.sidebarSearch)
                    .textFieldStyle(.plain)
                    .font(.callout)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(RoundedRectangle(cornerRadius: 8).fill(Color.primary.opacity(0.05)))
            .padding(.horizontal, 10)
            .padding(.bottom, 8)

            Divider()

            List {
                if !fleet.filteredBots.isEmpty {
                    Section("Bots") {
                        ForEach(fleet.filteredBots, id: \.bot.id) { item in
                            VStack(alignment: .leading, spacing: 2) {
                                Button {
                                    if let key = item.bot.primaryConvKey {
                                        Task { await fleet.openConversation(serverProfileId: item.serverProfileId, convKey: key) }
                                    }
                                } label: {
                                    HStack(spacing: 8) {
                                        Text(item.bot.displayEmoji).font(.callout)
                                        Text(item.bot.name)
                                            .font(.system(size: 13, weight: .medium))
                                            .lineLimit(1)
                                        Spacer()
                                        if item.bot.busy == true {
                                            ProgressView().controlSize(.mini)
                                        }
                                        if let pending = item.bot.pending, pending > 0 {
                                            Text("\(pending)")
                                                .font(.caption2.monospacedDigit().weight(.semibold))
                                                .padding(.horizontal, 6)
                                                .padding(.vertical, 1)
                                                .background(Capsule().fill(Color.orange))
                                                .foregroundStyle(.white)
                                        }
                                    }
                                    .padding(.vertical, 2)
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)

                                if let threads = item.bot.threads, threads.count > 1 {
                                    ForEach(threads.prefix(4)) { thread in
                                        Button {
                                            Task { await fleet.openConversation(serverProfileId: item.serverProfileId, convKey: thread.key) }
                                        } label: {
                                            HStack(spacing: 5) {
                                                Circle()
                                                    .fill(thread.busy == true ? Color.orange : (thread.unread == true ? Color.accentColor : Color.secondary.opacity(0.35)))
                                                    .frame(width: 5, height: 5)
                                                Text(thread.title?.isEmpty == false ? thread.title! : thread.key)
                                                    .font(.caption)
                                                    .foregroundStyle(.secondary)
                                                    .lineLimit(1)
                                                Spacer()
                                            }
                                            .padding(.leading, 22)
                                            .padding(.vertical, 1)
                                            .contentShape(Rectangle())
                                        }
                                        .buttonStyle(.plain)
                                    }
                                }
                            }
                        }
                    }
                }

                if !fleet.filteredChannels.isEmpty {
                    Section("群组") {
                        ForEach(fleet.filteredChannels, id: \.channel.id) { item in
                            Button {
                                Task { await fleet.openChannel(serverProfileId: item.serverProfileId, channelId: item.channel.id) }
                            } label: {
                                HStack(spacing: 8) {
                                    Text(item.channel.displayIcon).font(.callout)
                                    Text(item.channel.displayTitle)
                                        .font(.system(size: 13, weight: .medium))
                                        .lineLimit(1)
                                    Spacer()
                                    if item.channel.busy == true {
                                        ProgressView().controlSize(.mini)
                                    }
                                    if let unread = item.channel.unreadCount, unread > 0 {
                                        Text("\(unread)")
                                            .font(.caption2.monospacedDigit().weight(.semibold))
                                            .padding(.horizontal, 6)
                                            .padding(.vertical, 1)
                                            .background(Capsule().fill(Color.accentColor))
                                            .foregroundStyle(.white)
                                    }
                                }
                                .padding(.vertical, 2)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .contextMenu {
                                Button("在独立新窗口打开") {
                                    Task { await fleet.openChannel(serverProfileId: item.serverProfileId, channelId: item.channel.id) }
                                    openWindow(id: "detached-workspace", value: DetachedWindowTarget(kind: "channel", serverProfileId: item.serverProfileId, targetId: item.channel.id))
                                }
                            }
                        }
                    }
                }

                ForEach(groupedConversationsByDir, id: \.dirName) { group in
                    Section(group.dirName) {
                        ForEach(group.items) { conv in
                            let selected = fleet.activeTab == .conversation(serverProfileId: conv.serverProfileId, convKey: conv.key)
                            Button {
                                Task { await fleet.openConversation(serverProfileId: conv.serverProfileId, convKey: conv.key) }
                            } label: {
                                ConversationRow(
                                    conv: conv,
                                    serverName: fleet.profiles.first(where: { $0.id == conv.serverProfileId })?.name,
                                    selected: selected
                                )
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .contextMenu {
                                Button("在独立新窗口打开") {
                                    Task { await fleet.openConversation(serverProfileId: conv.serverProfileId, convKey: conv.key) }
                                    openWindow(id: "detached-workspace", value: DetachedWindowTarget(kind: "conversation", serverProfileId: conv.serverProfileId, targetId: conv.key))
                                }
                                Divider()
                                Button("重命名…") {
                                    renamingConv = conv
                                    renameText = conv.title
                                }
                                Button("分叉为新会话") {
                                    Task { await fleet.forkConversation(conv) }
                                }
                                if let cwd = conv.cwd, !cwd.isEmpty {
                                    Button("复制项目路径") {
                                        NSPasteboard.general.clearContents()
                                        NSPasteboard.general.setString(cwd, forType: .string)
                                    }
                                }
                                if conv.busy {
                                    Button("停止执行") {
                                        Task { await fleet.stopConversation(conv) }
                                    }
                                }
                                Divider()
                                Button("删除会话", role: .destructive) {
                                    Task { await fleet.deleteConversation(conv) }
                                }
                            }
                        }
                    }
                }
            }
            .listStyle(.sidebar)
            .alert("重命名会话", isPresented: Binding(
                get: { renamingConv != nil },
                set: { if !$0 { renamingConv = nil } }
            )) {
                TextField("会话标题", text: $renameText)
                Button("取消", role: .cancel) { renamingConv = nil }
                Button("保存") {
                    if let target = renamingConv {
                        let newTitle = renameText.trimmingCharacters(in: .whitespacesAndNewlines)
                        if !newTitle.isEmpty {
                            Task { await fleet.renameConversation(target, title: newTitle) }
                        }
                    }
                    renamingConv = nil
                }
            }
        }
    }

    private func statusColor(_ status: ServerConnectionStatus?) -> Color {
        switch status {
        case .connected: return .green
        case .probing, .connecting, .setupRequired, .serverUpgradeRequired: return .orange
        case .authRequired, .gatewayAuthRequired: return .yellow
        case .error: return .red
        case .offline, .none: return .secondary
        }
    }
}

private struct ServerFilterPill: View {
    let title: String
    var icon: String? = nil
    var emoji: String? = nil
    let dotColor: Color
    let selected: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 5) {
                Circle()
                    .fill(dotColor)
                    .frame(width: 6, height: 6)
                if let emoji, !emoji.isEmpty {
                    Text(emoji).font(.caption)
                } else if let icon {
                    Image(systemName: icon).font(.caption2)
                }
                Text(title)
                    .font(.caption.weight(selected ? .semibold : .regular))
                    .lineLimit(1)
            }
            .padding(.horizontal, 9)
            .padding(.vertical, 5)
            .background(
                Capsule()
                    .fill(selected ? Color.accentColor.opacity(0.18) : Color.secondary.opacity(0.1))
            )
            .overlay(
                Capsule()
                    .strokeBorder(selected ? Color.accentColor.opacity(0.5) : .clear, lineWidth: 1)
            )
        }
        .buttonStyle(.plain)
    }
}

private struct ConversationRow: View {
    let conv: ConversationSummary
    let serverName: String?
    let selected: Bool

    var body: some View {
        HStack(spacing: 8) {
            Circle()
                .fill(conv.busy ? Color.orange : Color.accentColor.opacity(0.6))
                .frame(width: 7, height: 7)
            VStack(alignment: .leading, spacing: 2) {
                Text(conv.title)
                    .font(.system(size: 13, weight: selected ? .semibold : .medium))
                    .lineLimit(1)
                HStack(spacing: 6) {
                    if let serverName {
                        Text(serverName)
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                    Text(conv.model ?? conv.agent)
                        .font(.caption2)
                        .foregroundStyle(.tertiary)
                        .lineLimit(1)
                }
            }
            Spacer(minLength: 4)
            if conv.unreadCount > 0 {
                Text("\(conv.unreadCount)")
                    .font(.caption2.monospacedDigit().weight(.semibold))
                    .padding(.horizontal, 6)
                    .padding(.vertical, 1)
                    .background(Capsule().fill(Color.accentColor))
                    .foregroundStyle(.white)
            }
        }
        .padding(.horizontal, 6)
        .padding(.vertical, 4)
        .background(
            RoundedRectangle(cornerRadius: 6)
                .fill(selected ? Color.accentColor.opacity(0.14) : Color.clear)
        )
    }
}

private struct SessionTabStrip: View {
    @Bindable var fleet: FleetStore
    @Environment(\.openWindow) private var openWindow

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 4) {
                ForEach(fleet.openTabs) { tab in
                    let active = tab == fleet.activeTab
                    HStack(spacing: 6) {
                        Circle()
                            .fill(fleet.tabIsBusy(tab) ? Color.orange : (active ? Color.accentColor : Color.secondary.opacity(0.4)))
                            .frame(width: 6, height: 6)
                        Text(fleet.tabTitle(for: tab))
                            .font(.caption.weight(active ? .semibold : .regular))
                            .lineLimit(1)
                        Button {
                            fleet.closeTab(tab)
                        } label: {
                            Image(systemName: "xmark")
                                .font(.system(size: 9, weight: .semibold))
                                .foregroundStyle(.secondary)
                        }
                        .buttonStyle(.plain)
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 5)
                    .background(
                        RoundedRectangle(cornerRadius: 7)
                            .fill(active ? Color.accentColor.opacity(0.14) : Color.clear)
                    )
                    .onTapGesture {
                        fleet.activeTab = tab
                    }
                    .contextMenu {
                        Button("在独立新窗口打开") {
                            switch tab {
                            case .conversation(let srv, let key):
                                openWindow(id: "detached-workspace", value: DetachedWindowTarget(kind: "conversation", serverProfileId: srv, targetId: key))
                            case .channel(let srv, let chId):
                                openWindow(id: "detached-workspace", value: DetachedWindowTarget(kind: "channel", serverProfileId: srv, targetId: chId))
                            }
                        }
                        Button("关闭标签") {
                            fleet.closeTab(tab)
                        }
                    }
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
        }
        .background(.bar)
    }
}

struct ConversationDetailView: View {
    @Bindable var fleet: FleetStore
    let conversation: ConversationSummary
    @ViewState private var showModelPopover = false
    @ViewState private var showFileImporter = false
    @ViewState private var showSchedulePopover = false
    @ViewState private var scheduleDate: Date = Date().addingTimeInterval(600)
    @ViewState private var isDropTargeted = false

    private static let builtinSlashCommands: [CustomSlashCommand] = [
        CustomSlashCommand(name: "new", description: "开启新会话"),
        CustomSlashCommand(name: "compact", description: "压缩上下文"),
        CustomSlashCommand(name: "status", description: "查看会话状态"),
        CustomSlashCommand(name: "fork", description: "分叉当前会话"),
        CustomSlashCommand(name: "stop", description: "停止当前回复")
    ]

    private var draftBinding: Binding<String> {
        Binding(
            get: { fleet.draftTextByConv[conversation.id] ?? "" },
            set: { fleet.draftTextByConv[conversation.id] = $0 }
        )
    }

    private var matchingSlashCommands: [CustomSlashCommand] {
        let text = fleet.draftTextByConv[conversation.id] ?? ""
        guard text.hasPrefix("/"), !text.contains("\n") else { return [] }
        let query = String(text.dropFirst()).lowercased()
        var pool = Self.builtinSlashCommands
        if let botId = conversation.botId,
           let custom = fleet.botsByServer[conversation.serverProfileId]?.first(where: { $0.id == botId })?.commands {
            pool = custom + pool
        }
        return pool.filter { query.isEmpty || $0.name.lowercased().hasPrefix(query) }
    }

    var body: some View {
        let pending = fleet.pendingInteractionsForConversation(serverProfileId: conversation.serverProfileId, convKey: conversation.key)
        let staged = fleet.stagedUploadsByConv[conversation.id] ?? []

        VStack(spacing: 0) {
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 12) {
                        ForEach(fleet.activeMessages) { message in
                            MessageBubbleView(
                                serverProfileId: conversation.serverProfileId,
                                message: message,
                                fleet: fleet
                            )
                            .id(message.id)
                        }
                        if let status = fleet.liveStatusByConv[conversation.id], !status.isEmpty {
                            HStack(spacing: 6) {
                                ProgressView().controlSize(.mini)
                                Text(status).font(.caption).foregroundStyle(.secondary)
                            }
                            .padding(.horizontal, 4)
                        }
                    }
                    .padding(16)
                }
                .onChange(of: fleet.activeMessages.last?.id) { _, newId in
                    if let newId {
                        withAnimation(.easeOut(duration: 0.15)) {
                            proxy.scrollTo(newId, anchor: .bottom)
                        }
                    }
                }
            }

            InteractionCardsView(serverProfileId: conversation.serverProfileId, interactions: pending, fleet: fleet)

            Divider()

            VStack(spacing: 6) {
                if !fleet.activeOutbox.isEmpty {
                    let expired = fleet.activeOutbox.filter(\.isPastIdempotencyWindow)
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(spacing: 6) {
                            Image(systemName: "arrow.triangle.2.circlepath").font(.caption2)
                            Text("\(fleet.activeOutbox.count) 条待发（联网自动幂等补发）").font(.caption2)
                            Spacer()
                        }
                        .foregroundStyle(.orange)
                        ForEach(expired) { entry in
                            HStack(spacing: 8) {
                                Text("超过 24h 幂等期：\(entry.text.prefix(28))")
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                                Spacer()
                                Button("确认重发") {
                                    Task { await fleet.confirmResendExpiredOutbox(entry) }
                                }
                                .controlSize(.mini)
                                .buttonStyle(.borderedProminent)
                                Button("放弃") {
                                    Task { await fleet.discardOutboxEntry(entry) }
                                }
                                .controlSize(.mini)
                            }
                        }
                    }
                    .padding(.horizontal, 14)
                }

                if !staged.isEmpty {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 6) {
                            ForEach(staged) { item in
                                HStack(spacing: 5) {
                                    Image(systemName: item.kind == "image" ? "photo" : "doc")
                                        .font(.caption2)
                                    Text(item.name).font(.caption2).lineLimit(1)
                                    Button {
                                        fleet.removeStagedUpload(id: item.id, for: conversation)
                                    } label: {
                                        Image(systemName: "xmark.circle.fill").font(.caption2)
                                    }
                                    .buttonStyle(.plain)
                                }
                                .padding(.horizontal, 8)
                                .padding(.vertical, 4)
                                .background(Capsule().fill(Color.accentColor.opacity(0.14)))
                            }
                        }
                        .padding(.horizontal, 14)
                    }
                }

                if let quote = fleet.quoteByConv[conversation.id] {
                    HStack(spacing: 6) {
                        Image(systemName: "arrowshape.turn.up.left.fill").font(.caption2).foregroundStyle(Color.accentColor)
                        Text("引用：\(quote.text)").font(.caption2).foregroundStyle(.secondary).lineLimit(1)
                        Spacer()
                        Button {
                            fleet.quoteByConv.removeValue(forKey: conversation.id)
                        } label: {
                            Image(systemName: "xmark.circle.fill").font(.caption2)
                        }
                        .buttonStyle(.plain)
                    }
                    .padding(.horizontal, 14)
                }

                if !matchingSlashCommands.isEmpty {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 6) {
                            ForEach(matchingSlashCommands) { cmd in
                                Button {
                                    fleet.draftTextByConv[conversation.id] = "/\(cmd.name) "
                                } label: {
                                    HStack(spacing: 4) {
                                        Text("/\(cmd.name)").font(.caption.monospaced().weight(.semibold))
                                        if let desc = cmd.description, !desc.isEmpty {
                                            Text(desc).font(.caption2).foregroundStyle(.secondary)
                                        }
                                    }
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 4)
                                    .background(RoundedRectangle(cornerRadius: 6).fill(Color.accentColor.opacity(0.12)))
                                }
                                .buttonStyle(.plain)
                            }
                        }
                        .padding(.horizontal, 14)
                    }
                }

                // Engine / Model quick bar + attach + stop
                HStack(spacing: 8) {
                    Button {
                        showModelPopover.toggle()
                        Task { await fleet.loadModels(for: conversation) }
                    } label: {
                        HStack(spacing: 5) {
                            Image(systemName: "cpu").font(.caption2)
                            Text(conversation.model ?? conversation.agent)
                                .font(.caption.weight(.medium))
                                .lineLimit(1)
                            if let effort = conversation.effort, !effort.isEmpty {
                                Text("· \(effort)").font(.caption2).foregroundStyle(.secondary)
                            }
                        }
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .background(Capsule().fill(Color.primary.opacity(0.06)))
                    }
                    .buttonStyle(.plain)
                    .popover(isPresented: $showModelPopover) {
                        EngineModelPopover(fleet: fleet, conversation: conversation, dismiss: { showModelPopover = false })
                    }

                    Button {
                        showFileImporter = true
                    } label: {
                        Image(systemName: "paperclip")
                            .font(.callout)
                    }
                    .buttonStyle(.plain)
                    .help("添加附件或图片（支持直接拖入窗口）")

                    Button {
                        Task { _ = await fleet.pasteClipboardImage(for: conversation) }
                    } label: {
                        Image(systemName: "photo.on.rectangle.angled")
                            .font(.callout)
                    }
                    .buttonStyle(.plain)
                    .help("粘贴剪贴板截图为附件")

                    Button {
                        scheduleDate = Date().addingTimeInterval(600)
                        showSchedulePopover.toggle()
                    } label: {
                        Image(systemName: "clock.badge.checkmark")
                            .font(.callout)
                    }
                    .buttonStyle(.plain)
                    .help("定时发送当前草稿")
                    .popover(isPresented: $showSchedulePopover) {
                        VStack(alignment: .leading, spacing: 10) {
                            Text("定时发送消息").font(.headline)
                            DatePicker("发送时间", selection: $scheduleDate, in: Date().addingTimeInterval(60)...Date().addingTimeInterval(30 * 86400))
                                .datePickerStyle(.compact)
                            HStack(spacing: 6) {
                                ForEach([("5分钟", 300.0), ("15分钟", 900.0), ("1小时", 3600.0)], id: \.0) { label, sec in
                                    Button(label) {
                                        scheduleDate = Date().addingTimeInterval(sec)
                                    }
                                    .controlSize(.mini)
                                }
                            }
                            let pendingList = fleet.scheduledByConv[conversation.id] ?? []
                            if !pendingList.isEmpty {
                                Divider()
                                Text("待发送（\(pendingList.count)）").font(.caption).foregroundStyle(.secondary)
                                ForEach(pendingList) { item in
                                    HStack {
                                        Text(item.text).font(.caption).lineLimit(1)
                                        Spacer()
                                        Button("取消", role: .destructive) {
                                            Task { await fleet.cancelScheduledMessage(conv: conversation, scheduledId: item.id) }
                                        }
                                        .controlSize(.mini)
                                    }
                                }
                            }
                            HStack {
                                Spacer()
                                Button("取消") { showSchedulePopover = false }
                                Button("排程发送") {
                                    let text = (fleet.draftTextByConv[conversation.id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                                    guard !text.isEmpty else { return }
                                    Task {
                                        do {
                                            try await fleet.scheduleMessage(conv: conversation, text: text, at: scheduleDate)
                                            fleet.draftTextByConv[conversation.id] = ""
                                            showSchedulePopover = false
                                        } catch {
                                            fleet.lastActionError = error.localizedDescription
                                        }
                                    }
                                }
                                .buttonStyle(.borderedProminent)
                                .disabled((fleet.draftTextByConv[conversation.id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                            }
                        }
                        .padding(12)
                        .frame(width: 300)
                    }

                    Spacer()

                    if conversation.busy {
                        Button {
                            Task { await fleet.stopConversation(conversation) }
                        } label: {
                            Label("停止", systemImage: "stop.circle.fill")
                                .font(.caption)
                        }
                        .buttonStyle(.bordered)
                        .tint(.red)
                        .controlSize(.small)
                    }
                }
                .padding(.horizontal, 14)

                HStack(alignment: .bottom, spacing: 8) {
                    TextField("输入消息…", text: draftBinding, axis: .vertical)
                        .lineLimit(1...6)
                        .textFieldStyle(.plain)
                        .padding(10)
                        .background(RoundedRectangle(cornerRadius: 10).fill(.quaternary.opacity(0.5)))
                        .onSubmit {
                            Task { await fleet.sendDraft(for: conversation) }
                        }

                    Button {
                        Task { await fleet.sendDraft(for: conversation) }
                    } label: {
                        Image(systemName: "arrow.up.circle.fill")
                            .font(.title2)
                    }
                    .buttonStyle(.plain)
                    .disabled((fleet.draftTextByConv[conversation.id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && staged.isEmpty)
                    .keyboardShortcut(.return, modifiers: [.command])
                }
                .padding(.horizontal, 14)
                .padding(.bottom, 10)
            }
            .padding(.top, 8)
            .background(.ultraThinMaterial)
        }
        .fileImporter(
            isPresented: $showFileImporter,
            allowedContentTypes: [.item],
            allowsMultipleSelection: true
        ) { result in
            if case .success(let urls) = result {
                Task { await fleet.stageFileURLs(urls, for: conversation) }
            }
        }
        .overlay(
            RoundedRectangle(cornerRadius: 10)
                .strokeBorder(Color.accentColor, style: StrokeStyle(lineWidth: 2, dash: [6]))
                .padding(8)
                .opacity(isDropTargeted ? 1 : 0)
        )
        .onDrop(of: [.fileURL], isTargeted: $isDropTargeted) { providers in
            for provider in providers {
                _ = provider.loadObject(ofClass: URL.self) { url, _ in
                    guard let url else { return }
                    Task { @MainActor in
                        await fleet.stageFileURLs([url], for: conversation)
                    }
                }
            }
            return true
        }
    }
}

private struct EngineModelPopover: View {
    @Bindable var fleet: FleetStore
    let conversation: ConversationSummary
    let dismiss: () -> Void

    var body: some View {
        let agents = (fleet.agentsByServer[conversation.serverProfileId] ?? []).filter(\.enabled)
        let modelsResp = fleet.modelsByConv[conversation.id]

        VStack(alignment: .leading, spacing: 10) {
            if !agents.isEmpty {
                HStack(spacing: 6) {
                    ForEach(agents) { agent in
                        let active = agent.id == conversation.agent
                        Button(agent.label) {
                            Task { await fleet.switchEngine(for: conversation, agent: agent.id) }
                        }
                        .buttonStyle(.bordered)
                        .tint(active ? .accentColor : .secondary)
                        .controlSize(.small)
                    }
                }
            }

            Divider()

            if let models = modelsResp?.models, !models.isEmpty {
                ScrollView {
                    VStack(alignment: .leading, spacing: 4) {
                        ForEach(models) { item in
                            let selected = item.value == (modelsResp?.current ?? conversation.model)
                            Button {
                                Task {
                                    await fleet.switchEngine(for: conversation, agent: conversation.agent, model: item.value)
                                    dismiss()
                                }
                            } label: {
                                HStack {
                                    VStack(alignment: .leading, spacing: 1) {
                                        Text(item.label).font(.callout.weight(selected ? .semibold : .regular))
                                        if let desc = item.description, !desc.isEmpty {
                                            Text(desc).font(.caption2).foregroundStyle(.secondary).lineLimit(1)
                                        }
                                    }
                                    Spacer()
                                    if selected {
                                        Image(systemName: "checkmark").foregroundStyle(Color.accentColor)
                                    }
                                }
                                .padding(.horizontal, 8)
                                .padding(.vertical, 5)
                                .background(RoundedRectangle(cornerRadius: 6).fill(selected ? Color.accentColor.opacity(0.12) : .clear))
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
                .frame(maxHeight: 240)
            } else {
                ProgressView("加载模型列表…")
                    .controlSize(.small)
                    .frame(maxWidth: .infinity, alignment: .center)
                    .padding(.vertical, 12)
            }

            Divider()

            HStack(spacing: 6) {
                Text("思考").font(.caption).foregroundStyle(.secondary)
                ForEach(["low", "medium", "high", "xhigh"], id: \.self) { level in
                    let active = (modelsResp?.effort ?? conversation.effort) == level
                    Button(level) {
                        Task {
                            await fleet.switchEngine(for: conversation, agent: conversation.agent, model: conversation.model, effort: level)
                        }
                    }
                    .buttonStyle(.bordered)
                    .tint(active ? .accentColor : .secondary)
                    .controlSize(.mini)
                }
            }
        }
        .padding(12)
        .frame(width: 310)
    }
}

private struct MessageBubbleView: View {
    let serverProfileId: String
    let message: ChatMessage
    @Bindable var fleet: FleetStore

    var body: some View {
        HStack {
            if message.role == .user { Spacer(minLength: 48) }
            VStack(alignment: .leading, spacing: 6) {
                if !message.steps.isEmpty {
                    CollapsibleStepsView(steps: message.steps)
                }

                if !message.text.isEmpty {
                    MarkdownBlocksView(text: message.text) { prompt, payload in
                        Task {
                            await fleet.sendOpenUIAssistantPrompt(
                                serverProfileId: serverProfileId,
                                convKey: message.convKey,
                                prompt: prompt,
                                payload: payload
                            )
                        }
                    }
                } else if message.isStreaming {
                    ProgressView().controlSize(.small)
                }

                if !message.attachments.isEmpty {
                    HStack(spacing: 8) {
                        ForEach(message.attachments) { att in
                            if att.kind == "image" {
                                RemoteImageThumb(serverProfileId: serverProfileId, path: att.path, name: att.name, fleet: fleet)
                            } else {
                                Label(att.name, systemImage: "doc")
                                    .font(.caption2)
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 4)
                                    .background(Capsule().fill(Color.primary.opacity(0.06)))
                            }
                        }
                    }
                }

                if let footer = message.footer, !footer.isEmpty {
                    HStack {
                        Text(footer)
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                        Spacer(minLength: 8)
                        Button {
                            fleet.quoteByConv["\(serverProfileId)::\(message.convKey)"] = message
                        } label: {
                            Image(systemName: "arrowshape.turn.up.left")
                                .font(.caption2)
                                .foregroundStyle(.tertiary)
                        }
                        .buttonStyle(.plain)
                        .help("引用此消息")

                        Button {
                            fleet.openQuickAsk(withSeed: message.text)
                        } label: {
                            Image(systemName: "bolt.circle")
                                .font(.caption2)
                                .foregroundStyle(.tertiary)
                        }
                        .buttonStyle(.plain)
                        .help("基于此消息快速提问")

                        if message.role == .user,
                           let conv = fleet.conversations.first(where: { $0.serverProfileId == serverProfileId && $0.key == message.convKey }) {
                            Button {
                                Task { await fleet.rewindMessage(conv: conv, message: message) }
                            } label: {
                                Image(systemName: "arrow.uturn.backward")
                                    .font(.caption2)
                                    .foregroundStyle(.tertiary)
                            }
                            .buttonStyle(.plain)
                            .help("回退到此消息并重新编辑")
                        }
                    }
                } else if message.role == .user,
                          let conv = fleet.conversations.first(where: { $0.serverProfileId == serverProfileId && $0.key == message.convKey }) {
                    HStack {
                        Spacer(minLength: 8)
                        Button {
                            fleet.quoteByConv["\(serverProfileId)::\(message.convKey)"] = message
                        } label: {
                            Image(systemName: "arrowshape.turn.up.left")
                                .font(.caption2)
                                .foregroundStyle(.tertiary)
                        }
                        .buttonStyle(.plain)
                        .help("引用此消息")
                        Button {
                            Task { await fleet.rewindMessage(conv: conv, message: message) }
                        } label: {
                            Image(systemName: "arrow.uturn.backward")
                                .font(.caption2)
                                .foregroundStyle(.tertiary)
                        }
                        .buttonStyle(.plain)
                        .help("回退到此消息并重新编辑")
                    }
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 9)
            .background(
                RoundedRectangle(cornerRadius: 12)
                    .fill(message.role == .user ? Color.accentColor.opacity(0.15) : Color.secondary.opacity(0.08))
            )
            if message.role != .user { Spacer(minLength: 48) }
        }
    }
}

private struct RemoteImageThumb: View {
    let serverProfileId: String
    let path: String
    let name: String
    @Bindable var fleet: FleetStore
    @ViewState private var image: NSImage? = nil
    @ViewState private var showLightbox = false

    var body: some View {
        Group {
            if let image {
                Image(nsImage: image)
                    .resizable()
                    .scaledToFit()
                    .frame(maxWidth: 260, maxHeight: 180)
                    .clipShape(RoundedRectangle(cornerRadius: 8))
                    .onTapGesture { showLightbox = true }
                    .help("点击查看大图")
                    .sheet(isPresented: $showLightbox) {
                        VStack(spacing: 0) {
                            HStack {
                                Text(name).font(.headline)
                                Spacer()
                                Button("关闭") { showLightbox = false }
                                    .keyboardShortcut(.cancelAction)
                            }
                            .padding(12)
                            Divider()
                            ScrollView([.horizontal, .vertical]) {
                                Image(nsImage: image)
                                    .resizable()
                                    .scaledToFit()
                                    .padding(16)
                            }
                        }
                        .frame(minWidth: 720, minHeight: 520)
                    }
            } else {
                Label(name, systemImage: "photo")
                    .font(.caption2)
                    .padding(8)
                    .background(RoundedRectangle(cornerRadius: 8).fill(Color.primary.opacity(0.06)))
            }
        }
        .task(id: path) {
            image = await fleet.fetchAttachmentImage(serverProfileId: serverProfileId, path: path)
        }
    }
}

private struct EmptyCanvasView: View {
    @Bindable var fleet: FleetStore

    private var hasSetupRequired: Bool {
        fleet.localServerSnapshot?.needsSetup == true ||
            fleet.statuses.values.contains { $0 == .setupRequired }
    }

    var body: some View {
        VStack(spacing: 18) {
            Image(systemName: "sparkles")
                .font(.system(size: 36, weight: .light))
                .foregroundStyle(.secondary)

            if !fleet.profiles.isEmpty {
                HStack(spacing: 10) {
                    ForEach(fleet.profiles) { profile in
                        Button {
                            if case .setupRequired = fleet.statuses[profile.id] {
                                fleet.showLocalSetupSheet = true
                            } else if case .serverUpgradeRequired = fleet.statuses[profile.id] {
                                fleet.pendingServerUpgradeProfile = profile
                            } else if case .authRequired = fleet.statuses[profile.id] {
                                fleet.editingServerProfile = profile
                                fleet.showAddServerSheet = true
                            } else if case .gatewayAuthRequired(let url) = fleet.statuses[profile.id] {
                                Task { await fleet.launchGatewayAuth(for: profile, url: url) }
                            } else {
                                Task { await fleet.connectServer(profile) }
                            }
                        } label: {
                            HStack(spacing: 6) {
                                Circle()
                                    .fill(pillColor(fleet.statuses[profile.id]))
                                    .frame(width: 7, height: 7)
                                Text("\(profile.icon) \(profile.name)")
                                    .font(.callout.weight(.medium))
                                if let resolved = fleet.resolvedEndpoints[profile.id],
                                   fleet.statuses[profile.id]?.isConnected == true {
                                    Text("\(resolved.endpoint.kind.displayLabel) · \(resolved.latencyMs)ms")
                                        .font(.caption2.monospacedDigit())
                                        .foregroundStyle(.secondary)
                                } else if let hint = pillHint(fleet.statuses[profile.id]) {
                                    Text(hint)
                                        .font(.caption2)
                                        .foregroundStyle(.orange)
                                }
                            }
                            .padding(.horizontal, 12)
                            .padding(.vertical, 7)
                            .background(Capsule().fill(.quaternary.opacity(0.6)))
                        }
                        .buttonStyle(.plain)
                    }
                }
            }

            // Visual action cards (import legacy desktop / local server install or setup / connect remote)
            VStack(spacing: 10) {
                if hasSetupRequired {
                    Button {
                        fleet.showLocalSetupSheet = true
                    } label: {
                        HStack(spacing: 10) {
                            Image(systemName: "key.fill")
                                .foregroundStyle(.orange)
                            VStack(alignment: .leading, spacing: 2) {
                                Text("完成本机服务端首次密码设置")
                                    .font(.callout.weight(.semibold))
                                if let url = fleet.localServerSnapshot?.url.absoluteString {
                                    Text(url)
                                        .font(.caption2.monospaced())
                                        .foregroundStyle(.secondary)
                                }
                            }
                            Spacer()
                            Image(systemName: "chevron.right")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 10)
                        .frame(width: 380)
                        .background(RoundedRectangle(cornerRadius: 10).fill(Color.orange.opacity(0.12)))
                    }
                    .buttonStyle(.plain)
                }

                if let plan = fleet.legacyImportPlan, plan.hasImportableServers {
                    Button {
                        fleet.showLegacyImportSheet = true
                    } label: {
                        HStack(spacing: 10) {
                            Image(systemName: "square.and.arrow.down.on.square.fill")
                                .foregroundStyle(Color.accentColor)
                            VStack(alignment: .leading, spacing: 2) {
                                Text("从旧版桌面端导入 \(plan.importableCandidates.count) 台服务器")
                                    .font(.callout.weight(.semibold))
                                Text(plan.importableCandidates.prefix(3).map { "\($0.icon) \($0.name)" }.joined(separator: " · "))
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                            }
                            Spacer()
                            Image(systemName: "chevron.right")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 10)
                        .frame(width: 380)
                        .background(RoundedRectangle(cornerRadius: 10).fill(Color.accentColor.opacity(0.12)))
                    }
                    .buttonStyle(.plain)
                }

                if let snap = fleet.localServerSnapshot, !snap.running {
                    Button {
                        Task {
                            if snap.launchAgentInstalled {
                                await fleet.restartLocalServer()
                            } else {
                                await fleet.installLocalServer()
                            }
                        }
                    } label: {
                        HStack(spacing: 10) {
                            if fleet.localServerAction != nil {
                                ProgressView().controlSize(.small)
                            } else {
                                Image(systemName: snap.launchAgentInstalled ? "play.circle.fill" : "desktopcomputer.and.arrow.down")
                                    .foregroundStyle(.green)
                            }
                            VStack(alignment: .leading, spacing: 2) {
                                Text(
                                    fleet.localServerAction?.displayLabel
                                        ?? (snap.launchAgentInstalled ? "启动本机服务端" : "一键安装本机服务端")
                                )
                                .font(.callout.weight(.semibold))
                                Text(snap.launchAgentInstalled ? snap.url.absoluteString : "~/.local · LaunchAgent 后台运行")
                                    .font(.caption2.monospaced())
                                    .foregroundStyle(.secondary)
                            }
                            Spacer()
                            if fleet.localServerAction == nil {
                                Image(systemName: "chevron.right")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 10)
                        .frame(width: 380)
                        .background(RoundedRectangle(cornerRadius: 10).fill(Color.secondary.opacity(0.1)))
                    }
                    .buttonStyle(.plain)
                    .disabled(fleet.localServerAction != nil)
                }

                if let err = fleet.localServerError {
                    Text(err)
                        .font(.caption)
                        .foregroundStyle(.red)
                        .frame(maxWidth: 380)
                }
            }

            HStack(spacing: 10) {
                Button {
                    fleet.editingServerProfile = nil
                    fleet.showAddServerSheet = true
                } label: {
                    Label("连接服务器", systemImage: "plus")
                }
                .buttonStyle(.borderedProminent)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func pillColor(_ status: ServerConnectionStatus?) -> Color {
        switch status {
        case .connected: return .green
        case .probing, .connecting, .setupRequired, .serverUpgradeRequired: return .orange
        case .authRequired, .gatewayAuthRequired: return .yellow
        case .error: return .red
        case .offline, .none: return .secondary
        }
    }

    private func pillHint(_ status: ServerConnectionStatus?) -> String? {
        switch status {
        case .setupRequired: return "设置密码"
        case .serverUpgradeRequired: return "需升级服务端"
        case .authRequired: return "点击登录"
        case .gatewayAuthRequired: return "网关登录"
        case .error: return "重试"
        default: return nil
        }
    }
}
