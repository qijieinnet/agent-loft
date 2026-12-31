import LoftKit
import SwiftUI

struct ChannelDetailView: View {
    let serverProfileId: String
    let channel: ChannelSummary
    @Bindable var fleet: FleetStore
    var showSidebarButton: Bool = false
    var onToggleSidebar: (() -> Void)? = nil

    @ViewState private var showKnowledgeSheet: Bool = false

    private var activeTopicId: String? {
        fleet.channelTopicIdByKey["\(serverProfileId)::ch::\(channel.id)"]
    }

    private var messageBucketKey: String {
        fleet.channelMessageBucketKey(serverProfileId: serverProfileId, channelId: channel.id, topicId: activeTopicId)
    }

    var body: some View {
        let target = ChatTarget.group(serverProfileId, channel, activeTopicId)
        let messages = fleet.channelMessagesById[messageBucketKey] ?? []
        let hasMore = fleet.channelHasMoreById[messageBucketKey] ?? false
        let pending = fleet.pendingInteractionsForChannel(serverProfileId: serverProfileId, channelId: channel.id)

        VStack(spacing: 0) {
            header
            ChatTimeline(lastID: messages.last?.id, tailLength: messages.last?.text.utf8.count ?? 0) {
                if hasMore {
                    Button("加载更早消息") {
                        Task {
                            await fleet.loadEarlierChannelMessages(serverProfileId: target.server,
                                                                  channelId: channel.id, topicId: target.topic)
                        }
                    }.buttonStyle(.plain).foregroundStyle(SidebarPalette.soft).frame(maxWidth: .infinity)
                }
                ForEach(messages) { msg in
                    ChatRow(target: target, fleet: fleet, message: nil, group: msg)
                }
            }
            .id(target.bucket)

            InteractionCardsView(serverProfileId: serverProfileId, interactions: pending, fleet: fleet)
                .frame(maxWidth: 820)
            ChatComposer(target: target, fleet: fleet).id(target.bucket)
        }
        .modifier(ChatDrop(target: target, fleet: fleet))
        .sheet(isPresented: $showKnowledgeSheet) {
            ChannelKnowledgeSheet(fleet: fleet, serverProfileId: serverProfileId, channel: channel)
        }
    }

    private var header: some View {
        HStack(spacing: 8) {
            if showSidebarButton, let onToggleSidebar {
                ChatIcon("sidebar.left", "显示侧边栏", action: onToggleSidebar)
            }
            ChannelBadgeView(channel: channel)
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
            ChatIcon("book.closed", "群组状态本与记忆") { showKnowledgeSheet = true }
            ChatIcon("sidebar.right", "详情与工作区") { fleet.inspectorVisible.toggle() }
            Menu {
                Button("开始新对话（插入分隔线）") {
                    Task { await fleet.resetChannel(serverProfileId: serverProfileId, channelId: channel.id) }
                }
                Button("压缩群组上下文") {
                    Task { await fleet.compactChannel(serverProfileId: serverProfileId, channelId: channel.id) }
                }
            } label: { Image(systemName: "ellipsis") }
            .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
            .help("群组操作")
        }
        .padding(.horizontal, 16).frame(height: 44)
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
