import LoftKit
import SwiftUI

enum TasksMemoryTab: String, CaseIterable {
    case tasks = "定时任务"
    case memory = "长期记忆"
}

struct TasksMemorySheet: View {
    @Environment(\.dismiss) private var dismiss
    @Bindable var fleet: FleetStore
    let serverProfileId: String

    @ViewState private var activeTab: TasksMemoryTab = .tasks
    @ViewState private var tasks: [ScheduledTaskItem] = []
    @ViewState private var memoryOverview: MemoryOverviewResponse? = nil
    @ViewState private var newMemoryText: String = ""
    @ViewState private var newMemoryTier: String = "active"
    @ViewState private var loading: Bool = false

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                Picker("", selection: $activeTab) {
                    ForEach(TasksMemoryTab.allCases, id: \.self) { tab in
                        Text(tab.rawValue).tag(tab)
                    }
                }
                .pickerStyle(.segmented)
                .labelsHidden()
                .frame(width: 220)

                Spacer()

                Button {
                    Task { await reload() }
                } label: {
                    Image(systemName: "arrow.clockwise")
                }
                .controlSize(.small)

                Button("关闭") { dismiss() }
                    .keyboardShortcut(.cancelAction)
                    .controlSize(.small)
            }
            .padding(12)
            .background(.bar)

            Divider()

            if loading && tasks.isEmpty && memoryOverview == nil {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if activeTab == .tasks {
                tasksPane
            } else {
                memoryPane
            }
        }
        .frame(minWidth: 640, minHeight: 440)
        .task(id: activeTab) {
            await reload()
        }
    }

    @ViewBuilder
    private var tasksPane: some View {
        if tasks.isEmpty {
            ContentUnavailableView("暂无定时任务", systemImage: "clock.badge.checkmark")
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            List {
                ForEach(tasks) { task in
                    HStack(spacing: 10) {
                        Toggle("", isOn: Binding(
                            get: { task.enabled ?? true },
                            set: { next in
                                Task {
                                    await fleet.setTaskEnabled(serverProfileId: serverProfileId, id: task.id, enabled: next)
                                    await reload()
                                }
                            }
                        ))
                        .toggleStyle(.switch)
                        .labelsHidden()
                        .controlSize(.mini)

                        VStack(alignment: .leading, spacing: 3) {
                            HStack(spacing: 6) {
                                Text(task.name?.isEmpty == false ? task.name! : task.id)
                                    .font(.callout.weight(.medium))
                                if task.running == true {
                                    ProgressView().controlSize(.mini)
                                }
                            }
                            if let prompt = task.prompt, !prompt.isEmpty {
                                Text(prompt)
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                    .lineLimit(2)
                            }
                        }

                        Spacer()

                        if let convKey = task.convKey {
                            Button("查看会话") {
                                dismiss()
                                Task { await fleet.openConversation(serverProfileId: serverProfileId, convKey: convKey) }
                            }
                            .controlSize(.small)
                        }

                        Button("立即运行") {
                            Task {
                                await fleet.runTaskNow(serverProfileId: serverProfileId, id: task.id)
                                await reload()
                            }
                        }
                        .controlSize(.small)

                        Button(role: .destructive) {
                            Task {
                                await fleet.deleteTask(serverProfileId: serverProfileId, id: task.id)
                                await reload()
                            }
                        } label: {
                            Image(systemName: "trash")
                        }
                        .buttonStyle(.borderless)
                    }
                    .padding(.vertical, 3)
                }
            }
            .listStyle(.inset)
        }
    }

    private var memoryPane: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                TextField("添加一条长期记忆…", text: $newMemoryText)
                    .textFieldStyle(.roundedBorder)
                Picker("", selection: $newMemoryTier) {
                    Text("活跃").tag("active")
                    Text("核心").tag("core")
                }
                .labelsHidden()
                .frame(width: 84)
                Button("添加") {
                    let trimmed = newMemoryText.trimmingCharacters(in: .whitespacesAndNewlines)
                    guard !trimmed.isEmpty else { return }
                    newMemoryText = ""
                    Task {
                        await fleet.addMemoryItem(serverProfileId: serverProfileId, text: trimmed, tier: newMemoryTier)
                        await reload()
                    }
                }
                .buttonStyle(.borderedProminent)
                .disabled(newMemoryText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
            .padding(12)

            Divider()

            List {
                if let about = memoryOverview?.about, !about.isEmpty {
                    Section("关于我") {
                        Text(about)
                            .font(.callout)
                            .textSelection(.enabled)
                    }
                }

                let items = memoryOverview?.items ?? []
                Section("记忆条目 (\(items.count))") {
                    ForEach(items) { item in
                        HStack(alignment: .top, spacing: 8) {
                            if let tier = item.tier {
                                Text(tier == "core" ? "核心" : "活跃")
                                    .font(.caption2.weight(.semibold))
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 2)
                                    .background(Capsule().fill((tier == "core" ? Color.orange : Color.accentColor).opacity(0.16)))
                                    .foregroundStyle(tier == "core" ? .orange : .accentColor)
                            }
                            Text(item.text)
                                .font(.callout)
                                .textSelection(.enabled)
                            Spacer()
                            Button(role: .destructive) {
                                Task {
                                    await fleet.deleteMemoryItem(serverProfileId: serverProfileId, id: item.id)
                                    await reload()
                                }
                            } label: {
                                Image(systemName: "trash").font(.caption)
                            }
                            .buttonStyle(.borderless)
                        }
                        .padding(.vertical, 2)
                    }
                }
            }
            .listStyle(.inset)
        }
    }

    private func reload() async {
        loading = true
        defer { loading = false }
        if activeTab == .tasks {
            tasks = (await fleet.listTasks(serverProfileId: serverProfileId))?.tasks ?? []
        } else {
            memoryOverview = await fleet.fetchMemoryOverview(serverProfileId: serverProfileId)
        }
    }
}
