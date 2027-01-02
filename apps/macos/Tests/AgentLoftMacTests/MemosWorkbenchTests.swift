import Foundation
import LoftKit
import Testing
@testable import AgentLoftMac

private actor MockMemoBackend: MemoBackend {
    var sources: [MemoSourceItem] = []
    var trees: [String: MemoTreeResponse] = [:]
    var files: [String: MemoFileResponse] = [:]
    var images: [String: Data] = [:]
    var prefs: [String: MemoPrefsDTO] = [:]
    var meta = MemoMetaResponse(ready: true, indexEnabled: true, totalDocs: 0, tags: [])
    var tagHits: [String: [MemoTagHitDTO]] = [:]
    var tasks: [MemoTaskEntryDTO] = []
    var backlinks: [String: [MemoBacklinkHitDTO]] = [:]
    var searchHits: [MemoSearchHitDTO] = []
    var versions: [String: [MemoVersionSummaryDTO]] = [:]
    var versionTexts: [Int: String] = [:]

    var recordedOwners: [String: [String?]] = [:]
    var conflictPaths: Set<String> = []
    var savedCalls: [(source: String, path: String, text: String, version: String?, owner: String?)] = []
    var organizeCalls: [(source: String, path: String, op: String, to: String?, updateLinks: Bool?, owner: String?)] = []
    var savedPrefsCalls: [(source: String, stars: [String]?, recent: [String]?)] = []

    func seed(
        sources: [MemoSourceItem],
        trees: [String: MemoTreeResponse] = [:],
        files: [String: MemoFileResponse] = [:],
        images: [String: Data] = [:],
        prefs: [String: MemoPrefsDTO] = [:],
        meta: MemoMetaResponse? = nil,
        tasks: [MemoTaskEntryDTO] = [],
        backlinks: [String: [MemoBacklinkHitDTO]] = [:],
        searchHits: [MemoSearchHitDTO] = []
    ) {
        self.sources = sources
        self.trees = trees
        self.files = files
        self.images = images
        self.prefs = prefs
        if let meta { self.meta = meta }
        self.tasks = tasks
        self.backlinks = backlinks
        self.searchHits = searchHits
    }

    func setConflict(path: String, remoteText: String, remoteVersion: String) {
        conflictPaths.insert(path)
        files[path] = MemoFileResponse(text: remoteText, version: remoteVersion)
    }

    private func recordOwner(_ op: String, _ owner: String?) {
        recordedOwners[op, default: []].append(owner)
    }

    func listSources() async throws -> [MemoSourceItem] { sources }
    func createSource(_ input: MemoSourceInput) async throws -> MemoSourceItem {
        let item = MemoSourceItem(id: "src-\(sources.count + 1)", name: input.name, kind: input.kind, access: input.access, indexEnabled: input.indexEnabled)
        sources.append(item)
        return item
    }
    func fetchSourceConfig(sourceId: String) async throws -> MemoSourceConfigDTO {
        let src = sources.first { $0.id == sourceId }
        return MemoSourceConfigDTO(id: sourceId, name: src?.name ?? "", kind: src?.kind ?? "local", endpoint: nil, username: nil, hasSecret: false, bucket: nil, region: nil, prefix: nil, access: src?.access, indexEnabled: src?.indexEnabled, explicitIndex: nil, syncKey: nil)
    }
    func updateSource(sourceId: String, input: MemoSourceInput) async throws -> MemoSourceItem {
        let updated = MemoSourceItem(id: sourceId, name: input.name, kind: input.kind, access: input.access, indexEnabled: input.indexEnabled)
        if let i = sources.firstIndex(where: { $0.id == sourceId }) { sources[i] = updated }
        return updated
    }
    func deleteSource(sourceId: String) async throws { sources.removeAll { $0.id == sourceId } }
    func fetchSharing(sourceId: String) async throws -> [MemoSharingMemberDTO] { [] }
    func updateSharing(sourceId: String, changes: [String: String]) async throws {}
    func updateAccess(sourceId: String, access: String?, indexEnabled: Bool?) async throws -> MemoSourceItem {
        let src = sources.first { $0.id == sourceId } ?? MemoSourceItem(id: sourceId, name: "库")
        let updated = MemoSourceItem(id: src.id, name: src.name, kind: src.kind, access: access ?? src.access, indexEnabled: indexEnabled ?? src.indexEnabled)
        if let i = sources.firstIndex(where: { $0.id == sourceId }) { sources[i] = updated }
        return updated
    }
    func fetchIndexStatus(sourceId: String) async throws -> MemoIndexStatusDTO {
        MemoIndexStatusDTO(running: false, scanned: 10, total: 10, success: 1000, error: nil, indexEnabled: true)
    }
    func rebuildIndex(sourceId: String) async throws -> MemoIndexStatusDTO {
        MemoIndexStatusDTO(running: false, scanned: 10, total: 10, success: 1000, error: nil, indexEnabled: true)
    }
    func fetchPrefs(sourceId: String) async throws -> MemoPrefsDTO { prefs[sourceId] ?? MemoPrefsDTO() }
    func savePrefs(sourceId: String, stars: [String]?, recent: [String]?) async throws -> MemoPrefsDTO {
        savedPrefsCalls.append((sourceId, stars, recent))
        let next = MemoPrefsDTO(stars: stars ?? prefs[sourceId]?.stars ?? [], recent: recent ?? prefs[sourceId]?.recent ?? [])
        prefs[sourceId] = next
        return next
    }
    func listTree(sourceId: String, path: String, cursor: String?, owner: String?) async throws -> MemoTreeResponse {
        recordOwner("tree", owner)
        let key = cursor == nil ? "\(sourceId)::\(path)" : "\(sourceId)::\(path)#\(cursor!)"
        return trees[key] ?? trees[path] ?? MemoTreeResponse(entries: [])
    }
    func readFile(sourceId: String, path: String, owner: String?) async throws -> MemoFileResponse {
        recordOwner("read", owner)
        guard let f = files["\(sourceId)::\(path)"] ?? files[path] else {
            throw LoftAPIError.serverError(statusCode: 404, message: "not found")
        }
        return f
    }
    func saveFile(sourceId: String, path: String, text: String, version: String?, owner: String?) async throws -> MemoSaveResponse {
        recordOwner("save", owner)
        savedCalls.append((sourceId, path, text, version, owner))
        if conflictPaths.contains(path) && version != files[path]?.version {
            throw LoftAPIError.conflict("remote updated")
        }
        if version == nil, files[path] != nil {
            throw LoftAPIError.conflict("exists")
        }
        let nextVer = "v-\(savedCalls.count)"
        files[path] = MemoFileResponse(text: text, version: nextVer)
        conflictPaths.remove(path)
        return MemoSaveResponse(version: nextVer)
    }
    func createFolder(sourceId: String, path: String, owner: String?) async throws { recordOwner("folder", owner) }
    func organize(sourceId: String, path: String, op: String, to: String?, updateLinks: Bool?, owner: String?) async throws -> MemoOrganizeResponse {
        recordOwner("organize", owner)
        organizeCalls.append((sourceId, path, op, to, updateLinks, owner))
        if op == "move", let to {
            if let existing = files.removeValue(forKey: path) { files[to] = existing }
            return MemoOrganizeResponse(ok: true, path: to, updatedLinks: updateLinks == true ? 2 : 0)
        }
        if op == "trash" {
            let trashKey = ".agent-loft-trash/00000000-0000-0000-0000-000000000001/\(path)"
            if let existing = files.removeValue(forKey: path) { files[trashKey] = existing }
            return MemoOrganizeResponse(ok: true, path: trashKey, updatedLinks: nil)
        }
        return MemoOrganizeResponse(ok: true, path: to, updatedLinks: nil)
    }
    func fetchImageData(sourceId: String, path: String, owner: String?) async throws -> Data {
        recordOwner("image", owner)
        guard let d = images[path] else { throw LoftAPIError.serverError(statusCode: 404, message: "missing image") }
        return d
    }
    func uploadAttachment(sourceId: String, notePath: String, data: Data, contentType: String, owner: String?) async throws -> MemoAttachmentResponse {
        MemoAttachmentResponse(relative: "assets/image-1.png")
    }
    func search(sourceId: String, query: String, tag: String?, limit: Int, offset: Int, owner: String?) async throws -> MemoSearchResponse {
        recordOwner("search", owner)
        return MemoSearchResponse(ready: true, indexEnabled: true, hits: searchHits, hasMore: false)
    }
    func fetchMeta(sourceId: String, owner: String?) async throws -> MemoMetaResponse {
        recordOwner("meta", owner)
        return meta
    }
    func fetchByTag(sourceId: String, tag: String, owner: String?) async throws -> MemoTagResponse {
        recordOwner("tag", owner)
        return MemoTagResponse(ready: true, hits: tagHits[tag] ?? [])
    }
    func fetchTasks(sourceId: String, includeDone: Bool, owner: String?) async throws -> MemoTasksResponse {
        recordOwner("tasks", owner)
        return MemoTasksResponse(ready: true, items: includeDone ? tasks : tasks.filter { !$0.done })
    }
    func fetchBacklinks(sourceId: String, path: String, owner: String?) async throws -> MemoBacklinksResponse {
        recordOwner("backlinks", owner)
        return MemoBacklinksResponse(ready: true, hits: backlinks[path] ?? [])
    }
    func fetchVersions(sourceId: String, path: String, owner: String?) async throws -> [MemoVersionSummaryDTO] {
        versions[path] ?? []
    }
    func fetchVersionText(sourceId: String, path: String, versionId: Int, owner: String?) async throws -> MemoVersionTextResponse {
        MemoVersionTextResponse(text: versionTexts[versionId] ?? "")
    }
    func exportData(sourceId: String, path: String, format: String, owner: String?) async throws -> Data { Data("exported".utf8) }
    func importFiles(sourceId: String, dir: String, files: [MemoImportFileInput], owner: String?) async throws -> MemoImportResultDTO {
        MemoImportResultDTO(imported: files.map(\.name), skipped: [])
    }
}

@Test("Markdown helper extracts outline ignoring code fences, toggles tasks, resolves links, and diffs lines")
func markdownHelpersWorkAccurately() {
    let md = """
    # 标题一
    ```markdown
    # 代码块里的假标题
    ```
    ## 第二节
    - [ ] 待办事项 A
    - [x] 已完成 B
    ### 三级标题
    """
    let headings = MemoMarkdownHelper.extractOutline(from: md)
    #expect(headings.map(\.title) == ["标题一", "第二节", "三级标题"])
    #expect(headings.map(\.level) == [1, 2, 3])
    #expect(headings.map(\.line) == [1, 5, 8])

    let matches = MemoMarkdownHelper.findMatches(in: "Hello hello HELLO", query: "hello", caseSensitive: false)
    #expect(matches.count == 3)
    #expect(MemoMarkdownHelper.findMatches(in: "Hello hello HELLO", query: "hello", caseSensitive: true).count == 1)

    let toggled = MemoMarkdownHelper.toggleTaskLine(in: md, line: 6)
    #expect(toggled?.contains("- [x] 待办事项 A") == true)

    #expect(MemoMarkdownHelper.resolveRelativePath(from: "work/2027/plan.md", ref: "../summary.md") == "work/summary.md")
    #expect(MemoMarkdownHelper.resolveRelativePath(from: "work/plan.md", ref: "https://example.com") == nil)
    #expect(MemoMarkdownHelper.deriveTitleStem(from: "# 架构重构方案: v2\n正文") == "架构重构方案 v2")

    let diff = MemoMarkdownHelper.lineDiff(old: "a\nb\nc", new: "a\nB\nc\nd")
    #expect(diff.contains { $0.kind == .removed && $0.text == "b" })
    #expect(diff.contains { $0.kind == .added && $0.text == "B" })
    #expect(diff.contains { $0.kind == .added && $0.text == "d" })

    let encoded = MemoDragPayload.encode(isDirectory: false, path: "docs/note.md")
    let decoded = MemoDragPayload.decode(encoded)
    #expect(decoded?.0 == false)
    #expect(decoded?.1 == "docs/note.md")
}

@Test("Shared read-only memo library passes owner on every call and enforces preview-only mode")
@MainActor
func sharedReadOnlyLibraryBehavior() async {
    let backend = MockMemoBackend()
    let shared = MemoSourceItem(
        id: "s-shared",
        name: "团队知识库",
        kind: "local",
        permission: "read",
        sharedBy: .init(id: "u_alice", name: "Alice")
    )
    await backend.seed(
        sources: [shared],
        trees: [
            "s-shared::": MemoTreeResponse(entries: [
                MemoTreeEntry(name: "README.md", directory: false, mtime: 100),
                MemoTreeEntry(name: "cover.png", directory: false, mtime: 200),
            ])
        ],
        files: ["s-shared::README.md": MemoFileResponse(text: "# Team\nRead only", version: "v1")],
        images: ["cover.png": Data([0x89, 0x50, 0x4E, 0x47])]
    )

    let suite = UserDefaults(suiteName: "memo.test.\(UUID().uuidString)")!
    let store = MemoWorkbenchStore(serverProfileId: "srv", backend: backend, defaults: suite)
    await store.loadSources()

    #expect(store.selectedSourceId == "s-shared")
    #expect(store.canWrite == false)
    #expect(store.displayName(for: shared).contains("Alice"))
    #expect(store.displayName(for: shared).contains("只读"))

    await store.openFile("README.md")
    #expect(store.activeFilePath == "README.md")
    #expect(store.effectiveViewMode == .preview)
    store.applyUserEdit("should be ignored")
    #expect(store.editorText == "# Team\nRead only")
    #expect(store.isDirty == false)

    // Opening an image file loads image data instead of failing text read
    await store.openFile("cover.png")
    #expect(store.isImageActive == true)
    #expect(store.activeImageData == Data([0x89, 0x50, 0x4E, 0x47]))

    let owners = await backend.recordedOwners
    #expect(owners["tree"] == ["u_alice"])
    #expect(owners["read"] == ["u_alice"])
    #expect(owners["image"] == ["u_alice"])
}

@Test("Unborn new note derives title, resolves filename collision, and handles 409 conflict merge")
@MainActor
func unbornNoteAndConflictFlow() async {
    let backend = MockMemoBackend()
    let local = MemoSourceItem(id: "local-1", name: "我的笔记", kind: "local")
    await backend.seed(
        sources: [local],
        trees: ["local-1::": MemoTreeResponse(entries: [MemoTreeEntry(name: "架构设计.md", directory: false)])],
        files: ["架构设计.md": MemoFileResponse(text: "# 架构设计\n已存在", version: "v1")]
    )

    let suite = UserDefaults(suiteName: "memo.test.\(UUID().uuidString)")!
    let store = MemoWorkbenchStore(serverProfileId: "srv", backend: backend, defaults: suite, autoSaveDelayMs: 50_000)
    await store.loadSources()

    // Unborn blank note -> derives stem "架构设计" -> collides -> disambiguates to "架构设计 (2).md"
    await store.startNewNote()
    #expect(store.isUnbornNote == true)
    store.applyUserEdit("# 架构设计\n新的内容")
    await store.saveNow()

    #expect(store.isUnbornNote == false)
    #expect(store.activeFilePath == "架构设计 (2).md")
    #expect(store.isDirty == false)
    #expect(store.saveState == .saved)

    // Simulate remote conflict on next save
    await backend.setConflict(path: "架构设计 (2).md", remoteText: "# 架构设计\n远端改了", remoteVersion: "v-remote")
    store.applyUserEdit("# 架构设计\n本地也改了")
    await store.saveNow()

    #expect(store.conflict != nil)
    #expect(store.conflict?.remoteText == "# 架构设计\n远端改了")
    #expect(store.conflict?.remoteVersion == "v-remote")

    // Merge and save using remoteVersion
    await store.resolveConflictApplyMerged("# 架构设计\n合并后的正文")
    #expect(store.conflict == nil)
    #expect(store.isDirty == false)
    #expect(store.editorText == "# 架构设计\n合并后的正文")
}

@Test("Tree pagination, favorites relocation on move, and trash restore work end-to-end")
@MainActor
func treePaginationStarsAndTrash() async {
    let backend = MockMemoBackend()
    let local = MemoSourceItem(id: "local-1", name: "我的笔记", kind: "local")
    await backend.seed(
        sources: [local],
        trees: [
            "local-1::": MemoTreeResponse(
                entries: [MemoTreeEntry(name: "docs", directory: true), MemoTreeEntry(name: "a.md", directory: false)],
                next: "page2"
            ),
            "local-1::#page2": MemoTreeResponse(
                entries: [MemoTreeEntry(name: "b.md", directory: false)],
                next: nil
            ),
            "local-1::.agent-loft-trash": MemoTreeResponse(
                entries: [MemoTreeEntry(name: "00000000-0000-0000-0000-000000000001", directory: true)]
            ),
            "local-1::.agent-loft-trash/00000000-0000-0000-0000-000000000001": MemoTreeResponse(
                entries: [MemoTreeEntry(name: "b.md", directory: false, mtime: 500)]
            ),
        ],
        files: [
            "a.md": MemoFileResponse(text: "# A", version: "v1"),
            "b.md": MemoFileResponse(text: "# B", version: "v1"),
        ],
        prefs: ["local-1": MemoPrefsDTO(stars: ["a.md"], recent: ["a.md"])]
    )

    let suite = UserDefaults(suiteName: "memo.test.\(UUID().uuidString)")!
    let store = MemoWorkbenchStore(serverProfileId: "srv", backend: backend, defaults: suite)
    await store.loadSources()

    #expect(store.sortedEntries(in: "").map(\.name) == ["docs", "a.md"])
    #expect(store.treeCache[""]?.nextCursor == "page2")

    // Load next page
    await store.loadFolder("", appendCursor: "page2")
    #expect(store.sortedEntries(in: "").map(\.name) == ["docs", "a.md", "b.md"])
    #expect(store.treeCache[""]?.nextCursor == nil)

    // Move starred file a.md into docs/ -> star & activeFilePath relocate cleanly
    await store.openFile("a.md")
    await store.moveItem(from: "a.md", isDirectory: false, toDir: "docs")
    #expect(store.activeFilePath == "docs/a.md")
    #expect(store.stars.contains("docs/a.md"))
    #expect(!store.stars.contains("a.md"))

    // Trash & restore flow
    await store.trashFile("b.md")
    await store.loadTrash()
    #expect(store.trashItems.count == 1)
    #expect(store.trashItems.first?.originalPath == "b.md")
    await store.restoreFromTrash(store.trashItems[0])
    #expect(store.trashItems.isEmpty)
}
