import Foundation

public struct WorkspaceEntry: Codable, Sendable, Hashable, Identifiable {
    public var id: String { path ?? name }
    public let name: String
    public let path: String?
    public let type: String // "dir" | "file"
    public let size: Int64?
    public let ignored: Bool?

    public var isDirectory: Bool { type == "dir" || type == "directory" }
}

public struct WorkspaceTreeResponse: Codable, Sendable {
    public let path: String
    public let entries: [WorkspaceEntry]
}

public struct WorkspaceTextResponse: Codable, Sendable {
    public let path: String?
    public let content: String
    public let hash: String?
    public let truncated: Bool?
}

/// Matches backend `GitFileChange` (`src/core/git.ts`):
/// `staged` and `unstaged` are optional `GitFileState` strings ("modified" | "added" | "deleted" | "renamed" | "copied" | "typechange" | "untracked" | "conflicted").
public struct GitFileChange: Codable, Sendable, Hashable, Identifiable {
    public var id: String { path }
    public let path: String
    public let oldPath: String?
    public let staged: String?
    public let unstaged: String?
    public let sensitive: Bool?

    public init(path: String, oldPath: String? = nil, staged: String? = nil, unstaged: String? = nil, sensitive: Bool? = nil) {
        self.path = path
        self.oldPath = oldPath
        self.staged = staged
        self.unstaged = unstaged
        self.sensitive = sensitive
    }

    public var stagedShortCode: String { Self.shortCode(staged) }
    public var unstagedShortCode: String { Self.shortCode(unstaged) }

    public static func shortCode(_ state: String?) -> String {
        switch state {
        case "added": return "A"
        case "modified": return "M"
        case "deleted": return "D"
        case "renamed": return "R"
        case "copied": return "C"
        case "untracked": return "?"
        case "conflicted": return "!"
        case "typechange": return "T"
        default: return ""
        }
    }
}

public struct GitDiffStats: Codable, Sendable, Hashable {
    public let added: Int
    public let removed: Int
}

public struct GitStatusResponse: Codable, Sendable {
    public let repo: Bool?
    public let root: String?
    public let prefix: String?
    public let branch: String?
    public let head: String?
    public let upstream: String?
    public let ahead: Int?
    public let behind: Int?
    public let files: [GitFileChange]
    public let truncated: Bool?
    public let stats: GitDiffStats?

    public var isGitRepo: Bool { repo != false }

    private enum CodingKeys: String, CodingKey {
        case repo, root, prefix, branch, head, upstream, ahead, behind, files, truncated, stats
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.repo = try c.decodeIfPresent(Bool.self, forKey: .repo)
        self.root = try c.decodeIfPresent(String.self, forKey: .root)
        self.prefix = try c.decodeIfPresent(String.self, forKey: .prefix)
        self.branch = try c.decodeIfPresent(String.self, forKey: .branch)
        self.head = try c.decodeIfPresent(String.self, forKey: .head)
        self.upstream = try c.decodeIfPresent(String.self, forKey: .upstream)
        self.ahead = try c.decodeIfPresent(Int.self, forKey: .ahead)
        self.behind = try c.decodeIfPresent(Int.self, forKey: .behind)
        self.files = try c.decodeIfPresent([GitFileChange].self, forKey: .files) ?? []
        self.truncated = try c.decodeIfPresent(Bool.self, forKey: .truncated)
        self.stats = try c.decodeIfPresent(GitDiffStats.self, forKey: .stats)
    }

    public var stagedFiles: [GitFileChange] {
        files.filter { $0.staged != nil }
    }

    public var unstagedFiles: [GitFileChange] {
        files.filter { $0.unstaged != nil }
    }
}

public struct GitDiffResponse: Codable, Sendable {
    public let diff: String?
    public let text: String?
    public let patch: String?
    public let binary: Bool?

    public var unifiedText: String {
        diff ?? patch ?? text ?? ""
    }
}

public struct TerminalInfo: Codable, Sendable, Hashable, Identifiable {
    public let id: String
    public let cwd: String?
    public let title: String?
    public let shell: String?
    public let cols: Int?
    public let rows: Int?
    public let createdAt: Int64?
}

public struct TerminalsListResponse: Codable, Sendable {
    public let enabled: Bool?
    public let allowed: Bool?
    public let available: Bool?
    public let reason: String?
    public let terminals: [TerminalInfo]
}

// MARK: - Workspace Write Operations

public struct WorkspaceSaveResponse: Codable, Sendable {
    public let hash: String
    public let size: Int64?
    public let mtime: Double?
}

public struct WorkspaceCreateResponse: Codable, Sendable {
    public let path: String
    public let type: String
}

// MARK: - Bot & Channel Notebook / Memories / Rollover

public struct NotebookDTO: Codable, Sendable, Hashable {
    public let content: String
    public let rev: Int?
    public let updatedAt: Int64?
    public let updatedBy: String?

    public init(content: String, rev: Int? = nil, updatedAt: Int64? = nil, updatedBy: String? = nil) {
        self.content = content
        self.rev = rev
        self.updatedAt = updatedAt
        self.updatedBy = updatedBy
    }
}

public struct ChannelNotebookResponse: Codable, Sendable {
    public let notebook: NotebookDTO?
}

public struct ChannelDetailKnowledgeDTO: Codable, Sendable {
    public let notebook: NotebookDTO?
    public let memories: [MemoryItemDTO]?
}

public struct ChannelMemoriesResponse: Codable, Sendable {
    public let memories: [MemoryItemDTO]
}

public struct BotNotebookResponse: Codable, Sendable {
    public let notebook: NotebookDTO?
}

public struct BotMemoriesResponse: Codable, Sendable {
    public let items: [MemoryItemDTO]
}

public struct BotRolloverResponse: Codable, Sendable {
    public let rolled: Bool
    public let convKey: String?
}

// MARK: - Remote Desktop

public struct DesktopScreenDTO: Codable, Sendable, Hashable, Identifiable {
    public var id: String { "\(index ?? 0)-\(name)" }
    public let index: Int?
    public let name: String
    public let width: Int?
    public let height: Int?
}

public struct RemoteDesktopStatusDTO: Codable, Sendable {
    public let allowed: Bool
    public let available: Bool
    public let source: String?
    public let platform: String?
    public let nativeAvailable: Bool?
    public let reason: String?
}

public struct RemoteStatusResponse: Codable, Sendable {
    public let allowed: Bool
    public let desktop: RemoteDesktopStatusDTO?
}

public struct DesktopSessionResponse: Codable, Sendable {
    public let source: String?
    public let accessibility: Bool?
    public let screens: [DesktopScreenDTO]?
}

public struct DesktopScreensResponse: Codable, Sendable {
    public let screens: [DesktopScreenDTO]
}

// MARK: - Offline Full-Text Search

public struct OfflineSearchHit: Sendable, Hashable, Identifiable {
    public var id: String { "\(serverProfileId)::\(convKey)::\(msgId)" }
    public let msgId: String
    public let serverProfileId: String
    public let convKey: String
    public let convTitle: String
    public let seq: Int64
    public let role: MessageRole
    public let snippet: String
    public let ts: Int64
}
