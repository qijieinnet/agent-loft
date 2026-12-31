import AppKit
import Foundation
import ImageIO
import LoftKit
import Observation
import UniformTypeIdentifiers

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
    let localPath: String?
    let isPendingUpload: Bool

    var attachment: OutboxAttachment {
        let type = UTType(filenameExtension: (name as NSString).pathExtension)
        return OutboxAttachment(uploadId: isPendingUpload ? nil : id, localPath: localPath,
                                filename: name, mimeType: type?.preferredMIMEType)
    }

    init(id: String, name: String, kind: String, size: Int64?, localPath: String? = nil, isPendingUpload: Bool = false) {
        self.id = id
        self.name = name
        self.kind = kind
        self.size = size
        self.localPath = localPath
        self.isPendingUpload = isPendingUpload
    }
}

struct LoftTLSUntrustedError: Error, LocalizedError, Equatable {
    let host: String
    let fingerprint: String
    var errorDescription: String? {
        "证书尚未受信任（\(host)），请确认指纹：\(fingerprint.prefix(16))…"
    }
}

struct PendingTLSTrustPrompt: Identifiable, Equatable {
    var id: String { "\(serverProfileId)::\(host)::\(fingerprint)" }
    let serverProfileId: String
    let serverName: String
    let host: String
    let fingerprint: String
}

/// Serializable gateway cookie persisted per-server in Keychain so Cloudflare Access / SSO sessions
/// survive app restarts without leaking across servers.
struct StoredGatewayCookie: Codable, Sendable, Equatable {
    let name: String
    let value: String
    let domain: String
    let path: String
    let expiresAt: TimeInterval?
    let isSecure: Bool

    init?(cookie: HTTPCookie) {
        guard !cookie.name.isEmpty, !cookie.domain.isEmpty else { return nil }
        self.name = cookie.name
        self.value = cookie.value
        self.domain = cookie.domain
        self.path = cookie.path.isEmpty ? "/" : cookie.path
        self.expiresAt = cookie.expiresDate?.timeIntervalSince1970
        self.isSecure = cookie.isSecure
    }

    func toHTTPCookie(now: Date = Date()) -> HTTPCookie? {
        if let expiresAt, Date(timeIntervalSince1970: expiresAt) <= now {
            return nil
        }
        var props: [HTTPCookiePropertyKey: Any] = [
            .name: name,
            .value: value,
            .domain: domain,
            .path: path
        ]
        if let expiresAt {
            props[.expires] = Date(timeIntervalSince1970: expiresAt)
        }
        if isSecure {
            props[.secure] = "TRUE"
        }
        return HTTPCookie(properties: props)
    }
}

@MainActor
@Observable
final class FleetStore {
    var profiles: [ServerProfile] = []
    var statuses: [String: ServerConnectionStatus] = [:]
    var resolvedEndpoints: [String: ResolvedEndpoint] = [:]
    var agentsByServer: [String: [AgentDescriptor]] = [:]
    var agentCatalogsByServer: [String: [AgentCatalogItem]] = [:]
    var botsByServer: [String: [BotSummary]] = [:]
    var channelsByServer: [String: [ChannelSummary]] = [:]
    var feishuBotsByServer: [String: [FeishuBotSummary]] = [:]
    var botItemOrderByServer: [String: [String]] = [:]
    var dirOrderByServer: [String: [String]] = [:]
    var sidebarDirsByServer: [String: [SidebarDirMeta]] = [:]
    var resultReadsByServer: [String: [String: Int64]] = [:]
    var currentUserByServer: [String: PublicUser] = [:] {
        didSet {
            if oldValue.mapValues(\.id) != currentUserByServer.mapValues(\.id) { thumbnails.removeAllObjects() }
        }
    }
    private let thumbnails: NSCache<NSString, NSImage> = {
        let cache = NSCache<NSString, NSImage>()
        cache.countLimit = 32
        cache.totalCostLimit = 32 * 1024 * 1024
        return cache
    }()
    var sidebarRemoteByServer: [String: SidebarRemoteAccess] = [:]
    var sidebarCreationServerId: String?
    private var savingSidebarOrder: Set<String> = []
    var sidebarNavByServer: [String: [SidebarNavItemDTO]] = [:]
    var loadingProjectDirs: Set<String> = []
    var loadedProjectDirs: Set<String> = []
    var quotasByServer: [String: [AgentQuotaDTO]] = [:]
    var metricsByServer: [String: SystemMetricsDTO] = [:]
    var quotaUpdatedAtByServer: [String: Date] = [:]
    var metricsUpdatedAtByServer: [String: Date] = [:]
    var showUsedQuota = UserDefaults.standard.bool(forKey: "usage.showUsedQuota") {
        didSet { UserDefaults.standard.set(showUsedQuota, forKey: "usage.showUsedQuota") }
    }
    var sidebarUsageOrder: [String] = UserDefaults.standard.stringArray(forKey: "usage.sidebarOrder") ?? [] {
        didSet { UserDefaults.standard.set(sidebarUsageOrder, forKey: "usage.sidebarOrder") }
    }
    var menuBarUseCustomSelection: Bool = UserDefaults.standard.bool(forKey: "usage.menuBarCustomSelection") {
        didSet { UserDefaults.standard.set(menuBarUseCustomSelection, forKey: "usage.menuBarCustomSelection") }
    }
    var menuBarQuotaItems: [String] = UserDefaults.standard.stringArray(forKey: "usage.menuBarQuotaItems") ?? [] {
        didSet { UserDefaults.standard.set(menuBarQuotaItems, forKey: "usage.menuBarQuotaItems") }
    }
    var menuBarMetricItems: [String] = UserDefaults.standard.stringArray(forKey: "usage.menuBarMetricItems") ?? [] {
        didSet { UserDefaults.standard.set(menuBarMetricItems, forKey: "usage.menuBarMetricItems") }
    }
    private var metricsInFlight: [String: UInt64] = [:]
    private var quotaInFlight: [String: UInt64] = [:]
    private var metricsUnavailable: Set<String> = []
    private var metricsTimerTask: Task<Void, Never>?
    var pendingInteractionsByServer: [String: [InteractionRecord]] = [:]
    var devicesByServer: [String: [DeviceSessionInfo]] = [:]

    var conversations: [ConversationSummary] = []
    var messagesByConv: [String: [ChatMessage]] = [:]
    var channelMessagesById: [String: [ChannelMessage]] = [:]
    var channelTopicIdByKey: [String: String] = [:]
    var channelHasMoreById: [String: Bool] = [:]
    var channelScheduleById: [String: [ChannelScheduleItem]] = [:]
    struct PendingUserRow: Identifiable {
        let message: ChatMessage
        var id: String { message.id }
        var state = "queued"
    }
    var pendingUserRows: [String: [PendingUserRow]] = [:]
    var editFocusByBucket: [String: Int] = [:]
    var steerIds: [String: String] = [:]
    var queuedQuestion: (conversation: ConversationSummary, text: String)?
    private var historyGeneration: [String: Int] = [:]
    var outboxByConv: [String: [OutboxEntry]] = [:]
    var liveStatusByConv: [String: String] = [:]
    var modelsByConv: [String: ConversationModelsResponse] = [:]
    var draftSubmissions: Set<String> = []
    var stagedUploadsByConv: [String: [StagedUpload]] = [:]

    // Per-conversation & per-channel-topic isolated drafts, quotes, and mentions (fixes P1-07)
    var draftTextByConv: [String: String] = [:]
    var quoteByConv: [String: ChatMessage] = [:]
    var draftTextByChannelBucket: [String: String] = [:]
    var quoteByChannelBucket: [String: ChannelMessage] = [:]
    var mentionedBotIdsByChannelBucket: [String: Set<String>] = [:]

    var selectedServerFilterId: String? = nil // nil = 全部融合视图
    var sidebarSearch: String = ""
    var openTabs: [WorkspaceTab] = []
    var activeTab: WorkspaceTab? = nil
    var showAddServerSheet: Bool = false
    var editingServerProfile: ServerProfile? = nil
    var showQuickAskSheet: Bool = false
    var quickAskSeedText: String = ""
    var showAdminCenterSheet: Bool = false
    var showLibrarySheet: Bool = false
    var scheduledByConv: [String: [ScheduledMessageDTO]] = [:]
    var showNewConversationSheet: Bool = false
    var newConversationPresetServerId: String? = nil
    var newConversationPresetCwd: String? = nil
    var showCommandPalette: Bool = false
    var showCreateBotSheet: Bool = false
    var showCreateChannelSheet: Bool = false
    var lastActionError: String? = nil
    var pendingTLSTrustPrompt: PendingTLSTrustPrompt? = nil
    var pendingGatewayLogin: PendingGatewayLogin? = nil
    var pendingServerUpgradeProfile: ServerProfile? = nil
    var networkSnapshot: NetworkSnapshot = NetworkSnapshot(isSatisfied: true, interfaceKind: .other)
    var localServerSnapshot: LocalServerSnapshot? = nil
    var localServerAction: LocalServerAction? = nil
    var localServerError: String? = nil
    var legacyImportPlan: LegacyDesktopImportPlan? = nil
    var showLocalSetupSheet: Bool = false
    var showLegacyImportSheet: Bool = false
    var localAgentHealth: [AgentHealthItem] = []
    var loadingLocalAgentHealth: Bool = false
    var localAgentHealthError: String? = nil
    let voiceCall = VoiceCallManager()

    private var database: LoftDatabase?
    private let credentialStore: CredentialStore
    private let reconnectBaseDelaySeconds: Double
    private let networkObserver = NetworkPathObserver()
    private(set) var sessionInfo: [String: BootstrapConversationDTO] = [:]
    private(set) var expertsByServer: [String: [BotExpertBadge]] = [:]
    private(set) var expertOrderByServer: [String: [String]] = [:]
    private(set) var workspaceRoots: [String: String] = [:]
    private var apiClients: [String: LoftAPIClient] = [:]
    private var wsClients: [String: LoftWebSocketClient] = [:]
    private var wsTasks: [String: Task<Void, Never>] = [:]
    private var reconnectTasks: [String: Task<Void, Never>] = [:]
    private var reconnectAttempts: [String: Int] = [:]
    private var connectionGenerations: [String: UInt64] = [:]
    private var sessionsByServer: [String: URLSession] = [:]
    private var trustDelegatesByServer: [String: TOFUTrustDelegate] = [:]
    private var serverEpochByProfile: [String: String] = [:]
    private struct ConvRuntimeMeta {
        var channel: String
        var channelId: String?
        var forkOf: String?
        var projectCwd: String?
        var worktreeBranch: String?
        var taskId: String?
        var resultAt: Int64?
        var permission: String?
        var permissionMax: String?
        var plan: Bool
        var context: ContextUsageDTO?
    }
    private var convMetadataById: [String: ConvRuntimeMeta] = [:]
    private var lastHubSeqByConv: [String: Int64] = [:]
    private var activeTurnIdByConv: [String: String] = [:]
    /// Mirrors Web `messages.js` (`ai.committed` / `ai.partial`) so `delta` and `text` frames never duplicate or drop content.
    private var directStreamCommittedByConv: [String: String] = [:]
    private var directStreamPartialByConv: [String: String] = [:]
    /// Maps `(serverProfileId, channelId, messageId)` -> original `topicId` so mid-stream topic switch never leaks deltas (fixes P1-05).
    private var channelMessageTopicMap: [String: String?] = [:]
    /// Buffers streaming deltas/steps for unmapped messages until authoritative topicId arrives (fixes P1-05).
    private var pendingChannelDeltas: [String: (botId: String, text: String, steps: [ChannelMessageStep])] = [:]
    private var netMonitorTask: Task<Void, Never>?
    private var quotaTimerTask: Task<Void, Never>?
    private var bootstrapped = false

    init(
        credentialStore: CredentialStore = KeychainCredentialStore(),
        database: LoftDatabase? = nil,
        reconnectBaseDelaySeconds: Double = 1.0
    ) {
        self.credentialStore = credentialStore
        self.database = database
        self.reconnectBaseDelaySeconds = reconnectBaseDelaySeconds
    }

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

    /// Non-Bot Web conversations matching Web `sidebar.js` (`channel === "web" && !botId`),
    /// used for the「最近」and「项目」sections so Bot DMs never pollute project lists.
    func webConversations(serverProfileId: String? = nil) -> [ConversationSummary] {
        let targetFilter = serverProfileId ?? selectedServerFilterId
        return conversations
            .filter { conv in
                if let targetFilter, conv.serverProfileId != targetFilter { return false }
                guard conv.channel == "web" else { return false }
                guard conv.botId == nil || conv.botId?.isEmpty == true else { return false }
                guard conv.botRole != "channel" else { return false }
                return true
            }
            .sorted { lhs, rhs in
                if lhs.updatedAt != rhs.updatedAt { return lhs.updatedAt > rhs.updatedAt }
                return lhs.key > rhs.key
            }
    }

    func hasPendingInteraction(serverProfileId: String, convKey: String) -> Bool {
        (pendingInteractionsByServer[serverProfileId] ?? []).contains { $0.convKey == convKey && $0.settled == nil }
    }

    func hasUnreadConversation(_ conv: ConversationSummary) -> Bool {
        if conv.unreadCount > 0 { return true }
        if let resultAt = conv.resultAt, resultAt > 0 {
            let readAt = resultReadsByServer[conv.serverProfileId]?[conv.key] ?? 0
            return resultAt > readAt
        }
        return false
    }

    func openNewConversation(serverProfileId: String? = nil, cwd: String? = nil) {
        newConversationPresetServerId = serverProfileId ?? selectedServerFilterId ?? activeTab?.serverProfileId ?? profiles.first?.id
        newConversationPresetCwd = cwd
        showNewConversationSheet = true
    }

    func saveSidebarNavigation(_ items: [SidebarNavItemDTO], for id: String) async throws {
        guard let client = apiClients[id] else { throw URLError(.notConnectedToInternet) }
        let saved = try await client.saveSidebarNavigation(items)
        if apiClients[id] === client { sidebarNavByServer[id] = saved }
    }

    func saveSidebarOrder(_ order: [String], for id: String, botItems: Bool) async {
        guard savingSidebarOrder.insert(id).inserted else { return }
        defer { savingSidebarOrder.remove(id) }
        do {
            guard let client = apiClients[id] else { throw URLError(.notConnectedToInternet) }
            let saved = try await client.saveSidebarOrder(order, botItems: botItems)
            guard apiClients[id] === client else { return }
            if botItems { botItemOrderByServer[id] = saved }
            else { dirOrderByServer[id] = saved }
        } catch {
            lastActionError = "保存侧栏顺序失败：\(error.localizedDescription)"
        }
    }

    func loadProjectDirectoryPage(serverProfileId: String, dir: String, limit: Int = 15) async {
        let token = "\(serverProfileId)::\(dir)"
        guard !loadingProjectDirs.contains(token), let api = apiClients[serverProfileId] else { return }
        loadingProjectDirs.insert(token)
        defer { loadingProjectDirs.remove(token) }
        do {
            let page = try await api.fetchConversationsPage(scope: "dir", dir: dir, limit: limit)
            let mapped = page.conversations.map { mapConversationDTO($0, serverProfileId: serverProfileId) }
            try? await database?.upsertConversations(mapped)
            mergeConversationsIntoState(mapped)
            loadedProjectDirs.insert(token)
        } catch {
            // Non-fatal: keep cached items visible
        }
    }

    /// Merges duplicate `ServerProfile` entries that resolve to the exact same `serverId`
    /// (for example `本机` at 127.0.0.1:8800 and `Mac` at https://agents-m.fewero.com) into one multi-endpoint profile
    /// so Bots, Channels, and Conversations are never duplicated in the sidebar.
    @discardableResult
    func mergeDuplicateProfilesByServerId() async -> Bool {
        var groupsByServerId: [String: [ServerProfile]] = [:]
        for p in profiles {
            guard let sid = p.serverId, !sid.isEmpty, !sid.hasPrefix("legacy:") else { continue }
            groupsByServerId[sid, default: []].append(p)
        }

        var mergedAny = false
        for (_, group) in groupsByServerId where group.count > 1 {
            // Pick canonical: prefer profile with non-local endpoint (preserves WAN name/icon & gateway config),
            // otherwise prefer profile with stored device credentials.
            let canonical = group.first(where: { p in
                p.endpoints.contains { $0.kind != .local }
            }) ?? group.first(where: { p in
                (try? credentialStore.loadCredentials(forServerProfileId: p.id)) != nil
            }) ?? group[0]

            var combined = canonical
            var seenOrigins = Set(combined.endpoints.map(\.canonicalOrigin))
            var mergedPins = combined.trustedTLSCertFingerprints
            var allowInsecure = combined.allowInsecureRemoteHTTP

            let duplicates = group.filter { $0.id != canonical.id }
            for dup in duplicates {
                for ep in dup.endpoints {
                    if seenOrigins.insert(ep.canonicalOrigin).inserted {
                        combined.endpoints.append(ep)
                    }
                }
                for (host, fp) in dup.trustedTLSCertFingerprints where mergedPins[host] == nil {
                    mergedPins[host] = fp
                }
                if dup.allowInsecureRemoteHTTP { allowInsecure = true }

                // Migrate device credentials if canonical lacks them
                if (try? credentialStore.loadCredentials(forServerProfileId: combined.id)) == nil,
                   let dupCreds = try? credentialStore.loadCredentials(forServerProfileId: dup.id) {
                    try? credentialStore.saveCredentials(dupCreds, forServerProfileId: combined.id)
                }
                // Migrate gateway cookies if canonical lacks them
                if (try? credentialStore.loadSecret(account: "gateway-cookies:\(combined.id)")) == nil,
                   let dupCookies = try? credentialStore.loadSecret(account: "gateway-cookies:\(dup.id)") {
                    try? credentialStore.saveSecret(dupCookies, account: "gateway-cookies:\(combined.id)")
                }
            }

            combined.endpoints.sort { $0.effectivePriority < $1.effectivePriority }
            combined.trustedTLSCertFingerprints = mergedPins
            combined.allowInsecureRemoteHTTP = allowInsecure
            combined.updatedAt = Date()

            if let idx = profiles.firstIndex(where: { $0.id == combined.id }) {
                profiles[idx] = combined
            }
            try? await database?.upsertServerProfile(combined)

            for dup in duplicates {
                if selectedServerFilterId == dup.id {
                    selectedServerFilterId = combined.id
                }
                // Remap open tabs pointing to duplicate onto canonical profile (deduplicated)
                var remappedTabs: [WorkspaceTab] = []
                for tab in openTabs {
                    let mapped: WorkspaceTab
                    switch tab {
                    case .conversation(let srv, let key) where srv == dup.id:
                        mapped = .conversation(serverProfileId: combined.id, convKey: key)
                    case .channel(let srv, let ch) where srv == dup.id:
                        mapped = .channel(serverProfileId: combined.id, channelId: ch)
                    default:
                        mapped = tab
                    }
                    if !remappedTabs.contains(mapped) {
                        remappedTabs.append(mapped)
                    }
                }
                openTabs = remappedTabs
                if let active = activeTab, active.serverProfileId == dup.id {
                    switch active {
                    case .conversation(_, let key):
                        activeTab = .conversation(serverProfileId: combined.id, convKey: key)
                    case .channel(_, let ch):
                        activeTab = .channel(serverProfileId: combined.id, channelId: ch)
                    }
                }
                await detachDuplicateProfileWithoutLogout(dup)
            }
            mergedAny = true
            await connectServer(combined)
        }
        return mergedAny
    }

    private func detachDuplicateProfileWithoutLogout(_ profile: ServerProfile) async {
        connectionGenerations[profile.id] = (connectionGenerations[profile.id] ?? 0) &+ 1
        reconnectTasks.removeValue(forKey: profile.id)?.cancel()
        reconnectAttempts.removeValue(forKey: profile.id)
        wsTasks.removeValue(forKey: profile.id)?.cancel()
        if let ws = wsClients.removeValue(forKey: profile.id) {
            await ws.disconnect()
        }
        apiClients.removeValue(forKey: profile.id)
        sessionsByServer.removeValue(forKey: profile.id)?.invalidateAndCancel()
        trustDelegatesByServer.removeValue(forKey: profile.id)

        let prefix = "\(profile.id)::"
        statuses.removeValue(forKey: profile.id)
        resolvedEndpoints.removeValue(forKey: profile.id)
        agentsByServer.removeValue(forKey: profile.id)
        agentCatalogsByServer.removeValue(forKey: profile.id)
        botsByServer.removeValue(forKey: profile.id)
        channelsByServer.removeValue(forKey: profile.id)
        clearSidebarData(for: profile)
        pendingInteractionsByServer.removeValue(forKey: profile.id)
        devicesByServer.removeValue(forKey: profile.id)
        profiles.removeAll { $0.id == profile.id }
        conversations.removeAll { $0.serverProfileId == profile.id }
        messagesByConv = messagesByConv.filter { !$0.key.hasPrefix(prefix) }
        channelMessagesById = channelMessagesById.filter { !$0.key.hasPrefix(prefix) }
        try? await database?.deleteServerProfile(id: profile.id)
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

    func outboxForChannel(serverProfileId: String, channelId: String, topicId: String?) -> [OutboxEntry] {
        let bucket = channelMessageBucketKey(serverProfileId: serverProfileId, channelId: channelId, topicId: topicId)
        return outboxByConv[bucket] ?? []
    }

    var totalPendingApprovals: Int {
        pendingInteractionsByServer.values.flatMap { $0 }.filter { $0.settled == nil }.count
    }

    var connectedCount: Int {
        statuses.values.filter(\.isConnected).count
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
            let loadedProfiles = try await db.listServerProfiles()
            self.profiles = await sanitizeLegacyProfiles(loadedProfiles, in: db)
            self.conversations = try await db.listConversations().map { conv in
                var cleared = conv
                cleared.busy = false
                return cleared
            }
            await reloadOutbox()
        } catch {
            self.database = try? LoftDatabase(path: ":memory:")
        }

        await LocalServerManager.startWithDesktopIfNeeded()
        let localSnap = await LocalServerManager.inspect()
        self.localServerSnapshot = localSnap

        if profiles.isEmpty && (localSnap.running || localSnap.launchAgentInstalled) {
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

        _ = await mergeDuplicateProfilesByServerId()
        self.legacyImportPlan = LegacyDesktopImporter.inspect(existingProfiles: profiles)

        startNetworkWatcher()
        startQuotaPoller()
        startMetricsPoller()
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
        var backfillAnchors = false
        if let db = database,
           let cached = try? await db.listMessages(serverProfileId: serverProfileId, convKey: convKey) {
            messagesByConv[fullId] = cached
            backfillAnchors = cached.contains { $0.segment == nil }
        }
        if let ws = wsClients[serverProfileId] {
            let since = lastHubSeqByConv[fullId] ?? 0
            try? await ws.subscribe(convKey: convKey, since: since)
            await ws.sendPresence(visible: true, foreground: true, viewingKey: convKey)
        }
        await syncConversationDelta(serverProfileId: serverProfileId, convKey: convKey, fromStart: backfillAnchors)
    }

    private func loadSchedule(server: String, channel: String) async {
        let key = "\(server)::ch::\(channel)"
        let prior = channelScheduleById[key]
        guard let api = apiClients[server], let items = try? await api.channelSchedule(channel),
              apiClients[server] === api, prior == channelScheduleById[key] else { return }
        channelScheduleById[key] = items
        syncChannelBusy(profileId: server, channelId: channel)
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
        Task { await loadSchedule(server: serverProfileId, channel: channelId) }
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
        trustedTLSCertFingerprints: [String: String] = [:],
        allowInsecureRemoteHTTP: Bool,
        initialGatewayCookies: [HTTPCookie] = [],
        username: String?,
        password: String
    ) async throws {
        let existing = existingProfileId.flatMap { id in profiles.first(where: { $0.id == id }) }
        let profileId = existing?.id ?? UUID().uuidString

        let normalizedNewOrigins = Set(allowedGatewayOrigins.map { $0.lowercased() })
        let oldAllowedOrigins = Set((existing?.gateway.allowedOrigins ?? []).map { $0.lowercased() })
        let wanOriginChanged = (existing != nil) && !normalizedNewOrigins.isEmpty && (normalizedNewOrigins != oldAllowedOrigins)

        // Security P0-01: save secret & origin binding atomically; never silently ignore origin-binding failures!
        if let secret = cfAccessClientSecret, !secret.isEmpty {
            guard !normalizedNewOrigins.isEmpty else {
                throw EndpointProbeError.invalidResponse(400)
            }
            let bound = normalizedNewOrigins.sorted().joined(separator: ",")
            try credentialStore.saveSecret(secret, account: "cf-secret:\(profileId)")
            do {
                try credentialStore.saveSecret(bound, account: "cf-secret-origins:\(profileId)")
            } catch {
                try? credentialStore.deleteSecret(account: "cf-secret:\(profileId)")
                throw error
            }
        } else if cfAccessClientId?.isEmpty == true || wanOriginChanged {
            try? credentialStore.deleteSecret(account: "cf-secret:\(profileId)")
            try? credentialStore.deleteSecret(account: "cf-secret-origins:\(profileId)")
        }

        let effectiveAllowedOrigins: [String]
        if wanOriginChanged && (cfAccessClientSecret?.isEmpty != false) {
            effectiveAllowedOrigins = []
        } else {
            effectiveAllowedOrigins = Array(normalizedNewOrigins).sorted()
        }

        var mergedPins = existing?.trustedTLSCertFingerprints ?? [:]
        for (host, fp) in trustedTLSCertFingerprints {
            mergedPins[host.lowercased()] = fp.lowercased()
        }

        var profile = ServerProfile(
            id: profileId,
            serverId: identity?.serverId ?? existing?.serverId,
            trustedFingerprint: identity?.fingerprint ?? existing?.trustedFingerprint,
            name: name.isEmpty ? (identity?.name ?? existing?.name ?? "服务器") : name,
            icon: icon.isEmpty ? (identity?.icon ?? existing?.icon ?? "🖥️") : icon,
            endpoints: endpoints,
            gateway: GatewayAuthConfig(
                cfAccessClientId: (cfAccessClientId?.isEmpty == true || (wanOriginChanged && cfAccessClientSecret?.isEmpty != false)) ? nil : cfAccessClientId,
                allowedOrigins: effectiveAllowedOrigins,
                customHeaders: existing?.gateway.customHeaders ?? [:]
            ),
            trustedTLSCertFingerprints: mergedPins,
            allowInsecureRemoteHTTP: allowInsecureRemoteHTTP,
            createdAt: existing?.createdAt ?? Date(),
            updatedAt: Date()
        )

        let runtimeProfile = profile.withRuntimeScopedGateway()
        let storedSecret = loadBoundCFSecret(for: runtimeProfile)
        let session = sessionFor(profile: runtimeProfile)
        if !initialGatewayCookies.isEmpty {
            for cookie in initialGatewayCookies {
                session.configuration.httpCookieStorage?.setCookie(cookie)
            }
            persistGatewayCookies(initialGatewayCookies, forProfileId: profile.id)
        }
        let router = EndpointRaceRouter(prober: URLEndpointProber(session: session))
        let resolved: ResolvedEndpoint
        do {
            resolved = try await router.resolve(profile: runtimeProfile, cfAccessClientSecret: storedSecret)
        } catch {
            // Capture any observed untrusted TLS fingerprint before cleaning up temporary session on brand-new failed add (fixes P1-08)
            var tlsUntrusted: LoftTLSUntrustedError? = nil
            if let delegate = trustDelegatesByServer[profile.id] {
                for ep in profile.endpoints where ep.isHTTPS {
                    if let host = ep.url.host(),
                       let observedFP = delegate.lastObservedFingerprint(forHost: host),
                       profile.trustedTLSCertFingerprints[host.lowercased()] != observedFP.lowercased() {
                        pendingTLSTrustPrompt = PendingTLSTrustPrompt(
                            serverProfileId: profile.id,
                            serverName: profile.name,
                            host: host,
                            fingerprint: observedFP
                        )
                        tlsUntrusted = LoftTLSUntrustedError(host: host, fingerprint: observedFP)
                        break
                    }
                }
            }
            if existing == nil {
                sessionsByServer.removeValue(forKey: profile.id)?.invalidateAndCancel()
                trustDelegatesByServer.removeValue(forKey: profile.id)
            }
            if let tlsUntrusted {
                throw tlsUntrusted
            }
            throw error
        }
        // Clear any stale TLS trust prompt once this host/profile succeeds
        if let prompt = pendingTLSTrustPrompt {
            let hostTrusted = mergedPins[prompt.host.lowercased()] == prompt.fingerprint.lowercased()
            if prompt.serverProfileId == profile.id || hostTrusted {
                pendingTLSTrustPrompt = nil
            }
        }
        if resolved.identity.protocolVersion >= 1 {
            profile.serverId = resolved.identity.serverId
            profile.trustedFingerprint = resolved.identity.fingerprint
        }
        profile.updatedAt = Date()

        let scopedHeaders = profile.runtimeScopedGateway().scopedHeaders(for: resolved.endpoint, cfAccessClientSecret: storedSecret)
        let api = LoftAPIClient(
            profileId: profile.id,
            baseURL: resolved.endpoint.url,
            credentialStore: credentialStore,
            gatewayHeaders: scopedHeaders,
            session: session
        )

        if resolved.identity.protocolVersion < 1 {
            try await database?.upsertServerProfile(profile)
            profiles.removeAll { $0.id == profile.id }
            profiles.insert(profile, at: 0)
            resolvedEndpoints[profile.id] = resolved
            apiClients[profile.id] = api
            statuses[profile.id] = .serverUpgradeRequired(currentVersion: resolved.identity.version)
            throw LoftAPIError.serverError(
                statusCode: 426,
                message: "该服务端版本低于 v0.2.273，暂不支持原生协议。请点击「升级服务端」完成升级后再连接。"
            )
        }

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

    /// Loads stored Cloudflare Access secret ONLY when BOTH runtime gateway scope AND Keychain origin binding
    /// contain the exact same single primary HTTPS WAN origin (blocks legacy multi-origin configs, fixes P0-01).
    func loadBoundCFSecret(for profile: ServerProfile) -> String? {
        let effectiveGateway = profile.runtimeScopedGateway()
        guard effectiveGateway.allowedOrigins.count == 1,
              let targetOrigin = effectiveGateway.allowedOrigins.first?.lowercased() else {
            return nil
        }
        guard let secret = try? credentialStore.loadSecret(account: "cf-secret:\(profile.id)"), !secret.isEmpty else {
            return nil
        }
        guard let boundRaw = try? credentialStore.loadSecret(account: "cf-secret-origins:\(profile.id)"), !boundRaw.isEmpty else {
            return nil
        }
        let boundList = boundRaw.split(separator: ",").map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }.filter { !$0.isEmpty }
        // Legacy multi-origin Keychain bindings (> 1 origin) are strictly refused until user explicitly re-confirms.
        guard boundList.count == 1, boundList[0] == targetOrigin else {
            return nil
        }
        return secret
    }

    /// Narrows any legacy multi-origin persisted profiles on startup so historical dual-WAN configs never leak secrets on auto-reconnect.
    func sanitizeLegacyProfiles(_ loaded: [ServerProfile], in db: LoftDatabase?) async -> [ServerProfile] {
        var result: [ServerProfile] = []
        for var p in loaded {
            var changed = false
            let scoped = p.runtimeScopedGateway()
            if p.gateway.allowedOrigins != scoped.allowedOrigins {
                p.gateway = scoped
                changed = true
            }
            if p.serverId?.hasPrefix("legacy:") == true {
                p.serverId = nil
                p.trustedFingerprint = nil
                changed = true
            }
            if changed {
                try? await db?.upsertServerProfile(p)
            }
            result.append(p)
        }
        return result
    }

    private func clearSidebarData(for profile: ServerProfile) {
        sessionInfo = sessionInfo.filter { !$0.key.hasPrefix("\(profile.id)::") }
        scheduledByConv = scheduledByConv.filter { !$0.key.hasPrefix("\(profile.id)::") }
        expertsByServer[profile.id] = nil
        expertOrderByServer[profile.id] = nil
        workspaceRoots[profile.id] = nil
        feishuBotsByServer.removeValue(forKey: profile.id)
        botItemOrderByServer.removeValue(forKey: profile.id)
        dirOrderByServer.removeValue(forKey: profile.id)
        sidebarDirsByServer.removeValue(forKey: profile.id)
        resultReadsByServer.removeValue(forKey: profile.id)
        currentUserByServer.removeValue(forKey: profile.id)
        clearUsage(for: profile.id)
        menuBarQuotaItems.removeAll { $0.hasPrefix("\(profile.id):") }
        menuBarMetricItems.removeAll { $0.hasPrefix("\(profile.id):") }
        sidebarRemoteByServer.removeValue(forKey: profile.id)
        sidebarNavByServer.removeValue(forKey: profile.id)
        if selectedServerFilterId == profile.id { selectedServerFilterId = nil }
        if sidebarCreationServerId == profile.id { sidebarCreationServerId = nil }
        loadedProjectDirs = loadedProjectDirs.filter { !$0.hasPrefix("\(profile.id)::") }
    }

    func removeServer(_ profile: ServerProfile) async {
        // Invalidate all in-flight async connection/sync tasks immediately (fixes P1-06)
        connectionGenerations[profile.id] = (connectionGenerations[profile.id] ?? 0) &+ 1
        reconnectTasks.removeValue(forKey: profile.id)?.cancel()
        reconnectAttempts.removeValue(forKey: profile.id)
        wsTasks.removeValue(forKey: profile.id)?.cancel()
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
        trustDelegatesByServer.removeValue(forKey: profile.id)
        if pendingTLSTrustPrompt?.serverProfileId == profile.id {
            pendingTLSTrustPrompt = nil
        }

        // Collect & remove ALL managed staging files belonging to this server before deleting DB rows (fixes P1-06)
        let prefix = "\(profile.id)::"
        var stagingPathsToRemove: [String] = []
        for (key, uploads) in stagedUploadsByConv where key.hasPrefix(prefix) {
            stagingPathsToRemove.append(contentsOf: uploads.compactMap(\.localPath))
        }
        if let db = database, let queued = try? await db.pendingOutbox(serverProfileId: profile.id) {
            for entry in queued {
                stagingPathsToRemove.append(contentsOf: entry.allLocalFilePaths)
            }
        }
        for path in stagingPathsToRemove {
            Self.removeManagedStagingFileIfOwned(path)
        }
        Self.removeServerStagingDirectory(serverProfileId: profile.id)

        statuses.removeValue(forKey: profile.id)
        resolvedEndpoints.removeValue(forKey: profile.id)
        agentsByServer.removeValue(forKey: profile.id)
        agentCatalogsByServer.removeValue(forKey: profile.id)
        botsByServer.removeValue(forKey: profile.id)
        channelsByServer.removeValue(forKey: profile.id)
        clearSidebarData(for: profile)
        pendingInteractionsByServer.removeValue(forKey: profile.id)
        devicesByServer.removeValue(forKey: profile.id)
        profiles.removeAll { $0.id == profile.id }
        conversations.removeAll { $0.serverProfileId == profile.id }
        messagesByConv = messagesByConv.filter { !$0.key.hasPrefix(prefix) }
        channelMessagesById = channelMessagesById.filter { !$0.key.hasPrefix(prefix) }
        channelTopicIdByKey = channelTopicIdByKey.filter { !$0.key.hasPrefix(prefix) }
        channelHasMoreById = channelHasMoreById.filter { !$0.key.hasPrefix(prefix) }
        channelScheduleById = channelScheduleById.filter { !$0.key.hasPrefix(prefix) }
        draftTextByConv = draftTextByConv.filter { !$0.key.hasPrefix(prefix) }
        quoteByConv = quoteByConv.filter { !$0.key.hasPrefix(prefix) }
        draftTextByChannelBucket = draftTextByChannelBucket.filter { !$0.key.hasPrefix(prefix) }
        quoteByChannelBucket = quoteByChannelBucket.filter { !$0.key.hasPrefix(prefix) }
        mentionedBotIdsByChannelBucket = mentionedBotIdsByChannelBucket.filter { !$0.key.hasPrefix(prefix) }
        stagedUploadsByConv = stagedUploadsByConv.filter { !$0.key.hasPrefix(prefix) }
        outboxByConv = outboxByConv.filter { !$0.key.hasPrefix(prefix) }
        liveStatusByConv = liveStatusByConv.filter { !$0.key.hasPrefix(prefix) }
        modelsByConv = modelsByConv.filter { !$0.key.hasPrefix(prefix) }
        activeTurnIdByConv = activeTurnIdByConv.filter { !$0.key.hasPrefix(prefix) }
        steerIds = steerIds.filter { !$0.key.hasPrefix(prefix) }
        pendingUserRows = pendingUserRows.filter { !$0.key.hasPrefix(prefix) }
        editFocusByBucket = editFocusByBucket.filter { !$0.key.hasPrefix(prefix) }
        historyGeneration = historyGeneration.filter { !$0.key.hasPrefix(prefix) }
        directStreamCommittedByConv = directStreamCommittedByConv.filter { !$0.key.hasPrefix(prefix) }
        directStreamPartialByConv = directStreamPartialByConv.filter { !$0.key.hasPrefix(prefix) }
        lastHubSeqByConv = lastHubSeqByConv.filter { !$0.key.hasPrefix(prefix) }
        channelMessageTopicMap = channelMessageTopicMap.filter { !$0.key.hasPrefix(prefix) }
        pendingChannelDeltas = pendingChannelDeltas.filter { !$0.key.hasPrefix(prefix) }
        serverEpochByProfile.removeValue(forKey: profile.id)
        openTabs.removeAll { $0.serverProfileId == profile.id }
        if activeTab?.serverProfileId == profile.id { activeTab = openTabs.last }
        // Clean device credentials, CF secret, origin binding, gateway cookies, and cascade-delete SQLite cache (fixes P1-06)
        try? credentialStore.deleteCredentials(forServerProfileId: profile.id)
        try? credentialStore.deleteSecret(account: "cf-secret:\(profile.id)")
        try? credentialStore.deleteSecret(account: "cf-secret-origins:\(profile.id)")
        try? credentialStore.deleteSecret(account: "gateway-cookies:\(profile.id)")
        try? await database?.deleteServerProfile(id: profile.id)
    }

    func launchGatewayAuth(for profile: ServerProfile, url: URL) async {
        // Always open the server's canonical HTTPS origin URL (NEVER an expired Cloudflare redirect URL).
        let startURL: URL
        if let wan = profile.primaryHTTPSWANEndpoint?.url {
            startURL = wan
        } else if let originURL = URL(string: ServerEndpoint.originString(for: url)) {
            startURL = originURL
        } else {
            startURL = url
        }
        lastActionError = nil
        pendingGatewayLogin = PendingGatewayLogin(profile: profile, startURL: startURL)
    }

    func applyGatewayCookies(_ cookies: [HTTPCookie], for profile: ServerProfile) async {
        let session = sessionFor(profile: profile)
        for cookie in cookies {
            session.configuration.httpCookieStorage?.setCookie(cookie)
        }
        persistGatewayCookies(cookies, forProfileId: profile.id)
        lastActionError = nil
        await connectServer(profile)
    }

    func persistGatewayCookies(_ cookies: [HTTPCookie], forProfileId profileId: String) {
        let stored = cookies.compactMap(StoredGatewayCookie.init(cookie:))
        guard !stored.isEmpty,
              let data = try? JSONEncoder().encode(stored),
              let json = String(data: data, encoding: .utf8) else {
            return
        }
        try? credentialStore.saveSecret(json, account: "gateway-cookies:\(profileId)")
    }

    func restoreGatewayCookies(forProfileId profileId: String, into storage: HTTPCookieStorage?) {
        guard let storage,
              let json = try? credentialStore.loadSecret(account: "gateway-cookies:\(profileId)"),
              let data = json.data(using: .utf8),
              let stored = try? JSONDecoder().decode([StoredGatewayCookie].self, from: data) else {
            return
        }
        for item in stored {
            if let cookie = item.toHTTPCookie() {
                storage.setCookie(cookie)
            }
        }
    }

    func upgradeLegacyServerOnline(
        profile: ServerProfile,
        username: String?,
        password: String,
        onProgress: @MainActor (String) -> Void
    ) async throws {
        let runtimeProfile = profile.withRuntimeScopedGateway()
        let cfSecret = loadBoundCFSecret(for: runtimeProfile)
        let session = sessionFor(profile: runtimeProfile)
        let router = EndpointRaceRouter(prober: URLEndpointProber(session: session))
        let resolved = try await router.resolve(profile: runtimeProfile, cfAccessClientSecret: cfSecret)
        let scopedHeaders = runtimeProfile.runtimeScopedGateway().scopedHeaders(for: resolved.endpoint, cfAccessClientSecret: cfSecret)
        let api = LoftAPIClient(
            profileId: profile.id,
            baseURL: resolved.endpoint.url,
            credentialStore: credentialStore,
            gatewayHeaders: scopedHeaders,
            session: session
        )
        let target = try await api.legacyLoginAndTriggerUpgrade(name: username, password: password)
        onProgress("已触发服务端升级至 \(target)，正在等待服务端重启…")

        let deadline = Date().addingTimeInterval(120)
        while Date() < deadline {
            try await Task.sleep(for: .seconds(2))
            if let next = try? await router.resolve(profile: runtimeProfile, cfAccessClientSecret: cfSecret),
               next.identity.protocolVersion >= 1 {
                onProgress("服务端已升级到 v\(next.identity.version ?? target)，正在自动登录…")
                let deviceName = Host.current().localizedName ?? "Mac"
                _ = try? await api.deviceLogin(
                    name: (username?.isEmpty == true) ? nil : username,
                    password: password,
                    deviceName: deviceName,
                    platform: "macos",
                    deviceId: nil
                )
                await connectServer(profile)
                return
            }
        }
        throw LoftAPIError.serverError(
            statusCode: 504,
            message: "服务端升级耗时较长或需要手动重启，请稍后点击重试。"
        )
    }

    func upgradeLocalServerInTerminal() async throws {
        try await LocalServerManager.upgradeInTerminal()
        await refreshLocalServerStatus()
        let profile = await ensureLocalServerProfile()
        await connectServer(profile)
    }

    func trustObservedTLSCertificate(_ prompt: PendingTLSTrustPrompt) async {
        pendingTLSTrustPrompt = nil
        guard let idx = profiles.firstIndex(where: { $0.id == prompt.serverProfileId }) else { return }
        profiles[idx].trustedTLSCertFingerprints[prompt.host.lowercased()] = prompt.fingerprint.lowercased()
        profiles[idx].updatedAt = Date()
        trustDelegatesByServer[prompt.serverProfileId]?.updatePinnedFingerprint(prompt.fingerprint, forHost: prompt.host)
        try? await database?.upsertServerProfile(profiles[idx])
        await connectServer(profiles[idx])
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
        // Cancel any OTHER pending reconnect timer (scheduled reconnect removes itself before calling connectServer, so it NEVER cancels itself! fixes P1-02)
        reconnectTasks.removeValue(forKey: profile.id)?.cancel()

        let gen = (connectionGenerations[profile.id] ?? 0) &+ 1
        connectionGenerations[profile.id] = gen

        // Stop any active voice call bound to this server BEFORE replacing WS (fixes P2-04)
        if voiceCall.activeServerProfileId == profile.id {
            voiceCall.stop()
        }

        // Cleanly close any existing WS before reconnecting (fixes P1-02)
        wsTasks.removeValue(forKey: profile.id)?.cancel()
        if let oldWS = wsClients.removeValue(forKey: profile.id) {
            await oldWS.disconnect()
        }

        statuses[profile.id] = .probing
        clearUsage(for: profile.id)
        menuBarQuotaItems.removeAll { $0.hasPrefix("\(profile.id):") }
        menuBarMetricItems.removeAll { $0.hasPrefix("\(profile.id):") }
        let runtimeProfile = profile.withRuntimeScopedGateway()
        let cfSecret = loadBoundCFSecret(for: runtimeProfile)
        let session = sessionFor(profile: runtimeProfile)
        let router = EndpointRaceRouter(prober: URLEndpointProber(session: session))

        do {
            let resolved = try await router.resolve(profile: runtimeProfile, cfAccessClientSecret: cfSecret)
            guard connectionGenerations[profile.id] == gen else { return }
            resolvedEndpoints[profile.id] = resolved

            var updatedProfile = runtimeProfile
            if resolved.identity.protocolVersion < 1 {
                statuses[profile.id] = .serverUpgradeRequired(currentVersion: resolved.identity.version)
                return
            }
            if updatedProfile.serverId == nil {
                updatedProfile.serverId = resolved.identity.serverId
                updatedProfile.trustedFingerprint = resolved.identity.fingerprint
                try? await database?.upsertServerProfile(updatedProfile)
                if let idx = profiles.firstIndex(where: { $0.id == profile.id }) {
                    profiles[idx] = updatedProfile
                }
                // If another profile already resolved to this exact serverId (e.g. 本机 + Mac), merge immediately!
                if profiles.filter({ $0.serverId == resolved.identity.serverId }).count > 1 {
                    if await mergeDuplicateProfilesByServerId() {
                        return
                    }
                }
            }

            let scopedHeaders = updatedProfile.runtimeScopedGateway().scopedHeaders(for: resolved.endpoint, cfAccessClientSecret: cfSecret)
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
            if let api = apiClients[profile.id], let me = try? await api.fetchMe(), me.needsSetup {
                statuses[profile.id] = .setupRequired
            } else {
                statuses[profile.id] = .authRequired
            }
        } catch {
            guard connectionGenerations[profile.id] == gen else { return }
            // Check if a self-signed / unpinned TLS certificate was observed so user can explicitly TOFU-trust it (fixes P1-08)
            if let delegate = trustDelegatesByServer[profile.id] {
                for ep in profile.endpoints where ep.isHTTPS {
                    if let host = ep.url.host(),
                       let observedFP = delegate.lastObservedFingerprint(forHost: host),
                       profile.trustedTLSCertFingerprints[host.lowercased()] != observedFP.lowercased() {
                        pendingTLSTrustPrompt = PendingTLSTrustPrompt(
                            serverProfileId: profile.id,
                            serverName: profile.name,
                            host: host,
                            fingerprint: observedFP
                        )
                        statuses[profile.id] = .error("证书尚未受信任（\(host)），请确认指纹")
                        return
                    }
                }
            }
            statuses[profile.id] = .error(error.localizedDescription)
            scheduleReconnect(profileId: profile.id)
        }
    }

    private func scheduleReconnect(profileId: String, immediate: Bool = false) {
        reconnectTasks.removeValue(forKey: profileId)?.cancel()
        let attempt = (reconnectAttempts[profileId] ?? 0) + 1
        reconnectAttempts[profileId] = attempt
        let delaySec = immediate ? 0.05 : min(15.0, reconnectBaseDelaySeconds * pow(2.0, Double(min(attempt - 1, 4))))
        let taskId = UUID()
        reconnectTasks[profileId] = Task { [weak self] in
            if delaySec > 0 {
                try? await Task.sleep(for: .seconds(delaySec))
            }
            guard let self, !Task.isCancelled else { return }
            // Detach self from `reconnectTasks` BEFORE invoking `connectServer` so it NEVER cancels itself! (fixes P1-02)
            _ = taskId
            self.reconnectTasks.removeValue(forKey: profileId)
            guard let profile = self.profiles.first(where: { $0.id == profileId }) else { return }
            await self.connectServer(profile)
        }
    }

    func refreshBootstrap(for profileId: String, api: LoftAPIClient? = nil) async {
        try? await refreshBootstrapThrowing(for: profileId, api: api)
    }

    private func mapConversationDTO(_ dto: BootstrapConversationDTO, serverProfileId: String) -> ConversationSummary {
        let conv = ConversationSummary(
            serverProfileId: serverProfileId,
            key: dto.key,
            title: dto.title ?? dto.key,
            agent: dto.agent ?? "claude",
            model: dto.model,
            effort: dto.effort,
            cwd: dto.cwd,
            botId: dto.botId,
            botRole: dto.botRole,
            channel: dto.channel ?? "web",
            channelId: dto.channelId,
            forkOf: dto.forkOf,
            projectCwd: dto.worktree?.projectCwd,
            worktreeBranch: dto.worktree?.branch,
            taskId: dto.taskId,
            resultAt: dto.resultAt,
            permission: dto.permission,
            permissionMax: dto.permissionMax,
            plan: dto.plan ?? false,
            context: dto.context,
            busy: dto.busy ?? false,
            unreadCount: 0,
            updatedAt: dto.activeAt ?? dto.lastActiveAt ?? dto.updatedAt ?? Int64(Date().timeIntervalSince1970 * 1000),
            syncedSeq: 0
        )
        sessionInfo[conv.id] = dto
        scheduledByConv[conv.id] = dto.scheduled
        convMetadataById[conv.id] = ConvRuntimeMeta(
            channel: conv.channel,
            channelId: conv.channelId,
            forkOf: conv.forkOf,
            projectCwd: conv.projectCwd,
            worktreeBranch: conv.worktreeBranch,
            taskId: conv.taskId,
            resultAt: conv.resultAt,
            permission: conv.permission,
            permissionMax: conv.permissionMax,
            plan: conv.plan,
            context: conv.context
        )
        return conv
    }

    private func mergeConversationsIntoState(_ incoming: [ConversationSummary]) {
        var byId = Dictionary(uniqueKeysWithValues: conversations.map { ($0.id, $0) })
        for conv in incoming {
            byId[conv.id] = conv
        }
        conversations = byId.values
            .map { enrichConversationMetadata($0) }
            .sorted { $0.updatedAt > $1.updatedAt }
    }

    private func enrichConversationMetadata(_ conv: ConversationSummary) -> ConversationSummary {
        guard let meta = convMetadataById[conv.id] else { return conv }
        var copy = conv
        copy.channel = meta.channel
        copy.channelId = meta.channelId
        copy.forkOf = meta.forkOf
        copy.projectCwd = meta.projectCwd
        copy.worktreeBranch = meta.worktreeBranch
        copy.taskId = meta.taskId
        copy.resultAt = meta.resultAt
        if copy.permission == nil { copy.permission = meta.permission }
        if copy.permissionMax == nil { copy.permissionMax = meta.permissionMax }
        if !copy.plan { copy.plan = meta.plan }
        if copy.context == nil { copy.context = meta.context }
        return copy
    }

    private func refreshBootstrapThrowing(for profileId: String, api: LoftAPIClient? = nil) async throws {
        guard let client = api ?? apiClients[profileId] else { return }
        let bootstrap = try await client.fetchBootstrap()
        expertsByServer[profileId] = bootstrap.experts ?? []
        expertOrderByServer[profileId] = bootstrap.expertOrder ?? []
        workspaceRoots[profileId] = bootstrap.workspaceRoot
        agentsByServer[profileId] = bootstrap.agents ?? []
        Task { [weak self] in
            await self?.refreshAgentCatalogs(server: profileId)
        }
        botsByServer[profileId] = bootstrap.personalBots ?? []
        channelsByServer[profileId] = bootstrap.botChannels ?? []
        feishuBotsByServer[profileId] = bootstrap.bots ?? []
        if let order = bootstrap.botItemOrder {
            botItemOrderByServer[profileId] = order
        }
        if let dirOrder = bootstrap.dirOrder {
            dirOrderByServer[profileId] = dirOrder
        }
        if let dirs = bootstrap.sidebar?.dirs {
            sidebarDirsByServer[profileId] = dirs
        }
        if let reads = bootstrap.resultReads {
            resultReadsByServer[profileId] = reads
        }
        let previousUser = currentUserByServer[profileId]
        if previousUser?.id != bootstrap.user?.id || previousUser?.role != bootstrap.user?.role {
            clearUsage(for: profileId)
        }
        currentUserByServer[profileId] = bootstrap.user
        sidebarRemoteByServer[profileId] = bootstrap.remote
        if let nav = bootstrap.sidebarNav {
            sidebarNavByServer[profileId] = nav
        }
        pendingInteractionsByServer[profileId] = bootstrap.pending ?? []

        let mapped = bootstrap.conversations.map { mapConversationDTO($0, serverProfileId: profileId) }
        try? await database?.upsertConversations(mapped)
        if let db = database, let all = try? await db.listConversations() {
            conversations = all.map { enrichConversationMetadata($0) }
        } else {
            mergeConversationsIntoState(mapped)
        }
    }

    // MARK: - Messaging, Unified Outbox (P1-03), Attachments, Engine Switch, Interactions

    @discardableResult
    func sendDraft(for conv: ConversationSummary) async -> Bool {
        let rawOriginal = draftTextByConv[conv.id] ?? ""
        let rawTrimmed = rawOriginal.trimmingCharacters(in: .whitespacesAndNewlines)
        let staged = stagedUploadsByConv[conv.id] ?? []
        let capturedQuote = quoteByConv[conv.id]
        guard !rawTrimmed.isEmpty || !staged.isEmpty else { return false }

        let quotePrefix = capturedQuote.map { "> \($0.text.prefix(120))\n\n" } ?? ""
        let trimmed = quotePrefix + rawTrimmed

        // Always persist into the unified idempotent outbox FIRST; NEVER clear draft if DB fails (fixes P1-03)
        guard let db = database else {
            lastActionError = "本地发送队列未就绪，草稿已保留"
            return false
        }
        let structuredAttachments = staged.map(\.attachment)
        let entry = OutboxEntry(
            kind: .conv,
            serverProfileId: conv.serverProfileId,
            convKey: conv.key,
            text: trimmed,
            uploadIds: staged.filter { !$0.isPendingUpload }.map(\.id),
            localFilePaths: staged.compactMap(\.localPath),
            attachments: structuredAttachments
        )
        do {
            try await db.enqueueOutbox(entry)
        } catch {
            lastActionError = "消息入队失败，草稿已保留：\(error.localizedDescription)"
            return false
        }

        // Only clear draft/quote/uploads if the user did NOT type a newer draft while awaiting DB write (fixes P1-03)
        if draftTextByConv[conv.id] == rawOriginal {
            draftTextByConv[conv.id] = ""
        }
        if quoteByConv[conv.id]?.id == capturedQuote?.id {
            quoteByConv.removeValue(forKey: conv.id)
        }
        let sent = Set(staged.map(\.id))
        stagedUploadsByConv[conv.id]?.removeAll { sent.contains($0.id) }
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
        // Keep the current assistant as the streaming tail. Queued inputs arrive on their own WS row.
        if messagesByConv[conv.id]?.last?.isStreaming != true {
            messagesByConv[conv.id, default: []].append(optimistic)
        }

        await flushOutbox(forServerProfileId: conv.serverProfileId)
        return true
    }

    func sendOpenUIAssistantPrompt(serverProfileId: String, convKey: String, prompt: String, payload: [String: String]) async {
        let extra = payload.isEmpty ? "" : "\n" + payload.map { "\($0.key): \($0.value)" }.joined(separator: ", ")
        let text = (prompt + extra).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        guard let db = database else {
            lastActionError = "本地发送队列未就绪"
            return
        }
        let entry = OutboxEntry(kind: .conv, serverProfileId: serverProfileId, convKey: convKey, text: text)
        do {
            try await db.enqueueOutbox(entry)
            await reloadOutbox()
            await flushOutbox(forServerProfileId: serverProfileId)
        } catch {
            lastActionError = "交互提交失败：\(error.localizedDescription)"
        }
    }

    /// Keep the local copy until the outbox receives an acknowledgement. The same upload
    /// pipeline handles online and offline drafts, including channel messages without text.
    func stageFileURLs(_ urls: [URL], server: String, bucket: String) {
        for url in urls where url.isFileURL {
            let scoped = url.startAccessingSecurityScopedResource()
            defer { if scoped { url.stopAccessingSecurityScopedResource() } }
            guard let info = try? url.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey]),
                  info.isRegularFile == true else {
                lastActionError = "无法读取文件 \(url.lastPathComponent)"
                continue
            }
            guard (info.fileSize ?? 0) <= 50 * 1024 * 1024 else {
                lastActionError = "\(url.lastPathComponent) 超过 50 MB"
                continue
            }
            guard let data = try? Data(contentsOf: url, options: .mappedIfSafe) else {
                lastActionError = "无法读取文件 \(url.lastPathComponent)"
                continue
            }
            stageAttachment(data, name: url.lastPathComponent, server: server, bucket: bucket)
        }
    }

    func stageAttachment(_ data: Data, name: String, server: String, bucket: String) {
        guard data.count <= 50 * 1024 * 1024 else {
            lastActionError = "\(name) 超过 50 MB"
            return
        }
        guard let path = Self.persistStagingCopy(serverProfileId: server, data: data, filename: name) else {
            lastActionError = "无法暂存 \(name)"
            return
        }
        let isImage = UTType(filenameExtension: (name as NSString).pathExtension)?.conforms(to: .image) == true
        stagedUploadsByConv[bucket, default: []].append(
            StagedUpload(id: "local_\(UUID().uuidString)", name: name, kind: isImage ? "image" : "file",
                         size: Int64(data.count), localPath: path, isPendingUpload: true)
        )
    }

    func removeStagedUpload(id: String, bucket: String) {
        guard !draftSubmissions.contains(bucket) else { return }
        if let path = stagedUploadsByConv[bucket]?.first(where: { $0.id == id })?.localPath {
            Self.removeManagedStagingFileIfOwned(path)
        }
        stagedUploadsByConv[bucket]?.removeAll { $0.id == id }
    }

    @discardableResult
    func submitChatDraft(_ target: ChatTarget) async -> Bool {
        let key = target.bucket
        guard draftSubmissions.insert(key).inserted else { return false }
        defer { draftSubmissions.remove(key) }
        if let conv = target.conversation { return await sendDraft(for: conv) }
        guard let channel = target.channel, channel.archivedAt == nil else { return false }
        let raw = draftTextByChannelBucket[key] ?? ""
        let quote = quoteByChannelBucket[key]
        let mentions = mentionedBotIdsByChannelBucket[key] ?? []
        let staged = stagedUploadsByConv[key] ?? []
        return await sendChannelMessage(serverProfileId: target.server, channelId: channel.id, text: raw,
                                          topicId: target.topic, targetBotIds: mentions.sorted(), replyToId: quote?.id,
                                          quoteText: quote.map { String($0.text.prefix(160)) }, staged: staged) {
            if self.draftTextByChannelBucket[key] == raw { self.draftTextByChannelBucket[key] = "" }
            if self.quoteByChannelBucket[key]?.id == quote?.id { self.quoteByChannelBucket.removeValue(forKey: key) }
            if self.mentionedBotIdsByChannelBucket[key] == mentions { self.mentionedBotIdsByChannelBucket.removeValue(forKey: key) }
            let sent = Set(staged.map(\.id))
            self.stagedUploadsByConv[key]?.removeAll { sent.contains($0.id) }
        }
    }

    func refreshAgentCatalogs(server: String) async {
        guard let api = apiClients[server] else { return }
        if let catalogs = try? await api.fetchAgentCatalogs(), !catalogs.isEmpty {
            agentCatalogsByServer[server] = catalogs
        }
    }

    func agentModels(server: String, agent: String) async throws -> [ConversationModelItem] {
        guard let api = apiClients[server] else { throw LoftAPIError.missingCredentials }
        let items = try await api.fetchAgentModels(agent: agent)
        if var catalogs = agentCatalogsByServer[server],
           let idx = catalogs.firstIndex(where: { $0.id == agent }) {
            catalogs[idx].models = items
            agentCatalogsByServer[server] = catalogs
        }
        return items
    }

    func switchChatModel(_ target: ChatTarget, botId: String?, agent: String, model: String?, effort: String?) async throws {
        guard let api = apiClients[target.server] else { throw LoftAPIError.missingCredentials }
        if let conversation = target.conversation {
            let index = conversations.firstIndex(where: { $0.id == conversation.id })
            let previous = index.map { conversations[$0] }
            if let index {
                let changed = conversations[index].agent != agent
                conversations[index].agent = agent
                if changed || model != nil { conversations[index].model = model }
                if changed || effort != nil { conversations[index].effort = effort }
            }
            do {
                try await api.switchEngine(convKey: conversation.key, agent: agent, model: model, effort: effort)
                if let index {
                    try? await database?.upsertConversations([conversations[index]])
                    await loadModels(for: conversations[index])
                }
            } catch {
                if let index, let previous { conversations[index] = previous }
                throw error
            }
        } else if let channel = target.channel, let botId {
            guard target.permits(agent), channel.bots?.contains(where: { $0.botId == botId && $0.unavailableReason == nil }) == true
            else { throw LoftAPIError.serverError(statusCode: 400, message: "当前话题或 Bot 不支持该引擎") }
            let channelIndex = channelsByServer[target.server]?.firstIndex(where: { $0.id == channel.id })
            let previous = channelIndex.flatMap { channelsByServer[target.server]?[$0] }
            if let channelIndex, var optimistic = channelsByServer[target.server]?[channelIndex],
               var bots = optimistic.bots, let botIndex = bots.firstIndex(where: { $0.botId == botId }) {
                if let topicId = target.topic {
                    var engines = bots[botIndex].topicEngines ?? [:]
                    engines[topicId] = ChannelEngine(agent: agent, model: model, effort: effort)
                    bots[botIndex].topicEngines = engines
                } else {
                    bots[botIndex].agent = agent
                    bots[botIndex].model = model
                    bots[botIndex].effort = effort
                }
                optimistic.bots = bots
                channelsByServer[target.server]?[channelIndex] = optimistic
            }
            do {
                let updated = try await api.switchChannelEngine(channelId: channel.id, botId: botId, topicId: target.topic,
                                                                agent: agent, model: model, effort: effort)
                if let i = channelsByServer[target.server]?.firstIndex(where: { $0.id == channel.id }) {
                    channelsByServer[target.server]?[i] = updated
                }
            } catch {
                if let channelIndex, let previous { channelsByServer[target.server]?[channelIndex] = previous }
                throw error
            }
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
            sessionInfo[conv.id] = nil
            scheduledByConv[conv.id] = nil
            convMetadataById[conv.id] = nil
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

    func sessionClient(_ server: String) throws -> LoftAPIClient {
        guard let api = apiClients[server] else { throw LoftAPIError.missingCredentials }
        return api
    }

    func importSessions(_ items: [BootstrapConversationDTO], server: String) async {
        let mapped = items.map { mapConversationDTO($0, serverProfileId: server) }
        mergeConversationsIntoState(mapped)
        try? await database?.upsertConversations(mapped)
    }

    func openSession(_ dto: BootstrapConversationDTO, server: String) async {
        await importSessions([dto], server: server)
        await openConversation(serverProfileId: server, convKey: dto.key)
    }

    func forkConversation(_ conv: ConversationSummary, anchor: String? = nil) async {
        do {
            let api = try sessionClient(conv.serverProfileId)
            let dto: BootstrapConversationDTO
            if anchor == nil, let info = sessionInfo[conv.id], info.canFork != true {
                let result = try await api.performConversationActionWithInfo(convKey: conv.key, action: "fork")
                guard let info = result.info else { throw LoftAPIError.invalidResponse }
                dto = info
            } else {
                dto = try await api.forkConversation(convKey: conv.key, anchor: anchor)
            }
            await openSession(dto, server: conv.serverProfileId)
        } catch {
            lastActionError = "分叉会话失败：\(error.localizedDescription)"
        }
    }

    func cachedThumbnail(server: String, path: String, convKey: String? = nil) -> NSImage? {
        thumbnails.object(forKey: "\(server)\0\(convKey ?? "")\0\(path)" as NSString)
    }

    func cacheThumbnail(_ image: NSImage, server: String, path: String, convKey: String? = nil) {
        let rep = image.representations.first
        let cost = max(1, rep?.pixelsWide ?? 0) * max(1, rep?.pixelsHigh ?? 0) * 4
        thumbnails.setObject(image, forKey: "\(server)\0\(convKey ?? "")\0\(path)" as NSString, cost: cost)
    }

    func chatImageData(server: String, path: String, convKey: String?) async throws -> Data {
        let api = try sessionClient(server)
        let data: Data
        if let convKey { data = try await api.downloadReplyFile(convKey: convKey, path: path) }
        else { data = try await api.downloadFileData(path: path) }
        guard !Task.isCancelled, apiClients[server] === api else { throw CancellationError() }
        return data
    }

    func fetchThumbnail(server: String, path: String, convKey: String?) async -> NSImage? {
        if let cached = cachedThumbnail(server: server, path: path, convKey: convKey) { return cached }
        guard let data = try? await chatImageData(server: server, path: path, convKey: convKey) else { return nil }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: 800
        ]
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              let bitmap = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return nil }
        let image = NSImage(cgImage: bitmap, size: .zero)
        cacheThumbnail(image, server: server, path: path, convKey: convKey)
        return image
    }

    func loadModels(for conv: ConversationSummary) async {
        guard let api = apiClients[conv.serverProfileId] else { return }
        do {
            modelsByConv[conv.id] = try await api.fetchConversationModels(convKey: conv.key)
        } catch {
            lastActionError = "加载模型列表失败：\(error.localizedDescription)"
        }
    }

    func stopConversation(_ conv: ConversationSummary) async {
        guard let api = apiClients[conv.serverProfileId] else { return }
        // Resolve authoritative current `expectedTurnId` from WS or `/history?limit=1` (fixes P2-02)
        let turnId: String?
        if let cached = activeTurnIdByConv[conv.id], !cached.isEmpty {
            turnId = cached
        } else {
            turnId = try? await api.fetchConversationTurnId(convKey: conv.key)
        }
        do {
            try await api.performConversationAction(convKey: conv.key, action: "stop", expectedTurnId: turnId)
            activeTurnIdByConv.removeValue(forKey: conv.id)
        } catch LoftAPIError.conflict(let msg) {
            // NEVER auto-retry stop with a newer turnId! Refresh live state and notify user (fixes P2-02)
            activeTurnIdByConv.removeValue(forKey: conv.id)
            if let liveTurn = try? await api.fetchConversationTurnId(convKey: conv.key), !liveTurn.isEmpty {
                activeTurnIdByConv[conv.id] = liveTurn
            }
            lastActionError = msg.isEmpty ? "当前执行轮次已变化，未中断新任务，请确认后再停止" : msg
        } catch {
            lastActionError = "停止执行失败：\(error.localizedDescription)"
        }
    }

    func setConversationPermission(serverProfileId: String, convKey: String, level: String) async {
        guard let api = apiClients[serverProfileId] else { return }
        let fullId = "\(serverProfileId)::\(convKey)"
        let prevIdx = conversations.firstIndex(where: { $0.id == fullId })
        let prevPermission = prevIdx.map { conversations[$0].permission } ?? convMetadataById[fullId]?.permission
        if let idx = prevIdx {
            conversations[idx].permission = level
        }
        convMetadataById[fullId]?.permission = level
        do {
            let res = try await api.performConversationActionWithInfo(convKey: convKey, action: "permission", value: level)
            if let dto = res.info {
                applyConversationInfoDTO(dto, serverProfileId: serverProfileId)
            }
        } catch {
            if let idx = conversations.firstIndex(where: { $0.id == fullId }) {
                conversations[idx].permission = prevPermission
            }
            convMetadataById[fullId]?.permission = prevPermission
            lastActionError = "切换权限失败：\(error.localizedDescription)"
        }
    }

    func setConversationPlan(serverProfileId: String, convKey: String, enabled: Bool) async {
        guard let api = apiClients[serverProfileId] else { return }
        let fullId = "\(serverProfileId)::\(convKey)"
        let prevIdx = conversations.firstIndex(where: { $0.id == fullId })
        let prevPlan = prevIdx.map { conversations[$0].plan } ?? convMetadataById[fullId]?.plan ?? false
        if let idx = prevIdx {
            conversations[idx].plan = enabled
        }
        convMetadataById[fullId]?.plan = enabled
        do {
            let res = try await api.performConversationActionWithInfo(
                convKey: convKey,
                action: "plan",
                value: enabled ? "on" : "off"
            )
            if let dto = res.info {
                applyConversationInfoDTO(dto, serverProfileId: serverProfileId)
            }
        } catch {
            if let idx = conversations.firstIndex(where: { $0.id == fullId }) {
                conversations[idx].plan = prevPlan
            }
            convMetadataById[fullId]?.plan = prevPlan
            lastActionError = "切换计划模式失败：\(error.localizedDescription)"
        }
    }

    private func applyConversationInfoDTO(_ dto: BootstrapConversationDTO, serverProfileId: String) {
        let fullId = "\(serverProfileId)::\(dto.key)"
        if let idx = conversations.firstIndex(where: { $0.id == fullId }) {
            if let title = dto.title { conversations[idx].title = title }
            if let agent = dto.agent { conversations[idx].agent = agent }
            if let model = dto.model { conversations[idx].model = model }
            if let effort = dto.effort { conversations[idx].effort = effort }
            if let permission = dto.permission { conversations[idx].permission = permission }
            if let permissionMax = dto.permissionMax { conversations[idx].permissionMax = permissionMax }
            conversations[idx].plan = dto.plan ?? false
            if let context = dto.context { conversations[idx].context = context }
            if let busy = dto.busy { conversations[idx].busy = busy }
        }
        if var meta = convMetadataById[fullId] {
            if let permission = dto.permission { meta.permission = permission }
            if let permissionMax = dto.permissionMax { meta.permissionMax = permissionMax }
            meta.plan = dto.plan ?? false
            if let context = dto.context { meta.context = context }
            convMetadataById[fullId] = meta
        }
    }

    @discardableResult
    func sendChannelMessage(
        serverProfileId: String,
        channelId: String,
        text: String,
        topicId: String? = nil,
        targetBotIds: [String],
        replyToId: String? = nil,
        quoteText: String? = nil,
        staged: [StagedUpload] = [],
        onQueued: () -> Void = {}
    ) async -> Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty || !staged.isEmpty else { return false }
        guard let db = database else {
            lastActionError = "本地发送队列未就绪，草稿已保留"
            return false
        }
        let entry = OutboxEntry(
            clientMsgId: "chmsg_\(UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased())",
            kind: .channel,
            serverProfileId: serverProfileId,
            convKey: channelId,
            text: trimmed,
            topicId: topicId,
            targetBotIds: targetBotIds,
            uploadIds: staged.filter { !$0.isPendingUpload }.map(\.id),
            localFilePaths: staged.compactMap(\.localPath),
            attachments: staged.map(\.attachment),
            replyToId: replyToId,
            quoteText: quoteText
        )
        do {
            try await db.enqueueOutbox(entry)
        } catch {
            lastActionError = "群组消息入队失败，草稿已保留：\(error.localizedDescription)"
            return false
        }
        onQueued()
        await reloadOutbox()
        await flushOutbox(forServerProfileId: serverProfileId)
        return true
    }

    func confirmResendExpiredOutbox(_ entry: OutboxEntry) async {
        guard let db = database else { return }
        let newId = (entry.kind == .channel ? "chmsg_" : "msg_") + UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
        do {
            try await db.rearmExpiredOutbox(oldClientMsgId: entry.clientMsgId, newClientMsgId: newId)
            await reloadOutbox()
            await flushOutbox(forServerProfileId: entry.serverProfileId)
        } catch {
            lastActionError = "重发失败：\(error.localizedDescription)"
        }
    }

    func discardOutboxEntry(_ entry: OutboxEntry) async {
        guard let db = database else { return }
        for path in entry.allLocalFilePaths {
            Self.removeManagedStagingFileIfOwned(path)
        }
        try? await db.removeOutbox(clientMsgId: entry.clientMsgId)
        await reloadOutbox()
    }

    func stopChannel(serverProfileId: String, channelId: String) async {
        guard let api = apiClients[serverProfileId] else { return }
        do {
            try await api.stopChannel(channelId: channelId)
        } catch {
            lastActionError = "停止群组失败：\(error.localizedDescription)"
        }
    }

    func submitApproval(serverProfileId: String, ids: [String], decision: String) async {
        guard let first = ids.first else { return }
        guard let ws = wsClients[serverProfileId] else {
            lastActionError = "连接已断开，请重新连接后再处理授权"
            return
        }
        do {
            if ids.count == 1 {
                try await ws.decideInteraction(id: first, decision: decision)
            } else {
                try await ws.decideBatchInteractions(ids: ids, decision: decision)
            }
        } catch {
            lastActionError = "审批提交失败：\(error.localizedDescription)"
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

    // Never combine resource percentages from different hosts. The menu follows the sidebar
    // filter, then the selected conversation, even while the main window is closed.
    var usageProfile: ServerProfile? {
        if let id = selectedServerFilterId ?? activeTab?.serverProfileId {
            return profiles.first { $0.id == id }
        }
        return profiles.first { statuses[$0.id]?.isConnected == true } ?? profiles.first
    }

    func canMonitor(_ id: String) -> Bool {
        networkSnapshot.isSatisfied && statuses[id]?.isConnected == true &&
            currentUserByServer[id]?.role == "admin" && !metricsUnavailable.contains(id)
    }

    private func clearUsage(for id: String) {
        metricsByServer.removeValue(forKey: id)
        quotasByServer.removeValue(forKey: id)
        quotaUpdatedAtByServer.removeValue(forKey: id)
        metricsUpdatedAtByServer.removeValue(forKey: id)
        metricsUnavailable.remove(id)
    }

    func refreshMetrics(for id: String) async {
        guard canMonitor(id), let api = apiClients[id], let generation = connectionGenerations[id],
              metricsInFlight[id] != generation else { return }
        let user = currentUserByServer[id]?.id
        metricsInFlight[id] = generation
        defer {
            if metricsInFlight[id] == generation { metricsInFlight.removeValue(forKey: id) }
        }
        func stillConnected() -> Bool {
            apiClients[id] === api && connectionGenerations[id] == generation &&
                currentUserByServer[id]?.id == user && canMonitor(id)
        }
        do {
            let sample = try await api.fetchSystemMetrics()
            guard stillConnected() else { return }
            metricsByServer[id] = sample
            metricsUpdatedAtByServer[id] = Date()
        } catch {
            guard stillConnected(), !Task.isCancelled else { return }
            metricsByServer.removeValue(forKey: id)
            if case LoftAPIError.serverError(let code, _) = error, code == 403 || code == 404 {
                metricsUnavailable.insert(id)
            }
        }
    }

    private func startMetricsPoller() {
        metricsTimerTask?.cancel()
        metricsTimerTask = Task { [weak self] in
            while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(10)) } catch { return }
                guard let self else { return }
                var targetIds = Set<String>()
                if let id = self.usageProfile?.id { targetIds.insert(id) }
                if self.menuBarUseCustomSelection {
                    for key in self.menuBarMetricItems {
                        if let serverId = key.split(separator: ":", maxSplits: 1).first {
                            targetIds.insert(String(serverId))
                        }
                    }
                }
                for id in targetIds where self.canMonitor(id) {
                    await self.refreshMetrics(for: id)
                }
            }
        }
    }

    func refreshQuota(for profileId: String) async {
        guard let api = apiClients[profileId], let generation = connectionGenerations[profileId],
              quotaInFlight[profileId] != generation else { return }
        let user = currentUserByServer[profileId]?.id
        quotaInFlight[profileId] = generation
        defer {
            if quotaInFlight[profileId] == generation { quotaInFlight.removeValue(forKey: profileId) }
        }
        if let resp = try? await api.fetchQuotas(), apiClients[profileId] === api,
           connectionGenerations[profileId] == generation, user == currentUserByServer[profileId]?.id {
            quotasByServer[profileId] = resp.quotas
            quotaUpdatedAtByServer[profileId] = Date()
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
        await openSession(dto, server: serverProfileId)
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

    var localServerProfile: ServerProfile? {
        let port = localServerSnapshot?.port ?? LocalServerManager.configuredPort()
        let expectedOrigin = "http://127.0.0.1:\(port)"
        return profiles.first { profile in
            profile.endpoints.contains { ep in
                ep.kind == .local || ep.canonicalOrigin == expectedOrigin || ep.isLoopback
            }
        }
    }

    @discardableResult
    func ensureLocalServerProfile() async -> ServerProfile {
        let snap = await LocalServerManager.inspect()
        self.localServerSnapshot = snap
        if let existing = localServerProfile {
            return existing
        }
        let local = ServerProfile(
            id: "local-default",
            name: "本机",
            icon: "💻",
            endpoints: [
                ServerEndpoint(kind: .local, url: snap.url, label: "127.0.0.1:\(snap.port)")
            ]
        )
        profiles.insert(local, at: 0)
        try? await database?.upsertServerProfile(local)
        refreshLegacyImportPlan()
        return local
    }

    func installLocalServer() async {
        guard localServerAction == nil else { return }
        localServerAction = .install
        localServerError = nil
        defer { localServerAction = nil }
        do {
            try await LocalServerManager.installInTerminal()
            let snap = await LocalServerManager.inspect()
            self.localServerSnapshot = snap
            let profile = await ensureLocalServerProfile()
            if snap.needsSetup {
                statuses[profile.id] = .setupRequired
                showLocalSetupSheet = true
            } else {
                await connectServer(profile)
            }
        } catch {
            localServerError = error.localizedDescription
            await refreshLocalServerStatus()
        }
    }

    func setupLocalServerPassword(username: String?, password: String, manualToken: String? = nil) async throws {
        let snap = await LocalServerManager.inspect()
        self.localServerSnapshot = snap
        let token = (manualToken?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { $0.isEmpty ? nil : $0 }
            ?? LocalServerManager.readSetupToken(serverHome: snap.homeDir)
        guard let token, !token.isEmpty else {
            throw LoftAPIError.serverError(
                statusCode: 400,
                message: "未找到本机设置码（\(snap.homeDir)/data/web-setup-token），请手动粘贴服务端启动日志里的设置码"
            )
        }

        let profile = await ensureLocalServerProfile()
        let session = sessionFor(profile: profile)
        let api = LoftAPIClient(
            profileId: profile.id,
            baseURL: snap.url,
            credentialStore: credentialStore,
            session: session
        )
        apiClients[profile.id] = api

        let cleanName = username?.trimmingCharacters(in: .whitespacesAndNewlines)
        try await api.setupFirstAdmin(
            token: token,
            name: (cleanName?.isEmpty == true) ? nil : cleanName,
            password: password
        )

        let deviceName = Host.current().localizedName ?? "Mac"
        _ = try await api.deviceLogin(
            name: (cleanName?.isEmpty == true) ? nil : cleanName,
            password: password,
            deviceName: deviceName,
            platform: "macos",
            deviceId: nil
        )

        await refreshLocalServerStatus()
        await connectServer(profile)
        await refreshLocalAgentHealth(refresh: true)
    }

    func restartLocalServer() async {
        guard localServerAction == nil else { return }
        localServerAction = .restart
        localServerError = nil
        defer { localServerAction = nil }
        do {
            try await LocalServerManager.restartService()
            await refreshLocalServerStatus()
            let profile = await ensureLocalServerProfile()
            await connectServer(profile)
        } catch {
            localServerError = error.localizedDescription
            await refreshLocalServerStatus()
        }
    }

    func stopLocalServer() async {
        guard localServerAction == nil else { return }
        localServerAction = .stop
        localServerError = nil
        defer { localServerAction = nil }
        do {
            try await LocalServerManager.stopService()
            await refreshLocalServerStatus()
        } catch {
            localServerError = error.localizedDescription
            await refreshLocalServerStatus()
        }
    }

    func uninstallLocalServer() async {
        guard localServerAction == nil else { return }
        localServerAction = .uninstall
        localServerError = nil
        defer { localServerAction = nil }
        do {
            try await LocalServerManager.uninstallService()
            await refreshLocalServerStatus()
        } catch {
            localServerError = error.localizedDescription
            await refreshLocalServerStatus()
        }
    }

    func setLocalRunWithDesktopOnly(_ enabled: Bool) {
        localServerError = nil
        do {
            try LocalServerManager.setRunWithDesktopOnly(enabled)
            Task { await refreshLocalServerStatus() }
        } catch {
            localServerError = error.localizedDescription
        }
    }

    func refreshLegacyImportPlan(configURL: URL? = nil) {
        legacyImportPlan = LegacyDesktopImporter.inspect(existingProfiles: profiles, configURL: configURL)
    }

    @discardableResult
    func importLegacyDesktopServers(
        _ candidates: [LegacyServerCandidate],
        syncDesktopOnlyPref: Bool = false,
        configURL: URL? = nil
    ) async -> Int {
        var existingOrigins = Set(profiles.flatMap { $0.endpoints.map(\.canonicalOrigin) })
        var imported: [ServerProfile] = []
        for candidate in candidates {
            guard !existingOrigins.contains(candidate.canonicalOrigin) else { continue }
            var profile = candidate.toServerProfile()
            if profiles.contains(where: { $0.id == profile.id }) {
                profile.id = "legacy_\(UUID().uuidString.prefix(8))"
            }
            existingOrigins.insert(candidate.canonicalOrigin)
            profiles.append(profile)
            try? await database?.upsertServerProfile(profile)
            imported.append(profile)
        }
        if syncDesktopOnlyPref, let legacyPref = legacyImportPlan?.legacyLocalWithDesktop {
            setLocalRunWithDesktopOnly(legacyPref)
        }
        refreshLegacyImportPlan(configURL: configURL)
        for profile in imported {
            await connectServer(profile)
        }
        return imported.count
    }

    func refreshLocalAgentHealth(refresh: Bool = false) async {
        guard let localProfile = localServerProfile,
              let api = apiClients[localProfile.id] else {
            localAgentHealthError = "请先连接本机服务端"
            return
        }
        loadingLocalAgentHealth = true
        localAgentHealthError = nil
        defer { loadingLocalAgentHealth = false }
        do {
            localAgentHealth = try await api.fetchAgentsHealth(refresh: refresh)
        } catch {
            localAgentHealthError = error.localizedDescription
        }
    }

    func openLocalAgentLogin(agentId: String) {
        localAgentHealthError = nil
        do {
            try LocalServerManager.openAgentLoginInTerminal(agentId: agentId)
        } catch {
            localAgentHealthError = error.localizedDescription
        }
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
                    Task { await self.refreshQuota(for: profileId) }
                    if self.usageProfile?.id == profileId {
                        Task { await self.refreshMetrics(for: profileId) }
                    }
                    for tab in self.openTabs where tab.serverProfileId == profileId {
                        switch tab {
                        case .conversation(_, let key):
                            let fullId = "\(profileId)::\(key)"
                            let since = self.lastHubSeqByConv[fullId] ?? 0
                            try? await ws.subscribe(convKey: key, since: since)
                        case .channel(_, let chId):
                            try? await ws.subscribeChannel(channelId: chId)
                            Task { await self.loadSchedule(server: profileId, channel: chId) }
                            let activeTopic = self.channelTopicIdByKey["\(profileId)::ch::\(chId)"]
                            await self.syncChannelDelta(serverProfileId: profileId, channelId: chId, topicId: activeTopic, refreshRecentTail: true)
                        }
                    }
                    await self.flushOutbox(forServerProfileId: profileId)

                case .disconnected(let reason, let revoked, let failedToken):
                    if self.voiceCall.activeServerProfileId == profileId {
                        self.voiceCall.stop()
                    }
                    if revoked {
                        if let api = self.apiClients[profileId], let failedToken {
                            do {
                                _ = try await api.recoverAfterSocketAuthFailure(failedAccessToken: failedToken)
                                // Refresh / rotation succeeded! Reconnect in an INDEPENDENT task so we NEVER cancel our own listener task (fixes P1-02)
                                self.reconnectAttempts[profileId] = 0
                                self.scheduleReconnect(profileId: profileId, immediate: true)
                            } catch LoftAPIError.unauthorized, LoftAPIError.missingCredentials {
                                await api.clearStoredCredentials()
                                self.statuses[profileId] = .authRequired
                            } catch {
                                // Transient network error during refresh: keep credentials and backoff reconnect!
                                self.statuses[profileId] = .error(error.localizedDescription)
                                self.scheduleReconnect(profileId: profileId)
                            }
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
                    self.setConversationBusy(profileId: profileId, convKey: convKey, busy: true)
                    let partial = (self.directStreamPartialByConv[fullId] ?? "") + delta
                    self.directStreamPartialByConv[fullId] = partial
                    let committed = self.directStreamCommittedByConv[fullId] ?? ""
                    let combined = committed.isEmpty ? partial : (partial.isEmpty ? committed : committed + "\n\n" + partial)
                    self.upsertDirectStreamingText(fullId: fullId, convKey: convKey, text: combined)

                case .streamText(let convKey, let text):
                    let fullId = "\(profileId)::\(convKey)"
                    self.liveStatusByConv[fullId] = nil
                    self.setConversationBusy(profileId: profileId, convKey: convKey, busy: true)
                    let prev = self.directStreamCommittedByConv[fullId] ?? ""
                    let nextCommitted = prev.isEmpty ? text : (prev + "\n\n" + text)
                    self.directStreamCommittedByConv[fullId] = nextCommitted
                    self.directStreamPartialByConv[fullId] = ""
                    self.upsertDirectStreamingText(fullId: fullId, convKey: convKey, text: nextCommitted)

                case .streamStep(let convKey, _, let text):
                    let fullId = "\(profileId)::\(convKey)"
                    self.setConversationBusy(profileId: profileId, convKey: convKey, busy: true)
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

                case .streamState(let convKey, let busy):
                    self.setConversationBusy(profileId: profileId, convKey: convKey, busy: busy)
                    if !busy {
                        let fullId = "\(profileId)::\(convKey)"
                        self.liveStatusByConv[fullId] = nil
                    }

                case .streamResult(let convKey, let text, let footer, let anchor, let at, let agent, let model):
                    let fullId = "\(profileId)::\(convKey)"
                    self.liveStatusByConv[fullId] = nil
                    self.setConversationBusy(profileId: profileId, convKey: convKey, busy: false)
                    self.directStreamCommittedByConv.removeValue(forKey: fullId)
                    self.directStreamPartialByConv.removeValue(forKey: fullId)
                    await self.syncConversationDelta(serverProfileId: profileId, convKey: convKey, clearStreaming: true)
                    // Fallback: if sync didn't replace the trailing streaming row, finalize it cleanly in-place.
                    if var list = self.messagesByConv[fullId],
                       let lastIdx = list.indices.last,
                       list[lastIdx].isStreaming {
                        let tail = list[lastIdx]
                        list[lastIdx] = ChatMessage(id: tail.id, convKey: convKey, seq: tail.seq, role: .assistant,
                            agent: agent ?? tail.agent, model: model ?? tail.model, text: tail.text.isEmpty ? text : tail.text,
                            steps: tail.steps, attachments: tail.attachments, footer: footer ?? tail.footer,
                            ts: at ?? tail.ts, anchor: anchor ?? tail.anchor)
                        self.messagesByConv[fullId] = list
                    }

                case .streamError(let convKey, let message):
                    let fullId = "\(profileId)::\(convKey)"
                    self.liveStatusByConv[fullId] = "错误：\(message)"
                    self.setConversationBusy(profileId: profileId, convKey: convKey, busy: false)
                    self.directStreamCommittedByConv.removeValue(forKey: fullId)
                    self.directStreamPartialByConv.removeValue(forKey: fullId)
                    if var list = self.messagesByConv[fullId],
                       let lastIdx = list.indices.last,
                       list[lastIdx].isStreaming {
                        list[lastIdx].isStreaming = false
                        self.messagesByConv[fullId] = list
                    }

                case .streamUser(let convKey):
                    await self.syncConversationDelta(serverProfileId: profileId, convKey: convKey)

                case .queuedUser(let msg):
                    let key = "\(profileId)::\(msg.convKey)"
                    if self.pendingUserRows[key]?.contains(where: { $0.id == msg.id }) != true {
                        self.pendingUserRows[key, default: []].append(PendingUserRow(message: msg))
                    }
                    if let i = self.messagesByConv[key]?.firstIndex(where: { $0.clientMsgId != nil && $0.text == msg.text }) {
                        self.messagesByConv[key]?.remove(at: i)
                    }

                case .queueState(let convKey, let id, let state):
                    let key = "\(profileId)::\(convKey)"
                    if state == "dropped", let i = self.pendingUserRows[key]?.firstIndex(where: { $0.id == id }) {
                        self.pendingUserRows[key]?[i].state = state
                    } else {
                        self.pendingUserRows[key]?.removeAll { $0.id == id }
                    }
                    if state == "started" {
                        self.activeTurnIdByConv[key] = id
                        await self.syncConversationDelta(serverProfileId: profileId, convKey: convKey)
                    } else if let row = self.messagesByConv[key]?.first(where: { $0.id == id }) {
                        await self.resetHistory(server: profileId, key: convKey, from: row.seq)
                    }

                case .historyReset(let convKey):
                    await self.resetHistory(server: profileId, key: convKey, from: 0)

                case .userAnchor(let convKey, let id, let anchor):
                    let key = "\(profileId)::\(convKey)"
                    if let i = self.messagesByConv[key]?.firstIndex(where: { $0.id == id }) {
                        self.messagesByConv[key]?[i].anchor = anchor
                        if let row = self.messagesByConv[key]?[i] {
                            _ = try? await self.database?.upsertMessages([row], serverProfileId: profileId)
                        }
                    } else { await self.syncConversationDelta(serverProfileId: profileId, convKey: convKey) }

                case .conversationUpdated(let info):
                    let fullId = "\(profileId)::\(info.key)"
                    self.sessionInfo[fullId] = info
                    self.scheduledByConv[fullId] = info.scheduled
                    let permission = info.permission
                    let permissionMax = info.permissionMax
                    let plan = permission == nil ? info.plan : (info.plan ?? false)
                    let context = info.context
                    if let idx = self.conversations.firstIndex(where: { $0.id == fullId }) {
                        if let title = info.title { self.conversations[idx].title = title }
                        if let agent = info.agent { self.conversations[idx].agent = agent }
                        if let model = info.runtimeModel ?? info.model { self.conversations[idx].model = model }
                        if let effort = info.runtimeEffort ?? info.effort { self.conversations[idx].effort = effort }
                        if let permission { self.conversations[idx].permission = permission }
                        if let permissionMax { self.conversations[idx].permissionMax = permissionMax }
                        if let plan { self.conversations[idx].plan = plan }
                        if let context { self.conversations[idx].context = context }
                    }
                    if let busy = info.busy {
                        self.setConversationBusy(profileId: profileId, convKey: info.key, busy: busy)
                    }
                    if var meta = self.convMetadataById[fullId] {
                        if let permission { meta.permission = permission }
                        if let permissionMax { meta.permissionMax = permissionMax }
                        if let plan { meta.plan = plan }
                        if let context { meta.context = context }
                        self.convMetadataById[fullId] = meta
                    }

                case .turnUpdated(let convKey, let turnId, let steerId):
                    let fullId = "\(profileId)::\(convKey)"
                    self.steerIds[fullId] = steerId
                    if let turnId, !turnId.isEmpty {
                        self.activeTurnIdByConv[fullId] = turnId
                    } else {
                        self.activeTurnIdByConv.removeValue(forKey: fullId)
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
                    self.setConversationBusy(profileId: profileId, convKey: convKey, busy: busy)
                    self.mergePendingInteractions(profileId: profileId, convKey: convKey, incoming: pending)
                    if reset || !busy {
                        self.pendingUserRows[fullId] = nil
                        self.steerIds[fullId] = nil
                    }
                    if reset {
                        self.directStreamCommittedByConv.removeValue(forKey: fullId)
                        self.directStreamPartialByConv.removeValue(forKey: fullId)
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
                    let msgKey = "\(profileId)::\(channelId)::\(msg.id)"
                    self.channelMessageTopicMap[msgKey] = msg.topicId
                    let buffered = self.pendingChannelDeltas.removeValue(forKey: msgKey)
                    let bucket = self.channelMessageBucketKey(serverProfileId: profileId, channelId: channelId, topicId: msg.topicId)
                    var list = self.channelMessagesById[bucket] ?? []
                    var mergedMsg = msg
                    if let buffered, mergedMsg.text.isEmpty && !buffered.text.isEmpty {
                        mergedMsg.text = buffered.text
                    }
                    if let buffered, mergedMsg.steps.isEmpty && !buffered.steps.isEmpty {
                        mergedMsg.steps = buffered.steps
                    }
                    if let idx = list.firstIndex(where: { $0.id == mergedMsg.id }) {
                        list[idx] = Self.mergeChannelMessage(existing: list[idx], incoming: mergedMsg)
                    } else {
                        list.append(mergedMsg)
                        list.sort { $0.seq < $1.seq }
                    }
                    self.channelMessagesById[bucket] = list
                    self.syncChannelBusy(profileId: profileId, channelId: channelId)

                case .channelDelta(let channelId, let messageId, let botId, let delta, let frameTopicId):
                    // Strict topic binding: NEVER guess current topic for unmapped messages! (fixes P1-05)
                    let msgKey = "\(profileId)::\(channelId)::\(messageId)"
                    let boundTopic: String?
                    if let frameTopicId {
                        let normalized = frameTopicId == "main" ? nil : frameTopicId
                        self.channelMessageTopicMap[msgKey] = normalized
                        boundTopic = normalized
                    } else if self.channelMessageTopicMap.keys.contains(msgKey) {
                        boundTopic = self.channelMessageTopicMap[msgKey] ?? nil
                    } else {
                        // Unknown topic: buffer safely until authoritative ch-msg or sync resolves its topic
                        var pending = self.pendingChannelDeltas[msgKey] ?? (botId: botId, text: "", steps: [])
                        pending.text += delta
                        self.pendingChannelDeltas[msgKey] = pending
                        break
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
                            status: "streaming",
                            topicId: boundTopic,
                            createdAt: Int64(Date().timeIntervalSince1970 * 1000),
                            isStreaming: true
                        ))
                    }
                    self.channelMessagesById[bucket] = list
                    self.syncChannelBusy(profileId: profileId, channelId: channelId)

                case .channelStep(let channelId, let messageId, let botId, let kind, let text, let frameTopicId):
                    let msgKey = "\(profileId)::\(channelId)::\(messageId)"
                    let boundTopic: String?
                    if let frameTopicId {
                        let normalized = frameTopicId == "main" ? nil : frameTopicId
                        self.channelMessageTopicMap[msgKey] = normalized
                        boundTopic = normalized
                    } else if self.channelMessageTopicMap.keys.contains(msgKey) {
                        boundTopic = self.channelMessageTopicMap[msgKey] ?? nil
                    } else {
                        var pending = self.pendingChannelDeltas[msgKey] ?? (botId: botId, text: "", steps: [])
                        pending.steps.append(ChannelMessageStep(kind: kind, text: text))
                        self.pendingChannelDeltas[msgKey] = pending
                        break
                    }
                    let bucket = self.channelMessageBucketKey(serverProfileId: profileId, channelId: channelId, topicId: boundTopic)
                    var list = self.channelMessagesById[bucket] ?? []
                    if let idx = list.firstIndex(where: { $0.id == messageId }) {
                        list[idx].steps.append(ChannelMessageStep(kind: kind, text: text))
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
                            text: "",
                            steps: [ChannelMessageStep(kind: kind, text: text)],
                            status: "streaming",
                            topicId: boundTopic,
                            createdAt: Int64(Date().timeIntervalSince1970 * 1000),
                            isStreaming: true
                        ))
                    }
                    self.channelMessagesById[bucket] = list

                case .channelSchedule(let channelId, let items):
                    self.channelScheduleById["\(profileId)::ch::\(channelId)"] = items
                    self.syncChannelBusy(profileId: profileId, channelId: channelId)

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

    func setConversationBusy(profileId: String, convKey: String, busy: Bool) {
        let fullId = "\(profileId)::\(convKey)"
        if let idx = self.conversations.firstIndex(where: { $0.id == fullId }) {
            self.conversations[idx].busy = busy
        }
        if var bots = self.botsByServer[profileId] {
            var changed = false
            for i in bots.indices {
                var matched = false
                if var threads = bots[i].threads {
                    for j in threads.indices where threads[j].key == convKey {
                        threads[j].busy = busy
                        matched = true
                    }
                    if matched {
                        bots[i].threads = threads
                    }
                }
                if matched || bots[i].allConvKeys.contains(convKey) {
                    let anyThreadBusy = bots[i].threads?.contains(where: { $0.busy == true }) == true
                    let anyConvBusy = bots[i].allConvKeys.contains { key in
                        self.conversations.first(where: { $0.serverProfileId == profileId && $0.key == key })?.busy == true
                    }
                    bots[i].busy = busy ? true : (anyThreadBusy || anyConvBusy)
                    changed = true
                }
            }
            if changed {
                self.botsByServer[profileId] = bots
            }
        }
    }

    func syncChannelBusy(profileId: String, channelId: String) {
        guard var channels = self.channelsByServer[profileId],
              let idx = channels.firstIndex(where: { $0.id == channelId }) else {
            return
        }
        let schedule = self.channelScheduleById["\(profileId)::ch::\(channelId)"] ?? []
        let activeStates: Set<String> = ["running", "streaming", "queued", "waiting"]
        var busyBotIds = Set(schedule.compactMap { item -> String? in
            guard let state = item.state, activeStates.contains(state), let bid = item.botId, !bid.isEmpty else { return nil }
            return bid
        })
        let prefix = "\(profileId)::ch::\(channelId)::"
        var anyStreamingMsg = false
        for (bucket, msgs) in self.channelMessagesById where bucket.hasPrefix(prefix) {
            for m in msgs where m.status == "streaming" || m.status == "waiting" || m.isStreaming == true {
                anyStreamingMsg = true
                if m.authorKind == "bot", !m.authorId.isEmpty {
                    busyBotIds.insert(m.authorId)
                }
            }
        }
        let anyActiveSchedule = schedule.contains { item in
            guard let state = item.state else { return false }
            return activeStates.contains(state)
        }
        channels[idx].busy = anyActiveSchedule || anyStreamingMsg || !busyBotIds.isEmpty
        if var bots = channels[idx].bots {
            for j in bots.indices {
                bots[j].busy = busyBotIds.contains(bots[j].botId)
            }
            channels[idx].bots = bots
        }
        self.channelsByServer[profileId] = channels
    }

    private func upsertDirectStreamingText(fullId: String, convKey: String, text: String) {
        var list = self.messagesByConv[fullId] ?? []
        if let lastIdx = list.indices.last, list[lastIdx].isStreaming {
            list[lastIdx].text = text
        } else {
            list.append(ChatMessage(
                id: "stream_\(UUID().uuidString)",
                convKey: convKey,
                seq: (list.last?.seq ?? 0) + 1,
                role: .assistant,
                text: text,
                ts: Int64(Date().timeIntervalSince1970 * 1000),
                isStreaming: true
            ))
        }
        self.messagesByConv[fullId] = list
    }

    private static func isTerminalChannelStatus(_ status: String?) -> Bool {
        status == "completed" || status == "cancelled" || status == "error"
    }

    /// Merges an incoming server `ChannelMessage` snapshot with the current local copy without ever
    /// clobbering already-streamed `text`/`steps` (e.g. when syncing against a placeholder DB row or
    /// receiving out-of-order WS frames).
    static func mergeChannelMessage(existing: ChannelMessage?, incoming: ChannelMessage) -> ChannelMessage {
        guard let existing else { return incoming }
        let existingTerminal = isTerminalChannelStatus(existing.status)
        let incomingTerminal = isTerminalChannelStatus(incoming.status)

        // Never regress a completed/cancelled/error message back to streaming/waiting/queued.
        if existingTerminal && !incomingTerminal {
            return existing
        }

        if incomingTerminal {
            var finalMsg = incoming
            if finalMsg.steps.isEmpty && !existing.steps.isEmpty {
                finalMsg.steps = existing.steps
            }
            return finalMsg
        }

        // Both are non-terminal (streaming/waiting/queued): preserve whichever copy has more live progress.
        var merged = incoming
        let sameStatus = (incoming.status == existing.status) || (incoming.status == "streaming" && existing.isStreaming == true)
        if sameStatus {
            if existing.text.count > merged.text.count {
                merged.text = existing.text
            }
            if existing.steps.count > merged.steps.count {
                merged.steps = existing.steps
            }
        } else {
            if merged.text.isEmpty && !existing.text.isEmpty {
                merged.text = existing.text
            }
            if merged.steps.isEmpty && !existing.steps.isEmpty {
                merged.steps = existing.steps
            }
        }
        if merged.status == "streaming" {
            merged.isStreaming = true
        }
        return merged
    }

    private func mergePendingInteractions(profileId: String, convKey: String, incoming: [InteractionRecord]) {
        var existing = (pendingInteractionsByServer[profileId] ?? []).filter { $0.convKey != convKey }
        existing.append(contentsOf: incoming.filter { $0.settled == nil })
        pendingInteractionsByServer[profileId] = existing
    }

    /// Paginates through ALL available `hasMore` delta pages without truncating (guarded by strict cursor progress, fixes P1-04).
    func syncConversationDelta(serverProfileId: String, convKey: String, clearStreaming: Bool = false, fromStart: Bool = false) async {
        guard let api = apiClients[serverProfileId] else { return }
        let fullId = "\(serverProfileId)::\(convKey)"
        let generation = historyGeneration[fullId]
        var afterSeq = fromStart ? 0 : (try? await database?.syncedSeq(serverProfileId: serverProfileId, convKey: convKey)) ?? 0
        var anyUpdated = false

        while true {
            guard let delta = try? await api.fetchSyncDelta(convKey: convKey, afterSeq: afterSeq, limit: 200) else {
                break
            }
            guard generation == historyGeneration[fullId], apiClients[serverProfileId] === api else { return }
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
                    ts: dto.ts, anchor: dto.anchor, segment: dto.segment ?? false
                )
            }
            let previousSeq = afterSeq
            if !mapped.isEmpty {
                let maxSeq = (try? await database?.upsertMessages(mapped, serverProfileId: serverProfileId)) ?? afterSeq
                afterSeq = max(afterSeq, maxSeq)
                anyUpdated = true
            }
            if !delta.hasMore || mapped.isEmpty || afterSeq <= previousSeq {
                break
            }
        }

        if anyUpdated,
           let db = database,
           var merged = try? await db.listMessages(serverProfileId: serverProfileId, convKey: convKey),
           generation == historyGeneration[fullId] {
            if !clearStreaming,
               let liveTail = messagesByConv[fullId]?.last,
               liveTail.isStreaming {
                // Keep in-flight streaming assistant output unless DB already persisted a newer assistant reply.
                let dbAlreadyFinished = merged.last.map { $0.role == .assistant && $0.ts >= liveTail.ts } ?? false
                if !dbAlreadyFinished {
                    merged.append(liveTail)
                }
            }
            messagesByConv[fullId] = merged
        }
    }

    /// Paginates through ALL available `hasMore` channel delta pages with explicit topic isolation.
    /// Rewinds cursor before any unfinished/streaming messages (or recent tail on reconnect) so in-place server updates
    /// to existing `seq` rows are faithfully restored without wiping live streamed text/steps (fixes P1-04 & P1-05).
    func syncChannelDelta(serverProfileId: String, channelId: String, topicId: String? = nil, refreshRecentTail: Bool = false) async {
        guard let api = apiClients[serverProfileId] else { return }
        let bucket = channelMessageBucketKey(serverProfileId: serverProfileId, channelId: channelId, topicId: topicId)
        let existingList = channelMessagesById[bucket] ?? []
        let lastSeq = existingList.last?.seq ?? 0
        if lastSeq == 0 {
            if let page = try? await api.fetchChannelMessagesPage(channelId: channelId, topicId: topicId, beforeSeq: nil, limit: 60) {
                var current = channelMessagesById[bucket] ?? []
                for m in page.messages {
                    let msgKey = "\(serverProfileId)::\(channelId)::\(m.id)"
                    channelMessageTopicMap[msgKey] = m.topicId
                    var incoming = m
                    if let buffered = pendingChannelDeltas.removeValue(forKey: msgKey) {
                        if incoming.text.isEmpty && !buffered.text.isEmpty { incoming.text = buffered.text }
                        if incoming.steps.isEmpty && !buffered.steps.isEmpty { incoming.steps = buffered.steps }
                    }
                    if let idx = current.firstIndex(where: { $0.id == incoming.id }) {
                        current[idx] = Self.mergeChannelMessage(existing: current[idx], incoming: incoming)
                    } else {
                        current.append(incoming)
                    }
                }
                current.sort { $0.seq < $1.seq }
                channelMessagesById[bucket] = current
                channelHasMoreById[bucket] = page.hasMore
                syncChannelBusy(profileId: serverProfileId, channelId: channelId)
                return
            }
        }

        // Rewind cursor before the oldest streaming message (and tail window on reconnect) to recover in-place updates
        var afterSeq = lastSeq
        if let oldestStreamingSeq = existingList.first(where: { $0.isStreaming == true || $0.status == "streaming" })?.seq {
            afterSeq = min(afterSeq, max(0, oldestStreamingSeq - 1))
        }
        if refreshRecentTail {
            afterSeq = min(afterSeq, max(0, lastSeq - 20))
        }

        while true {
            guard let delta = try? await api.fetchChannelDelta(channelId: channelId, afterSeq: afterSeq, topicId: topicId, limit: 200) else {
                break
            }
            let previousSeq = afterSeq
            // Re-read latest in-memory list AFTER the async HTTP call so WS ch-delta/ch-step frames
            // received while fetching are NEVER clobbered by a stale pre-await snapshot.
            var list = channelMessagesById[bucket] ?? []
            for msg in delta.messages {
                let msgKey = "\(serverProfileId)::\(channelId)::\(msg.id)"
                channelMessageTopicMap[msgKey] = msg.topicId
                var incoming = msg
                if let buffered = pendingChannelDeltas.removeValue(forKey: msgKey) {
                    if incoming.text.isEmpty && !buffered.text.isEmpty { incoming.text = buffered.text }
                    if incoming.steps.isEmpty && !buffered.steps.isEmpty { incoming.steps = buffered.steps }
                }
                if let idx = list.firstIndex(where: { $0.id == incoming.id }) {
                    list[idx] = Self.mergeChannelMessage(existing: list[idx], incoming: incoming)
                } else {
                    list.append(incoming)
                }
                afterSeq = max(afterSeq, msg.seq)
            }
            list.sort { $0.seq < $1.seq }
            channelMessagesById[bucket] = list
            if !delta.hasMore || delta.messages.isEmpty || afterSeq <= previousSeq {
                break
            }
        }
        syncChannelBusy(profileId: serverProfileId, channelId: channelId)
    }

    // Coalesce overlapping sends and reconnects without uploading a local file twice.
    private var flushingProfiles: Set<String> = []
    private var flushRequested: Set<String> = []

    func flushOutbox(forServerProfileId profileId: String) async {
        guard flushingProfiles.insert(profileId).inserted else {
            flushRequested.insert(profileId)
            return
        }
        defer { flushingProfiles.remove(profileId) }
        repeat {
            await flushPendingBatch(profileId)
        } while flushRequested.remove(profileId) != nil
    }

    private func flushPendingBatch(_ profileId: String) async {
        guard let db = database else { return }
        guard let entries = try? await db.pendingOutbox(serverProfileId: profileId), !entries.isEmpty else { return }
        for entry in entries {
            // Protect against double-triggering after 24h backend idempotency window expires (fixes P1-03)
            if entry.isPastIdempotencyWindow {
                try? await db.markOutboxAttempt(clientMsgId: entry.clientMsgId, error: "已超过 24 小时幂等期，请手动确认是否重发")
                continue
            }

            let expectedCount = entry.expectedAttachmentCount
            // If any attachment is offline-staged (missing uploadId), upload missing ones FIRST and require ALL attachments
            var currentUploadIds = entry.uploadIds
            if expectedCount > 0 && currentUploadIds.count < expectedCount {
                guard let reuploaded = await recoverAllAttachments(for: entry, profileId: profileId, db: db) else {
                    try? await db.markOutboxAttempt(
                        clientMsgId: entry.clientMsgId,
                        error: "附件缺失或无法上传（需 \(expectedCount) 个），已暂停发送以防少发附件"
                    )
                    continue
                }
                currentUploadIds = reuploaded
            }

            do {
                try await deliverOutboxEntry(entry, profileId: profileId, uploadIds: currentUploadIds)
                for path in entry.allLocalFilePaths {
                    Self.removeManagedStagingFileIfOwned(path)
                }
                try await db.removeOutbox(clientMsgId: entry.clientMsgId)
            } catch {
                // If send failed and entry has attachments, attempt FULL re-upload; NEVER send partial attachments! (fixes P1-03)
                if expectedCount > 0 {
                    if let reuploaded = await recoverAllAttachments(for: entry, profileId: profileId, db: db) {
                        do {
                            try await deliverOutboxEntry(entry, profileId: profileId, uploadIds: reuploaded)
                            for path in entry.allLocalFilePaths {
                                Self.removeManagedStagingFileIfOwned(path)
                            }
                            try await db.removeOutbox(clientMsgId: entry.clientMsgId)
                            continue
                        } catch {
                            try? await db.markOutboxAttempt(clientMsgId: entry.clientMsgId, error: error.localizedDescription)
                            continue
                        }
                    } else {
                        try? await db.markOutboxAttempt(
                            clientMsgId: entry.clientMsgId,
                            error: "部分附件副本缺失或重传失败（需 \(expectedCount) 个），已暂停发送以防少发附件"
                        )
                        continue
                    }
                }
                try? await db.markOutboxAttempt(clientMsgId: entry.clientMsgId, error: error.localizedDescription)
                continue
            }
        }
        await reloadOutbox()
    }

    /// Re-uploads ALL required attachments for an outbox entry. Returns `nil` unless ALL `expectedAttachmentCount` succeed (fixes P1-03).
    private func recoverAllAttachments(for entry: OutboxEntry, profileId: String, db: LoftDatabase) async -> [String]? {
        guard let api = apiClients[profileId] else { return nil }
        let expectedCount = entry.expectedAttachmentCount
        guard expectedCount > 0 else { return [] }

        let specs: [OutboxAttachment]
        if !entry.attachments.isEmpty {
            specs = entry.attachments
        } else {
            guard entry.localFilePaths.count == expectedCount else { return nil }
            specs = entry.localFilePaths.map { path in
                OutboxAttachment(uploadId: nil, localPath: path, filename: URL(fileURLWithPath: path).lastPathComponent, mimeType: nil)
            }
        }
        guard specs.count == expectedCount else { return nil }

        var updatedSpecs: [OutboxAttachment] = []
        var uploadIds: [String] = []
        for spec in specs {
            // Server-side library picks have an upload ID but no local copy.
            if spec.localPath == nil, let existing = spec.uploadId, !existing.isEmpty {
                uploadIds.append(existing)
                updatedSpecs.append(spec)
                continue
            }
            guard let path = spec.localPath,
                  !path.isEmpty,
                  let data = try? Data(contentsOf: URL(fileURLWithPath: path)) else {
                return nil
            }
            let mime = spec.mimeType ?? "application/octet-stream"
            do {
                let res = entry.kind == .conv
                    ? try await api.uploadConversationAttachment(convKey: entry.convKey, data: data, filename: spec.filename, mimeType: mime)
                    : try await api.uploadChannelAttachment(channelId: entry.convKey, data: data, filename: spec.filename, mimeType: mime)
                uploadIds.append(res.id)
                updatedSpecs.append(OutboxAttachment(uploadId: res.id, localPath: path, filename: spec.filename, mimeType: spec.mimeType))
            } catch {
                return nil
            }
        }

        guard uploadIds.count == expectedCount else { return nil }
        try? await db.updateOutboxAttachments(clientMsgId: entry.clientMsgId, uploadIds: uploadIds, attachments: updatedSpecs)
        return uploadIds
    }

    private func deliverOutboxEntry(_ entry: OutboxEntry, profileId: String, uploadIds: [String]) async throws {
        // Double-check invariant: never transmit fewer uploadIds than expectedAttachmentCount
        if entry.expectedAttachmentCount > 0 && uploadIds.count != entry.expectedAttachmentCount {
            throw LoftWSError.serverRejected("附件不完整（需 \(entry.expectedAttachmentCount) 个，实际 \(uploadIds.count) 个）")
        }
        switch entry.kind {
        case .conv:
            guard let ws = wsClients[profileId] else { throw LoftWSError.notConnected }
            try await ws.sendMessage(
                convKey: entry.convKey,
                text: entry.text,
                clientMsgId: entry.clientMsgId,
                uploads: uploadIds
            )
        case .channel:
            guard let api = apiClients[profileId] else { throw LoftWSError.notConnected }
            try await api.sendChannelMessage(
                channelId: entry.convKey,
                text: entry.text,
                clientMsgId: entry.clientMsgId,
                topicId: entry.topicId,
                targetBotIds: entry.targetBotIds,
                uploads: uploadIds,
                replyToId: entry.replyToId,
                quoteText: entry.quoteText
            )
        }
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

    func fetchWorkspaceFileData(conv: ConversationSummary, path: String) async throws -> Data {
        guard let api = apiClients[conv.serverProfileId] else { throw LoftAPIError.missingCredentials }
        let encodedKey = LoftURLBuilder.encodeSegment(conv.key)
        let encodedPath = path.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? path
        return try await api.downloadFileData(path: "/api/conversations/\(encodedKey)/workspace-file?path=\(encodedPath)")
    }

    func saveWorkspaceText(conv: ConversationSummary, path: String, content: String, baseHash: String?, force: Bool = false) async throws -> WorkspaceSaveResponse {
        guard let api = apiClients[conv.serverProfileId] else { throw LoftAPIError.missingCredentials }
        return try await api.saveWorkspaceText(convKey: conv.key, path: path, content: content, baseHash: baseHash, force: force)
    }

    func createWorkspaceEntry(conv: ConversationSummary, dir: String, name: String, type: String) async throws {
        guard let api = apiClients[conv.serverProfileId] else { throw LoftAPIError.missingCredentials }
        _ = try await api.createWorkspaceEntry(convKey: conv.key, dir: dir, name: name, type: type)
    }

    func renameWorkspaceEntry(conv: ConversationSummary, path: String, name: String) async throws {
        guard let api = apiClients[conv.serverProfileId] else { throw LoftAPIError.missingCredentials }
        try await api.renameWorkspaceEntry(convKey: conv.key, path: path, name: name)
    }

    func deleteWorkspaceEntry(conv: ConversationSummary, path: String) async throws {
        guard let api = apiClients[conv.serverProfileId] else { throw LoftAPIError.missingCredentials }
        try await api.deleteWorkspaceEntry(convKey: conv.key, path: path)
    }

    // MARK: - Channel & Bot Knowledge + Rollover

    func fetchChannelDetailKnowledge(serverProfileId: String, channelId: String) async throws -> ChannelDetailKnowledgeDTO {
        guard let api = apiClients[serverProfileId] else { throw LoftAPIError.missingCredentials }
        return try await api.fetchChannelDetailKnowledge(channelId: channelId)
    }

    func updateChannelNotebook(serverProfileId: String, channelId: String, content: String) async throws -> ChannelNotebookResponse {
        guard let api = apiClients[serverProfileId] else { throw LoftAPIError.missingCredentials }
        return try await api.updateChannelNotebook(channelId: channelId, content: content)
    }

    func fetchChannelMemories(serverProfileId: String, channelId: String) async throws -> [MemoryItemDTO] {
        guard let api = apiClients[serverProfileId] else { throw LoftAPIError.missingCredentials }
        return try await api.fetchChannelMemories(channelId: channelId).memories
    }

    func addChannelMemory(serverProfileId: String, channelId: String, text: String, tier: String) async throws -> [MemoryItemDTO] {
        guard let api = apiClients[serverProfileId] else { throw LoftAPIError.missingCredentials }
        return try await api.addChannelMemory(channelId: channelId, text: text, tier: tier).memories
    }

    func deleteChannelMemory(serverProfileId: String, channelId: String, memoryId: String) async throws {
        guard let api = apiClients[serverProfileId] else { throw LoftAPIError.missingCredentials }
        try await api.deleteChannelMemory(channelId: channelId, memoryId: memoryId)
    }

    func fetchBotNotebook(serverProfileId: String, botId: String) async throws -> BotNotebookResponse {
        guard let api = apiClients[serverProfileId] else { throw LoftAPIError.missingCredentials }
        return try await api.fetchBotNotebook(botId: botId)
    }

    func updateBotNotebook(serverProfileId: String, botId: String, content: String, rev: Int?) async throws -> BotNotebookResponse {
        guard let api = apiClients[serverProfileId] else { throw LoftAPIError.missingCredentials }
        return try await api.updateBotNotebook(botId: botId, content: content, rev: rev)
    }

    func fetchBotMemories(serverProfileId: String, botId: String) async throws -> [MemoryItemDTO] {
        guard let api = apiClients[serverProfileId] else { throw LoftAPIError.missingCredentials }
        return try await api.fetchBotMemories(botId: botId).items
    }

    func addBotMemory(serverProfileId: String, botId: String, text: String, tier: String) async throws {
        guard let api = apiClients[serverProfileId] else { throw LoftAPIError.missingCredentials }
        try await api.addBotMemory(botId: botId, text: text, tier: tier)
    }

    func deleteBotMemory(serverProfileId: String, botId: String, memoryId: String) async throws {
        guard let api = apiClients[serverProfileId] else { throw LoftAPIError.missingCredentials }
        try await api.deleteBotMemory(botId: botId, memoryId: memoryId)
    }

    func rolloverBotConversation(serverProfileId: String, botId: String, convKey: String) async throws -> BotRolloverResponse {
        guard let api = apiClients[serverProfileId] else { throw LoftAPIError.missingCredentials }
        return try await api.rolloverBotConversation(botId: botId, convKey: convKey)
    }

    // MARK: - Offline Full-Text Search & Remote Desktop

    func searchOfflineMessages(query: String, limit: Int = 20) async -> [OfflineSearchHit] {
        guard let db = database else { return [] }
        return (try? await db.searchMessages(query: query, serverProfileId: selectedServerFilterId, limit: limit)) ?? []
    }

    func prepareDesktopSession(serverProfileId: String, mode: String = "vnc") async throws -> DesktopSessionResponse {
        guard let api = apiClients[serverProfileId] else { throw LoftAPIError.missingCredentials }
        return try await api.prepareDesktopSession(mode: mode)
    }

    func fetchDesktopScreens(serverProfileId: String) async throws -> [DesktopScreenDTO] {
        guard let api = apiClients[serverProfileId] else { throw LoftAPIError.missingCredentials }
        return try await api.fetchDesktopScreens().screens
    }

    func makeDesktopClient(serverProfileId: String) -> LoftDesktopClient? {
        guard let api = apiClients[serverProfileId],
              let profile = profiles.first(where: { $0.id == serverProfileId }) else {
            return nil
        }
        return LoftDesktopClient(apiClient: api, session: sessionFor(profile: profile))
    }

    func createAndOpenBot(
        serverProfileId: String,
        name: String,
        engine: String,
        description: String,
        soul: String
    ) async throws {
        guard let api = apiClients[serverProfileId] else { throw LoftAPIError.missingCredentials }
        let bot = try await api.createBot(name: name, engine: engine, description: description, soul: soul)
        await refreshBootstrap(for: serverProfileId)
        if let key = bot.primaryConvKey {
            await openConversation(serverProfileId: serverProfileId, convKey: key)
        }
    }

    func createAndOpenChannel(
        serverProfileId: String,
        name: String,
        botIds: [String],
        leadBotId: String?,
        instructions: String,
        icon: String
    ) async throws {
        guard let api = apiClients[serverProfileId] else { throw LoftAPIError.missingCredentials }
        let ch = try await api.createChannel(
            name: name,
            botIds: botIds,
            leadBotId: leadBotId,
            instructions: instructions,
            icon: icon
        )
        await refreshBootstrap(for: serverProfileId)
        await openChannel(serverProfileId: serverProfileId, channelId: ch.id)
    }

    /// Evicts in-memory message caches for non-open tabs to minimize menu-bar idle RAM (data stays safely in SQLite).
    @discardableResult
    func trimMemoryForBackgroundWindow() -> Int {
        let openConvIds = Set(openTabs.compactMap { tab -> String? in
            if case .conversation(let srv, let key) = tab { return "\(srv)::\(key)" }
            return nil
        })
        let openChannelPrefixes = Set(openTabs.compactMap { tab -> String? in
            if case .channel(let srv, let chId) = tab { return "\(srv)::ch::\(chId)::" }
            return nil
        })

        let beforeCount = messagesByConv.count + channelMessagesById.count
        messagesByConv = messagesByConv.filter { openConvIds.contains($0.key) }
        channelMessagesById = channelMessagesById.filter { key, _ in
            openChannelPrefixes.contains { key.hasPrefix($0) }
        }
        modelsByConv = modelsByConv.filter { openConvIds.contains($0.key) }
        let afterCount = messagesByConv.count + channelMessagesById.count
        return max(0, beforeCount - afterCount)
    }

    /// Removes orphaned files inside our managed staging directory that are no longer referenced by any active upload or outbox entry.
    func cleanOrphanStagingFiles() async -> Int {
        guard let root = Self.stagingRootDirectory(),
              let enumerator = FileManager.default.enumerator(at: root, includingPropertiesForKeys: [.isRegularFileKey]) else {
            return 0
        }
        var referenced = Set<String>()
        for uploads in stagedUploadsByConv.values {
            for u in uploads {
                if let p = u.localPath {
                    referenced.insert(URL(fileURLWithPath: p).standardizedFileURL.path)
                }
            }
        }
        if let db = database, let queued = try? await db.pendingOutbox() {
            for entry in queued {
                for p in entry.allLocalFilePaths {
                    referenced.insert(URL(fileURLWithPath: p).standardizedFileURL.path)
                }
            }
        }
        var removed = 0
        let allFiles = enumerator.allObjects.compactMap { $0 as? URL }
        for fileURL in allFiles {
            guard (try? fileURL.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true else { continue }
            let stdPath = fileURL.standardizedFileURL.path
            if !referenced.contains(stdPath) {
                if (try? FileManager.default.removeItem(at: fileURL)) != nil {
                    removed += 1
                }
            }
        }
        return removed
    }

    func sampleResourceMetrics() -> AppResourceMetrics {
        AppResourceMetrics.sample(dbURL: try? Self.defaultDatabaseURL(), stagingURL: Self.stagingRootDirectory())
    }

    // MARK: - Repo Search, Quick Ask, Channel Context & Admin Center

    func searchRepo(conv: ConversationSummary, query: String, mode: String = "content") async throws -> RepoSearchResponse {
        guard let api = apiClients[conv.serverProfileId] else { throw LoftAPIError.missingCredentials }
        return try await api.searchRepo(convKey: conv.key, query: query, mode: mode)
    }

    func quickAskStream(
        serverProfileId: String,
        selectedText: String,
        question: String,
        history: [QuickAskHistoryItem] = [],
        convKey: String? = nil,
        channelId: String? = nil
    ) async throws -> AsyncThrowingStream<QuickAskEvent, Error> {
        guard let api = apiClients[serverProfileId] else { throw LoftAPIError.missingCredentials }
        return await api.quickAskStream(
            selectedText: selectedText,
            question: question,
            history: history,
            convKey: convKey,
            channelId: channelId
        )
    }

    func openQuickAsk(withSeed text: String = "") {
        quickAskSeedText = text
        showQuickAskSheet = true
    }

    func resetChannel(serverProfileId: String, channelId: String) async {
        guard let api = apiClients[serverProfileId] else { return }
        do {
            try await api.resetChannel(channelId: channelId)
            await syncChannelDelta(serverProfileId: serverProfileId, channelId: channelId, topicId: channelTopicIdByKey["\(serverProfileId)::ch::\(channelId)"])
        } catch {
            lastActionError = "插入新对话分隔线失败：\(error.localizedDescription)"
        }
    }

    func compactChannel(serverProfileId: String, channelId: String) async {
        guard let api = apiClients[serverProfileId] else { return }
        do {
            try await api.compactChannel(channelId: channelId)
            await syncChannelDelta(serverProfileId: serverProfileId, channelId: channelId, topicId: channelTopicIdByKey["\(serverProfileId)::ch::\(channelId)"])
        } catch {
            lastActionError = "压缩群组上下文失败：\(error.localizedDescription)"
        }
    }

    func updateBot(
        serverProfileId: String,
        botId: String,
        name: String? = nil,
        description: String? = nil,
        soul: String? = nil,
        engine: String? = nil,
        cwd: String? = nil
    ) async throws -> BotSummary {
        guard let api = apiClients[serverProfileId] else { throw LoftAPIError.missingCredentials }
        let updated = try await api.updateBot(id: botId, name: name, description: description, soul: soul, engine: engine, cwd: cwd)
        await refreshBootstrap(for: serverProfileId)
        return updated
    }

    func deleteBot(serverProfileId: String, botId: String) async throws {
        guard let api = apiClients[serverProfileId] else { throw LoftAPIError.missingCredentials }
        try await api.deleteBot(id: botId)
        await refreshBootstrap(for: serverProfileId)
    }

    func fetchSkills(serverProfileId: String) async throws -> SkillsListResponse {
        guard let api = apiClients[serverProfileId] else { throw LoftAPIError.missingCredentials }
        return try await api.fetchSkills()
    }

    func setSkillEnabled(serverProfileId: String, skillId: String, on: Bool) async throws -> SkillItemDTO {
        guard let api = apiClients[serverProfileId] else { throw LoftAPIError.missingCredentials }
        return try await api.setSkillEnabled(id: skillId, on: on)
    }

    func installSkill(serverProfileId: String, skillId: String, on: Bool) async throws -> SkillItemDTO {
        guard let api = apiClients[serverProfileId] else { throw LoftAPIError.missingCredentials }
        return try await api.installSkill(id: skillId, on: on)
    }

    func deleteSkill(serverProfileId: String, skillId: String) async throws {
        guard let api = apiClients[serverProfileId] else { throw LoftAPIError.missingCredentials }
        try await api.deleteSkill(id: skillId)
    }

    func fetchMcpServers(serverProfileId: String) async throws -> McpListResponse {
        guard let api = apiClients[serverProfileId] else { throw LoftAPIError.missingCredentials }
        return try await api.fetchMcpServers()
    }

    func createMcpServer(serverProfileId: String, name: String, type: String, url: String, description: String) async throws -> McpServerDTO {
        guard let api = apiClients[serverProfileId] else { throw LoftAPIError.missingCredentials }
        return try await api.createMcpServer(name: name, type: type, url: url, description: description)
    }

    func deleteMcpServer(serverProfileId: String, mcpId: String) async throws {
        guard let api = apiClients[serverProfileId] else { throw LoftAPIError.missingCredentials }
        try await api.deleteMcpServer(id: mcpId)
    }

    func fetchSystemMetrics(serverProfileId: String) async throws -> SystemMetricsDTO {
        guard let api = apiClients[serverProfileId] else { throw LoftAPIError.missingCredentials }
        return try await api.fetchSystemMetrics()
    }

    func fetchServerVersion(serverProfileId: String, refresh: Bool) async throws -> ServerVersionInfoDTO {
        guard let api = apiClients[serverProfileId] else { throw LoftAPIError.missingCredentials }
        return try await api.fetchServerVersion(refresh: refresh)
    }

    func triggerServerUpgrade(serverProfileId: String) async throws -> ServerUpgradeStatusDTO {
        guard let api = apiClients[serverProfileId] else { throw LoftAPIError.missingCredentials }
        return try await api.triggerServerUpgrade()
    }

    // MARK: - Library, Users, Channel Bindings, Rewind & Scheduled Send

    func fetchLibrary(
        serverProfileId: String,
        kind: String? = nil,
        query: String = "",
        beforeAt: Int64? = nil,
        beforeId: String? = nil
    ) async throws -> LibraryListResponse {
        guard let api = apiClients[serverProfileId] else { throw LoftAPIError.missingCredentials }
        return try await api.fetchLibrary(kind: kind, query: query, beforeAt: beforeAt, beforeId: beforeId)
    }

    func deleteLibraryFiles(serverProfileId: String, ids: [String]) async throws -> LibraryDeleteResponse {
        guard let api = apiClients[serverProfileId] else { throw LoftAPIError.missingCredentials }
        return try await api.deleteLibraryFiles(ids: ids)
    }

    func attachLibraryFiles(conv: ConversationSummary, fileIds: [String]) async throws {
        guard let api = apiClients[conv.serverProfileId] else { throw LoftAPIError.missingCredentials }
        let uploads = try await api.attachLibraryFiles(convKey: conv.key, ids: fileIds)
        var existing = stagedUploadsByConv[conv.id] ?? []
        for u in uploads {
            existing.append(StagedUpload(id: u.id, name: u.name, kind: u.kind, size: u.size))
        }
        stagedUploadsByConv[conv.id] = existing
    }

    func downloadAuthorizedFile(serverProfileId: String, path: String) async throws -> Data {
        guard let api = apiClients[serverProfileId] else { throw LoftAPIError.missingCredentials }
        return try await api.downloadFileData(path: path)
    }

    func fetchUsers(serverProfileId: String) async throws -> UsersListResponse {
        guard let api = apiClients[serverProfileId] else { throw LoftAPIError.missingCredentials }
        return try await api.fetchUsers()
    }

    func createUser(serverProfileId: String, name: String, password: String, role: String) async throws -> UserAccountDTO {
        guard let api = apiClients[serverProfileId] else { throw LoftAPIError.missingCredentials }
        return try await api.createUser(name: name, password: password, role: role)
    }

    func updateUser(serverProfileId: String, userId: String, role: String? = nil, disabled: Bool? = nil, password: String? = nil) async throws -> UserAccountDTO {
        guard let api = apiClients[serverProfileId] else { throw LoftAPIError.missingCredentials }
        return try await api.updateUser(id: userId, role: role, disabled: disabled, password: password)
    }

    func deleteUser(serverProfileId: String, userId: String) async throws {
        guard let api = apiClients[serverProfileId] else { throw LoftAPIError.missingCredentials }
        try await api.deleteUser(id: userId)
    }

    func changePassword(serverProfileId: String, current: String, next: String) async throws {
        guard let api = apiClients[serverProfileId] else { throw LoftAPIError.missingCredentials }
        try await api.changePassword(current: current, next: next)
    }

    func fetchFeishuAccount(serverProfileId: String) async throws -> FeishuAccountResponse {
        guard let api = apiClients[serverProfileId] else { throw LoftAPIError.missingCredentials }
        return try await api.fetchFeishuAccount()
    }

    func createFeishuLinkCode(serverProfileId: String) async throws -> FeishuLinkCodeResponse {
        guard let api = apiClients[serverProfileId] else { throw LoftAPIError.missingCredentials }
        return try await api.createFeishuLinkCode()
    }

    func unlinkFeishu(serverProfileId: String, botId: String, openId: String) async throws -> FeishuAccountResponse {
        guard let api = apiClients[serverProfileId] else { throw LoftAPIError.missingCredentials }
        return try await api.unlinkFeishu(botId: botId, openId: openId)
    }

    func fetchWeixinAccount(serverProfileId: String) async throws -> WeixinAccountResponse {
        guard let api = apiClients[serverProfileId] else { throw LoftAPIError.missingCredentials }
        return try await api.fetchWeixinAccount()
    }

    func unlinkWeixin(serverProfileId: String) async throws -> WeixinAccountResponse {
        guard let api = apiClients[serverProfileId] else { throw LoftAPIError.missingCredentials }
        return try await api.unlinkWeixin()
    }

    func resetHistory(server: String, key: String, from seq: Int64) async {
        let id = "\(server)::\(key)"
        historyGeneration[id, default: 0] += 1
        if seq == 0 {
            pendingUserRows[id] = nil
            steerIds[id] = nil
            directStreamCommittedByConv[id] = nil
            directStreamPartialByConv[id] = nil
        }
        messagesByConv[id]?.removeAll { $0.seq >= seq && ($0.isStreaming == false || seq == 0) }
        do { try await database?.truncateHistory(serverProfileId: server, convKey: key, from: seq) }
        catch { lastActionError = error.localizedDescription; return }
        await syncConversationDelta(serverProfileId: server, convKey: key)
    }

    func steerQueued(_ conv: ConversationSummary, text: String, steerId: String) async throws {
        guard let ws = wsClients[conv.serverProfileId], steerIds[conv.id] == steerId else { throw LoftAPIError.conflict("原任务已结束") }
        try await ws.steer(convKey: conv.key, text: text, steerId: steerId)
    }

    func scheduleMessage(conv: ConversationSummary, text: String, at: Date) async throws {
        guard let api = apiClients[conv.serverProfileId] else { throw LoftAPIError.missingCredentials }
        let atMs = Int64(at.timeIntervalSince1970 * 1000)
        let list = try await api.scheduleMessage(convKey: conv.key, text: text, atMs: atMs)
        scheduledByConv[conv.id] = list
    }

    func cancelScheduledMessage(conv: ConversationSummary, scheduledId: String) async {
        guard let api = apiClients[conv.serverProfileId] else { return }
        do {
            let list = try await api.cancelScheduledMessage(convKey: conv.key, scheduledId: scheduledId)
            scheduledByConv[conv.id] = list
        } catch {
            lastActionError = "取消定时消息失败：\(error.localizedDescription)"
        }
    }

    /// Active URLSession count (internal for lifecycle regression tests).
    var activeSessionCount: Int { sessionsByServer.count }

    /// Reuses a single isolated URLSession (private ephemeral cookie jar!) & TOFUTrustDelegate per server profile (fixes P0-01).
    func sessionFor(profile: ServerProfile) -> URLSession {
        if let existing = sessionsByServer[profile.id] {
            if let delegate = trustDelegatesByServer[profile.id] {
                for (host, fp) in profile.trustedTLSCertFingerprints {
                    delegate.updatePinnedFingerprint(fp, forHost: host)
                }
            }
            return existing
        }
        let delegate = TOFUTrustDelegate(pinnedHostFingerprints: profile.trustedTLSCertFingerprints)
        trustDelegatesByServer[profile.id] = delegate
        let config = URLSessionConfiguration.ephemeral
        config.waitsForConnectivity = false
        restoreGatewayCookies(forProfileId: profile.id, into: config.httpCookieStorage)
        let session = URLSession(configuration: config, delegate: delegate, delegateQueue: nil)
        sessionsByServer[profile.id] = session
        return session
    }

    static func stagingRootDirectory() -> URL? {
        guard let base = try? FileManager.default.url(
            for: .applicationSupportDirectory,
            in: .userDomainMask,
            appropriateFor: nil,
            create: true
        ) else { return nil }
        return base.appendingPathComponent("AgentLoftMac/staging", isDirectory: true)
    }

    private static func persistStagingCopy(serverProfileId: String, data: Data, filename: String) -> String? {
        guard let root = stagingRootDirectory() else { return nil }
        let safeSrv = serverProfileId.replacingOccurrences(of: "/", with: "_")
        let dir = root.appendingPathComponent(safeSrv, isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let safeName = "\(UUID().uuidString)-\(filename.replacingOccurrences(of: "/", with: "_"))"
        let dest = dir.appendingPathComponent(safeName)
        do {
            try data.write(to: dest, options: .atomic)
            return dest.path
        } catch {
            return nil
        }
    }

    private static func removeManagedStagingFileIfOwned(_ path: String) {
        guard let root = stagingRootDirectory() else { return }
        let stdRoot = root.standardizedFileURL.path
        let stdTarget = URL(fileURLWithPath: path).standardizedFileURL.path
        guard stdTarget.hasPrefix(stdRoot + "/") else { return }
        try? FileManager.default.removeItem(atPath: stdTarget)
    }

    private static func removeServerStagingDirectory(serverProfileId: String) {
        guard let root = stagingRootDirectory() else { return }
        let safeSrv = serverProfileId.replacingOccurrences(of: "/", with: "_")
        let dir = root.appendingPathComponent(safeSrv, isDirectory: true)
        try? FileManager.default.removeItem(at: dir)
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
