import Foundation
import LoftKit
import Observation

// MARK: - Backend Abstraction

@MainActor
protocol LibraryWorkbenchBackend: AnyObject {
    func fetchLibrary(kind: String?, query: String, beforeAt: Int64?, beforeId: String?) async throws -> LibraryListResponse
    func deleteFiles(ids: [String]) async throws -> LibraryDeleteResponse
    func downloadFileData(path: String) async throws -> Data
}

@MainActor
final class LiveLibraryWorkbenchBackend: LibraryWorkbenchBackend {
    private let resolveAPI: @MainActor () -> LoftAPIClient?

    init(resolveAPI: @escaping @MainActor () -> LoftAPIClient?) {
        self.resolveAPI = resolveAPI
    }

    private func api() throws -> LoftAPIClient {
        guard let client = resolveAPI() else { throw LoftAPIError.missingCredentials }
        return client
    }

    func fetchLibrary(kind: String?, query: String, beforeAt: Int64?, beforeId: String?) async throws -> LibraryListResponse {
        try await api().fetchLibrary(kind: kind, query: query, beforeAt: beforeAt, beforeId: beforeId)
    }

    func deleteFiles(ids: [String]) async throws -> LibraryDeleteResponse {
        try await api().deleteLibraryFiles(ids: ids)
    }

    func downloadFileData(path: String) async throws -> Data {
        try await api().downloadFileData(path: path)
    }
}

// MARK: - Enums & Helpers

enum LibraryKindFilter: String, CaseIterable, Identifiable, Sendable {
    case all = ""
    case image = "image"
    case file = "file"
    case media = "media"

    var id: String { rawValue }

    var label: String {
        switch self {
        case .all: return "全部"
        case .image: return "图片"
        case .file: return "文档"
        case .media: return "音视频"
        }
    }

    var apiValue: String? {
        rawValue.isEmpty ? nil : rawValue
    }
}

enum LibraryLayoutMode: String, CaseIterable, Identifiable, Sendable {
    case grid
    case list

    var id: String { rawValue }
}

// MARK: - Observable Store

@MainActor
@Observable
final class LibraryWorkbenchStore {
    private static let layoutStorageKey = "agentloft.library.layoutMode"
    private static let viewableImageExtensions: Set<String> = ["png", "jpg", "jpeg", "gif", "webp", "heic", "bmp", "tiff"]
    private static let audioExtensions: Set<String> = ["mp3", "wav", "m4a", "aac", "ogg", "flac", "opus"]
    private static let videoExtensions: Set<String> = ["mp4", "mov", "webm", "mkv", "avi", "m4v"]
    private static let textPreviewExtensions: Set<String> = [
        "txt", "md", "markdown", "json", "yaml", "yml", "toml", "xml", "csv", "tsv",
        "log", "swift", "ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "go", "rs",
        "sh", "zsh", "bash", "css", "html", "htm", "sql", "ini", "conf", "env", "diff", "patch"
    ]
    private static let maxTextPreviewBytes: Int64 = 2 * 1024 * 1024
    private static let maxCachedThumbnails = 180

    private let backend: any LibraryWorkbenchBackend
    @ObservationIgnored private var searchTask: Task<Void, Never>?
    @ObservationIgnored private var noticeTask: Task<Void, Never>?
    @ObservationIgnored private var inFlightThumbIds: Set<String> = []
    @ObservationIgnored private var thumbOrder: [String] = []

    var files: [LibraryFileDTO] = []
    var hasMore: Bool = false
    var totalCount: Int = 0
    var totalBytes: Int64 = 0

    var kind: LibraryKindFilter = .all
    var searchText: String = ""
    var layoutMode: LibraryLayoutMode {
        didSet {
            UserDefaults.standard.set(layoutMode.rawValue, forKey: Self.layoutStorageKey)
        }
    }

    var loading: Bool = false
    var loadingMore: Bool = false
    var busy: Bool = false

    var selecting: Bool = false
    var selectedIds: Set<String> = []

    var thumbnailDataById: [String: Data] = [:]
    var errorMessage: String? = nil
    var noticeMessage: String? = nil

    init(backend: any LibraryWorkbenchBackend, initialLayout: LibraryLayoutMode? = nil) {
        self.backend = backend
        if let initialLayout {
            self.layoutMode = initialLayout
        } else if let saved = UserDefaults.standard.string(forKey: Self.layoutStorageKey),
                  let mode = LibraryLayoutMode(rawValue: saved) {
            self.layoutMode = mode
        } else {
            self.layoutMode = .grid
        }
    }

    deinit {
        searchTask?.cancel()
        noticeTask?.cancel()
    }

    // MARK: - Static Classification & Formatting Helpers

    static func fileExtension(of name: String) -> String {
        let ext = (name as NSString).pathExtension.lowercased()
        return ext
    }

    static func extractFilePath(from urlString: String) -> String? {
        let full = urlString.hasPrefix("http://") || urlString.hasPrefix("https://")
            ? urlString
            : "http://localhost" + (urlString.hasPrefix("/") ? urlString : "/" + urlString)
        guard let comps = URLComponents(string: full) else { return nil }
        return comps.queryItems?.first(where: { $0.name == "path" })?.value
    }

    static func isViewableImage(_ file: LibraryFileDTO) -> Bool {
        guard file.kind == "image" else { return false }
        return viewableImageExtensions.contains(fileExtension(of: file.name))
    }

    static func isPDF(_ file: LibraryFileDTO) -> Bool {
        fileExtension(of: file.name) == "pdf"
    }

    static func isTextPreviewable(_ file: LibraryFileDTO) -> Bool {
        guard file.size <= maxTextPreviewBytes else { return false }
        return textPreviewExtensions.contains(fileExtension(of: file.name))
    }

    static func badgeText(for file: LibraryFileDTO) -> String {
        let ext = fileExtension(of: file.name)
        if audioExtensions.contains(ext) { return "♪" }
        if videoExtensions.contains(ext) { return "▶" }
        if !ext.isEmpty {
            return String(ext.prefix(4)).uppercased()
        }
        return file.kind == "media" ? "▶" : "FILE"
    }

    static func conversationLabel(for file: LibraryFileDTO) -> String? {
        guard let conv = file.conv else { return nil }
        if conv.hidden == true { return "已删除的对话" }
        let title = conv.title.trimmingCharacters(in: .whitespacesAndNewlines)
        return title.isEmpty ? nil : title
    }

    static func relativeTimeText(ms: Int64, now: Date = Date()) -> String {
        let date = Date(timeIntervalSince1970: Double(ms) / 1000.0)
        let delta = max(0, now.timeIntervalSince(date))
        if delta < 60 { return "刚刚" }
        if delta < 3600 { return "\(Int(delta / 60)) 分钟前" }
        if delta < 86400 { return "\(Int(delta / 3600)) 小时前" }
        let days = Int(delta / 86400)
        if days < 7 { return "\(days) 天前" }
        let cal = Calendar.current
        let fmt = DateFormatter()
        fmt.dateFormat = cal.component(.year, from: date) == cal.component(.year, from: now) ? "M/d" : "yyyy/M/d"
        return fmt.string(from: date)
    }

    // MARK: - Computed Views

    var viewableImageFiles: [LibraryFileDTO] {
        files.filter { Self.isViewableImage($0) }
    }

    var selectedFiles: [LibraryFileDTO] {
        files.filter { selectedIds.contains($0.id) }
    }

    // MARK: - Loading & Filtering

    func reload() async {
        loading = true
        defer { loading = false }
        let trimmedQuery = searchText.trimmingCharacters(in: .whitespacesAndNewlines)
        do {
            let res = try await backend.fetchLibrary(
                kind: kind.apiValue,
                query: trimmedQuery,
                beforeAt: nil,
                beforeId: nil
            )
            files = res.files
            hasMore = res.more ?? false
            applySummary(res.summary, fallbackFiles: res.files)
            // Keep only selections still present
            let validIds = Set(res.files.map(\.id))
            selectedIds = selectedIds.intersection(validIds)
            errorMessage = nil
        } catch {
            errorMessage = "加载资料库失败：\(error.localizedDescription)"
        }
    }

    func loadMore() async {
        guard hasMore, !loading, !loadingMore, let last = files.last else { return }
        loadingMore = true
        defer { loadingMore = false }
        let trimmedQuery = searchText.trimmingCharacters(in: .whitespacesAndNewlines)
        do {
            let res = try await backend.fetchLibrary(
                kind: kind.apiValue,
                query: trimmedQuery,
                beforeAt: last.createdAt,
                beforeId: last.id
            )
            let existing = Set(files.map(\.id))
            let appended = res.files.filter { !existing.contains($0.id) }
            files.append(contentsOf: appended)
            hasMore = res.more ?? false
            if let summary = res.summary {
                applySummary(summary, fallbackFiles: files)
            }
            errorMessage = nil
        } catch {
            errorMessage = "加载更多失败：\(error.localizedDescription)"
        }
    }

    func selectKind(_ next: LibraryKindFilter) {
        guard kind != next else { return }
        kind = next
        searchTask?.cancel()
        Task { await reload() }
    }

    func scheduleSearchReload(delayNanoseconds: UInt64 = 250_000_000) {
        searchTask?.cancel()
        searchTask = Task { @MainActor [weak self] in
            if delayNanoseconds > 0 {
                try? await Task.sleep(nanoseconds: delayNanoseconds)
            }
            guard !Task.isCancelled else { return }
            await self?.reload()
        }
    }

    // MARK: - Selection

    func toggleSelecting() {
        selecting.toggle()
        if !selecting { selectedIds.removeAll() }
    }

    func toggleSelection(_ id: String) {
        if selectedIds.contains(id) {
            selectedIds.remove(id)
        } else {
            selectedIds.insert(id)
        }
    }

    func selectAllVisible() {
        selectedIds = Set(files.map(\.id))
    }

    func clearSelection() {
        selectedIds.removeAll()
    }

    // MARK: - File Actions

    @discardableResult
    func deleteFiles(ids: [String]) async -> Bool {
        let uniqueIds = Array(Set(ids))
        guard !uniqueIds.isEmpty else { return false }
        busy = true
        defer { busy = false }
        do {
            let res = try await backend.deleteFiles(ids: uniqueIds)
            let removedSet = Set(uniqueIds)
            let removedBytes = files.filter { removedSet.contains($0.id) }.reduce(Int64(0)) { $0 + $1.size }
            files.removeAll { removedSet.contains($0.id) }
            selectedIds.subtract(removedSet)
            for id in uniqueIds { thumbnailDataById.removeValue(forKey: id) }

            if let summary = res.summary {
                applySummary(summary, fallbackFiles: files)
            } else {
                totalCount = max(0, totalCount - res.deleted)
                totalBytes = max(0, totalBytes - removedBytes)
            }

            if selectedIds.isEmpty && selecting {
                selecting = false
            }
            errorMessage = nil
            showNotice(res.deleted == 1 ? "已删除 1 个文件" : "已删除 \(res.deleted) 个文件")
            return true
        } catch {
            errorMessage = "删除失败：\(error.localizedDescription)"
            return false
        }
    }

    func loadThumbnailIfNeeded(for file: LibraryFileDTO) async {
        guard Self.isViewableImage(file) else { return }
        guard thumbnailDataById[file.id] == nil else { return }
        guard !inFlightThumbIds.contains(file.id) else { return }
        guard let path = Self.extractFilePath(from: file.url) else { return }

        inFlightThumbIds.insert(file.id)
        defer { inFlightThumbIds.remove(file.id) }

        guard let data = try? await backend.downloadFileData(path: path) else { return }
        cacheThumbnail(data, for: file.id)
    }

    func downloadData(for file: LibraryFileDTO) async throws -> Data {
        if let cached = thumbnailDataById[file.id] { return cached }
        guard let path = Self.extractFilePath(from: file.url) else {
            throw LoftAPIError.invalidResponse
        }
        return try await backend.downloadFileData(path: path)
    }

    func showNotice(_ text: String) {
        noticeMessage = text
        noticeTask?.cancel()
        noticeTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 3_000_000_000)
            guard !Task.isCancelled else { return }
            self?.noticeMessage = nil
        }
    }

    // MARK: - Helpers

    private func applySummary(_ summary: LibrarySummaryDTO?, fallbackFiles: [LibraryFileDTO]) {
        if let summary {
            totalCount = summary.totalCount
            totalBytes = summary.totalBytes
        } else {
            totalCount = fallbackFiles.count
            totalBytes = fallbackFiles.reduce(Int64(0)) { $0 + $1.size }
        }
    }

    private func cacheThumbnail(_ data: Data, for id: String) {
        thumbnailDataById[id] = data
        thumbOrder.removeAll { $0 == id }
        thumbOrder.append(id)
        while thumbOrder.count > Self.maxCachedThumbnails {
            let evicted = thumbOrder.removeFirst()
            thumbnailDataById.removeValue(forKey: evicted)
        }
    }
}
