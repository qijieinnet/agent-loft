import AppKit
import SwiftUI
import Testing
@testable import AgentLoftMac
@testable import LoftKit

@Test("User ruler groups long replies with their prompts and skips dividers and assistant messages")
func rulerEntries() {
    func row(_ id: String, _ kind: String, _ text: String = "", files: [AttachmentInfo] = []) -> ChannelMessage {
        ChannelMessage(id: id, channelId: "loft", seq: 1, authorKind: kind, authorId: kind, authorName: kind,
                       text: text, attachments: files, status: kind == "system" ? "divider" : "done", createdAt: 1)
    }
    let history = [row("d0", "system"), row("u1", "user", "  第一个 \n  问题  "), row("a1", "bot"),
                   row("u2", "user", files: [.init(kind: "file", name: "文件.pdf", path: "/tmp/doc")]),
                   row("d1", "system"), row("d2", "system"), row("a2", "task")]
    #expect(!ChatRulerIndex(history).visible)
    let index = ChatRulerIndex(history + [row("u3", "user", String(repeating: "🪐", count: 80))])
    #expect(index.visible && index.dividers == 1)
    #expect(index.entries.map(\.label) == ["第一个 问题", "[附件] 文件.pdf", String(repeating: "🪐", count: 60) + "…"])
    #expect(index.entries.map(\.dividerBefore) == [false, false, true])
    #expect(index.active(atBottom: false, row: "a2") == "u2")
    #expect(index.active(atBottom: true, row: "a1") == "u3")
    #expect(ChatRulerIndex([row("u0", "user")] + history).dividers == 1)
    let direct = ChatRulerIndex([ChatMessage(id: "user", convKey: "c", seq: 1, role: .user, text: "", ts: 0),
                                 ChatMessage(id: "reply", convKey: "c", seq: 2, role: .assistant, text: "回复", ts: 0)])
    #expect(direct.entries.map(\.label) == ["（空消息）"])
    #expect(direct.active(atBottom: false, row: "reply") == "user")
}

@MainActor
@Test("The native ruler navigates from a long reply to an earlier user message")
func nativeRulerJump() async throws {
    _ = NSApplication.shared
    let fleet = FleetStore(credentialStore: InMemoryCredentialStore(), database: try LoftDatabase(path: ":memory:"))
    let conv = ConversationSummary(serverProfileId: "mac", key: "dm", title: "Agent Loft", agent: "codex", model: "GPT-5.4")
    let prompts = ["把侧边栏按 Web 还原", "聊天区也还原", "添加菜单栏额度和资源图标", "给输入框加上权限按钮",
                   "多行输入的时候还会闪烁吗？", "快速定位尺放到右边吧"]
    for (i, text) in prompts.enumerated() {
        fleet.messagesByConv[conv.id, default: []].append(
            ChatMessage(id: "user\(i)", convKey: conv.key, seq: Int64(2*i+1), role: .user, text: text, ts: 0))
        fleet.messagesByConv[conv.id, default: []].append(
            ChatMessage(id: "bot\(i)", convKey: conv.key, seq: Int64(2*i+2), role: .assistant,
                        text: i == 0 ? """
                        侧边栏已经按 Web 的顺序调整好了。

                        **Bot 与群组**
                        - 使用真实头像和群名称
                        - 同一台服务器的多个地址只显示一次

                        **最近与项目**
                        - 最近会话按活跃时间排列
                        - 展开项目文件夹可以找到对应的对话

                        底部保留额度和账号入口。
                        """ : i == 5 ? "聊天区右侧现在有一列短刻度。悬停可以查看问题，点击就能跳回当时发送的内容。" :
                            String(repeating: "这是一段用于检查定位效果的长回复。\n\n", count: 10),
                        ts: 0))
    }
    let window = NSWindow(contentRect: NSRect(x: -4400, y: -4400, width: 720, height: 580),
                          styleMask: [.titled, .resizable], backing: .buffered, defer: false)
    let host = NSHostingView(rootView: ConversationDetailView(fleet: fleet, conversation: conv))
    window.contentView = host
    window.orderBack(nil)
    defer { window.orderOut(nil) }
    window.layoutIfNeeded()
    func scrollViews(_ view: NSView) -> [NSScrollView] {
        if let scroll = view as? NSScrollView { return [scroll] }
        return view.subviews.flatMap { scrollViews($0) }
    }
    let timeline = try #require(scrollViews(host).first { $0.frame.height > 200 })
    // Wait for the initial scroll task even when other window tests occupy the main actor.
    for _ in 0..<100 {
        if timeline.contentView.bounds.minY > 500 { break }
        try await Task.sleep(for: .milliseconds(30))
    }
    let before = timeline.contentView.bounds.minY
    #expect(before > 500)
    let rail = try #require(scrollViews(host).first { $0.frame.width == 20 })
    #expect(rail.convert(rail.bounds, to: host).maxX == host.bounds.maxX - 14)
    func capture(_ filename: String) throws {
        guard let path = ProcessInfo.processInfo.environment["LOFT_RULER_RENDER"] else { return }
        let rep = try #require(host.bitmapImageRepForCachingDisplay(in: host.bounds))
        host.cacheDisplay(in: host.bounds, to: rep)
        let data = try #require(rep.representation(using: .png, properties: [:]))
        try data.write(to: URL(fileURLWithPath: path).appendingPathComponent(filename + ".png"))
    }
    try capture("native")
    func clickTick(_ index: Int) async throws {
        let y = CGFloat(index * 10 + 5)
        let point = rail.convert(NSPoint(x: 14, y: rail.isFlipped ? y : rail.bounds.height - y), to: nil)
        for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
            let event = try #require(NSEvent.mouseEvent(with: type, location: point, modifierFlags: [],
                timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber, context: nil,
                eventNumber: 1, clickCount: 1, pressure: 1))
            window.sendEvent(event)
        }
        try await Task.sleep(for: .milliseconds(200))
    }
    try await clickTick(2)
    let middle = timeline.contentView.bounds.minY
    #expect(middle > 100 && middle < before - 100)
    fleet.messagesByConv[conv.id, default: []].append(
        ChatMessage(id: "new", convKey: conv.key, seq: 13, role: .assistant, text: "新回复", ts: 0))
    try await Task.sleep(for: .milliseconds(150))
    #expect(abs(timeline.contentView.bounds.minY - middle) < 10)
    try await clickTick(0)
    #expect(timeline.contentView.bounds.minY < 80)
    try capture("native-jump")
}
