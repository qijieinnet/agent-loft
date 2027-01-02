import AppKit
import LoftKit
import SwiftUI
import Testing
@testable import AgentLoftMac

private func decodeSession<T: Decodable>(_ json: String) throws -> T {
    try JSONDecoder().decode(T.self, from: Data(json.utf8))
}

@Test("Menu actions follow file permissions, remote terminal, channel and bot role")
func sessionMenuVisibility() throws {
    let remote: SidebarRemoteAccess = try decodeSession(#"{"terminal":{"allowed":true}}"#)
    let owner = PublicUser(id: "u", name: "User", role: "admin", files: true)
    var conv = ConversationSummary(key: "c", title: "Test", cwd: "/work")
    let regular = SessionPermissions(fleetUser: owner, remote: remote, conv: conv, info: nil, hasFeishu: true)
    #expect(regular.workspace && regular.terminal && regular.feishu && !regular.history)
    conv.botId = "b"
    conv.botRole = "delegation"
    let delegation = SessionPermissions(fleetUser: owner, remote: nil, conv: conv, info: nil, hasFeishu: false)
    #expect(!delegation.botSessions && !delegation.workspace && !delegation.terminal)
    conv.botRole = "thread"
    let thread = SessionPermissions(fleetUser: owner, remote: nil, conv: conv, info: nil, hasFeishu: false)
    #expect(thread.botSessions && thread.workspace)
    conv.channel = "weixin"
    conv.channelId = "id"
    let hidden: BootstrapConversationDTO = try decodeSession(#"{"key":"c","hidden":true}"#)
    let im = SessionPermissions(fleetUser: nil, remote: remote, conv: conv, info: hidden, hasFeishu: true)
    #expect(im.history && !im.workspace && !im.terminal && !im.feishu)
}

@Test("Handoff destinations filter disabled and unavailable engines and preserve the user's ordering")
func sessionExpertOrder() throws {
    let agents: [AgentDescriptor] = try decodeSession(#"""
    [{"id":"codex","label":"Codex","enabled":true},{"id":"pi","label":"Pi","enabled":true,"available":false},
     {"id":"agy","label":"AGY","enabled":false},{"id":"claude","label":"Claude","enabled":true,"allowed":false}]
    """#)
    let experts: [BotExpertBadge] = try decodeSession(#"""
    [{"id":"e_1","name":"测试","engine":"codex"},{"id":"e_2","name":"不可用","engine":"pi"}]
    """#)
    let choices = HandoffChoice.choices(agents: agents, experts: experts, order: ["e_1"])
    #expect(choices.map(\.id) == ["e_1", "codex"])
}

@MainActor
private func descendant<T: NSView>(_ type: T.Type, in view: NSView, matching: (T) -> Bool = { _ in true }) -> T? {
    if let match = view as? T, matching(match) { return match }
    for child in view.subviews {
        if let found = descendant(type, in: child, matching: matching) { return found }
    }
    return nil
}

@MainActor
@Test("Conversation and channel title bars reach the window top and cards fit a narrow window")
func renderSessionHeaders() async throws {
    _ = NSApplication.shared
    let fleet = FleetStore(credentialStore: InMemoryCredentialStore(), database: try LoftDatabase(path: ":memory:"))
    let dto: BootstrapConversationDTO = try decodeSession(#"""
    {"key":"c","title":"开发会话","agent":"codex","runtimeModel":"gpt-5.4","effort":"high","cwd":"/project/agent-loft",
     "expert":{"id":"codex","builtin":true,"name":"Codex"},"scheduled":[{"id":"m","text":"later","at":1800000000000}],
     "usage":{"input":501,"cacheWrite":123,"cacheRead":14000,"output":900,"reasoning":100,"costUsd":0.12}}
    """#)
    let ch: ChannelSummary = try decodeSession(#"""
    {"id":"g","name":"Agent Loft","icon":"🛰️","title":"开发群","isolated":true,"autoRoute":true,"cwd":"/project/agent-loft",
     "bots":[{"botId":"a","name":"莫斯","isLead":true},{"botId":"b","name":"马文"}],
     "topics":[{"id":"ask_1","title":"独立问答"}],"usage":{"input":245,"output":1299,"cacheRead":2213}}
    """#)
    await fleet.importSessions([dto], server: "mac")
    fleet.channelsByServer["mac"] = [ch]
    fleet.profiles = [ServerProfile(id: "mac", name: "Mac", endpoints: [])]
    fleet.currentUserByServer["mac"] = PublicUser(id: "u", name: "User", role: "admin", files: true)
    let conv = try #require(fleet.conversations.first)
    #expect(fleet.scheduledByConv[conv.id]?.first?.text == "later")
    #expect(fleet.sessionInfo[conv.id]?.usage?.reasoning == 100)
    fleet.scheduledByConv[conv.id] = nil
    fleet.messagesByConv[conv.id] = (1...20).map { n in
        ChatMessage(id: String(n), convKey: conv.key, seq: Int64(n), role: n.isMultiple(of: 2) ? .assistant : .user,
                    text: n.isMultiple(of: 2) ? "窗口布局已更新。最后一行和输入区之间应保留可读的间距。" : "检查会话布局。", ts: 100)
    }
    for group in [false, true] {
        fleet.lastActionError = group ? "服务器暂时离线" : nil
        fleet.activeTab = group ? .channel(serverProfileId: "mac", channelId: ch.id) : .conversation(serverProfileId: "mac", convKey: conv.key)
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1000, height: 640),
                              styleMask: [.titled, .closable, .resizable, .fullSizeContentView], backing: .buffered, defer: false)
        let buttons: [NSWindow.ButtonType] = [.closeButton, .miniaturizeButton, .zoomButton]
        for kind in buttons { window.standardWindowButton(kind)?.isHidden = true }
        let host = NSHostingView(rootView: MainShellView(fleet: fleet))
        window.appearance = NSAppearance(named: group ? .darkAqua : .aqua)
        window.contentView = host
        host.layoutSubtreeIfNeeded()
        try await Task.sleep(for: .milliseconds(100))
        host.layoutSubtreeIfNeeded()
        #expect(window.styleMask.contains(.miniaturizable))
        #expect(window.titleVisibility == .hidden)
        #expect(window.titlebarAppearsTransparent)
        for kind in buttons {
            let button = try #require(window.standardWindowButton(kind))
            #expect(!button.isHiddenOrHasHiddenAncestor && button.isEnabled && button.window === window)
        }
        let bar = try #require(descendant(NSView.self, in: host) { $0.identifier?.rawValue == "SessionTitleBar" })
        let frame = bar.convert(bar.bounds, to: nil)
        let gap = window.frame.height - frame.maxY
        #expect(abs(gap) < 1)
        #expect(frame.height == 44 && frame.minX >= 200)
        let themeFrame = try #require(host.superview)
        let avatarPoint = NSPoint(x: frame.minX + 25, y: frame.midY)
        let morePoint = NSPoint(x: frame.maxX - 27, y: frame.midY)
        let avatarHit = try #require(themeFrame.hitTest(avatarPoint))
        let moreHit = try #require(themeFrame.hitTest(morePoint))
        #expect(avatarHit.isDescendant(of: host))
        #expect(moreHit.isDescendant(of: host))
        let closeButton = try #require(window.standardWindowButton(.closeButton))
        let closeFrame = closeButton.convert(closeButton.bounds, to: nil)
        let closeHit = try #require(themeFrame.hitTest(NSPoint(x: closeFrame.midX, y: closeFrame.midY)))
        #expect(closeHit === closeButton || closeHit.isDescendant(of: closeButton))
        window.titlebarAppearsTransparent = false
        NotificationCenter.default.post(name: NSWindow.didEndSheetNotification, object: window)
        #expect(window.titlebarAppearsTransparent)
        #expect(themeFrame.hitTest(avatarPoint)?.isDescendant(of: host) == true)
        #expect(themeFrame.hitTest(morePoint)?.isDescendant(of: host) == true)
        let editor = try #require(descendant(EditorScrollView.self, in: host))
        let timeline = try #require(descendant(NSScrollView.self, in: host) {
            $0.bounds.width > 400 && $0.bounds.height > 200
        })
        let scrollEdge = timeline.convert(timeline.bounds, to: nil).minY
        let editorTop = editor.convert(editor.bounds, to: nil).maxY
        // The only space below the scroll edge should be the editor's internal text inset.
        #expect(abs(scrollEdge - editorTop - 14) < 1)
        let card = group ? AnyView(ChannelInfoCard(fleet: fleet, server: "mac", channel: ch))
                         : AnyView(ConversationInfoCard(fleet: fleet, conv: conv, bot: nil))
        let content = NSHostingView(rootView: card.background(Color(nsColor: .windowBackgroundColor)))
        content.appearance = window.appearance
        content.setFrameSize(content.fittingSize)
        content.layoutSubtreeIfNeeded()
        #expect(content.bounds.width == 316 && content.bounds.height < 480)
        if let folder = ProcessInfo.processInfo.environment["LOFT_CHAT_RENDER"] {
            func capture(_ view: NSView, name: String) throws {
                let rep = try #require(view.bitmapImageRepForCachingDisplay(in: view.bounds))
                view.cacheDisplay(in: view.bounds, to: rep)
                let data = try #require(rep.representation(using: .png, properties: [:]))
                let file = "\(group ? "group" : "conv")-\(name).png"
                try data.write(to: URL(fileURLWithPath: folder).appendingPathComponent(file))
            }
            try capture(host.superview ?? host, name: "window")
            try capture(content, name: "card")
            if !group {
                // Leave a text row crossing the fade so its lower edge is visible in the snapshot.
                timeline.contentView.scroll(to: NSPoint(x: 0, y: 119))
                timeline.reflectScrolledClipView(timeline.contentView)
                try await Task.sleep(for: .milliseconds(100))
                host.layoutSubtreeIfNeeded()
                try capture(host, name: "scrolled")
            }
        }
        window.contentView = nil
    }
}
