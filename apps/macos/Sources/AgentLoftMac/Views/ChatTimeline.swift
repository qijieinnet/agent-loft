import AppKit
import LoftKit
import SwiftUI

enum ChatColor {
    static let background = SidebarPalette.gray(0xff, 0x21)
    static let input = SidebarPalette.gray(0xff, 0x30)
    static let user = SidebarPalette.gray(0xf0, 0x30)
    static let soft = SidebarPalette.gray(0xf4, 0x2a)
}

struct ChatIcon: View {
    let symbol: String
    let title: String
    let size: CGFloat
    let action: () -> Void
    @ViewState private var hovered = false

    init(_ symbol: String, _ title: String, size: CGFloat = 32, action: @escaping () -> Void) {
        self.symbol = symbol
        self.title = title
        self.size = size
        self.action = action
    }

    var body: some View {
        Button(action: action) {
            Image(systemName: symbol)
                .font(.system(size: size > 26 ? 15 : 13))
                .frame(width: size, height: size)
                .background(hovered ? SidebarPalette.hover : .clear, in: Circle())
                .contentShape(Circle())
        }.buttonStyle(.plain).help(title).accessibilityLabel(title).onHover { hovered = $0 }
    }
}

struct MemberAvatar: View {
    let member: ChannelBotItem
    var body: some View {
        let source = member.avatar ?? member.expert?.icon
        let emoji = source?.hasPrefix("data:image/") == false ? source : nil
        SidebarAvatar(source: source, fallback: emoji ?? String(member.name.prefix(1)), size: 20)
    }
}

/// Keep the scroll anchor scoped to the currently displayed chat. Prepending history does
/// not change the tail. Only follow a streaming answer while the reader is near the end.
struct ChatTimeline<Content: View, Interactions: View>: View {
    let lastID: String?
    let tailLength: Int
    let ruler: ChatRulerIndex
    let interactionIDs: [String]
    @ViewBuilder let content: () -> Content
    @ViewBuilder let interactions: () -> Interactions
    @ViewState private var following = true
    @ViewState private var coordinateSpace = UUID()
    @ViewState private var bottom = true
    @ViewState private var jumped = false
    @ViewState private var activity = RulerActivity()
    private let fadeHeight: CGFloat = 20

    var body: some View {
        GeometryReader { viewport in
            let space = coordinateSpace
            // Capture before layout. A newly inserted card can change the measured
            // distance to the bottom before onChange receives its IDs.
            let wasFollowing = following
            let visibleHeight = viewport.size.height
            let trailingInset = ruler.visible ? min(40, max(20, 450 - viewport.size.width / 2)) : 20
            ScrollViewReader { proxy in
                ScrollView {
                    VStack(alignment: .leading, spacing: 6) {
                        LazyVStack(alignment: .leading, spacing: 6) { content() }
                        interactions()
                        // Stop the final row just above the fade when following the tail.
                        Color.clear.frame(height: fadeHeight).id(coordinateSpace)
                    }
                    .padding(.leading, 20).padding(.trailing, trailingInset).padding(.top, 16)
                    .frame(maxWidth: 820)
                    .frame(maxWidth: .infinity)
                    .onGeometryChange(for: CGFloat.self) {
                        $0.frame(in: .named(space)).maxY - visibleHeight
                    } action: { distance in
                        let atBottom = distance < 4
                        if atBottom != bottom { bottom = atBottom }
                        if atBottom && jumped { jumped = false }
                        let shouldFollow = atBottom || (!jumped && distance < 84)
                        if following != shouldFollow { following = shouldFollow }
                        if ruler.visible { activity.mark() }
                    }
                }
                .loftScrollbars()
                .coordinateSpace(name: coordinateSpace)
                .overlayPreferenceValue(ChatRowBounds.self) { anchors in
                    if ruler.visible {
                        GeometryReader { frame in
                            let row = anchors.compactMap { id, bounds -> (String, CGFloat)? in
                                let y = frame[bounds].minY
                                return y <= visibleHeight * 0.3 ? (id, y) : nil
                            }.max { $0.1 < $1.1 }?.0
                            ChatMessageRuler(index: ruler, activeID: ruler.active(atBottom: bottom, row: row),
                                             viewport: frame.size, activity: activity) { id in
                                // A short final turn may already be fully visible at the bottom.
                                // In that case no geometry update will arrive to restore following.
                                if !bottom { following = false }
                                jumped = true
                                proxy.scrollTo(id, anchor: .top)
                            }
                            .frame(height: visibleHeight)
                        }
                    }
                }
                .overlay(alignment: .bottom) {
                    if !bottom {
                        LinearGradient(colors: [.clear, ChatColor.background], startPoint: .top, endPoint: .bottom)
                            .frame(height: fadeHeight).allowsHitTesting(false)
                    }
                }
                .overlay(alignment: .bottom) {
                    if !following {
                        ChatIcon("arrow.down", "回到最新消息", size: 34) {
                            jumped = false
                            following = true
                            withAnimation(.easeOut(duration: 0.18)) { proxy.scrollTo(coordinateSpace, anchor: .bottom) }
                        }
                        .background(ChatColor.background, in: Circle())
                        .overlay(Circle().strokeBorder(SidebarPalette.border))
                        .shadow(color: .black.opacity(0.12), radius: 5, y: 2).padding(.bottom, 10)
                    }
                }
                .task {
                    // ScrollViewReader needs the lazy stack to have measured the first screen.
                    await Task.yield()
                    if !Task.isCancelled, lastID != nil || !interactionIDs.isEmpty { proxy.scrollTo(coordinateSpace, anchor: .bottom) }
                }
                .onChange(of: lastID) { previous, next in
                    if next != nil && (previous == nil || following) {
                        proxy.scrollTo(coordinateSpace, anchor: .bottom)
                    }
                }
                .onChange(of: interactionIDs) { _, _ in
                    // Resolve the bottom anchor after SwiftUI measures the new card.
                    guard wasFollowing else { return }
                    Task { @MainActor in
                        await Task.yield()
                        if !jumped { proxy.scrollTo(coordinateSpace, anchor: .bottom) }
                    }
                }
                .onChange(of: tailLength) { _, _ in
                    if following { proxy.scrollTo(coordinateSpace, anchor: .bottom) }
                }
            }
        }
        // A full-size title bar lets the native scroll view draw into the window's top inset.
        .clipped()
    }
}

struct ChatDrop: ViewModifier {
    let target: ChatTarget
    let fleet: FleetStore
    @ViewState private var dropping = false

    func body(content: Content) -> some View {
        content
            .foregroundStyle(SidebarPalette.text)
            .background(ChatColor.background)
            .overlay {
                if dropping {
                    RoundedRectangle(cornerRadius: 14).strokeBorder(SidebarPalette.accent, style: StrokeStyle(lineWidth: 2, dash: [6]))
                        .padding(8).allowsHitTesting(false)
                }
            }
            .dropDestination(for: URL.self) { urls, _ in
                let files = urls.filter(\.isFileURL)
                guard !files.isEmpty else { return false }
                fleet.stageFileURLs(files, server: target.server, bucket: key)
                return true
            } isTargeted: { dropping = $0 }
    }

    private var key: String { target.bucket }
}

/// Web-faithful formatting helpers for reply bottom bars (`reply-actions.js`).
enum ChatReplyFormat {
    private static let silentMark = "[[静默]]"

    static func splitSilent(_ raw: String) -> (isSilent: Bool, body: String) {
        let trimmed = raw.drop(while: \.isWhitespace)
        guard trimmed.hasPrefix(silentMark) else { return (false, raw) }
        let rest = String(trimmed.dropFirst(silentMark.count)).trimmingCharacters(in: .whitespacesAndNewlines)
        return (true, rest)
    }

    static func clockTime(_ tsMs: Int64) -> String? {
        guard tsMs > 0 else { return nil }
        let date = Date(timeIntervalSince1970: Double(tsMs) / 1000.0)
        let cal = Calendar.current
        let fmt = DateFormatter()
        fmt.locale = Locale(identifier: "zh_CN")
        if cal.isDateInToday(date) {
            fmt.dateFormat = "HH:mm"
        } else if cal.component(.year, from: date) == cal.component(.year, from: Date()) {
            fmt.dateFormat = "M/d HH:mm"
        } else {
            fmt.dateFormat = "yyyy/M/d HH:mm"
        }
        return fmt.string(from: date)
    }

    static func tidyFooter(_ footer: String?) -> String? {
        guard let footer else { return nil }
        let cleaned = footer.trimmingCharacters(in: .whitespacesAndNewlines)
        return cleaned.isEmpty ? nil : cleaned
    }
}

struct ChatRow: View {
    let target: ChatTarget
    let fleet: FleetStore
    let message: ChatMessage?
    let group: ChannelMessage?
    var isLatestAssistant: Bool = false
    var liveStatus: String? = nil
    @ViewState private var hovered = false
    @ViewState private var confirmDelete = false
    @ViewState private var copied = false
    @ViewState private var silentExpanded = false

    private var isUser: Bool { group?.authorKind == "user" || message?.role == .user }
    private var working: Bool {
        group?.status == "streaming" || group?.status == "waiting" || group?.isStreaming == true || message?.isStreaming == true
    }
    private var replyMedia: ChatPhotoSource? {
        guard let key = group?.convKey ?? target.conversation?.key, !key.isEmpty else { return nil }
        return .server(fleet, target.server, convKey: key)
    }
    private var rawText: String { group?.text ?? message?.text ?? "" }
    private var steps: [String] { group?.steps.map(\.text) ?? message?.steps ?? [] }
    private var attachments: [AttachmentInfo] { group?.attachments ?? message?.attachments ?? [] }
    private var timestampMs: Int64 { group?.createdAt ?? message?.ts ?? 0 }
    /// Mirrors Web `renderReplyQuote`: resolves `replyToId` against loaded messages in the same bucket,
    /// falling back to explicit `quoteText`.
    private var resolvedReplyQuote: String? {
        guard let group else { return nil }
        let explicitQuote = group.quoteText?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if let replyToId = group.replyToId, !replyToId.isEmpty {
            let ref = fleet.channelMessagesById[target.bucket]?.first(where: { $0.id == replyToId })
            if ref == nil && explicitQuote.isEmpty { return nil }
            let rawSnippet = !explicitQuote.isEmpty ? explicitQuote : (ref?.text ?? "")
            let collapsed = rawSnippet
                .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let snippet = collapsed.isEmpty ? "[附件]" : String(collapsed.prefix(160))
            let label = ref.map { "回复 \($0.authorName)" } ?? "引用"
            return "\(label)：\(snippet)"
        }
        return explicitQuote.isEmpty ? nil : explicitQuote
    }
    private var origin: String? {
        guard let group, target.channel?.isShared == true || fleet.currentUserByServer[target.server]?.id != group.authorId
        else { return nil }
        return group.authorName
    }

    private var formattedModel: String? {
        let rawModel = group?.model ?? message?.model
        let botAgent: String? = {
            if let group, let bot = target.channel?.bots?.first(where: { $0.botId == group.authorId }) {
                return bot.agent
            }
            return target.conversation?.agent
        }()
        guard let agent = botAgent, (rawModel != nil && !rawModel!.isEmpty) else { return nil }
        let catalog = fleet.agentCatalogsByServer[target.server]?.first { $0.id == agent }
        return ChatModelFormatter.displayModelName(
            agent: agent,
            id: rawModel,
            models: catalog?.models ?? [],
            defaultModel: catalog?.defaults?.model
        )
    }

    var body: some View {
        if group?.authorKind == "system" || message?.role == .system {
            Text(rawText)
                .font(.system(size: 13))
                .foregroundStyle(group?.status == "error" ? Color.red : SidebarPalette.soft)
                .padding(.horizontal, 14)
                .padding(.vertical, 6)
                .background(ChatColor.soft, in: RoundedRectangle(cornerRadius: 12))
                .textSelection(.enabled)
                .frame(maxWidth: .infinity)
                .padding(.vertical, 6)
        } else if isUser {
            userBody
        } else {
            assistantBody
        }
    }

    // MARK: - User Message (matches Web `.msg-user-group` + `.user-actions`)

    private var userBody: some View {
        let isQueued = group?.status == "queued"
        return VStack(alignment: .trailing, spacing: 4) {
            if let quote = resolvedReplyQuote {
                Text(quote)
                    .font(.system(size: 13))
                    .foregroundStyle(SidebarPalette.soft)
                    .lineLimit(2)
                    .padding(.leading, 9)
                    .overlay(alignment: .leading) { Rectangle().fill(SidebarPalette.faint).frame(width: 2) }
            }
            if !attachments.isEmpty { attachmentList }
            if !rawText.isEmpty {
                UserBubble(text: rawText, origin: origin)
            } else if let origin {
                Text(origin).font(.caption).foregroundStyle(SidebarPalette.faint)
            }
            if isQueued {
                Label("排队中", systemImage: "clock")
                    .font(.system(size: 12))
                    .foregroundStyle(SidebarPalette.faint)
                    .frame(height: 28)
            } else {
                userActionsBar
            }
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
        .contentShape(Rectangle())
        .onHover { hovered = $0 }
    }

    private var userActionsBar: some View {
        let visible = hovered || copied
        return HStack(spacing: 4) {
            if group != nil {
                ChatIcon("arrowshape.turn.up.left", "引用回复", size: 28) {
                    if let group { fleet.quoteByChannelBucket[target.bucket] = group }
                }
            }
            if !rawText.isEmpty {
                ChatIcon(copied ? "checkmark" : "doc.on.doc", "复制", size: 28) {
                    copyToPasteboard(rawText)
                }
            }
            if let conv = target.conversation, let message {
                ChatIcon("square.and.pencil", "编辑并回退", size: 28) {
                    Task { await fleet.rewindMessage(conv: conv, message: message) }
                }
            }
        }
        .foregroundStyle(SidebarPalette.soft)
        .frame(height: 28)
        .opacity(visible ? 1 : 0)
        .allowsHitTesting(visible)
        .animation(.easeOut(duration: 0.15), value: visible)
    }

    // MARK: - Assistant / Bot Message (matches Web `.msg-ai` + `patchChannelAi` + `renderReplyActions`)

    private var assistantBody: some View {
        let (isSilent, bodyText) = ChatReplyFormat.splitSilent(rawText)
        return VStack(alignment: .leading, spacing: 6) {
            if let group { authorHeader(group) }
            if let quote = resolvedReplyQuote {
                Text(quote)
                    .font(.system(size: 13))
                    .foregroundStyle(SidebarPalette.soft)
                    .lineLimit(2)
                    .padding(.leading, 9)
                    .overlay(alignment: .leading) { Rectangle().fill(SidebarPalette.faint).frame(width: 2) }
            }
            if !steps.isEmpty {
                CollapsibleStepsView(steps: steps, streaming: working)
            }
            if isSilent {
                silentReplyBlock(bodyText)
            } else if !bodyText.isEmpty {
                MarkdownBlocksView(text: bodyText, media: replyMedia, streaming: working, onToAssistant: submitForm)
            }
            if !attachments.isEmpty { attachmentList }
            if working {
                LoftThinkingView(
                    hasContent: !bodyText.isEmpty || !steps.isEmpty,
                    startAt: timestampMs,
                    hint: liveStatus ?? "思考中…"
                )
            }
            if group?.status == "error" {
                Text(bodyText.isEmpty ? "执行失败，未能生成回复" : "本轮执行出错")
                    .font(.system(size: 13.5))
                    .foregroundStyle(Color.red)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(Color.red.opacity(0.65)))
            }
            if group?.status == "cancelled" {
                Text("已停止")
                    .font(.system(size: 12))
                    .foregroundStyle(SidebarPalette.faint)
            }
            if !working {
                assistantActionsBar(bodyText: bodyText)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
        .onHover { hovered = $0 }
        .confirmationDialog("删除这条消息？", isPresented: $confirmDelete) {
            Button("删除消息", role: .destructive) {
                if let group, let channel = target.channel {
                    Task {
                        await fleet.deleteChannelMessage(
                            serverProfileId: target.server,
                            channelId: channel.id,
                            messageId: group.id,
                            topicId: target.topic
                        )
                    }
                }
            }
        }
    }

    private func silentReplyBlock(_ body: String) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Button {
                withAnimation(.easeOut(duration: 0.15)) { silentExpanded.toggle() }
            } label: {
                HStack(spacing: 4) {
                    Text("🔕 定时任务：这次无需提醒")
                        .font(.system(size: 13))
                        .foregroundStyle(SidebarPalette.soft)
                    if !body.isEmpty {
                        Image(systemName: "chevron.right")
                            .font(.system(size: 10, weight: .medium))
                            .foregroundStyle(SidebarPalette.faint)
                            .rotationEffect(.degrees(silentExpanded ? 90 : 0))
                    }
                }
            }
            .buttonStyle(.plain)
            .disabled(body.isEmpty)
            if silentExpanded && !body.isEmpty {
                MarkdownBlocksView(text: body, media: replyMedia, streaming: working, onToAssistant: submitForm)
            }
        }
    }

    private var attachmentList: some View {
        ChatAttachments(server: target.server, items: attachments, alignRight: isUser, fleet: fleet)
    }

    /// Web-faithful group reply header: avatar + author name (+ optional task pill), no raw model id or spinner.
    private func authorHeader(_ msg: ChannelMessage) -> some View {
        HStack(spacing: 6) {
            if let bot = target.channel?.bots?.first(where: { $0.botId == msg.authorId }) {
                MemberAvatar(member: bot)
            } else {
                Text(msg.authorKind == "task" ? "⏰" : String(msg.authorName.prefix(1)))
                    .font(.caption)
                    .frame(width: 20, height: 20)
                    .background(SidebarPalette.hover, in: Circle())
            }
            Text(msg.authorName)
                .font(.system(size: 13, weight: .semibold))
                .lineLimit(1)
            if msg.authorKind == "task" {
                Text("定时任务")
                    .font(.system(size: 11))
                    .foregroundStyle(SidebarPalette.soft)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 1)
                    .background(ChatColor.soft, in: Capsule())
            }
        }
        .padding(.bottom, 1)
    }

    /// Web-faithful bottom bar matching `web/views/reply-actions.js`:
    /// [Copy] [More···] [HH:mm  footer] [Formatted Model Name]
    private func assistantActionsBar(bodyText: String) -> some View {
        let noteParts = [ChatReplyFormat.clockTime(timestampMs), ChatReplyFormat.tidyFooter(group?.footer ?? message?.footer)].compactMap { $0 }
        let note = noteParts.joined(separator: "　")
        let model = formattedModel
        let hasMore = group != nil || target.conversation != nil
        let visible = isLatestAssistant || hovered || copied
        return HStack(spacing: 4) {
            if !bodyText.isEmpty {
                ChatIcon(copied ? "checkmark" : "doc.on.doc", "复制", size: 28) {
                    copyToPasteboard(bodyText)
                }
            }
            if hasMore {
                Menu {
                    Button {
                        if let group { fleet.quoteByChannelBucket[target.bucket] = group }
                        if let message { fleet.quoteByConv[target.bucket] = message }
                    } label: {
                        Label("引用回复", systemImage: "arrowshape.turn.up.left")
                    }
                    if let conv = target.conversation {
                        Button {
                            Task { await fleet.forkConversation(conv) }
                        } label: {
                            Label("分叉成新对话", systemImage: "tuningfork")
                        }
                    }
                    if group != nil {
                        Divider()
                        Button(role: .destructive) {
                            confirmDelete = true
                        } label: {
                            Label("删除消息", systemImage: "trash")
                        }
                    }
                } label: {
                    Image(systemName: "ellipsis")
                        .font(.system(size: 14))
                        .frame(width: 28, height: 28)
                        .contentShape(Circle())
                }
                .menuStyle(.borderlessButton)
                .menuIndicator(.hidden)
                .fixedSize()
                .help("更多")
            }
            if !note.isEmpty {
                Text(note)
                    .font(.system(size: 12))
                    .foregroundStyle(SidebarPalette.faint)
                    .lineLimit(1)
                    .padding(.leading, 4)
            }
            if let model, !model.isEmpty {
                Text(model)
                    .font(.system(size: 12))
                    .foregroundStyle(SidebarPalette.faint)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .padding(.leading, 8)
                    .help(model)
            }
            Spacer(minLength: 0)
        }
        .foregroundStyle(SidebarPalette.soft)
        .frame(height: 28)
        .opacity(visible ? 1 : 0)
        .allowsHitTesting(visible)
        .animation(.easeOut(duration: 0.15), value: visible)
    }

    private func copyToPasteboard(_ content: String) {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(content, forType: .string)
        copied = true
        Task {
            try? await Task.sleep(for: .seconds(1.2))
            copied = false
        }
    }

    private func submitForm(_ prompt: String, _ payload: [String: String]) {
        let destination = target
        Task {
            if let conv = destination.conversation {
                await fleet.sendOpenUIAssistantPrompt(serverProfileId: destination.server, convKey: conv.key,
                                                      prompt: prompt, payload: payload)
            } else if let channel = destination.channel {
                let extra = payload.isEmpty ? "" : "\n" + payload.map { "\($0.key): \($0.value)" }.joined(separator: ", ")
                await fleet.sendChannelMessage(serverProfileId: destination.server, channelId: channel.id,
                                               text: prompt + extra, topicId: destination.topic, targetBotIds: [])
            }
        }
    }
}

private struct UserBubble: View {
    let text: String
    let origin: String?
    @ViewState private var expanded = false
    @ViewState private var long = false

    var body: some View {
        VStack(alignment: .trailing, spacing: 4) {
            VStack(alignment: .leading, spacing: 2) {
                if let origin { Text(origin).font(.system(size: 12)).foregroundStyle(SidebarPalette.faint) }
                Text(verbatim: text).font(.system(size: 15)).lineSpacing(5).textSelection(.enabled)
            }
            .padding(.horizontal, 16).padding(.vertical, 10)
            .background(ChatColor.user, in: RoundedRectangle(cornerRadius: 20))
            .fixedSize(horizontal: false, vertical: true)
            .onGeometryChange(for: Bool.self) { $0.size.height > 260 } action: { long = $0 }
            .frame(maxHeight: expanded ? nil : 260, alignment: .top)
            .mask {
                if long && !expanded {
                    LinearGradient(stops: [.init(color: .black, location: 0.78), .init(color: .clear, location: 1)],
                                   startPoint: .top, endPoint: .bottom)
                } else { Rectangle() }
            }
            if long {
                Button(expanded ? "收起" : "展开显示") { expanded.toggle() }
                    .buttonStyle(.plain).foregroundStyle(SidebarPalette.faint)
            }
        }
        .padding(.leading, 48)
    }
}
