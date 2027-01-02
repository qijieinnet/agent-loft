import Foundation
import Testing
@testable import AgentLoftMac
@testable import LoftKit

@MainActor
@Test("P0-01: FleetStore refuses unbound CF secrets and isolates Cookie storage per profile")
func fleetStoreGatewayBindingAndIsolatedCookies() async throws {
    let creds = InMemoryCredentialStore()
    let store = FleetStore(credentialStore: creds, database: try LoftDatabase(path: ":memory:"))

    let pA = ServerProfile(
        id: "srv-cookie-a",
        name: "Server A",
        endpoints: [ServerEndpoint(kind: .wan, url: URL(string: "https://loft-a.example.com")!)],
        gateway: GatewayAuthConfig(cfAccessClientId: "cf-a", allowedOrigins: ["https://loft-a.example.com"])
    )
    let pB = ServerProfile(
        id: "srv-cookie-b",
        name: "Server B",
        endpoints: [ServerEndpoint(kind: .wan, url: URL(string: "https://loft-b.example.com")!)],
        gateway: GatewayAuthConfig(cfAccessClientId: "cf-b", allowedOrigins: ["https://loft-b.example.com"])
    )

    // Missing cf-secret-origins binding MUST return nil even if cf-secret exists
    try creds.saveSecret("legacy-secret", account: "cf-secret:\(pA.id)")
    #expect(store.loadBoundCFSecret(for: pA) == nil)

    // Mismatched origin binding MUST return nil
    try creds.saveSecret("https://other.example.com", account: "cf-secret-origins:\(pA.id)")
    #expect(store.loadBoundCFSecret(for: pA) == nil)

    // Matching origin binding returns secret
    try creds.saveSecret("https://loft-a.example.com", account: "cf-secret-origins:\(pA.id)")
    #expect(store.loadBoundCFSecret(for: pA) == "legacy-secret")

    // Empty allowedOrigins refuses secret even if binding exists
    var pEmpty = pA
    pEmpty.gateway.allowedOrigins = []
    #expect(store.loadBoundCFSecret(for: pEmpty) == nil)

    // Legacy Round-4 dual-WAN SQLite config upgrade MUST refuse secret & narrow allowedOrigins to []!
    let db = try LoftDatabase(path: ":memory:")
    let legacyDual = ServerProfile(
        id: "srv-legacy-dual",
        name: "Legacy Dual WAN",
        endpoints: [
            ServerEndpoint(kind: .wan, url: URL(string: "https://s0.invalid")!, priority: 10),
            ServerEndpoint(kind: .wan, url: URL(string: "https://s2.invalid")!, priority: 20)
        ],
        gateway: GatewayAuthConfig(
            cfAccessClientId: "cf-legacy",
            allowedOrigins: ["https://s0.invalid", "https://s2.invalid"]
        )
    )
    try await db.upsertServerProfile(legacyDual)
    try creds.saveSecret("legacy-dual-sec", account: "cf-secret:\(legacyDual.id)")
    try creds.saveSecret("https://s0.invalid,https://s2.invalid", account: "cf-secret-origins:\(legacyDual.id)")

    let reloadedRaw = try await db.listServerProfiles()
    #expect(reloadedRaw.first?.gateway.allowedOrigins.count == 2)
    // Even BEFORE sanitization, loadBoundCFSecret MUST refuse legacy multi-origin config
    #expect(store.loadBoundCFSecret(for: legacyDual) == nil)

    let sanitized = await store.sanitizeLegacyProfiles(reloadedRaw, in: db)
    #expect(sanitized.first?.gateway.allowedOrigins.isEmpty == true)
    // And sanitized narrowing is persisted back into SQLite
    let reloadedAfter = try await db.listServerProfiles()
    #expect(reloadedAfter.first?.gateway.allowedOrigins.isEmpty == true)
    for ep in legacyDual.endpoints {
        #expect(sanitized[0].runtimeScopedGateway().scopedHeaders(for: ep, cfAccessClientSecret: "legacy-dual-sec").isEmpty)
    }

    // Isolated per-profile URLSession Cookie Storage (never shared across profiles or HTTPCookieStorage.shared)
    let sessA = store.sessionFor(profile: pA)
    let sessB = store.sessionFor(profile: pB)
    #expect(sessA.configuration.httpCookieStorage !== HTTPCookieStorage.shared)
    #expect(sessB.configuration.httpCookieStorage !== HTTPCookieStorage.shared)
    #expect(sessA.configuration.httpCookieStorage !== sessB.configuration.httpCookieStorage)
    sessA.invalidateAndCancel()
    sessB.invalidateAndCancel()
}

@MainActor
@Test("P0-01 & P1-08: ServerEndpointEditor authorizes ONLY primary HTTPS WAN and preserves LAN-only/Overlay-only/multi-endpoint profiles")
func serverEndpointEditorGatewayScopeAndPreservation() {
    // 1. 6-endpoint profile including TWO WAN endpoints: ONLY primary WAN gets gateway headers!
    let eps6 = [
        ServerEndpoint(id: "e0", kind: .wan, url: URL(string: "https://s0.invalid")!, label: "Primary WAN", priority: 10),
        ServerEndpoint(id: "e1", kind: .lan, url: URL(string: "http://192.168.1.10:8800")!, label: "LAN 1", priority: 5),
        ServerEndpoint(id: "e2", kind: .wan, url: URL(string: "https://s2.invalid")!, label: "Backup WAN", priority: 20),
        ServerEndpoint(id: "e3", kind: .local, url: URL(string: "http://127.0.0.1:8800")!, label: "Local", priority: 1),
        ServerEndpoint(id: "e4", kind: .lan, url: URL(string: "http://192.168.1.11:8800")!, label: "LAN 2", priority: 6),
        ServerEndpoint(id: "e5", kind: .overlay, url: URL(string: "https://100.64.0.1:8800")!, label: "Tailscale", priority: 15)
    ]
    let multiProfile = ServerProfile(id: "multi", name: "Multi", endpoints: eps6)
    let fields = ServerEndpointEditor.initialFormFields(for: multiProfile)
    #expect(fields.primaryURLText == "https://s0.invalid")
    #expect(fields.lanURLText == "http://192.168.1.10:8800")

    let edited = ServerEndpointEditor.buildEndpoints(
        primaryURLText: fields.primaryURLText,
        lanURLText: fields.lanURLText,
        existing: multiProfile
    )
    #expect(edited == eps6)

    let allowed = ServerEndpointEditor.allowedGatewayOrigins(primaryURLText: fields.primaryURLText)
    #expect(allowed == ["https://s0.invalid"])
    let gw = GatewayAuthConfig(cfAccessClientId: "cf-id", allowedOrigins: allowed)
    let headerCounts = edited.map { gw.scopedHeaders(for: $0, cfAccessClientSecret: "cf-sec").count }
    #expect(headerCounts == [2, 0, 0, 0, 0, 0])

    // 2. Pure Overlay-only profile edited without changes MUST remain [overlay] (NEVER converted to WAN!)
    let overlayEp = ServerEndpoint(id: "ov1", kind: .overlay, url: URL(string: "https://100.64.1.2:8800")!, label: "TS", priority: 12)
    let overlayProfile = ServerProfile(id: "ov", name: "Overlay Only", endpoints: [overlayEp])
    let ovFields = ServerEndpointEditor.initialFormFields(for: overlayProfile)
    #expect(ovFields.primaryURLText.isEmpty)
    #expect(ovFields.lanURLText.isEmpty)
    let ovEdited = ServerEndpointEditor.buildEndpoints(primaryURLText: ovFields.primaryURLText, lanURLText: ovFields.lanURLText, existing: overlayProfile)
    #expect(ovEdited == [overlayEp])
    #expect(ServerEndpointEditor.allowedGatewayOrigins(primaryURLText: ovFields.primaryURLText).isEmpty)

    // 3. Pure LAN-only profile edited without changes MUST remain [lan] (NEVER duplicated or converted to WAN!)
    let lanEp = ServerEndpoint(id: "l1", kind: .lan, url: URL(string: "https://192.168.8.10:8800")!, label: "Office LAN", priority: 8)
    let lanProfile = ServerProfile(id: "lan", name: "LAN Only", endpoints: [lanEp])
    let lanFields = ServerEndpointEditor.initialFormFields(for: lanProfile)
    #expect(lanFields.primaryURLText.isEmpty)
    #expect(lanFields.lanURLText == "https://192.168.8.10:8800")
    let lanEdited = ServerEndpointEditor.buildEndpoints(primaryURLText: lanFields.primaryURLText, lanURLText: lanFields.lanURLText, existing: lanProfile)
    #expect(lanEdited == [lanEp])
    #expect(ServerEndpointEditor.allowedGatewayOrigins(primaryURLText: lanFields.primaryURLText).isEmpty)
}

@MainActor
@Test("Window-close memory trimming evicts inactive caches while preserving open tabs, and ProcessMetrics samples live RSS")
func backgroundMemoryTrimAndProcessMetrics() throws {
    let store = FleetStore(credentialStore: InMemoryCredentialStore(), database: try LoftDatabase(path: ":memory:"))
    store.openTabs = [
        .conversation(serverProfileId: "s1", convKey: "web:open"),
        .channel(serverProfileId: "s1", channelId: "ch_open")
    ]
    store.messagesByConv["s1::web:open"] = [ChatMessage(id: "m1", convKey: "web:open", seq: 1, role: .user, text: "keep", ts: 1)]
    store.messagesByConv["s1::web:closed"] = [ChatMessage(id: "m2", convKey: "web:closed", seq: 1, role: .user, text: "evict", ts: 2)]
    let openBucket = store.channelMessageBucketKey(serverProfileId: "s1", channelId: "ch_open", topicId: nil)
    let closedBucket = store.channelMessageBucketKey(serverProfileId: "s1", channelId: "ch_closed", topicId: nil)
    store.channelMessagesById[openBucket] = []
    store.channelMessagesById[closedBucket] = []

    let freed = store.trimMemoryForBackgroundWindow()
    #expect(freed == 2)
    #expect(store.messagesByConv["s1::web:open"] != nil)
    #expect(store.messagesByConv["s1::web:closed"] == nil)
    #expect(store.channelMessagesById[openBucket] != nil)
    #expect(store.channelMessagesById[closedBucket] == nil)

    let metrics = store.sampleResourceMetrics()
    #expect(metrics.residentMemoryMB > 0)
    #expect(metrics.threadCount > 0)
}

@MainActor
@Test("P1-03: FleetStore preserves drafts when SQLite fails, surfaces group expired outbox, and refuses partial missing attachments")
func fleetStoreOutboxIntegrityAndDraftProtection() async throws {
    // 1. Nil DB simulates write failure: drafts & staged uploads must remain untouched
    let nilStore = FleetStore(credentialStore: InMemoryCredentialStore(), database: nil)
    let conv = ConversationSummary(serverProfileId: "srv1", key: "web:c1", title: "Test")
    nilStore.conversations = [conv]
    nilStore.draftTextByConv[conv.id] = "important unsent draft"
    nilStore.quoteByConv[conv.id] = ChatMessage(id: "m0", convKey: "web:c1", seq: 1, role: .assistant, text: "quoted", ts: 1000)
    nilStore.stagedUploadsByConv[conv.id] = [StagedUpload(id: "up1", name: "a.png", kind: "image", size: 123)]

    let ok = await nilStore.sendDraft(for: conv)
    #expect(ok == false)
    #expect(nilStore.draftTextByConv[conv.id] == "important unsent draft")
    #expect(nilStore.quoteByConv[conv.id]?.id == "m0")
    #expect(nilStore.stagedUploadsByConv[conv.id]?.count == 1)
    #expect((nilStore.messagesByConv[conv.id] ?? []).isEmpty)
    #expect(nilStore.lastActionError != nil)

    let chOk = await nilStore.sendChannelMessage(
        serverProfileId: "srv1",
        channelId: "ch_1",
        text: "channel draft",
        topicId: nil,
        targetBotIds: []
    )
    #expect(chOk == false)

    // 2. Group expired outbox MUST be exposed via outboxForChannel
    let db = try LoftDatabase(path: ":memory:")
    let store = FleetStore(credentialStore: InMemoryCredentialStore(), database: db)
    let oldTs = Int64(Date().timeIntervalSince1970 * 1000) - (25 * 60 * 60 * 1000)
    let expiredChannelEntry = OutboxEntry(
        clientMsgId: "chmsg_expired_1",
        kind: .channel,
        serverProfileId: "srv1",
        convKey: "ch_1",
        text: "old channel msg",
        topicId: nil,
        createdAt: oldTs
    )
    try await db.enqueueOutbox(expiredChannelEntry)
    await store.flushOutbox(forServerProfileId: "srv1")
    let visibleGroupOutbox = store.outboxForChannel(serverProfileId: "srv1", channelId: "ch_1", topicId: nil)
    #expect(visibleGroupOutbox.count == 1)
    #expect(visibleGroupOutbox[0].isPastIdempotencyWindow == true)

    // 3. Partial missing attachment (2 expected, only 1 local file exists) MUST NOT send or remove from outbox!
    let tmpFile = FileManager.default.temporaryDirectory.appendingPathComponent("loft-att-ok-\(UUID().uuidString).txt")
    try Data("hello".utf8).write(to: tmpFile)
    defer { try? FileManager.default.removeItem(at: tmpFile) }

    let partialEntry = OutboxEntry(
        clientMsgId: "msg_partial_att_1",
        kind: .conv,
        serverProfileId: "srv1",
        convKey: "web:c1",
        text: "two attachments",
        uploadIds: [],
        localFilePaths: [tmpFile.path],
        attachments: [
            OutboxAttachment(uploadId: nil, localPath: tmpFile.path, filename: "ok.txt"),
            OutboxAttachment(uploadId: nil, localPath: "/nonexistent/missing-file.txt", filename: "missing.txt")
        ]
    )
    try await db.enqueueOutbox(partialEntry)
    await store.flushOutbox(forServerProfileId: "srv1")
    let stillQueued = try await db.pendingOutbox(serverProfileId: "srv1")
    let foundPartial = stillQueued.first(where: { $0.clientMsgId == "msg_partial_att_1" })
    #expect(foundPartial != nil)
    #expect(foundPartial?.lastError?.contains("附件") == true)
}

@MainActor
@Test("P1-06: FleetStore.removeServer purges memory dicts, Keychain secrets, SQLite cache, AND managed staging files")
func fleetStoreRemoveServerPurgesAllStateAndStagingFiles() async throws {
    let creds = InMemoryCredentialStore()
    let db = try LoftDatabase(path: ":memory:")
    let store = FleetStore(credentialStore: creds, database: db)

    let profile = ServerProfile(
        id: "srv-remove-\(UUID().uuidString.prefix(8))",
        name: "Temp Server",
        endpoints: [ServerEndpoint(kind: .local, url: URL(string: "http://127.0.0.1:19999")!)]
    )
    try await db.upsertServerProfile(profile)
    try creds.saveSecret("cf-secret-val", account: "cf-secret:\(profile.id)")
    try creds.saveSecret("https://loft.example.com", account: "cf-secret-origins:\(profile.id)")

    // Create a real managed staging file for this server inside staging/<profile.id>/
    let stagingRoot = try #require(FleetStore.stagingRootDirectory())
    let srvStagingDir = stagingRoot.appendingPathComponent(profile.id, isDirectory: true)
    try FileManager.default.createDirectory(at: srvStagingDir, withIntermediateDirectories: true)
    let stagedFile = srvStagingDir.appendingPathComponent("secret-upload.txt")
    try Data("sensitive attachment".utf8).write(to: stagedFile)
    #expect(FileManager.default.fileExists(atPath: stagedFile.path))

    let outboxWithStaging = OutboxEntry(
        clientMsgId: "msg_staged_rm",
        kind: .conv,
        serverProfileId: profile.id,
        convKey: "web:c1",
        text: "with file",
        localFilePaths: [stagedFile.path],
        attachments: [OutboxAttachment(uploadId: nil, localPath: stagedFile.path, filename: "secret-upload.txt")]
    )
    try await db.enqueueOutbox(outboxWithStaging)

    store.profiles = [profile]
    let chBucket = store.channelMessageBucketKey(serverProfileId: profile.id, channelId: "ch_1", topicId: nil)
    store.draftTextByChannelBucket[chBucket] = "leftover channel draft"
    store.quoteByChannelBucket[chBucket] = ChannelMessage(
        id: "cm1", channelId: "ch_1", seq: 1, authorKind: "user", authorId: "u1", authorName: "u", text: "q", createdAt: 100
    )
    store.mentionedBotIdsByChannelBucket[chBucket] = ["bot_1"]
    store.channelTopicIdByKey["\(profile.id)::ch::ch_1"] = "read_1"
    store.channelScheduleById["\(profile.id)::ch::ch_1"] = []
    store.devicesByServer[profile.id] = []
    store.modelsByConv["\(profile.id)::web:c1"] = try JSONDecoder().decode(ConversationModelsResponse.self, from: Data(#"{"models":[]}"#.utf8))
    store.liveStatusByConv["\(profile.id)::web:c1"] = "running"

    await store.removeServer(profile)

    #expect(store.profiles.isEmpty)
    #expect(store.draftTextByChannelBucket[chBucket] == nil)
    #expect(store.quoteByChannelBucket[chBucket] == nil)
    #expect(store.mentionedBotIdsByChannelBucket[chBucket] == nil)
    #expect(store.channelTopicIdByKey["\(profile.id)::ch::ch_1"] == nil)
    #expect(store.channelScheduleById["\(profile.id)::ch::ch_1"] == nil)
    #expect(store.devicesByServer[profile.id] == nil)
    #expect(store.modelsByConv["\(profile.id)::web:c1"] == nil)
    #expect(store.liveStatusByConv["\(profile.id)::web:c1"] == nil)
    #expect((try? creds.loadSecret(account: "cf-secret:\(profile.id)")) == nil)
    #expect((try? creds.loadSecret(account: "cf-secret-origins:\(profile.id)")) == nil)
    #expect(try await db.listServerProfiles().isEmpty)
    // Managed staging file MUST be deleted on removeServer (fixes P1-06)
    #expect(!FileManager.default.fileExists(atPath: stagedFile.path))
}

@MainActor
@Test("Live FleetStore E2E: auto-reconnect, 5005-msg pagination, group in-place reconnect recovery, and strict stopConversation")
func liveFleetStoreEndToEnd() async throws {
    let env = ProcessInfo.processInfo.environment
    guard let rawURL = env["LOFT_LIVE_TEST_URL"], let baseURL = URL(string: rawURL),
          let password = env["LOFT_LIVE_TEST_PASSWORD"] else {
        return
    }

    let creds = InMemoryCredentialStore()
    let db = try LoftDatabase(path: ":memory:")
    let store = FleetStore(credentialStore: creds, database: db, reconnectBaseDelaySeconds: 0.05)

    // 1. Add & connect server -> must reach .connected via actual WS hello
    try await store.addOrUpdateServer(
        name: "Live Store",
        icon: "💻",
        endpoints: [ServerEndpoint(kind: .local, url: baseURL)],
        identity: nil,
        cfAccessClientId: nil,
        cfAccessClientSecret: nil,
        allowedGatewayOrigins: [],
        allowInsecureRemoteHTTP: false,
        username: env["LOFT_LIVE_TEST_USER"],
        password: password
    )

    let profile = try #require(store.profiles.first)
    for _ in 0..<60 {
        if case .connected = store.statuses[profile.id] { break }
        try? await Task.sleep(for: .milliseconds(50))
    }
    guard case .connected = store.statuses[profile.id] else {
        Issue.record("Expected initial .connected, got \(String(describing: store.statuses[profile.id]))")
        return
    }

    // 2. P1-04: 5,005 message sync MUST NOT truncate at 5,000!
    if let bulkKey = env["LOFT_LIVE_TEST_BULK_CONV_KEY"] {
        await store.syncConversationDelta(serverProfileId: profile.id, convKey: bulkKey)
        let synced = store.messagesByConv["\(profile.id)::\(bulkKey)"] ?? []
        #expect(synced.count >= 5005)
    }

    // 3. P1-04: Group in-place update recovery on reconnect!
    // Server has seq 1 (main) and seq 3 (updated in-place to "FINAL-INPLACE-BODY", status "completed") + seq 4 ("NEXT-AFTER-FINAL")
    if let channelId = env["LOFT_LIVE_TEST_CHANNEL_ID"],
       let inplaceMsgId = env["LOFT_LIVE_TEST_INPLACE_MSG_ID"],
       let inplaceSeqStr = env["LOFT_LIVE_TEST_INPLACE_SEQ"],
       let inplaceSeq = Int64(inplaceSeqStr) {
        let bucket = store.channelMessageBucketKey(serverProfileId: profile.id, channelId: channelId, topicId: nil)
        // Simulate stale local streaming state before reconnect
        store.channelMessagesById[bucket] = [
            ChannelMessage(
                id: inplaceMsgId,
                channelId: channelId,
                seq: inplaceSeq,
                authorKind: "bot",
                authorId: "bot_1",
                authorName: "Bot",
                text: "STALE-BOUND",
                status: "streaming",
                topicId: nil,
                createdAt: 1700000000000,
                isStreaming: true
            )
        ]
        await store.syncChannelDelta(serverProfileId: profile.id, channelId: channelId, topicId: nil, refreshRecentTail: true)
        let syncedMsgs = store.channelMessagesById[bucket] ?? []
        let updated = syncedMsgs.first(where: { $0.id == inplaceMsgId })
        #expect(updated?.text == "FINAL-INPLACE-BODY")
        #expect(updated?.isStreaming == false)
        #expect(syncedMsgs.contains(where: { $0.text == "NEXT-AFTER-FINAL" }))
    }

    // 4. P2-02: Start a real slow turn and verify stopConversation with real expectedTurnId
    try await store.createAndOpenConversation(serverProfileId: profile.id, agent: "claude", cwd: "demo-repo", worktree: false)
    let activeConv = try #require(store.activeConversation)
    store.draftTextByConv[activeConv.id] = "SLOW_TURN"
    let sent = await store.sendDraft(for: activeConv)
    #expect(sent == true)

    try? await Task.sleep(for: .milliseconds(150))
    store.lastActionError = nil
    await store.stopConversation(activeConv)
    #expect(store.lastActionError == nil)

    // 5. P1-02: Refresh token rotation -> WS 4401 -> FleetStore auto-recovers to .connected
    let api = LoftAPIClient(profileId: profile.id, baseURL: baseURL, credentialStore: creds)
    let oldCreds = try #require(try creds.loadCredentials(forServerProfileId: profile.id))
    _ = try await api.recoverAfterSocketAuthFailure(failedAccessToken: oldCreds.accessToken)

    var recovered = false
    for _ in 0..<80 {
        try? await Task.sleep(for: .milliseconds(50))
        if case .connected = store.statuses[profile.id] {
            let latestCreds = try? creds.loadCredentials(forServerProfileId: profile.id)
            if latestCreds?.accessToken != oldCreds.accessToken {
                recovered = true
                break
            }
        }
    }
    #expect(recovered == true)

    // 6. P1-02: Auto-reconnect from unreachable endpoint swapped to reachable MUST NOT self-cancel
    let deadPort = URL(string: "http://127.0.0.1:1")!
    var failingProfile = profile
    failingProfile.endpoints = [ServerEndpoint(kind: .local, url: deadPort)]
    store.profiles[0] = failingProfile
    await store.connectServer(failingProfile)
    if case .error = store.statuses[profile.id] {
        store.profiles[0] = profile
        var autoReconnected = false
        for _ in 0..<60 {
            try? await Task.sleep(for: .milliseconds(50))
            if case .connected = store.statuses[profile.id] {
                autoReconnected = true
                break
            }
        }
        #expect(autoReconnected == true)
    } else {
        Issue.record("Expected .error status on unreachable port, got \(String(describing: store.statuses[profile.id]))")
    }

    await store.removeServer(profile)
}

@MainActor
@Test("LegacyDesktopImporter parses Electron config, classifies endpoints, converts SHA-256 cert pins, and deduplicates")
func legacyDesktopImporterParsingAndImport() async throws {
    // 32-byte deterministic fingerprint -> base64 for Electron's `sha256/<base64>` format
    let rawBytes = Data((0..<32).map { UInt8($0) })
    let expectedHex = rawBytes.map { String(format: "%02x", $0) }.joined()
    let electronFP = "sha256/\(rawBytes.base64EncodedString())"
    let colonHexFP = stride(from: 0, to: expectedHex.count, by: 2).map { i -> String in
        let start = expectedHex.index(expectedHex.startIndex, offsetBy: i)
        let end = expectedHex.index(start, offsetBy: 2)
        return String(expectedHex[start..<end]).uppercased()
    }.joined(separator: ":")

    let json = """
    {
      "servers": [
        { "id": "s1", "name": "本机", "url": "http://127.0.0.1:8800", "icon": "💻" },
        { "id": "s2", "name": "家庭 NAS", "url": "http://192.168.8.10:8800", "icon": "🏠" },
        { "id": "s3", "name": "Tailscale", "url": "https://100.64.2.5:8800", "certFingerprint": "\(electronFP)" },
        { "id": "s4", "name": "公网主机", "url": "https://loft.example.com", "icon": "☁️", "certFingerprint": "\(colonHexFP)", "serviceToken": { "clientId": "cf-id-123", "secret": "encrypted-base64" } },
        { "id": "s4-dup", "name": "重复项", "url": "https://loft.example.com:443" },
        { "id": "s5", "name": "损坏指纹", "url": "https://badpin.example.com", "certFingerprint": "not-a-valid-fingerprint" }
      ],
      "prefs": { "localWithDesktop": true }
    }
    """
    let tempDir = FileManager.default.temporaryDirectory.appendingPathComponent("legacy-import-test-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: tempDir) }
    let configURL = tempDir.appendingPathComponent("config.json")
    try Data(json.utf8).write(to: configURL)

    // Pre-existing local profile should be marked alreadyExists = true
    let existingLocal = ServerProfile(
        id: "local-default",
        name: "本机",
        icon: "💻",
        endpoints: [ServerEndpoint(kind: .local, url: URL(string: "http://127.0.0.1:8800")!)]
    )

    let plan = try #require(LegacyDesktopImporter.inspect(existingProfiles: [existingLocal], configURL: configURL))
    #expect(plan.legacyLocalWithDesktop == true)
    #expect(plan.candidates.count == 5) // s4-dup deduplicated
    #expect(plan.importableCandidates.count == 4)

    let c1 = try #require(plan.candidates.first(where: { $0.legacyId == "s1" }))
    #expect(c1.endpointKind == .local)
    #expect(c1.alreadyExists == true)

    let c2 = try #require(plan.candidates.first(where: { $0.legacyId == "s2" }))
    #expect(c2.endpointKind == .lan)
    #expect(c2.allowInsecureRemoteHTTP == true)
    #expect(c2.alreadyExists == false)

    let c3 = try #require(plan.candidates.first(where: { $0.legacyId == "s3" }))
    #expect(c3.endpointKind == .overlay)
    #expect(c3.normalizedCertSHA256 == expectedHex)

    let c4 = try #require(plan.candidates.first(where: { $0.legacyId == "s4" }))
    #expect(c4.endpointKind == .wan)
    #expect(c4.normalizedCertSHA256 == expectedHex)
    #expect(c4.cfAccessClientId == "cf-id-123")
    #expect(c4.requiresCFSecretReentry == true)
    let p4 = c4.toServerProfile()
    #expect(p4.trustedTLSCertFingerprints["loft.example.com"] == expectedHex)
    // Security P0-01: imported CF Client ID must keep allowedOrigins empty until secret is re-entered
    #expect(p4.gateway.allowedOrigins.isEmpty)

    let c5 = try #require(plan.candidates.first(where: { $0.legacyId == "s5" }))
    #expect(c5.normalizedCertSHA256 == nil)

    // Verify FleetStore.importLegacyDesktopServers persists to SQLite and marks candidates as alreadyExists
    let db = try LoftDatabase(path: ":memory:")
    let creds = InMemoryCredentialStore()
    let store = FleetStore(credentialStore: creds, database: db)
    store.profiles = [existingLocal]
    try await db.upsertServerProfile(existingLocal)

    let importedCount = await store.importLegacyDesktopServers([c2, c4], syncDesktopOnlyPref: false, configURL: configURL)
    #expect(importedCount == 2)
    #expect(store.profiles.count == 3)
    let persisted = try await db.listServerProfiles()
    #expect(persisted.count == 3)
    #expect(store.legacyImportPlan?.importableCandidates.count == 2) // c3 & c5 remain
}

@Test("LocalServerManager install script, shell quoting, port and setup token readers")
func localServerManagerHelpers() throws {
    let script = LocalServerManager.buildInstallScript()
    #expect(script.contains("npm install -g --prefix \"$INSTALL_PREFIX\" agent-loft"))
    #expect(script.contains("\"$INSTALL_PREFIX/bin/agent-loft\" service install"))
    #expect(script.contains("brew install node"))

    let tracked = LocalServerManager.buildTrackedScript(resultFilePath: "/tmp/a b/it's/result", script: "echo ok")
    #expect(tracked.contains("trap "))
    #expect(tracked.contains("EXIT"))
    #expect(tracked.contains("echo ok"))
    #expect(LocalServerManager.shellQuote("a'b") == "'a'\\''b'")

    let home = FileManager.default.temporaryDirectory.appendingPathComponent("loft-home-test-\(UUID().uuidString)", isDirectory: true)
    let dataDir = home.appendingPathComponent("data", isDirectory: true)
    try FileManager.default.createDirectory(at: dataDir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: home) }

    #expect(LocalServerManager.configuredPort(serverHome: home.path) == 8800)
    #expect(LocalServerManager.readSetupToken(serverHome: home.path) == nil)

    try Data("{\"web\":{\"port\":9911}}".utf8).write(to: home.appendingPathComponent("config.json"))
    try Data("  setup-token-abc123 \n".utf8).write(to: dataDir.appendingPathComponent("web-setup-token"))

    #expect(LocalServerManager.configuredPort(serverHome: home.path) == 9911)
    #expect(LocalServerManager.readSetupToken(serverHome: home.path) == "setup-token-abc123")
    #expect(LocalServerManager.buildUpgradeScript().contains("agent-loft@latest"))
}

@MainActor
@Test("Gateway cookies persist per server in Keychain, restore into isolated URLSession, and clear on removeServer")
func gatewayCookiePersistenceAndIsolation() async throws {
    let creds = InMemoryCredentialStore()
    let db = try LoftDatabase(path: ":memory:")
    let store = FleetStore(credentialStore: creds, database: db)

    let profile = ServerProfile(
        id: "srv-cf-mac",
        serverId: "legacy:agents-m.fewero.com",
        trustedFingerprint: "legacy-unverified",
        name: "Mac",
        endpoints: [ServerEndpoint(kind: .wan, url: URL(string: "https://agents-m.fewero.com")!)]
    )
    try await db.upsertServerProfile(profile)

    // sanitizeLegacyProfiles must strip stale `legacy:` serverId so upgraded v0.2.273+ servers never hit identity mismatch
    let sanitized = await store.sanitizeLegacyProfiles([profile], in: db)
    #expect(sanitized.first?.serverId == nil)
    #expect(sanitized.first?.trustedFingerprint == nil)

    let cfCookie = try #require(HTTPCookie(properties: [
        .name: "CF_Authorization",
        .value: "jwt-token-xyz",
        .domain: "agents-m.fewero.com",
        .path: "/",
        .secure: "TRUE",
        .expires: Date().addingTimeInterval(3600)
    ]))
    let expiredCookie = try #require(HTTPCookie(properties: [
        .name: "CF_Expired",
        .value: "old",
        .domain: "agents-m.fewero.com",
        .path: "/",
        .secure: "TRUE",
        .expires: Date().addingTimeInterval(-60)
    ]))

    store.persistGatewayCookies([cfCookie, expiredCookie], forProfileId: profile.id)
    let session = store.sessionFor(profile: sanitized[0])
    let restored = session.configuration.httpCookieStorage?.cookies(for: URL(string: "https://agents-m.fewero.com/api/me")!) ?? []
    #expect(restored.contains(where: { $0.name == "CF_Authorization" && $0.value == "jwt-token-xyz" }))
    #expect(!restored.contains(where: { $0.name == "CF_Expired" }))

    store.profiles = sanitized
    await store.removeServer(sanitized[0])
    #expect((try? creds.loadSecret(account: "gateway-cookies:\(profile.id)")) == nil)
}

@MainActor
@Test("Web-faithful sidebar: same-server deduplication, Channel displayTitle/subtitle, Bot/Channel mixed order, fork forest, and non-Bot filtering")
func webFaithfulSidebarLogicAndServerDedup() async throws {
    // 1. ChannelSummary must display `name` as primary title and `title` as secondary subtitle
    let chJSON = """
    {"id":"ch_1","name":"Agent Loft","title":"开发群","icon":"#","color":"#3b82f6"}
    """
    let ch = try JSONDecoder().decode(ChannelSummary.self, from: Data(chJSON.utf8))
    #expect(ch.displayTitle == "Agent Loft")
    #expect(ch.displaySubtitle == "开发群")

    // 2. BotSummary honors real avatar (emoji or data:image/) before falling back to 🤖
    let botEmojiJSON = """
    {"id":"b1","name":"莫斯","avatar":"🧠","description":"架构师"}
    """
    let botImgJSON = """
    {"id":"b2","name":"马文","avatar":"data:image/png;base64,iVBORw0KGgo="}
    """
    let b1 = try JSONDecoder().decode(BotSummary.self, from: Data(botEmojiJSON.utf8))
    let b2 = try JSONDecoder().decode(BotSummary.self, from: Data(botImgJSON.utf8))
    #expect(b1.displayEmoji == "🧠")
    #expect(!b1.isImageAvatar)
    #expect(b2.isImageAvatar)

    // 3. Mixed Bot + Channel ordering respects `botItemOrder`
    let merged = SidebarLayoutHelper.mergeBotsAndChannels(
        serverProfileId: "srv1",
        bots: [b1, b2],
        channels: [ch],
        order: ["channel:ch_1", "bot:b2"]
    )
    #expect(merged.map(\.orderKey) == ["channel:ch_1", "bot:b2", "bot:b1"])

    // 4. Fork forest nests children under parent and sorts by latest subtree activity
    let rootOld = ConversationSummary(serverProfileId: "srv1", key: "c1", title: "Root 1", updatedAt: 100)
    let childFresh = ConversationSummary(serverProfileId: "srv1", key: "c2", title: "Fork of Root 1", forkOf: "c1", updatedAt: 500)
    let rootMid = ConversationSummary(serverProfileId: "srv1", key: "c3", title: "Root 2", updatedAt: 300)
    let forest = SidebarLayoutHelper.buildForkForest([rootOld, childFresh, rootMid])
    #expect(forest.map(\.conv.key) == ["c1", "c3"])
    #expect(forest[0].children.map(\.conv.key) == ["c2"])

    // 5. Same-server deduplication fuses `本机` + `Mac` with identical serverId into one multi-endpoint profile
    let creds = InMemoryCredentialStore()
    let db = try LoftDatabase(path: ":memory:")
    let store = FleetStore(credentialStore: creds, database: db)
    let localP = ServerProfile(
        id: "local-default",
        serverId: "srv_shared_mac",
        name: "本机",
        icon: "💻",
        endpoints: [ServerEndpoint(kind: .local, url: URL(string: "http://127.0.0.1:8800")!)]
    )
    let wanP = ServerProfile(
        id: "legacy_mac",
        serverId: "srv_shared_mac",
        name: "Mac",
        icon: "🖥️",
        endpoints: [ServerEndpoint(kind: .wan, url: URL(string: "https://agents-m.example.com")!)]
    )
    store.profiles = [localP, wanP]
    try await db.upsertServerProfile(localP)
    try await db.upsertServerProfile(wanP)
    try creds.saveCredentials(
        DeviceCredentials(deviceId: "d1", accessToken: "a1", refreshToken: "r1", expiresAt: 9999999999999, refreshExpiresAt: 9999999999999),
        forServerProfileId: localP.id
    )
    store.openTabs = [
        .channel(serverProfileId: localP.id, channelId: "ch_1"),
        .channel(serverProfileId: wanP.id, channelId: "ch_1")
    ]

    let didMerge = await store.mergeDuplicateProfilesByServerId()
    #expect(didMerge == true)
    #expect(store.profiles.count == 1)
    #expect(store.profiles[0].id == wanP.id)
    #expect(store.profiles[0].name == "Mac")
    #expect(store.profiles[0].endpoints.map(\.kind) == [.local, .wan])
    #expect((try? creds.loadCredentials(forServerProfileId: wanP.id))?.accessToken == "a1")
    #expect(store.openTabs.count == 1)

    // 6. webConversations excludes Bot DMs and IM channels
    store.conversations = [
        ConversationSummary(serverProfileId: wanP.id, key: "w1", title: "Project chat", cwd: "/repo/a", channel: "web", updatedAt: 200),
        ConversationSummary(serverProfileId: wanP.id, key: "b1", title: "莫斯", cwd: "/repo/a", botId: "bot_1", channel: "web", updatedAt: 300),
        ConversationSummary(serverProfileId: wanP.id, key: "f1", title: "Feishu", channel: "feishu", channelId: "fb_1", updatedAt: 400)
    ]
    #expect(store.webConversations().map(\.key) == ["w1"])
}

@Test("Channel streaming merge never wipes rendered text or steps on placeholder sync and preserves completion")
@MainActor
func channelStreamingMergeProtectsLiveContent() {
    let localStreaming = ChannelMessage(
        id: "chm_1",
        channelId: "ch_1",
        seq: 10,
        authorKind: "bot",
        authorId: "bot_1",
        authorName: "莫斯",
        text: "排查完代码，原因非常明确...",
        steps: [
            ChannelMessageStep(kind: "tool", text: "grep"),
            ChannelMessageStep(kind: "tool", text: "swift test")
        ],
        status: "streaming",
        replyToId: "chm_user_1",
        createdAt: 1000,
        isStreaming: true
    )

    // 1. Empty SQLite placeholder from sync or out-of-order ch-msg MUST NOT wipe local streamed text/steps
    let emptyPlaceholder = ChannelMessage(
        id: "chm_1",
        channelId: "ch_1",
        seq: 10,
        authorKind: "bot",
        authorId: "bot_1",
        authorName: "莫斯",
        text: "",
        steps: [],
        status: "streaming",
        replyToId: "chm_user_1",
        createdAt: 1000,
        isStreaming: true
    )
    let afterPlaceholder = FleetStore.mergeChannelMessage(existing: localStreaming, incoming: emptyPlaceholder)
    #expect(afterPlaceholder.text == localStreaming.text)
    #expect(afterPlaceholder.steps.count == 2)
    #expect(afterPlaceholder.isStreaming == true)

    // 2. Server live overlay with MORE text/steps advances local state cleanly
    let richerLive = ChannelMessage(
        id: "chm_1",
        channelId: "ch_1",
        seq: 10,
        authorKind: "bot",
        authorId: "bot_1",
        authorName: "莫斯",
        text: "排查完代码，原因非常明确...\n修复方案如下",
        steps: [
            ChannelMessageStep(kind: "tool", text: "grep"),
            ChannelMessageStep(kind: "tool", text: "swift test"),
            ChannelMessageStep(kind: "tool", text: "git push")
        ],
        status: "streaming",
        replyToId: "chm_user_1",
        createdAt: 1000,
        isStreaming: true
    )
    let afterRicher = FleetStore.mergeChannelMessage(existing: afterPlaceholder, incoming: richerLive)
    #expect(afterRicher.text == richerLive.text)
    #expect(afterRicher.steps.count == 3)

    // 3. Terminal `completed` snapshot replaces streaming state cleanly
    let completed = ChannelMessage(
        id: "chm_1",
        channelId: "ch_1",
        seq: 10,
        authorKind: "bot",
        authorId: "bot_1",
        authorName: "莫斯",
        text: "最终完整答复",
        steps: richerLive.steps,
        status: "completed",
        replyToId: "chm_user_1",
        createdAt: 1000,
        isStreaming: false
    )
    let afterCompleted = FleetStore.mergeChannelMessage(existing: afterRicher, incoming: completed)
    #expect(afterCompleted.status == "completed")
    #expect(afterCompleted.text == "最终完整答复")
    #expect(afterCompleted.isStreaming == false)

    // 4. Stale streaming frame arriving late MUST NEVER regress a completed message back to streaming
    let regressed = FleetStore.mergeChannelMessage(existing: afterCompleted, incoming: emptyPlaceholder)
    #expect(regressed.status == "completed")
    #expect(regressed.text == "最终完整答复")
}

@MainActor
@Test("P0-01: ServerEndpointEditor refuses reusing stored CF secret when WAN domain or Client ID changes")
func mergedLocalAndWANProfileEditingPreservesGatewayAuth() throws {
    // After mergeDuplicateProfilesByServerId sorts by effectivePriority, .local (0) precedes .wan (30).
    let localEp = ServerEndpoint(id: "loc", kind: .local, url: URL(string: "http://127.0.0.1:8800")!)
    let wanEp = ServerEndpoint(id: "wan", kind: .wan, url: URL(string: "https://agents-m.example.com")!)
    let mergedProfile = ServerProfile(
        id: "mac-merged",
        serverId: "srv_mac",
        name: "Mac",
        endpoints: [localEp, wanEp],
        gateway: GatewayAuthConfig(cfAccessClientId: "cf-mac", allowedOrigins: ["https://agents-m.example.com"])
    )

    let fields = ServerEndpointEditor.initialFormFields(for: mergedProfile)
    #expect(fields.primaryURLText == "https://agents-m.example.com")
    #expect(fields.lanURLText.isEmpty)

    let rebuilt = ServerEndpointEditor.buildEndpoints(
        primaryURLText: fields.primaryURLText,
        lanURLText: fields.lanURLText,
        existing: mergedProfile
    )
    #expect(rebuilt == [localEp, wanEp])
    #expect(ServerEndpointEditor.allowedGatewayOrigins(primaryURLText: fields.primaryURLText) == ["https://agents-m.example.com"])

    // Same origin + same clientId -> may reuse stored CF secret during edit probe
    #expect(ServerEndpointEditor.canReuseStoredCFSecret(
        existing: mergedProfile,
        candidatePrimaryURLText: "https://agents-m.example.com",
        candidateClientId: "cf-mac"
    ) == true)

    // Changed WAN domain with blank secret -> MUST NOT reuse stored CF secret (prevents cross-domain leak!)
    #expect(ServerEndpointEditor.canReuseStoredCFSecret(
        existing: mergedProfile,
        candidatePrimaryURLText: "https://evil-or-new.example.com",
        candidateClientId: "cf-mac"
    ) == false)

    // Changed Client ID -> MUST NOT reuse stored CF secret
    #expect(ServerEndpointEditor.canReuseStoredCFSecret(
        existing: mergedProfile,
        candidatePrimaryURLText: "https://agents-m.example.com",
        candidateClientId: "cf-other"
    ) == false)

    // Save/reconnect Keychain binding also enforces BOTH origin AND clientId (fixes P0-01 reconnect gap)
    let creds = InMemoryCredentialStore()
    let store = FleetStore(credentialStore: creds)
    try creds.saveSecret("bound-sec", account: "cf-secret:\(mergedProfile.id)")
    try creds.saveSecret("https://agents-m.example.com", account: "cf-secret-origins:\(mergedProfile.id)")
    try creds.saveSecret("cf-mac", account: "cf-secret-client-id:\(mergedProfile.id)")
    #expect(store.loadBoundCFSecret(for: mergedProfile) == "bound-sec")
    var changedIdProfile = mergedProfile
    changedIdProfile.gateway.cfAccessClientId = "cf-other"
    #expect(store.loadBoundCFSecret(for: changedIdProfile) == nil)
}

@MainActor
@Test("P0-03 & P1-03: mergeDuplicateProfilesByServerId migrates CF secret, cookies across domains, staged draft attachments, and preserves both drafts")
func mergeDuplicateProfilesMigratesSecretsCookiesAndOutbox() async throws {
    let creds = InMemoryCredentialStore()
    let db = try LoftDatabase(path: ":memory:")
    let store = FleetStore(credentialStore: creds, database: db)

    let dupId = "dup-wan-\(UUID().uuidString.prefix(8))"
    let canonId = "canon-lan-\(UUID().uuidString.prefix(8))"
    let dupWan = ServerProfile(
        id: dupId,
        serverId: "srv_shared_2",
        trustedFingerprint: "fp_same",
        name: "Mac WAN",
        endpoints: [ServerEndpoint(kind: .wan, url: URL(string: "https://mac.example.com")!)],
        gateway: GatewayAuthConfig(cfAccessClientId: "cf-id-mac", allowedOrigins: ["https://mac.example.com"])
    )
    let canonLocal = ServerProfile(
        id: canonId,
        serverId: "srv_shared_2",
        trustedFingerprint: "fp_same",
        name: "Mac Local",
        endpoints: [ServerEndpoint(kind: .lan, url: URL(string: "https://192.168.1.20:8800")!)]
    )
    let sameUser = PublicUser(id: "user_qijie", name: "qijie", role: "admin")
    try creds.saveCredentials(
        DeviceCredentials(deviceId: "d_c", accessToken: "tc", refreshToken: "rc", expiresAt: 9999999999999, refreshExpiresAt: 9999999999999, user: sameUser),
        forServerProfileId: canonLocal.id
    )
    try creds.saveCredentials(
        DeviceCredentials(deviceId: "d_d", accessToken: "td", refreshToken: "rd", expiresAt: 9999999999999, refreshExpiresAt: 9999999999999, user: sameUser),
        forServerProfileId: dupWan.id
    )
    // Put canonLocal first so it is picked as canonical while dupWan holds the CF secret!
    store.profiles = [canonLocal, dupWan]
    try await db.upsertServerProfile(canonLocal)
    try await db.upsertServerProfile(dupWan)

    // Store CF secret, origin & clientId binding on duplicate profile
    try creds.saveSecret("super-cf-secret", account: "cf-secret:\(dupWan.id)")
    try creds.saveSecret("https://mac.example.com", account: "cf-secret-origins:\(dupWan.id)")
    try creds.saveSecret("cf-id-mac", account: "cf-secret-client-id:\(dupWan.id)")

    // Pre-instantiate canonical URLSession BEFORE merge to verify cookies are injected into existing storage!
    let existingSession = store.sessionFor(profile: canonLocal)
    defer { existingSession.invalidateAndCancel() }

    let canonCookie = try #require(HTTPCookie(properties: [
        .name: "CF_Authorization",
        .value: "canon-cookie-val",
        .domain: "lan-gw.example.com",
        .path: "/",
        .secure: "TRUE",
        .expires: Date().addingTimeInterval(3600)
    ]))
    let cfCookie = try #require(HTTPCookie(properties: [
        .name: "CF_Authorization",
        .value: "migrated-cookie-val",
        .domain: "mac.example.com",
        .path: "/",
        .secure: "TRUE",
        .expires: Date().addingTimeInterval(3600)
    ]))
    store.persistGatewayCookies([canonCookie], forProfileId: canonLocal.id)
    store.persistGatewayCookies([cfCookie], forProfileId: dupWan.id)

    // Create REAL staged outbox attachment AND unsent draft attachment under dupWan's staging directory!
    let stagingRoot = try #require(FleetStore.stagingRootDirectory())
    let dupStagingDir = stagingRoot.appendingPathComponent(dupWan.id, isDirectory: true)
    try FileManager.default.createDirectory(at: dupStagingDir, withIntermediateDirectories: true)
    let oldFileURL = dupStagingDir.appendingPathComponent("\(UUID().uuidString)-attachment.png")
    let payload = Data("real-offline-image-bytes".utf8)
    try payload.write(to: oldFileURL)

    let draftFileURL = dupStagingDir.appendingPathComponent("\(UUID().uuidString)-draft.txt")
    let draftPayload = Data("unsent-draft-attachment".utf8)
    try draftPayload.write(to: draftFileURL)

    let pendingMsg = OutboxEntry(
        clientMsgId: "msg_merge_outbox",
        kind: .conv,
        serverProfileId: dupWan.id,
        convKey: "web:c1",
        text: "queued offline with image",
        localFilePaths: [oldFileURL.path],
        attachments: [OutboxAttachment(uploadId: nil, localPath: oldFileURL.path, filename: "shot.png", mimeType: "image/png")],
        ownerUserId: sameUser.id
    )
    try await db.enqueueOutbox(pendingMsg)
    store.draftTextByConv["\(canonLocal.id)::web:c1"] = "canon existing draft"
    store.draftTextByConv["\(dupWan.id)::web:c1"] = "unsent dup draft"
    store.stagedUploadsByConv["\(dupWan.id)::web:c1"] = [
        StagedUpload(id: "local_draft_1", name: "draft.txt", kind: "file", size: Int64(draftPayload.count), localPath: draftFileURL.path)
    ]

    let merged = await store.mergeDuplicateProfilesByServerId()
    #expect(merged == true)
    #expect(store.profiles.count == 1)
    #expect(store.profiles[0].id == canonLocal.id)

    // 1. CF Access gateway config & Keychain secret migrated and verified!
    #expect(store.loadBoundCFSecret(for: store.profiles[0]) == "super-cf-secret")
    #expect((try? creds.loadSecret(account: "cf-secret:\(dupWan.id)")) == nil)

    // 2. Both canonical AND duplicate domain cookies preserved and live in the existing URLSession!
    let macCookies = existingSession.configuration.httpCookieStorage?.cookies(for: URL(string: "https://mac.example.com/api/me")!) ?? []
    let lanGwCookies = existingSession.configuration.httpCookieStorage?.cookies(for: URL(string: "https://lan-gw.example.com/api/me")!) ?? []
    #expect(macCookies.contains(where: { $0.name == "CF_Authorization" && $0.value == "migrated-cookie-val" }))
    #expect(lanGwCookies.contains(where: { $0.name == "CF_Authorization" && $0.value == "canon-cookie-val" }))
    #expect((try? creds.loadSecret(account: "gateway-cookies:\(dupWan.id)")) == nil)

    // 3. Staged outbox attachment AND draft attachment copied to canonical dir, old dir removed, bytes intact!
    let outbox = try await db.pendingOutbox(serverProfileId: canonLocal.id)
    let migrated = try #require(outbox.first(where: { $0.clientMsgId == "msg_merge_outbox" }))
    let newPath = try #require(migrated.attachments.first?.localPath)
    #expect(newPath != oldFileURL.path)
    #expect(migrated.localFilePaths == [newPath])
    #expect(FileManager.default.fileExists(atPath: newPath))
    #expect((try? Data(contentsOf: URL(fileURLWithPath: newPath))) == payload)
    #expect(!FileManager.default.fileExists(atPath: dupStagingDir.path))

    let migratedDraftUploads = store.stagedUploadsByConv["\(canonLocal.id)::web:c1"] ?? []
    #expect(migratedDraftUploads.count == 1)
    let migratedDraftPath = try #require(migratedDraftUploads.first?.localPath)
    #expect(FileManager.default.fileExists(atPath: migratedDraftPath))
    #expect((try? Data(contentsOf: URL(fileURLWithPath: migratedDraftPath))) == draftPayload)

    // 4. Both canonical AND duplicate non-empty drafts preserved!
    let mergedDraft = store.draftTextByConv["\(canonLocal.id)::web:c1"] ?? ""
    #expect(mergedDraft.contains("canon existing draft"))
    #expect(mergedDraft.contains("unsent dup draft"))

    // Clean up canonical staging directory after test
    try? FileManager.default.removeItem(at: stagingRoot.appendingPathComponent(canonLocal.id, isDirectory: true))
}

@MainActor
@Test("P0-05: mergeDuplicateProfilesByServerId refuses merging different accounts or conflicting fingerprints on same serverId")
func mergeDuplicateProfilesRefusesDifferentUsersOrFingerprints() async throws {
    let creds = InMemoryCredentialStore()
    let db = try LoftDatabase(path: ":memory:")
    let store = FleetStore(credentialStore: creds, database: db)

    let adminProfile = ServerProfile(
        id: "srv-admin",
        serverId: "srv_shared_multiuser",
        trustedFingerprint: "fp_1",
        name: "Mac (Admin)",
        endpoints: [ServerEndpoint(kind: .wan, url: URL(string: "https://mac.example.com")!)]
    )
    let memberProfile = ServerProfile(
        id: "srv-member",
        serverId: "srv_shared_multiuser",
        trustedFingerprint: "fp_1",
        name: "Mac (Member)",
        endpoints: [ServerEndpoint(kind: .local, url: URL(string: "http://127.0.0.1:8800")!)]
    )
    try creds.saveCredentials(
        DeviceCredentials(deviceId: "d_a", accessToken: "a", refreshToken: "ra", expiresAt: 9999999999999, refreshExpiresAt: 9999999999999,
                          user: PublicUser(id: "user_admin", name: "admin", role: "admin")),
        forServerProfileId: adminProfile.id
    )
    try creds.saveCredentials(
        DeviceCredentials(deviceId: "d_m", accessToken: "m", refreshToken: "rm", expiresAt: 9999999999999, refreshExpiresAt: 9999999999999,
                          user: PublicUser(id: "user_bob", name: "bob", role: "member")),
        forServerProfileId: memberProfile.id
    )
    store.profiles = [adminProfile, memberProfile]
    try await db.upsertServerProfile(adminProfile)
    try await db.upsertServerProfile(memberProfile)
    try await db.enqueueOutbox(OutboxEntry(clientMsgId: "msg_bob", kind: .conv, serverProfileId: memberProfile.id, convKey: "web:c1", text: "bob msg"))

    let didMerge = await store.mergeDuplicateProfilesByServerId()
    #expect(didMerge == false)
    #expect(store.profiles.count == 2)
    #expect((try await db.pendingOutbox(serverProfileId: memberProfile.id)).count == 1)

    // Conflicting server identity fingerprints also refuse merge
    #expect(FleetStore.canSafelyMerge(
        canonical: ServerProfile(id: "a", serverId: "s1", trustedFingerprint: "fp_A", name: "A", endpoints: []),
        duplicate: ServerProfile(id: "b", serverId: "s1", trustedFingerprint: "fp_B", name: "B", endpoints: []),
        canonicalUserId: "u1",
        duplicateUserId: "u1"
    ) == false)

    // Unknown owner when private data/outbox exists MUST refuse merge
    #expect(FleetStore.canSafelyMerge(
        canonical: ServerProfile(id: "a", serverId: "s1", trustedFingerprint: "fp_A", name: "A", endpoints: []),
        duplicate: ServerProfile(id: "b", serverId: "s1", trustedFingerprint: "fp_A", name: "B", endpoints: []),
        canonicalUserId: nil,
        duplicateUserId: "u1",
        requiresConfirmedOwner: true
    ) == false)

    // Stale in-memory currentUserByServer (Alice) MUST NOT override persisted Keychain owner (Bob) after re-login!
    store.currentUserByServer[adminProfile.id] = PublicUser(id: "user_bob", name: "bob", role: "member")
    // Keychain for adminProfile is still user_admin while memberProfile is user_bob -> still refused!
    #expect(await store.mergeDuplicateProfilesByServerId() == false)

    // Outbox entry belonging to user_alice MUST NOT be sent when profile is currently logged in as user_bob
    try await db.enqueueOutbox(OutboxEntry(
        clientMsgId: "msg_alice_only",
        kind: .conv,
        serverProfileId: memberProfile.id,
        convKey: "web:c1",
        text: "alice private",
        ownerUserId: "user_alice"
    ))
    await store.flushOutbox(forServerProfileId: memberProfile.id)
    let bobOutbox = try await db.pendingOutbox(serverProfileId: memberProfile.id)
    let blocked = try #require(bobOutbox.first(where: { $0.clientMsgId == "msg_alice_only" }))
    #expect(blocked.lastError?.contains("其他账号") == true)
}

private final class FailingSecretWriteCredentialStore: CredentialStore, @unchecked Sendable {
    private let inner = InMemoryCredentialStore()
    var failSecretWriteForAccount: String? = nil

    func saveCredentials(_ credentials: DeviceCredentials, forServerProfileId profileId: String) throws {
        try inner.saveCredentials(credentials, forServerProfileId: profileId)
    }
    func loadCredentials(forServerProfileId profileId: String) throws -> DeviceCredentials? {
        try inner.loadCredentials(forServerProfileId: profileId)
    }
    func deleteCredentials(forServerProfileId profileId: String) throws {
        try inner.deleteCredentials(forServerProfileId: profileId)
    }
    func saveSecret(_ secret: String, account: String) throws {
        if let blocked = failSecretWriteForAccount, account == blocked {
            throw KeychainStoreError.unexpectedStatus(errSecAuthFailed)
        }
        try inner.saveSecret(secret, account: account)
    }
    func loadSecret(account: String) throws -> String? { try inner.loadSecret(account: account) }
    func deleteSecret(account: String) throws { try inner.deleteSecret(account: account) }
}

@MainActor
@Test("P1-03: Keychain second-write failure and multi-WAN CF conflict roll back cleanly without losing secrets or profiles")
func mergeDuplicateProfilesAbortsCleanlyOnKeychainFailure() async throws {
    let creds = FailingSecretWriteCredentialStore()
    let db = try LoftDatabase(path: ":memory:")
    let store = FleetStore(credentialStore: creds, database: db)
    let user = PublicUser(id: "u1", name: "qijie", role: "admin")

    // Case 1: 2nd Keychain write (`cf-secret-origins`) fails AFTER `cf-secret` already succeeded -> rollback MUST delete `cf-secret`!
    let canon = ServerProfile(id: "canon-fail", serverId: "srv_kfail", trustedFingerprint: "fp1", name: "Mac", endpoints: [ServerEndpoint(kind: .lan, url: URL(string: "https://192.168.1.9:8800")!)])
    let dup = ServerProfile(
        id: "dup-fail",
        serverId: "srv_kfail",
        trustedFingerprint: "fp1",
        name: "WAN",
        endpoints: [ServerEndpoint(kind: .wan, url: URL(string: "https://mac.example.com")!)],
        gateway: GatewayAuthConfig(cfAccessClientId: "cid", allowedOrigins: ["https://mac.example.com"])
    )
    try creds.saveCredentials(DeviceCredentials(deviceId: "d1", accessToken: "a", refreshToken: "r", expiresAt: 9999999999999, refreshExpiresAt: 9999999999999, user: user), forServerProfileId: canon.id)
    try creds.saveCredentials(DeviceCredentials(deviceId: "d2", accessToken: "a2", refreshToken: "r2", expiresAt: 9999999999999, refreshExpiresAt: 9999999999999, user: user), forServerProfileId: dup.id)
    try creds.saveSecret("dup-secret", account: "cf-secret:\(dup.id)")
    try creds.saveSecret("https://mac.example.com", account: "cf-secret-origins:\(dup.id)")
    try creds.saveSecret("cid", account: "cf-secret-client-id:\(dup.id)")
    try await db.upsertServerProfile(canon)
    try await db.upsertServerProfile(dup)
    try await db.enqueueOutbox(OutboxEntry(clientMsgId: "msg_keep", kind: .conv, serverProfileId: dup.id, convKey: "web:c1", text: "keep me", ownerUserId: user.id))
    store.profiles = [canon, dup]

    creds.failSecretWriteForAccount = "cf-secret-origins:\(canon.id)"
    let didMerge = await store.mergeDuplicateProfilesByServerId()
    #expect(didMerge == false)
    #expect(store.profiles.count == 2)
    // Partial write to cf-secret on canonical MUST be rolled back!
    #expect((try? creds.loadSecret(account: "cf-secret:\(canon.id)")) == nil)
    #expect((try? creds.loadSecret(account: "cf-secret:\(dup.id)")) == "dup-secret")
    #expect((try await db.pendingOutbox(serverProfileId: dup.id)).count == 1)

    // Case 2: Dual-WAN conflicting CF gateways MUST NOT drop & delete dup's CF secret
    creds.failSecretWriteForAccount = nil
    let wanA = ServerProfile(
        id: "wan-a", serverId: "srv_dual_wan", trustedFingerprint: "fp2", name: "WAN A",
        endpoints: [ServerEndpoint(kind: .wan, url: URL(string: "https://a.example.com")!)],
        gateway: GatewayAuthConfig(cfAccessClientId: "cid-a", allowedOrigins: ["https://a.example.com"])
    )
    let wanB = ServerProfile(
        id: "wan-b", serverId: "srv_dual_wan", trustedFingerprint: "fp2", name: "WAN B",
        endpoints: [ServerEndpoint(kind: .wan, url: URL(string: "https://b.example.com")!)],
        gateway: GatewayAuthConfig(cfAccessClientId: "cid-b", allowedOrigins: ["https://b.example.com"])
    )
    try creds.saveSecret("sec-a", account: "cf-secret:\(wanA.id)")
    try creds.saveSecret("https://a.example.com", account: "cf-secret-origins:\(wanA.id)")
    try creds.saveSecret("cid-a", account: "cf-secret-client-id:\(wanA.id)")
    try creds.saveSecret("sec-b", account: "cf-secret:\(wanB.id)")
    try creds.saveSecret("https://b.example.com", account: "cf-secret-origins:\(wanB.id)")
    try creds.saveSecret("cid-b", account: "cf-secret-client-id:\(wanB.id)")
    store.profiles = [wanA, wanB]
    let mergedDual = await store.mergeDuplicateProfilesByServerId()
    #expect(mergedDual == false)
    #expect(store.profiles.count == 2)
    #expect((try? creds.loadSecret(account: "cf-secret:\(wanB.id)")) == "sec-b")
}

@MainActor
@Test("P1-01: Multi-server TLS trust prompt queue survives SwiftUI Cancel + isPresented setter sequence and local monitoring works offline")
func multiServerTLSPromptQueueAndOfflineLocalMonitoring() async throws {
    let store = FleetStore(credentialStore: InMemoryCredentialStore(), database: try LoftDatabase(path: ":memory:"))
    let p1 = PendingTLSTrustPrompt(serverProfileId: "srv1", serverName: "NAS 1", host: "nas1.local", fingerprint: "aaaa")
    let p2 = PendingTLSTrustPrompt(serverProfileId: "srv2", serverName: "NAS 2", host: "nas2.local", fingerprint: "bbbb", kind: .pinnedFingerprintMismatch)

    store.enqueueTLSTrustPrompt(p1)
    store.enqueueTLSTrustPrompt(p2)
    #expect(store.pendingTLSTrustPrompt == p1)
    // Exact SwiftUI Alert dismiss sequence:
    // 1) Cancel button fires dismissTLSTrustPrompt(id: p1.id)
    store.dismissTLSTrustPrompt(id: p1.id)
    // 2) SwiftUI immediately fires isPresented.set(false), which reads current pendingTLSTrustPrompt:
    //    because advancing is deferred to the next turn, pendingTLSTrustPrompt is nil here so p2 is NOT touched!
    #expect(store.pendingTLSTrustPrompt == nil)
    if let current = store.pendingTLSTrustPrompt {
        store.dismissTLSTrustPrompt(id: current.id)
    }
    // 3) Next MainActor turn presents p2 cleanly!
    await Task.yield()
    #expect(store.pendingTLSTrustPrompt == p2)
    #expect(store.pendingTLSTrustPrompt?.kind == .pinnedFingerprintMismatch)
    store.dismissTLSTrustPrompt(id: p2.id)
    await Task.yield()
    #expect(store.pendingTLSTrustPrompt == nil)

    // Offline local server remains monitorable while WAN server pauses monitoring
    store.networkSnapshot = NetworkSnapshot(isSatisfied: false, interfaceKind: .none, generation: 2)
    store.statuses["local-srv"] = .connected(.local, latencyMs: 1)
    store.statuses["wan-srv"] = .connected(.wan, latencyMs: 40)
    store.currentUserByServer["local-srv"] = PublicUser(id: "u1", name: "admin", role: "admin")
    store.currentUserByServer["wan-srv"] = PublicUser(id: "u1", name: "admin", role: "admin")
    #expect(store.canMonitor("local-srv") == true)
    #expect(store.canMonitor("wan-srv") == false)
}

private final class DirectoryMockProtocol: URLProtocol, @unchecked Sendable {
    nonisolated(unsafe) static var jsonBody: String = #"{"list":[]}"#
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let resp = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(Self.jsonBody.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}

@MainActor
@Test("P0-04: syncDirectoryFromServer never merges different serverIds sharing localhost/LAN and never auto-enables plain HTTP")
func directorySyncIsolatesDistinctServerIdsAndPreservesHTTPSPolicy() async throws {
    let creds = InMemoryCredentialStore()
    let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
    try creds.saveCredentials(
        DeviceCredentials(deviceId: "d1", accessToken: "tok", refreshToken: "rt", expiresAt: nowMs + 600_000, refreshExpiresAt: nowMs + 86_400_000),
        forServerProfileId: "hub-srv"
    )
    let cfg = URLSessionConfiguration.ephemeral
    cfg.protocolClasses = [DirectoryMockProtocol.self]
    let session = URLSession(configuration: cfg)
    defer { session.invalidateAndCancel() }

    DirectoryMockProtocol.jsonBody = """
    {
      "self": {"id": "self", "name": "Hub", "serverId": "srv_hub"},
      "list": [
        {
          "id": "peer-different",
          "serverId": "srv_other_host",
          "name": "Other Mac",
          "url": "http://127.0.0.1:8800",
          "endpoints": [
            {"kind": "local", "url": "http://127.0.0.1:8800"},
            {"kind": "local", "url": "http://192.168.1.99:8800"}
          ]
        },
        {
          "id": "peer-same",
          "serverId": "srv_my_mac",
          "name": "My Mac",
          "url": "https://my-mac.example.com",
          "endpoints": [
            {"kind": "wan", "url": "http://192.168.1.50:8800"},
            {"kind": "wan", "url": "https://my-mac.example.com"}
          ]
        }
      ]
    }
    """

    let api = LoftAPIClient(profileId: "hub-srv", baseURL: URL(string: "https://hub.example.com")!, credentialStore: creds, session: session)
    let db = try LoftDatabase(path: ":memory:")
    let store = FleetStore(credentialStore: creds, database: db, apiClients: ["hub-srv": api])

    let existingLocal = ServerProfile(
        id: "my-local",
        serverId: "srv_my_mac",
        name: "My Mac",
        endpoints: [ServerEndpoint(kind: .local, url: URL(string: "http://127.0.0.1:8800")!)],
        allowInsecureRemoteHTTP: false
    )
    store.profiles = [existingLocal]
    try await db.upsertServerProfile(existingLocal)

    let added = try await store.syncDirectoryFromServer(profileId: "hub-srv")
    #expect(added == 1)

    // 1. Existing profile matched ONLY `srv_my_mac`, gained HTTPS WAN endpoint, did NOT gain plain HTTP LAN or flip allowInsecureRemoteHTTP!
    let updatedExisting = try #require(store.profiles.first(where: { $0.id == "my-local" }))
    #expect(updatedExisting.allowInsecureRemoteHTTP == false)
    #expect(updatedExisting.endpoints.contains(where: { $0.canonicalOrigin == "https://my-mac.example.com" }))
    #expect(!updatedExisting.endpoints.contains(where: { $0.canonicalOrigin == "http://192.168.1.50:8800" }))

    // 2. Distinct serverId `srv_other_host` was NOT merged into `my-local` despite sharing 127.0.0.1:8800,
    //    its spoofed `.local` LAN IP was re-classified as `.lan`, and allowInsecureRemoteHTTP remained false!
    let otherPeer = try #require(store.profiles.first(where: { $0.serverId == "srv_other_host" }))
    #expect(otherPeer.allowInsecureRemoteHTTP == false)
    let lanEp = try #require(otherPeer.endpoints.first(where: { $0.canonicalOrigin == "http://192.168.1.99:8800" }))
    #expect(lanEp.kind == .lan)

    // 3. Repeated sync of a no-serverId LAN item MUST NOT append duplicate profile IDs!
    DirectoryMockProtocol.jsonBody = """
    {
      "self": {"id": "self", "name": "Hub", "serverId": "srv_hub"},
      "list": [
        {
          "id": "lan-only-slot",
          "name": "LAN Box",
          "url": "http://192.168.1.88:8800",
          "endpoints": [{"kind": "lan", "url": "http://192.168.1.88:8800"}]
        }
      ]
    }
    """
    #expect(try await store.syncDirectoryFromServer(profileId: "hub-srv") == 1)
    #expect(try await store.syncDirectoryFromServer(profileId: "hub-srv") == 0)
    #expect(store.profiles.filter { $0.id == "hub_hub-srv_lan-only-slot" }.count == 1)

    // 4. Changing serverId on an existing directory slot MUST allocate a brand-new profile ID instead of overwriting!
    DirectoryMockProtocol.jsonBody = """
    {
      "self": {"id": "self", "name": "Hub", "serverId": "srv_hub"},
      "list": [
        {
          "id": "peer-different",
          "serverId": "srv_replaced_host",
          "name": "Replaced Mac",
          "url": "https://replaced.example.com",
          "endpoints": [{"kind": "wan", "url": "https://replaced.example.com"}]
        }
      ]
    }
    """
    #expect(try await store.syncDirectoryFromServer(profileId: "hub-srv") == 1)
    let originalPeer = try #require(store.profiles.first(where: { $0.serverId == "srv_other_host" }))
    let replacedPeer = try #require(store.profiles.first(where: { $0.serverId == "srv_replaced_host" }))
    #expect(originalPeer.id != replacedPeer.id)
    #expect(Set(store.profiles.map(\.id)).count == store.profiles.count)
}
