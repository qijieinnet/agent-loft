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
}

public struct AgentDescriptor: Codable, Sendable, Hashable, Identifiable {
    public let id: String
    public let label: String
    public let enabled: Bool
    public let allowed: Bool?
    public let models: [String]?

    public init(id: String, label: String, enabled: Bool, allowed: Bool? = true, models: [String]? = nil) {
        self.id = id
        self.label = label
        self.enabled = enabled
        self.allowed = allowed
        self.models = models
    }
}

public struct ConversationModelItem: Codable, Sendable, Hashable, Identifiable {
    public var id: String { value }
    public let value: String
    public let label: String
    public let description: String?
    public let efforts: [String]?

    private enum CodingKeys: String, CodingKey {
        case id, value, label, name, description, efforts
    }

    public init(value: String, label: String, description: String? = nil, efforts: [String]? = nil) {
        self.value = value
        self.label = label
        self.description = description
        self.efforts = efforts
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
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(value, forKey: .value)
        try c.encode(label, forKey: .label)
        try c.encodeIfPresent(description, forKey: .description)
        try c.encodeIfPresent(efforts, forKey: .efforts)
    }
}

public struct ConversationModelsResponse: Codable, Sendable {
    public let models: [ConversationModelItem]
    public let current: String?
    public let effort: String?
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
    public var busy: Bool
    public var unreadCount: Int
    public var updatedAt: Int64
    public var syncedSeq: Int64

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
        clientMsgId: String? = nil
    ) {
        self.id = id
        self.convKey = convKey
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
    public let busy: Bool?
    public let pending: Int?
    public let unread: Bool?
}

public struct BotExpertBadge: Codable, Sendable, Hashable {
    public let id: String?
    public let name: String?
    public let icon: String?
    public let color: String?
}

public struct BotSummary: Codable, Sendable, Hashable, Identifiable {
    public let id: String
    public let name: String
    public let description: String?
    public let engine: String?
    public let expert: BotExpertBadge?
    public let mainConvKey: String?
    public let dmConvKey: String?
    public let defaultConvKey: String?
    public let busy: Bool?
    public let pending: Int?
    public let threads: [BotThreadSummary]?

    public var primaryConvKey: String? {
        defaultConvKey ?? mainConvKey ?? dmConvKey ?? threads?.first?.key
    }

    public var displayEmoji: String {
        if let icon = expert?.icon, !icon.isEmpty { return icon }
        return "🤖"
    }
}

public struct ChannelBotItem: Codable, Sendable, Hashable, Identifiable {
    public var id: String { botId }
    public let botId: String
    public let name: String
    public let isLead: Bool?
    public let busy: Bool?
    public let agent: String?
    public let model: String?
}

public struct ChannelSummary: Codable, Sendable, Hashable, Identifiable {
    public let id: String
    public let name: String
    public let title: String?
    public let icon: String?
    public let color: String?
    public let busy: Bool?
    public let unreadCount: Int?
    public let pendingCount: Int?
    public let bots: [ChannelBotItem]?

    public var displayTitle: String {
        if let title, !title.isEmpty { return title }
        return name
    }

    public var displayIcon: String {
        if let icon, !icon.isEmpty { return icon }
        return "#"
    }
}

public struct ChannelMessage: Codable, Sendable, Hashable, Identifiable {
    public let id: String
    public let channelId: String
    public let seq: Int64
    public let senderType: String // "user" | "bot" | "system"
    public let senderId: String
    public let senderName: String
    public var text: String
    public let status: String?
    public let topicId: String?
    public let engine: String?
    public let model: String?
    public let createdAt: Int64
    public var isStreaming: Bool?

    public init(
        id: String,
        channelId: String,
        seq: Int64,
        senderType: String,
        senderId: String,
        senderName: String,
        text: String,
        status: String? = nil,
        topicId: String? = nil,
        engine: String? = nil,
        model: String? = nil,
        createdAt: Int64,
        isStreaming: Bool? = nil
    ) {
        self.id = id
        self.channelId = channelId
        self.seq = seq
        self.senderType = senderType
        self.senderId = senderId
        self.senderName = senderName
        self.text = text
        self.status = status
        self.topicId = topicId
        self.engine = engine
        self.model = model
        self.createdAt = createdAt
        self.isStreaming = isStreaming
    }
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
    public var id: String { label ?? name ?? UUID().uuidString }
    public let name: String?
    public let label: String?
    public let usedPercent: Double?
    public let remainingPercent: Double?
    public let resetText: String?

    public var displayPercentUsed: Double {
        if let usedPercent { return min(max(usedPercent, 0), 100) }
        if let remainingPercent { return min(max(100 - remainingPercent, 0), 100) }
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

public struct OutboxEntry: Codable, Sendable, Hashable, Identifiable {
    public var id: String { clientMsgId }
    public let clientMsgId: String
    public let serverProfileId: String
    public let convKey: String
    public let text: String
    public let createdAt: Int64
    public var attempts: Int
    public var lastError: String?

    public init(
        clientMsgId: String = "msg_\(UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased())",
        serverProfileId: String,
        convKey: String,
        text: String,
        createdAt: Int64 = Int64(Date().timeIntervalSince1970 * 1000),
        attempts: Int = 0,
        lastError: String? = nil
    ) {
        self.clientMsgId = clientMsgId
        self.serverProfileId = serverProfileId
        self.convKey = convKey
        self.text = text
        self.createdAt = createdAt
        self.attempts = attempts
        self.lastError = lastError
    }
}

public struct SyncDeltaMessageDTO: Codable, Sendable {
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
    public let key: String
    public let title: String?
    public let agent: String?
    public let model: String?
    public let effort: String?
    public let cwd: String?
    public let botId: String?
    public let botRole: String?
    public let busy: Bool?
    public let activeAt: Int64?
    public let lastActiveAt: Int64?
    public let updatedAt: Int64?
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
    public let agents: [AgentDescriptor]?
    public let conversations: [BootstrapConversationDTO]
    public let personalBots: [BotSummary]?
    public let botChannels: [ChannelSummary]?
    public let pending: [InteractionRecord]?
    public let user: PublicUser?
    public let serverIdentity: ServerIdentity?
}
