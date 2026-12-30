import LoftKit
import SwiftUI

struct ChannelDetailView: View {
    let serverProfileId: String
    let channel: ChannelSummary
    @Bindable var fleet: FleetStore

    @ViewState private var lastTrailingMessageId: String? = nil
    @ViewState private var showKnowledgeSheet: Bool = false

    private var activeTopicId: String? {
        fleet.channelTopicIdByKey["\(serverProfileId)::ch::\(channel.id)"]
    }

    private var messageBucketKey: String {
        fleet.channelMessageBucketKey(serverProfileId: serverProfileId, channelId: channel.id, topicId: activeTopicId)
    }

    private var mentionedBotIds: Set<String> {
        fleet.mentionedBotIdsByChannelBucket[messageBucketKey] ?? []
    }

    private var draftBinding: Binding<String> {
        Binding(
            get: { fleet.draftTextByChannelBucket[messageBucketKey] ?? "" },
            set: { fleet.draftTextByChannelBucket[messageBucketKey] = $0 }
        )
    }

    var body: some View {
        let messages = fleet.channelMessagesById[messageBucketKey] ?? []
        let hasMore = fleet.channelHasMoreById[messageBucketKey] ?? false
        let pending = fleet.pendingInteractionsForChannel(serverProfileId: serverProfileId, channelId: channel.id)
        let schedule = fleet.channelScheduleById["\(serverProfileId)::ch::\(channel.id)"] ?? []

        VStack(spacing: 0) {
            // Header bar: title + subtitle + live bot badges + stop
            HStack(spacing: 10) {
                ChannelBadgeView(channel: channel, size: 22)
                HStack(spacing: 6) {
                    Text(channel.displayTitle).font(.headline)
                    if let sub = channel.displaySubtitle {
                        Text(sub)
                            .font(.callout)
                            .foregroundStyle(.secondary)
                    }
                }
                if let bots = channel.bots, !bots.isEmpty {
                    HStack(spacing: 4) {
                        ForEach(bots) { bot in
                            HStack(spacing: 4) {
                                Circle()
                                    .fill(bot.busy == true ? Color.orange : Color.green.opacity(0.7))
                                    .frame(width: 6, height: 6)
                                Text(bot.name)
                                    .font(.caption2)
                            }
                            .padding(.horizontal, 7)
                            .padding(.vertical, 3)
                            .background(Capsule().fill(Color.primary.opacity(0.06)))
                        }
                    }
                }
                Spacer()
                Button {
                    showKnowledgeSheet = true
                } label: {
                    Label("状态本与记忆", systemImage: "book.closed")
                        .font(.caption)
                }
                .controlSize(.small)
                .help("查看或编辑群组共享工作状态本与长期记忆")

                Menu {
                    Button("开始新对话（插入分隔线）") {
                        Task { await fleet.resetChannel(serverProfileId: serverProfileId, channelId: channel.id) }
                    }
                    Button("压缩群组上下文") {
                        Task { await fleet.compactChannel(serverProfileId: serverProfileId, channelId: channel.id) }
                    }
                } label: {
                    Image(systemName: "ellipsis.circle")
                        .font(.callout)
                }
                .menuStyle(.borderlessButton)
                .frame(width: 24)
                .help("群组上下文操作")

                if channel.busy == true {
                    Button {
                        Task { await fleet.stopChannel(serverProfileId: serverProfileId, channelId: channel.id) }
                    } label: {
                        Label("停止", systemImage: "stop.circle.fill")
                            .font(.caption)
                    }
                    .buttonStyle(.bordered)
                    .tint(.red)
                    .controlSize(.small)
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 10)
            .background(.bar)

            // Multi-topic pill bar
            if let topics = channel.topics, !topics.isEmpty {
                Divider()
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        TopicPill(title: "主话题", isReadOnly: false, unread: 0, selected: activeTopicId == nil) {
                            Task { await fleet.selectChannelTopic(serverProfileId: serverProfileId, channelId: channel.id, topicId: nil) }
                        }
                        ForEach(topics) { topic in
                            TopicPill(
                                title: topic.title,
                                isReadOnly: topic.isReadOnly,
                                unread: topic.unreadCount ?? 0,
                                selected: activeTopicId == topic.id
                            ) {
                                Task { await fleet.selectChannelTopic(serverProfileId: serverProfileId, channelId: channel.id, topicId: topic.id) }
                            }
                        }
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 6)
                }
                .background(.bar.opacity(0.7))
            }

            Divider()

            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 12) {
                        if hasMore {
                            Button("加载更早消息") {
                                Task {
                                    await fleet.loadEarlierChannelMessages(
                                        serverProfileId: serverProfileId,
                                        channelId: channel.id,
                                        topicId: activeTopicId
                                    )
                                }
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                            .frame(maxWidth: .infinity)
                        }

                        ForEach(messages) { msg in
                            ChannelMessageBubble(
                                message: msg,
                                onQuote: { fleet.quoteByChannelBucket[messageBucketKey] = msg },
                                onQuickAsk: { fleet.openQuickAsk(withSeed: msg.text) },
                                onDelete: {
                                    Task {
                                        await fleet.deleteChannelMessage(
                                            serverProfileId: serverProfileId,
                                            channelId: channel.id,
                                            messageId: msg.id,
                                            topicId: activeTopicId
                                        )
                                    }
                                },
                                onToAssistant: { prompt, payload in
                                    let extra = payload.isEmpty ? "" : "\n" + payload.map { "\($0.key): \($0.value)" }.joined(separator: ", ")
                                    Task {
                                        await fleet.sendChannelMessage(
                                            serverProfileId: serverProfileId,
                                            channelId: channel.id,
                                            text: prompt + extra,
                                            topicId: activeTopicId,
                                            targetBotIds: []
                                        )
                                    }
                                }
                            )
                            .id(msg.id)
                        }
                    }
                    .padding(16)
                }
                // Only auto-scroll when the TRAILING (newest) message changes, NOT when prepending earlier history (fixes P2-05)
                .onChange(of: messages.last?.id) { _, newLastId in
                    if let newLastId, newLastId != lastTrailingMessageId {
                        lastTrailingMessageId = newLastId
                        withAnimation(.easeOut(duration: 0.15)) {
                            proxy.scrollTo(newLastId, anchor: .bottom)
                        }
                    }
                }
            }

            // Live task schedule strip
            if !schedule.isEmpty {
                Divider()
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ProgressView().controlSize(.mini)
                        ForEach(schedule) { item in
                            HStack(spacing: 4) {
                                Text(item.botName ?? item.botId ?? "Bot")
                                    .font(.caption2.weight(.semibold))
                                if let state = item.state {
                                    Text(state).font(.caption2).foregroundStyle(.secondary)
                                }
                            }
                            .padding(.horizontal, 7)
                            .padding(.vertical, 3)
                            .background(Capsule().fill(Color.orange.opacity(0.14)))
                        }
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 5)
                }
                .background(Color.orange.opacity(0.05))
            }

            InteractionCardsView(serverProfileId: serverProfileId, interactions: pending, fleet: fleet)

            Divider()

            let channelOutbox = fleet.outboxForChannel(serverProfileId: serverProfileId, channelId: channel.id, topicId: activeTopicId)
            VStack(spacing: 6) {
                if !channelOutbox.isEmpty {
                    let expired = channelOutbox.filter(\.isPastIdempotencyWindow)
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(spacing: 6) {
                            Image(systemName: "arrow.triangle.2.circlepath").font(.caption2)
                            Text("\(channelOutbox.count) 条群消息待发（联网自动幂等补发）").font(.caption2)
                            Spacer()
                        }
                        .foregroundStyle(.orange)
                        ForEach(expired) { entry in
                            HStack(spacing: 8) {
                                Text("超过 24h 幂等期：\(entry.text.prefix(28))")
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                                Spacer()
                                Button("确认重发") {
                                    Task { await fleet.confirmResendExpiredOutbox(entry) }
                                }
                                .controlSize(.mini)
                                .buttonStyle(.borderedProminent)
                                Button("放弃") {
                                    Task { await fleet.discardOutboxEntry(entry) }
                                }
                                .controlSize(.mini)
                            }
                        }
                    }
                    .padding(.horizontal, 14)
                }

                if let quote = fleet.quoteByChannelBucket[messageBucketKey] {
                    HStack(spacing: 6) {
                        Image(systemName: "arrowshape.turn.up.left.fill").font(.caption2).foregroundStyle(Color.accentColor)
                        Text("引用 \(quote.authorName)：\(quote.text)")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                        Spacer()
                        Button {
                            fleet.quoteByChannelBucket.removeValue(forKey: messageBucketKey)
                        } label: {
                            Image(systemName: "xmark.circle.fill").font(.caption2)
                        }
                        .buttonStyle(.plain)
                    }
                    .padding(.horizontal, 14)
                }

                if let bots = channel.bots, !bots.isEmpty {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 6) {
                            ForEach(bots) { bot in
                                let selected = mentionedBotIds.contains(bot.botId)
                                Button {
                                    var set = fleet.mentionedBotIdsByChannelBucket[messageBucketKey] ?? []
                                    if selected {
                                        set.remove(bot.botId)
                                    } else {
                                        set.insert(bot.botId)
                                    }
                                    fleet.mentionedBotIdsByChannelBucket[messageBucketKey] = set
                                } label: {
                                    Text("@\(bot.name)")
                                        .font(.caption2.weight(selected ? .semibold : .regular))
                                        .padding(.horizontal, 8)
                                        .padding(.vertical, 3)
                                        .background(Capsule().fill(selected ? Color.accentColor.opacity(0.2) : Color.primary.opacity(0.06)))
                                }
                                .buttonStyle(.plain)
                            }
                        }
                        .padding(.horizontal, 14)
                    }
                }

                HStack(alignment: .bottom, spacing: 8) {
                    TextField("在 #\(channel.displayTitle) 发消息…", text: draftBinding, axis: .vertical)
                        .lineLimit(1...6)
                        .textFieldStyle(.plain)
                        .padding(10)
                        .background(RoundedRectangle(cornerRadius: 10).fill(.quaternary.opacity(0.5)))
                        .onSubmit {
                            sendChannelDraft()
                        }

                    Button {
                        sendChannelDraft()
                    } label: {
                        Image(systemName: "arrow.up.circle.fill")
                            .font(.title2)
                    }
                    .buttonStyle(.plain)
                    .disabled((fleet.draftTextByChannelBucket[messageBucketKey] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    .keyboardShortcut(.return, modifiers: [.command])
                }
                .padding(.horizontal, 14)
                .padding(.bottom, 10)
            }
            .padding(.top, 8)
            .background(.ultraThinMaterial)
        }
        .sheet(isPresented: $showKnowledgeSheet) {
            ChannelKnowledgeSheet(fleet: fleet, serverProfileId: serverProfileId, channel: channel)
        }
    }

    private func sendChannelDraft() {
        // Capture full immutable send target & draft snapshot BEFORE creating async Task (fixes P1-07 & P1-03)
        let capturedServerId = serverProfileId
        let capturedChannelId = channel.id
        let capturedTopicId = activeTopicId
        let bucket = fleet.channelMessageBucketKey(serverProfileId: capturedServerId, channelId: capturedChannelId, topicId: capturedTopicId)
        let rawOriginal = fleet.draftTextByChannelBucket[bucket] ?? ""
        let trimmed = rawOriginal.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        let capturedMentions = fleet.mentionedBotIdsByChannelBucket[bucket] ?? []
        let targets = Array(capturedMentions)
        let quote = fleet.quoteByChannelBucket[bucket]
        Task {
            let enqueued = await fleet.sendChannelMessage(
                serverProfileId: capturedServerId,
                channelId: capturedChannelId,
                text: trimmed,
                topicId: capturedTopicId,
                targetBotIds: targets,
                replyToId: quote?.id,
                quoteText: quote.map { String($0.text.prefix(160)) }
            )
            // Only clear draft/quote/mentions AFTER SQLite outbox persistence succeeds AND ONLY if user hasn't typed a new draft (fixes P1-03)
            if enqueued {
                if fleet.draftTextByChannelBucket[bucket] == rawOriginal {
                    fleet.draftTextByChannelBucket[bucket] = ""
                }
                if fleet.quoteByChannelBucket[bucket]?.id == quote?.id {
                    fleet.quoteByChannelBucket.removeValue(forKey: bucket)
                }
                if fleet.mentionedBotIdsByChannelBucket[bucket] == capturedMentions {
                    fleet.mentionedBotIdsByChannelBucket.removeValue(forKey: bucket)
                }
            }
        }
    }
}

private struct TopicPill: View {
    let title: String
    let isReadOnly: Bool
    let unread: Int
    let selected: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 4) {
                if isReadOnly {
                    Image(systemName: "lock.fill").font(.system(size: 9))
                }
                Text(title).font(.caption.weight(selected ? .semibold : .regular))
                if unread > 0 {
                    Text("\(unread)")
                        .font(.caption2.monospacedDigit())
                        .padding(.horizontal, 5)
                        .background(Capsule().fill(Color.accentColor))
                        .foregroundStyle(.white)
                }
            }
            .padding(.horizontal, 9)
            .padding(.vertical, 4)
            .background(Capsule().fill(selected ? Color.accentColor.opacity(0.18) : Color.primary.opacity(0.06)))
        }
        .buttonStyle(.plain)
    }
}

private struct ChannelMessageBubble: View {
    let message: ChannelMessage
    let onQuote: () -> Void
    let onQuickAsk: () -> Void
    let onDelete: () -> Void
    let onToAssistant: (String, [String: String]) -> Void

    private var isUser: Bool { message.authorKind == "user" }
    private var isSystem: Bool { message.authorKind == "system" }

    var body: some View {
        if isSystem {
            Text(message.text)
                .font(.caption)
                .foregroundStyle(.secondary)
                .frame(maxWidth: .infinity, alignment: .center)
                .padding(.vertical, 2)
        } else {
            HStack(alignment: .top) {
                if isUser { Spacer(minLength: 48) }
                VStack(alignment: .leading, spacing: 5) {
                    HStack(spacing: 6) {
                        Text(message.authorName)
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(isUser ? Color.accentColor : .primary)
                        if let model = message.model, !model.isEmpty {
                            Text(model)
                                .font(.caption2)
                                .foregroundStyle(.tertiary)
                        }
                        if message.isStreaming == true {
                            ProgressView().controlSize(.mini)
                        }
                        Spacer(minLength: 8)
                        Button {
                            onQuote()
                        } label: {
                            Image(systemName: "arrowshape.turn.up.left")
                                .font(.caption2)
                                .foregroundStyle(.tertiary)
                        }
                        .buttonStyle(.plain)
                        .help("引用此消息")

                        Button {
                            onQuickAsk()
                        } label: {
                            Image(systemName: "bolt.circle")
                                .font(.caption2)
                                .foregroundStyle(.tertiary)
                        }
                        .buttonStyle(.plain)
                        .help("基于此消息快速提问")

                        Button(role: .destructive) {
                            onDelete()
                        } label: {
                            Image(systemName: "trash")
                                .font(.caption2)
                                .foregroundStyle(.tertiary)
                        }
                        .buttonStyle(.plain)
                        .help("删除此消息")
                    }

                    if let quote = message.quoteText, !quote.isEmpty {
                        Text(quote)
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(RoundedRectangle(cornerRadius: 6).fill(Color.primary.opacity(0.05)))
                    }

                    if !message.steps.isEmpty {
                        CollapsibleStepsView(steps: message.steps.map(\.text))
                    }

                    MarkdownBlocksView(text: message.text, onToAssistant: onToAssistant)

                    if let footer = message.footer, !footer.isEmpty {
                        Text(footer).font(.caption2).foregroundStyle(.secondary)
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 9)
                .background(
                    RoundedRectangle(cornerRadius: 12)
                        .fill(isUser ? Color.accentColor.opacity(0.14) : Color.secondary.opacity(0.08))
                )
                if !isUser { Spacer(minLength: 48) }
            }
        }
    }
}
