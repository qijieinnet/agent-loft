import AppKit
import Combine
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

struct LoftTLSUntrustedError: Error, LocalizedError, Equatable {
    let host: String
    let fingerprint: String
    let kind: TOFUTrustDelegate.ObservedTLSIssueKind

    init(host: String, fingerprint: String, kind: TOFUTrustDelegate.ObservedTLSIssueKind = .untrustedCertificate) {
        self.host = host
        self.fingerprint = fingerprint
        self.kind = kind
    }

    var errorDescription: String? {
        switch kind {
        case .untrustedCertificate:
            return "证书尚未受信任（\(host)），请确认指纹：\(fingerprint.prefix(16))…"
        case .pinnedFingerprintMismatch:
            return "服务器证书指纹已变更（\(host)），请核对新指纹：\(fingerprint.prefix(16))…"
        case .certificateValidationFailed(let reason):
            return "\(reason)（\(host)）"
        }
    }
}

struct PendingTLSTrustPrompt: Identifiable, Equatable {
    private var kindKey: String {
        switch kind {
        case .untrustedCertificate: return "untrusted"
        case .pinnedFingerprintMismatch: return "mismatch"
        case .certificateValidationFailed(let reason): return "invalid:\(reason)"
        }
    }

    var id: String { "\(serverProfileId)::\(host)::\(fingerprint)::\(kindKey)" }
    let serverProfileId: String
    let serverName: String
    let host: String
    let fingerprint: String
    let kind: TOFUTrustDelegate.ObservedTLSIssueKind

    init(
        serverProfileId: String,
        serverName: String,
        host: String,
        fingerprint: String,
        kind: TOFUTrustDelegate.ObservedTLSIssueKind = .untrustedCertificate
    ) {
        self.serverProfileId = serverProfileId
        self.serverName = serverName
        self.host = host
        self.fingerprint = fingerprint
        self.kind = kind
    }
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
            for (server, user) in oldValue where currentUserByServer[server]?.id != user.id {
                discardStagedUploads(for: server)
                preferredBotByChannelBucket = preferredBotByChannelBucket.filter { !$0.key.hasPrefix(server + "::") }
                thumbnails.removeAllObjects()
            }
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
    private struct OrderKey: Hashable { let server: String; let bots: Bool }
    private var savingSidebarOrder: Set<OrderKey> = []
    private let sidebarDefaults: UserDefaults
    var localSidebarOrders: [String: [String]] {
        didSet { sidebarDefaults.set(localSidebarOrders, forKey: "sidebar.orders") }
    }
    var allSidebarNavigation: [SidebarNavItemDTO] {
        didSet { sidebarDefaults.set(try? JSONEncoder().encode(allSidebarNavigation), forKey: "sidebar.allNavigation") }
    }
    var sidebarNavByServer: [String: [SidebarNavItemDTO]] = [:]
    var loadingProjectDirs: Set<String> = []
    var loadedProjectDirs: Set<String> = []
    var quotasByServer: [String: [AgentQuotaDTO]] = [:]
    var skillsRevisionByServer: [String: Int] = [:]
    private(set) var quotaPolicyByServer: [String: QuotaPolicy] = [:]
    private(set) var quotaErrors: [String: String] = [:]
    var sidebarMetrics = UserDefaults.standard.dictionary(forKey: "usage.sidebarMetrics") as? [String: Bool] ?? [:] {
        didSet { UserDefaults.standard.set(sidebarMetrics, forKey: "usage.sidebarMetrics") }
    }
    var metricsByServer: [String: SystemMetricsDTO] = [:]
    var quotaUpdatedAtByServer: [String: Date] = [:]
    var metricsUpdatedAtByServer: [String: Date] = [:]
    var showUsedQuota = UserDefaults.standard.bool(forKey: "usage.showUsedQuota") {
        didSet { UserDefaults.standard.set(showUsedQuota, forKey: "usage.showUsedQuota") }
    }
    var sidebarQuotaWindows = UserDefaults.standard.dictionary(forKey: "usage.windows") as? [String: Bool] ?? [:] {
        didSet { UserDefaults.standard.set(sidebarQuotaWindows, forKey: "usage.windows") }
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
    var metricsRefreshSec: Int = {
        let saved = UserDefaults.standard.integer(forKey: "usage.metricsRefreshSec")
        return (3...300).contains(saved) ? saved : 10
    }() {
        didSet {
            let clamped = max(3, min(300, metricsRefreshSec))
            if clamped != metricsRefreshSec {
                metricsRefreshSec = clamped
                return
            }
            UserDefaults.standard.set(clamped, forKey: "usage.metricsRefreshSec")
        }
    }
    private var metricsInFlight: [String: UInt64] = [:]
    private var quotaInFlight: [String: UInt64] = [:]
    private(set) var metricsUnavailable: Set<String> = []
    private var metricsTimerTask: Task<Void, Never>?
    var pendingInteractionsByServer: [String: [InteractionRecord]] = [:]
    var devicesByServer: [String: [DeviceSessionInfo]] = [:]

    var conversations: [ConversationSummary] = []
    // Order HTTP snapshots by request start, and live events by delivery, independently for each conversation.
    @ObservationIgnored private var activityClock: UInt64 = 0
    @ObservationIgnored private var activityByConv: [String: (revision: UInt64, busy: Bool)] = [:]

    var messagesByConv: [String: [ChatMessage]] = [:]
    var channelMessagesById: [String: [ChannelMessage]] = [:]
    var channelTopicIdByKey: [String: String] = [:]
    var channelHasMoreById: [String: Bool] = [:]
    var channelScheduleById: [String: [ChannelScheduleItem]] = [:]
    struct PendingUserRow: Identifiable {
        var message: ChatMessage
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
    var sentMessagePins: [String: String] = [:]
    var pendingSentPins: [String: [SentPin]] = [:]
    var queuedSentPins: [String: Set<String>] = [:]
    var agentCommandsCache: [String: [CustomSlashCommand]] = [:]
    var loadingEarlierChannelBuckets: Set<String> = []
    private var openUISkipCommandIds: Set<String> = []
    private var settledInteractionTombstones: [String: Date] = [:]
    var stagedUploadsByConv: [String: [StagedUpload]] = [:]
    @ObservationIgnored var draftUploadTasks: [String: Task<Void, Never>] = [:]

    // Per-conversation & per-channel-topic isolated drafts, quotes, and mentions (fixes P1-07)
    var draftTextByConv: [String: String] = [:]
    var quoteByConv: [String: ChatMessage] = [:]
    var draftTextByChannelBucket: [String: String] = [:]
    var quoteByChannelBucket: [String: ChannelMessage] = [:]
    var mentionedBotIdsByChannelBucket: [String: Set<String>] = [:]
    var preferredBotByChannelBucket: [String: String] = [:]
    var pendingModels: [String: ChannelEngine] = [:]

    var selectedServerFilterId: String? = nil // nil = 全部融合视图
    private var lastStageServer: String?
    @ObservationIgnored weak var workspaceDrawer: WorkspaceSettingsStore?
    var liveRemoteSessions: [UUID: String] = [:]
    var activeSettingsServer: String?
    var sidebarSearch: String = ""
    var openTabs: [WorkspaceTab] = []
    var activeTab: WorkspaceTab? = nil
    var showAddServerSheet: Bool = false
    var editingServerProfile: ServerProfile? = nil
    var showQuickAskSheet: Bool = false
    var quickAskSeedText: String = ""
    var showAdminCenterSheet: Bool = false
    var settingsDestination: SettingsDestination?
    var requestedWorkspace: WorkspaceSubject?
    var sessionFeedback: [String: String] = [:]
    var workspaceActions: Set<String> = []
    let channelWorkEvents = PassthroughSubject<(server: String, event: LoftWSEvent), Never>()
    @ObservationIgnored var channelRevisions: [String: Int] = [:]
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
    @ObservationIgnored private var queuedTLSTrustPrompts: [PendingTLSTrustPrompt] = []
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
    var activeTurnIdByConv: [String: String] = [:]
    @ObservationIgnored var directStreams: [String: DirectStream] = [:]
    /// Maps `(serverProfileId, channelId, messageId)` -> original `topicId` so mid-stream topic switch never leaks deltas (fixes P1-05).
    @ObservationIgnored var channelMessageTopicMap: [String: String?] = [:]
    @ObservationIgnored var pendingChannelDeltas: [String: (text: String, steps: [ChannelMessageStep])] = [:]
    @ObservationIgnored var deletedChannelMessages: Set<String> = []
    private var netMonitorTask: Task<Void, Never>?
    private var netDebounceTask: Task<Void, Never>?
    private var recoveryTasks: [String: Task<Void, Never>] = [:]
    private var pendingUpgradeProfiles: Set<String> = []
    private var consecutiveAuthRecoveries: [String: Int] = [:]
    private var mergingProfiles: Set<String> = []
    @ObservationIgnored private var wakeObserver: NSObjectProtocol?
    private var quotaTimers: [String: Task<Void, Never>] = [:]
    private var bootstrapped = false
    private let inspectLocalServer: @Sendable () async -> LocalServerSnapshot

    init(
        credentialStore: CredentialStore = KeychainCredentialStore(),
        database: LoftDatabase? = nil,
        reconnectBaseDelaySeconds: Double = 1.0,
        apiClients: [String: LoftAPIClient] = [:],
        sidebarDefaults: UserDefaults = .standard,
        inspectLocalServer: @escaping @Sendable () async -> LocalServerSnapshot = LocalServerManager.inspect
    ) {
        self.sidebarDefaults = sidebarDefaults
        self.localSidebarOrders = sidebarDefaults.dictionary(forKey: "sidebar.orders") as? [String: [String]] ?? [:]
        self.allSidebarNavigation = sidebarDefaults.data(forKey: "sidebar.allNavigation").flatMap {
            try? JSONDecoder().decode([SidebarNavItemDTO].self, from: $0)
        } ?? []
        self.inspectLocalServer = inspectLocalServer
        self.apiClients = apiClients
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
        newConversationPresetServerId = serverProfileId ?? workspaceServerId
        newConversationPresetCwd = cwd
        showNewConversationSheet = true
    }

    func saveSidebarNavigation(_ items: [SidebarNavItemDTO], for id: String) async throws {
        guard let client = apiClients[id] else { throw URLError(.notConnectedToInternet) }
        let user = currentUserByServer[id]?.id
        let saved = try await client.saveSidebarNavigation(items)
        guard apiClients[id] === client, currentUserByServer[id]?.id == user else { throw LoftAPIError.missingCredentials }
        sidebarNavByServer[id] = saved
    }

    func saveSidebarOrder(_ order: [String], for id: String, botItems: Bool) {
        let key = OrderKey(server: id, bots: botItems)
        let path = botItems ? \FleetStore.botItemOrderByServer : \FleetStore.dirOrderByServer
        guard let client = apiClients[id] else {
            lastActionError = "服务器未连接，无法保存侧栏顺序"
            return
        }
        let previous = self[keyPath: path][id]
        self[keyPath: path][id] = order
        guard savingSidebarOrder.insert(key).inserted else { return }
        // Coalesce drops during a PUT; never replace a newer position with an earlier response.
        Task {
            defer { savingSidebarOrder.remove(key) }
            var confirmed = previous
            while let next = self[keyPath: path][id], apiClients[id] === client {
                do {
                    confirmed = try await client.saveSidebarOrder(next, botItems: botItems)
                } catch {
                    if apiClients[id] === client && self[keyPath: path][id] == next {
                        lastActionError = "保存侧栏顺序失败：\(error.localizedDescription)"
                    }
                }
                guard apiClients[id] === client else { return }
                if self[keyPath: path][id] == next {
                    self[keyPath: path][id] = confirmed
                    return
                }
            }
        }
    }

    func loadProjectDirectoryPage(serverProfileId: String, dir: String, limit: Int = 15) async {
        let token = "\(serverProfileId)::\(dir)"
        guard !loadingProjectDirs.contains(token), let api = apiClients[serverProfileId] else { return }
        loadingProjectDirs.insert(token)
        defer { loadingProjectDirs.remove(token) }
        do {
            let revision = nextActivityRevision()
            let generation = connectionGenerations[serverProfileId]
            let page = try await api.fetchConversationsPage(scope: "dir", dir: dir, limit: limit)
            guard apiClients[serverProfileId] === api, connectionGenerations[serverProfileId] == generation else { return }
            let mapped = mergeConversationPage(page.conversations, server: serverProfileId, revision: revision)
            loadedProjectDirs.insert(token)
            try? await database?.upsertConversations(mapped)
        } catch {
            // Non-fatal: keep cached items visible
        }
    }

    /// Verifies that two profiles truly belong to the same server AND the same authenticated account
    /// (with no conflicting server identity fingerprint) before allowing automatic merge.
    static func canSafelyMerge(
        canonical: ServerProfile,
        duplicate: ServerProfile,
        canonicalUserId: String?,
        duplicateUserId: String?,
        requiresConfirmedOwner: Bool = false
    ) -> Bool {
        guard let cSid = canonical.serverId, !cSid.isEmpty, !cSid.hasPrefix("legacy:"),
              let dSid = duplicate.serverId, cSid == dSid else {
            return false
        }
        let cFP = (canonical.trustedFingerprint?.isEmpty == false && canonical.trustedFingerprint != "legacy-unverified")
            ? canonical.trustedFingerprint : nil
        let dFP = (duplicate.trustedFingerprint?.isEmpty == false && duplicate.trustedFingerprint != "legacy-unverified")
            ? duplicate.trustedFingerprint : nil
        if let cFP, let dFP, cFP != dFP {
            return false
        }
        if requiresConfirmedOwner, (cFP != nil) != (dFP != nil) {
            return false
        }
        let cUid = canonicalUserId?.isEmpty == false ? canonicalUserId : nil
        let dUid = duplicateUserId?.isEmpty == false ? duplicateUserId : nil
        if let cUid, let dUid, cUid != dUid {
            return false
        }
        if requiresConfirmedOwner && (cUid == nil || dUid == nil) {
            return false
        }
        return true
    }

    private func knownUserId(for profileId: String) -> String? {
        // Prefer persisted Keychain credentials over in-memory cache so re-login immediately reflects the new owner.
        if let stored = try? credentialStore.loadCredentials(forServerProfileId: profileId)?.user?.id, !stored.isEmpty {
            return stored
        }
        if let live = currentUserByServer[profileId]?.id, !live.isEmpty { return live }
        return nil
    }

    private static func mergeStoredGatewayCookieJSONs(canonicalJSON: String?, duplicateJSON: String?) -> String? {
        let decoder = JSONDecoder()
        let canonItems = canonicalJSON?.data(using: .utf8).flatMap { try? decoder.decode([StoredGatewayCookie].self, from: $0) } ?? []
        let dupItems = duplicateJSON?.data(using: .utf8).flatMap { try? decoder.decode([StoredGatewayCookie].self, from: $0) } ?? []
        var merged = canonItems
        var seen = Set(canonItems.map { "\($0.domain.lowercased())|\($0.path)|\($0.name)" })
        for item in dupItems {
            let key = "\(item.domain.lowercased())|\(item.path)|\(item.name)"
            if seen.insert(key).inserted {
                merged.append(item)
            }
        }
        guard !merged.isEmpty,
              let data = try? JSONEncoder().encode(merged),
              let json = String(data: data, encoding: .utf8) else {
            return canonicalJSON ?? duplicateJSON
        }
        return json
    }

    /// Merges duplicate `ServerProfile` entries that resolve to the exact same `serverId` AND same user account
    /// (for example `本机` at 127.0.0.1:8800 and `Mac` at https://agents-m.fewero.com) into one multi-endpoint profile
    /// atomically — migrating staged attachment files, SQLite outbox paths, Keychain secrets, and unsent drafts safely.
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
            var mergedAnyInGroup = false

            let candidates = group.filter { $0.id != canonical.id }
            for dup in candidates {
                guard !flushingProfiles.contains(combined.id), !flushingProfiles.contains(dup.id),
                      !mergingProfiles.contains(combined.id), !mergingProfiles.contains(dup.id) else {
                    continue
                }

                mergingProfiles.insert(combined.id)
                mergingProfiles.insert(dup.id)
                defer {
                    mergingProfiles.remove(combined.id)
                    mergingProfiles.remove(dup.id)
                }

                // Read outbox & credentials strictly (throwing) before making merge safety decisions.
                let dupOutbox: [OutboxEntry]
                let canonOutbox: [OutboxEntry]
                do {
                    if let db = database {
                        dupOutbox = try await db.pendingOutbox(serverProfileId: dup.id)
                        canonOutbox = try await db.pendingOutbox(serverProfileId: combined.id)
                    } else {
                        dupOutbox = []
                        canonOutbox = []
                    }
                } catch {
                    continue
                }

                let dupPrefix = "\(dup.id)::"
                let canonPrefix = "\(combined.id)::"
                let dupDraftUploads = stagedUploadsByConv.filter { $0.key.hasPrefix(dupPrefix) && !$0.value.isEmpty }
                let dupHasDrafts = draftTextByConv.contains { $0.key.hasPrefix(dupPrefix) && !$0.value.isEmpty }
                    || draftTextByChannelBucket.contains { $0.key.hasPrefix(dupPrefix) && !$0.value.isEmpty }
                    || !dupDraftUploads.isEmpty
                let canonHasDrafts = draftTextByConv.contains { $0.key.hasPrefix(canonPrefix) && !$0.value.isEmpty }
                    || draftTextByChannelBucket.contains { $0.key.hasPrefix(canonPrefix) && !$0.value.isEmpty }
                    || stagedUploadsByConv.contains { $0.key.hasPrefix(canonPrefix) && !$0.value.isEmpty }

                let prevCanonCreds: DeviceCredentials?
                let dupCreds: DeviceCredentials?
                let prevCanonCookies: String?
                let dupCookies: String?
                let prevCanonCFSecret: String?
                let prevCanonCFOrigins: String?
                let prevCanonCFClientId: String?
                let dupCFSecret: String?
                do {
                    prevCanonCreds = try credentialStore.loadCredentials(forServerProfileId: combined.id)
                    dupCreds = try credentialStore.loadCredentials(forServerProfileId: dup.id)
                    prevCanonCookies = try credentialStore.loadSecret(account: "gateway-cookies:\(combined.id)")
                    dupCookies = try credentialStore.loadSecret(account: "gateway-cookies:\(dup.id)")
                    prevCanonCFSecret = try credentialStore.loadSecret(account: "cf-secret:\(combined.id)")
                    prevCanonCFOrigins = try credentialStore.loadSecret(account: "cf-secret-origins:\(combined.id)")
                    prevCanonCFClientId = try credentialStore.loadSecret(account: "cf-secret-client-id:\(combined.id)")
                    dupCFSecret = try loadBoundCFSecretThrowing(for: dup)
                } catch {
                    // Never treat Keychain read failures as absent secrets.
                    continue
                }

                let requiresConfirmedOwner = !dupOutbox.isEmpty || !canonOutbox.isEmpty
                    || dupHasDrafts || canonHasDrafts
                    || (prevCanonCreds != nil && dupCreds != nil)
                let canonicalUserId = knownUserId(for: combined.id)
                let dupUserId = knownUserId(for: dup.id)
                guard Self.canSafelyMerge(
                    canonical: combined,
                    duplicate: dup,
                    canonicalUserId: canonicalUserId,
                    duplicateUserId: dupUserId,
                    requiresConfirmedOwner: requiresConfirmedOwner
                ) else {
                    continue
                }

                // Also verify no outbox row in dup belongs to a different user than canonical!
                if let canonicalUserId, !canonicalUserId.isEmpty,
                   dupOutbox.contains(where: { $0.ownerUserId?.isEmpty == false && $0.ownerUserId != canonicalUserId }) {
                    continue
                }

                var candidate = combined
                var seenOrigins = Set(candidate.endpoints.map(\.canonicalOrigin))
                var mergedPins = candidate.trustedTLSCertFingerprints
                var allowInsecure = candidate.allowInsecureRemoteHTTP

                for ep in dup.endpoints {
                    if seenOrigins.insert(ep.canonicalOrigin).inserted {
                        candidate.endpoints.append(ep)
                    }
                }
                for (host, fp) in dup.trustedTLSCertFingerprints where mergedPins[host] == nil {
                    mergedPins[host] = fp
                }
                if dup.allowInsecureRemoteHTTP { allowInsecure = true }
                candidate.endpoints.sort { $0.effectivePriority < $1.effectivePriority }
                candidate.trustedTLSCertFingerprints = mergedPins
                candidate.allowInsecureRemoteHTTP = allowInsecure
                candidate.updatedAt = Date()

                // Pre-check multi-WAN CF gateway compatibility: never silently drop & delete dup's CF secret!
                var cfMigrationPayload: (secret: String, origins: String, clientId: String, gateway: GatewayAuthConfig)? = nil
                if let dupSecret = dupCFSecret {
                    let dupScoped = dup.runtimeScopedGateway()
                    let canonScoped = candidate.runtimeScopedGateway()
                    let dupClientId = dupScoped.cfAccessClientId ?? ""
                    let dupOrigin = dupScoped.allowedOrigins.first?.lowercased() ?? ""
                    if !canonScoped.allowedOrigins.isEmpty {
                        // Candidate already has its own gateway config: only safe to merge if identical origin, clientId, and secret.
                        let canonOrigin = canonScoped.allowedOrigins.first?.lowercased() ?? ""
                        let canonClientId = canonScoped.cfAccessClientId ?? ""
                        let canonBoundSecret = try? loadBoundCFSecretThrowing(for: candidate)
                        guard canonOrigin == dupOrigin, canonClientId == dupClientId, canonBoundSecret == dupSecret else {
                            continue
                        }
                    } else {
                        // Candidate has no gateway yet: only safe if dup's origin matches candidate's primary HTTPS WAN endpoint.
                        guard dupScoped.allowedOrigins.count == 1,
                              !dupClientId.isEmpty,
                              let primaryWAN = candidate.primaryHTTPSWANEndpoint,
                              dupOrigin == primaryWAN.canonicalOrigin else {
                            continue
                        }
                        candidate.gateway = dupScoped
                        cfMigrationPayload = (
                            secret: dupSecret,
                            origins: dupScoped.allowedOrigins.sorted().joined(separator: ","),
                            clientId: dupClientId,
                            gateway: dupScoped
                        )
                    }
                }

                // 1. Copy ALL staged outbox attachment files AND staged draft attachment files to canonical staging dir.
                //    Abort cleanly if ANY referenced attachment file is missing or cannot be copied!
                var copiedStagingFiles: [String] = []
                var pathRewrites: [String: String] = [:]
                var stagingCopyFailed = false
                let outboxPaths = Set(dupOutbox.flatMap(\.allLocalFilePaths))
                let draftPaths = Set(dupDraftUploads.values.flatMap { $0.compactMap(\.localPath) }.filter { !$0.isEmpty })
                let allNeededPaths = outboxPaths.union(draftPaths)
                if !allNeededPaths.isEmpty {
                    if let destDir = Self.stagingDirectory(for: candidate.id) {
                        do {
                            try FileManager.default.createDirectory(at: destDir, withIntermediateDirectories: true)
                            for oldPath in allNeededPaths {
                                guard FileManager.default.fileExists(atPath: oldPath) else {
                                    stagingCopyFailed = true
                                    break
                                }
                                let oldURL = URL(fileURLWithPath: oldPath)
                                let newURL = destDir.appendingPathComponent(oldURL.lastPathComponent)
                                if oldURL.standardizedFileURL.path != newURL.standardizedFileURL.path {
                                    if FileManager.default.fileExists(atPath: newURL.path) {
                                        try FileManager.default.removeItem(at: newURL)
                                    }
                                    try FileManager.default.copyItem(at: oldURL, to: newURL)
                                    guard FileManager.default.fileExists(atPath: newURL.path) else {
                                        stagingCopyFailed = true
                                        break
                                    }
                                    copiedStagingFiles.append(newURL.path)
                                }
                                pathRewrites[oldPath] = newURL.path
                            }
                        } catch {
                            stagingCopyFailed = true
                        }
                    } else {
                        stagingCopyFailed = true
                    }
                }
                if stagingCopyFailed {
                    for p in copiedStagingFiles { try? FileManager.default.removeItem(atPath: p) }
                    continue
                }

                // 2. Migrate Keychain secrets using throwing writes + read-back verification + exact per-key rollback.
                var migratedGatewayCookies = false
                var touchedCreds = false
                var touchedCookies = false
                var touchedCFSecret = false
                var touchedCFOrigins = false
                var touchedCFClientId = false
                do {
                    if prevCanonCreds == nil, let dupCreds {
                        touchedCreds = true
                        try credentialStore.saveCredentials(dupCreds, forServerProfileId: candidate.id)
                        guard (try credentialStore.loadCredentials(forServerProfileId: candidate.id)) != nil else {
                            throw KeychainStoreError.invalidData
                        }
                    }

                    if let dupCookies, !dupCookies.isEmpty {
                        let mergedCookieJSON: String
                        if let prevCanonCookies, !prevCanonCookies.isEmpty {
                            mergedCookieJSON = Self.mergeStoredGatewayCookieJSONs(
                                canonicalJSON: prevCanonCookies,
                                duplicateJSON: dupCookies
                            ) ?? prevCanonCookies
                        } else {
                            mergedCookieJSON = dupCookies
                        }
                        if mergedCookieJSON != prevCanonCookies {
                            touchedCookies = true
                            try credentialStore.saveSecret(mergedCookieJSON, account: "gateway-cookies:\(candidate.id)")
                            guard (try credentialStore.loadSecret(account: "gateway-cookies:\(candidate.id)")) == mergedCookieJSON else {
                                throw KeychainStoreError.invalidData
                            }
                            migratedGatewayCookies = true
                        }
                    }

                    if let cfMig = cfMigrationPayload {
                        touchedCFSecret = true
                        try credentialStore.saveSecret(cfMig.secret, account: "cf-secret:\(candidate.id)")
                        touchedCFOrigins = true
                        try credentialStore.saveSecret(cfMig.origins, account: "cf-secret-origins:\(candidate.id)")
                        touchedCFClientId = true
                        try credentialStore.saveSecret(cfMig.clientId, account: "cf-secret-client-id:\(candidate.id)")
                        guard (try loadBoundCFSecretThrowing(for: candidate)) == cfMig.secret else {
                            throw KeychainStoreError.invalidData
                        }
                    }

                    // 3. Commit profile upsert + outbox path rewrite (verifying ALL rows rewritten) + dup deletion atomically.
                    if let db = database {
                        try await db.commitProfileMerge(
                            canonicalProfile: candidate,
                            duplicateProfileId: dup.id,
                            pathRewrites: pathRewrites,
                            requireAllLocalPathsRewritten: true
                        )
                    }
                } catch {
                    // Roll back staged files & restore every touched Keychain key to its exact pre-merge state!
                    for p in copiedStagingFiles { try? FileManager.default.removeItem(atPath: p) }
                    if touchedCreds {
                        if let prev = prevCanonCreds {
                            try? credentialStore.saveCredentials(prev, forServerProfileId: candidate.id)
                        } else {
                            try? credentialStore.deleteCredentials(forServerProfileId: candidate.id)
                        }
                    }
                    if touchedCookies {
                        if let prev = prevCanonCookies {
                            try? credentialStore.saveSecret(prev, account: "gateway-cookies:\(candidate.id)")
                        } else {
                            try? credentialStore.deleteSecret(account: "gateway-cookies:\(candidate.id)")
                        }
                    }
                    if touchedCFSecret {
                        if let prev = prevCanonCFSecret {
                            try? credentialStore.saveSecret(prev, account: "cf-secret:\(candidate.id)")
                        } else {
                            try? credentialStore.deleteSecret(account: "cf-secret:\(candidate.id)")
                        }
                    }
                    if touchedCFOrigins {
                        if let prev = prevCanonCFOrigins {
                            try? credentialStore.saveSecret(prev, account: "cf-secret-origins:\(candidate.id)")
                        } else {
                            try? credentialStore.deleteSecret(account: "cf-secret-origins:\(candidate.id)")
                        }
                    }
                    if touchedCFClientId {
                        if let prev = prevCanonCFClientId {
                            try? credentialStore.saveSecret(prev, account: "cf-secret-client-id:\(candidate.id)")
                        } else {
                            try? credentialStore.deleteSecret(account: "cf-secret-client-id:\(candidate.id)")
                        }
                    }
                    continue
                }

                // 4. Commit succeeded: inject migrated cookies into any already-created URLSession, preserve drafts & staged uploads, remap tabs, detach dup.
                if migratedGatewayCookies, let existingSession = sessionsByServer[candidate.id] {
                    restoreGatewayCookies(forProfileId: candidate.id, into: existingSession.configuration.httpCookieStorage)
                }

                for (k, text) in draftTextByConv where k.hasPrefix(dupPrefix) && !text.isEmpty {
                    let targetKey = canonPrefix + k.dropFirst(dupPrefix.count)
                    let existingText = draftTextByConv[targetKey] ?? ""
                    if existingText.isEmpty {
                        draftTextByConv[targetKey] = text
                    } else if existingText != text {
                        draftTextByConv[targetKey] = existingText + "\n\n" + text
                    }
                }
                for (k, text) in draftTextByChannelBucket where k.hasPrefix(dupPrefix) && !text.isEmpty {
                    let targetKey = canonPrefix + k.dropFirst(dupPrefix.count)
                    let existingText = draftTextByChannelBucket[targetKey] ?? ""
                    if existingText.isEmpty {
                        draftTextByChannelBucket[targetKey] = text
                    } else if existingText != text {
                        draftTextByChannelBucket[targetKey] = existingText + "\n\n" + text
                    }
                }
                for (k, uploads) in dupDraftUploads {
                    let targetKey = canonPrefix + k.dropFirst(dupPrefix.count)
                    let remapped = uploads.map { item -> StagedUpload in
                        let newPath = item.localPath.flatMap { pathRewrites[$0] ?? $0 }
                        var copy = StagedUpload(id: item.id, name: item.name, kind: item.kind, size: item.size, localPath: newPath)
                        copy.state = item.state
                        return copy
                    }
                    stagedUploadsByConv[targetKey, default: []].append(contentsOf: remapped)
                    stagedUploadsByConv.removeValue(forKey: k)
                }
                for (k, quote) in quoteByConv where k.hasPrefix(dupPrefix) {
                    let targetKey = canonPrefix + k.dropFirst(dupPrefix.count)
                    if quoteByConv[targetKey] == nil { quoteByConv[targetKey] = quote }
                }
                for (k, quote) in quoteByChannelBucket where k.hasPrefix(dupPrefix) {
                    let targetKey = canonPrefix + k.dropFirst(dupPrefix.count)
                    if quoteByChannelBucket[targetKey] == nil { quoteByChannelBucket[targetKey] = quote }
                }
                for (k, bots) in mentionedBotIdsByChannelBucket where k.hasPrefix(dupPrefix) && !bots.isEmpty {
                    let targetKey = canonPrefix + k.dropFirst(dupPrefix.count)
                    if (mentionedBotIdsByChannelBucket[targetKey] ?? []).isEmpty {
                        mentionedBotIdsByChannelBucket[targetKey] = bots
                    }
                }
                for (k, botId) in preferredBotByChannelBucket where k.hasPrefix(dupPrefix) {
                    let targetKey = canonPrefix + k.dropFirst(dupPrefix.count)
                    if preferredBotByChannelBucket[targetKey] == nil { preferredBotByChannelBucket[targetKey] = botId }
                }

                combined = candidate
                if let idx = profiles.firstIndex(where: { $0.id == combined.id }) {
                    profiles[idx] = combined
                }
                if selectedServerFilterId == dup.id { selectedServerFilterId = combined.id }
                if lastStageServer == dup.id { lastStageServer = combined.id }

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
                await detachDuplicateProfileWithoutLogout(dup, skipDatabaseDelete: true)
                mergedAnyInGroup = true
                mergedAny = true
            }

            if mergedAnyInGroup {
                await reloadOutbox()
                await connectServer(combined)
            }
        }
        return mergedAny
    }

    private func detachDuplicateProfileWithoutLogout(_ profile: ServerProfile, skipDatabaseDelete: Bool = false) async {
        connectionGenerations[profile.id] = (connectionGenerations[profile.id] ?? 0) &+ 1
        recoveryTasks.removeValue(forKey: profile.id)?.cancel()
        pendingUpgradeProfiles.remove(profile.id)
        reconnectTasks.removeValue(forKey: profile.id)?.cancel()
        reconnectAttempts.removeValue(forKey: profile.id)
        consecutiveAuthRecoveries.removeValue(forKey: profile.id)
        wsTasks.removeValue(forKey: profile.id)?.cancel()
        if let ws = wsClients.removeValue(forKey: profile.id) {
            await ws.disconnect()
        }
        if voiceCall.activeServerProfileId == profile.id {
            voiceCall.stop()
        }
        apiClients.removeValue(forKey: profile.id)
        sessionsByServer.removeValue(forKey: profile.id)?.invalidateAndCancel()
        trustDelegatesByServer.removeValue(forKey: profile.id)
        removeTLSTrustPrompts(forServerProfileId: profile.id)
        purgeProfileRuntimeState(for: profile)
        // Clean orphaned duplicate Keychain entries (canonical already received & verified any migrated secrets above)
        try? credentialStore.deleteCredentials(forServerProfileId: profile.id)
        try? credentialStore.deleteSecret(account: "cf-secret:\(profile.id)")
        try? credentialStore.deleteSecret(account: "cf-secret-origins:\(profile.id)")
        try? credentialStore.deleteSecret(account: "cf-secret-client-id:\(profile.id)")
        try? credentialStore.deleteSecret(account: "gateway-cookies:\(profile.id)")
        if !skipDatabaseDelete {
            try? await database?.deleteServerProfile(id: profile.id)
        }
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
            _ = await cleanOrphanStagingFiles()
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
        if activeTab == nil, let stage = UserDefaults.standard.string(forKey: "sidebar.stage"),
           profiles.contains(where: { $0.id == stage }) {
            lastStageServer = stage
            if profiles.count > 1 && UserDefaults.standard.bool(forKey: "sidebar.singleServer") { selectedServerFilterId = stage }
        }
        self.legacyImportPlan = LegacyDesktopImporter.inspect(existingProfiles: profiles)

        startNetworkWatcher()
        startWakeWatcher()
        startMetricsPoller()
        await reconnectAll()
    }

    // MARK: - Navigation & Tabs

    var workspaceServerId: String? {
        selectedServerFilterId ?? activeTab?.serverProfileId ?? lastStageServer ?? profiles.first?.id
    }

    private func rememberStage(_ id: String?) {
        if let previous = activeTab?.serverProfileId, previous != id, let socket = wsClients[previous] {
            Task { [weak self] in
                guard self?.activeTab?.serverProfileId != previous else { return }
                await socket.sendPresence(visible: false, foreground: false, viewingKey: "")
            }
        }
        lastStageServer = id
        guard bootstrapped else { return }
        UserDefaults.standard.set(id, forKey: "sidebar.stage")
        UserDefaults.standard.set(selectedServerFilterId != nil, forKey: "sidebar.singleServer")
    }

    func switchServer(to id: String?) {
        guard id != selectedServerFilterId else { return }
        let change = { [weak self] in
            guard let self, id == nil || profiles.contains(where: { $0.id == id }) else { return }
            let stage = id ?? workspaceServerId
            selectedServerFilterId = id
            rememberStage(stage)
            // “全部” changes only the sidebar; keep the current document and its draft mounted.
            guard let id, activeTab?.serverProfileId != id else { return }
            activeTab = nil
            restoreWorkspace(on: id)
        }
        if let id, id != activeTab?.serverProfileId, let drawer = workspaceDrawer, !drawer.closed {
            drawer.leave(change)
        } else { change() }
    }

    private func restoreWorkspace(on id: String) {
        guard activeTab == nil, workspaceServerId == id else { return }
        let prior = openTabs.last { $0.serverProfileId == id }
        guard prior != nil || statuses[id]?.isConnected == true else { return }
        guard let target = prior.map({ SidebarLanding(tab: $0, topic: nil) }) ?? sidebarLanding(on: id) else { return }
        Task { [weak self] in
            guard let self, activeTab == nil, workspaceServerId == id else { return }
            switch target.tab {
            case .conversation(_, let key): await openConversation(serverProfileId: id, convKey: key)
            case .channel(_, let channel):
                if prior == nil { channelTopicIdByKey["\(id)::ch::\(channel)"] = target.topic }
                await openChannel(serverProfileId: id, channelId: channel)
            }
        }
    }

    private func activate(_ tab: WorkspaceTab) {
        if let selectedServerFilterId, selectedServerFilterId != tab.serverProfileId { self.selectedServerFilterId = tab.serverProfileId }
        if lastStageServer != tab.serverProfileId { rememberStage(tab.serverProfileId) }
        activeTab = tab
        // Keep openTabs in visit order, not creation order, so returning restores the last selection.
        if openTabs.last != tab {
            openTabs.removeAll { $0 == tab }
            openTabs.append(tab)
        }
    }

    func openConversation(serverProfileId: String, convKey: String) async {
        clearSentPin(bucket: "\(serverProfileId)::\(convKey)")
        let tab = WorkspaceTab.conversation(serverProfileId: serverProfileId, convKey: convKey)
        activate(tab)
        let fullId = "\(serverProfileId)::\(convKey)"
        if messagesByConv[fullId] == nil {
            lastHubSeqByConv[fullId] = nil
            clearDirectTurn(fullId)
            pendingUserRows[fullId] = nil
            let generation = historyGeneration[fullId]
            if let cached = try? await database?.listMessages(serverProfileId: serverProfileId, convKey: convKey),
               generation == historyGeneration[fullId], messagesByConv[fullId] == nil {
                messagesByConv[fullId] = cached
            }
        }
        let backfillAnchors = messagesByConv[fullId]?.contains { $0.seq > 0 && $0.clientMsgId == nil && $0.segment == nil } == true
        if let ws = wsClients[serverProfileId] {
            let since = lastHubSeqByConv[fullId] ?? 0
            try? await ws.subscribe(convKey: convKey, since: since)
            if activeTab == tab { await ws.sendPresence(visible: true, foreground: true, viewingKey: convKey) }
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
        activate(tab)
        let topicId = channelTopicIdByKey["\(serverProfileId)::ch::\(channelId)"]
        clearSentPin(bucket: channelMessageBucketKey(serverProfileId: serverProfileId, channelId: channelId, topicId: topicId))
        if let ws = wsClients[serverProfileId] {
            try? await ws.subscribeChannel(channelId: channelId)
            let viewing = topicId.map { "channel/\(channelId)/\($0)" } ?? "channel/\(channelId)"
            if activeTab == tab { await ws.sendPresence(visible: true, foreground: true, viewingKey: viewing) }
        }
        Task { await loadSchedule(server: serverProfileId, channel: channelId) }
        await syncChannelDelta(serverProfileId: serverProfileId, channelId: channelId, topicId: topicId)
        if activeTab == tab, topicId == channelTopicIdByKey["\(serverProfileId)::ch::\(channelId)"], let api = apiClients[serverProfileId] {
            clearLocalChannelUnread(serverProfileId: serverProfileId, channelId: channelId, topicId: topicId)
            try? await api.markChannelRead(channelId: channelId, topicId: topicId)
        }
    }

    func selectChannelTopic(serverProfileId: String, channelId: String, topicId: String?) async {
        clearSentPin(bucket: channelMessageBucketKey(serverProfileId: serverProfileId, channelId: channelId, topicId: topicId))
        let key = "\(serverProfileId)::ch::\(channelId)"
        if let topicId {
            channelTopicIdByKey[key] = topicId
        } else {
            channelTopicIdByKey.removeValue(forKey: key)
        }
        if activeTab == .channel(serverProfileId: serverProfileId, channelId: channelId),
           let ws = wsClients[serverProfileId] {
            let viewing = topicId.map { "channel/\(channelId)/\($0)" } ?? "channel/\(channelId)"
            await ws.sendPresence(visible: true, foreground: true, viewingKey: viewing)
        }
        await syncChannelDelta(serverProfileId: serverProfileId, channelId: channelId, topicId: topicId)
        if let api = apiClients[serverProfileId] {
            clearLocalChannelUnread(serverProfileId: serverProfileId, channelId: channelId, topicId: topicId)
            try? await api.markChannelRead(channelId: channelId, topicId: topicId)
        }
    }

    private func clearLocalChannelUnread(serverProfileId: String, channelId: String, topicId: String?) {
        guard var channels = channelsByServer[serverProfileId],
              let idx = channels.firstIndex(where: { $0.id == channelId }) else { return }
        if let topicId, var topics = channels[idx].topics,
           let tIdx = topics.firstIndex(where: { $0.id == topicId }) {
            let cleared = topics[tIdx].unreadCount ?? 0
            topics[tIdx].unreadCount = 0
            channels[idx].topics = topics
            if let total = channels[idx].unreadCount {
                channels[idx].unreadCount = max(0, total - cleared)
            }
        } else if topicId == nil {
            let topicSum = (channels[idx].topics ?? []).reduce(0) { $0 + ($1.unreadCount ?? 0) }
            channels[idx].unreadCount = topicSum
        }
        channelsByServer[serverProfileId] = channels
    }

    func loadEarlierChannelMessages(serverProfileId: String, channelId: String, topicId: String?) async {
        guard let api = apiClients[serverProfileId] else { return }
        let bucket = channelMessageBucketKey(serverProfileId: serverProfileId, channelId: channelId, topicId: topicId)
        guard loadingEarlierChannelBuckets.insert(bucket).inserted else { return }
        defer { loadingEarlierChannelBuckets.remove(bucket) }

        let firstSeq = channelMessagesById[bucket]?.first?.seq
        let group = "\(serverProfileId)::ch::\(channelId)"
        let revision = channelRevisions[group]
        do {
            let page = try await api.fetchChannelMessagesPage(channelId: channelId, topicId: topicId, beforeSeq: firstSeq, limit: 50)
            guard apiClients[serverProfileId] === api, revision == channelRevisions[group] else { return }
            var existing = channelMessagesById[bucket] ?? []
            let existingIds = Set(existing.map(\.id))
            let older = page.messages.filter { msg in
                let delKey = "\(serverProfileId)::\(channelId)::\(msg.id)"
                return !existingIds.contains(msg.id) && !deletedChannelMessages.contains(delKey)
            }
            for m in older {
                channelMessageTopicMap["\(serverProfileId)::\(channelId)::\(m.id)"] = m.topicId
            }
            existing.insert(contentsOf: older, at: 0)
            existing.sort { $0.seq < $1.seq }
            channelMessagesById[bucket] = existing
            channelHasMoreById[bucket] = page.hasMore
        } catch {
            lastActionError = "加载更早消息失败：\(error.localizedDescription)"
        }
    }

    func closeTab(_ tab: WorkspaceTab) {
        openTabs.removeAll { $0 == tab }
        if activeTab == tab {
            activeTab = openTabs.last { selectedServerFilterId == nil || $0.serverProfileId == selectedServerFilterId }
            rememberStage(activeTab?.serverProfileId ?? selectedServerFilterId)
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
        let wanOriginChanged = (existing != nil) && (normalizedNewOrigins != oldAllowedOrigins)
        let normalizedNewClientId = cfAccessClientId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let effectiveClientId = (normalizedNewClientId?.isEmpty == false) ? normalizedNewClientId : nil
        let cfClientIdChanged = (existing != nil) && (existing?.gateway.cfAccessClientId != effectiveClientId)

        if let secret = cfAccessClientSecret, !secret.isEmpty, normalizedNewOrigins.isEmpty {
            throw EndpointProbeError.invalidResponse(400)
        }

        let effectiveAllowedOrigins: [String]
        if (wanOriginChanged || cfClientIdChanged) && (cfAccessClientSecret?.isEmpty != false) {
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
                cfAccessClientId: (effectiveClientId == nil || ((wanOriginChanged || cfClientIdChanged) && cfAccessClientSecret?.isEmpty != false)) ? nil : effectiveClientId,
                allowedOrigins: effectiveAllowedOrigins,
                customHeaders: existing?.gateway.customHeaders ?? [:]
            ),
            trustedTLSCertFingerprints: mergedPins,
            allowInsecureRemoteHTTP: allowInsecureRemoteHTTP,
            createdAt: existing?.createdAt ?? Date(),
            updatedAt: Date()
        )

        // Stage probe & login in an isolated temporary URLSession so failed edits NEVER mutate
        // existing Keychain secrets, cookies, TLS pins, or live sessions (fixes P2-02).
        let runtimeProfile = profile.withRuntimeScopedGateway()
        let stagedSecret: String?
        if let secret = cfAccessClientSecret, !secret.isEmpty {
            stagedSecret = secret
        } else if !wanOriginChanged, !cfClientIdChanged,
                  let existing,
                  effectiveClientId != nil,
                  existing.gateway.cfAccessClientId == effectiveClientId {
            stagedSecret = loadBoundCFSecret(for: runtimeProfile)
        } else {
            stagedSecret = nil
        }

        let stagedDelegate = TOFUTrustDelegate(pinnedHostFingerprints: mergedPins)
        let stagedConfig = URLSessionConfiguration.ephemeral
        stagedConfig.waitsForConnectivity = false
        if let existing {
            restoreGatewayCookies(forProfileId: existing.id, into: stagedConfig.httpCookieStorage)
        }
        for cookie in initialGatewayCookies {
            stagedConfig.httpCookieStorage?.setCookie(cookie)
        }
        let stagedSession = URLSession(configuration: stagedConfig, delegate: stagedDelegate, delegateQueue: nil)
        defer { stagedSession.invalidateAndCancel() }

        let router = EndpointRaceRouter(prober: URLEndpointProber(session: stagedSession))
        let resolved: ResolvedEndpoint
        do {
            resolved = try await router.resolveWithDiagnostics(profile: runtimeProfile, cfAccessClientSecret: stagedSecret)
        } catch let failure as EndpointRaceFailure {
            for ep in profile.endpoints where ep.isHTTPS {
                if let host = ep.url.host()?.lowercased(),
                   failure.tlsFailedHosts.contains(host),
                   let issue = failure.tlsIssuesByHost[host] ?? stagedDelegate.lastObservedIssue(forHost: host),
                   profile.trustedTLSCertFingerprints[host] != issue.fingerprint.lowercased() {
                    throw LoftTLSUntrustedError(host: host, fingerprint: issue.fingerprint, kind: issue.kind)
                }
            }
            throw failure.probeError
        } catch {
            throw error
        }

        if resolved.identity.protocolVersion >= 1 {
            profile.serverId = resolved.identity.serverId
            profile.trustedFingerprint = resolved.identity.fingerprint
        }
        profile.updatedAt = Date()

        let scopedHeaders = profile.runtimeScopedGateway().scopedHeaders(for: resolved.endpoint, cfAccessClientSecret: stagedSecret)

        // Snapshot pre-existing SQLite & Keychain state for symmetric rollback on any persistence error.
        let prevProfile = existing
        let prevCreds = existing != nil ? (try? credentialStore.loadCredentials(forServerProfileId: profile.id)) : nil
        let prevCFSecret = existing != nil ? (try? credentialStore.loadSecret(account: "cf-secret:\(profile.id)")) : nil
        let prevCFOrigins = existing != nil ? (try? credentialStore.loadSecret(account: "cf-secret-origins:\(profile.id)")) : nil
        let prevCFClientId = existing != nil ? (try? credentialStore.loadSecret(account: "cf-secret-client-id:\(profile.id)")) : nil
        let prevCookies = existing != nil ? (try? credentialStore.loadSecret(account: "gateway-cookies:\(profile.id)")) : nil

        func rollbackPersistedState(dbWritten: Bool, credsWritten: Bool) async {
            if dbWritten {
                if let prevProfile {
                    try? await database?.upsertServerProfile(prevProfile)
                } else {
                    try? await database?.deleteServerProfile(id: profile.id)
                }
            }
            if credsWritten {
                if let prevCreds {
                    try? credentialStore.saveCredentials(prevCreds, forServerProfileId: profile.id)
                } else {
                    try? credentialStore.deleteCredentials(forServerProfileId: profile.id)
                }
            }
            if let prevCFSecret {
                try? credentialStore.saveSecret(prevCFSecret, account: "cf-secret:\(profile.id)")
            } else {
                try? credentialStore.deleteSecret(account: "cf-secret:\(profile.id)")
            }
            if let prevCFOrigins {
                try? credentialStore.saveSecret(prevCFOrigins, account: "cf-secret-origins:\(profile.id)")
            } else {
                try? credentialStore.deleteSecret(account: "cf-secret-origins:\(profile.id)")
            }
            if let prevCFClientId {
                try? credentialStore.saveSecret(prevCFClientId, account: "cf-secret-client-id:\(profile.id)")
            } else {
                try? credentialStore.deleteSecret(account: "cf-secret-client-id:\(profile.id)")
            }
            if let prevCookies {
                try? credentialStore.saveSecret(prevCookies, account: "gateway-cookies:\(profile.id)")
            } else {
                try? credentialStore.deleteSecret(account: "gateway-cookies:\(profile.id)")
            }
        }

        if resolved.identity.protocolVersion < 1 {
            var dbWritten = false
            do {
                try await database?.upsertServerProfile(profile)
                dbWritten = true
                try commitStagedGatewayCredentials(
                    profileId: profile.id,
                    cfAccessClientId: effectiveClientId,
                    cfAccessClientSecret: cfAccessClientSecret,
                    normalizedNewOrigins: normalizedNewOrigins,
                    wanOriginChanged: wanOriginChanged,
                    cfClientIdChanged: cfClientIdChanged,
                    initialGatewayCookies: initialGatewayCookies
                )
            } catch {
                await rollbackPersistedState(dbWritten: dbWritten, credsWritten: false)
                throw error
            }
            let liveSession = sessionFor(profile: profile.withRuntimeScopedGateway())
            for cookie in initialGatewayCookies {
                liveSession.configuration.httpCookieStorage?.setCookie(cookie)
            }
            let api = LoftAPIClient(
                profileId: profile.id,
                baseURL: resolved.endpoint.url,
                credentialStore: credentialStore,
                gatewayHeaders: scopedHeaders,
                authorizedOrigin: resolved.endpoint.canonicalOrigin,
                session: liveSession
            )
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

        // Perform login in staged mode (`deviceId: nil`, `persistCredentials: false`) so we NEVER revoke the
        // old server session or overwrite formal Keychain credentials before SQLite & Keychain commit succeed.
        var stagedLoginResp: DeviceLoginResponse? = nil
        if !password.isEmpty {
            let stagedAPI = LoftAPIClient(
                profileId: profile.id,
                baseURL: resolved.endpoint.url,
                credentialStore: credentialStore,
                gatewayHeaders: scopedHeaders,
                authorizedOrigin: resolved.endpoint.canonicalOrigin,
                session: stagedSession
            )
            let deviceName = Host.current().localizedName ?? "Mac"
            stagedLoginResp = try await stagedAPI.deviceLogin(
                name: username?.isEmpty == true ? nil : username,
                password: password,
                deviceName: deviceName,
                platform: "macos",
                deviceId: nil,
                persistCredentials: false
            )
        }

        // Persist SQLite profile, new device credentials & Keychain gateway secrets with full symmetric rollback.
        var dbWritten = false
        var credsWritten = false
        do {
            try await database?.upsertServerProfile(profile)
            dbWritten = true
            if let loginResp = stagedLoginResp {
                let newCreds = DeviceCredentials(
                    deviceId: loginResp.deviceId,
                    accessToken: loginResp.accessToken,
                    refreshToken: loginResp.refreshToken,
                    expiresAt: loginResp.expiresAt,
                    refreshExpiresAt: loginResp.refreshExpiresAt,
                    user: loginResp.user
                )
                try credentialStore.saveCredentials(newCreds, forServerProfileId: profile.id)
                credsWritten = true
            }
            try commitStagedGatewayCredentials(
                profileId: profile.id,
                cfAccessClientId: effectiveClientId,
                cfAccessClientSecret: cfAccessClientSecret,
                normalizedNewOrigins: normalizedNewOrigins,
                wanOriginChanged: wanOriginChanged,
                cfClientIdChanged: cfClientIdChanged,
                initialGatewayCookies: initialGatewayCookies
            )
        } catch {
            await rollbackPersistedState(dbWritten: dbWritten, credsWritten: credsWritten)
            throw error
        }

        // All validation & persistence succeeded: update owner identity immediately before merge check (fixes P0-05).
        if let loginResp = stagedLoginResp {
            currentUserByServer[profile.id] = loginResp.user
        }

        // Apply to live session & state.
        clearResolvedTLSTrustPrompts(serverProfileId: profile.id)
        let liveSession = sessionFor(profile: profile.withRuntimeScopedGateway())
        for cookie in initialGatewayCookies {
            liveSession.configuration.httpCookieStorage?.setCookie(cookie)
        }
        let api = LoftAPIClient(
            profileId: profile.id,
            baseURL: resolved.endpoint.url,
            credentialStore: credentialStore,
            gatewayHeaders: scopedHeaders,
            authorizedOrigin: resolved.endpoint.canonicalOrigin,
            session: liveSession
        )

        profiles.removeAll { $0.id == profile.id }
        profiles.insert(profile, at: 0)
        resolvedEndpoints[profile.id] = resolved
        apiClients[profile.id] = api
        // If this profile shares a serverId (and compatible account) with an already-configured server,
        // merge immediately instead of waiting for next app launch.
        if let sid = profile.serverId, !sid.isEmpty,
           profiles.filter({ $0.serverId == sid }).count > 1 {
            if await mergeDuplicateProfilesByServerId() {
                return
            }
        }
        await connectServer(profile)
    }

    private func commitStagedGatewayCredentials(
        profileId: String,
        cfAccessClientId: String?,
        cfAccessClientSecret: String?,
        normalizedNewOrigins: Set<String>,
        wanOriginChanged: Bool,
        cfClientIdChanged: Bool,
        initialGatewayCookies: [HTTPCookie]
    ) throws {
        if let secret = cfAccessClientSecret, !secret.isEmpty, let clientId = cfAccessClientId, !clientId.isEmpty {
            let bound = normalizedNewOrigins.sorted().joined(separator: ",")
            try credentialStore.saveSecret(secret, account: "cf-secret:\(profileId)")
            try credentialStore.saveSecret(bound, account: "cf-secret-origins:\(profileId)")
            try credentialStore.saveSecret(clientId, account: "cf-secret-client-id:\(profileId)")
        } else if cfAccessClientId == nil || wanOriginChanged || cfClientIdChanged {
            try credentialStore.deleteSecret(account: "cf-secret:\(profileId)")
            try credentialStore.deleteSecret(account: "cf-secret-origins:\(profileId)")
            try credentialStore.deleteSecret(account: "cf-secret-client-id:\(profileId)")
        }
        if !initialGatewayCookies.isEmpty {
            try persistGatewayCookiesThrowing(initialGatewayCookies, forProfileId: profileId)
        }
    }

    /// Loads stored Cloudflare Access secret ONLY when runtime gateway scope, Keychain origin binding,
    /// AND Keychain Client ID binding all match (blocks cross-origin and changed-clientId reuse, fixes P0-01).
    func loadBoundCFSecretThrowing(for profile: ServerProfile) throws -> String? {
        let effectiveGateway = profile.runtimeScopedGateway()
        guard effectiveGateway.allowedOrigins.count == 1,
              let targetOrigin = effectiveGateway.allowedOrigins.first?.lowercased(),
              let targetClientId = effectiveGateway.cfAccessClientId, !targetClientId.isEmpty else {
            return nil
        }
        guard let secret = try credentialStore.loadSecret(account: "cf-secret:\(profile.id)"), !secret.isEmpty else {
            return nil
        }
        guard let boundRaw = try credentialStore.loadSecret(account: "cf-secret-origins:\(profile.id)"), !boundRaw.isEmpty else {
            return nil
        }
        let boundList = boundRaw.split(separator: ",").map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }.filter { !$0.isEmpty }
        // Legacy multi-origin Keychain bindings (> 1 origin) are strictly refused until user explicitly re-confirms.
        guard boundList.count == 1, boundList[0] == targetOrigin else {
            return nil
        }
        if let boundClientId = try credentialStore.loadSecret(account: "cf-secret-client-id:\(profile.id)"),
           !boundClientId.isEmpty,
           boundClientId != targetClientId {
            return nil
        }
        return secret
    }

    func loadBoundCFSecret(for profile: ServerProfile) -> String? {
        try? loadBoundCFSecretThrowing(for: profile)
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
        activityByConv = activityByConv.filter { !$0.key.hasPrefix("\(profile.id)::") }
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
        skillsRevisionByServer[profile.id] = nil
        menuBarQuotaItems.removeAll { $0.hasPrefix("\(profile.id):") }
        menuBarMetricItems.removeAll { $0.hasPrefix("\(profile.id):") }
        sidebarRemoteByServer.removeValue(forKey: profile.id)
        sidebarNavByServer.removeValue(forKey: profile.id)
        if selectedServerFilterId == profile.id { selectedServerFilterId = nil }
        if lastStageServer == profile.id { rememberStage(nil) }
        liveRemoteSessions = liveRemoteSessions.filter { $0.value != profile.id }
        if sidebarCreationServerId == profile.id { sidebarCreationServerId = nil }
        loadedProjectDirs = loadedProjectDirs.filter { !$0.hasPrefix("\(profile.id)::") }
    }

    func removeServer(_ profile: ServerProfile) async {
        // Invalidate all in-flight async connection/sync tasks immediately (fixes P1-06)
        connectionGenerations[profile.id] = (connectionGenerations[profile.id] ?? 0) &+ 1
        recoveryTasks.removeValue(forKey: profile.id)?.cancel()
        pendingUpgradeProfiles.remove(profile.id)
        reconnectTasks.removeValue(forKey: profile.id)?.cancel()
        reconnectAttempts.removeValue(forKey: profile.id)
        consecutiveAuthRecoveries.removeValue(forKey: profile.id)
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
        removeTLSTrustPrompts(forServerProfileId: profile.id)
        purgeProfileRuntimeState(for: profile)
        openTabs.removeAll { $0.serverProfileId == profile.id }
        if activeTab?.serverProfileId == profile.id { activeTab = openTabs.last }
        // Clean device credentials, CF secret, origin/clientId binding, gateway cookies, and cascade-delete SQLite cache (fixes P1-06)
        try? credentialStore.deleteCredentials(forServerProfileId: profile.id)
        try? credentialStore.deleteSecret(account: "cf-secret:\(profile.id)")
        try? credentialStore.deleteSecret(account: "cf-secret-origins:\(profile.id)")
        try? credentialStore.deleteSecret(account: "cf-secret-client-id:\(profile.id)")
        try? credentialStore.deleteSecret(account: "gateway-cookies:\(profile.id)")
        try? await database?.deleteServerProfile(id: profile.id)
    }

    private func purgeProfileRuntimeState(for profile: ServerProfile) {
        let prefix = "\(profile.id)::"
        discardStagedUploads(for: profile.id)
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
        channelRevisions = channelRevisions.filter { !$0.key.hasPrefix(prefix) }
        sessionFeedback = sessionFeedback.filter { !$0.key.hasPrefix(prefix) }
        if requestedWorkspace?.server == profile.id { requestedWorkspace = nil }
        channelHasMoreById = channelHasMoreById.filter { !$0.key.hasPrefix(prefix) }
        channelScheduleById = channelScheduleById.filter { !$0.key.hasPrefix(prefix) }
        draftTextByConv = draftTextByConv.filter { !$0.key.hasPrefix(prefix) }
        quoteByConv = quoteByConv.filter { !$0.key.hasPrefix(prefix) }
        draftTextByChannelBucket = draftTextByChannelBucket.filter { !$0.key.hasPrefix(prefix) }
        quoteByChannelBucket = quoteByChannelBucket.filter { !$0.key.hasPrefix(prefix) }
        mentionedBotIdsByChannelBucket = mentionedBotIdsByChannelBucket.filter { !$0.key.hasPrefix(prefix) }
        preferredBotByChannelBucket = preferredBotByChannelBucket.filter { !$0.key.hasPrefix(prefix) }
        pendingModels = pendingModels.filter { !$0.key.hasPrefix(prefix) }
        sentMessagePins = sentMessagePins.filter { !$0.key.hasPrefix(prefix) }
        pendingSentPins = pendingSentPins.filter { !$0.key.hasPrefix(prefix) }
        queuedSentPins = queuedSentPins.filter { !$0.key.hasPrefix(prefix) }
        outboxByConv = outboxByConv.filter { !$0.key.hasPrefix(prefix) }
        liveStatusByConv = liveStatusByConv.filter { !$0.key.hasPrefix(prefix) }
        modelsByConv = modelsByConv.filter { !$0.key.hasPrefix(prefix) }
        activeTurnIdByConv = activeTurnIdByConv.filter { !$0.key.hasPrefix(prefix) }
        steerIds = steerIds.filter { !$0.key.hasPrefix(prefix) }
        pendingUserRows = pendingUserRows.filter { !$0.key.hasPrefix(prefix) }
        editFocusByBucket = editFocusByBucket.filter { !$0.key.hasPrefix(prefix) }
        historyGeneration = historyGeneration.filter { !$0.key.hasPrefix(prefix) }
        directStreams = directStreams.filter { !$0.key.hasPrefix(prefix) }
        deletedChannelMessages = deletedChannelMessages.filter { !$0.hasPrefix(prefix) }
        lastHubSeqByConv = lastHubSeqByConv.filter { !$0.key.hasPrefix(prefix) }
        channelMessageTopicMap = channelMessageTopicMap.filter { !$0.key.hasPrefix(prefix) }
        pendingChannelDeltas = pendingChannelDeltas.filter { !$0.key.hasPrefix(prefix) }
        serverEpochByProfile.removeValue(forKey: profile.id)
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

    func persistGatewayCookiesThrowing(_ cookies: [HTTPCookie], forProfileId profileId: String) throws {
        let stored = cookies.compactMap(StoredGatewayCookie.init(cookie:))
        guard !stored.isEmpty else { return }
        let data = try JSONEncoder().encode(stored)
        guard let json = String(data: data, encoding: .utf8) else {
            throw KeychainStoreError.invalidData
        }
        try credentialStore.saveSecret(json, account: "gateway-cookies:\(profileId)")
    }

    func persistGatewayCookies(_ cookies: [HTTPCookie], forProfileId profileId: String) {
        try? persistGatewayCookiesThrowing(cookies, forProfileId: profileId)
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

    func enqueueTLSTrustPrompt(_ prompt: PendingTLSTrustPrompt) {
        if !queuedTLSTrustPrompts.contains(prompt) {
            queuedTLSTrustPrompts.append(prompt)
        }
        if pendingTLSTrustPrompt == nil {
            pendingTLSTrustPrompt = queuedTLSTrustPrompts.first
        }
    }

    /// Idempotently dismisses a specific TLS prompt by ID.
    /// Synchronously clears `pendingTLSTrustPrompt` to `nil` and defers advancing to the next queued prompt
    /// onto the next MainActor turn so SwiftUI's `isPresented.set(false)` firing immediately after the
    /// Cancel button action sees `nil` and NEVER double-dequeues the second server's prompt (fixes P1-01).
    func dismissTLSTrustPrompt(id: String) {
        guard pendingTLSTrustPrompt?.id == id || queuedTLSTrustPrompts.contains(where: { $0.id == id }) else {
            return
        }
        queuedTLSTrustPrompts.removeAll { $0.id == id }
        if pendingTLSTrustPrompt?.id == id {
            pendingTLSTrustPrompt = nil
            scheduleNextTLSTrustPromptIfNeeded()
        }
    }

    private func scheduleNextTLSTrustPromptIfNeeded() {
        guard pendingTLSTrustPrompt == nil, !queuedTLSTrustPrompts.isEmpty else { return }
        Task { @MainActor [weak self] in
            guard let self, self.pendingTLSTrustPrompt == nil else { return }
            self.pendingTLSTrustPrompt = self.queuedTLSTrustPrompts.first
        }
    }

    func dismissCurrentTLSTrustPrompt() {
        guard let current = pendingTLSTrustPrompt else { return }
        dismissTLSTrustPrompt(id: current.id)
    }

    private func removeTLSTrustPrompts(forServerProfileId serverProfileId: String) {
        queuedTLSTrustPrompts.removeAll { $0.serverProfileId == serverProfileId }
        if pendingTLSTrustPrompt?.serverProfileId == serverProfileId {
            pendingTLSTrustPrompt = nil
            scheduleNextTLSTrustPromptIfNeeded()
        }
    }

    private func clearResolvedTLSTrustPrompts(serverProfileId: String) {
        removeTLSTrustPrompts(forServerProfileId: serverProfileId)
    }

    func trustObservedTLSCertificate(_ prompt: PendingTLSTrustPrompt) async {
        dismissTLSTrustPrompt(id: prompt.id)
        guard let idx = profiles.firstIndex(where: { $0.id == prompt.serverProfileId }) else { return }
        var updated = profiles[idx]
        updated.trustedTLSCertFingerprints[prompt.host.lowercased()] = prompt.fingerprint.lowercased()
        updated.updatedAt = Date()
        profiles[idx] = updated
        trustDelegatesByServer[prompt.serverProfileId]?.updatePinnedFingerprint(prompt.fingerprint, forHost: prompt.host)
        try? await database?.upsertServerProfile(updated)
        // Re-lookup by profile ID after suspension in case profiles changed concurrently.
        guard let latest = profiles.first(where: { $0.id == prompt.serverProfileId }) else { return }
        await connectServer(latest)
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
        let runtimeProfile = profile.withRuntimeScopedGateway()
        let cfSecret = loadBoundCFSecret(for: runtimeProfile)
        let session = sessionFor(profile: runtimeProfile)
        trustDelegatesByServer[profile.id]?.clearObservedFingerprints()
        let router = EndpointRaceRouter(prober: URLEndpointProber(session: session))

        do {
            let resolved = try await router.resolveWithDiagnostics(profile: runtimeProfile, cfAccessClientSecret: cfSecret)
            guard connectionGenerations[profile.id] == gen else { return }
            resolvedEndpoints[profile.id] = resolved
            clearResolvedTLSTrustPrompts(serverProfileId: profile.id)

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
                await existing.updateEndpoint(
                    baseURL: resolved.endpoint.url,
                    gatewayHeaders: scopedHeaders,
                    authorizedOrigin: resolved.endpoint.canonicalOrigin
                )
                api = existing
            } else {
                api = LoftAPIClient(
                    profileId: profile.id,
                    baseURL: resolved.endpoint.url,
                    credentialStore: credentialStore,
                    gatewayHeaders: scopedHeaders,
                    authorizedOrigin: resolved.endpoint.canonicalOrigin,
                    session: session
                )
                apiClients[profile.id] = api
            }

            statuses[profile.id] = .connecting(resolved.endpoint.kind)
            try await refreshBootstrapThrowing(for: profile.id, api: api)
            guard connectionGenerations[profile.id] == gen else { return }

            let ws = LoftWebSocketClient(apiClient: api, session: session)
            wsClients[profile.id] = ws
            // Register the event stream BEFORE ws.connect() so fast loopback `hello` / close frames (<1ms) are never lost.
            let stream = await ws.events()
            guard connectionGenerations[profile.id] == gen else { return }
            startWSListener(profileId: profile.id, generation: gen, kind: resolved.endpoint.kind, latencyMs: resolved.latencyMs, ws: ws, stream: stream)
            // Keep status `.connecting` until actual `hello` arrives in WS listener (fixes P1-02)
            do {
                try await ws.connect()
            } catch {
                if wsClients[profile.id] === ws {
                    wsTasks.removeValue(forKey: profile.id)?.cancel()
                    wsClients.removeValue(forKey: profile.id)
                    await ws.disconnect()
                }
                throw error
            }
        } catch EndpointProbeError.gatewayLoginRequired(let url) {
            guard connectionGenerations[profile.id] == gen else { return }
            statuses[profile.id] = .gatewayAuthRequired(url)
        } catch LoftAPIError.gatewayLoginRequired(let url) {
            guard connectionGenerations[profile.id] == gen else { return }
            statuses[profile.id] = .gatewayAuthRequired(url)
        } catch LoftAPIError.missingCredentials, LoftAPIError.unauthorized {
            guard connectionGenerations[profile.id] == gen else { return }
            if let api = apiClients[profile.id], let me = try? await api.fetchMe(), me.needsSetup {
                guard connectionGenerations[profile.id] == gen else { return }
                statuses[profile.id] = .setupRequired
            } else {
                guard connectionGenerations[profile.id] == gen else { return }
                statuses[profile.id] = .authRequired
            }
        } catch let raceFailure as EndpointRaceFailure {
            guard connectionGenerations[profile.id] == gen else { return }
            var foundTLS = false
            var foundBlockingTLS = false
            let delegate = trustDelegatesByServer[profile.id]
            for ep in profile.endpoints where ep.isHTTPS {
                if let host = ep.url.host()?.lowercased(),
                   raceFailure.tlsFailedHosts.contains(host),
                   let issue = raceFailure.tlsIssuesByHost[host] ?? delegate?.lastObservedIssue(forHost: host) {
                    if case .certificateValidationFailed(let reason) = issue.kind {
                        statuses[profile.id] = .error("\(reason)（\(host)）")
                        foundTLS = true
                        foundBlockingTLS = true
                        break
                    }
                    if profile.trustedTLSCertFingerprints[host] != issue.fingerprint.lowercased() {
                        enqueueTLSTrustPrompt(PendingTLSTrustPrompt(
                            serverProfileId: profile.id,
                            serverName: profile.name,
                            host: host,
                            fingerprint: issue.fingerprint,
                            kind: issue.kind
                        ))
                        let label = issue.kind == .pinnedFingerprintMismatch
                            ? "证书指纹已变更（\(host)），请核对指纹"
                            : "证书尚未受信任（\(host)），请确认指纹"
                        statuses[profile.id] = .error(label)
                        foundTLS = true
                        foundBlockingTLS = true
                        break
                    }
                }
            }
            if let gwURL = raceFailure.gatewayLoginURL {
                if !foundBlockingTLS {
                    statuses[profile.id] = .gatewayAuthRequired(gwURL)
                }
                // If another endpoint (e.g. LAN) failed with a transient retryable error, keep auto-reconnecting!
                if raceFailure.hasRetryableNonTLSFailure {
                    scheduleReconnect(profileId: profile.id)
                }
            } else {
                if !foundTLS {
                    statuses[profile.id] = .error(raceFailure.localizedDescription)
                }
                // Even when one endpoint (e.g. self-signed LAN) failed TLS, keep auto-reconnecting
                // if another endpoint (e.g. WAN 502) failed transiently (fixes P1-02).
                if !foundTLS || raceFailure.hasRetryableNonTLSFailure {
                    scheduleReconnect(profileId: profile.id)
                }
            }
        } catch {
            guard connectionGenerations[profile.id] == gen else { return }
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
            model: dto.runtimeModel ?? dto.model,
            effort: dto.runtimeEffort ?? dto.effort,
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

    private func nextActivityRevision() -> UInt64 {
        activityClock &+= 1
        return activityClock
    }

    /// SQLite is the cold-start cache. Refreshing one server must never restore cached busy flags
    /// for other servers or for conversations outside this page. Publish before awaiting the disk write.
    private func mergeConversationPage(_ items: [BootstrapConversationDTO], server: String,
                                       revision: UInt64? = nil, refreshBots: Bool = false) -> [ConversationSummary] {
        guard !items.isEmpty else { return [] }
        var byId = Dictionary(uniqueKeysWithValues: conversations.map { ($0.id, $0) })
        var mapped: [ConversationSummary] = []
        var newer: [ConversationSummary] = []
        for dto in items {
            var conv = mapConversationDTO(dto, serverProfileId: server)
            let previous = byId[conv.id]
            conv.syncedSeq = previous?.syncedSeq ?? 0
            conv.effort = conv.effort ?? previous?.effort
            if let activity = activityByConv[conv.id], activity.revision > (revision ?? 0) {
                conv.busy = activity.busy
                if refreshBots { newer.append(conv) }
            } else if let revision, let busy = dto.busy {
                activityByConv[conv.id] = (revision, busy)
            } else {
                // Search results and imported sessions have no reliable request timestamp.
                conv.busy = previous?.busy ?? conv.busy
            }
            byId[conv.id] = conv
            mapped.append(conv)
        }
        conversations = byId.values.sorted { $0.updatedAt > $1.updatedAt }
        for conv in newer {
            updateBotBusy(profileId: server, convKey: conv.key, busy: conv.busy)
        }
        return mapped
    }

    private func refreshBootstrapThrowing(for profileId: String, api: LoftAPIClient? = nil) async throws {
        guard let client = api ?? apiClients[profileId] else { return }
        let generation = connectionGenerations[profileId]
        let revision = nextActivityRevision()
        let bootstrap = try await client.fetchBootstrap()
        guard apiClients[profileId] === client, generation == connectionGenerations[profileId] else { throw CancellationError() }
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
        if let order = bootstrap.botItemOrder, !savingSidebarOrder.contains(.init(server: profileId, bots: true)) {
            botItemOrderByServer[profileId] = order
        }
        if let dirOrder = bootstrap.dirOrder, !savingSidebarOrder.contains(.init(server: profileId, bots: false)) {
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
        configureQuota(for: profileId, policy: QuotaPolicy(enabled: bootstrap.quotaEnabled ?? true, minutes: bootstrap.quotaRefreshMin ?? 10))
        sidebarRemoteByServer[profileId] = bootstrap.remote
        sidebarNavByServer[profileId] = bootstrap.sidebarNav
        pendingInteractionsByServer[profileId] = (bootstrap.pending ?? []).filter { !isSettledTombstone(profileId: profileId, id: $0.id) }

        let mapped = mergeConversationPage(bootstrap.conversations, server: profileId, revision: revision, refreshBots: true)
        try? await database?.upsertConversations(mapped)
    }

    // MARK: - Messaging, Unified Outbox (P1-03), Attachments, Engine Switch, Interactions

    @discardableResult
    func sendDraft(for conv: ConversationSummary) async -> Bool {
        let rawOriginal = draftTextByConv[conv.id] ?? ""
        let rawTrimmed = rawOriginal.trimmingCharacters(in: .whitespacesAndNewlines)
        let staged = stagedUploadsByConv[conv.id] ?? []
        guard staged.allSatisfy(\.canQueue) else { return false }
        let capturedQuote = quoteByConv[conv.id]
        guard !rawTrimmed.isEmpty || !staged.isEmpty else { return false }

        let quotePrefix = capturedQuote.map { "> \($0.text.prefix(120))\n\n" } ?? ""
        let trimmed = quotePrefix + rawTrimmed

        // Always persist into the unified idempotent outbox FIRST; NEVER clear draft if DB fails (fixes P1-03)
        guard !mergingProfiles.contains(conv.serverProfileId) else {
            lastActionError = "正在合并重复服务器配置，请稍后重试，草稿已保留"
            return false
        }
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
            uploadIds: staged.compactMap(\.uploadID),
            localFilePaths: staged.compactMap(\.localPath),
            attachments: structuredAttachments,
            ownerUserId: knownUserId(for: conv.serverProfileId)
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
        // Keep the current assistant as the streaming tail. Queued inputs wait for their turn before scrolling.
        let waiting = conv.busy || messagesByConv[conv.id]?.contains(where: { $0.isStreaming }) == true
        beginSentPin(bucket: conv.id, entry: entry, waitForStart: waiting)
        if !waiting {
            messagesByConv[conv.id, default: []].append(optimistic)
        }

        Task { [weak self] in
            await self?.flushOutbox(forServerProfileId: conv.serverProfileId)
        }
        return true
    }

    func cachedAgentCommands(serverProfileId: String, agent: String, cwd: String?) -> [CustomSlashCommand]? {
        agentCommandsCache["\(serverProfileId)::\(agent)::\(cwd ?? "")"]
    }

    func loadAgentCommandsIfNeeded(serverProfileId: String, agent: String, convKey: String?, cwd: String?) async {
        let cacheKey = "\(serverProfileId)::\(agent)::\(cwd ?? "")"
        if agentCommandsCache[cacheKey] != nil { return }
        guard let api = apiClients[serverProfileId] else { return }
        if let list = try? await api.fetchAgentCommands(agent: agent, convKey: convKey) {
            agentCommandsCache[cacheKey] = list
        }
    }

    func sendOpenUIAssistantPrompt(serverProfileId: String, convKey: String, prompt: String, payload: [String: String]) async {
        let extra = payload.isEmpty ? "" : "\n" + payload.map { "\($0.key): \($0.value)" }.joined(separator: ", ")
        let text = (prompt + extra).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        guard !mergingProfiles.contains(serverProfileId) else {
            lastActionError = "正在合并重复服务器配置，请稍后重试"
            return
        }
        guard let db = database else {
            lastActionError = "本地发送队列未就绪"
            return
        }
        let entry = OutboxEntry(
            kind: .conv,
            serverProfileId: serverProfileId,
            convKey: convKey,
            text: text,
            ownerUserId: knownUserId(for: serverProfileId)
        )
        openUISkipCommandIds.insert(entry.clientMsgId)
        do {
            try await db.enqueueOutbox(entry)
            beginSentPin(bucket: "\(serverProfileId)::\(convKey)", entry: entry, waitForStart: true)
            await reloadOutbox()
            Task { [weak self] in
                await self?.flushOutbox(forServerProfileId: serverProfileId)
            }
        } catch {
            openUISkipCommandIds.remove(entry.clientMsgId)
            lastActionError = "交互提交失败：\(error.localizedDescription)"
        }
    }

    /// Keep the local copy until the outbox receives an acknowledgement. The same upload
    /// pipeline handles online and offline drafts, including channel messages without text.
    func stageFileURLs(_ urls: [URL], target: ChatTarget) {
        guard target.channel?.archivedAt == nil else { return }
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
            stageAttachment(data, name: url.lastPathComponent, server: target.server, bucket: target.bucket)
        }
        uploadStagedFiles(for: target)
    }

    func stageAttachment(_ data: Data, name: String, server: String, bucket: String) {
        guard bucket.hasPrefix(server + "::") else { return }
        guard !mergingProfiles.contains(server) else {
            lastActionError = "正在合并重复服务器配置，请稍后重试"
            return
        }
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
                         size: Int64(data.count), localPath: path)
        )
    }

    func removeStagedUpload(id: String, target: ChatTarget) {
        let bucket = target.bucket
        guard !draftSubmissions.contains(bucket),
              let index = stagedUploadsByConv[bucket]?.firstIndex(where: { $0.id == id }),
              let upload = stagedUploadsByConv[bucket]?.remove(at: index) else { return }
        if upload.state == .uploading { draftUploadTasks.removeValue(forKey: bucket)?.cancel() }
        if let path = upload.localPath { Self.removeManagedStagingFileIfOwned(path) }
        uploadStagedFiles(for: target)
    }

    private func discardStagedUploads(for server: String) {
        for key in stagedUploadsByConv.keys where key.hasPrefix(server + "::") { discardStagedUploads(bucket: key) }
    }

    func discardStagedUploads(bucket: String) {
        draftUploadTasks.removeValue(forKey: bucket)?.cancel()
        for item in stagedUploadsByConv.removeValue(forKey: bucket) ?? [] {
            if let path = item.localPath { Self.removeManagedStagingFileIfOwned(path) }
        }
    }

    @discardableResult
    func submitChatDraft(_ target: ChatTarget) async -> Bool {
        let key = target.bucket
        guard draftSubmissions.insert(key).inserted else { return false }
        defer {
            draftSubmissions.remove(key)
            if stagedUploadsByConv[key]?.isEmpty == false { uploadStagedFiles(for: target) }
        }
        if let conv = target.conversation { return await sendDraft(for: conv) }
        guard let channel = target.channel, channel.archivedAt == nil else { return false }
        let raw = draftTextByChannelBucket[key] ?? ""
        let quote = quoteByChannelBucket[key]
        let mentions = mentionedBotIdsByChannelBucket[key] ?? []
        let route = target.routing(selected: mentions, text: raw, quote: quote, preferred: preferredBotByChannelBucket[key])
        let staged = stagedUploadsByConv[key] ?? []
        return await sendChannelMessage(serverProfileId: target.server, channelId: channel.id, text: raw,
                                          topicId: target.topic, targetBotIds: route.ids, replyToId: quote?.id,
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
        if let catalogs = try? await api.fetchAgentCatalogs(), !catalogs.isEmpty, apiClients[server] === api {
            agentCatalogsByServer[server] = catalogs
        }
    }

    func agentModels(server: String, agent: String) async throws -> [ConversationModelItem] {
        guard let api = apiClients[server] else { throw LoftAPIError.missingCredentials }
        let items = try await api.fetchAgentModels(agent: agent)
        guard apiClients[server] === api else { throw CancellationError() }
        if let idx = agentCatalogsByServer[server]?.firstIndex(where: { $0.id == agent }) {
            agentCatalogsByServer[server]?[idx].models = items
        } else {
            let label = agentsByServer[server]?.first(where: { $0.id == agent })?.label ?? agent
            var list = agentCatalogsByServer[server] ?? []
            list.append(AgentCatalogItem(id: agent, label: label, models: items))
            agentCatalogsByServer[server] = list
        }
        return items
    }

    /// Keep the optimism separate from authoritative WS state; a failure must never restore an old channel snapshot.
    func switchChatModel(_ selection: ComposerSelection, update: ModelUpdate, makeDefault: Bool) async throws -> Bool {
        let target = selection.target
        let server = target.server
        let api = try sessionClient(server)
        let key = selection.key
        guard pendingModels[key] == nil else { throw LoftAPIError.conflict("正在更新模型") }
        let next = update.preview(from: selection.active)
        let switching = selection.active.agent != next.agent
        guard target.permits(next.agent), !(switching && target.conversation?.taskId != nil) else {
            throw LoftAPIError.conflict("当前会话不支持切换到此引擎")
        }
        let setDefault = makeDefault && selection.defaultEngine != nil
        let change = update.request(topic: target.topic, current: selection.active.agent, setDefault: setDefault)
        pendingModels[key] = next
        defer { pendingModels[key] = nil }
        let result: LoftAPIClient.EngineResult?
        if let conv = target.conversation {
            let info: BootstrapConversationDTO?
            if !switching && !setDefault {
                result = nil
                info = try await api.performConversationActionWithInfo(convKey: conv.key, action: update.action, value: update.value).info
            } else {
                result = try await api.switchEngine(convKey: conv.key, change: change)
                info = result?.info
            }
            guard apiClients[server] === api else { throw CancellationError() }
            guard let info, info.key == conv.key else { throw LoftAPIError.invalidResponse }
            applyConversationInfoDTO(info, serverProfileId: server)
            if switching {
                modelsByConv[conv.id] = nil
                Task { [weak self] in
                    guard let self, let refreshed = self.conversations.first(where: { $0.id == conv.id }) else { return }
                    try? await self.loadModels(for: refreshed)
                }
            }
        } else if let channel = target.channel, let bot = selection.bot {
            result = try await api.switchChannelEngine(channelId: channel.id, botId: bot.botId, change: change)
            guard apiClients[server] === api else { throw CancellationError() }
            guard let updated = result?.channel, updated.id == channel.id else { throw LoftAPIError.invalidResponse }
            if let i = channelsByServer[server]?.firstIndex(where: { $0.id == channel.id }) {
                channelsByServer[server]?[i].bots = updated.bots
            }
        } else { throw LoftAPIError.conflict("找不到当前成员") }
        if result?.defaultUpdated == true, let id = selection.bot?.botId ?? target.conversation?.botId,
           let i = botsByServer[server]?.firstIndex(where: { $0.id == id }) {
            botsByServer[server]?[i].engine = next.agent
            botsByServer[server]?[i].agent = next.agent
        }
        return result?.deferred == true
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

    func deleteConversation(_ conv: ConversationSummary, worktree: String? = nil) async throws {
        guard let api = apiClients[conv.serverProfileId] else {
            let err = LoftAPIError.missingCredentials
            lastActionError = "连接已断开，无法删除会话"
            throw err
        }
        try await api.deleteConversation(convKey: conv.key, worktree: worktree)
        await forgetConversation(server: conv.serverProfileId, key: conv.key)
    }

    func forgetBotConversations(server: String, keys: [String]) async {
        for key in keys {
            await forgetConversation(server: server, key: key)
        }
    }

    private func forgetConversation(server: String, key: String) async {
        let id = "\(server)::\(key)"
        conversations.removeAll { $0.id == id }
        sessionInfo[id] = nil
        scheduledByConv[id] = nil
        convMetadataById[id] = nil
        activityByConv[id] = nil
        messagesByConv[id] = nil
        draftTextByConv[id] = nil
        quoteByConv[id] = nil
        discardStagedUploads(bucket: id)
        closeTab(.conversation(serverProfileId: server, convKey: key))
        try? await database?.deleteConversation(serverProfileId: server, convKey: key)
    }

    func forgetProject(server: String, result: SettingValue) async {
        dirOrderByServer[server] = result["dirOrder"].agentStrings
        for key in result["keys"].agentStrings { await forgetConversation(server: server, key: key) }
        await refreshBootstrap(for: server)
    }

    func sessionClient(_ server: String) throws -> LoftAPIClient {
        guard let api = apiClients[server] else { throw LoftAPIError.missingCredentials }
        return api
    }

    func importSessions(_ items: [BootstrapConversationDTO], server: String) async {
        let mapped = mergeConversationPage(items, server: server)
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

    func loadModels(for conv: ConversationSummary) async throws {
        let api = try sessionClient(conv.serverProfileId)
        let detail = try await api.fetchConversationModels(convKey: conv.key)
        guard apiClients[conv.serverProfileId] === api, !Task.isCancelled, pendingModels[conv.id] == nil,
              detail.agent == nil || detail.agent == conv.agent,
              let latest = conversations.first(where: { $0.id == conv.id }), latest.agent == conv.agent,
              latest.model == conv.model, latest.effort == conv.effort else { return }
        modelsByConv[conv.id] = detail
    }

    func stopConversation(_ conv: ConversationSummary) async {
        guard let api = apiClients[conv.serverProfileId] else {
            lastActionError = "连接已断开，无法停止当前回复"
            return
        }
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
        guard let api = apiClients[serverProfileId] else {
            lastActionError = "连接已断开，无法切换权限"
            return
        }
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
        guard let api = apiClients[serverProfileId] else {
            lastActionError = "连接已断开，无法切换计划模式"
            return
        }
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

    // Permission and plan responses can predate a newer turn. They do not own the busy flag.
    private func applyConversationInfoDTO(_ dto: BootstrapConversationDTO, serverProfileId: String) {
        let fullId = "\(serverProfileId)::\(dto.key)"
        sessionInfo[fullId] = dto
        if let idx = conversations.firstIndex(where: { $0.id == fullId }) {
            if let title = dto.title { conversations[idx].title = title }
            if let agent = dto.agent { conversations[idx].agent = agent }
            if let model = dto.runtimeModel ?? dto.model { conversations[idx].model = model }
            if let effort = dto.runtimeEffort ?? dto.effort { conversations[idx].effort = effort }
            if let cwd = dto.cwd { conversations[idx].cwd = cwd }
            if let worktree = dto.worktree { conversations[idx].worktreeBranch = worktree.branch }
            if let permission = dto.permission { conversations[idx].permission = permission }
            if let permissionMax = dto.permissionMax { conversations[idx].permissionMax = permissionMax }
            if let plan = dto.plan { conversations[idx].plan = plan }
            if let context = dto.context { conversations[idx].context = context }
            let saved = conversations[idx]
            Task { [weak self] in try? await self?.database?.upsertConversations([saved]) }
        }
        if var meta = convMetadataById[fullId] {
            if let permission = dto.permission { meta.permission = permission }
            if let permissionMax = dto.permissionMax { meta.permissionMax = permissionMax }
            if let plan = dto.plan { meta.plan = plan }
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
        guard staged.allSatisfy(\.canQueue) else { return false }
        guard !mergingProfiles.contains(serverProfileId) else {
            lastActionError = "正在合并重复服务器配置，请稍后重试，草稿已保留"
            return false
        }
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
            uploadIds: staged.compactMap(\.uploadID),
            localFilePaths: staged.compactMap(\.localPath),
            attachments: staged.map(\.attachment),
            replyToId: replyToId,
            quoteText: quoteText,
            ownerUserId: knownUserId(for: serverProfileId)
        )
        do {
            try await db.enqueueOutbox(entry)
        } catch {
            lastActionError = "群组消息入队失败，草稿已保留：\(error.localizedDescription)"
            return false
        }
        let bucket = channelMessageBucketKey(serverProfileId: serverProfileId, channelId: channelId, topicId: topicId)
        beginSentPin(bucket: bucket, entry: entry, waitForStart: true)
        onQueued()
        await reloadOutbox()
        Task { [weak self] in
            await self?.flushOutbox(forServerProfileId: serverProfileId)
        }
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
        do {
            try await removeQueuedEntry(entry, db: db)
            if entry.kind == .conv {
                let bucket = "\(entry.serverProfileId)::\(entry.convKey)"
                messagesByConv[bucket]?.removeAll { $0.clientMsgId == entry.clientMsgId || $0.id == entry.clientMsgId }
                removeSentPin(bucket: bucket, clientID: entry.clientMsgId)
            } else {
                let bucket = channelMessageBucketKey(serverProfileId: entry.serverProfileId, channelId: entry.convKey, topicId: entry.topicId)
                removeSentPin(bucket: bucket, clientID: entry.clientMsgId)
            }
            openUISkipCommandIds.remove(entry.clientMsgId)
            await reloadOutbox()
        } catch {
            lastActionError = "放弃发送失败：\(error.localizedDescription)"
        }
    }

    private func removeQueuedEntry(_ entry: OutboxEntry, db: LoftDatabase) async throws {
        try await db.removeOutbox(clientMsgId: entry.clientMsgId)
        for path in entry.allLocalFilePaths { Self.removeManagedStagingFileIfOwned(path) }
    }

    func stopChannel(serverProfileId: String, channelId: String, botId: String? = nil, all: Bool = false) async {
        guard let api = apiClients[serverProfileId] else {
            lastActionError = "连接已断开，无法停止群组任务"
            return
        }
        do {
            try await api.stopChannel(channelId: channelId, botId: botId, all: all, confirm: all ? channelId : nil)
        } catch {
            lastActionError = "停止群组失败：\(error.localizedDescription)"
        }
    }

    func stopChannelTask(serverProfileId: String, channelId: String, taskId: String) async {
        guard let api = apiClients[serverProfileId] else {
            lastActionError = "连接已断开，无法停止任务"
            return
        }
        do {
            try await api.stopTask(channel: channelId, task: taskId)
        } catch {
            lastActionError = "停止任务失败：\(error.localizedDescription)"
        }
    }

    private func markSettledTombstone(profileId: String, ids: [String]) {
        let now = Date()
        let cutoff = now.addingTimeInterval(-60)
        settledInteractionTombstones = settledInteractionTombstones.filter { $0.value > cutoff }
        for id in ids {
            settledInteractionTombstones["\(profileId)::\(id)"] = now
        }
    }

    private func isSettledTombstone(profileId: String, id: String) -> Bool {
        let key = "\(profileId)::\(id)"
        guard let at = settledInteractionTombstones[key] else { return false }
        if Date().timeIntervalSince(at) > 60 {
            settledInteractionTombstones.removeValue(forKey: key)
            return false
        }
        return true
    }

    private func evictIfStaleInteractionError(_ error: Error, serverProfileId: String, ids: [String]) {
        guard case LoftWSError.serverRejected(let msg) = error,
              msg.contains("已失效") || msg.contains("已经处理过") || msg.contains("已过期") else { return }
        markSettledTombstone(profileId: serverProfileId, ids: ids)
        let idSet = Set(ids)
        pendingInteractionsByServer[serverProfileId]?.removeAll { idSet.contains($0.id) }
        for id in ids {
            NotificationManager.shared.removeDeliveredApproval(serverProfileId: serverProfileId, id: id)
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
            evictIfStaleInteractionError(error, serverProfileId: serverProfileId, ids: ids)
            lastActionError = "审批提交失败：\(error.localizedDescription)"
        }
    }

    func selectQuestionOption(serverProfileId: String, id: String, questionIndex: Int, optionIndex: Int, selected: Bool) async {
        guard let ws = wsClients[serverProfileId] else {
            lastActionError = "连接已断开，请重新连接后再选择选项"
            return
        }
        do {
            try await ws.selectQuestionOption(id: id, questionIndex: questionIndex, optionIndex: optionIndex, selected: selected)
        } catch {
            evictIfStaleInteractionError(error, serverProfileId: serverProfileId, ids: [id])
            lastActionError = "选择选项失败：\(error.localizedDescription)"
        }
    }

    func submitQuestion(serverProfileId: String, id: String) async {
        guard let ws = wsClients[serverProfileId] else {
            lastActionError = "连接已断开，请重新连接后再提交回答"
            return
        }
        do {
            try await ws.submitQuestion(id: id)
        } catch {
            evictIfStaleInteractionError(error, serverProfileId: serverProfileId, ids: [id])
            lastActionError = "提交回答失败：\(error.localizedDescription)"
        }
    }

    func skipQuestion(serverProfileId: String, id: String) async {
        guard let ws = wsClients[serverProfileId] else {
            lastActionError = "连接已断开，请重新连接后再跳过"
            return
        }
        do {
            try await ws.skipQuestion(id: id)
        } catch {
            evictIfStaleInteractionError(error, serverProfileId: serverProfileId, ids: [id])
            lastActionError = "跳过提问失败：\(error.localizedDescription)"
        }
    }

    @discardableResult
    func answerQuestionText(serverProfileId: String, id: String, text: String) async -> Bool {
        guard let ws = wsClients[serverProfileId] else {
            lastActionError = "连接已断开，请重新连接后再提交作答"
            return false
        }
        do {
            try await ws.answerQuestionText(id: id, text: text)
            return true
        } catch {
            evictIfStaleInteractionError(error, serverProfileId: serverProfileId, ids: [id])
            lastActionError = "提交作答失败：\(error.localizedDescription)"
            return false
        }
    }

    // Never combine resource percentages from different hosts. The menu follows the sidebar
    // filter, then the selected conversation, even while the main window is closed.
    var usageProfile: ServerProfile? {
        if let id = selectedServerFilterId ?? activeTab?.serverProfileId ?? lastStageServer {
            return profiles.first { $0.id == id }
        }
        return profiles.first { statuses[$0.id]?.isConnected == true } ?? profiles.first
    }

    func handleRuntimeNetworkError(_ error: Error, for serverProfileId: String) {
        switch error {
        case LoftAPIError.gatewayLoginRequired(let url):
            statuses[serverProfileId] = .gatewayAuthRequired(url)
        case LoftAPIError.unauthorized:
            statuses[serverProfileId] = .authRequired
        default:
            break
        }
    }

    func canMonitor(_ id: String) -> Bool {
        guard let status = statuses[id], status.isConnected else { return false }
        let isLocal: Bool
        if case .connected(.local, _) = status { isLocal = true } else { isLocal = false }
        return (isLocal || networkSnapshot.isSatisfied) &&
            currentUserByServer[id]?.role == "admin" && !metricsUnavailable.contains(id)
    }

    private func clearUsage(for id: String) {
        metricsByServer.removeValue(forKey: id)
        quotasByServer.removeValue(forKey: id)
        quotaUpdatedAtByServer.removeValue(forKey: id)
        quotaPolicyByServer[id] = nil
        quotaErrors[id] = nil
        quotaTimers.removeValue(forKey: id)?.cancel()
        quotaInFlight[id] = nil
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
            handleRuntimeNetworkError(error, for: id)
            if case LoftAPIError.serverError(let code, _) = error, code == 403 || code == 404 {
                metricsUnavailable.insert(id)
            }
        }
    }

    private func startMetricsPoller() {
        metricsTimerTask?.cancel()
        metricsTimerTask = Task { [weak self] in
            while !Task.isCancelled {
                let sec = max(3, min(300, self?.metricsRefreshSec ?? 10))
                do { try await Task.sleep(for: .seconds(sec)) } catch { return }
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
                let activeIds = targetIds.filter { self.canMonitor($0) }
                await withTaskGroup(of: Void.self) { group in
                    for id in activeIds {
                        group.addTask { await self.refreshMetrics(for: id) }
                    }
                }
            }
        }
    }

    func configureQuota(for id: String, policy: QuotaPolicy) {
        guard quotaPolicyByServer[id] != policy else { return }
        quotaPolicyByServer[id] = policy
        quotaErrors[id] = nil
        if !policy.enabled {
            quotasByServer[id] = []
            quotaUpdatedAtByServer[id] = nil
        }
        scheduleQuota(for: id)
    }

    // One deadline per host. A completed turn may bring the next refresh forward,
    // but never asks a slow CLI twice during the server's one-minute cache window.
    private func scheduleQuota(for id: String, afterTurn: Bool = false) {
        quotaTimers.removeValue(forKey: id)?.cancel()
        guard statuses[id]?.isConnected == true, let policy = quotaPolicyByServer[id],
              let delay = policy.delay(afterTurn: afterTurn, lastUpdate: quotaUpdatedAtByServer[id]) else { return }
        quotaTimers[id] = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(delay)) } catch { return }
            guard let self, !Task.isCancelled, self.statuses[id]?.isConnected == true else { return }
            self.quotaTimers[id] = nil
            await self.refreshQuota(for: id)
        }
    }

    func refreshQuota(for profileId: String, force: Bool = false) async {
        guard let api = apiClients[profileId], quotaPolicyByServer[profileId]?.enabled != false,
              let generation = connectionGenerations[profileId], quotaInFlight[profileId] != generation else { return }
        let user = currentUserByServer[profileId]?.id
        quotaInFlight[profileId] = generation
        defer {
            if quotaInFlight[profileId] == generation {
                quotaInFlight[profileId] = nil
                scheduleQuota(for: profileId)
            }
        }
        func current() -> Bool {
            apiClients[profileId] === api && connectionGenerations[profileId] == generation &&
                user == currentUserByServer[profileId]?.id && quotaPolicyByServer[profileId]?.enabled != false
        }
        do {
            let response = try await api.fetchQuotas(force: force)
            guard current() else { return }
            quotaErrors[profileId] = nil
            if response.disabled == true {
                configureQuota(for: profileId, policy: .init(enabled: false, minutes: quotaPolicyByServer[profileId]?.minutes ?? 10))
            } else {
                quotasByServer[profileId] = response.quotas
                quotaUpdatedAtByServer[profileId] = Date()
            }
        } catch {
            if current() && !Task.isCancelled {
                quotaErrors[profileId] = error.localizedDescription
                handleRuntimeNetworkError(error, for: profileId)
            }
        }
    }

    func refreshAllQuotas(force: Bool = false) async {
        let connectedIds = profiles.map(\.id).filter { statuses[$0]?.isConnected == true }
        await withTaskGroup(of: Void.self) { group in
            for id in connectedIds {
                group.addTask { await self.refreshQuota(for: id, force: force) }
            }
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

    func listMemoTree(serverProfileId: String, sourceId: String, path: String, owner: String? = nil) async -> MemoTreeResponse? {
        guard let api = apiClients[serverProfileId] else { return nil }
        return try? await api.listMemoTree(sourceId: sourceId, path: path, owner: owner)
    }

    func readMemoFile(serverProfileId: String, sourceId: String, path: String, owner: String? = nil) async -> MemoFileResponse? {
        guard let api = apiClients[serverProfileId] else { return nil }
        return try? await api.readMemoFile(sourceId: sourceId, path: path, owner: owner)
    }

    func saveMemoFile(serverProfileId: String, sourceId: String, path: String, text: String, version: String?, owner: String? = nil) async throws -> MemoSaveResponse {
        guard let api = apiClients[serverProfileId] else { throw LoftAPIError.missingCredentials }
        return try await api.saveMemoFile(sourceId: sourceId, path: path, text: text, version: version, owner: owner)
    }

    func syncDirectoryFromServer(profileId: String) async throws -> Int {
        let api = try sessionClient(profileId)
        let dir = try await api.fetchDirectory()
        guard try sessionClient(profileId) === api else { throw CancellationError() }
        var added = 0
        for item in dir.list {
            let itemServerId = (item.serverId?.isEmpty == false && item.serverId?.hasPrefix("legacy:") != true) ? item.serverId : nil
            var rawEndpoints = item.endpoints ?? []
            if rawEndpoints.isEmpty, let url = URL(string: item.url) {
                rawEndpoints = [ServerEndpoint(kind: LegacyDesktopImporter.classifyEndpointKind(for: url), url: url)]
            }
            // Always verify & re-classify every remote-advertised endpoint from its actual URL host
            // so untrusted directory entries cannot spoof `.local` / `.lan` / `.wan`.
            let endpoints: [ServerEndpoint] = rawEndpoints.map { ep in
                let inferred = LegacyDesktopImporter.classifyEndpointKind(for: ep.url)
                return ServerEndpoint(id: ep.id, kind: inferred, url: ep.url, label: ep.label, priority: ep.priority)
            }
            guard !endpoints.isEmpty else { continue }
            let incomingNonLocalOrigins = Set(endpoints.filter { $0.kind == .wan || $0.kind == .overlay }.map(\.canonicalOrigin))
            let baseDirectoryId = "hub_\(profileId)_\(item.id)"

            // 1. Exact serverId match (authoritative identity)
            var matchedIndex: Int? = nil
            if let sid = itemServerId {
                matchedIndex = profiles.firstIndex(where: { $0.serverId == sid })
            }
            // 2. Stable directory-entry ID match (prevents duplicate IDs & SQLite overwrites on repeated syncs, fixes P0-04).
            //    If the existing profile with `baseDirectoryId` belongs to a DIFFERENT confirmed `serverId`,
            //    NEVER overwrite or reuse its credential/session namespace — allocate a fresh independent profile ID below.
            if matchedIndex == nil,
               let sameIdIdx = profiles.firstIndex(where: { $0.id == baseDirectoryId }) {
                let existingAtId = profiles[sameIdIdx]
                let existingSid = (existingAtId.serverId?.isEmpty == false && existingAtId.serverId?.hasPrefix("legacy:") != true)
                    ? existingAtId.serverId : nil
                let identityConflict = (existingSid != nil && itemServerId != nil && existingSid != itemServerId)
                if !identityConflict {
                    matchedIndex = sameIdIdx
                }
            }
            // 3. Fallback origin match ONLY when neither side has a conflicting serverId,
            //    and ONLY on globally meaningful WAN/overlay origins (never merge distinct hosts on 127.0.0.1/LAN IP).
            if matchedIndex == nil && !incomingNonLocalOrigins.isEmpty {
                matchedIndex = profiles.firstIndex(where: { p in
                    if let pSid = p.serverId, !pSid.isEmpty, !pSid.hasPrefix("legacy:"),
                       let sid = itemServerId, pSid != sid {
                        return false
                    }
                    return p.endpoints.contains {
                        ($0.kind == .wan || $0.kind == .overlay) && incomingNonLocalOrigins.contains($0.canonicalOrigin)
                    }
                })
            }

            if let existingIdx = matchedIndex {
                var existing = profiles[existingIdx]
                // Never merge when both profiles have explicit conflicting serverIds!
                if let pSid = existing.serverId, !pSid.isEmpty, !pSid.hasPrefix("legacy:"),
                   let sid = itemServerId, pSid != sid {
                    continue
                }
                // Only merge new HTTPS or loopback endpoints; directory sync MUST NEVER auto-accept
                // unapproved remote plaintext HTTP endpoints even if the profile previously allowed one.
                var existingOrigins = Set(existing.endpoints.map(\.canonicalOrigin))
                var changed = false
                if existing.serverId == nil, let sid = itemServerId {
                    existing.serverId = sid
                    changed = true
                }
                for ep in endpoints where existingOrigins.insert(ep.canonicalOrigin).inserted {
                    guard ep.isLoopback || ep.isHTTPS else { continue }
                    existing.endpoints.append(ep)
                    changed = true
                }
                if changed {
                    existing.endpoints.sort { $0.effectivePriority < $1.effectivePriority }
                    existing.updatedAt = Date()
                    profiles[existingIdx] = existing
                    try? await database?.upsertServerProfile(existing)
                }
                continue
            }

            // Guarantee a collision-free profile ID so a changed serverId at the same directory slot
            // NEVER overwrites the previous server's SQLite row or inherits its Keychain/session namespace.
            var newProfileId = baseDirectoryId
            if profiles.contains(where: { $0.id == newProfileId }) {
                if let sid = itemServerId {
                    newProfileId = "\(baseDirectoryId)_\(sid)"
                }
                while profiles.contains(where: { $0.id == newProfileId }) {
                    newProfileId = "\(baseDirectoryId)_\(UUID().uuidString.prefix(8).lowercased())"
                }
            }
            let peer = ServerProfile(
                id: newProfileId,
                serverId: itemServerId,
                name: item.name,
                icon: item.icon ?? "🌐",
                endpoints: endpoints,
                allowInsecureRemoteHTTP: false
            )
            try await database?.upsertServerProfile(peer)
            profiles.append(peer)
            added += 1
            Task { await connectServer(peer) }
        }
        return added
    }

    func refreshLocalServerStatus() async {
        let snapshot = await inspectLocalServer()
        if !Task.isCancelled { localServerSnapshot = snapshot }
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
        await withTaskGroup(of: Void.self) { group in
            for profile in imported {
                group.addTask { await self.connectServer(profile) }
            }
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
                    // Debounce rapid path transitions without blocking the update stream.
                    self.netDebounceTask?.cancel()
                    self.netDebounceTask = Task { [weak self] in
                        try? await Task.sleep(for: .milliseconds(500))
                        guard let self, !Task.isCancelled, self.networkSnapshot.isSatisfied else { return }
                        await self.handleNetworkTransition()
                    }
                } else {
                    lastGen = snapshot.generation
                }
            }
        }
    }

    private func startWakeWatcher() {
        if let wakeObserver {
            NSWorkspace.shared.notificationCenter.removeObserver(wakeObserver)
        }
        wakeObserver = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didWakeNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self else { return }
                // Allow Wi-Fi/DHCP a brief moment to settle after wake, then verify/recover remote links.
                try? await Task.sleep(for: .milliseconds(1500))
                guard !Task.isCancelled else { return }
                await self.handleSystemWake()
            }
        }
    }

    /// Reconnects failed/offline servers immediately on network change, while coalescing wake and
    /// path-change recovery per server so overlapping events never run duplicate probes or tear down healthy streams.
    func handleNetworkTransition() async {
        await runCoalescedRecovery(allowHigherPriorityUpgrade: true)
    }

    /// After macOS wake from sleep, reconnect offline/errored servers and actively ping connected remote
    /// WebSockets so half-open post-sleep TCP sockets recover within seconds.
    func handleSystemWake() async {
        await runCoalescedRecovery(allowHigherPriorityUpgrade: false)
    }

    private func runCoalescedRecovery(allowHigherPriorityUpgrade: Bool) async {
        let snapshotProfiles = profiles
        var tasks: [Task<Void, Never>] = []
        for profile in snapshotProfiles {
            let status = statuses[profile.id]
            switch status {
            case .connected(.local, _), .authRequired, .gatewayAuthRequired, .setupRequired, .serverUpgradeRequired, .probing, .connecting:
                // Never disturb loopback, user-action-gated, or already-in-flight connections.
                continue
            case .connected, .error, .offline, .none:
                // Coalesce concurrent wake & network-path triggers into one recovery task per server,
                // while preserving any higher-priority upgrade request arriving mid-wake (fixes P1-04).
                if allowHigherPriorityUpgrade {
                    pendingUpgradeProfiles.insert(profile.id)
                }
                if let existing = recoveryTasks[profile.id] {
                    tasks.append(existing)
                    continue
                }
                let task = Task { [weak self] in
                    guard let self else { return }
                    defer {
                        self.recoveryTasks.removeValue(forKey: profile.id)
                        self.pendingUpgradeProfiles.remove(profile.id)
                    }
                    guard let latest = self.profiles.first(where: { $0.id == profile.id }) else { return }
                    switch self.statuses[latest.id] {
                    case .connected(.local, _), .authRequired, .gatewayAuthRequired, .setupRequired, .serverUpgradeRequired, .probing, .connecting:
                        return
                    case .connected:
                        let shouldUpgradeInitially = allowHigherPriorityUpgrade || (self.pendingUpgradeProfiles.remove(latest.id) != nil)
                        await self.verifyOrUpgradeConnectedServer(latest, allowUpgrade: shouldUpgradeInitially)
                        // If a network transition requested upgrade while wake liveness check was in flight, run upgrade probe now.
                        if !shouldUpgradeInitially && self.pendingUpgradeProfiles.remove(latest.id) != nil {
                            if let refreshed = self.profiles.first(where: { $0.id == latest.id }),
                               case .connected = self.statuses[refreshed.id] {
                                await self.probeHigherPriorityUpgradeIfConnected(refreshed)
                            }
                        }
                    case .error, .offline, .none:
                        self.pendingUpgradeProfiles.remove(latest.id)
                        self.reconnectAttempts.removeValue(forKey: latest.id)
                        await self.connectServer(latest)
                    }
                }
                recoveryTasks[profile.id] = task
                tasks.append(task)
            }
        }
        for task in tasks { await task.value }
    }

    private func verifyOrUpgradeConnectedServer(_ profile: ServerProfile, allowUpgrade: Bool) async {
        let gen = connectionGenerations[profile.id]
        if let ws = wsClients[profile.id] {
            let alive = await ws.probeLivenessNow(timeoutSeconds: 5)
            guard alive, connectionGenerations[profile.id] == gen else { return }
        }
        guard allowUpgrade else { return }
        await probeHigherPriorityUpgradeIfConnected(profile, expectedGeneration: gen)
    }

    private func probeHigherPriorityUpgradeIfConnected(_ profile: ServerProfile, expectedGeneration: UInt64? = nil) async {
        let gen = expectedGeneration ?? connectionGenerations[profile.id]
        guard case .connected = statuses[profile.id],
              let current = resolvedEndpoints[profile.id] else {
            return
        }
        let higherPriorityEndpoints = profile.endpoints.filter {
            $0.effectivePriority < current.endpoint.effectivePriority
        }
        guard !higherPriorityEndpoints.isEmpty else { return }
        var probeProfile = profile.withRuntimeScopedGateway()
        probeProfile.endpoints = higherPriorityEndpoints
        let cfSecret = loadBoundCFSecret(for: profile.withRuntimeScopedGateway())
        let session = sessionFor(profile: profile)
        let router = EndpointRaceRouter(prober: URLEndpointProber(session: session), timeout: 2.0, higherPriorityGracePeriod: 0.3)
        if let better = try? await router.resolve(profile: probeProfile, cfAccessClientSecret: cfSecret),
           connectionGenerations[profile.id] == gen,
           better.endpoint.effectivePriority < current.endpoint.effectivePriority,
           statuses[profile.id]?.isConnected == true,
           voiceCall.activeServerProfileId != profile.id {
            await connectServer(profile)
        }
    }

    private func startWSListener(
        profileId: String,
        generation: UInt64,
        kind: EndpointKind,
        latencyMs: Int,
        ws: LoftWebSocketClient,
        stream: AsyncStream<LoftWSEvent>
    ) {
        wsTasks[profileId]?.cancel()
        wsTasks[profileId] = Task { [weak self] in
            for await event in stream {
                guard let self, !Task.isCancelled, self.connectionGenerations[profileId] == generation else { return }
                switch event {
                case .connected(let epoch, _, _):
                    // Mark `.connected` ONLY after server `hello` succeeds (fixes P1-02)
                    if self.serverEpochByProfile[profileId] != epoch {
                        if self.serverEpochByProfile[profileId] != nil {
                            for id in self.lastHubSeqByConv.keys where id.hasPrefix("\(profileId)::") {
                                self.discardDirectReplay(id)
                            }
                        }
                        self.serverEpochByProfile[profileId] = epoch
                        self.lastHubSeqByConv = self.lastHubSeqByConv.filter { !$0.key.hasPrefix("\(profileId)::") }
                    }
                    self.reconnectAttempts[profileId] = 0
                    self.consecutiveAuthRecoveries[profileId] = 0
                    self.statuses[profileId] = .connected(kind, latencyMs: latencyMs)
                    if self.lastStageServer == profileId { self.restoreWorkspace(on: profileId) }
                    Task { await self.refreshQuota(for: profileId) }
                    if self.usageProfile?.id == profileId ||
                        (self.menuBarUseCustomSelection && self.menuBarMetricItems.contains(where: { $0.hasPrefix(profileId + ":") })) {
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
                            Task { await self.syncChannelDelta(serverProfileId: profileId, channelId: chId, topicId: activeTopic, refreshRecentTail: true) }
                        }
                    }
                    if let activeTab = self.activeTab, activeTab.serverProfileId == profileId {
                        switch activeTab {
                        case .conversation(_, let key):
                            await ws.sendPresence(visible: true, foreground: true, viewingKey: key)
                        case .channel(_, let chId):
                            let activeTopic = self.channelTopicIdByKey["\(profileId)::ch::\(chId)"]
                            let viewing = activeTopic.map { "channel/\(chId)/\($0)" } ?? "channel/\(chId)"
                            await ws.sendPresence(visible: true, foreground: true, viewingKey: viewing)
                        }
                    }
                    await self.flushOutbox(forServerProfileId: profileId)

                case .gatewayAuthRequired(let url):
                    self.quotaTimers.removeValue(forKey: profileId)?.cancel()
                    if self.voiceCall.activeServerProfileId == profileId {
                        self.voiceCall.stop()
                    }
                    self.statuses[profileId] = .gatewayAuthRequired(url)

                case .forbidden(let reason):
                    self.quotaTimers.removeValue(forKey: profileId)?.cancel()
                    if self.voiceCall.activeServerProfileId == profileId {
                        self.voiceCall.stop()
                    }
                    self.statuses[profileId] = .error(reason)

                case .disconnected(let reason, let revoked, let failedToken):
                    self.quotaTimers.removeValue(forKey: profileId)?.cancel()
                    if self.voiceCall.activeServerProfileId == profileId {
                        self.voiceCall.stop()
                    }
                    if revoked {
                        let recoveries = (self.consecutiveAuthRecoveries[profileId] ?? 0) + 1
                        self.consecutiveAuthRecoveries[profileId] = recoveries
                        if recoveries > 2 {
                            // Stop infinite refresh loops when server keeps rejecting freshly rotated tokens.
                            self.statuses[profileId] = .authRequired
                        } else if let api = self.apiClients[profileId], let failedToken {
                            do {
                                _ = try await api.recoverAfterSocketAuthFailure(failedAccessToken: failedToken)
                                guard self.connectionGenerations[profileId] == generation else { return }
                                // Refresh / rotation succeeded! Reconnect in an INDEPENDENT task so we NEVER cancel our own listener task (fixes P1-02)
                                self.reconnectAttempts[profileId] = 0
                                self.scheduleReconnect(profileId: profileId, immediate: true)
                            } catch LoftAPIError.gatewayLoginRequired(let url) {
                                guard self.connectionGenerations[profileId] == generation else { return }
                                self.statuses[profileId] = .gatewayAuthRequired(url)
                            } catch LoftAPIError.unauthorized, LoftAPIError.missingCredentials {
                                guard self.connectionGenerations[profileId] == generation else { return }
                                await api.clearStoredCredentials()
                                self.statuses[profileId] = .authRequired
                            } catch {
                                guard self.connectionGenerations[profileId] == generation else { return }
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

                case .streamDelta, .streamText, .streamStep, .streamStatus, .streamState, .streamResult,
                     .streamError, .streamInterrupted, .streamUser, .queueState, .turnUpdated:
                    await self.receiveDirectEvent(event, profileId: profileId)
                    if case .streamResult = event { self.scheduleQuota(for: profileId, afterTurn: true) }

                case .historyReset(let convKey):
                    await self.resetHistory(server: profileId, key: convKey, from: 0)

                case .userAnchor(let convKey, let id, let anchor):
                    let key = "\(profileId)::\(convKey)"
                    if let i = self.messagesByConv[key]?.firstIndex(where: { $0.id == id }) {
                        self.messagesByConv[key]?[i].anchor = anchor
                        if let row = self.messagesByConv[key]?[i], row.seq > 0 {
                            _ = try? await self.database?.upsertMessages([row], serverProfileId: profileId)
                        }
                    } else if let i = self.pendingUserRows[key]?.firstIndex(where: { $0.id == id }) {
                        self.pendingUserRows[key]?[i].message.anchor = anchor
                    } else { await self.syncConversationDelta(serverProfileId: profileId, convKey: convKey) }

                case .conversationUpdated(let info):
                    if info.hidden == true {
                        await self.forgetConversation(server: profileId, key: info.key)
                        break
                    }
                    let fullId = "\(profileId)::\(info.key)"
                    if let previous = self.sessionInfo[fullId], previous.agent != info.agent || previous.runtimeModel != info.runtimeModel ||
                        previous.model != info.model || previous.effort != info.effort || previous.runtimeEffort != info.runtimeEffort || previous.fastModel != info.fastModel {
                        self.modelsByConv[fullId] = nil
                    }
                    self.sessionInfo[fullId] = info
                    self.scheduledByConv[fullId] = info.scheduled
                    let permission = info.permission
                    let permissionMax = info.permissionMax
                    let plan = permission == nil ? info.plan : (info.plan ?? false)
                    let context = info.context
                    if let idx = self.conversations.firstIndex(where: { $0.id == fullId }) {
                        if let title = info.title { self.conversations[idx].title = title }
                        if let agent = info.agent { self.conversations[idx].agent = agent }
                        self.conversations[idx].model = info.runtimeModel ?? info.model
                        self.conversations[idx].effort = info.runtimeEffort ?? info.effort
                        if let cwd = info.cwd { self.conversations[idx].cwd = cwd }
                        if let worktree = info.worktree { self.conversations[idx].worktreeBranch = worktree.branch }
                        if let permission { self.conversations[idx].permission = permission }
                        if let permissionMax { self.conversations[idx].permissionMax = permissionMax }
                        if let plan { self.conversations[idx].plan = plan }
                        if let context { self.conversations[idx].context = context }
                    }
                    if let busy = info.busy {
                        self.receiveDirectState(profileId: profileId, key: info.key, busy: busy)
                    }
                    if var meta = self.convMetadataById[fullId] {
                        if let permission { meta.permission = permission }
                        if let permissionMax { meta.permissionMax = permissionMax }
                        if let plan { meta.plan = plan }
                        if let context { meta.context = context }
                        self.convMetadataById[fullId] = meta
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
                    if reset {
                        self.lastHubSeqByConv[fullId] = nil
                        try? await ws.subscribe(convKey: convKey, since: 0)
                        await self.resetHistory(server: profileId, key: convKey, from: 0)
                    } else if !busy {
                        self.endDirectTurn(fullId)
                        self.pendingUserRows[fullId]?.removeAll { $0.state == "queued" }
                    }
                    if !reset, latestConvSeq != nil {
                        await self.syncConversationDelta(serverProfileId: profileId, convKey: convKey)
                    }

                case .interactionUpdated(let record):
                    var list = self.pendingInteractionsByServer[profileId] ?? []
                    if let idx = list.firstIndex(where: { $0.id == record.id }) {
                        list[idx] = record
                    } else {
                        list.append(record)
                        if record.settled == nil && PersonalSettings.notificationsEnabled(profileId) {
                            if record.spec.kind == "approval" {
                                let serverName = self.profiles.first(where: { $0.id == profileId })?.name
                                NotificationManager.shared.deliverApprovalIfAppropriate(
                                    serverProfileId: profileId,
                                    serverName: serverName,
                                    record: record
                                )
                            } else {
                                NotificationManager.shared.deliverIfAppropriate(
                                    title: "待处理：\(record.spec.title)",
                                    body: record.spec.detail ?? "需要你的确认",
                                    threadIdentifier: record.convKey
                                )
                            }
                        }
                    }
                    if record.settled != nil {
                        self.markSettledTombstone(profileId: profileId, ids: [record.id])
                        NotificationManager.shared.removeDeliveredApproval(serverProfileId: profileId, id: record.id)
                    }
                    self.pendingInteractionsByServer[profileId] = list.filter { $0.settled == nil }

                case .channelMessage(let channelId, let msg):
                    self.mergeChannelSnapshot([msg], profileId: profileId, channelId: channelId, topicId: msg.topicId)
                    self.syncChannelBusy(profileId: profileId, channelId: channelId)

                case .channelMessageDeleted(let channelId, let messageId):
                    self.deleteChannelRow(profileId: profileId, channelId: channelId, messageId: messageId)

                case .channelDelta(let channelId, let messageId, _, let delta, let topicId):
                    self.appendChannelProgress(.delta(delta), profileId: profileId, channelId: channelId,
                                               messageId: messageId, topicId: topicId)

                case .channelStep(let channelId, let messageId, _, let kind, let text, let topicId):
                    self.appendChannelProgress(.step(ChannelMessageStep(kind: kind, text: text)), profileId: profileId,
                                               channelId: channelId, messageId: messageId, topicId: topicId)

                case .channelSchedule(let channelId, let items, _):
                    self.channelScheduleById["\(profileId)::ch::\(channelId)"] = items
                    self.syncChannelBusy(profileId: profileId, channelId: channelId)
                    self.channelWorkEvents.send((profileId, event))
                case .channelTask:
                    self.channelWorkEvents.send((profileId, event))

                case .channelsChanged, .botsChanged:
                    await self.refreshBootstrap(for: profileId)

                case .notice(let title, let body, let convKey):
                    if PersonalSettings.notificationsEnabled(profileId) {
                        NotificationManager.shared.deliverIfAppropriate(title: title, body: body, threadIdentifier: convKey)
                    }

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

                case .rawFrame("skills", _):
                    self.skillsRevisionByServer[profileId, default: 0] += 1
                case .rawFrame("experts", _), .rawFrame("remote", _):
                    await self.refreshBootstrap(for: profileId)
                case .rawFrame:
                    break
                }
            }
        }
    }

    func setConversationBusy(profileId: String, convKey: String, busy: Bool) {
        let fullId = "\(profileId)::\(convKey)"
        activityByConv[fullId] = (nextActivityRevision(), busy)
        if let idx = conversations.firstIndex(where: { $0.id == fullId }) {
            conversations[idx].busy = busy
        }
        updateBotBusy(profileId: profileId, convKey: convKey, busy: busy)
    }

    private func updateBotBusy(profileId: String, convKey: String, busy: Bool) {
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

    static func isTerminalChannelStatus(_ status: String?) -> Bool {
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
        if existing.text.count > merged.text.count {
            merged.text = existing.text
        }
        if existing.steps.count > merged.steps.count {
            merged.steps = existing.steps
        }
        if merged.status == "streaming" || existing.isStreaming == true {
            merged.isStreaming = true
        }
        return merged
    }

    private func mergePendingInteractions(profileId: String, convKey: String, incoming: [InteractionRecord]) {
        var existing = (pendingInteractionsByServer[profileId] ?? []).filter { $0.convKey != convKey }
        existing.append(contentsOf: incoming.filter { $0.settled == nil && !isSettledTombstone(profileId: profileId, id: $0.id) })
        pendingInteractionsByServer[profileId] = existing
    }

    /// Paginates through ALL available `hasMore` delta pages without truncating (guarded by strict cursor progress, fixes P1-04).
    func syncConversationDelta(serverProfileId: String, convKey: String, fromStart: Bool = false) async {
        guard let api = apiClients[serverProfileId] else { return }
        let fullId = "\(serverProfileId)::\(convKey)"
        let generation = historyGeneration[fullId]
        var afterSeq = fromStart || messagesByConv[fullId] == nil ? 0 : (try? await database?.syncedSeq(serverProfileId: serverProfileId, convKey: convKey)) ?? 0

        while true {
            guard let delta = try? await api.fetchSyncDelta(convKey: convKey, afterSeq: afterSeq, limit: 200) else {
                break
            }
            guard generation == historyGeneration[fullId], apiClients[serverProfileId] === api else { return }
            if afterSeq > delta.latestSeq {
                // A cancelled queue item can shrink the persistent tail while the
                // original reply is still running. This is not a turn reset.
                historyGeneration[fullId, default: 0] += 1
                messagesByConv[fullId]?.removeAll { $0.seq > delta.latestSeq && $0.clientMsgId == nil }
                do { try await database?.truncateHistory(serverProfileId: serverProfileId, convKey: convKey, from: delta.latestSeq + 1) }
                catch { lastActionError = error.localizedDescription }
                return
            }
            guard let pageEnd = delta.messages.last?.seq, pageEnd > afterSeq else { break }
            let mapped = applyDirectPage(delta.messages, bucket: fullId, key: convKey)
            guard let last = mapped.last, last.seq > afterSeq else { break }
            _ = try? await database?.upsertMessages(mapped, serverProfileId: serverProfileId)
            afterSeq = last.seq
            if !delta.hasMore || mapped.count < delta.messages.count { break }
        }
    }

    /// Paginates through ALL available `hasMore` channel delta pages with explicit topic isolation.
    /// Rewinds cursor before any unfinished/streaming messages (or recent tail on reconnect) so in-place server updates
    /// to existing `seq` rows are faithfully restored without wiping live streamed text/steps (fixes P1-04 & P1-05).
    func syncChannelDelta(serverProfileId: String, channelId: String, topicId: String? = nil, refreshRecentTail: Bool = false) async {
        guard let api = apiClients[serverProfileId] else { return }
        let bucket = channelMessageBucketKey(serverProfileId: serverProfileId, channelId: channelId, topicId: topicId)
        let group = "\(serverProfileId)::ch::\(channelId)"
        let revision = channelRevisions[group]
        let existingList = channelMessagesById[bucket] ?? []
        let lastSeq = existingList.last?.seq ?? 0
        if lastSeq == 0 || (channelHasMoreById[bucket] == nil && !refreshRecentTail) {
            if let page = try? await api.fetchChannelMessagesPage(channelId: channelId, topicId: topicId, beforeSeq: nil, limit: 60) {
                guard apiClients[serverProfileId] === api, revision == channelRevisions[group] else { return }
                mergeChannelSnapshot(page.messages, profileId: serverProfileId, channelId: channelId, topicId: topicId)
                channelHasMoreById[bucket] = page.hasMore
                syncChannelBusy(profileId: serverProfileId, channelId: channelId)
                return
            }
        }

        // Rewind cursor before the oldest streaming message (and tail window on reconnect) to recover in-place updates
        var afterSeq = lastSeq
        if let unfinished = existingList.first(where: { $0.isStreaming == true || $0.status == "streaming" || $0.status == "waiting" || $0.status == "queued" }) {
            afterSeq = max(0, unfinished.seq - 1)
        }
        var queued = Set(existingList.lazy.filter { $0.status == "queued" }.map(\.id))
        if refreshRecentTail {
            afterSeq = min(afterSeq, max(0, lastSeq - 20))
        }

        while true {
            guard let delta = try? await api.fetchChannelDelta(channelId: channelId, afterSeq: afterSeq, topicId: topicId, limit: 200) else {
                break
            }
            guard apiClients[serverProfileId] === api, revision == channelRevisions[group] else { return }
            mergeChannelSnapshot(delta.messages, profileId: serverProfileId, channelId: channelId, topicId: topicId)
            for row in delta.messages { queued.remove(row.id) }
            if !delta.hasMore {
                // A queued message may have been removed while this client was unsubscribed.
                if !queued.isEmpty {
                    channelMessagesById[bucket]?.removeAll { $0.status == "queued" && queued.contains($0.id) }
                }
                break
            }
            guard let last = delta.messages.last, last.seq > afterSeq else { break }
            afterSeq = last.seq
        }
        syncChannelBusy(profileId: serverProfileId, channelId: channelId)
    }

    // Coalesce overlapping sends and reconnects without uploading a local file twice.
    private var flushingProfiles: Set<String> = []
    private var flushRequested: Set<String> = []

    func flushOutbox(forServerProfileId profileId: String) async {
        guard !mergingProfiles.contains(profileId) else { return }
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
            guard !mergingProfiles.contains(profileId) else { break }
            // Protect against cross-account delivery if the server profile was re-logged in as a different user (fixes P0-05)
            if let owner = entry.ownerUserId, !owner.isEmpty,
               let activeOwner = knownUserId(for: profileId), !activeOwner.isEmpty,
               owner != activeOwner {
                try? await db.markOutboxAttempt(clientMsgId: entry.clientMsgId, error: "该待发消息属于其他账号，已暂停自动发送")
                continue
            }
            // Protect against double-triggering after 24h backend idempotency window expires (fixes P1-03)
            if entry.isPastIdempotencyWindow {
                try? await db.markOutboxAttempt(clientMsgId: entry.clientMsgId, error: "已超过 24 小时幂等期，请手动确认是否重发")
                continue
            }

            do {
                var ids = entry.uploadIds
                if ids.count < entry.expectedAttachmentCount {
                    ids = try await recoverAllAttachments(for: entry, db: db)
                }
                do {
                    try await deliverOutboxEntry(entry, profileId: profileId, uploadIds: ids)
                } catch where entry.canRenewUploads(after: error) {
                    // A lost ACK or a disconnected socket is not evidence that a token expired.
                    let renewed = try await recoverAllAttachments(for: entry, db: db, replacing: ids)
                    try await deliverOutboxEntry(entry, profileId: profileId, uploadIds: renewed)
                }
                try await removeQueuedEntry(entry, db: db)
            } catch {
                handleRuntimeNetworkError(error, for: profileId)
                let detail = entry.expectedAttachmentCount > 0 ? "附件消息待发送：\(error.localizedDescription)" : error.localizedDescription
                try? await db.markOutboxAttempt(clientMsgId: entry.clientMsgId, error: detail)
            }
        }
        await reloadOutbox()
    }

    private func recoverAllAttachments(for entry: OutboxEntry, db: LoftDatabase, replacing ids: [String] = []) async throws -> [String] {
        let server = entry.serverProfileId
        guard statuses[server]?.isConnected == true, let api = apiClients[server] else { throw LoftWSError.notConnected }
        let destination = ChatUploadDestination(kind: entry.kind, key: entry.convKey)
        return try await entry.resolveUploads(db: db, replacing: ids) { attachment in
            guard self.apiClients[server] === api else { throw LoftWSError.notConnected }
            return try await destination.upload(attachment, using: api)
        }
    }

    private func deliverOutboxEntry(_ entry: OutboxEntry, profileId: String, uploadIds: [String]) async throws {
        // Double-check invariant: never transmit fewer uploadIds than expectedAttachmentCount
        if entry.expectedAttachmentCount > 0 && uploadIds.count != entry.expectedAttachmentCount {
            throw LoftWSError.serverRejected("附件不完整（需 \(entry.expectedAttachmentCount) 个，实际 \(uploadIds.count) 个）")
        }
        switch entry.kind {
        case .conv:
            guard let ws = wsClients[profileId] else { throw LoftWSError.notConnected }
            let skipCmd = openUISkipCommandIds.remove(entry.clientMsgId) != nil
            let ack = try await ws.sendMessage(
                convKey: entry.convKey,
                text: entry.text,
                clientMsgId: entry.clientMsgId,
                uploads: uploadIds,
                skipCommand: skipCmd
            )
            if ack.reply != nil || ack.info != nil {
                let bucket = "\(profileId)::\(entry.convKey)"
                messagesByConv[bucket]?.removeAll { $0.clientMsgId == entry.clientMsgId || $0.id == entry.clientMsgId }
                removeSentPin(bucket: bucket, clientID: entry.clientMsgId)
                if let info = ack.info {
                    applyConversationInfoDTO(info, serverProfileId: profileId)
                    if info.key != entry.convKey {
                        await openSession(info, server: profileId)
                    }
                }
                if let reply = ack.reply, !reply.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    let targetKey = ack.info?.key ?? entry.convKey
                    let targetBucket = "\(profileId)::\(targetKey)"
                    messagesByConv[targetBucket, default: []].append(ChatMessage(
                        id: "cmd_\(UUID().uuidString)",
                        convKey: targetKey,
                        seq: 0,
                        role: .system,
                        text: reply,
                        ts: Int64(Date().timeIntervalSince1970 * 1000)
                    ))
                }
            }
        case .channel:
            guard let api = apiClients[profileId] else { throw LoftWSError.notConnected }
            let id = try await api.sendChannelMessage(
                channelId: entry.convKey,
                text: entry.text,
                clientMsgId: entry.clientMsgId,
                topicId: entry.topicId,
                targetBotIds: entry.targetBotIds,
                uploads: uploadIds,
                replyToId: entry.replyToId,
                quoteText: entry.quoteText
            )
            let bucket = channelMessageBucketKey(serverProfileId: profileId, channelId: entry.convKey, topicId: entry.topicId)
            if var list = pendingSentPins[bucket],
               let idx = list.firstIndex(where: { $0.clientID == entry.clientMsgId }) {
                list.remove(at: idx)
                pendingSentPins[bucket] = list.isEmpty ? nil : list
                if let id { sentMessagePins[bucket] = id }
            }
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
        return try await api.downloadWorkspaceFile(convKey: conv.key, path: path)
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
        guard let db = database, let root = Self.stagingRootDirectory(),
              let enumerator = FileManager.default.enumerator(at: root, includingPropertiesForKeys: [.isRegularFileKey]) else {
            return 0
        }
        // Snapshot candidates before yielding to SQLite; newly staged files must not be swept.
        let candidates = enumerator.compactMap { $0 as? URL }
        var referenced = Set<String>()
        for uploads in stagedUploadsByConv.values {
            for u in uploads {
                if let p = u.localPath {
                    referenced.insert(URL(fileURLWithPath: p).standardizedFileURL.path)
                }
            }
        }
        guard let queued = try? await db.pendingOutbox() else { return 0 }
        for entry in queued {
            for p in entry.allLocalFilePaths {
                referenced.insert(URL(fileURLWithPath: p).standardizedFileURL.path)
            }
        }
        var removed = 0
        for url in candidates where !referenced.contains(url.standardizedFileURL.path) {
            guard Self.isManagedStagingFile(url, under: root) else { continue }
            if (try? FileManager.default.removeItem(at: url)) != nil { removed += 1 }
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
            existing.append(StagedUpload(id: u.id, name: u.name, kind: u.kind, size: u.size, remotePath: u.resolvedRemotePath))
        }
        stagedUploadsByConv[conv.id] = existing
    }

    func openNewConversationWithLibraryFiles(serverProfileId: String, fileIds: [String]) async throws {
        guard let api = apiClients[serverProfileId] else { throw LoftAPIError.missingCredentials }
        let defaultAgent = activeConversation?.serverProfileId == serverProfileId
            ? activeConversation?.agent
            : nil
        let agent = defaultAgent
            ?? agentsByServer[serverProfileId]?.first(where: { $0.enabled && ($0.allowed ?? true) })?.id
            ?? agentsByServer[serverProfileId]?.first?.id
            ?? "claude"
        let dto = try await api.createConversation(agent: agent, cwd: nil, worktree: false)
        let uploads = try await api.attachLibraryFiles(convKey: dto.key, ids: fileIds)
        await openSession(dto, server: serverProfileId)
        let convId = "\(serverProfileId)::\(dto.key)"
        var existing = stagedUploadsByConv[convId] ?? []
        for u in uploads {
            existing.append(StagedUpload(id: u.id, name: u.name, kind: u.kind, size: u.size, remotePath: u.resolvedRemotePath))
        }
        stagedUploadsByConv[convId] = existing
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

    func resetHistory(server: String, key: String, from seq: Int64, messageId: String? = nil) async {
        let id = "\(server)::\(key)"
        historyGeneration[id, default: 0] += 1
        clearDirectTurn(id)
        clearSentPin(bucket: id)
        pendingUserRows[id] = nil
        if seq > 0, let index = messagesByConv[id]?.firstIndex(where: { $0.seq == seq }) {
            messagesByConv[id]?.removeSubrange(index...)
        } else if let messageId, let index = messagesByConv[id]?.firstIndex(where: { $0.id == messageId }) {
            messagesByConv[id]?.removeSubrange(index...)
        }
        if seq > 0 {
            messagesByConv[id]?.removeAll { ($0.seq >= seq && $0.clientMsgId == nil) || $0.isStreaming }
            do { try await database?.truncateHistory(serverProfileId: server, convKey: key, from: seq) }
            catch { lastActionError = error.localizedDescription; return }
        } else {
            messagesByConv[id]?.removeAll { $0.isStreaming }
        }
        await syncConversationDelta(serverProfileId: server, convKey: key)
    }

    // Cancelling an input can free its persistent seq for immediate reuse. Rewind
    // only the cache cursor; later rendered rows still belong to the live turn.
    func invalidateQueuedHistory(server: String, key: String, seq: Int64) async {
        historyGeneration["\(server)::\(key)", default: 0] += 1
        guard seq > 0 else { return }
        do { try await database?.truncateHistory(serverProfileId: server, convKey: key, from: seq) }
        catch { lastActionError = error.localizedDescription; return }
        // Do not block sending a time-sensitive steer on a network backfill.
        Task { await syncConversationDelta(serverProfileId: server, convKey: key) }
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

    private static func stagingDirectory(for server: String) -> URL? {
        guard let root = stagingRootDirectory(), !server.isEmpty, server != ".", server != "..", !server.contains("/") else { return nil }
        let directory = root.appendingPathComponent(server, isDirectory: true)
        guard (try? directory.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink) != true else { return nil }
        return directory
    }

    private static func persistStagingCopy(serverProfileId: String, data: Data, filename: String) -> String? {
        guard let dir = stagingDirectory(for: serverProfileId) else { return nil }
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        // Keep the full filename in OutboxAttachment, not in a potentially overlong path component.
        let ext = (filename as NSString).pathExtension
        let suffix = ext.isEmpty || ext.utf8.count > 32 ? "file" : ext
        let dest = dir.appendingPathComponent("\(UUID().uuidString)-attachment.\(suffix)")
        do {
            try data.write(to: dest, options: .atomic)
            return dest.path
        } catch {
            return nil
        }
    }

    static func isManagedStagingFile(_ url: URL, under root: URL) -> Bool {
        let name = url.lastPathComponent
        let directory = url.deletingLastPathComponent()
        return name.dropFirst(36).first == "-" && UUID(uuidString: String(name.prefix(36))) != nil &&
            directory.deletingLastPathComponent().standardizedFileURL.path == root.standardizedFileURL.path &&
            (try? directory.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink) == false &&
            (try? url.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true
    }

    private static func removeManagedStagingFileIfOwned(_ path: String) {
        let url = URL(fileURLWithPath: path)
        guard let root = stagingRootDirectory(), isManagedStagingFile(url, under: root) else { return }
        try? FileManager.default.removeItem(at: url)
    }

    private static func removeServerStagingDirectory(serverProfileId: String) {
        guard let dir = stagingDirectory(for: serverProfileId) else { return }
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
