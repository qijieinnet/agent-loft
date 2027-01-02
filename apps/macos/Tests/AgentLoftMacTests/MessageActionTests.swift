import AppKit
import LoftKit
import SwiftUI
import Testing
@testable import AgentLoftMac

@Test("Historical and live footers follow Web time, price removal and compact token rules")
func messageActionFooter() {
    #expect(ChatReplyFormat.tidyFooter("用时 12.31s　约 $0.06　12450 tokens") == "用时 12.3秒　12.5K tokens")
    #expect(ChatReplyFormat.tidyFooter("约$1,202.42  用时 192s　 1530000 tokens  约 $14.27") == "用时 3分12秒　1.5M tokens")
    #expect(ChatReplyFormat.tidyFooter("用时 3902s　999 tokens") == "用时 1小时5分　999 tokens")
    #expect(ChatReplyFormat.tidyFooter("用时 60s　1000 tokens") == "用时 1分　1K tokens")
    #expect(ChatReplyFormat.tidyFooter("约 $1.03") == nil)
    #expect(ChatReplyFormat.tidyFooter("3.2K tokens　约 $0.002") == "3.2K tokens")
    let old = Calendar.current.date(from: DateComponents(year: 2020, month: 2, day: 6, hour: 1, minute: 2))!
    #expect(ChatReplyFormat.clockTime(Int64(old.timeIntervalSince1970 * 1000)) == "2020年2月6日 01:02")
}

@MainActor
@Test("Rewind keeps a newer draft, restores server uploads and leaves other conversations alone")
func messageActionDraft() throws {
    let fleet = FleetStore(credentialStore: InMemoryCredentialStore(), database: try LoftDatabase(path: ":memory:"))
    let conv = ConversationSummary(serverProfileId: "mac", key: "c", title: "设计")
    let msg = ChatMessage(id: "m", convKey: "c", seq: 1, role: .user, text: "旧消息", ts: 1)
    let draft = try JSONDecoder().decode(
        RewindDraftDTO.self,
        from: Data(#"{"text":"恢复消息","uploads":[{"id":"u1","name":"截图.png","kind":"image","size":4096,"url":"/api/file?path=%2Ftmp%2Fshot.png"}],"missing":1}"#.utf8)
    )
    fleet.draftTextByConv[conv.id] = "新草稿"
    fleet.draftTextByConv["nas::c"] = "另一个服务器"
    fleet.restoreDraft(draft, message: msg, to: conv)
    #expect(fleet.draftTextByConv[conv.id] == "新草稿\n恢复消息")
    #expect(fleet.draftTextByConv["nas::c"] == "另一个服务器")
    #expect(fleet.stagedUploadsByConv[conv.id]?.first?.attachment.uploadId == "u1")
    #expect(fleet.stagedUploadsByConv[conv.id]?.first?.remotePath == "/tmp/shot.png")
    #expect(fleet.lastActionError?.contains("部分附件") == true)
    #expect(SaveReplySheet.filename("## 问题：foo/bar?\n以下是正文") == "问题：foo bar.md")
}

private final class ChannelCancelQueueProtocol: URLProtocol, @unchecked Sendable {
    override class func canInit(with request: URLRequest) -> Bool { request.url?.host == "queue-cancel.invalid" }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}
    override func startLoading() {
        let body = #"""
        {"ok":true,"draft":{"text":"带图排队消息","targetBotIds":["b1"],"uploads":[{"id":"cu_restored","name":"截图.png","kind":"image","size":2048,"path":"/uploads/channel/shot.png","url":"/api/file?path=%2Fuploads%2Fchannel%2Fshot.png"}],"missing":0}}
        """#
        let resp = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
}

@MainActor
@Test("Cancelling a queued channel message restores its attachments above the composer")
func channelCancelQueuedRestoresAttachments() async throws {
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [ChannelCancelQueueProtocol.self]
    let creds = InMemoryCredentialStore()
    try creds.saveCredentials(
        DeviceCredentials(deviceId: "d1", accessToken: "tok", refreshToken: "ref", expiresAt: 9_999_999_999_999, refreshExpiresAt: 9_999_999_999_999),
        forServerProfileId: "mac"
    )
    let api = LoftAPIClient(profileId: "mac", baseURL: URL(string: "http://queue-cancel.invalid")!, credentialStore: creds, session: URLSession(configuration: config))
    let fleet = FleetStore(credentialStore: creds, database: try LoftDatabase(path: ":memory:"))
    let channel = try JSONDecoder().decode(ChannelSummary.self, from: Data(#"{"id":"ch_1","name":"开发群","bots":[{"botId":"b1","name":"莫斯"}]}"#.utf8))
    let target = ChatTarget.group("mac", channel, nil)
    let msg = ChannelMessage(id: "m_1", channelId: "ch_1", seq: 1, authorKind: "user", authorId: "u1", authorName: "qijie", text: "带图排队消息", createdAt: 100)
    let task = try JSONDecoder().decode(ChannelScheduleItem.self, from: Data(#"{"taskId":"t_1","botId":"b1","messageId":"m_1","state":"queued"}"#.utf8))
    try await fleet.changeQueued(target, message: msg, task: task, action: .edit, api: api)
    #expect(fleet.draftTextByChannelBucket[target.bucket] == "带图排队消息")
    let restored = try #require(fleet.stagedUploadsByConv[target.bucket]?.first)
    #expect(restored.id == "cu_restored")
    #expect(restored.attachment.uploadId == "cu_restored")
    #expect(restored.remotePath == "/uploads/channel/shot.png")
    #expect(restored.canQueue)
}

@MainActor
@Test("Clicking the group reply arrow quotes only the original message in its topic")
func messageActionRendering() async throws {
    _ = NSApplication.shared
    let fleet = FleetStore(credentialStore: InMemoryCredentialStore(), database: try LoftDatabase(path: ":memory:"))
    let channel = try JSONDecoder().decode(ChannelSummary.self, from: Data(#"{"id":"group","name":"开发群","bots":[{"botId":"b","name":"马文","agent":"codex"}]}"#.utf8))
    let target = ChatTarget.group("mac", channel, "ask_1")
    let msg = ChannelMessage(id: "u", channelId: "group", seq: 1, authorKind: "user", authorId: "user", authorName: "用户", text: "调整底部操作栏", topicId: "ask_1", createdAt: 100)
    let reply = ChannelMessage(id: "a", channelId: "group", seq: 2, authorKind: "bot", authorId: "b", authorName: "马文", text: "已更新消息操作栏。", footer: "用时 192s　12450 tokens　约 $0.36", engine: "codex", model: "gpt-6.1-sol", createdAt: Int64(Date().timeIntervalSince1970 * 1000))
    let conversation = ConversationSummary(serverProfileId: "mac", key: "dm", title: "会话")
    let queued = ChatMessage(id: "q", convKey: conversation.key, seq: 0, role: .user, text: "排队消息", ts: 0)
    fleet.steerIds[conversation.id] = "turn"
    let root = VStack(alignment: .leading, spacing: 12) {
        UserMessageActions(fleet: fleet, target: target, message: nil, group: msg, text: msg.text, hovered: true, queueState: nil)
        ChatRow(target: target, fleet: fleet, message: nil, group: reply, isLatestAssistant: true)
        UserMessageActions(fleet: fleet, target: .direct(conversation), message: queued, group: nil, text: queued.text, hovered: false, queueState: "queued")
    }.padding(16).frame(width: 520, height: 240, alignment: .topLeading).background(ChatColor.background)
    let window = NSWindow(contentRect: NSRect(x: -4000, y: -4000, width: 520, height: 240), styleMask: [.titled], backing: .buffered, defer: false)
    let host = NSHostingView(rootView: root)
    window.contentView = host
    window.orderBack(nil)
    defer { window.orderOut(nil) }
    window.layoutIfNeeded()
    try await Task.sleep(for: .milliseconds(100))
    let point = host.convert(NSPoint(x: 30, y: 30), to: nil)
    for type in [NSEvent.EventType.mouseMoved, .leftMouseDown, .leftMouseUp] {
        let event = try #require(NSEvent.mouseEvent(with: type, location: point, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
            windowNumber: window.windowNumber, context: nil, eventNumber: 1, clickCount: 1, pressure: 1))
        window.sendEvent(event)
    }
    try await Task.sleep(for: .milliseconds(150))
    #expect(fleet.quoteByChannelBucket[target.bucket]?.id == msg.id)
    #expect(fleet.quoteByChannelBucket["mac::ch::group::main"] == nil)
    if let folder = ProcessInfo.processInfo.environment["LOFT_CHAT_RENDER"] {
        let sample = HStack(spacing: 4) {
            MessageActionLabel(glyph: .reply, label: "引用回复", kind: .user, trailing: false, highlighted: true, show: true)
            MessageButton(glyph: .copy, label: "复制") {}
            Spacer()
            MessageButton(glyph: .copy, label: "复制") {}
            MessageActionLabel(glyph: .undo, label: "回退到此处", kind: .user, trailing: true, highlighted: true, show: true)
        }.padding(.horizontal, 32).padding(.bottom, 32).frame(width: 340, height: 96).background(ChatColor.background)
        let tip = NSHostingView(rootView: sample)
        tip.setFrameSize(tip.fittingSize)
        tip.layoutSubtreeIfNeeded()
        let bitmap = try #require(tip.bitmapImageRepForCachingDisplay(in: tip.bounds))
        tip.cacheDisplay(in: tip.bounds, to: bitmap)
        let png = try #require(bitmap.representation(using: .png, properties: [:]))
        try png.write(to: URL(fileURLWithPath: folder).appendingPathComponent("actions-tips.png"))
        for dark in [false, true] {
            window.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
            host.layoutSubtreeIfNeeded()
            let rep = try #require(host.bitmapImageRepForCachingDisplay(in: host.bounds))
            host.cacheDisplay(in: host.bounds, to: rep)
            let data = try #require(rep.representation(using: .png, properties: [:]))
            try data.write(to: URL(fileURLWithPath: folder).appendingPathComponent(dark ? "actions-dark.png" : "actions-light.png"))
        }
    }
}
