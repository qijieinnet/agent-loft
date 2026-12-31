import LoftKit
import SwiftUI

struct AgentSettings: View {
    let fleet: FleetStore
    let server: String
    let page: String
    var preferredEngine: String? = nil
    @Environment(\.settingsEngineChanged) private var engineChanged
    @ViewState private var saving = false
    @ViewState private var selection = ""
    @ViewState private var pending = ""
    @ViewState private var dirty = false

    var body: some View {
        Group {
            if let api = try? fleet.sessionClient(server), let user = fleet.currentUserByServer[server] {
                let context = AgentSettingsContext(api: api, fleet: fleet, server: server, user: user)
                if page == "experts" {
                    AgentExpertList(context: context)
                } else if page == "defaults" || context.admin {
                    enginePage(context)
                } else {
                    Text("仅管理员可以修改实例配置。")
                }
            } else {
                ContentUnavailableView("尚未连接服务器", systemImage: "network.slash")
            }
        }
    }

    @ViewBuilder private func enginePage(_ context: AgentSettingsContext) -> some View {
        let options = AgentSettingsContext.choices(fleet.agentsByServer[server] ?? [], personal: page == "defaults")
        let chat = page == "commands" ? fleet.activeConversation : nil
        let preferred = preferredEngine ?? (chat?.serverProfileId == server ? chat?.agent : nil)
        let initial = preferred.flatMap { options.contains($0) ? $0 : nil } ?? options.first ?? ""
        let engine = options.contains(selection) ? selection : initial
        if engine.isEmpty {
            ContentUnavailableView("没有可用的引擎", systemImage: "lock", description: Text("请联系管理员检查引擎和账号权限。"))
        } else {
            VStack(spacing: 0) {
                Picker("引擎", selection: Binding(get: { engine }, set: { next in
                    guard next != engine else { return }
                    if dirty { pending = next } else { selection = next }
                })) {
                    ForEach(options, id: \.self) { Text(AgentSettingsContext.label($0)).tag($0) }
                }.padding(.horizontal, 20).padding(.vertical, 10).disabled(saving)
                Divider()
                Group {
                    switch page {
                    case "defaults": AgentPersonalDefaults(context: context, engine: engine, dirty: $dirty)
                    case "engines": AgentEngineConfiguration(context: context, engine: engine, dirty: $dirty)
                    case "commands": AgentCommands(context: context, engine: engine, dirty: $dirty)
                    default: EmptyView()
                    }
                }.id(engine)
            }
            .onAppear { if selection.isEmpty { selection = engine } }
            .onChange(of: engine, initial: true) { _, id in engineChanged(id) }
            .onPreferenceChange(SettingsSaving.self) { [binding = $saving] value in binding.wrappedValue = value }
            .preference(key: SettingsDirty.self, value: dirty)
            .confirmationDialog("放弃未保存的修改并切换引擎？", isPresented: Binding(
                get: { !pending.isEmpty }, set: { if !$0 { pending = "" } }
            ), titleVisibility: .visible, presenting: pending) { next in
                Button("放弃并切换", role: .destructive) { dirty = false; selection = next }
                Button("取消", role: .cancel) {}
            }
        }
    }
}

struct AgentSettingsContext {
    let api: LoftAPIClient
    let fleet: FleetStore
    let server: String
    let user: PublicUser
    var admin: Bool { user.role == "admin" }
    static let engines = ["pi", "omp", "codex", "agy", "claude", "workbuddy", "dsh", "trae"]
    static func label(_ id: String) -> String {
        switch id {
        case "pi": "Pi"
        case "omp": "OMP"
        case "codex": "Codex"
        case "agy": "Antigravity"
        case "claude": "Claude Code"
        case "workbuddy": "WorkBuddy"
        case "dsh": "dsh（DeepSeek）"
        case "trae": "TRAE 企业版"
        default: id
        }
    }

    static func choices(_ agents: [AgentDescriptor], personal: Bool) -> [String] {
        guard personal else { return engines }
        return engines.filter { id in agents.contains { $0.id == id && $0.enabled && $0.allowed != false } }
    }

    @MainActor func refresh() {
        Task { await fleet.refreshBootstrap(for: server, api: api) }
    }
}

typealias AgentFields = [String: SettingValue]

extension SettingValue {
    var agentID: String { self["id"].string ?? "" }
    var agentName: String { self["name"].string ?? agentID }
    var agentStrings: [String] { array.compactMap(\.string) }
    static func agentList(_ strings: [String]) -> Self { .array(strings.map(Self.string)) }
}

extension Binding where Value == AgentFields {
    func agentText(_ key: String, _ fallback: String = "") -> Binding<String> {
        Binding<String>(get: { wrappedValue[key]?.string ?? fallback }, set: { wrappedValue[key] = .string($0) })
    }
    func agentFlag(_ key: String, _ fallback: Bool = false) -> Binding<Bool> {
        Binding<Bool>(get: { wrappedValue[key]?.bool ?? fallback }, set: { wrappedValue[key] = .bool($0) })
    }
    func agentContains(_ key: String, _ id: String) -> Binding<Bool> {
        Binding<Bool>(get: { wrappedValue[key]?.array.contains(.string(id)) == true }, set: { on in
            var ids = wrappedValue[key]?.array ?? []
            ids.removeAll { $0 == .string(id) }
            if on { ids.append(.string(id)) }
            wrappedValue[key] = .array(ids)
        })
    }
}

struct AgentPageLoad<Content: View>: View {
    let api: LoftAPIClient
    let path: [String]
    @ViewBuilder let content: (SettingValue) -> Content
    @ViewState private var value: SettingValue? = nil
    @ViewState private var failure: String? = nil
    @ViewState private var retry = 0

    var body: some View {
        Group {
            if let value { content(value) }
            else if let failure {
                VStack { Text(failure).foregroundStyle(.red); Button("重试") { retry += 1 } }
            } else { ProgressView("正在读取…") }
        }.frame(maxWidth: .infinity, maxHeight: .infinity)
        .task(id: retry) {
            failure = nil
            do { value = try await api.settings(path) }
            catch { if !Task.isCancelled { failure = error.localizedDescription } }
        }
    }
}

struct AgentModelPicker: View {
    let models: [ConversationModelItem]
    @Binding var model: String
    var effort: Binding<String>?
    var defaultLabel = "默认"
    var expert = false
    var strict = false

    private var picked: ConversationModelItem? {
        if !model.isEmpty {
            let match = models.first { $0.id == model }
            if match != nil || !expert { return match }
        }
        return models.first { $0.isDefault == true || (!expert && $0.id == "default") }
            ?? (expert ? models.first { $0.efforts?.isEmpty == false } : nil)
    }

    var body: some View {
        if models.isEmpty && !expert {
            TextField("模型", text: $model, prompt: Text(defaultLabel))
            if let effort { TextField("思考程度", text: effort, prompt: Text("默认")) }
        } else {
            Picker("模型", selection: $model) {
                if expert, let item = models.first(where: { $0.isDefault == true }) ?? models.first(where: { $0.id == "default" }) {
                    Text("默认（\(item.label.isEmpty ? item.id : item.label)）").tag("")
                } else { Text(defaultLabel).tag("") }
                if !model.isEmpty && (model == "default" || !models.contains(where: { $0.id == model })) {
                    Text("\(model)（当前值）").tag(model)
                }
                ForEach(models) { item in
                    if item.id != "default" {
                        Text(item.label.isEmpty || item.label == item.id ? item.id : "\(item.label) · \(item.id)").tag(item.id)
                    }
                }
            }
            .onChange(of: model) { _, _ in
                if let effort, (expert || (strict && picked?.efforts != nil)),
                   picked?.efforts?.contains(effort.wrappedValue) != true { effort.wrappedValue = "" }
            }
            if let effort {
                let values = picked?.efforts ?? []
                Picker("思考程度", selection: effort) {
                    Text("默认").tag("")
                    if !effort.wrappedValue.isEmpty && !values.contains(effort.wrappedValue) {
                        Text("\(effort.wrappedValue)（当前值）").tag(effort.wrappedValue)
                    }
                    ForEach(values, id: \.self) { Text(ChatModelFormatter.effortLabel($0)).tag($0) }
                }.disabled(values.isEmpty && effort.wrappedValue.isEmpty)
            }
        }
    }
}

struct AgentSheetBar: View {
    let action: String
    var disabled = false
    var busy = false
    var failure: String?
    var dirty = false
    @ViewState private var discarding = false
    let submit: () -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        Divider()
        HStack {
            Button("取消") { if dirty { discarding = true } else { dismiss() } }.keyboardShortcut(.cancelAction)
            Spacer()
            if let failure { Text(failure).font(.callout).foregroundStyle(.red).textSelection(.enabled) }
            if busy { ProgressView().controlSize(.small) }
            Button(action, action: submit).keyboardShortcut(.defaultAction).disabled(disabled)
        }.padding(14).disabled(busy)
        .interactiveDismissDisabled(dirty || busy)
        .confirmationDialog("放弃未保存的修改？", isPresented: $discarding, titleVisibility: .visible) {
            Button("放弃修改", role: .destructive) { dismiss() }
            Button("继续编辑", role: .cancel) {}
        }
    }
}
