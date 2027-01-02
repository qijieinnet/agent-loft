import Foundation
import LoftKit
import Observation

// MARK: - Backend Abstraction (for live LoftAPIClient + deterministic unit tests)

protocol MemoBackend: Sendable {
    func listSources() async throws -> [MemoSourceItem]
    func createSource(_ input: MemoSourceInput) async throws -> MemoSourceItem
    func fetchSourceConfig(sourceId: String) async throws -> MemoSourceConfigDTO
    func updateSource(sourceId: String, input: MemoSourceInput) async throws -> MemoSourceItem
    func deleteSource(sourceId: String) async throws
    func fetchSharing(sourceId: String) async throws -> [MemoSharingMemberDTO]
    func updateSharing(sourceId: String, changes: [String: String]) async throws
    func updateAccess(sourceId: String, access: String?, indexEnabled: Bool?) async throws -> MemoSourceItem
    func fetchIndexStatus(sourceId: String) async throws -> MemoIndexStatusDTO
    func rebuildIndex(sourceId: String) async throws -> MemoIndexStatusDTO
    func fetchPrefs(sourceId: String) async throws -> MemoPrefsDTO
    func savePrefs(sourceId: String, stars: [String]?, recent: [String]?) async throws -> MemoPrefsDTO
    func listTree(sourceId: String, path: String, cursor: String?, owner: String?) async throws -> MemoTreeResponse
    func readFile(sourceId: String, path: String, owner: String?) async throws -> MemoFileResponse
    func saveFile(sourceId: String, path: String, text: String, version: String?, owner: String?) async throws -> MemoSaveResponse
    func createFolder(sourceId: String, path: String, owner: String?) async throws
    func organize(sourceId: String, path: String, op: String, to: String?, updateLinks: Bool?, owner: String?) async throws -> MemoOrganizeResponse
    func fetchImageData(sourceId: String, path: String, owner: String?) async throws -> Data
    func uploadAttachment(sourceId: String, notePath: String, data: Data, contentType: String, owner: String?) async throws -> MemoAttachmentResponse
    func search(sourceId: String, query: String, tag: String?, limit: Int, offset: Int, owner: String?) async throws -> MemoSearchResponse
    func fetchMeta(sourceId: String, owner: String?) async throws -> MemoMetaResponse
    func fetchByTag(sourceId: String, tag: String, owner: String?) async throws -> MemoTagResponse
    func fetchTasks(sourceId: String, includeDone: Bool, owner: String?) async throws -> MemoTasksResponse
    func fetchBacklinks(sourceId: String, path: String, owner: String?) async throws -> MemoBacklinksResponse
    func fetchVersions(sourceId: String, path: String, owner: String?) async throws -> [MemoVersionSummaryDTO]
    func fetchVersionText(sourceId: String, path: String, versionId: Int, owner: String?) async throws -> MemoVersionTextResponse
    func exportData(sourceId: String, path: String, format: String, owner: String?) async throws -> Data
    func importFiles(sourceId: String, dir: String, files: [MemoImportFileInput], owner: String?) async throws -> MemoImportResultDTO
}

struct LiveMemoBackend: MemoBackend {
    let clientProvider: @MainActor () throws -> LoftAPIClient

    private func api() async throws -> LoftAPIClient {
        try await MainActor.run { try clientProvider() }
    }

    func listSources() async throws -> [MemoSourceItem] { try await api().listMemoSources() }
    func createSource(_ input: MemoSourceInput) async throws -> MemoSourceItem { try await api().createMemoSource(input) }
    func fetchSourceConfig(sourceId: String) async throws -> MemoSourceConfigDTO { try await api().fetchMemoSourceConfig(sourceId: sourceId) }
    func updateSource(sourceId: String, input: MemoSourceInput) async throws -> MemoSourceItem { try await api().updateMemoSource(sourceId: sourceId, input: input) }
    func deleteSource(sourceId: String) async throws { try await api().deleteMemoSource(sourceId: sourceId) }
    func fetchSharing(sourceId: String) async throws -> [MemoSharingMemberDTO] { try await api().fetchMemoSharing(sourceId: sourceId) }
    func updateSharing(sourceId: String, changes: [String: String]) async throws { try await api().updateMemoSharing(sourceId: sourceId, changes: changes) }
    func updateAccess(sourceId: String, access: String?, indexEnabled: Bool?) async throws -> MemoSourceItem {
        try await api().updateMemoAccess(sourceId: sourceId, access: access, indexEnabled: indexEnabled)
    }
    func fetchIndexStatus(sourceId: String) async throws -> MemoIndexStatusDTO { try await api().fetchMemoIndexStatus(sourceId: sourceId) }
    func rebuildIndex(sourceId: String) async throws -> MemoIndexStatusDTO { try await api().rebuildMemoIndex(sourceId: sourceId) }
    func fetchPrefs(sourceId: String) async throws -> MemoPrefsDTO { try await api().fetchMemoPrefs(sourceId: sourceId) }
    func savePrefs(sourceId: String, stars: [String]?, recent: [String]?) async throws -> MemoPrefsDTO {
        try await api().saveMemoPrefs(sourceId: sourceId, stars: stars, recent: recent)
    }
    func listTree(sourceId: String, path: String, cursor: String?, owner: String?) async throws -> MemoTreeResponse {
        try await api().listMemoTree(sourceId: sourceId, path: path, cursor: cursor, owner: owner)
    }
    func readFile(sourceId: String, path: String, owner: String?) async throws -> MemoFileResponse {
        try await api().readMemoFile(sourceId: sourceId, path: path, owner: owner)
    }
    func saveFile(sourceId: String, path: String, text: String, version: String?, owner: String?) async throws -> MemoSaveResponse {
        try await api().saveMemoFile(sourceId: sourceId, path: path, text: text, version: version, owner: owner)
    }
    func createFolder(sourceId: String, path: String, owner: String?) async throws {
        try await api().createMemoFolder(sourceId: sourceId, path: path, owner: owner)
    }
    func organize(sourceId: String, path: String, op: String, to: String?, updateLinks: Bool?, owner: String?) async throws -> MemoOrganizeResponse {
        try await api().organizeMemo(sourceId: sourceId, path: path, op: op, to: to, updateLinks: updateLinks, owner: owner)
    }
    func fetchImageData(sourceId: String, path: String, owner: String?) async throws -> Data {
        try await api().fetchMemoImageData(sourceId: sourceId, path: path, owner: owner)
    }
    func uploadAttachment(sourceId: String, notePath: String, data: Data, contentType: String, owner: String?) async throws -> MemoAttachmentResponse {
        try await api().uploadMemoAttachment(sourceId: sourceId, notePath: notePath, data: data, contentType: contentType, owner: owner)
    }
    func search(sourceId: String, query: String, tag: String?, limit: Int, offset: Int, owner: String?) async throws -> MemoSearchResponse {
        try await api().searchMemos(sourceId: sourceId, query: query, tag: tag, limit: limit, offset: offset, owner: owner)
    }
    func fetchMeta(sourceId: String, owner: String?) async throws -> MemoMetaResponse {
        try await api().fetchMemoMeta(sourceId: sourceId, owner: owner)
    }
    func fetchByTag(sourceId: String, tag: String, owner: String?) async throws -> MemoTagResponse {
        try await api().fetchMemosByTag(sourceId: sourceId, tag: tag, owner: owner)
    }
    func fetchTasks(sourceId: String, includeDone: Bool, owner: String?) async throws -> MemoTasksResponse {
        try await api().fetchMemoTasks(sourceId: sourceId, includeDone: includeDone, owner: owner)
    }
    func fetchBacklinks(sourceId: String, path: String, owner: String?) async throws -> MemoBacklinksResponse {
        try await api().fetchMemoBacklinks(sourceId: sourceId, path: path, owner: owner)
    }
    func fetchVersions(sourceId: String, path: String, owner: String?) async throws -> [MemoVersionSummaryDTO] {
        try await api().fetchMemoVersions(sourceId: sourceId, path: path, owner: owner)
    }
    func fetchVersionText(sourceId: String, path: String, versionId: Int, owner: String?) async throws -> MemoVersionTextResponse {
        try await api().fetchMemoVersionText(sourceId: sourceId, path: path, versionId: versionId, owner: owner)
    }
    func exportData(sourceId: String, path: String, format: String, owner: String?) async throws -> Data {
        try await api().exportMemoData(sourceId: sourceId, path: path, format: format, owner: owner)
    }
    func importFiles(sourceId: String, dir: String, files: [MemoImportFileInput], owner: String?) async throws -> MemoImportResultDTO {
        try await api().importMemoFiles(sourceId: sourceId, dir: dir, files: files, owner: owner)
    }
}

// MARK: - Domain Value Types & Pure Helpers

enum MemoSidebarTab: String, CaseIterable, Identifiable {
    case tree, recent, tags, tasks
    var id: String { rawValue }
    var title: String {
        switch self {
        case .tree: "文件"
        case .recent: "最近"
        case .tags: "标签"
        case .tasks: "待办"
        }
    }
    var icon: String {
        switch self {
        case .tree: "folder"
        case .recent: "clock"
        case .tags: "number"
        case .tasks: "checklist"
        }
    }
}

enum MemoViewMode: String, CaseIterable, Identifiable {
    case edit, split, preview
    var id: String { rawValue }
    var title: String {
        switch self {
        case .edit: "编辑"
        case .split: "分屏"
        case .preview: "阅读"
        }
    }
    var icon: String {
        switch self {
        case .edit: "square.and.pencil"
        case .split: "rectangle.split.2x1"
        case .preview: "eye"
        }
    }
}

enum MemoSortOrder: String, CaseIterable {
    case name, mtime
    var title: String { self == .name ? "按名称" : "按修改时间" }
}

enum MemoSaveState: Equatable {
    case idle
    case dirty
    case saving
    case saved
    case conflict(String)
    case error(String)
}

struct MemoTreeFolderState: Equatable {
    var entries: [MemoTreeEntry] = []
    var nextCursor: String? = nil
    var loading: Bool = false
    var loaded: Bool = false
    var error: String? = nil
}

struct MemoOutlineHeading: Identifiable, Equatable {
    let id: Int
    let level: Int
    let title: String
    let line: Int
    let range: NSRange
}

struct MemoTrashItem: Identifiable, Equatable {
    var id: String { trashPath }
    let trashPath: String
    let originalPath: String
    let mtime: Int64?
}

struct MemoConflictState: Equatable {
    let message: String
    let remoteText: String?
    let remoteVersion: String?
}

struct MemoDiffLine: Identifiable, Equatable {
    enum Kind { case same, added, removed }
    let id: Int
    let kind: Kind
    let text: String
}

struct MemoTemplate: Identifiable, Equatable {
    let id: String
    let title: String
    let icon: String
    let defaultName: String
    let body: String
}

enum MemoFormatAction: Equatable {
    case heading(Int) // 0 = paragraph, 1..3 = H1..H3
    case bold
    case italic
    case strikethrough
    case inlineCode
    case bulletList
    case numberedList
    case taskList
    case blockquote
    case codeBlock(String)
    case divider
    case link(text: String, url: String)
    case table(rows: Int, cols: Int)
    case insertText(String)
    case wikiLink
    case todayDate
    case collapsible
}

struct MemoEditorCommand: Equatable {
    enum Kind: Equatable {
        case scrollToLine(Int)
        case selectRange(NSRange)
        case format(MemoFormatAction)
        case replaceRange(NSRange, String)
    }
    let id = UUID()
    let kind: Kind
}

enum MemoMarkdownHelper {
    private static let textExts: Set<String> = [
        "md", "markdown", "txt", "json", "yaml", "yml", "toml", "xml", "csv",
        "js", "mjs", "cjs", "ts", "tsx", "jsx", "swift", "py", "rb", "go", "rs",
        "java", "kt", "c", "h", "cpp", "hpp", "cs", "sh", "zsh", "bash", "sql",
        "html", "htm", "css", "scss", "ini", "conf", "env", "log",
    ]
    private static let imageExts: Set<String> = ["png", "jpg", "jpeg", "gif", "webp"]

    static func ext(of path: String) -> String {
        (path as NSString).pathExtension.lowercased()
    }

    static func isMarkdown(_ path: String) -> Bool {
        let e = ext(of: path)
        return e == "md" || e == "markdown"
    }

    static func isImage(_ path: String) -> Bool {
        imageExts.contains(ext(of: path))
    }

    static func isEditable(_ path: String) -> Bool {
        let e = ext(of: path)
        return e.isEmpty || textExts.contains(e)
    }

    static func fileName(of path: String) -> String {
        (path as NSString).lastPathComponent
    }

    static func stem(of path: String) -> String {
        let name = fileName(of: path)
        if isMarkdown(name) {
            return (name as NSString).deletingPathExtension
        }
        return name
    }

    static func parentDir(of path: String) -> String {
        let parts = path.split(separator: "/").dropLast()
        return parts.joined(separator: "/")
    }

    static func join(_ dir: String, _ name: String) -> String {
        dir.isEmpty ? name : "\(dir)/\(name)"
    }

    static func ancestors(of path: String) -> [String] {
        let parts = path.split(separator: "/").map(String.init)
        guard parts.count > 1 else { return [] }
        return (1..<parts.count).map { parts[0..<$0].joined(separator: "/") }
    }

    static func deriveTitleStem(from text: String) -> String {
        let first = text.trimmingCharacters(in: .whitespacesAndNewlines)
            .split(whereSeparator: \.isNewline).first.map(String.init) ?? ""
        let stripped = first
            .replacing(#/^#{1,6}(?:\s+|$)/#, with: "")
            .replacing(#/[<>:"/\\|?*%\x00-\x1f\x7f]+/#, with: " ")
            .replacing(#/\s+/#, with: " ")
            .trimmingCharacters(in: CharacterSet(charactersIn: ". "))
        return stripped.isEmpty ? "未命名" : String(stripped.prefix(55)).trimmingCharacters(in: .whitespaces)
    }

    static func resolveRelativePath(from notePath: String, ref: String) -> String? {
        let cleanRef = ref.split(separator: "#", maxSplits: 1).first
            .flatMap { $0.split(separator: "?", maxSplits: 1).first }
            .map(String.init)?
            .trimmingCharacters(in: .whitespaces) ?? ""
        guard !cleanRef.isEmpty else { return nil }
        if cleanRef.contains("://") || cleanRef.hasPrefix("mailto:") || cleanRef.hasPrefix("/") { return nil }
        let decoded = cleanRef.removingPercentEncoding ?? cleanRef
        var parts = notePath.split(separator: "/").dropLast().map(String.init)
        for seg in decoded.split(separator: "/").map(String.init) {
            if seg == ".." {
                guard !parts.isEmpty else { return nil }
                parts.removeLast()
            } else if !seg.isEmpty && seg != "." {
                parts.append(seg)
            }
        }
        return parts.joined(separator: "/")
    }

    static func extractOutline(from text: String) -> [MemoOutlineHeading] {
        var result: [MemoOutlineHeading] = []
        var fence: Character? = nil
        let ns = text as NSString
        var offset = 0
        var lineIndex = 0
        while offset <= ns.length {
            let lineRange = ns.lineRange(for: NSRange(location: offset, length: 0))
            let rawLine = ns.substring(with: lineRange).trimmingCharacters(in: .newlines)
            let trimmed = rawLine.trimmingCharacters(in: .whitespaces)
            if trimmed.hasPrefix("```") || trimmed.hasPrefix("~~~") {
                let ch = trimmed.first!
                if fence == nil { fence = ch }
                else if fence == ch && trimmed.allSatisfy({ $0 == ch }) { fence = nil }
            } else if fence == nil {
                var level = 0
                for ch in trimmed {
                    if ch == "#" { level += 1 } else { break }
                }
                if (1...6).contains(level) {
                    let rest = trimmed.dropFirst(level)
                    if rest.first == " " || rest.first == "\t" {
                        let title = rest.trimmingCharacters(in: .whitespaces)
                        if !title.isEmpty {
                            result.append(MemoOutlineHeading(
                                id: lineIndex,
                                level: level,
                                title: title,
                                line: lineIndex + 1,
                                range: NSRange(location: lineRange.location, length: (rawLine as NSString).length)
                            ))
                        }
                    }
                }
            }
            lineIndex += 1
            let next = lineRange.location + lineRange.length
            if next <= offset || next >= ns.length { break }
            offset = next
        }
        return result
    }

    static func findMatches(in text: String, query: String, caseSensitive: Bool = false) -> [NSRange] {
        guard !query.isEmpty else { return [] }
        let ns = text as NSString
        let options: NSString.CompareOptions = caseSensitive ? [] : [.caseInsensitive]
        var ranges: [NSRange] = []
        var searchRange = NSRange(location: 0, length: ns.length)
        while searchRange.length > 0 {
            let found = ns.range(of: query, options: options, range: searchRange)
            if found.location == NSNotFound { break }
            ranges.append(found)
            let nextLoc = found.location + max(1, found.length)
            if nextLoc >= ns.length { break }
            searchRange = NSRange(location: nextLoc, length: ns.length - nextLoc)
        }
        return ranges
    }

    static func toggleTaskLine(in text: String, line targetLine: Int) -> String? {
        guard targetLine >= 1 else { return nil }
        let hasCRLF = text.contains("\r\n")
        let sep = hasCRLF ? "\r\n" : "\n"
        var lines = text.components(separatedBy: sep)
        guard targetLine <= lines.count else { return nil }
        let line = lines[targetLine - 1]
        if let r = line.range(of: "[ ]") {
            lines[targetLine - 1] = line.replacingCharacters(in: r, with: "[x]")
            return lines.joined(separator: sep)
        } else if let r = line.range(of: "[x]", options: .caseInsensitive) {
            lines[targetLine - 1] = line.replacingCharacters(in: r, with: "[ ]")
            return lines.joined(separator: sep)
        }
        return nil
    }

    static func buildTable(rows: Int, cols: Int) -> String {
        let r = max(2, min(12, rows))
        let c = max(1, min(8, cols))
        let header = "| " + (1...c).map { "列\($0)" }.joined(separator: " | ") + " |"
        let divider = "| " + Array(repeating: "---", count: c).joined(separator: " | ") + " |"
        let body = (0..<(r - 1)).map { _ in "| " + Array(repeating: "   ", count: c).joined(separator: " | ") + " |" }
        return ([header, divider] + body).joined(separator: "\n")
    }

    static func todayString(_ date: Date = .now) -> String {
        let fmt = DateFormatter()
        fmt.locale = Locale(identifier: "en_US_POSIX")
        fmt.dateFormat = "yyyy-MM-dd"
        return fmt.string(from: date)
    }

    static func todayDailyNotePath(_ date: Date = .now) -> String {
        "日记/\(todayString(date)).md"
    }

    static func builtinTemplates(_ date: Date = .now) -> [MemoTemplate] {
        let today = todayString(date)
        return [
            MemoTemplate(
                id: "daily", title: "每日日记", icon: "calendar",
                defaultName: "日记/\(today).md",
                body: "# \(today)\n\n## 今日重点\n- [ ] \n\n## 记录\n\n## 总结\n"
            ),
            MemoTemplate(
                id: "meeting", title: "会议纪要", icon: "person.2",
                defaultName: "会议纪要 \(today).md",
                body: "# 会议纪要 · \(today)\n\n- **时间**：\(today)\n- **参会**：\n\n## 讨论要点\n- \n\n## 结论与待办\n- [ ] \n"
            ),
            MemoTemplate(
                id: "postmortem", title: "排障复盘", icon: "wrench.and.screwdriver",
                defaultName: "排障复盘 \(today).md",
                body: "# 排障复盘 · \(today)\n\n## 现象与影响\n\n## 根因定位\n\n## 修复方案\n\n## 后续防呆\n- [ ] \n"
            ),
            MemoTemplate(
                id: "weekly", title: "周报", icon: "doc.text.magnifyingglass",
                defaultName: "周报 \(today).md",
                body: "# 周报 · \(today)\n\n## 本周完成\n- \n\n## 下周计划\n- [ ] \n\n## 风险与协助\n- \n"
            ),
            MemoTemplate(
                id: "proposal", title: "项目方案", icon: "lightbulb",
                defaultName: "方案设计 \(today).md",
                body: "# 方案设计\n\n## 背景与目标\n\n## 方案对比\n\n## 实施步骤\n1. \n\n## 验收标准\n- [ ] \n"
            ),
        ]
    }

    static func stats(of text: String) -> (chars: Int, lines: Int) {
        let chars = text.filter { !$0.isWhitespace && !$0.isNewline }.count
        let lines = text.isEmpty ? 0 : text.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline).count
        return (chars, lines)
    }

    /// Lightweight line diff using Swift's CollectionDifference.
    static func lineDiff(old: String, new: String) -> [MemoDiffLine] {
        let a = old.components(separatedBy: "\n")
        let b = new.components(separatedBy: "\n")
        let diff = b.difference(from: a)
        var removedOffsets = Set<Int>()
        var insertedByOffset: [Int: String] = [:]
        for change in diff {
            switch change {
            case .remove(let offset, _, _): removedOffsets.insert(offset)
            case .insert(let offset, let element, _): insertedByOffset[offset] = element
            }
        }
        var out: [MemoDiffLine] = []
        var id = 0
        var i = 0
        var j = 0
        while i < a.count || j < b.count {
            if i < a.count && removedOffsets.contains(i) {
                out.append(MemoDiffLine(id: id, kind: .removed, text: a[i]))
                id += 1
                i += 1
            } else if j < b.count, let inserted = insertedByOffset[j] {
                out.append(MemoDiffLine(id: id, kind: .added, text: inserted))
                id += 1
                j += 1
            } else if i < a.count && j < b.count {
                out.append(MemoDiffLine(id: id, kind: .same, text: a[i]))
                id += 1
                i += 1
                j += 1
            } else if i < a.count {
                out.append(MemoDiffLine(id: id, kind: .removed, text: a[i]))
                id += 1
                i += 1
            } else {
                out.append(MemoDiffLine(id: id, kind: .added, text: b[j]))
                id += 1
                j += 1
            }
        }
        return out
    }
}

// MARK: - Main Workbench Store

@MainActor @Observable
final class MemoWorkbenchStore {
    let serverProfileId: String
    private let backend: any MemoBackend
    private let defaults: UserDefaults
    private let autoSaveDelayNs: UInt64

    // Sources
    var sources: [MemoSourceItem] = []
    var selectedSourceId: String = ""
    var loadingSources: Bool = false
    var sourceError: String? = nil

    // Sidebar state
    var sidebarVisible: Bool = true
    var sidebarTab: MemoSidebarTab = .tree
    var sortBy: MemoSortOrder = .name
    var showingTrash: Bool = false
    var treeCache: [String: MemoTreeFolderState] = [:]
    var expandedDirs: Set<String> = []
    var activeDir: String = ""

    // Search
    var searchQuery: String = ""
    var searchActive: Bool = false
    var searching: Bool = false
    var searchReady: Bool = true
    var searchIndexEnabled: Bool = true
    var searchHits: [MemoSearchHitDTO] = []
    var searchHasMore: Bool = false

    // Favorites & Recents (cloud-synced)
    var stars: [String] = []
    var recent: [String] = []

    // Tags & Tasks
    var metaReady: Bool = true
    var metaIndexEnabled: Bool = true
    var tags: [MemoTagCountDTO] = []
    var selectedTag: String? = nil
    var tagHits: [MemoTagHitDTO] = []
    var loadingTags: Bool = false

    var tasks: [MemoTaskEntryDTO] = []
    var showDoneTasks: Bool = false
    var loadingTasks: Bool = false

    // Trash
    var trashItems: [MemoTrashItem] = []
    var loadingTrash: Bool = false

    // Active Note & Editor
    var activeFilePath: String? = nil
    var isUnbornNote: Bool = false
    var activeImageData: Data? = nil
    var activeBinaryMessage: String? = nil
    var loadingFile: Bool = false
    var editorText: String = ""
    var fileVersion: String? = nil
    var editRevision: Int = 0
    var savedRevision: Int = 0
    var saveState: MemoSaveState = .idle
    var conflict: MemoConflictState? = nil
    var viewMode: MemoViewMode = .split

    // Backlinks, Outline, Versions, Find
    var backlinks: [MemoBacklinkHitDTO] = []
    var showOutline: Bool = false
    var showFindBar: Bool = false
    var findQuery: String = ""
    var replaceQuery: String = ""
    var findCaseSensitive: Bool = false
    var currentMatchIndex: Int = 0
    var editorCommand: MemoEditorCommand? = nil

    // Inline image cache (source::path -> Data)
    var imageCache: [String: Data] = [:]

    // Transient feedback toast / banner
    var toastMessage: String? = nil

    // Tasks / generations
    @ObservationIgnored private var loadGeneration: Int = 0
    @ObservationIgnored private var autoSaveTask: Task<Void, Never>? = nil
    @ObservationIgnored private var searchTask: Task<Void, Never>? = nil
    @ObservationIgnored private var prefsTask: Task<Void, Never>? = nil
    @ObservationIgnored private var toastTask: Task<Void, Never>? = nil

    init(
        serverProfileId: String,
        backend: any MemoBackend,
        defaults: UserDefaults = .standard,
        autoSaveDelayMs: UInt64 = 1200
    ) {
        self.serverProfileId = serverProfileId
        self.backend = backend
        self.defaults = defaults
        self.autoSaveDelayNs = autoSaveDelayMs * 1_000_000
        if let raw = defaults.string(forKey: "memo.viewMode.\(serverProfileId)"),
           let savedMode = MemoViewMode(rawValue: raw) {
            self.viewMode = savedMode
        }
    }

    var activeSource: MemoSourceItem? {
        sources.first { $0.id == selectedSourceId }
    }

    var canWrite: Bool {
        activeSource?.canWrite ?? false
    }

    var isDirty: Bool {
        editRevision != savedRevision
    }

    var isMarkdownActive: Bool {
        guard let path = activeFilePath else { return false }
        return MemoMarkdownHelper.isMarkdown(path)
    }

    var isImageActive: Bool {
        guard let path = activeFilePath else { return false }
        return MemoMarkdownHelper.isImage(path)
    }

    var effectiveViewMode: MemoViewMode {
        guard let path = activeFilePath else { return .preview }
        if MemoMarkdownHelper.isImage(path) { return .preview }
        if !canWrite { return .preview }
        if !MemoMarkdownHelper.isMarkdown(path) { return .edit }
        return viewMode
    }

    var outlineHeadings: [MemoOutlineHeading] {
        guard isMarkdownActive else { return [] }
        return MemoMarkdownHelper.extractOutline(from: editorText)
    }

    var findMatches: [NSRange] {
        MemoMarkdownHelper.findMatches(in: editorText, query: findQuery, caseSensitive: findCaseSensitive)
    }

    var documentStats: (chars: Int, lines: Int) {
        MemoMarkdownHelper.stats(of: editorText)
    }

    func displayName(for source: MemoSourceItem) -> String {
        if let sharedBy = source.sharedBy {
            let role = source.isReadOnly ? "只读" : "读写"
            return "\(source.name) · \(sharedBy.name)（\(role)）"
        }
        let hasDup = sources.contains { $0.id != source.id && $0.name == source.name && $0.sharedBy == nil }
        if hasDup {
            let suffix = (source.syncKey ?? source.id).prefix(6)
            return "\(source.name) · \(suffix)"
        }
        return source.name
    }

    func isStarred(_ path: String) -> Bool {
        stars.contains(path)
    }

    func setViewMode(_ mode: MemoViewMode) {
        viewMode = mode
        defaults.set(mode.rawValue, forKey: "memo.viewMode.\(serverProfileId)")
    }

    func showToast(_ message: String) {
        toastMessage = message
        toastTask?.cancel()
        toastTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 2_600_000_000)
            guard !Task.isCancelled else { return }
            self?.toastMessage = nil
        }
    }

    // MARK: - Sources Lifecycle

    func loadSources(preferSourceId: String? = nil) async {
        loadingSources = true
        sourceError = nil
        defer { loadingSources = false }
        do {
            let list = try await backend.listSources()
            sources = list
            let remembered = preferSourceId
                ?? (selectedSourceId.isEmpty ? defaults.string(forKey: "memo.lastSource.\(serverProfileId)") : selectedSourceId)
            if let match = list.first(where: { $0.id == remembered }) ?? list.first {
                await selectSource(match.id, forceReload: true)
            } else {
                selectedSourceId = ""
                resetSourceState()
            }
        } catch {
            sourceError = error.localizedDescription
        }
    }

    func selectSource(_ sourceId: String, forceReload: Bool = false) async {
        guard forceReload || sourceId != selectedSourceId else { return }
        autoSaveTask?.cancel()
        selectedSourceId = sourceId
        defaults.set(sourceId, forKey: "memo.lastSource.\(serverProfileId)")
        resetSourceState()
        loadExpandedDirs()
        await loadFolder("")
        async let prefsLoad: Void = loadPrefs()
        async let metaLoad: Void = loadMeta()
        _ = await (prefsLoad, metaLoad)
        if sidebarTab == .tasks {
            await loadTasks()
        }
    }

    private func resetSourceState() {
        loadGeneration += 1
        treeCache = [:]
        activeDir = ""
        showingTrash = false
        trashItems = []
        searchQuery = ""
        searchActive = false
        searchHits = []
        selectedTag = nil
        tagHits = []
        tags = []
        tasks = []
        stars = []
        recent = []
        clearActiveEditor()
    }

    func createQuickLocalSource() async {
        do {
            let created = try await backend.createSource(MemoSourceInput(name: "我的笔记", kind: "local", access: "off"))
            sources.append(created)
            await selectSource(created.id, forceReload: true)
            showToast("已创建本地笔记库")
        } catch {
            sourceError = error.localizedDescription
        }
    }

    func createSource(_ input: MemoSourceInput) async throws {
        let created = try await backend.createSource(input)
        sources.append(created)
        await selectSource(created.id, forceReload: true)
        showToast("已连接笔记库「\(created.name)」")
    }

    func updateActiveSource(_ input: MemoSourceInput) async throws {
        guard let src = activeSource, !src.isShared else { return }
        let updated = try await backend.updateSource(sourceId: src.id, input: input)
        if let idx = sources.firstIndex(where: { $0.id == src.id }) {
            sources[idx] = updated
        }
        await loadFolder("")
        await loadMeta()
        showToast("已更新笔记库设置")
    }

    func deleteActiveSource() async throws {
        guard let src = activeSource, !src.isShared else { return }
        try await backend.deleteSource(sourceId: src.id)
        sources.removeAll { $0.id == src.id }
        if let next = sources.first {
            await selectSource(next.id, forceReload: true)
        } else {
            selectedSourceId = ""
            resetSourceState()
        }
        showToast("已断开笔记库")
    }

    // Source management pass-through helpers for sheets
    func fetchActiveSourceConfig() async throws -> MemoSourceConfigDTO {
        guard let src = activeSource else { throw LoftAPIError.invalidResponse }
        return try await backend.fetchSourceConfig(sourceId: src.id)
    }

    func fetchActiveSharing() async throws -> [MemoSharingMemberDTO] {
        guard let src = activeSource else { return [] }
        return try await backend.fetchSharing(sourceId: src.id)
    }

    func updateActiveSharing(_ changes: [String: String]) async throws {
        guard let src = activeSource else { return }
        try await backend.updateSharing(sourceId: src.id, changes: changes)
        showToast("已更新共享设置")
    }

    func updateActiveAccess(access: String?, indexEnabled: Bool?) async throws {
        guard let src = activeSource else { return }
        let updated = try await backend.updateAccess(sourceId: src.id, access: access, indexEnabled: indexEnabled)
        if let idx = sources.firstIndex(where: { $0.id == src.id }) {
            sources[idx] = updated
        }
        if indexEnabled == true {
            _ = try? await backend.rebuildIndex(sourceId: src.id)
        }
        await loadMeta()
        showToast("已更新访问与索引设置")
    }

    func enableSearchIndex() async {
        guard let src = activeSource, !src.isShared else { return }
        do {
            try await updateActiveAccess(access: nil, indexEnabled: true)
            if searchActive && !searchQuery.trimmingCharacters(in: .whitespaces).isEmpty {
                await performSearch(reset: true)
            }
            if sidebarTab == .tasks { await loadTasks() }
        } catch {
            showToast("开启索引失败：\(error.localizedDescription)")
        }
    }

    func fetchActiveIndexStatus() async throws -> MemoIndexStatusDTO {
        guard let src = activeSource else { throw LoftAPIError.invalidResponse }
        return try await backend.fetchIndexStatus(sourceId: src.id)
    }

    func rebuildActiveIndex() async throws -> MemoIndexStatusDTO {
        guard let src = activeSource else { throw LoftAPIError.invalidResponse }
        let st = try await backend.rebuildIndex(sourceId: src.id)
        await loadMeta()
        showToast("已开始重建全文索引")
        return st
    }

    // MARK: - Tree Navigation & Sorting

    private func expandedStorageKey() -> String {
        "memo.expanded.\(serverProfileId).\(selectedSourceId)"
    }

    private func loadExpandedDirs() {
        let saved = defaults.stringArray(forKey: expandedStorageKey()) ?? []
        expandedDirs = Set(saved)
    }

    private func saveExpandedDirs() {
        defaults.set(Array(expandedDirs.prefix(300)), forKey: expandedStorageKey())
    }

    func sortedEntries(in dir: String) -> [MemoTreeEntry] {
        let raw = treeCache[dir]?.entries ?? []
        return raw.sorted { a, b in
            if a.directory != b.directory { return a.directory }
            if sortBy == .mtime, let am = a.mtime, let bm = b.mtime, am != bm {
                return am > bm
            }
            return a.name.localizedStandardCompare(b.name) == .orderedAscending
        }
    }

    func loadFolder(_ dir: String, appendCursor: String? = nil) async {
        guard let src = activeSource else { return }
        var state = treeCache[dir] ?? MemoTreeFolderState()
        state.loading = true
        state.error = nil
        treeCache[dir] = state
        let capturedSource = src.id
        do {
            let resp = try await backend.listTree(sourceId: src.id, path: dir, cursor: appendCursor, owner: src.ownerId)
            guard selectedSourceId == capturedSource else { return }
            let filtered = resp.entries.filter { !(dir.isEmpty && $0.name == ".agent-loft-trash") }
            var merged = appendCursor == nil ? filtered : (treeCache[dir]?.entries ?? []) + filtered
            // Deduplicate by name
            var seen = Set<String>()
            merged = merged.filter { seen.insert($0.name).inserted }
            treeCache[dir] = MemoTreeFolderState(
                entries: merged,
                nextCursor: resp.next?.isEmpty == true ? nil : resp.next,
                loading: false,
                loaded: true,
                error: nil
            )
            // Also lazily hydrate previously expanded child folders on initial root load
            if dir.isEmpty && appendCursor == nil {
                for child in merged where child.directory && expandedDirs.contains(child.name) {
                    if treeCache[child.name]?.loaded != true {
                        await loadFolder(child.name)
                    }
                }
            }
        } catch {
            guard selectedSourceId == capturedSource else { return }
            var failed = treeCache[dir] ?? MemoTreeFolderState()
            failed.loading = false
            failed.error = error.localizedDescription
            treeCache[dir] = failed
        }
    }

    func toggleFolder(_ dir: String) async {
        if expandedDirs.contains(dir) {
            expandedDirs.remove(dir)
            saveExpandedDirs()
        } else {
            expandedDirs.insert(dir)
            saveExpandedDirs()
            if treeCache[dir]?.loaded != true {
                await loadFolder(dir)
            }
        }
    }

    func expandAncestors(of path: String) async {
        let ancestors = MemoMarkdownHelper.ancestors(of: path)
        var changed = false
        for dir in ancestors {
            if expandedDirs.insert(dir).inserted { changed = true }
            if treeCache[dir]?.loaded != true {
                await loadFolder(dir)
            }
        }
        if changed { saveExpandedDirs() }
    }

    func collapseAllFolders() {
        expandedDirs.removeAll()
        saveExpandedDirs()
    }

    func refreshTree() async {
        let openDirs = [""] + Array(expandedDirs).sorted()
        for dir in openDirs {
            await loadFolder(dir)
        }
        await loadMeta()
        if sidebarTab == .tasks { await loadTasks() }
    }

    // MARK: - Favorites & Recents (Cloud-Synced)

    func loadPrefs() async {
        guard let src = activeSource, !src.isShared else { return }
        let captured = src.id
        if let dto = try? await backend.fetchPrefs(sourceId: src.id), selectedSourceId == captured {
            stars = dto.stars
            recent = dto.recent
        }
    }

    private func schedulePrefsSync() {
        guard let src = activeSource, !src.isShared else { return }
        let capturedId = src.id
        let capturedStars = stars
        let capturedRecent = recent
        prefsTask?.cancel()
        prefsTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 600_000_000)
            guard let self, !Task.isCancelled, self.selectedSourceId == capturedId else { return }
            _ = try? await self.backend.savePrefs(sourceId: capturedId, stars: capturedStars, recent: capturedRecent)
        }
    }

    func toggleStar(_ path: String) {
        if let idx = stars.firstIndex(of: path) {
            stars.remove(at: idx)
        } else {
            stars.insert(path, at: 0)
            if stars.count > 200 { stars = Array(stars.prefix(200)) }
        }
        schedulePrefsSync()
    }

    private func recordRecent(_ path: String) {
        recent.removeAll { $0 == path }
        recent.insert(path, at: 0)
        if recent.count > 30 { recent = Array(recent.prefix(30)) }
        schedulePrefsSync()
    }

    private func relocatePrefs(from oldPath: String, to newPath: String?) {
        func update(_ list: inout [String]) {
            if let newPath {
                list = list.map { $0 == oldPath ? newPath : $0 }
            } else {
                list.removeAll { $0 == oldPath }
            }
        }
        update(&stars)
        update(&recent)
        schedulePrefsSync()
    }

    private func relocateFolderPrefs(from oldDir: String, to newDir: String?) {
        let prefix = oldDir + "/"
        func update(_ list: inout [String]) {
            if let newDir {
                list = list.map { $0.hasPrefix(prefix) ? newDir + "/" + $0.dropFirst(prefix.count) : $0 }
            } else {
                list.removeAll { $0.hasPrefix(prefix) }
            }
        }
        update(&stars)
        update(&recent)
        schedulePrefsSync()
    }

    // MARK: - Search, Tags, Tasks, Backlinks

    func updateSearchQuery(_ query: String) {
        searchQuery = query
        let trimmed = query.trimmingCharacters(in: .whitespaces)
        if trimmed.isEmpty {
            searchTask?.cancel()
            searchHits = []
            searchHasMore = false
            searching = false
            return
        }
        searchActive = true
        searchTask?.cancel()
        searchTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 280_000_000)
            guard let self, !Task.isCancelled else { return }
            await self.performSearch(reset: true)
        }
    }

    func stopSearch() {
        searchTask?.cancel()
        searchQuery = ""
        searchActive = false
        searchHits = []
        searchHasMore = false
        searching = false
    }

    func performSearch(reset: Bool) async {
        guard let src = activeSource else { return }
        let q = searchQuery.trimmingCharacters(in: .whitespaces)
        guard !q.isEmpty else { return }
        let captured = src.id
        searching = true
        defer { searching = false }
        let offset = reset ? 0 : searchHits.count
        do {
            let resp = try await backend.search(sourceId: src.id, query: q, tag: nil, limit: 30, offset: offset, owner: src.ownerId)
            guard selectedSourceId == captured, searchQuery.trimmingCharacters(in: .whitespaces) == q else { return }
            searchReady = resp.ready
            searchIndexEnabled = resp.indexEnabled ?? true
            if reset {
                searchHits = resp.hits
            } else {
                let existing = Set(searchHits.map(\.path))
                searchHits.append(contentsOf: resp.hits.filter { !existing.contains($0.path) })
            }
            searchHasMore = resp.hasMore ?? false
        } catch {
            // Keep UI calm on invalid query
        }
    }

    func loadMeta() async {
        guard let src = activeSource else { return }
        let captured = src.id
        loadingTags = true
        defer { loadingTags = false }
        if let resp = try? await backend.fetchMeta(sourceId: src.id, owner: src.ownerId), selectedSourceId == captured {
            metaReady = resp.ready
            metaIndexEnabled = resp.indexEnabled ?? true
            tags = resp.tags
        }
    }

    func selectTag(_ tag: String?) async {
        selectedTag = tag
        tagHits = []
        guard let tag, let src = activeSource else { return }
        let captured = src.id
        loadingTags = true
        defer { loadingTags = false }
        if let resp = try? await backend.fetchByTag(sourceId: src.id, tag: tag, owner: src.ownerId),
           selectedSourceId == captured, selectedTag == tag {
            tagHits = resp.hits
        }
    }

    func loadTasks() async {
        guard let src = activeSource else { return }
        let captured = src.id
        loadingTasks = true
        defer { loadingTasks = false }
        if let resp = try? await backend.fetchTasks(sourceId: src.id, includeDone: showDoneTasks, owner: src.ownerId),
           selectedSourceId == captured {
            metaReady = resp.ready
            tasks = resp.items
        }
    }

    func toggleTaskItem(_ item: MemoTaskEntryDTO) async {
        guard canWrite, let src = activeSource else { return }
        if activeFilePath == item.path {
            if let updated = MemoMarkdownHelper.toggleTaskLine(in: editorText, line: item.line) {
                applyUserEdit(updated)
                await saveNow()
                await loadTasks()
            }
            return
        }
        do {
            let file = try await backend.readFile(sourceId: src.id, path: item.path, owner: src.ownerId)
            guard let updated = MemoMarkdownHelper.toggleTaskLine(in: file.text, line: item.line) else { return }
            _ = try await backend.saveFile(sourceId: src.id, path: item.path, text: updated, version: file.version, owner: src.ownerId)
            await loadTasks()
        } catch {
            showToast("更新待办失败：\(error.localizedDescription)")
        }
    }

    func loadBacklinks(for path: String) async {
        guard let src = activeSource, MemoMarkdownHelper.isMarkdown(path), !isUnbornNote else {
            backlinks = []
            return
        }
        let capturedSource = src.id
        let capturedPath = path
        if let resp = try? await backend.fetchBacklinks(sourceId: src.id, path: path, owner: src.ownerId),
           selectedSourceId == capturedSource, activeFilePath == capturedPath {
            backlinks = resp.hits
        }
    }

    // MARK: - Open, Create, Edit & Auto-Save

    func clearActiveEditor() {
        autoSaveTask?.cancel()
        loadGeneration += 1
        activeFilePath = nil
        isUnbornNote = false
        activeImageData = nil
        activeBinaryMessage = nil
        loadingFile = false
        editorText = ""
        fileVersion = nil
        editRevision = 0
        savedRevision = 0
        saveState = .idle
        conflict = nil
        backlinks = []
        showFindBar = false
        findQuery = ""
        replaceQuery = ""
    }

    func openFile(_ path: String, jumpToLine: Int? = nil) async {
        guard let src = activeSource else { return }
        autoSaveTask?.cancel()
        loadGeneration += 1
        let gen = loadGeneration
        let capturedSource = src.id
        activeDir = MemoMarkdownHelper.parentDir(of: path)

        if MemoMarkdownHelper.isImage(path) {
            loadingFile = true
            defer { loadingFile = false }
            do {
                let data = try await backend.fetchImageData(sourceId: src.id, path: path, owner: src.ownerId)
                guard selectedSourceId == capturedSource, gen == loadGeneration else { return }
                activeFilePath = path
                isUnbornNote = false
                activeImageData = data
                activeBinaryMessage = nil
                editorText = ""
                fileVersion = nil
                editRevision = 0
                savedRevision = 0
                saveState = .idle
                conflict = nil
                backlinks = []
                imageCache["\(src.id)::\(path)"] = data
                await expandAncestors(of: path)
            } catch {
                showToast("加载图片失败：\(error.localizedDescription)")
            }
            return
        }

        if !MemoMarkdownHelper.isEditable(path) {
            activeFilePath = path
            isUnbornNote = false
            activeImageData = nil
            activeBinaryMessage = "此文件格式暂不支持在备忘录中直接编辑（\(MemoMarkdownHelper.ext(of: path).uppercased())）"
            editorText = ""
            fileVersion = nil
            editRevision = 0
            savedRevision = 0
            saveState = .idle
            conflict = nil
            backlinks = []
            return
        }

        loadingFile = true
        defer { loadingFile = false }
        do {
            let file = try await backend.readFile(sourceId: src.id, path: path, owner: src.ownerId)
            guard selectedSourceId == capturedSource, gen == loadGeneration else { return }
            activeFilePath = path
            isUnbornNote = false
            activeImageData = nil
            activeBinaryMessage = nil
            editorText = file.text
            fileVersion = file.version
            editRevision = 0
            savedRevision = 0
            saveState = .idle
            conflict = nil
            backlinks = []
            recordRecent(path)
            await expandAncestors(of: path)
            if let line = jumpToLine, line > 0 {
                editorCommand = MemoEditorCommand(kind: .scrollToLine(line))
            }
            Task { [weak self] in await self?.loadBacklinks(for: path) }
        } catch {
            guard selectedSourceId == capturedSource, gen == loadGeneration else { return }
            showToast("打开失败：\(error.localizedDescription)")
        }
    }

    func openRelativeLink(_ ref: String) async {
        guard let current = activeFilePath else { return }
        if let resolved = MemoMarkdownHelper.resolveRelativePath(from: current, ref: ref) {
            if MemoMarkdownHelper.ext(of: resolved).isEmpty {
                await openFile(resolved + ".md")
            } else {
                await openFile(resolved)
            }
            return
        }
        // Try wikilink stem lookup across search
        let clean = ref.split(separator: "|").first.map(String.init) ?? ref
        let target = clean.split(separator: "#").first.map(String.init)?.trimmingCharacters(in: .whitespaces) ?? ""
        guard !target.isEmpty else { return }
        let candidate = MemoMarkdownHelper.ext(of: target).isEmpty ? "\(target).md" : target
        if let src = activeSource,
           let resp = try? await backend.search(sourceId: src.id, query: target, tag: nil, limit: 10, offset: 0, owner: src.ownerId),
           let exact = resp.hits.first(where: { MemoMarkdownHelper.stem(of: $0.path).caseInsensitiveCompare(target) == .orderedSame || $0.path.caseInsensitiveCompare(candidate) == .orderedSame }) {
            await openFile(exact.path)
            return
        }
        await openFile(MemoMarkdownHelper.join(MemoMarkdownHelper.parentDir(of: current), candidate))
    }

    func startNewNote(inDir dir: String? = nil, name: String? = nil, initialBody: String = "") async {
        guard canWrite, let src = activeSource else { return }
        let folder = dir ?? activeDir
        if let explicitName = name?.trimmingCharacters(in: .whitespacesAndNewlines), !explicitName.isEmpty {
            var finalName = explicitName
            if !finalName.contains(".") { finalName += ".md" }
            let target = MemoMarkdownHelper.join(folder, finalName)
            let body = initialBody.isEmpty ? "# \(MemoMarkdownHelper.stem(of: finalName))\n\n" : initialBody
            do {
                let parent = MemoMarkdownHelper.parentDir(of: target)
                if !parent.isEmpty {
                    try? await ensureFolderChain(parent, source: src)
                }
                let saved = try await backend.saveFile(sourceId: src.id, path: target, text: body, version: nil, owner: src.ownerId)
                activeFilePath = target
                isUnbornNote = false
                activeImageData = nil
                activeBinaryMessage = nil
                editorText = body
                fileVersion = saved.version
                editRevision = 0
                savedRevision = 0
                saveState = .saved
                conflict = nil
                backlinks = []
                if viewMode == .preview { setViewMode(.split) }
                recordRecent(target)
                await loadFolder(parent)
                await expandAncestors(of: target)
            } catch {
                showToast("创建笔记失败：\(error.localizedDescription)")
            }
            return
        }
        // Unborn blank note (auto-named on first save, matching Web!)
        autoSaveTask?.cancel()
        loadGeneration += 1
        activeFilePath = MemoMarkdownHelper.join(folder, "未命名.md")
        isUnbornNote = true
        activeImageData = nil
        activeBinaryMessage = nil
        editorText = initialBody
        fileVersion = nil
        editRevision = initialBody.isEmpty ? 0 : 1
        savedRevision = 0
        saveState = initialBody.isEmpty ? .idle : .dirty
        conflict = nil
        backlinks = []
        if viewMode == .preview { setViewMode(.edit) }
    }

    func openDailyNote() async {
        guard canWrite, let src = activeSource else { return }
        let path = MemoMarkdownHelper.todayDailyNotePath()
        // Try opening existing daily note first
        if (try? await backend.readFile(sourceId: src.id, path: path, owner: src.ownerId)) != nil {
            await openFile(path)
            return
        }
        let tpl = MemoMarkdownHelper.builtinTemplates().first(where: { $0.id == "daily" })!
        await startNewNote(inDir: "", name: path, initialBody: tpl.body)
    }

    func createFromTemplate(_ template: MemoTemplate) async {
        await startNewNote(inDir: "", name: template.defaultName, initialBody: template.body)
    }

    func applyUserEdit(_ newText: String) {
        guard canWrite, newText != editorText else { return }
        editorText = newText
        editRevision += 1
        if conflict == nil {
            saveState = .dirty
            scheduleAutoSave()
        }
    }

    private func scheduleAutoSave() {
        autoSaveTask?.cancel()
        guard canWrite, activeFilePath != nil, conflict == nil else { return }
        let delay = autoSaveDelayNs
        autoSaveTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: delay)
            guard let self, !Task.isCancelled, self.isDirty, self.conflict == nil else { return }
            await self.saveNow()
        }
    }

    func saveNow() async {
        guard canWrite, let currentPath = activeFilePath, let src = activeSource else { return }
        if !isDirty && !isUnbornNote { return }
        autoSaveTask?.cancel()
        let capturedSource = src.id
        let capturedText = editorText
        let capturedRev = editRevision
        let capturedVersion = fileVersion
        let wasUnborn = isUnbornNote

        saveState = .saving
        conflict = nil

        var targetPath = currentPath
        if wasUnborn {
            let dir = MemoMarkdownHelper.parentDir(of: currentPath)
            let stem = MemoMarkdownHelper.deriveTitleStem(from: capturedText)
            targetPath = MemoMarkdownHelper.join(dir, "\(stem).md")
            if !dir.isEmpty {
                try? await ensureFolderChain(dir, source: src)
            }
        }

        do {
            let saved: MemoSaveResponse
            if wasUnborn {
                // Disambiguate colliding filename on first unborn save ("Name (2).md")
                var candidate = targetPath
                var attempt = 1
                var result: MemoSaveResponse?
                while result == nil {
                    do {
                        result = try await backend.saveFile(sourceId: src.id, path: candidate, text: capturedText, version: nil, owner: src.ownerId)
                        targetPath = candidate
                    } catch LoftAPIError.conflict(_) where attempt < 20 {
                        attempt += 1
                        let dir = MemoMarkdownHelper.parentDir(of: targetPath)
                        let stem = MemoMarkdownHelper.stem(of: targetPath)
                        candidate = MemoMarkdownHelper.join(dir, "\(stem) (\(attempt)).md")
                    }
                }
                saved = result!
            } else {
                saved = try await backend.saveFile(sourceId: src.id, path: targetPath, text: capturedText, version: capturedVersion, owner: src.ownerId)
            }

            guard selectedSourceId == capturedSource, activeFilePath == currentPath else { return }
            activeFilePath = targetPath
            isUnbornNote = false
            fileVersion = saved.version
            savedRevision = capturedRev
            saveState = isDirty ? .dirty : .saved
            if isDirty { scheduleAutoSave() }
            if wasUnborn {
                recordRecent(targetPath)
                await loadFolder(MemoMarkdownHelper.parentDir(of: targetPath))
                await expandAncestors(of: targetPath)
            }
            Task { [weak self] in await self?.loadMeta() }
        } catch LoftAPIError.conflict(let msg) {
            guard selectedSourceId == capturedSource, activeFilePath == currentPath else { return }
            let remote = try? await backend.readFile(sourceId: src.id, path: targetPath, owner: src.ownerId)
            conflict = MemoConflictState(message: msg, remoteText: remote?.text, remoteVersion: remote?.version)
            saveState = .conflict(msg)
        } catch {
            guard selectedSourceId == capturedSource, activeFilePath == currentPath else { return }
            saveState = .error(error.localizedDescription)
        }
    }

    // MARK: - Conflict Resolution

    func resolveConflictUseRemote() async {
        guard let path = activeFilePath else { return }
        conflict = nil
        await openFile(path)
        showToast("已载入远端最新版本")
    }

    func resolveConflictApplyMerged(_ mergedText: String) async {
        guard activeFilePath != nil, activeSource != nil else { return }
        let remoteVer = conflict?.remoteVersion
        conflict = nil
        editorText = mergedText
        fileVersion = remoteVer
        editRevision += 1
        await saveNow()
        if conflict == nil {
            showToast("已保存合并版本")
        }
    }

    func resolveConflictSaveCopy() async {
        guard let path = activeFilePath, let src = activeSource else { return }
        let dir = MemoMarkdownHelper.parentDir(of: path)
        let stem = MemoMarkdownHelper.stem(of: path)
        let ext = MemoMarkdownHelper.ext(of: path)
        let copyName = "\(stem) (冲突副本 \(MemoMarkdownHelper.todayString())).\(ext.isEmpty ? "md" : ext)"
        let dest = MemoMarkdownHelper.join(dir, copyName)
        do {
            let saved = try await backend.saveFile(sourceId: src.id, path: dest, text: editorText, version: nil, owner: src.ownerId)
            activeFilePath = dest
            isUnbornNote = false
            fileVersion = saved.version
            savedRevision = editRevision
            conflict = nil
            saveState = .saved
            await loadFolder(dir)
            showToast("已另存为副本「\(copyName)」")
        } catch {
            showToast("另存副本失败：\(error.localizedDescription)")
        }
    }

    // MARK: - Folders, Rename, Move, Trash, Attachments, Export/Import

    private func ensureFolderChain(_ dir: String, source: MemoSourceItem) async throws {
        let parts = dir.split(separator: "/").map(String.init)
        for i in 1...parts.count {
            let sub = parts[0..<i].joined(separator: "/")
            try? await backend.createFolder(sourceId: source.id, path: sub, owner: source.ownerId)
        }
    }

    func createFolder(name: String, parentDir: String) async {
        guard canWrite, let src = activeSource else { return }
        let clean = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return }
        let full = MemoMarkdownHelper.join(parentDir, clean)
        do {
            try await backend.createFolder(sourceId: src.id, path: full, owner: src.ownerId)
            if !parentDir.isEmpty { expandedDirs.insert(parentDir); saveExpandedDirs() }
            await loadFolder(parentDir)
            showToast("已创建文件夹「\(clean)」")
        } catch {
            showToast("创建文件夹失败：\(error.localizedDescription)")
        }
    }

    func renameOrMoveFile(from oldPath: String, to newPath: String, updateLinks: Bool = true) async {
        guard canWrite, let src = activeSource else { return }
        let target = newPath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !target.isEmpty, target != oldPath else { return }
        do {
            let parent = MemoMarkdownHelper.parentDir(of: target)
            if !parent.isEmpty { try? await ensureFolderChain(parent, source: src) }
            let resp = try await backend.organize(
                sourceId: src.id, path: oldPath, op: "move", to: target,
                updateLinks: MemoMarkdownHelper.isMarkdown(oldPath) && updateLinks, owner: src.ownerId
            )
            let finalPath = resp.path ?? target
            if activeFilePath == oldPath { activeFilePath = finalPath }
            relocatePrefs(from: oldPath, to: finalPath)
            await loadFolder(MemoMarkdownHelper.parentDir(of: oldPath))
            await loadFolder(MemoMarkdownHelper.parentDir(of: finalPath))
            await expandAncestors(of: finalPath)
            let linkHint = (resp.updatedLinks ?? 0) > 0 ? "（已更新 \(resp.updatedLinks!) 处引用）" : ""
            showToast("已移动至 \(MemoMarkdownHelper.fileName(of: finalPath))\(linkHint)")
        } catch {
            showToast("移动失败：\(error.localizedDescription)")
        }
    }

    func moveItem(from path: String, isDirectory: Bool, toDir destDir: String) async {
        let name = MemoMarkdownHelper.fileName(of: path)
        let dest = MemoMarkdownHelper.join(destDir, name)
        guard dest != path else { return }
        if isDirectory {
            guard !dest.hasPrefix(path + "/") else { return }
            await renameOrMoveFolder(from: path, to: dest)
        } else {
            await renameOrMoveFile(from: path, to: dest, updateLinks: true)
        }
    }

    func renameOrMoveFolder(from oldDir: String, to newDir: String) async {
        guard canWrite, let src = activeSource else { return }
        let target = newDir.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !target.isEmpty, target != oldDir, !target.hasPrefix(oldDir + "/") else { return }
        do {
            let resp = try await backend.organize(sourceId: src.id, path: oldDir, op: "move-folder", to: target, updateLinks: nil, owner: src.ownerId)
            let finalDir = resp.path ?? target
            let prefix = oldDir + "/"
            if let cur = activeFilePath, cur.hasPrefix(prefix) {
                activeFilePath = finalDir + "/" + cur.dropFirst(prefix.count)
            }
            relocateFolderPrefs(from: oldDir, to: finalDir)
            if expandedDirs.remove(oldDir) != nil { expandedDirs.insert(finalDir); saveExpandedDirs() }
            treeCache.removeValue(forKey: oldDir)
            await loadFolder(MemoMarkdownHelper.parentDir(of: oldDir))
            await loadFolder(MemoMarkdownHelper.parentDir(of: finalDir))
            showToast("已重命名/移动文件夹")
        } catch {
            showToast("操作文件夹失败：\(error.localizedDescription)")
        }
    }

    func deleteFolder(_ dir: String) async {
        guard canWrite, let src = activeSource else { return }
        do {
            _ = try await backend.organize(sourceId: src.id, path: dir, op: "delete-folder", to: nil, updateLinks: nil, owner: src.ownerId)
            if let cur = activeFilePath, cur.hasPrefix(dir + "/") { clearActiveEditor() }
            relocateFolderPrefs(from: dir, to: nil)
            expandedDirs.remove(dir)
            treeCache.removeValue(forKey: dir)
            await loadFolder(MemoMarkdownHelper.parentDir(of: dir))
            showToast("已删除文件夹")
        } catch {
            showToast("删除文件夹失败：\(error.localizedDescription)")
        }
    }

    func trashFile(_ path: String) async {
        guard canWrite, let src = activeSource else { return }
        do {
            _ = try await backend.organize(sourceId: src.id, path: path, op: "trash", to: nil, updateLinks: nil, owner: src.ownerId)
            if activeFilePath == path { clearActiveEditor() }
            relocatePrefs(from: path, to: nil)
            await loadFolder(MemoMarkdownHelper.parentDir(of: path))
            showToast("已移入回收站")
        } catch {
            showToast("移入回收站失败：\(error.localizedDescription)")
        }
    }

    // MARK: - Trash

    func loadTrash() async {
        guard let src = activeSource else { return }
        loadingTrash = true
        defer { loadingTrash = false }
        var collected: [MemoTrashItem] = []
        var queue = [".agent-loft-trash"]
        while let dir = queue.first {
            queue.removeFirst()
            var cursor: String? = nil
            repeat {
                guard let page = try? await backend.listTree(sourceId: src.id, path: dir, cursor: cursor, owner: src.ownerId) else { break }
                for entry in page.entries {
                    let full = "\(dir)/\(entry.name)"
                    if entry.directory {
                        queue.append(full)
                    } else {
                        let parts = full.split(separator: "/")
                        let orig = parts.count >= 3 ? parts.dropFirst(2).joined(separator: "/") : entry.name
                        collected.append(MemoTrashItem(trashPath: full, originalPath: orig, mtime: entry.mtime))
                    }
                }
                cursor = page.next?.isEmpty == true ? nil : page.next
            } while cursor != nil
        }
        trashItems = collected.sorted { ($0.mtime ?? 0) > ($1.mtime ?? 0) }
    }

    func restoreFromTrash(_ item: MemoTrashItem) async {
        guard canWrite, let src = activeSource else { return }
        do {
            _ = try await backend.organize(sourceId: src.id, path: item.trashPath, op: "restore", to: nil, updateLinks: nil, owner: src.ownerId)
            trashItems.removeAll { $0.trashPath == item.trashPath }
            await loadFolder(MemoMarkdownHelper.parentDir(of: item.originalPath))
            showToast("已恢复「\(MemoMarkdownHelper.fileName(of: item.originalPath))」")
        } catch {
            showToast("恢复失败：\(error.localizedDescription)")
        }
    }

    func purgeFromTrash(_ item: MemoTrashItem) async {
        guard canWrite, let src = activeSource else { return }
        do {
            _ = try await backend.organize(sourceId: src.id, path: item.trashPath, op: "purge", to: nil, updateLinks: nil, owner: src.ownerId)
            trashItems.removeAll { $0.trashPath == item.trashPath }
            showToast("已永久删除")
        } catch {
            showToast("永久删除失败：\(error.localizedDescription)")
        }
    }

    func emptyTrash() async {
        guard canWrite, let src = activeSource else { return }
        do {
            _ = try await backend.organize(sourceId: src.id, path: "", op: "empty-trash", to: nil, updateLinks: nil, owner: src.ownerId)
            trashItems = []
            showToast("已清空回收站")
        } catch {
            showToast("清空失败：\(error.localizedDescription)")
        }
    }

    // MARK: - Versions, Attachments, Export & Import

    func fetchVersions() async throws -> [MemoVersionSummaryDTO] {
        guard let src = activeSource, let path = activeFilePath, !isUnbornNote else { return [] }
        return try await backend.fetchVersions(sourceId: src.id, path: path, owner: src.ownerId)
    }

    func fetchVersionText(_ versionId: Int) async throws -> String {
        guard let src = activeSource, let path = activeFilePath else { throw LoftAPIError.invalidResponse }
        return try await backend.fetchVersionText(sourceId: src.id, path: path, versionId: versionId, owner: src.ownerId).text
    }

    func restoreVersionText(_ text: String) async {
        guard canWrite else { return }
        applyUserEdit(text)
        await saveNow()
        showToast("已恢复为所选历史版本")
    }

    func uploadImageAttachment(data: Data, contentType: String = "image/png") async -> String? {
        guard canWrite, let src = activeSource else { return nil }
        if isUnbornNote { await saveNow() }
        guard let notePath = activeFilePath else { return nil }
        do {
            let res = try await backend.uploadAttachment(sourceId: src.id, notePath: notePath, data: data, contentType: contentType, owner: src.ownerId)
            return res.relative
        } catch {
            showToast("上传图片失败：\(error.localizedDescription)")
            return nil
        }
    }

    func loadPreviewImage(relativeRef: String) async -> Data? {
        guard let src = activeSource, let notePath = activeFilePath,
              let resolved = MemoMarkdownHelper.resolveRelativePath(from: notePath, ref: relativeRef) else { return nil }
        let key = "\(src.id)::\(resolved)"
        if let cached = imageCache[key] { return cached }
        if let data = try? await backend.fetchImageData(sourceId: src.id, path: resolved, owner: src.ownerId) {
            imageCache[key] = data
            return data
        }
        return nil
    }

    func exportCurrentNote(format: String) async throws -> Data {
        guard let src = activeSource, let path = activeFilePath else { throw LoftAPIError.invalidResponse }
        return try await backend.exportData(sourceId: src.id, path: path, format: format, owner: src.ownerId)
    }

    func exportLibraryZip() async throws -> Data {
        guard let src = activeSource else { throw LoftAPIError.invalidResponse }
        return try await backend.exportData(sourceId: src.id, path: "", format: "zip", owner: src.ownerId)
    }

    func importFiles(urls: [URL], intoDir dir: String) async {
        guard canWrite, let src = activeSource else { return }
        var inputs: [MemoImportFileInput] = []
        for url in urls.prefix(50) {
            guard let data = try? Data(contentsOf: url) else { continue }
            let name = url.lastPathComponent
            if MemoMarkdownHelper.isImage(name) {
                inputs.append(MemoImportFileInput(name: name, base64: data.base64EncodedString()))
            } else if let text = String(data: data, encoding: .utf8) {
                inputs.append(MemoImportFileInput(name: name, text: text))
            }
        }
        guard !inputs.isEmpty else { showToast("没有可导入的文本或图片文件"); return }
        do {
            let res = try await backend.importFiles(sourceId: src.id, dir: dir, files: inputs, owner: src.ownerId)
            await loadFolder(dir)
            showToast("已导入 \(res.imported.count) 个文件" + (res.skipped.isEmpty ? "" : "，跳过 \(res.skipped.count) 个"))
        } catch {
            showToast("导入失败：\(error.localizedDescription)")
        }
    }

    // MARK: - In-Note Find & Replace + Formatting Dispatch

    func navigateFindMatch(delta: Int) {
        let matches = findMatches
        guard !matches.isEmpty else { currentMatchIndex = 0; return }
        currentMatchIndex = (currentMatchIndex + delta + matches.count) % matches.count
        editorCommand = MemoEditorCommand(kind: .selectRange(matches[currentMatchIndex]))
    }

    func replaceCurrentMatch() {
        let matches = findMatches
        guard canWrite, !matches.isEmpty else { return }
        let idx = min(currentMatchIndex, matches.count - 1)
        let range = matches[idx]
        editorCommand = MemoEditorCommand(kind: .replaceRange(range, replaceQuery))
    }

    func replaceAllMatches() {
        guard canWrite, !findQuery.isEmpty else { return }
        let options: String.CompareOptions = findCaseSensitive ? [] : [.caseInsensitive]
        let next = editorText.replacingOccurrences(of: findQuery, with: replaceQuery, options: options)
        guard next != editorText else { return }
        let count = findMatches.count
        applyUserEdit(next)
        showToast("已替换 \(count) 处")
    }

    func triggerFormat(_ action: MemoFormatAction) {
        guard canWrite else { return }
        if viewMode == .preview { setViewMode(.split) }
        editorCommand = MemoEditorCommand(kind: .format(action))
    }

    func jumpToOutlineHeading(_ heading: MemoOutlineHeading) {
        if effectiveViewMode == .preview {
            // Switch to split or highlight in preview
            if canWrite { setViewMode(.split) }
        }
        editorCommand = MemoEditorCommand(kind: .scrollToLine(heading.line))
    }
}
