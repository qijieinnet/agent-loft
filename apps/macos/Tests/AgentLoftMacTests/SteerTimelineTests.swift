import Foundation
import Testing
@testable import AgentLoftMac
@testable import LoftKit

@MainActor
private func timelineFrames(_ frames: [String]) async -> [LoftWSEvent] {
    let api = LoftAPIClient(profileId: "srv", baseURL: URL(string: "https://timeline.invalid")!, credentialStore: InMemoryCredentialStore())
    let socket = LoftWebSocketClient(apiClient: api)
    let events = await socket.events()
    for frame in frames { await socket.handleTextFrame(Data(frame.utf8)) }
    await socket.disconnect()
    var result: [LoftWSEvent] = []
    for await event in events { result.append(event) }
    return result
}

@MainActor @Test("Channel task and delegation frames retain actor permissions and remove completed runs")
func workspaceChannelEvents() async throws {
    let events = await timelineFrames([
        #"{"t":"ch-task","channelId":"g","task":{"id":"t","state":"running"}}"#,
        #"{"t":"ch-schedule","channelId":"g","schedule":[{"taskId":"t"}],"delegations":[{"taskId":"t","canInspect":true}]}"#,
        #"{"t":"ch-schedule","channelId":"g","schedule":[],"delegations":[]}"#
    ])
    try #require(events.count == 3)
    guard case .channelTask("g", let task) = events[0], case .channelSchedule("g", let items, let live) = events[1],
          case .channelSchedule("g", _, let done) = events[2] else { Issue.record("未收到任务和委托状态"); return }
    #expect(task["id"].string == items.first?.taskId && live?.first?["canInspect"].bool == true)
    #expect(done == [])
}

@MainActor
@Test("WebSocket replay, queue cancellation and a supplement keep updating one original reply")
func steerDirectStreamingReplay() async throws {
    let db = try LoftDatabase(path: ":memory:")
    let fleet = FleetStore(credentialStore: InMemoryCredentialStore(), database: db)
    let bucket = "srv::chat"
    let first = ChatMessage(id: "u", convKey: "chat", seq: 1, role: .user, text: "先看这里", ts: 10)
    let cancelled = ChatMessage(id: "cancel", convKey: "chat", seq: 2, role: .user, text: "再核对", ts: 12)
    let queued = ChatMessage(id: "next", convKey: "chat", seq: 3, role: .user, text: "再核对", ts: 13)
    _ = try await db.upsertMessages([first, cancelled, queued], serverProfileId: "srv")
    fleet.messagesByConv[bucket] = [first, cancelled, queued]
    let batch = #"""
    {"t":"replay","key":"chat","seq":9,"busy":true,"events":[
      {"ts":10,"seq":1,"ev":{"type":"user","id":"u","text":"先看这里"}},
      {"ts":11,"seq":2,"ev":{"type":"turn_start","turnId":"u","steerId":"u"}},
      {"ts":12,"seq":3,"ev":{"type":"user","queued":true,"id":"cancel","text":"再核对"}},
      {"ts":13,"seq":4,"ev":{"type":"user","queued":true,"id":"next","text":"再核对"}},
      {"ts":14,"seq":5,"ev":{"type":"delta","text":"初稿"}},
      {"ts":15,"seq":6,"ev":{"type":"queue","id":"cancel","state":"removed"}},
      {"ts":16,"seq":7,"ev":{"type":"user","id":"s","supplement":true,"text":"再核对","origin":{"channel":"web"}}},
      {"ts":17,"seq":8,"ev":{"type":"step","kind":"tool","text":"核对中"}},
      {"ts":18,"seq":9,"ev":{"type":"delta","text":"正文"}}
    ]}
    """#
    let frames = await timelineFrames([batch, batch,
        #"{"t":"ev","key":"chat","seq":9,"ev":{"type":"delta","text":"正文"}}"#,
        #"{"t":"ev","key":"chat","seq":10,"ev":{"type":"delta","text":"。"}}"#])
    for event in frames { await fleet.receiveDirectEvent(event, profileId: "srv") }
    let rows = try #require(fleet.messagesByConv[bucket])
    let stream = try #require(rows.first { $0.isStreaming })
    #expect(rows.map(\.id) == ["u", stream.id, "s"])
    #expect(rows.last?.ts == 16)
    #expect(stream.text == "初稿正文。")
    #expect(stream.steps == ["核对中"])
    #expect(fleet.steerIds[bucket] == "u")
    #expect(fleet.activeTurnIdByConv[bucket] == "u")
    #expect(fleet.pendingUserRows[bucket]?.map(\.id) == ["next"])
    #expect(try await db.syncedSeq(serverProfileId: "srv", convKey: "chat") == 1)

    await fleet.receiveDirectEvent(.streamText(convKey: "chat", text: "第一段"), profileId: "srv")
    await fleet.receiveDirectEvent(.streamDelta(convKey: "chat", text: "第二"), profileId: "srv")
    let page = try JSONDecoder().decode([SyncDeltaMessageDTO].self, from: Data(#"""
    [{"id":"u","seq":1,"role":"user","text":"先看这里","ts":10},
     {"id":"next","seq":3,"role":"user","text":"再核对","ts":13},
     {"id":"answer","seq":4,"role":"assistant","text":"第二段","ts":30,"anchor":"a"}]
    """#.utf8))
    let beforeResult = fleet.applyDirectPage(page, bucket: bucket, key: "chat")
    #expect(beforeResult.last?.seq == 3)
    #expect(fleet.messagesByConv[bucket]?.map(\.id) == ["u", stream.id, "s"])
    #expect(fleet.messagesByConv[bucket]?[1].text == "第一段\n\n第二")
    await fleet.receiveDirectEvent(.streamText(convKey: "chat", text: "第二段"), profileId: "srv")
    await fleet.receiveDirectEvent(.streamResult(convKey: "chat", text: "第二段", footer: "完成", anchor: nil, at: 30, agent: nil, model: nil), profileId: "srv")
    await fleet.receiveDirectEvent(.queueState(convKey: "chat", id: "next", state: "started"), profileId: "srv")
    await fleet.receiveDirectEvent(.streamDelta(convKey: "chat", text: "下一轮"), profileId: "srv")
    _ = fleet.applyDirectPage(page, bucket: bucket, key: "chat")
    _ = fleet.applyDirectPage(page, bucket: bucket, key: "chat")
    let final = try #require(fleet.messagesByConv[bucket])
    #expect(final.map(\.text) == ["先看这里", "第一段\n\n第二段", "再核对", "再核对", "下一轮"])
    #expect(final.prefix(4).map(\.id) == ["u", "answer", "s", "next"])
    #expect(final[1].anchor == "a")
    #expect(final[1].steps == ["核对中"])
    #expect(final.filter(\.isStreaming).map(\.text) == ["下一轮"])
    #expect(fleet.activeTurnIdByConv[bucket] == "next")
    #expect(fleet.steerIds[bucket] == nil)
    #expect(fleet.pendingUserRows[bucket]?.isEmpty == true)
}

@MainActor
@Test("A channel steer targets its own bot without moving the sync cursor or reviving the cancelled queue item")
func steerChannelStreamingOrder() async throws {
    let fleet = FleetStore(credentialStore: InMemoryCredentialStore())
    let bucket = fleet.channelMessageBucketKey(serverProfileId: "srv", channelId: "group", topicId: nil)
    let first = ChannelMessage(id: "u", channelId: "group", seq: 1, authorKind: "user", authorId: "me", authorName: "用户", text: "任务", createdAt: 1)
    let response = ChannelMessage(id: "a", channelId: "group", seq: 2, authorKind: "bot", authorId: "b", authorName: "Bot", text: "", status: "streaming", createdAt: 2)
    let other = ChannelMessage(id: "other", channelId: "group", seq: 3, authorKind: "bot", authorId: "b2", authorName: "Bot2", text: "另一项", status: "streaming", createdAt: 3)
    let queued = ChannelMessage(id: "q", channelId: "group", seq: 4, authorKind: "user", authorId: "me", authorName: "用户", text: "补充", status: "queued", createdAt: 4)
    let supplement = ChannelMessage(id: "s", channelId: "group", seq: 5, authorKind: "user", authorId: "me", authorName: "用户", text: "补充", taskId: "task", replyToId: "a", createdAt: 5)
    let quote = ChannelMessage(id: "quote", channelId: "group", seq: 6, authorKind: "user", authorId: "me", authorName: "用户", text: "引用", replyToId: "a", createdAt: 6)
    let followup = ChannelMessage(id: "s2", channelId: "group", seq: 7, authorKind: "user", authorId: "me", authorName: "用户", text: "第二个补充", taskId: "task", replyToId: "a", createdAt: 7)
    fleet.appendChannelProgress(.delta("开始"), profileId: "srv", channelId: "group", messageId: "a", topicId: nil)
    fleet.mergeChannelSnapshot([first, response, other, queued], profileId: "srv", channelId: "group", topicId: nil)
    let frames = await timelineFrames([#"{"t":"ch-msg-del","channelId":"group","messageId":"q"}"#])
    for case let .channelMessageDeleted(channel, id) in frames {
        fleet.deleteChannelRow(profileId: "srv", channelId: channel, messageId: id)
    }
    fleet.mergeChannelSnapshot([response, queued, supplement, quote, followup], profileId: "srv", channelId: "group", topicId: nil)
    fleet.appendChannelProgress(.delta("继续"), profileId: "srv", channelId: "group", messageId: "a", topicId: nil)
    fleet.appendChannelProgress(.step(ChannelMessageStep(kind: "tool", text: "处理")), profileId: "srv", channelId: "group", messageId: "a", topicId: nil)
    let timeline = fleet.channelTimelineMessages(in: bucket)
    #expect(timeline.map(\.id) == ["u", "s", "s2", "a", "other", "quote"])
    #expect(fleet.channelMessagesById[bucket]?.map(\.seq) == [1, 2, 3, 5, 6, 7])
    #expect(timeline.first(where: { $0.id == "a" })?.text == "开始继续")
    let done = ChannelMessage(id: "a", channelId: "group", seq: 2, authorKind: "bot", authorId: "b", authorName: "Bot", text: "已完成", status: "completed", createdAt: 2)
    fleet.mergeChannelSnapshot([done], profileId: "srv", channelId: "group", topicId: nil)
    fleet.appendChannelProgress(.delta("迟到"), profileId: "srv", channelId: "group", messageId: "a", topicId: nil)
    let final = fleet.channelTimelineMessages(in: bucket)
    #expect(final.map(\.id) == timeline.map(\.id))
    let result = try #require(final.first { $0.id == "a" })
    #expect(result.text == "已完成")
    #expect(result.steps.map(\.text) == ["处理"])
    #expect(result.isStreaming != true)
    #expect(final.first(where: { $0.id == "other" })?.text == "另一项")
}

/// Deliver a summary captured while "chat" was running and "next" was idle.
private final class TimelineBootstrapProtocol: URLProtocol, @unchecked Sendable {
    @MainActor static var beforeReply: (() -> Void)?
    override class func canInit(with request: URLRequest) -> Bool { request.url?.host == "bootstrap.invalid" }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}
    override func startLoading() {
        guard let url = request.url, url.path == "/api/bootstrap" else {
            client?.urlProtocol(self, didFailWithError: URLError(.unsupportedURL))
            return
        }
        Task { @Sendable [self] in
            await MainActor.run { Self.beforeReply?() }
            let body = #"""
            {"conversations":[{"key":"chat","busy":true,"title":"刷新后"},{"key":"next","busy":false}],
             "personalBots":[{"id":"bot","name":"Test","mainConvKey":"chat","busy":true,"threads":[{"key":"chat","busy":true}]}]}
            """#
            let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: Data(body.utf8))
            client?.urlProtocolDidFinishLoading(self)
        }
    }
}

@MainActor @Test("A second server refresh and a delayed bootstrap cannot reverse live turn completion or a new turn")
func directBusyDuringBootstrap() async throws {
    let credentials = InMemoryCredentialStore()
    try credentials.saveCredentials(.init(deviceId: "test", accessToken: "fixture", refreshToken: "unused",
                                          expiresAt: .max, refreshExpiresAt: .max), forServerProfileId: "mac")
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [TimelineBootstrapProtocol.self]
    let session = URLSession(configuration: config)
    defer { TimelineBootstrapProtocol.beforeReply = nil; session.invalidateAndCancel() }
    let api = LoftAPIClient(profileId: "mac", baseURL: URL(string: "https://bootstrap.invalid")!,
                            credentialStore: credentials, session: session)
    let db = try LoftDatabase(path: ":memory:")
    let fleet = FleetStore(credentialStore: credentials, database: db, apiClients: ["mac": api])
    let initial = try JSONDecoder().decode([BootstrapConversationDTO].self, from: Data(
        #"[{"key":"chat","busy":true},{"key":"next","busy":false}]"#.utf8))
    await fleet.importSessions(initial, server: "nas")
    fleet.activeTab = .conversation(serverProfileId: "nas", convKey: "chat")
    await fleet.receiveDirectEvent(.streamResult(convKey: "chat", text: "完成", footer: "用时 4 分钟",
        anchor: nil, at: 300, agent: nil, model: nil), profileId: "nas")
    await fleet.receiveDirectEvent(.turnUpdated(convKey: "next", turnId: "u", steerId: nil, startedAt: 301), profileId: "nas")
    #expect(fleet.activeConversation?.busy == false)
    await fleet.refreshBootstrap(for: "mac")
    #expect(fleet.conversations.first { $0.id == "mac::chat" }?.busy == true)
    #expect(fleet.activeConversation?.busy == false)
    #expect(fleet.messagesByConv["nas::chat"]?.last?.footer == "用时 4 分钟")
    #expect(fleet.conversations.first { $0.id == "nas::next" }?.busy == true)

    await fleet.receiveDirectEvent(.turnUpdated(convKey: "chat", turnId: "u2", steerId: "u2", startedAt: 310), profileId: "mac")
    await fleet.receiveDirectEvent(.streamStatus(convKey: "chat", text: "生成中"), profileId: "mac")
    TimelineBootstrapProtocol.beforeReply = {
        fleet.receiveDirectState(profileId: "mac", key: "chat", busy: false)
        fleet.receiveDirectState(profileId: "mac", key: "next", busy: true)
    }
    await fleet.refreshBootstrap(for: "mac")
    #expect(fleet.conversations.first { $0.id == "mac::chat" }?.busy == false)
    #expect(fleet.conversations.first { $0.id == "mac::next" }?.busy == true)
    #expect(fleet.botsByServer["mac"]?.first?.busy == false)
    #expect(fleet.botsByServer["mac"]?.first?.threads?.first?.busy == false)
    #expect(fleet.messagesByConv["mac::chat"]?.isEmpty == true)
    #expect(fleet.liveStatusByConv["mac::chat"] == nil && fleet.activeTurnIdByConv["mac::chat"] == nil)
    #expect(fleet.messagesByConv["nas::next"]?.last?.isStreaming == true)

    // Fresh server state must still be accepted after the previous reply finishes.
    TimelineBootstrapProtocol.beforeReply = nil
    await fleet.refreshBootstrap(for: "mac")
    #expect(fleet.conversations.first { $0.id == "mac::chat" }?.busy == true)
    #expect(fleet.conversations.first { $0.id == "mac::next" }?.busy == false)
}
