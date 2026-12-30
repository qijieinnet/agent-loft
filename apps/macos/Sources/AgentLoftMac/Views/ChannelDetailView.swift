import LoftKit
import SwiftUI

struct ChannelDetailView: View {
    let serverProfileId: String
    let channel: ChannelSummary
    @Bindable var fleet: FleetStore

    @ViewState private var draftText: String = ""
    @ViewState private var mentionedBotIds: Set<String> = []

    private var channelFullId: String { "\(serverProfileId)::ch::\(channel.id)" }

    var body: some View {
        let messages = fleet.channelMessagesById[channelFullId] ?? []
        let pending = fleet.pendingInteractionsForChannel(serverProfileId: serverProfileId, channelId: channel.id)

        VStack(spacing: 0) {
            // Compact group header bar
            HStack(spacing: 10) {
                Text(channel.displayIcon).font(.title3)
                Text(channel.displayTitle).font(.headline)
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

            Divider()

            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 12) {
                        ForEach(messages) { msg in
                            ChannelMessageBubble(message: msg)
                                .id(msg.id)
                        }
                    }
                    .padding(16)
                }
                .onChange(of: messages.count) { _, _ in
                    if let last = messages.last {
                        withAnimation(.easeOut(duration: 0.15)) {
                            proxy.scrollTo(last.id, anchor: .bottom)
                        }
                    }
                }
            }

            InteractionCardsView(serverProfileId: serverProfileId, interactions: pending, fleet: fleet)

            Divider()

            VStack(spacing: 6) {
                if let bots = channel.bots, !bots.isEmpty {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 6) {
                            ForEach(bots) { bot in
                                let selected = mentionedBotIds.contains(bot.botId)
                                Button {
                                    if selected {
                                        mentionedBotIds.remove(bot.botId)
                                    } else {
                                        mentionedBotIds.insert(bot.botId)
                                    }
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
                    TextField("在 #\(channel.displayTitle) 发消息…", text: $draftText, axis: .vertical)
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
                    .disabled(draftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    .keyboardShortcut(.return, modifiers: [.command])
                }
                .padding(.horizontal, 14)
                .padding(.bottom, 10)
            }
            .padding(.top, 8)
            .background(.ultraThinMaterial)
        }
    }

    private func sendChannelDraft() {
        let trimmed = draftText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        let targets = Array(mentionedBotIds)
        draftText = ""
        mentionedBotIds.removeAll()
        Task {
            await fleet.sendChannelMessage(
                serverProfileId: serverProfileId,
                channelId: channel.id,
                text: trimmed,
                targetBotIds: targets
            )
        }
    }
}

private struct ChannelMessageBubble: View {
    let message: ChannelMessage

    private var isUser: Bool { message.senderType == "user" }

    var body: some View {
        HStack(alignment: .top) {
            if isUser { Spacer(minLength: 48) }
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    Text(message.senderName)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(isUser ? Color.accentColor : .primary)
                    if let model = message.model, !model.isEmpty {
                        Text(model)
                            .font(.caption2)
                            .foregroundStyle(.tertiary)
                    }
                    if message.isStreaming == true {
                        ProgressView()
                            .controlSize(.mini)
                    }
                }
                MarkdownBlocksView(text: message.text)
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
