import Foundation
import LoftKit
import Testing
@testable import AgentLoftMac

// MARK: - Mock Backends

@MainActor
private final class MockTasksBackend: TasksWorkbenchBackend {
    var tasks: [ScheduledTaskItem] = []
    var tz: String = "Asia/Shanghai"
    var channels = TaskPushChannelsDTO(
        feishu: [TaskPushFeishuBotDTO(id: "bot-1", name: "飞书小助手")],
        weixin: true
    )
    var memoryOverview = MemoryOverviewResponse(enabled: true, about: "喜欢简洁的原生 UI", items: [], pending: 0)
    var nextError: Error? = nil
    var lastCreatePayload: [String: SettingValue]? = nil
    var lastUpdatePayload: (String, [String: SettingValue])? = nil
    var deletedTaskIds: [String] = []
    var deletedMemoryIds: [String] = []

    func listTasks() async throws -> TasksListResponse {
        if let err = nextError { nextError = nil; throw err }
        return TasksListResponse(tasks: tasks, tz: tz, now: 1_700_000_000_000, channels: channels)
    }

    func createTask(payload: [String: SettingValue]) async throws -> ScheduledTaskItem {
        if let err = nextError { nextError = nil; throw err }
        lastCreatePayload = payload
        let title = payload["title"]?.string ?? "新建任务"
        let prompt = payload["prompt"]?.string ?? ""
        let created = ScheduledTaskItem(id: "t-new", title: title, prompt: prompt, enabled: true, summary: "每天 09:00")
        tasks.insert(created, at: 0)
        return created
    }

    func updateTask(id: String, payload: [String: SettingValue]) async throws -> ScheduledTaskItem {
        if let err = nextError { nextError = nil; throw err }
        lastUpdatePayload = (id, payload)
        let title = payload["title"]?.string ?? "已更新"
        let prompt = payload["prompt"]?.string ?? ""
        let updated = ScheduledTaskItem(id: id, title: title, prompt: prompt, enabled: true, summary: "每周一 09:00")
        if let idx = tasks.firstIndex(where: { $0.id == id }) { tasks[idx] = updated }
        return updated
    }

    func setTaskEnabled(id: String, enabled: Bool) async throws -> ScheduledTaskItem {
        if let err = nextError { nextError = nil; throw err }
        let existing = tasks.first { $0.id == id }
        let updated = ScheduledTaskItem(
            id: id,
            title: existing?.title ?? id,
            prompt: existing?.prompt,
            enabled: enabled
        )
        if let idx = tasks.firstIndex(where: { $0.id == id }) { tasks[idx] = updated }
        return updated
    }

    func runTaskNow(id: String) async throws -> ScheduledTaskItem {
        if let err = nextError { nextError = nil; throw err }
        let existing = tasks.first { $0.id == id }
        let updated = ScheduledTaskItem(
            id: id,
            title: existing?.title ?? id,
            prompt: existing?.prompt,
            enabled: existing?.enabled ?? true,
            running: true
        )
        if let idx = tasks.firstIndex(where: { $0.id == id }) { tasks[idx] = updated }
        return updated
    }

    func deleteTask(id: String) async throws {
        if let err = nextError { nextError = nil; throw err }
        deletedTaskIds.append(id)
        tasks.removeAll { $0.id == id }
    }

    func fetchMemoryOverview() async throws -> MemoryOverviewResponse {
        if let err = nextError { nextError = nil; throw err }
        return memoryOverview
    }

    func addMemoryItem(text: String, tier: String) async throws {
        if let err = nextError { nextError = nil; throw err }
        var items = memoryOverview.items ?? []
        items.append(MemoryItemDTO(id: "m-\(items.count + 1)", text: text, kind: "fact", tier: tier))
        memoryOverview = MemoryOverviewResponse(enabled: true, about: memoryOverview.about, items: items, pending: 0)
    }

    func deleteMemoryItem(id: String) async throws {
        if let err = nextError { nextError = nil; throw err }
        deletedMemoryIds.append(id)
        let items = (memoryOverview.items ?? []).filter { $0.id != id }
        memoryOverview = MemoryOverviewResponse(enabled: true, about: memoryOverview.about, items: items, pending: 0)
    }
}

@MainActor
private final class MockLibraryBackend: LibraryWorkbenchBackend {
    var pages: [(files: [LibraryFileDTO], more: Bool, summary: LibrarySummaryDTO)] = []
    var fetchCalls: [(kind: String?, query: String, beforeAt: Int64?, beforeId: String?)] = []
    var deleteSummary: LibrarySummaryDTO? = nil
    var downloadCalls: [String] = []
    var downloadDataByPath: [String: Data] = [:]
    var nextError: Error? = nil

    func fetchLibrary(kind: String?, query: String, beforeAt: Int64?, beforeId: String?) async throws -> LibraryListResponse {
        if let err = nextError { nextError = nil; throw err }
        fetchCalls.append((kind, query, beforeAt, beforeId))
        let idx = min(fetchCalls.count - 1, max(0, pages.count - 1))
        guard pages.indices.contains(idx) else {
            return LibraryListResponse(files: [], more: false, summary: LibrarySummaryDTO(count: 0, size: 0))
        }
        let page = pages[idx]
        return LibraryListResponse(files: page.files, more: page.more, summary: page.summary)
    }

    func deleteFiles(ids: [String]) async throws -> LibraryDeleteResponse {
        if let err = nextError { nextError = nil; throw err }
        return LibraryDeleteResponse(deleted: ids.count, summary: deleteSummary)
    }

    func downloadFileData(path: String) async throws -> Data {
        if let err = nextError { nextError = nil; throw err }
        downloadCalls.append(path)
        return downloadDataByPath[path] ?? Data("stub".utf8)
    }
}

private enum MockFailure: LocalizedError {
    case conflict(String)
    var errorDescription: String? {
        switch self { case .conflict(let msg): return msg }
    }
}

// MARK: - Tests

@Suite("Tasks & Library Workbench Tests")
struct TasksLibraryTests {
    @Test("LibrarySummaryDTO decodes server size field instead of always 0 B")
    func librarySummaryDecodingRegression() throws {
        let json = """
        {
            "files": [],
            "more": false,
            "summary": { "count": 42, "size": 10485760 }
        }
        """.data(using: .utf8)!
        let decoded = try JSONDecoder().decode(LibraryListResponse.self, from: json)
        #expect(decoded.summary?.totalCount == 42)
        #expect(decoded.summary?.totalBytes == 10_485_760)

        let deleteJson = """
        {
            "deleted": 2,
            "summary": { "count": 40, "size": 8388608 }
        }
        """.data(using: .utf8)!
        let deleteDecoded = try JSONDecoder().decode(LibraryDeleteResponse.self, from: deleteJson)
        #expect(deleteDecoded.deleted == 2)
        #expect(deleteDecoded.summary?.totalCount == 40)
        #expect(deleteDecoded.summary?.totalBytes == 8_388_608)
    }

    @Test("ScheduledTaskItem decodes full TaskView JSON including runs and channels")
    func scheduledTaskFullDecoding() throws {
        let json = """
        {
            "tasks": [{
                "id": "task_1",
                "title": "每日巡检",
                "prompt": "检查服务状态",
                "enabled": true,
                "schedule": { "kind": "weekly", "days": [1, 3, 5], "time": "09:00", "times": ["09:00", "18:00"] },
                "summary": "每周一、三、五 09:00、18:00",
                "running": false,
                "nextRunAt": 1767315600000,
                "notify": "smart",
                "push": ["web", "feishu"],
                "feishuBot": "bot_a",
                "target": { "kind": "conv", "key": "c_1" },
                "convKey": "c_1",
                "convTitle": "运维频道",
                "convPermission": "edit",
                "freshContext": true,
                "goalCondition": "所有节点恢复",
                "goalStatus": "active",
                "runs": [{
                    "id": "r_1",
                    "at": 1767229200000,
                    "status": "notified",
                    "preview": "发现 1 个节点延迟升高",
                    "convKey": "c_1"
                }]
            }],
            "tz": "Asia/Shanghai",
            "now": 1767230000000,
            "channels": {
                "feishu": [{ "id": "bot_a", "name": "运维机器人" }],
                "weixin": true
            }
        }
        """.data(using: .utf8)!
        let decoded = try JSONDecoder().decode(TasksListResponse.self, from: json)
        #expect(decoded.tz == "Asia/Shanghai")
        #expect(decoded.channels?.feishuBots.count == 1)
        #expect(decoded.channels?.hasWeixin == true)
        let task = try #require(decoded.tasks.first)
        #expect(task.summary == "每周一、三、五 09:00、18:00")
        #expect(task.effectivePush == ["web", "feishu"])
        #expect(task.target?.kind == "conv")
        #expect(task.convTitle == "运维频道")
        #expect(task.runs?.count == 1)
        #expect(task.runs?.first?.status == "notified")
    }

    @Test("TaskEditorDraft validates 15-min spacing, weekdays, cron, and builds payloads")
    func taskDraftValidationAndPayload() {
        var draft = TaskEditorDraft()
        draft.title = "测试巡检"
        draft.prompt = "检查磁盘"
        draft.scheduleKind = .daily
        draft.times = ["09:00", "09:10"]
        #expect(draft.validate() != nil) // < 15 min

        // Wrap-around midnight spacing (< 15 min between 23:55 and 00:05)
        draft.times = ["23:55", "00:05"]
        #expect(draft.validate() != nil)

        draft.times = ["18:00", "09:00"]
        #expect(draft.validate() == nil)
        let dailyPayload = draft.buildPayload()
        let schedule = dailyPayload["schedule"]?.object ?? [:]
        #expect(schedule["kind"]?.string == "daily")
        #expect(schedule["time"]?.string == "09:00")
        #expect(schedule["times"]?.array.compactMap(\.string) == ["09:00", "18:00"])

        // Weekday toggling auto-switches kind
        draft.weekDays = Set(1...7)
        draft.toggleWeekDay(6)
        draft.toggleWeekDay(7)
        #expect(draft.scheduleKind == .weekdays)
        draft.toggleWeekDay(5)
        #expect(draft.scheduleKind == .weekly)
        draft.weekDays = []
        #expect(draft.validate() != nil)

        // Cron validation
        draft.scheduleKind = .cron
        draft.cronExpr = "0 9 *"
        #expect(draft.validate() != nil)
        draft.cronExpr = "0 9 * * 1-5"
        #expect(draft.validate() == nil)

        // Target conv validation
        draft.targetKind = "conv"
        draft.targetConvKey = ""
        #expect(draft.validate() != nil)
        draft.targetConvKey = "conv_123"
        #expect(draft.validate() == nil)
    }

    @Test("TasksWorkbenchStore filters, creates, and surfaces errors instead of swallowing")
    @MainActor
    func tasksWorkbenchStoreLifecycle() async {
        let backend = MockTasksBackend()
        backend.tasks = [
            ScheduledTaskItem(id: "t1", title: "早报", prompt: "收集新闻", enabled: true, running: false),
            ScheduledTaskItem(id: "t2", title: "巡检", prompt: "检查磁盘", enabled: true, running: true),
            ScheduledTaskItem(id: "t3", title: "备份", prompt: "归档日志", enabled: false, running: false),
        ]
        let store = TasksWorkbenchStore(backend: backend)
        await store.loadTasks()

        #expect(store.tasks.count == 3)
        #expect(store.count(for: .enabled) == 2)
        #expect(store.count(for: .running) == 1)
        #expect(store.count(for: .paused) == 1)

        store.filter = .running
        #expect(store.filteredTasks.map(\.id) == ["t2"])
        store.filter = .all
        store.searchText = "磁盘"
        #expect(store.filteredTasks.map(\.id) == ["t2"])
        store.searchText = ""

        // Run conflict error must be surfaced to errorMessage
        backend.nextError = MockFailure.conflict("任务正在运行中")
        await store.runNow(store.tasks[1])
        #expect(store.errorMessage?.contains("任务正在运行中") == true)

        // Create task succeeds and clears error
        var draft = TaskEditorDraft(preset: TaskStarterPreset.builtIn[0])
        draft.title = "检查版本"
        let created = await store.saveDraft(draft)
        #expect(created == true)
        #expect(store.errorMessage == nil)
        #expect(store.tasks.first?.title == "检查版本")

        // Delete removes task
        await store.deleteTask(store.tasks[0])
        #expect(backend.deletedTaskIds == ["t-new"])
        #expect(store.tasks.count == 3)

        // Memory add, filter, delete
        await store.loadMemory()
        let added = await store.addMemory(text: "偏好深色模式", tier: "core")
        #expect(added == true)
        store.memoryTierFilter = .core
        #expect(store.filteredMemoryItems.count == 1)
        store.memoryTierFilter = .active
        #expect(store.filteredMemoryItems.isEmpty)
        store.memoryTierFilter = .all
        if let item = store.filteredMemoryItems.first {
            await store.deleteMemory(item)
            #expect(backend.deletedMemoryIds == [item.id])
            #expect(store.filteredMemoryItems.isEmpty)
        }
    }

    @Test("LibraryWorkbenchStore handles pagination, batch delete summary updates, and preview classification")
    @MainActor
    func libraryWorkbenchStoreLifecycle() async {
        let backend = MockLibraryBackend()
        let img1 = LibraryFileDTO(
            id: "f1",
            name: "photo.png",
            kind: "image",
            size: 1024,
            source: "agent",
            createdAt: 2000,
            url: "/api/file?path=%2Ftmp%2Fphoto.png",
            conv: LibraryConvRefDTO(key: "c1", title: "设计评审")
        )
        let svgFile = LibraryFileDTO(
            id: "f2",
            name: "diagram.svg",
            kind: "image",
            size: 512,
            createdAt: 1500,
            url: "/api/file?path=%2Ftmp%2Fdiagram.svg",
            conv: LibraryConvRefDTO(key: "c2", title: "旧对话", hidden: true)
        )
        let mdFile = LibraryFileDTO(
            id: "f3",
            name: "notes.md",
            kind: "file",
            size: 2048,
            createdAt: 1000,
            url: "/api/file?path=%2Ftmp%2Fnotes.md"
        )
        backend.pages = [
            ([img1, svgFile], true, LibrarySummaryDTO(count: 3, size: 3584)),
            ([svgFile, mdFile], false, LibrarySummaryDTO(count: 3, size: 3584)),
        ]
        backend.deleteSummary = LibrarySummaryDTO(count: 1, size: 2048)

        let store = LibraryWorkbenchStore(backend: backend, initialLayout: .grid)
        await store.reload()
        #expect(store.files.count == 2)
        #expect(store.totalCount == 3)
        #expect(store.totalBytes == 3584)
        #expect(store.hasMore == true)

        // Classification helpers
        #expect(LibraryWorkbenchStore.isViewableImage(img1) == true)
        #expect(LibraryWorkbenchStore.isViewableImage(svgFile) == false) // SVG not inline image
        #expect(LibraryWorkbenchStore.isTextPreviewable(mdFile) == true)
        #expect(LibraryWorkbenchStore.conversationLabel(for: img1) == "设计评审")
        #expect(LibraryWorkbenchStore.conversationLabel(for: svgFile) == "已删除的对话")
        #expect(LibraryWorkbenchStore.extractFilePath(from: img1.url) == "/tmp/photo.png")

        // Pagination passes cursor and deduplicates overlapping svgFile
        await store.loadMore()
        #expect(backend.fetchCalls.count == 2)
        #expect(backend.fetchCalls[1].beforeAt == 1500)
        #expect(backend.fetchCalls[1].beforeId == "f2")
        #expect(store.files.map(\.id) == ["f1", "f2", "f3"])
        #expect(store.hasMore == false)

        // Thumbnail caching deduplicates repeated requests
        await store.loadThumbnailIfNeeded(for: img1)
        await store.loadThumbnailIfNeeded(for: img1)
        #expect(backend.downloadCalls.count == 1)

        // Multi-select + batch delete updates summary accurately from server response
        store.toggleSelecting()
        store.toggleSelection("f1")
        store.toggleSelection("f2")
        let deleted = await store.deleteFiles(ids: Array(store.selectedIds))
        #expect(deleted == true)
        #expect(store.files.map(\.id) == ["f3"])
        #expect(store.totalCount == 1)
        #expect(store.totalBytes == 2048)
        #expect(store.selecting == false)
    }

    @Test("TaskDisplayHelper formats timestamps in target timezone")
    func taskDisplayHelperTimezone() {
        // 2027-01-02 01:30:00 UTC == 2027-01-02 09:30:00 Asia/Shanghai
        let now = Date(timeIntervalSince1970: 1_798_853_400)
        let sameDayMs = Int64(now.timeIntervalSince1970 * 1000)
        let formatted = TaskDisplayHelper.whenText(ms: sameDayMs, timeZoneId: "Asia/Shanghai", now: now)
        #expect(formatted == "今天 09:30")
    }

    @Test("TasksListResponse decodes backend ExpertBadge objects and legacy string convExpert payloads")
    func tasksListResponseDecodesConvExpertObject() throws {
        let json = #"""
        {
          "tz": "Asia/Shanghai",
          "now": 1798881200000,
          "channels": { "feishu": [{ "id": "f1", "name": "助手" }], "weixin": true },
          "tasks": [
            {
              "id": "t_1",
              "owner": "u1",
              "title": "每日巡检",
              "prompt": "检查服务状态",
              "schedule": { "kind": "daily", "time": "09:00", "times": ["09:00"] },
              "summary": "每天 09:00",
              "notify": "smart",
              "target": { "kind": "conv", "key": "conv_1" },
              "agent": "codex",
              "enabled": true,
              "running": false,
              "convKey": "conv_1",
              "convTitle": "运维对话",
              "convPermission": "edit",
              "convPermissionMax": "full",
              "convExpert": { "id": "codex", "name": "Codex", "builtin": true, "engine": "codex" },
              "convCwd": "/workspace",
              "runs": []
            },
            {
              "id": "t_2",
              "title": "兼容旧字符串",
              "convExpert": "claude"
            }
          ]
        }
        """#
        let decoded = try JSONDecoder().decode(TasksListResponse.self, from: Data(json.utf8))
        #expect(decoded.tasks.count == 2)
        #expect(decoded.tasks[0].convExpert == "codex")
        #expect(decoded.tasks[1].convExpert == "claude")
    }
}
