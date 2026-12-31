import LoftKit
import SwiftUI

struct InstanceRemoteDraft {
    private let saved: SettingValue
    var terminal: Bool
    var desktop: Bool
    var keepAlive: String
    var source: String
    var display: String
    var host: String
    var port: String
    var username: String
    var password = ""
    var clearPassword = false
    var hasPassword: Bool { !(saved["vncPassword"].string ?? "").isEmpty }

    init(_ remote: SettingValue) {
        saved = remote
        terminal = remote["terminal"].bool != false
        desktop = remote["desktop"].bool != false
        keepAlive = String(remote["keepAliveMin"].int ?? 30)
        source = remote["desktopSource"].string ?? "auto"
        display = remote["display"].string ?? ""
        host = remote["vncHost"].string ?? "127.0.0.1"
        port = String(remote["vncPort"].int ?? 5900)
        username = remote["vncUsername"].string ?? ""
    }

    func patch(mac: Bool) throws -> [String: SettingValue] {
        guard let keep = Int(keepAlive), (1...1440).contains(keep) else { throw InstanceIssue("保留时间应为 1 至 1440 分钟") }
        var result: [String: SettingValue] = ["terminal": .bool(terminal), "desktop": .bool(desktop), "keepAliveMin": .number(Double(keep))]
        if desktop {
            result["desktopSource"] = .string(source)
            if source == "vnc" {
                let address = host.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !address.isEmpty, let number = Int(port), (1...65535).contains(number) else {
                    throw InstanceIssue("请填写 VNC 地址和有效端口（1 至 65535）")
                }
                let user = username.trimmingCharacters(in: .whitespacesAndNewlines)
                result["vncHost"] = .string(address)
                result["vncPort"] = .number(Double(number))
                result["vncUsername"] = .string(user)
                if clearPassword { result["vncPassword"] = .string("") }
                else if !password.isEmpty {
                    guard !password.hasPrefix("••••••") else { throw InstanceIssue("密码不能以服务端保留的掩码开头") }
                    result["vncPassword"] = .string(password)
                } else if hasPassword && (address != saved["vncHost"].string || number != saved["vncPort"].int || user != saved["vncUsername"].string) {
                    throw InstanceIssue("更换 VNC 地址、端口或账号时，请重填密码或清除已存密码")
                }
            } else if !mac {
                let screen = display.trimmingCharacters(in: .whitespacesAndNewlines)
                guard screen.isEmpty || screen.range(of: #"^:[0-9]{1,3}(\.[0-9])?$"#, options: .regularExpression) != nil else {
                    throw InstanceIssue("X 显示请填写 :0、:1 或 :0.1，留空自动查找")
                }
                result["display"] = .string(screen)
            }
        }
        return result.filter { saved[$0.key] != $0.value }
    }
}

struct InstanceRemote: View {
    let scope: InstanceScope
    @ViewState var draft: InstanceRemoteDraft
    @ViewState private var status: SettingValue = .null
    @ViewState private var permissions: SettingValue = .null
    @ViewState private var statusError: String? = nil
    @ViewState private var permissionError: String? = nil
    @ViewState private var loadingStatus = false
    @ViewState private var checkingPermissions = false
    @Environment(\.openSettingsPage) private var openPage
    private var mac: Bool { status["desktop"]["platform"].string == "darwin" }

    var body: some View {
        Form {
            Section("远程控制") {
                Toggle("网页终端", isOn: $draft.terminal)
                Toggle("远程桌面", isOn: $draft.desktop)
                TextField("断开连接后保留（分钟）", text: $draft.keepAlive)
                Text("以服务端系统用户运行，不弹授权卡。成员需单独开通权限。断线后终端和 x11vnc 在保留期内继续运行，重新连接可接着使用。")
                    .font(.caption).foregroundStyle(.secondary)
                HStack {
                    Button("管理成员权限") { openPage("users") }
                    Button("智能体设备控制") { openPage("device-control") }
                }.buttonStyle(.link)
                if loadingStatus { ProgressView("正在检测可用状态…").controlSize(.small) }
                if let statusError { Text(statusError).foregroundStyle(.red) }
                availability("terminal", "终端")
                availability("desktop", "桌面")
                Button("刷新可用状态") { Task { await loadStatus() } }.disabled(loadingStatus)
            }
            if draft.desktop {
                Section("桌面来源") {
                    Picker("连接方式", selection: $draft.source) {
                        Text(mac ? "macOS 原生桌面（硬件 H.264）" : (status["desktop"]["platform"].string == "linux" ? "共享本机桌面（Linux · x11vnc）" : "共享本机桌面")).tag("auto")
                        Text("连接已有 VNC 服务（兼容锁屏）").tag("vnc")
                    }
                    if draft.source == "vnc" { vnc }
                    else if mac { macPermissions }
                    else if status != .null { TextField("X 显示", text: $draft.display, prompt: Text("留空自动查找，例如 :0")) }
                }
            }
            Button("保存远程控制设置") { save() }
                .disabled(loadingStatus || (try? draft.patch(mac: mac).isEmpty) == true)
        }
        .formStyle(.grouped)
        .preference(key: SettingsDirty.self, value: (try? draft.patch(mac: mac).isEmpty) != true)
        .task { await loadStatus() }
        .task(id: mac && draft.desktop && draft.source == "auto") {
            if mac && draft.desktop && draft.source == "auto" { await checkPermissions(false) }
        }
    }

    @ViewBuilder private func availability(_ key: String, _ title: String) -> some View {
        if status[key]["available"].bool == false {
            Text("\(title)：\(status[key]["reason"].string ?? "暂不可用")").foregroundStyle(.orange)
        }
    }

    @ViewBuilder private var vnc: some View {
        TextField("地址", text: $draft.host)
        TextField("端口", text: $draft.port)
        TextField("Mac 用户名", text: $draft.username, prompt: Text("留空使用 VNC 密码"))
        if !draft.clearPassword {
            SecureField(draft.username.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "VNC 密码" : "Mac 登录密码", text: $draft.password,
                        prompt: Text(draft.hasPassword ? "已保存，留空不更改" : "请输入密码"))
        }
        if draft.hasPassword { Toggle("清除已存密码", isOn: $draft.clearPassword) }
        if draft.username.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            Text("在 Mac 的屏幕共享 → 电脑设置中允许 VNC 密码控制。使用 VNC 密码时，有远程控制权限的成员连接桌面时会收到该密码。")
                .font(.caption).foregroundStyle(.secondary)
        } else {
            Text("使用 Mac 用户名和登录密码进行苹果认证，由服务端登录，连接桌面的成员不会收到登录密码。")
                .font(.caption).foregroundStyle(.secondary)
        }
    }

    @ViewBuilder private var macPermissions: some View {
        if checkingPermissions { ProgressView("正在检测权限…").controlSize(.small) }
        else if let permissionError { Text(permissionError).foregroundStyle(.red) }
        else if permissions["supported"].bool == false {
            Text(permissions["reason"].string ?? "当前主机不支持检测").foregroundStyle(.orange)
        } else if permissions != .null {
            LabeledContent("屏幕录制", value: permissions["screenRecording"].bool == true ? "已授权" : "未授权")
            LabeledContent("辅助功能", value: permissions["accessibility"].bool == true ? "已授权" : "未授权")
            if permissions["screenRecording"].bool != true || permissions["accessibility"].bool != true {
                Button("申请权限") {
                    scope.actions.run(confirm: "在服务端 Mac 上申请权限？", detail: "将唤起屏幕录制与辅助功能授权。") {
                        await checkPermissions(true)
                    }
                }
            }
        } else { ProgressView("正在检测权限…").controlSize(.small) }
        Button("重新检测权限") { scope.actions.run(writing: false) { await checkPermissions(false) } }.disabled(checkingPermissions)
    }

    private func checkPermissions(_ request: Bool) async {
        permissionError = nil
        checkingPermissions = true
        defer { checkingPermissions = false }
        do {
            let value = try await scope.client.settings(["desktop", "permissions"], method: request ? "POST" : "GET")
            if !Task.isCancelled { permissions = value }
        } catch { if !Task.isCancelled { permissionError = error.localizedDescription } }
    }

    private func loadStatus() async {
        statusError = nil
        loadingStatus = true
        defer { loadingStatus = false }
        do {
            let value = try await scope.client.settings(["remote"])
            if !Task.isCancelled { status = value }
        } catch { if !Task.isCancelled { statusError = error.localizedDescription } }
    }

    private func save() {
        do {
            let patch = try draft.patch(mac: mac)
            scope.actions.run("远程控制设置已保存", confirm: "更改远程控制设置？", detail: "授权成员将能使用已开启的终端或桌面。") {
                let updated = try await scope.save(["remote": .object(patch)])
                draft = .init(updated["remote"])
                await loadStatus()
            }
        } catch { scope.actions.error = error.localizedDescription }
    }
}
