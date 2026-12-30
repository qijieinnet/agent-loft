import AppKit
import Foundation
import LoftKit
import Observation

enum WorkspaceTab: Hashable, Identifiable {
    case conversation(serverProfileId: String, convKey: String)
    case channel(serverProfileId: String, channelId: String)

    var id: String {
        switch self {
        case .conversation(let srv, let key): return "conv::\(srv)::\(key)"
        case .channel(let srv, let ch): return "ch::\(srv)::\(ch)"
        }
    }

    var serverProfileId: String {
        switch self {
        case .conversation(let srv, _), .channel(let srv, _): return srv
        }
    }
}

struct StagedUpload: Identifiable, Hashable {
    let id: String
    let name: String
    let kind: String
    let size: Int64?
}

@MainActor
@Observable
final class FleetStore {
    var profiles: [ServerProfile] = []
    var statuses: [String: ServerConnectionStatus] = [:]
    var resolvedEndpoints: [String: ResolvedEndpoint] = [:]
    var agentsByServer: [String: [AgentDescriptor]] = [:]
    var botsByServer: [String: [BotSummary]] = [:]
    var channelsByServer: [String: [ChannelSummary]] = [:]
    var quotasByServer: [String: [AgentQuotaDTO]] = [:]
    var pendingInteractionsByServer: [String: [InteractionRecord]] = [:]
    var devicesByServer: [String: [DeviceSessionInfo]] = [:]

    var conversations: [ConversationSummary] = []
    var messagesByConv: [String: [ChatMessage]] = [:]
    var channelMessagesById: [String: [ChannelMessage]] = [:]
    var channelTopicIdByKey: [String: String] = [:]
    var channelHasMoreById: [String: Bool] = [:]
    var channelScheduleById: [String: [ChannelScheduleItem]] = [:]
    var outboxByConv: [String: [OutboxEntry]] = [:]
    var liveStatusByConv: [String: String] = [:]
    var modelsByConv: [String: ConversationModelsResponse] = [:]
    var stagedUploadsByConv: [String: [StagedUpload]] = [:]

    // Per-conversation & per-channel-topic isolated drafts & quotes (fixes P1-07)
    var draftTextByConv: [String: String] = [:]
    var quoteByConv: [String: ChatMessage] = [:]
    var draftTextByChannelBucket: [String: String] = [:]
    var quoteByChannelBucket: [String: ChannelMessage] = [:]

    var selectedServerFilterId: String? = nil // nil = 全部融合视图
    var sidebarSearch: String = ""
    var openTabs: [WorkspaceTab] = []
    var activeTab: WorkspaceTab? = nil
    var inspectorVisible: Bool = false
    var showAddServerSheet: Bool = false
    var editingServerProfile: ServerProfile? = nil
    var showNewConversationSheet: Bool = false
    var lastActionError: String? = nil
    var networkSnapshot: NetworkSnapshot = NetworkSnapshot(isSatisfied: true, interfaceKind: .other)
    var localServerSnapshot: LocalServerSnapshot? = nil
    let voiceCall = VoiceCallManager()

    private var database: LoftDatabase?
    private let credentialStore: CredentialStore = KeychainCredentialStore()
    private let networkObserver = NetworkPathObserver()
    private var apiClients: [String: LoftAPIClient] = [:]
    private var wsClients: [String: LoftWebSocketClient] = [:]
    private var wsTasks: [String: Task<Void, Never>] = [:]
    private var reconnectTasks: [String: Task<Void, Never>] = [:]
    private var reconnectAttempts: [String: Int] = [:]
    private var connectionGenerations: [String: UInt64] = [:]
    private var sessionsByServer: [String: URLSession] = [:]
    private var serverEpochByProfile: [String: String] = [:]
    private var lastHubSeqByConv: [String: Int64] = [:]
    /// Maps `(serverProfileId, channelId, messageId)` -> original `topicId` so mid-stream topic switch never leaks deltas (fixes P1-05).
    private var channelMessageTopicMap: [String: String?] = [:]
    private var netMonitorTask: Task<Void, Never>?
    private var quotaTimerTask: Task<Void, Never>?
    private var bootstrapped = false

    // MARK: - Derived Projections

    var filteredBots: [(serverProfileId: String, bot: BotSummary)] {
        let query = sidebarSearch.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return profiles.flatMap { profile -> [(String, BotSummary)] in
            if let filter = selectedServerFilterId, filter != profile.id { return [] }
            return (botsByServer[profile.id] ?? []).compactMap { bot in
                if !query.isEmpty && !bot.name.lowercased().contains(query) { return nil }
                return (profile.id, bot)
            }
        }
    }

    var filteredChannels: [(serverProfileId: String, channel: ChannelSummary)] {
        let query = sidebarSearch.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return profiles.flatMap { profile -> [(String, ChannelSummary)] in
            if let filter = selectedServerFilterId, filter != profile.id { return [] }
            return (channelsByServer[profile.id] ?? []).compactMap { ch in
                if !query.isEmpty && !ch.displayTitle.lowercased().contains(query) { return nil }
                return (profile.id, ch)
            }
        }
    }

    var filteredConversations: [ConversationSummary] {
        let query = sidebarSearch.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return conversations
            .filter { conv in
                if let filter = selectedServerFilterId, conv.serverProfileId != filter { return false }
                if conv.botRole == "channel" { return false }
                if !query.isEmpty && !conv.title.lowercased().contains(query) { return false }
                return true
            }
            .sorted { $0.updatedAt > $1.updatedAt }
    }

    var activeConversation: ConversationSummary? {
        guard case .conversation(let srv, let key) = activeTab else { return nil }
        return conversations.first { $0.serverProfileId == srv && $0.key == key }
            ?? ConversationSummary(serverProfileId: srv, key: key, title: key)
    }

    var activeChannel: (serverProfileId: String, channel: ChannelSummary)? {
        guard case .channel(let srv, let chId) = activeTab,
              let ch = channelsByServer[srv]?.first(where: { $0.id == chId }) else {
            return nil
        }
        return (srv, ch)
    }

    var activeMessages: [ChatMessage] {
        guard let conv = activeConversation else { return [] }
        return messagesByConv[conv.id] ?? []
    }

    var activeOutbox: [OutboxEntry] {
        guard let conv = activeConversation else { return [] }
        return outboxByConv[conv.id] ?? []
    }

    var totalPendingApprovals: Int {
        pendingInteractionsByServer.values.flatMap { $0 }.filter { $0.settled == nil }.count
    }

    var connectedCount: Int {
        statuses.values.filter(\.isConnected).count
    }

    var menuBarSymbolName: String {
        if !networkSnapshot.isSatisfied { return "wifi.slash" }
        if totalPendingApprovals > 0 { return "bell.badge.fill" }
        if connectedCount > 0 { return "sparkles" }
        return "bolt.horizontal.circle"
    }

    func tabTitle(for tab: WorkspaceTab) -> String {
        switch tab {
        case .conversation(let srv, let key):
            if let conv = conversations.first(where: { $0.serverProfileId == srv && $0.key == key }) {
                return conv.title
            }
            if let bot = botsByServer[srv]?.first(where: { $0.primaryConvKey == key }) {
                return bot.name
            }
            return key
        case .channel(let srv, let chId):
            if let ch = channelsByServer[srv]?.first(where: { $0.id == chId }) {
                return "#\(ch.displayTitle)"
            }
            return "#\(chId)"
        }
    }

    func tabIsBusy(_ tab: WorkspaceTab) -> Bool {
        switch tab {
        case .conversation(let srv, let key):
            return conversations.first(where: { $0.serverProfileId == srv && $0.key == key })?.busy ?? false
        case .channel(let srv, let chId):
            return channelsByServer[srv]?.first(where: { $0.id == chId })?.busy ?? false
        }
    }

    func pendingInteractionsForConversation(serverProfileId: String, convKey: String) -> [InteractionRecord] {
        (pendingInteractionsByServer[serverProfileId] ?? []).filter { $0.convKey == convKey && $0.settled == nil }
    }

    func pendingInteractionsForChannel(serverProfileId: String, channelId: String) -> [InteractionRecord] {
        let prefix = "ch:\(channelId):"
        return (pendingInteractionsByServer[serverProfileId] ?? []).filter {
            ($0.convKey == "channel/\(channelId)" || $0.convKey.hasPrefix(prefix)) && $0.settled == nil
        }
    }

    func channelMessageBucketKey(serverProfileId: String, channelId: String, topicId: String?) -> String {
        "\(serverProfileId)::ch::\(channelId)::\(topicId ?? "main")"
    }

    // MARK: - Lifecycle

    func bootstrapIfNeeded() async {
        guard !bootstrapped else { return }
        bootstrapped = true
        NotificationManager.shared.requestAuthorizationIfNeeded()

        do {
            let dbURL = try Self.defaultDatabaseURL()
            let db = try LoftDatabase(path: dbURL.path)
            self.database = db
            self.profiles = try await db.listServerProfiles()
            self.conversations = try await db.listConversations()
            await reloadOutbox()
        } catch {
            self.database = try? LoftDatabase(path: ":memory:")
        }

        let localSnap = await LocalServerManager.inspect()
        self.localServerSnapshot = localSnap

        if profiles.isEmpty {
            let local = ServerProfile(
                id: "local-default",
                name: "本机",
                icon: "💻",
                endpoints: [
                    ServerEndpoint(kind: .local, url: localSnap.url, label: "127.0.0.1:\(localSnap.port)")
                ]
            )
            profiles = [local]
            try? await database?.upsertServerProfile(local)
        }

        startNetworkWatcher()
        startQuotaPoller()
        await reconnectAll()
    }

    // MARK: - Navigation & Tabs

    func openConversation(serverProfileId: String, convKey: String) async {
        let tab = WorkspaceTab.conversation(serverProfileId: serverProfileId, convKey: convKey)
        activeTab = tab
        if !openTabs.contains(tab) {
            openTabs.append(tab)
        }
        let fullId = "\(serverProfileId)::\(convKey)"
        if let db = database,
           let cached = try? await db.listMessages(serverProfileId: serverProfileId, convKey: convKey) {
            messagesByConv[fullId] = cached
        }
        if let ws = wsClients[serverProfileId] {
            let since = lastHubSeqByConv[fullId] ?? 0
            try? await ws.subscribe(convKey: convKey, since: since)
            await ws.sendPresence(visible: true, foreground: true, viewingKey: convKey)
        }
        await syncConversationDelta(serverProfileId: serverProfileId, convKey: convKey)
    }

    func openChannel(serverProfileId: String, channelId: String) async {
        let tab = WorkspaceTab.channel(serverProfileId: serverProfileId, channelId: channelId)
        activeTab = tab
        if !openTabs.contains(tab) {
            openTabs.append(tab)
        }
        let topicId = channelTopicIdByKey["\(serverProfileId)::ch::\(channelId)"]
        if let ws = wsClients[serverProfileId] {
            try? await ws.subscribeChannel(channelId: channelId)
            let viewing = topicId.map { "channel/\(channelId)/\($0)" } ?? "channel/\(channelId)"
            await ws.sendPresence(visible: true, foreground: true, viewingKey: viewing)
        }
        await syncChannelDelta(serverProfileId: serverProfileId, channelId: channelId, topicId: topicId)
        if let api = apiClients[serverProfileId] {
            try? await api.markChannelRead(channelId: channelId, topicId: topicId)
        }
    }

    func selectChannelTopic(serverProfileId: String, channelId: String, topicId: String?) async {
        let key = "\(serverProfileId)::ch::\(channelId)"
        if let topicId {
            channelTopicIdByKey[key] = topicId
        } else {
            channelTopicIdByKey.removeValue(forKey: key)
        }
        await syncChannelDelta(serverProfileId: serverProfileId, channelId: channelId, topicId: topicId)
        if let api = apiClients[serverProfileId] {
            try? await api.markChannelRead(channelId: channelId, topicId: topicId)
        }
    }

    func loadEarlierChannelMessages(serverProfileId: String, channelId: String, topicId: String?) async {
        guard let api = apiClients[serverProfileId] else { return }
        let bucket = channelMessageBucketKey(serverProfileId: serverProfileId, channelId: channelId, topicId: topicId)
        let firstSeq = channelMessagesById[bucket]?.first?.seq
        guard let page = try? await api.fetchChannelMessagesPage(channelId: channelId, topicId: topicId, beforeSeq: firstSeq, limit: 50) else {
            return
        }
        var existing = channelMessagesById[bucket] ?? []
        let existingIds = Set(existing.map(\.id))
        let older = page.messages.filter { !existingIds.contains($0.id) }
        for m in older {
            channelMessageTopicMap["\(serverProfileId)::\(channelId)::\(m.id)"] = m.topicId
        }
        existing.insert(contentsOf: older, at: 0)
        existing.sort { $0.seq < $1.seq }
        channelMessagesById[bucket] = existing
        channelHasMoreById[bucket] = page.hasMore
    }

    func closeTab(_ tab: WorkspaceTab) {
        openTabs.removeAll { $0 == tab }
        if activeTab == tab {
            activeTab = openTabs.last
        }
        // Unsubscribe server stream when tab closes (fixes P2-05)
        if let ws = wsClients[tab.serverProfileId] {
            Task {
                switch tab {
                case .conversation(_, let key):
                    await ws.unsubscribe(convKey: key)
                case .channel(_, let chId):
                    await ws.unsubscribeChannel(channelId: chId)
                }
            }
        }
    }

    // MARK: - Server Management (P0-01, P1-06, P1-08)

    func addOrUpdateServer(
        existingProfileId: String? = nil,
        name: String,
        icon: String,
        endpoints: [ServerEndpoint],
        identity: ServerIdentity?,
        cfAccessClientId: String?,
        cfAccessClientSecret: String?,
        allowedGatewayOrigins: [String],
        allowInsecureRemoteHTTP: Bool,
        username: String?,
        password: String
    ) async throws {
        let existing = existingProfileId.flatMap { id in profiles.first(where: { $0.id == id }) }
        let profileId = existing?.id ?? UUID().uuidString

        var profile = ServerProfile(
            id: profileId,
            serverId: identity?.serverId ?? existing?.serverId,
            trustedFingerprint: identity?.fingerprint ?? existing?.trustedFingerprint,
            name: name.isEmpty ? (identity?.name ?? existing?.name ?? "服务器") : name,
            icon: icon.isEmpty ? (identity?.icon ?? existing?.icon ?? "🖥️") : icon,
            endpoints: endpoints,
            gateway: GatewayAuthConfig(
                cfAccessClientId: cfAccessClientId?.isEmpty == true ? nil : cfAccessClientId,
                allowedOrigins: allowedGatewayOrigins,
                customHeaders: existing?.gateway.customHeaders ?? [:]
            ),
            trustedTLSCertFingerprints: existing?.trustedTLSCertFingerprints ?? [:],
            allowInsecureRemoteHTTP: allowInsecureRemoteHTTP,
            createdAt: existing?.createdAt ?? Date(),
            updatedAt: Date()
        )
        if let secret = cfAccessClientSecret, !secret.isEmpty {
            try credentialStore.saveSecret(secret, account: "cf-secret:\(profile.id)")
        } else if cfAccessClientId?.isEmpty == true {
            try? credentialStore.deleteSecret(account: "cf-secret:\(profile.id)")
        }

        let storedSecret = try? credentialStore.loadSecret(account: "cf-secret:\(profile.id)")
        let session = sessionFor(profile: profile)
        let router = EndpointRaceRouter(prober: URLEndpointProber(session: session))
        let resolved = try await router.resolve(profile: profile, cfAccessClientSecret: storedSecret)
        profile.serverId = resolved.identity.serverId
        profile.trustedFingerprint = resolved.identity.fingerprint
        profile.updatedAt = Date()

        let scopedHeaders = profile.gateway.scopedHeaders(for: resolved.endpoint, cfAccessClientSecret: storedSecret)
        let api = LoftAPIClient(
            profileId: profile.id,
            baseURL: resolved.endpoint.url,
            credentialStore: credentialStore,
            gatewayHeaders: scopedHeaders,
            session: session
        )

        if !password.isEmpty {
            let deviceName = Host.current().localizedName ?? "Mac"
            let existingDeviceId = try? credentialStore.loadCredentials(forServerProfileId: profile.id)?.deviceId
            _ = try await api.deviceLogin(
                name: username?.isEmpty == true ? nil : username,
                password: password,
                deviceName: deviceName,
                platform: "macos",
                deviceId: existingDeviceId
            )
        }

        try await database?.upsertServerProfile(profile)
        profiles.removeAll { $0.id == profile.id }
        profiles.insert(profile, at: 0)
        resolvedEndpoints[profile.id] = resolved
        apiClients[profile.id] = api
        await connectServer(profile)
    }

    func removeServer(_ profile: ServerProfile) async {
        reconnectTasks[profile.id]?.cancel()
        reconnectTasks.removeValue(forKey: profile.id)
        wsTasks[profile.id]?.cancel()
        wsTasks.removeValue(forKey: profile.id)
        if let ws = wsClients.removeValue(forKey: profile.id) {
            await ws.disconnect()
        }
        if voiceCall.activeServerProfileId == profile.id {
            voiceCall.stop()
        }
        if let api = apiClients.removeValue(forKey: profile.id) {
            try? await api.logoutDevice()
        }
        if let session = sessionsByServer.removeValue(forKey: profile.id) {
            session.invalidateAndCancel()
        }
        statuses.removeValue(forKey: profile.id)
        resolvedEndpoints.removeValue(forKey: profile.id)
        botsByServer.removeValue(forKey: profile.id)
        channelsByServer.removeValue(forKey: profile.id)
        quotasByServer.removeValue(forKey: profile.id)
        pendingInteractionsByServer.removeValue(forKey: profile.id)
        profiles.removeAll { $0.id == profile.id }
        conversations.removeAll { $0.serverProfileId == profile.id }
        messagesByConv = messagesByConv.filter { !$0.key.hasPrefix("\(profile.id)::") }
        channelMessagesById = channelMessagesById.filter { !$0.key.hasPrefix("\(profile.id)::") }
        draftTextByConv = draftTextByConv.filter { !$0.key.hasPrefix("\(profile.id)::") }
        quoteByConv = quoteByConv.filter { !$0.key.hasPrefix("\(profile.id)::") }
        stagedUploadsByConv = stagedUploadsByConv.filter { !$0.key.hasPrefix("\(profile.id)::") }
        outboxByConv = outboxByConv.filter { !$0.key.hasPrefix("\(profile.id)::") }
        lastHubSeqByConv = lastHubSeqByConv.filter { !$0.key.hasPrefix("\(profile.id)::") }
        channelMessageTopicMap = channelMessageTopicMap.filter { !$0.key.hasPrefix("\(profile.id)::") }
        serverEpochByProfile.removeValue(forKey: profile.id)
        openTabs.removeAll { $0.serverProfileId == profile.id }
        if activeTab?.serverProfileId == profile.id { activeTab = openTabs.last }
        // Clean BOTH device credentials AND Cloudflare Access secret + cascade-delete SQLite cache (fixes P1-06)
        try? credentialStore.deleteCredentials(forServerProfileId: profile.id)
        try? credentialStore.deleteSecret(account: "cf-secret:\(profile.id)")
        try? await database?.deleteServerProfile(id: profile.id)
    }

    func launchGatewayAuth(for profile: ServerProfile, url: URL) async {
        let session = GatewayAuthSession()
        _ = try? await session.authenticate(url: url)
        await connectServer(profile)
    }

    func reconnectAll() async {
        let tasks = profiles.map { profile in
            Task { await self.connectServer(profile) }
        }
        for task in tasks {
            await task.value
        }
    }

    func connectServer(_ profile: ServerProfile) async {
        reconnectTasks[profile.id]?.cancel()
        reconnectTasks.removeValue(forKey: profile.id)

        let gen = (connectionGenerations[profile.id] ?? 0) &+ 1
        connectionGenerations[profile.id] = gen

        // Cleanly close any existing WS before reconnecting (fixes P1-02)
        wsTasks[profile.id]?.cancel()
        wsTasks.removeValue(forKey: profile.id)
        if let oldWS = wsClients.removeValue(forKey: profile.id) {
            await oldWS.disconnect()
        }

        statuses[profile.id] = .probing
        let cfSecret = try? credentialStore.loadSecret(account: "cf-secret:\(profile.id)")
        let session = sessionFor(profile: profile)
        let router = EndpointRaceRouter(prober: URLEndpointProber(session: session))

        do {
            let resolved = try await router.resolve(profile: profile, cfAccessClientSecret: cfSecret)
            guard connectionGenerations[profile.id] == gen else { return }
            resolvedEndpoints[profile.id] = resolved

            var updatedProfile = profile
            if updatedProfile.serverId == nil {
                updatedProfile.serverId = resolved.identity.serverId
                updatedProfile.trustedFingerprint = resolved.identity.fingerprint
                try? await database?.upsertServerProfile(updatedProfile)
                if let idx = profiles.firstIndex(where: { $0.id == profile.id }) {
                    profiles[idx] = updatedProfile
                }
            }

            let scopedHeaders = updatedProfile.gateway.scopedHeaders(for: resolved.endpoint, cfAccessClientSecret: cfSecret)
            let api: LoftAPIClient
            if let existing = apiClients[profile.id] {
                await existing.updateBaseURL(resolved.endpoint.url)
                await existing.updateGatewayHeaders(scopedHeaders)
                api = existing
            } else {
                api = LoftAPIClient(
                    profileId: profile.id,
                    baseURL: resolved.endpoint.url,
                    credentialStore: credentialStore,
                    gatewayHeaders: scopedHeaders,
                    session: session
                )
                apiClients[profile.id] = api
            }

            statuses[profile.id] = .connecting(resolved.endpoint.kind)
            try await refreshBootstrapThrowing(for: profile.id, api: api)
            guard connectionGenerations[profile.id] == gen else { return }

            let ws = LoftWebSocketClient(apiClient: api, session: session)
            wsClients[profile.id] = ws
            startWSListener(profileId: profile.id, generation: gen, kind: resolved.endpoint.kind, latencyMs: resolved.latencyMs, ws: ws)
            // Keep status `.connecting` until actual `hello` arrives in WS listener (fixes P1-02)
            try await ws.connect()
        } catch EndpointProbeError.gatewayLoginRequired(let url) {
            statuses[profile.id] = .gatewayAuthRequired(url)
        } catch LoftAPIError.gatewayLoginRequired(let url) {
            statuses[profile.id] = .gatewayAuthRequired(url)
        } catch LoftAPIError.missingCredentials, LoftAPIError.unauthorized {
            statuses[profile.id] = .authRequired
        } catch {
            statuses[profile.id] = .error(error.localizedDescription)
            scheduleReconnect(profileId: profile.id)
        }
    }

    private func scheduleReconnect(profileId: String) {
        reconnectTasks[profileId]?.cancel()
        let attempt = (reconnectAttempts[profileId] ?? 0) + 1
        reconnectAttempts[profileId] = attempt
        let delaySec = min(15.0, pow(2.0, Double(min(attempt - 1, 4))))
        reconnectTasks[profileId] = Task { [weak self] in
            try? await Task.sleep(for: .seconds(delaySec))
            guard let self, !Task.isCancelled else { return }
            guard let profile = self.profiles.first(where: { $0.id == profileId }) else { return }
            await self.connectServer(profile)
        }
    }

    func refreshBootstrap(for profileId: String, api: LoftAPIClient? = nil) async {
        try? await refreshBootstrapThrowing(for: profileId, api: api)
    }

    private func refreshBootstrapThrowing(for profileId: String, api: LoftAPIClient? = nil) async throws {
        guard let client = api ?? apiClients[profileId] else { return }
        let bootstrap = try await client.fetchBootstrap()
        agentsByServer[profileId] = bootstrap.agents ?? []
        botsByServer[profileId] = bootstrap.personalBots ?? []
        channelsByServer[profileId] = bootstrap.botChannels ?? []
        pendingInteractionsByServer[profileId] = bootstrap.pending ?? []

        let mapped = bootstrap.conversations.map { dto in
            ConversationSummary(
                serverProfileId: profileId,
                key: dto.key,
                title: dto.title ?? dto.key,
                agent: dto.agent ?? "claude",
                model: dto.model,
                effort: dto.effort,
                cwd: dto.cwd,
                botId: dto.botId,
                botRole: dto.botRole,
                busy: dto.busy ?? false,
                unreadCount: 0,
                updatedAt: dto.activeAt ?? dto.lastActiveAt ?? dto.updatedAt ?? Int64(Date().timeIntervalSince1970 * 1000),
                syncedSeq: 0
            )
        }
        try? await database?.upsertConversations(mapped)
        if let db = database, let all = try? await db.listConversations() {
            conversations = all
        }
    }

    // MARK: - Messaging, Unified Outbox (P1-03), Attachments, Engine Switch, Interactions

    func sendDraft(for conv: ConversationSummary) async {
        let rawTrimmed = (draftTextByConv[conv.id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let staged = stagedUploadsByConv[conv.id] ?? []
        guard !rawTrimmed.isEmpty || !staged.isEmpty else { return }

        let quotePrefix = quoteByConv[conv.id].map { "> \($0.text.prefix(120))\n\n" } ?? ""
        let trimmed = quotePrefix + rawTrimmed

        draftTextByConv[conv.id] = ""
        quoteByConv.removeValue(forKey: conv.id)
        stagedUploadsByConv[conv.id] = []

        // Always persist into the unified idempotent outbox FIRST (including attachments!) (fixes P1-03)
        let entry = OutboxEntry(
            kind: .conv,
            serverProfileId: conv.serverProfileId,
            convKey: conv.key,
            text: trimmed,
            uploadIds: staged.map(\.id)
        )
        try? await database?.enqueueOutbox(entry)
        await reloadOutbox()

        let optimistic = ChatMessage(
            id: entry.clientMsgId,
            convKey: conv.key,
            seq: (messagesByConv[conv.id]?.last?.seq ?? 0) + 1,
            role: .user,
            text: trimmed.isEmpty ? "[\(staged.count) 个附件]" : trimmed,
            ts: entry.createdAt,
            clientMsgId: entry.clientMsgId
        )
        messagesByConv[conv.id, default: []].append(optimistic)

        await flushOutbox(forServerProfileId: conv.serverProfileId)
    }

    func sendOpenUIAssistantPrompt(serverProfileId: String, convKey: String, prompt: String, payload: [String: String]) async {
        let extra = payload.isEmpty ? "" : "\n" + payload.map { "\($0.key): \($0.value)" }.joined(separator: ", ")
        let text = (prompt + extra).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        // Sends directly to the bound conversation without touching the user's composer draft (fixes P1-07)
        let entry = OutboxEntry(kind: .conv, serverProfileId: serverProfileId, convKey: convKey, text: text)
        try? await database?.enqueueOutbox(entry)
        await reloadOutbox()
        await flushOutbox(forServerProfileId: serverProfileId)
    }

    func stageFileURLs(_ urls: [URL], for conv: ConversationSummary) async {
        guard let api = apiClients[conv.serverProfileId] else { return }
        for url in urls {
            let scoped = url.startAccessingSecurityScopedResource()
            defer { if scoped { url.stopAccessingSecurityScopedResource() } }
            guard let data = try? Data(contentsOf: url) else { continue }
            do {
                let uploaded = try await api.uploadConversationAttachment(
                    convKey: conv.key,
                    data: data,
                    filename: url.lastPathComponent
                )
                stagedUploadsByConv[conv.id, default: []].append(
                    StagedUpload(id: uploaded.id, name: uploaded.name, kind: uploaded.kind, size: uploaded.size)
                )
            } catch {
                lastActionError = "附件上传失败：\(error.localizedDescription)"
            }
        }
    }

    func removeStagedUpload(id: String, for conv: ConversationSummary) {
        stagedUploadsByConv[conv.id]?.removeAll { $0.id == id }
    }

    func pasteClipboardImage(for conv: ConversationSummary) async -> Bool {
        guard let api = apiClients[conv.serverProfileId] else { return false }
        let pb = NSPasteboard.general
        guard let img = NSImage(pasteboard: pb),
              let tiff = img.tiffRepresentation,
              let rep = NSBitmapImageRep(data: tiff),
              let png = rep.representation(using: .png, properties: [:]) else {
            return false
        }
        let filename = "clipboard-\(Int(Date().timeIntervalSince1970)).png"
        do {
            let uploaded = try await api.uploadConversationAttachment(
                convKey: conv.key,
                data: png,
                filename: filename,
                mimeType: "image/png"
            )
            stagedUploadsByConv[conv.id, default: []].append(
                StagedUpload(id: uploaded.id, name: uploaded.name, kind: uploaded.kind, size: uploaded.size)
            )
            return true
        } catch {
            lastActionError = "粘贴图片上传失败：\(error.localizedDescription)"
            return false
        }
    }

    func renameConversation(_ conv: ConversationSummary, title: String) async {
        guard let api = apiClients[conv.serverProfileId] else { return }
        do {
            try await api.renameConversation(convKey: conv.key, title: title)
            if let idx = conversations.firstIndex(where: { $0.id == conv.id }) {
                conversations[idx].title = title
                try? await database?.upsertConversations([conversations[idx]])
            }
        } catch {
            lastActionError = "重命名失败：\(error.localizedDescription)"
        }
    }

    func deleteConversation(_ conv: ConversationSummary) async {
        guard let api = apiClients[conv.serverProfileId] else { return }
        do {
            try await api.deleteConversation(convKey: conv.key)
            conversations.removeAll { $0.id == conv.id }
            messagesByConv.removeValue(forKey: conv.id)
            draftTextByConv.removeValue(forKey: conv.id)
            quoteByConv.removeValue(forKey: conv.id)
            try? await database?.deleteConversation(serverProfileId: conv.serverProfileId, convKey: conv.key)
            let tab = WorkspaceTab.conversation(serverProfileId: conv.serverProfileId, convKey: conv.key)
            closeTab(tab)
        } catch {
            lastActionError = "删除会话失败：\(error.localizedDescription)"
        }
    }

    func forkConversation(_ conv: ConversationSummary) async {
        guard let api = apiClients[conv.serverProfileId] else { return }
        do {
            let dto = try await api.forkConversation(convKey: conv.key)
            let summary = ConversationSummary(
                serverProfileId: conv.serverProfileId,
                key: dto.key,
                title: dto.title ?? dto.key,
                agent: dto.agent ?? conv.agent,
                model: dto.model,
                effort: dto.effort,
                cwd: dto.cwd,
                botId: dto.botId,
                botRole: dto.botRole,
                busy: dto.busy ?? false,
                unreadCount: 0,
                updatedAt: Int64(Date().timeIntervalSince1970 * 1000),
                syncedSeq: 0
            )
            try? await database?.upsertConversations([summary])
            conversations.insert(summary, at: 0)
            await openConversation(serverProfileId: conv.serverProfileId, convKey: summary.key)
        } catch {
            lastActionError = "分叉会话失败：\(error.localizedDescription)"
        }
    }

    func fetchAttachmentImage(serverProfileId: String, path: String) async -> NSImage? {
        guard let api = apiClients[serverProfileId],
              let data = try? await api.downloadFileData(path: path) else {
            return nil
        }
        return NSImage(data: data)
    }

    func loadModels(for conv: ConversationSummary) async {
        guard let api = apiClients[conv.serverProfileId] else { return }
        do {
            modelsByConv[conv.id] = try await api.fetchConversationModels(convKey: conv.key)
        } catch {
            lastActionError = "加载模型列表失败：\(error.localizedDescription)"
        }
    }

    func switchEngine(for conv: ConversationSummary, agent: String, model: String? = nil, effort: String? = nil) async {
        guard let api = apiClients[conv.serverProfileId] else { return }
        do {
            try await api.switchEngine(convKey: conv.key, agent: agent, model: model, effort: effort)
            if let idx = conversations.firstIndex(where: { $0.id == conv.id }) {
                conversations[idx].agent = agent
                if let model { conversations[idx].model = model }
                if let effort { conversations[idx].effort = effort }
                try? await database?.upsertConversations([conversations[idx]])
            }
            await loadModels(for: conv)
        } catch {
            lastActionError = "切换引擎/模型失败：\(error.localizedDescription)"
        }
    }

    func stopConversation(_ conv: ConversationSummary) async {
        guard let api = apiClients[conv.serverProfileId] else { return }
        do {
            try await api.performConversationAction(convKey: conv.key, action: "stop")
        } catch {
            lastActionError = "停止执行失败：\(error.localizedDescription)"
        }
    }

    func sendChannelMessage(
        serverProfileId: String,
        channelId: String,
        text: String,
        topicId: String? = nil,
        targetBotIds: [String],
        replyToId: String? = nil,
        quoteText: String? = nil
    ) async {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        let entry = OutboxEntry(
            clientMsgId: "chmsg_\(UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased())",
            kind: .channel,
            serverProfileId: serverProfileId,
            convKey: channelId,
            text: trimmed,
            topicId: topicId,
            targetBotIds: targetBotIds,
            replyToId: replyToId,
            quoteText: quoteText
        )
        try? await database?.enqueueOutbox(entry)
        await reloadOutbox()
        await flushOutbox(forServerProfileId: serverProfileId)
    }

    func stopChannel(serverProfileId: String, channelId: String) async {
        guard let api = apiClients[serverProfileId] else { return }
        do {
            try await api.stopChannel(channelId: channelId)
        } catch {
            lastActionError = "停止群组失败：\(error.localizedDescription)"
        }
    }

    func decideInteraction(serverProfileId: String, id: String, decision: String) async {
        guard let ws = wsClients[serverProfileId] else { return }
        do {
            try await ws.decideInteraction(id: id, decision: decision)
        } catch {
            lastActionError = "审批提交失败：\(error.localizedDescription)"
        }
    }

    func decideBatch(serverProfileId: String, ids: [String], decision: String) async {
        guard let ws = wsClients[serverProfileId] else { return }
        do {
            try await ws.decideBatchInteractions(ids: ids, decision: decision)
        } catch {
            lastActionError = "批量审批失败：\(error.localizedDescription)"
        }
    }

    func selectQuestionOption(serverProfileId: String, id: String, questionIndex: Int, optionIndex: Int, selected: Bool) async {
        guard let ws = wsClients[serverProfileId] else { return }
        try? await ws.selectQuestionOption(id: id, questionIndex: questionIndex, optionIndex: optionIndex, selected: selected)
    }

    func submitQuestion(serverProfileId: String, id: String) async {
        guard let ws = wsClients[serverProfileId] else { return }
        do {
            try await ws.submitQuestion(id: id)
        } catch {
            lastActionError = "提交回答失败：\(error.localizedDescription)"
        }
    }

    func skipQuestion(serverProfileId: String, id: String) async {
        guard let ws = wsClients[serverProfileId] else { return }
        try? await ws.skipQuestion(id: id)
    }

    func answerQuestionText(serverProfileId: String, id: String, text: String) async {
        guard let ws = wsClients[serverProfileId] else { return }
        do {
            try await ws.answerQuestionText(id: id, text: text)
        } catch {
            lastActionError = "提交作答失败：\(error.localizedDescription)"
        }
    }

    func refreshQuota(for profileId: String) async {
        guard let api = apiClients[profileId] else { return }
        if let resp = try? await api.fetchQuotas() {
            quotasByServer[profileId] = resp.quotas
        }
    }

    func refreshAllQuotas() async {
        for profile in profiles where statuses[profile.id]?.isConnected == true {
            await refreshQuota(for: profile.id)
        }
    }

    func refreshDevices(for profileId: String) async {
        guard let api = apiClients[profileId] else { return }
        if let list = try? await api.listDevices() {
            devicesByServer[profileId] = list
        }
    }

    func revokeDevice(profileId: String, deviceId: String) async {
        guard let api = apiClients[profileId] else { return }
        try? await api.revokeDevice(deviceId: deviceId)
        await refreshDevices(for: profileId)
    }

    // MARK: - Workspace, Git & Terminals

    func fetchWorkspaceTree(conv: ConversationSummary, path: String = "") async throws -> WorkspaceTreeResponse {
        guard let api = apiClients[conv.serverProfileId] else { throw LoftAPIError.missingCredentials }
        return try await api.fetchWorkspaceTree(convKey: conv.key, path: path)
    }

    func fetchWorkspaceText(conv: ConversationSummary, path: String) async throws -> WorkspaceTextResponse {
        guard let api = apiClients[conv.serverProfileId] else { throw LoftAPIError.missingCredentials }
        return try await api.fetchWorkspaceText(convKey: conv.key, path: path)
    }

    func fetchGitStatus(conv: ConversationSummary) async throws -> GitStatusResponse {
        guard let api = apiClients[conv.serverProfileId] else { throw LoftAPIError.missingCredentials }
        return try await api.fetchGitStatus(convKey: conv.key)
    }

    func fetchGitDiff(conv: ConversationSummary, path: String, staged: Bool) async throws -> GitDiffResponse {
        guard let api = apiClients[conv.serverProfileId] else { throw LoftAPIError.missingCredentials }
        return try await api.fetchGitDiff(convKey: conv.key, path: path, staged: staged)
    }

    func gitStage(conv: ConversationSummary, path: String) async {
        guard let api = apiClients[conv.serverProfileId] else { return }
        do {
            try await api.gitStage(convKey: conv.key, paths: [path])
        } catch {
            lastActionError = "暂存失败：\(error.localizedDescription)"
        }
    }

    func gitUnstage(conv: ConversationSummary, path: String) async {
        guard let api = apiClients[conv.serverProfileId] else { return }
        do {
            try await api.gitUnstage(convKey: conv.key, paths: [path])
        } catch {
            lastActionError = "取消暂存失败：\(error.localizedDescription)"
        }
    }

    func listTerminals(serverProfileId: String) async -> TerminalsListResponse? {
        guard let api = apiClients[serverProfileId] else { return nil }
        return try? await api.listTerminals()
    }

    func createTerminal(serverProfileId: String, cwd: String?) async -> TerminalInfo? {
        guard let api = apiClients[serverProfileId] else { return nil }
        return try? await api.createTerminal(cwd: cwd)
    }

    func killTerminal(serverProfileId: String, id: String) async {
        guard let api = apiClients[serverProfileId] else { return }
        try? await api.killTerminal(id: id)
    }

    func makeTerminalClient(serverProfileId: String) -> LoftTerminalClient? {
        guard let api = apiClients[serverProfileId],
              let profile = profiles.first(where: { $0.id == serverProfileId }) else {
            return nil
        }
        return LoftTerminalClient(apiClient: api, session: sessionFor(profile: profile))
    }

    // MARK: - New Conversations, Memos, Directory Sync, Local Server & Voice

    func listDirs(serverProfileId: String, path: String = "") async -> WorkspaceDirListing? {
        guard let api = apiClients[serverProfileId] else { return nil }
        return try? await api.listDirs(path: path)
    }

    func createAndOpenConversation(serverProfileId: String, agent: String, cwd: String?, worktree: Bool) async throws {
        guard let api = apiClients[serverProfileId] else { throw LoftAPIError.missingCredentials }
        let dto = try await api.createConversation(agent: agent, cwd: cwd, worktree: worktree)
        let summary = ConversationSummary(
            serverProfileId: serverProfileId,
            key: dto.key,
            title: dto.title ?? dto.key,
            agent: dto.agent ?? agent,
            model: dto.model,
            effort: dto.effort,
            cwd: dto.cwd,
            botId: dto.botId,
            botRole: dto.botRole,
            busy: dto.busy ?? false,
            unreadCount: 0,
            updatedAt: Int64(Date().timeIntervalSince1970 * 1000),
            syncedSeq: 0
        )
        try? await database?.upsertConversations([summary])
        if let db = database, let all = try? await db.listConversations() {
            conversations = all
        } else {
            conversations.insert(summary, at: 0)
        }
        await openConversation(serverProfileId: serverProfileId, convKey: summary.key)
    }

    func listMemoSources(serverProfileId: String) async -> [MemoSourceItem] {
        guard let api = apiClients[serverProfileId] else { return [] }
        return (try? await api.listMemoSources()) ?? []
    }

    func listMemoTree(serverProfileId: String, sourceId: String, path: String) async -> MemoTreeResponse? {
        guard let api = apiClients[serverProfileId] else { return nil }
        return try? await api.listMemoTree(sourceId: sourceId, path: path)
    }

    func readMemoFile(serverProfileId: String, sourceId: String, path: String) async -> MemoFileResponse? {
        guard let api = apiClients[serverProfileId] else { return nil }
        return try? await api.readMemoFile(sourceId: sourceId, path: path)
    }

    func saveMemoFile(serverProfileId: String, sourceId: String, path: String, text: String, version: String?) async throws -> MemoSaveResponse {
        guard let api = apiClients[serverProfileId] else { throw LoftAPIError.missingCredentials }
        return try await api.saveMemoFile(sourceId: sourceId, path: path, text: text, version: version)
    }

    func syncDirectoryFromServer(profileId: String) async -> Int {
        guard let api = apiClients[profileId],
              let dir = try? await api.fetchDirectory() else {
            return 0
        }
        var added = 0
        for item in dir.list {
            let exists = profiles.contains { p in
                (item.serverId != nil && p.serverId == item.serverId) ||
                p.endpoints.contains { $0.url.absoluteString == item.url }
            }
            if exists { continue }
            var endpoints = item.endpoints ?? []
            if endpoints.isEmpty, let url = URL(string: item.url) {
                endpoints = [ServerEndpoint(kind: .wan, url: url)]
            }
            guard !endpoints.isEmpty else { continue }
            // Scope directory-imported ID by hub profileId to prevent cross-hub collisions (fixes P1-08)
            let peer = ServerProfile(
                id: "hub_\(profileId)_\(item.id)",
                serverId: item.serverId,
                name: item.name,
                icon: item.icon ?? "🌐",
                endpoints: endpoints
            )
            try? await database?.upsertServerProfile(peer)
            profiles.append(peer)
            added += 1
        }
        if added > 0 {
            await reconnectAll()
        }
        return added
    }

    func refreshLocalServerStatus() async {
        localServerSnapshot = await LocalServerManager.inspect()
    }

    func restartLocalServer() async {
        _ = await LocalServerManager.restartService()
        try? await Task.sleep(for: .seconds(1.5))
        await refreshLocalServerStatus()
        await reconnectAll()
    }

    func stopLocalServer() async {
        _ = await LocalServerManager.stopService()
        try? await Task.sleep(for: .seconds(1))
        await refreshLocalServerStatus()
    }

    func startVoiceCall(for conv: ConversationSummary) async {
        guard let ws = wsClients[conv.serverProfileId] else { return }
        do {
            try await ws.startRealtimeVoice(convKey: conv.key)
            try voiceCall.start(serverProfileId: conv.serverProfileId, convKey: conv.key) { pcm in
                Task { await ws.sendRealtimeAudio(pcm) }
            }
        } catch {
            voiceCall.stop()
            liveStatusByConv[conv.id] = "语音启动失败：\(error.localizedDescription)"
        }
    }

    func stopVoiceCall() async {
        let srv = voiceCall.activeServerProfileId
        let key = voiceCall.activeConvKey
        voiceCall.stop()
        if let srv, let key, let ws = wsClients[srv] {
            try? await ws.stopRealtimeVoice(convKey: key)
        }
    }

    // MARK: - Tasks & Memory

    func listTasks(serverProfileId: String) async -> TasksListResponse? {
        guard let api = apiClients[serverProfileId] else { return nil }
        return try? await api.listTasks()
    }

    func runTaskNow(serverProfileId: String, id: String) async {
        guard let api = apiClients[serverProfileId] else { return }
        try? await api.runTaskNow(id: id)
    }

    func setTaskEnabled(serverProfileId: String, id: String, enabled: Bool) async {
        guard let api = apiClients[serverProfileId] else { return }
        try? await api.setTaskEnabled(id: id, enabled: enabled)
    }

    func deleteTask(serverProfileId: String, id: String) async {
        guard let api = apiClients[serverProfileId] else { return }
        try? await api.deleteTask(id: id)
    }

    func fetchMemoryOverview(serverProfileId: String) async -> MemoryOverviewResponse? {
        guard let api = apiClients[serverProfileId] else { return nil }
        return try? await api.fetchMemoryOverview()
    }

    func addMemoryItem(serverProfileId: String, text: String, tier: String) async {
        guard let api = apiClients[serverProfileId] else { return }
        try? await api.addMemoryItem(text: text, tier: tier)
    }

    func deleteMemoryItem(serverProfileId: String, id: String) async {
        guard let api = apiClients[serverProfileId] else { return }
        try? await api.deleteMemoryItem(id: id)
    }

    // MARK: - Background Watchers & WS Dispatch

    private func startNetworkWatcher() {
        netMonitorTask?.cancel()
        netMonitorTask = Task { [weak self] in
            guard let self else { return }
            var lastGen: UInt64 = 0
            for await snapshot in networkObserver.updates() {
                self.networkSnapshot = snapshot
                if snapshot.generation > 1 && snapshot.generation != lastGen && snapshot.isSatisfied {
                    lastGen = snapshot.generation
                    self.reconnectAttempts.removeAll()
                    await self.reconnectAll()
                } else {
                    lastGen = snapshot.generation
                }
            }
        }
    }

    private func startQuotaPoller() {
        quotaTimerTask?.cancel()
        quotaTimerTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(300))
                guard let self, !Task.isCancelled else { return }
                await self.refreshAllQuotas()
            }
        }
    }

    private func startWSListener(profileId: String, generation: UInt64, kind: EndpointKind, latencyMs: Int, ws: LoftWebSocketClient) {
        wsTasks[profileId]?.cancel()
        wsTasks[profileId] = Task { [weak self] in
            let stream = await ws.events()
            for await event in stream {
                guard let self, !Task.isCancelled, self.connectionGenerations[profileId] == generation else { return }
                switch event {
                case .connected(let epoch, _, _):
                    // Mark `.connected` ONLY after server `hello` succeeds (fixes P1-02)
                    if self.serverEpochByProfile[profileId] != epoch {
                        self.serverEpochByProfile[profileId] = epoch
                        self.lastHubSeqByConv = self.lastHubSeqByConv.filter { !$0.key.hasPrefix("\(profileId)::") }
                    }
                    self.reconnectAttempts[profileId] = 0
                    self.statuses[profileId] = .connected(kind, latencyMs: latencyMs)
                    for tab in self.openTabs where tab.serverProfileId == profileId {
                        switch tab {
                        case .conversation(_, let key):
                            let fullId = "\(profileId)::\(key)"
                            let since = self.lastHubSeqByConv[fullId] ?? 0
                            try? await ws.subscribe(convKey: key, since: since)
                        case .channel(_, let chId):
                            try? await ws.subscribeChannel(channelId: chId)
                        }
                    }
                    await self.flushOutbox(forServerProfileId: profileId)
                    await self.refreshQuota(for: profileId)

                case .disconnected(let reason, let revoked, let failedToken):
                    if self.voiceCall.activeServerProfileId == profileId {
                        self.voiceCall.stop()
                    }
                    if revoked {
                        if let api = self.apiClients[profileId],
                           let failedToken,
                           (try? await api.recoverAfterSocketAuthFailure(failedAccessToken: failedToken)) != nil,
                           let profile = self.profiles.first(where: { $0.id == profileId }) {
                            await self.connectServer(profile)
                        } else {
                            await self.apiClients[profileId]?.clearStoredCredentials()
                            self.statuses[profileId] = .authRequired
                        }
                    } else {
                        self.statuses[profileId] = .error(reason)
                        self.scheduleReconnect(profileId: profileId)
                    }

                case .streamDelta(let convKey, let delta):
                    let fullId = "\(profileId)::\(convKey)"
                    self.liveStatusByConv[fullId] = nil
                    var list = self.messagesByConv[fullId] ?? []
                    if let lastIdx = list.indices.last, list[lastIdx].isStreaming {
                        list[lastIdx].text += delta
                    } else {
                        list.append(ChatMessage(
                            id: "stream_\(UUID().uuidString)",
                            convKey: convKey,
                            seq: (list.last?.seq ?? 0) + 1,
                            role: .assistant,
                            text: delta,
                            ts: Int64(Date().timeIntervalSince1970 * 1000),
                            isStreaming: true
                        ))
                    }
                    self.messagesByConv[fullId] = list

                case .streamStep(let convKey, _, let text):
                    let fullId = "\(profileId)::\(convKey)"
                    var list = self.messagesByConv[fullId] ?? []
                    if let lastIdx = list.indices.last, list[lastIdx].isStreaming {
                        list[lastIdx].steps.append(text)
                    } else {
                        list.append(ChatMessage(
                            id: "stream_\(UUID().uuidString)",
                            convKey: convKey,
                            seq: (list.last?.seq ?? 0) + 1,
                            role: .assistant,
                            text: "",
                            steps: [text],
                            ts: Int64(Date().timeIntervalSince1970 * 1000),
                            isStreaming: true
                        ))
                    }
                    self.messagesByConv[fullId] = list

                case .streamStatus(let convKey, let text):
                    self.liveStatusByConv["\(profileId)::\(convKey)"] = text

                case .streamResult(let convKey, _, _):
                    let fullId = "\(profileId)::\(convKey)"
                    self.liveStatusByConv[fullId] = nil
                    await self.syncConversationDelta(serverProfileId: profileId, convKey: convKey)

                case .streamError(let convKey, let message):
                    let fullId = "\(profileId)::\(convKey)"
                    self.liveStatusByConv[fullId] = "错误：\(message)"

                case .streamUser(let convKey, _):
                    await self.syncConversationDelta(serverProfileId: profileId, convKey: convKey)

                case .conversationUpdated(let convKey, let title, let busy, let agent, let model, let effort):
                    let fullId = "\(profileId)::\(convKey)"
                    if let idx = self.conversations.firstIndex(where: { $0.id == fullId }) {
                        if let title { self.conversations[idx].title = title }
                        if let busy { self.conversations[idx].busy = busy }
                        if let agent { self.conversations[idx].agent = agent }
                        if let model { self.conversations[idx].model = model }
                        if let effort { self.conversations[idx].effort = effort }
                    }

                case .hubSeq(let convKey, let seq):
                    let fullId = "\(profileId)::\(convKey)"
                    if seq > (self.lastHubSeqByConv[fullId] ?? 0) {
                        self.lastHubSeqByConv[fullId] = seq
                    }

                case .replay(let convKey, let reset, let latestConvSeq, let seq, let busy, let pending):
                    let fullId = "\(profileId)::\(convKey)"
                    if seq > (self.lastHubSeqByConv[fullId] ?? 0) {
                        self.lastHubSeqByConv[fullId] = seq
                    }
                    if let idx = self.conversations.firstIndex(where: { $0.id == fullId }) {
                        self.conversations[idx].busy = busy
                    }
                    self.mergePendingInteractions(profileId: profileId, convKey: convKey, incoming: pending)
                    if reset {
                        self.messagesByConv[fullId]?.removeAll { $0.isStreaming }
                    }
                    if reset || latestConvSeq != nil {
                        await self.syncConversationDelta(serverProfileId: profileId, convKey: convKey)
                    }

                case .interactionUpdated(let record):
                    var list = self.pendingInteractionsByServer[profileId] ?? []
                    if let idx = list.firstIndex(where: { $0.id == record.id }) {
                        list[idx] = record
                    } else {
                        list.append(record)
                        if record.settled == nil {
                            NotificationManager.shared.deliverIfAppropriate(
                                title: "待处理：\(record.spec.title)",
                                body: record.spec.detail ?? "需要你的确认",
                                threadIdentifier: record.convKey
                            )
                        }
                    }
                    self.pendingInteractionsByServer[profileId] = list.filter { $0.settled == nil }

                case .channelMessage(let channelId, let msg):
                    self.channelMessageTopicMap["\(profileId)::\(channelId)::\(msg.id)"] = msg.topicId
                    let bucket = self.channelMessageBucketKey(serverProfileId: profileId, channelId: channelId, topicId: msg.topicId)
                    var list = self.channelMessagesById[bucket] ?? []
                    if let idx = list.firstIndex(where: { $0.id == msg.id }) {
                        list[idx] = msg
                    } else {
                        list.append(msg)
                        list.sort { $0.seq < $1.seq }
                    }
                    self.channelMessagesById[bucket] = list

                case .channelDelta(let channelId, let messageId, let botId, let delta):
                    // Bind delta strictly to the message's ORIGINAL topic (fixes P1-05)
                    let msgKey = "\(profileId)::\(channelId)::\(messageId)"
                    let boundTopic: String?
                    if let mapped = self.channelMessageTopicMap[msgKey] {
                        boundTopic = mapped
                    } else {
                        let current = self.channelTopicIdByKey["\(profileId)::ch::\(channelId)"]
                        self.channelMessageTopicMap[msgKey] = current
                        boundTopic = current
                    }
                    let bucket = self.channelMessageBucketKey(serverProfileId: profileId, channelId: channelId, topicId: boundTopic)
                    var list = self.channelMessagesById[bucket] ?? []
                    if let idx = list.firstIndex(where: { $0.id == messageId }) {
                        list[idx].text += delta
                        list[idx].isStreaming = true
                    } else {
                        let botName = self.channelsByServer[profileId]?
                            .first(where: { $0.id == channelId })?.bots?
                            .first(where: { $0.botId == botId })?.name ?? botId
                        list.append(ChannelMessage(
                            id: messageId,
                            channelId: channelId,
                            seq: (list.last?.seq ?? 0) + 1,
                            authorKind: "bot",
                            authorId: botId,
                            authorName: botName,
                            text: delta,
                            topicId: boundTopic,
                            createdAt: Int64(Date().timeIntervalSince1970 * 1000),
                            isStreaming: true
                        ))
                    }
                    self.channelMessagesById[bucket] = list

                case .channelStep(let channelId, let messageId, _, let kind, let text):
                    let msgKey = "\(profileId)::\(channelId)::\(messageId)"
                    let boundTopic = self.channelMessageTopicMap[msgKey] ?? self.channelTopicIdByKey["\(profileId)::ch::\(channelId)"]
                    let bucket = self.channelMessageBucketKey(serverProfileId: profileId, channelId: channelId, topicId: boundTopic)
                    if var list = self.channelMessagesById[bucket],
                       let idx = list.firstIndex(where: { $0.id == messageId }) {
                        list[idx].steps.append(ChannelMessageStep(kind: kind, text: text))
                        self.channelMessagesById[bucket] = list
                    }

                case .channelSchedule(let channelId, let items):
                    self.channelScheduleById["\(profileId)::ch::\(channelId)"] = items

                case .channelsChanged, .botsChanged:
                    await self.refreshBootstrap(for: profileId)

                case .notice(let title, let body, let convKey):
                    NotificationManager.shared.deliverIfAppropriate(title: title, body: body, threadIdentifier: convKey)

                case .realtimeAudio(let pcm):
                    // Only route audio belonging to the active voice call's server (fixes P2-04)
                    if self.voiceCall.activeServerProfileId == profileId {
                        self.voiceCall.playIncomingPCM(pcm)
                    }

                case .realtimeEvent(let convKey, let type, let role, let text):
                    guard self.voiceCall.activeServerProfileId == profileId,
                          self.voiceCall.activeConvKey == convKey else {
                        break
                    }
                    if type == "transcript", let text {
                        self.voiceCall.appendTranscript(role: role, delta: text, done: false)
                    } else if type == "transcript_done", let text {
                        self.voiceCall.appendTranscript(role: role, delta: text, done: true)
                    } else if type == "closed" {
                        self.voiceCall.stop()
                    }

                case .rawFrame:
                    break
                }
            }
        }
    }

    private func mergePendingInteractions(profileId: String, convKey: String, incoming: [InteractionRecord]) {
        var existing = (pendingInteractionsByServer[profileId] ?? []).filter { $0.convKey != convKey }
        existing.append(contentsOf: incoming.filter { $0.settled == nil })
        pendingInteractionsByServer[profileId] = existing
    }

    /// Paginates through ALL available `hasMore` delta pages (fixes P1-04).
    private func syncConversationDelta(serverProfileId: String, convKey: String) async {
        guard let api = apiClients[serverProfileId] else { return }
        var afterSeq = (try? await database?.syncedSeq(serverProfileId: serverProfileId, convKey: convKey)) ?? 0
        var anyUpdated = false

        for _ in 0..<50 {
            guard let delta = try? await api.fetchSyncDelta(convKey: convKey, afterSeq: afterSeq, limit: 100) else {
                break
            }
            let mapped = delta.messages.map { dto in
                ChatMessage(
                    id: dto.id,
                    convKey: convKey,
                    seq: dto.seq,
                    role: MessageRole(rawValue: dto.role) ?? .assistant,
                    agent: dto.agent,
                    model: dto.model,
                    text: dto.text,
                    steps: dto.steps ?? [],
                    attachments: dto.attachments ?? [],
                    footer: dto.footer,
                    ts: dto.ts
                )
            }
            if !mapped.isEmpty {
                let maxSeq = (try? await database?.upsertMessages(mapped, serverProfileId: serverProfileId)) ?? afterSeq
                afterSeq = max(afterSeq, maxSeq)
                anyUpdated = true
            }
            if !delta.hasMore || mapped.isEmpty {
                break
            }
        }

        if anyUpdated,
           let db = database,
           let merged = try? await db.listMessages(serverProfileId: serverProfileId, convKey: convKey) {
            messagesByConv["\(serverProfileId)::\(convKey)"] = merged
        }
    }

    /// Paginates through ALL available `hasMore` channel delta pages with explicit topic isolation (fixes P1-04 & P1-05).
    private func syncChannelDelta(serverProfileId: String, channelId: String, topicId: String? = nil) async {
        guard let api = apiClients[serverProfileId] else { return }
        let bucket = channelMessageBucketKey(serverProfileId: serverProfileId, channelId: channelId, topicId: topicId)
        var afterSeq = channelMessagesById[bucket]?.last?.seq ?? 0
        if afterSeq == 0 {
            if let page = try? await api.fetchChannelMessagesPage(channelId: channelId, topicId: topicId, beforeSeq: nil, limit: 60) {
                for m in page.messages {
                    channelMessageTopicMap["\(serverProfileId)::\(channelId)::\(m.id)"] = m.topicId
                }
                channelMessagesById[bucket] = page.messages.sorted { $0.seq < $1.seq }
                channelHasMoreById[bucket] = page.hasMore
                return
            }
        }

        var list = channelMessagesById[bucket] ?? []
        for _ in 0..<50 {
            guard let delta = try? await api.fetchChannelDelta(channelId: channelId, afterSeq: afterSeq, topicId: topicId, limit: 100) else {
                break
            }
            for msg in delta.messages {
                channelMessageTopicMap["\(serverProfileId)::\(channelId)::\(msg.id)"] = msg.topicId
                if let idx = list.firstIndex(where: { $0.id == msg.id }) {
                    list[idx] = msg
                } else {
                    list.append(msg)
                }
                afterSeq = max(afterSeq, msg.seq)
            }
            if !delta.hasMore || delta.messages.isEmpty {
                break
            }
        }
        list.sort { $0.seq < $1.seq }
        channelMessagesById[bucket] = list
    }

    private func flushOutbox(forServerProfileId profileId: String) async {
        guard let db = database else { return }
        guard let entries = try? await db.pendingOutbox(serverProfileId: profileId), !entries.isEmpty else { return }
        for entry in entries {
            // Protect against double-triggering after 24h backend idempotency window expires (fixes P1-03)
            if entry.isPastIdempotencyWindow {
                try? await db.markOutboxAttempt(clientMsgId: entry.clientMsgId, error: "已超过 24 小时幂等期，请手动确认是否重发")
                continue
            }
            do {
                switch entry.kind {
                case .conv:
                    guard let ws = wsClients[profileId] else { continue }
                    try await ws.sendMessage(
                        convKey: entry.convKey,
                        text: entry.text,
                        clientMsgId: entry.clientMsgId,
                        uploads: entry.uploadIds
                    )
                case .channel:
                    guard let api = apiClients[profileId] else { continue }
                    try await api.sendChannelMessage(
                        channelId: entry.convKey,
                        text: entry.text,
                        clientMsgId: entry.clientMsgId,
                        topicId: entry.topicId,
                        targetBotIds: entry.targetBotIds,
                        uploads: entry.uploadIds,
                        replyToId: entry.replyToId,
                        quoteText: entry.quoteText
                    )
                }
                try await db.removeOutbox(clientMsgId: entry.clientMsgId)
            } catch {
                try? await db.markOutboxAttempt(clientMsgId: entry.clientMsgId, error: error.localizedDescription)
                // Continue flushing other independent entries rather than head-of-line blocking everything
                continue
            }
        }
        await reloadOutbox()
    }

    private func reloadOutbox() async {
        guard let db = database, let entries = try? await db.pendingOutbox() else { return }
        var grouped: [String: [OutboxEntry]] = [:]
        for entry in entries {
            let key = entry.kind == .channel
                ? channelMessageBucketKey(serverProfileId: entry.serverProfileId, channelId: entry.convKey, topicId: entry.topicId)
                : "\(entry.serverProfileId)::\(entry.convKey)"
            grouped[key, default: []].append(entry)
        }
        outboxByConv = grouped
    }

    /// Reuses a single URLSession per server profile (invalidated on removeServer) to prevent session leaks.
    private func sessionFor(profile: ServerProfile) -> URLSession {
        if let existing = sessionsByServer[profile.id] {
            return existing
        }
        let delegate = TOFUTrustDelegate(pinnedHostFingerprints: profile.trustedTLSCertFingerprints)
        let session = URLSession(configuration: .default, delegate: delegate, delegateQueue: nil)
        sessionsByServer[profile.id] = session
        return session
    }

    private static func defaultDatabaseURL() throws -> URL {
        let base = try FileManager.default.url(
            for: .applicationSupportDirectory,
            in: .userDomainMask,
            appropriateFor: nil,
            create: true
        )
        let dir = base.appendingPathComponent("AgentLoftMac", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir.appendingPathComponent("loft-cache.sqlite")
    }
}
