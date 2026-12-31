import AppKit
import LoftKit
import SwiftUI
import Testing
@testable import AgentLoftMac

@MainActor private struct PickerFixture {
    let fleet: FleetStore
    let db: LoftDatabase
    let channel: ChannelSummary
    let server = "local"
    var target: ChatTarget { .group(server, channel, nil) }

    init() throws {
        db = try LoftDatabase(path: ":memory:")
        fleet = FleetStore(credentialStore: InMemoryCredentialStore(), database: db)
        channel = try JSONDecoder().decode(ChannelSummary.self, from: Data(#"""
        {"id":"team","name":"Agent Loft","bots":[
          {"botId":"lead","isLead":true,"name":"莫斯","agent":"claude","model":"sonnet","effort":"medium"},
          {"botId":"marvin","name":"马文","agent":"codex","model":"sol","effort":"high","canSetDefault":true},
          {"botId":"amo","name":"阿莫","agent":"claude","model":"opus","effort":"high"},
          {"botId":"offline","name":"不可用","agent":"codex","unavailableReason":"已停用"}]}
        """#.utf8))
        fleet.agentCatalogsByServer[server] = try JSONDecoder().decode([AgentCatalogItem].self, from: Data(#"""
        [{"id":"claude","label":"Claude","models":[
          {"id":"sonnet","label":"Sonnet 4.6","efforts":["low","medium","high","xhigh"],"defaultEffort":"medium"},
          {"id":"opus","label":"Opus 4.6","efforts":["low","medium","high","xhigh"]},
          {"id":"haiku","label":"Haiku 4.5"}]},
         {"id":"codex","label":"Codex","models":[
          {"id":"sol","label":"GPT-6.1 Sol","efforts":["low","medium","high","xhigh"],"defaultEffort":"medium","fastMode":{"description":"1.5x"}},
          {"id":"astra","label":"GPT-6.1 Astra","efforts":["high"]},
          {"id":"terra","label":"GPT-6.1 Terra"}]}]
        """#.utf8))
        fleet.channelsByServer[server] = [channel]
    }
}

@MainActor
@Test("Group preference persists across sends; draft targets, mentions, topics, profiles and reset stay independent")
func composerRecipientPersistence() async throws {
    let f = try PickerFixture()
    let main = f.target
    let topic = ChatTarget.group(main.server, f.channel, "design")
    let remote = ChatTarget.group("remote", f.channel, nil)
    func send(_ text: String, to target: ChatTarget) async throws -> [String] {
        f.fleet.draftTextByChannelBucket[target.bucket] = text
        #expect(await f.fleet.submitChatDraft(target))
        let entries = try await f.db.pendingOutbox(serverProfileId: target.server)
        let entry = try #require(entries.first { $0.text == text })
        return entry.targetBotIds
    }
    f.fleet.preferredBotByChannelBucket[main.bucket] = "marvin"
    #expect(try await send("第一次", to: main) == ["marvin"])
    #expect(try await send("@阿莫，请检查", to: main) == [])
    #expect(try await send("另一个话题", to: topic) == [])
    #expect(try await send("另一个服务器", to: remote) == [])
    f.fleet.mentionedBotIdsByChannelBucket[main.bucket] = ["lead"]
    #expect(try await send("这次单独指定", to: main) == ["lead"])
    #expect(try await send("下一条", to: main) == ["marvin"])
    f.fleet.preferredBotByChannelBucket[main.bucket] = nil
    #expect(try await send("恢复自动路由", to: main) == [])
}

@MainActor
@Test("Model-specific effort and fast controls never leak into another provider or a non-reasoning model")
func composerOptionIsolation() throws {
    let f = try PickerFixture()
    f.fleet.preferredBotByChannelBucket[f.target.bucket] = "marvin"
    let selection = ComposerSelection(target: f.target, fleet: f.fleet)
    let model = selection.catalog("codex", fleet: f.fleet)
    let active = ChannelEngine(agent: "codex", model: "sol", effort: "high", fastModel: "sol")
    let state = ModelOptions(model, active: active, expertEffort: nil)
    #expect(state.fast && state.effort == "high" && state.fallback == "medium")
    let switched = state.switching(to: model.models[2]).preview(from: active)
    #expect(switched.model == "terra" && switched.effort == nil && switched.fastModel == nil)
    #expect(ModelOptions(model, active: switched, expertEffort: nil).levels.isEmpty)
    let preview = ModelOptions(selection.catalog("claude", fleet: f.fleet), active: active, expertEffort: "high")
    #expect(!preview.current && !preview.fast && preview.effort == "medium")
    let other = preview.switching(to: try #require(preview.selected), effort: "xhigh").preview(from: active)
    #expect(other.agent == "claude" && other.model == "sonnet" && other.effort == "xhigh")
}

@MainActor
@Test("Only local echoes pin the timeline; queued messages wait until start, never after cancellation")
func sentPinRouting() async throws {
    let f = try PickerFixture()
    let conv = ConversationSummary(serverProfileId: f.server, key: "dm", title: "测试对话")
    f.fleet.draftTextByConv[conv.id] = "第一条"
    try #require(await f.fleet.submitChatDraft(.direct(conv)))
    let local = try #require(f.fleet.messagesByConv[conv.id]?.first)
    #expect(f.fleet.sentMessagePins[conv.id] == local.id)
    f.fleet.acceptSentUser(bucket: conv.id, id: "other", text: "另一个窗口", queued: false)
    #expect(f.fleet.sentMessagePins[conv.id] == local.id)
    f.fleet.acceptSentUser(bucket: conv.id, id: "server", text: "第一条", queued: false)
    #expect(f.fleet.sentMessagePins[conv.id] == "server")
    for id in ["cancelled", "second"] {
        let message = OutboxEntry(kind: .conv, serverProfileId: f.server, convKey: conv.key, text: id)
        f.fleet.beginSentPin(bucket: conv.id, entry: message, waitForStart: true)
        f.fleet.acceptSentUser(bucket: conv.id, id: id, text: id, queued: true)
    }
    f.fleet.resolveQueuedPin(bucket: conv.id, id: "cancelled", state: "removed")
    f.fleet.resolveQueuedPin(bucket: conv.id, id: "cancelled", state: "started")
    #expect(f.fleet.sentMessagePins[conv.id] == "server")
    f.fleet.resolveQueuedPin(bucket: conv.id, id: "second", state: "started")
    #expect(f.fleet.sentMessagePins[conv.id] == "second")
}

@MainActor private func descendantScrolls(_ view: NSView) -> [NSScrollView] {
    (view as? NSScrollView).map { [$0] } ?? view.subviews.flatMap { descendantScrolls($0) }
}

@MainActor private func capturePicker(_ view: NSView, _ name: String) throws {
    guard let folder = ProcessInfo.processInfo.environment["LOFT_CHAT_RENDER"] else { return }
    view.layoutSubtreeIfNeeded()
    let image = try #require(view.bitmapImageRepForCachingDisplay(in: view.bounds))
    view.cacheDisplay(in: view.bounds, to: image)
    let png = try #require(image.representation(using: .png, properties: [:]))
    try png.write(to: URL(fileURLWithPath: folder).appendingPathComponent("native-\(name).png"))
}

@MainActor private func click(_ point: NSPoint, in window: NSWindow) async throws {
    for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
        let mouse = try #require(NSEvent.mouseEvent(with: type, location: point, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
            windowNumber: window.windowNumber, context: nil, eventNumber: 1, clickCount: 1, pressure: 1))
        window.sendEvent(mouse)
    }
    try await Task.sleep(for: .milliseconds(220))
    window.layoutIfNeeded()
}

@MainActor private func verifyScrolling(_ view: NSScrollView) async throws {
    let bar = try #require(view.verticalScroller)
    let before = bar.rect(for: .knob).minY
    let clip = view.contentView
    clip.scroll(to: NSPoint(x: 0, y: 96))
    view.reflectScrolledClipView(clip)
    try await Task.sleep(for: .milliseconds(220))
    #expect(clip.bounds.minY > 50)
    #expect(!bar.isHidden && bar.alphaValue > 0.5 && bar.rect(for: .knob).minY != before)
    #expect(bar.rect(for: .knob).height > 0)
}

@MainActor
@Test("Clicking the model pill and route chips changes the actual member, and long lists retain their scroll thumb")
func composerRouteClicks() async throws {
    _ = NSApplication.shared
    let f = try PickerFixture()
    let window = NSWindow(contentRect: NSRect(x: -4000, y: -4000, width: 660, height: 520), styleMask: [.titled], backing: .buffered, defer: false)
    let host = NSHostingView(rootView: ChannelDetailView(serverProfileId: f.server, channel: f.channel, fleet: f.fleet))
    window.appearance = NSAppearance(named: .aqua)
    window.contentView = host
    window.orderBack(nil)
    defer { window.orderOut(nil) }
    window.layoutIfNeeded()
    try await Task.sleep(for: .milliseconds(200))
    let pill = NSPoint(x: host.bounds.width - 124, y: 38)
    try await click(pill, in: window)
    try capturePicker(host, "route")
    func row() throws -> NSScrollView {
        try #require(descendantScrolls(host).filter { $0.frame.width > 250 && $0.frame.width < 300 && $0.frame.height == 28 }
            .max { $0.convert($0.bounds, to: nil).midY < $1.convert($1.bounds, to: nil).midY })
    }
    func member(_ x: CGFloat) async throws {
        let bar = try row()
        try await click(bar.convert(NSPoint(x: x, y: 14), to: nil), in: window)
    }
    try await member(159)
    #expect(f.fleet.preferredBotByChannelBucket[f.target.bucket] == "marvin")
    #expect(ComposerSelection(target: f.target, fleet: f.fleet).active.model == "sol")
    try capturePicker(host, "selected")
    try await member(159)
    #expect(f.fleet.preferredBotByChannelBucket[f.target.bucket] == nil)
    #expect(ComposerSelection(target: f.target, fleet: f.fleet).active.model == "sonnet")
    try capturePicker(host, "auto")
    try await member(212)
    #expect(f.fleet.preferredBotByChannelBucket[f.target.bucket] == "amo")
    try await member(40)
    #expect(f.fleet.preferredBotByChannelBucket[f.target.bucket] == nil)
    f.fleet.agentCatalogsByServer[f.server]?[0].models += (1...20).map { .init(value: "m\($0)", label: "Model \($0)") }
    try await Task.sleep(for: .milliseconds(300))
    let list = try #require(descendantScrolls(host).first { $0.frame.width < 300 && $0.frame.height >= 200 })
    try await verifyScrolling(list)
    try capturePicker(host, "scrolled")
    try await click(NSPoint(x: 60, y: 300), in: window)
    try capturePicker(host, "dismissed")
    #expect(!descendantScrolls(host).contains { $0 === list })
}

@MainActor
@Test("An overflowing ruler preview keeps the thumb visible as its list moves")
func rulerPanelScroll() async throws {
    _ = NSApplication.shared
    let rows = (1...35).map { ChatMessage(id: "m\($0)", convKey: "c", seq: Int64($0), role: .user, text: "第 \($0) 条消息", ts: 1) }
    let view = ChatMessageRuler(index: ChatRulerIndex(rows), activeID: "m1", viewport: CGSize(width: 440, height: 480),
                                activity: RulerActivity(), jump: { _ in }, expanded: true)
    let host = NSHostingView(rootView: view.frame(width: 440, height: 480).background(ChatColor.background))
    let window = NSWindow(contentRect: NSRect(x: -4000, y: -4000, width: 440, height: 480), styleMask: [.titled], backing: .buffered, defer: false)
    window.contentView = host
    window.orderBack(nil)
    defer { window.orderOut(nil) }
    try await Task.sleep(for: .milliseconds(250))
    let list = try #require(descendantScrolls(host).first { $0.frame.width > 200 })
    try await verifyScrolling(list)
    try capturePicker(host, "ruler")
}
