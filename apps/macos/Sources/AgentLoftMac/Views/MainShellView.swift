import LoftKit
import SwiftUI

struct MainShellView: View {
    @Bindable var fleet: FleetStore

    var body: some View {
        NavigationSplitView {
            SidebarView(fleet: fleet)
                .navigationSplitViewColumnWidth(min: 230, ideal: 264, max: 340)
        } detail: {
            VStack(spacing: 0) {
                if !fleet.openTabs.isEmpty {
                    SessionTabStrip(fleet: fleet)
                    Divider()
                }
                if let conv = fleet.activeConversation {
                    ConversationDetailView(fleet: fleet, conversation: conv)
                } else {
                    EmptyCanvasView(fleet: fleet)
                }
            }
            .inspector(isPresented: $fleet.inspectorVisible) {
                RouteInspectorView(fleet: fleet)
                    .inspectorColumnWidth(min: 240, ideal: 280, max: 340)
            }
        }
        .toolbar {
            ToolbarItemGroup(placement: .primaryAction) {
                Button {
                    fleet.showAddServerSheet = true
                } label: {
                    Label("添加服务器", systemImage: "plus.circle")
                }
                .help("添加或配置服务器多地址")

                Button {
                    fleet.inspectorVisible.toggle()
                } label: {
                    Label("网络诊断", systemImage: "network")
                }
                .help("查看多路径选路与延迟状态")
            }
        }
        .sheet(isPresented: $fleet.showAddServerSheet) {
            AddServerSheet(fleet: fleet)
        }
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

            Divider()

            List(selection: Binding(
                get: { fleet.activeConversationId },
                set: { newId in
                    if let newId, let conv = fleet.conversations.first(where: { $0.id == newId }) {
                        Task { await fleet.selectConversation(conv) }
                    }
                }
            )) {
                Section("会话") {
                    ForEach(fleet.filteredConversations) { conv in
                        ConversationRow(
                            conv: conv,
                            serverName: fleet.profiles.first(where: { $0.id == conv.serverProfileId })?.name
                        )
                        .tag(conv.id)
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

    var body: some View {
        HStack(spacing: 8) {
            Circle()
                .fill(conv.busy ? Color.orange : Color.accentColor.opacity(0.6))
                .frame(width: 7, height: 7)
            VStack(alignment: .leading, spacing: 2) {
                Text(conv.title)
                    .font(.system(size: 13, weight: .medium))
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
        .padding(.vertical, 2)
    }
}

private struct SessionTabStrip: View {
    @Bindable var fleet: FleetStore

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 4) {
                ForEach(fleet.openTabs) { tab in
                    let active = tab.id == fleet.activeConversationId
                    HStack(spacing: 6) {
                        Circle()
                            .fill(tab.busy ? Color.orange : (active ? Color.accentColor : Color.secondary.opacity(0.4)))
                            .frame(width: 6, height: 6)
                        Text(tab.title)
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
                        Task { await fleet.selectConversation(tab) }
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

    var body: some View {
        VStack(spacing: 0) {
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 12) {
                        ForEach(fleet.activeMessages) { message in
                            MessageBubbleView(message: message)
                                .id(message.id)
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

            Divider()

            VStack(spacing: 6) {
                if !fleet.activeOutbox.isEmpty {
                    HStack(spacing: 6) {
                        Image(systemName: "arrow.triangle.2.circlepath")
                            .font(.caption2)
                        Text("\(fleet.activeOutbox.count) 条待发（联网自动幂等补发）")
                            .font(.caption2)
                        Spacer()
                    }
                    .foregroundStyle(.orange)
                    .padding(.horizontal, 14)
                }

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
                    .disabled(fleet.composerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    .keyboardShortcut(.return, modifiers: [.command])
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
            }
            .background(.ultraThinMaterial)
        }
    }
}

private struct MessageBubbleView: View {
    let message: ChatMessage

    var body: some View {
        HStack {
            if message.role == .user { Spacer(minLength: 48) }
            VStack(alignment: .leading, spacing: 4) {
                if let attributed = try? AttributedString(markdown: message.text) {
                    Text(attributed)
                        .textSelection(.enabled)
                } else {
                    Text(message.text)
                        .textSelection(.enabled)
                }
                if let footer = message.footer, !footer.isEmpty {
                    Text(footer)
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(
                RoundedRectangle(cornerRadius: 12)
                    .fill(message.role == .user ? Color.accentColor.opacity(0.16) : Color.secondary.opacity(0.08))
            )
            if message.role != .user { Spacer(minLength: 48) }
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

private struct RouteInspectorView: View {
    @Bindable var fleet: FleetStore

    var body: some View {
        List {
            Section("本机网络") {
                LabeledContent("状态", value: fleet.networkSnapshot.isSatisfied ? "在线" : "离线")
                LabeledContent("接口", value: fleet.networkSnapshot.interfaceKind.rawValue)
            }
            Section("服务器路由") {
                ForEach(fleet.profiles) { profile in
                    VStack(alignment: .leading, spacing: 4) {
                        HStack {
                            Text("\(profile.icon) \(profile.name)").fontWeight(.medium)
                            Spacer()
                            if let resolved = fleet.resolvedEndpoints[profile.id] {
                                Text("\(resolved.endpoint.kind.displayLabel) \(resolved.latencyMs)ms")
                                    .font(.caption.monospacedDigit())
                                    .foregroundStyle(.green)
                            }
                        }
                        if let serverId = profile.serverId {
                            Text(serverId)
                                .font(.caption2.monospaced())
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                        }
                    }
                    .padding(.vertical, 2)
                }
            }
        }
    }
}
