import Foundation

extension LoftAPIClient {
    private struct MemoAck: Decodable { let ok: Bool? }

    private func memoQuery(
        _ source: String,
        path: String? = nil,
        owner: String? = nil,
        extra: [URLQueryItem] = []
    ) -> [URLQueryItem] {
        var query = [URLQueryItem(name: "source", value: source)]
        if let path { query.append(URLQueryItem(name: "path", value: path)) }
        if let owner, !owner.isEmpty { query.append(URLQueryItem(name: "owner", value: owner)) }
        query.append(contentsOf: extra)
        return query
    }

    // MARK: - Sources & Sharing & Access

    public func listMemoSources() async throws -> [MemoSourceItem] {
        try await sendJSON(segments: ["api", "memos", "sources"], method: "GET", authenticated: true)
    }

    public func createMemoSource(_ input: MemoSourceInput) async throws -> MemoSourceItem {
        try await sendJSON(segments: ["api", "memos", "sources"], method: "POST", body: input, authenticated: true)
    }

    public func fetchMemoSourceConfig(sourceId: String) async throws -> MemoSourceConfigDTO {
        try await sendJSON(
            segments: ["api", "memos", "config"],
            query: memoQuery(sourceId),
            method: "GET",
            authenticated: true
        )
    }

    public func updateMemoSource(sourceId: String, input: MemoSourceInput) async throws -> MemoSourceItem {
        try await sendJSON(
            segments: ["api", "memos", "sources"],
            query: memoQuery(sourceId),
            method: "PATCH",
            body: input,
            authenticated: true
        )
    }

    public func deleteMemoSource(sourceId: String) async throws {
        let _: MemoAck = try await sendJSON(
            segments: ["api", "memos", "sources"],
            query: memoQuery(sourceId),
            method: "DELETE",
            authenticated: true
        )
    }

    public func fetchMemoSharing(sourceId: String) async throws -> [MemoSharingMemberDTO] {
        try await sendJSON(
            segments: ["api", "memos", "sharing"],
            query: memoQuery(sourceId),
            method: "GET",
            authenticated: true
        )
    }

    public func updateMemoSharing(sourceId: String, changes: [String: String]) async throws {
        struct Payload: Encodable { let changes: [String: String] }
        let _: MemoAck = try await sendJSON(
            segments: ["api", "memos", "sharing"],
            query: memoQuery(sourceId),
            method: "PUT",
            body: Payload(changes: changes),
            authenticated: true
        )
    }

    public func updateMemoAccess(sourceId: String, access: String? = nil, indexEnabled: Bool? = nil) async throws -> MemoSourceItem {
        struct Payload: Encodable {
            let access: String?
            let indexEnabled: Bool?
            let defaultOnly: Bool
        }
        return try await sendJSON(
            segments: ["api", "memos", "access"],
            query: memoQuery(sourceId),
            method: "PUT",
            body: Payload(access: access, indexEnabled: indexEnabled, defaultOnly: true),
            authenticated: true
        )
    }

    public func fetchMemoIndexStatus(sourceId: String) async throws -> MemoIndexStatusDTO {
        try await sendJSON(
            segments: ["api", "memos", "index"],
            query: memoQuery(sourceId),
            method: "GET",
            authenticated: true
        )
    }

    public func rebuildMemoIndex(sourceId: String) async throws -> MemoIndexStatusDTO {
        try await sendJSON(
            segments: ["api", "memos", "index"],
            query: memoQuery(sourceId),
            method: "POST",
            body: [String: String](),
            authenticated: true
        )
    }

    // MARK: - Cloud-Synced Favorites & Recents

    public func fetchMemoPrefs(sourceId: String) async throws -> MemoPrefsDTO {
        try await sendJSON(
            segments: ["api", "memos", "prefs"],
            query: memoQuery(sourceId),
            method: "GET",
            authenticated: true
        )
    }

    public func saveMemoPrefs(sourceId: String, stars: [String]? = nil, recent: [String]? = nil) async throws -> MemoPrefsDTO {
        struct Payload: Encodable {
            let stars: [String]?
            let recent: [String]?
        }
        return try await sendJSON(
            segments: ["api", "memos", "prefs"],
            query: memoQuery(sourceId),
            method: "PUT",
            body: Payload(stars: stars, recent: recent),
            authenticated: true
        )
    }

    // MARK: - Tree, Files, Folders & Organize

    public func listMemoTree(
        sourceId: String,
        path subPath: String = "",
        cursor: String? = nil,
        owner: String? = nil
    ) async throws -> MemoTreeResponse {
        var extra: [URLQueryItem] = []
        if let cursor, !cursor.isEmpty { extra.append(URLQueryItem(name: "cursor", value: cursor)) }
        return try await sendJSON(
            segments: ["api", "memos", "tree"],
            query: memoQuery(sourceId, path: subPath, owner: owner, extra: extra),
            method: "GET",
            authenticated: true
        )
    }

    public func readMemoFile(sourceId: String, path filePath: String, owner: String? = nil) async throws -> MemoFileResponse {
        try await sendJSON(
            segments: ["api", "memos", "file"],
            query: memoQuery(sourceId, path: filePath, owner: owner),
            method: "GET",
            authenticated: true
        )
    }

    public func saveMemoFile(
        sourceId: String,
        path filePath: String,
        text: String,
        version: String?,
        owner: String? = nil
    ) async throws -> MemoSaveResponse {
        struct Payload: Encodable {
            let text: String
            let version: String?
            func encode(to encoder: Encoder) throws {
                var c = encoder.container(keyedBy: CodingKeys.self)
                try c.encode(text, forKey: .text)
                if let version {
                    try c.encode(version, forKey: .version)
                } else {
                    try c.encodeNil(forKey: .version)
                }
            }
            enum CodingKeys: String, CodingKey { case text, version }
        }
        return try await sendJSON(
            segments: ["api", "memos", "file"],
            query: memoQuery(sourceId, path: filePath, owner: owner),
            method: "PUT",
            body: Payload(text: text, version: version),
            authenticated: true
        )
    }

    public func createMemoFolder(sourceId: String, path folderPath: String, owner: String? = nil) async throws {
        let _: MemoAck = try await sendJSON(
            segments: ["api", "memos", "folder"],
            query: memoQuery(sourceId, path: folderPath, owner: owner),
            method: "POST",
            body: [String: String](),
            authenticated: true
        )
    }

    public func organizeMemo(
        sourceId: String,
        path filePath: String,
        op: String,
        to: String? = nil,
        updateLinks: Bool? = nil,
        owner: String? = nil
    ) async throws -> MemoOrganizeResponse {
        struct Payload: Encodable {
            let op: String
            let to: String?
            let updateLinks: Bool?
        }
        return try await sendJSON(
            segments: ["api", "memos", "organize"],
            query: memoQuery(sourceId, path: filePath, owner: owner),
            method: "POST",
            body: Payload(op: op, to: to, updateLinks: updateLinks),
            authenticated: true
        )
    }

    public func fetchMemoImageData(sourceId: String, path filePath: String, owner: String? = nil) async throws -> Data {
        try await downloadData(
            segments: ["api", "memos", "image"],
            query: memoQuery(sourceId, path: filePath, owner: owner),
            cachePolicy: .reloadIgnoringLocalCacheData
        )
    }

    public func uploadMemoAttachment(
        sourceId: String,
        notePath: String,
        data: Data,
        contentType: String = "application/octet-stream",
        owner: String? = nil
    ) async throws -> MemoAttachmentResponse {
        try await sendBinaryJSON(
            segments: ["api", "memos", "attachment"],
            query: memoQuery(sourceId, path: notePath, owner: owner),
            bodyData: data,
            contentType: contentType
        )
    }

    // MARK: - Search, Meta, Tags, Tasks, Backlinks & Versions

    public func searchMemos(
        sourceId: String,
        query text: String,
        tag: String? = nil,
        limit: Int = 30,
        offset: Int = 0,
        owner: String? = nil
    ) async throws -> MemoSearchResponse {
        var extra = [
            URLQueryItem(name: "q", value: text),
            URLQueryItem(name: "limit", value: String(limit)),
            URLQueryItem(name: "offset", value: String(offset)),
        ]
        if let tag, !tag.isEmpty { extra.append(URLQueryItem(name: "tag", value: tag)) }
        return try await sendJSON(
            segments: ["api", "memos", "search"],
            query: memoQuery(sourceId, owner: owner, extra: extra),
            method: "GET",
            authenticated: true
        )
    }

    public func fetchMemoMeta(sourceId: String, owner: String? = nil) async throws -> MemoMetaResponse {
        try await sendJSON(
            segments: ["api", "memos", "meta"],
            query: memoQuery(sourceId, owner: owner),
            method: "GET",
            authenticated: true
        )
    }

    public func fetchMemosByTag(sourceId: String, tag: String, owner: String? = nil) async throws -> MemoTagResponse {
        try await sendJSON(
            segments: ["api", "memos", "tag"],
            query: memoQuery(sourceId, owner: owner, extra: [URLQueryItem(name: "tag", value: tag)]),
            method: "GET",
            authenticated: true
        )
    }

    public func fetchMemoTasks(sourceId: String, includeDone: Bool = false, owner: String? = nil) async throws -> MemoTasksResponse {
        try await sendJSON(
            segments: ["api", "memos", "tasks"],
            query: memoQuery(sourceId, owner: owner, extra: [URLQueryItem(name: "done", value: includeDone ? "1" : "0")]),
            method: "GET",
            authenticated: true
        )
    }

    public func fetchMemoBacklinks(sourceId: String, path filePath: String, owner: String? = nil) async throws -> MemoBacklinksResponse {
        try await sendJSON(
            segments: ["api", "memos", "backlinks"],
            query: memoQuery(sourceId, path: filePath, owner: owner),
            method: "GET",
            authenticated: true
        )
    }

    public func fetchMemoVersions(sourceId: String, path filePath: String, owner: String? = nil) async throws -> [MemoVersionSummaryDTO] {
        try await sendJSON(
            segments: ["api", "memos", "history"],
            query: memoQuery(sourceId, path: filePath, owner: owner),
            method: "GET",
            authenticated: true
        )
    }

    public func fetchMemoVersionText(sourceId: String, path filePath: String, versionId: Int, owner: String? = nil) async throws -> MemoVersionTextResponse {
        try await sendJSON(
            segments: ["api", "memos", "history"],
            query: memoQuery(sourceId, path: filePath, owner: owner, extra: [URLQueryItem(name: "id", value: String(versionId))]),
            method: "GET",
            authenticated: true
        )
    }

    // MARK: - Export & Import

    public func exportMemoData(sourceId: String, path filePath: String = "", format: String = "md", owner: String? = nil) async throws -> Data {
        try await downloadData(
            segments: ["api", "memos", "export"],
            query: memoQuery(sourceId, path: filePath, owner: owner, extra: [URLQueryItem(name: "format", value: format)]),
            cachePolicy: .reloadIgnoringLocalCacheData
        )
    }

    public func importMemoFiles(sourceId: String, dir: String = "", files: [MemoImportFileInput], owner: String? = nil) async throws -> MemoImportResultDTO {
        struct Payload: Encodable { let files: [MemoImportFileInput] }
        return try await sendJSON(
            segments: ["api", "memos", "import"],
            query: memoQuery(sourceId, path: dir, owner: owner),
            method: "POST",
            body: Payload(files: files),
            authenticated: true
        )
    }
}
