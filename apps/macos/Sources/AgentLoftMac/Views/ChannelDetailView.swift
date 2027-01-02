import LoftKit
import SwiftUI

struct ChannelDetailView: View {
    let serverProfileId: String
    let channel: ChannelSummary
    @Bindable var fleet: FleetStore
    var detached = true

    @ViewState private var localTopicId: String? = nil
    @ViewState private var prependAnchorToken: Int = 0
    @ViewState private var renamingTopic: ChannelTopicItem? = nil
    @ViewState private var topicTitleDraft: String = ""
    @ViewState private var deletingTopic: ChannelTopicItem? = nil

    private var subject: WorkspaceSubject {
        .init(server: serverProfileId, kind: .channel, id: channel.id)
    }

    private var activeTopicId: String? {
        detached ? localTopicId : fleet.channelTopicIdByKey["\(serverProfileId)::ch::\(channel.id)"]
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
        let hasMore = fleet.channelHasMoreById[messageBucketKey] ?? false
        let loadingEarlier = fleet.loadingEarlierChannelBuckets.contains(messageBucketKey)
        let pending = fleet.pendingInteractionsForChannel(serverProfileId: serverProfileId, channelId: channel.id)
            .filter { $0.channelTopic == activeTopicId }
        let latestId = latestAssistantMessageId(in: messages)
        let streaming = messages.firstIndex { $0.isStreaming == true || $0.status == "streaming" }
        // A queued send belongs below the current reply. Keep its ID until the server starts it,
        // regardless of whether the POST acknowledgement or the message arrived first.
        let pin = fleet.sentMessagePins[target.bucket].flatMap { id in
            messages.last { $0.id == id && $0.status != "queued" && $0.status != "cancelled" }?.id
        }

        VStack(spacing: 0) {
            header
            SessionNotices(fleet: fleet)
            ChatTimeline(lastID: messages.last?.id,
                         ruler: ChatRulerIndex(messages), interactionIDs: pending.map(\.id),
                         pinID: pin, prependAnchorToken: prependAnchorToken) {
                if hasMore {
                    Button {
                        prependAnchorToken += 1
                        Task {
                            await fleet.loadEarlierChannelMessages(serverProfileId: target.server,
                                                                  channelId: channel.id, topicId: target.topic)
                        }
                    } label: {
                        HStack(spacing: 6) {
                            if loadingEarlier { ProgressView().controlSize(.mini) }
                            Text(loadingEarlier ? "正在加载更早消息…" : "加载更早消息")
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 6)
                    }
                    .buttonStyle(.plain)
                    .foregroundStyle(SidebarPalette.soft)
                    .disabled(loadingEarlier)
                }
                TranscriptRows(rows: messages, liveStart: streaming ?? messages.endIndex) { msg in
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
        .modifier(WorkspaceSettingsHost(fleet: fleet, subject: subject, detached: detached))
        .alert("重命名话题", isPresented: Binding(get: { renamingTopic != nil }, set: { if !$0 { renamingTopic = nil } }), presenting: renamingTopic) { topic in
            TextField("话题名称", text: $topicTitleDraft)
            Button("取消", role: .cancel) { renamingTopic = nil }
            Button("保存") {
                let name = topicTitleDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !name.isEmpty else { return }
                renamingTopic = nil
                Task {
                    do {
                        try await fleet.sessionClient(serverProfileId).renameTopic(channel: channel.id, id: topic.id, title: name)
                        await fleet.refreshBootstrap(for: serverProfileId)
                    } catch { fleet.lastActionError = error.localizedDescription }
                }
            }
        }
        .alert("删除话题「\(deletingTopic?.title ?? "")」？", isPresented: Binding(get: { deletingTopic != nil }, set: { if !$0 { deletingTopic = nil } }), presenting: deletingTopic) { topic in
            Button("取消", role: .cancel) { deletingTopic = nil }
            Button("删除", role: .destructive) {
                deletingTopic = nil
                Task {
                    do {
                        try await fleet.sessionClient(serverProfileId).deleteTopic(channel: channel.id, id: topic.id)
                        if activeTopicId == topic.id {
                            if detached { localTopicId = nil }
                            else { await fleet.selectChannelTopic(serverProfileId: serverProfileId, channelId: channel.id, topicId: nil) }
                        }
                        await fleet.refreshBootstrap(for: serverProfileId)
                    } catch { fleet.lastActionError = error.localizedDescription }
                }
            }
        } message: { _ in Text("此话题中的聊天记录将被永久删除。") }
        .id(subject)
    }

    private var header: some View {
        SessionHeader(title: channel.displayTitle, detached: detached,
                      doubleAction: channel.archivedAt == nil ? { fleet.startWorkspaceSession(subject) } : nil) {
            ChannelBadgeView(channel: channel, size: 22)
        } card: {
            ChannelInfoCard(fleet: fleet, server: serverProfileId, channel: channel)
        } tabs: {
            if let topics = channel.topics, !topics.isEmpty {
                Divider().frame(height: 16).padding(.horizontal, 4)
                ViewThatFits(in: .horizontal) {
                    topicTabRow(topics)
                    ScrollView(.horizontal, showsIndicators: false) {
                        topicTabRow(topics)
                    }
                    .frame(maxWidth: 420)
                }
                .frame(height: 28)
            }
        } actions: {
            ChannelActions(fleet: fleet, server: serverProfileId, channel: channel)
        }
        .id("\(serverProfileId)::\(channel.id)")
    }

    private func topicTabRow(_ topics: [ChannelTopicItem]) -> some View {
        HStack(spacing: 3) {
            topicButton(nil)
            ForEach(topics) { topic in topicButton(topic) }
        }
    }

    private func topicButton(_ topic: ChannelTopicItem?) -> some View {
        let selected = activeTopicId == topic?.id
        let isBusy = topic == nil ? (channel.mainState?.busy == true) : (topic?.busy == true)
        let pendingCount = topic?.pendingCount ?? 0
        return Button {
            if detached {
                localTopicId = topic?.id
                Task { await fleet.syncChannelDelta(serverProfileId: serverProfileId, channelId: channel.id, topicId: topic?.id) }
            } else {
                Task { await fleet.selectChannelTopic(serverProfileId: serverProfileId, channelId: channel.id, topicId: topic?.id) }
            }
        } label: {
            HStack(spacing: 4) {
                if isBusy {
                    Circle().fill(SidebarPalette.accent).frame(width: 6, height: 6)
                } else if pendingCount > 0 {
                    Circle().fill(Color.orange).frame(width: 6, height: 6)
                }
                if let topic, topic.isReadOnly {
                    Image(systemName: topic.mode == "ask" || topic.id.hasPrefix("ask_") ? "questionmark.bubble" : "eye")
                        .font(.system(size: 10.5))
                        .foregroundStyle(.secondary)
                }
                Text(topic?.title ?? "主话题")
                    .font(.system(size: 12.5, weight: selected ? .semibold : .regular))
                    .lineLimit(1)
                    .frame(maxWidth: 140)
                if let count = topic?.unreadCount, count > 0 {
                    Text("\(count)")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(SidebarPalette.accent)
                }
            }
            .padding(.horizontal, 9).frame(height: 28)
            .background(selected ? SidebarPalette.hover : .clear, in: RoundedRectangle(cornerRadius: 8))
        }
        .buttonStyle(.plain)
        .contextMenu {
            if let topic {
                Button("重命名…") {
                    topicTitleDraft = topic.title
                    renamingTopic = topic
                }
                Button("归档话题") {
                    Task {
                        do {
                            try await fleet.sessionClient(serverProfileId).archiveTopic(channel: channel.id, id: topic.id)
                            if activeTopicId == topic.id {
                                if detached { localTopicId = nil }
                                else { await fleet.selectChannelTopic(serverProfileId: serverProfileId, channelId: channel.id, topicId: nil) }
                            }
                            await fleet.refreshBootstrap(for: serverProfileId)
                        } catch { fleet.lastActionError = error.localizedDescription }
                    }
                }
                Divider()
                Button("删除话题…", role: .destructive) {
                    deletingTopic = topic
                }
            }
        }
    }
}
