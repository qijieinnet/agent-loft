import Foundation

public struct TokenUsage: Codable, Sendable, Hashable {
    public let input, cacheWrite, cacheRead, output, reasoning: Int?
    public let costUsd: Double?
}

public struct BotMember: Codable, Sendable, Hashable {
    public let userId: String
}

public struct ConversationCursor: Codable, Sendable {
    public let at: Int64
    public let key: String
}

public struct ThreadResponse: Decodable, Sendable {
    public let info: BootstrapConversationDTO
    public let bot: BotSummary
}

public struct FeishuTargets: Decodable, Sendable {
    public struct Chat: Decodable, Sendable {
        public let chatId, label: String
        public let attached: String?
    }
    public struct Bot: Decodable, Sendable, Identifiable {
        public let id, name: String
        public let chats: [Chat]
    }
    public let bots: [Bot]
}

public struct TaskScheduleDTO: Codable, Sendable, Hashable {
    public var kind: String
    public var at: Int64?
    public var time, expr: String?
    public var times: [String]?
    public var days: [Int]?
    public var day, every, minute: Int?

    public init(
        kind: String,
        at: Int64? = nil,
        time: String? = nil,
        times: [String]? = nil,
        days: [Int]? = nil,
        day: Int? = nil,
        every: Int? = nil,
        minute: Int? = nil,
        expr: String? = nil
    ) {
        self.kind = kind
        self.at = at
        self.time = time
        self.times = times
        self.days = days
        self.day = day
        self.every = every
        self.minute = minute
        self.expr = expr
    }
}

public struct ChannelPanelDetail: Decodable, Sendable {
    public struct RecentTask: Decodable, Sendable {
        public let state, instruction: String
        public let ownerBotId: String?
    }
    public let channel: ChannelSummary
    public let availableBots: [BotSummary]?
    public let tasks: [RecentTask]?
    public let scheduledTasks: [ScheduledTaskItem]?
}
