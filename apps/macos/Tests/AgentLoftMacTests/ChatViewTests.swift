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
    #expect(topic.modelBot(selected: [], text: "", quote: nil)?.botId == "b")
    #expect(topic.modelBot(selected: [], text: "", quote: quote)?.botId == "a")
    #expect(topic.modelBot(selected: [], text: "@马文", quote: nil)?.topicEngines?["topic1"]?.model == "Sonnet")
    #expect(topic.modelBot(selected: ["b"], text: "@马文", quote: quote)?.botId == "b")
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
