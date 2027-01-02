import AppKit
import LoftKit
import SwiftUI

struct MessageButton: View {
    enum Kind { case user, reply, queue }
    let glyph: MessageGlyph
    let label: String
    var kind: Kind = .user
    var trailing = false
    var active = false
    let action: () -> Void
    @ViewState private var hovered = false
    @FocusState private var focused: Bool

    var body: some View {
        Button(action: action) {
            MessageActionLabel(glyph: glyph, label: label, kind: kind, trailing: trailing,
                               highlighted: hovered || focused || active, show: (hovered || focused) && !active)
        }
        .buttonStyle(.plain).accessibilityLabel(label).focused($focused)
        .onHover { hovered = $0 }.zIndex(hovered || focused ? 1 : 0)
    }
}

struct MessageActionLabel: View {
    let glyph: MessageGlyph
    let label: String
    let kind: MessageButton.Kind
    let trailing, highlighted, show: Bool

    var body: some View {
        let side: CGFloat = kind == .queue ? 26 : 28
        glyph.image(kind == .reply ? 16 : kind == .user ? 15 : 14)
            .frame(width: side, height: side)
            .foregroundStyle(SidebarPalette.soft)
            .background(highlighted ? SidebarPalette.hover : .clear, in: RoundedRectangle(cornerRadius: 8))
            .contentShape(Rectangle())
            .overlay(alignment: trailing ? .topTrailing : .top) {
            if show {
                Text(label).font(.system(size: 11.5)).lineLimit(1).fixedSize()
                    .foregroundStyle(Color(white: 0.95)).padding(.horizontal, 8).padding(.vertical, 4)
                    .background(Color(red: 31/255, green: 32/255, blue: 35/255), in: RoundedRectangle(cornerRadius: 7))
                    .shadow(color: .black.opacity(0.16), radius: 7, y: 4)
                    .offset(y: side + 6).allowsHitTesting(false)
                    .transition(.opacity.combined(with: .offset(y: -4)))
            }
        }
        .animation(.easeOut(duration: 0.12), value: show)
    }
}

private struct ActionStrip<Content: View>: View {
    let visible: Bool
    @ViewBuilder var content: () -> Content
    @FocusState private var focused: Bool
    var body: some View {
        let show = visible || focused
        HStack(spacing: 4, content: content)
            .frame(height: 28).focused($focused)
            .opacity(show ? 1 : 0).allowsHitTesting(show)
            .animation(.easeOut(duration: 0.15), value: show)
    }
}

private struct CopyMessageButton: View {
    let text: String
    var kind: MessageButton.Kind
    var trailing = false
    @ViewState private var copied = false
    var body: some View {
        MessageButton(glyph: .copy, label: copied ? "已复制" : "复制", kind: kind, trailing: trailing) {
            NSPasteboard.general.clearContents()
            copied = NSPasteboard.general.setString(text, forType: .string)
        }.task(id: copied) {
            if copied {
                try? await Task.sleep(for: .milliseconds(1200))
                if !Task.isCancelled { copied = false }
            }
        }
    }
}

struct ReplyActions: View {
    let fleet: FleetStore
    let target: ChatTarget
    let message: ChatMessage?
    let group: ChannelMessage?
    let text: String
    let timestamp: Int64
    let model: String?
    let visible: Bool
    @ViewState private var menu = false
    @ViewState private var memo = false

    var body: some View {
        let fork = message?.anchor.flatMap { anchor in
            !anchor.isEmpty && fleet.sessionInfo[target.bucket]?.canFork == true ? anchor : nil
        }
        let note = [ChatReplyFormat.clockTime(timestamp), ChatReplyFormat.tidyFooter(group?.footer ?? message?.footer)]
            .compactMap { $0 }.joined(separator: "　")
        ActionStrip(visible: visible || menu) {
            if !text.isEmpty { CopyMessageButton(text: text, kind: .reply) }
            if group != nil || !text.isEmpty || fork != nil {
                MessageButton(glyph: .more, label: "更多", kind: .reply, active: menu) { menu.toggle() }
                    .popover(isPresented: $menu, arrowEdge: .bottom) {
                        VStack(alignment: .leading, spacing: 2) {
                            if let group {
                                ReplyMenuItem(icon: .reply, label: "引用回复") {
                                    menu = false
                                    fleet.quoteByChannelBucket[target.bucket] = group
                                }
                            }
                            if !text.isEmpty {
                                ReplyMenuItem(icon: .notebook, label: "保存到备忘录") { menu = false; memo = true }
                            }
                            if let fork, let conv = target.conversation {
                                ReplyMenuItem(icon: .fork, label: "从这里分叉成新对话") {
                                    menu = false
                                    Task { await fleet.forkConversation(conv, anchor: fork) }
                                }
                            }
                        }.padding(6).frame(width: 196)
                    }
            }
            if !note.isEmpty {
                Text(note).lineLimit(1).layoutPriority(1).padding(.leading, 4).help(note)
            }
            if let model, !model.isEmpty {
                Text(model).lineLimit(1).truncationMode(.tail).padding(.leading, 8).help(model)
            }
        }
        .font(.system(size: 12)).foregroundStyle(SidebarPalette.faint)
        .loftWindow("保存到备忘录", isPresented: $memo) { SaveReplySheet(fleet: fleet, server: target.server, text: text) }
    }
}

struct ReplyMenuItem: View {
    let icon: MessageGlyph
    let label: String
    let action: () -> Void
    @ViewState private var hovered = false
    var body: some View {
        Button(action: action) {
            HStack(spacing: 10) {
                icon.image(16).foregroundStyle(SidebarPalette.soft)
                Text(label).font(.system(size: 13)).lineLimit(1)
                Spacer(minLength: 0)
            }.padding(.horizontal, 10).frame(height: 32).contentShape(Rectangle())
                .foregroundStyle(SidebarPalette.text)
                .background(hovered ? SidebarPalette.hover : .clear, in: RoundedRectangle(cornerRadius: 8))
        }.buttonStyle(.plain).onHover { hovered = $0 }
    }
}

struct UserMessageActions: View {
    let fleet: FleetStore
    let target: ChatTarget
    let message: ChatMessage?
    let group: ChannelMessage?
    let text: String
    let hovered: Bool
    let queueState: String?
    private enum PendingConfirm {
        case cancelDirect
        case cancelChannel(ChannelScheduleItem)
        case rewind
    }

    @ViewState private var pendingConfirm: PendingConfirm? = nil
    @ViewState private var busy = false

    private var schedule: [ChannelScheduleItem] {
        guard let group else { return [] }
        return fleet.channelScheduleById["\(target.server)::ch::\(group.channelId)"] ?? []
    }
    private var mine: Bool { group?.authorId == fleet.currentUserByServer[target.server]?.id && group != nil }
    private var queued: Bool { queueState == "queued" }
    private var canRewind: Bool {
        guard let message, message.clientMsgId == nil, queueState != "dropped" else { return false }
        return fleet.sessionInfo[target.bucket]?.canRewind == true && (!message.id.isEmpty || message.anchor != nil)
    }

    var body: some View {
        let active = schedule.filter { $0.messageId == group?.id && $0.taskId != nil }
        let waiting = active.filter { $0.state == "queued" }
        VStack(alignment: .trailing, spacing: 2) {
            if let group, group.taskId != nil {
                let name = target.channel?.bots?.first { $0.botId == group.targetBotIds?.first }?.name
                    ?? fleet.channelMessagesById[target.bucket]?.first { $0.id == group.replyToId }?.authorName
                Text(name.map { "补充给 \($0)" } ?? "已补充")
            }
            ForEach(active.filter { $0.stopping == true }) { task in Text("\(botName(task)) · 正在停止…") }
            if queued, let message, let conv = target.conversation {
                directQueue(conv, message)
            } else if let group, !waiting.isEmpty || group.status == "queued" {
                if waiting.isEmpty { Text("排队中") }
                ForEach(waiting) { task in channelQueue(group, task) }
            } else {
                if group?.status == "cancelled" || queueState == "dropped" { Text("没有发出").foregroundStyle(.red) }
                if group != nil || !text.isEmpty || canRewind {
                    ActionStrip(visible: hovered || pendingConfirm != nil) {
                        if let group {
                            if mine {
                                ForEach(active.filter { $0.stopping != true }) { task in
                                    if let id = task.taskId {
                                        MessageButton(glyph: .stopCircle, label: "停止 \(botName(task))") {
                                            perform { try await $0.stopTask(channel: group.channelId, task: id) }
                                        }
                                    }
                                }
                            }
                            MessageButton(glyph: .reply, label: "引用回复", trailing: text.isEmpty) {
                                fleet.quoteByChannelBucket[target.bucket] = group
                            }
                        }
                        if !text.isEmpty { CopyMessageButton(text: text, kind: .user, trailing: !canRewind) }
                        if canRewind {
                            MessageButton(glyph: .undo, label: "回退到此处", trailing: true) { pendingConfirm = .rewind }
                        }
                    }
                }
            }
        }
        .font(.system(size: 12)).foregroundStyle(SidebarPalette.faint).disabled(busy)
        .alert(
            confirmTitle,
            isPresented: Binding(get: { pendingConfirm != nil }, set: { if !$0 { pendingConfirm = nil } }),
            presenting: pendingConfirm
        ) { action in
            Button("取消", role: .cancel) { pendingConfirm = nil }
            switch action {
            case .cancelChannel(let task):
                if let group {
                    Button("撤销并编辑") { change(group, task, action: .edit); pendingConfirm = nil }
                }
            case .cancelDirect:
                if let conv = target.conversation, let message {
                    Button("撤销并编辑") {
                        pendingConfirm = nil
                        guard queued else {
                            fleet.lastActionError = "该消息已开始处理，无法再撤销排队"
                            return
                        }
                        change(conv, message, action: .edit)
                    }
                }
            case .rewind:
                if let conv = target.conversation, let message {
                    Button("确认回退", role: .destructive) {
                        pendingConfirm = nil
                        perform { try await fleet.rewind(conv, message: message, api: $0) }
                    }
                }
            }
        } message: { action in
            switch action {
            case .cancelChannel:
                Text("只撤销这个 Bot 的排队项，其他 Bot 继续处理。")
            case .cancelDirect:
                Text("内容和附件会放回输入框，当前回复和其他排队消息会继续。")
            case .rewind:
                Text("这条消息及后续对话将被移除，正在进行的回复会停止。内容和附件会放回输入框，已执行的文件修改不会恢复。")
            }
        }
    }

    private var confirmTitle: String {
        switch pendingConfirm {
        case .cancelChannel, .cancelDirect: return "撤销排队并编辑这条消息？"
        case .rewind, .none: return "回退到这条消息之前？"
        }
    }

    private func botName(_ task: ChannelScheduleItem) -> String {
        target.channel?.bots?.first { $0.botId == task.botId }?.name ?? task.botName ?? "Bot"
    }

    private func directQueue(_ conv: ConversationSummary, _ msg: ChatMessage) -> some View {
        let plain = msg.attachments.isEmpty && !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        return HStack(spacing: 2) {
            Text("排队中，等上一条回复完").lineLimit(1)
            if plain, let steer = fleet.steerIds[conv.id], conv.botRole != "shared" {
                MessageButton(glyph: .steer, label: "补充到当前", kind: .queue) { change(conv, msg, action: .steer(steer)) }
            }
            MessageButton(glyph: .bolt, label: "打断并发送", kind: .queue) {
                perform { api in
                    var expected = fleet.activeTurnIdByConv[conv.id]
                    if expected == nil {
                        expected = try? await api.fetchConversationTurnId(convKey: conv.key)
                    }
                    try await api.performConversationAction(
                        convKey: conv.key,
                        action: "jump",
                        value: msg.id,
                        expectedTurnId: expected
                    )
                }
            }
            if plain && text.utf16.count <= 4000 {
                MessageButton(glyph: .spark, label: "独立问答", kind: .queue) { change(conv, msg, action: .ask) }
            }
            MessageButton(glyph: .undo, label: "撤销并编辑", kind: .queue, trailing: true) { pendingConfirm = .cancelDirect }
        }
    }

    private func channelQueue(_ msg: ChannelMessage, _ task: ChannelScheduleItem) -> some View {
        let plain = msg.attachments.isEmpty && msg.replyToId == nil && !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let bot = target.channel?.bots?.first { $0.botId == task.botId }
        return HStack(spacing: 2) {
            Text("\(botName(task)) · \(task.reason ?? "排队中")").lineLimit(1)
            if mine, let id = task.taskId {
                if plain, let peer = schedule.first(where: { $0.botId == task.botId && $0.topicId == msg.topicId && $0.state == "running" && $0.stopping != true && $0.canSteer == true && $0.actorId == msg.authorId })?.taskId {
                    MessageButton(glyph: .steer, label: "补充到当前", kind: .queue) { change(msg, task, action: .steer(peer)) }
                }
                if task.mayJump == true, let blockers = task.blockerIds {
                    MessageButton(glyph: .bolt, label: "打断并发送", kind: .queue) {
                        perform { try await $0.jumpQueued(channel: msg.channelId, message: msg.id, task: id, blockers: blockers) }
                    }
                }
                if plain && msg.topicId == nil && (bot?.agent == "claude" || bot?.agent == "codex") {
                    if task.reason?.hasPrefix("等待共享目录") == true {
                        MessageButton(glyph: .eye, label: "只读运行", kind: .queue) { change(msg, task, action: .read) }
                    }
                    MessageButton(glyph: .spark, label: "独立问答", kind: .queue) { change(msg, task, action: .ask) }
                }
                MessageButton(glyph: .undo, label: "撤销并编辑", kind: .queue, trailing: true) { pendingConfirm = .cancelChannel(task) }
            }
        }
    }

    private func change(_ conv: ConversationSummary, _ msg: ChatMessage, action: QueueAction) {
        perform { try await fleet.changeQueued(conv, message: msg, action: action, api: $0) }
    }

    private func change(_ msg: ChannelMessage, _ task: ChannelScheduleItem, action: QueueAction) {
        perform { try await fleet.changeQueued(target, message: msg, task: task, action: action, api: $0) }
    }

    private func perform(_ action: @escaping @MainActor (LoftAPIClient) async throws -> Void) {
        busy = true
        Task {
            defer { busy = false }
            do { try await action(fleet.sessionClient(target.server)) }
            catch { fleet.lastActionError = error.localizedDescription }
        }
    }
}
