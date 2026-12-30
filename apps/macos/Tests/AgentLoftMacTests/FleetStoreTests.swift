import Foundation
import Testing
@testable import AgentLoftMac
@testable import LoftKit

@MainActor
@Test("P1-03: FleetStore preserves drafts and refuses optimistic message when SQLite outbox write fails")
func fleetStorePreservesDraftsWhenOutboxFails() async throws {
    // FleetStore initialized with nil database simulates unavailable/failing outbox persistence
    let store = FleetStore(credentialStore: InMemoryCredentialStore(), database: nil)
    let conv = ConversationSummary(serverProfileId: "srv1", key: "web:c1", title: "Test")
    store.conversations = [conv]
    store.draftTextByConv[conv.id] = "important unsent draft"
    store.quoteByConv[conv.id] = ChatMessage(id: "m0", convKey: "web:c1", seq: 1, role: .assistant, text: "quoted", ts: 1000)
    store.stagedUploadsByConv[conv.id] = [StagedUpload(id: "up1", name: "a.png", kind: "image", size: 123)]

    let ok = await store.sendDraft(for: conv)
    #expect(ok == false)
    #expect(store.draftTextByConv[conv.id] == "important unsent draft")
    #expect(store.quoteByConv[conv.id]?.id == "m0")
    #expect(store.stagedUploadsByConv[conv.id]?.count == 1)
    #expect((store.messagesByConv[conv.id] ?? []).isEmpty)
    #expect(store.lastActionError != nil)

    // Channel send must also return false when DB is unavailable
    let chOk = await store.sendChannelMessage(
        serverProfileId: "srv1",
        channelId: "ch_1",
        text: "channel draft",
        topicId: nil,
        targetBotIds: []
    )
    #expect(chOk == false)
}

@MainActor
@Test("P1-06: FleetStore.removeServer purges all memory dicts, Keychain secrets, and SQLite cache")
func fleetStoreRemoveServerPurgesAllState() async throws {
    let creds = InMemoryCredentialStore()
    let db = try LoftDatabase(path: ":memory:")
    let store = FleetStore(credentialStore: creds, database: db)

    let profile = ServerProfile(
        id: "srv-remove-1",
        name: "Temp Server",
        endpoints: [ServerEndpoint(kind: .local, url: URL(string: "http://127.0.0.1:19999")!)]
    )
    try await db.upsertServerProfile(profile)
    try creds.saveSecret("cf-secret-val", account: "cf-secret:\(profile.id)")
    try creds.saveSecret("https://loft.example.com", account: "cf-secret-origins:\(profile.id)")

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
    store.modelsByConv["\(profile.id)::web:c1"] = ConversationModelsResponse(models: [], current: nil, effort: nil)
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
}

@MainActor
@Test("Live FleetStore E2E: auto-reconnect without self-cancel, 5005-msg pagination, and stopConversation with expectedTurnId")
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
    // Wait up to 3s for WS hello -> .connected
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

    // 3. P2-02: Start a real slow turn and stop it via FleetStore.stopConversation (verifying expectedTurnId)
    try await store.createAndOpenConversation(serverProfileId: profile.id, agent: "claude", cwd: "demo-repo", worktree: false)
    let activeConv = try #require(store.activeConversation)
    store.draftTextByConv[activeConv.id] = "SLOW_TURN"
    let sent = await store.sendDraft(for: activeConv)
    #expect(sent == true)

    // Give fake driver a moment to enter active turn
    try? await Task.sleep(for: .milliseconds(150))
    store.lastActionError = nil
    await store.stopConversation(activeConv)
    #expect(store.lastActionError == nil)

    // 4. P1-02: Simulate Token Refresh rotation -> WS 4401 -> FleetStore MUST auto-recover to .connected without self-cancel!
    let api = LoftAPIClient(profileId: profile.id, baseURL: baseURL, credentialStore: creds)
    let oldCreds = try #require(try creds.loadCredentials(forServerProfileId: profile.id))
    // Perform an external refresh on the same device (server rotates access token and closes old WS with 4401)
    let _ = try await api.recoverAfterSocketAuthFailure(failedAccessToken: oldCreds.accessToken)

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

    // 5. P1-02: Auto-reconnect from an initially unreachable endpoint swapped to reachable MUST NOT self-cancel!
    let deadPort = URL(string: "http://127.0.0.1:1")!
    var failingProfile = profile
    failingProfile.endpoints = [ServerEndpoint(kind: .local, url: deadPort)]
    store.profiles[0] = failingProfile
    await store.connectServer(failingProfile)
    // Should enter error & schedule automatic reconnect
    if case .error = store.statuses[profile.id] {
        // Restore working endpoint before the scheduled auto-reconnect fires (~50ms)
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
