import AppKit
import LoftKit
import SwiftUI
import UniformTypeIdentifiers

struct MainShellView: View {
    @Bindable var fleet: FleetStore
    @ViewState private var remoteServerId: String? = nil
    @ViewState private var showTerminalSheet = false
    @ViewState private var showDesktopSheet = false
    @ViewState private var showMemosSheet = false
    @ViewState private var showTasksMemorySheet = false
    @Environment(\.openSettings) private var openSettings

    var body: some View {
        NavigationSplitView(columnVisibility: .constant(.all)) {
            WebFaithfulSidebarView(
                fleet: fleet,
                onOpenMemos: { showMemosSheet = true },
                onOpenTasks: { showTasksMemorySheet = true },
                onOpenTerminal: { remoteServerId = $0; showTerminalSheet = true },
                onOpenDesktop: { remoteServerId = $0; showDesktopSheet = true }
            )
            .toolbar(removing: .sidebarToggle)
            .navigationSplitViewColumnWidth(min: 236, ideal: 272, max: 420)
        } detail: {
            VStack(spacing: 0) {
                if let activeChannel = fleet.activeChannel {
                    ChannelDetailView(
                        serverProfileId: activeChannel.serverProfileId,
                        channel: activeChannel.channel,
                        fleet: fleet,
                        detached: false
                    )
                } else if let conv = fleet.activeConversation {
                    ConversationDetailView(
                        fleet: fleet,
                        conversation: conv,
                        detached: false
                    )
                } else {
                    SessionNotices(fleet: fleet)
                    EmptyCanvasView(fleet: fleet)
                }
            }
            .ignoresSafeArea(.container, edges: .top)
            .overlay { ApprovalTray(fleet: fleet) }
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
        .loftWindow("远程桌面", isPresented: $showDesktopSheet, onDismiss: { remoteServerId = nil }) {
            if let srvId = remoteServerId ?? activeServerIdForTerminal {
                RemoteDesktopSheet(fleet: fleet, serverProfileId: srvId)
            }
        }
        .loftWindow("快速提问", isPresented: $fleet.showQuickAskSheet, onDismiss: { fleet.queuedQuestion = nil }) {
            QuickAskSheet(fleet: fleet, conversation: fleet.queuedQuestion?.conversation ?? fleet.activeConversation,
                          channel: fleet.activeChannel?.channel.id, server: activeServerIdForTerminal,
                          initialQuestion: fleet.queuedQuestion?.text ?? "")
        }
        .onChange(of: fleet.showAdminCenterSheet) { _, requested in
            if requested { openSettings() }
        }
        .onChange(of: fleet.settingsDestination) { _, destination in
            if destination != nil { openSettings() }
        }
        .loftWindow("资料库与相册", isPresented: $fleet.showLibrarySheet) {
            if let srvId = activeServerIdForTerminal {
                LibrarySheet(serverProfileId: srvId, fleet: fleet)
            }
        }
        .sheet(isPresented: $fleet.showCreateBotSheet, onDismiss: { fleet.sidebarCreationServerId = nil }) {
            CreateBotSheet(fleet: fleet)
        }
        .sheet(isPresented: $fleet.showCreateChannelSheet, onDismiss: { fleet.sidebarCreationServerId = nil }) {
            CreateChannelSheet(fleet: fleet)
        }
        .loftWindow("备忘录", isPresented: $showMemosSheet) {
            if let srvId = activeServerIdForTerminal {
                MemosWorkbenchView(fleet: fleet, serverProfileId: srvId)
            }
        }
        .loftWindow("定时任务与记忆", isPresented: $showTasksMemorySheet) {
            if let srvId = activeServerIdForTerminal {
                TasksMemorySheet(fleet: fleet, serverProfileId: srvId)
            }
        }
        .loftWindow("终端", isPresented: $showTerminalSheet, onDismiss: { remoteServerId = nil }) {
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

}

struct SessionNotices: View {
    let fleet: FleetStore

    var body: some View {
        if let error = fleet.lastActionError {
            HStack(spacing: 8) {
                Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.red).font(.caption)
                Text(error).font(.caption).lineLimit(2)
                Spacer()
                Button { fleet.lastActionError = nil } label: { Image(systemName: "xmark.circle.fill").font(.caption) }
                    .buttonStyle(.plain).accessibilityLabel("关闭提示")
            }
            .padding(.horizontal, 14).padding(.vertical, 6)
            .background(Color.red.opacity(0.1), ignoresSafeAreaEdges: [])
            Divider()
        }
        if fleet.voiceCall.isActive {
            HStack(spacing: 10) {
                Image(systemName: "waveform.circle.fill").foregroundStyle(.green)
                Text(fleet.voiceCall.liveTranscript.isEmpty ? fleet.voiceCall.statusText : fleet.voiceCall.liveTranscript)
                    .font(.caption).lineLimit(1)
                Spacer()
                Button(fleet.voiceCall.isMuted ? "取消静音" : "静音") { fleet.voiceCall.toggleMute() }
                Button("挂断") { Task { await fleet.stopVoiceCall() } }.buttonStyle(.borderedProminent).tint(.red)
            }
            .controlSize(.small).padding(.horizontal, 14).padding(.vertical, 6)
            .background(Color.green.opacity(0.12), ignoresSafeAreaEdges: [])
            Divider()
        }
    }
}

struct ConversationDetailView: View {
    @Bindable var fleet: FleetStore
    let conversation: ConversationSummary
    var detached = true
    private var botSummary: BotSummary? {
        guard let botId = conversation.botId else { return nil }
        return fleet.botsByServer[conversation.serverProfileId]?.first(where: { $0.id == botId })
    }

    private var subject: WorkspaceSubject? {
        guard let bot = botSummary else { return nil }
        return .init(server: conversation.serverProfileId, kind: .bot, id: bot.id, convKey: conversation.key)
    }

    private func latestAssistantId(in messages: [ChatMessage]) -> String? {
        for msg in messages.reversed() {
            if msg.role == .user { break }
            if msg.role == .assistant && !msg.isStreaming && msg.segment != true { return msg.id }
        }
        return nil
    }

    var body: some View {
        let target = ChatTarget.direct(conversation)
        let messages = fleet.messagesByConv[conversation.id] ?? []
        let pending = fleet.pendingInteractionsForConversation(serverProfileId: target.server, convKey: conversation.key)
        let queued = fleet.pendingUserRows[conversation.id] ?? []
        let latestId = queued.isEmpty ? latestAssistantId(in: messages) : nil
        let liveStatus = fleet.liveStatusByConv[conversation.id]
        let history = queued.isEmpty ? messages : messages.filter { message in !queued.contains { $0.id == message.id } }
        let streaming = history.lastIndex(where: { $0.isStreaming })

        VStack(spacing: 0) {
            header
            if !detached { SessionNotices(fleet: fleet) }
            ChatTimeline(lastID: queued.last?.id ?? history.last?.id,
                         ruler: ChatRulerIndex(queued.isEmpty ? history : history + queued.map(\.message)),
                         interactionIDs: pending.map(\.id), pinID: fleet.sentMessagePins[target.bucket]) {
                TranscriptRows(rows: history, liveStart: streaming ?? history.endIndex) { message in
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
                if conversation.busy && streaming == nil {
                    LoftThinkingView(
                        hasContent: false,
                        startAt: messages.last?.ts ?? conversation.updatedAt,
                        hint: (liveStatus?.isEmpty == false ? liveStatus! : "思考中…")
                    )
                }
                ForEach(queued) { row in
                    ChatRow(target: target, fleet: fleet, message: row.message, group: nil, queueState: row.state)
                        .anchorPreference(key: ChatRowBounds.self, value: .bounds) { [row.id: $0] }
                        .id(row.id)
                }
            } interactions: {
                InteractionCardsView(serverProfileId: target.server, interactions: pending, fleet: fleet)
            }
            ChatComposer(target: target, fleet: fleet)
        }
        .modifier(ComposerModelLayer(target: target, fleet: fleet))
        .modifier(ChatDrop(target: target, fleet: fleet))
        .modifier(WorkspaceSettingsHost(fleet: fleet, subject: subject, detached: detached))
        .id(target.bucket)
    }

    private var header: some View {
        let title = conversation.botRole == "thread" ? (botSummary?.name ?? conversation.title) : conversation.title
        let doubleAction: (() -> Void)? = conversation.allowsBotRollover ? subject.map { item in
            { fleet.startWorkspaceSession(item) }
        } : nil
        return SessionHeader(title: title, detached: detached, avatarAtTrailingEdge: botSummary != nil, doubleAction: doubleAction) {
            SessionIcon(fleet: fleet, conv: conversation, bot: botSummary, size: 22)
        } card: {
            ConversationInfoCard(fleet: fleet, conv: conversation, bot: botSummary)
        } tabs: {
            EmptyView()
        } actions: {
            ConversationActions(fleet: fleet, conv: conversation, bot: botSummary)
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
                                .foregroundStyle(SidebarPalette.text)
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
                        .background(RoundedRectangle(cornerRadius: 10).fill(SidebarPalette.text.opacity(0.12)))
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
