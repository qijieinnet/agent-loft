import LoftKit
import SwiftUI

struct TaskEditorSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Bindable var store: TasksWorkbenchStore
    @Bindable var fleet: FleetStore
    let serverProfileId: String

    @ViewState private var draft: TaskEditorDraft
    @ViewState private var validationError: String? = nil
    @ViewState private var confirmFullPermission: Bool = false
    @ViewState private var pendingPermission: String = ""

    private let weekdayLabels: [(Int, String)] = [
        (1, "一"), (2, "二"), (3, "三"), (4, "四"), (5, "五"), (6, "六"), (7, "日")
    ]

    init(
        store: TasksWorkbenchStore,
        fleet: FleetStore,
        serverProfileId: String,
        initialDraft: TaskEditorDraft
    ) {
        self.store = store
        self.fleet = fleet
        self.serverProfileId = serverProfileId
        _draft = ViewState(wrappedValue: initialDraft)
    }

    private var isAdmin: Bool {
        fleet.currentUserByServer[serverProfileId]?.role == "admin"
    }

    private var experts: [BotExpertBadge] {
        fleet.expertsByServer[serverProfileId] ?? []
    }

    private var selectableConversations: [ConversationSummary] {
        fleet.conversations
            .filter { $0.serverProfileId == serverProfileId && $0.channelId == nil && $0.taskId == nil }
            .sorted { $0.updatedAt > $1.updatedAt }
            .prefix(50)
            .map { $0 }
    }

    var body: some View {
        VStack(spacing: 0) {
            // Header
            HStack {
                VStack(alignment: .leading, spacing: 2) {
                    Text(draft.isEditing ? "编辑定时任务" : "新建定时任务")
                        .font(.headline)
                    Text("时区：\(store.timeZone)")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                Spacer()
                Button("取消") { dismiss() }
                    .keyboardShortcut(.cancelAction)
                Button(draft.isEditing ? "保存" : "创建") {
                    Task { await submit() }
                }
                .buttonStyle(.borderedProminent)
                .keyboardShortcut(.defaultAction)
                .disabled(store.saving)
            }
            .padding(.horizontal, 18)
            .padding(.vertical, 12)
            .background(.bar)

            Divider()

            if let err = validationError ?? store.errorMessage {
                HStack(spacing: 8) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .foregroundStyle(.red)
                    Text(err)
                        .font(.caption)
                        .foregroundStyle(.red)
                    Spacer()
                    Button { validationError = nil; store.errorMessage = nil } label: {
                        Image(systemName: "xmark").font(.caption2)
                    }
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 18)
                .padding(.vertical, 8)
                .background(Color.red.opacity(0.08))
            }

            Form {
                Section("基本内容") {
                    TextField("标题（可选，留空自动生成）", text: $draft.title)
                    VStack(alignment: .leading, spacing: 4) {
                        Text("执行指令")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                        TextEditor(text: $draft.prompt)
                            .font(.callout)
                            .frame(minHeight: 84, maxHeight: 140)
                            .scrollContentBackground(.hidden)
                            .padding(6)
                            .background(
                                RoundedRectangle(cornerRadius: 6)
                                    .fill(Color.primary.opacity(0.04))
                            )
                            .overlay(
                                RoundedRectangle(cornerRadius: 6)
                                    .stroke(Color.primary.opacity(0.1), lineWidth: 1)
                            )
                    }
                    TextField("目标完成条件（可选，达成后自动结束）", text: $draft.goalCondition)
                }

                Section("执行计划") {
                    Picker("频率", selection: $draft.scheduleKind) {
                        ForEach(TaskScheduleKind.allCases) { kind in
                            Text(kind.label).tag(kind)
                        }
                    }

                    scheduleDetailView
                }

                Section("提醒与推送") {
                    Picker("提醒策略", selection: $draft.notify) {
                        Text("有需要才提醒（智能判断）").tag("smart")
                        Text("每次都提醒").tag("always")
                    }

                    HStack(spacing: 8) {
                        Text("推送渠道")
                            .foregroundStyle(.primary)
                        Spacer()
                        channelToggle("Web", key: "web")
                        if !store.channels.feishuBots.isEmpty {
                            channelToggle("飞书", key: "feishu")
                        }
                        if store.channels.hasWeixin {
                            channelToggle("微信", key: "weixin")
                        }
                    }

                    if draft.pushChannels.contains("feishu"), store.channels.feishuBots.count > 1 {
                        Picker("飞书机器人", selection: $draft.feishuBot) {
                            Text("自动选择首个在线").tag("")
                            ForEach(store.channels.feishuBots) { bot in
                                Text(bot.name).tag(bot.id)
                            }
                        }
                    }
                }

                Section("运行环境") {
                    Picker("投递方式", selection: $draft.targetKind) {
                        Text("独立专用对话").tag("dedicated")
                        Text("投递到已有对话").tag("conv")
                    }
                    .pickerStyle(.segmented)

                    if draft.targetKind == "conv" {
                        Picker("目标对话", selection: $draft.targetConvKey) {
                            Text("请选择对话…").tag("")
                            ForEach(selectableConversations) { conv in
                                Text(conv.title.isEmpty ? conv.key : conv.title).tag(conv.key)
                            }
                        }
                    } else {
                        if !experts.isEmpty {
                            Picker("专家角色", selection: $draft.expert) {
                                Text("默认助手").tag("")
                                ForEach(experts.compactMap { e -> (String, String)? in
                                    guard let id = e.id, !id.isEmpty else { return nil }
                                    return (id, e.name ?? id)
                                }, id: \.0) { pair in
                                    Text(pair.1).tag(pair.0)
                                }
                            }
                        }

                        TextField("工作目录（可选，如 /path/to/repo）", text: $draft.cwd)

                        Picker("工具权限", selection: Binding(
                            get: { draft.permission },
                            set: { next in
                                if next == "full" && draft.permission != "full" {
                                    pendingPermission = next
                                    confirmFullPermission = true
                                } else {
                                    draft.permission = next
                                }
                            }
                        )) {
                            Text("默认").tag("")
                            Text("询问").tag("ask")
                            Text("可编辑").tag("edit")
                            if isAdmin {
                                Text("完全允许（高风险）").tag("full")
                            }
                        }
                    }

                    Toggle("每次运行不带历史上下文", isOn: $draft.freshContext)
                }
            }
            .formStyle(.grouped)
        }
        .frame(width: 560, height: 600)
        .alert("确认开启「完全允许」权限？", isPresented: $confirmFullPermission) {
            Button("取消", role: .cancel) { pendingPermission = "" }
            Button("确认开启", role: .destructive) {
                draft.permission = pendingPermission
                pendingPermission = ""
            }
        } message: {
            Text("该任务将在无人值守状态下自动执行命令和修改文件，不会弹窗确认。")
        }
    }

    @ViewBuilder
    private var scheduleDetailView: some View {
        switch draft.scheduleKind {
        case .once:
            DatePicker("执行时间", selection: $draft.onceDate, displayedComponents: [.date, .hourAndMinute])

        case .daily, .weekdays, .weekly:
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 6) {
                    Text("星期")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    Spacer()
                    ForEach(weekdayLabels, id: \.0) { day, label in
                        let selected = draft.weekDays.contains(day)
                        Button(label) {
                            draft.toggleWeekDay(day)
                        }
                        .buttonStyle(.plain)
                        .font(.caption.weight(.medium))
                        .frame(width: 28, height: 24)
                        .background(
                            RoundedRectangle(cornerRadius: 6)
                                .fill(selected ? Color.accentColor : Color.primary.opacity(0.06))
                        )
                        .foregroundStyle(selected ? .white : .primary)
                    }
                }
                multiTimesEditor
            }

        case .monthly:
            Stepper("每月第 \(draft.monthDay) 天", value: $draft.monthDay, in: 1...31)
            multiTimesEditor

        case .hourly:
            Picker("间隔小时", selection: $draft.hourlyEvery) {
                ForEach(TaskEditorDraft.hourlyChoices, id: \.self) { h in
                    Text("每 \(h) 小时").tag(h)
                }
            }
            Stepper("整点后第 \(String(format: "%02d", draft.hourlyMinute)) 分钟", value: $draft.hourlyMinute, in: 0...59)

        case .cron:
            TextField("Cron 表达式（分 时 日 月 周）", text: $draft.cronExpr)
                .font(.system(.callout, design: .monospaced))
        }
    }

    private var multiTimesEditor: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text("每日执行时间点（间隔 ≥ 15 分钟）")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                Spacer()
                Button {
                    draft.addTimeSlot()
                } label: {
                    Label("添加时间", systemImage: "plus")
                        .font(.caption)
                }
                .controlSize(.small)
                .disabled(draft.times.count >= TaskEditorDraft.maxDailyTimes)
            }

            ForEach(Array(draft.times.enumerated()), id: \.offset) { idx, _ in
                HStack(spacing: 8) {
                    TextField("HH:MM", text: Binding(
                        get: { draft.times.indices.contains(idx) ? draft.times[idx] : "09:00" },
                        set: { if draft.times.indices.contains(idx) { draft.times[idx] = $0 } }
                    ))
                    .font(.system(.callout, design: .monospaced))
                    .frame(width: 96)
                    .textFieldStyle(.roundedBorder)

                    if draft.times.count > 1 {
                        Button(role: .destructive) {
                            draft.removeTimeSlot(at: idx)
                        } label: {
                            Image(systemName: "minus.circle")
                                .foregroundStyle(.secondary)
                        }
                        .buttonStyle(.plain)
                    }
                    Spacer()
                }
            }
        }
    }

    private func channelToggle(_ label: String, key: String) -> some View {
        let on = draft.pushChannels.contains(key)
        return Button(label) {
            if on { draft.pushChannels.remove(key) } else { draft.pushChannels.insert(key) }
        }
        .buttonStyle(.plain)
        .font(.caption.weight(.medium))
        .padding(.horizontal, 10)
        .padding(.vertical, 4)
        .background(
            Capsule().fill(on ? Color.accentColor : Color.primary.opacity(0.07))
        )
        .foregroundStyle(on ? .white : .primary)
    }

    private func submit() async {
        if let err = draft.validate() {
            validationError = err
            return
        }
        validationError = nil
        if await store.saveDraft(draft) {
            dismiss()
        }
    }
}
