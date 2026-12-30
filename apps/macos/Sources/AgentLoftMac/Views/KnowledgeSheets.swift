import LoftKit
import SwiftUI

/// Native Group Channel Notebook & Group Memories Workbench.
struct ChannelKnowledgeSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Bindable var fleet: FleetStore
    let serverProfileId: String
    let channel: ChannelSummary

    @ViewState private var selectedTab: Int = 0
    @ViewState private var notebookText: String = ""
    @ViewState private var savedNotebookText: String = ""
    @ViewState private var showPreview: Bool = true
    @ViewState private var memories: [MemoryItemDTO] = []
    @ViewState private var newMemoryText: String = ""
    @ViewState private var newMemoryTier: String = "core"
    @ViewState private var saving: Bool = false
    @ViewState private var statusText: String = ""

    private var isDirty: Bool { notebookText != savedNotebookText }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                Label("#\(channel.displayTitle) · 状态本与记忆", systemImage: "book.closed")
                    .font(.headline)
                Spacer()
                if !statusText.isEmpty {
                    Text(statusText).font(.caption).foregroundStyle(.secondary)
                }
                Button("关闭") { dismiss() }
                    .keyboardShortcut(.cancelAction)
                    .controlSize(.small)
            }
            .padding(12)
            .background(.bar)

            Divider()

            Picker("", selection: $selectedTab) {
                Text("共享工作状态本").tag(0)
                Text("群组专属记忆 (\(memories.count))").tag(1)
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .padding(10)

            Divider()

            if selectedTab == 0 {
                notebookPane
            } else {
                memoriesPane
            }
        }
        .frame(minWidth: 780, minHeight: 520)
        .task { await reloadAll() }
    }

    private var notebookPane: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                if isDirty {
                    Text("有未保存修改").font(.caption2).foregroundStyle(.orange)
                } else {
                    Text("群组所有成员与 Bot 共享").font(.caption2).foregroundStyle(.secondary)
                }
                Spacer()
                Toggle("实时预览", isOn: $showPreview)
                    .toggleStyle(.switch)
                    .controlSize(.mini)
                Button(saving ? "保存中…" : "保存状态本") {
                    Task { await saveNotebook() }
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
                .disabled(!isDirty || saving)
                .keyboardShortcut("s", modifiers: [.command])
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)

            Divider()

            HSplitView {
                TextEditor(text: $notebookText)
                    .font(.system(size: 13, design: .monospaced))
                    .padding(6)
                    .frame(minWidth: 320)

                if showPreview {
                    ScrollView {
                        MarkdownBlocksView(text: notebookText)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(14)
                    }
                    .frame(minWidth: 300)
                }
            }
        }
    }

    private var memoriesPane: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                TextField("添加一条群组长期记忆或架构约定…", text: $newMemoryText)
                    .textFieldStyle(.roundedBorder)
                Picker("", selection: $newMemoryTier) {
                    Text("核心").tag("core")
                    Text("活跃").tag("active")
                }
                .labelsHidden()
                .frame(width: 80)
                Button("添加") {
                    Task { await addMemory() }
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
                .disabled(newMemoryText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
            .padding(12)

            Divider()

            if memories.isEmpty {
                ContentUnavailableView("暂无群组记忆条目", systemImage: "brain")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                List(memories) { item in
                    HStack(alignment: .top, spacing: 8) {
                        Text(item.tier == "core" ? "核心" : "活跃")
                            .font(.caption2.weight(.semibold))
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(Capsule().fill(item.tier == "core" ? Color.accentColor.opacity(0.18) : Color.secondary.opacity(0.14)))
                            .foregroundStyle(item.tier == "core" ? Color.accentColor : .secondary)
                        Text(item.text)
                            .font(.callout)
                            .textSelection(.enabled)
                        Spacer()
                        Button(role: .destructive) {
                            Task { await deleteMemory(item.id) }
                        } label: {
                            Image(systemName: "trash").font(.caption)
                        }
                        .buttonStyle(.borderless)
                    }
                    .padding(.vertical, 3)
                }
            }
        }
    }

    private func reloadAll() async {
        do {
            let detail = try await fleet.fetchChannelDetailKnowledge(serverProfileId: serverProfileId, channelId: channel.id)
            let content = detail.notebook?.content ?? ""
            notebookText = content
            savedNotebookText = content
            if let mems = detail.memories {
                memories = mems
            } else {
                memories = (try? await fleet.fetchChannelMemories(serverProfileId: serverProfileId, channelId: channel.id)) ?? []
            }
        } catch {
            statusText = "加载失败：\(error.localizedDescription)"
        }
    }

    private func saveNotebook() async {
        saving = true
        statusText = "保存中…"
        defer { saving = false }
        do {
            let updated = try await fleet.updateChannelNotebook(serverProfileId: serverProfileId, channelId: channel.id, content: notebookText)
            let saved = updated.notebook?.content ?? notebookText
            notebookText = saved
            savedNotebookText = saved
            statusText = "已保存"
        } catch {
            statusText = "保存失败：\(error.localizedDescription)"
        }
    }

    private func addMemory() async {
        let trimmed = newMemoryText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        do {
            memories = try await fleet.addChannelMemory(serverProfileId: serverProfileId, channelId: channel.id, text: trimmed, tier: newMemoryTier)
            newMemoryText = ""
            statusText = "已添加记忆"
        } catch {
            statusText = "添加失败：\(error.localizedDescription)"
        }
    }

    private func deleteMemory(_ id: String) async {
        do {
            try await fleet.deleteChannelMemory(serverProfileId: serverProfileId, channelId: channel.id, memoryId: id)
            memories.removeAll { $0.id == id }
        } catch {
            statusText = "删除失败：\(error.localizedDescription)"
        }
    }
}

/// Native Bot Notebook, Memories & Seamless Context Rollover Workbench.
struct BotKnowledgeSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Bindable var fleet: FleetStore
    let serverProfileId: String
    let bot: BotSummary
    let convKey: String

    @ViewState private var selectedTab: Int = 0
    @ViewState private var notebookText: String = ""
    @ViewState private var savedNotebookText: String = ""
    @ViewState private var notebookRev: Int? = nil
    @ViewState private var showPreview: Bool = true
    @ViewState private var memories: [MemoryItemDTO] = []
    @ViewState private var newMemoryText: String = ""
    @ViewState private var newMemoryTier: String = "core"
    @ViewState private var saving: Bool = false
    @ViewState private var rollingOver: Bool = false
    @ViewState private var statusText: String = ""

    private var isDirty: Bool { notebookText != savedNotebookText }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                Label("\(bot.name) · 状态本与记忆", systemImage: "sparkles")
                    .font(.headline)
                Spacer()
                if !statusText.isEmpty {
                    Text(statusText).font(.caption).foregroundStyle(.secondary)
                }
                Button(rollingOver ? "滚存中…" : "开启新话题（上下文滚存）") {
                    Task { await rollover() }
                }
                .controlSize(.small)
                .disabled(rollingOver)
                .help("开启轻装新话题以节省上下文 Token，自动保留状态本与全部记忆")

                Button("关闭") { dismiss() }
                    .keyboardShortcut(.cancelAction)
                    .controlSize(.small)
            }
            .padding(12)
            .background(.bar)

            Divider()

            Picker("", selection: $selectedTab) {
                Text("Bot 工作状态本").tag(0)
                Text("Bot 长期记忆 (\(memories.count))").tag(1)
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .padding(10)

            Divider()

            if selectedTab == 0 {
                VStack(spacing: 0) {
                    HStack {
                        if let rev = notebookRev {
                            Text("版本 rev \(rev)\(isDirty ? " · 未保存" : "")")
                                .font(.caption2)
                                .foregroundStyle(isDirty ? .orange : .secondary)
                        }
                        Spacer()
                        Toggle("预览", isOn: $showPreview)
                            .toggleStyle(.switch)
                            .controlSize(.mini)
                        Button(saving ? "保存中…" : "保存") {
                            Task { await saveNotebook() }
                        }
                        .buttonStyle(.borderedProminent)
                        .controlSize(.small)
                        .disabled(!isDirty || saving)
                        .keyboardShortcut("s", modifiers: [.command])
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    Divider()
                    HSplitView {
                        TextEditor(text: $notebookText)
                            .font(.system(size: 13, design: .monospaced))
                            .padding(6)
                            .frame(minWidth: 320)
                        if showPreview {
                            ScrollView {
                                MarkdownBlocksView(text: notebookText)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .padding(14)
                            }
                            .frame(minWidth: 300)
                        }
                    }
                }
            } else {
                VStack(spacing: 0) {
                    HStack(spacing: 8) {
                        TextField("添加一条 Bot 专属记忆…", text: $newMemoryText)
                            .textFieldStyle(.roundedBorder)
                        Picker("", selection: $newMemoryTier) {
                            Text("核心").tag("core")
                            Text("活跃").tag("active")
                        }
                        .labelsHidden()
                        .frame(width: 80)
                        Button("添加") {
                            Task { await addMemory() }
                        }
                        .buttonStyle(.borderedProminent)
                        .controlSize(.small)
                        .disabled(newMemoryText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                    .padding(12)
                    Divider()
                    if memories.isEmpty {
                        ContentUnavailableView("暂无 Bot 记忆条目", systemImage: "brain")
                            .frame(maxWidth: .infinity, maxHeight: .infinity)
                    } else {
                        List(memories) { item in
                            HStack(alignment: .top, spacing: 8) {
                                Text(item.tier == "core" ? "核心" : "活跃")
                                    .font(.caption2.weight(.semibold))
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 2)
                                    .background(Capsule().fill(Color.accentColor.opacity(0.15)))
                                Text(item.text).font(.callout).textSelection(.enabled)
                                Spacer()
                                Button(role: .destructive) {
                                    Task { await deleteMemory(item.id) }
                                } label: {
                                    Image(systemName: "trash").font(.caption)
                                }
                                .buttonStyle(.borderless)
                            }
                            .padding(.vertical, 3)
                        }
                    }
                }
            }
        }
        .frame(minWidth: 780, minHeight: 520)
        .task { await reloadAll() }
    }

    private func reloadAll() async {
        do {
            let nb = try await fleet.fetchBotNotebook(serverProfileId: serverProfileId, botId: bot.id)
            notebookText = nb.notebook?.content ?? ""
            savedNotebookText = notebookText
            notebookRev = nb.notebook?.rev
            memories = try await fleet.fetchBotMemories(serverProfileId: serverProfileId, botId: bot.id)
        } catch {
            statusText = "加载失败：\(error.localizedDescription)"
        }
    }

    private func saveNotebook() async {
        saving = true
        statusText = "保存中…"
        defer { saving = false }
        do {
            let res = try await fleet.updateBotNotebook(serverProfileId: serverProfileId, botId: bot.id, content: notebookText, rev: notebookRev)
            notebookText = res.notebook?.content ?? notebookText
            savedNotebookText = notebookText
            notebookRev = res.notebook?.rev
            statusText = "已保存"
        } catch {
            statusText = "保存失败：\(error.localizedDescription)"
        }
    }

    private func addMemory() async {
        let trimmed = newMemoryText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        do {
            try await fleet.addBotMemory(serverProfileId: serverProfileId, botId: bot.id, text: trimmed, tier: newMemoryTier)
            newMemoryText = ""
            memories = try await fleet.fetchBotMemories(serverProfileId: serverProfileId, botId: bot.id)
            statusText = "已添加"
        } catch {
            statusText = "添加失败：\(error.localizedDescription)"
        }
    }

    private func deleteMemory(_ id: String) async {
        do {
            try await fleet.deleteBotMemory(serverProfileId: serverProfileId, botId: bot.id, memoryId: id)
            memories.removeAll { $0.id == id }
        } catch {
            statusText = "删除失败：\(error.localizedDescription)"
        }
    }

    private func rollover() async {
        rollingOver = true
        defer { rollingOver = false }
        do {
            let res = try await fleet.rolloverBotConversation(serverProfileId: serverProfileId, botId: bot.id, convKey: convKey)
            statusText = res.rolled ? "已开启新话题（保留状态本与记忆）" : "当前已是全新话题"
        } catch {
            statusText = "滚存失败：\(error.localizedDescription)"
        }
    }
}
