import LoftKit
import SwiftUI

enum TasksMemoryTab: String, CaseIterable {
    case tasks = "定时任务"
    case memory = "长期记忆"
}

struct TasksMemorySheet: View {
    @Environment(\.closeLoftWindow) private var dismiss
    @Bindable var fleet: FleetStore
    let serverProfileId: String

    @ViewState private var store: TasksWorkbenchStore
    @ViewState private var activeTab: TasksMemoryTab = .tasks
    @ViewState private var editorDraft: TaskEditorDraft? = nil
    @ViewState private var pendingDeleteTask: ScheduledTaskItem? = nil
    @ViewState private var pendingDeleteMemory: MemoryItemDTO? = nil
    @ViewState private var newMemoryText: String = ""
    @ViewState private var newMemoryTier: String = "active"

    init(fleet: FleetStore, serverProfileId: String) {
        self.fleet = fleet
        self.serverProfileId = serverProfileId
        let backend = LiveTasksWorkbenchBackend { [weak fleet] in
            try? fleet?.sessionClient(serverProfileId)
        }
        _store = ViewState(wrappedValue: TasksWorkbenchStore(backend: backend))
    }

    var body: some View {
        VStack(spacing: 0) {
            headerBar
            Divider()
            bannerStrip

            if activeTab == .tasks {
                tasksPane
            } else {
                memoryPane
            }
        }
        .frame(minWidth: 740, minHeight: 500)
        .task(id: activeTab) {
            if activeTab == .tasks {
                await store.loadTasks()
            } else {
                await store.loadMemory()
            }
        }
        .sheet(isPresented: Binding(
            get: { editorDraft != nil },
            set: { if !$0 { editorDraft = nil } }
        )) {
            if let draft = editorDraft {
                TaskEditorSheet(
                    store: store,
                    fleet: fleet,
                    serverProfileId: serverProfileId,
                    initialDraft: draft
                )
            }
        }
        .alert("删除定时任务？", isPresented: Binding(
            get: { pendingDeleteTask != nil },
            set: { if !$0 { pendingDeleteTask = nil } }
        )) {
            Button("取消", role: .cancel) { pendingDeleteTask = nil }
            Button("删除", role: .destructive) {
                if let task = pendingDeleteTask {
                    pendingDeleteTask = nil
                    Task { await store.deleteTask(task) }
                }
            }
        } message: {
            Text("确认删除「\(pendingDeleteTask?.displayTitle ?? "")」？已产生的对话记录不会被删除。")
        }
        .alert("删除长期记忆？", isPresented: Binding(
            get: { pendingDeleteMemory != nil },
            set: { if !$0 { pendingDeleteMemory = nil } }
        )) {
            Button("取消", role: .cancel) { pendingDeleteMemory = nil }
            Button("删除", role: .destructive) {
                if let item = pendingDeleteMemory {
                    pendingDeleteMemory = nil
                    Task { await store.deleteMemory(item) }
                }
            }
        } message: {
            Text("删除后将不再作为对话背景注入。")
        }
    }

    // MARK: - Header & Banners

    private var headerBar: some View {
        HStack(spacing: 10) {
            Picker("", selection: $activeTab) {
                ForEach(TasksMemoryTab.allCases, id: \.self) { tab in
                    Text(tab.rawValue).tag(tab)
                }
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .frame(width: 200)

            if activeTab == .tasks {
                HStack(spacing: 5) {
                    Image(systemName: "magnifyingglass")
                        .foregroundStyle(.secondary)
                        .font(.caption)
                    TextField("搜索任务…", text: Bindable(store).searchText)
                        .textFieldStyle(.plain)
                        .font(.callout)
                    if !store.searchText.isEmpty {
                        Button { store.searchText = "" } label: {
                            Image(systemName: "xmark.circle.fill")
                                .foregroundStyle(.tertiary)
                                .font(.caption)
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 5)
                .background(RoundedRectangle(cornerRadius: 7).fill(Color.primary.opacity(0.05)))
                .frame(maxWidth: 210)
            } else {
                HStack(spacing: 5) {
                    Image(systemName: "magnifyingglass")
                        .foregroundStyle(.secondary)
                        .font(.caption)
                    TextField("搜索记忆…", text: Bindable(store).memorySearch)
                        .textFieldStyle(.plain)
                        .font(.callout)
                    if !store.memorySearch.isEmpty {
                        Button { store.memorySearch = "" } label: {
                            Image(systemName: "xmark.circle.fill")
                                .foregroundStyle(.tertiary)
                                .font(.caption)
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 5)
                .background(RoundedRectangle(cornerRadius: 7).fill(Color.primary.opacity(0.05)))
                .frame(maxWidth: 210)
            }

            Spacer()

            if activeTab == .tasks {
                Text(store.timeZone)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 3)
                    .background(Capsule().fill(Color.primary.opacity(0.06)))
                    .help("当前账号任务时区，可在「设置 → 账号与设备」修改")

                Button {
                    editorDraft = TaskEditorDraft()
                } label: {
                    Label("新建", systemImage: "plus")
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
            }

            Button {
                Task {
                    if activeTab == .tasks { await store.loadTasks() }
                    else { await store.loadMemory() }
                }
            } label: {
                Image(systemName: "arrow.clockwise")
            }
            .controlSize(.small)
            .help("刷新")
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(.bar)
    }

    @ViewBuilder
    private var bannerStrip: some View {
        if let err = store.errorMessage {
            HStack(spacing: 8) {
                Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.red)
                Text(err).font(.caption).foregroundStyle(.red)
                Spacer()
                Button { store.errorMessage = nil } label: {
                    Image(systemName: "xmark").font(.caption2)
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 7)
            .background(Color.red.opacity(0.08))
            Divider()
        } else if let notice = store.noticeMessage {
            HStack(spacing: 8) {
                Image(systemName: "checkmark.circle.fill").foregroundStyle(.green)
                Text(notice).font(.caption)
                Spacer()
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 6)
            .background(Color.green.opacity(0.08))
            Divider()
        }
    }

    // MARK: - Tasks Tab

    private var tasksPane: some View {
        VStack(spacing: 0) {
            // Filter strip
            HStack(spacing: 6) {
                ForEach(TaskFilter.allCases) { f in
                    let active = store.filter == f
                    let count = store.count(for: f)
                    Button {
                        store.filter = f
                    } label: {
                        HStack(spacing: 4) {
                            Text(f.rawValue)
                            if count > 0 || f == .all {
                                Text("\(count)")
                                    .font(.caption2.monospacedDigit())
                                    .opacity(active ? 0.9 : 0.65)
                            }
                        }
                        .font(.caption.weight(active ? .semibold : .regular))
                        .padding(.horizontal, 10)
                        .padding(.vertical, 4)
                        .background(Capsule().fill(active ? Color.accentColor : Color.primary.opacity(0.06)))
                        .foregroundStyle(active ? .white : .primary)
                    }
                    .buttonStyle(.plain)
                }
                Spacer()
                if store.loading {
                    ProgressView().controlSize(.mini)
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 8)

            Divider()

            if store.loading && store.tasks.isEmpty {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if store.tasks.isEmpty {
                emptyTasksView
            } else if store.filteredTasks.isEmpty {
                ContentUnavailableView("没有匹配的定时任务", systemImage: "magnifyingglass")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ScrollView {
                    LazyVStack(spacing: 10) {
                        ForEach(store.filteredTasks) { task in
                            TaskCardView(
                                task: task,
                                timeZoneId: store.timeZone,
                                isBusy: store.busyTaskIds.contains(task.id),
                                experts: fleet.expertsByServer[serverProfileId] ?? [],
                                onToggle: { next in
                                    Task { await store.toggleEnabled(task, enabled: next) }
                                },
                                onEdit: {
                                    editorDraft = TaskEditorDraft(task: task)
                                },
                                onRunNow: {
                                    Task { await store.runNow(task) }
                                },
                                onOpenConv: { convKey in
                                    dismiss()
                                    Task { await fleet.openConversation(serverProfileId: serverProfileId, convKey: convKey) }
                                },
                                onDelete: {
                                    pendingDeleteTask = task
                                }
                            )
                        }
                    }
                    .padding(14)
                }
            }
        }
    }

    private var emptyTasksView: some View {
        ScrollView {
            VStack(spacing: 18) {
                VStack(spacing: 8) {
                    Image(systemName: "clock.badge.checkmark")
                        .font(.system(size: 36))
                        .foregroundStyle(.secondary)
                    Text("还没有定时任务")
                        .font(.headline)
                    Button {
                        editorDraft = TaskEditorDraft()
                    } label: {
                        Label("新建定时任务", systemImage: "plus")
                    }
                    .buttonStyle(.borderedProminent)
                    .padding(.top, 2)
                }
                .padding(.top, 28)

                VStack(alignment: .leading, spacing: 8) {
                    Text("快速模板")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.secondary)
                    HStack(spacing: 10) {
                        ForEach(TaskStarterPreset.builtIn) { preset in
                            Button {
                                editorDraft = TaskEditorDraft(preset: preset)
                            } label: {
                                VStack(alignment: .leading, spacing: 6) {
                                    Text(preset.title)
                                        .font(.callout.weight(.semibold))
                                        .foregroundStyle(.primary)
                                        .lineLimit(1)
                                    Text(preset.summaryHint)
                                        .font(.caption2)
                                        .foregroundStyle(.secondary)
                                    Text(preset.prompt)
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                        .lineLimit(2)
                                        .multilineTextAlignment(.leading)
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(12)
                                .background(
                                    RoundedRectangle(cornerRadius: 10)
                                        .fill(Color.primary.opacity(0.04))
                                )
                                .overlay(
                                    RoundedRectangle(cornerRadius: 10)
                                        .stroke(Color.primary.opacity(0.08), lineWidth: 1)
                                )
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
                .padding(.horizontal, 24)
            }
            .frame(maxWidth: .infinity)
        }
    }

    // MARK: - Memory Tab

    private var memoryPane: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                TextField("添加一条长期记忆…", text: $newMemoryText)
                    .textFieldStyle(.roundedBorder)
                    .onSubmit {
                        Task { await submitNewMemory() }
                    }
                Picker("", selection: $newMemoryTier) {
                    Text("活跃").tag("active")
                    Text("核心").tag("core")
                }
                .labelsHidden()
                .frame(width: 78)
                Button("添加") {
                    Task { await submitNewMemory() }
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
                .disabled(newMemoryText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)

            HStack(spacing: 6) {
                ForEach(MemoryTierFilter.allCases) { f in
                    let active = store.memoryTierFilter == f
                    Button(f.rawValue) { store.memoryTierFilter = f }
                        .buttonStyle(.plain)
                        .font(.caption.weight(active ? .semibold : .regular))
                        .padding(.horizontal, 10)
                        .padding(.vertical, 3)
                        .background(Capsule().fill(active ? Color.accentColor : Color.primary.opacity(0.06)))
                        .foregroundStyle(active ? .white : .primary)
                }
                Spacer()
                let total = store.memoryOverview?.items?.count ?? 0
                Text("共 \(total) 条")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }
            .padding(.horizontal, 14)
            .padding(.bottom, 8)

            Divider()

            if store.memoryLoading && store.memoryOverview == nil {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                List {
                    if let about = store.memoryOverview?.about, !about.isEmpty {
                        Section("关于我") {
                            Text(about)
                                .font(.callout)
                                .textSelection(.enabled)
                                .padding(.vertical, 2)
                        }
                    }

                    let items = store.filteredMemoryItems
                    Section("记忆条目 (\(items.count))") {
                        if items.isEmpty {
                            Text("暂无匹配的记忆条目")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        } else {
                            ForEach(items) { item in
                                HStack(alignment: .top, spacing: 8) {
                                    let isCore = item.tier == "core"
                                    Text(isCore ? "核心" : "活跃")
                                        .font(.caption2.weight(.semibold))
                                        .padding(.horizontal, 6)
                                        .padding(.vertical, 2)
                                        .background(Capsule().fill((isCore ? Color.orange : Color.accentColor).opacity(0.15)))
                                        .foregroundStyle(isCore ? .orange : .accentColor)

                                    VStack(alignment: .leading, spacing: 3) {
                                        Text(item.text)
                                            .font(.callout)
                                            .textSelection(.enabled)
                                        if let kind = item.kind, !kind.isEmpty {
                                            Text(kind)
                                                .font(.caption2)
                                                .foregroundStyle(.tertiary)
                                        }
                                    }

                                    Spacer()

                                    Button(role: .destructive) {
                                        pendingDeleteMemory = item
                                    } label: {
                                        Image(systemName: "trash")
                                            .font(.caption)
                                            .foregroundStyle(.secondary)
                                    }
                                    .buttonStyle(.borderless)
                                    .help("删除")
                                }
                                .padding(.vertical, 3)
                            }
                        }
                    }
                }
                .listStyle(.inset)
            }
        }
    }

    private func submitNewMemory() async {
        let text = newMemoryText
        if await store.addMemory(text: text, tier: newMemoryTier) {
            newMemoryText = ""
        }
    }
}

// MARK: - Task Card View

private struct TaskCardView: View {
    let task: ScheduledTaskItem
    let timeZoneId: String
    let isBusy: Bool
    let experts: [BotExpertBadge]
    let onToggle: (Bool) -> Void
    let onEdit: () -> Void
    let onRunNow: () -> Void
    let onOpenConv: (String) -> Void
    let onDelete: () -> Void

    @ViewState private var historyExpanded: Bool = false

    private var isEnabled: Bool { task.enabled ?? true }

    private var targetLabel: String {
        if task.target?.kind == "conv" {
            let name = task.convTitle ?? task.target?.key ?? "对话"
            return "发到「\(name)」"
        }
        let expertName = experts.first(where: { $0.id == task.expert })?.name ?? task.expert ?? task.agent ?? "专用对话"
        if let cwd = task.cwd, !cwd.isEmpty {
            return "\(expertName) · \((cwd as NSString).lastPathComponent)"
        }
        return expertName
    }

    private var isFullPermission: Bool {
        if task.target?.kind == "conv" {
            return task.convPermission == "full"
        }
        return task.permission == "full"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            // Top Row
            HStack(spacing: 10) {
                Toggle("", isOn: Binding(
                    get: { isEnabled },
                    set: { onToggle($0) }
                ))
                .toggleStyle(.switch)
                .labelsHidden()
                .controlSize(.mini)
                .disabled(isBusy)

                Button(action: onEdit) {
                    Text(task.displayTitle)
                        .font(.callout.weight(.semibold))
                        .foregroundStyle(.primary)
                        .lineLimit(1)
                }
                .buttonStyle(.plain)

                statusBadge

                Spacer()

                if let convKey = task.convKey, !convKey.isEmpty {
                    Button {
                        onOpenConv(convKey)
                    } label: {
                        Image(systemName: "bubble.left.and.text.bubble.right")
                            .font(.caption)
                    }
                    .buttonStyle(.borderless)
                    .help("打开对话")
                }

                Button {
                    onRunNow()
                } label: {
                    Image(systemName: "play.fill")
                        .font(.caption)
                }
                .buttonStyle(.borderless)
                .disabled(isBusy || task.running == true)
                .help("立即运行")

                Menu {
                    Button("编辑…", action: onEdit)
                    Button("立即运行", action: onRunNow)
                        .disabled(isBusy || task.running == true)
                    if let convKey = task.convKey, !convKey.isEmpty {
                        Button("打开对话") { onOpenConv(convKey) }
                    }
                    Divider()
                    Button("删除…", role: .destructive, action: onDelete)
                } label: {
                    Image(systemName: "ellipsis.circle")
                        .font(.callout)
                        .foregroundStyle(.secondary)
                }
                .menuStyle(.borderlessButton)
                .menuIndicator(.hidden)
                .frame(width: 22)
            }

            // Metadata Strip
            FlowTagRow(tags: metadataTags)
                .opacity(isEnabled ? 1 : 0.65)

            // Prompt Preview
            if let prompt = task.prompt, !prompt.isEmpty {
                Text(prompt)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(2)
                    .opacity(isEnabled ? 1 : 0.6)
            }

            // Goal Progress
            if let goal = task.goalCondition, !goal.isEmpty {
                HStack(spacing: 6) {
                    Image(systemName: task.goalStatus == "achieved" ? "flag.checkered" : "target")
                        .font(.caption2)
                        .foregroundStyle(task.goalStatus == "achieved" ? .green : .orange)
                    Text(task.goalProgress?.isEmpty == false ? task.goalProgress! : goal)
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
            }

            // Runs History
            runHistoryView
        }
        .padding(12)
        .background(
            RoundedRectangle(cornerRadius: 10)
                .fill(Color.primary.opacity(isEnabled ? 0.035 : 0.02))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 10)
                .stroke(Color.primary.opacity(0.08), lineWidth: 1)
        )
    }

    private var statusBadge: some View {
        let text = TaskDisplayHelper.stateSummary(for: task, timeZoneId: timeZoneId)
        let color: Color = {
            if task.running == true { return .blue }
            if task.goalStatus == "achieved" || task.isOnceCompleted { return .green }
            if isEnabled { return .secondary }
            return .orange
        }()
        return HStack(spacing: 4) {
            if task.running == true {
                ProgressView().controlSize(.mini).scaleEffect(0.75)
            }
            Text(text)
                .font(.caption2.weight(.medium))
        }
        .padding(.horizontal, 7)
        .padding(.vertical, 2)
        .background(Capsule().fill(color.opacity(0.12)))
        .foregroundStyle(color)
    }

    private var metadataTags: [(String, Color?)] {
        var tags: [(String, Color?)] = []
        if let summary = task.summary, !summary.isEmpty {
            tags.append((summary, nil))
        }
        tags.append((task.notify == "always" ? "每次都提醒" : "有需要才提醒", nil))
        tags.append((TaskDisplayHelper.pushSummary(task.effectivePush), nil))
        tags.append((targetLabel, nil))
        if task.freshContext == true {
            tags.append(("不带上下文", nil))
        }
        if isFullPermission {
            tags.append((task.target?.kind == "conv" ? "跟随对话：完全允许" : "权限：完全允许", .red))
        } else if let perm = task.permission, !perm.isEmpty, task.target?.kind != "conv" {
            tags.append(("权限：\(TaskDisplayHelper.permissionLabel(perm))", nil))
        }
        return tags
    }

    @ViewBuilder
    private var runHistoryView: some View {
        let runs = task.runs ?? []
        if let latest = runs.first {
            VStack(alignment: .leading, spacing: 4) {
                Divider().opacity(0.5)
                runRow(latest)
                let older = Array(runs.dropFirst())
                if !older.isEmpty {
                    DisclosureGroup("更早的 \(older.count) 次", isExpanded: $historyExpanded) {
                        VStack(alignment: .leading, spacing: 4) {
                            ForEach(older) { run in
                                runRow(run)
                            }
                        }
                        .padding(.top, 4)
                    }
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                }
            }
        } else {
            Text("还没有运行过")
                .font(.caption2)
                .foregroundStyle(.tertiary)
        }
    }

    private func runRow(_ run: TaskRunDTO) -> some View {
        let content = HStack(spacing: 6) {
            runStatusPill(run.status)
            Text(TaskDisplayHelper.whenText(ms: run.at, timeZoneId: timeZoneId))
                .font(.caption2.monospacedDigit())
                .foregroundStyle(.secondary)
            if let snippet = (run.preview?.isEmpty == false ? run.preview : run.note), !snippet.isEmpty {
                Text(snippet)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
            Spacer()
            if run.convKey != nil {
                Image(systemName: "chevron.right")
                    .font(.system(size: 9))
                    .foregroundStyle(.tertiary)
            }
        }
        .padding(.vertical, 2)

        return Group {
            if let key = run.convKey, !key.isEmpty {
                Button { onOpenConv(key) } label: { content }
                    .buttonStyle(.plain)
            } else {
                content
            }
        }
    }

    private func runStatusPill(_ status: String) -> some View {
        let color: Color = {
            switch status {
            case "running": return .blue
            case "notified": return .green
            case "error": return .red
            case "interrupted": return .orange
            default: return .secondary
            }
        }()
        return Text(TaskDisplayHelper.statusLabel(status))
            .font(.caption2.weight(.medium))
            .padding(.horizontal, 6)
            .padding(.vertical, 1)
            .background(Capsule().fill(color.opacity(0.14)))
            .foregroundStyle(color)
    }
}

private struct FlowTagRow: View {
    let tags: [(String, Color?)]

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                ForEach(Array(tags.enumerated()), id: \.offset) { _, tag in
                    Text(tag.0)
                        .font(.caption2)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2)
                        .background(
                            Capsule().fill((tag.1 ?? Color.primary).opacity(tag.1 != nil ? 0.12 : 0.055))
                        )
                        .foregroundStyle(tag.1 ?? .secondary)
                }
            }
        }
    }
}
