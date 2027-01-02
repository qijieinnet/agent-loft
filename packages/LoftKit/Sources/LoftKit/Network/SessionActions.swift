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

    public func renameThread(bot: String, key: String, title: String) async throws {
        let _: Acknowledgement = try await sendJSON(segments: ["api", "bots", bot, "threads", key], method: "PATCH", body: ["title": title], authenticated: true)
    }

    public func archiveThread(bot: String, key: String) async throws {
        let _: Acknowledgement = try await sendJSON(segments: ["api", "bots", bot, "threads", key], method: "PATCH", body: ["archived": true], authenticated: true)
    }

    public func deleteThread(bot: String, key: String) async throws {
        let _: Acknowledgement = try await sendJSON(segments: ["api", "bots", bot, "threads", key], method: "DELETE", authenticated: true)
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

    public func renameTopic(channel: String, id: String, title: String) async throws {
        let _: Acknowledgement = try await sendJSON(segments: ["api", "channels", channel, "topics", id], method: "PATCH", body: ["title": title], authenticated: true)
    }

    public func archiveTopic(channel: String, id: String) async throws {
        let _: Acknowledgement = try await sendJSON(segments: ["api", "channels", channel, "topics", id], method: "PATCH", body: ["archived": true], authenticated: true)
    }

    public func deleteTopic(channel: String, id: String) async throws {
        let _: Acknowledgement = try await sendJSON(segments: ["api", "channels", channel, "topics", id], method: "DELETE", authenticated: true)
    }

    public func channelPanel(_ id: String) async throws -> ChannelPanelDetail {
        try await sendJSON(segments: ["api", "channels", id], method: "GET", authenticated: true)
    }

    public func editTask(_ id: String, title: String, prompt: String, schedule: TaskScheduleDTO?) async throws {
        struct Payload: Encodable { let title, prompt: String; let schedule: TaskScheduleDTO? }
        let _: Acknowledgement = try await sendJSON(segments: ["api", "tasks", id], method: "PATCH",
            body: Payload(title: title, prompt: prompt, schedule: schedule), authenticated: true)
    }
}
