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
                .font(.system(size: size > 26 ? 16 : 13))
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
struct ChatTimeline<Content: View>: View {
    let lastID: String?
    let tailLength: Int
    @ViewBuilder let content: () -> Content
    @ViewState private var following = true
    @ViewState private var coordinateSpace = UUID()

    var body: some View {
        GeometryReader { viewport in
            let space = coordinateSpace
            let visibleHeight = viewport.size.height
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 4) {
                        content()
                        Color.clear.frame(height: 32).id(coordinateSpace)
                    }
                    .padding(.horizontal, 20).padding(.top, 16)
                    .frame(maxWidth: 820)
                    .frame(maxWidth: .infinity)
                    .onGeometryChange(for: CGFloat.self) {
                        $0.frame(in: .named(space)).maxY - visibleHeight
                    } action: { distance in
                        following = distance < 84
                    }
                }
                .coordinateSpace(name: coordinateSpace)
                .overlay(alignment: .bottom) {
                    LinearGradient(colors: [.clear, ChatColor.background], startPoint: .top, endPoint: .bottom)
                        .frame(height: 28).allowsHitTesting(false)
                    if !following {
                        ChatIcon("arrow.down", "回到最新消息", size: 34) {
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
                    if !Task.isCancelled, lastID != nil { proxy.scrollTo(coordinateSpace, anchor: .bottom) }
                }
                .onChange(of: lastID) { previous, next in
                    if next != nil && (previous == nil || following) {
                        proxy.scrollTo(coordinateSpace, anchor: .bottom)
                    }
                }
                .onChange(of: tailLength) { _, _ in
                    if following { proxy.scrollTo(coordinateSpace, anchor: .bottom) }
                }
            }
        }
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
                fleet.stageFileURLs(files, server: target.server, bucket: target.bucket)
                return true
            } isTargeted: { dropping = $0 }
    }
}

struct ChatRow: View {
    let target: ChatTarget
    let fleet: FleetStore
    let message: ChatMessage?
    let group: ChannelMessage?
    @ViewState private var hovered = false
    @ViewState private var confirmDelete = false
    @ViewState private var copied = false

    private var isUser: Bool { group?.authorKind == "user" || message?.role == .user }
    private var streaming: Bool { group?.isStreaming == true || message?.isStreaming == true }
    private var text: String { group?.text ?? message?.text ?? "" }
    private var steps: [String] { group?.steps.map(\.text) ?? message?.steps ?? [] }
    private var attachments: [AttachmentInfo] { group?.attachments ?? message?.attachments ?? [] }
    private var origin: String? {
        guard let group, target.channel?.isShared == true || fleet.currentUserByServer[target.server]?.id != group.authorId
        else { return nil }
        return group.authorName
    }

    var body: some View {
        if group?.authorKind == "system" || message?.role == .system {
            Text(text).font(.system(size: 13)).foregroundStyle(group?.status == "error" ? Color.red : SidebarPalette.soft)
                .textSelection(.enabled).frame(maxWidth: .infinity).padding(.vertical, 10)
        } else {
            VStack(alignment: isUser ? .trailing : .leading, spacing: 6) {
                if !isUser, let group { authorHeader(group) }
                if let quote = group?.quoteText, !quote.isEmpty {
                    Text(quote).font(.system(size: 13)).foregroundStyle(SidebarPalette.soft)
                        .lineLimit(2).padding(.leading, 9)
                        .overlay(alignment: .leading) { Rectangle().fill(SidebarPalette.faint).frame(width: 2) }
                }
                if isUser {
                    if !attachments.isEmpty { attachmentList }
                    if !text.isEmpty { UserBubble(text: text, origin: origin) }
                    else if let origin { Text(origin).font(.caption).foregroundStyle(SidebarPalette.faint) }
                } else {
                    if !steps.isEmpty { CollapsibleStepsView(steps: steps, streaming: streaming) }
                    if !text.isEmpty { MarkdownBlocksView(text: text, onToAssistant: submitForm) }
                    else if streaming || group?.status == "waiting" { ProgressView().controlSize(.small) }
                    if !attachments.isEmpty { attachmentList }
                }
                if group?.status == "queued" { Label("排队中", systemImage: "clock").font(.caption).foregroundStyle(.secondary) }
                footer
            }
            .frame(maxWidth: .infinity, alignment: isUser ? .trailing : .leading)
            .contentShape(Rectangle())
            .onHover { hovered = $0 }
            .confirmationDialog("删除这条消息？", isPresented: $confirmDelete) {
                Button("删除消息", role: .destructive) {
                    if let group, let channel = target.channel {
                        Task { await fleet.deleteChannelMessage(serverProfileId: target.server, channelId: channel.id,
                                                                messageId: group.id, topicId: target.topic) }
                    }
                }
            }
        }
    }

    private var attachmentList: some View {
        ChatAttachments(server: target.server, items: attachments, alignRight: isUser, fleet: fleet)
    }

    private func authorHeader(_ msg: ChannelMessage) -> some View {
        HStack(spacing: 6) {
            if let bot = target.channel?.bots?.first(where: { $0.botId == msg.authorId }) {
                MemberAvatar(member: bot)
            } else {
                Text(String(msg.authorName.prefix(1))).font(.caption).frame(width: 20, height: 20)
                    .background(SidebarPalette.hover, in: Circle())
            }
            Text(msg.authorName).font(.system(size: 13, weight: .semibold)).lineLimit(1)
            if let model = msg.model {
                Text(model).font(.system(size: 12)).foregroundStyle(SidebarPalette.faint).lineLimit(1)
            }
            if streaming { ProgressView().controlSize(.mini) }
        }.padding(.bottom, 1)
    }

    private var footer: some View {
        HStack(spacing: 2) {
            if let info = group?.footer ?? message?.footer, !info.isEmpty {
                Text(info).font(.system(size: 12)).lineLimit(1).help(info).padding(.trailing, 4)
            }
            HStack(spacing: 1) {
                if !text.isEmpty {
                    ChatIcon(copied ? "checkmark" : "doc.on.doc", "复制", size: 24) {
                        NSPasteboard.general.clearContents()
                        NSPasteboard.general.setString(text, forType: .string)
                        copied = true
                        Task { try? await Task.sleep(for: .seconds(1.2)); copied = false }
                    }
                }
                ChatIcon("arrowshape.turn.up.left", "引用", size: 24) {
                    if let group { fleet.quoteByChannelBucket[target.bucket] = group }
                    if let message { fleet.quoteByConv[target.bucket] = message }
                }
                ChatIcon("bolt", "快速提问", size: 24) { fleet.openQuickAsk(withSeed: text) }
                if isUser, let conv = target.conversation, let message {
                    ChatIcon("arrow.uturn.backward", "回退并重新编辑", size: 24) {
                        Task { await fleet.rewindMessage(conv: conv, message: message) }
                    }
                }
                if group != nil {
                    ChatIcon("trash", "删除消息", size: 24) { confirmDelete = true }
                }
            }
            .fixedSize().opacity(hovered || copied ? 1 : 0).allowsHitTesting(hovered)
            if hovered {
                let ts = group?.createdAt ?? message?.ts ?? 0
                if ts > 0 {
                    Text(Date(timeIntervalSince1970: Double(ts) / 1000), style: .time)
                        .font(.system(size: 11)).monospacedDigit()
                }
            }
        }
        .foregroundStyle(SidebarPalette.faint)
        .frame(height: 24)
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
