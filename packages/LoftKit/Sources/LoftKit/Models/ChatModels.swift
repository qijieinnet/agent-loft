import Foundation

public enum MessageRole: String, Codable, Sendable, Hashable {
    case user
    case assistant
    case question
    case system
}

public struct ConversationSummary: Codable, Sendable, Hashable, Identifiable {
    public var id: String { "\(serverProfileId)::\(key)" }
    public var serverProfileId: String
    public var key: String
    public var title: String
    public var agent: String
    public var model: String?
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
        self.footer = footer
        self.ts = ts
        self.isStreaming = isStreaming
        self.clientMsgId = clientMsgId
    }
}

public struct BotSummary: Codable, Sendable, Hashable, Identifiable {
    public let id: String
    public let name: String
    public let emoji: String?
    public let mainConvKey: String?
    public let dmConvKey: String?
    public let role: String?

    public init(id: String, name: String, emoji: String? = nil, mainConvKey: String? = nil, dmConvKey: String? = nil, role: String? = nil) {
        self.id = id
        self.name = name
        self.emoji = emoji
        self.mainConvKey = mainConvKey
        self.dmConvKey = dmConvKey
        self.role = role
    }
}

public struct ChannelSummary: Codable, Sendable, Hashable, Identifiable {
    public let id: String
    public let name: String
    public let emoji: String?
    public let unreadCount: Int?

    public init(id: String, name: String, emoji: String? = nil, unreadCount: Int? = nil) {
        self.id = id
        self.name = name
        self.emoji = emoji
        self.unreadCount = unreadCount
    }
}

public struct PendingInteraction: Codable, Sendable, Hashable, Identifiable {
    public let id: String
    public let convKey: String
    public let kind: String
    public let title: String
    public let detail: String?
    public let batchable: Bool
    public let createdAt: Int64

    public init(
        id: String,
        convKey: String,
        kind: String,
        title: String,
        detail: String? = nil,
        batchable: Bool = false,
        createdAt: Int64 = 0
    ) {
        self.id = id
        self.convKey = convKey
        self.kind = kind
        self.title = title
        self.detail = detail
        self.batchable = batchable
        self.createdAt = createdAt
    }
}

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
    public let cwd: String?
    public let botId: String?
    public let botRole: String?
    public let busy: Bool?
    public let lastActiveAt: Int64?
    public let updatedAt: Int64?
}

public struct BootstrapResponse: Codable, Sendable {
    public let conversations: [BootstrapConversationDTO]
    public let personalBots: [BotSummary]?
    public let botChannels: [ChannelSummary]?
    public let user: PublicUser?
    public let serverIdentity: ServerIdentity?
}
