import LoftKit
import SwiftUI

struct MemberAccessEditor: View {
    @Environment(\.dismiss) private var dismiss
    let fleet: FleetStore
    let server: String
    let member: UserAccountDTO
    let onSave: () -> Void
    @ViewState private var resources: SettingValue = .null
    @ViewState private var fields: AgentFields = [:]
    @ViewState private var original: AgentFields = [:]
    @ViewState private var grants: AgentFields = [:]
    @ViewState private var password = ""
    @ViewState private var confirm = false
    @ViewState private var error: String? = nil
    @ViewState private var busy = false

    private let capabilities = [("remote", "远程终端与桌面"), ("files", "工作区面板"), ("gitRemote", "Git 远程操作"),
                                ("deviceBrowser", "浏览器控制"), ("deviceDesktop", "电脑桌面控制")]
    private let groups = [("experts", "共享专家"), ("agents", "内置 Agent"), ("servers", "服务器切换")]

    var body: some View {
        VStack(spacing: 0) {
            Form {
                Section("成员 · \(member.name)") {
                    Picker("身份", selection: $fields.agentText("role")) {
                        Text("成员").tag("member")
                        Text("管理员").tag("admin")
                    }
                    SecureField("重置密码（至少 8 位，留空不改）", text: $password)
                }
                if fields["role"] == .string("member") {
                    Section("设备与工作区") {
                        ForEach(capabilities, id: \.0) { key, title in
                            Toggle(title, isOn: $fields.agentFlag(key))
                                .disabled(key == "gitRemote" && fields["files"] != .bool(true) && fields[key] != .bool(true))
                        }
                    }
                    ForEach(groups, id: \.0) { key, title in scope(key, title) }
                }
                if let error { Text(error).foregroundStyle(.red) }
            }.formStyle(.grouped).disabled(busy || resources == .null)
            Divider()
            HStack {
                if busy { ProgressView().controlSize(.small) }
                Spacer()
                Button("取消") { dismiss() }.keyboardShortcut(.cancelAction)
                Button("保存") { confirm = true }.keyboardShortcut(.defaultAction)
                    .disabled(resources == .null || busy || (!password.isEmpty && !(8...256).contains(password.utf16.count)))
            }.padding(14)
        }.frame(width: 500, height: 540)
        .task { await load() }
        .alert("更新「\(member.name)」的权限？", isPresented: $confirm) {
            Button("取消", role: .cancel) {}
            Button("确认更新") { Task { await save() } }
        } message: {
            Text("远程控制可以读写服务器文件并以主机账号执行命令，Git 操作使用服务器的凭据，桌面控制可查看屏幕并操作鼠键。请只授权可信成员。重置密码会使其设备全部下线。")
        }
    }

    private func scope(_ key: String, _ title: String) -> some View {
        let known = resources[key].array
        let ids = known.compactMap { $0["id"].string }
        let missing = (grants[key]?.agentStrings ?? []).filter { !ids.contains($0) }
        return Section(title) {
            Toggle("全部允许（含以后新增）", isOn: Binding(get: { grants[key] == .null || grants[key] == nil },
                    set: { grants[key] = $0 ? .null : .agentList(ids) }))
            if case .array = grants[key] {
                ForEach(ids + missing, id: \.self) { id in
                    let name = known.first { $0["id"].string == id }?["name"].string ?? "\(id)（暂不可用）"
                    Toggle(name, isOn: $grants.agentContains(key, id))
                }
            }
        }
    }

    private func load() async {
        busy = true
        defer { busy = false }
        do {
            let data = try await fleet.sessionClient(server).settings(["users"])
            guard let row = data["users"].array.first(where: { $0["id"].string == member.id }),
                  data["me"].string != member.id else { throw LoftAPIError.invalidResponse }
            original = row.object
            fields = original
            grants = row["permissions"].object
            resources = data["resources"]
        } catch { self.error = error.localizedDescription }
    }

    private func save() async {
        busy = true
        defer { busy = false }
        do {
            var patch = fields.filter { original[$0.key] != $0.value }
            if grants != (original["permissions"]?.object ?? [:]) { patch["permissions"] = .object(grants) }
            if !password.isEmpty { patch["password"] = .string(password) }
            if !patch.isEmpty { try await fleet.sessionClient(server).settings(["users", member.id], method: "PATCH", body: patch) }
            onSave()
            dismiss()
        } catch { self.error = error.localizedDescription }
    }
}
