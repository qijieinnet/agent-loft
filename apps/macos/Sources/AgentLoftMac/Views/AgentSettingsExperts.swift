import AppKit
import LoftKit
import SwiftUI
import UniformTypeIdentifiers

private struct ExpertSheet: Identifiable {
    enum Mode { case create, edit, copy, inspect, tools }
    let id = UUID()
    let mode: Mode
    var entry: SettingValue = .null
}

struct AgentExpertList: View {
    let context: AgentSettingsContext
    @ViewState private var data: SettingValue = .null
    @ViewState private var entries: [SettingValue] = []
    @ViewState private var sheet: ExpertSheet? = nil
    @ViewState private var deleting: SettingValue? = nil
    @ViewState private var loading = false
    @ViewState private var failure = ""
    @ViewState private var revision = 0
    @Environment(\.openSettingsPage) private var openPage
    @ViewState private var saving = false

    private var inactive: [AgentDescriptor] {
        guard context.admin else { return [] }
        return (context.fleet.agentsByServer[context.server] ?? []).filter { !$0.enabled || $0.allowed == false }
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                if loading { ProgressView().controlSize(.small) }
                else if !failure.isEmpty { Text(failure).foregroundStyle(.red).textSelection(.enabled) }
                else if data["engines"].array.isEmpty { Text("请先启用支持自定义专家的引擎。").foregroundStyle(.secondary) }
                else { Text("拖动排序，修改自动保存。").foregroundStyle(.secondary) }
                Spacer()
                Button("刷新", systemImage: "arrow.clockwise") { revision += 1 }.labelStyle(.iconOnly)
                Button("新建专家", systemImage: "plus") { sheet = .init(mode: .create) }
                    .buttonStyle(.borderedProminent).disabled(data["engines"].array.isEmpty)
            }.padding()
            List {
                ForEach(entries, id: \.agentID) { entry in row(entry) }
                    .onMove(perform: move)
                if !inactive.isEmpty {
                    Section("其他引擎") {
                        ForEach(inactive) { agent in
                            HStack {
                                Text(AgentSettingsContext.label(agent.id))
                                Text(agent.enabled ? "已绑定" : "未启用").foregroundStyle(.secondary)
                                Spacer()
                                Button("实例配置") { openPage("engines/" + agent.id) }
                                Button("斜杠命令") { openPage("commands/" + agent.id) }
                            }
                        }
                    }
                }
            }
        }
        .disabled(loading || saving)
        .settingsSaving(saving)
        .task(id: revision) { await load() }
        .sheet(item: $sheet) { item in
            ExpertEditor(context: context, data: data, sheet: item) { sheet = nil; revision += 1; context.refresh() }
        }
        .confirmationDialog("删除专家「\(deleting?.agentName ?? "")」？", isPresented: Binding(
            get: { deleting != nil }, set: { if !$0 { deleting = nil } }
        ), titleVisibility: .visible, presenting: deleting) { item in
            Button("删除", role: .destructive) { Task { await remove(item.agentID) } }
        } message: { _ in Text("旧对话将无法继续发消息，相关定时任务会暂停。") }
    }

    private func row(_ entry: SettingValue) -> some View {
        let builtin = entry["engine"].string == entry.agentID
        let editable = entry["editable"].bool != false
        let mode: ExpertSheet.Mode = editable ? .edit : .inspect
        return HStack(spacing: 10) {
            Image(systemName: "line.3.horizontal").foregroundStyle(.tertiary)
            ExpertAvatar(context: context, entry: entry).frame(width: 32, height: 32)
            VStack(alignment: .leading, spacing: 3) {
                HStack {
                    Text(entry.agentName).fontWeight(.medium)
                    if builtin { Text("内置").font(.caption).foregroundStyle(.secondary) }
                    if entry["shared"].bool == true { Text(editable ? "已共享" : "共享").font(.caption).foregroundStyle(.secondary) }
                }
                if !builtin {
                    Text(summary(entry)).font(.caption).foregroundStyle(.secondary).lineLimit(2)
                    if let desc = entry["description"].string, !desc.isEmpty { Text(desc).lineLimit(2).foregroundStyle(.secondary) }
                }
            }
            Spacer()
            if builtin { Button("设置") { openPage("defaults/" + entry.agentID) } }
            else {
                if entry["shared"].bool == true { Button("我的工具") { sheet = .init(mode: .tools, entry: entry) } }
                Button(editable ? "编辑" : "查看") { sheet = .init(mode: mode, entry: entry) }
            }
            Menu {
                if !builtin {
                    Button("复制一份…") { sheet = .init(mode: .copy, entry: entry) }.disabled(data["engines"].array.isEmpty)
                    if editable { Button("删除…", role: .destructive) { deleting = entry } }
                    Divider()
                } else if context.admin {
                    Button("实例配置…") { openPage("engines/" + entry.agentID) }
                    Button("斜杠命令…") { openPage("commands/" + entry.agentID) }
                }
                Button("上移") { move(entry, down: false) }.disabled(entries.first?.agentID == entry.agentID)
                Button("下移") { move(entry, down: true) }.disabled(entries.last?.agentID == entry.agentID)
            } label: { Image(systemName: "ellipsis.circle") }.menuStyle(.borderlessButton).fixedSize()
        }.padding(.vertical, 5)
    }

    private func summary(_ item: SettingValue) -> String {
        var parts = [AgentSettingsContext.label(item["engine"].string ?? "")]
        if let label = data["access"].array.first(where: { $0["id"] == item["access"] })?["label"].string { parts.append(label) }
        if let model = item["model"].string, !model.isEmpty { parts.append(model) }
        for (key, unit) in [("skills", "技能"), ("mcp", "MCP"), ("subagents", "子智能体")] where !item[key].array.isEmpty {
            parts.append("\(item[key].array.count) 个\(unit)")
        }
        if item["engine"] == .string("codex") {
            let tools = item["codexTools"].agentStrings
            parts += ExpertEditor.codexTools.compactMap { tools.contains($0.0) ? $0.1 : nil }
        }
        if item["memory"].bool == false { parts.append("不带记忆") }
        return parts.joined(separator: " · ")
    }

    private func load() async {
        loading = true; failure = ""
        defer { loading = false }
        do {
            data = try await context.api.settings(["experts"])
            let rank = Dictionary(data["expertOrder"].agentStrings.enumerated().map { ($0.element, $0.offset) }, uniquingKeysWith: min)
            entries = (data["builtin"].array + data["experts"].array).sorted { (rank[$0.agentID] ?? .max) < (rank[$1.agentID] ?? .max) }
        } catch { failure = error.localizedDescription }
    }

    private func move(_ entry: SettingValue, down: Bool) {
        guard let index = entries.firstIndex(where: { $0.agentID == entry.agentID }) else { return }
        move(IndexSet(integer: index), index + (down ? 2 : -1))
    }

    private func move(_ from: IndexSet, _ to: Int) {
        guard !loading, !saving else { return }
        let before = entries
        entries.move(fromOffsets: from, toOffset: to)
        guard entries != before else { return }
        let ids = entries.map(\.agentID)
        let visible = Set(ids)
        let order = ids + data["expertOrder"].agentStrings.filter { !visible.contains($0) }
        saving = true; failure = ""
        Task {
            defer { saving = false }
            do {
                let result = try await context.api.settings(["experts", "order"], method: "PUT", body: ["order": .agentList(order)])
                var updated = data.object
                updated["expertOrder"] = result["order"]
                data = .object(updated)
                context.refresh()
            } catch { entries = before; failure = error.localizedDescription }
        }
    }

    private func remove(_ id: String) async {
        saving = true
        defer { saving = false }
        do {
            _ = try await context.api.settings(["experts", id], method: "DELETE")
            entries.removeAll { $0.agentID == id }
            context.refresh(); await load()
        } catch { failure = error.localizedDescription }
    }
}

private struct ExpertAvatar: View {
    let context: AgentSettingsContext
    let entry: SettingValue
    var replacement: String? = nil
    @ViewState private var image: NSImage? = nil

    static func fetch(_ entry: SettingValue, api: LoftAPIClient) async throws -> Data {
        let version = URLComponents(string: entry["avatar"].string ?? "")?.queryItems?.first { $0.name == "v" }?.value ?? ""
        return try await api.expertAvatar(id: entry.agentID, version: version)
    }

    var body: some View {
        Group {
            if let image { Image(nsImage: image).resizable().scaledToFill().clipShape(Circle()) }
            else { Image(systemName: "person.crop.circle").resizable().foregroundStyle(.secondary) }
        }.task(id: replacement ?? entry["avatar"].string) {
            image = nil
            if let replacement {
                if let data = Data(base64Encoded: String(replacement.dropFirst("data:image/png;base64,".count))) { image = NSImage(data: data) }
            } else if entry["avatar"].string?.isEmpty == false, let bytes = try? await Self.fetch(entry, api: context.api), !Task.isCancelled {
                image = NSImage(data: bytes)
            }
        }
    }
}

private struct ExpertEditor: View {
    let context: AgentSettingsContext
    let data: SettingValue
    let sheet: ExpertSheet
    let done: () -> Void
    @Environment(\.dismiss) private var dismiss
    @ViewState private var fields: AgentFields = [:]
    @ViewState private var original: AgentFields = [:]
    @ViewState private var models: [ConversationModelItem] = []
    @ViewState private var busy = false
    @ViewState private var failure: String? = nil
    @ViewState private var browse = false
    @ViewState private var avatarPicker = false
    @ViewState private var modelFailure = ""
    private var source: SettingValue { sheet.entry }
    private var engine: String { fields["engine"]?.string ?? "" }
    private var creating: Bool { sheet.mode == .copy || sheet.mode == .create }
    private var toolsOnly: Bool { sheet.mode == .tools }
    private var inspect: Bool { sheet.mode == .inspect }
    private var engines: [String] { data["engines"].agentStrings }
    static let codexTools = [("image_generation", "生图"), ("multi_agent", "子智能体"), ("browser", "操作浏览器"), ("computer_use", "操作桌面"), ("apps", "插件和应用")]
    @ViewState private var loadingModels = false
    @ViewState private var modelRetry = 0
    @ViewState private var unsharing = false

    var body: some View {
        VStack(spacing: 0) {
            Text(creating ? "新建专家" : source.agentName + (toolsOnly ? " · 我的工具" : "")).font(.headline).padding()
            Form {
                if inspect { sharedDetails }
                else if !engine.isEmpty {
                    if !toolsOnly { identity; modelSection; permissions }
                    else { Text("仅影响你使用这个专家时加载的工具。共享不会转交其他账号的凭据。").foregroundStyle(.secondary) }
                    AgentToolFields(data: data, engine: engine, expert: creating ? "" : source.agentID, admin: context.admin, fields: $fields)
                    if !toolsOnly { extras }
                }
            }.formStyle(.grouped).disabled(busy)
            if inspect {
                Button("完成") { dismiss() }.keyboardShortcut(.cancelAction).padding()
            } else {
                AgentSheetBar(action: creating ? "创建" : "保存", disabled: engine.isEmpty, busy: busy, failure: failure, dirty: fields != original) {
                    if !creating && !toolsOnly && source["shared"].bool == true && fields["shared"] == .bool(false) { unsharing = true }
                    else { Task { await save() } }
                }
            }
        }
        .frame(width: 580, height: 560)
        .onAppear { if fields.isEmpty { initialize() } }
        .confirmationDialog("取消共享后，其他账号的旧对话将无法继续调用此专家。", isPresented: $unsharing, titleVisibility: .visible) {
            Button("取消共享并保存", role: .destructive) { Task { await save() } }
        }
        .task(id: "\(engine):\(modelRetry)") {
            guard !engine.isEmpty, !toolsOnly, !inspect else { return }
            loadingModels = true; modelFailure = ""; models = []
            defer { if !Task.isCancelled { loadingModels = false } }
            do {
                let list = try await context.api.fetchAgentModels(agent: engine)
                if !Task.isCancelled { models = list }
            } catch { if !Task.isCancelled { modelFailure = error.localizedDescription } }
        }
        .fileImporter(isPresented: $avatarPicker, allowedContentTypes: [.image]) { result in
            do {
                let url = try result.get()
                let scoped = url.startAccessingSecurityScopedResource()
                defer { if scoped { url.stopAccessingSecurityScopedResource() } }
                guard let image = NSImage(contentsOf: url) else { throw CocoaError(.fileReadCorruptFile) }
                fields["avatar"] = .string(try avatarDataURL(image))
            } catch { failure = error.localizedDescription }
        }
        .sheet(isPresented: $browse) { WorkspaceDirectoryBrowser(server: context.server, fleet: context.fleet, path: $fields.agentText("cwd")) }
    }

    @ViewBuilder private var sharedDetails: some View {
        Section("共享专家 · 由创建者维护") {
            LabeledContent("引擎", value: AgentSettingsContext.label(source["engine"].string ?? ""))
            Text(source["description"].string ?? "").textSelection(.enabled)
            ForEach(Self.codexTools, id: \.0) { tool in
                if source["codexTools"].agentStrings.contains(tool.0) { Text(tool.1 + (Self.restricted(tool.0) ? "（仅管理员）" : "")) }
            }
        }
        Section("提示词") { Text(source["prompt"].string ?? "").textSelection(.enabled) }
    }

    private var identity: some View {
        Section("基本信息") {
            HStack {
                ExpertAvatar(context: context, entry: source, replacement: fields["avatar"]?.string).frame(width: 40, height: 40)
                Button("选择头像…") { avatarPicker = true }
                if !(fields["avatar"]?.string ?? source["avatar"].string ?? "").isEmpty { Button("移除") { fields["avatar"] = .string("") } }
                TextField("名称", text: $fields.agentText("name"))
            }
            TextField("说明", text: $fields.agentText("description"), axis: .vertical)
            Toggle("共享给所有账号", isOn: $fields.agentFlag("shared"))
            if fields["shared"]?.bool == true { Text("其他账号能查看设定和提示词，需自行配置工具和凭据。子智能体也需先共享。").font(.caption).foregroundStyle(.secondary) }
        }
    }

    private var modelSection: some View {
        Section("模型和提示词") {
            if creating {
                Picker("引擎", selection: Binding(get: { engine }, set: { next in
                    guard next != engine else { return }
                    fields["engine"] = .string(next); fields["model"] = .string(""); fields["effort"] = .string("")
                    let personal = Set(data["mcp"].array.map(\.agentID))
                    fields["mcp"] = .agentList((fields["mcp"]?.agentStrings ?? []).filter(personal.contains))
                })) {
                    ForEach(engines, id: \.self) { Text(AgentSettingsContext.label($0)).tag($0) }
                }
            } else { LabeledContent("引擎", value: AgentSettingsContext.label(engine)) }
            if loadingModels { ProgressView("正在读取模型…").controlSize(.small) }
            else {
                AgentModelPicker(models: models, model: $fields.agentText("model"), effort: $fields.agentText("effort"), expert: true)
                if !modelFailure.isEmpty {
                    HStack { Text(modelFailure).foregroundStyle(.secondary); Button("重试") { modelRetry += 1 } }
                }
            }
            Text("提示词").font(.callout)
            TextEditor(text: $fields.agentText("prompt")).frame(minHeight: 120)
            if engine == "claude" || engine == "pi" {
                Picker("基础提示词", selection: $fields.agentText("basePrompt", "lean")) {
                    Text("只用上面的提示词").tag("lean")
                    Text("追加到 \(AgentSettingsContext.label(engine)) 原装提示词后").tag("claude_code")
                }
            }
        }
    }

    private static func restricted(_ id: String) -> Bool { ["browser", "computer_use", "apps"].contains(id) }

    @ViewBuilder private var permissions: some View {
        Section("权限和能力") {
            if engine == "claude" || engine == "codex" { Toggle("联网搜索", isOn: $fields.agentFlag("webSearch", true)) }
            if engine == "claude" { Toggle("读网页", isOn: $fields.agentFlag("webFetch", true)) }
            Picker("文件权限上限", selection: $fields.agentText("access", "web")) {
                Text("不访问文件").tag("web")
                Text("只读").tag("read")
                Text("读写").tag("edit")
                Text("读写并跑命令").tag("exec")
            }
            if fields["access"] == .string("exec") {
                Text("执行命令可能修改任意文件；需要授权时会弹卡确认。").font(.caption).foregroundStyle(.secondary)
            }
            if fields["access"] != .string("web") {
                HStack {
                    TextField("定时任务默认目录", text: $fields.agentText("cwd"), prompt: Text("工作区根目录"))
                    Button("选择…") { browse = true }
                }
            }
            Toggle("使用聊天者自己的个人记忆", isOn: $fields.agentFlag("memory", true))
        }
        if engine == "codex" {
            Section("Codex 扩展能力") {
                ForEach(Self.codexTools, id: \.0) { tool in
                    let local = Self.restricted(tool.0)
                    Toggle(tool.1 + (local ? "（管理员）" : ""), isOn: $fields.agentContains("codexTools", tool.0)).disabled(local && !context.admin)
                }
                Text("管理员能力使用服务器上的桌面、浏览器和账号，其他账号使用共享专家时不会开启。").font(.caption).foregroundStyle(.secondary)
            }
        }
    }

    @ViewBuilder private var extras: some View {
        if engine == "claude" {
            Section("子智能体 · 权限不得超过主专家") {
                let others = data["experts"].array.filter { $0["engine"] == .string("claude") && $0["editable"].bool != false && (creating || $0.agentID != source.agentID) }
                if others.isEmpty { Text("没有其他可用的 Claude 专家。").foregroundStyle(.secondary) }
                ForEach(others, id: \.agentID) { item in
                    let selected = fields["subagents"]?.agentStrings.contains(item.agentID) == true
                    let reason = subagentRestriction(item)
                    Toggle(item.agentName, isOn: $fields.agentContains("subagents", item.agentID))
                        .disabled(!selected && reason != nil).help(item["description"].string ?? "")
                    if let reason { Text(reason).font(.caption).foregroundStyle(.secondary) }
                }
            }
        }
        Section("新对话页") {
            TextField("欢迎语", text: $fields.agentText("welcome"), axis: .vertical)
            Text("快捷提问 · 每行一条，支持「标题｜提示词」，用 ___ 留空待填").foregroundStyle(.secondary)
            TextEditor(text: $fields.agentText("quick")).frame(minHeight: 78)
        }
    }

    private func subagentRestriction(_ item: SettingValue) -> String? {
        if fields["shared"] == .bool(true) && item["shared"].bool != true { return "共享专家只能选择已共享的子智能体。" }
        let levels = data["access"].array.map(\.agentID)
        if let child = levels.firstIndex(of: item["access"].string ?? ""),
           let parent = levels.firstIndex(of: fields["access"]?.string ?? "web"), child > parent { return "文件权限超过主专家。" }
        return nil
    }

    private func initialize() {
        var values = source.object
        values.removeValue(forKey: "avatar")
        if creating {
            if sheet.mode == .copy {
                values["name"] = .string(source.agentName + " 副本"); values["shared"] = .bool(false)
                if source["editable"].bool == false { values["subagents"] = .array([]) }
            }
            if !engines.contains(source["engine"].string ?? "") {
                values["engine"] = .string(engines.first ?? ""); values["model"] = .string(""); values["effort"] = .string("")
            }
        }
        values["access"] = values["access"] ?? .string("web")
        if !context.admin { values["codexTools"] = .agentList(source["codexTools"].agentStrings.filter { !Self.restricted($0) }) }
        values["quick"] = .string(source["quickPrompts"].array.map { item in
            let prompt = item["prompt"].string ?? ""
            let title = item["title"].string ?? ""
            return title.isEmpty || title == String(prompt.prefix(20)) ? prompt : title + "｜" + prompt
        }.joined(separator: "\n"))
        original = values; fields = values
    }


    private func save() async {
        busy = true; failure = nil
        defer { busy = false }
        do {
            if toolsOnly {
                var body: AgentFields = ["skills": fields["skills"] ?? .array([]), "mcp": fields["mcp"] ?? .array([])]
                body["memoAccess"] = fields["memoAccess"]
                _ = try await context.api.settings(["experts", source.agentID, "tools"], method: "PUT", body: body)
            } else {
                if let problem = AgentExpertPolicy.validation(fields, limits: data["limits"]) { failure = problem; return }
                let allowed: Set<String> = ["name", "description", "avatar", "engine", "model", "effort", "shared", "prompt", "basePrompt", "access", "cwd", "webSearch", "webFetch", "skills", "mcp", "memory", "memoAccess", "welcome", "quickPrompts", "subagents", "codexTools"]
                var body = fields.filter { allowed.contains($0.key) && (creating || original[$0.key] != $0.value) }
                if engine != "claude" { body.removeValue(forKey: "subagents") }
                if engine != "codex" { body.removeValue(forKey: "codexTools") }
                if fields["quick"] != original["quick"] {
                    body["quickPrompts"] = .array(AgentExpertPolicy.quickPrompts(fields["quick"]?.string ?? ""))
                }
                if sheet.mode == .copy && body["avatar"] == nil && source["avatar"].string?.isEmpty == false {
                    let bytes = try await ExpertAvatar.fetch(source, api: context.api)
                    guard let image = NSImage(data: bytes) else { throw CocoaError(.fileReadCorruptFile) }
                    body["avatar"] = .string(try avatarDataURL(image))
                }
                _ = try await context.api.settings(creating ? ["experts"] : ["experts", source.agentID], method: creating ? "POST" : "PATCH", body: body)
            }
            done()
        } catch { failure = error.localizedDescription }
    }
}

enum AgentExpertPolicy {
    static func quickPrompts(_ text: String) -> [SettingValue] {
        text.components(separatedBy: .newlines).compactMap { line in
            let value = line.trimmingCharacters(in: .whitespaces)
            guard !value.isEmpty else { return nil }
            if let split = value.firstIndex(of: "｜") ?? value.firstIndex(of: "|"), split != value.startIndex {
                return .object(["title": .string(value[..<split].trimmingCharacters(in: .whitespaces)),
                                "prompt": .string(value[value.index(after: split)...].trimmingCharacters(in: .whitespaces))])
            }
            return .object(["prompt": .string(value)])
        }
    }

    static func validation(_ fields: AgentFields, limits: SettingValue) -> String? {
        if (fields["name"]?.string ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return "给专家起个名字。" }
        for (key, label) in [("name", "名称"), ("description", "说明"), ("welcome", "欢迎语"), ("prompt", "提示词")] {
            if let max = limits[key].int, let text = fields[key]?.string, text.trimmingCharacters(in: .whitespacesAndNewlines).utf16.count > max {
                return "\(label)最多 \(max) 个字。"
            }
        }
        let quick = quickPrompts(fields["quick"]?.string ?? "")
        if let max = limits["quickPrompts"].int, quick.count > max { return "快捷提问最多 \(max) 个。" }
        if quick.contains(where: { $0["prompt"].string == "" }) { return "快捷提问的提示词不能为空。" }
        return nil
    }
}

@MainActor func avatarDataURL(_ image: NSImage) throws -> String {
    let size = min(image.size.width, image.size.height)
    guard size > 0, let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 128, pixelsHigh: 128, bitsPerSample: 8,
        samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0),
        let graphics = NSGraphicsContext(bitmapImageRep: bitmap) else { throw CocoaError(.fileReadCorruptFile) }
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = graphics
    graphics.imageInterpolation = .high
    image.draw(in: NSRect(x: 0, y: 0, width: 128, height: 128), from: NSRect(x: (image.size.width - size) / 2, y: (image.size.height - size) / 2, width: size, height: size), operation: .copy, fraction: 1)
    NSGraphicsContext.restoreGraphicsState()
    guard let bytes = bitmap.representation(using: .png, properties: [:]) else { throw CocoaError(.fileReadCorruptFile) }
    return "data:image/png;base64," + bytes.base64EncodedString()
}
