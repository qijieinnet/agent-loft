import Foundation

public enum MessageRole: String, Codable, Sendable, Hashable {
    case user
    case assistant
    case question
    case system
}

public struct AttachmentInfo: Codable, Sendable, Hashable, Identifiable {
    public var id: String { path }
    public let kind: String
    public let name: String
    public let path: String
    public let size: Int64?

    public init(from decoder: Decoder) throws {
        // Older history events only store a display name, never use it as a file path.
        if let legacyName = try? decoder.singleValueContainer().decode(String.self) {
            self.init(kind: "file", name: legacyName, path: "")
            return
        }
        let values = try decoder.container(keyedBy: CodingKeys.self)
        try self.init(kind: values.decode(String.self, forKey: .kind),
                      name: values.decode(String.self, forKey: .name),
                      path: values.decode(String.self, forKey: .path),
                      size: values.decodeIfPresent(Int64.self, forKey: .size))
    }

    public init(kind: String, name: String, path: String, size: Int64? = nil) {
        self.kind = kind
        self.name = name
        self.path = path
        self.size = size
    }
}

public struct AttachmentUploadResponse: Codable, Sendable, Hashable, Identifiable {
    public let id: String
    public let name: String
    public let kind: String
    public let size: Int64?
    public let path: String?
    public let url: String?

    public init(id: String, name: String, kind: String, size: Int64? = nil, path: String? = nil, url: String? = nil) {
        self.id = id
        self.name = name
        self.kind = kind
        self.size = size
        self.path = path
        self.url = url
    }

    /// Resolves the server-side file path from either `path` or `/api/file?path=...`.
    public var resolvedRemotePath: String? {
        if let path, !path.isEmpty { return path }
        guard let url, !url.isEmpty,
              let components = URLComponents(string: url),
              let value = components.queryItems?.first(where: { $0.name == "path" })?.value,
              !value.isEmpty else { return nil }
        return value
    }
}

public struct AgentDescriptor: Codable, Sendable, Hashable, Identifiable {
    public let available: Bool?
    public let id: String
    public let label: String
    public let enabled: Bool
    public let allowed: Bool?
    public let models: [String]?

    public init(id: String, label: String, enabled: Bool, allowed: Bool? = true, models: [String]? = nil) {
        self.available = nil
        self.id = id
        self.label = label
        self.enabled = enabled
        self.allowed = allowed
        self.models = models
    }
}

public struct ConversationModelItem: Codable, Sendable, Hashable, Identifiable {
    public struct FastMode: Codable, Sendable, Hashable {
        public let description: String?
    }
    public let fastMode: FastMode?
    public var id: String { value }
    public let value: String
    public let label: String
    public let description: String?
    public let efforts: [String]?
    public let defaultEffort: String?
    public let isDefault: Bool?

    private enum CodingKeys: String, CodingKey {
        case id, value, label, name, description, efforts, defaultEffort, isDefault, fastMode
    }

    public init(
        value: String,
        label: String,
        description: String? = nil,
        efforts: [String]? = nil,
        defaultEffort: String? = nil,
        isDefault: Bool? = nil
    ) {
        self.fastMode = nil
        self.value = value
        self.label = label
        self.description = description
        self.efforts = efforts
        self.defaultEffort = defaultEffort
        self.isDefault = isDefault
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let val = try c.decodeIfPresent(String.self, forKey: .value)
            ?? c.decodeIfPresent(String.self, forKey: .id)
            ?? c.decodeIfPresent(String.self, forKey: .name)
            ?? ""
        self.value = val
        self.label = try c.decodeIfPresent(String.self, forKey: .label)
            ?? c.decodeIfPresent(String.self, forKey: .name)
            ?? val
        self.description = try c.decodeIfPresent(String.self, forKey: .description)
        self.efforts = try c.decodeIfPresent([String].self, forKey: .efforts)
        self.defaultEffort = try c.decodeIfPresent(String.self, forKey: .defaultEffort)
        self.fastMode = try c.decodeIfPresent(FastMode.self, forKey: .fastMode)
        self.isDefault = try c.decodeIfPresent(Bool.self, forKey: .isDefault)
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(value, forKey: .value)
        try c.encode(label, forKey: .label)
        try c.encodeIfPresent(description, forKey: .description)
        try c.encodeIfPresent(efforts, forKey: .efforts)
        try c.encodeIfPresent(defaultEffort, forKey: .defaultEffort)
        try c.encodeIfPresent(fastMode, forKey: .fastMode)
        try c.encodeIfPresent(isDefault, forKey: .isDefault)
    }
}

public struct AgentCatalogDefaults: Codable, Sendable, Hashable {
    public let model: String?
    public let effort: String?

    public init(model: String? = nil, effort: String? = nil) {
        self.model = model
        self.effort = effort
    }
}

public struct AgentCatalogCapabilities: Codable, Sendable, Hashable {
    public let effort: Bool?

    public init(effort: Bool? = nil) {
        self.effort = effort
    }
}

public struct AgentCatalogItem: Codable, Sendable, Hashable, Identifiable {
    public let id: String
    public let label: String
    public let supportsReadOnly: Bool?
    public let capabilities: AgentCatalogCapabilities?
    public var models: [ConversationModelItem]
    public let defaults: AgentCatalogDefaults?

    public init(
        id: String,
        label: String,
        supportsReadOnly: Bool? = nil,
        capabilities: AgentCatalogCapabilities? = nil,
        models: [ConversationModelItem] = [],
        defaults: AgentCatalogDefaults? = nil
    ) {
        self.id = id
        self.label = label
        self.supportsReadOnly = supportsReadOnly
        self.capabilities = capabilities
        self.models = models
        self.defaults = defaults
    }
}

public struct AgentCatalogsResponse: Codable, Sendable {
    public let agents: [AgentCatalogItem]
}

public struct ConversationModelsResponse: Codable, Sendable {
    public let agent: String?
    public let models: [ConversationModelItem]
    public let current: String?
    public let currentEffort: String?
    public let fastModel: String?
    public let effortSupported: Bool?
    public let defaults: AgentCatalogDefaults?
}

public struct ContextUsageDTO: Codable, Sendable, Hashable {
    public let used: Int
    public let window: Int
    public let percent: Double

    public init(used: Int, window: Int, percent: Double) {
        self.used = used
        self.window = window
        self.percent = percent
    }
}

public struct WorktreeInfoDTO: Codable, Sendable, Hashable {
    public let baseBranch: String?
    public let projectCwd: String?
    public let branch: String?

    public init(projectCwd: String? = nil, branch: String? = nil) {
        self.baseBranch = nil
        self.projectCwd = projectCwd
        self.branch = branch
    }
}

public struct ConversationSummary: Codable, Sendable, Hashable, Identifiable {
    public var id: String { "\(serverProfileId)::\(key)" }
    public var serverProfileId: String
    public var key: String
    public var title: String
    public var agent: String
    public var model: String?
    public var effort: String?
    public var cwd: String?
    public var botId: String?
    public var botRole: String?
    public var channel: String
    public var channelId: String?
    public var forkOf: String?
    public var projectCwd: String?
    public var worktreeBranch: String?
    public var taskId: String?
    public var resultAt: Int64?
    public var permission: String?
    public var permissionMax: String?
    public var plan: Bool
    public var context: ContextUsageDTO?
    public var busy: Bool
    public var unreadCount: Int
    public var updatedAt: Int64
    public var syncedSeq: Int64

    /// Canonical project directory matching Web `projectDirOf(c)` (worktree groups under its parent project).
    public var effectiveProjectDir: String? {
        if let projectCwd, !projectCwd.isEmpty { return projectCwd }
        if let cwd, !cwd.isEmpty { return cwd }
        return nil
    }

    public init(
        serverProfileId: String = "",
        key: String,
        title: String,
        agent: String = "claude",
        model: String? = nil,
        effort: String? = nil,
        cwd: String? = nil,
        botId: String? = nil,
        botRole: String? = nil,
        channel: String = "web",
        channelId: String? = nil,
        forkOf: String? = nil,
        projectCwd: String? = nil,
        worktreeBranch: String? = nil,
        taskId: String? = nil,
        resultAt: Int64? = nil,
        permission: String? = nil,
        permissionMax: String? = nil,
        plan: Bool = false,
        context: ContextUsageDTO? = nil,
        busy: Bool = false,
        unreadCount: Int = 0,
        updatedAt: Int64 = 0,
        syncedSeq: Int64 = 0
    ) {
        self.serverProfileId = serverProfileId
        self.key = key
        self.title = title
        self.agent = agent
        self.model = model
        self.effort = effort
        self.cwd = cwd
        self.botId = botId
        self.botRole = botRole
        self.channel = channel
        self.channelId = channelId
        self.forkOf = forkOf
        self.projectCwd = projectCwd
        self.worktreeBranch = worktreeBranch
        self.taskId = taskId
        self.resultAt = resultAt
        self.permission = permission
        self.permissionMax = permissionMax
        self.plan = plan
        self.context = context
        self.busy = busy
        self.unreadCount = unreadCount
        self.updatedAt = updatedAt
        self.syncedSeq = syncedSeq
    }
}

public struct ChatMessage: Codable, Sendable, Hashable, Identifiable {
    public let id: String
    public let convKey: String
    public let seq: Int64
    public let role: MessageRole
    public let agent: String?
    public let model: String?
    public var text: String
    public var steps: [String]
    public var attachments: [AttachmentInfo]
    public var footer: String?
    public let ts: Int64
    public var isStreaming: Bool
    public var clientMsgId: String?
    public var anchor: String?
    public var segment: Bool?

    public init(
        id: String,
        convKey: String,
        seq: Int64,
        role: MessageRole,
        agent: String? = nil,
        model: String? = nil,
        text: String,
        steps: [String] = [],
        attachments: [AttachmentInfo] = [],
        footer: String? = nil,
        ts: Int64,
        isStreaming: Bool = false,
        clientMsgId: String? = nil,
        anchor: String? = nil,
        segment: Bool? = nil
    ) {
        self.id = id
        self.convKey = convKey
        self.anchor = anchor
        self.segment = segment
        self.seq = seq
        self.role = role
        self.agent = agent
        self.model = model
        self.text = text
        self.steps = steps
        self.attachments = attachments
        self.footer = footer
        self.ts = ts
        self.isStreaming = isStreaming
        self.clientMsgId = clientMsgId
    }
}

public struct BotThreadSummary: Codable, Sendable, Hashable, Identifiable {
    public var id: String { key }
    public let key: String
    public let title: String?
    public var busy: Bool?
    public let pending: Int?
    public let unread: Bool?
    public let createdAt: Int64?
    public let activeAt: Int64?
}

public struct BotExpertBadge: Codable, Sendable, Hashable {
    public let effort: String?
    public let avatar: String?
    public let access: String?
    public let builtin: Bool?
    public let missing: Bool?
    public let engine: String?
    public let description: String?
    public let webFetch: Bool?
    public let webSearch: Bool?
    public let id: String?
    public let name: String?
    public let icon: String?
    public let color: String?
}

public struct CustomSlashCommand: Codable, Sendable, Hashable, Identifiable {
    public var id: String { name }
    public let name: String
    public let description: String?
    public let prompt: String?

    public init(name: String, description: String? = nil, prompt: String? = nil) {
        self.name = name
        self.description = description
        self.prompt = prompt
    }
}

public struct BotSummary: Codable, Sendable, Hashable, Identifiable {
    public let owner: String?
    public let archivedThreadCount: Int?
    public let soul: String?
    public let members: [BotMember]?
    public let id: String
    public let name: String
    public let description: String?
    public let avatar: String?
    public let agent: String?
    public var engine: String?
    public let expertId: String?
    public let cwd: String?
    public let expert: BotExpertBadge?
    public let mainConvKey: String?
    public let sharedConvKey: String?
    public let dmConvKey: String?
    public let defaultConvKey: String?
    public var busy: Bool?
    public let pending: Int?
    public let openRequestCount: Int?
    public let isPrimary: Bool?
    public let isShared: Bool?
    public let unavailable: String?
    public var threads: [BotThreadSummary]?
    public let commands: [CustomSlashCommand]?

    public var primaryConvKey: String? {
        defaultConvKey ?? mainConvKey ?? sharedConvKey ?? dmConvKey ?? threads?.first?.key
    }

    public var allConvKeys: [String] {
        var keys: [String] = []
        for k in [defaultConvKey, mainConvKey, sharedConvKey, dmConvKey] + (threads?.map(\.key) ?? []) {
            if let k, !k.isEmpty, !keys.contains(k) { keys.append(k) }
        }
        return keys
    }

    public var isImageAvatar: Bool {
        avatar?.hasPrefix("data:image/") == true
    }

    public var displayEmoji: String {
        if let avatar, !avatar.isEmpty, !avatar.hasPrefix("data:image/") { return avatar }
        if let icon = expert?.icon, !icon.isEmpty { return icon }
        return "🤖"
    }
}

public struct ChannelTopicItem: Codable, Sendable, Hashable, Identifiable {
    public let id: String
    public let title: String
    public let createdAt: Int64?
    public let updatedAt: Int64?
    public let archivedAt: Int64?
    public let lastMessageAt: Int64?
    public let mode: String?
    public let readOnly: Bool?
    public let busy: Bool?
    public let unreadCount: Int?
    public let pendingCount: Int?

    public var isReadOnly: Bool {
        readOnly == true || mode == "read" || mode == "ask" || id.hasPrefix("read_") || id.hasPrefix("ask_")
    }
}

public struct ChannelScheduleItem: Codable, Sendable, Hashable, Identifiable {
    public var id: String { taskId ?? "\(botId ?? "")-\(state ?? "")" }
    public let taskId: String?
    public let botId: String?
    public let botName: String?
    public let state: String?
    public let topicId: String?
    public let label: String?
    public let messageId, actorId, reason: String?
    public let stopping, canSteer, mayJump: Bool?
    public let blockerIds: [String]?

    private enum CodingKeys: String, CodingKey {
        case id, taskId, botId, botName, name, state, status, topicId, label
        case messageId, actorId, reason, stopping, canSteer, mayJump, blockerIds
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.taskId = try c.decodeIfPresent(String.self, forKey: .taskId) ?? c.decodeIfPresent(String.self, forKey: .id)
        self.botId = try c.decodeIfPresent(String.self, forKey: .botId)
        self.botName = try c.decodeIfPresent(String.self, forKey: .botName) ?? c.decodeIfPresent(String.self, forKey: .name)
        self.state = try c.decodeIfPresent(String.self, forKey: .state) ?? c.decodeIfPresent(String.self, forKey: .status)
        self.topicId = try c.decodeIfPresent(String.self, forKey: .topicId)
        self.label = try c.decodeIfPresent(String.self, forKey: .label)
        messageId = try c.decodeIfPresent(String.self, forKey: .messageId)
        actorId = try c.decodeIfPresent(String.self, forKey: .actorId)
        reason = try c.decodeIfPresent(String.self, forKey: .reason)
        stopping = try c.decodeIfPresent(Bool.self, forKey: .stopping)
        mayJump = try c.decodeIfPresent(Bool.self, forKey: .mayJump)
        canSteer = try c.decodeIfPresent(Bool.self, forKey: .canSteer)
        blockerIds = try c.decodeIfPresent([String].self, forKey: .blockerIds)
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encodeIfPresent(messageId, forKey: .messageId)
        try c.encodeIfPresent(actorId, forKey: .actorId)
        try c.encodeIfPresent(reason, forKey: .reason)
        try c.encodeIfPresent(stopping, forKey: .stopping)
        try c.encodeIfPresent(mayJump, forKey: .mayJump)
        try c.encodeIfPresent(canSteer, forKey: .canSteer)
        try c.encodeIfPresent(blockerIds, forKey: .blockerIds)
        try c.encodeIfPresent(taskId, forKey: .taskId)
        try c.encodeIfPresent(botId, forKey: .botId)
        try c.encodeIfPresent(botName, forKey: .botName)
        try c.encodeIfPresent(state, forKey: .state)
        try c.encodeIfPresent(topicId, forKey: .topicId)
        try c.encodeIfPresent(label, forKey: .label)
    }
}

public struct ChannelEngine: Codable, Sendable, Hashable {
    public var agent: String
    public var model: String?
    public var effort: String?

    public var fastModel: String?

    public init(agent: String, model: String? = nil, effort: String? = nil, fastModel: String? = nil) {
        self.fastModel = fastModel
        self.agent = agent
        self.model = model
        self.effort = effort
    }
}

public struct ChannelBotItem: Codable, Sendable, Hashable, Identifiable {
    public let fastModel: String?
    public let expertId: String?
    public let canSetDefault: Bool?
    public let roleNote: String?
    public var id: String { botId }
    public let botId: String
    public let name: String
    public let avatar: String?
    public let expert: BotExpertBadge?
    public var topicEngines: [String: ChannelEngine]?
    public var effort: String?
    public let unavailableReason: String?
    public let isLead: Bool?
    public var busy: Bool?
    public var agent: String?
    public var model: String?
}

public struct ChannelSummary: Codable, Sendable, Hashable, Identifiable {
    public struct MainState: Codable, Sendable, Hashable {
        public let busy: Bool?
        public let lastMessageAt: Int64?
    }
    public struct LastMessage: Codable, Sendable, Hashable {
        public let createdAt: Int64?
    }
    public let mainState: MainState?
    public let lastMessage: LastMessage?
    public let createdAt: Int64?
    public let updatedAt: Int64?
    public let isOwner: Bool?
    public let userCount: Int?
    public let isolated: Bool?
    public let autoRoute: Bool?
    public let instructions: String?
    public let canReadOnlyTopic: Bool?
    public let archivedTopicCount: Int?
    public let usage: TokenUsage?
    public let id: String
    public let name: String
    public let isShared: Bool?
    public let title: String?
    public let avatar: String?
    public let icon: String?
    public let color: String?
    public let cwd: String?
    public let archivedAt: Int64?
    public let botCount: Int?
    public var busy: Bool?
    public let unreadCount: Int?
    public let pendingCount: Int?
    public var bots: [ChannelBotItem]?
    public var topics: [ChannelTopicItem]?
    public let commands: [CustomSlashCommand]?

    /// Matches Web `channels.js`: `name` is the primary channel name (e.g. "Agent Loft"),
    /// while `title` is the optional secondary subtitle (e.g. "开发群").
    public var displayTitle: String {
        if !name.isEmpty { return name }
        if let title, !title.isEmpty { return title }
        return id
    }

    public var displaySubtitle: String? {
        guard let title, !title.isEmpty, title != name else { return nil }
        return title
    }

    public var displayIcon: String {
        if let icon, !icon.isEmpty { return icon }
        return "#"
    }
}

public struct ChannelMessageStep: Codable, Sendable, Hashable {
    public let kind: String
    public let text: String

    public init(kind: String, text: String) {
        self.kind = kind
        self.text = text
    }
}

public struct ChannelMessage: Codable, Sendable, Hashable, Identifiable {
    public let taskId: String?
    public let targetBotIds: [String]?
    public let id: String
    public let convKey: String?
    public let channelId: String
    public let seq: Int64
    public let authorKind: String // "user" | "bot" | "system" | "task"
    public let authorId: String
    public let authorName: String
    public var text: String
    public var steps: [ChannelMessageStep]
    public var attachments: [AttachmentInfo]
    public let status: String?
    public let topicId: String?
    public let replyToId: String?
    public let quoteText: String?
    public let footer: String?
    public let engine: String?
    public let model: String?
    public let createdAt: Int64
    public var isStreaming: Bool?

    private enum CodingKeys: String, CodingKey {
        case id, channelId, seq, convKey, taskId, targetBotIds
        case authorKind, authorId, authorName
        case senderType, senderId, senderName
        case text, steps, attachments, status, topicId, replyToId, quoteText, footer, engine, model, createdAt, isStreaming
    }

    public init(
        id: String,
        channelId: String,
        seq: Int64,
        authorKind: String,
        authorId: String,
        authorName: String,
        text: String,
        convKey: String? = nil,
        taskId: String? = nil,
        targetBotIds: [String]? = nil,
        steps: [ChannelMessageStep] = [],
        attachments: [AttachmentInfo] = [],
        status: String? = nil,
        topicId: String? = nil,
        replyToId: String? = nil,
        quoteText: String? = nil,
        footer: String? = nil,
        engine: String? = nil,
        model: String? = nil,
        createdAt: Int64,
        isStreaming: Bool? = nil
    ) {
        self.id = id
        self.channelId = channelId
        self.seq = seq
        self.authorKind = authorKind
        self.authorId = authorId
        self.authorName = authorName
        self.convKey = convKey
        self.taskId = taskId
        self.targetBotIds = targetBotIds
        self.text = text
        self.steps = steps
        self.attachments = attachments
        self.status = status
        self.topicId = topicId
        self.replyToId = replyToId
        self.quoteText = quoteText
        self.footer = footer
        self.engine = engine
        self.model = model
        self.createdAt = createdAt
        self.isStreaming = isStreaming
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try c.decode(String.self, forKey: .id)
        self.channelId = try c.decodeIfPresent(String.self, forKey: .channelId) ?? ""
        self.convKey = try c.decodeIfPresent(String.self, forKey: .convKey)
        self.taskId = try c.decodeIfPresent(String.self, forKey: .taskId)
        self.targetBotIds = try c.decodeIfPresent([String].self, forKey: .targetBotIds)
        self.seq = try c.decodeIfPresent(Int64.self, forKey: .seq) ?? 0
        self.authorKind = try c.decodeIfPresent(String.self, forKey: .authorKind)
            ?? c.decodeIfPresent(String.self, forKey: .senderType)
            ?? "bot"
        self.authorId = try c.decodeIfPresent(String.self, forKey: .authorId)
            ?? c.decodeIfPresent(String.self, forKey: .senderId)
            ?? ""
        self.authorName = try c.decodeIfPresent(String.self, forKey: .authorName)
            ?? c.decodeIfPresent(String.self, forKey: .senderName)
            ?? "Bot"
        self.text = try c.decodeIfPresent(String.self, forKey: .text) ?? ""
        self.steps = try c.decodeIfPresent([ChannelMessageStep].self, forKey: .steps) ?? []
        self.attachments = try c.decodeIfPresent([AttachmentInfo].self, forKey: .attachments) ?? []
        self.status = try c.decodeIfPresent(String.self, forKey: .status)
        self.topicId = try c.decodeIfPresent(String.self, forKey: .topicId)
        self.replyToId = try c.decodeIfPresent(String.self, forKey: .replyToId)
        self.quoteText = try c.decodeIfPresent(String.self, forKey: .quoteText)
        self.footer = try c.decodeIfPresent(String.self, forKey: .footer)
        self.engine = try c.decodeIfPresent(String.self, forKey: .engine)
        self.model = try c.decodeIfPresent(String.self, forKey: .model)
        self.createdAt = try c.decodeIfPresent(Int64.self, forKey: .createdAt) ?? 0
        self.isStreaming = try c.decodeIfPresent(Bool.self, forKey: .isStreaming) ?? (self.status == "streaming")
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(id, forKey: .id)
        try c.encode(channelId, forKey: .channelId)
        try c.encode(seq, forKey: .seq)
        try c.encode(authorKind, forKey: .authorKind)
        try c.encodeIfPresent(taskId, forKey: .taskId)
        try c.encodeIfPresent(targetBotIds, forKey: .targetBotIds)
        try c.encodeIfPresent(convKey, forKey: .convKey)
        try c.encode(authorId, forKey: .authorId)
        try c.encode(authorName, forKey: .authorName)
        try c.encode(text, forKey: .text)
        try c.encode(steps, forKey: .steps)
        try c.encode(attachments, forKey: .attachments)
        try c.encodeIfPresent(status, forKey: .status)
        try c.encodeIfPresent(topicId, forKey: .topicId)
        try c.encodeIfPresent(replyToId, forKey: .replyToId)
        try c.encodeIfPresent(quoteText, forKey: .quoteText)
        try c.encodeIfPresent(footer, forKey: .footer)
        try c.encodeIfPresent(engine, forKey: .engine)
        try c.encodeIfPresent(model, forKey: .model)
        try c.encode(createdAt, forKey: .createdAt)
        try c.encodeIfPresent(isStreaming, forKey: .isStreaming)
    }
}

public struct ChannelMessagesPageResponse: Codable, Sendable {
    public let messages: [ChannelMessage]
    public let hasMore: Bool
}

public struct ChannelDeltaResponse: Codable, Sendable {
    public let channelId: String
    public let topicId: String?
    public let afterSeq: Int64
    public let latestSeq: Int64
    public let hasMore: Bool
    public let epoch: String?
    public let messages: [ChannelMessage]
}

// MARK: - Interactions (Approvals & Ask-User Questions)

public struct QuestionOptionDTO: Codable, Sendable, Hashable {
    public let label: String
    public let description: String?
}

public struct QuestionSpecDTO: Codable, Sendable, Hashable, Identifiable {
    public let id: String
    public let header: String?
    public let question: String
    public let options: [QuestionOptionDTO]
    public let multiSelect: Bool
    public let allowOther: Bool?
}

public struct InteractionSpecDTO: Codable, Sendable, Hashable {
    public let kind: String // "approval" | "question"
    public let title: String
    public let detail: String?
    public let alwaysLabel: String?
    public let alwaysGlobal: Bool?
    public let allowSession: Bool?
    public let allowToolSession: Bool?
    public let allowTask: Bool?
    public let allowActorSession: Bool?
    public let riskCategory: String?
    public let riskLabel: String?
    public let highRisk: Bool?
    public let toolKey: String?
    public let toolLabel: String?
    public let scopedToolTask: Bool?
    public let allowLabel: String?
    public let denyLabel: String?
    public let detached: Bool?
    public let questions: [QuestionSpecDTO]?
}

public struct InteractionSettlementDTO: Codable, Sendable, Hashable {
    public let settlement: String
    public let by: String
    public let at: Int64
}

public struct InteractionRecord: Codable, Sendable, Hashable, Identifiable {
    public let id: String
    public let convKey: String
    public let spec: InteractionSpecDTO
    public let createdAt: Int64
    public let expiresAt: Int64?
    public var selections: [[Int]]?
    public var freeText: [String: String]?
    public var settled: InteractionSettlementDTO?

    public var isBatchableApproval: Bool {
        spec.kind == "approval"
            && settled == nil
            && spec.highRisk != true
            && spec.scopedToolTask != true
            && spec.allowLabel == nil
            && spec.denyLabel == nil
            && spec.detached != true
    }
}

// MARK: - Quotas

public struct QuotaWindowDTO: Codable, Sendable, Hashable, Identifiable {
    public var id: String { windowID ?? short ?? label ?? name ?? "quota" }
    public let windowID: String?
    private enum CodingKeys: String, CodingKey {
        case windowID = "id"
        case name, label, short, percent, usedPercent, remainingPercent, resetsAt, resetText
    }
    public let name: String?
    public let label: String?
    public let short: String?
    public let percent: Double?
    public let usedPercent: Double?
    public let remainingPercent: Double?
    public let resetsAt: Int64?
    public let resetText: String?

    public var displayPercentUsed: Double {
        if let percent, percent.isFinite { return min(max(percent, 0), 100) }
        if let usedPercent, usedPercent.isFinite { return min(max(usedPercent, 0), 100) }
        if let remainingPercent, remainingPercent.isFinite { return min(max(100 - remainingPercent, 0), 100) }
        return 0
    }
}

public struct AgentQuotaDTO: Codable, Sendable, Hashable, Identifiable {
    public var id: String { agent }
    public let agent: String
    public let label: String
    public let plan: String?
    public let summary: String?
    public let windows: [QuotaWindowDTO]?
}

public struct QuotaResponse: Codable, Sendable {
    public let quotas: [AgentQuotaDTO]
    public let at: Int64
    public let disabled: Bool?
}

// MARK: - Outbox & Sync DTOs

public enum OutboxKind: String, Codable, Sendable, Hashable {
    case conv
    case channel
}

public struct OutboxAttachment: Codable, Sendable, Hashable {
    public var uploadId: String?
    public var localPath: String?
    public var filename: String
    public var mimeType: String?

    public init(uploadId: String? = nil, localPath: String? = nil, filename: String, mimeType: String? = nil) {
        self.uploadId = uploadId
        self.localPath = localPath
        self.filename = filename
        self.mimeType = mimeType
    }
}

public struct OutboxEntry: Codable, Sendable, Hashable, Identifiable {
    public var id: String { clientMsgId }
    public let clientMsgId: String
    public let kind: OutboxKind
    public let serverProfileId: String
    /// Conversation key (for `.conv`) or channelId (for `.channel`)
    public let convKey: String
    public let text: String
    public let topicId: String?
    public let targetBotIds: [String]
    public let uploadIds: [String]
    /// Local staging file paths kept for offline re-upload recovery if server-side upload tokens expire.
    public let localFilePaths: [String]
    /// Structured per-attachment metadata ensuring exact attachment count integrity during offline recovery.
    public let attachments: [OutboxAttachment]
    public let replyToId: String?
    public let quoteText: String?
    /// Authenticated user ID that queued this entry (prevents cross-account delivery after re-login).
    public let ownerUserId: String?
    public let createdAt: Int64
    public var attempts: Int
    public var lastError: String?

    /// Total required attachment count (prevents partial attachment silent sends).
    public var expectedAttachmentCount: Int {
        if !attachments.isEmpty { return attachments.count }
        return max(uploadIds.count, localFilePaths.count)
    }

    /// All local staging file paths associated with this entry.
    public var allLocalFilePaths: [String] {
        var seen = Set<String>()
        var result: [String] = []
        for p in attachments.compactMap(\.localPath) + localFilePaths {
            if !p.isEmpty && seen.insert(p).inserted {
                result.append(p)
            }
        }
        return result
    }

    /// Backend idempotency records live 24 hours; older entries require explicit confirmation before auto-retry.
    public var isPastIdempotencyWindow: Bool {
        let ageMs = Int64(Date().timeIntervalSince1970 * 1000) - createdAt
        return ageMs > 23 * 60 * 60 * 1000
    }

    public init(
        clientMsgId: String = "msg_\(UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased())",
        kind: OutboxKind = .conv,
        serverProfileId: String,
        convKey: String,
        text: String,
        topicId: String? = nil,
        targetBotIds: [String] = [],
        uploadIds: [String] = [],
        localFilePaths: [String] = [],
        attachments: [OutboxAttachment] = [],
        replyToId: String? = nil,
        quoteText: String? = nil,
        ownerUserId: String? = nil,
        createdAt: Int64 = Int64(Date().timeIntervalSince1970 * 1000),
        attempts: Int = 0,
        lastError: String? = nil
    ) {
        self.clientMsgId = clientMsgId
        self.kind = kind
        self.serverProfileId = serverProfileId
        self.convKey = convKey
        self.text = text
        self.topicId = topicId
        self.targetBotIds = targetBotIds
        self.uploadIds = uploadIds
        self.localFilePaths = localFilePaths
        self.attachments = attachments
        self.replyToId = replyToId
        self.quoteText = quoteText
        self.ownerUserId = ownerUserId
        self.createdAt = createdAt
        self.attempts = attempts
        self.lastError = lastError
    }
}

public struct SyncDeltaMessageDTO: Codable, Sendable {
    public let anchor: String?
    public let segment: Bool?
    public let id: String
    public let seq: Int64
    public let role: String
    public let agent: String?
    public let model: String?
    public let text: String
    public let steps: [String]?
    public let attachments: [AttachmentInfo]?
    public let footer: String?
    public let ts: Int64
}

public struct SyncDeltaResponse: Codable, Sendable {
    public let convKey: String
    public let afterSeq: Int64
    public let latestSeq: Int64
    public let hasMore: Bool
    public let epoch: String?
    public let messages: [SyncDeltaMessageDTO]
}

public struct BootstrapConversationDTO: Codable, Sendable {
    public let fastModel: String?
    public let canRewind: Bool?
    public let sessionId: String?
    public let runtimeModel: String?
    public let runtimeEffort: String?
    public let usage: TokenUsage?
    public let expert: BotExpertBadge?
    public let canFork: Bool?
    public let canHandoff: Bool?
    public let hidden: Bool?
    public let botThreadArchivedAt: Int64?
    public let tasks: [ScheduledTaskItem]?
    public let scheduled: [ScheduledMessageDTO]?
    public let key: String
    public let title: String?
    public let agent: String?
    public let model: String?
    public let effort: String?
    public let cwd: String?
    public let botId: String?
    public let botRole: String?
    public let channel: String?
    public let channelId: String?
    public let forkOf: String?
    public let worktree: WorktreeInfoDTO?
    public let taskId: String?
    public let resultAt: Int64?
    public let permission: String?
    public let permissionMax: String?
    public let plan: Bool?
    public let context: ContextUsageDTO?
    public let busy: Bool?
    public let activeAt: Int64?
    public let lastActiveAt: Int64?
    public let updatedAt: Int64?
}

public struct FeishuBotSummary: Codable, Sendable, Hashable, Identifiable {
    public let id: String
    public let name: String
    public let enabled: Bool?
}

public struct SidebarDirMeta: Codable, Sendable, Hashable, Identifiable {
    public var id: String { dir }
    public let dir: String
    public let at: Int64
}

public struct BootstrapSidebarMeta: Codable, Sendable {
    public let dirs: [SidebarDirMeta]?
}

public struct SidebarNavItemDTO: Codable, Sendable, Hashable, Identifiable {
    public let id: String
    public let visible: Bool?

    public init(id: String, visible: Bool = true) {
        self.id = id
        self.visible = visible
    }
}

public struct SidebarRemoteAccess: Codable, Sendable {
    public struct Capability: Codable, Sendable {
        public let allowed: Bool?
        public let available: Bool?
    }
    public let allowed: Bool?
    public let desktop: Capability?
    public let terminal: Capability?

    public var canOpenTerminal: Bool { allowed != false && terminal?.allowed == true }
    public var canOpenDesktop: Bool { allowed != false && desktop?.allowed == true && desktop?.available == true }
}

public struct ConversationsPageResponse: Codable, Sendable {
    public let next: ConversationCursor?
    public let conversations: [BootstrapConversationDTO]
}

public struct DirectoryServerItem: Codable, Sendable, Hashable, Identifiable {
    public let id: String
    public let name: String
    public let icon: String?
    public let url: String
    public let serverId: String?
    public let endpoints: [ServerEndpoint]?
}

public struct DirectoryResponse: Codable, Sendable {
    public struct SelfEntry: Codable, Sendable {
        public let id: String
        public let name: String
        public let icon: String?
        public let serverIdentity: ServerIdentity?
    }
    public let `self`: SelfEntry
    public let list: [DirectoryServerItem]
}

public struct BootstrapResponse: Codable, Sendable {
    public let quotaEnabled: Bool?
    public let quotaRefreshMin: Int?
    public let experts: [BotExpertBadge]?
    public let expertOrder: [String]?
    public let workspaceRoot: String?
    public let agents: [AgentDescriptor]?
    public let bots: [FeishuBotSummary]?
    public let conversations: [BootstrapConversationDTO]
    public let personalBots: [BotSummary]?
    public let botChannels: [ChannelSummary]?
    public let botItemOrder: [String]?
    public let dirOrder: [String]?
    public let sidebarNav: [SidebarNavItemDTO]?
    public let remote: SidebarRemoteAccess?
    public let sidebar: BootstrapSidebarMeta?
    public let resultReads: [String: Int64]?
    public let pending: [InteractionRecord]?
    public let user: PublicUser?
    public let serverIdentity: ServerIdentity?
}
