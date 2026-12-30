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

public struct GitStatusEntry: Codable, Sendable, Hashable, Identifiable {
    public var id: String { "\(status):\(path)" }
    public let path: String
    public let status: String
    public let staged: Bool?
    public let origPath: String?

    private enum CodingKeys: String, CodingKey {
        case path, status, staged, origPath, code, x, y
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.path = try c.decode(String.self, forKey: .path)
        let x = try c.decodeIfPresent(String.self, forKey: .x) ?? ""
        let y = try c.decodeIfPresent(String.self, forKey: .y) ?? ""
        self.status = try c.decodeIfPresent(String.self, forKey: .status)
            ?? c.decodeIfPresent(String.self, forKey: .code)
            ?? "\(x)\(y)".trimmingCharacters(in: .whitespaces)
        self.staged = try c.decodeIfPresent(Bool.self, forKey: .staged)
        self.origPath = try c.decodeIfPresent(String.self, forKey: .origPath)
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(path, forKey: .path)
        try c.encode(status, forKey: .status)
        try c.encodeIfPresent(staged, forKey: .staged)
        try c.encodeIfPresent(origPath, forKey: .origPath)
    }
}

public struct GitStatusResponse: Codable, Sendable {
    public let repo: Bool?
    public let branch: String?
    public let ahead: Int?
    public let behind: Int?
    public let staged: [GitStatusEntry]?
    public let unstaged: [GitStatusEntry]?
    public let untracked: [String]?
    public let files: [GitStatusEntry]?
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
