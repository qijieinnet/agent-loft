import LoftKit
import SwiftUI

struct ChannelDetailView: View {
    let serverProfileId: String
    let channel: ChannelSummary
    @Bindable var fleet: FleetStore
    var showSidebarButton: Bool = false
    var onToggleSidebar: (() -> Void)? = nil

    @ViewState private var showKnowledgeSheet: Bool = false
    @ViewState private var showInfoCard: Bool = false
    @ViewState private var avatarHovered: Bool = false
    @ViewState private var moreHovered: Bool = false

    private var activeTopicId: String? {
        fleet.channelTopicIdByKey["\(serverProfileId)::ch::\(channel.id)"]
    }

    private var messageBucketKey: String {
        fleet.channelMessageBucketKey(serverProfileId: serverProfileId, channelId: channel.id, topicId: activeTopicId)
    }

    /// Mirrors Web `syncChannelTimeline`: only the final non-streaming Bot/Task reply after the last user message gets `.latest`.
    private func latestAssistantMessageId(in messages: [ChannelMessage]) -> String? {
        for msg in messages.reversed() {
            if msg.authorKind == "user" { break }
            if (msg.authorKind == "bot" || msg.authorKind == "task")
                && msg.isStreaming != true && msg.status != "streaming" && msg.status != "waiting" {
                return msg.id
            }
        }
        return nil
    }

    var body: some View {
        let target = ChatTarget.group(serverProfileId, channel, activeTopicId)
        let messages = fleet.channelMessagesById[messageBucketKey] ?? []
        let hasMore = fleet.channelHasMoreById[messageBucketKey] ?? false
        let pending = fleet.pendingInteractionsForChannel(serverProfileId: serverProfileId, channelId: channel.id)
            .filter { $0.channelTopic == activeTopicId }
        let latestId = latestAssistantMessageId(in: messages)

        VStack(spacing: 0) {
            header
            ChatTimeline(lastID: messages.last?.id, tailLength: messages.last?.text.utf8.count ?? 0,
                         ruler: ChatRulerIndex(messages), interactionIDs: pending.map(\.id)) {
                if hasMore {
                    Button("加载更早消息") {
                        Task {
                            await fleet.loadEarlierChannelMessages(serverProfileId: target.server,
                                                                  channelId: channel.id, topicId: target.topic)
                        }
                    }.buttonStyle(.plain).foregroundStyle(SidebarPalette.soft).frame(maxWidth: .infinity)
                }
                ForEach(messages) { msg in
                    ChatRow(
                        target: target,
                        fleet: fleet,
                        message: nil,
                        group: msg,
                        isLatestAssistant: msg.id == latestId
                    )
                    .anchorPreference(key: ChatRowBounds.self, value: .bounds) { [msg.id: $0] }
                    .id(msg.id)
                }
            } interactions: {
                InteractionCardsView(serverProfileId: serverProfileId, interactions: pending, fleet: fleet, channel: channel)
            }
            .id(target.bucket)

            ChatComposer(target: target, fleet: fleet).id(target.bucket)
        }
        .modifier(ChatDrop(target: target, fleet: fleet))
        .sheet(isPresented: $showKnowledgeSheet) {
            ChannelKnowledgeSheet(fleet: fleet, serverProfileId: serverProfileId, channel: channel)
        }
    }

    /// Top bar matching Web `renderChannelTopbar` + `renderChannelTopActions` (`[群头像信息卡] [···]`).
    private var header: some View {
        HStack(spacing: 8) {
            if showSidebarButton, let onToggleSidebar {
                ChatIcon("sidebar.left", "显示侧边栏", action: onToggleSidebar)
            }
            Text(channel.displayTitle).font(.system(size: 15, weight: .semibold)).lineLimit(1)
            if let sub = channel.displaySubtitle {
                Text(sub).font(.system(size: 13)).foregroundStyle(SidebarPalette.faint).lineLimit(1)
            }
            if let topics = channel.topics, !topics.isEmpty {
                Divider().frame(height: 16).padding(.horizontal, 4)
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 3) {
                        topicButton(nil)
                        ForEach(topics) { topic in topicButton(topic) }
                    }
                }
            }
            Spacer(minLength: 0)

            // 群组徽章信息卡（对齐 Web `channelAvatarButton`）
            Button {
                showInfoCard.toggle()
            } label: {
                ChannelBadgeView(channel: channel)
                    .frame(width: 30, height: 30)
                    .background((avatarHovered || showInfoCard) ? SidebarPalette.hover : .clear, in: Circle())
                    .contentShape(Circle())
            }
            .buttonStyle(.plain)
            .onHover { avatarHovered = $0 }
            .help("群组：\(channel.displayTitle)")
            .popover(isPresented: $showInfoCard, arrowEdge: .bottom) {
                channelInfoCard
            }

            // 更多菜单（对齐 Web `renderChannelTopActions`）
            Menu {
                Button {
                    Task { await fleet.resetChannel(serverProfileId: serverProfileId, channelId: channel.id) }
                } label: {
                    Label("开启新对话", systemImage: "plus.bubble")
                }
                Button {
                    Task { await fleet.compactChannel(serverProfileId: serverProfileId, channelId: channel.id) }
                } label: {
                    Label("压缩上下文", systemImage: "arrow.down.right.and.arrow.up.left")
                }
                Divider()
                Button {
                    showKnowledgeSheet = true
                } label: {
                    Label("状态本与记忆", systemImage: "book.closed")
                }
                Button {
                    fleet.inspectorVisible.toggle()
                } label: {
                    Label(fleet.inspectorVisible ? "收起详情与工作区" : "详情与工作区", systemImage: "sidebar.right")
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

    private var channelInfoCard: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 10) {
                ChannelBadgeView(channel: channel)
                    .scaleEffect(1.25)
                    .frame(width: 32, height: 32)
                    .background(ChatColor.soft, in: RoundedRectangle(cornerRadius: 8))
                VStack(alignment: .leading, spacing: 2) {
                    Text(channel.displayTitle).font(.headline).lineLimit(1)
                    if let sub = channel.displaySubtitle {
                        Text(sub).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                    }
                }
                Spacer()
            }

            if let bots = channel.bots, !bots.isEmpty {
                Divider()
                VStack(alignment: .leading, spacing: 6) {
                    Text("群组成员（\(bots.count)）")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    ForEach(bots) { bot in
                        let agent = bot.agent ?? "claude"
                        let catalog = fleet.agentCatalogsByServer[serverProfileId]?.first { $0.id == agent }
                        let modelLabel = ChatModelFormatter.displayModelName(
                            agent: agent,
                            id: bot.model,
                            models: catalog?.models ?? [],
                            defaultModel: catalog?.defaults?.model
                        )
                        HStack(spacing: 8) {
                            MemberAvatar(member: bot)
                            Text(bot.name).font(.callout.weight(.medium)).lineLimit(1)
                            if bot.isLead == true {
                                Text("负责人")
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                                    .padding(.horizontal, 5)
                                    .padding(.vertical, 1)
                                    .background(ChatColor.soft, in: Capsule())
                            }
                            Spacer()
                            Text(modelLabel)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                        }
                    }
                }
            }

            if let cwd = channel.cwd, !cwd.isEmpty {
                Divider()
                HStack(alignment: .top, spacing: 8) {
                    Text("工作目录").font(.caption).foregroundStyle(.secondary).frame(width: 56, alignment: .leading)
                    Text(cwd).font(.caption.monospaced()).lineLimit(2).truncationMode(.middle)
                }
            }
        }
        .padding(14)
        .frame(width: 296)
    }

    private func topicButton(_ topic: ChannelTopicItem?) -> some View {
        let selected = activeTopicId == topic?.id
        return Button {
            Task { await fleet.selectChannelTopic(serverProfileId: serverProfileId, channelId: channel.id, topicId: topic?.id) }
        } label: {
            HStack(spacing: 4) {
                if topic?.isReadOnly == true { Image(systemName: "lock").font(.caption) }
                Text(topic?.title ?? "主话题").lineLimit(1).frame(maxWidth: 160)
                if let count = topic?.unreadCount, count > 0 { Text("\(count)").font(.caption).foregroundStyle(SidebarPalette.accent) }
            }
            .padding(.horizontal, 9).frame(height: 28)
            .background(selected ? SidebarPalette.hover : .clear, in: RoundedRectangle(cornerRadius: 8))
        }.buttonStyle(.plain)
    }
}
