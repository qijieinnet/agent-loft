import AppKit
import SwiftUI
import Testing
@testable import AgentLoftMac
@testable import LoftKit

@MainActor
private final class PinRows {
    var frames: [String: CGRect] = [:]
}

/// Observe the real row anchors in window coordinates, not just the scrollbar:
/// a timeline stuck at the bottom can look correct until the reply gets long.
@MainActor
private struct PinWindow {
    let window: NSWindow
    let host: NSView
    let timeline: NSScrollView
    let rows: PinRows

    init(_ view: some View, height: CGFloat = 600) throws {
        let rows = PinRows()
        self.rows = rows
        let host = NSHostingView(rootView: view.overlayPreferenceValue(ChatRowBounds.self) { anchors in
            GeometryReader { geometry in
                let frames = anchors.mapValues { geometry[$0] }
                Color.clear.onChange(of: frames, initial: true) { _, new in rows.frames = new }
            }
            .allowsHitTesting(false)
        })
        self.host = host
        let window = NSWindow(contentRect: NSRect(x: -4200, y: -4200, width: 740, height: height),
                              styleMask: [.titled], backing: .buffered, defer: false)
        self.window = window
        window.contentView = host
        window.layoutIfNeeded()
        func findTimeline(_ view: NSView) -> NSScrollView? {
            if let scroll = view as? NSScrollView, scroll.bounds.height > 275 { return scroll }
            return view.subviews.lazy.compactMap { findTimeline($0) }.first
        }
        timeline = try #require(findTimeline(host))
        window.orderBack(nil)
    }

    var offset: CGFloat { timeline.contentView.bounds.minY }
    var endGap: CGFloat { (timeline.documentView?.frame.height ?? 0) - timeline.contentView.bounds.maxY }

    func aligned(_ id: String) -> Bool {
        guard let row = rows.frames[id] else { return false }
        let viewport = timeline.convert(timeline.bounds, to: host)
        let top = host.isFlipped ? viewport.minY : host.bounds.maxY - viewport.maxY
        return abs(row.minY - top) < 4
    }

    func settle(line: UInt = #line, until ready: () -> Bool) async throws {
        for _ in 0..<80 {
            try await Task.sleep(for: .milliseconds(25))
            if ready() { return }
        }
        try #require(ready(), "line=\(line), scroll=\(timeline.contentView.bounds), gap=\(endGap), rows=\(rows.frames)")
    }

    func scroll(to y: CGFloat) {
        timeline.contentView.scroll(to: NSPoint(x: 0, y: y))
        timeline.reflectScrolledClipView(timeline.contentView)
    }

    func capture(_ name: String) throws {
        guard let folder = ProcessInfo.processInfo.environment["LOFT_CHAT_RENDER"] else { return }
        let rep = try #require(host.bitmapImageRepForCachingDisplay(in: host.bounds))
        host.cacheDisplay(in: host.bounds, to: rep)
        let data = try #require(rep.representation(using: .png, properties: [:]))
        try data.write(to: URL(fileURLWithPath: folder).appendingPathComponent("pin-\(name).png"))
    }
}

@MainActor
@Test("Scrolling into history while lazy rows are measured prevents an approval from pulling the reader back")
func approvalDuringHistoryScroll() {
    let position = ChatTimelinePosition()
    func layout(_ offset: CGFloat, _ height: CGFloat) {
        position.moved(.init(document: CGRect(x: 0, y: -offset, width: 740, height: height), viewportHeight: 450), pinTop: nil)
    }
    layout(930, 1380)
    layout(0, 1364)
    layout(0, 1580)
    #expect(position.mode == .reading && !position.bottom)
    layout(1130, 1580)
    #expect(position.mode == .tail && position.bottom)
    layout(1100, 1550)
    layout(1100, 1700)
    #expect(position.mode == .tail && !position.bottom)
}

@MainActor
@Test("Timeline scrollbars stay overlay-transparent, hidden by default, and reveal on hover or live scroll")
func nativeTimelineScroller() async throws {
    _ = NSApplication.shared
    AppScrollbarCoordinator.shared.install()
    let fleet = FleetStore(credentialStore: InMemoryCredentialStore(), database: try LoftDatabase(path: ":memory:"))
    let conv = ConversationSummary(serverProfileId: "mac", key: "dm", title: "私聊")
    fleet.messagesByConv[conv.id] = [ChatMessage(id: "history", convKey: conv.key, seq: 1, role: .assistant,
        text: String(repeating: "滚动测试。\n\n", count: 30), ts: 0)]
    let chat = try PinWindow(ConversationDetailView(fleet: fleet, conversation: conv))
    defer { chat.window.orderOut(nil) }
    try await chat.settle { chat.offset > 100 }
    let scroll = chat.timeline
    AppScrollbarCoordinator.shared.style(scroll)
    AppScrollbarCoordinator.shared.updateHoveredScrollView(nil)
    let scroller = try #require(scroll.verticalScroller as? HoverTransparentScroller)
    #expect(scroll.scrollerStyle == .overlay)
    #expect(scroll.autohidesScrollers)
    #expect(!scroller.shouldDisplayKnob)
    #expect(scroller.alphaValue == 0)

    // Hovering the scroll region reveals the transparent-track scroller.
    AppScrollbarCoordinator.shared.updateHoveredScrollView(scroll)
    #expect(scroller.shouldDisplayKnob)

    // Leaving the scroll region hides it again unless live scrolling.
    AppScrollbarCoordinator.shared.updateHoveredScrollView(nil)
    #expect(!scroller.shouldDisplayKnob)

    NotificationCenter.default.post(name: NSScrollView.willStartLiveScrollNotification, object: scroll)
    chat.scroll(to: 60)
    chat.window.layoutIfNeeded()
    #expect(scroll.verticalScroller === scroller)
    #expect(scroll.scrollerStyle == .overlay)
    #expect(scroller.shouldDisplayKnob)
    NotificationCenter.default.post(name: NSScrollView.didEndLiveScrollNotification, object: scroll)
    #expect(!scroller.shouldDisplayKnob)
}

@MainActor
@Test("Direct sends pin the prompt, consume blank space, and respect reading history until the next send")
func directSendPin() async throws {
    _ = NSApplication.shared
    let fleet = FleetStore(credentialStore: InMemoryCredentialStore(), database: try LoftDatabase(path: ":memory:"))
    let conv = ConversationSummary(serverProfileId: "mac", key: "dm", title: "私聊", agent: "codex", model: "GPT-5.4")
    func user(_ id: String, _ seq: Int64, _ text: String) -> ChatMessage {
        ChatMessage(id: id, convKey: conv.key, seq: seq, role: .user, text: text, ts: 0)
    }
    fleet.messagesByConv[conv.id] = [user("first", 1, "先回顾一下进度。"),
        ChatMessage(id: "history", convKey: conv.key, seq: 2, role: .assistant,
                    text: String(repeating: "第一轮的讨论记录。\n\n", count: 20), ts: 0)]
    let chat = try PinWindow(ConversationDetailView(fleet: fleet, conversation: conv))
    defer { chat.window.orderOut(nil) }
    try await chat.settle { chat.offset > 100 && abs(chat.endGap) < 4 }
    fleet.messagesByConv[conv.id]?.append(user("local", 3, "这次做了哪些调整？"))
    fleet.sentMessagePins[conv.id] = "local"
    try await chat.settle { chat.aligned("local") && abs(chat.endGap) < 4 }
    try chat.capture("direct")

    fleet.messagesByConv[conv.id]?[2] = user("server", 3, "这次做了哪些调整？")
    fleet.sentMessagePins[conv.id] = "server"
    fleet.messagesByConv[conv.id]?.append(ChatMessage(id: "reply", convKey: conv.key, seq: 4, role: .assistant,
                                                     text: "消息区支持定位。", ts: 0, isStreaming: true))
    try await chat.settle { chat.aligned("server") && chat.rows.frames["reply"] != nil && abs(chat.endGap) < 4 }
    let pinned = chat.offset
    let paragraph = String(repeating: "下面是详细的更新记录。\n\n", count: 24)
    fleet.messagesByConv[conv.id]?[3].text += paragraph
    try await chat.settle { chat.endGap > 100 }
    #expect(chat.aligned("server"))
    #expect(abs(chat.offset - pinned) < 4)
    try chat.capture("streaming")

    chat.scroll(to: pinned - 120)
    try await chat.settle { !chat.aligned("server") }
    let gap = chat.endGap
    fleet.messagesByConv[conv.id]?[3].text += paragraph
    try await chat.settle { chat.endGap > gap + 100 }
    #expect(abs(chat.offset - (pinned - 120)) < 4)

    chat.scroll(to: chat.offset + chat.endGap)
    try await chat.settle { abs(chat.endGap) < 4 && chat.rows.frames["reply"] != nil }
    let tail = chat.offset
    fleet.messagesByConv[conv.id]?[3].text += paragraph
    try await chat.settle { chat.offset > tail + 100 && abs(chat.endGap) < 4 }
    chat.scroll(to: 0)
    try await chat.settle { chat.rows.frames["first"] != nil && chat.offset < 4 }

    fleet.messagesByConv[conv.id]?.append(user("next", 5, "继续讲讲。"))
    fleet.sentMessagePins[conv.id] = "next"
    try await chat.settle { chat.aligned("next") && abs(chat.endGap) < 4 }
    #expect(chat.offset > pinned + 500)
    try chat.capture("next")
}

@MainActor
@Test("Group pin works whether the sent message ID or the timeline row arrives first")
func channelSendPin() async throws {
    _ = NSApplication.shared
    let fleet = FleetStore(credentialStore: InMemoryCredentialStore(), database: try LoftDatabase(path: ":memory:"))
    let channel = try JSONDecoder().decode(ChannelSummary.self, from: Data(#"{"id":"group","name":"设计组","bots":[]}"#.utf8))
    let bucket = ChatTarget.group("mac", channel, nil).bucket
    func user(_ id: String, _ seq: Int64) -> ChannelMessage {
        ChannelMessage(id: id, channelId: channel.id, seq: seq, authorKind: "user", authorId: "me",
                       authorName: "用户", text: "第 \(seq) 个问题", createdAt: seq)
    }
    fleet.channelMessagesById[bucket] = [user("old", 1)]
    let chat = try PinWindow(ChannelDetailView(serverProfileId: "mac", channel: channel, fleet: fleet))
    defer { chat.window.orderOut(nil) }
    try await chat.settle { chat.rows.frames["old"] != nil }
    fleet.sentMessagePins[bucket] = "second"
    chat.host.layoutSubtreeIfNeeded()
    await Task.yield()
    fleet.channelMessagesById[bucket]?.append(user("second", 2))
    try await chat.settle { chat.aligned("second") && abs(chat.endGap) < 4 }
    let firstOffset = chat.offset
    fleet.channelMessagesById[bucket]?.append(user("third", 3))
    try await chat.settle { chat.rows.frames["third"] != nil }
    #expect(chat.aligned("second"))
    fleet.sentMessagePins[bucket] = "third"
    try await chat.settle { chat.aligned("third") && abs(chat.endGap) < 4 }
    #expect(chat.offset > firstOffset + 20)
    try chat.capture("group")
}

@MainActor
@Test("Pinned user bubbles cap long text and shrink to fit short edits")
func pinnedBubbleHeight() async throws {
    _ = NSApplication.shared
    let fleet = FleetStore(credentialStore: InMemoryCredentialStore(), database: try LoftDatabase(path: ":memory:"))
    let conv = ConversationSummary(serverProfileId: "mac", key: "dm", title: "私聊")
    fleet.messagesByConv[conv.id] = [ChatMessage(id: "edit", convKey: conv.key, seq: 1, role: .user,
        text: String(repeating: "折叠长消息。\n", count: 40), ts: 0)]
    fleet.sentMessagePins[conv.id] = "edit"
    let chat = try PinWindow(ConversationDetailView(fleet: fleet, conversation: conv), height: 900)
    defer { chat.window.orderOut(nil) }
    try await chat.settle { chat.aligned("edit") && (280...340).contains(chat.rows.frames["edit"]?.height ?? 0) }
    fleet.messagesByConv[conv.id]?[0].text = "已修改。"
    try await chat.settle { chat.aligned("edit") && (chat.rows.frames["edit"]?.height ?? .infinity) < 100 }
}

@MainActor
@Test("Queued group photo stays compact below the live reply and pins only when it starts")
func queuedChannelPhotoLayout() async throws {
    _ = NSApplication.shared
    let fleet = FleetStore(credentialStore: InMemoryCredentialStore(), database: try LoftDatabase(path: ":memory:"))
    let channel = try JSONDecoder().decode(ChannelSummary.self, from: Data(
        #"{"id":"group","name":"设计组","busy":true,"bots":[{"botId":"b","name":"马文"}]}"#.utf8))
    let bucket = ChatTarget.group("mac", channel, nil).bucket
    fleet.currentUserByServer["mac"] = PublicUser(id: "me", name: "用户", role: "admin")
    let user = ChannelMessage(id: "first", channelId: "group", seq: 1, authorKind: "user", authorId: "me",
                              authorName: "用户", text: "检查这次改动。", createdAt: 1)
    let reply = ChannelMessage(id: "live", channelId: "group", seq: 2, authorKind: "bot", authorId: "b",
                               authorName: "马文", text: "", steps: [.init(kind: "tool", text: "检查布局")],
                               status: "streaming", replyToId: user.id, createdAt: Int64(Date().timeIntervalSince1970 * 1000))
    func question(_ status: String) -> ChannelMessage {
        ChannelMessage(id: "photo", channelId: "group", seq: 3, authorKind: "user", authorId: "me",
                       authorName: "用户", text: "这条消息也请看一下。\n附上截图。",
                       attachments: [.init(kind: "image", name: "截图.png", path: "test.png")],
                       status: status, createdAt: 3)
    }
    let history = ChannelMessage(id: "history", channelId: "group", seq: 0, authorKind: "bot", authorId: "b",
                                 authorName: "马文", text: String(repeating: "之前的讨论。\n\n", count: 28), createdAt: 0)
    fleet.channelMessagesById[bucket] = [history, user, reply]
    fleet.sentMessagePins[bucket] = user.id
    let chat = try PinWindow(ChannelDetailView(serverProfileId: "mac", channel: channel, fleet: fleet), height: 1120)
    defer { chat.window.orderOut(nil) }
    try await chat.settle { chat.aligned("first") }
    fleet.channelScheduleById["mac::ch::group"] = try JSONDecoder().decode([ChannelScheduleItem].self, from: Data(
        #"[{"taskId":"q","botId":"b","messageId":"photo","state":"queued","reason":"等待当前回复","mayJump":true,"blockerIds":["a"]}]"#.utf8))
    fleet.channelMessagesById[bucket]?.append(question("queued"))
    fleet.sentMessagePins[bucket] = "photo"
    try await chat.settle { chat.rows.frames["photo"] != nil && chat.offset > 0 && abs(chat.endGap) < 4 }
    try chat.capture("queued-photo")
    let photo = try #require(chat.rows.frames["photo"])
    let live = try #require(chat.rows.frames["live"])
    #expect(photo.height < 250)
    #expect(live.minY >= 0 && abs(photo.minY - live.maxY - 6) < 2)
    let viewport = chat.timeline.convert(chat.timeline.bounds, to: chat.host)
    #expect(abs(viewport.maxY - photo.maxY - 26) < 4)
    fleet.channelScheduleById["mac::ch::group"] = []
    fleet.channelMessagesById[bucket]?[3] = question("completed")
    try await chat.settle { chat.aligned("photo") && abs(chat.endGap) < 4 }
    #expect((chat.rows.frames["photo"]?.height ?? .infinity) < 250)
}
