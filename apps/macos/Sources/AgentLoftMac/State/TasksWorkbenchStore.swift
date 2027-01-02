import Foundation
import LoftKit
import Observation

// MARK: - Backend Abstraction

@MainActor
protocol TasksWorkbenchBackend: AnyObject {
    func listTasks() async throws -> TasksListResponse
    func createTask(payload: [String: SettingValue]) async throws -> ScheduledTaskItem
    func updateTask(id: String, payload: [String: SettingValue]) async throws -> ScheduledTaskItem
    func setTaskEnabled(id: String, enabled: Bool) async throws -> ScheduledTaskItem
    func runTaskNow(id: String) async throws -> ScheduledTaskItem
    func deleteTask(id: String) async throws
    func fetchMemoryOverview() async throws -> MemoryOverviewResponse
    func addMemoryItem(text: String, tier: String) async throws
    func deleteMemoryItem(id: String) async throws
}

@MainActor
final class LiveTasksWorkbenchBackend: TasksWorkbenchBackend {
    private let resolveAPI: @MainActor () -> LoftAPIClient?

    init(resolveAPI: @escaping @MainActor () -> LoftAPIClient?) {
        self.resolveAPI = resolveAPI
    }

    private func api() throws -> LoftAPIClient {
        guard let client = resolveAPI() else { throw LoftAPIError.missingCredentials }
        return client
    }

    func listTasks() async throws -> TasksListResponse {
        try await api().listTasks()
    }

    func createTask(payload: [String: SettingValue]) async throws -> ScheduledTaskItem {
        try await api().createTask(payload: payload)
    }

    func updateTask(id: String, payload: [String: SettingValue]) async throws -> ScheduledTaskItem {
        try await api().updateTask(id: id, payload: payload)
    }

    func setTaskEnabled(id: String, enabled: Bool) async throws -> ScheduledTaskItem {
        try await api().setTaskEnabledItem(id: id, enabled: enabled)
    }

    func runTaskNow(id: String) async throws -> ScheduledTaskItem {
        try await api().runTaskNowItem(id: id)
    }

    func deleteTask(id: String) async throws {
        try await api().deleteTask(id: id)
    }

    func fetchMemoryOverview() async throws -> MemoryOverviewResponse {
        try await api().fetchMemoryOverview()
    }

    func addMemoryItem(text: String, tier: String) async throws {
        try await api().addMemoryItem(text: text, tier: tier)
    }

    func deleteMemoryItem(id: String) async throws {
        try await api().deleteMemoryItem(id: id)
    }
}

// MARK: - Schedule Kind, Filters & Presets

enum TaskScheduleKind: String, CaseIterable, Identifiable, Sendable {
    case once
    case daily
    case weekdays
    case weekly
    case monthly
    case hourly
    case cron

    var id: String { rawValue }

    var label: String {
        switch self {
        case .once: return "只跑一次"
        case .daily: return "每天"
        case .weekdays: return "工作日（周一至周五）"
        case .weekly: return "每周"
        case .monthly: return "每月"
        case .hourly: return "每隔几小时"
        case .cron: return "高级（Cron）"
        }
    }

    var usesMultiTimes: Bool {
        switch self {
        case .daily, .weekdays, .weekly, .monthly: return true
        case .once, .hourly, .cron: return false
        }
    }
}

enum TaskFilter: String, CaseIterable, Identifiable, Sendable {
    case all = "全部"
    case enabled = "已启用"
    case running = "运行中"
    case paused = "已暂停"

    var id: String { rawValue }
}

enum MemoryTierFilter: String, CaseIterable, Identifiable, Sendable {
    case all = "全部"
    case core = "核心"
    case active = "活跃"

    var id: String { rawValue }
}

struct TaskStarterPreset: Identifiable, Hashable, Sendable {
    let id: String
    let title: String
    let summaryHint: String
    let prompt: String
    let scheduleKind: TaskScheduleKind
    let times: [String]
    let weekDays: Set<Int>
    let notify: String

    static let builtIn: [TaskStarterPreset] = [
        TaskStarterPreset(
            id: "check-update",
            title: "检查 agent-loft 更新",
            summaryHint: "每天 10:00 · 有需要才提醒",
            prompt: "检查 agent-loft 是否有新的可用版本或重要更新；如果没有新版本就静默，有更新时简短列出改动要点。",
            scheduleKind: .daily,
            times: ["10:00"],
            weekDays: Set(1...7),
            notify: "smart"
        ),
        TaskStarterPreset(
            id: "tech-brief",
            title: "科技新闻早报",
            summaryHint: "工作日 08:30 · 每次都提醒",
            prompt: "整理今天值得关注的 5 条科技与 AI 进展，每条一句要点并附上来源。",
            scheduleKind: .weekdays,
            times: ["08:30"],
            weekDays: Set(1...5),
            notify: "always"
        ),
        TaskStarterPreset(
            id: "eod-diff",
            title: "下班前看看改了什么",
            summaryHint: "工作日 18:00 · 有需要才提醒",
            prompt: "检查当前工作区的 git 状态和今日改动，如果有未提交或需要收尾的事项，简短提醒我；如果干净就静默。",
            scheduleKind: .weekdays,
            times: ["18:00"],
            weekDays: Set(1...5),
            notify: "smart"
        ),
    ]
}

// MARK: - Task Editor Draft

struct TaskEditorDraft: Sendable, Equatable {
    static let minimumMinutesGap = 15
    static let maxDailyTimes = 24
    static let hourlyChoices = [1, 2, 3, 4, 6, 8, 12]

    var editingId: String? = nil
    var title: String = ""
    var prompt: String = ""
    var scheduleKind: TaskScheduleKind = .daily
    var onceDate: Date = TaskEditorDraft.defaultOnceDate()
    var times: [String] = ["09:00"]
    var weekDays: Set<Int> = Set(1...7)
    var monthDay: Int = 1
    var hourlyEvery: Int = 2
    var hourlyMinute: Int = 0
    var cronExpr: String = "0 9 * * *"

    var notify: String = "smart" // "smart" | "always"
    var pushChannels: Set<String> = ["web"]
    var feishuBot: String = ""

    var targetKind: String = "dedicated" // "dedicated" | "conv"
    var targetConvKey: String = ""
    var expert: String = ""
    var cwd: String = ""
    var permission: String = "" // "" | "ask" | "edit" | "full"
    var freshContext: Bool = false

    var goalCondition: String = ""
    var botId: String? = nil

    var isEditing: Bool { editingId != nil }

    static func defaultOnceDate(now: Date = Date()) -> Date {
        let next = now.addingTimeInterval(3600)
        let mins = ceil(next.timeIntervalSince1970 / 300.0) * 300.0
        return Date(timeIntervalSince1970: mins)
    }

    init() {}

    init(preset: TaskStarterPreset) {
        self.title = preset.title
        self.prompt = preset.prompt
        self.scheduleKind = preset.scheduleKind
        self.times = preset.times
        self.weekDays = preset.weekDays
        self.notify = preset.notify
    }

    init(task: ScheduledTaskItem) {
        self.editingId = task.id
        self.title = task.title ?? task.name ?? ""
        self.prompt = task.prompt ?? ""
        self.notify = task.notify ?? "smart"
        self.pushChannels = Set(task.effectivePush)
        self.feishuBot = task.feishuBot ?? ""
        self.targetKind = task.target?.kind == "conv" ? "conv" : "dedicated"
        self.targetConvKey = task.target?.key ?? ""
        self.expert = task.expert ?? ""
        self.cwd = task.cwd ?? ""
        self.permission = task.permission ?? ""
        self.freshContext = task.freshContext ?? false
        self.goalCondition = task.goalCondition ?? ""
        self.botId = task.botId

        if let sched = task.schedule, let kind = TaskScheduleKind(rawValue: sched.kind) {
            self.scheduleKind = kind
            switch kind {
            case .once:
                if let at = sched.at {
                    self.onceDate = Date(timeIntervalSince1970: Double(at) / 1000.0)
                }
            case .daily:
                self.times = Self.extractTimes(from: sched)
                self.weekDays = Set(1...7)
            case .weekdays:
                self.times = Self.extractTimes(from: sched)
                self.weekDays = Set(1...5)
            case .weekly:
                self.times = Self.extractTimes(from: sched)
                self.weekDays = Set(sched.days ?? [1, 3, 5])
            case .monthly:
                self.times = Self.extractTimes(from: sched)
                self.monthDay = min(31, max(1, sched.day ?? 1))
            case .hourly:
                let every = sched.every ?? 2
                self.hourlyEvery = Self.hourlyChoices.contains(every) ? every : 2
                self.hourlyMinute = min(59, max(0, sched.minute ?? 0))
            case .cron:
                self.cronExpr = sched.expr ?? "0 9 * * *"
            }
        }
    }

    private static func extractTimes(from sched: TaskScheduleDTO) -> [String] {
        if let list = sched.times, !list.isEmpty { return list }
        if let single = sched.time, !single.isEmpty { return [single] }
        return ["09:00"]
    }

    mutating func toggleWeekDay(_ day: Int) {
        if weekDays.contains(day) {
            weekDays.remove(day)
        } else {
            weekDays.insert(day)
        }
        if scheduleKind == .daily || scheduleKind == .weekdays || scheduleKind == .weekly {
            if weekDays == Set(1...7) {
                scheduleKind = .daily
            } else if weekDays == Set(1...5) {
                scheduleKind = .weekdays
            } else {
                scheduleKind = .weekly
            }
        }
    }

    mutating func addTimeSlot() {
        guard times.count < Self.maxDailyTimes else { return }
        let existing = Set(times.compactMap(Self.parseMinutes))
        let base = existing.max() ?? (9 * 60)
        // Pick next slot at least +60m (or +15m) away
        for step in [60, 30, 15] {
            for offset in stride(from: step, to: 1440, by: step) {
                let candidate = (base + offset) % 1440
                let tooClose = existing.contains { m in
                    let diff = abs(m - candidate)
                    return min(diff, 1440 - diff) < Self.minimumMinutesGap
                }
                if !tooClose {
                    times.append(Self.formatMinutes(candidate))
                    return
                }
            }
        }
        times.append("18:00")
    }

    mutating func removeTimeSlot(at index: Int) {
        guard times.count > 1, times.indices.contains(index) else { return }
        times.remove(at: index)
    }

    static func parseMinutes(_ raw: String) -> Int? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let parts = trimmed.split(separator: ":")
        guard parts.count == 2,
              let h = Int(parts[0]), let m = Int(parts[1]),
              (0...23).contains(h), (0...59).contains(m) else { return nil }
        return h * 60 + m
    }

    static func formatMinutes(_ minutes: Int) -> String {
        let normalized = ((minutes % 1440) + 1440) % 1440
        return String(format: "%02d:%02d", normalized / 60, normalized % 60)
    }

    func normalizedTimes() -> [String]? {
        var parsed: [Int] = []
        for raw in times {
            guard let m = Self.parseMinutes(raw) else { return nil }
            parsed.append(m)
        }
        let sorted = Array(Set(parsed)).sorted()
        guard !sorted.isEmpty, sorted.count <= Self.maxDailyTimes else { return nil }
        return sorted.map(Self.formatMinutes)
    }

    func validate(now: Date = Date()) -> String? {
        let trimmedPrompt = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmedPrompt.isEmpty { return "请填写任务指令（Prompt）" }
        if trimmedPrompt.count > 4000 { return "任务指令不能超过 4000 字" }
        if title.trimmingCharacters(in: .whitespacesAndNewlines).count > 60 { return "任务标题不能超过 60 字" }

        switch scheduleKind {
        case .once:
            if !isEditing && onceDate <= now {
                return "一次性任务的执行时间必须在当前时间之后"
            }
        case .daily, .weekdays, .weekly, .monthly:
            guard let clean = normalizedTimes() else {
                return "请填写有效的执行时间（格式 HH:MM）"
            }
            let mins = clean.compactMap(Self.parseMinutes)
            if mins.count > 1 {
                for i in 1..<mins.count {
                    if mins[i] - mins[i - 1] < Self.minimumMinutesGap {
                        return "同一天内的两个执行时间至少间隔 \(Self.minimumMinutesGap) 分钟"
                    }
                }
                if let first = mins.first, let last = mins.last, (1440 - last + first) < Self.minimumMinutesGap {
                    return "跨午夜的相邻执行时间至少间隔 \(Self.minimumMinutesGap) 分钟"
                }
            }
            if scheduleKind == .weekly && weekDays.isEmpty {
                return "请至少选择一天（周一至周日）"
            }
            if scheduleKind == .monthly && !(1...31).contains(monthDay) {
                return "每月日期需在 1 到 31 之间"
            }
        case .hourly:
            if !Self.hourlyChoices.contains(hourlyEvery) { return "小时步长无效" }
            if !(0...59).contains(hourlyMinute) { return "分钟需在 0 到 59 之间" }
        case .cron:
            let fields = cronExpr.trimmingCharacters(in: .whitespacesAndNewlines)
                .split(whereSeparator: { $0.isWhitespace })
            if fields.count != 5 {
                return "Cron 表达式需要标准 5 段（分 时 日 月 周），例如 0 9 * * 1-5"
            }
        }

        if targetKind == "conv" && targetConvKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return "请选择要投递的目标对话"
        }

        return nil
    }

    func buildPayload() -> [String: SettingValue] {
        var scheduleObj: [String: SettingValue] = ["kind": .string(scheduleKind.rawValue)]
        switch scheduleKind {
        case .once:
            let ms = Int64(onceDate.timeIntervalSince1970 * 1000.0)
            scheduleObj["at"] = .number(Double(ms))
        case .daily, .weekdays:
            let clean = normalizedTimes() ?? ["09:00"]
            scheduleObj["time"] = .string(clean[0])
            if clean.count > 1 {
                scheduleObj["times"] = .array(clean.map { .string($0) })
            }
        case .weekly:
            let clean = normalizedTimes() ?? ["09:00"]
            scheduleObj["time"] = .string(clean[0])
            if clean.count > 1 {
                scheduleObj["times"] = .array(clean.map { .string($0) })
            }
            scheduleObj["days"] = .array(weekDays.sorted().map { .number(Double($0)) })
        case .monthly:
            let clean = normalizedTimes() ?? ["09:00"]
            scheduleObj["time"] = .string(clean[0])
            if clean.count > 1 {
                scheduleObj["times"] = .array(clean.map { .string($0) })
            }
            scheduleObj["day"] = .number(Double(monthDay))
        case .hourly:
            scheduleObj["every"] = .number(Double(hourlyEvery))
            scheduleObj["minute"] = .number(Double(hourlyMinute))
        case .cron:
            scheduleObj["expr"] = .string(cronExpr.trimmingCharacters(in: .whitespacesAndNewlines))
        }

        let orderedPush = ["web", "feishu", "weixin"].filter { pushChannels.contains($0) }
        var targetObj: [String: SettingValue] = ["kind": .string(targetKind == "conv" ? "conv" : "dedicated")]
        if targetKind == "conv" {
            targetObj["key"] = .string(targetConvKey)
        }

        var payload: [String: SettingValue] = [
            "title": .string(title.trimmingCharacters(in: .whitespacesAndNewlines)),
            "prompt": .string(prompt.trimmingCharacters(in: .whitespacesAndNewlines)),
            "schedule": .object(scheduleObj),
            "notify": .string(notify == "always" ? "always" : "smart"),
            "push": .array(orderedPush.map { .string($0) }),
            "target": .object(targetObj),
            "freshContext": .bool(freshContext),
        ]

        if orderedPush.contains("feishu"), !feishuBot.isEmpty {
            payload["feishuBot"] = .string(feishuBot)
        } else {
            payload["feishuBot"] = .string("")
        }

        if targetKind == "dedicated" {
            if !expert.isEmpty { payload["expert"] = .string(expert) }
            if !cwd.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                payload["cwd"] = .string(cwd.trimmingCharacters(in: .whitespacesAndNewlines))
            }
            if !permission.isEmpty { payload["permission"] = .string(permission) }
        }

        let trimmedGoal = goalCondition.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmedGoal.isEmpty || isEditing {
            payload["goalCondition"] = .string(trimmedGoal)
        }

        if let botId, !botId.isEmpty {
            payload["botId"] = .string(botId)
        }

        return payload
    }
}

// MARK: - Formatting Helpers

enum TaskDisplayHelper {
    static func whenText(ms: Int64, timeZoneId: String?, now: Date = Date()) -> String {
        let tz = timeZoneId.flatMap { TimeZone(identifier: $0) } ?? .current
        let date = Date(timeIntervalSince1970: Double(ms) / 1000.0)
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = tz

        let timeFmt = DateFormatter()
        timeFmt.calendar = cal
        timeFmt.timeZone = tz
        timeFmt.dateFormat = "HH:mm"
        let hm = timeFmt.string(from: date)

        if cal.isDate(date, inSameDayAs: now) { return "今天 \(hm)" }
        if let tomorrow = cal.date(byAdding: .day, value: 1, to: now), cal.isDate(date, inSameDayAs: tomorrow) {
            return "明天 \(hm)"
        }
        if let yesterday = cal.date(byAdding: .day, value: -1, to: now), cal.isDate(date, inSameDayAs: yesterday) {
            return "昨天 \(hm)"
        }

        let sameYear = cal.component(.year, from: date) == cal.component(.year, from: now)
        let fullFmt = DateFormatter()
        fullFmt.calendar = cal
        fullFmt.timeZone = tz
        fullFmt.dateFormat = sameYear ? "M月d日 HH:mm" : "yyyy/M/d HH:mm"
        return fullFmt.string(from: date)
    }

    static func statusLabel(_ status: String) -> String {
        switch status {
        case "running": return "运行中"
        case "notified": return "已提醒"
        case "silent": return "无需提醒"
        case "error": return "出错"
        case "skipped": return "跳过"
        case "interrupted": return "中断"
        default: return status
        }
    }

    static func pushSummary(_ channels: [String]) -> String {
        if channels.isEmpty { return "不推送" }
        let names = channels.map { ch -> String in
            switch ch {
            case "web": return "Web"
            case "feishu": return "飞书"
            case "weixin": return "微信"
            default: return ch
            }
        }
        return "推送到 " + names.joined(separator: "、")
    }

    static func permissionLabel(_ perm: String) -> String {
        switch perm {
        case "ask": return "询问"
        case "edit": return "可编辑"
        case "full": return "完全允许"
        default: return perm
        }
    }

    static func stateSummary(for task: ScheduledTaskItem, timeZoneId: String?, now: Date = Date()) -> String {
        if task.running == true { return "运行中" }
        if task.goalStatus == "achieved" { return "目标已达成" }
        if task.enabled == true, let next = task.nextRunAt {
            return "下次 \(whenText(ms: next, timeZoneId: timeZoneId, now: now))"
        }
        if task.isOnceCompleted { return "已完成" }
        return "已暂停"
    }
}

// MARK: - Observable Store

@MainActor
@Observable
final class TasksWorkbenchStore {
    private let backend: any TasksWorkbenchBackend
    @ObservationIgnored private var noticeTask: Task<Void, Never>?

    var tasks: [ScheduledTaskItem] = []
    var timeZone: String = TimeZone.current.identifier
    var channels: TaskPushChannelsDTO = TaskPushChannelsDTO()
    var filter: TaskFilter = .all
    var searchText: String = ""
    var loading: Bool = false
    var saving: Bool = false
    var busyTaskIds: Set<String> = []

    var memoryOverview: MemoryOverviewResponse? = nil
    var memoryLoading: Bool = false
    var memorySearch: String = ""
    var memoryTierFilter: MemoryTierFilter = .all

    var errorMessage: String? = nil
    var noticeMessage: String? = nil

    init(backend: any TasksWorkbenchBackend) {
        self.backend = backend
    }

    deinit {
        noticeTask?.cancel()
    }

    // MARK: - Computed Views

    var filteredTasks: [ScheduledTaskItem] {
        let query = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return tasks.filter { task in
            switch filter {
            case .all: break
            case .enabled: guard task.enabled ?? true else { return false }
            case .paused: guard !(task.enabled ?? true) else { return false }
            case .running: guard task.running == true else { return false }
            }
            guard !query.isEmpty else { return true }
            let fields = [
                task.displayTitle,
                task.prompt ?? "",
                task.summary ?? "",
                task.convTitle ?? "",
                task.goalCondition ?? "",
            ]
            return fields.contains { $0.lowercased().contains(query) }
        }
    }

    func count(for filter: TaskFilter) -> Int {
        switch filter {
        case .all: return tasks.count
        case .enabled: return tasks.filter { $0.enabled ?? true }.count
        case .paused: return tasks.filter { !($0.enabled ?? true) }.count
        case .running: return tasks.filter { $0.running == true }.count
        }
    }

    var filteredMemoryItems: [MemoryItemDTO] {
        let items = memoryOverview?.items ?? []
        let query = memorySearch.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return items.filter { item in
            switch memoryTierFilter {
            case .all: break
            case .core: guard item.tier == "core" else { return false }
            case .active: guard item.tier != "core" else { return false }
            }
            guard !query.isEmpty else { return true }
            return item.text.lowercased().contains(query)
                || (item.kind?.lowercased().contains(query) ?? false)
        }
    }

    // MARK: - Tasks Actions

    func loadTasks() async {
        loading = true
        defer { loading = false }
        do {
            let res = try await backend.listTasks()
            tasks = res.tasks
            if let tz = res.tz, !tz.isEmpty { timeZone = tz }
            if let ch = res.channels { channels = ch }
            errorMessage = nil
        } catch {
            errorMessage = "加载定时任务失败：\(error.localizedDescription)"
        }
    }

    @discardableResult
    func saveDraft(_ draft: TaskEditorDraft) async -> Bool {
        if let validationError = draft.validate() {
            errorMessage = validationError
            return false
        }
        saving = true
        defer { saving = false }
        do {
            let payload = draft.buildPayload()
            if let id = draft.editingId {
                let updated = try await backend.updateTask(id: id, payload: payload)
                upsert(updated)
                showNotice("已更新「\(updated.displayTitle)」")
            } else {
                let created = try await backend.createTask(payload: payload)
                tasks.insert(created, at: 0)
                showNotice("已创建「\(created.displayTitle)」")
            }
            errorMessage = nil
            return true
        } catch {
            errorMessage = "保存失败：\(error.localizedDescription)"
            return false
        }
    }

    func toggleEnabled(_ task: ScheduledTaskItem, enabled: Bool) async {
        busyTaskIds.insert(task.id)
        defer { busyTaskIds.remove(task.id) }
        do {
            let updated = try await backend.setTaskEnabled(id: task.id, enabled: enabled)
            upsert(updated)
            errorMessage = nil
            showNotice(enabled ? "已启用「\(updated.displayTitle)」" : "已暂停「\(updated.displayTitle)」")
        } catch {
            errorMessage = "切换状态失败：\(error.localizedDescription)"
        }
    }

    func runNow(_ task: ScheduledTaskItem) async {
        busyTaskIds.insert(task.id)
        defer { busyTaskIds.remove(task.id) }
        do {
            let updated = try await backend.runTaskNow(id: task.id)
            upsert(updated)
            errorMessage = nil
            showNotice("已触发运行「\(updated.displayTitle)」")
        } catch {
            errorMessage = "运行失败：\(error.localizedDescription)"
        }
    }

    func deleteTask(_ task: ScheduledTaskItem) async {
        busyTaskIds.insert(task.id)
        defer { busyTaskIds.remove(task.id) }
        do {
            try await backend.deleteTask(id: task.id)
            tasks.removeAll { $0.id == task.id }
            errorMessage = nil
            showNotice("已删除「\(task.displayTitle)」")
        } catch {
            errorMessage = "删除失败：\(error.localizedDescription)"
        }
    }

    // MARK: - Memory Actions

    func loadMemory() async {
        memoryLoading = true
        defer { memoryLoading = false }
        do {
            memoryOverview = try await backend.fetchMemoryOverview()
            errorMessage = nil
        } catch {
            errorMessage = "加载长期记忆失败：\(error.localizedDescription)"
        }
    }

    @discardableResult
    func addMemory(text: String, tier: String) async -> Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        do {
            try await backend.addMemoryItem(text: trimmed, tier: tier)
            errorMessage = nil
            showNotice("已添加长期记忆")
            await loadMemory()
            return true
        } catch {
            errorMessage = "添加记忆失败：\(error.localizedDescription)"
            return false
        }
    }

    func deleteMemory(_ item: MemoryItemDTO) async {
        do {
            try await backend.deleteMemoryItem(id: item.id)
            if let overview = memoryOverview {
                let remaining = (overview.items ?? []).filter { $0.id != item.id }
                memoryOverview = MemoryOverviewResponse(
                    enabled: overview.enabled,
                    about: overview.about,
                    items: remaining,
                    pending: overview.pending
                )
            }
            errorMessage = nil
            showNotice("已删除记忆条目")
        } catch {
            errorMessage = "删除记忆失败：\(error.localizedDescription)"
        }
    }

    // MARK: - Helpers

    private func upsert(_ item: ScheduledTaskItem) {
        if let idx = tasks.firstIndex(where: { $0.id == item.id }) {
            tasks[idx] = item
        } else {
            tasks.insert(item, at: 0)
        }
    }

    private func showNotice(_ text: String) {
        noticeMessage = text
        noticeTask?.cancel()
        noticeTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 3_000_000_000)
            guard !Task.isCancelled else { return }
            self?.noticeMessage = nil
        }
    }
}
