import Foundation

extension LoftAPIClient {
    private struct Accepted: Decodable {}

    public func createLocalMemoSource() async throws -> MemoSourceItem {
        try await sendJSON(segments: ["api", "memos", "sources"], method: "POST",
                           body: ["kind": "local", "name": "我的笔记", "access": "off"], authenticated: true)
    }

    public func recentNotePaths(source: String) async throws -> [String] {
        struct Entry: Decodable { let source, path: String }
        struct Response: Decodable { let items: [Entry] }
        let result: Response = try await sendJSON(segments: ["api", "memos", "quick-list"],
            query: [URLQueryItem(name: "limit", value: "50")], method: "GET", authenticated: true)
        return result.items.filter { $0.source == source }.map(\.path)
    }

    public func cancelQueued(convKey: String, id: String) async throws -> RewindResponse {
        try await sendJSON(segments: ["api", "conversations", convKey, "cancel-queued"], method: "POST",
                           body: ["id": id], authenticated: true)
    }

    public func channelSchedule(_ channel: String) async throws -> [ChannelScheduleItem] {
        struct Response: Decodable { let schedule: [ChannelScheduleItem] }
        let result: Response = try await sendJSON(segments: ["api", "channels", channel], method: "GET", authenticated: true)
        return result.schedule
    }

    public func stopTask(channel: String, task: String) async throws {
        let _: Accepted = try await sendJSON(segments: ["api", "channels", channel, "tasks", task, "stop"],
            method: "POST", body: [String: String](), authenticated: true)
    }

    public func steerTask(channel: String, task: String, text: String) async throws {
        let _: Accepted = try await sendJSON(segments: ["api", "channels", channel, "tasks", task, "steer"],
            method: "POST", body: ["text": text], authenticated: true)
    }

    public func jumpQueued(channel: String, message: String, task: String, blockers: [String]) async throws {
        let _: Accepted = try await sendJSON(segments: ["api", "channels", channel, "messages", message, "jump"],
            query: [URLQueryItem(name: "taskId", value: task)], method: "POST", body: ["blockerIds": blockers], authenticated: true)
    }

    public func cancelQueued(channel: String, message: String, task: String) async throws -> RewindDraftDTO {
        struct Response: Decodable { let draft: RewindDraftDTO }
        let result: Response = try await sendJSON(segments: ["api", "channels", channel, "messages", message, "cancel-queued"],
            query: [URLQueryItem(name: "taskId", value: task)], method: "POST", body: [String: String](), authenticated: true)
        return result.draft
    }

    public func requeue(channel: String, text: String, bot: String, mode: String) async throws -> String? {
        struct Payload: Encodable { let text, mode: String; let targetBotIds: [String] }
        struct Response: Decodable { struct Message: Decodable { let topicId: String? }; let userMessage: Message }
        let result: Response = try await sendJSON(segments: ["api", "channels", channel, "messages"], method: "POST",
            body: Payload(text: text, mode: mode, targetBotIds: [bot]), authenticated: true)
        return result.userMessage.topicId
    }
}
