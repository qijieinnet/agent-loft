import LoftKit
import SwiftUI

struct AgentPiCredentials: View {
    let api: LoftAPIClient
    let changed: () -> Void
    @ViewState private var providers: [SettingValue] = []
    @ViewState private var selected = ""
    @ViewState private var oauth = ""
    @ViewState private var key = ""
    @ViewState private var login = false
    @ViewState private var deleting: SettingValue? = nil
    @ViewState private var busy = false
    @ViewState private var failure = ""
    private var path: [String] { ["agents", "pi", "providers"] }
    private var keyable: [SettingValue] { providers.filter { $0["apiKey"].bool == true && $0["custom"].bool != true } }
    private var accounts: [SettingValue] { providers.filter { $0["oauth"].string != nil } }

    var body: some View {
        Section("Pi 模型服务商 · 整台服务器共用") {
            ForEach(providers.filter { $0["configured"].bool == true && $0["custom"].bool != true }, id: \.agentID) { provider in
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
                Picker("服务商", selection: $selected) {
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
                            Text(provider["oauth"].string ?? provider.agentName).tag(provider.agentID)
                        }
                    }
                    Button("登录…") { login = true }
                }
            }
            if busy { ProgressView().controlSize(.small) }
            if !failure.isEmpty {
                HStack { Text(failure).foregroundStyle(.red); Button("重新读取") { Task { await load() } } }
            }
        }
        .disabled(busy)
        .task { await load() }
        .sheet(isPresented: $login) { AgentLogin(api: api, provider: oauth) { login = false; changed(); Task { await load() } } }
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
            providers = try await api.settings(path)["providers"].array
            if !keyable.contains(where: { $0.agentID == selected }) { selected = keyable.first?.agentID ?? "" }
            if !accounts.contains(where: { $0.agentID == oauth }) { oauth = accounts.first?.agentID ?? "" }
        } catch { failure = error.localizedDescription }
    }

    private func mutate(_ id: String, remove: Bool) async {
        busy = true; failure = ""
        defer { busy = false }
        do {
            _ = try await api.settings(path + [id], method: remove ? "DELETE" : "PUT",
                                       body: remove ? nil : ["key": .string(key.trimmingCharacters(in: .whitespacesAndNewlines))])
            key = ""; changed(); await load()
        } catch { failure = error.localizedDescription }
    }
}

struct AgentProviderPolicy {
    let engine: String
    var path: [String] { ["agents", engine, engine == "pi" ? "custom" : "models-config"] }
    var providers: [String] { engine == "pi" ? path : path + ["providers"] }
    var discover: [String] { engine == "pi" ? ["agents", engine, "custom-discover"] : path + ["discover"] }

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
    @ViewState private var busy = false
    @ViewState private var failure = ""
    private var policy: AgentProviderPolicy { AgentProviderPolicy(engine: engine) }

    var body: some View {
        Section(engine == "pi" ? "自定义服务商" : "模型服务商 · models.yml") {
            if let path = data["path"].string { Text(path).font(.caption.monospaced()).textSelection(.enabled) }
            if data["parseError"] != .null { Text("YAML 语法错误，请打开 YAML 修复。").foregroundStyle(.red) }
            ForEach(data["providers"].array, id: \.agentID) { item in
                HStack {
                    VStack(alignment: .leading) {
                        Text(item.agentName + " · \(item["models"].array.count) 个模型" + (item["hasKey"].bool == true ? " · 已填 Key" : ""))
                        Text(item.agentID + " · " + (item["baseUrl"].string ?? "")).font(.caption).foregroundStyle(.secondary).lineLimit(1)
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
        .sheet(isPresented: $editing) {
            AgentProviderEditor(api: api, policy: policy, data: data, source: entry) { editing = false; changed(); Task { await load() } }
        }
        .sheet(isPresented: $yaml) {
            AgentYamlEditor(api: api, source: data) { next in data = next; yaml = false; changed() }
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
        do { data = try await api.settings(policy.path) }
        catch { failure = error.localizedDescription }
    }

    private func remove(_ id: String) async {
        busy = true; failure = ""
        defer { busy = false }
        do {
            _ = try await api.settings(policy.providers + [id], method: "DELETE")
            changed(); await load()
        } catch { failure = error.localizedDescription }
    }
}

private struct AgentYamlEditor: View {
    let api: LoftAPIClient
    let source: SettingValue
    let done: (SettingValue) -> Void
    @ViewState private var text = ""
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
                }.padding()
                TextEditor(text: $text).font(.body.monospaced()).padding(.horizontal)
                if let error = source["parseError"].string { Text(error).foregroundStyle(.red).padding() }
            } else {
                Spacer()
                Text("原始 YAML 可能含有明文密钥。仅在需要编辑高级选项或修复语法时查看。")
                Button("显示并编辑原文") { text = original; revealed = true }.padding()
                Spacer()
            }
            AgentSheetBar(action: "保存 YAML", disabled: !revealed || text == original, busy: busy, failure: failure) { Task { await save() } }
        }.frame(width: 570, height: 490).disabled(busy)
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
        do { done(try await api.settings(["agents", "omp", "models-config", "yaml"], method: "PUT", body: ["raw": .string(text)])) }
        catch { failure = error.localizedDescription }
    }
}

private struct AgentProviderEditor: View {
    let api: LoftAPIClient
    let policy: AgentProviderPolicy
    let data: SettingValue
    let source: SettingValue
    let done: () -> Void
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
                        ForEach(apis, id: \.self) { Text($0).tag($0) }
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
            AgentSheetBar(action: "保存服务商", disabled: target.isEmpty || models.isEmpty, busy: busy, failure: failure) { Task { await save() } }
        }
        .frame(width: 590, height: 540)
        .onAppear {
            guard fields.isEmpty else { return }
            fields = source.object
            if fields["api"]?.string?.isEmpty != false { fields["api"] = .string(defaultAPI) }
            for item in source["models"].array where original[item.agentID] == nil {
                models.append(item.agentID); original[item.agentID] = item
            }
        }
        .sheet(isPresented: $choosing) {
            AgentModelChoices(result: candidates, current: Set(models)) { ids in if add(ids) { choosing = false } }
        }
        .sheet(isPresented: Binding(get: { !editing.isEmpty }, set: { if !$0 { editing = [] } })) {
            AgentModelEdit(models: editing, value: editing.count == 1 ? current(editing[0]) : [:]) { patch in
                for id in editing { changes[id, default: [:]].merge(patch) { _, new in new } }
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
        guard !creating || !data["providers"].array.contains(where: { $0.agentID == target }) else { failure = "服务商 ID 已存在，请编辑已有服务商。"; return }
        busy = true; failure = nil
        defer { busy = false }
        do {
            _ = try await api.settings(policy.providers + [target], method: "PUT", body: body(discovery: false))
            key = ""; done()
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
        let matches = search.isEmpty ? all : all.filter { $0.localizedCaseInsensitiveContains(search) }
        VStack(spacing: 0) {
            HStack {
                TextField("搜索模型 ID", text: $search)
                Button("全选") { selected.formUnion(matches.filter { !current.contains($0) }) }
                Button("反选") { selected.formSymmetricDifference(matches.filter { !current.contains($0) }) }
                Button("取消全选") { selected.subtract(matches) }
            }.padding()
            if result["truncated"].bool == true { Text("仅显示前 \(all.count) 个模型，其余可手动添加。").foregroundStyle(.secondary) }
            List(matches, id: \.self) { id in
                Toggle(id, isOn: Binding(get: { current.contains(id) || selected.contains(id) }, set: { on in
                    if on { selected.insert(id) } else { selected.remove(id) }
                })).toggleStyle(.checkbox).disabled(current.contains(id))
            }
            let overflow = selected.count + current.count > 200
            AgentSheetBar(action: "添加所选（\(selected.count)）", disabled: selected.isEmpty || overflow,
                          failure: overflow ? "每个服务商最多 200 个模型。" : nil) { add(all.filter(selected.contains)) }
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
            AgentSheetBar(action: "应用", failure: failure) { submit() }
        }.frame(width: 440, height: 336)
        .onAppear {
            guard single else { return }
            fields["name"] = value["name"]
            for key in ["reasoning", "image"] { fields[key] = .string(value[key]?.bool == true ? "yes" : "no") }
            for key in ["contextWindow", "maxTokens"] { fields[key] = .string(value[key]?.int.map(String.init) ?? "") }
        }
    }

    private func submit() {
        var patch: AgentFields = [:]
        let name = fields["name"]?.string?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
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
