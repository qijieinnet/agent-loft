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
    var quoteMessageForActiveConv: ChatMessage? = nil

    var selectedServerFilterId: String? = nil // nil = 全部融合视图
    var sidebarSearch: String = ""
    var openTabs: [WorkspaceTab] = []
    var activeTab: WorkspaceTab? = nil
    var inspectorVisible: Bool = false
    var showAddServerSheet: Bool = false
    var showNewConversationSheet: Bool = false
    var composerText: String = ""
    var networkSnapshot: NetworkSnapshot = NetworkSnapshot(isSatisfied: true, interfaceKind: .other)
    var localServerSnapshot: LocalServerSnapshot? = nil
    let voiceCall = VoiceCallManager()

    private var database: LoftDatabase?
    private let credentialStore: CredentialStore = KeychainCredentialStore()
    private let networkObserver = NetworkPathObserver()
    private var apiClients: [String: LoftAPIClient] = [:]
    private var wsClients: [String: LoftWebSocketClient] = [:]
    private var wsTasks: [String: Task<Void, Never>] = [:]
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
            try? await ws.subscribe(convKey: convKey, since: 0)
            await ws.sendPresence(visible: true, foreground: true, viewingKey: convKey)
        }
        await syncConversationDelta(serverProfileId: serverProfileId, convKey: convKey)
    }

    func channelMessageBucketKey(serverProfileId: String, channelId: String, topicId: String?) -> String {
        "\(serverProfileId)::ch::\(channelId)::\(topicId ?? "main")"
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
    }

    // MARK: - Server Management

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
        if let api = apiClients.removeValue(forKey: profile.id) {
            try? await api.logoutDevice()
        }
        statuses.removeValue(forKey: profile.id)
        resolvedEndpoints.removeValue(forKey: profile.id)
        botsByServer.removeValue(forKey: profile.id)
        channelsByServer.removeValue(forKey: profile.id)
        quotasByServer.removeValue(forKey: profile.id)
        pendingInteractionsByServer.removeValue(forKey: profile.id)
        profiles.removeAll { $0.id == profile.id }
        conversations.removeAll { $0.serverProfileId == profile.id }
        openTabs.removeAll { $0.serverProfileId == profile.id }
        if activeTab?.serverProfileId == profile.id { activeTab = openTabs.last }
        try? credentialStore.deleteCredentials(forServerProfileId: profile.id)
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
            await refreshBootstrap(for: profile.id, api: api)

            let ws = LoftWebSocketClient(apiClient: api, session: session)
            wsClients[profile.id] = ws
            startWSListener(profileId: profile.id, kind: resolved.endpoint.kind, latencyMs: resolved.latencyMs, ws: ws)
            try await ws.connect()
            statuses[profile.id] = .connected(resolved.endpoint.kind, latencyMs: resolved.latencyMs)

            // Re-subscribe currently open tabs on this server
            for tab in openTabs where tab.serverProfileId == profile.id {
                switch tab {
                case .conversation(_, let key):
                    try? await ws.subscribe(convKey: key, since: 0)
                case .channel(_, let chId):
                    try? await ws.subscribeChannel(channelId: chId)
                }
            }

            await flushOutbox(forServerProfileId: profile.id)
            await refreshQuota(for: profile.id)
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

    func refreshBootstrap(for profileId: String, api: LoftAPIClient? = nil) async {
        guard let client = api ?? apiClients[profileId] else { return }
        guard let bootstrap = try? await client.fetchBootstrap() else { return }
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

    // MARK: - Messaging, Attachments, Engine Switch, Interactions

    func sendCurrentDraft() async {
        let rawTrimmed = composerText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let conv = activeConversation else { return }
        let staged = stagedUploadsByConv[conv.id] ?? []
        guard !rawTrimmed.isEmpty || !staged.isEmpty else { return }

        let quotePrefix = quoteMessageForActiveConv.map { "> \($0.text.prefix(120))\n\n" } ?? ""
        let trimmed = quotePrefix + rawTrimmed

        composerText = ""
        quoteMessageForActiveConv = nil
        stagedUploadsByConv[conv.id] = []

        if !staged.isEmpty, let ws = wsClients[conv.serverProfileId] {
            let clientMsgId = "msg_\(UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased())"
            let optimistic = ChatMessage(
                id: clientMsgId,
                convKey: conv.key,
                seq: (messagesByConv[conv.id]?.last?.seq ?? 0) + 1,
                role: .user,
                text: trimmed.isEmpty ? "[\(staged.count) 个附件]" : trimmed,
                ts: Int64(Date().timeIntervalSince1970 * 1000),
                clientMsgId: clientMsgId
            )
            messagesByConv[conv.id, default: []].append(optimistic)
            try? await ws.sendMessage(convKey: conv.key, text: trimmed, clientMsgId: clientMsgId, uploads: staged.map(\.id))
            return
        }

        let entry = OutboxEntry(serverProfileId: conv.serverProfileId, convKey: conv.key, text: trimmed)
        try? await database?.enqueueOutbox(entry)
        await reloadOutbox()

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

    func stageFileURLs(_ urls: [URL], for conv: ConversationSummary) async {
        guard let api = apiClients[conv.serverProfileId] else { return }
        for url in urls {
            let scoped = url.startAccessingSecurityScopedResource()
            defer { if scoped { url.stopAccessingSecurityScopedResource() } }
            guard let data = try? Data(contentsOf: url) else { continue }
            if let uploaded = try? await api.uploadConversationAttachment(
                convKey: conv.key,
                data: data,
                filename: url.lastPathComponent
            ) {
                stagedUploadsByConv[conv.id, default: []].append(
                    StagedUpload(id: uploaded.id, name: uploaded.name, kind: uploaded.kind, size: uploaded.size)
                )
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
        if let uploaded = try? await api.uploadConversationAttachment(
            convKey: conv.key,
            data: png,
            filename: filename,
            mimeType: "image/png"
        ) {
            stagedUploadsByConv[conv.id, default: []].append(
                StagedUpload(id: uploaded.id, name: uploaded.name, kind: uploaded.kind, size: uploaded.size)
            )
            return true
        }
        return false
    }

    func renameConversation(_ conv: ConversationSummary, title: String) async {
        guard let api = apiClients[conv.serverProfileId] else { return }
        try? await api.renameConversation(convKey: conv.key, title: title)
        if let idx = conversations.firstIndex(where: { $0.id == conv.id }) {
            conversations[idx].title = title
        }
    }

    func deleteConversation(_ conv: ConversationSummary) async {
        guard let api = apiClients[conv.serverProfileId] else { return }
        try? await api.deleteConversation(convKey: conv.key)
        conversations.removeAll { $0.id == conv.id }
        let tab = WorkspaceTab.conversation(serverProfileId: conv.serverProfileId, convKey: conv.key)
        closeTab(tab)
    }

    func forkConversation(_ conv: ConversationSummary) async {
        guard let api = apiClients[conv.serverProfileId] else { return }
        guard let dto = try? await api.forkConversation(convKey: conv.key) else { return }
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
        conversations.insert(summary, at: 0)
        await openConversation(serverProfileId: conv.serverProfileId, convKey: summary.key)
    }

    func sendOpenUIAssistantPrompt(prompt: String, payload: [String: String]) async {
        let extra = payload.isEmpty ? "" : "\n" + payload.map { "\($0.key): \($0.value)" }.joined(separator: ", ")
        composerText = prompt + extra
        await sendCurrentDraft()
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
        if let resp = try? await api.fetchConversationModels(convKey: conv.key) {
            modelsByConv[conv.id] = resp
        }
    }

    func switchEngine(for conv: ConversationSummary, agent: String, model: String? = nil, effort: String? = nil) async {
        guard let api = apiClients[conv.serverProfileId] else { return }
        try? await api.switchEngine(convKey: conv.key, agent: agent, model: model, effort: effort)
        if let idx = conversations.firstIndex(where: { $0.id == conv.id }) {
            conversations[idx].agent = agent
            if let model { conversations[idx].model = model }
            if let effort { conversations[idx].effort = effort }
        }
        await loadModels(for: conv)
    }

    func stopConversation(_ conv: ConversationSummary) async {
        guard let api = apiClients[conv.serverProfileId] else { return }
        try? await api.performConversationAction(convKey: conv.key, action: "stop")
    }

    func sendChannelMessage(serverProfileId: String, channelId: String, text: String, topicId: String? = nil, targetBotIds: [String]) async {
        guard let api = apiClients[serverProfileId] else { return }
        let clientMsgId = "chmsg_\(UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased())"
        try? await api.sendChannelMessage(
            channelId: channelId,
            text: text,
            clientMsgId: clientMsgId,
            topicId: topicId,
            targetBotIds: targetBotIds
        )
    }

    func stopChannel(serverProfileId: String, channelId: String) async {
        guard let api = apiClients[serverProfileId] else { return }
        try? await api.stopChannel(channelId: channelId)
    }

    func decideInteraction(serverProfileId: String, id: String, decision: String) async {
        guard let ws = wsClients[serverProfileId] else { return }
        try? await ws.decideInteraction(id: id, decision: decision)
    }

    func decideBatch(serverProfileId: String, ids: [String], decision: String) async {
        guard let ws = wsClients[serverProfileId] else { return }
        try? await ws.decideBatchInteractions(ids: ids, decision: decision)
    }

    func selectQuestionOption(serverProfileId: String, id: String, questionIndex: Int, optionIndex: Int, selected: Bool) async {
        guard let ws = wsClients[serverProfileId] else { return }
        try? await ws.selectQuestionOption(id: id, questionIndex: questionIndex, optionIndex: optionIndex, selected: selected)
    }

    func submitQuestion(serverProfileId: String, id: String) async {
        guard let ws = wsClients[serverProfileId] else { return }
        try? await ws.submitQuestion(id: id)
    }

    func skipQuestion(serverProfileId: String, id: String) async {
        guard let ws = wsClients[serverProfileId] else { return }
        try? await ws.skipQuestion(id: id)
    }

    func answerQuestionText(serverProfileId: String, id: String, text: String) async {
        guard let ws = wsClients[serverProfileId] else { return }
        try? await ws.answerQuestionText(id: id, text: text)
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

    func fetchWorkspaceTree(conv: ConversationSummary, path: String = "") async -> WorkspaceTreeResponse? {
        guard let api = apiClients[conv.serverProfileId] else { return nil }
        return try? await api.fetchWorkspaceTree(convKey: conv.key, path: path)
    }

    func fetchWorkspaceText(conv: ConversationSummary, path: String) async -> WorkspaceTextResponse? {
        guard let api = apiClients[conv.serverProfileId] else { return nil }
        return try? await api.fetchWorkspaceText(convKey: conv.key, path: path)
    }

    func fetchGitStatus(conv: ConversationSummary) async -> GitStatusResponse? {
        guard let api = apiClients[conv.serverProfileId] else { return nil }
        return try? await api.fetchGitStatus(convKey: conv.key)
    }

    func fetchGitDiff(conv: ConversationSummary, path: String, staged: Bool) async -> GitDiffResponse? {
        guard let api = apiClients[conv.serverProfileId] else { return nil }
        return try? await api.fetchGitDiff(convKey: conv.key, path: path, staged: staged)
    }

    func gitStage(conv: ConversationSummary, path: String) async {
        guard let api = apiClients[conv.serverProfileId] else { return }
        try? await api.gitStage(convKey: conv.key, path: path)
    }

    func gitUnstage(conv: ConversationSummary, path: String) async {
        guard let api = apiClients[conv.serverProfileId] else { return }
        try? await api.gitUnstage(convKey: conv.key, path: path)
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
        return LoftTerminalClient(apiClient: api, session: makeSession(for: profile))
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

    func saveMemoFile(serverProfileId: String, sourceId: String, path: String, text: String, version: String?) async -> MemoSaveResponse? {
        guard let api = apiClients[serverProfileId] else { return nil }
        return try? await api.saveMemoFile(sourceId: sourceId, path: path, text: text, version: version)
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
            let peer = ServerProfile(
                id: "hub_\(item.id)",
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

                case .replay(let convKey, let reset, let latestConvSeq, _, let busy, let pending):
                    let fullId = "\(profileId)::\(convKey)"
                    if let idx = self.conversations.firstIndex(where: { $0.id == fullId }) {
                        self.conversations[idx].busy = busy
                    }
                    self.mergePendingInteractions(profileId: profileId, convKey: convKey, incoming: pending)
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
                    let activeTopic = self.channelTopicIdByKey["\(profileId)::ch::\(channelId)"]
                    let bucket = self.channelMessageBucketKey(serverProfileId: profileId, channelId: channelId, topicId: activeTopic)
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
                            topicId: activeTopic,
                            createdAt: Int64(Date().timeIntervalSince1970 * 1000),
                            isStreaming: true
                        ))
                    }
                    self.channelMessagesById[bucket] = list

                case .channelStep(let channelId, let messageId, _, let kind, let text):
                    let activeTopic = self.channelTopicIdByKey["\(profileId)::ch::\(channelId)"]
                    let bucket = self.channelMessageBucketKey(serverProfileId: profileId, channelId: channelId, topicId: activeTopic)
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
                    self.voiceCall.playIncomingPCM(pcm)

                case .realtimeEvent(_, let type, let role, let text):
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

    private func syncConversationDelta(serverProfileId: String, convKey: String) async {
        guard let api = apiClients[serverProfileId] else { return }
        let afterSeq = (try? await database?.syncedSeq(serverProfileId: serverProfileId, convKey: convKey)) ?? 0
        guard let delta = try? await api.fetchSyncDelta(convKey: convKey, afterSeq: afterSeq) else { return }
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
            _ = try? await database?.upsertMessages(mapped, serverProfileId: serverProfileId)
            if let db = database,
               let merged = try? await db.listMessages(serverProfileId: serverProfileId, convKey: convKey) {
                messagesByConv["\(serverProfileId)::\(convKey)"] = merged
            }
        }
    }

    private func syncChannelDelta(serverProfileId: String, channelId: String, topicId: String? = nil) async {
        guard let api = apiClients[serverProfileId] else { return }
        let bucket = channelMessageBucketKey(serverProfileId: serverProfileId, channelId: channelId, topicId: topicId)
        let afterSeq = channelMessagesById[bucket]?.last?.seq ?? 0
        if afterSeq == 0 {
            if let page = try? await api.fetchChannelMessagesPage(channelId: channelId, topicId: topicId, beforeSeq: nil, limit: 60) {
                channelMessagesById[bucket] = page.messages.sorted { $0.seq < $1.seq }
                channelHasMoreById[bucket] = page.hasMore
                return
            }
        }
        guard let delta = try? await api.fetchChannelDelta(channelId: channelId, afterSeq: afterSeq, topicId: topicId) else { return }
        var list = channelMessagesById[bucket] ?? []
        for msg in delta.messages {
            if let idx = list.firstIndex(where: { $0.id == msg.id }) {
                list[idx] = msg
            } else {
                list.append(msg)
            }
        }
        list.sort { $0.seq < $1.seq }
        channelMessagesById[bucket] = list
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
