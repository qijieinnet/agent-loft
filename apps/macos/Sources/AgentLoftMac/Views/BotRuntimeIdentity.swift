import LoftKit
import SwiftUI

struct BotIdentityDraft: Equatable {
    var engine: String
    var custom: Bool
    var tools: AgentFields
    var cwd: String
    var soul: String
    var primary: Bool

    static func engines(_ agents: [AgentDescriptor]) -> [AgentDescriptor] {
        agents.filter { $0.enabled && $0.allowed != false }
    }

    static func legacyExpert(_ bot: SettingValue) -> String? {
        guard (bot["engine"].string ?? "").isEmpty, let expert = bot["expertId"].string,
              !expert.isEmpty, expert != bot["agent"].string else { return nil }
        let name = bot["expert"]["name"].string ?? ""
        return name.isEmpty ? expert : name
    }

    static func restricted(_ id: String, shared: Bool, current: String) -> Bool {
        shared && id != current && (id == "agy" || id == "trae")
    }

    init(_ bot: SettingValue, agents: [AgentDescriptor]) {
        if Self.legacyExpert(bot) != nil {
            engine = ""
        } else if let current = ["engine", "agent", "expertId"].compactMap({ bot[$0].string }).first(where: { !$0.isEmpty }) {
            engine = current
        } else {
            engine = Self.engines(agents).first {
                !Self.restricted($0.id, shared: bot["isShared"].bool == true, current: "")
            }?.id ?? ""
        }
        let seed = bot["tools"]
        custom = seed != .null && (bot["isOwner"].bool == true || bot["memberToolsCustom"].bool == true)
        tools = ["skills": .array(seed["skills"].array), "mcp": .array(seed["mcp"].array)]
        cwd = bot["cwd"].string ?? ""
        soul = bot["soul"].string ?? ""
        primary = bot["isPrimary"].bool == true
    }

    private var selection: SettingValue {
        guard custom else { return .null }
        if engine != "trae" { return .object(tools) }
        var skillsOnly = tools
        skillsOnly["mcp"] = .array([])
        return .object(skillsOnly)
    }

    func changed(from original: Self) -> Bool {
        engine != original.engine || primary != original.primary || cwd != original.cwd || soul != original.soul
            || (!engine.isEmpty && selection != original.selection)
    }

    func patch(from original: Self, owner: Bool) -> AgentFields {
        if !owner {
            guard !original.engine.isEmpty, engine == original.engine else { return [:] }
            return ["tools": selection]
        }
        var fields: AgentFields = ["soul": .string(soul), "isPrimary": .bool(primary)]
        if !engine.isEmpty {
            fields["engine"] = .string(engine)
            fields["tools"] = selection
        }
        if cwd != original.cwd { fields["cwd"] = cwd.isEmpty ? .null : .string(cwd) }
        return fields
    }

    func servers(_ catalog: SettingValue, admin: Bool) -> [SettingValue] {
        var items = catalog["mcp"].array
        if AgentToolPolicy.supportsMachine(engine, admin: admin), let prefix = catalog["machinePrefix"].string {
            for name in catalog["machineMcp"][engine].agentStrings {
                items.append(.object(["id": .string(prefix + name), "name": .string(name + "（本机）"),
                                      "description": .string("机器上配的 MCP，只有管理员能选")]))
            }
        }
        return items
    }
}

struct BotIdentityPage: View {
    let store: WorkspaceSettingsStore
    private let original: BotIdentityDraft
    @ViewState private var draft: BotIdentityDraft
    @ViewState private var catalog: SettingValue? = nil
    @ViewState private var failure: String? = nil
    @ViewState private var retry = 0
    @ViewState private var confirmMigration = false

    init(store: WorkspaceSettingsStore) {
        self.store = store
        let initial = BotIdentityDraft(store.entity, agents: store.fleet.agentsByServer[store.server] ?? [])
        original = initial
        _draft = ViewState(wrappedValue: initial)
    }

    private var choices: [AgentDescriptor] {
        BotIdentityDraft.engines(store.fleet.agentsByServer[store.server] ?? [])
    }
    private var legacy: String? { BotIdentityDraft.legacyExpert(store.entity) }
    private var shared: Bool { store.entity["isShared"].bool == true }
    private var needsCatalog: Bool { !draft.engine.isEmpty && draft.custom && catalog == nil }
    private var monitoringConflict: Bool {
        guard draft.engine == "agy", (store.entity["scoutAgent"].string ?? "").isEmpty else { return false }
        return store.entity["heartbeat"]["enabled"].bool == true || store.detail["triggers"].array.contains { $0["mode"].string == "analyze_and_notify" }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            enginePicker
            if monitoringConflict {
                Text("AGY 不支持当前后台巡检或 AI 分析监听。请先设置其他 Scout 引擎，或关闭巡检并修改监听模式。").foregroundStyle(.red)
            }
            if legacy != nil {
                note("选择引擎并保存后，此 Bot 将使用自己的工具和人设。原专家的提示词和权限限制将停止应用。")
            }
            if !draft.engine.isEmpty { toolPicker }
            VStack(alignment: .leading, spacing: 7) {
                WorkspaceCaption(title: "工作目录")
                WorkspaceDirectory(server: store.server, fleet: store.fleet, path: $draft.cwd, disabled: !store.owner)
                note("更换目录后，下一条消息将开启新会话。")
            }
            WorkspaceField("补充人设（Soul）", text: $draft.soul, placeholder: "补充职责边界、回复语气、主动汇报格式…", lines: 4, limit: 4000)
                .disabled(!store.owner)
            WorkspaceToggle("设为主 Bot", isOn: $draft.primary, detail: "支持统筹委托其他 Bot 协作").disabled(!store.owner)
            if store.owner || !original.engine.isEmpty {
                WorkspaceSave(dirty: draft.changed(from: original)) {
                    if legacy != nil && !draft.engine.isEmpty { confirmMigration = true }
                    else { save() }
                }.disabled(needsCatalog || monitoringConflict)
            }
        }
        .onChange(of: original) { previous, current in
            if !draft.changed(from: previous) { draft = current }
            else if previous.engine != current.engine {
                draft.engine = current.engine
                draft.custom = current.custom
                draft.tools = current.tools
                store.error = "绑定引擎已在别处更改，工具已更新，请核对后再保存。"
            }
        }
        .onChange(of: store.owner) { draft = original; catalog = nil }
        .confirmationDialog("不再沿用旧专家？", isPresented: $confirmMigration, titleVisibility: .visible) {
            Button("切换引擎", role: .destructive) { save() }
            Button("取消", role: .cancel) {}
        } message: { Text("此 Bot 将改用自己的工具和人设，原专家的提示词和权限限制将停止应用。") }
    }

    private var enginePicker: some View {
        let engines = choices
        let selection = Binding(get: { draft.engine }, set: { id in
            guard !BotIdentityDraft.restricted(id, shared: shared, current: original.engine) else { return }
            draft.engine = id
        })
        var options = engines.map { ($0.id, $0.label.isEmpty ? $0.id : $0.label) }
        if let legacy { options.insert(("", "沿用旧专家：" + legacy), at: 0) }
        else if !engines.contains(where: { $0.id == original.engine }) {
            options.insert((original.engine, original.engine.isEmpty ? "暂无可选引擎" : original.engine), at: 0)
        }
        return WorkspaceSelect("绑定引擎", selection: selection, options: options) { id in
            if id.isEmpty { return legacy == nil }
            return !engines.contains { $0.id == id } || BotIdentityDraft.restricted(id, shared: shared, current: original.engine)
        }.disabled(!store.owner)
    }

    @ViewBuilder private var toolPicker: some View {
        let label = store.owner ? "工具加载方式" : "我的工具加载方式"
        VStack(alignment: .leading, spacing: 10) {
            WorkspaceSelect(label, selection: $draft.custom, options: [
                (false, store.owner ? "跟随账号的引擎设置" : "跟随 Bot 共享工具（仅生效我可用的）"),
                (true, store.owner ? "为这个 Bot 指定" : "为我的私聊单独指定")
            ])
            if draft.custom {
                if let catalog {
                    checklist("技能", "skills", catalog["skills"].array)
                    if draft.engine == "trae" {
                        note("TRAE 使用原生工具，不加载 Loft MCP。")
                    } else {
                        checklist("MCP 服务", "mcp", draft.servers(catalog, admin: store.user?.role == "admin"))
                    }
                    note(store.owner ? "只加载勾选的技能和 MCP，可全部取消。系统工具仍按现有权限提供。" : "仅作用于你的私聊对话，使用你自己的变量与密钥，不影响其他成员。")
                } else {
                    VStack(alignment: .leading) {
                        if let failure {
                            Text(failure).foregroundStyle(.red)
                            Button("重试") { retry += 1 }
                        } else { ProgressView("加载可用工具").controlSize(.small) }
                    }.task(id: retry) { await loadTools() }
                }
            } else if store.owner {
                if let agent = choices.first(where: { $0.id == draft.engine }) {
                    Button { store.openDefaults(engine: agent.id) } label: {
                        Label("查看 \(agent.label.isEmpty ? agent.id : agent.label) 默认配置", systemImage: "arrow.up.right")
                    }.controlSize(.small)
                }
            } else if store.entity["memberToolsCustom"].bool == true {
                note("保存后将取消个人指定，改为继承共享工具中你可用的部分。")
            } else if store.entity["tools"] != .null {
                let tools = store.entity["tools"]
                note("当前已继承 \(tools["skills"].array.count) 个技能、\(tools["mcp"].array.count) 个 MCP（均使用你自己的变量与密钥）。")
            } else {
                note("当前跟随你账号下该引擎的默认工具设置。")
            }
        }
    }

    @ViewBuilder private func checklist(_ title: String, _ key: String, _ items: [SettingValue]) -> some View {
        let selected = draft.tools[key]?.array ?? []
        let known = Set(items.map(\.agentID))
        let previous = original.tools[key]?.agentStrings ?? []
        let extra = (draft.tools[key]?.agentStrings ?? []).filter { !previous.contains($0) }
        let missing = (previous + extra).filter { !known.contains($0) }
        let total = items.count + missing.count
        HStack {
            Text(title).fontWeight(.medium)
            Spacer()
            note(total == 0 ? "暂无可选项" : "已选 \(selected.count) / \(total)")
        }
        ForEach(items, id: \.agentID) { item in
            let name = item["label"].string ?? item.agentName
            Toggle(isOn: $draft.tools.agentContains(key, item.agentID)) {
                VStack(alignment: .leading, spacing: 3) {
                    Text(name)
                    if let hint = item["hint"].string, !hint.isEmpty { note(hint) }
                }
            }.help(item["hint"].string ?? item["description"].string ?? name)
        }
        ForEach(missing, id: \.self) { id in
            Toggle("\(id)（暂不可用，可取消）", isOn: $draft.tools.agentContains(key, id))
        }
    }

    private func note(_ text: String) -> some View {
        Text(text).font(.caption).foregroundStyle(SidebarPalette.soft).fixedSize(horizontal: false, vertical: true)
    }

    private func loadTools() async {
        failure = nil
        do {
            let data = try await store.api.settings(["agents", "defaults"])
            if !Task.isCancelled { catalog = data }
        } catch { if !Task.isCancelled { failure = error.localizedDescription } }
    }

    private func save() {
        guard !needsCatalog else { return }
        let fields = draft.patch(from: original, owner: store.owner)
        guard !fields.isEmpty else { return }
        let message = fields["cwd"] == nil ? "Bot 运行设置已保存" : "身份与工作目录已保存（下条消息将开启新会话）"
        store.patch(fields, success: store.owner ? message : "我的工具配置已保存")
    }
}
