import Foundation
import Testing
@testable import LoftKit

struct MockProber: EndpointProber {
    let handler: @Sendable (ServerEndpoint) async throws -> (ServerIdentity, Int)

    func probe(endpoint: ServerEndpoint, headers: [String: String], timeout: TimeInterval) async throws -> (identity: ServerIdentity, latencyMs: Int) {
        try await handler(endpoint)
    }
}

@Test("EndpointRaceRouter prefers LAN over WAN and rejects mismatched serverId")
func endpointRacePrefersPriorityAndVerifiesIdentity() async throws {
    let localURL = URL(string: "http://127.0.0.1:8800")!
    let lanURL = URL(string: "https://192.168.8.10:8800")!
    let wanURL = URL(string: "https://loft.example.com")!

    let profile = ServerProfile(
        id: "srv-profile-1",
        serverId: "srv_expected_01",
        trustedFingerprint: "sha256:trusted-fp",
        name: "Home Mac",
        endpoints: [
            ServerEndpoint(kind: .wan, url: wanURL),
            ServerEndpoint(kind: .lan, url: lanURL),
            ServerEndpoint(kind: .local, url: localURL)
        ]
    )

    let prober = MockProber { endpoint in
        switch endpoint.kind {
        case .local:
            // Simulate a rogue/different local instance running on port 8800
            return (ServerIdentity(serverId: "srv_wrong_host", fingerprint: "sha256:other"), 1)
        case .lan:
            return (ServerIdentity(serverId: "srv_expected_01", fingerprint: "sha256:trusted-fp"), 12)
        case .wan:
            return (ServerIdentity(serverId: "srv_expected_01", fingerprint: "sha256:trusted-fp"), 45)
        case .overlay:
            throw URLError(.cannotConnectToHost)
        }
    }

    let router = EndpointRaceRouter(prober: prober, timeout: 2.0)
    let resolved = try await router.resolve(profile: profile)
    #expect(resolved.endpoint.kind == .lan)
    #expect(resolved.endpoint.url == lanURL)
    #expect(resolved.latencyMs == 12)
}

@Test("EndpointRaceRouter surfaces gateway auth when all endpoints hit SSO login")
func endpointRaceDetectsGatewayLogin() async {
    let wanURL = URL(string: "https://loft.example.com")!
    let loginURL = URL(string: "https://team.cloudflareaccess.com/cdn-cgi/access/login")!
    let profile = ServerProfile(name: "Cloud", endpoints: [ServerEndpoint(kind: .wan, url: wanURL)])

    let prober = MockProber { _ in
        throw EndpointProbeError.gatewayLoginRequired(loginURL)
    }

    let router = EndpointRaceRouter(prober: prober)
    do {
        _ = try await router.resolve(profile: profile)
        Issue.record("Expected gatewayLoginRequired error")
    } catch let err as EndpointProbeError {
        #expect(err == .gatewayLoginRequired(loginURL))
    } catch {
        Issue.record("Unexpected error: \(error)")
    }
}

@Test("LoftDatabase persists profiles, message cursors, and idempotent outbox")
func databasePersistenceRoundTrip() async throws {
    let db = try LoftDatabase(path: ":memory:")

    let profile = ServerProfile(
        id: "p1",
        serverId: "srv_abc",
        trustedFingerprint: "sha256:fp1",
        name: "Mac Studio",
        icon: "🖥️",
        endpoints: [ServerEndpoint(kind: .local, url: URL(string: "http://127.0.0.1:8800")!)]
    )
    try await db.upsertServerProfile(profile)
    let loadedProfiles = try await db.listServerProfiles()
    #expect(loadedProfiles.count == 1)
    #expect(loadedProfiles.first?.serverId == "srv_abc")

    let conv = ConversationSummary(
        serverProfileId: "p1",
        key: "web:c1",
        title: "macOS 原生开发",
        agent: "claude",
        updatedAt: 1000
    )
    try await db.upsertConversations([conv])

    let messages = [
        ChatMessage(id: "m1", convKey: "web:c1", seq: 1, role: .user, text: "hello", ts: 1001, clientMsgId: "cid-1"),
        ChatMessage(id: "m2", convKey: "web:c1", seq: 2, role: .assistant, agent: "claude", text: "world", ts: 1002)
    ]
    let maxSeq = try await db.upsertMessages(messages, serverProfileId: "p1")
    #expect(maxSeq == 2)
    #expect(try await db.syncedSeq(serverProfileId: "p1", convKey: "web:c1") == 2)

    let fetched = try await db.listMessages(serverProfileId: "p1", convKey: "web:c1")
    #expect(fetched.count == 2)
    #expect(fetched[1].text == "world")

    // Idempotent outbox enqueue
    let entry = OutboxEntry(clientMsgId: "cid-99", serverProfileId: "p1", convKey: "web:c1", text: "offline msg")
    try await db.enqueueOutbox(entry)
    try await db.enqueueOutbox(entry)
    let queued = try await db.pendingOutbox(serverProfileId: "p1")
    #expect(queued.count == 1)
    #expect(queued[0].clientMsgId == "cid-99")

    try await db.removeOutbox(clientMsgId: "cid-99")
    #expect(try await db.pendingOutbox(serverProfileId: "p1").isEmpty)
}

@Test("ServerEndpoint decodes backend directory payload without id field")
func serverEndpointDecodesWithoutId() throws {
    let json = #"[{"kind":"lan","url":"http://192.168.8.10:8800","label":"Home LAN","priority":10},{"kind":"wan","url":"https://loft.example.com"}]"#
    let endpoints = try JSONDecoder().decode([ServerEndpoint].self, from: Data(json.utf8))
    #expect(endpoints.count == 2)
    #expect(endpoints[0].kind == .lan)
    #expect(endpoints[0].id == "lan:http://192.168.8.10:8800")
    #expect(endpoints[1].kind == .wan)
    #expect(endpoints[1].effectivePriority == EndpointKind.wan.defaultPriority)
}

@Test("InteractionRecord classifies batchable vs high-risk approvals accurately")
func interactionBatchabilityClassification() throws {
    let normalJSON = """
    {"id":"req_1","convKey":"web:c1","createdAt":1000,"spec":{"kind":"approval","title":"Run npm test","detail":"`npm test`"}}
    """
    let highRiskJSON = """
    {"id":"req_2","convKey":"web:c1","createdAt":1001,"spec":{"kind":"approval","title":"Payment","detail":"Transfer","highRisk":true}}
    """
    let normal = try JSONDecoder().decode(InteractionRecord.self, from: Data(normalJSON.utf8))
    let highRisk = try JSONDecoder().decode(InteractionRecord.self, from: Data(highRiskJSON.utf8))
    #expect(normal.isBatchableApproval == true)
    #expect(highRisk.isBatchableApproval == false)
}

@Test("OpenUIParser parses forward references, reactive state, charts, and tables")
func openUIParserHandlesFullDocument() throws {
    let src = """
    $dryRun = true
    root = Stack([stats, chart, table])
    stats = Grid([Metric("体积", "2.2 MB", "-99%", "success")], 2)
    chart = Chart("pie", [{name: "占比", data: [{name: "A", value: 60}, {name: "B", value: 40}]}], "分布")
    table = Table(["项", "状态"], [["M0", "完成"]])
    """
    let doc = try #require(OpenUIParser.parse(src))
    #expect(doc.initialState["$dryRun"] == .bool(true))
    guard case .component("Stack", let args) = doc.root,
          let children = args.first?.arrayValue else {
        Issue.record("Expected Stack root")
        return
    }
    #expect(children.count == 3)
    if case .component("Chart", let cArgs) = doc.resolve(children[1]) {
        #expect(cArgs.first?.stringValue == "pie")
    } else {
        Issue.record("Expected forward-referenced Chart component")
    }
}

@Test("ReleaseUpdater compares semantic versions accurately")
func releaseUpdaterSemverComparison() {
    #expect(ReleaseUpdater.isNewer("0.2.10", than: "0.2.9") == true)
    #expect(ReleaseUpdater.isNewer("0.1.41", than: "0.1.0-alpha.1") == true)
    #expect(ReleaseUpdater.isNewer("0.2.0", than: "0.2.0") == false)
    #expect(ReleaseUpdater.isNewer("0.1.9", than: "0.2.0") == false)
}

@Test("ChannelMessage decodes backend BotChannelMessage authorKind/authorName/steps")
func channelMessageDecodesBackendWireFormat() throws {
    let json = """
    {"id":"cmsg_1","channelId":"ch_1","seq":5,"authorKind":"bot","authorId":"bot_1","authorName":"莫斯","text":"已完成","steps":[{"kind":"tool","text":"npm test"}],"attachments":[],"status":"completed","topicId":"read_1","quoteText":"原话","createdAt":1700000}
    """
    let msg = try JSONDecoder().decode(ChannelMessage.self, from: Data(json.utf8))
    #expect(msg.authorKind == "bot")
    #expect(msg.authorName == "莫斯")
    #expect(msg.steps.count == 1)
    #expect(msg.topicId == "read_1")
    #expect(msg.quoteText == "原话")
    #expect(msg.isStreaming == false)
}

@Test("Live M0 backend <-> LoftKit end-to-end handshake (when LOFT_LIVE_TEST_URL is set)")
func liveM0IntegrationIfConfigured() async throws {
    let env = ProcessInfo.processInfo.environment
    guard let rawURL = env["LOFT_LIVE_TEST_URL"], let baseURL = URL(string: rawURL),
          let password = env["LOFT_LIVE_TEST_PASSWORD"] else {
        return
    }
    let profile = ServerProfile(
        id: "live-e2e",
        name: "Live M0",
        endpoints: [ServerEndpoint(kind: .local, url: baseURL)]
    )
    let resolved = try await EndpointRaceRouter().resolve(profile: profile)
    #expect(resolved.identity.serverId.hasPrefix("srv_"))
    #expect(resolved.identity.protocolVersion == 1)

    let store = InMemoryCredentialStore()
    let api = LoftAPIClient(profileId: profile.id, baseURL: resolved.endpoint.url, credentialStore: store)
    let login = try await api.deviceLogin(name: env["LOFT_LIVE_TEST_USER"], password: password, deviceName: "LoftKit-E2E", platform: "macos")
    #expect(login.ok)
    #expect(login.serverIdentity?.serverId == resolved.identity.serverId)

    let bootstrap = try await api.fetchBootstrap()
    #expect(bootstrap.serverIdentity?.serverId == resolved.identity.serverId)

    let devices = try await api.listDevices()
    #expect(devices.contains { $0.id == login.deviceId && $0.current == true })

    let ws = LoftWebSocketClient(apiClient: api)
    let stream = await ws.events()
    try await ws.connect()
    var gotHello = false
    for await ev in stream {
        if case .connected(let epoch, _, _) = ev {
            #expect(!epoch.isEmpty)
            gotHello = true
            break
        }
    }
    #expect(gotHello)
    await ws.disconnect()
}
