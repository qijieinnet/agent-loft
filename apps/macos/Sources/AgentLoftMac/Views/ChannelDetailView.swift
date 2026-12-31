import LoftKit
import SwiftUI

struct ChannelDetailView: View {
    let serverProfileId: String
    let channel: ChannelSummary
    @Bindable var fleet: FleetStore
    var detached = true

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
        let messages = fleet.channelTimelineMessages(in: messageBucketKey)
        let streaming = messages.last(where: { $0.isStreaming == true || $0.status == "streaming" })
        let hasMore = fleet.channelHasMoreById[messageBucketKey] ?? false
        let pending = fleet.pendingInteractionsForChannel(serverProfileId: serverProfileId, channelId: channel.id)
            .filter { $0.channelTopic == activeTopicId }
        let latestId = latestAssistantMessageId(in: messages)

        VStack(spacing: 0) {
            header
            if !detached { SessionNotices(fleet: fleet) }
            ChatTimeline(lastID: messages.last?.id, tailLength: (streaming ?? messages.last)?.text.utf8.count ?? 0,
                         ruler: ChatRulerIndex(messages), interactionIDs: pending.map(\.id),
                         pinID: fleet.sentMessagePins[target.bucket]) {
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
        .modifier(ComposerModelLayer(target: target, fleet: fleet))
        .modifier(ChatDrop(target: target, fleet: fleet))
    }

    private var header: some View {
        SessionHeader(title: channel.displayTitle, detached: detached) {
            ChannelBadgeView(channel: channel, size: 22)
        } card: {
            ChannelInfoCard(fleet: fleet, server: serverProfileId, channel: channel)
        } tabs: {
            if let topics = channel.topics, !topics.isEmpty {
                Divider().frame(height: 16).padding(.horizontal, 4)
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 3) {
                        topicButton(nil)
                        ForEach(topics) { topic in topicButton(topic) }
                    }
                }.frame(height: 28)
            }
        } actions: {
            ChannelActions(fleet: fleet, server: serverProfileId, channel: channel)
        }
        .id("\(serverProfileId)::\(channel.id)")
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
