import LoftKit
import SwiftUI

struct ConnectionExpert: Identifiable, Sendable {
    let id: String
    let label: String
    let engine: String
}

struct ConnectionFeishuState: Sendable {
    var bots: SettingValue = .null
    var choices: [ConnectionExpert] = []
    var personal: [SettingValue] = []
    var status: [SettingValue] = []
    var pairs: SettingValue = .null
    var slash: [SettingValue] = []
    var statusUnavailable = false
    var slashUnavailable = false

    static func load(api: LoftAPIClient, agents: [AgentDescriptor]) async throws -> Self {
        async let config = api.settings(["config"])
        async let experts = api.settings(["experts", "brief"])
        async let personal = api.settings(["bots"])
        async let status = try? api.settings(["feishu", "status"])
        async let pairs = try? api.settings(["pairing"])
        async let slash = try? api.settings(["feishu", "slash"])
        var builtins = agents
        if builtins.isEmpty { builtins = try await api.fetchBootstrap().agents ?? [] }
        var choices = builtins.map { ConnectionExpert(id: $0.id, label: $0.label, engine: $0.id) }
        for e in try await experts["experts"].array where e["shared"].bool == true {
            choices.append(ConnectionExpert(id: e.cID, label: e.cName + "（共享）", engine: e.cText("engine")))
        }
        let (live, pairing, commands) = await (status, pairs, slash)
        return try await Self(bots: config["feishu"]["bots"], choices: choices, personal: personal["bots"].array,
                              status: live?.array ?? [], pairs: pairing ?? .null, slash: commands?["bots"].array ?? [],
                              statusUnavailable: live == nil, slashUnavailable: commands == nil)
    }
}

struct ConnectionBotDraft: Equatable {
    let original: SettingValue
    var name: String
    var enabled: Bool
    var appID: String
    var secret = ""
    var domain: String
    var owners: String
    var selected: Set<String>
    var preferred: String
    var bound: String

    init(_ bot: SettingValue, register: Bool) {
        original = bot
        name = bot["name"].string ?? (register ? "Agent 助手" : "新机器人")
        enabled = bot["enabled"].bool ?? true
        appID = bot.cText("appId")
        domain = bot["domain"].string ?? "feishu"
        owners = bot["allowFrom"].cStrings.joined(separator: "\n")
        selected = Set((bot["experts"] == .null ? bot["agents"] : bot["experts"]).cStrings)
        preferred = bot["defaultExpert"].string ?? bot.cText("defaultAgent")
        if bot == .null && !register { selected = ["claude"]; preferred = "claude" }
        bound = bot.cText("boundBotId")
    }

    var ownerIDs: [String] { owners.split { $0.isWhitespace || $0 == "," }.map { $0.lowercased() } }
    var invalidOwners: Bool { ownerIDs.contains { !$0.hasPrefix("ou_") || $0.count <= 3 } }
    var maskedSecret: Bool { secret.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix("••••••") }

    var credentials: [String: SettingValue] {
        ["id": .string(original.cID), "appId": .string(appID.trimmingCharacters(in: .whitespacesAndNewlines)),
         "appSecret": .string(secret.trimmingCharacters(in: .whitespacesAndNewlines)), "domain": .string(domain)]
    }

    func payload(_ choices: [ConnectionExpert], register: Bool) -> [String: SettingValue] {
        let enabledChoices = choices.filter { selected.contains($0.id) }
        let main = enabledChoices.first { $0.id == preferred } ?? enabledChoices.first
        var body: [String: SettingValue] = [
            "name": .string(name.trimmingCharacters(in: .whitespacesAndNewlines)),
            "experts": .array(enabledChoices.map { .string($0.id) }), "defaultExpert": .string(main?.id ?? "")
        ]
        if !bound.isEmpty { body["boundBotId"] = .string(bound) }
        if register { return body }
        body.merge(credentials) { _, value in value }
        body["enabled"] = .bool(enabled)
        body["allowFrom"] = .array(ownerIDs.map(SettingValue.string))
        var seen = Set<String>()
        body["agents"] = .array(enabledChoices.compactMap { seen.insert($0.engine).inserted ? .string($0.engine) : nil })
        body["defaultAgent"] = .string(main?.engine ?? "")
        return body
    }

    // The server replaces the whole array. Preserve other bots without submitting their unsaved forms.
    func updating(_ saved: [SettingValue], with replacement: SettingValue?) throws -> [SettingValue] {
        var next = saved
        if original == .null {
            if let replacement { next.append(replacement) }
        } else {
            guard let i = saved.firstIndex(where: { $0.cID == original.cID }), saved[i] == original else {
                throw LoftAPIError.conflict("此机器人已被其他人修改或删除，请刷新并重新编辑。")
            }
            if let replacement { next[i] = replacement } else { next.remove(at: i) }
        }
        return next
    }
}

struct ConnectionFeishu: View {
    let session: ConnectionSession
    @Environment(\.openSettingsPage) private var openPage
    @ViewState private var drafts: [UUID] = []
    @ViewState private var registering = false
    private var state: ConnectionFeishuState { session.admin }
    private var bots: [SettingValue] { state.bots.array }

    var body: some View {
        pairing
        Section("机器人列表") {
            HStack {
                Button("扫码创建新机器人") { registering = true }.disabled(registering)
                Button("手动添加") { drafts.append(UUID()) }
                Spacer()
                ConnectionCaption("Lark 国际版请手动添加")
            }
            if state.statusUnavailable { Text("机器人连接状态加载失败，请刷新重试。").foregroundStyle(.red) }
            if bots.isEmpty && drafts.isEmpty && !registering { ConnectionCaption("还没有飞书机器人。") }
            ConnectionCaption("可使用内置或共享专家。绑定账号后，每个人与共享专家私聊时使用各自的记忆和工具。")
            if registering {
                ConnectionBotEditor(session: session, bot: .null, register: true) { registering = false }
            }
            ForEach(drafts, id: \.self) { id in
                ConnectionBotEditor(session: session, bot: .null) { drafts.removeAll { $0 == id } }
            }
            ForEach(bots, id: \.cID) { bot in
                ConnectionBotEditor(session: session, bot: bot)
            }
        }
        slashPanel.settingsSection("slash")
    }

    private func botName(_ row: SettingValue) -> String {
        bots.first { $0.cID == row.cText("channelId") }?.cName ?? row.cText("channelId")
    }

    @ViewBuilder private var pairing: some View {
        let pending = state.pairs["pending"].array
        let approved = state.pairs["approved"].array
        Section("配对请求（\(pending.count)）") {
            Button("刷新配对请求") { session.run(reload: false, writing: false) { api in
                session.admin.pairs = try await api.settings(["pairing"])
            } }
            if state.pairs == .null { Text("配对请求加载失败，请刷新重试。").foregroundStyle(.red) }
            else if bots.isEmpty && pending.isEmpty { ConnectionCaption("先添加飞书机器人。收到访客的配对请求后，可在这里批准。") }
            else { ConnectionCaption("白名单外的访客会收到配对码，批准后才能使用对应机器人。每个机器人单独授权。") }
            ForEach(pending.indices, id: \.self) { i in
                let item = pending[i]
                let request = item["request"]
                HStack {
                    VStack(alignment: .leading) {
                        Text(verbatim: "\(request.cText("code")) · \(botName(item))").privacySensitive()
                        ConnectionCaption("\(request.cText("userId")) · \(request["createdAt"].cTime) · 1 小时内有效")
                    }
                    Spacer()
                    Button("批准") {
                        session.confirm("批准配对？", "允许 \(request.cText("userId")) 使用「\(botName(item))」。") {
                            session.run("已批准") { api in
                                _ = try await api.settings(["pairing", "approve"], method: "POST", body: ["code": request["code"]])
                            }
                        }
                    }
                }
            }
        }
        .settingsSection("pair")
        Section("已配对用户（\(approved.count)）") {
            if state.pairs == .null { ConnectionCaption("已配对用户加载失败。") }
            else if approved.isEmpty { ConnectionCaption("暂无已配对用户。") }
            ForEach(approved.indices, id: \.self) { i in
                let item = approved[i]
                HStack {
                    Text(verbatim: "\(botName(item)) · \(item.cText("userId"))").textSelection(.enabled)
                    Spacer()
                    Button("撤销", role: .destructive) {
                        session.confirm("撤销配对？", "\(item.cText("userId")) 将需要重新配对「\(botName(item))」。", destructive: true) {
                            session.run { api in
                                let response = try await api.settings(["pairing", "revoke"], method: "POST", body: ["channelId": item["channelId"], "userId": item["userId"]])
                                session.notice = response["ok"].bool == true ? "已撤销" : "此配对已不存在。"
                            }
                        }
                    }
                }
            }
        }
    }

    private var syncing: Bool { state.slash.contains { $0["status"].cText("state") == "syncing" } }
    private var slashPanel: some View {
        Section("指令面板") {
            ConnectionCaption("飞书输入框的 / 指令按机器人同步，默认引擎的命令在前。启动、保存命令设置及每 6 小时自动同步。")
            HStack {
                Button("立即同步") {
                    session.run(reload: false) { api in
                        _ = try await api.settings(["feishu", "slash", "sync"], method: "POST")
                        try await Task.sleep(for: .milliseconds(500))
                        session.admin.slash = try await api.settings(["feishu", "slash"])["bots"].array
                        session.admin.slashUnavailable = false
                    }
                }.disabled(syncing || bots.isEmpty)
                Button("刷新状态") { session.run(reload: false, writing: false) { api in
                    session.admin.slash = try await api.settings(["feishu", "slash"])["bots"].array
                    session.admin.slashUnavailable = false
                } }
                Button("编辑斜杠命令") { openPage("commands") }
            }
            if bots.isEmpty { ConnectionCaption("添加飞书机器人后，这里将显示各机器人的指令同步状态。") }
            else if state.slashUnavailable { Text("指令同步状态加载失败，请刷新重试。").foregroundStyle(.red) }
            else if state.slash.isEmpty { ConnectionCaption("没有运行中的飞书机器人。") }
            ForEach(state.slash, id: \.cID) { bot in
                LabeledContent(bot.cName, value: describe(bot["status"]))
            }
        }.task(id: syncing && !state.slashUnavailable && !session.busy) {
            guard !session.busy && !state.slashUnavailable else { return }
            do {
                while syncing {
                    try await Task.sleep(for: .seconds(2))
                    guard !session.busy else { continue }
                    let api = try session.fleet.sessionClient(session.server)
                    let data = try await api.settings(["feishu", "slash"])
                    if !Task.isCancelled && !session.busy { session.admin.slash = data["bots"].array }
                }
            } catch { if !Task.isCancelled { session.admin.slashUnavailable = true } }
        }
    }

    private func describe(_ status: SettingValue) -> String {
        switch status.cText("state") {
        case "syncing": return "同步中…重建时每条间隔 1 秒，命令较多可能需要一两分钟。"
        case "error": return "同步失败：" + (status["error"].string ?? "请检查机器人权限后重试。")
        case "done":
            let skipped = status["skipped"].cStrings
            let result = status["changed"].bool == true ? "已同步" : "已是最新"
            return "\(status["at"].cTime) · \(result) \(status["registered"].int ?? 0) 条，约 5～8 分钟生效" +
                (skipped.isEmpty ? "" : "。以下指令未注册（限小写字母、数字、-、_，最长 32）：" + skipped.joined(separator: "、"))
        default: return "等待首次同步"
        }
    }
}

private struct ConnectionBotEditor: View {
    let session: ConnectionSession
    let bot: SettingValue
    let register: Bool
    let removeDraft: (@MainActor () -> Void)?
    @ViewState private var draft: ConnectionBotDraft
    @ViewState private var expanded: Bool
    private var choices: [ConnectionExpert] { session.admin.choices }
    private var personal: [SettingValue] { session.admin.personal }
    private var selected: [ConnectionExpert] { choices.filter { draft.selected.contains($0.id) } }
    private var invalidBot: Bool { !draft.bound.isEmpty && !personal.contains { $0.cID == draft.bound } }
    private var validCredentials: Bool {
        !draft.maskedSecret && !draft.appID.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
        (!draft.secret.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !bot.cText("appSecret").isEmpty)
    }
    private var dirty: Bool { draft != ConnectionBotDraft(draft.original, register: register) }

    init(session: ConnectionSession, bot: SettingValue, register: Bool = false, removeDraft: (@MainActor () -> Void)? = nil) {
        self.session = session
        self.bot = bot
        self.register = register
        self.removeDraft = removeDraft
        _draft = ViewState(wrappedValue: ConnectionBotDraft(bot, register: register))
        _expanded = ViewState(wrappedValue: bot == .null)
    }

    var body: some View {
        DisclosureGroup(isExpanded: $expanded) {
            VStack(alignment: .leading, spacing: 10) {
                if draft.original != bot { Text("机器人已被修改，请还原到最新配置再编辑。").foregroundStyle(.orange) }
                if let error = session.admin.status.first(where: { $0.cID == bot.cID })?["error"].string {
                    Text(verbatim: error).foregroundStyle(.red).textSelection(.enabled)
                }
                TextField("机器人名称", text: $draft.name)
                if register {
                    ConnectionCaption("扫码会创建飞书应用并将扫码人设为 Owner。")
                } else {
                    Toggle("启用", isOn: $draft.enabled)
                    TextField("App ID", text: $draft.appID)
                    SecureField(bot.cText("appSecret").isEmpty ? "App Secret" : "App Secret（留空保留）", text: $draft.secret)
                    if draft.maskedSecret { Text("不能使用打码后的密钥，请填写完整密钥或留空保留原值。").foregroundStyle(.red) }
                    else if draft.enabled && !validCredentials { ConnectionCaption("启用机器人需要 App ID 和 App Secret。") }
                    Picker("域名", selection: $draft.domain) { Text("飞书").tag("feishu"); Text("Lark").tag("lark") }
                }
                expertControls
                Picker("1:1 专属绑定 Bot", selection: $draft.bound) {
                    Text("不绑定（普通机器人）").tag("")
                    ForEach(personal, id: \.cID) { item in
                        Text(verbatim: item.cName + (item["isShared"].bool == true ? "（共享 · \(item["members"].array.count) 人）" : "（个人）")).tag(item.cID)
                    }
                    if invalidBot { Text("原 Bot 不可用，请重新选择").tag(draft.bound).disabled(true) }
                }.onChange(of: draft.bound) { _, id in
                    if register && draft.name == "Agent 助手", let picked = personal.first(where: { $0.cID == id }) { draft.name = picked.cName }
                }
                if !register {
                    TextField("Owner 白名单（open_id，一行一个）", text: $draft.owners, axis: .vertical).lineLimit(2...5)
                    if draft.invalidOwners { Text("Owner 必须填写以 ou_ 开头的 open_id，多个用空格、逗号或换行分隔。").foregroundStyle(.red) }
                    else { ConnectionCaption("访客无需加入 Owner 白名单，在「配对请求」中单独批准即可。") }
                }
                ConnectionCaption("专属绑定后，已关联账号的私聊直接进入 Bot 对话。私人 Bot 仅本人可用，共享 Bot 仅成员可用。")
                actions
            }.padding(.vertical, 8)
        } label: {
            HStack {
                Text(bot == .null ? (register ? "扫码创建" : "手动添加") : bot.cName).fontWeight(.medium)
                Spacer()
                ConnectionCaption(status)
            }
        }
        .preference(key: SettingsDirty.self, value: dirty || bot == .null)
        .onChange(of: bot) { _, updated in
            if !dirty { draft = ConnectionBotDraft(updated, register: register) }
        }
    }

    private var status: String {
        if dirty || bot == .null { return "未保存" }
        if bot["enabled"].bool != true { return "未启用" }
        if session.admin.statusUnavailable { return "状态未知" }
        let value = session.admin.status.first { $0.cID == bot.cID }?.cText("state") ?? ""
        return ["connected": "已连接", "connecting": "连接中", "reconnecting": "重连中", "failed": "连接失败", "stopped": "已停止"][value] ?? "未运行"
    }

    @ViewBuilder private var expertControls: some View {
        Text("可用专家").font(.callout.weight(.medium))
        ConnectionCaption("只选共享专家即可专用；选多位时可通过 /expert 切换。默认专家用于新聊天和绑定后的私聊。")
        LazyVGrid(columns: [GridItem(.adaptive(minimum: 152), alignment: .leading)]) {
            ForEach(choices) { choice in
                Toggle(choice.label, isOn: Binding(get: { draft.selected.contains(choice.id) }, set: { on in
                    if on { draft.selected.insert(choice.id) } else { draft.selected.remove(choice.id) }
                    if !draft.selected.contains(draft.preferred) { draft.preferred = selected.first?.id ?? "" }
                })).toggleStyle(.checkbox)
            }
        }
        ForEach(draft.selected.subtracting(choices.map(\.id)).sorted(), id: \.self) { id in
            Button("移除不可用专家 \(id)") { draft.selected.remove(id) }
        }
        if !selected.isEmpty {
            Picker("默认专家", selection: Binding(get: { draft.selected.contains(draft.preferred) ? draft.preferred : selected.first?.id ?? "" }, set: { draft.preferred = $0 })) {
                ForEach(selected) { Text(verbatim: $0.label).tag($0.id) }
            }
        } else { ConnectionCaption("请至少选择一位专家。") }
    }

    private var actions: some View {
        HStack {
            Button(register ? "生成二维码" : "保存") {
                let body = draft.payload(choices, register: register)
                if register {
                    session.scan = ConnectionScan(registration: body, onRegistered: removeDraft)
                } else {
                    session.confirm("保存飞书机器人？", "「\(draft.name)」的连接、专家、绑定和访问权限将立即生效。") { persist(.object(body)) }
                }
            }.disabled(selected.isEmpty || selected.count != draft.selected.count || invalidBot || draft.original != bot ||
                       (!register && (draft.invalidOwners || draft.maskedSecret || (draft.enabled && !validCredentials) || (bot != .null && !dirty))))
            if !register {
                Button("测试凭据") {
                    session.run(reload: false, privateFailure: "测试失败，请检查凭据和域名。", writing: false) { api in
                        let result = try await api.settings(["feishu", "test"], method: "POST", body: draft.credentials)
                        if result["ok"].bool == true { session.notice = "凭据有效" }
                        else {
                            let code = result.cText("message").split(separator: " ").first ?? ""
                            let detail = code.hasPrefix("code=") && code.dropFirst(5).allSatisfy(\.isNumber) ? "（\(code)）" : ""
                            session.failure = "凭据无效\(detail)，请检查 App ID、App Secret 和域名。"
                        }
                    }
                }.disabled(!validCredentials)
            }
            Spacer()
            if let removeDraft {
                Button("取消") {
                    if dirty { session.confirm("放弃机器人草稿？", "未保存的配置将丢失。", destructive: true, action: removeDraft) }
                    else { removeDraft() }
                }
            }
            else {
                if dirty { Button("还原") { draft = ConnectionBotDraft(bot, register: false) } }
                Button("删除", role: .destructive) {
                    session.confirm("删除「\(bot.cName)」？", "机器人将立即停止，飞书应用不会删除。", destructive: true) { persist(nil) }
                }
                .disabled(draft.original != bot)
            }
        }
    }

    private func persist(_ value: SettingValue?) {
        session.run(value == nil ? "已删除机器人" : "已保存机器人", bootstrap: true, privateFailure: draft.secret.isEmpty ? nil : "保存失败，请检查机器人凭据、绑定和专家设置。") { api in
            let existing = try await api.settings(["config"])["feishu"]["bots"]
            guard case .array(let saved) = existing else { throw LoftAPIError.invalidResponse }
            let next = try draft.updating(saved, with: value)
            let response = try await api.settings(["config"], method: "PUT", body: ["feishu": .object(["bots": .array(next)])])
            if let updated = response["feishu"]["bots"].array.first(where: { $0.cID == bot.cID }) {
                draft = ConnectionBotDraft(updated, register: false)
            }
            removeDraft?()
        }
    }
}
