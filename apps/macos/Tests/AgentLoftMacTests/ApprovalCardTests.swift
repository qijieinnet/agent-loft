import AppKit
import SwiftUI
import Testing
@testable import AgentLoftMac
@testable import LoftKit

private func request(_ id: String, key: String = "ch:group:marvin", title: String = "需要授权：运行命令",
                     detail: String = "运行项目测试", flags: [String: Any] = [:]) throws -> InteractionRecord {
    let spec = flags.merging(["kind": "approval", "title": title, "detail": detail]) { value, _ in value }
    let data = try JSONSerialization.data(withJSONObject: ["id": id, "convKey": key, "createdAt": 1000, "spec": spec])
    return try JSONDecoder().decode(InteractionRecord.self, from: data)
}

@Test("Approval buttons follow Web ordering, role, scope, and decision labels")
func approvalScopes() throws {
    let standard = try request("a", flags: ["allowSession": true, "allowToolSession": true, "toolKey": "bash",
                                           "alwaysLabel": "总是允许", "alwaysGlobal": true])
    let actions = ApprovalAction.actions(for: [standard], isAdmin: false)
    #expect(actions.map(\.id) == ["allow-session", "allow-tool-session", "allow-once", "deny"])
    #expect(actions.map(\.style) == [.primary, .secondary, .secondary, .danger])
    #expect(ApprovalAction.actions(for: [standard], isAdmin: true).map(\.id).suffix(2) == ["allow-always", "deny"])
    let missingTool = try request("b", flags: ["allowToolSession": true])
    #expect(ApprovalAction.actions(for: [missingTool], isAdmin: true).map(\.id) == ["allow-once", "deny"])
    let device = try request("c", flags: ["allowTask": true, "scopedToolTask": true, "toolLabel": "浏览器控制",
                                          "toolKey": "device:browser"])
    let deviceActions = ApprovalAction.actions(for: [device], isAdmin: false)
    #expect(deviceActions.map(\.title) == ["本次任务允许「浏览器控制」", "允许一次", "拒绝"])
    #expect(deviceActions.map(\.style) == [.primary, .secondary, .danger])
    let plan = try request("d", flags: ["allowLabel": "开始执行", "denyLabel": "继续改方案", "detached": true])
    #expect(ApprovalAction.actions(for: [plan], isAdmin: false) == [
        ApprovalAction("allow-once", "开始执行", .primary), ApprovalAction("deny", "继续改方案")
    ])
}

@Test("Approval groups preserve conversation, topic and tool boundaries")
func approvalGroups() throws {
    let flags: [String: Any] = ["allowTask": true, "allowActorSession": true, "allowToolSession": true, "toolKey": "read"]
    let a = try request("a", flags: flags)
    let b = try request("b", key: "ch:group:marvin:topic:t1", flags: flags)
    let c = try request("c", flags: ["highRisk": true])
    let d = try request("d", flags: flags)
    let e = try request("e", flags: ["allowToolSession": true, "toolKey": "other"])
    let f = try request("f", key: "ch:group:bot2")
    let groups = InteractionGroup.pending([a, b, c, d, f])
    #expect(groups.map { $0.items.map(\.id) } == [["a", "d"], ["b"], ["c"], ["f"]])
    #expect(a.channelTopic == nil && b.channelTopic == "t1")
    let channel = try JSONDecoder().decode(ChannelSummary.self, from: Data(
        #"{"id":"group","name":"Agent Loft","bots":[{"botId":"marvin","name":"马文"}]}"#.utf8))
    #expect(b.ownerName(in: channel) == "马文")
    #expect(ApprovalAction.actions(for: [a, b], isAdmin: true).isEmpty)
    #expect(ApprovalAction.actions(for: [a, c], isAdmin: true).isEmpty)
    #expect(ApprovalAction.actions(for: [a, d], isAdmin: false).map(\.id) ==
            ["allow-tool-session", "allow-once", "allow-task", "allow-actor-session", "deny"])
    #expect(ApprovalAction.actions(for: [a, e], isAdmin: true).map(\.id) == ["allow-once", "deny"])
}

@MainActor
@Test("Approval cards render in light and dark, wrap in a narrow column and cap long details")
func approvalRendering() throws {
    _ = NSApplication.shared
    let fleet = FleetStore(credentialStore: InMemoryCredentialStore(), database: try LoftDatabase(path: ":memory:"))
    let channel = try JSONDecoder().decode(ChannelSummary.self, from: Data(
        #"{"id":"group","name":"Agent Loft","bots":[{"botId":"marvin","name":"马文"}]}"#.utf8))
    let flags: [String: Any] = ["allowSession": true, "allowToolSession": true, "toolLabel": "运行命令", "toolKey": "bash"]
    let single = try request("a", detail: "**检查原生客户端的测试结果**\n\n```bash\nswift test --package-path apps/macos\n```", flags: flags)
    let second = try request("b", title: "需要授权：检查工作区改动", detail: "`git status --short`", flags: flags)
    let device = try request("c", title: "需要授权：浏览器控制", detail: "检查聊天页面的布局和按钮位置。", flags: [
        "scopedToolTask": true, "allowTask": true, "toolKey": "device:browser", "toolLabel": "浏览器控制"])
    let risk = try request("d", title: "需要授权：读取凭据", detail: "仅用于当前操作，请核对请求来源。", flags: ["highRisk": true, "riskLabel": "敏感凭据"])
    let long = try request("e", detail: String(repeating: "一段详细说明。\n\n", count: 80))
    for (name, items, width) in [("single", [single], 720), ("batch", [single, second], 720),
                                 ("narrow", [device, risk], 390), ("long", [long], 510)] {
        for scheme in [ColorScheme.light, .dark] {
            let view = InteractionCardsView(serverProfileId: "mac", interactions: items, fleet: fleet, channel: channel)
                .frame(width: CGFloat(width)).padding(16).background(ChatColor.background)
                .environment(\.colorScheme, scheme)
            let host = NSHostingView(rootView: view)
            host.appearance = NSAppearance(named: scheme == .dark ? .darkAqua : .aqua)
            host.setFrameSize(host.fittingSize)
            host.layoutSubtreeIfNeeded()
            #expect(host.bounds.width == CGFloat(width + 32))
            #expect(host.bounds.height > 150 && host.bounds.height < 650)
            if name == "long" { #expect(host.bounds.height > 410 && host.bounds.height < 530) }
            let rep = try #require(host.bitmapImageRepForCachingDisplay(in: host.bounds))
            host.cacheDisplay(in: host.bounds, to: rep)
            let data = try #require(rep.representation(using: .png, properties: [:]))
            #expect(data.count > 4000)
            if let path = ProcessInfo.processInfo.environment["LOFT_APPROVAL_RENDER"] {
                let file = name + (scheme == .dark ? "-dark.png" : "-light.png")
                try data.write(to: URL(fileURLWithPath: path).appendingPathComponent(file))
            }
        }
    }
}

@MainActor
@Test("Approval tray separates servers, excludes the active topic, and opens the source")
func approvalTrayRouting() async throws {
    _ = NSApplication.shared
    let fleet = FleetStore(credentialStore: InMemoryCredentialStore(), database: try LoftDatabase(path: ":memory:"))
    fleet.profiles = [ServerProfile(id: "mac", name: "Mac", endpoints: []), ServerProfile(id: "nas", name: "Qnap", endpoints: [])]
    let channel = try JSONDecoder().decode(ChannelSummary.self, from: Data(
        #"{"id":"group","name":"Agent Loft","bots":[{"botId":"marvin","name":"马文"}],"topics":[{"id":"t","title":"原生端"}]}"#.utf8))
    fleet.channelsByServer = ["mac": [channel], "nas": [channel]]
    let a = try request("a", detail: "运行 `swift test --package-path apps/macos`", flags: ["allowSession": true])
    let b = try request("b", key: "ch:group:marvin:topic:t", title: "需要授权：查看工作区改动", detail: "运行 `git diff --stat`")
    let c = try request("c", key: "ch:group:marvin:topic:t", title: "需要授权：检查当前分支")
    fleet.pendingInteractionsByServer = ["mac": [a, b, c], "nas": [a]]
    fleet.activeTab = .channel(serverProfileId: "mac", channelId: "group")
    let entries = ApprovalSource.pending(in: fleet)
    #expect(entries.map(\.inline) == [true, false, false])
    #expect(entries[1].title == "Mac · #Agent Loft · 原生端 · 马文")
    #expect(entries[1].items.count == 2)
    #expect(Set(entries.map(\.id)).count == 3)
    let view = ApprovalTray(fleet: fleet).frame(width: 490, height: 780).background(ChatColor.soft)
    let host = NSHostingView(rootView: view)
    host.appearance = NSAppearance(named: .aqua)
    host.setFrameSize(host.fittingSize)
    host.layoutSubtreeIfNeeded()
    let rep = try #require(host.bitmapImageRepForCachingDisplay(in: host.bounds))
    host.cacheDisplay(in: host.bounds, to: rep)
    let data = try #require(rep.representation(using: .png, properties: [:]))
    #expect(data.count > 10000)
    if let path = ProcessInfo.processInfo.environment["LOFT_APPROVAL_RENDER"] {
        try data.write(to: URL(fileURLWithPath: path).appendingPathComponent("tray.png"))
    }
    await entries[1].open(in: fleet)
    #expect(ApprovalSource.pending(in: fleet).map(\.inline) == [false, true, false])
    fleet.selectedServerFilterId = "nas"
    #expect(ApprovalSource.pending(in: fleet).map(\.title) == ["#Agent Loft · 马文"])
}

@MainActor
@Test("Approval row, batch and individual buttons submit exactly the displayed requests")
func approvalClicks() async throws {
    _ = NSApplication.shared
    let items = try [request("a"), request("b")]
    var events: [String] = []
    let card = ApprovalCard(items: items, owner: nil, isAdmin: false) { ids, decision in
        events.append(ids.joined(separator: ",") + " " + decision)
    }.frame(width: 540, height: 320, alignment: .topLeading)
    let window = NSWindow(contentRect: NSRect(x: -4400, y: -4400, width: 540, height: 320),
                          styleMask: [.titled], backing: .buffered, defer: false)
    let host = NSHostingView(rootView: card)
    window.contentView = host
    window.orderBack(nil)
    defer { window.orderOut(nil) }
    window.layoutIfNeeded()
    try await Task.sleep(for: .milliseconds(150))
    func click(_ x: CGFloat, _ y: CGFloat) async throws {
        let point = host.convert(NSPoint(x: x, y: y), to: nil)
        for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
            let event = try #require(NSEvent.mouseEvent(with: type, location: point, modifierFlags: [],
                timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber, context: nil,
                eventNumber: 1, clickCount: 1, pressure: 1))
            window.sendEvent(event)
        }
        try await Task.sleep(for: .milliseconds(100))
    }
    try await click(470, 67)
    try await click(503, 113)
    try await click(80, 163)
    try await click(190, 163)
    try await click(60, 67)
    try await click(60, 67)
    #expect(events == ["a allow-once", "b deny", "a,b allow-once", "a,b deny"])
}

@MainActor
@Test("Approval arrival scrolls the active transcript to its actions without pushing the composer out")
func approvalInline() async throws {
    _ = NSApplication.shared
    let fleet = FleetStore(credentialStore: InMemoryCredentialStore(), database: try LoftDatabase(path: ":memory:"))
    let conv = ConversationSummary(serverProfileId: "mac", key: "web:test", title: "Agent Loft", agent: "codex", model: "GPT-5.4")
    // Use comparable row heights so the lazy stack's initial estimate doesn't
    // shrink by more than the inserted card while measuring the final rows.
    let history = (1...14).map { number in
        ChatMessage(id: "history\(number)", convKey: conv.key, seq: Int64(number), role: .assistant,
                    text: "历史消息 \(number)", ts: 0)
    }
    fleet.messagesByConv[conv.id] = history + [
        ChatMessage(id: "u", convKey: conv.key, seq: 15, role: .user, text: "帮我检查一下原生客户端的测试结果", ts: 0),
        ChatMessage(id: "a", convKey: conv.key, seq: 16, role: .assistant, text: "我会先运行 macOS 测试，检查授权卡片的布局和操作。", ts: 0)
    ]
    let window = NSWindow(contentRect: NSRect(x: -4400, y: -4400, width: 760, height: 570),
                          styleMask: [.titled], backing: .buffered, defer: false)
    let host = NSHostingView(rootView: ConversationDetailView(fleet: fleet, conversation: conv))
    window.contentView = host
    window.orderBack(nil)
    defer { window.orderOut(nil) }
    window.layoutIfNeeded()
    func timeline(_ view: NSView) -> NSScrollView? {
        if let scroll = view as? NSScrollView, scroll.bounds.height > 300 { return scroll }
        return view.subviews.lazy.compactMap { timeline($0) }.first
    }
    let scroll = try #require(timeline(host))
    for _ in 0..<100 {
        if scroll.contentView.bounds.minY > 0 && abs((scroll.documentView?.frame.height ?? 0) - scroll.contentView.bounds.maxY) < 5 { break }
        try await Task.sleep(for: .milliseconds(30))
    }
    let before = scroll.contentView.bounds
    try #require(before.minY > 0 && abs((scroll.documentView?.frame.height ?? 0) - before.maxY) < 5,
                 "History must initially follow the tail: \(before), height=\(scroll.documentView?.frame.height ?? 0)")
    fleet.pendingInteractionsByServer["mac"] = [try request("run", key: conv.key,
        detail: "**在项目目录运行测试**\n\n```bash\nswift test --package-path apps/macos\n```",
        flags: ["allowSession": true, "allowToolSession": true, "toolKey": "bash"])]
    for _ in 0..<100 {
        if scroll.contentView.bounds.minY > before.minY + 100 { break }
        try await Task.sleep(for: .milliseconds(30))
    }
    let after = scroll.contentView.bounds
    #expect(after.height == before.height)
    #expect(after.minY > before.minY + 100)
    #expect(abs((scroll.documentView?.frame.height ?? 0) - after.maxY) < 5)
    if let path = ProcessInfo.processInfo.environment["LOFT_APPROVAL_RENDER"] {
        let rep = try #require(host.bitmapImageRepForCachingDisplay(in: host.bounds))
        host.cacheDisplay(in: host.bounds, to: rep)
        let data = try #require(rep.representation(using: .png, properties: [:]))
        try data.write(to: URL(fileURLWithPath: path).appendingPathComponent("inline.png"))
    }

    // An additional card must not scroll away from history that the reader opened.
    scroll.contentView.scroll(to: .zero)
    scroll.reflectScrolledClipView(scroll.contentView)
    try await Task.sleep(for: .milliseconds(150))
    #expect(scroll.contentView.bounds.minY < 10, "History must be visible even before the second card arrives")
    fleet.pendingInteractionsByServer["mac", default: []].append(
        try request("second", key: conv.key, flags: ["highRisk": true]))
    try await Task.sleep(for: .milliseconds(200))
    #expect(scroll.contentView.bounds.minY < 10)
}

@Test("MenuBarApprovalPolicy auto-pops only when main workspace is not foreground and respects dismissal")
func menuBarApprovalPolicyBehavior() {
    var policy = MenuBarApprovalPolicy()

    // Main window active in foreground -> do NOT pop out from menu bar
    let popWhenForeground = policy.reconcile(liveIds: ["mac::ix1"], appActive: true, hasVisibleMainWindow: true)
    #expect(!popWhenForeground)

    // App inactive (user working in another app) & new approval arrives -> pop out!
    let popWhenInactive = policy.reconcile(liveIds: ["mac::ix1", "mac::ix2"], appActive: false, hasVisibleMainWindow: true)
    #expect(popWhenInactive)
    // Re-evaluating same IDs must not re-pop
    let popSameIds = policy.reconcile(liveIds: ["mac::ix1", "mac::ix2"], appActive: false, hasVisibleMainWindow: true)
    #expect(!popSameIds)

    // Dismissing current approvals suppresses re-pop until a genuinely new approval arrives
    policy.dismiss(liveIds: ["mac::ix1", "mac::ix2"])
    let popAfterDismiss = policy.reconcile(liveIds: ["mac::ix1", "mac::ix2"], appActive: false, hasVisibleMainWindow: false)
    #expect(!popAfterDismiss)

    // App active but main window closed/minimized & brand-new approval arrives -> pop out!
    let popWhenWindowClosed = policy.reconcile(liveIds: ["mac::ix1", "mac::ix2", "nas::ix3"], appActive: true, hasVisibleMainWindow: false)
    #expect(popWhenWindowClosed)

    // Once all approvals settle, IDs are cleared so future IDs behave cleanly
    let popWhenEmpty = policy.reconcile(liveIds: [], appActive: false, hasVisibleMainWindow: false)
    #expect(!popWhenEmpty)
    #expect(policy.knownIds.isEmpty)
    #expect(policy.dismissedIds.isEmpty)
}

@MainActor
@Test("MenuBarApprovalPopover renders approvals across all servers regardless of active server filter")
func menuBarApprovalPopoverRendersAllServers() throws {
    _ = NSApplication.shared
    let fleet = FleetStore(credentialStore: InMemoryCredentialStore(), database: try LoftDatabase(path: ":memory:"))
    fleet.profiles = [
        ServerProfile(id: "mac", name: "Mac", endpoints: []),
        ServerProfile(id: "nas", name: "Qnap", endpoints: [])
    ]
    fleet.selectedServerFilterId = "nas"
    let macReq = try request("ix_mac", key: "web:1", title: "执行测试命令", detail: "`swift test`", flags: ["allowSession": true])
    let nasReq = try request("ix_nas", key: "web:2", title: "重启容器", detail: "`docker compose up -d`")
    fleet.pendingInteractionsByServer = ["mac": [macReq], "nas": [nasReq]]

    let allEntries = ApprovalSource.pending(in: fleet, includeAllServers: true)
    #expect(allEntries.count == 2)
    #expect(allEntries.map(\.tab.serverProfileId) == ["mac", "nas"])

    let popover = MenuBarApprovalPopoverView(
        fleet: fleet,
        onOpenSource: { _ in },
        onOpenMainWindow: {},
        onDismiss: {}
    )
    let host = NSHostingView(rootView: popover)
    host.appearance = NSAppearance(named: .aqua)
    let size = host.fittingSize
    #expect(size.width >= 390 && size.height > 120)
    host.setFrameSize(size)
    host.layoutSubtreeIfNeeded()
    let rep = try #require(host.bitmapImageRepForCachingDisplay(in: host.bounds))
    host.cacheDisplay(in: host.bounds, to: rep)
    let png = try #require(rep.representation(using: .png, properties: [:]))
    #expect(png.count > 4000)
}
