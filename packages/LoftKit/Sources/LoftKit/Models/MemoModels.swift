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
    public struct Owner: Codable, Sendable, Hashable { public let id, name: String }
    public let sharedBy: Owner?
    public let permission: String?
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
    public let title: String?
    public let name: String?
    public let prompt: String?
    public let enabled: Bool?
    public let schedule: TaskScheduleDTO?
    public let running: Bool?
    public let nextRunAt: Int64?
    public let convKey: String?

    public var displayTitle: String {
        if let title, !title.isEmpty { return title }
        if let name, !name.isEmpty { return name }
        return id
    }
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
