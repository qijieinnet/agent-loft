import Foundation
import LoftKit
import Observation

@MainActor
@Observable
final class FleetStore {
    var profiles: [ServerProfile] = []
    var statuses: [String: ServerConnectionStatus] = [:]
    var resolvedEndpoints: [String: ResolvedEndpoint] = [:]
    var conversations: [ConversationSummary] = []
    var messagesByConv: [String: [ChatMessage]] = [:]
    var outboxByConv: [String: [OutboxEntry]] = [:]

    var selectedServerFilterId: String? = nil // nil = 全部融合视图
    var openTabs: [ConversationSummary] = []
    var activeConversationId: String? = nil
    var inspectorVisible: Bool = false
    var showAddServerSheet: Bool = false
    var composerText: String = ""
    var networkSnapshot: NetworkSnapshot = NetworkSnapshot(isSatisfied: true, interfaceKind: .other)

    private var database: LoftDatabase?
    private let credentialStore: CredentialStore = KeychainCredentialStore()
    private let networkObserver = NetworkPathObserver()
    private var apiClients: [String: LoftAPIClient] = [:]
    private var wsClients: [String: LoftWebSocketClient] = [:]
    private var wsTasks: [String: Task<Void, Never>] = [:]
    private var netMonitorTask: Task<Void, Never>?
    private var bootstrapped = false

    var filteredConversations: [ConversationSummary] {
        let base = selectedServerFilterId == nil
            ? conversations
            : conversations.filter { $0.serverProfileId == selectedServerFilterId }
        return base.sorted { $0.updatedAt > $1.updatedAt }
    }

    var activeConversation: ConversationSummary? {
        guard let activeConversationId else { return nil }
        return conversations.first { $0.id == activeConversationId }
            ?? openTabs.first { $0.id == activeConversationId }
    }

    var activeMessages: [ChatMessage] {
        guard let activeConversationId else { return [] }
        return messagesByConv[activeConversationId] ?? []
    }

    var activeOutbox: [OutboxEntry] {
        guard let activeConversationId else { return [] }
        return outboxByConv[activeConversationId] ?? []
    }

    var connectedCount: Int {
        statuses.values.filter(\.isConnected).count
    }

    var menuBarSymbolName: String {
        if !networkSnapshot.isSatisfied { return "wifi.slash" }
        if connectedCount > 0 { return "sparkles" }
        return "bolt.horizontal.circle"
    }

    func bootstrapIfNeeded() async {
        guard !bootstrapped else { return }
        bootstrapped = true

        do {
            let dbURL = try Self.defaultDatabaseURL()
            let db = try LoftDatabase(path: dbURL.path)
            self.database = db
            self.profiles = try await db.listServerProfiles()
            self.conversations = try await db.listConversations()
            await reloadOutbox()
        } catch {
            // Fall back to in-memory cache so UI still boots cleanly.
            self.database = try? LoftDatabase(path: ":memory:")
        }

        if profiles.isEmpty {
            // Pre-populate loopback candidate without forcing modal copy.
            let local = ServerProfile(
                id: "local-default",
                name: "本机",
                icon: "💻",
                endpoints: [
                    ServerEndpoint(kind: .local, url: URL(string: "http://127.0.0.1:8800")!, label: "127.0.0.1:8800")
                ]
            )
            profiles = [local]
            try? await database?.upsertServerProfile(local)
        }

        startNetworkWatcher()
        await reconnectAll()
    }

    func selectConversation(_ conv: ConversationSummary) async {
        activeConversationId = conv.id
        if !openTabs.contains(where: { $0.id == conv.id }) {
            openTabs.append(conv)
        }
        if let db = database,
           let cached = try? await db.listMessages(serverProfileId: conv.serverProfileId, convKey: conv.key) {
            messagesByConv[conv.id] = cached
        }
        await syncConversationDelta(conv)
    }

    func closeTab(_ conv: ConversationSummary) {
        openTabs.removeAll { $0.id == conv.id }
        if activeConversationId == conv.id {
            activeConversationId = openTabs.last?.id
        }
    }

    func addOrUpdateServer(
        name: String,
        icon: String,
        endpoints: [ServerEndpoint],
        identity: ServerIdentity?,
        cfAccessClientId: String?,
        cfAccessClientSecret: String?,
        username: String?,
        password: String
    ) async throws {
        var profile = ServerProfile(
            serverId: identity?.serverId,
            trustedFingerprint: identity?.fingerprint,
            name: name.isEmpty ? (identity?.name ?? "服务器") : name,
            icon: icon.isEmpty ? (identity?.icon ?? "🖥️") : icon,
            endpoints: endpoints,
            gateway: GatewayAuthConfig(cfAccessClientId: cfAccessClientId?.isEmpty == true ? nil : cfAccessClientId)
        )
        if let secret = cfAccessClientSecret, !secret.isEmpty {
            try credentialStore.saveSecret(secret, account: "cf-secret:\(profile.id)")
        }

        let headers = gatewayHeaders(for: profile)
        let router = EndpointRaceRouter(prober: URLEndpointProber(session: makeSession(for: profile)))
        let resolved = try await router.resolve(profile: profile, gatewayHeaders: headers)
        profile.serverId = resolved.identity.serverId
        profile.trustedFingerprint = resolved.identity.fingerprint
        profile.updatedAt = Date()

        let api = LoftAPIClient(
            profileId: profile.id,
            baseURL: resolved.endpoint.url,
            credentialStore: credentialStore,
            gatewayHeaders: headers,
            session: makeSession(for: profile)
        )

        if !password.isEmpty {
            let deviceName = Host.current().localizedName ?? "Mac"
            _ = try await api.deviceLogin(
                name: username?.isEmpty == true ? nil : username,
                password: password,
                deviceName: deviceName,
                platform: "macos"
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
        wsTasks[profile.id]?.cancel()
        wsTasks.removeValue(forKey: profile.id)
        if let ws = wsClients.removeValue(forKey: profile.id) {
            await ws.disconnect()
        }
        apiClients.removeValue(forKey: profile.id)
        statuses.removeValue(forKey: profile.id)
        resolvedEndpoints.removeValue(forKey: profile.id)
        profiles.removeAll { $0.id == profile.id }
        conversations.removeAll { $0.serverProfileId == profile.id }
        openTabs.removeAll { $0.serverProfileId == profile.id }
        try? credentialStore.deleteCredentials(forServerProfileId: profile.id)
        try? await database?.deleteServerProfile(id: profile.id)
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
        statuses[profile.id] = .probing
        let headers = gatewayHeaders(for: profile)
        let session = makeSession(for: profile)
        let router = EndpointRaceRouter(prober: URLEndpointProber(session: session))

        do {
            let resolved = try await router.resolve(profile: profile, gatewayHeaders: headers)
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

            let api: LoftAPIClient
            if let existing = apiClients[profile.id] {
                await existing.updateBaseURL(resolved.endpoint.url)
                await existing.updateGatewayHeaders(headers)
                api = existing
            } else {
                api = LoftAPIClient(
                    profileId: profile.id,
                    baseURL: resolved.endpoint.url,
                    credentialStore: credentialStore,
                    gatewayHeaders: headers,
                    session: session
                )
                apiClients[profile.id] = api
            }

            statuses[profile.id] = .connecting(resolved.endpoint.kind)
            let bootstrap = try await api.fetchBootstrap()
            let mapped = bootstrap.conversations.map { dto in
                ConversationSummary(
                    serverProfileId: profile.id,
                    key: dto.key,
                    title: dto.title ?? dto.key,
                    agent: dto.agent ?? "claude",
                    model: dto.model,
                    cwd: dto.cwd,
                    botId: dto.botId,
                    botRole: dto.botRole,
                    busy: dto.busy ?? false,
                    unreadCount: 0,
                    updatedAt: dto.lastActiveAt ?? dto.updatedAt ?? Int64(Date().timeIntervalSince1970 * 1000),
                    syncedSeq: 0
                )
            }
            try? await database?.upsertConversations(mapped)
            if let db = database, let all = try? await db.listConversations() {
                conversations = all
            }

            let ws = LoftWebSocketClient(apiClient: api, session: session)
            wsClients[profile.id] = ws
            startWSListener(profileId: profile.id, kind: resolved.endpoint.kind, latencyMs: resolved.latencyMs, ws: ws)
            try await ws.connect()
            statuses[profile.id] = .connected(resolved.endpoint.kind, latencyMs: resolved.latencyMs)
            await flushOutbox(forServerProfileId: profile.id)
        } catch EndpointProbeError.gatewayLoginRequired(let url) {
            statuses[profile.id] = .gatewayAuthRequired(url)
        } catch LoftAPIError.gatewayLoginRequired(let url) {
            statuses[profile.id] = .gatewayAuthRequired(url)
        } catch LoftAPIError.missingCredentials, LoftAPIError.unauthorized {
            statuses[profile.id] = .authRequired
        } catch {
            statuses[profile.id] = .error(error.localizedDescription)
        }
    }

    func sendCurrentDraft() async {
        let trimmed = composerText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, let conv = activeConversation else { return }
        composerText = ""

        let entry = OutboxEntry(serverProfileId: conv.serverProfileId, convKey: conv.key, text: trimmed)
        try? await database?.enqueueOutbox(entry)
        await reloadOutbox()

        // Optimistic local message bubble
        let optimistic = ChatMessage(
            id: entry.clientMsgId,
            convKey: conv.key,
            seq: (messagesByConv[conv.id]?.last?.seq ?? 0) + 1,
            role: .user,
            text: trimmed,
            ts: entry.createdAt,
            clientMsgId: entry.clientMsgId
        )
        messagesByConv[conv.id, default: []].append(optimistic)

        await flushOutbox(forServerProfileId: conv.serverProfileId)
    }

    // MARK: - Internals

    private func startNetworkWatcher() {
        netMonitorTask?.cancel()
        netMonitorTask = Task { [weak self] in
            guard let self else { return }
            var lastGen: UInt64 = 0
            for await snapshot in networkObserver.updates() {
                self.networkSnapshot = snapshot
                if snapshot.generation > 1 && snapshot.generation != lastGen && snapshot.isSatisfied {
                    lastGen = snapshot.generation
                    await self.reconnectAll()
                } else {
                    lastGen = snapshot.generation
                }
            }
        }
    }

    private func startWSListener(profileId: String, kind: EndpointKind, latencyMs: Int, ws: LoftWebSocketClient) {
        wsTasks[profileId]?.cancel()
        wsTasks[profileId] = Task { [weak self] in
            let stream = await ws.events()
            for await event in stream {
                guard let self else { return }
                switch event {
                case .connected:
                    self.statuses[profileId] = .connected(kind, latencyMs: latencyMs)
                    await self.flushOutbox(forServerProfileId: profileId)
                case .disconnected(let reason, let revoked):
                    if revoked, let profile = self.profiles.first(where: { $0.id == profileId }) {
                        // Access token rotation triggers 4401 on older WS; re-verify once before marking authRequired.
                        if let api = self.apiClients[profileId], (try? await api.validAccessToken()) != nil {
                            await self.connectServer(profile)
                        } else {
                            self.statuses[profileId] = .authRequired
                        }
                    } else {
                        self.statuses[profileId] = revoked ? .authRequired : .error(reason)
                    }
                case .streamDelta(let convKey, let delta):
                    let fullId = "\(profileId)::\(convKey)"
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
                case .conversationUpdated(let convKey, let title, let busy):
                    let fullId = "\(profileId)::\(convKey)"
                    if let idx = self.conversations.firstIndex(where: { $0.id == fullId }) {
                        if let title { self.conversations[idx].title = title }
                        if let busy { self.conversations[idx].busy = busy }
                    }
                case .replay(let convKey, let reset, let latestConvSeq, _, _):
                    if reset || latestConvSeq != nil,
                       let conv = self.conversations.first(where: { $0.serverProfileId == profileId && $0.key == convKey }) {
                        await self.syncConversationDelta(conv)
                    }
                case .rawFrame:
                    break
                }
            }
        }
    }

    private func syncConversationDelta(_ conv: ConversationSummary) async {
        guard let api = apiClients[conv.serverProfileId] else { return }
        let afterSeq = (try? await database?.syncedSeq(serverProfileId: conv.serverProfileId, convKey: conv.key)) ?? 0
        guard let delta = try? await api.fetchSyncDelta(convKey: conv.key, afterSeq: afterSeq) else { return }
        let mapped = delta.messages.map { dto in
            ChatMessage(
                id: dto.id,
                convKey: conv.key,
                seq: dto.seq,
                role: MessageRole(rawValue: dto.role) ?? .assistant,
                agent: dto.agent,
                model: dto.model,
                text: dto.text,
                footer: dto.footer,
                ts: dto.ts
            )
        }
        if !mapped.isEmpty {
            _ = try? await database?.upsertMessages(mapped, serverProfileId: conv.serverProfileId)
            if let db = database,
               let merged = try? await db.listMessages(serverProfileId: conv.serverProfileId, convKey: conv.key) {
                messagesByConv[conv.id] = merged
            }
        }
    }

    private func flushOutbox(forServerProfileId profileId: String) async {
        guard let db = database, let ws = wsClients[profileId] else { return }
        guard let entries = try? await db.pendingOutbox(serverProfileId: profileId), !entries.isEmpty else { return }
        for entry in entries {
            do {
                try await ws.sendMessage(convKey: entry.convKey, text: entry.text, clientMsgId: entry.clientMsgId)
                try await db.removeOutbox(clientMsgId: entry.clientMsgId)
            } catch {
                try? await db.markOutboxAttempt(clientMsgId: entry.clientMsgId, error: error.localizedDescription)
                break
            }
        }
        await reloadOutbox()
    }

    private func reloadOutbox() async {
        guard let db = database, let entries = try? await db.pendingOutbox() else { return }
        var grouped: [String: [OutboxEntry]] = [:]
        for entry in entries {
            grouped["\(entry.serverProfileId)::\(entry.convKey)", default: []].append(entry)
        }
        outboxByConv = grouped
    }

    private func gatewayHeaders(for profile: ServerProfile) -> [String: String] {
        var headers = profile.gateway.customHeaders
        if let clientId = profile.gateway.cfAccessClientId, !clientId.isEmpty {
            headers["CF-Access-Client-Id"] = clientId
            if let secret = try? credentialStore.loadSecret(account: "cf-secret:\(profile.id)"), !secret.isEmpty {
                headers["CF-Access-Client-Secret"] = secret
            }
        }
        return headers
    }

    private func makeSession(for profile: ServerProfile) -> URLSession {
        if profile.trustedTLSCertFingerprints.isEmpty {
            return .shared
        }
        let delegate = TOFUTrustDelegate(pinnedHostFingerprints: profile.trustedTLSCertFingerprints)
        return URLSession(configuration: .default, delegate: delegate, delegateQueue: nil)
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
