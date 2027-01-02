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

/// Keep the live turn out of LazyVStack. On macOS 15 an expanding last row can otherwise
/// grow above the viewport without changing the document extent seen by the scroll view.
struct TranscriptRows<Row: Identifiable, Content: View>: View {
    let rows: [Row]
    let liveStart: Int
    @ViewBuilder let content: (Row) -> Content

    var body: some View {
        // In short conversations a single tall reply can dominate the lazy stack's
        // height estimate and shift ruler destinations as new rows are appended.
        if liveStart > 20 {
            LazyVStack(alignment: .leading, spacing: 6) {
                ForEach(rows[..<liveStart], content: content)
            }
        } else if liveStart > 0 {
            ForEach(rows[..<liveStart], content: content)
        }
        ForEach(rows[liveStart...], content: content)
    }
}

private extension View {
    // The first scrollTo can run before AppKit has resolved the lazy history's extent.
    // Approval cards can grow over multiple layout passes. Anchor those size changes
    // only while following the tail. Keep short chats top-aligned.
    @ViewBuilder func transcriptAnchors(pinned: Bool, mode: ChatTimelinePosition.Mode, hasActions: Bool) -> some View {
        if #available(macOS 15.0, *) {
            let resize: UnitPoint? = mode == .reading ? .top : (hasActions && mode == .tail ? .bottom : nil)
            defaultScrollAnchor(pinned ? nil : .bottom, for: .initialOffset)
                .defaultScrollAnchor(resize, for: .sizeChanges)
        } else {
            self
        }
    }
}

/// Keep the scroll anchor scoped to the currently displayed chat. Prepending history does
/// not change the tail. Only follow a streaming answer while the reader is near the end.
struct ChatTimeline<Content: View, Interactions: View>: View {
    let lastID: String?
    let ruler: ChatRulerIndex
    let interactionIDs: [String]
    var pinID: String? = nil
    var prependAnchorToken: Int = 0
    @ViewBuilder let content: () -> Content
    @ViewBuilder let interactions: () -> Interactions
    @ViewState private var position = ChatTimelinePosition()
    @ViewState private var placement: ChatPinPlacement? = nil
    @ViewState private var coordinateSpace = UUID()
    @ViewState private var activity = RulerActivity()
    @ViewState private var jumpToBottomToken = 0
    private let fadeHeight: CGFloat = 20

    var body: some View {
        GeometryReader { viewport in
            let space = coordinateSpace
            // A group POST can finish before the corresponding row arrives over WS.
            let target = pinID.flatMap { id in ruler.entries.last(where: { $0.id == id })?.id }
            let request = ChatPinRequest(id: target, placement: placement)
            let pinTop = placement?.id == target ? placement?.top : nil
            let visibleHeight = viewport.size.height
            let trailingInset = ruler.visible ? min(40, max(20, 450 - viewport.size.width / 2)) : 20
            ScrollViewReader { proxy in
                ScrollView {
                    VStack(alignment: .leading, spacing: 6) {
                        content()
                        interactions()
                        // Stop the final row just above the fade when following the tail.
                        Color.clear.frame(height: fadeHeight)
                    }
                    .padding(.leading, 20).padding(.trailing, trailingInset).padding(.top, 16)
                    .frame(maxWidth: 820)
                    .frame(maxWidth: .infinity)
                    .backgroundPreferenceValue(ChatRowBounds.self) { anchors in
                        if let target, let anchor = anchors[target] {
                            GeometryReader { document in
                                let row = ChatPinPlacement(id: target, top: document[anchor].minY)
                                Color.clear.onChange(of: row, initial: true) { _, value in
                                    if placement != value { placement = value }
                                }
                            }
                        }
                    }
                    // A minimum rather than a fixed spacer: replies and approval cards
                    // consume the remaining viewport in the very same layout pass.
                    .frame(minHeight: pinTop.map { $0 + visibleHeight }, alignment: .top)
                    .background(
                        TranscriptViewport(
                            position: position,
                            pinID: target,
                            jumpToBottomToken: jumpToBottomToken,
                            prependAnchorToken: prependAnchorToken
                        )
                        .frame(width: 0, height: 0)
                        .allowsHitTesting(false)
                    )
                    .id(coordinateSpace)
                    .onGeometryChange(for: ChatTimelinePosition.Layout.self) {
                        .init(document: $0.frame(in: .named(space)), viewportHeight: visibleHeight)
                    } action: { layout in
                        position.moved(layout, pinTop: pinTop)
                        if ruler.visible { activity.mark() }
                    }
                }
                .transcriptAnchors(pinned: target != nil, mode: position.mode, hasActions: !interactionIDs.isEmpty)
                .coordinateSpace(name: coordinateSpace)
                .overlayPreferenceValue(ChatRowBounds.self) { anchors in
                    if ruler.visible {
                        GeometryReader { frame in
                            let row = anchors.compactMap { id, bounds -> (String, CGFloat)? in
                                let y = frame[bounds].minY
                                return y <= visibleHeight * 0.3 ? (id, y) : nil
                            }.max { $0.1 < $1.1 }?.0
                            ChatMessageRuler(index: ruler, activeID: ruler.active(atBottom: position.bottom, row: row),
                                             viewport: frame.size, activity: activity) { id in
                                if id == target { position.mode = .pinned }
                                else if !position.bottom || id != ruler.entries.last?.id { position.mode = .reading }
                                proxy.scrollTo(id, anchor: .top)
                            }
                            .frame(height: visibleHeight)
                        }
                    }
                }
                .overlay(alignment: .bottom) {
                    if !position.bottom {
                        LinearGradient(colors: [.clear, ChatColor.background], startPoint: .top, endPoint: .bottom)
                            .frame(height: fadeHeight).allowsHitTesting(false)
                    }
                }
                .overlay(alignment: .bottom) {
                    if !position.bottom {
                        ChatIcon("arrow.down", "回到最新消息", size: 34) {
                            position.mode = .tail
                            jumpToBottomToken += 1
                            proxy.scrollTo(coordinateSpace, anchor: .bottom)
                        }
                        .background(ChatColor.background, in: Circle())
                        .overlay(Circle().strokeBorder(SidebarPalette.border))
                        .shadow(color: .black.opacity(0.12), radius: 5, y: 2).padding(.bottom, 10)
                    }
                }
                .task(id: request) {
                    await Task.yield()
                    guard !Task.isCancelled else { return }
                    switch request {
                    case .tail:
                        placement = nil
                        guard position.mode != .reading else { return }
                        position.mode = .tail
                        if lastID != nil || !interactionIDs.isEmpty { proxy.scrollTo(space, anchor: .bottom) }
                    case .reveal(let id), .align(let id):
                        position.mode = .pinned
                        proxy.scrollTo(id, anchor: .top)
                    }
                }
                .onChange(of: lastID) { _, next in
                    if next != nil && position.mode == .tail { proxy.scrollTo(space, anchor: .bottom) }
                }
                .onChange(of: interactionIDs) { previous, next in
                    guard position.mode == .pinned, next.contains(where: { !previous.contains($0) }) else { return }
                    position.mode = .tail
                    proxy.scrollTo(space, anchor: .bottom)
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
            .dropDestination(for: ChatTransfer.self) { items, _ in
                guard target.channel?.archivedAt == nil else { return false }
                return ChatTransfer.receive(items, addFiles: { fleet.stageFileURLs($0, target: target) },
                                            pasteImage: { fleet.stagePastedImage($0, target: target) })
            } isTargeted: { dropping = $0 && target.channel?.archivedAt == nil }
    }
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
        let parts = cal.dateComponents([.year, .month, .day, .hour, .minute], from: date)
        let hm = String(format: "%02d:%02d", parts.hour ?? 0, parts.minute ?? 0)
        if cal.isDateInToday(date) { return hm }
        let year = cal.component(.year, from: Date()) == parts.year ? "" : "\(parts.year ?? 0)年"
        return "\(year)\(parts.month ?? 0)月\(parts.day ?? 0)日 \(hm)"
    }

    static func tidyFooter(_ footer: String?) -> String? {
        guard let footer, !footer.isEmpty else { return nil }
        let text = footer.replacing(/用时 ([0-9]+(?:\.[0-9]+)?)s/) { match in
            guard let seconds = Double(match.1), let total = Int(exactly: seconds.rounded()) else { return String(match.0) }
            if seconds < 60 { return String(format: "用时 %.1f秒", locale: Locale(identifier: "en_US_POSIX"), seconds) }
            let h = total / 3600, m = total / 60 % 60, s = total % 60
            if h > 0 { return "用时 \(h)小时" + (m > 0 ? "\(m)分" : "") }
            return "用时 \(m)分" + (s > 0 ? "\(s)秒" : "")
        }.replacing(/(?:^|\s+)约\s*\$[0-9.,]+(?=\s|$)/, with: "　")
            .replacing(/\b([0-9]+) tokens\b/) { match in
                guard let n = Int64(match.1) else { return String(match.0) }
                let count = n.formatted(.number.locale(Locale(identifier: "en_US")).notation(.compactName)
                    .precision(.fractionLength(0...1)).rounded(rule: .toNearestOrAwayFromZero))
                return "\(count) tokens"
            }.replacing(/\s*　\s*/, with: "　").trimmingCharacters(in: .whitespacesAndNewlines)
        return text.isEmpty ? nil : text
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
    var queueState: String? = nil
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
        if let group, group.authorKind != "bot" { return nil }
        let engine = group?.engine ?? message?.agent
        guard rawModel?.isEmpty == false || engine?.isEmpty == false else { return nil }
        let agent = engine ?? target.conversation?.agent ?? target.bots.first { $0.botId == group?.authorId }?.agent ?? "claude"
        let catalog = fleet.agentCatalogsByServer[target.server]?.first { $0.id == agent }
        return ChatModelFormatter.displayModelName(
            agent: agent,
            id: rawModel,
            models: catalog?.models ?? [],
            defaultModel: catalog?.defaults?.model,
            fallbackLabel: catalog?.label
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
        VStack(alignment: .trailing, spacing: 6) {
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
            UserMessageActions(fleet: fleet, target: target, message: message, group: group,
                               text: rawText, hovered: hovered, queueState: queueState)
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
        .contentShape(Rectangle())
        .onHover { hovered = $0 }
        .zIndex(hovered ? 1 : 0)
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
            if !working, message?.segment != true, group != nil || !bodyText.isEmpty || message?.footer?.isEmpty == false {
                ReplyActions(fleet: fleet, target: target, message: message, group: group,
                             text: isSilent ? bodyText : (group?.text ?? bodyText), timestamp: timestampMs, model: formattedModel,
                             visible: isLatestAssistant || hovered)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
        .onHover { hovered = $0 }
        .zIndex(hovered ? 1 : 0)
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

    private func submitForm(_ prompt: String, _ payload: [String: String]) {
        let destination = target
        let refGroup = group
        Task {
            if let conv = destination.conversation {
                await fleet.sendOpenUIAssistantPrompt(serverProfileId: destination.server, convKey: conv.key,
                                                      prompt: prompt, payload: payload)
            } else if let channel = destination.channel {
                let extra = payload.isEmpty ? "" : "\n" + payload.map { "\($0.key): \($0.value)" }.joined(separator: ", ")
                let botIds: [String] = (refGroup?.authorKind == "bot" && !(refGroup?.authorId.isEmpty ?? true))
                    ? [refGroup!.authorId]
                    : []
                await fleet.sendChannelMessage(serverProfileId: destination.server, channelId: channel.id,
                                               text: prompt + extra, topicId: destination.topic,
                                               targetBotIds: botIds, replyToId: refGroup?.id,
                                               quoteText: refGroup.map { String($0.text.prefix(160)) })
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
            .clipped()
            // Measure the capped bubble at its intrinsic height even when the pinned timeline has room to spare.
            .fixedSize(horizontal: false, vertical: true)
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
