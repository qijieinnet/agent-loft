import AppKit
import LoftKit
import SwiftUI
import UniformTypeIdentifiers

struct MainShellView: View {
    @Bindable var fleet: FleetStore
    @ViewState private var showTerminalSheet = false
    @ViewState private var showMemosSheet = false
    @ViewState private var showTasksMemorySheet = false

    var body: some View {
        NavigationSplitView {
            SidebarView(fleet: fleet)
                .navigationSplitViewColumnWidth(min: 240, ideal: 274, max: 350)
        } detail: {
            VStack(spacing: 0) {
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
                    showMemosSheet = true
                } label: {
                    Label("备忘录", systemImage: "note.text")
                }
                .help("打开原生备忘录工作台")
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

                Button {
                    showTerminalSheet = true
                } label: {
                    Label("终端", systemImage: "terminal")
                }
                .help("打开当前服务器的交互式原生终端")
                .disabled(activeServerIdForTerminal == nil)

                Button {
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
        .sheet(isPresented: $fleet.showAddServerSheet) {
            AddServerSheet(fleet: fleet)
        }
        .sheet(isPresented: $fleet.showNewConversationSheet) {
            NewConversationSheet(fleet: fleet)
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
    }

    private var activeServerIdForTerminal: String? {
        fleet.activeTab?.serverProfileId ?? fleet.selectedServerFilterId ?? fleet.profiles.first?.id
    }
}

private struct SidebarView: View {
    @Bindable var fleet: FleetStore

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
                        }
                    }
                }

                Section("会话") {
                    ForEach(fleet.filteredConversations) { conv in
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
                    }
                }
            }
            .listStyle(.sidebar)
        }
    }

    private func statusColor(_ status: ServerConnectionStatus?) -> Color {
        switch status {
        case .connected: return .green
        case .probing, .connecting: return .orange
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
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
        }
        .background(.bar)
    }
}

private struct ConversationDetailView: View {
    @Bindable var fleet: FleetStore
    let conversation: ConversationSummary
    @ViewState private var showModelPopover = false
    @ViewState private var showFileImporter = false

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
                .onChange(of: fleet.activeMessages.count) { _, _ in
                    if let last = fleet.activeMessages.last {
                        withAnimation(.easeOut(duration: 0.15)) {
                            proxy.scrollTo(last.id, anchor: .bottom)
                        }
                    }
                }
            }

            InteractionCardsView(serverProfileId: conversation.serverProfileId, interactions: pending, fleet: fleet)

            Divider()

            VStack(spacing: 6) {
                if !fleet.activeOutbox.isEmpty {
                    HStack(spacing: 6) {
                        Image(systemName: "arrow.triangle.2.circlepath").font(.caption2)
                        Text("\(fleet.activeOutbox.count) 条待发（联网自动幂等补发）").font(.caption2)
                        Spacer()
                    }
                    .foregroundStyle(.orange)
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
                    .help("添加附件或图片")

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
                    TextField("输入消息…", text: $fleet.composerText, axis: .vertical)
                        .lineLimit(1...6)
                        .textFieldStyle(.plain)
                        .padding(10)
                        .background(RoundedRectangle(cornerRadius: 10).fill(.quaternary.opacity(0.5)))
                        .onSubmit {
                            Task { await fleet.sendCurrentDraft() }
                        }

                    Button {
                        Task { await fleet.sendCurrentDraft() }
                    } label: {
                        Image(systemName: "arrow.up.circle.fill")
                            .font(.title2)
                    }
                    .buttonStyle(.plain)
                    .disabled(fleet.composerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && staged.isEmpty)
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
        }
        .padding(12)
        .frame(width: 300)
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
                    MarkdownBlocksView(text: message.text)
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
                    Text(footer)
                        .font(.caption2)
                        .foregroundStyle(.secondary)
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

    var body: some View {
        Group {
            if let image {
                Image(nsImage: image)
                    .resizable()
                    .scaledToFit()
                    .frame(maxWidth: 260, maxHeight: 180)
                    .clipShape(RoundedRectangle(cornerRadius: 8))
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

    var body: some View {
        VStack(spacing: 16) {
            Image(systemName: "sparkles")
                .font(.system(size: 36, weight: .light))
                .foregroundStyle(.secondary)

            HStack(spacing: 10) {
                ForEach(fleet.profiles) { profile in
                    HStack(spacing: 6) {
                        Circle()
                            .fill(fleet.statuses[profile.id]?.isConnected == true ? Color.green : Color.orange)
                            .frame(width: 7, height: 7)
                        Text("\(profile.icon) \(profile.name)")
                            .font(.callout.weight(.medium))
                        if let resolved = fleet.resolvedEndpoints[profile.id] {
                            Text("\(resolved.endpoint.kind.displayLabel) · \(resolved.latencyMs)ms")
                                .font(.caption2.monospacedDigit())
                                .foregroundStyle(.secondary)
                        }
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 7)
                    .background(Capsule().fill(.quaternary.opacity(0.6)))
                }
            }

            Button {
                fleet.showAddServerSheet = true
            } label: {
                Label("连接服务器", systemImage: "plus")
            }
            .buttonStyle(.borderedProminent)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}
