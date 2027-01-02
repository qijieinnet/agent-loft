import AppKit
import LoftKit
import SwiftUI
import UniformTypeIdentifiers

/// Retain the system title bar and its buttons while drawing the conversation to the top edge.
struct WorkspaceWindowChrome: NSViewRepresentable {
    final class Probe: NSView {
        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            guard let window else { return }
            let center = NotificationCenter.default
            for name in [
                NSWindow.didExitFullScreenNotification,
                NSWindow.didBecomeKeyNotification,
                NSWindow.didEndSheetNotification,
            ] {
                center.addObserver(self, selector: #selector(apply), name: name, object: window)
            }
            apply()
            // SwiftUI finishes installing the split-view toolbar after the content attaches.
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                self.apply()
                if let window = self.window {
                    AppScrollbarCoordinator.shared.apply(in: window)
                }
            }
        }

        override func viewWillMove(toWindow newWindow: NSWindow?) {
            NotificationCenter.default.removeObserver(self)
            super.viewWillMove(toWindow: newWindow)
        }

        @objc func apply() {
            guard let window, !window.styleMask.contains(.fullScreen) else { return }
            let required: NSWindow.StyleMask = [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView]
            if !window.styleMask.isSuperset(of: required) { window.styleMask.formUnion(required) }
            if window.titleVisibility != .hidden { window.titleVisibility = .hidden }
            if !window.titlebarAppearsTransparent { window.titlebarAppearsTransparent = true }
            for button in [NSWindow.ButtonType.closeButton, .miniaturizeButton, .zoomButton] {
                if let control = window.standardWindowButton(button), control.isHidden {
                    control.isHidden = false
                }
            }
        }
    }
    func makeNSView(context: Context) -> Probe { Probe() }
    func updateNSView(_ nsView: Probe, context: Context) { nsView.apply() }
}

struct MainShellView: View {
    @Bindable var fleet: FleetStore
    @ViewState private var tools = SidebarWindows()
    @Environment(\.openSettings) private var openSettings

    var body: some View {
        NavigationSplitView(columnVisibility: .constant(.all)) {
            WebFaithfulSidebarView(fleet: fleet, tools: tools)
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
                    DragRegion().frame(height: 44)
                    SessionNotices(fleet: fleet)
                    EmptyCanvasView(fleet: fleet)
                }
            }
            .ignoresSafeArea(.container, edges: .top)
            .overlay { ApprovalTray(fleet: fleet) }
        }
        .background(WorkspaceWindowChrome())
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
            CommandPaletteSheet(fleet: fleet, tools: tools)
        }
        .onReceive(NotificationCenter.default.publisher(for: NSWindow.didBecomeKeyNotification)) { note in
            if let window = note.object as? NSWindow { tools.activated(window) }
        }
        .onChange(of: fleet.profiles.map(\.id)) { _, ids in tools.closeRemovedServers(ids) }
        .loftWindow("快速提问", isPresented: $fleet.showQuickAskSheet, updateKey: "\(fleet.queuedQuestion?.conversation.id ?? ""):\(fleet.queuedQuestion?.text ?? "")", onDismiss: { fleet.queuedQuestion = nil }) {
            QuickAskSheet(fleet: fleet, conversation: fleet.queuedQuestion?.conversation ?? fleet.activeConversation,
                          channel: fleet.activeChannel?.channel.id, server: fleet.workspaceServerId,
                          initialQuestion: fleet.queuedQuestion?.text ?? "")
        }
        .onChange(of: fleet.showAdminCenterSheet) { _, requested in
            if requested { openSettings() }
        }
        .onChange(of: fleet.settingsDestination) { _, destination in
            if destination != nil { openSettings() }
        }
        .onChange(of: fleet.showLibrarySheet) { _, requested in
            if requested {
                fleet.showLibrarySheet = false
                tools.open(.library, fleet: fleet)
            }
        }
        .sheet(isPresented: $fleet.showCreateBotSheet, onDismiss: { fleet.sidebarCreationServerId = nil }) {
            CreateBotSheet(fleet: fleet)
        }
        .sheet(isPresented: $fleet.showCreateChannelSheet, onDismiss: { fleet.sidebarCreationServerId = nil }) {
            CreateChannelSheet(fleet: fleet)
        }
        .alert(
            fleet.pendingTLSTrustPrompt?.kind == .pinnedFingerprintMismatch
                ? "服务器 TLS 证书指纹已变更"
                : "确认信任自签名 TLS 证书",
            isPresented: Binding(
                get: { fleet.pendingTLSTrustPrompt != nil },
                set: { presented in
                    if !presented, let current = fleet.pendingTLSTrustPrompt {
                        fleet.dismissTLSTrustPrompt(id: current.id)
                    }
                }
            ),
            presenting: fleet.pendingTLSTrustPrompt
        ) { prompt in
            Button("取消", role: .cancel) { fleet.dismissTLSTrustPrompt(id: prompt.id) }
            Button(prompt.kind == .pinnedFingerprintMismatch ? "更新信任指纹并重连" : "信任此指纹并重连") {
                Task { await fleet.trustObservedTLSCertificate(prompt) }
            }
        } message: { prompt in
            if prompt.kind == .pinnedFingerprintMismatch {
                Text("服务器「\(prompt.serverName)」(\(prompt.host)) 返回的 TLS 证书与此前钉选的指纹不一致。请确认是否为预期的证书更换，谨防中间人攻击。\n新 SHA-256 指纹：\n\(prompt.fingerprint)")
            } else {
                Text("服务器「\(prompt.serverName)」(\(prompt.host)) 返回了未受系统信任的 TLS 证书。\nSHA-256 指纹：\n\(prompt.fingerprint)")
            }
        }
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
    @ViewState private var renamingThread: BotThreadSummary? = nil
    @ViewState private var threadTitleDraft: String = ""
    @ViewState private var deletingThread: BotThreadSummary? = nil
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
            SessionNotices(fleet: fleet)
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
        .alert("重命名窗口", isPresented: Binding(get: { renamingThread != nil }, set: { if !$0 { renamingThread = nil } }), presenting: renamingThread) { thread in
            TextField("窗口名称", text: $threadTitleDraft)
            Button("取消", role: .cancel) { renamingThread = nil }
            Button("保存") {
                let name = threadTitleDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !name.isEmpty, let bot = botSummary else { return }
                renamingThread = nil
                Task {
                    do {
                        try await fleet.sessionClient(conversation.serverProfileId).renameThread(bot: bot.id, key: thread.key, title: name)
                        await fleet.refreshBootstrap(for: conversation.serverProfileId)
                    } catch { fleet.lastActionError = error.localizedDescription }
                }
            }
        }
        .alert("删除窗口「\(deletingThread?.title ?? "")」？", isPresented: Binding(get: { deletingThread != nil }, set: { if !$0 { deletingThread = nil } }), presenting: deletingThread) { thread in
            Button("取消", role: .cancel) { deletingThread = nil }
            Button("删除", role: .destructive) {
                guard let bot = botSummary else { return }
                deletingThread = nil
                Task {
                    do {
                        try await fleet.sessionClient(conversation.serverProfileId).deleteThread(bot: bot.id, key: thread.key)
                        await fleet.refreshBootstrap(for: conversation.serverProfileId)
                        if conversation.key == thread.key, let mainKey = bot.primaryConvKey {
                            await fleet.openConversation(serverProfileId: conversation.serverProfileId, convKey: mainKey)
                        }
                    } catch { fleet.lastActionError = error.localizedDescription }
                }
            }
        } message: { _ in Text("此窗口的对话记录将被永久删除。") }
        .id(target.bucket)
    }

    private var header: some View {
        let title = conversation.botRole == "thread" ? (botSummary?.name ?? conversation.title) : conversation.title
        let doubleAction: (() -> Void)? = conversation.allowsBotRollover ? subject.map { item in
            { fleet.startWorkspaceSession(item) }
        } : nil
        return SessionHeader(title: title, detached: detached, doubleAction: doubleAction) {
            SessionIcon(fleet: fleet, conv: conversation, bot: botSummary, size: 22)
        } card: {
            ConversationInfoCard(fleet: fleet, conv: conversation, bot: botSummary)
        } tabs: {
            if let bot = botSummary, let threads = bot.threads, !threads.isEmpty {
                Divider().frame(height: 16).padding(.horizontal, 4)
                ViewThatFits(in: .horizontal) {
                    botThreadTabRow(bot: bot, threads: threads)
                    ScrollView(.horizontal, showsIndicators: false) {
                        botThreadTabRow(bot: bot, threads: threads)
                    }
                    .frame(maxWidth: 420)
                }
                .frame(height: 28)
            }
        } actions: {
            ConversationActions(fleet: fleet, conv: conversation, bot: botSummary)
        }
    }

    private func botThreadTabRow(bot: BotSummary, threads: [BotThreadSummary]) -> some View {
        let mainKey = bot.mainConvKey ?? bot.sharedConvKey ?? bot.dmConvKey ?? bot.defaultConvKey
        return HStack(spacing: 3) {
            if let mainKey {
                let isMain = conversation.key == mainKey
                Button {
                    Task { await fleet.openConversation(serverProfileId: conversation.serverProfileId, convKey: mainKey) }
                } label: {
                    Text("主会话")
                        .font(.system(size: 12.5, weight: isMain ? .semibold : .regular))
                        .lineLimit(1)
                        .padding(.horizontal, 9).frame(height: 28)
                        .background(isMain ? SidebarPalette.hover : .clear, in: RoundedRectangle(cornerRadius: 8))
                }
                .buttonStyle(.plain)
            }
            ForEach(threads) { thread in
                let selected = conversation.key == thread.key
                let threadTitle = (thread.title?.isEmpty == false ? thread.title! : "并行窗口")
                let hasWorktree = fleet.conversations.first(where: { $0.id == "\(conversation.serverProfileId)::\(thread.key)" })?.worktreeBranch?.isEmpty == false
                Button {
                    Task { await fleet.openConversation(serverProfileId: conversation.serverProfileId, convKey: thread.key) }
                } label: {
                    HStack(spacing: 4) {
                        if thread.busy == true {
                            Circle().fill(SidebarPalette.accent).frame(width: 6, height: 6)
                        } else if (thread.pending ?? 0) > 0 {
                            Circle().fill(Color.orange).frame(width: 6, height: 6)
                        }
                        if hasWorktree {
                            Image(systemName: "arrow.triangle.branch").font(.system(size: 10)).foregroundStyle(.secondary)
                        }
                        Text(threadTitle)
                            .font(.system(size: 12.5, weight: selected ? .semibold : .regular))
                            .lineLimit(1)
                            .frame(maxWidth: 140)
                    }
                    .padding(.horizontal, 9).frame(height: 28)
                    .background(selected ? SidebarPalette.hover : .clear, in: RoundedRectangle(cornerRadius: 8))
                }
                .buttonStyle(.plain)
                .contextMenu {
                    Button("重命名…") {
                        threadTitleDraft = threadTitle
                        renamingThread = thread
                    }
                    Button("归档窗口") {
                        Task {
                            do {
                                try await fleet.sessionClient(conversation.serverProfileId).archiveThread(bot: bot.id, key: thread.key)
                                await fleet.refreshBootstrap(for: conversation.serverProfileId)
                                if conversation.key == thread.key, let mainKey = bot.primaryConvKey, mainKey != thread.key {
                                    await fleet.openConversation(serverProfileId: conversation.serverProfileId, convKey: mainKey)
                                }
                            } catch { fleet.lastActionError = error.localizedDescription }
                        }
                    }
                    Divider()
                    Button("删除窗口…", role: .destructive) {
                        deletingThread = thread
                    }
                }
            }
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
                    ForEach(fleet.sidebarProfiles) { profile in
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
