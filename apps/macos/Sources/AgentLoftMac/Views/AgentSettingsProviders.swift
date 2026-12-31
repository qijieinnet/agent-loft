import AppKit
import LoftKit
import SwiftUI

struct AgentPiCredentials: View {
    let api: LoftAPIClient
    @Binding var key: String
    let changed: () -> Void
    @ViewState private var providers: [SettingValue] = []
    @ViewState private var selected = ""
    @ViewState private var oauth = ""
    @ViewState private var login = false
    @ViewState private var saving = false
    @ViewState private var switchTo = ""
    @ViewState private var message = ""
    @ViewState private var deleting: SettingValue? = nil
    @ViewState private var busy = false
    @ViewState private var failure = ""
    private var path: [String] { ["agents", "pi", "providers"] }
    private var keyable: [SettingValue] { providers.filter { $0["apiKey"].bool == true && $0["custom"].bool != true } }
    private var accounts: [SettingValue] { providers.filter { $0["oauth"].string != nil } }
    private static let preferred = ["deepseek", "zai-coding-cn", "kimi-coding", "moonshotai-cn", "qwen-token-plan-cn", "minimax-cn", "xiaomi-token-plan-cn", "openrouter", "anthropic", "openai", "google"]

    var body: some View {
        Section("Pi 模型服务商 · 整台服务器共用") {
            Text("凭据保存在服务器 data/pi/auth.json，Key 不回显。也可设置服务环境变量并重启。Pi 执行命令时没有沙箱。")
                .font(.caption).foregroundStyle(.secondary).settingsSection("pi-providers")
            let ready = providers.filter { $0["configured"].bool == true && $0["custom"].bool != true }
            if ready.isEmpty && !busy && failure.isEmpty { Text("尚未配置服务商，请填写 Key 或登录订阅账号。").foregroundStyle(.secondary) }
            ForEach(ready, id: \.agentID) { provider in
                HStack {
                    Text(provider.agentName)
                    Text("\(provider["models"].int ?? 0) 个模型").foregroundStyle(.secondary)
                    Spacer()
                    if let stored = provider["stored"].string {
                        Text(stored == "oauth" ? "已登录" : "已保存 Key").font(.caption)
                        Button("删除", role: .destructive) { deleting = provider }
                    } else { Text("环境变量 / 云凭据").foregroundStyle(.secondary) }
                }
            }
            if !keyable.isEmpty {
                Picker("服务商", selection: Binding(get: { selected }, set: { next in
                    if key.isEmpty { selected = next } else if next != selected { switchTo = next }
                })) {
                    ForEach(keyable, id: \.agentID) { provider in
                        Text(provider.agentName + (provider["configured"].bool == true ? "（替换凭据）" : "")).tag(provider.agentID)
                    }
                }.onChange(of: selected) { _, _ in key = "" }
                HStack {
                    SecureField("API Key", text: $key)
                    Button("保存 Key") { Task { await mutate(selected, remove: false) } }.disabled(key.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
            if !accounts.isEmpty {
                HStack {
                    Picker("订阅账号", selection: $oauth) {
                        ForEach(accounts, id: \.agentID) { provider in
                            Text((provider["oauth"].string ?? provider.agentName) + (provider["stored"] == .string("oauth") ? "（已登录，重新登录）" : "")).tag(provider.agentID)
                        }
                    }
                    Button("登录…") { login = true }
                }
            }
            if !message.isEmpty { Text(message).font(.caption).foregroundStyle(.secondary) }
            if busy { ProgressView().controlSize(.small) }
            if !failure.isEmpty {
                HStack { Text(failure).foregroundStyle(.red); Button("重新读取") { Task { await load() } } }
            }
        }
        .disabled(busy)
        .task { await load() }
        .settingsSaving(saving)
        .confirmationDialog("放弃未保存的 Key 并切换服务商？", isPresented: Binding(
            get: { !switchTo.isEmpty }, set: { if !$0 { switchTo = "" } }
        ), titleVisibility: .visible, presenting: switchTo) { next in
            Button("放弃并切换", role: .destructive) { selected = next }
        }
        .sheet(isPresented: $login) {
            AgentLogin(api: api, provider: oauth) {
                login = false; changed(); message = "订阅账号已登录，模型列表将在一分钟内更新。"; Task { await load() }
            }
        }
        .confirmationDialog("删除 \(deleting?.agentName ?? "") 的凭据？相关模型将无法使用。", isPresented: Binding(
            get: { deleting != nil }, set: { if !$0 { deleting = nil } }
        ), titleVisibility: .visible, presenting: deleting) { provider in
            Button("删除", role: .destructive) { Task { await mutate(provider.agentID, remove: true) } }
        }
    }

    private func load() async {
        busy = true; failure = ""
        defer { busy = false }
        do {
            providers = try await api.settings(path)["providers"].array.sorted { a, b in
                let left = Self.preferred.firstIndex(of: a.agentID) ?? Int.max
                let right = Self.preferred.firstIndex(of: b.agentID) ?? Int.max
                return left == right ? a.agentName.localizedStandardCompare(b.agentName) == .orderedAscending : left < right
            }
            if !keyable.contains(where: { $0.agentID == selected }) { selected = keyable.first?.agentID ?? "" }
            if !accounts.contains(where: { $0.agentID == oauth }) { oauth = accounts.first?.agentID ?? "" }
        } catch { failure = error.localizedDescription }
    }

    private func mutate(_ id: String, remove: Bool) async {
        let value = key.trimmingCharacters(in: .whitespacesAndNewlines)
        if !remove && (value.isEmpty || value.utf16.count > 4096 || value.contains(where: \.isWhitespace)) {
            failure = "Key 不能为空、包含空格或超过 4096 字符。"; return
        }
        busy = true; saving = true; failure = ""; message = ""
        defer { busy = false; saving = false }
        do {
            _ = try await api.settings(path + [id], method: remove ? "DELETE" : "PUT", body: remove ? nil : ["key": .string(value)])
            if !remove { key = "" }
            message = remove ? "已删除凭据。" : "已保存，模型列表将在一分钟内更新。"
            changed(); await load()
        } catch { failure = error.localizedDescription }
    }
}

struct AgentProviderPolicy {
    let engine: String
    var path: [String] { ["agents", engine, engine == "pi" ? "custom" : "models-config"] }
    var providers: [String] { engine == "pi" ? path : path + ["providers"] }
    var discover: [String] { engine == "pi" ? ["agents", engine, "custom-discover"] : path + ["discover"] }

    func idProblem(_ id: String) -> String? {
        if engine == "pi" {
            return id.range(of: "^[a-z0-9][a-z0-9-]{0,40}$", options: .regularExpression) == nil
                ? "ID 以小写字母或数字开头，可含 -，最长 41 字符。" : nil
        }
        return id.range(of: "^[a-zA-Z0-9][a-zA-Z0-9._-]{0,60}$", options: .regularExpression) == nil
            ? "ID 以字母或数字开头，可含 .、_ 和 -，最长 61 字符。" : nil
    }

    // The saved credential is never returned by the form API. Only an explicit clear sends an empty replacement.
    static func credential(existingID: String?, key: String, clear: Bool, discovery: Bool) -> AgentFields {
        let trimmed = key.trimmingCharacters(in: .whitespacesAndNewlines)
        if clear { return ["apiKey": .string("")] }
        if !trimmed.isEmpty { return ["apiKey": .string(trimmed)] }
        if let existingID { return discovery ? ["id": .string(existingID)] : [:] }
        return ["apiKey": .string("")]
    }
}

struct AgentProviders: View {
    let api: LoftAPIClient
    let engine: String
    let changed: () -> Void
    @ViewState private var data: SettingValue = .null
    @ViewState private var entry: SettingValue = .null
    @ViewState private var editing = false
    @ViewState private var deleting: SettingValue? = nil
    @ViewState private var yaml = false
    @ViewState private var removing = false
    @ViewState private var busy = false
    @ViewState private var failure = ""
    private var policy: AgentProviderPolicy { AgentProviderPolicy(engine: engine) }

    var body: some View {
        Section(engine == "pi" ? "自定义服务商" : "模型服务商 · models.yml") {
            if engine == "omp" {
                Text("使用 OMP 自己的 models.yml，与 Pi 配置独立。可通过表单或 YAML 编辑。")
                    .font(.caption).foregroundStyle(.secondary).settingsSection("omp-models")
            }
            if let path = data["path"].string { Text(path).font(.caption.monospaced()).textSelection(.enabled) }
            if data != .null && data["parseError"] == .null && data["providers"].array.isEmpty {
                Text("暂无自定义服务商，可添加网关或本地模型服务。").foregroundStyle(.secondary)
            }
            if data["parseError"] != .null { Text("YAML 语法错误，请打开 YAML 修复。").foregroundStyle(.red) }
            ForEach(data["providers"].array, id: \.agentID) { item in
                HStack {
                    VStack(alignment: .leading) {
                        Text(item.agentName + " · \(item["models"].array.count) 个模型" + (item["hasKey"].bool == true ? " · 已填 Key" : ""))
                        Text([item.agentID, item["api"].string, item["baseUrl"].string].compactMap { $0 }.joined(separator: " · "))
                            .font(.caption).foregroundStyle(.secondary).lineLimit(1)
                    }
                    Spacer()
                    Button("编辑…") { entry = item; editing = true }
                    Button("删除…", role: .destructive) { deleting = item }
                }
            }
            if !failure.isEmpty { Text(failure).foregroundStyle(.red) }
            HStack {
                if data != .null && data["parseError"] == .null { Button("添加服务商…") { entry = .null; editing = true } }
                if engine == "omp" && data != .null { Button("编辑 YAML…") { yaml = true } }
                Spacer()
                if busy { ProgressView().controlSize(.small) }
                Button("重新读取") { Task { await load() } }
            }
        }
        .disabled(busy)
        .task { await load() }
        .settingsSaving(removing)
        .sheet(isPresented: $editing) {
            AgentProviderEditor(api: api, policy: policy, data: data, source: entry) { next in
                editing = false; changed()
                if engine == "omp" { data = next } else { Task { await load() } }
            }
        }
        .sheet(isPresented: $yaml) {
            AgentYamlEditor(api: api, source: $data) { yaml = false; changed() }
        }
        .confirmationDialog("删除服务商「\(deleting?.agentName ?? "")」及其模型？", isPresented: Binding(
            get: { deleting != nil }, set: { if !$0 { deleting = nil } }
        ), titleVisibility: .visible, presenting: deleting) { item in
            Button("删除", role: .destructive) { Task { await remove(item.agentID) } }
        }
    }

    private func load() async {
        busy = true; failure = ""
        defer { busy = false }
        do {
            data = try await api.settings(policy.path)
            if engine == "omp" && data["parseError"] != .null { yaml = true }
        }
        catch { failure = error.localizedDescription }
    }

    private func remove(_ id: String) async {
        busy = true; removing = true; failure = ""
        defer { busy = false; removing = false }
        do {
            let next = try await api.settings(policy.providers + [id], method: "DELETE")
            changed()
            if engine == "omp" { data = next } else { await load() }
        } catch { failure = error.localizedDescription }
    }
}

private struct AgentYamlEditor: View {
    let api: LoftAPIClient
    @Binding var source: SettingValue
    let done: () -> Void
    @ViewState private var text = ""
    @ViewState private var reloading = false
    @ViewState private var failure: String? = nil
    @ViewState private var busy = false
    @ViewState private var revealed = false
    @ViewState private var template = ""
    private var original: String { source["raw"].string ?? "" }

    var body: some View {
        VStack(spacing: 0) {
            if revealed {
                HStack {
                    Text("models.yml").font(.headline)
                    Spacer()
                    Button("OpenAI 模板") { template = "openai" }
                    Button("Anthropic 模板") { template = "anthropic" }
                    Button("还原修改") { text = original }.disabled(text == original)
                    Button("重新读取") {
                        if text != original { reloading = true } else { Task { await reload() } }
                    }
                }.padding()
                TextEditor(text: $text).font(.body.monospaced()).padding(.horizontal)
                    .autocorrectionDisabled()
                    .onKeyPress(.tab) {
                        guard let editor = NSApp.keyWindow?.firstResponder as? NSTextView else { return .ignored }
                        editor.insertText("  ", replacementRange: editor.selectedRange())
                        return .handled
                    }
                Text("保存时校验 YAML 语法，以 0600 权限写入。支持 headers、compat、cost 等高级字段。")
                    .font(.caption).foregroundStyle(.secondary)
                if let error = source["parseError"].string { Text(error).foregroundStyle(.red).padding() }
            } else {
                Spacer()
                Text("原始 YAML 可能含有明文密钥。仅在需要编辑高级选项或修复语法时查看。")
                Button("显示并编辑原文") { text = original; revealed = true }.padding()
                Spacer()
            }
            AgentSheetBar(action: "保存 YAML", disabled: !revealed || text == original, busy: busy, failure: failure,
                          dirty: revealed && text != original) { Task { await save() } }
        }.frame(width: 570, height: 490).disabled(busy)
        .confirmationDialog("放弃未保存的 YAML 修改并重新读取？", isPresented: $reloading, titleVisibility: .visible) {
            Button("重新读取", role: .destructive) { Task { await reload() } }
        }
        .confirmationDialog("使用示例替换当前编辑内容？", isPresented: Binding(
            get: { !template.isEmpty }, set: { if !$0 { template = "" } }
        ), titleVisibility: .visible, presenting: template) { name in
            Button("替换", role: .destructive) {
                let openAI = name == "openai"
                text = """
                providers:
                  my-\(name):
                    baseUrl: \(openAI ? "https://api.openai.com/v1" : "https://api.anthropic.com")
                    api: \(openAI ? "openai-responses" : "anthropic-messages")
                    apiKey: ""
                    models:
                      - id: \(openAI ? "gpt-5.4" : "claude-sonnet-4-6")
                        name: \(openAI ? "GPT-5.4" : "Claude Sonnet 4.6")
                        reasoning: true
                        input: [text, image]
                        contextWindow: 200000
                        maxTokens: \(openAI ? 65536 : 64000)
                """
            }
        }
    }

    private func save() async {
        busy = true; failure = nil
        defer { busy = false }
        guard text.utf8.count <= 256 * 1024 else { failure = "models.yml 超过 256 KB 限制。"; return }
        do {
            source = try await api.settings(["agents", "omp", "models-config", "yaml"], method: "PUT", body: ["raw": .string(text)])
            done()
        } catch { failure = error.localizedDescription }
    }

    private func reload() async {
        busy = true; failure = nil
        defer { busy = false }
        do {
            source = try await api.settings(["agents", "omp", "models-config"])
            text = original
        }
        catch { failure = error.localizedDescription }
    }
}

private struct AgentProviderEditor: View {
    let api: LoftAPIClient
    let policy: AgentProviderPolicy
    let data: SettingValue
    let source: SettingValue
    let done: (SettingValue) -> Void
    @ViewState private var initialFields: AgentFields = [:]
    @ViewState private var fields: AgentFields = [:]
    @ViewState private var key = ""
    @ViewState private var clear = false
    @ViewState private var models: [String] = []
    @ViewState private var original: [String: SettingValue] = [:]
    @ViewState private var changes: [String: AgentFields] = [:]
    @ViewState private var selected = Set<String>()
    @ViewState private var editing: [String] = []
    @ViewState private var candidates: SettingValue = .null
    @ViewState private var choosing = false
    @ViewState private var manual = ""
    @ViewState private var busy = false
    @ViewState private var failure: String? = nil
    private var creating: Bool { source == .null }
    private var dirty: Bool {
        !key.isEmpty || clear || !manual.isEmpty || fields != initialFields || !changes.isEmpty || models != source["models"].array.map(\.agentID)
    }
    private static let labels = ["openai-completions": "OpenAI 兼容（/chat/completions）", "openai-responses": "OpenAI Responses（/responses）",
                                 "anthropic-messages": "Anthropic 兼容（/messages）", "google-generative-ai": "Google Gemini 兼容"]
    private var apis: [String] {
        var values = data["apis"].agentStrings
        let saved = source["api"].string ?? ""
        if !saved.isEmpty && !values.contains(saved) { values.append(saved) }
        return values
    }
    private var defaultAPI: String { apis.contains("openai-completions") ? "openai-completions" : (apis.first ?? "") }
    private var target: String { fields["id"]?.string?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "" }

    var body: some View {
        VStack(spacing: 0) {
            Form {
                Section(creating ? "添加自定义服务商" : "编辑自定义服务商") {
                    TextField("服务商 ID", text: $fields.agentText("id")).disabled(!creating)
                    TextField("显示名称", text: $fields.agentText("name"), prompt: Text("留空使用 ID"))
                    TextField("地址", text: $fields.agentText("baseUrl"), prompt: Text("https://example.com/v1"))
                    Picker("接口类型", selection: $fields.agentText("api", defaultAPI)) {
                        ForEach(apis, id: \.self) { Text(Self.labels[$0] ?? $0).tag($0) }
                    }
                    SecureField("API Key", text: $key, prompt: Text(source["hasKey"].bool == true ? "留空沿用已保存的 Key" : "本地服务可留空")).disabled(clear)
                    if source["hasKey"].bool == true { Toggle("清除已保存的 Key", isOn: $clear) }
                }
                Section("模型 · \(models.count) / 200") {
                    HStack {
                        TextField("手动添加", text: $manual, prompt: Text("模型 ID，多个用逗号或换行分隔"), axis: .vertical)
                        Button("添加") {
                            let ids = manual.components(separatedBy: CharacterSet.newlines.union(CharacterSet(charactersIn: ",，")))
                            if add(ids) { manual = "" }
                        }
                        Button("读取模型列表…") { Task { await discover() } }
                    }
                    if !models.isEmpty {
                        HStack {
                            Toggle("全选", isOn: Binding(get: { selected.count == models.count }, set: { selected = $0 ? Set(models) : [] })).toggleStyle(.checkbox)
                            Spacer()
                            Button("批量设置（\(selected.count)）") { editing = models.filter(selected.contains) }.disabled(selected.isEmpty)
                        }
                    }
                    ForEach(models, id: \.self) { id in modelRow(id) }
                }
            }.formStyle(.grouped).disabled(busy)
            AgentSheetBar(action: "保存服务商", disabled: target.isEmpty || models.isEmpty, busy: busy, failure: failure, dirty: dirty) { Task { await save() } }
        }
        .frame(width: 590, height: 540)
        .onAppear {
            guard fields.isEmpty else { return }
            fields = source.object
            if fields["api"]?.string?.isEmpty != false { fields["api"] = .string(defaultAPI) }
            initialFields = fields
            for item in source["models"].array where original[item.agentID] == nil {
                models.append(item.agentID); original[item.agentID] = item
            }
        }
        .sheet(isPresented: $choosing) {
            AgentModelChoices(result: candidates, current: Set(models)) { ids in if add(ids) { choosing = false } }
        }
        .sheet(isPresented: Binding(get: { !editing.isEmpty }, set: { if !$0 { editing = [] } })) {
            AgentModelEdit(models: editing, value: editing.count == 1 ? current(editing[0]) : [:]) { patch in
                if !patch.isEmpty { for id in editing { changes[id, default: [:]].merge(patch) { _, new in new } } }
                editing = []; selected = []
            }
        }
    }

    private func current(_ id: String) -> AgentFields {
        var item = original[id]?.object ?? [:]
        item["image"] = .bool(item["input"]?.agentStrings.contains("image") == true)
        item.merge(changes[id] ?? [:]) { _, new in new }
        return item
    }

    private func modelRow(_ id: String) -> some View {
        let model = current(id)
        let label = model["name"]?.string ?? ""
        return HStack {
            Toggle("选择 \(id)", isOn: Binding(get: { selected.contains(id) }, set: { on in
                if on { selected.insert(id) } else { selected.remove(id) }
            })).toggleStyle(.checkbox).labelsHidden()
            VStack(alignment: .leading) {
                Text(label.isEmpty ? id : label).lineLimit(1)
                if !label.isEmpty && label != id { Text(id).font(.caption).foregroundStyle(.secondary).lineLimit(1) }
                let context = model["contextWindow"]?.int.map(String.init) ?? "默认"
                let output = model["maxTokens"]?.int.map(String.init) ?? "默认"
                Text("上下文 \(context) · 最大输出 \(output)").font(.caption).foregroundStyle(.secondary)
            }
            Spacer()
            if model["reasoning"]?.bool == true { Text("思考").font(.caption) }
            if model["image"]?.bool == true { Text("图片").font(.caption) }
            Button("编辑…") { editing = [id] }
            Button("移除") { models.removeAll { $0 == id }; selected.remove(id); changes.removeValue(forKey: id) }
        }
    }

    private func add(_ ids: [String]) -> Bool {
        var known = Set(models)
        let fresh = ids.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty && known.insert($0).inserted }
        if fresh.isEmpty { failure = "请填写尚未添加的模型 ID。"; return false }
        if fresh.contains(where: { $0.utf16.count > 200 || $0.contains(where: \.isWhitespace) }) { failure = "模型 ID 不能含空格，最长 200 字符。"; return false }
        guard known.count <= 200 else { failure = "每个服务商最多 200 个模型。"; return false }
        models += fresh; failure = nil; return true
    }

    private func body(discovery: Bool) -> AgentFields {
        var result = AgentProviderPolicy.credential(existingID: source["id"].string, key: key, clear: clear, discovery: discovery)
        result["baseUrl"] = .string(fields["baseUrl"]?.string?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "")
        result["api"] = fields["api"]
        if !discovery {
            result["name"] = .string(fields["name"]?.string?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "")
            result["models"] = .array(models.map { id in
                var patch = changes[id] ?? [:]; patch["id"] = .string(id); return .object(patch)
            })
        }
        return result
    }

    private func discover() async {
        busy = true; failure = nil
        defer { busy = false }
        do {
            candidates = try await api.settings(policy.discover, method: "POST", body: body(discovery: true))
            if candidates["models"].array.isEmpty { failure = "服务没有返回可添加的模型。" }
            else { choosing = true }
        } catch { failure = error.localizedDescription }
    }

    private func save() async {
        if let issue = policy.idProblem(target) { failure = issue; return }
        if (fields["name"]?.string ?? "").trimmingCharacters(in: .whitespacesAndNewlines).utf16.count > 60 {
            failure = "服务商名称最多 60 个字。"; return
        }
        guard manual.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { failure = "请先添加或清空手动填写的模型 ID。"; return }
        guard !creating || !data["providers"].array.contains(where: { $0.agentID == target }) else { failure = "服务商 ID 已存在，请编辑已有服务商。"; return }
        busy = true; failure = nil
        defer { busy = false }
        do {
            let next = try await api.settings(policy.providers + [target], method: "PUT", body: body(discovery: false))
            key = ""; done(next)
        } catch { failure = error.localizedDescription }
    }
}

private struct AgentModelChoices: View {
    let result: SettingValue
    let current: Set<String>
    let add: ([String]) -> Void
    @ViewState private var search = ""
    @ViewState private var selected = Set<String>()

    var body: some View {
        let all = result["models"].agentStrings
        let term = search.trimmingCharacters(in: .whitespacesAndNewlines)
        let matches = term.isEmpty ? all : all.filter { $0.localizedCaseInsensitiveContains(term) }
        VStack(spacing: 0) {
            HStack {
                TextField("搜索模型 ID", text: $search)
                Button("全选") { selected.formUnion(matches.filter { !current.contains($0) }) }
                Button("反选") { selected.formSymmetricDifference(matches.filter { !current.contains($0) }) }
                Button("取消全选") { selected.subtract(matches) }
            }.padding()
            if result["truncated"].bool == true { Text("仅显示前 \(all.count) 个模型，其余可手动添加。").foregroundStyle(.secondary) }
            Text("匹配 \(matches.count) / \(all.count) · 最多可添加 \(200 - current.count) 个").foregroundStyle(.secondary)
            if matches.isEmpty { Text("没有匹配的模型") }
            List(matches, id: \.self) { id in
                Toggle(id, isOn: Binding(get: { current.contains(id) || selected.contains(id) }, set: { on in
                    if on { selected.insert(id) } else { selected.remove(id) }
                })).toggleStyle(.checkbox).disabled(current.contains(id))
            }
            let overflow = selected.count + current.count > 200
            AgentSheetBar(action: "添加所选（\(selected.count)）", disabled: selected.isEmpty || overflow,
                          failure: overflow ? "每个服务商最多 200 个模型。" : nil, dirty: !selected.isEmpty) { add(all.filter(selected.contains)) }
        }.frame(width: 460, height: 420)
    }
}

private struct AgentModelEdit: View {
    let models: [String]
    let value: AgentFields
    let apply: (AgentFields) -> Void
    @ViewState private var fields: AgentFields = [:]
    @ViewState private var failure: String? = nil
    private var single: Bool { models.count == 1 }
    @ViewState private var initialFields: AgentFields = [:]

    var body: some View {
        VStack(spacing: 0) {
            Form {
                Section(single ? (models.first ?? "") : "批量设置 · 仅应用已填写的参数") {
                    if single { TextField("显示名称", text: $fields.agentText("name")) }
                    ForEach(["reasoning", "image"], id: \.self) { key in
                        Picker(key == "reasoning" ? "思考" : "图片输入", selection: $fields.agentText(key)) {
                            if !single { Text("保持原值").tag("") }
                            Text("支持").tag("yes")
                            Text("不支持").tag("no")
                        }
                    }
                    TextField("上下文长度", text: $fields.agentText("contextWindow"), prompt: Text(single ? "使用默认值" : "保持原值"))
                    TextField("最大输出", text: $fields.agentText("maxTokens"), prompt: Text(single ? "使用默认值" : "保持原值"))
                }
            }.formStyle(.grouped)
            AgentSheetBar(action: "应用", failure: failure, dirty: fields != initialFields) { submit() }
        }.frame(width: 440, height: 336)
        .onAppear {
            guard single else { return }
            fields["name"] = value["name"]
            for key in ["reasoning", "image"] { fields[key] = .string(value[key]?.bool == true ? "yes" : "no") }
            for key in ["contextWindow", "maxTokens"] { fields[key] = .string(value[key]?.int.map(String.init) ?? "") }
            initialFields = fields
        }
    }

    private func submit() {
        var patch: AgentFields = [:]
        let name = fields["name"]?.string?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if name.utf16.count > 100 { failure = "显示名称最多 100 个字。"; return }
        if single && name != (value["name"]?.string ?? "") { patch["name"] = .string(name) }
        for key in ["reasoning", "image"] {
            guard let selected = fields[key]?.string, !selected.isEmpty else { continue }
            let on = selected == "yes"
            if !single || on != (value[key]?.bool ?? false) { patch[key] = .bool(on) }
        }
        for (key, label, range) in [("contextWindow", "上下文长度", 1024...10_000_000), ("maxTokens", "最大输出", 256...1_000_000)] {
            let text = fields[key]?.string?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            if text.isEmpty {
                if single && value[key]?.int != nil { patch[key] = .null }
            } else {
                guard let number = Int(text), range.contains(number) else { failure = "\(label) 应为 \(range.lowerBound) 到 \(range.upperBound) 的整数。"; return }
                if !single || value[key]?.int != number { patch[key] = .number(Double(number)) }
            }
        }
        apply(patch)
    }
}
