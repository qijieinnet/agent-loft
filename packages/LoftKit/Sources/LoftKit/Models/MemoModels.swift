import Foundation

public struct WorkspaceDirListing: Codable, Sendable {
    public let path: String?
    public let root: String?
    public let dirs: [String]?
    public let entries: [WorkspaceEntry]?

    public var folderNames: [String] {
        if let dirs { return dirs }
        return (entries ?? []).filter(\.isDirectory).map(\.name)
    }
}

public struct MemoSourceItem: Codable, Sendable, Hashable, Identifiable {
    public let id: String
    public let name: String
    public let kind: String
    public let readOnly: Bool?
    public let shared: Bool?
}

public struct MemoTreeEntry: Codable, Sendable, Hashable, Identifiable {
    public var id: String { name }
    public let name: String
    public let directory: Bool
    public let size: Int64?
    public let mtime: Int64?
}

public struct MemoTreeResponse: Codable, Sendable {
    public let entries: [MemoTreeEntry]
    public let next: String?
}

public struct MemoFileResponse: Codable, Sendable {
    public let text: String
    public let version: String?
}

public struct MemoSaveResponse: Codable, Sendable {
    public let version: String?
}

public struct ScheduledTaskItem: Codable, Sendable, Hashable, Identifiable {
    public let id: String
    public let name: String?
    public let prompt: String?
    public let enabled: Bool?
    public let running: Bool?
    public let nextRunAt: Int64?
    public let convKey: String?
}

public struct TasksListResponse: Codable, Sendable {
    public let tasks: [ScheduledTaskItem]
    public let tz: String?
}

public struct MemoryItemDTO: Codable, Sendable, Hashable, Identifiable {
    public let id: String
    public let text: String
    public let kind: String?
    public let tier: String?
    public let source: String?
    public let createdAt: Int64?
    public let updatedAt: Int64?
}

public struct MemoryOverviewResponse: Codable, Sendable {
    public let enabled: Bool?
    public let about: String?
    public let items: [MemoryItemDTO]?
    public let pending: Int?
}
