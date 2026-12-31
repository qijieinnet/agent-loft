import LoftKit
import SwiftUI

struct AgentPersonalDefaults: View {
    let context: AgentSettingsContext
    let engine: String
    @Binding var dirty: Bool

    var body: some View {
        AgentPageLoad(api: context.api, path: ["agents", "defaults"]) { data in
            if data["agents"][engine] == .null {
                Text("没有 \(AgentSettingsContext.label(engine)) 的使用权限，请联系管理员。")
            } else {
                AgentDefaultForm(context: context, engine: engine, data: data, dirty: $dirty)
            }
        }
    }
}

enum AgentToolPolicy {
    static func supportsAuto(_ engine: String, admin: Bool) -> Bool {
        admin && (engine == "claude" || engine == "agy")
    }

    static func supportsMachine(_ engine: String, admin: Bool) -> Bool {
        admin && engine != "agy" && engine != "trae"
    }

    // Omitted fields survive on the server. Explicit null restores inheritance; [] disables loading.
    static func defaultsPatch(_ draft: AgentFields, previous: AgentFields, engine: String, admin: Bool) -> AgentFields {
        var editable = ["skills", "permission"]
        if engine != "trae" { editable += ["mcp", "memoAccess"] }
        if supportsMachine(engine, admin: admin) { editable.append("machineSkills") }
        return draft.filter { key, value in
            guard editable.contains(key), previous[key] != value else { return false }
            if key == "permission", value == .string("auto") { return supportsAuto(engine, admin: admin) }
            if key == "mcp", value == .null { return supportsMachine(engine, admin: admin) }
            return true
        }
    }
}

private struct AgentDefaultForm: View {
    @Environment(\.openSettingsPage) private var openPage
    let context: AgentSettingsContext
    let engine: String
    let data: SettingValue
    @Binding var dirty: Bool
    @ViewState private var draft: AgentFields = [:]
    @ViewState private var previous: AgentFields = [:]
    @ViewState private var savedMemo: AgentFields = [:]
    @ViewState private var busy = false
    @ViewState private var message = ""
    @ViewState private var failure = ""

    private var patch: AgentFields {
        AgentToolPolicy.defaultsPatch(draft, previous: previous, engine: engine, admin: context.admin)
    }
    private var follow: String {
        switch engine {
        case "codex": "跟随沙箱设置"
        case "agy": "跟随 Antigravity 本机规则"
        case "trae": "跟随 TRAE（只读，写入需审批）"
        case "dsh": "跟随 dsh（工作区可写，越界才问）"
        case "omp": "跟随 OMP 默认设置"
        default: "跟随引擎（逐次询问）"
        }
    }

    var body: some View {
        Form {
            Section("新对话") {
                Picker("默认权限", selection: Binding(get: { draft["permission"]?.string ?? "" }, set: { level in
                    draft["permission"] = level.isEmpty ? .null : .string(level)
                })) {
                    Text(follow).tag("")
                    Text("逐次询问").tag("ask")
                    Text("自动改文件").tag("edit")
                    if AgentToolPolicy.supportsAuto(engine, admin: context.admin) { Text("自动判断").tag("auto") }
                }
                .settingsSection(engine)
                Text(permissionNote).font(.caption).foregroundStyle(.secondary)
            }
            AgentToolFields(data: data, engine: engine, expert: engine, admin: context.admin, personal: true, savedMemo: savedMemo, fields: $draft)
            Section {
                Text("默认加载只影响此内置专家。自定义专家的工具单独选择，系统工具仍按功能设置提供。")
                    .font(.caption).foregroundStyle(.secondary)
                HStack {
                    Button("管理技能") { openPage("skills") }
                    if engine != "trae" { Button("管理 MCP 服务") { openPage("mcp") } }
                }
            }
        }
        .formStyle(.grouped)
        .safeAreaInset(edge: .bottom) {
            HStack {
                if !failure.isEmpty { Text(failure).foregroundStyle(.red) }
                else { Text(message).foregroundStyle(.secondary) }
                Spacer()
                if busy { ProgressView().controlSize(.small) }
                Button("保存默认设置") { Task { await save() } }.buttonStyle(.borderedProminent).disabled(patch.isEmpty)
            }.padding().background(.bar)
        }
        .disabled(busy)
        .settingsSaving(busy)
        .onAppear {
            guard previous.isEmpty else { return }
            populate(data["agents"][engine].object)
        }
        .onChange(of: patch) { _, changes in
            dirty = !changes.isEmpty
            if dirty { message = ""; failure = "" }
        }
    }

    private var permissionNote: String {
        let choice = draft["permission"]?.string
        if choice == nil { return "未单独选择权限的对话沿用此设置，自定义专家仍受自身权限上限约束。" }
        switch engine {
        case "omp": return "高风险工具需确认，文件读写按 OMP 默认规则处理。"
        case "trae" where choice == "ask": return "使用只读沙箱，写入时在 Loft 确认。"
        case "agy" where choice == "edit": return "使用 Antigravity 自动改文件模式，其余操作按本机规则处理。"
        case "agy" where choice == "auto": return "使用 Antigravity 自动判断模式，需要确认的操作仍会询问。"
        case "agy": return "按 Antigravity 本机规则处理，已放行的操作可直接执行。"
        default:
            if choice == "auto" { return "Claude 逐个判断操作是否安全，拿不准时再询问。" }
            return choice == "edit" ? "工作目录内改文件不再询问，其余照常问。" : "改文件、跑命令都先问你。"
        }
    }

    private func populate(_ values: AgentFields) {
        previous = values
        if engine == "agy" && previous["mcp"] == .null { previous["mcp"] = .array([]) }
        draft = previous
    }

    private func save() async {
        busy = true; failure = ""
        defer { busy = false }
        do {
            let result = try await context.api.settings(["agents", "defaults"], method: "PUT", body: ["agents": .object([engine: .object(patch)])])
            guard case .object(let values) = result["agents"][engine] else { throw LoftAPIError.invalidResponse }
            if let changes = draft["memoAccess"]?.object { savedMemo.merge(changes) { _, new in new } }
            populate(values)
            context.refresh()
            message = "已保存，下次发消息生效。"
        } catch { failure = error.localizedDescription }
    }
}

struct AgentToolFields: View {
    let data: SettingValue
    let engine: String
    let expert: String
    let admin: Bool
    var personal = false
    var savedMemo: AgentFields = [:]
    @Binding var fields: AgentFields
    @ViewState private var manual: AgentFields = [:]

    private var machine: Bool {
        AgentToolPolicy.supportsMachine(engine, admin: admin) && data["machineMcp"] != .null
    }
    private var servers: [SettingValue] {
        guard machine, let prefix = data["machinePrefix"].string else { return data["mcp"].array }
        return data["mcp"].array + data["machineMcp"][engine].agentStrings.map {
            .object(["id": .string(prefix + $0), "name": .string($0 + "（本机）")])
        }
    }

    var body: some View {
        Section("我的技能") {
            choices("skills", items: data["skills"].array, inherit: personal ? "全部已启用的个人技能（含以后新增）" : nil)
            if machine && personal { Toggle("同时加载机器上的技能", isOn: $fields.agentFlag("machineSkills")) }
        }
        .settingsSection(engine + "-skills")
        if engine != "trae" {
            Section("我的 MCP") {
                choices("mcp", items: servers, inherit: personal && machine ? "沿用机器上的 MCP 配置" : nil)
            }
            .settingsSection(engine + "-mcp")
            Section("备忘录权限") {
                if data["memoLibraries"].array.isEmpty { Text("可先在备忘录中连接自己的笔记库。").foregroundStyle(.secondary) }
                ForEach(data["memoLibraries"].array, id: \.agentID) { library in
                    let mode = library["access"].string ?? "off"
                    Picker(library.agentName, selection: access(library)) {
                        Text("沿用笔记库默认（\(mode == "write" ? "读写" : mode == "read" ? "只读" : "关闭")）").tag("")
                        Text("关闭").tag("off")
                        Text("只读").tag("read")
                        Text("读写").tag("write")
                    }
                }
            }
            .settingsSection(engine + "-memos")
        } else { Text("TRAE 使用原生工具，不加载 Loft MCP。").foregroundStyle(.secondary) }
    }

    private func access(_ library: SettingValue) -> Binding<String> {
        let id = library.agentID
        let initial = (savedMemo[id] ?? library["expertAccess"][expert]).string ?? ""
        return Binding(get: {
            guard let change = fields["memoAccess"]?.object[id] else { return initial }
            return change.string ?? ""
        }, set: { value in
            var changes = fields["memoAccess"]?.object ?? [:]
            changes[id] = value.isEmpty ? .null : .string(value)
            if value == initial { changes.removeValue(forKey: id) }
            fields["memoAccess"] = changes.isEmpty ? nil : .object(changes)
        })
    }

    @ViewBuilder private func choices(_ key: String, items: [SettingValue], inherit: String?) -> some View {
        if let inherit {
            Picker("默认加载", selection: Binding(get: { fields[key] == .null }, set: { useDefault in
                if useDefault { manual[key] = fields[key]; fields[key] = .null }
                else { fields[key] = manual[key] ?? .array([]) }
            })) {
                Text(inherit).tag(true)
                Text("指定加载（可全部取消）").tag(false)
            }
        }
        if inherit == nil || fields[key] != .null {
            let ids = Set(items.map(\.agentID))
            let missing = (fields[key]?.agentStrings ?? []).filter { !ids.contains($0) }
            if items.isEmpty && missing.isEmpty { Text("暂无可选项").foregroundStyle(.secondary) }
            else { Text("已选 \(fields[key]?.array.count ?? 0) / \(items.count + missing.count)").font(.caption).foregroundStyle(.secondary) }
            ForEach(items, id: \.agentID) { item in
                Toggle(item.agentName, isOn: $fields.agentContains(key, item.agentID)).help(item["description"].string ?? "")
            }
            ForEach(missing, id: \.self) { id in
                Toggle("\(id)（暂不可用，可取消）", isOn: $fields.agentContains(key, id))
            }
        }
    }
}
