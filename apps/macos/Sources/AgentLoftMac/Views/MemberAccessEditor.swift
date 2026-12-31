import LoftKit
import SwiftUI

struct MemberTarget: Identifiable {
    var user: SettingValue = .null
    var devices = false
    var id: String { user.agentID + (devices ? ":devices" : ":edit") }
}

struct MemberDraft: Equatable {
    static let capabilities = [("remote", "远程终端与桌面"), ("files", "工作区面板"), ("gitRemote", "Git 远程操作"),
                               ("deviceBrowser", "浏览器控制"), ("deviceDesktop", "电脑桌面控制")]
    static let groups = [("experts", "共享专家"), ("agents", "内置 Agent"), ("servers", "服务器切换")]
    var name: String
    var password = ""
    var role: String
    var flags: AgentFields = [:]
    var grants: AgentFields = [:]
    var selections: AgentFields = [:]

    init(_ user: SettingValue) {
        name = user.agentName
        role = user["role"].string ?? "member"
        for (key, _) in Self.capabilities { flags[key] = .bool(user[key].bool == true) }
        for (key, _) in Self.groups { grants[key] = user["permissions"][key] }
    }

    mutating func setUnlimited(_ unlimited: Bool, key: String, ids: [String]) {
        if unlimited {
            selections[key] = grants[key]
            grants[key] = .null
        } else {
            grants[key] = selections[key] ?? .agentList(ids)
        }
    }

    var trimmedName: String { name.trimmingCharacters(in: .whitespacesAndNewlines) }

    func validation(creating: Bool) -> String? {
        if creating && trimmedName.wholeMatch(of: /[\p{L}\p{N}_.@-]{1,32}/.matchingSemantics(.unicodeScalar)) == nil {
            return "用户名为 1～32 个文字、数字或 _ . @ -"
        }
        if (creating || !password.isEmpty) && !(8...256).contains(password.utf16.count) { return "密码需为 8～256 位" }
        return nil
    }

    func payload(for user: SettingValue) -> AgentFields {
        let creating = user == .null
        var body: AgentFields = [:]
        if creating { body["name"] = .string(trimmedName) }
        if role != user["role"].string { body["role"] = .string(role) }
        if !password.isEmpty { body["password"] = .string(password) }
        if role == "member" {
            for (key, value) in flags where creating || value.bool != (user[key].bool == true) { body[key] = value }
            let changes = grants.filter { creating || $0.value != user["permissions"][$0.key] }
            if !changes.isEmpty { body["permissions"] = .object(changes) }
        }
        return body
    }

    func warning(for user: SettingValue, isMe: Bool) -> String {
        let patch = payload(for: user)
        var lines: [String] = []
        if patch["role"] == .string("admin") { lines.append("管理员能修改全部设置、管理用户，并可操作服务器和设备。只给完全信任的人开通。") }
        if patch["remote"] == .bool(true) { lines.append("终端和桌面能以主机账号直接读写文件（包括其他人的对话和配置密钥）、安装软件、停止服务，不经过授权卡。") }
        if patch["files"] == .bool(true) { lines.append("工作区面板允许读写、上传、删除工作区文件及操作 Git，不经过授权卡。") }
        if patch["gitRemote"] == .bool(true) { lines.append("Git 远程操作会使用服务器账号和密钥获取、拉取、推送，不会强制推送。") }
        if patch["deviceBrowser"] == .bool(true) { lines.append("全局启用 agent-browser 时，智能体可以通过内置浏览器操作网页。") }
        if patch["deviceDesktop"] == .bool(true) { lines.append("全局启用 cua-driver 时，智能体能查看本机屏幕并模拟鼠键操作桌面。") }
        if (user != .null && patch["deviceBrowser"] == .bool(false)) || (user["role"].string == "admin" && role == "member" && flags["deviceBrowser"] != .bool(true)) {
            lines.append("失去浏览器控制权限将关闭会话并清除该账号的浏览器配置。")
        }
        if user != .null && !password.isEmpty { lines.append(isMe ? "其他设备将下线，本机会用新密码重新登录。" : "重置密码将让该账号的设备全部下线。") }
        return lines.joined(separator: "\n\n")
    }
}

struct MemberAccessEditor: View {
    @Environment(\.dismiss) private var dismiss
    let context: PersonalContext
    let member: SettingValue
    let resources: SettingValue
    let isMe: Bool
    let onSave: (String) -> Void
    @ViewState private var draft: MemberDraft
    @ViewState private var confirm = false
    @ViewState private var error: String? = nil
    @ViewState private var busy = false
    private var creating: Bool { member == .null }

    init(context: PersonalContext, member: SettingValue, resources: SettingValue, isMe: Bool, onSave: @escaping (String) -> Void) {
        self.context = context
        self.member = member
        self.resources = resources
        self.isMe = isMe
        self.onSave = onSave
        _draft = ViewState(wrappedValue: MemberDraft(member))
    }

    var body: some View {
        let validation = draft.validation(creating: creating)
        let changed = creating ? draft != MemberDraft(.null) : !draft.payload(for: member).isEmpty
        let warning = draft.warning(for: member, isMe: isMe)
        VStack(spacing: 0) {
            Form {
                Section(creating ? "添加成员" : "账号 · \(member.agentName)") {
                    if creating { TextField("用户名", text: $draft.name) }
                    SecureField(creating ? "初始密码" : "重置密码（留空不改）", text: $draft.password).textContentType(.newPassword)
                    if !isMe {
                        Picker("身份", selection: $draft.role) {
                            Text("成员").tag("member")
                            Text("管理员").tag("admin")
                        }
                    }
                    Text(creating ? "密码 8～256 位。请让对方登录后在「账号与设备」里修改。" : "重置密码会让其他登录设备下线。")
                        .font(.caption).foregroundStyle(.secondary)
                }
                if draft.role == "member" {
                    Section("设备与工作区") {
                        ForEach(MemberDraft.capabilities, id: \.0) { key, title in
                            Toggle(title, isOn: $draft.flags.agentFlag(key))
                                .disabled(key == "gitRemote" && !creating && draft.flags["files"] != .bool(true) && draft.flags[key] != .bool(true))
                        }
                        Text("Git 远程操作需要同时启用工作区面板。终端、桌面及设备控制还需打开实例总开关。")
                            .font(.caption).foregroundStyle(.secondary)
                    }
                    ForEach(MemberDraft.groups, id: \.0) { key, title in scope(key, title) }
                    Text("自己创建的专家仍可使用。内置 Agent 权限不影响已授权的专家。当前服务器始终可用，其他服务器需要分别登录。")
                        .font(.caption).foregroundStyle(.secondary)
                }
            }.formStyle(.grouped).disabled(busy)
            AdminEditBar(label: creating ? "添加" : "保存", dirty: changed, busy: busy,
                         error: error ?? (changed ? validation : nil), disabled: !changed || validation != nil) {
                if warning.isEmpty { Task { await save() } } else { confirm = true }
            }
        }.frame(width: 530, height: isMe ? 250 : 540)
        .alert("\(creating ? "添加" : "更新")「\(draft.trimmedName)」？", isPresented: $confirm) {
            Button("取消", role: .cancel) {}
            Button("确认\(creating ? "添加" : "更新")", role: .destructive) { Task { await save() } }
        } message: { Text(warning) }
        .onChange(of: draft) { error = nil }
    }

    private func scope(_ key: String, _ title: String) -> some View {
        let known = resources[key].array
        let ids = known.map(\.agentID)
        let missing = member["permissions"][key].agentStrings.filter { !ids.contains($0) }
        return Section(title) {
            Toggle("全部允许（含以后新增）", isOn: Binding(get: { draft.grants[key] == .null },
                    set: { draft.setUnlimited($0, key: key, ids: ids) }))
            if case .array = draft.grants[key] {
                Text(ids.isEmpty && missing.isEmpty ? "暂无可选项" : "仅允许勾选项，可全部取消。")
                    .font(.caption).foregroundStyle(.secondary)
                ForEach(known, id: \.agentID) { item in Toggle(item.agentName, isOn: $draft.grants.agentContains(key, item.agentID)) }
                ForEach(missing, id: \.self) { id in Toggle("\(id)（暂不可用）", isOn: $draft.grants.agentContains(key, id)) }
            }
        }
    }

    private func save() async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        do {
            let result = try await context.api.settings(creating ? ["users"] : ["users", member.agentID],
                                                        method: creating ? "POST" : "PATCH", body: draft.payload(for: member))
            if isMe && !draft.password.isEmpty {
                let password = draft.password
                draft.password = ""
                do { try await context.relogin(name: result.agentName, password: password) }
                catch { self.error = "密码已修改，请用新密码重新登录：\(error.localizedDescription)"; return }
            }
            onSave("已\(creating ? "添加" : "更新")「\(result.agentName)」")
            dismiss()
        } catch { self.error = error.localizedDescription }
    }
}

struct MemberDevices: View {
    @Environment(\.dismiss) private var dismiss
    let context: PersonalContext
    let user: SettingValue
    let me: String
    let changed: () -> Void
    @ViewState private var sessions: [SettingValue]? = nil
    @ViewState private var action = PersonalAction()

    static func owned(_ sessions: [SettingValue], user: String, me: String) -> [SettingValue] {
        sessions.filter { ($0["userId"].string ?? me) == user }.sorted {
            let lhs = $0["current"].bool == true, rhs = $1["current"].bool == true
            if lhs != rhs { return lhs }
            return ($0["lastSeen"].double ?? 0) > ($1["lastSeen"].double ?? 0)
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text("\(user.agentName) · 登录设备").font(.headline)
                Spacer()
                Button("刷新") { action.run(load) }.disabled(action.busy)
                Button("完成") { dismiss() }.keyboardShortcut(.cancelAction).disabled(action.saving)
            }.padding()
            Divider()
            PersonalForm(action: action, load: load) {
                if let sessions {
                    Section("已登录的网页设备（\(sessions.count)）") {
                        if sessions.isEmpty { Text("暂无登录设备").foregroundStyle(.secondary) }
                        ForEach(sessions, id: \.agentID) { session in
                            PersonalWebSessionRow(device: session, showOwner: false) {
                                let label = String((session["userAgent"].string ?? "").prefix(80))
                                action.confirm("让这台设备下线？", "\(label)（\(session["ip"].string ?? "")）需要重新登录。", "下线") {
                                    let result = try await context.api.settings(["web-sessions", "revoke"], method: "POST", body: ["id": session["id"]])
                                    action.notice = result["ok"].bool == true ? "已下线" : "设备已不在登录列表中"
                                    changed()
                                    try await load()
                                }
                            }
                        }
                    }
                }
            }
        }.frame(width: 520, height: 410).interactiveDismissDisabled(action.saving)
    }

    private func load() async throws {
        let result = try await context.api.settings(["web-sessions"])
        sessions = Self.owned(result.array, user: user.agentID, me: me)
    }
}
