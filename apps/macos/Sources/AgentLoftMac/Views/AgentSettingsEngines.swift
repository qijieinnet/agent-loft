import LoftKit
import SwiftUI

struct AgentEngineConfiguration: View {
    let context: AgentSettingsContext
    let engine: String
    @Binding var dirty: Bool

    var body: some View {
        AgentPageLoad(api: context.api, path: ["config"]) { data in
            let source = data["agents"][engine]
            if source == .null { Text("没有可配置的引擎") }
            else if let owner = source["owner"].string, !owner.isEmpty, owner != context.user.id {
                ContentUnavailableView("已绑定其他账号", systemImage: "lock", description: Text("只有绑定账号可以修改此引擎。"))
            } else {
                AgentEngineForm(context: context, engine: engine, source: source, dirty: $dirty)
            }
        }
    }
}

enum AgentEnginePolicy {
    static let sdk = ["claude", "pi", "workbuddy"]
    static func modelSelection(_ selected: [String], available: [String]) -> SettingValue? {
        let ids = Set(selected)
        let visible = available.filter(ids.contains)
        guard !visible.isEmpty else { return nil }
        return .agentList(visible.count == available.count ? [] : visible)
    }

    static func path(_ engine: String) -> String { engine == "trae" ? "traecli" : engine }
}

private struct AgentEngineForm: View {
    let context: AgentSettingsContext
    let engine: String
    let source: SettingValue
    @Binding var dirty: Bool
    @ViewState private var saved: AgentFields = [:]
    @ViewState private var draft: AgentFields = [:]
    @ViewState private var models: [ConversationModelItem] = []
    @ViewState private var visible: [String] = []
    @ViewState private var modelFailure = ""
    @ViewState private var loadingModels = false
    @ViewState private var revision = 0
    @ViewState private var providersRevision = 0
    @ViewState private var busy = false
    @ViewState private var message = ""
    @ViewState private var failure = ""
    @ViewState private var prepare: SettingValue? = nil
    @ViewState private var disabling = false
    @ViewState private var confirmingSandbox = false
    @ViewState private var credentialDraft = ""
    @Environment(\.settingsAnchor) private var anchor

    private var enabled: Bool { saved["enabled"]?.bool ?? false }
    private var api: LoftAPIClient { context.api }
    private var initialVisible: [String] {
        let allowed = saved["models"]?.agentStrings ?? []
        let selected = Set(allowed)
        return models.compactMap { allowed.isEmpty || selected.contains($0.id) ? $0.id : nil }
    }
    private var defaultsChanged: Bool {
        draft["defaultModel"] != saved["defaultModel"] || draft["defaultEffort"] != saved["defaultEffort"]
    }
    private var runtimePatch: AgentFields {
        draft.filter { key, value in
            key != "defaultModel" && key != "defaultEffort" && value != saved[key]
        }
    }
    private var runtimeChanged: Bool { !runtimePatch.isEmpty || visible != initialVisible }
    private var title: String { AgentSettingsContext.label(engine) }

    var body: some View {
        Form {
            Section {
                Toggle("启用此引擎", isOn: Binding(get: { enabled }, set: { next in
                    if next { Task { await toggle(true) } } else { disabling = true }
                }))
                Text(!enabled && anchor?.hasPrefix(engine + "-") == true ? "此引擎未启用。启用后才能配置所选项目。" : "启停立即生效。模型和运行设置分别保存。")
                    .font(.caption).foregroundStyle(.secondary)
                if engine == "agy" || engine == "trae" {
                    Text("首次启用将绑定到当前账号。" + (engine == "agy" ? "在服务器执行 agy acp --login 登录。" : "在服务账号下执行 traecli login 登录。"))
                        .font(.caption).foregroundStyle(.secondary).textSelection(.enabled)
                }
            }
            if enabled {
                AgentRuntime(context: context, engine: engine, refresh: revision) { installedPath in
                    if let installedPath, draft["path"] == saved["path"] { draft["path"] = .string(installedPath); saved["path"] = .string(installedPath) }
                    revision += 1
                }
                modelDefaults
                if engine == "pi" { AgentPiCredentials(api: api, key: $credentialDraft) { revision += 1 } }
                if engine == "pi" || engine == "omp" {
                    AgentProviders(api: api, engine: engine) { revision += 1 }.id(providersRevision)
                }
                runtimeFields
                modelVisibility
                Section {
                    Button("保存 \(title) 运行设置") {
                        if engine == "codex" && runtimePatch["sandbox"] == .string("danger-full-access") { confirmingSandbox = true }
                        else { Task { await saveRuntime() } }
                    }
                        .buttonStyle(.borderedProminent).disabled(!runtimeChanged || loadingModels)
                }
            }
        }
        .formStyle(.grouped)
        .disabled(busy)
        .settingsSaving(busy)
        .confirmationDialog("停用 \(title)？", isPresented: $disabling, titleVisibility: .visible) {
            Button("停用", role: .destructive) { Task { await toggle(false) } }
        } message: {
            Text("立即影响所有使用此引擎的对话和定时任务。" + (dirty ? "未保存的修改将被放弃。" : ""))
        }
        .confirmationDialog("关闭 Codex 沙箱？", isPresented: $confirmingSandbox, titleVisibility: .visible) {
            Button("关闭沙箱并保存", role: .destructive) { Task { await saveRuntime() } }
        } message: { Text("完全访问将解除文件系统沙箱限制，可能修改工作区外的文件。") }
        .safeAreaInset(edge: .bottom) {
            if busy || !failure.isEmpty || !message.isEmpty {
                HStack {
                    if busy { ProgressView().controlSize(.small) }
                    if !failure.isEmpty { Text(failure).foregroundStyle(.red).textSelection(.enabled) }
                    else { Text(message).foregroundStyle(.secondary) }
                    Spacer()
                }.padding().background(.bar)
            }
        }
        .onAppear { if saved.isEmpty { saved = source.object; draft = saved } }
        .task(id: enabled ? revision : -1) { if enabled { await loadModels() } }
        .onChange(of: defaultsChanged || runtimeChanged || !credentialDraft.isEmpty) { _, changed in dirty = changed; if changed { message = "" } }
        .confirmationDialog("启用 \(title)？", isPresented: Binding(
            get: { prepare != nil }, set: { if !$0 { prepare = nil } }
        ), titleVisibility: .visible, presenting: prepare) { state in
            let unsupported = state["platformSupported"].bool == false
            Button(unsupported ? "仍先启用" : "安装并启用") { Task { await toggle(true, approved: state) } }
            Button("取消", role: .cancel) {}
        } message: { state in
            if engine == "omp" { Text(state["unsupportedReason"].string ?? "服务器将执行 \(state["method"].string ?? "OMP 安装程序")，并配置可执行路径。") }
            else { Text("服务器将安装 SDK \(state["latest"].string ?? state["baseline"].string ?? "")。\(state["size"].string ?? "")") }
        }
    }

    private var modelDefaults: some View {
        Section("实例默认模型") {
            if loadingModels { ProgressView("正在读取模型…").controlSize(.small) }
            else {
                if !modelFailure.isEmpty { Text(modelFailure + "，可手动填写。").foregroundStyle(.secondary) }
                AgentModelPicker(models: models, model: $draft.agentText("defaultModel"),
                    effort: engine == "workbuddy" ? nil : $draft.agentText("defaultEffort"),
                    defaultLabel: "跟随引擎默认", strict: ["agy", "omp", "trae"].contains(engine))
            }
            HStack {
                Text("适用于所有成员，专家和对话的单独选择优先。").font(.caption).foregroundStyle(.secondary)
                Spacer()
                Button("保存默认模型") { Task { await saveDefaults() } }.disabled(!defaultsChanged || loadingModels)
            }
        }
    }

    @ViewBuilder private var runtimeFields: some View {
        if ["codex", "omp", "dsh", "agy", "trae"].contains(engine) {
            Section("运行路径") {
                TextField("可执行文件", text: $draft.agentText("path", AgentEnginePolicy.path(engine)))
                    .settingsSection(engine + "-path")
                Text("系统服务的 PATH 可能不同，建议填写服务器上的绝对路径。").font(.caption).foregroundStyle(.secondary)
                switch engine {
                case "codex":
                    TextField("CODEX_HOME", text: $draft.agentText("home"), prompt: Text("~/.codex"))
                    Picker("沙箱", selection: $draft.agentText("sandbox")) {
                        Text("只读").tag("read-only")
                        Text("工作区可写，越界需授权").tag("workspace-write")
                        Text("完全访问（关闭沙箱）").tag("danger-full-access")
                    }
                    .settingsSection("codex-sandbox")
                case "omp":
                    TextField("PI_CODING_AGENT_DIR", text: $draft.agentText("home"), prompt: Text("~/.omp/agent"))
                    TextField("额外 config.yml 路径", text: $draft.agentText("config")).settingsSection("omp-config")
                    Text("在服务器用 omp login 或 models.yml 配置凭据。修改目录并保存后，会重新读取该目录的模型配置。额外配置文件通过 --config 叠加。")
                        .font(.caption).foregroundStyle(.secondary)
                case "dsh":
                    TextField("DSH_HOME", text: $draft.agentText("home"), prompt: Text("~/.dsh"))
                    TextField("额外 patch 文件", text: $draft.agentText("patch")).settingsSection("dsh-patch")
                    Text("使用服务器 ~/.dsh/.credentials.yaml 中的凭据。每个 dsh 进程都会加上 --patch 指定的文件，可用于接入其他模型。")
                        .font(.caption).foregroundStyle(.secondary)
                default: EmptyView()
                }
            }
        }
        if engine == "workbuddy" {
            Section("账号站点 · 切换后需重新登录") {
                Picker("站点", selection: $draft.agentText("environment", "workbuddy")) {
                    Text("WorkBuddy 桌面版").tag("workbuddy")
                    Text("CodeBuddy 国内版").tag("internal")
                    Text("CodeBuddy 国际版").tag("external")
                    Text("腾讯 iOA").tag("ioa")
                }
                .settingsSection("workbuddy-site")
                Text("登录和对话都使用所选站点。已在桌面版登录过，也需要在运行环境里再登录一次。")
                    .font(.caption).foregroundStyle(.secondary)
                if (draft["environment"]?.string ?? "workbuddy") == "workbuddy" {
                    TextField("WorkBuddy CLI 路径", text: $draft.agentText("cliPath"), prompt: Text("留空自动查找"))
                }
            }
        }
        if engine == "pi" || engine == "codex" {
            Section("会话名称") {
                Toggle("自动生成会话名称", isOn: $draft.agentFlag("autoTitle", engine == "pi"))
                if draft["autoTitle"]?.bool ?? (engine == "pi") {
                    AgentModelPicker(models: models, model: $draft.agentText("titleModel"),
                                     defaultLabel: engine == "pi" ? "跟随会话模型" : "跟随 config.toml")
                    if engine == "pi" { Text("首轮回复后额外调用一次模型，手动改名不会被覆盖。").font(.caption).foregroundStyle(.secondary) }
                }
            }
        }
    }

    private var modelVisibility: some View {
        Section("输入框可选模型") {
            if models.isEmpty {
                Text("未读到模型列表，保留原来选择。").foregroundStyle(.secondary)
            } else {
                DisclosureGroup("已选 \(visible.count) / \(models.count) 个模型") {
                    HStack {
                        Button("全选") { visible = models.map(\.id) }
                        Button("全部取消") { visible = [] }
                        Text("全选时也显示未来新增模型。").font(.caption).foregroundStyle(.secondary)
                    }
                    let selected = Set(visible)
                    ForEach(models) { item in
                        Toggle(isOn: Binding(get: { selected.contains(item.id) }, set: { on in
                            var next = selected
                            if on { next.insert(item.id) } else { next.remove(item.id) }
                            visible = models.compactMap { next.contains($0.id) ? $0.id : nil }
                        })) {
                            Text(item.label.isEmpty ? item.id : item.label)
                            if item.label != item.id { Text(item.id).font(.caption).foregroundStyle(.secondary) }
                        }.toggleStyle(.checkbox)
                    }
                }
            }
            Button("重新读取模型") { revision += 1 }.disabled(loadingModels)
        }
    }

    private func loadModels() async {
        loadingModels = true; modelFailure = ""
        do {
            let next = try await api.fetchAgentModels(agent: engine)
            guard !Task.isCancelled else { return }
            let pending = visible != initialVisible ? Set(visible) : nil
            models = next
            if ["agy", "omp", "trae"].contains(engine), let effort = draft["defaultEffort"]?.string, !effort.isEmpty {
                let id = draft["defaultModel"]?.string ?? ""
                let picked = next.first { id.isEmpty ? ($0.isDefault == true || $0.id == "default") : $0.id == id }
                if let options = picked?.efforts, !options.contains(effort) { draft["defaultEffort"] = .string("") }
            }
            if let pending { visible = models.compactMap { pending.contains($0.id) ? $0.id : nil } }
            else { visible = initialVisible }
        } catch { if !Task.isCancelled { modelFailure = error.localizedDescription } }
        if !Task.isCancelled { loadingModels = false }
    }

    private func toggle(_ on: Bool, approved: SettingValue? = nil) async {
        busy = true; message = ""; failure = ""
        defer { busy = false }
        do {
            if on && (AgentEnginePolicy.sdk.contains(engine) || engine == "omp") {
                let isOmp = engine == "omp"
                let path = isOmp ? ["agents", engine, "install"] : ["engine-packages", engine]
                let state: SettingValue
                if let approved { state = approved } else { state = try await api.settings(path) }
                let installed = isOmp ? state["installed"].bool == true : state["current"].string != nil
                if !installed && state["busy"].bool != true {
                    guard approved != nil else { prepare = state; return }
                    if isOmp {
                        if state["platformSupported"].bool == true { _ = try await api.settings(path, method: "POST") }
                    } else {
                        let version = state["latest"].string ?? state["baseline"].string ?? ""
                        _ = try await api.settings(path + ["install"], method: "POST", body: ["version": .string(version)])
                    }
                } else if isOmp && state["needsPathUpdate"].bool == true {
                    _ = try await api.settings(path, method: "POST")
                }
            }
            try await update(["enabled": .bool(on)])
            if !on { draft = saved; credentialDraft = ""; visible = initialVisible }
        } catch { failure = error.localizedDescription }
    }

    private func saveDefaults() async {
        var change: AgentFields = [:]
        for key in ["defaultModel", "defaultEffort"] where draft[key] != saved[key] {
            change[key] = .string(draft[key]?.string?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "")
        }
        await save(change)
    }

    private func saveRuntime() async {
        var change = runtimePatch
        if !models.isEmpty && visible.isEmpty { failure = "请至少保留一个可选模型。"; return }
        if visible != initialVisible {
            guard let value = AgentEnginePolicy.modelSelection(visible, available: models.map(\.id)) else {
                failure = "请至少保留一个可选模型。"; return
            }
            change["models"] = value
        }
        for (key, value) in change {
            if let text = value.string {
                let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
                change[key] = .string(key == "path" && trimmed.isEmpty ? AgentEnginePolicy.path(engine) : trimmed)
            }
        }
        await save(change)
    }

    private func save(_ patch: AgentFields) async {
        busy = true; message = ""; failure = ""
        defer { busy = false }
        do {
            try await update(patch)
            if ["path", "home", "config", "environment", "cliPath", "patch"].contains(where: { patch[$0] != nil }) {
                revision += 1; providersRevision += 1
            }
            message = "已保存"
        } catch { failure = error.localizedDescription }
    }

    private func update(_ patch: AgentFields) async throws {
        let result = try await api.settings(["config"], method: "PUT", body: ["agents": .object([engine: .object(patch)])])
        guard case .object(let updated) = result["agents"][engine] else { throw LoftAPIError.invalidResponse }
        for key in patch.keys { saved[key] = updated[key]; draft[key] = updated[key] }
        if patch["models"] != nil { visible = initialVisible }
        if patch["enabled"] != nil && draft["path"] == saved["path"] {
            saved["path"] = updated["path"]; draft["path"] = updated["path"]
        }
        context.refresh()
    }
}
