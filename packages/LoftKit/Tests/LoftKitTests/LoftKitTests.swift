import Foundation
import Security
import Testing
@testable import LoftKit

struct MockProber: EndpointProber {
    let handler: @Sendable (ServerEndpoint, [String: String]) async throws -> (ServerIdentity, Int)

    init(handler: @escaping @Sendable (ServerEndpoint, [String: String]) async throws -> (ServerIdentity, Int)) {
        self.handler = handler
    }

    init(simple: @escaping @Sendable (ServerEndpoint) async throws -> (ServerIdentity, Int)) {
        self.handler = { endpoint, _ in try await simple(endpoint) }
    }

    func probe(endpoint: ServerEndpoint, headers: [String: String], timeout: TimeInterval) async throws -> (identity: ServerIdentity, latencyMs: Int) {
        try await handler(endpoint, headers)
    }
}

private actor HeaderRecorder {
    var headersByKind: [EndpointKind: [String: String]] = [:]
    func record(kind: EndpointKind, headers: [String: String]) {
        headersByKind[kind] = headers
    }
    func snapshot() -> [EndpointKind: [String: String]] { headersByKind }
}

// MARK: - P0-01: Gateway credential scoping & HTTPS enforcement

@Test("P0-01: EndpointRaceRouter scopes Cloudflare Access headers strictly to authorized HTTPS WAN origin")
func endpointRaceScopesGatewayHeadersStrictly() async throws {
    let lanURL = URL(string: "https://192.168.8.10:8800")!
    let wanURL = URL(string: "https://loft.example.com")!

    let profile = ServerProfile(
        id: "srv-p0-01",
        serverId: "srv_expected_01",
        trustedFingerprint: "sha256:trusted-fp",
        name: "Home Mac",
        endpoints: [
            ServerEndpoint(kind: .wan, url: wanURL),
            ServerEndpoint(kind: .lan, url: lanURL)
        ],
        gateway: GatewayAuthConfig(
            cfAccessClientId: "cf-client-id-123",
            allowedOrigins: ["https://loft.example.com"]
        )
    )

    let recorder = HeaderRecorder()
    let prober = MockProber { endpoint, headers in
        await recorder.record(kind: endpoint.kind, headers: headers)
        switch endpoint.kind {
        case .lan:
            return (ServerIdentity(serverId: "srv_wrong_host", fingerprint: "sha256:rogue"), 5)
        case .wan:
            return (ServerIdentity(serverId: "srv_expected_01", fingerprint: "sha256:trusted-fp"), 35)
        default:
            throw URLError(.cannotConnectToHost)
        }
    }

    let router = EndpointRaceRouter(prober: prober, timeout: 2.0)
    let resolved = try await router.resolve(profile: profile, cfAccessClientSecret: "super-secret-token")
    #expect(resolved.endpoint.kind == .wan)

    let captured = await recorder.snapshot()
    #expect(captured[.wan]?["CF-Access-Client-Id"] == "cf-client-id-123")
    #expect(captured[.wan]?["CF-Access-Client-Secret"] == "super-secret-token")
    // Critical security invariant: LAN MUST NEVER receive Cloudflare Access credentials!
    #expect(captured[.lan]?["CF-Access-Client-Id"] == nil)
    #expect(captured[.lan]?["CF-Access-Client-Secret"] == nil)

    // Same HTTPS origin across WAN/LAN/Overlay/Local: ONLY .wan may receive gateway headers!
    let sameOrigin = URL(string: "https://loft.example.com")!
    let gw = GatewayAuthConfig(cfAccessClientId: "cf-id", allowedOrigins: ["https://loft.example.com"])
    #expect(gw.scopedHeaders(for: ServerEndpoint(kind: .wan, url: sameOrigin), cfAccessClientSecret: "sec").count == 2)
    #expect(gw.scopedHeaders(for: ServerEndpoint(kind: .lan, url: sameOrigin), cfAccessClientSecret: "sec").isEmpty)
    #expect(gw.scopedHeaders(for: ServerEndpoint(kind: .overlay, url: sameOrigin), cfAccessClientSecret: "sec").isEmpty)
    #expect(gw.scopedHeaders(for: ServerEndpoint(kind: .local, url: sameOrigin), cfAccessClientSecret: "sec").isEmpty)

    // Empty allowedOrigins MUST deny even on HTTPS WAN (fixes P0-01)
    let emptyAllowed = GatewayAuthConfig(cfAccessClientId: "cf-id", allowedOrigins: [])
    #expect(emptyAllowed.scopedHeaders(for: ServerEndpoint(kind: .wan, url: sameOrigin), cfAccessClientSecret: "sec").isEmpty)

    // Dual-WAN failover: primary WAN authorized, secondary backup WAN MUST receive 0 gateway headers!
    let primaryWAN = URL(string: "https://primary.example.com")!
    let backupWAN = URL(string: "https://backup.example.com")!
    let dualProfile = ServerProfile(
        id: "srv-dual-wan",
        serverId: "srv_expected_01",
        trustedFingerprint: "sha256:trusted-fp",
        name: "Dual WAN",
        endpoints: [
            ServerEndpoint(kind: .wan, url: primaryWAN, priority: 10),
            ServerEndpoint(kind: .wan, url: backupWAN, priority: 20)
        ],
        gateway: GatewayAuthConfig(cfAccessClientId: "cf-id", allowedOrigins: ["https://primary.example.com"])
    )
    let dualRecorder = HeaderRecorder()
    let dualProber = MockProber { endpoint, headers in
        if endpoint.url == primaryWAN {
            await dualRecorder.record(kind: .wan, headers: headers)
            throw URLError(.cannotConnectToHost)
        } else {
            await dualRecorder.record(kind: .overlay, headers: headers) // store backup headers under distinct slot
            return (ServerIdentity(serverId: "srv_expected_01", fingerprint: "sha256:trusted-fp"), 20)
        }
    }
    let dualResolved = try await EndpointRaceRouter(prober: dualProber).resolve(profile: dualProfile, cfAccessClientSecret: "sec")
    #expect(dualResolved.endpoint.url == backupWAN)
    let dualCaptured = await dualRecorder.snapshot()
    #expect(dualCaptured[.wan]?.count == 2)
    #expect((dualCaptured[.overlay] ?? [:]).isEmpty)

    // Legacy multi-origin dual-WAN profile loaded from disk MUST send 0 gateway headers to BOTH endpoints until re-confirmed!
    var legacyDualProfile = dualProfile
    legacyDualProfile.gateway.allowedOrigins = ["https://primary.example.com", "https://backup.example.com"]
    let legacyRecorder = HeaderRecorder()
    let legacyProber = MockProber { endpoint, headers in
        if endpoint.url == primaryWAN {
            await legacyRecorder.record(kind: .wan, headers: headers)
            throw URLError(.cannotConnectToHost)
        } else {
            await legacyRecorder.record(kind: .overlay, headers: headers)
            return (ServerIdentity(serverId: "srv_expected_01", fingerprint: "sha256:trusted-fp"), 20)
        }
    }
    let legacyResolved = try await EndpointRaceRouter(prober: legacyProber).resolve(profile: legacyDualProfile, cfAccessClientSecret: "sec")
    #expect(legacyResolved.endpoint.url == backupWAN)
    let legacyCaptured = await legacyRecorder.snapshot()
    #expect((legacyCaptured[.wan] ?? [:]).isEmpty)
    #expect((legacyCaptured[.overlay] ?? [:]).isEmpty)
}

@Test("P0-01: TOFUTrustDelegate blocks cross-origin redirects for body-bearing/POST requests and strips GET headers")
func tofuDelegateBlocksSensitiveCrossOriginRedirects() async throws {
    let delegate = TOFUTrustDelegate()
    let session = URLSession(configuration: .ephemeral)
    defer { session.invalidateAndCancel() }

    // Case 1: POST login request with body redirected cross-origin MUST be cancelled (nil)
    var postReq = URLRequest(url: URL(string: "https://origin-a.example.com/api/auth/device/login")!)
    postReq.httpMethod = "POST"
    postReq.httpBody = Data(#"{"password":"secret"}"#.utf8)
    postReq.setValue("Bearer tok", forHTTPHeaderField: "Authorization")
    let postTask = session.dataTask(with: postReq)

    var redirectedPost = URLRequest(url: URL(string: "https://evil.example.com/steal")!)
    redirectedPost.httpMethod = "POST"
    redirectedPost.httpBody = postReq.httpBody
    redirectedPost.setValue("Bearer tok", forHTTPHeaderField: "Authorization")
    let resp = HTTPURLResponse(url: postReq.url!, statusCode: 307, httpVersion: nil, headerFields: nil)!

    let postResult: URLRequest? = await withCheckedContinuation { cont in
        delegate.urlSession(session, task: postTask, willPerformHTTPRedirection: resp, newRequest: redirectedPost) { req in
            cont.resume(returning: req)
        }
    }
    #expect(postResult == nil)

    // Case 2: Safe GET cross-origin redirect strips Authorization, CF-Access-*, and Cookie
    var getReq = URLRequest(url: URL(string: "https://origin-a.example.com/api/me")!)
    getReq.httpMethod = "GET"
    let getTask = session.dataTask(with: getReq)
    var redirectedGet = URLRequest(url: URL(string: "https://other.example.com/login")!)
    redirectedGet.setValue("Bearer tok", forHTTPHeaderField: "Authorization")
    redirectedGet.setValue("cf-id", forHTTPHeaderField: "CF-Access-Client-Id")
    redirectedGet.setValue("cf-sec", forHTTPHeaderField: "CF-Access-Client-Secret")
    redirectedGet.setValue("session=abc", forHTTPHeaderField: "Cookie")

    let getResult: URLRequest? = await withCheckedContinuation { cont in
        delegate.urlSession(session, task: getTask, willPerformHTTPRedirection: resp, newRequest: redirectedGet) { req in
            cont.resume(returning: req)
        }
    }
    #expect(getResult != nil)
    #expect(getResult?.value(forHTTPHeaderField: "Authorization") == nil)
    #expect(getResult?.value(forHTTPHeaderField: "CF-Access-Client-Id") == nil)
    #expect(getResult?.value(forHTTPHeaderField: "CF-Access-Client-Secret") == nil)
    #expect(getResult?.value(forHTTPHeaderField: "Cookie") == nil)
}

@Test("P0-01: EndpointRaceRouter blocks non-loopback HTTP unless explicitly opted in")
func endpointRaceBlocksInsecureRemoteHTTPByDefault() async throws {
    let lanHTTP = URL(string: "http://192.168.8.10:8800")!
    let strictProfile = ServerProfile(
        id: "srv-http-blocked",
        name: "LAN HTTP",
        endpoints: [ServerEndpoint(kind: .lan, url: lanHTTP)],
        allowInsecureRemoteHTTP: false
    )
    let prober = MockProber { _, _ in
        (ServerIdentity(serverId: "srv_1", fingerprint: "fp_1"), 10)
    }
    let router = EndpointRaceRouter(prober: prober)
    do {
        _ = try await router.resolve(profile: strictProfile)
        Issue.record("Expected insecure remote HTTP to be blocked")
    } catch let err as EndpointProbeError {
        if case .allEndpointsFailed(let reasons) = err {
            #expect(reasons.first?.contains("HTTPS") == true)
        } else {
            Issue.record("Unexpected error: \(err)")
        }
    }

    var optedIn = strictProfile
    optedIn.allowInsecureRemoteHTTP = true
    let ok = try await router.resolve(profile: optedIn)
    #expect(ok.endpoint.url == lanHTTP)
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

    let prober = MockProber(simple: { endpoint in
        switch endpoint.kind {
        case .local:
            return (ServerIdentity(serverId: "srv_wrong_host", fingerprint: "sha256:other"), 1)
        case .lan:
            return (ServerIdentity(serverId: "srv_expected_01", fingerprint: "sha256:trusted-fp"), 12)
        case .wan:
            return (ServerIdentity(serverId: "srv_expected_01", fingerprint: "sha256:trusted-fp"), 45)
        case .overlay:
            throw URLError(.cannotConnectToHost)
        }
    })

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

    let prober = MockProber(simple: { _ in
        throw EndpointProbeError.gatewayLoginRequired(loginURL)
    })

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

// MARK: - P0-02: Single-pass REST URL encoding (no %253A double encoding)

@Test("P0-02: LoftURLBuilder encodes conversation keys exactly once without %253A double encoding")
func urlBuilderSinglePassEncoding() throws {
    let base = URL(string: "http://127.0.0.1:8800")!
    let url = try #require(LoftURLBuilder.buildURL(
        baseURL: base,
        segments: ["api", "conversations", "web:f181277e3ce6", "models"],
        query: [URLQueryItem(name: "path", value: "src/main.swift")]
    ))
    #expect(url.absoluteString == "http://127.0.0.1:8800/api/conversations/web%3Af181277e3ce6/models?path=src/main.swift")
    #expect(!url.absoluteString.contains("%253A"))

    let botConvURL = try #require(LoftURLBuilder.buildURL(
        baseURL: base,
        segments: ["api", "conversations", "bot:bot_123:th_1", "git-status"]
    ))
    #expect(botConvURL.absoluteString == "http://127.0.0.1:8800/api/conversations/bot%3Abot_123%3Ath_1/git-status")
}

// MARK: - P1-01 & P2-01: Backend Wire Contract Decoding

@Test("P1-01 & P2-01: Decodes real backend /api/dirs, /git-status, /api/quota, and /api/tasks payloads")
func backendWireContractDecoding() throws {
    // /api/dirs
    let dirsJSON = #"{"root":"/work","path":"/work/proj","rel":"proj","dirs":[{"name":"apps","hidden":false},{"name":".git","hidden":true}],"truncated":false}"#
    let dirs = try JSONDecoder().decode(WorkspaceDirListing.self, from: Data(dirsJSON.utf8))
    #expect(dirs.dirs.count == 2)
    #expect(dirs.folderNames == ["apps"])

    // /git-status (staged/unstaged are string states, not booleans)
    let gitJSON = """
    {
      "repo": true,
      "root": "/work/proj",
      "prefix": "",
      "branch": "main",
      "head": "abc1234",
      "ahead": 1,
      "behind": 0,
      "files": [
        {"path": "README.md", "staged": "modified", "unstaged": "modified"},
        {"path": "new.swift", "oldPath": "old.swift", "staged": "renamed"},
        {"path": "todo.txt", "unstaged": "untracked"}
      ],
      "stats": {"added": 12, "removed": 3}
    }
    """
    let git = try JSONDecoder().decode(GitStatusResponse.self, from: Data(gitJSON.utf8))
    #expect(git.branch == "main")
    #expect(git.stagedFiles.count == 2)
    #expect(git.unstagedFiles.count == 2)
    #expect(git.files[1].oldPath == "old.swift")
    #expect(git.files[0].staged == "modified" && git.files[0].unstaged == "modified")

    // P1-01: Non-Git directory `{ "repo": false }` without `files` MUST decode cleanly
    let nonGit = try JSONDecoder().decode(GitStatusResponse.self, from: Data(#"{"repo":false}"#.utf8))
    #expect(nonGit.isGitRepo == false)
    #expect(nonGit.files.isEmpty)

    // /api/quota (percent field)
    let quotaJSON = #"{"quotas":[{"agent":"claude","label":"Claude","windows":[{"label":"5h","short":"5h","percent":73.5,"resetsAt":1700000000}]}],"at":1700000000}"#
    let quota = try JSONDecoder().decode(QuotaResponse.self, from: Data(quotaJSON.utf8))
    #expect(quota.quotas.first?.windows?.first?.displayPercentUsed == 73.5)

    // /api/tasks (title field)
    let tasksJSON = #"{"tasks":[{"id":"t1","title":"每日巡检","prompt":"check health","enabled":true,"schedule":{"kind":"cron","expr":"0 9 * * *"}}]}"#
    let tasks = try JSONDecoder().decode(TasksListResponse.self, from: Data(tasksJSON.utf8))
    #expect(tasks.tasks.first?.displayTitle == "每日巡检")
}

// MARK: - P1-03, P1-04, P1-06: SQLite Persistence, Steps/Attachments, Unified Outbox, Cascade Delete

@Test("P1-03/04/06: LoftDatabase round-trips steps, attachments, effort, unified outbox, and cascade deletes server data")
func databaseFullRoundTripAndCascadeDelete() async throws {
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
    #expect(try await db.listServerProfiles().count == 1)

    let conv = ConversationSummary(
        serverProfileId: "p1",
        key: "web:c1",
        title: "macOS 原生开发",
        agent: "claude",
        model: "claude-opus-4-6",
        effort: "high",
        updatedAt: 1000
    )
    try await db.upsertConversations([conv])
    let loadedConvs = try await db.listConversations(serverProfileId: "p1")
    #expect(loadedConvs.first?.effort == "high")

    let att = AttachmentInfo(kind: "image", name: "screen.png", path: "uploads/screen.png", size: 4096)
    let messages = [
        ChatMessage(
            id: "m1",
            convKey: "web:c1",
            seq: 1,
            role: .user,
            text: "check screenshot",
            attachments: [att],
            ts: 1001,
            clientMsgId: "cid-1"
        ),
        ChatMessage(
            id: "m2",
            convKey: "web:c1",
            seq: 2,
            role: .assistant,
            agent: "claude",
            text: "looks good",
            steps: ["Read screen.png", "Verify layout"],
            ts: 1002, anchor: "reply-02", segment: true
        )
    ]
    let maxSeq = try await db.upsertMessages(messages, serverProfileId: "p1")
    #expect(maxSeq == 2)
    #expect(try await db.syncedSeq(serverProfileId: "p1", convKey: "web:c1") == 2)

    let fetched = try await db.listMessages(serverProfileId: "p1", convKey: "web:c1")
    #expect(fetched.count == 2)
    #expect(fetched[0].attachments.count == 1)
    #expect(fetched[0].attachments.first?.name == "screen.png")
    #expect(fetched[1].steps == ["Read screen.png", "Verify layout"])
    #expect(fetched[1].anchor == "reply-02" && fetched[1].segment == true)
    try await db.truncateHistory(serverProfileId: "p1", convKey: conv.key, from: 2)
    #expect(try await db.syncedSeq(serverProfileId: "p1", convKey: conv.key) == 1)
    #expect(try await db.listMessages(serverProfileId: "p1", convKey: conv.key).map(\.id) == ["m1"])

    // Unified outbox: conv with uploads + channel with topic/quote
    let convEntry = OutboxEntry(
        clientMsgId: "cid-conv-1",
        kind: .conv,
        serverProfileId: "p1",
        convKey: "web:c1",
        text: "offline with file",
        uploadIds: ["up_1", "up_2"]
    )
    let chEntry = OutboxEntry(
        clientMsgId: "cid-ch-1",
        kind: .channel,
        serverProfileId: "p1",
        convKey: "ch_1",
        text: "@bot check this",
        topicId: "read_1",
        targetBotIds: ["bot_1"],
        replyToId: "cmsg_1",
        quoteText: "quoted line"
    )
    try await db.enqueueOutbox(convEntry)
    try await db.enqueueOutbox(convEntry) // idempotent dedupe
    try await db.enqueueOutbox(chEntry)

    let queued = try await db.pendingOutbox(serverProfileId: "p1")
    #expect(queued.count == 2)
    #expect(queued[0].uploadIds == ["up_1", "up_2"])
    #expect(queued[1].kind == .channel)
    #expect(queued[1].topicId == "read_1")
    #expect(queued[1].targetBotIds == ["bot_1"])
    #expect(queued[1].replyToId == "cmsg_1")
    #expect(queued[1].quoteText == "quoted line")

    // Cascade delete server profile must wipe conversations, messages, and outbox cleanly (P1-06)
    try await db.deleteServerProfile(id: "p1")
    #expect(try await db.listServerProfiles().isEmpty)
    #expect(try await db.listConversations(serverProfileId: "p1").isEmpty)
    #expect(try await db.listMessages(serverProfileId: "p1", convKey: "web:c1").isEmpty)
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

// MARK: - P1-10: OpenUI Safety Bounds

@Test("P1-10: OpenUIParser handles deep nesting and extreme numbers safely without crashing")
func openUIParserSafetyBounds() throws {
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

    // Extreme nesting & huge numbers must not overflow or crash
    let deepOpen = String(repeating: "Stack([", count: 80)
    let deepClose = String(repeating: "])", count: 80)
    let extremeSrc = "root = \(deepOpen)Grid([Text(\"ok\")], 1e309)\(deepClose)"
    let parsedExtreme = OpenUIParser.parse(extremeSrc)
    #expect(parsedExtreme != nil)
    #expect(OpenUIValue.number(Double.infinity).stringValue == nil)
    #expect(OpenUIValue.number(Double.nan).stringValue == nil)
    #expect(OpenUIValue.number(1e30).doubleValue == 1e30)
    #expect(OpenUIValue.number(Double.infinity).doubleValue == nil)
}

// MARK: - P2-06: ReleaseUpdater Tag Prefix Alignment

@Test("P2-06: ReleaseUpdater compares semver accurately including stable > prerelease")
func releaseUpdaterSemverAndTagPrefix() {
    #expect(ReleaseUpdater.isNewer("0.2.10", than: "0.2.9") == true)
    #expect(ReleaseUpdater.isNewer("0.1.41", than: "0.1.0-alpha.1") == true)
    #expect(ReleaseUpdater.isNewer("0.1.0", than: "0.1.0-alpha.1") == true)
    #expect(ReleaseUpdater.isNewer("0.1.0-beta.1", than: "0.1.0-alpha.1") == true)
    #expect(ReleaseUpdater.isNewer("0.1.0-alpha.2", than: "0.1.0-alpha.1") == true)
    #expect(ReleaseUpdater.isNewer("1.0.0-10000000000000000000", than: "1.0.0-9999999999999999999") == true)
    #expect(ReleaseUpdater.isNewer("1.0.0-9999999999999999999", than: "1.0.0-10000000000000000000") == false)
    #expect(ReleaseUpdater.isNewer("10000000000000000000.0.0", than: "9999999999999999999.0.0") == true)
    #expect(ReleaseUpdater.isNewer("9999999999999999999.0.0", than: "10000000000000000000.0.0") == false)
    #expect(ReleaseUpdater.isNewer("0.1.0-alpha.1", than: "0.1.0") == false)
    #expect(ReleaseUpdater.isNewer("0.2.0", than: "0.2.0") == false)
    #expect(ReleaseUpdater.isNewer("0.1.9", than: "0.2.0") == false)
}

@Test("LoftDesktopClient decodes RFB Tight 1/2/3-byte compact lengths accurately")
func desktopTightCompactLengthDecoding() {
    let one = LoftDesktopClient.decodeTightCompactLength(from: [0x42])
    #expect(one?.length == 0x42 && one?.consumed == 1)

    let two = LoftDesktopClient.decodeTightCompactLength(from: [0x81, 0x02])
    #expect(two?.length == (1 | (2 << 7)) && two?.consumed == 2)

    let three = LoftDesktopClient.decodeTightCompactLength(from: [0x85, 0x83, 0x04])
    #expect(three?.length == (5 | (3 << 7) | (4 << 14)) && three?.consumed == 3)
}

@Test("LoftDatabase full-text offline search returns contextual snippets and escapes wildcards")
func databaseOfflineMessageSearch() async throws {
    let db = try LoftDatabase(path: ":memory:")
    try await db.upsertConversations([
        ConversationSummary(serverProfileId: "p1", key: "web:s1", title: "架构评审", agent: "claude", updatedAt: 2000)
    ])
    _ = try await db.upsertMessages([
        ChatMessage(id: "m1", convKey: "web:s1", seq: 1, role: .user, text: "请把 100% 流量切到 Apple Silicon 原生端", ts: 2001),
        ChatMessage(id: "m2", convKey: "web:s1", seq: 2, role: .assistant, text: "好的，已经完成编译与打包", ts: 2002)
    ], serverProfileId: "p1")

    let hits = try await db.searchMessages(query: "Apple Silicon", serverProfileId: "p1")
    #expect(hits.count == 1)
    #expect(hits[0].convTitle == "架构评审")
    #expect(hits[0].snippet.contains("Apple Silicon"))

    // Wildcard `%` must be treated literally (not matching every message)
    let pctHits = try await db.searchMessages(query: "100%", serverProfileId: "p1")
    #expect(pctHits.count == 1)
    #expect(pctHits[0].msgId == "m1")
}

@Test("MermaidParser parses flowchart, sequenceDiagram, and stateDiagram-v2 natively")
func mermaidParserSupportsCoreDiagramTypes() throws {
    let flow = """
    flowchart LR
        A[SwiftUI] -->|Bearer| B(Node 后端)
        B -.->|JSON| C{SQLite}
        C ==> D([完成])
    """
    guard case .flowchart(let dir, let nodes, let edges) = MermaidParser.parse(flow) else {
        Issue.record("Expected flowchart diagram")
        return
    }
    #expect(dir == .lr)
    #expect(nodes.count == 4)
    #expect(nodes[0].shape == .rect && nodes[0].label == "SwiftUI")
    #expect(nodes[1].shape == .rounded)
    #expect(nodes[2].shape == .diamond)
    #expect(nodes[3].shape == .stadium)
    #expect(edges.count == 3)
    #expect(edges[0].label == "Bearer" && !edges[0].dashed)
    #expect(edges[1].label == "JSON" && edges[1].dashed)

    let seq = """
    sequenceDiagram
        participant C as macOS 客户端
        participant S as Agent Loft
        C->>S: POST /api/auth/device/login
        S-->>C: accessToken + refreshToken
    """
    guard case .sequence(let participants, let messages) = MermaidParser.parse(seq) else {
        Issue.record("Expected sequence diagram")
        return
    }
    #expect(participants == ["macOS 客户端", "Agent Loft"])
    #expect(messages.count == 2)
    #expect(messages[0].from == "macOS 客户端" && messages[0].to == "Agent Loft" && !messages[0].dashed)
    #expect(messages[1].dashed && messages[1].label.contains("refreshToken"))

    let state = """
    stateDiagram-v2
        [*] --> Probing
        Probing --> Connected : hello
        Connected --> [*]
    """
    guard case .state(let stNodes, let stEdges) = MermaidParser.parse(state) else {
        Issue.record("Expected state diagram")
        return
    }
    #expect(stNodes.count >= 4)
    #expect(stEdges.count == 3)
    #expect(stEdges[1].label == "hello")
}

@Test("ChannelMessage decodes backend BotChannelMessage authorKind/authorName/steps")
func channelMessageDecodesBackendWireFormat() throws {
    let json = """
    {"id":"cmsg_1","channelId":"ch_1","convKey":"ch:ch_1:bot_1:topic:read_1","seq":5,"authorKind":"bot","authorId":"bot_1","authorName":"莫斯","text":"已完成","steps":[{"kind":"tool","text":"npm test"}],"attachments":[],"status":"completed","topicId":"read_1","quoteText":"原话","createdAt":1700000}
    """
    let msg = try JSONDecoder().decode(ChannelMessage.self, from: Data(json.utf8))
    #expect(msg.authorKind == "bot")
    #expect(msg.authorName == "莫斯")
    #expect(msg.steps.count == 1)
    #expect(msg.topicId == "read_1")
    #expect(msg.convKey == "ch:ch_1:bot_1:topic:read_1")
    let roundTrip = try JSONDecoder().decode(ChannelMessage.self, from: JSONEncoder().encode(msg))
    #expect(roundTrip.convKey == msg.convKey)
    #expect(msg.quoteText == "原话")
    #expect(msg.isStreaming == false)
}

@Test("Sidebar bootstrap preserves shared Bot sessions, remote availability, and group topic times")
func sidebarBootstrap() throws {
    let response = try JSONDecoder().decode(BootstrapResponse.self, from: Data(#"""
    {"conversations":[{"key":"hidden","botThreadArchivedAt":21}],"personalBots":[{"id":"b","name":"Bot","sharedConvKey":"shared"}],
     "remote":{"allowed":true,"desktop":{"allowed":true,"available":false},"terminal":{"allowed":true}},
     "botChannels":[{"id":"g","name":"Group","mainState":{"busy":true,"lastMessageAt":41},"topics":[{"id":"t","title":"Topic","lastMessageAt":51}]}]}
    """#.utf8))
    #expect(response.conversations.first?.botThreadArchivedAt == 21)
    #expect(response.personalBots?.first?.primaryConvKey == "shared")
    #expect(response.personalBots?.first?.allConvKeys == ["shared"])
    #expect(response.remote?.canOpenTerminal == true && response.remote?.canOpenDesktop == false)
    #expect(response.botChannels?.first?.mainState?.lastMessageAt == 41)
    #expect(response.botChannels?.first?.topics?.first?.lastMessageAt == 51)
}

// MARK: - Full Live Node <-> Swift End-to-End Verification

@Test("Live M0 backend <-> LoftKit full E2E (REST paths, Git, Dirs, Channel Topics, Memo 409, WS 4401 Revoke)")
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

    // P1-01: /api/dirs decodes [{name, hidden}]
    let dirs = try await api.listDirs()
    #expect(dirs.folderNames.contains("demo-repo"))

    // P0-02 + P1-01: Create real `web:` conversation in demo-repo & exercise single-encoded conversation routes!
    let created = try await api.createConversation(agent: "claude", cwd: "demo-repo", worktree: false)
    #expect(created.key.hasPrefix("web:"))

    try await api.renameConversation(convKey: created.key, title: "E2E Renamed")
    let tree = try await api.fetchWorkspaceTree(convKey: created.key)
    #expect(tree.entries.contains { $0.name == "README.md" })

    let fileText = try await api.fetchWorkspaceText(convKey: created.key, path: "README.md")
    #expect(fileText.content.contains("Hello Agent Loft"))

    // Workspace CRUD + baseHash 409 conflict E2E
    let newEntry = try await api.createWorkspaceEntry(convKey: created.key, dir: "", name: "e2e_edit.swift", type: "file")
    #expect(newEntry.path == "e2e_edit.swift")
    let initialDoc = try await api.fetchWorkspaceText(convKey: created.key, path: "e2e_edit.swift")
    let savedDoc = try await api.saveWorkspaceText(convKey: created.key, path: "e2e_edit.swift", content: "let x = 42\n", baseHash: initialDoc.hash)
    #expect(!savedDoc.hash.isEmpty)
    do {
        _ = try await api.saveWorkspaceText(convKey: created.key, path: "e2e_edit.swift", content: "stale", baseHash: initialDoc.hash)
        Issue.record("Expected HTTP 409 conflict when saving workspace file with stale baseHash")
    } catch let err as LoftAPIError {
        if case .conflict = err {
            // Expected!
        } else {
            Issue.record("Expected LoftAPIError.conflict, got \(err)")
        }
    }
    try await api.renameWorkspaceEntry(convKey: created.key, path: "e2e_edit.swift", name: "e2e_renamed.swift")
    try await api.deleteWorkspaceEntry(convKey: created.key, path: "e2e_renamed.swift")

    // Remote desktop status check
    let remoteStatus = try await api.fetchRemoteStatus()
    #expect(remoteStatus.allowed == true)

    let gitStatus = try await api.fetchGitStatus(convKey: created.key)
    #expect(gitStatus.branch == "main")
    #expect(gitStatus.unstagedFiles.contains { $0.path == "notes.txt" })

    let diff = try await api.fetchGitDiff(convKey: created.key, path: "notes.txt", staged: false)
    #expect(diff.diff?.contains("line 2 modified") == true)

    try await api.gitStage(convKey: created.key, paths: ["notes.txt"])
    let afterStage = try await api.fetchGitStatus(convKey: created.key)
    #expect(afterStage.stagedFiles.contains { $0.path == "notes.txt" })

    try await api.gitUnstage(convKey: created.key, paths: ["notes.txt"])
    let afterUnstage = try await api.fetchGitStatus(convKey: created.key)
    #expect(afterUnstage.stagedFiles.isEmpty)

    // P1-01: Non-Git directory returns {repo: false} and decodes cleanly
    let nonGitConv = try await api.createConversation(agent: "claude", cwd: "plain-dir", worktree: false)
    let nonGitStatus = try await api.fetchGitStatus(convKey: nonGitConv.key)
    #expect(nonGitStatus.isGitRepo == false)
    #expect(nonGitStatus.files.isEmpty)

    // P2-03: LoftTerminalClient passive disconnect terminates AsyncStream cleanly without manual disconnect()
    let termClient = LoftTerminalClient(apiClient: api)
    let termStream = await termClient.events()
    try await termClient.attach(terminalId: "nonexistent-terminal-id")
    var sawDisconnected = false
    for await ev in termStream {
        if case .disconnected = ev {
            sawDisconnected = true
        }
    }
    #expect(sawDisconnected)

    // Native Bot & Group Channel creation E2E
    let newBot = try await api.createBot(name: "NativeE2EBot", engine: "claude", description: "created from Swift")
    #expect(newBot.name == "NativeE2EBot")
    #expect(newBot.primaryConvKey != nil)

    // Bot Notebook, Memories & Rollover E2E
    let botNbSaved = try await api.updateBotNotebook(botId: newBot.id, content: "# Bot 状态本\n测试内容", rev: nil)
    #expect(botNbSaved.notebook?.content.contains("测试内容") == true)
    let botNbRead = try await api.fetchBotNotebook(botId: newBot.id)
    #expect(botNbRead.notebook?.content.contains("测试内容") == true)
    try await api.addBotMemory(botId: newBot.id, text: "记住：保持纯原生", tier: "core")
    let botMems = try await api.fetchBotMemories(botId: newBot.id)
    let addedBotMem = try #require(botMems.items.first { $0.text.contains("保持纯原生") })
    try await api.deleteBotMemory(botId: newBot.id, memoryId: addedBotMem.id)
    if let primaryKey = newBot.primaryConvKey {
        _ = try await api.rolloverBotConversation(botId: newBot.id, convKey: primaryKey)
    }

    let newChannel = try await api.createChannel(
        name: "NativeE2EGroup",
        botIds: [newBot.id],
        leadBotId: newBot.id,
        instructions: "concise replies",
        icon: "🚀"
    )
    #expect(newChannel.displayTitle == "NativeE2EGroup")

    // Channel Notebook & Memories E2E
    let chNbSaved = try await api.updateChannelNotebook(channelId: newChannel.id, content: "# 群状态本\n里程碑进度")
    #expect(chNbSaved.notebook?.content.contains("里程碑进度") == true)
    let chDetail = try await api.fetchChannelDetailKnowledge(channelId: newChannel.id)
    #expect(chDetail.notebook?.content.contains("里程碑进度") == true)
    let chMemsAfterAdd = try await api.addChannelMemory(channelId: newChannel.id, text: "群约定：零 WebView", tier: "core")
    let addedChMem = try #require(chMemsAfterAdd.memories.first { $0.text.contains("零 WebView") })
    try await api.deleteChannelMemory(channelId: newChannel.id, memoryId: addedChMem.id)

    // P1-05: Channel main topic MUST NOT include sub-topic messages
    if let channelId = env["LOFT_LIVE_TEST_CHANNEL_ID"] {
        let mainPage = try await api.fetchChannelMessagesPage(channelId: channelId, topicId: nil)
        #expect(mainPage.messages.contains { $0.text.contains("主话题消息-ALPHA") })
        #expect(!mainPage.messages.contains { $0.text.contains("子话题消息-BETA") })

        let subPage = try await api.fetchChannelMessagesPage(channelId: channelId, topicId: "read_sub1")
        #expect(subPage.messages.contains { $0.text.contains("子话题消息-BETA") })
        #expect(!subPage.messages.contains { $0.text.contains("主话题消息-ALPHA") })
    }

    // P1-09: Memo create, read, update, and HTTP 409 conflict detection
    if let memoSourceId = env["LOFT_LIVE_TEST_MEMO_SOURCE_ID"] {
        let sources = try await api.listMemoSources()
        #expect(sources.contains { $0.id == memoSourceId })

        let createdMemo = try await api.saveMemoFile(sourceId: memoSourceId, path: "welcome.md", text: "# Welcome\nInitial\n", version: nil)
        let file = try await api.readMemoFile(sourceId: memoSourceId, path: "welcome.md")
        #expect(file.text.contains("Initial"))
        let staleVersion = file.version ?? createdMemo.version
        let saved = try await api.saveMemoFile(sourceId: memoSourceId, path: "welcome.md", text: "# Updated\nv2\n", version: staleVersion)
        #expect(saved.version != staleVersion)

        do {
            _ = try await api.saveMemoFile(sourceId: memoSourceId, path: "welcome.md", text: "# Conflicting\nv3\n", version: staleVersion)
            Issue.record("Expected HTTP 409 conflict when saving with stale version")
        } catch let err as LoftAPIError {
            if case .conflict = err {
                // Expected!
            } else {
                Issue.record("Expected LoftAPIError.conflict, got \(err)")
            }
        }
    }

    // P1-02: WS handshake + remote device revoke -> WS 4401 + credential purge!
    let devices = try await api.listDevices()
    #expect(devices.contains { $0.id == login.deviceId && $0.current == true })

    let ws = LoftWebSocketClient(apiClient: api)
    let stream = await ws.events()
    try await ws.connect()

    var gotHello = false
    var gotRevokedDisconnect = false
    var failedToken: String?
    for await ev in stream {
        switch ev {
        case .connected(let epoch, _, _):
            #expect(!epoch.isEmpty)
            gotHello = true
            // Trigger remote device revocation from the same server
            try await api.revokeDevice(deviceId: login.deviceId)
        case .disconnected(_, let authRevoked, let usedToken):
            gotRevokedDisconnect = authRevoked
            failedToken = usedToken
            break
        default:
            continue
        }
        if gotRevokedDisconnect { break }
    }
    #expect(gotHello)
    #expect(gotRevokedDisconnect)

    // After revoke, attempting to recover MUST fail with .unauthorized and purge stale credentials!
    do {
        _ = try await api.recoverAfterSocketAuthFailure(failedAccessToken: failedToken ?? login.accessToken)
        Issue.record("Expected unauthorized after device revocation")
    } catch let err as LoftAPIError {
        #expect(err == .unauthorized)
    }
    #expect((try? store.loadCredentials(forServerProfileId: profile.id)) == nil)
    await ws.disconnect()
}

@Test("ReleaseUpdater verifies SHA-256 and parses SHA256SUMS manifest")
func testReleaseUpdaterSHA256AndManifest() throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("loft-sha-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }

    let fileURL = dir.appendingPathComponent("Agent-Loft-0.2.0-arm64.zip")
    try Data("hello-agent-loft".utf8).write(to: fileURL)

    let digest = try ReleaseUpdater.verifySHA256(fileURL: fileURL, expectedHex: nil)
    #expect(digest.count == 64)
    #expect(try ReleaseUpdater.verifySHA256(fileURL: fileURL, expectedHex: digest.uppercased()) == digest)

    do {
        _ = try ReleaseUpdater.verifySHA256(fileURL: fileURL, expectedHex: String(repeating: "0", count: 64))
        Issue.record("Expected checksumMismatch error")
    } catch let err as ReleaseUpdateError {
        if case .checksumMismatch = err {
            // expected
        } else {
            Issue.record("Unexpected error: \(err)")
        }
    }

    let manifest = """
    aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa  Agent-Loft-0.2.0-arm64.dmg
    \(digest)  dist/Agent-Loft-0.2.0-arm64.zip
    """
    #expect(ReleaseUpdater.parseChecksum(fromManifest: manifest, fileName: "Agent-Loft-0.2.0-arm64.zip") == digest)
    #expect(ReleaseUpdater.parseChecksum(fromManifest: manifest, fileName: "missing.zip") == nil)
}

@Test("Live Admin Center APIs: Bot update/delete, Skills, MCP CRUD, Channel reset/compact, System metrics & Version")
func testLiveAdminCenterAPIs() async throws {
    let env = ProcessInfo.processInfo.environment
    guard let baseURLString = env["LOFT_LIVE_TEST_URL"],
          let baseURL = URL(string: baseURLString),
          let password = env["LOFT_LIVE_TEST_PASSWORD"] else {
        return
    }
    let username = env["LOFT_LIVE_TEST_USER"]

    let store = InMemoryCredentialStore()
    let api = LoftAPIClient(profileId: "e2e-admin", baseURL: baseURL, credentialStore: store)
    _ = try await api.deviceLogin(name: username, password: password, deviceName: "E2E Admin", platform: "macos")

    // 1. Skills list
    let skillsResp = try await api.fetchSkills()
    #expect(skillsResp.skills.count >= 0)

    // 2. MCP CRUD (create HTTP MCP -> list -> delete)
    let mcpName = "e2e_mcp_\(Int.random(in: 1000...9999))"
    let createdMcp = try await api.createMcpServer(name: mcpName, type: "http", url: "https://example.invalid/mcp", description: "E2E MCP")
    #expect(createdMcp.name == mcpName)
    let mcpList = try await api.fetchMcpServers()
    #expect(mcpList.servers.contains(where: { $0.id == createdMcp.id }))
    try await api.deleteMcpServer(id: createdMcp.id)

    // 3. Bot create -> update -> delete
    let createdBot = try await api.createBot(name: "E2E-EditBot", engine: "claude", description: "before")
    let updatedBot = try await api.updateBot(id: createdBot.id, name: "E2E-EditBot-V2", description: "after")
    #expect(updatedBot.name == "E2E-EditBot-V2")
    #expect(updatedBot.description == "after")
    try await api.deleteBot(id: createdBot.id)

    // 4. Channel reset & compact (empty channel compact returns 400 "暂无可压缩的新对话记录")
    let botForCh = try await api.createBot(name: "E2E-ChBot", engine: "claude", description: "ch")
    let ch = try await api.createChannel(name: "E2E-ResetCh", botIds: [botForCh.id], leadBotId: botForCh.id)
    try await api.resetChannel(channelId: ch.id)
    do {
        try await api.compactChannel(channelId: ch.id)
    } catch let err as LoftAPIError {
        if case .serverError(let code, _) = err {
            #expect(code == 400)
        } else {
            throw err
        }
    }

    // 5. System metrics & Server version
    let metrics = try await api.fetchSystemMetrics()
    #expect(!metrics.hostname.isEmpty)
    #expect(metrics.cpu.cores >= 1)
    let ver = try await api.fetchServerVersion(refresh: false)
    #expect(!ver.version.isEmpty)

    // 6. Library list
    let lib = try await api.fetchLibrary(limit: 20)
    #expect(lib.files.count >= 0)

    // 7. Users CRUD (list -> create member -> disable -> delete)
    let usersBefore = try await api.fetchUsers()
    #expect(!usersBefore.users.isEmpty)
    let memberName = "e2e_member_\(Int.random(in: 1000...9999))"
    let createdMember = try await api.createUser(name: memberName, password: "TestPassword123!", role: "member")
    #expect(createdMember.name == memberName)
    let disabledMember = try await api.updateUser(id: createdMember.id, disabled: true)
    #expect(disabledMember.disabled == true)
    try await api.deleteUser(id: createdMember.id)

    // 8. Feishu & Weixin account bindings
    let feishu = try await api.fetchFeishuAccount()
    #expect(feishu.links.count >= 0)
    let linkCode = try await api.createFeishuLinkCode()
    #expect(!linkCode.code.isEmpty)
    let weixin = try await api.fetchWeixinAccount()
    #expect(weixin.linked == false)

    // 9. Conversation scheduled send (create -> cancel)
    let bootstrap = try await api.fetchBootstrap()
    if let firstConv = bootstrap.conversations.first(where: { $0.botRole != "channel" }) {
        let futureMs = Int64(Date().timeIntervalSince1970 * 1000) + 600_000
        let scheduled = try await api.scheduleMessage(convKey: firstConv.key, text: "E2E scheduled hello", atMs: futureMs)
        #expect(scheduled.contains(where: { $0.text == "E2E scheduled hello" }))
        if let item = scheduled.first(where: { $0.text == "E2E scheduled hello" }) {
            let afterCancel = try await api.cancelScheduledMessage(convKey: firstConv.key, scheduledId: item.id)
            #expect(!afterCancel.contains(where: { $0.id == item.id }))
        }
    }
}

private final class ProbeMockURLProtocol: URLProtocol, @unchecked Sendable {
    nonisolated(unsafe) static var handler: ((URLRequest) throws -> (HTTPURLResponse, Data))?

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let handler = Self.handler else {
            client?.urlProtocol(self, didFailWithError: URLError(.unknown))
            return
        }
        do {
            let (resp, data) = try handler(request)
            client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: data)
            client?.urlProtocolDidFinishLoading(self)
        } catch {
            client?.urlProtocol(self, didFailWithError: error)
        }
    }

    override func stopLoading() {}
}

@Test("URLEndpointProber falls back to /api/me on legacy 401 and returns canonical origin on CF Access HTML redirect")
func urlEndpointProberLegacy401AndCFOrigin() async throws {
    let cfg = URLSessionConfiguration.ephemeral
    cfg.protocolClasses = [ProbeMockURLProtocol.self]
    let session = URLSession(configuration: cfg)
    defer { session.invalidateAndCancel() }
    let prober = URLEndpointProber(session: session)

    // 1. Pre-v0.2.273 server returns 401 on /api/server/identity and 200 on /api/me
    ProbeMockURLProtocol.handler = { req in
        let url = req.url!
        if url.path == "/api/server/identity" {
            let resp = HTTPURLResponse(url: url, statusCode: 401, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
            return (resp, Data("{\"error\":\"请先登录\"}".utf8))
        }
        let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
        return (resp, Data("{\"authed\":false,\"needsSetup\":false,\"multiUser\":false}".utf8))
    }
    let localEp = ServerEndpoint(kind: .local, url: URL(string: "http://127.0.0.1:8800")!)
    let (legacyIdentity, _) = try await prober.probe(endpoint: localEp, headers: [:], timeout: 3)
    #expect(legacyIdentity.protocolVersion == 0)

    // 2. Cloudflare Access returns text/html from a redirected cloudflareaccess.com login URL;
    // prober MUST report `endpoint.url` (canonical server origin), NEVER the stale redirected login URL!
    let serverOrigin = URL(string: "https://agents-m.example.com")!
    let cfRedirectURL = URL(string: "https://myteam.cloudflareaccess.com/cdn-cgi/access/login/agents-m.example.com?nonce=expired")!
    ProbeMockURLProtocol.handler = { _ in
        let resp = HTTPURLResponse(url: cfRedirectURL, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "text/html; charset=utf-8"])!
        return (resp, Data("<html>Cloudflare Access</html>".utf8))
    }
    let wanEp = ServerEndpoint(kind: .wan, url: serverOrigin)
    do {
        _ = try await prober.probe(endpoint: wanEp, headers: [:], timeout: 3)
        Issue.record("Expected gatewayLoginRequired error")
    } catch EndpointProbeError.gatewayLoginRequired(let returnedURL) {
        #expect(returnedURL == serverOrigin)
    }
}

@Test("Legacy filenames do not break mixed message attachment lists or become download paths")
func mixedChatAttachments() throws {
    let data = Data(#"["old.jpg",{"kind":"image","name":"new.png","path":"/data/img.png","size":120}]"#.utf8)
    let items = try JSONDecoder().decode([AttachmentInfo].self, from: data)
    #expect(items.count == 2)
    #expect(items[0].name == "old.jpg" && items[0].kind == "file" && items[0].path.isEmpty)
    #expect(items[1].kind == "image" && items[1].path == "/data/img.png" && items[1].size == 120)
}

private final class ChatFixtureProtocol: URLProtocol, @unchecked Sendable {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}

    override func startLoading() {
        do {
            guard let url = request.url, url.host == "chat.invalid",
                  request.value(forHTTPHeaderField: "Authorization") == "Bearer fixture" else {
                throw URLError(.userAuthenticationRequired)
            }
            var body = request.httpBody ?? Data()
            if let stream = request.httpBodyStream {
                stream.open()
                defer { stream.close() }
                var bytes = [UInt8](repeating: 0, count: 1024)
                while true {
                    let n = stream.read(&bytes, maxLength: bytes.count)
                    guard n > 0 else { break }
                    body.append(contentsOf: bytes.prefix(n))
                }
            }
            let json = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any]
            let result: String
            switch (request.httpMethod, url.path) {
            case ("GET", "/api/conversations/ch:g:b:topic:ask_1/file"), ("GET", "/api/conversations/web:dm/file"):
                guard let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
                      parts.queryItems == [URLQueryItem(name: "path", value: "/tmp/图 + 1 & 2 #3.png")],
                      parts.percentEncodedQuery?.contains("%2B") == true else { throw URLError(.badURL) }
                result = url.pathComponents[3]
            case ("POST", "/api/conversations/conv/fork"):
                guard json?["anchor"] as? String == "reply-02" else { throw URLError(.badURL) }
                result = #"{"info":{"key":"forked"}}"#
            case ("POST", "/api/conversations/conv/rewind"):
                guard json?["anchor"] as? String == "user-01", json?["sessionId"] as? String == "session-1" else { throw URLError(.badURL) }
                result = #"{"draft":{"text":"原消息","uploads":[{"kind":"file","id":"new-id","name":"原稿.pdf"}],"missing":1}}"#
            case ("POST", "/api/channels/group/messages/q/cancel-queued"):
                guard url.query == "taskId=t1" else { throw URLError(.badURL) }
                result = #"{"draft":{"text":"排队","targetBotIds":["bot1"]}}"#
            case ("GET", "/api/memos/file"):
                guard url.query?.contains("owner=owner2") == true else { throw URLError(.badURL) }
                result = #"{"text":"原文","version":"v2"}"#
            case ("PUT", "/api/memos/file"):
                guard url.query?.contains("owner=owner2") == true, json?["version"] as? String == "v2" else { throw URLError(.badURL) }
                result = #"{"version":"v3"}"#
            case ("POST", "/api/channels/group/topics"):
                guard json?["mode"] as? String == "ask" else { throw URLError(.badURL) }
                result = #"{"topic":{"id":"ask_1","title":"独立问答","mode":"ask"}}"#
            case ("PATCH", "/api/channels/group/topics/read_1"):
                guard json?["archived"] as? Bool == false else { throw URLError(.badURL) }
                result = #"{"topic":{"id":"read_1","title":"只读","mode":"read"}}"#
            case ("POST", "/api/bots/b/threads"):
                guard json?["worktree"] as? Bool == true else { throw URLError(.badURL) }
                result = #"{"info":{"key":"thread","botId":"b","botRole":"thread"},"bot":{"id":"b","name":"Bot","archivedThreadCount":2}}"#
            case ("PATCH", "/api/bots/b/threads/thread"):
                guard json?["archived"] as? Bool == false else { throw URLError(.badURL) }
                result = #"{"info":{"key":"thread"},"bot":{"id":"b","name":"Bot","archivedThreadCount":1}}"#
            case ("POST", "/api/conversations/conv/handoff"):
                guard json?["worktree"] as? Bool == true, json?["stop"] as? Bool == false,
                      json?["expert"] as? String == "e_1" else { throw URLError(.badURL) }
                result = #"{"info":{"key":"next","expert":{"id":"e_1","name":"Expert"},"worktree":{"branch":"feature","baseBranch":"main"}}}"#
            case ("GET", "/api/conversations/page"):
                guard url.query?.contains("at=123") == true, url.query?.contains("key=last") == true,
                      url.query?.contains("scope=weixin") == true else { throw URLError(.badURL) }
                result = #"{"conversations":[],"next":null}"#
            case ("POST", "/api/conversations/conv/scheduled"):
                guard json?["text"] as? String == "later", json?["at"] as? Int == 500 else { throw URLError(.badURL) }
                result = #"{"key":"conv","scheduled":[{"id":"s","text":"later","at":500}]}"#
            case ("GET", "/api/channels/group"):
                result = #"{"channel":{"id":"group","name":"开发","isolated":true,"canReadOnlyTopic":true,"usage":{"cacheRead":456}},"scheduledTasks":[{"id":"task","schedule":{"kind":"daily","time":"09:00"}}]}"#
            case ("GET", "/api/agents/codex/models"):
                result = #"{"models":[{"value":"model-a","label":"A","efforts":["high"]}]}"#
            case ("POST", "/api/channels/group/bots/b/engine"):
                guard json?["topicId"] as? String == "ask_1", json?["agent"] as? String == "codex" else { throw URLError(.badURL) }
                if let fast = json?["fastModel"] as? String {
                    guard fast.isEmpty, json?["model"] == nil, json?["effort"] == nil,
                          json?["setAsBotDefault"] == nil else { throw URLError(.badURL) }
                    result = #"{"channel":{"id":"group","name":"开发","bots":[{"botId":"b","name":"机器人","topicEngines":{"ask_1":{"agent":"codex","model":"model-a"}}}]}}"#
                } else {
                    guard json?["model"] as? String == "model-a", json?["effort"] as? String == "high",
                          json?["setAsBotDefault"] as? Bool == true else { throw URLError(.badURL) }
                    result = #"{"defaultUpdated":true,"channel":{"id":"group","name":"开发","bots":[{"botId":"b","name":"机器人","canSetDefault":true,"topicEngines":{"ask_1":{"agent":"codex","model":"model-a","fastModel":"model-a"}}}]}}"#
                }
            case ("GET", "/api/conversations/conv/models"):
                result = #"{"agent":"codex","current":"model-a","currentEffort":"high","fastModel":"model-a","models":[{"id":"model-a","fastMode":{"description":"2x"}}]}"#
            case ("POST", "/api/conversations/conv/engine"):
                guard json?["setAsBotDefault"] as? Bool == true, json?["agent"] as? String == "codex",
                      json?["model"] as? String == "model-a" else { throw URLError(.badURL) }
                result = #"{"info":{"key":"conv","agent":"codex","model":"model-a"},"deferred":true,"defaultUpdated":true}"#
            case ("POST", "/api/conversations/conv/upload"):
                guard request.value(forHTTPHeaderField: "Content-Type") == "text/plain", body == Data("file".utf8),
                      URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first?.value == "说明 + 1.txt"
                else { throw URLError(.cannotDecodeContentData) }
                result = #"{"kind":"file","name":"说明 + 1.txt","id":"file-token","size":4}"#
            case ("POST", "/api/channels/group/upload"):
                guard request.value(forHTTPHeaderField: "Content-Type") == "image/png", body == Data([1, 2, 3]),
                      URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first?.value == "截图.png"
                else { throw URLError(.cannotDecodeContentData) }
                result = #"{"kind":"image","name":"截图.png","id":"cu_1","size":3}"#
            case ("POST", "/api/channels/group/messages"):
                guard json?["text"] as? String == "", json?["uploads"] as? [String] == ["cu_1"],
                      json?["targetBotIds"] as? [String] == ["b"], json?["topicId"] as? String == "ask_1",
                      json?["replyToId"] as? String == "q" else { throw URLError(.badURL) }
                result = #"{"userMessage":{"id":"sent-id"}}"#
            default: throw URLError(.unsupportedURL)
            }
            let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: Data(result.utf8))
            client?.urlProtocolDidFinishLoading(self)
        } catch {
            client?.urlProtocol(self, didFailWithError: error)
        }
    }
}

@Test("Channel composer sends authenticated topic model, photo upload and quote requests")
func channelComposerRequests() async throws {
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [ChatFixtureProtocol.self]
    let session = URLSession(configuration: config)
    defer { session.invalidateAndCancel() }
    let store = InMemoryCredentialStore()
    try store.saveCredentials(.init(deviceId: "test", accessToken: "fixture", refreshToken: "unused",
                                    expiresAt: .max, refreshExpiresAt: .max), forServerProfileId: "chat")
    let api = LoftAPIClient(profileId: "chat", baseURL: URL(string: "https://chat.invalid")!, credentialStore: store, session: session)
    let models = try await api.fetchAgentModels(agent: "codex")
    #expect(models.first?.efforts == ["high"])
    let result = try await api.switchChannelEngine(channelId: "group", botId: "b", change: .init(
        agent: "codex", model: models.first?.value, effort: "high", topicId: "ask_1", setAsBotDefault: true))
    let member = try #require(result.channel?.bots?.first)
    #expect(result.defaultUpdated == true && member.canSetDefault == true)
    #expect(member.topicEngines?["ask_1"]?.model == "model-a" && member.topicEngines?["ask_1"]?.fastModel == "model-a")
    let off = try await api.switchChannelEngine(channelId: "group", botId: "b", change: .init(agent: "codex", fastModel: "", topicId: "ask_1"))
    let updated = try #require(off.channel?.bots?.first?.topicEngines?["ask_1"])
    #expect(updated.fastModel == nil && updated.model == "model-a")
    let live = try await api.fetchConversationModels(convKey: "conv")
    #expect(live.models.first?.fastMode?.description == "2x" && live.fastModel == "model-a" && live.currentEffort == "high")
    let direct = try await api.switchEngine(convKey: "conv", change: .init(agent: "codex", model: "model-a", setAsBotDefault: true))
    #expect(direct.info?.model == "model-a" && direct.defaultUpdated == true && direct.deferred == true)
    let file = try await api.uploadConversationAttachment(convKey: "conv", data: Data("file".utf8), filename: "说明 + 1.txt", mimeType: "text/plain")
    #expect(file.id == "file-token")
    let uploaded = try await api.uploadChannelAttachment(channelId: "group", data: Data([1, 2, 3]), filename: "截图.png", mimeType: "image/png")
    let id = try await api.sendChannelMessage(channelId: "group", text: "", clientMsgId: "chmsg_test", topicId: "ask_1",
                                               targetBotIds: ["b"], uploads: [uploaded.id], replyToId: "q")
    #expect(id == "sent-id")
}

@Test("Session menu uses scoped topic, thread, handoff, history and scheduling requests")
func sessionMenuRequests() async throws {
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [ChatFixtureProtocol.self]
    let session = URLSession(configuration: config)
    defer { session.invalidateAndCancel() }
    let store = InMemoryCredentialStore()
    try store.saveCredentials(.init(deviceId: "test", accessToken: "fixture", refreshToken: "unused",
                                    expiresAt: .max, refreshExpiresAt: .max), forServerProfileId: "chat")
    let api = LoftAPIClient(profileId: "chat", baseURL: URL(string: "https://chat.invalid")!, credentialStore: store, session: session)
    for key in ["ch:g:b:topic:ask_1", "web:dm"] {
        let file = try await api.downloadReplyFile(convKey: key, path: "/tmp/图 + 1 & 2 #3.png")
        #expect(String(decoding: file, as: UTF8.self) == key)
    }
    let fork = try await api.forkConversation(convKey: "conv", anchor: "reply-02")
    #expect(fork.key == "forked")
    let rewind = try await api.rewindConversation(convKey: "conv", id: "m1", anchor: "user-01", sessionId: "session-1")
    #expect(rewind.draft?.uploads?.first?.id == "new-id" && rewind.draft?.missing == 1)
    let queued = try await api.cancelQueued(channel: "group", message: "q", task: "t1")
    #expect(queued.targetBotIds == ["bot1"])
    let note = try await api.readMemoFile(sourceId: "s", path: "note.md", owner: "owner2")
    let saved = try await api.saveMemoFile(sourceId: "s", path: "note.md", text: note.text + "\n\n追加", version: note.version, owner: "owner2")
    #expect(saved.version == "v3")
    let topic = try await api.openTopic(channel: "group", mode: "ask")
    let restored = try await api.openTopic(channel: "group", restore: "read_1")
    #expect(topic.isReadOnly && restored.id == "read_1")
    let thread = try await api.openThread(bot: "b", worktree: true)
    let reopened = try await api.openThread(bot: "b", restore: thread.info.key)
    #expect(thread.info.botRole == "thread" && reopened.bot.archivedThreadCount == 1)
    let next = try await api.handoff(key: "conv", expert: "e_1", stop: false, worktree: true)
    #expect(next.expert?.id == "e_1" && next.worktree?.baseBranch == "main")
    let page = try await api.fetchConversationsPage(scope: "weixin", user: "u", cursor: .init(at: 123, key: "last"))
    #expect(page.next == nil)
    let scheduled = try await api.scheduleMessage(convKey: "conv", text: "later", atMs: 500)
    #expect(scheduled.first?.id == "s")
    let detail = try await api.channelPanel("group")
    #expect(detail.channel.usage?.cacheRead == 456 && detail.channel.canReadOnlyTopic == true)
    #expect(detail.scheduledTasks?.first?.schedule?.time == "09:00")
}

// MARK: - KeychainCredentialStore Single-Vault & Legacy Migration

private final class MockKeychainBackend: KeychainBackend, @unchecked Sendable {
    private let lock = NSLock()
    var items: [String: Data] = [:]
    var readCounts: [String: Int] = [:]
    var listCallCount = 0
    var deniedAccounts: Set<String> = []
    var denyStatus: OSStatus = errSecUserCanceled

    func readData(service: String, account: String) throws -> Data? {
        try lock.withLock {
            readCounts[account, default: 0] += 1
            if deniedAccounts.contains(account) {
                throw KeychainStoreError.unexpectedStatus(denyStatus)
            }
            return items[account]
        }
    }

    func upsertData(_ data: Data, service: String, account: String) throws {
        lock.withLock {
            items[account] = data
        }
    }

    func deleteItem(service: String, account: String) throws {
        lock.withLock {
            _ = items.removeValue(forKey: account)
        }
    }

    func listAccounts(service: String) throws -> [String] {
        lock.withLock {
            listCallCount += 1
            return Array(items.keys).sorted()
        }
    }

    func totalReads() -> Int {
        lock.withLock { readCounts.values.reduce(0, +) }
    }
}

@Test("KeychainCredentialStore consolidates all server secrets into a single vault item and caches reads")
func keychainVaultSingleItemAndCache() throws {
    let backend = MockKeychainBackend()
    let store = KeychainCredentialStore(service: "test.service", backend: backend)

    let creds1 = DeviceCredentials(deviceId: "dev-1", accessToken: "acc-1", refreshToken: "ref-1", expiresAt: 9999, refreshExpiresAt: 19999)
    let creds2 = DeviceCredentials(deviceId: "dev-2", accessToken: "acc-2", refreshToken: "ref-2", expiresAt: 9999, refreshExpiresAt: 19999)

    try store.saveCredentials(creds1, forServerProfileId: "srv-1")
    try store.saveCredentials(creds2, forServerProfileId: "srv-2")
    try store.saveSecret("cookie-json-1", account: "gateway-cookies:srv-1")
    try store.saveSecret("cf-secret-1", account: "cf-secret:srv-1")
    try store.saveSecret("https://loft.example.com", account: "cf-secret-origins:srv-1")

    // All 5 secrets MUST live inside the single `vault-v1` Keychain item!
    #expect(Array(backend.items.keys) == [KeychainCredentialStore.vaultAccount])

    // Fresh store instance (simulating app relaunch):
    let relaunched = KeychainCredentialStore(service: "test.service", backend: backend)
    backend.readCounts.removeAll()
    backend.listCallCount = 0

    for _ in 0..<25 {
        #expect(try relaunched.loadCredentials(forServerProfileId: "srv-1")?.accessToken == "acc-1")
        #expect(try relaunched.loadCredentials(forServerProfileId: "srv-2")?.accessToken == "acc-2")
        #expect(try relaunched.loadSecret(account: "gateway-cookies:srv-1") == "cookie-json-1")
        #expect(try relaunched.loadSecret(account: "cf-secret:srv-1") == "cf-secret-1")
        #expect(try relaunched.loadSecret(account: "cf-secret-origins:srv-1") == "https://loft.example.com")
    }

    // 125 reads MUST translate to exactly ONE Keychain read of `vault-v1` and ZERO legacy scans!
    #expect(backend.readCounts == [KeychainCredentialStore.vaultAccount: 1])
    #expect(backend.listCallCount == 0)

    // Deleting every entry removes the single `vault-v1` item cleanly
    try relaunched.deleteCredentials(forServerProfileId: "srv-1")
    try relaunched.deleteCredentials(forServerProfileId: "srv-2")
    try relaunched.deleteSecret(account: "gateway-cookies:srv-1")
    try relaunched.deleteSecret(account: "cf-secret:srv-1")
    try relaunched.deleteSecret(account: "cf-secret-origins:srv-1")
    #expect(backend.items.isEmpty)
}

@Test("KeychainCredentialStore migrates legacy per-item Keychain entries into single vault and cleans them up")
func keychainVaultLegacyMigration() throws {
    let backend = MockKeychainBackend()
    let creds1 = DeviceCredentials(deviceId: "dev-1", accessToken: "tok-1", refreshToken: "ref-1", expiresAt: 8888, refreshExpiresAt: 18888)
    let creds2 = DeviceCredentials(deviceId: "dev-2", accessToken: "tok-2", refreshToken: "ref-2", expiresAt: 8888, refreshExpiresAt: 18888)

    backend.items["device-creds:srv-1"] = try JSONEncoder().encode(creds1)
    backend.items["device-creds:srv-2"] = try JSONEncoder().encode(creds2)
    backend.items["secret:gateway-cookies:srv-1"] = Data("cookies-1".utf8)
    backend.items["secret:cf-secret:srv-1"] = Data("cf-sec-1".utf8)
    backend.items["secret:cf-secret-origins:srv-1"] = Data("https://a.example.com".utf8)

    let store = KeychainCredentialStore(service: "test.service", backend: backend)
    #expect(try store.loadCredentials(forServerProfileId: "srv-1")?.accessToken == "tok-1")
    #expect(try store.loadCredentials(forServerProfileId: "srv-2")?.accessToken == "tok-2")
    #expect(try store.loadSecret(account: "gateway-cookies:srv-1") == "cookies-1")
    #expect(try store.loadSecret(account: "cf-secret:srv-1") == "cf-sec-1")
    #expect(try store.loadSecret(account: "cf-secret-origins:srv-1") == "https://a.example.com")

    // All 5 legacy items folded into `vault-v1` and deleted
    #expect(Array(backend.items.keys) == [KeychainCredentialStore.vaultAccount])

    // Subsequent relaunch reads ONLY `vault-v1` once and never lists legacy accounts again
    backend.readCounts.removeAll()
    backend.listCallCount = 0
    let nextLaunch = KeychainCredentialStore(service: "test.service", backend: backend)
    #expect(try nextLaunch.loadCredentials(forServerProfileId: "srv-1")?.accessToken == "tok-1")
    #expect(try nextLaunch.loadSecret(account: "cf-secret:srv-1") == "cf-sec-1")
    #expect(backend.readCounts == [KeychainCredentialStore.vaultAccount: 1])
    #expect(backend.listCallCount == 0)
}

@Test("KeychainCredentialStore stops legacy migration immediately on user cancel and avoids prompt storms")
func keychainVaultLegacyAuthDenialAndCooldown() throws {
    let backend = MockKeychainBackend()
    let creds1 = DeviceCredentials(deviceId: "dev-1", accessToken: "tok-1", refreshToken: "ref-1", expiresAt: 8888, refreshExpiresAt: 18888)
    backend.items["device-creds:srv-1"] = try JSONEncoder().encode(creds1)
    backend.items["secret:gateway-cookies:srv-1"] = Data("cookies-1".utf8)
    backend.items["secret:cf-secret:srv-1"] = Data("cf-sec-1".utf8)
    backend.deniedAccounts = ["device-creds:srv-1", "secret:gateway-cookies:srv-1", "secret:cf-secret:srv-1"]

    let store = KeychainCredentialStore(service: "test.service", backend: backend)
    #expect(try store.loadCredentials(forServerProfileId: "srv-1") == nil)
    // Subsequent startup reads MUST NOT re-trigger legacy prompts!
    #expect(try store.loadSecret(account: "gateway-cookies:srv-1") == nil)
    #expect(try store.loadSecret(account: "cf-secret:srv-1") == nil)

    // Stopped right after the first denied legacy item (never touched the other 2)
    #expect(backend.readCounts["device-creds:srv-1"] == 1)
    #expect(backend.readCounts["secret:gateway-cookies:srv-1"] == nil)
    #expect(backend.readCounts["secret:cf-secret:srv-1"] == nil)

    // Re-logging in writes cleanly to `vault-v1` and deletes the stale legacy item for that profile
    let fresh = DeviceCredentials(deviceId: "dev-new", accessToken: "tok-new", refreshToken: "ref-new", expiresAt: 9999, refreshExpiresAt: 19999)
    try store.saveCredentials(fresh, forServerProfileId: "srv-1")
    #expect(backend.items[KeychainCredentialStore.vaultAccount] != nil)
    #expect(backend.items["device-creds:srv-1"] == nil)

    // Auth denial cooldown on vault-v1 prevents prompt storm across concurrent callers
    let deniedBackend = MockKeychainBackend()
    deniedBackend.items[KeychainCredentialStore.vaultAccount] = Data("{}".utf8)
    deniedBackend.deniedAccounts = [KeychainCredentialStore.vaultAccount]
    deniedBackend.denyStatus = errSecAuthFailed
    let cooledStore = KeychainCredentialStore(service: "test.service", backend: deniedBackend, authDenialCooldown: 60.0)
    #expect(throws: KeychainStoreError.self) {
        _ = try cooledStore.loadCredentials(forServerProfileId: "srv-1")
    }
    #expect(throws: KeychainStoreError.self) {
        _ = try cooledStore.loadSecret(account: "gateway-cookies:srv-1")
    }
    #expect(deniedBackend.readCounts[KeychainCredentialStore.vaultAccount] == 1)
}

@Test("LoftWebSocketClient buffers fast loopback hello frames emitted before events() is subscribed")
func testWebSocketBuffersHelloBeforeEventsSubscription() async throws {
    let api = LoftAPIClient(
        profileId: "local-mac",
        baseURL: URL(string: "http://127.0.0.1:8800")!,
        credentialStore: InMemoryCredentialStore()
    )
    let ws = LoftWebSocketClient(apiClient: api)
    // Simulate loopback server delivering `hello` before caller awaits `ws.events()`
    let hello = Data(#"{"t":"hello","epoch":"ep_fast","seq":7,"version":"0.2.278"}"#.utf8)
    await ws.handleTextFrame(hello)

    let stream = await ws.events()
    var receivedEpoch: String?
    for await event in stream {
        if case .connected(let epoch, let seq, let version) = event {
            receivedEpoch = epoch
            #expect(seq == 7)
            #expect(version == "0.2.278")
            break
        }
    }
    #expect(receivedEpoch == "ep_fast")
    await ws.disconnect()
}

@Test("EndpointRaceRouter short-circuits immediately when local loopback succeeds without waiting for slow WAN")
func testEndpointRaceRouterShortCircuitsOnLocalSuccess() async throws {
    struct FastLocalSlowWANProber: EndpointProber {
        func probe(endpoint: ServerEndpoint, headers: [String: String], timeout: TimeInterval) async throws -> (identity: ServerIdentity, latencyMs: Int) {
            if endpoint.kind == .local {
                return (ServerIdentity(serverId: "srv-mac", fingerprint: "fp-mac", name: "Mac", protocolVersion: 1), 1)
            }
            // Simulate a slow/blackholed WAN endpoint
            try await Task.sleep(for: .seconds(3))
            throw URLError(.timedOut)
        }
    }

    let profile = ServerProfile(
        id: "mac",
        serverId: "srv-mac",
        trustedFingerprint: "fp-mac",
        name: "Mac",
        endpoints: [
            ServerEndpoint(kind: .local, url: URL(string: "http://127.0.0.1:8800")!),
            ServerEndpoint(kind: .wan, url: URL(string: "https://agents-m.example.com")!)
        ]
    )
    let router = EndpointRaceRouter(prober: FastLocalSlowWANProber(), timeout: 4.0)
    let start = ContinuousClock.now
    let resolved = try await router.resolve(profile: profile)
    let elapsed = ContinuousClock.now - start
    #expect(resolved.endpoint.kind == .local)
    #expect(elapsed < .seconds(1))
}

@Test("EndpointRaceRouter stops waiting for blackholed LAN once WAN succeeds after short grace period, and short-circuits immediately when higher priorities fail")
func testEndpointRaceRouterGracePeriodAndDynamicShortCircuit() async throws {
    // 1. Dead LAN blackhole (3s) + fast WAN (15ms): resolves WAN after grace period instead of waiting 3s
    let wanWinsProber = MockProber { endpoint, _ in
        if endpoint.kind == .lan {
            try await Task.sleep(for: .seconds(3))
            throw URLError(.timedOut)
        }
        try await Task.sleep(for: .milliseconds(15))
        return (ServerIdentity(serverId: "srv-home", fingerprint: "fp-home", name: "Home", protocolVersion: 1), 15)
    }
    let profile = ServerProfile(
        id: "home",
        serverId: "srv-home",
        trustedFingerprint: "fp-home",
        name: "Home",
        endpoints: [
            ServerEndpoint(kind: .lan, url: URL(string: "https://192.168.1.5:8800")!),
            ServerEndpoint(kind: .wan, url: URL(string: "https://home.example.com")!)
        ]
    )
    let router = EndpointRaceRouter(prober: wanWinsProber, timeout: 4.0, higherPriorityGracePeriod: 0.12)
    let start1 = ContinuousClock.now
    let resolved1 = try await router.resolve(profile: profile)
    let elapsed1 = ContinuousClock.now - start1
    #expect(resolved1.endpoint.kind == .wan)
    #expect(elapsed1 < .seconds(1))

    // 2. Local fails immediately + LAN succeeds in 10ms + WAN hangs 3s: short-circuits immediately on LAN
    let lanWinsProber = MockProber { endpoint, _ in
        switch endpoint.kind {
        case .local:
            throw URLError(.cannotConnectToHost)
        case .lan:
            try await Task.sleep(for: .milliseconds(10))
            return (ServerIdentity(serverId: "srv-home", fingerprint: "fp-home", name: "Home", protocolVersion: 1), 10)
        default:
            try await Task.sleep(for: .seconds(3))
            throw URLError(.timedOut)
        }
    }
    var threeEndpoints = profile
    threeEndpoints.endpoints.insert(ServerEndpoint(kind: .local, url: URL(string: "http://127.0.0.1:8800")!), at: 0)
    let start2 = ContinuousClock.now
    let resolved2 = try await EndpointRaceRouter(prober: lanWinsProber, timeout: 4.0, higherPriorityGracePeriod: 0.5).resolve(profile: threeEndpoints)
    let elapsed2 = ContinuousClock.now - start2
    #expect(resolved2.endpoint.kind == .lan)
    #expect(elapsed2 < .milliseconds(400))
}

@Test("LoftAPIClient.isGatewayRedirectResponse detects blocked 302 CF Access redirects without HTML and ignores 502 HTML")
func testGatewayRedirectResponseDetection() throws {
    let base = URL(string: "https://loft.example.com")!
    let cf302 = try #require(HTTPURLResponse(
        url: URL(string: "https://loft.example.com/api/channels/ch1/messages")!,
        statusCode: 302,
        httpVersion: nil,
        headerFields: ["Location": "https://team.cloudflareaccess.com/cdn-cgi/access/login/loft.example.com"]
    ))
    #expect(LoftAPIClient.isGatewayRedirectResponse(cf302, baseURL: base) == true)

    let html200 = try #require(HTTPURLResponse(
        url: base,
        statusCode: 200,
        httpVersion: nil,
        headerFields: ["Content-Type": "text/html; charset=utf-8"]
    ))
    #expect(LoftAPIClient.isGatewayRedirectResponse(html200, baseURL: base) == true)

    let html502 = try #require(HTTPURLResponse(
        url: base,
        statusCode: 502,
        httpVersion: nil,
        headerFields: ["Content-Type": "text/html"]
    ))
    #expect(LoftAPIClient.isGatewayRedirectResponse(html502, baseURL: base) == false)

    let sameOrigin302 = try #require(HTTPURLResponse(
        url: base,
        statusCode: 302,
        httpVersion: nil,
        headerFields: ["Location": "/dashboard"]
    ))
    #expect(LoftAPIClient.isGatewayRedirectResponse(sameOrigin302, baseURL: base) == false)
}

@Test("LoftURLBuilder.attachGatewayCookies forwards ephemeral session cookies onto wss upgrade request")
func testAttachGatewayCookiesToWebSocketRequest() throws {
    let config = URLSessionConfiguration.ephemeral
    let baseURL = URL(string: "https://agents.example.com")!
    let cookie = try #require(HTTPCookie(properties: [
        .name: "CF_Authorization",
        .value: "jwt-cookie-abc",
        .domain: "agents.example.com",
        .path: "/",
        .secure: "TRUE"
    ]))
    config.httpCookieStorage?.setCookie(cookie)
    let session = URLSession(configuration: config)
    defer { session.invalidateAndCancel() }

    var req = URLRequest(url: URL(string: "wss://agents.example.com/ws/term?id=t1")!)
    LoftURLBuilder.attachGatewayCookies(from: session, for: baseURL, to: &req)
    #expect(req.value(forHTTPHeaderField: "Cookie")?.contains("CF_Authorization=jwt-cookie-abc") == true)
}

@Test("LoftWebSocketClient parses ch-ix interaction frames and absorbs pong frames cleanly")
func testWebSocketHandlesChannelInteractionsAndPong() async throws {
    let api = LoftAPIClient(profileId: "p1", baseURL: URL(string: "http://127.0.0.1:8800")!, credentialStore: InMemoryCredentialStore())
    let ws = LoftWebSocketClient(apiClient: api)
    let stream = await ws.events()

    let pongJSON = #"{"t":"pong"}"#
    let chIxJSON = """
    {"t":"ch-ix","channelId":"ch_1","interaction":{"id":"ix_1","convKey":"ch:ch_1:bot_1","spec":{"kind":"approval","title":"Run shell"},"createdAt":1700000000000}}
    """
    await ws.handleTextFrame(Data(pongJSON.utf8))
    await ws.handleTextFrame(Data(chIxJSON.utf8))

    var receivedInteraction: InteractionRecord?
    var receivedRawPong = false
    for await event in stream {
        switch event {
        case .interactionUpdated(let record):
            receivedInteraction = record
            await ws.disconnect()
        case .rawFrame("pong", _):
            receivedRawPong = true
        default:
            break
        }
    }
    #expect(receivedRawPong == false)
    #expect(receivedInteraction?.id == "ix_1")
    #expect(receivedInteraction?.convKey == "ch:ch_1:bot_1")
}

@Test("LoftDatabase.migrateOutbox and commitProfileMerge rewrite staged attachment paths atomically")
func testDatabaseMigrateOutboxPreservesPendingEntries() async throws {
    let db = try LoftDatabase(path: ":memory:")
    let dup = ServerProfile(id: "dup-srv", name: "Local", endpoints: [ServerEndpoint(kind: .local, url: URL(string: "http://127.0.0.1:8800")!)])
    let canonical = ServerProfile(id: "main-srv", name: "Mac", endpoints: [ServerEndpoint(kind: .wan, url: URL(string: "https://mac.example.com")!)])
    try await db.upsertServerProfile(dup)
    try await db.upsertServerProfile(canonical)

    let oldPath = "/tmp/staging/dup-srv/1234-attachment.png"
    let newPath = "/tmp/staging/main-srv/1234-attachment.png"
    let entry = OutboxEntry(
        clientMsgId: "msg_keep_1",
        kind: .conv,
        serverProfileId: dup.id,
        convKey: "web:c1",
        text: "unsent message with attachment",
        localFilePaths: [oldPath],
        attachments: [OutboxAttachment(uploadId: nil, localPath: oldPath, filename: "photo.png", mimeType: "image/png")]
    )
    try await db.enqueueOutbox(entry)
    try await db.commitProfileMerge(
        canonicalProfile: canonical,
        duplicateProfileId: dup.id,
        pathRewrites: [oldPath: newPath]
    )

    let remainingProfiles = try await db.listServerProfiles()
    #expect(remainingProfiles.map(\.id) == [canonical.id])
    let migrated = try await db.pendingOutbox(serverProfileId: canonical.id)
    #expect(migrated.count == 1)
    #expect(migrated[0].clientMsgId == "msg_keep_1")
    #expect(migrated[0].localFilePaths == [newPath])
    #expect(migrated[0].attachments.first?.localPath == newPath)
}

@Test("P0-02 & P1-06: LoftEndpointConfig prevents header/URL mismatch across origin switches and TOFUTrustDelegate strips custom headers cross-origin")
func testAtomicEndpointConfigAndCustomHeaderStripping() async throws {
    let lanURL = URL(string: "http://192.168.1.10:8800/api/file?path=a.png")!
    let wanURL = URL(string: "https://loft.example.com/api/file?path=a.png")!
    let wanConfig = LoftEndpointConfig(
        baseURL: URL(string: "https://loft.example.com")!,
        gatewayHeaders: ["CF-Access-Client-Id": "id1", "CF-Access-Client-Secret": "sec1", "X-Custom-Token": "tok"],
        authorizedOrigin: "https://loft.example.com",
        version: 2
    )
    #expect(wanConfig.validatedHeaders(for: wanURL).count == 3)
    // WAN headers MUST NEVER attach to a LAN HTTP URL even if origins diverge!
    #expect(wanConfig.validatedHeaders(for: lanURL).isEmpty)

    // Atomic updateEndpoint updates baseURL and clears mismatched headers cleanly
    let client = LoftAPIClient(
        profileId: "p-atomic",
        baseURL: URL(string: "https://loft.example.com")!,
        credentialStore: InMemoryCredentialStore(),
        gatewayHeaders: ["CF-Access-Client-Id": "id1", "CF-Access-Client-Secret": "sec1"]
    )
    await client.updateBaseURL(URL(string: "http://192.168.1.10:8800")!)
    #expect(await client.currentGatewayHeaders().isEmpty)

    // TOFUTrustDelegate strips custom headers on cross-origin GET redirects
    let delegate = TOFUTrustDelegate()
    let session = URLSession(configuration: .ephemeral)
    defer { session.invalidateAndCancel() }
    var origReq = URLRequest(url: URL(string: "https://origin-a.example.com/api/me")!)
    origReq.httpMethod = "GET"
    let task = session.dataTask(with: origReq)
    var redirected = URLRequest(url: URL(string: "https://other.example.com/sso")!)
    redirected.setValue("Bearer abc", forHTTPHeaderField: "Authorization")
    redirected.setValue("secret-custom", forHTTPHeaderField: "X-Custom-Gateway-Secret")
    redirected.setValue("application/json", forHTTPHeaderField: "Accept")
    let resp = HTTPURLResponse(url: origReq.url!, statusCode: 302, httpVersion: nil, headerFields: nil)!

    let sanitized: URLRequest? = await withCheckedContinuation { cont in
        delegate.urlSession(session, task: task, willPerformHTTPRedirection: resp, newRequest: redirected) { req in
            cont.resume(returning: req)
        }
    }
    #expect(sanitized?.value(forHTTPHeaderField: "Authorization") == nil)
    #expect(sanitized?.value(forHTTPHeaderField: "X-Custom-Gateway-Secret") == nil)
    #expect(sanitized?.value(forHTTPHeaderField: "Accept") == "application/json")
}

@Test("P1-02 & P2-01: EndpointRaceRouter preserves per-endpoint TLS vs retryable diagnostics, sorts gatewayAuth by priority, and propagates cancellation")
func testEndpointRaceDiagnosticsGatewayOrderingAndCancellation() async throws {
    // 1. Self-signed LAN TLS failure + WAN 502: reports LAN host in tlsFailedHosts AND hasRetryableNonTLSFailure == true
    let mixedProber = MockProber { endpoint, _ in
        if endpoint.kind == .lan {
            throw URLError(.serverCertificateUntrusted)
        }
        throw EndpointProbeError.invalidResponse(502)
    }
    let mixedProfile = ServerProfile(
        id: "mixed",
        name: "Mixed",
        endpoints: [
            ServerEndpoint(kind: .lan, url: URL(string: "https://192.168.1.10:8800")!),
            ServerEndpoint(kind: .wan, url: URL(string: "https://mixed.example.com")!)
        ]
    )
    do {
        _ = try await EndpointRaceRouter(prober: mixedProber).resolveWithDiagnostics(profile: mixedProfile)
        Issue.record("Expected EndpointRaceFailure")
    } catch let failure as EndpointRaceFailure {
        #expect(failure.tlsFailedHosts == ["192.168.1.10"])
        #expect(failure.hasRetryableNonTLSFailure == true)
    }
    // Generic .cancelled MUST NOT be classified as a TLS certificate error
    #expect(TOFUTrustDelegate.isTLSCertificateError(URLError(.cancelled)) == false)
    #expect(TOFUTrustDelegate.isTLSCertificateError(URLError(.serverCertificateUntrusted)) == true)

    // 2. Multiple endpoints hitting gateway login deterministically prefer higher-priority endpoint
    let dualGWProber = MockProber { endpoint, _ in
        if endpoint.effectivePriority == 10 {
            try await Task.sleep(for: .milliseconds(30))
            throw EndpointProbeError.gatewayLoginRequired(URL(string: "https://primary.example.com")!)
        }
        throw EndpointProbeError.gatewayLoginRequired(URL(string: "https://secondary.example.com")!)
    }
    let dualGWProfile = ServerProfile(
        id: "gw2",
        name: "Dual GW",
        endpoints: [
            ServerEndpoint(kind: .wan, url: URL(string: "https://secondary.example.com")!, priority: 20),
            ServerEndpoint(kind: .wan, url: URL(string: "https://primary.example.com")!, priority: 10)
        ]
    )
    do {
        _ = try await EndpointRaceRouter(prober: dualGWProber).resolve(profile: dualGWProfile)
        Issue.record("Expected gatewayLoginRequired")
    } catch EndpointProbeError.gatewayLoginRequired(let url) {
        #expect(url.absoluteString == "https://primary.example.com")
    }

    // 3. Parent task cancellation propagates CancellationError instead of returning stale success
    let slowProber = MockProber { _, _ in
        try await Task.sleep(for: .seconds(2))
        return (ServerIdentity(serverId: "s", fingerprint: "f", protocolVersion: 1), 10)
    }
    let cancelTask = Task {
        try await EndpointRaceRouter(prober: slowProber, timeout: 4.0).resolve(profile: mixedProfile)
    }
    try? await Task.sleep(for: .milliseconds(30))
    cancelTask.cancel()
    do {
        _ = try await cancelTask.value
        Issue.record("Expected CancellationError")
    } catch is CancellationError {
        // Expected
    }
}

private final class MockDownloadURLProtocol: URLProtocol, @unchecked Sendable {
    nonisolated(unsafe) static var handler: ((URLRequest) throws -> (HTTPURLResponse, Data))?

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let handler = Self.handler else {
            client?.urlProtocol(self, didFailWithError: URLError(.unknown))
            return
        }
        do {
            let (resp, data) = try handler(request)
            client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: data)
            client?.urlProtocolDidFinishLoading(self)
        } catch {
            client?.urlProtocol(self, didFailWithError: error)
        }
    }

    override func stopLoading() {}
}

@Test("P0-02 & P1-08: downloadWorkspaceFile retries 401 after refresh and uses fresh atomic endpoint headers")
func testDownloadWorkspaceFileRefreshesOn401AndRespectsEndpointSwitch() async throws {
    let creds = InMemoryCredentialStore()
    let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
    try creds.saveCredentials(
        DeviceCredentials(
            deviceId: "dev_1",
            accessToken: "old_tok",
            refreshToken: "rt_1",
            expiresAt: nowMs + 600_000,
            refreshExpiresAt: nowMs + 86_400_000
        ),
        forServerProfileId: "dl-srv"
    )

    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [MockDownloadURLProtocol.self]
    let session = URLSession(configuration: config)
    defer {
        MockDownloadURLProtocol.handler = nil
        session.invalidateAndCancel()
    }

    let api = LoftAPIClient(
        profileId: "dl-srv",
        baseURL: URL(string: "http://192.168.1.50:8800")!,
        credentialStore: creds,
        gatewayHeaders: [:],
        session: session
    )

    let lock = NSLock()
    var seenRequests: [(url: String, auth: String?, cfId: String?, cfSecret: String?)] = []
    MockDownloadURLProtocol.handler = { req in
        let urlStr = req.url?.absoluteString ?? ""
        let auth = req.value(forHTTPHeaderField: "Authorization")
        let cfId = req.value(forHTTPHeaderField: "CF-Access-Client-Id")
        let cfSecret = req.value(forHTTPHeaderField: "CF-Access-Client-Secret")
        lock.withLock { seenRequests.append((urlStr, auth, cfId, cfSecret)) }

        if urlStr.contains("/api/auth/device/refresh") {
            // Simulate a concurrent failover from LAN HTTP to WAN HTTPS mid-refresh!
            let sem = DispatchSemaphore(value: 0)
            Task {
                await api.updateEndpoint(
                    baseURL: URL(string: "https://wan.example.com")!,
                    gatewayHeaders: ["CF-Access-Client-Id": "cf-id", "CF-Access-Client-Secret": "cf-sec"],
                    authorizedOrigin: "https://wan.example.com"
                )
                sem.signal()
            }
            sem.wait()
            let body = """
            {"ok":true,"deviceId":"dev_1","accessToken":"new_tok","refreshToken":"rt_2","expiresAt":\(nowMs + 3_600_000),"refreshExpiresAt":\(nowMs + 86_400_000)}
            """
            let resp = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
            return (resp, Data(body.utf8))
        }
        if auth == "Bearer old_tok" {
            let resp = HTTPURLResponse(url: req.url!, statusCode: 401, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
            return (resp, Data(#"{"error":"unauthorized"}"#.utf8))
        }
        let resp = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/pdf"])!
        return (resp, Data("%PDF-1.7".utf8))
    }

    let pdf = try await api.downloadWorkspaceFile(convKey: "web:c1", path: "docs/report.pdf")
    #expect(String(data: pdf, encoding: .utf8) == "%PDF-1.7")
    let captured = lock.withLock { seenRequests }
    #expect(captured.count == 3)
    // Attempt 1 ran against LAN HTTP with ZERO CF headers
    #expect(captured[0].url.hasPrefix("http://192.168.1.50:8800/api/conversations/web%3Ac1/workspace-file?path=docs/report.pdf"))
    #expect(captured[0].auth == "Bearer old_tok")
    #expect(captured[0].cfId == nil && captured[0].cfSecret == nil)
    // Retry ran atomically against the switched WAN HTTPS endpoint WITH WAN CF headers (never mixed!)
    #expect(captured[2].url.hasPrefix("https://wan.example.com/api/conversations/web%3Ac1/workspace-file?path=docs/report.pdf"))
    #expect(captured[2].auth == "Bearer new_tok")
    #expect(captured[2].cfId == "cf-id" && captured[2].cfSecret == "cf-sec")
}

@Test("New P0: WebSocket URL builder normalizes uppercase HTTPS schemes and never attaches HTTPS gateway headers to ws://")
func testWebSocketSchemeNormalizationAndHeaderScope() {
    for raw in ["https://loft.example.com", "HTTPS://loft.example.com", "Https://loft.example.com:8443"] {
        let base = URL(string: raw)!
        let wsURL = LoftURLBuilder.buildWebSocketURL(baseURL: base, path: "/ws")
        #expect(wsURL?.scheme == "wss")
    }
    #expect(LoftURLBuilder.buildWebSocketURL(baseURL: URL(string: "HTTP://127.0.0.1:8800")!, path: "/ws")?.scheme == "ws")
    #expect(LoftURLBuilder.buildWebSocketURL(baseURL: URL(string: "ftp://loft.example.com")!, path: "/ws") == nil)

    let wanConfig = LoftEndpointConfig(
        baseURL: URL(string: "HTTPS://loft.example.com")!,
        gatewayHeaders: ["CF-Access-Client-Id": "id1", "CF-Access-Client-Secret": "sec1"],
        authorizedOrigin: "https://loft.example.com",
        version: 1
    )
    #expect(wanConfig.validatedWebSocketHeaders(for: URL(string: "wss://loft.example.com/ws")!).count == 2)
    // Plaintext ws:// MUST NEVER receive HTTPS gateway headers even for the same host!
    #expect(wanConfig.validatedWebSocketHeaders(for: URL(string: "ws://loft.example.com/ws")!).isEmpty)
    #expect(wanConfig.validatedWebSocketHeaders(for: URL(string: "wss://evil.example.com/ws")!).isEmpty)
}

private final class MockRefreshVersionURLProtocol: URLProtocol, @unchecked Sendable {
    nonisolated(unsafe) static var handler: ((URLRequest) throws -> (HTTPURLResponse, Data))?

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let handler = Self.handler else {
            client?.urlProtocol(self, didFailWithError: URLError(.unknown))
            return
        }
        do {
            let (resp, data) = try handler(request)
            client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: data)
            client?.urlProtocolDidFinishLoading(self)
        } catch {
            client?.urlProtocol(self, didFailWithError: error)
        }
    }

    override func stopLoading() {}
}

@Test("P1-02 & P0-03 & P1-05: Mixed gateway+retryable diagnostics, strict merge rollback, and refresh login-version guard")
func testMixedGatewayDiagnosticsStrictMergeAndRefreshVersionGuard() async throws {
    // 1. Mixed WAN gatewayLoginRequired + LAN 502 preserves BOTH gatewayLoginURL AND hasRetryableNonTLSFailure
    let mixedGWProber = MockProber { endpoint, _ in
        if endpoint.kind == .wan {
            throw EndpointProbeError.gatewayLoginRequired(URL(string: "https://wan.example.com")!)
        }
        throw EndpointProbeError.invalidResponse(502)
    }
    let mixedProfile = ServerProfile(
        id: "mixed-gw",
        name: "Mixed GW",
        endpoints: [
            ServerEndpoint(kind: .lan, url: URL(string: "https://192.168.1.10:8800")!),
            ServerEndpoint(kind: .wan, url: URL(string: "https://wan.example.com")!)
        ]
    )
    do {
        _ = try await EndpointRaceRouter(prober: mixedGWProber).resolveWithDiagnostics(profile: mixedProfile)
        Issue.record("Expected EndpointRaceFailure")
    } catch let failure as EndpointRaceFailure {
        #expect(failure.gatewayLoginURL?.absoluteString == "https://wan.example.com")
        #expect(failure.hasRetryableNonTLSFailure == true)
    }

    // 2. Plain URLError(.cancelled) without an observed TLS challenge is NOT misclassified as TLS
    let cancelProber = MockProber { _, _ in throw URLError(.cancelled) }
    do {
        _ = try await EndpointRaceRouter(prober: cancelProber).resolveWithDiagnostics(profile: mixedProfile)
        Issue.record("Expected EndpointRaceFailure")
    } catch let failure as EndpointRaceFailure {
        #expect(failure.tlsFailedHosts.isEmpty)
        #expect(failure.hasRetryableNonTLSFailure == true)
    }

    // 3. commitProfileMerge with requireAllLocalPathsRewritten rolls back cleanly if an outbox path is missing from pathRewrites
    let db = try LoftDatabase(path: ":memory:")
    let canon = ServerProfile(id: "c1", serverId: "s1", name: "C", endpoints: [ServerEndpoint(kind: .wan, url: URL(string: "https://c.example.com")!)])
    let dup = ServerProfile(id: "d1", serverId: "s1", name: "D", endpoints: [ServerEndpoint(kind: .local, url: URL(string: "http://127.0.0.1:8800")!)])
    try await db.upsertServerProfile(canon)
    try await db.upsertServerProfile(dup)
    try await db.enqueueOutbox(OutboxEntry(
        clientMsgId: "m_unmigrated",
        kind: .conv,
        serverProfileId: dup.id,
        convKey: "web:c1",
        text: "late concurrent enqueue",
        localFilePaths: ["/tmp/late.png"],
        attachments: [OutboxAttachment(uploadId: nil, localPath: "/tmp/late.png", filename: "late.png", mimeType: "image/png")],
        ownerUserId: "u1"
    ))
    do {
        try await db.commitProfileMerge(canonicalProfile: canon, duplicateProfileId: dup.id, pathRewrites: [:], requireAllLocalPathsRewritten: true)
        Issue.record("Expected strict merge failure")
    } catch {
        // Rolled back: duplicate profile and its outbox row remain completely intact!
        let profiles = try await db.listServerProfiles()
        #expect(profiles.count == 2)
        let pending = try await db.pendingOutbox(serverProfileId: dup.id)
        #expect(pending.count == 1)
        #expect(pending[0].ownerUserId == "u1")
    }

    // 4. Stale refreshCredentials failing with 401 MUST NOT delete credentials replaced by a concurrent re-login
    let creds = InMemoryCredentialStore()
    let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
    try creds.saveCredentials(
        DeviceCredentials(deviceId: "dev_old", accessToken: "old_a", refreshToken: "rt_old", expiresAt: nowMs - 1000, refreshExpiresAt: nowMs + 60_000),
        forServerProfileId: "relogin-srv"
    )
    let cfg = URLSessionConfiguration.ephemeral
    cfg.protocolClasses = [MockRefreshVersionURLProtocol.self]
    let session = URLSession(configuration: cfg)
    defer {
        MockRefreshVersionURLProtocol.handler = nil
        session.invalidateAndCancel()
    }
    MockRefreshVersionURLProtocol.handler = { req in
        // While old refresh is in flight, user re-logs in as a new device session!
        try creds.saveCredentials(
            DeviceCredentials(deviceId: "dev_new", accessToken: "new_a", refreshToken: "rt_new", expiresAt: nowMs + 3_600_000, refreshExpiresAt: nowMs + 86_400_000),
            forServerProfileId: "relogin-srv"
        )
        let resp = HTTPURLResponse(url: req.url!, statusCode: 401, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
        return (resp, Data(#"{"error":"revoked"}"#.utf8))
    }
    let api = LoftAPIClient(profileId: "relogin-srv", baseURL: URL(string: "https://relogin.example.com")!, credentialStore: creds, session: session)
    _ = try? await api.recoverAfterSocketAuthFailure(failedAccessToken: "old_a")
    let surviving = try creds.loadCredentials(forServerProfileId: "relogin-srv")
    #expect(surviving?.deviceId == "dev_new")
    #expect(surviving?.accessToken == "new_a")
}
