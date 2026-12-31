import AppKit
import LoftKit
import SwiftUI
import UniformTypeIdentifiers

struct MainShellView: View {
    @Bindable var fleet: FleetStore
    @ViewState private var columnVisibility: NavigationSplitViewVisibility = .all
    @ViewState private var remoteServerId: String? = nil
    @ViewState private var showTerminalSheet = false
    @ViewState private var showDesktopSheet = false
    @ViewState private var showMemosSheet = false
    @ViewState private var showTasksMemorySheet = false
    @ViewState private var showBotKnowledgeSheet = false

    var body: some View {
        NavigationSplitView(columnVisibility: $columnVisibility) {
            WebFaithfulSidebarView(
                fleet: fleet,
                onOpenMemos: { showMemosSheet = true },
                onOpenTasks: { showTasksMemorySheet = true },
                onOpenTerminal: { remoteServerId = $0; showTerminalSheet = true },
                onOpenDesktop: { remoteServerId = $0; showDesktopSheet = true }
            )
            .navigationSplitViewColumnWidth(min: 236, ideal: 272, max: 420)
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
                        fleet: fleet,
                        showSidebarButton: columnVisibility == .detailOnly,
                        onToggleSidebar: { columnVisibility = .all }
                    )
                } else if let conv = fleet.activeConversation {
                    ConversationDetailView(
                        fleet: fleet,
                        conversation: conv,
                        showSidebarButton: columnVisibility == .detailOnly,
                        onToggleSidebar: { columnVisibility = .all },
                        onOpenBotKnowledge: activeBotForConversation != nil ? { showBotKnowledgeSheet = true } : nil
                    )
                } else {
                    EmptyCanvasView(fleet: fleet)
                }
            }
            .overlay { ApprovalTray(fleet: fleet) }
            .inspector(isPresented: $fleet.inspectorVisible) {
                WorkspaceInspectorView(fleet: fleet)
                    .inspectorColumnWidth(min: 260, ideal: 300, max: 380)
            }
        }
        .loftScrollbars()
        .toolbar(.hidden, for: .windowToolbar)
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
        .sheet(isPresented: $showDesktopSheet, onDismiss: { remoteServerId = nil }) {
            if let srvId = remoteServerId ?? activeServerIdForTerminal {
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
        .sheet(isPresented: $fleet.showCreateBotSheet, onDismiss: { fleet.sidebarCreationServerId = nil }) {
            CreateBotSheet(fleet: fleet)
        }
        .sheet(isPresented: $fleet.showCreateChannelSheet, onDismiss: { fleet.sidebarCreationServerId = nil }) {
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
        .sheet(isPresented: $showTerminalSheet, onDismiss: { remoteServerId = nil }) {
            if let srvId = remoteServerId ?? activeServerIdForTerminal {
                TerminalSheetView(fleet: fleet, serverProfileId: srvId, defaultCwd: fleet.activeConversation?.serverProfileId == srvId ? fleet.activeConversation?.cwd : nil)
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
        fleet.selectedServerFilterId ?? fleet.activeTab?.serverProfileId ?? fleet.profiles.first?.id
    }

    private var activeBotForConversation: (serverProfileId: String, bot: BotSummary, convKey: String)? {
        guard let conv = fleet.activeConversation, let botId = conv.botId,
              let bot = fleet.botsByServer[conv.serverProfileId]?.first(where: { $0.id == botId }) else {
            return nil
        }
        return (conv.serverProfileId, bot, conv.key)
    }
}

struct ConversationDetailView: View {
    @Bindable var fleet: FleetStore
    let conversation: ConversationSummary
    var showSidebarButton: Bool = false
    var onToggleSidebar: (() -> Void)? = nil
    var onOpenBotKnowledge: (() -> Void)? = nil

    @ViewState private var showInfoCard = false
    @ViewState private var avatarHovered = false
    @ViewState private var moreHovered = false

    private var botSummary: BotSummary? {
        guard let botId = conversation.botId else { return nil }
        return fleet.botsByServer[conversation.serverProfileId]?.first(where: { $0.id == botId })
    }

    private func latestAssistantId(in messages: [ChatMessage]) -> String? {
        for msg in messages.reversed() {
            if msg.role == .user { break }
            if msg.role == .assistant && !msg.isStreaming { return msg.id }
        }
        return nil
    }

    var body: some View {
        let target = ChatTarget.direct(conversation)
        let messages = fleet.messagesByConv[conversation.id] ?? []
        let pending = fleet.pendingInteractionsForConversation(serverProfileId: target.server, convKey: conversation.key)
        let latestId = latestAssistantId(in: messages)
        let liveStatus = fleet.liveStatusByConv[conversation.id]
        let hasStreamingAssistant = messages.last?.role == .assistant && messages.last?.isStreaming == true

        VStack(spacing: 0) {
            header
            ChatTimeline(lastID: messages.last?.id, tailLength: messages.last?.text.utf8.count ?? 0,
                         ruler: ChatRulerIndex(messages), interactionIDs: pending.map(\.id)) {
                ForEach(messages) { message in
                    ChatRow(
                        target: target,
                        fleet: fleet,
                        message: message,
                        group: nil,
                        isLatestAssistant: message.id == latestId,
                        liveStatus: message.isStreaming ? liveStatus : nil
                    )
                    .anchorPreference(key: ChatRowBounds.self, value: .bounds) { [message.id: $0] }
                    .id(message.id)
                }
                if conversation.busy && !hasStreamingAssistant {
                    LoftThinkingView(
                        hasContent: false,
                        startAt: messages.last?.ts ?? conversation.updatedAt,
                        hint: (liveStatus?.isEmpty == false ? liveStatus! : "思考中…")
                    )
                }
            } interactions: {
                InteractionCardsView(serverProfileId: target.server, interactions: pending, fleet: fleet)
            }
            ChatComposer(target: target, fleet: fleet)
        }
        .modifier(ChatDrop(target: target, fleet: fleet))
        .id(target.bucket)
    }

    /// Top bar matching Web `topbar.js` (`[Title] ... [Bot/Engine Info Avatar] [Workspace?] [···]`).
    private var header: some View {
        let displayTitle = conversation.botRole == "thread" ? (botSummary?.name ?? conversation.title) : conversation.title
        return HStack(spacing: 8) {
            if showSidebarButton, let onToggleSidebar {
                ChatIcon("sidebar.left", "显示侧边栏", action: onToggleSidebar)
            }
            Text(displayTitle)
                .font(.system(size: 15, weight: .semibold))
                .lineLimit(1)
            Spacer(minLength: 0)

            // Bot / 专家头像信息卡（对齐 Web `expertAvatarButton`）
            Button {
                showInfoCard.toggle()
            } label: {
                Group {
                    if let bot = botSummary {
                        let source = bot.avatar
                        let emoji = source?.hasPrefix("data:image/") == false ? source : nil
                        SidebarAvatar(source: source, fallback: emoji ?? String(bot.name.prefix(1)), size: 22)
                    } else {
                        EngineBrandIcon(agent: conversation.agent, size: 17)
                    }
                }
                .frame(width: 30, height: 30)
                .background((avatarHovered || showInfoCard) ? SidebarPalette.hover : .clear, in: Circle())
                .contentShape(Circle())
            }
            .buttonStyle(.plain)
            .onHover { avatarHovered = $0 }
            .help(botSummary.map { "Bot：\($0.name)" } ?? "引擎：\(ChatModelFormatter.shortProviderLabel(id: conversation.agent, label: nil))")
            .popover(isPresented: $showInfoCard, arrowEdge: .bottom) {
                conversationInfoCard
            }

            if conversation.botId == nil || conversation.botRole == "thread" {
                ChatIcon("sidebar.right", "详情与工作区", size: 30) {
                    fleet.inspectorVisible.toggle()
                }
            }

            Menu {
                Button {
                    Task {
                        if fleet.voiceCall.isActive {
                            await fleet.stopVoiceCall()
                        } else {
                            await fleet.startVoiceCall(for: conversation)
                        }
                    }
                } label: {
                    Label(fleet.voiceCall.isActive ? "挂断语音通话" : "原生语音通话",
                          systemImage: fleet.voiceCall.isActive ? "phone.down.fill" : "phone")
                }
                if let onOpenBotKnowledge {
                    Button(action: onOpenBotKnowledge) {
                        Label("Bot 状态本与记忆", systemImage: "book.closed")
                    }
                }
                Button {
                    fleet.inspectorVisible.toggle()
                } label: {
                    Label(fleet.inspectorVisible ? "收起详情与工作区" : "详情与工作区", systemImage: "sidebar.right")
                }
                Divider()
                Button {
                    Task { await fleet.forkConversation(conversation) }
                } label: {
                    Label("分叉为新对话", systemImage: "tuningfork")
                }
            } label: {
                Image(systemName: "ellipsis")
                    .font(.system(size: 16))
                    .frame(width: 30, height: 30)
                    .background(moreHovered ? SidebarPalette.hover : .clear, in: Circle())
                    .contentShape(Circle())
            }
            .menuStyle(.borderlessButton)
            .menuIndicator(.hidden)
            .fixedSize()
            .onHover { moreHovered = $0 }
            .help("更多")
        }
        .padding(.horizontal, 16)
        .frame(height: 44)
    }

    private var conversationInfoCard: some View {
        let catalog = fleet.agentCatalogsByServer[conversation.serverProfileId]?.first { $0.id == conversation.agent }
        let modelLabel = ChatModelFormatter.displayModelName(
            agent: conversation.agent,
            id: conversation.model,
            models: catalog?.models ?? [],
            defaultModel: catalog?.defaults?.model
        )
        let effortText = conversation.effort.map { " · \(ChatModelFormatter.effortLabel($0))" } ?? ""
        return VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 10) {
                if let bot = botSummary {
                    let source = bot.avatar
                    let emoji = source?.hasPrefix("data:image/") == false ? source : nil
                    SidebarAvatar(source: source, fallback: emoji ?? String(bot.name.prefix(1)), size: 32)
                } else {
                    EngineBrandIcon(agent: conversation.agent, size: 24)
                        .frame(width: 32, height: 32)
                        .background(ChatColor.soft, in: RoundedRectangle(cornerRadius: 8))
                }
                VStack(alignment: .leading, spacing: 2) {
                    Text(botSummary?.name ?? conversation.title).font(.headline).lineLimit(1)
                    Text(botSummary != nil ? (botSummary?.isShared == true ? "共享 Bot" : "个人 Bot") : "对话")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                Spacer()
            }
            Divider()
            Grid(alignment: .leadingFirstTextBaseline, horizontalSpacing: 12, verticalSpacing: 6) {
                GridRow {
                    Text("引擎").font(.caption).foregroundStyle(.secondary)
                    Text(ChatModelFormatter.shortProviderLabel(id: conversation.agent, label: catalog?.label)).font(.caption)
                }
                GridRow {
                    Text("模型").font(.caption).foregroundStyle(.secondary)
                    Text("\(modelLabel)\(effortText)").font(.caption)
                }
                if let cwd = conversation.effectiveProjectDir {
                    GridRow {
                        Text("目录").font(.caption).foregroundStyle(.secondary)
                        Text(cwd).font(.caption.monospaced()).lineLimit(2).truncationMode(.middle)
                    }
                }
                if let branch = conversation.worktreeBranch, !branch.isEmpty {
                    GridRow {
                        Text("分支").font(.caption).foregroundStyle(.secondary)
                        Text(branch).font(.caption.monospaced()).lineLimit(1)
                    }
                }
            }
        }
        .padding(14)
        .frame(width: 280)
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
            AgentLoftBrandMark(size: 42)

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
