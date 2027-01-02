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

    public init(index: Int? = nil, name: String, width: Int? = nil, height: Int? = nil) {
        self.index = index
        self.name = name
        self.width = width
        self.height = height
    }
}

public struct RemoteTerminalStatusDTO: Codable, Sendable {
    public let enabled: Bool?
    public let allowed: Bool?
    public let available: Bool?
    public let reason: String?
    public let keepAliveMin: Int?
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
    public let terminal: RemoteTerminalStatusDTO?
    public let desktop: RemoteDesktopStatusDTO?
}

public struct DesktopSessionResponse: Codable, Sendable {
    public let password: String?
    public let source: String?
    public let accessibility: Bool?
    public let screens: [DesktopScreenDTO]?
}

public struct DesktopScreensResponse: Codable, Sendable {
    public let screens: [DesktopScreenDTO]
}

public struct DesktopStatsSnapshotDTO: Codable, Sendable, Equatable {
    public let engine: String
    public let codec: String
    public let quality: String
    public let width: Int
    public let height: Int
    public let srcWidth: Int
    public let srcHeight: Int
    public let fps: Double
    public let kbps: Double
    public let rttMs: Int?
    public let captureMs: Double?
    public let encodeMs: Double?
    public let droppedFrames: Int
    public let continuous: Bool
    public let accessibility: Bool?
    public let updatedAt: Int64
}

public struct DesktopStatsResponse: Codable, Sendable {
    public let stats: DesktopStatsSnapshotDTO?
}

public struct DesktopPermissionsResponse: Codable, Sendable {
    public let supported: Bool
    public let screenRecording: Bool
    public let accessibility: Bool
    public let reason: String?
    public let screens: [DesktopScreenDTO]?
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

// MARK: - Workspace Full-Text Search (/api/conversations/:key/git-search)

public struct RepoSearchHit: Codable, Sendable, Hashable, Identifiable {
    public var id: String { "\(path):\(line ?? 0):\(column ?? 0)" }
    public let path: String
    public let line: Int?
    public let column: Int?
    public let before: String?
    public let match: String?
    public let after: String?
}

public struct RepoSearchResponse: Codable, Sendable {
    public let hits: [RepoSearchHit]
    public let truncated: Bool?
    public let largeFiles: Int?
}

// MARK: - Quick Ask (/api/quick-ask SSE)

public struct QuickAskHistoryItem: Codable, Sendable, Hashable, Identifiable {
    public let id: String
    public let role: String // "user" | "assistant"
    public let text: String

    public init(id: String = UUID().uuidString, role: String, text: String) {
        self.id = id
        self.role = role
        self.text = text
    }

    enum CodingKeys: String, CodingKey { case role, text }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = UUID().uuidString
        self.role = try c.decode(String.self, forKey: .role)
        self.text = try c.decode(String.self, forKey: .text)
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(role, forKey: .role)
        try c.encode(text, forKey: .text)
    }
}

public enum QuickAskEvent: Sendable {
    case delta(String)
    case done(text: String, by: String?)
    case error(String)
}

// MARK: - Skills (/api/skills)

public struct SkillItemDTO: Codable, Sendable, Identifiable, Hashable {
    public let id: String
    public let name: String
    public let description: String?
    public let owner: String?
    public let ownerName: String?
    public let mine: Bool?
    public let visibility: String?
    public let installed: Bool?
    public let canInstall: Bool?
    public let enabled: Bool?
    public let canDelete: Bool?
    public let updatePending: Bool?
    public let updatedAt: Int64?
}

public struct MachineSkillDTO: Codable, Sendable, Identifiable, Hashable {
    public var id: String { name }
    public let name: String
    public let description: String?
    public let dir: String?
    public let agents: [String]?
}

public struct SkillsListResponse: Codable, Sendable {
    public let skills: [SkillItemDTO]
    public let machine: [MachineSkillDTO]?
}

// MARK: - MCP Servers (/api/mcp)

public struct McpPairDTO: Codable, Sendable, Hashable {
    public let name: String
    public let value: String?
    public let secret: Bool?
    public let set: Bool?
}

public struct McpServerDTO: Codable, Sendable, Identifiable, Hashable {
    public let id: String
    public let name: String
    public let description: String?
    public let type: String
    public let command: String?
    public let args: [String]?
    public let url: String?
    public let ask: Bool?
    public let shared: Bool?
    public let mine: Bool?
    public let ownerName: String?
    public let runnable: Bool?
    public let usedBy: [String]?
    public let updatedAt: Int64?
}

public struct McpListResponse: Codable, Sendable {
    public let servers: [McpServerDTO]
    public let stdio: Bool?
}

// MARK: - Bot Update & Server System/Upgrade

public struct BotUpdateResponse: Codable, Sendable {
    public let bot: BotSummary
}

public struct ServerVersionInfoDTO: Codable, Sendable {
    public let version: String
    public let latest: String?
    public let latestError: String?
    public let updateAvailable: Bool?
    public let installKind: String?
    public let service: String?
    public let canUpgrade: Bool?
    public let reason: String?
    public let upgrading: Bool?
    public let pendingVersion: String?
    public let upgradeError: String?
}

public struct ServerUpgradeStatusDTO: Codable, Sendable {
    public let version: String?
    public let upgrading: Bool?
    public let pendingVersion: String?
    public let error: String?
}

public struct SystemCpuMetricsDTO: Codable, Sendable {
    public let percent: Double
    public let cores: Int
    public let model: String?
    public let loadAvg: [Double]?
}

public struct SystemMemoryMetricsDTO: Codable, Sendable {
    public let totalBytes: Int64
    public let usedBytes: Int64
    public let availableBytes: Int64
    public let percent: Double
    public let source: String?
}

public struct SystemProcessMetricsDTO: Codable, Sendable {
    public let rssBytes: Int64
    public let heapUsedBytes: Int64
    public let uptimeSec: Double
}

public struct SystemDiskMetricsDTO: Codable, Sendable {
    public let path: String
    public let totalBytes: Int64
    public let usedBytes: Int64
    public let availableBytes: Int64
    public let percent: Double
}

public struct SystemMetricsPointDTO: Codable, Sendable {
    public let at: Int64
    public let cpuPercent: Double
    public let memPercent: Double
}

public struct SystemMetricsDTO: Codable, Sendable {
    public let at: Int64
    public let hostname: String
    public let platform: String
    public let arch: String
    public let cpu: SystemCpuMetricsDTO
    public let memory: SystemMemoryMetricsDTO
    public let process: SystemProcessMetricsDTO
    public let disk: SystemDiskMetricsDTO?
    public let history: [SystemMetricsPointDTO]?
}

// MARK: - Library & Albums (/api/library)

public struct LibraryConvRefDTO: Codable, Sendable, Hashable {
    public let key: String
    public let title: String
    public let hidden: Bool?

    public init(key: String, title: String, hidden: Bool? = nil) {
        self.key = key
        self.title = title
        self.hidden = hidden
    }
}

public struct LibraryFileDTO: Codable, Sendable, Hashable, Identifiable {
    public let id: String
    public let name: String
    public let kind: String // "image" | "file" | "media"
    public let size: Int64
    public let source: String?
    public let createdAt: Int64
    public let url: String
    public let conv: LibraryConvRefDTO?

    public init(
        id: String,
        name: String,
        kind: String,
        size: Int64,
        source: String? = nil,
        createdAt: Int64,
        url: String,
        conv: LibraryConvRefDTO? = nil
    ) {
        self.id = id
        self.name = name
        self.kind = kind
        self.size = size
        self.source = source
        self.createdAt = createdAt
        self.url = url
        self.conv = conv
    }
}

public struct LibrarySummaryDTO: Codable, Sendable, Hashable {
    public let count: Int?
    public let size: Int64?
    public let bytes: Int64?

    public init(count: Int? = nil, size: Int64? = nil, bytes: Int64? = nil) {
        self.count = count
        self.size = size
        self.bytes = bytes
    }

    /// Server returns `{ count, size }`; falls back to `bytes` for backward compatibility.
    public var totalBytes: Int64 { size ?? bytes ?? 0 }
    public var totalCount: Int { count ?? 0 }
}

public struct LibraryListResponse: Codable, Sendable {
    public let files: [LibraryFileDTO]
    public let more: Bool?
    public let summary: LibrarySummaryDTO?

    public init(files: [LibraryFileDTO], more: Bool? = nil, summary: LibrarySummaryDTO? = nil) {
        self.files = files
        self.more = more
        self.summary = summary
    }
}

public struct LibraryDeleteResponse: Codable, Sendable {
    public let deleted: Int
    public let summary: LibrarySummaryDTO?

    public init(deleted: Int, summary: LibrarySummaryDTO? = nil) {
        self.deleted = deleted
        self.summary = summary
    }
}

public struct AttachFromLibraryResponse: Codable, Sendable {
    public let uploads: [AttachmentUploadResponse]
}

// MARK: - Users, Feishu & Weixin Account Bindings

public struct UserAccountDTO: Codable, Sendable, Hashable, Identifiable {
    public let id: String
    public let name: String
    public let role: String
    public let disabled: Bool?
    public let devices: Int?
    public let feishuLinks: Int?
    public let createdAt: Int64?
}

public struct UsersListResponse: Codable, Sendable {
    public let users: [UserAccountDTO]
    public let me: String?
}

public struct FeishuLinkDTO: Codable, Sendable, Hashable, Identifiable {
    public var id: String { "\(botId)::\(openId)" }
    public let botId: String
    public let botName: String?
    public let openId: String
    public let linkedAt: Int64?
}

public struct FeishuBotRefDTO: Codable, Sendable, Hashable, Identifiable {
    public let id: String
    public let name: String
}

public struct FeishuAccountResponse: Codable, Sendable {
    public let links: [FeishuLinkDTO]
    public let bots: [FeishuBotRefDTO]?
}

public struct FeishuLinkCodeResponse: Codable, Sendable {
    public let code: String
    public let expiresAt: Int64
}

public struct WeixinStatusDTO: Codable, Sendable {
    public let state: String?
    public let since: Int64?
    public let error: String?
}

public struct WeixinAccountResponse: Codable, Sendable {
    public let linked: Bool
    public let wechatShort: String?
    public let boundAt: Int64?
    public let lastInboundAt: Int64?
    public let status: WeixinStatusDTO?
    public let expert: String?
    public let boundBotId: String?
    public let boundBotName: String?
    public let boundBotUnavailable: String?
}

// MARK: - Rewind & Scheduled Send

public struct ScheduledMessageDTO: Codable, Sendable, Hashable, Identifiable {
    public let id: String
    public let text: String
    public let at: Int64
}

public struct ConversationScheduledInfoDTO: Codable, Sendable {
    public let scheduled: [ScheduledMessageDTO]?
}

public struct RewindDraftDTO: Codable, Sendable {
    public let uploads: [AttachmentUploadResponse]?
    public let missing: Int?
    public let targetBotIds: [String]?
    public let text: String?
}

public struct RewindResponse: Codable, Sendable {
    public let draft: RewindDraftDTO?
    public let queued: Bool?
}
