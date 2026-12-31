import LoftKit
import SwiftUI

private enum InstanceDevice: String, CaseIterable {
    case browser, desktop
    var label: String { self == .browser ? "浏览器控制" : "电脑桌面控制" }
    var package: String { self == .browser ? "agent-browser" : "cua-driver" }
    var permission: String { self == .browser ? "deviceBrowser" : "deviceDesktop" }
    var risk: String {
        self == .browser ? "智能体可自动操作浏览器。" : "智能体可查看服务端屏幕并模拟键盘和鼠标操作。"
    }

    func status(_ value: SettingValue) -> String {
        if value["busy"].bool == true { return value["stage"].string ?? "正在安装…" }
        if value["installed"].bool != true { return value["error"].string == nil ? "未安装" : "安装失败" }
        let enabled = value["enabled"].bool == true
        if value["ready"].bool != true { return enabled ? "已开启 · 需检查环境" : "已安装 · 需检查权限" }
        return enabled ? "已开启 · 就绪" : "已安装 · 未开启"
    }
}

struct InstanceDevices: View {
    let scope: InstanceScope
    @ViewState private var tools: [String: SettingValue] = [:]
    @ViewState private var users: [SettingValue] = []
    @ViewState private var paths: [String: String] = [:]
    @ViewState private var deviceError: String? = nil
    @ViewState private var userError: String? = nil
    @ViewState private var loadedUsers = false
    @Environment(\.openSettingsPage) private var openPage
    private var dirty: Bool {
        paths.contains { key, path in
            path.trimmingCharacters(in: .whitespacesAndNewlines) != (tools[key]?["customPath"].string ?? "")
        }
    }
    private var polling: Bool { tools.values.contains { $0["busy"].bool == true } }

    var body: some View {
        Form {
            if let deviceError {
                Text(deviceError).foregroundStyle(.red)
                Button("重新连接") { refresh() }
            } else if tools.isEmpty {
                ProgressView("正在检测设备工具…").controlSize(.small)
            }
            ForEach(InstanceDevice.allCases, id: \.rawValue) { tool in
                if let status = tools[tool.rawValue] { card(tool, status).settingsSection(tool.rawValue) }
            }
            Section("成员使用权限") {
                HStack {
                    Button("远程桌面") { openPage("remote") }
                    Button("成员管理") { openPage("users") }
                }.buttonStyle(.link)
                if let userError {
                    Text(userError).foregroundStyle(.red)
                    Button("重新加载成员") { Task { await loadUsers() } }
                } else if !loadedUsers { ProgressView().controlSize(.small) }
                else if users.isEmpty { Text("管理员默认可用，暂无普通成员。").foregroundStyle(.secondary) }
                else {
                    ForEach(users.indices, id: \.self) { index in
                        let user = users[index]
                        HStack {
                            Text(user["name"].string ?? "")
                            if user["disabled"].bool == true { Text("已停用").foregroundStyle(.secondary) }
                            Spacer()
                            ForEach(InstanceDevice.allCases, id: \.rawValue) { tool in
                                Toggle(tool.label, isOn: Binding(get: { user[tool.permission].bool == true }, set: {
                                    changeAccess(tool, user: user, enabled: $0)
                                })).accessibilityLabel("\(user["name"].string ?? "") · \(tool.label)")
                            }
                        }.disabled(user["disabled"].bool == true)
                    }
                }
            }.settingsSection("members")
        }
        .formStyle(.grouped)
        .preference(key: SettingsDirty.self, value: dirty)
        .toggleStyle(.switch)
        .task { await loadStatus(refresh: false) }
        .task { await loadUsers() }
        .task(id: polling && !scope.actions.busy && deviceError == nil) {
            while polling && !scope.actions.busy && deviceError == nil && !Task.isCancelled {
                do { try await Task.sleep(for: .milliseconds(1600)) } catch { return }
                await loadStatus(refresh: false, fromPoll: true)
            }
        }
    }

    private func card(_ tool: InstanceDevice, _ status: SettingValue) -> some View {
        let installed = status["installed"].bool == true
        let busy = status["busy"].bool == true
        let unsupported = status["platformSupported"].bool == false
        let managed = status["managed"].bool == true
        return Section("\(tool.label) · \(tool.package)") {
            HStack {
                if busy { ProgressView().controlSize(.small) }
                Text(tool.status(status))
                if let version = status["version"].string { Text("v\(version)").foregroundStyle(.secondary) }
                if installed && !managed { Text("外部安装").foregroundStyle(.secondary) }
                Spacer()
                Button("重新检测", systemImage: "arrow.clockwise") { refresh() }.labelStyle(.iconOnly)
                Toggle(tool.label, isOn: Binding(get: { installed && status["enabled"].bool == true }, set: { on in
                    if installed { patch(tool, "enabled", .bool(on), confirm: on ? "开启\(tool.label)？" : nil) }
                    else { install(tool) }
                })).labelsHidden().disabled(!installed && unsupported)
            }
            Text(tool == .browser ? "全引擎可用 · 支持无头模式 · 按用户隔离" : "通过 MCP 调用 · 同时仅允许一个任务操作 · 需图形桌面")
                .font(.caption).foregroundStyle(.secondary)
            diagnostics(status)
            Toggle("调用前弹授权卡", isOn: Binding(get: { status["ask"].bool != false }, set: { on in
                patch(tool, "ask", .bool(on), confirm: on ? nil : "允许无需确认调用\(tool.label)？")
            }))
            if !installed {
                Button("安装并开启") { install(tool) }.disabled(unsupported)
            } else if managed {
                HStack {
                    Button("重新安装") { install(tool) }.disabled(unsupported)
                    Button("卸载", role: .destructive) { uninstall(tool) }
                }
            }
            DisclosureGroup("自定义可执行文件路径") {
                let key = tool.rawValue
                let old = status["customPath"].string ?? ""
                let path = (paths[key] ?? old).trimmingCharacters(in: .whitespacesAndNewlines)
                HStack {
                    TextField("路径", text: Binding(get: { paths[key] ?? old }, set: { paths[key] = $0 == old ? nil : $0 }), prompt: Text("留空使用托管安装"))
                        .accessibilityLabel("\(tool.label)自定义路径")
                    Button("保存路径") { patch(tool, "path", .string(path), confirm: "更改 \(tool.package) 可执行文件？") }.disabled(path == old)
                }
                Text("填写服务端命令名或绝对路径（支持 ~/），留空自动查找。")
                    .font(.caption).foregroundStyle(.secondary)
                if let binary = status["binaryPath"].string {
                    Text(binary).font(.caption.monospaced()).textSelection(.enabled)
                }
            }
        }.disabled(busy)
    }

    @ViewBuilder private func diagnostics(_ status: SettingValue) -> some View {
        let doctor = status["doctor"]
        if let reason = status["unsupportedReason"].string { Text(reason).foregroundStyle(.orange) }
        if let summary = doctor["summary"].string, !summary.isEmpty {
            Text(summary).foregroundStyle(doctor["ok"].bool == true ? Color.secondary : .orange)
            let details = doctor["details"].array.compactMap(\.string)
            if !details.isEmpty {
                DisclosureGroup("检测详情") { Text(details.joined(separator: "\n")).font(.caption.monospaced()).textSelection(.enabled) }
            }
        }
        if let error = status["error"].string { Text(error).foregroundStyle(.red).textSelection(.enabled) }
        if let log = status["output"].string, !log.isEmpty {
            DisclosureGroup("安装日志") {
                ScrollView { Text(log).font(.caption.monospaced()).textSelection(.enabled) }.frame(maxHeight: 180)
            }
        }
    }

    private func install(_ tool: InstanceDevice) {
        let target = tool == .browser ? "将安装 agent-browser 与 Chromium 到实例隔离目录。" : "macOS 优先安装到 /Applications/CuaDriver.app，否则使用实例目录。"
        scope.actions.run(confirm: "安装并开启\(tool.label)？", detail: target + "安装成功后将清除原有自定义路径，检测通过后自动开启。" + tool.risk) {
            let value = try await scope.client.settings(["device-control", tool.rawValue, "install"], method: "POST", body: ["autoEnable": .bool(true)])
            tools[tool.rawValue] = value
            if value["busy"].bool != true { completionNotice(tool, value) }
            deviceError = nil
        }
    }

    private func uninstall(_ tool: InstanceDevice) {
        let files = tool == .browser ? "agent-browser 与用户浏览器配置" : tool.package
        scope.actions.run("已卸载 \(tool.package)", confirm: "卸载\(tool.label)？", detail: "将关闭并删除托管安装的 \(files)。") {
            tools[tool.rawValue] = try await scope.client.settings(["device-control", tool.rawValue, "uninstall"], method: "POST")
            deviceError = nil
        }
    }

    private func patch(_ tool: InstanceDevice, _ key: String, _ value: SettingValue, confirm: String?) {
        if key == "path", let path = value.string {
            guard path.utf16.count <= 500, path.rangeOfCharacter(from: .controlCharacters) == nil,
                  !path.contains("/") && !path.contains("\\") || path.hasPrefix("/") || path.hasPrefix("~/") || path.range(of: #"^[A-Za-z]:[\\/]"#, options: .regularExpression) != nil else {
                scope.actions.error = "请填写不超过 500 个字符的命令名或服务端绝对路径，也可留空自动查找"
                return
            }
        }
        scope.actions.run("已保存", confirm: confirm, detail: tool.risk) {
            let result = try await scope.save(["deviceControl": .object([tool.rawValue: .object([key: value])])])
            var status = tools[tool.rawValue]?.object ?? [:]
            status[key == "path" ? "customPath" : key] = result["deviceControl"][tool.rawValue][key]
            tools[tool.rawValue] = .object(status)
            if key == "path" { paths[tool.rawValue] = nil }
            await loadStatus(refresh: true)
        }
    }

    private func changeAccess(_ tool: InstanceDevice, user: SettingValue, enabled: Bool) {
        guard let id = user["id"].string, let name = user["name"].string else { return }
        scope.actions.run("已更新「\(name)」的权限", confirm: enabled ? "为「\(name)」开通\(tool.label)？" : nil, detail: tool.risk) {
            let updated = try await scope.client.settings(["users", id], method: "PATCH", body: [tool.permission: .bool(enabled)])
            if let i = users.firstIndex(where: { $0["id"].string == id }) { users[i] = updated }
        }
    }

    private func refresh() { scope.actions.run(writing: false) { await loadStatus(refresh: true) } }

    private func completionNotice(_ tool: InstanceDevice, _ status: SettingValue) {
        guard status["installed"].bool == true, status["error"] == .null else { return }
        scope.actions.notice = status["enabled"].bool == true ? "已安装并开启\(tool.label)" : "已安装\(tool.label)，请按提示完成环境或权限检查后再开启"
    }

    private func loadStatus(refresh: Bool, fromPoll: Bool = false) async {
        let query = refresh ? [URLQueryItem(name: "refresh", value: "1")] : []
        var retries = 0
        while !Task.isCancelled {
            do {
                let result = try await scope.client.settings(["device-control"], query: query)
                guard !Task.isCancelled else { return }
                for tool in InstanceDevice.allCases where tools[tool.rawValue]?["busy"].bool == true && result[tool.rawValue]["busy"].bool == false {
                    completionNotice(tool, result[tool.rawValue])
                }
                tools = result.object
                deviceError = nil
                return
            } catch {
                guard !Task.isCancelled else { return }
                guard fromPoll, retries < 3, InstancePolling.transient(error) else {
                    deviceError = (fromPoll ? "状态轮询暂时断开：" : "") + error.localizedDescription
                    return
                }
                retries += 1
                do { try await Task.sleep(for: .seconds(2 * retries)) } catch { return }
            }
        }
    }

    private func loadUsers() async {
        userError = nil
        do {
            let value = try await scope.client.settings(["users"])
            guard !Task.isCancelled else { return }
            users = value["users"].array.filter { $0["role"].string != "admin" }
            loadedUsers = true
        } catch { if !Task.isCancelled { userError = error.localizedDescription } }
    }
}
