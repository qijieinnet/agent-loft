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
    @ViewState private var showBotKnowledgeSheet = false

    var body: some View {
        NavigationSplitView {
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
                    fleet.inspectorVisible.toggle()
                } label: {
                    Label("详情与工作区", systemImage: "sidebar.right")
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

private struct SessionTabStrip: View {
    @Bindable var fleet: FleetStore
    @Environment(\.openWindow) private var openWindow
    @ViewState private var hoveredTab: WorkspaceTab? = nil

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 4) {
                ForEach(fleet.openTabs) { tab in
                    let active = tab == fleet.activeTab
                    HStack(spacing: 6) {
                        if fleet.tabIsBusy(tab) { ProgressView().controlSize(.mini) }
                        Text(fleet.tabTitle(for: tab))
                            .font(.system(size: 13, weight: active ? .medium : .regular))
                            .lineLimit(1)
                        Button {
                            fleet.closeTab(tab)
                        } label: {
                            Image(systemName: "xmark")
                                .font(.system(size: 9, weight: .semibold))
                                .foregroundStyle(.secondary)
                        }
                        .buttonStyle(.plain)
                        .opacity(hoveredTab == tab ? 1 : 0)
                    }
                    .padding(.horizontal, 9)
                    .frame(maxWidth: 176, minHeight: 30)
                    .contentShape(Rectangle())
                    .onHover { hoveredTab = $0 ? tab : nil }
                    .background(
                        RoundedRectangle(cornerRadius: 7)
                            .fill(active || hoveredTab == tab ? SidebarPalette.hover : Color.clear)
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
        .background(ChatColor.background)
    }
}

struct ConversationDetailView: View {
    @Bindable var fleet: FleetStore
    let conversation: ConversationSummary
    var body: some View {
        let target = ChatTarget.direct(conversation)
        let messages = fleet.messagesByConv[conversation.id] ?? []
        let pending = fleet.pendingInteractionsForConversation(serverProfileId: target.server, convKey: conversation.key)
        VStack(spacing: 0) {
            ChatTimeline(lastID: messages.last?.id, tailLength: messages.last?.text.utf8.count ?? 0) {
                ForEach(messages) { message in
                    ChatRow(target: target, fleet: fleet, message: message, group: nil)
                }
                if let status = fleet.liveStatusByConv[conversation.id], !status.isEmpty {
                    HStack(spacing: 6) {
                        ProgressView().controlSize(.mini)
                        Text(status).font(.callout).foregroundStyle(.secondary)
                    }
                }
            }
            InteractionCardsView(serverProfileId: target.server, interactions: pending, fleet: fleet)
                .frame(maxWidth: 820)
            ChatComposer(target: target, fleet: fleet)
        }
        .modifier(ChatDrop(target: target, fleet: fleet))
        .id(target.bucket)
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
