import AppKit
import SwiftUI
import Testing
@testable import AgentLoftMac
@testable import LoftKit

private func sampleChannel() throws -> ChannelSummary {
    let json = #"""
    {"id":"group","name":"Agent Loft","title":"开发群",
     "commands":[{"name":"发布","description":"检查发布清单"}],
     "topics":[{"id":"topic1","title":"设计","mode":"ask"}],
     "bots":[{"botId":"a","name":"马文","agent":"codex","avatar":"🪐","model":"GPT-5.4",
              "topicEngines":{"topic1":{"agent":"claude","model":"Sonnet"}}},
             {"botId":"b","name":"莫斯","isLead":true,"agent":"claude","avatar":"🧠","model":"Sonnet"},
             {"botId":"c","name":"大白","unavailableReason":"离线"}]}
    """#
    return try JSONDecoder().decode(ChannelSummary.self, from: Data(json.utf8))
}

@MainActor
@Test("Native channel and direct chat rendering across appearance and window sizes")
func renderChatFixture() throws {
    _ = NSApplication.shared
    let fleet = FleetStore(credentialStore: InMemoryCredentialStore(), database: try LoftDatabase(path: ":memory:"))
    let channel = try sampleChannel()
    let target = ChatTarget.group("mac", channel, nil)
    let doc = AttachmentInfo(kind: "file", name: "侧栏设计说明.pdf", path: "/demo/spec.pdf", size: 129400)
    let response = """
    我把聊天区和输入框放在同一条中线上，群聊与私聊共用这套布局。

    ### 这次调整
    - 消息里的 **图片和文件** 可以直接预览或保存。
    - 输入 `@` 提及成员，输入 `/` 查找快捷指令。
    """
    fleet.currentUserByServer["mac"] = PublicUser(id: "u", name: "qijie", role: "admin")
    fleet.channelMessagesById[target.bucket] = [
        ChannelMessage(id: "1", channelId: "group", seq: 1, authorKind: "user", authorId: "u", authorName: "qijie",
                       text: "@马文 聊天区也还原", attachments: [doc], createdAt: 100),
        ChannelMessage(id: "2", channelId: "group", seq: 2, authorKind: "bot", authorId: "a", authorName: "马文",
                       text: response, steps: [.init(kind: "tool", text: "读取样式"), .init(kind: "tool", text: "检查布局")],
                       footer: "12 秒", model: "GPT-5.4", createdAt: 101),
        ChannelMessage(id: "3", channelId: "group", seq: 3, authorKind: "user", authorId: "u", authorName: "qijie",
                       text: "窄窗口下也看看效果。", createdAt: 102)
    ]
    let conv = ConversationSummary(serverProfileId: "mac", key: "dm", title: "私聊", agent: "codex", model: "GPT-5.4")
    fleet.messagesByConv[conv.id] = [
        ChatMessage(id: "1", convKey: "dm", seq: 1, role: .user, text: "再看一下代码示例。", ts: 1),
        ChatMessage(id: "2", convKey: "dm", seq: 2, role: .assistant,
                    text: "### 会话设置\n\n切换会话时保留各自的草稿。\n\n```swift\nlet draft = drafts[conversation.id]\n```",
                    steps: ["读取配置"], ts: 2)
    ]
    for (mode, width) in [(ColorScheme.light, 540), (.light, 900), (.dark, 580)] {
        if width == 580 {
            fleet.draftTextByChannelBucket[target.bucket] = "@马文 /"
            fleet.channelMessagesById[target.bucket]?.removeFirst()
        }
        let groupView = ChannelDetailView(serverProfileId: "mac", channel: channel, fleet: fleet)
        let chat = width == 540 ? AnyView(ConversationDetailView(fleet: fleet, conversation: conv)) : AnyView(groupView)
        let height = width == 900 ? 940 : 720
        let host = NSHostingView(rootView: chat.frame(width: CGFloat(width), height: CGFloat(height)).environment(\.colorScheme, mode))
        host.appearance = NSAppearance(named: mode == .dark ? .darkAqua : .aqua)
        host.frame = NSRect(x: 0, y: 0, width: width, height: height)
        host.layoutSubtreeIfNeeded()
        let rep = try #require(host.bitmapImageRepForCachingDisplay(in: host.bounds))
        host.cacheDisplay(in: host.bounds, to: rep)
        let data = try #require(rep.representation(using: .png, properties: [:]))
        #expect(data.count > 3000)
        if width == 540 {
            let snapshot = try #require(NSImage(data: data))
            let photos = (1...3).map { index in
                AttachmentInfo(kind: "image", name: "样例\(index).png", path: "/demo/\(index).png", size: Int64(data.count))
            }
            for photo in photos { fleet.cacheThumbnail(snapshot, server: "mac", path: photo.path) }
            #expect(fleet.cachedThumbnail(server: "nas", path: photos[0].path) == nil)
            fleet.channelMessagesById[target.bucket]?.insert(
                ChannelMessage(id: "0", channelId: "group", seq: 0, authorKind: "user", authorId: "u", authorName: "qijie",
                               text: "", attachments: photos, createdAt: 99), at: 0)
        }
        if let folder = ProcessInfo.processInfo.environment["LOFT_CHAT_RENDER"] {
            try data.write(to: URL(fileURLWithPath: folder).appendingPathComponent("chat-\(width).png"))
        }
    }
}

@Test("Only eligible members, topic engines and command prefixes are suggested")
func chatSuggestionsAndRouting() throws {
    let channel = try sampleChannel()
    let topic = ChatTarget.group("mac", channel, "topic1")
    #expect(topic.readOnly && topic.permits("codex") && topic.permits("claude"))
    #expect(!topic.permits("other"))
    #expect(ChatTarget.group("mac", channel, "read_x").readOnly)
    #expect(ChatTarget.group("mac", channel, "ask_x").readOnly)
    #expect(!ChatTarget.group("mac", channel, nil).readOnly)
    #expect(topic.bots.map(\.botId) == ["a", "b"])
    let quote = ChannelMessage(id: "q", channelId: channel.id, seq: 3, authorKind: "bot", authorId: "a",
                               authorName: "马文", text: "原文", createdAt: 1)
    #expect(topic.routing(selected: [], text: "", quote: nil, preferred: nil).bot?.botId == "b")
    #expect(topic.routing(selected: [], text: "", quote: quote, preferred: nil).bot?.botId == "a")
    #expect(topic.routing(selected: [], text: "@马文", quote: nil, preferred: nil).bot?.topicEngines?["topic1"]?.model == "Sonnet")
    #expect(topic.routing(selected: ["b"], text: "@马文", quote: quote, preferred: nil).bot?.botId == "b")
    #expect(topic.routing(selected: [], text: "@a，检查", quote: nil, preferred: "b").ids.isEmpty)
    #expect(topic.routing(selected: [], text: "@全体", quote: nil, preferred: "a").ids.isEmpty)
    #expect(topic.routing(selected: [], text: "mail@a.com", quote: nil, preferred: "b").ids == ["b"])
    #expect(topic.routing(selected: [], text: "检查", quote: nil, preferred: "c").ids.isEmpty)
    func suggestions(_ text: String) -> [String] {
        ChatCompletion.matches(text, bots: topic.bots, commands: channel.commands ?? []).map(\.replacement)
    }
    #expect(suggestions("请 @马") == ["请 @马文 "])
    #expect(suggestions("@马文 ／发") == ["@马文 /发布 "])
    #expect(suggestions("文件 /").isEmpty && suggestions("https://").isEmpty)
}

@MainActor
@Test("An offline photo-only reply survives SQLite and does not clear the next topic's draft")
func channelUploadQueue() async throws {
    let db = try LoftDatabase(path: ":memory:")
    let fleet = FleetStore(credentialStore: InMemoryCredentialStore(), database: db)
    let channel = try sampleChannel()
    let target = ChatTarget.group("test-\(UUID())", channel, "topic1")
    let main = ChatTarget.group(target.server, channel, nil)
    fleet.draftTextByChannelBucket[main.bucket] = "主话题草稿"
    fleet.mentionedBotIdsByChannelBucket[target.bucket] = ["a"]
    fleet.quoteByChannelBucket[target.bucket] = ChannelMessage(id: "q", channelId: channel.id, seq: 1, authorKind: "bot",
                                                              authorId: "a", authorName: "马文", text: "原消息", createdAt: 1)
    fleet.stageAttachment(Data([1, 2, 3]), name: "截图.png", server: target.server, bucket: target.bucket)
    let file = try #require(fleet.stagedUploadsByConv[target.bucket]?.first?.localPath)
    fleet.channelTopicIdByKey["\(target.server)::ch::group"] = nil
    let sent = await fleet.submitChatDraft(target)
    #expect(sent)
    let pending = try await db.pendingOutbox(serverProfileId: target.server)
    let entry = try #require(pending.first)
    #expect(entry.kind == .channel && entry.convKey == "group" && entry.topicId == "topic1")
    #expect(entry.text.isEmpty && entry.targetBotIds == ["a"] && entry.replyToId == "q")
    #expect(entry.attachments.first?.mimeType == "image/png" && entry.attachments.first?.localPath == file)
    #expect(entry.expectedAttachmentCount == 1 && entry.uploadIds.isEmpty)
    #expect(fleet.outboxByConv[target.bucket]?.count == 1 && fleet.outboxByConv[main.bucket] == nil)
    #expect(fleet.stagedUploadsByConv[target.bucket]?.isEmpty == true && fleet.quoteByChannelBucket[target.bucket] == nil)
    #expect(fleet.draftTextByChannelBucket[main.bucket] == "主话题草稿")
    #expect(FileManager.default.fileExists(atPath: file))
    await fleet.discardOutboxEntry(entry)
    #expect(!FileManager.default.fileExists(atPath: file))
}

@MainActor
@Test("Local queue failures leave both caption and staged files editable")
func chatDraftPreserved() async throws {
    let target = ChatTarget.group("mac", try sampleChannel(), nil)
    let fleet = FleetStore(credentialStore: InMemoryCredentialStore(), database: nil)
    fleet.draftTextByChannelBucket[target.bucket] = "保留草稿"
    fleet.stagedUploadsByConv[target.bucket] = [.init(id: "lib", name: "test.pdf", kind: "file", size: 16)]
    let sent = await fleet.submitChatDraft(target)
    #expect(!sent)
    #expect(fleet.draftTextByChannelBucket[target.bucket] == "保留草稿")
    #expect(fleet.stagedUploadsByConv[target.bucket]?.first?.id == "lib")
}

@Test("Chat blocks respect fences, nested lists, tables and wrapped file cards")
func chatBlockLayout() {
    let blocks = NativeMarkdownParser.parse("1. 打开\n  - 详情\n|名称|值|\n|---|---:|\n|状态|正常|\n\n```txt\n- 原文\n```")
    #expect(blocks == [
        .listItem(id: 0, marker: "1.", content: "打开", depth: 0),
        .listItem(id: 1, marker: "•", content: "详情", depth: 1),
        .table(id: 2, rows: [["名称", "值"], ["状态", "正常"]]),
        .code(id: 3, language: "txt", code: "- 原文")
    ])
    let cards = Array(repeating: CGSize(width: 240, height: 56), count: 3)
    #expect(AttachmentFlow.rows(cards, width: 486) == [[0, 1], [2]])
    #expect(AttachmentFlow.rows(cards, width: 470) == [[0], [1], [2]])
}

@Test("Model formatter matches Web display names, Chinese effort labels, and default filtering")
func modelFormatterMatchesWeb() {
    let agyModels = [
        ConversationModelItem(value: "gemini-4-neon", label: "Gemini Neon", efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "high", isDefault: true),
        ConversationModelItem(value: "gemini-4-helium", label: "Gemini Helium", efforts: ["low", "medium", "high"])
    ]
    #expect(ChatModelFormatter.displayModelName(agent: "agy", id: "gemini-4-neon", models: agyModels) == "Gemini Neon")
    #expect(ChatModelFormatter.displayModelName(agent: "codex", id: "gpt-6.1-sol", models: []) == "GPT-6.1 sol")
    #expect(ChatModelFormatter.displayModelName(agent: "claude", id: "claude-sonnet-4-6-20260101", models: []) == "Sonnet 4.6")
    #expect(ChatModelFormatter.effortLabel("low") == "低")
    #expect(ChatModelFormatter.effortLabel("medium") == "中")
    #expect(ChatModelFormatter.effortLabel("high") == "高")
    #expect(ChatModelFormatter.effortLabel("xhigh") == "超高")
    let claudeModels = [
        ConversationModelItem(value: "default", label: "Default (recommended)", description: "Opus 5.5 · Most capable"),
        ConversationModelItem(value: "opus", label: "Opus 5.5", efforts: ["medium", "high", "max"]),
        ConversationModelItem(value: "sonnet", label: "Sonnet 4.6", efforts: ["low", "medium", "high"])
    ]
    #expect(ChatModelFormatter.visibleModels(claudeModels, allowed: ["opus", "sonnet"]).map(\.value) == ["opus", "sonnet"])
    #expect(ChatModelFormatter.visibleModels(claudeModels, allowed: ["removed"]).map(\.value) == ["default", "opus", "sonnet"])
}

@MainActor
@Test("Web-faithful composer and model picker render cleanly in light and dark mode")
func renderComposerAndModelPicker() throws {
    _ = NSApplication.shared
    let fleet = FleetStore(credentialStore: InMemoryCredentialStore(), database: try LoftDatabase(path: ":memory:"))
    let channelJson = #"""
    {"id":"group","name":"Agent Loft","title":"开发群","busy":true,
     "bots":[{"botId":"b","name":"莫斯","isLead":true,"agent":"agy","avatar":"🧠","model":"gemini-4-neon","effort":"high"},
             {"botId":"a","name":"马文","agent":"codex","avatar":"🪐","model":"gpt-6.1-sol","effort":"medium"}]}
    """#
    let channel = try JSONDecoder().decode(ChannelSummary.self, from: Data(channelJson.utf8))
    let target = ChatTarget.group("mac", channel, nil)
    fleet.agentCatalogsByServer["mac"] = [
        AgentCatalogItem(id: "agy", label: "Antigravity", supportsReadOnly: false, capabilities: .init(effort: true),
                         models: [
                            ConversationModelItem(value: "gemini-4-neon", label: "Gemini Neon", efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "high", isDefault: true),
                            ConversationModelItem(value: "gemini-4-helium", label: "Gemini Helium", efforts: ["low", "medium", "high"]),
                            ConversationModelItem(value: "gemini-4-carbon", label: "Gemini Carbon", efforts: ["low", "medium", "high"])
                         ], defaults: .init(model: "gemini-4-neon", effort: "high")),
        AgentCatalogItem(id: "claude", label: "Claude", supportsReadOnly: true, capabilities: .init(effort: true),
                         models: [
                            ConversationModelItem(value: "opus", label: "Opus 5.5", efforts: ["medium", "high", "max"], defaultEffort: "high", isDefault: true),
                            ConversationModelItem(value: "sonnet", label: "Sonnet 4.6", efforts: ["low", "medium", "high"])
                         ], defaults: .init(model: "opus", effort: "high")),
        AgentCatalogItem(id: "codex", label: "Codex", supportsReadOnly: true, capabilities: .init(effort: true),
                         models: [
                            ConversationModelItem(value: "gpt-6.1-sol", label: "GPT-6.1-Sol", efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "high", isDefault: true)
                         ], defaults: .init(model: "gpt-6.1-sol", effort: "high"))
    ]
    fleet.channelScheduleById["mac::ch::group"] = try JSONDecoder().decode(
        [ChannelScheduleItem].self,
        from: Data(#"[{"taskId":"t1","botId":"b","botName":"莫斯","state":"running"}]"#.utf8)
    )
    fleet.channelMessagesById[target.bucket] = [
        ChannelMessage(id: "1", channelId: "group", seq: 1, authorKind: "user", authorId: "u", authorName: "qijie",
                       text: "输入框按 Web 样式统一一下", createdAt: 100),
        ChannelMessage(id: "2", channelId: "group", seq: 2, authorKind: "bot", authorId: "b", authorName: "莫斯",
                       text: "已按 Web 端样式对齐：去掉多余按钮和横条，合并发送/暂停按钮，模型名与切换面板完全一致。",
                       model: "gemini-4-neon", createdAt: 101)
    ]

    for scheme in [ColorScheme.light, .dark] {
        let view = HStack(alignment: .bottom, spacing: 16) {
            ChannelDetailView(serverProfileId: "mac", channel: channel, fleet: fleet)
                .frame(width: 560, height: 420)
                .background(ChatColor.background, in: RoundedRectangle(cornerRadius: 12))
                .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(SidebarPalette.border))
            ComposerModelPicker(selection: .init(target: target, fleet: fleet), fleet: fleet)
        }
        .padding(16)
        .background(Color(nsColor: .windowBackgroundColor))
        .environment(\.colorScheme, scheme)

        let host = NSHostingView(rootView: view)
        host.appearance = NSAppearance(named: scheme == .dark ? .darkAqua : .aqua)
        host.setFrameSize(host.fittingSize)
        host.layoutSubtreeIfNeeded()
        let rep = try #require(host.bitmapImageRepForCachingDisplay(in: host.bounds))
        host.cacheDisplay(in: host.bounds, to: rep)
        let data = try #require(rep.representation(using: .png, properties: [:]))
        #expect(data.count > 4000)
        if let folder = ProcessInfo.processInfo.environment["LOFT_CHAT_RENDER"] {
            let name = scheme == .dark ? "composer-model-dark.png" : "composer-model-light.png"
            try data.write(to: URL(fileURLWithPath: folder).appendingPathComponent(name))
        }
    }
}

@MainActor
@Test("Web-faithful reply actions, spinning LoftThinkingView, max-height steps, and ThinOverlayScroller")
func renderRepliesThinkingStepsAndScrollbars() throws {
    _ = NSApplication.shared
    #expect(ChatReplyFormat.splitSilent("[[静默]] 检查无异常") == (true, "检查无异常"))
    #expect(ChatReplyFormat.splitSilent("普通回复") == (false, "普通回复"))
    #expect(LoftThinkingView.formatElapsed(45) == "45 秒")
    #expect(LoftThinkingView.formatElapsed(125) == "2 分 5 秒")

    // Verify ThinOverlayScroller styling applies globally to NSScrollView
    let scrollView = NSScrollView(frame: NSRect(x: 0, y: 0, width: 200, height: 200))
    scrollView.hasVerticalScroller = true
    scrollView.scrollerStyle = .overlay
    AppScrollbarCoordinator.shared.style(scrollView)
    #expect(scrollView.scrollerStyle == .legacy)
    #expect(scrollView.autohidesScrollers == true)
    #expect(scrollView.verticalScroller is ThinOverlayScroller)

    let fleet = FleetStore(credentialStore: InMemoryCredentialStore(), database: try LoftDatabase(path: ":memory:"))
    let channelJson = #"""
    {"id":"group","name":"Agent Loft","title":"开发群","busy":false,
     "bots":[{"botId":"b","name":"莫斯","isLead":true,"agent":"agy","avatar":"🧠","model":"gemini-4-neon","effort":"high"}]}
    """#
    let channel = try JSONDecoder().decode(ChannelSummary.self, from: Data(channelJson.utf8))
    let target = ChatTarget.group("mac", channel, nil)
    fleet.agentCatalogsByServer["mac"] = [
        AgentCatalogItem(id: "agy", label: "Antigravity", supportsReadOnly: false, capabilities: .init(effort: true),
                         models: [ConversationModelItem(value: "gemini-4-neon", label: "Gemini Neon", efforts: ["low", "medium", "high"], defaultEffort: "high", isDefault: true)],
                         defaults: .init(model: "gemini-4-neon", effort: "high"))
    ]
    let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
    let manySteps = (1...30).map { ChannelMessageStep(kind: "tool", text: "🔧 $ step-\($0) run command --verbose") }
    fleet.channelMessagesById[target.bucket] = [
        ChannelMessage(id: "1", channelId: "group", seq: 1, authorKind: "user", authorId: "u", authorName: "qijie",
                       text: "消息展示、加载动画、执行步骤和右上角也对齐 Web", createdAt: nowMs - 45_000),
        ChannelMessage(id: "2", channelId: "group", seq: 2, authorKind: "bot", authorId: "b", authorName: "莫斯",
                       text: "已全面对齐 Web 端样式：最新回复底部常驻工具栏，步骤展开限高内部滚动，全局采用极简 overlay 滚动条。",
                       steps: manySteps, footer: "用时 18 秒　12450 tokens", model: "gemini-4-neon", createdAt: nowMs - 15_000),
        ChannelMessage(id: "3", channelId: "group", seq: 3, authorKind: "bot", authorId: "b", authorName: "莫斯",
                       text: "", status: "streaming", createdAt: nowMs - 8_000)
    ]

    for scheme in [ColorScheme.light, .dark] {
        let view = ChannelDetailView(serverProfileId: "mac", channel: channel, fleet: fleet)
            .frame(width: 620, height: 520)
            .background(ChatColor.background, in: RoundedRectangle(cornerRadius: 12))
            .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(SidebarPalette.border))
            .padding(12)
            .background(Color(nsColor: .windowBackgroundColor))
            .environment(\.colorScheme, scheme)

        let host = NSHostingView(rootView: view)
        host.appearance = NSAppearance(named: scheme == .dark ? .darkAqua : .aqua)
        host.setFrameSize(host.fittingSize)
        host.layoutSubtreeIfNeeded()
        let rep = try #require(host.bitmapImageRepForCachingDisplay(in: host.bounds))
        host.cacheDisplay(in: host.bounds, to: rep)
        let data = try #require(rep.representation(using: .png, properties: [:]))
        #expect(data.count > 4000)
        if let folder = ProcessInfo.processInfo.environment["LOFT_CHAT_RENDER"] {
            let name = scheme == .dark ? "chat-aligned-dark.png" : "chat-aligned-light.png"
            try data.write(to: URL(fileURLWithPath: folder).appendingPathComponent(name))
        }
    }
}

@Observable
@MainActor
private final class EditorTestModel {
    var text = ""
    var height: CGFloat = ChatEditor.minEditorHeight
}

private struct EditorTestHarness: View {
    @Bindable var model: EditorTestModel

    var body: some View {
        VStack(spacing: 0) {
            Color.clear
            ChatEditor(
                text: $model.text,
                height: $model.height,
                placeholder: "输入消息…",
                submit: {},
                navigate: { _ in false },
                dismissSuggestions: { false },
                pasteImage: { _ in },
                addFiles: { _ in },
                focusRequest: 0
            )
            .frame(height: model.height)
            .padding(.horizontal, 16)
        }
        .frame(width: 800, height: 480)
    }
}

@MainActor
@Test("ChatEditor stays locked to overlay scroller and never oscillates on multi-line boundary wraps")
func chatEditorMultiLineStability() async throws {
    _ = NSApplication.shared
    let model = EditorTestModel()

    let window = NSWindow(
        contentRect: NSRect(x: -4000, y: -4000, width: 800, height: 480),
        styleMask: [.titled, .resizable],
        backing: .buffered,
        defer: false
    )
    let host = NSHostingView(rootView: EditorTestHarness(model: model))
    window.contentView = host
    window.orderBack(nil)
    window.layoutIfNeeded()
    defer { window.orderOut(nil) }
    try await Task.sleep(for: .milliseconds(60))

    func findEditorScroll(in view: NSView) -> EditorScrollView? {
        if let s = view as? EditorScrollView { return s }
        for child in view.subviews {
            if let found = findEditorScroll(in: child) { return found }
        }
        return nil
    }
    let scroll = try #require(findEditorScroll(in: host))
    let input = try #require(scroll.documentView as? ChatEditor.Input)
    for (scheme, expected) in [(NSAppearance.Name.aqua, 13), (.darkAqua, 236)] {
        let appearance = try #require(NSAppearance(named: scheme))
        var components: [CGFloat]?
        appearance.performAsCurrentDrawingAppearance {
            components = input.insertionPointColor.usingColorSpace(.sRGB).map { [$0.redComponent, $0.greenComponent, $0.blueComponent] }
        }
        let rgb = try #require(components)
        #expect(rgb.allSatisfy { abs($0 * 255 - CGFloat(expected)) < 1 })
    }

    // Even if AppKit tries to set legacy style, EditorScrollView stays `.overlay`.
    scroll.scrollerStyle = .legacy
    #expect(scroll.scrollerStyle == .overlay)

    // Phase 1: Exact boundary-wrap width text via live typing path (previously triggered >4000 frame changes & >1000 height oscillations).
    let boundaryLine = String(repeating: "测", count: 47) + "A"
    input.string = [boundaryLine, boundaryLine, boundaryLine].joined(separator: "\n")
    input.didChangeText()
    try await Task.sleep(for: .milliseconds(120))
    host.layoutSubtreeIfNeeded()
    try await Task.sleep(for: .milliseconds(120))
    let boundaryHeight = model.height
    #expect(boundaryHeight > ChatEditor.minEditorHeight && boundaryHeight < ChatEditor.maxEditorHeight)
    #expect(scroll.hasVerticalScroller == false)
    #expect(scroll.contentView.bounds.origin.y == 0, "scroll=\(scroll.frame) clip=\(scroll.contentView.bounds) input=\(input.frame) modelH=\(model.height)")

    // Phase 2: Exceed max height (20 lines) -> clamps cleanly to maxEditorHeight and enables overlay scroller without width shift.
    input.string = (1...20).map { "第 \($0) 行测试多行输入稳定性" }.joined(separator: "\n")
    input.didChangeText()
    try await Task.sleep(for: .milliseconds(120))
    host.layoutSubtreeIfNeeded()
    try await Task.sleep(for: .milliseconds(80))
    #expect(model.height == ChatEditor.maxEditorHeight)
    #expect(scroll.hasVerticalScroller == true)
    #expect(scroll.scrollerStyle == .overlay)
    #expect(scroll.verticalScroller is ThinOverlayScroller)

    // Phase 3: Clear draft externally -> shrinks cleanly back to minEditorHeight and hides vertical scroller.
    model.text = ""
    host.layoutSubtreeIfNeeded()
    try await Task.sleep(for: .milliseconds(120))
    #expect(model.height == ChatEditor.minEditorHeight)
    #expect(scroll.hasVerticalScroller == false)

    // Assert zero oscillation: width changed only on initial layout and measure count stayed tiny.
    #expect(input.widthChangeCount <= 2)
    #expect(input.layoutMeasureCount <= 12)
}

@MainActor
@Test("Web-faithful permission rules, plan badge, and context window ring in direct composer")
func directComposerPermissionAndContextRing() throws {
    _ = NSApplication.shared

    // Engine capability filtering matches Web `web/lib/permission.js`
    #expect(ChatPermissionRule.permissionsUpTo(max: "full", agent: "claude") == ["ask", "edit", "auto", "full"])
    #expect(ChatPermissionRule.permissionsUpTo(max: "full", agent: "agy") == ["ask", "edit", "auto", "full"])
    #expect(ChatPermissionRule.permissionsUpTo(max: "full", agent: "codex") == ["ask", "edit", "full"])
    #expect(ChatPermissionRule.permissionsUpTo(max: "edit", agent: "claude") == ["ask", "edit"])
    #expect(ChatPermissionRule.isVisible(max: "ask", current: "ask", plan: false) == false)
    #expect(ChatPermissionRule.isVisible(max: "ask", current: "ask", plan: true) == true)
    #expect(ChatPermissionRule.isVisible(max: "edit", current: "ask", plan: false) == true)
    #expect(ChatPermissionRule.formatTokens(512) == "512")
    #expect(ChatPermissionRule.formatTokens(84_321) == "84k")
    #expect(ChatPermissionRule.formatTokens(1_234_567) == "1.2M")
    #expect(ChatPermissionRule.formatTokens(12_345_678) == "12M")
    #expect(ChatPermissionRule.description(agent: "agy", level: "full").contains("AGY"))
    #expect(ChatPermissionRule.description(agent: "trae", level: "ask").contains("TRAE"))

    let fleet = FleetStore(credentialStore: InMemoryCredentialStore(), database: try LoftDatabase(path: ":memory:"))
    fleet.currentUserByServer["mac"] = PublicUser(id: "u", name: "qijie", role: "admin")
    fleet.agentCatalogsByServer["mac"] = [
        AgentCatalogItem(
            id: "claude",
            label: "Claude",
            supportsReadOnly: true,
            capabilities: .init(effort: true),
            models: [ConversationModelItem(value: "claude-opus-4-6", label: "Opus 4.6", efforts: ["medium", "high"], defaultEffort: "high", isDefault: true)],
            defaults: .init(model: "claude-opus-4-6", effort: "high")
        )
    ]
    let conv = ConversationSummary(
        serverProfileId: "mac",
        key: "dm-perm",
        title: "权限测试",
        agent: "claude",
        model: "claude-opus-4-6",
        effort: "high",
        permission: "ask",
        permissionMax: "full",
        plan: true,
        context: ContextUsageDTO(used: 84_321, window: 200_000, percent: 42.1)
    )
    let target = ChatTarget.direct(conv)
    for scheme in [ColorScheme.light, .dark] {
        let host = NSHostingView(
            rootView: ChatComposer(target: target, fleet: fleet)
                .frame(width: 680)
                .padding(12)
                .background(ChatColor.background)
                .environment(\.colorScheme, scheme)
        )
        host.appearance = NSAppearance(named: scheme == .dark ? .darkAqua : .aqua)
        host.setFrameSize(host.fittingSize)
        host.layoutSubtreeIfNeeded()
        let rep = try #require(host.bitmapImageRepForCachingDisplay(in: host.bounds))
        host.cacheDisplay(in: host.bounds, to: rep)
        let data = try #require(rep.representation(using: .png, properties: [:]))
        #expect(data.count > 2000)
    }
}
