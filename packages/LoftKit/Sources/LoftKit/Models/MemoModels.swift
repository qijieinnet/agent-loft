import Foundation

/// Matches backend `listWorkspaceDirs` (`src/core/config.ts:479`): `dirs: [{ name, hidden }]`.
public struct WorkspaceDirItem: Codable, Sendable, Hashable, Identifiable {
    public var id: String { name }
    public let name: String
    public let hidden: Bool

    public init(name: String, hidden: Bool = false) {
        self.name = name
        self.hidden = hidden
    }
}

public struct WorkspaceDirListing: Codable, Sendable {
    public let root: String?
    public let path: String?
    public let rel: String?
    public let dirs: [WorkspaceDirItem]
    public let truncated: Bool?

    public var folderNames: [String] {
        dirs.filter { !$0.hidden }.map(\.name)
    }

    public var allFolderNames: [String] {
        dirs.map(\.name)
    }
}

public struct MemoSourceItem: Codable, Sendable, Hashable, Identifiable {
    public struct Owner: Codable, Sendable, Hashable {
        public let id, name: String
        public init(id: String, name: String) { self.id = id; self.name = name }
    }
    public let sharedBy: Owner?
    public let permission: String?
    public let id: String
    public let name: String
    public let kind: String
    public let readOnly: Bool?
    public let shared: Bool?
    public let access: String?
    public let indexEnabled: Bool?
    public let syncKey: String?

    public init(
        id: String,
        name: String,
        kind: String = "local",
        permission: String? = nil,
        sharedBy: Owner? = nil,
        readOnly: Bool? = nil,
        shared: Bool? = nil,
        access: String? = nil,
        indexEnabled: Bool? = nil,
        syncKey: String? = nil
    ) {
        self.id = id
        self.name = name
        self.kind = kind
        self.permission = permission
        self.sharedBy = sharedBy
        self.readOnly = readOnly
        self.shared = shared
        self.access = access
        self.indexEnabled = indexEnabled
        self.syncKey = syncKey
    }

    public var ownerId: String? { sharedBy?.id }
    public var isShared: Bool { sharedBy != nil }
    public var isReadOnly: Bool { permission == "read" || readOnly == true }
    public var canWrite: Bool { !isReadOnly }
}

public struct MemoSourceConfigDTO: Codable, Sendable, Equatable {
    public let id: String
    public let name: String
    public let kind: String
    public let endpoint: String?
    public let username: String?
    public let hasSecret: Bool?
    public let bucket: String?
    public let region: String?
    public let prefix: String?
    public let access: String?
    public let indexEnabled: Bool?
    public let explicitIndex: Bool?
    public let syncKey: String?

    public init(
        id: String,
        name: String,
        kind: String,
        endpoint: String? = nil,
        username: String? = nil,
        hasSecret: Bool? = nil,
        bucket: String? = nil,
        region: String? = nil,
        prefix: String? = nil,
        access: String? = nil,
        indexEnabled: Bool? = nil,
        explicitIndex: Bool? = nil,
        syncKey: String? = nil
    ) {
        self.id = id
        self.name = name
        self.kind = kind
        self.endpoint = endpoint
        self.username = username
        self.hasSecret = hasSecret
        self.bucket = bucket
        self.region = region
        self.prefix = prefix
        self.access = access
        self.indexEnabled = indexEnabled
        self.explicitIndex = explicitIndex
        self.syncKey = syncKey
    }
}

public struct MemoSourceInput: Encodable, Sendable {
    public let name: String
    public let kind: String
    public let endpoint: String?
    public let username: String?
    public let secret: String?
    public let bucket: String?
    public let region: String?
    public let prefix: String?
    public let access: String?
    public let indexEnabled: Bool?

    public init(
        name: String,
        kind: String,
        endpoint: String? = nil,
        username: String? = nil,
        secret: String? = nil,
        bucket: String? = nil,
        region: String? = nil,
        prefix: String? = nil,
        access: String? = nil,
        indexEnabled: Bool? = nil
    ) {
        self.name = name
        self.kind = kind
        self.endpoint = endpoint
        self.username = username
        self.secret = secret
        self.bucket = bucket
        self.region = region
        self.prefix = prefix
        self.access = access
        self.indexEnabled = indexEnabled
    }
}

public struct MemoSharingMemberDTO: Codable, Sendable, Hashable, Identifiable {
    public let id: String
    public let name: String
    public let disabled: Bool?
    public let access: String
}

public struct MemoIndexStatusDTO: Codable, Sendable, Equatable {
    public let running: Bool?
    public let scanned: Int?
    public let total: Int?
    public let success: Int64?
    public let error: String?
    public let indexEnabled: Bool?

    public init(
        running: Bool? = nil,
        scanned: Int? = nil,
        total: Int? = nil,
        success: Int64? = nil,
        error: String? = nil,
        indexEnabled: Bool? = nil
    ) {
        self.running = running
        self.scanned = scanned
        self.total = total
        self.success = success
        self.error = error
        self.indexEnabled = indexEnabled
    }
}

public struct MemoPrefsDTO: Codable, Sendable, Equatable {
    public let stars: [String]
    public let recent: [String]

    public init(stars: [String] = [], recent: [String] = []) {
        self.stars = stars
        self.recent = recent
    }
}

public struct MemoTreeEntry: Codable, Sendable, Hashable, Identifiable {
    public var id: String { name }
    public let name: String
    public let directory: Bool
    public let size: Int64?
    public let mtime: Int64?

    public init(name: String, directory: Bool, size: Int64? = nil, mtime: Int64? = nil) {
        self.name = name
        self.directory = directory
        self.size = size
        self.mtime = mtime
    }
}

public struct MemoTreeResponse: Codable, Sendable {
    public let entries: [MemoTreeEntry]
    public let next: String?

    public init(entries: [MemoTreeEntry], next: String? = nil) {
        self.entries = entries
        self.next = next
    }
}

public struct MemoFileResponse: Codable, Sendable {
    public let text: String
    public let version: String?

    public init(text: String, version: String? = nil) {
        self.text = text
        self.version = version
    }
}

public struct MemoSaveResponse: Codable, Sendable {
    public let version: String?

    public init(version: String? = nil) {
        self.version = version
    }
}

public struct MemoSearchHitDTO: Codable, Sendable, Hashable, Identifiable {
    public var id: String { "\(source ?? "")::\(path)" }
    public let source: String?
    public let library: String?
    public let path: String
    public let snippet: String?
    public let mtime: Int64?

    public init(source: String? = nil, library: String? = nil, path: String, snippet: String? = nil, mtime: Int64? = nil) {
        self.source = source
        self.library = library
        self.path = path
        self.snippet = snippet
        self.mtime = mtime
    }
}

public struct MemoSearchResponse: Codable, Sendable {
    public let ready: Bool
    public let indexEnabled: Bool?
    public let hits: [MemoSearchHitDTO]
    public let hasMore: Bool?

    public init(ready: Bool, indexEnabled: Bool? = nil, hits: [MemoSearchHitDTO], hasMore: Bool? = nil) {
        self.ready = ready
        self.indexEnabled = indexEnabled
        self.hits = hits
        self.hasMore = hasMore
    }
}

public struct MemoTagCountDTO: Codable, Sendable, Hashable, Identifiable {
    public var id: String { tag }
    public let tag: String
    public let count: Int

    public init(tag: String, count: Int) {
        self.tag = tag
        self.count = count
    }
}

public struct MemoMetaResponse: Codable, Sendable {
    public let ready: Bool
    public let indexEnabled: Bool?
    public let totalDocs: Int?
    public let tags: [MemoTagCountDTO]
    public let openTasksCount: Int?
    public let totalTasksCount: Int?

    public init(ready: Bool, indexEnabled: Bool? = nil, totalDocs: Int? = nil, tags: [MemoTagCountDTO] = [], openTasksCount: Int? = nil, totalTasksCount: Int? = nil) {
        self.ready = ready
        self.indexEnabled = indexEnabled
        self.totalDocs = totalDocs
        self.tags = tags
        self.openTasksCount = openTasksCount
        self.totalTasksCount = totalTasksCount
    }
}

public struct MemoTagHitDTO: Codable, Sendable, Hashable, Identifiable {
    public var id: String { path }
    public let path: String
    public let snippet: String?
    public let mtime: Int64?

    public init(path: String, snippet: String? = nil, mtime: Int64? = nil) {
        self.path = path
        self.snippet = snippet
        self.mtime = mtime
    }
}

public struct MemoTagResponse: Codable, Sendable {
    public let ready: Bool
    public let hits: [MemoTagHitDTO]

    public init(ready: Bool, hits: [MemoTagHitDTO] = []) {
        self.ready = ready
        self.hits = hits
    }
}

public struct MemoTaskEntryDTO: Codable, Sendable, Hashable, Identifiable {
    public var id: String { "\(path):\(line):\(text)" }
    public let path: String
    public let line: Int
    public let text: String
    public let done: Bool
    public let mtime: Int64?

    public init(path: String, line: Int, text: String, done: Bool, mtime: Int64? = nil) {
        self.path = path
        self.line = line
        self.text = text
        self.done = done
        self.mtime = mtime
    }
}

public struct MemoTasksResponse: Codable, Sendable {
    public let ready: Bool
    public let items: [MemoTaskEntryDTO]

    public init(ready: Bool, items: [MemoTaskEntryDTO] = []) {
        self.ready = ready
        self.items = items
    }
}

public struct MemoBacklinkHitDTO: Codable, Sendable, Hashable, Identifiable {
    public var id: String { path }
    public let path: String
    public let snippet: String?
    public let count: Int?

    public init(path: String, snippet: String? = nil, count: Int? = nil) {
        self.path = path
        self.snippet = snippet
        self.count = count
    }
}

public struct MemoBacklinksResponse: Codable, Sendable {
    public let ready: Bool
    public let hits: [MemoBacklinkHitDTO]

    public init(ready: Bool, hits: [MemoBacklinkHitDTO] = []) {
        self.ready = ready
        self.hits = hits
    }
}

public struct MemoVersionSummaryDTO: Codable, Sendable, Hashable, Identifiable {
    public let id: Int
    public let at: Int64
    public let actor: String?

    public init(id: Int, at: Int64, actor: String? = nil) {
        self.id = id
        self.at = at
        self.actor = actor
    }
}

public struct MemoVersionTextResponse: Codable, Sendable {
    public let text: String

    public init(text: String) {
        self.text = text
    }
}

public struct MemoAttachmentResponse: Codable, Sendable {
    public let relative: String

    public init(relative: String) {
        self.relative = relative
    }
}

public struct MemoOrganizeResponse: Codable, Sendable {
    public let ok: Bool?
    public let path: String?
    public let updatedLinks: Int?

    public init(ok: Bool? = nil, path: String? = nil, updatedLinks: Int? = nil) {
        self.ok = ok
        self.path = path
        self.updatedLinks = updatedLinks
    }
}

public struct MemoImportFileInput: Encodable, Sendable {
    public let name: String
    public let text: String?
    public let base64: String?

    public init(name: String, text: String? = nil, base64: String? = nil) {
        self.name = name
        self.text = text
        self.base64 = base64
    }
}

public struct MemoImportResultDTO: Codable, Sendable {
    public struct Skipped: Codable, Sendable, Hashable {
        public let name: String
        public let reason: String
    }
    public let imported: [String]
    public let skipped: [Skipped]

    public init(imported: [String] = [], skipped: [Skipped] = []) {
        self.imported = imported
        self.skipped = skipped
    }
}

public struct TaskRunDTO: Codable, Sendable, Hashable, Identifiable {
    public let id: String
    public let at: Int64
    public let endedAt: Int64?
    public let status: String // "running" | "notified" | "silent" | "error" | "skipped" | "interrupted"
    public let note: String?
    public let convKey: String?
    public let preview: String?

    public init(
        id: String,
        at: Int64,
        endedAt: Int64? = nil,
        status: String,
        note: String? = nil,
        convKey: String? = nil,
        preview: String? = nil
    ) {
        self.id = id
        self.at = at
        self.endedAt = endedAt
        self.status = status
        self.note = note
        self.convKey = convKey
        self.preview = preview
    }
}

public struct TaskTargetDTO: Codable, Sendable, Hashable {
    public let kind: String // "dedicated" | "conv"
    public let key: String?

    public init(kind: String, key: String? = nil) {
        self.kind = kind
        self.key = key
    }
}

public struct TaskPushFeishuBotDTO: Codable, Sendable, Hashable, Identifiable {
    public let id: String
    public let name: String

    public init(id: String, name: String) {
        self.id = id
        self.name = name
    }
}

public struct TaskPushChannelsDTO: Codable, Sendable, Hashable {
    public let feishu: [TaskPushFeishuBotDTO]?
    public let weixin: Bool?

    public init(feishu: [TaskPushFeishuBotDTO]? = nil, weixin: Bool? = nil) {
        self.feishu = feishu
        self.weixin = weixin
    }

    public var feishuBots: [TaskPushFeishuBotDTO] { feishu ?? [] }
    public var hasWeixin: Bool { weixin ?? false }
}

public struct ScheduledTaskItem: Codable, Sendable, Hashable, Identifiable {
    public let id: String
    public let title: String?
    public let name: String?
    public let prompt: String?
    public let enabled: Bool?
    public let schedule: TaskScheduleDTO?
    public let summary: String?
    public let running: Bool?
    public let nextRunAt: Int64?
    public let notify: String?
    public let push: [String]?
    public let feishuBot: String?
    public let target: TaskTargetDTO?
    public let agent: String?
    public let expert: String?
    public let cwd: String?
    public let model: String?
    public let effort: String?
    public let permission: String?
    public let freshContext: Bool?
    public let botId: String?
    public let channelId: String?
    public let goalCondition: String?
    public let goalStatus: String?
    public let goalProgress: String?
    public let goalCompletedAt: Int64?
    public let runs: [TaskRunDTO]?
    public let convKey: String?
    public let convTitle: String?
    public let convPermission: String?
    public let convPermissionMax: String?
    public let convExpert: String?
    public let convCwd: String?
    public let createdAt: Int64?
    public let updatedAt: Int64?

    private enum CodingKeys: String, CodingKey {
        case id, title, name, prompt, enabled, schedule, summary, running, nextRunAt
        case notify, push, feishuBot, target, agent, expert, cwd, model, effort
        case permission, freshContext, botId, channelId, goalCondition, goalStatus
        case goalProgress, goalCompletedAt, runs, convKey, convTitle, convPermission
        case convPermissionMax, convExpert, convCwd, createdAt, updatedAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        title = try c.decodeIfPresent(String.self, forKey: .title)
        name = try c.decodeIfPresent(String.self, forKey: .name)
        prompt = try c.decodeIfPresent(String.self, forKey: .prompt)
        enabled = try c.decodeIfPresent(Bool.self, forKey: .enabled)
        schedule = try c.decodeIfPresent(TaskScheduleDTO.self, forKey: .schedule)
        summary = try c.decodeIfPresent(String.self, forKey: .summary)
        running = try c.decodeIfPresent(Bool.self, forKey: .running)
        nextRunAt = try c.decodeIfPresent(Int64.self, forKey: .nextRunAt)
        notify = try c.decodeIfPresent(String.self, forKey: .notify)
        push = try c.decodeIfPresent([String].self, forKey: .push)
        feishuBot = try c.decodeIfPresent(String.self, forKey: .feishuBot)
        target = try c.decodeIfPresent(TaskTargetDTO.self, forKey: .target)
        agent = try c.decodeIfPresent(String.self, forKey: .agent)
        expert = try c.decodeIfPresent(String.self, forKey: .expert)
        cwd = try c.decodeIfPresent(String.self, forKey: .cwd)
        model = try c.decodeIfPresent(String.self, forKey: .model)
        effort = try c.decodeIfPresent(String.self, forKey: .effort)
        permission = try c.decodeIfPresent(String.self, forKey: .permission)
        freshContext = try c.decodeIfPresent(Bool.self, forKey: .freshContext)
        botId = try c.decodeIfPresent(String.self, forKey: .botId)
        channelId = try c.decodeIfPresent(String.self, forKey: .channelId)
        goalCondition = try c.decodeIfPresent(String.self, forKey: .goalCondition)
        goalStatus = try c.decodeIfPresent(String.self, forKey: .goalStatus)
        goalProgress = try c.decodeIfPresent(String.self, forKey: .goalProgress)
        goalCompletedAt = try c.decodeIfPresent(Int64.self, forKey: .goalCompletedAt)
        runs = try c.decodeIfPresent([TaskRunDTO].self, forKey: .runs)
        convKey = try c.decodeIfPresent(String.self, forKey: .convKey)
        convTitle = try c.decodeIfPresent(String.self, forKey: .convTitle)
        convPermission = try c.decodeIfPresent(String.self, forKey: .convPermission)
        convPermissionMax = try c.decodeIfPresent(String.self, forKey: .convPermissionMax)
        // Server returns `convExpert` as an ExpertBadge object (`{ id, name, ... }`); keep backward compatibility with string payloads.
        if let badge = try? c.decodeIfPresent(BotExpertBadge.self, forKey: .convExpert) {
            convExpert = badge.id ?? badge.name
        } else {
            convExpert = try? c.decodeIfPresent(String.self, forKey: .convExpert)
        }
        convCwd = try c.decodeIfPresent(String.self, forKey: .convCwd)
        createdAt = try c.decodeIfPresent(Int64.self, forKey: .createdAt)
        updatedAt = try c.decodeIfPresent(Int64.self, forKey: .updatedAt)
    }

    public init(
        id: String,
        title: String? = nil,
        name: String? = nil,
        prompt: String? = nil,
        enabled: Bool? = true,
        schedule: TaskScheduleDTO? = nil,
        summary: String? = nil,
        running: Bool? = false,
        nextRunAt: Int64? = nil,
        notify: String? = "smart",
        push: [String]? = nil,
        feishuBot: String? = nil,
        target: TaskTargetDTO? = nil,
        agent: String? = nil,
        expert: String? = nil,
        cwd: String? = nil,
        model: String? = nil,
        effort: String? = nil,
        permission: String? = nil,
        freshContext: Bool? = nil,
        botId: String? = nil,
        channelId: String? = nil,
        goalCondition: String? = nil,
        goalStatus: String? = nil,
        goalProgress: String? = nil,
        goalCompletedAt: Int64? = nil,
        runs: [TaskRunDTO]? = nil,
        convKey: String? = nil,
        convTitle: String? = nil,
        convPermission: String? = nil,
        convPermissionMax: String? = nil,
        convExpert: String? = nil,
        convCwd: String? = nil,
        createdAt: Int64? = nil,
        updatedAt: Int64? = nil
    ) {
        self.id = id
        self.title = title
        self.name = name
        self.prompt = prompt
        self.enabled = enabled
        self.schedule = schedule
        self.summary = summary
        self.running = running
        self.nextRunAt = nextRunAt
        self.notify = notify
        self.push = push
        self.feishuBot = feishuBot
        self.target = target
        self.agent = agent
        self.expert = expert
        self.cwd = cwd
        self.model = model
        self.effort = effort
        self.permission = permission
        self.freshContext = freshContext
        self.botId = botId
        self.channelId = channelId
        self.goalCondition = goalCondition
        self.goalStatus = goalStatus
        self.goalProgress = goalProgress
        self.goalCompletedAt = goalCompletedAt
        self.runs = runs
        self.convKey = convKey
        self.convTitle = convTitle
        self.convPermission = convPermission
        self.convPermissionMax = convPermissionMax
        self.convExpert = convExpert
        self.convCwd = convCwd
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }

    public var displayTitle: String {
        if let title, !title.isEmpty { return title }
        if let name, !name.isEmpty { return name }
        return id
    }

    public var isOnceCompleted: Bool {
        schedule?.kind == "once" && (runs?.contains { $0.status != "skipped" } ?? false)
    }

    public var effectivePush: [String] {
        push ?? ["web"]
    }
}

public struct TasksListResponse: Codable, Sendable {
    public let tasks: [ScheduledTaskItem]
    public let tz: String?
    public let now: Int64?
    public let channels: TaskPushChannelsDTO?

    public init(
        tasks: [ScheduledTaskItem],
        tz: String? = nil,
        now: Int64? = nil,
        channels: TaskPushChannelsDTO? = nil
    ) {
        self.tasks = tasks
        self.tz = tz
        self.now = now
        self.channels = channels
    }
}

public struct MemoryItemDTO: Codable, Sendable, Hashable, Identifiable {
    public let id: String
    public let text: String
    public let kind: String?
    public let tier: String?
    public let source: String?
    public let createdAt: Int64?
    public let updatedAt: Int64?

    public init(
        id: String,
        text: String,
        kind: String? = nil,
        tier: String? = nil,
        source: String? = nil,
        createdAt: Int64? = nil,
        updatedAt: Int64? = nil
    ) {
        self.id = id
        self.text = text
        self.kind = kind
        self.tier = tier
        self.source = source
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }
}

public struct MemoryOverviewResponse: Codable, Sendable {
    public let enabled: Bool?
    public let about: String?
    public let items: [MemoryItemDTO]?
    public let pending: Int?

    public init(
        enabled: Bool? = true,
        about: String? = nil,
        items: [MemoryItemDTO]? = nil,
        pending: Int? = nil
    ) {
        self.enabled = enabled
        self.about = about
        self.items = items
        self.pending = pending
    }
}
