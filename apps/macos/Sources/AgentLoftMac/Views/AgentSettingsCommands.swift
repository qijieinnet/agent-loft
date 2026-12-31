import LoftKit
import SwiftUI

struct AgentCommandList: Equatable {
    var rows: [SettingValue]

    static func normalize(_ name: String) -> String {
        var result = name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if result.first == "/" || result.first == "／" { result.removeFirst() }
        return result
    }

    static let reserved: Set<String> = Set(AgentSettingsContext.engines + [
        "new", "status", "stop", "model", "effort", "sessions", "resume", "fork", "agent", "expert", "cd", "pwd",
        "permission", "planmode", "autoedit", "web", "bot", "detach", "bind", "approve", "help"
    ])

    mutating func reset(_ defaults: [SettingValue]) {
        let custom = rows.filter { $0["source"] == .string("custom") }.map { command -> SettingValue in
            var fields = command.object
            fields["hidden"] = .bool(false)
            return .object(fields)
        }
        let names = Set(custom.map(\.agentName))
        rows = defaults.filter { $0["source"] == .string("agent-loft") } + custom
            + defaults.filter { $0["source"] == .string("agent") && !names.contains($0.agentName) }
    }

    mutating func update(_ command: AgentFields, at index: Int?) {
        if let index {
            rows[index] = .object(rows[index].object.merging(command) { _, new in new })
        } else {
            let last = rows.lastIndex { $0["source"] == .string("custom") }
                ?? rows.lastIndex { $0["source"] == .string("agent-loft") }
            rows.insert(.object(command.merging(["source": .string("custom"), "hidden": .bool(false)]) { _, new in new }), at: (last ?? -1) + 1)
        }
    }

    var preferences: SettingValue {
        .object([
            "order": .agentList(rows.map(\.agentName)),
            "hidden": .agentList(rows.filter { $0["hidden"].bool == true }.map(\.agentName)),
            "custom": .array(rows.compactMap { c in
                guard c["source"] == .string("custom") else { return nil }
                return .object(["name": c["name"], "description": c["description"], "prompt": c["prompt"]])
            })
        ])
    }
}

struct AgentCommands: View {
    let context: AgentSettingsContext
    let engine: String
    @Binding var dirty: Bool
    @ViewState private var commands = AgentCommandList(rows: [])
    @ViewState private var original = AgentCommandList(rows: [])
    @ViewState private var search = ""
    @ViewState private var editing: Int? = nil
    @ViewState private var editor = false
    @ViewState private var deleting: Int? = nil
    @ViewState private var resetting = false
    @ViewState private var showingSync = false
    @ViewState private var loaded = false
    @ViewState private var busy = false
    @ViewState private var failure = ""
    @ViewState private var saved = false

    private var path: [String] { ["agents", engine, "commands"] }
    private var matching: [Int] {
        let term = AgentCommandList.normalize(search)
        return commands.rows.indices.filter { index in
            let row = commands.rows[index]
            return term.isEmpty || ["name", "description", "prompt"].contains { row[$0].string?.localizedCaseInsensitiveContains(term) == true }
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                TextField("搜索命令、说明或提示词", text: $search).textFieldStyle(.roundedBorder)
                Button("添加命令", systemImage: "plus") { editing = nil; editor = true }
            }.padding().disabled(!loaded)
            if loaded {
                let matches = matching
                List {
                    ForEach(matches, id: \.self) { i in
                        if commands.rows.indices.contains(i) { row(commands.rows[i], index: i) }
                    }
                    .onMove { from, to in commands.rows.move(fromOffsets: from, toOffset: to) }
                    .moveDisabled(!AgentCommandList.normalize(search).isEmpty)
                }
                    .overlay {
                        if matches.isEmpty {
                            if search.isEmpty { Text("暂无命令，可添加自定义命令。") }
                            else { Button("没有匹配的命令，清除筛选") { search = "" } }
                        }
                    }
            } else {
                Spacer()
                if !busy { Button("重新读取") { Task { await load() } } }
                Spacer()
            }
            Divider()
            HStack {
                Button("恢复默认") { resetting = true }.disabled(!loaded)
                Button("飞书同步") { showingSync = true }
                    .popover(isPresented: $showingSync) { AgentCommandSync(api: context.api) }
                if !failure.isEmpty { Text(failure).foregroundStyle(.red).textSelection(.enabled) }
                else { Text(saved ? "已保存" : "隐藏后仍可手动输入。保存后同步到飞书。").font(.caption).foregroundStyle(.secondary) }
                Spacer()
                if busy { ProgressView().controlSize(.small) }
                Button("保存命令") { Task { await save() } }.buttonStyle(.borderedProminent).disabled(!dirty)
            }.padding()
        }
        .disabled(busy)
        .task { if !loaded { await load() } }
        .onChange(of: commands) { _, current in
            dirty = original != current
            if dirty { saved = false; failure = "" }
        }
        .sheet(isPresented: $editor) {
            AgentCommandEditor(entry: editing.map { commands.rows[$0] }, names: Set(commands.rows.map(\.agentName))) { item in
                commands.update(item, at: editing); search = ""
            }
        }
        .confirmationDialog("恢复默认顺序和显示？自定义命令将保留。", isPresented: $resetting, titleVisibility: .visible) {
            Button("恢复默认") { Task { await load(reset: true) } }
        }
        .confirmationDialog("删除这条自定义命令？保存后生效。", isPresented: Binding(
            get: { deleting != nil }, set: { if !$0 { deleting = nil } }
        ), titleVisibility: .visible, presenting: deleting) { i in
            Button("删除", role: .destructive) { commands.rows.remove(at: i) }
        }
    }

    private func row(_ command: SettingValue, index: Int) -> some View {
        let custom = command["source"] == .string("custom")
        let description = command["description"].string ?? ""
        return HStack {
            Toggle("显示 /\(command.agentName)", isOn: Binding(get: { command["hidden"].bool != true }, set: { shown in
                var values = command.object; values["hidden"] = .bool(!shown); commands.rows[index] = .object(values)
            })).labelsHidden().toggleStyle(.checkbox)
            VStack(alignment: .leading, spacing: 3) {
                HStack {
                    Text("/\(command.agentName) \(command["args"].string ?? "")").font(.body.monospaced())
                    if custom { Text("自定义").font(.caption).foregroundStyle(.secondary) }
                    if command["source"] == .string("agent") { Text(AgentSettingsContext.label(engine)).font(.caption).foregroundStyle(.secondary) }
                }
                Text(description.isEmpty ? command["prompt"].string ?? "无说明" : description)
                    .font(.caption).lineLimit(2).foregroundStyle(.secondary)
            }.opacity(command["hidden"].bool == true ? 0.55 : 1)
            Spacer()
            Menu {
                if custom {
                    Button("编辑…") { editing = index; editor = true }
                    Button("删除", role: .destructive) { deleting = index }
                    Divider()
                }
                Button("置顶") { move(index, to: 0) }.disabled(index == 0)
                Button("上移") { move(index, to: index - 1) }.disabled(index == 0)
                Button("下移") { move(index, to: index + 1) }.disabled(index + 1 == commands.rows.count)
            } label: { Image(systemName: "ellipsis.circle") }.menuStyle(.borderlessButton).fixedSize()
        }.padding(.vertical, 4)
    }

    private func move(_ index: Int, to target: Int) {
        let item = commands.rows.remove(at: index)
        commands.rows.insert(item, at: target)
    }

    private func load(reset: Bool = false) async {
        busy = true; failure = ""
        defer { busy = false }
        do {
            let result = try await context.api.settings(path, query: reset ? [URLQueryItem(name: "defaults", value: "1")] : [])
            guard case .array(let entries) = result["commands"] else { throw LoftAPIError.invalidResponse }
            if reset { commands.reset(entries); search = "" }
            else { commands = .init(rows: entries); original = commands; loaded = true }
        } catch { failure = error.localizedDescription }
    }

    private func save() async {
        busy = true; failure = ""
        defer { busy = false }
        do {
            _ = try await context.api.settings(["config"], method: "PUT", body: ["commands": .object([engine: commands.preferences])])
            original = commands; dirty = false; saved = true
        } catch { failure = error.localizedDescription }
    }
}

private struct AgentCommandSync: View {
    let api: LoftAPIClient
    @ViewState private var bots: [SettingValue] = []
    @ViewState private var failure = ""
    @ViewState private var loading = true
    @ViewState private var revision = 0

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text("飞书指令面板").font(.headline)
                Spacer()
                if loading { ProgressView().controlSize(.small) }
                Button("立即同步") { revision += 1 }.disabled(loading)
            }
            if !failure.isEmpty { Text(failure).foregroundStyle(.red) }
            else if !loading && bots.isEmpty { Text("没有运行中的飞书机器人。") }
            ForEach(bots, id: \.agentID) { bot in
                let status = bot["status"]
                Text(bot.agentName).fontWeight(.medium)
                switch status["state"].string {
                case "syncing": Text("正在同步…")
                case "error": Text(status["error"].string ?? "同步失败").foregroundStyle(.red)
                case "done":
                    Text("已同步 \(status["registered"].int ?? 0) 条，约 5～8 分钟后生效。")
                    if !status["skipped"].array.isEmpty { Text("已跳过：" + status["skipped"].agentStrings.joined(separator: "、")).foregroundStyle(.secondary) }
                default: Text("等待首次同步")
                }
            }
        }.padding().frame(width: 340)
        .task(id: revision) {
            loading = true; failure = ""
            defer { loading = false }
            do {
                if revision > 0 {
                    _ = try await api.settings(["feishu", "slash", "sync"], method: "POST")
                    try await Task.sleep(for: .milliseconds(500))
                }
                while !Task.isCancelled {
                    bots = try await api.settings(["feishu", "slash"])["bots"].array
                    guard bots.contains(where: { $0["status"]["state"] == .string("syncing") }) else { return }
                    try await Task.sleep(for: .seconds(2))
                }
            } catch { if !Task.isCancelled { failure = error.localizedDescription } }
        }
    }
}

private struct AgentCommandEditor: View {
    let entry: SettingValue?
    let names: Set<String>
    let apply: (AgentFields) -> Void
    @Environment(\.dismiss) private var dismiss
    @ViewState private var fields: AgentFields = [:]
    @ViewState private var failure: String? = nil

    var body: some View {
        VStack(spacing: 0) {
            Form {
                Section(entry == nil ? "添加命令" : "编辑命令") {
                    TextField("命令名", text: $fields.agentText("name"), prompt: Text("例如 review"))
                    TextField("说明", text: $fields.agentText("description"))
                }
                Section("提示词") {
                    TextEditor(text: $fields.agentText("prompt")).frame(minHeight: 132)
                    Text("$ARGUMENTS 会被替换为参数；不写则将参数附在末尾。").foregroundStyle(.secondary)
                }
            }.formStyle(.grouped)
            AgentSheetBar(action: "应用", failure: failure) { submit() }
        }.frame(width: 480, height: 420)
        .onAppear { fields = entry?.object ?? [:] }
    }

    private func submit() {
        let name = AgentCommandList.normalize(fields["name"]?.string ?? "")
        let prompt = fields["prompt"]?.string?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let desc = fields["description"]?.string?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if name.range(of: "^[a-z0-9][a-z0-9_-]{0,31}$", options: .regularExpression) == nil { failure = "使用字母或数字开头，可含 - 和 _，最长 32 字符。" }
        else if AgentCommandList.reserved.contains(name) || (names.contains(name) && entry?.agentName != name) { failure = "/\(name) 已被占用。" }
        else if prompt.isEmpty || prompt.utf16.count > 20000 { failure = "请填写 1 到 20000 字的提示词。" }
        else if desc.utf16.count > 200 { failure = "说明不能超过 200 字。" }
        else { apply(["name": .string(name), "description": .string(desc), "prompt": .string(prompt)]); dismiss() }
    }
}
