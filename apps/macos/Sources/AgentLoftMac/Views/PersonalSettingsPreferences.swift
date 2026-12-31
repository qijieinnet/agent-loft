import LoftKit
import SwiftUI

struct PersonalPreferences: View {
    let context: PersonalContext
    @ViewState private var action = PersonalAction()
    @ViewState private var memory: SettingValue = .null
    @ViewState private var history: SettingValue = .null
    @ViewState private var about = ""
    @ViewState private var models: [ConversationModelItem] = []
    @ViewState private var modelError: String? = nil
    @ViewState private var loadingModels = false
    @ViewState private var running: String? = nil

    private var config: SettingValue { memory["curate"] }
    private var when: String { config["when"].string ?? "" }
    private var agent: String { config["agent"].string ?? "auto" }
    private var enabled: Bool { memory["enabled"].bool == true }
    private var aboutLimit: Int { memory["limits"]["about"].int ?? 2000 }

    var body: some View {
        PersonalForm(action: action, load: load) {
            if memory != .null {
                Section {
                    Toggle("开启记忆", isOn: flag("enabled")).toggleStyle(.switch)
                    Text("用于 Web、飞书和微信私聊。共享 Bot、隔离群组与飞书群聊不使用个人记忆。")
                        .font(.caption).foregroundStyle(.secondary)
                }
                Section("关于我 · 始终置顶") {
                    TextEditor(text: $about).font(.body).frame(minHeight: 80)
                    HStack {
                        Text("\(about.utf16.count) / \(aboutLimit)").foregroundStyle(.secondary)
                        Spacer()
                        Button("还原") { about = memory["about"].string ?? "" }.disabled(about == memory["about"].string)
                        Button("保存") { save(["about": .string(about)]) }
                            .disabled(about.utf16.count > aboutLimit || about == memory["about"].string)
                    }
                }.settingsSection("about")
                automatic.settingsSection("automatic")
                consolidation
                Section("历史聊天索引") {
                    Toggle("参考历史聊天", isOn: flag("chatHistory")).toggleStyle(.switch)
                    HStack {
                        if history != .null {
                            Text("\(history["conversations"].int ?? 0) 段对话 · \(history["count"].int ?? 0) 条")
                        } else { Text("暂未取得索引统计").foregroundStyle(.secondary) }
                        Spacer()
                        Button("清空索引", role: .destructive) {
                            action.confirm("清空聊天记录索引？", "历史检索索引与对话摘要将永久删除，不影响原对话列表。以后只索引新的聊天。", "清空索引") {
                                try await context.api.settings(["account", "history"], method: "DELETE")
                                history = .null
                                action.notice = "索引已清空"
                                try await load()
                            }
                        }
                    }
                }
            }
        }
        .task(id: modelEngine) { await loadModels() }
        .preference(key: SettingsDirty.self, value: memory != .null && about != (memory["about"].string ?? ""))
    }

    private var modelEngine: String? {
        guard agent != "auto", when != "off" || config["consolidateWhen"].string != "off" else { return nil }
        return agent
    }

    private var automatic: some View {
        Section("自动整理") {
            Picker("整理时机", selection: choice("when")) {
                Text("每日汇总").tag("daily")
                Text("闲置触发").tag("idle")
                Text("仅手动").tag("manual")
                Text("关闭").tag("off")
            }.pickerStyle(.segmented)
            if when == "daily" {
                Picker("每日触发时间", selection: number("dailyHour")) {
                    ForEach(0..<24, id: \.self) { Text(String(format: "%02d:00", $0)).tag($0) }
                }
            } else if when == "idle" {
                let values = Set([10, 30, 60, 120, 240, config["idleMinutes"].int ?? 30]).sorted()
                Picker("闲置时长", selection: number("idleMinutes")) {
                    ForEach(values, id: \.self) { Text("\($0) 分钟").tag($0) }
                }
            }
            if when != "off" {
                Picker("对话范围", selection: choice("scope")) {
                    Text("全部对话").tag("all")
                    Text("指定专家").tag("experts")
                }
                if config["scope"].string == "experts" { expertChoices }
                Picker("执行引擎", selection: choice("agent")) {
                    Text("自动选择").tag("auto")
                    Text("Claude Code").tag("claude")
                    Text("Codex").tag("codex")
                    Text("WorkBuddy").tag("workbuddy")
                    Text("Pi").tag("pi")
                    Text("dsh").tag("dsh")
                    Text("OMP").tag("omp")
                }
                if agent != "auto" { modelPicker(false) }
            }
            if loadingModels { ProgressView("正在获取模型…").controlSize(.small) }
            if let modelError {
                HStack {
                    Text(modelError).foregroundStyle(.secondary).font(.caption)
                    Spacer()
                    Button("重新获取模型") { Task { await loadModels() } }
                }
            }
            runRow(false)
        }
    }

    private var expertChoices: some View {
        let choices = HandoffChoice.choices(agents: context.fleet.agentsByServer[context.server] ?? [],
                                            experts: context.fleet.expertsByServer[context.server] ?? [],
                                            order: context.fleet.expertOrderByServer[context.server] ?? [])
        return VStack(alignment: .leading, spacing: 6) {
            ForEach(choices) { item in expert(item.id, (item.icon.map { $0 + " " } ?? "") + item.name) }
            if choices.isEmpty { Text("暂无可用专家").foregroundStyle(.secondary) }
            if config["experts"].array.count >= 100 { Text("最多选择 100 位专家").foregroundStyle(.secondary) }
        }.toggleStyle(.checkbox)
    }

    private func expert(_ id: String, _ label: String) -> some View {
        Toggle(label, isOn: Binding(get: { config["experts"].array.contains(.string(id)) }, set: { on in
            var values = config["experts"].array
            if on { values.append(.string(id)) } else { values.removeAll { $0 == .string(id) } }
            configure(["experts": .array(values)])
        })).disabled(config["experts"].array.count >= 100 && !config["experts"].array.contains(.string(id)))
    }

    private var consolidation: some View {
        Section("定期整顿与画像") {
            Picker("整顿频率", selection: choice("consolidateWhen")) {
                Text("每周").tag("weekly")
                Text("每月").tag("monthly")
                Text("仅手动").tag("manual")
                Text("关闭").tag("off")
            }.pickerStyle(.segmented)
            if agent != "auto", config["consolidateWhen"].string != "off" { modelPicker(true) }
            runRow(true)
        }
    }

    private func modelPicker(_ consolidate: Bool) -> some View {
        let key = consolidate ? "consolidateModel" : "model"
        let current = config[key].string ?? ""
        return Picker(consolidate ? "整顿与画像模型" : "整理模型", selection: choice(key)) {
            Text(consolidate ? "沿用整理模型" : agent == "claude" ? "默认（Haiku）" : "默认轻量模型").tag("")
            if !current.isEmpty && !models.contains(where: { $0.id == current }) { Text(current).tag(current) }
            ForEach(models) { Text($0.label).tag($0.id) }
        }
    }

    private func runRow(_ consolidate: Bool) -> some View {
        let last = memory[consolidate ? "lastConsolidation" : "lastCuration"]
        let pending = memory["pending"].int ?? 0
        let title = consolidate ? "立即整顿" : pending > 0 ? "立即整理（\(pending)）" : "立即整理"
        let operation = consolidate ? "consolidate" : "curate"
        return HStack {
            VStack(alignment: .leading) {
                if last != .null { Text(last["at"].personalDate) }
                Text(last == .null ? "尚未运行" : result(last, consolidate))
            }.font(.caption).foregroundStyle(.secondary)
            Spacer()
            Button(running == operation ? (consolidate ? "整顿中…" : "整理中…") : title) {
                action.confirm(consolidate ? "立即整顿记忆？" : "立即整理对话？",
                               consolidate ? "模型将合并重复记忆，归档或移除过时条目。" : "将使用模型处理待整理的对话并更新记忆。",
                               title, destructive: false) {
                    running = operation
                    defer { running = nil }
                    let reply = try await context.api.settings(["account", "memory", operation], method: "POST")
                    if let error = reply["error"].string { action.error = (consolidate ? "整顿失败：" : "整理失败：") + error }
                    else { action.notice = result(reply, consolidate) }
                    try await load()
                }
            }.disabled(!enabled || (!consolidate && when == "off"))
        }
    }

    private func result(_ log: SettingValue, _ consolidate: Bool) -> String {
        if let error = log["error"].string { return "失败：\(error)" }
        if let skipped = log["skipped"].string { return skipped }
        if consolidate {
            let before = log["before"].int ?? 0
            let changed = ["merged", "updated", "archived", "removed"].contains { (log[$0].int ?? 0) > 0 }
            return changed ? "整顿前后：\(before) → \(log["after"].int ?? 0) 条" : "记忆已很整洁（\(before) 条）"
        }
        guard let count = log["conversations"].int, count > 0 else { return "暂无待整理对话" }
        return "\(count) 段对话 · 新增 \(log["added"].array.count) · 更新 \(log["updated"].array.count) · 删除 \(log["removed"].int ?? 0)"
    }

    private func flag(_ key: String) -> Binding<Bool> {
        Binding(get: { memory[key].bool == true }, set: { save([key: .bool($0)]) })
    }
    private func choice(_ key: String) -> Binding<String> {
        Binding(get: { config[key].string ?? (key == "consolidateWhen" ? "weekly" : "") }, set: { next in
            var patch: [String: SettingValue] = [key: .string(next)]
            if key == "agent" { patch["model"] = .string(""); patch["consolidateModel"] = .string("") }
            configure(patch)
        })
    }
    private func number(_ key: String) -> Binding<Int> {
        Binding(get: { config[key].int ?? 0 }, set: { configure([key: .number(Double($0))]) })
    }
    private func configure(_ patch: [String: SettingValue]) {
        save(["curate": .object(patch)], refreshPending: patch["scope"] != nil || patch["experts"] != nil)
    }
    private func save(_ patch: [String: SettingValue], refreshPending: Bool = false) {
        action.save {
            let keepDraft = patch["about"] == nil && about != (memory["about"].string ?? "")
            let updated = try await context.api.settings(["account", "memory"], method: "PUT", body: patch)
            memory = .object(memory.object.merging(updated.object) { _, new in new })
            if !keepDraft { about = memory["about"].string ?? "" }
            action.notice = "已保存"
            if refreshPending { try await loadMemory() }
        }
    }
    private func load() async throws {
        try await loadMemory()
        history = try await context.api.settings(["account", "history"])
    }
    private func loadMemory() async throws {
        let draft = memory != .null && about != (memory["about"].string ?? "")
        memory = try await context.api.settings(["account", "memory"])
        if !draft { about = memory["about"].string ?? "" }
    }
    private func loadModels() async {
        models = []
        modelError = nil
        loadingModels = modelEngine != nil
        guard let engine = modelEngine else { return }
        defer { if !Task.isCancelled && engine == modelEngine { loadingModels = false } }
        do {
            let items = try await context.fleet.agentModels(server: context.server, agent: engine)
            guard !Task.isCancelled, engine == modelEngine else { return }
            models = items.filter { !$0.id.isEmpty && $0.id != "default" }
        } catch {
            if !Task.isCancelled && engine == modelEngine { modelError = error.localizedDescription }
        }
    }
}
