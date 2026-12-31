import LoftKit
import SwiftUI

struct PersonalSettings: View {
    let fleet: FleetStore
    let server: String
    let page: String

    var body: some View {
        let context = PersonalContext(fleet: fleet, server: server)
        switch page {
        case "account": PersonalAccount(context: context)
        case "notifications": PersonalNotifications(context: context)
        case "memory": PersonalMemory(context: context)
        case "memory-prefs": PersonalPreferences(context: context)
        case "memory-data": PersonalData(context: context)
        default: EmptyView()
        }
    }
}

@MainActor
struct PersonalContext {
    let fleet: FleetStore
    let server: String
    var profile: ServerProfile? { fleet.profiles.first { $0.id == server } }
    var api: LoftAPIClient { get throws { try fleet.sessionClient(server) } }

    // Password changes revoke all tokens and establish a temporary browser session.
    func relogin(name: String, password: String) async throws {
        guard let profile else { throw LoftAPIError.missingCredentials }
        let client = try api
        do {
            _ = try await client.deviceLogin(name: name, password: password, deviceName: Host.current().localizedName ?? "Mac")
        } catch {
            _ = try? await client.settings(["logout"], method: "POST", body: [:])
            await fleet.connectServer(profile)
            throw error
        }
        await fleet.connectServer(profile)
        try await client.settings(["logout"], method: "POST", body: [:])
    }
}

extension SettingValue {
    var personalID: String { self["id"].string ?? self["id"].int.map { String($0) } ?? "" }
    var personalDate: String {
        guard let double, double > 0 else { return "" }
        return Date(timeIntervalSince1970: double / 1000).formatted(date: .abbreviated, time: .shortened)
    }
}

@MainActor @Observable
final class PersonalAction {
    typealias Operation = @MainActor () async throws -> Void
    struct Confirmation {
        let title: String
        let detail: String
        let button: String
        let destructive: Bool
        let operation: Operation
    }
    var confirmation: Confirmation?
    var busy = false
    var saving = false
    var error: String?
    var notice: String?

    func confirm(_ title: String, _ detail: String, _ button: String, destructive: Bool = true,
                 perform: @escaping Operation) {
        confirmation = Confirmation(title: title, detail: detail, button: button,
                                    destructive: destructive, operation: perform)
    }

    func run(_ operation: @escaping Operation) {
        Task { await execute(operation) }
    }

    func save(_ operation: @escaping Operation) {
        run {
            self.saving = true
            defer { self.saving = false }
            try await operation()
        }
    }

    func loadSections(_ sections: [Operation]) async throws {
        var failures: [String] = []
        for load in sections {
            try Task.checkCancellation()
            do { try await load() }
            catch { failures.append(error.localizedDescription) }
        }
        if !failures.isEmpty { error = failures.joined(separator: "\n") }
    }

    func execute(_ operation: Operation) async {
        guard !busy else { return }
        busy = true
        error = nil
        notice = nil
        defer { busy = false }
        do { try await operation() }
        catch { if !Task.isCancelled { self.error = error.localizedDescription } }
    }
}

struct PersonalForm<Content: View>: View {
    let action: PersonalAction
    let load: PersonalAction.Operation
    @ViewBuilder let content: () -> Content

    var body: some View {
        Form { content() }
            .formStyle(.grouped)
            .disabled(action.busy)
            .safeAreaInset(edge: .bottom, spacing: 0) {
                if action.busy || action.error != nil || action.notice != nil {
                    HStack {
                        if action.busy { ProgressView().controlSize(.small) }
                        if let error = action.error {
                            Text(error).foregroundStyle(.red).textSelection(.enabled)
                        } else if let message = action.notice { Text(message) }
                        Spacer()
                        if action.error != nil { Button("重新加载") { action.run(load) } }
                        if !action.busy {
                            Button("知道了") { action.error = nil; action.notice = nil }.buttonStyle(.link)
                        }
                    }
                    .font(.callout).padding(10).background(.bar)
                }
            }
            .alert(action.confirmation?.title ?? "", isPresented: Binding(
                get: { action.confirmation != nil }, set: { if !$0 { action.confirmation = nil } }
            ), presenting: action.confirmation) { item in
                Button("取消", role: .cancel) {}
                Button(item.button, role: item.destructive ? .destructive : nil) { action.save(item.operation) }
            } message: { Text($0.detail) }
            .settingsSaving(action.saving)
            .task { await action.execute(load) }
            .onDisappear { action.confirmation = nil }
    }
}

enum PersonalSessions {
    static func owned(_ sessions: [SettingValue], by user: PublicUser, native: Bool = false) -> [SettingValue] {
        sessions.filter { item in
            guard let owner = item["userId"].string else { return !native && user.role == "admin" }
            return owner == user.id
        }.sorted {
            let lhs = $0["current"].bool == true, rhs = $1["current"].bool == true
            if lhs != rhs { return lhs }
            return ($0["lastSeen"].double ?? 0) > ($1["lastSeen"].double ?? 0)
        }
    }
}

struct PersonalWebSessionRow: View {
    let device: SettingValue
    let showOwner: Bool
    let revoke: () -> Void

    var body: some View {
        let ua = device["userAgent"].string ?? ""
        let owner = showOwner ? (device["userName"].string ?? "已删除的用户") + " · " : ""
        HStack {
            VStack(alignment: .leading, spacing: 3) {
                Text(ua.isEmpty ? "未知设备" : String(ua.prefix(80))).lineLimit(2).help(ua)
                Text(owner + "\(device["ip"].string ?? "") · 最近活动 \(device["lastSeen"].personalDate)")
                    .font(.caption).foregroundStyle(.secondary)
            }
            Spacer()
            if device["current"].bool == true { Text("当前设备").foregroundStyle(.secondary) }
            else { Button("下线", role: .destructive, action: revoke) }
        }
    }
}

private struct PersonalAccount: View {
    let context: PersonalContext
    @ViewState private var action = PersonalAction()
    @ViewState private var user: PublicUser? = nil
    @ViewState private var name = ""
    @ViewState private var old = ""
    @ViewState private var password = ""
    @ViewState private var zone = ""
    @ViewState private var savedZone = ""
    @ViewState private var sessions: [SettingValue]? = nil
    @ViewState private var devices: [SettingValue]? = nil
    @ViewState private var editor: String? = nil
    @Environment(\.settingsAnchor) private var anchor
    private var editingName: Bool { user != nil && name != user?.name }
    private var editingPassword: Bool { !old.isEmpty || !password.isEmpty }
    private var validName: Bool {
        trimmed.range(of: #"^[\p{L}\p{N}_.@-]{1,32}$"#, options: .regularExpression) != nil
    }
    private var trimmed: String { name.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        PersonalForm(action: action, load: load) {
            if let user {
                Section("当前账号") {
                    HStack {
                        Text(user.name).fontWeight(.medium)
                        Text(user.role == "admin" ? "管理员" : "成员").foregroundStyle(.secondary)
                        Spacer()
                        Button("退出登录", role: .destructive) { logout() }
                    }
                    DisclosureGroup("修改账号名称", isExpanded: expansion("rename")) {
                        TextField("新名称", text: $name)
                        HStack {
                            Text("1～32 个文字、数字或 _ . @ -").font(.caption).foregroundStyle(.secondary)
                            Spacer()
                            Button("取消") { closeEditor() }
                            Button("保存账号名称") {
                                let next = trimmed
                                action.confirm("修改账号名称？", "之后请用「\(next)」登录。", "修改", destructive: false) {
                                    let result = try await context.api.settings(["account"], method: "PATCH", body: ["name": .string(next)])
                                    try updateUser(result["user"])
                                    closeEditor()
                                    action.notice = "已修改账号名称"
                                }
                            }.disabled(trimmed == user.name || !validName)
                        }
                    }.settingsSection("rename")
                    DisclosureGroup("修改密码", isExpanded: expansion("password")) {
                        SecureField("原密码", text: $old).textContentType(.password)
                        SecureField("新密码（至少 8 位）", text: $password).textContentType(.newPassword)
                        HStack {
                            Spacer()
                            Button("取消修改") { closeEditor() }
                            Button("保存密码") {
                                action.confirm("修改密码？", "其他设备将下线，本机会用新密码重新登录。", "修改密码", destructive: false) {
                                    try await changePassword(user)
                                }
                            }.disabled(old.isEmpty || !(8...256).contains(password.utf16.count))
                        }
                        if password.utf16.count > 256 { Text("密码最多 256 位").foregroundStyle(.red) }
                    }.settingsSection("password")
                }
            }
            if !savedZone.isEmpty { timeZoneSection.settingsSection("timezone") }
            if let devices { clientSection(devices).settingsSection("devices") }
            if let sessions {
                Section("已登录的网页设备（\(sessions.count)）") {
                    if sessions.isEmpty { Text("暂无网页登录").foregroundStyle(.secondary) }
                    ForEach(sessions, id: \.personalID) { device in deviceRow(device) }
                    Button("刷新登录设备") { action.run(loadSessions) }
                }
            }
        }
        .preference(key: SettingsDirty.self, value: editingPassword || zone != savedZone || editingName)
        .onChange(of: anchor, initial: true) { _, target in
            if let target, target == "rename" || target == "password" { switchEditor(target) }
        }
    }

    private func expansion(_ field: String) -> Binding<Bool> {
        Binding(get: { editor == field }, set: { switchEditor($0 ? field : nil) })
    }

    private func switchEditor(_ target: String?) {
        guard target != editor else { return }
        if editingName || editingPassword {
            action.confirm("有修改还没保存", "切换后将丢弃当前表单的修改。", "不保存") {
                closeEditor(); editor = target
            }
        } else { editor = target }
    }

    private func closeEditor() {
        name = user?.name ?? ""; old = ""; password = ""; editor = nil
    }

    private func clientSection(_ devices: [SettingValue]) -> some View {
        Section("已登录的客户端（\(devices.count)）") {
            if devices.isEmpty { Text("暂无已登录客户端").foregroundStyle(.secondary) }
            ForEach(devices, id: \.personalID) { device in
                let label = device["deviceName"].string ?? "未知设备"
                HStack {
                    VStack(alignment: .leading) {
                        Text(label)
                        Text([device["platform"].string, device["ip"].string, "最近活动 " + device["lastSeen"].personalDate]
                            .compactMap { $0 }.joined(separator: " · ")).font(.caption).foregroundStyle(.secondary)
                    }
                    Spacer()
                    if device["current"].bool == true { Text("当前设备").foregroundStyle(.secondary) }
                    else {
                        Button("下线", role: .destructive) {
                            action.confirm("下线「\(label)」？", "这台设备将需要重新登录。", "下线") {
                                try await context.api.revokeDevice(deviceId: device.personalID)
                                action.notice = "已下线"
                                try await loadClients()
                            }
                        }
                    }
                }
            }
            Button("刷新客户端") { action.run(loadClients) }
        }
    }

    private var timeZoneSection: some View {
        let local = TimeZone.current.identifier
        let zones = Set(TimeZone.knownTimeZoneIdentifiers).union([local, savedZone, "UTC", "Asia/Shanghai"]).sorted()
        return Section("定时任务时区") {
            Picker("时区", selection: $zone) {
                ForEach(zones, id: \.self) { tz in
                    Text(tz + (tz == local ? "（本设备）" : tz == "Asia/Shanghai" ? "（北京时间）" : "")).tag(tz)
                }
            }
            HStack {
                Text("所有设备共用。调整后重算周期任务，一次性任务的执行时刻不变。")
                    .font(.caption).foregroundStyle(.secondary)
                Spacer()
                Button("保存时区") {
                    action.save {
                        let reply = try await context.api.settings(["tasks", "timezone"], method: "PUT", body: ["tz": .string(zone)])
                        savedZone = reply["tz"].string ?? zone
                        zone = savedZone
                        action.notice = "时区已保存"
                    }
                }.disabled(zone == savedZone)
            }
        }
    }

    private func deviceRow(_ device: SettingValue) -> some View {
        let ua = device["userAgent"].string ?? ""
        let label = ua.isEmpty ? "未知设备" : String(ua.prefix(80))
        let ip = device["ip"].string ?? ""
        return PersonalWebSessionRow(device: device, showOwner: false) {
            action.confirm("让这台设备下线？", "\(label)（\(ip)）需要重新登录。", "下线") {
                let result = try await context.api.settings(["web-sessions", "revoke"], method: "POST", body: ["id": device["id"]])
                action.notice = result["ok"].bool == true ? "已下线" : "该设备已不在登录列表中"
                try await loadSessions()
            }
        }
    }

    private func updateUser(_ data: SettingValue) throws {
        guard let id = data["id"].string, let current = data["name"].string, let role = data["role"].string else {
            throw LoftAPIError.invalidResponse
        }
        let updated = PublicUser(id: id, name: current, role: role, files: data["files"].bool)
        if !editingName || user?.id != id { name = current }
        user = updated
        context.fleet.currentUserByServer[context.server] = updated
    }

    private func load() async throws {
        let api = try context.api
        let me = try await api.settings(["me"])
        try Task.checkCancellation()
        try updateUser(me["user"])
        try await action.loadSections([loadZone, loadClients, loadSessions])
    }

    private func loadZone() async throws {
        let tasks = try await context.api.settings(["tasks"])
        let next = tasks["tz"].string ?? TimeZone.current.identifier
        if zone == savedZone { zone = next }
        savedZone = next
    }

    private func loadClients() async throws {
        guard let user else { return }
        // Without userId administrators receive every account's native sessions.
        let data = try await context.api.settings(["auth", "devices"], query: [URLQueryItem(name: "userId", value: user.id)])
        devices = PersonalSessions.owned(data["devices"].array, by: user, native: true)
    }

    private func loadSessions() async throws {
        guard let user else { return }
        let data = try await context.api.settings(["web-sessions"])
        sessions = PersonalSessions.owned(data.array, by: user)
    }

    private func changePassword(_ user: PublicUser) async throws {
        let next = password
        try await context.api.changePassword(current: old, next: next)
        closeEditor()
        devices = nil; sessions = nil
        do { try await context.relogin(name: user.name, password: next) }
        catch {
            action.error = "密码已修改，请用新密码重新登录：\(error.localizedDescription)"
            return
        }
        action.notice = "密码已修改，其他设备已下线"
        try await action.loadSections([loadClients, loadSessions])
    }

    private func logout() {
        guard let profile = context.profile else { return }
        action.confirm("退出「\(profile.name)」？", "将从这台 Mac 移除此服务器连接、缓存和未发送的草稿。服务器上的数据不变。", "退出并移除连接") {
            await context.fleet.removeServer(profile)
        }
    }
}
