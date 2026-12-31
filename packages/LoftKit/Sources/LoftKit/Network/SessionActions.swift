import Foundation

extension LoftAPIClient {
    private struct Acknowledgement: Decodable {}

    public func handoff(key: String, expert: String, stop: Bool, worktree: Bool) async throws -> BootstrapConversationDTO {
        struct Payload: Encodable { let expert: String; let stop, worktree: Bool }
        struct Response: Decodable { let info: BootstrapConversationDTO }
        let response: Response = try await sendJSON(segments: ["api", "conversations", key, "handoff"], method: "POST",
            body: Payload(expert: expert, stop: stop, worktree: worktree), authenticated: true)
        return response.info
    }

    public func feishuTargets() async throws -> FeishuTargets {
        try await sendJSON(segments: ["api", "feishu", "targets"], method: "GET", authenticated: true)
    }

    public func continueInFeishu(key: String, bot: String, chat: String) async throws -> String {
        struct Response: Decodable { let text: String }
        let response: Response = try await sendJSON(segments: ["api", "conversations", key, "feishu"], method: "POST",
            body: ["botId": bot, "chatId": chat], authenticated: true)
        return response.text
    }

    public func worktreeEligible(cwd: String) async throws -> Bool {
        struct Response: Decodable { let eligible: Bool }
        let response: Response = try await sendJSON(segments: ["api", "dirs", "git"],
            query: [URLQueryItem(name: "path", value: cwd)], method: "GET", authenticated: true)
        return response.eligible
    }

    public func archivedThreads(bot: String) async throws -> [BotThreadSummary] {
        struct Response: Decodable { let threads: [BotThreadSummary] }
        let response: Response = try await sendJSON(segments: ["api", "bots", bot, "threads"],
            query: [URLQueryItem(name: "archived", value: "1")], method: "GET", authenticated: true)
        return response.threads
    }

    public func openThread(bot: String, restore key: String? = nil, worktree: Bool = false) async throws -> ThreadResponse {
        let path = ["api", "bots", bot, "threads"]
        if let key {
            return try await sendJSON(segments: path + [key], method: "PATCH", body: ["archived": false], authenticated: true)
        }
        return try await sendJSON(segments: path, method: "POST", body: ["worktree": worktree], authenticated: true)
    }

    public func archivedTopics(channel: String) async throws -> [ChannelTopicItem] {
        struct Response: Decodable { let topics: [ChannelTopicItem] }
        let response: Response = try await sendJSON(segments: ["api", "channels", channel, "topics"],
            query: [URLQueryItem(name: "archived", value: "1")], method: "GET", authenticated: true)
        return response.topics
    }

    public func openTopic(channel: String, restore id: String? = nil, mode: String = "topic") async throws -> ChannelTopicItem {
        struct Response: Decodable { let topic: ChannelTopicItem }
        let path = ["api", "channels", channel, "topics"]
        let response: Response
        if let id {
            response = try await sendJSON(segments: path + [id], method: "PATCH", body: ["archived": false], authenticated: true)
        } else {
            response = try await sendJSON(segments: path, method: "POST", body: ["mode": mode], authenticated: true)
        }
        return response.topic
    }

    public func channelPanel(_ id: String) async throws -> ChannelPanelDetail {
        try await sendJSON(segments: ["api", "channels", id], method: "GET", authenticated: true)
    }

    public func editChannel(_ id: String, name: String, title: String, instructions: String, cwd: String,
                            isolated: Bool, autoRoute: Bool) async throws -> ChannelPanelDetail {
        struct Payload: Encodable { let name, title, instructions, cwd: String; let isolated, autoRoute: Bool }
        return try await sendJSON(segments: ["api", "channels", id], method: "PATCH",
            body: Payload(name: name, title: title, instructions: instructions, cwd: cwd, isolated: isolated, autoRoute: autoRoute),
            authenticated: true)
    }

    public enum MemberAction: Sendable { case add, remove, lead, note(String) }
    public func channelMember(_ id: String, bot: String, action: MemberAction) async throws -> ChannelPanelDetail {
        let path = ["api", "channels", id, "bots"]
        switch action {
        case .add: return try await sendJSON(segments: path, method: "POST", body: ["botId": bot], authenticated: true)
        case .remove: return try await sendJSON(segments: path + [bot], method: "DELETE", authenticated: true)
        case .lead: return try await sendJSON(segments: path + [bot], method: "PATCH", body: ["isLead": true], authenticated: true)
        case .note(let note): return try await sendJSON(segments: path + [bot], method: "PATCH", body: ["roleNote": note], authenticated: true)
        }
    }

    public func dailyChannelTask(_ id: String, title: String, prompt: String, time: String, bot: String?) async throws {
        struct Payload: Encodable {
            let title, prompt: String
            let schedule: TaskScheduleDTO
            let botId: String?
            let notify = "smart"
        }
        let _: Acknowledgement = try await sendJSON(segments: ["api", "channels", id, "tasks"], method: "POST",
            body: Payload(title: title, prompt: prompt, schedule: .init(kind: "daily", time: time), botId: bot), authenticated: true)
    }

    public func editTask(_ id: String, title: String, prompt: String, schedule: TaskScheduleDTO?) async throws {
        struct Payload: Encodable { let title, prompt: String; let schedule: TaskScheduleDTO? }
        let _: Acknowledgement = try await sendJSON(segments: ["api", "tasks", id], method: "PATCH",
            body: Payload(title: title, prompt: prompt, schedule: schedule), authenticated: true)
    }
}
