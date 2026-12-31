import AppKit
import LoftKit
import SwiftUI

struct AgentRuntime: View {
    let context: AgentSettingsContext
    let engine: String
    let refresh: Int
    let changed: (String?) -> Void
    @ViewState private var health: AgentHealthItem? = nil
    @ViewState private var failure = ""
    @ViewState private var checking = false
    @ViewState private var login = false
    @ViewState private var install: SettingValue = .null
    @ViewState private var installing = false
    @ViewState private var confirmInstall = false
    @ViewState private var retry = 0
    private var sdk: Bool { AgentEnginePolicy.sdk.contains(engine) }
    private var path: [String] { ["agents", engine, "install"] }

    var body: some View {
        Section("运行环境") {
            HStack {
                if let health {
                    let state = !health.installed ? "未安装" : health.loggedIn == false ? "未登录" : health.loggedIn == true ? "正常" : "无法确认"
                    Text(state).fontWeight(.medium)
                    Text([health.account, health.version].compactMap { $0 }.joined(separator: " · ")).foregroundStyle(.secondary)
                }
                Spacer()
                if checking { ProgressView().controlSize(.small) }
                Button("重新检查") { retry += 1 }.disabled(checking)
            }
            if !failure.isEmpty { Text(failure).foregroundStyle(.red).textSelection(.enabled) }
            if let problem = health?.problem { Text(problem).foregroundStyle(.secondary).textSelection(.enabled) }
            if let fix = health?.fix {
                Text(fix.title)
                ForEach(fix.commands, id: \.self) { AgentCopyText(text: $0, label: "复制命令") }
                if let note = fix.note { Text(note).font(.caption).foregroundStyle(.secondary) }
                if engine == "workbuddy" && fix.web == true { Button("登录 WorkBuddy") { login = true } }
            }
            if installing || install["busy"].bool == true {
                ProgressView("正在服务器安装（\(install["via"].string ?? "自动安装")）…").controlSize(.small)
            }
            if let error = install["error"].string { Text(error).foregroundStyle(.red) }
            if let output = install["output"].string, !output.isEmpty, install["busy"].bool == true || install["error"] != .null {
                ScrollView { Text(output).font(.caption.monospaced()).textSelection(.enabled) }.frame(maxHeight: 140)
            }
            if (engine == "codex" || engine == "omp") && (health?.fix?.action == "install" || install["error"] != .null || install["needsPathUpdate"].bool == true) {
                if install["platformSupported"].bool == false && install["installed"].bool != true {
                    Text(install["unsupportedReason"].string ?? "此平台需要手动安装 OMP。")
                } else {
                    Button(install["needsPathUpdate"].bool == true ? "使用检测到的 OMP 路径" : "在服务器安装 \(AgentSettingsContext.label(engine))") { confirmInstall = true }
                        .disabled(installing || install["busy"].bool == true || checking)
                }
            }
            if sdk || health?.installed == true {
                AgentPackages(api: context.api, engine: engine, sdk: sdk) { changed(nil) }
                    .id(sdk ? 0 : retry)
            }
        }
        .settingsSaving(installing)
        .confirmationDialog("更改服务器运行环境？", isPresented: $confirmInstall, titleVisibility: .visible) {
            Button("继续") { Task { await installAgent() } }
        } message: {
            if install["needsPathUpdate"].bool == true { Text("使用 \(install["path"].string ?? "") 作为 OMP 可执行文件。") }
            else { Text(install["method"].string ?? "将在服务器上通过 Homebrew 或 npm 安装 Codex。") }
        }
        .task(id: [refresh, retry]) {
            checking = true; failure = ""
            do {
                let items = try await context.api.fetchAgentsHealth(refresh: retry > 0 || refresh > 0)
                guard !Task.isCancelled else { return }
                health = items.first { $0.id == engine }
                if health == nil { failure = "没有读到此引擎的运行状态。" }
                if retry > 0 || refresh > 0 { context.refresh() }
            } catch { if !Task.isCancelled { failure = error.localizedDescription } }
            if !Task.isCancelled { checking = false }
        }
        .task(id: [refresh, retry]) { if engine == "omp" && install["busy"].bool != true { await checkInstall() } }
        .task(id: install["busy"].bool) {
            guard install["busy"].bool == true else { return }
            while !Task.isCancelled && install["busy"].bool == true {
                do { try await Task.sleep(for: .seconds(2)) } catch { return }
                await checkInstall()
            }
        }
        .sheet(isPresented: $login) {
            AgentLogin(api: context.api, provider: nil) { login = false; changed(nil) }
        }
    }

    private func checkInstall() async {
        do {
            let next = try await context.api.settings(path)
            if Task.isCancelled { return }
            let finished = install["busy"].bool == true && next["busy"].bool != true
            install = next
            if finished { changed(next["ok"].bool == true ? next["path"].string : nil) }
        } catch { if !Task.isCancelled { failure = error.localizedDescription; install = .null } }
    }

    private func installAgent() async {
        installing = true; failure = ""
        defer { installing = false }
        do {
            install = try await context.api.settings(path, method: "POST")
            if engine == "codex" {
                guard install["ok"].bool == true else {
                    let output = install["output"].string ?? ""
                    failure = output.isEmpty ? "安装失败" : output
                    return
                }
                // The installer may have replaced the configured command with an absolute path.
                let config = try await context.api.settings(["config"])
                changed(config["agents"][engine]["path"].string)
            } else if install["busy"].bool != true { changed(install["path"].string) }
        } catch { failure = error.localizedDescription }
    }
}

private struct AgentPackages: View {
    let api: LoftAPIClient
    let engine: String
    let sdk: Bool
    let changed: () -> Void
    @ViewState private var state: SettingValue = .null
    @ViewState private var request = ""
    @ViewState private var working = false
    @ViewState private var failure = ""
    @ViewState private var restarted = false
    @ViewState private var submitting = false
    private var target: String { state["latest"].string ?? state["baseline"].string ?? "" }
    private var current: String { state["current"].string ?? "" }
    private var path: [String] { ["engine-packages", engine] }
    private var canInstall: Bool {
        if !sdk { return state["updateAvailable"].bool == true }
        if current.isEmpty { return !target.isEmpty }
        guard state["latest"].string != nil else { return false }
        return target.compare(current, options: .numeric) == .orderedDescending
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if restarted { Text("服务正在重启，请稍后重新连接。") }
            else {
                HStack {
                    Text((sdk ? "SDK " : "CLI ") + (sdk && current.isEmpty && state != .null ? "尚未安装" : current))
                    if working { ProgressView().controlSize(.small) }
                    Spacer()
                    if state["busy"].bool == true { Text("正在安装并验证…") }
                    else if state["restart"].bool == true { Button("重启服务生效") { request = "restart" } }
                    else {
                        if canInstall { Button("\(current.isEmpty ? "安装" : "更新到") \(target)") { request = "install" } }
                        else if state["latest"].string != nil { Text("已是最新兼容版本").foregroundStyle(.secondary) }
                        Button(state == .null ? "重新读取" : "检查更新") { run(state == .null ? "" : "check") }
                    }
                }
                if state["restart"].bool == true {
                    Text(sdk ? "已准备 \(state["selected"].string ?? target)，重启服务后生效。" : "重启服务可让运行中的引擎使用新版。")
                }
                if state["busy"].bool != true, let previous = state["previous"].string { Button("回退到 \(previous)") { request = "rollback" } }
                if let error = state["error"].string { Text(error).foregroundStyle(.red) }
                if !failure.isEmpty { Text(failure).foregroundStyle(.red) }
            }
        }.disabled(working)
        .settingsSaving(submitting)
        .confirmationDialog("确认更改服务器引擎？", isPresented: Binding(
            get: { !request.isEmpty }, set: { if !$0 { request = "" } }
        ), titleVisibility: .visible, presenting: request) { action in
            Button("继续") { run(action) }
            Button("取消", role: .cancel) {}
        } message: { action in
            switch action {
            case "restart": Text("重启期间服务会短暂离线。有对话正在回复或通话时会暂停本次重启。")
            case "rollback": Text("下次启动时改用上一版本的 SDK。")
            default: Text("安装 \(target)。\(state["size"].string ?? "")")
            }
        }
        .task {
            await execute("")
            if state != .null && state["busy"].bool != true && state["restart"].bool != true && (!sdk || !current.isEmpty),
                    Date().timeIntervalSince1970 * 1000 - (state["checkedAt"].double ?? 0) > 1_800_000 { await execute("check") }
        }
        .task(id: state["busy"].bool) {
            if state["busy"].bool == true { await poll() }
        }
    }

    private func run(_ action: String) {
        Task {
            submitting = ["restart", "install", "rollback"].contains(action)
            defer { submitting = false }
            await execute(action)
            if action == "install" && state["busy"].bool != true && failure.isEmpty { changed() }
        }
    }

    private func poll() async {
        while state["busy"].bool == true && !Task.isCancelled {
            do { try await Task.sleep(for: .seconds(2)) } catch { return }
            await execute("")
            if !failure.isEmpty { state = .null; return }
        }
        if state["busy"].bool == false { changed() }
    }

    private func execute(_ action: String) async {
        working = true; failure = ""
        defer { working = false }
        do {
            let result = try await api.settings(action.isEmpty ? path : path + [action], method: action.isEmpty ? "GET" : "POST",
                                                body: action == "install" ? ["version": .string(target)] : nil)
            if action == "restart" { restarted = true } else { state = result }
        } catch { if !Task.isCancelled { failure = error.localizedDescription } }
    }
}

private struct AgentCopyText: View {
    let text: String
    let label: String
    var body: some View {
        HStack {
            Text(text).font(.callout.monospaced()).textSelection(.enabled).lineLimit(3).truncationMode(.middle)
            Spacer()
            Button(label) {
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(text, forType: .string)
            }
        }
    }
}

enum AgentLoginPolicy {
    static func loginURL(_ address: String) -> URL? {
        guard let url = URL(string: address), let scheme = url.scheme?.lowercased(), ["https", "http"].contains(scheme),
              url.host?.isEmpty == false else { return nil }
        return url
    }

    static func problem(_ status: SettingValue, provider: String?, startedAt: SettingValue) -> String? {
        if provider != nil && status == .null { return "登录已取消或过期。" }
        if let provider, status["provider"].string != provider || status["startedAt"] != startedAt {
            return "服务器已启动其他登录，本次登录已结束。"
        }
        switch status["status"].string {
        case "error", "failed": return status["error"].string ?? "登录失败。"
        case "cancelled": return "登录已取消。"
        default: return nil
        }
    }
}

// WorkBuddy and Pi both keep the actual login job on the selected server.
struct AgentLogin: View {
    let api: LoftAPIClient
    let provider: String?
    let done: () -> Void
    @Environment(\.dismiss) private var dismiss
    @ViewState private var state: SettingValue = .null
    @ViewState private var url = ""
    @ViewState private var answer = ""
    @ViewState private var failure = ""
    @ViewState private var busy = false
    @ViewState private var attempt = 0
    @ViewState private var generation = 0
    @ViewState private var cancelling = false
    @ViewState private var starting = false
    @ViewState private var startedAt: SettingValue = .null
    private var path: [String] { provider == nil ? ["agents", "workbuddy", "login"] : ["agents", "pi", "oauth"] }
    private var prompt: SettingValue { state["prompt"] }

    var body: some View {
        VStack(spacing: 0) {
            Form {
                Section("\(provider ?? "WorkBuddy") · 订阅登录") {
                    if !url.isEmpty { auth(url) }
                    let notices = state["notices"].array
                    ForEach(notices.indices, id: \.self) { i in notice(notices[i]) }
                    if prompt != .null { question }
                    else if failure.isEmpty { ProgressView("等待授权完成…").controlSize(.small) }
                    if !failure.isEmpty { Text(failure).foregroundStyle(.red).textSelection(.enabled) }
                }
            }.formStyle(.grouped)
            HStack {
                Button("取消") {
                    generation += 1; cancelling = true
                    Task {
                        do {
                            if provider != nil && state["status"] == .string("running") {
                                let current = try await api.settings(path)["state"]
                                if current["startedAt"] == startedAt && current["provider"].string == provider && current["status"] == .string("running") {
                                    _ = try await api.settings(path, method: "DELETE")
                                }
                            }
                            dismiss()
                        } catch { failure = error.localizedDescription; cancelling = false }
                    }
                }.keyboardShortcut(.cancelAction).disabled(starting || busy)
                Spacer()
                if !failure.isEmpty { Button("重新登录") { attempt += 1 }.disabled(starting || busy) }
            }.padding()
        }.frame(width: 500, height: 370)
        .disabled(cancelling).interactiveDismissDisabled()
        .task(id: attempt) { await start() }
        .onChange(of: prompt.agentID) { _, _ in answer = "" }
    }

    private func auth(_ address: String) -> some View {
        VStack(alignment: .leading) {
            Text(provider == nil ? "请在一分钟内打开页面登录，登录结果会自动同步。" : "请在浏览器中完成授权。订阅账号将由整台服务器共用。")
            if let link = AgentLoginPolicy.loginURL(address) { Link("打开登录页", destination: link) }
            AgentCopyText(text: address, label: "复制登录地址")
        }
    }

    @ViewBuilder private func notice(_ item: SettingValue) -> some View {
        if let address = item["url"].string ?? item["verificationUri"].string { auth(address) }
        if let code = item["userCode"].string { AgentCopyText(text: code, label: "复制设备码") }
        if let text = item["instructions"].string ?? item["message"].string { Text(text).textSelection(.enabled) }
        let links = item["links"].array
        ForEach(links.indices, id: \.self) { index in
            if let address = links[index]["url"].string, let url = AgentLoginPolicy.loginURL(address) {
                Link(links[index]["label"].string ?? address, destination: url)
            }
        }
    }

    @ViewBuilder private var question: some View {
        Text(prompt["message"].string ?? "")
        if prompt["type"] == .string("select") {
            ForEach(prompt["options"].array, id: \.agentID) { option in
                Button(option["label"].string ?? option.agentID) { submit(option.agentID) }.help(option["description"].string ?? "").disabled(busy)
            }
        } else {
            HStack {
                if ["manual_code", "secret"].contains(prompt["type"].string ?? "") {
                    SecureField(prompt["placeholder"].string ?? "粘贴回调地址或授权码", text: $answer)
                } else { TextField(prompt["placeholder"].string ?? "回答", text: $answer) }
                Button("提交") { submit(answer) }.disabled(busy).keyboardShortcut(.defaultAction)
            }
            if prompt["type"] == .string("manual_code") {
                Text("如果浏览器跳转到打不开的 localhost 或 127.0.0.1 页面，请复制地址栏中的完整地址。")
                    .font(.caption).foregroundStyle(.secondary)
            }
        }
    }

    private func submit(_ text: String) {
        guard text.utf16.count <= 8192 else { failure = "回答最多 8192 个字。"; return }
        busy = true; generation += 1
        let id = prompt.agentID
        Task {
            defer { busy = false }
            do {
                let response = try await api.settings(path + ["answer"], method: "POST", body: ["id": .string(id), "value": .string(text)])
                let next = response["state"]
                failure = AgentLoginPolicy.problem(next, provider: provider, startedAt: startedAt) ?? ""
                if failure.isEmpty { state = next; answer = "" }
            } catch { failure = error.localizedDescription }
        }
    }

    private func start() async {
        failure = ""; answer = ""; state = .null; url = ""; starting = true
        defer { if !Task.isCancelled { starting = false } }
        let started = Date()
        do {
            let result = try await api.settings(path, method: "POST", body: provider.map { ["provider": .string($0)] })
            guard !Task.isCancelled else { return }
            starting = false
            state = provider == nil ? result : result["state"]
            startedAt = state["startedAt"]
            url = result["url"].string ?? ""
            while !Task.isCancelled && !cancelling {
                if let issue = AgentLoginPolicy.problem(state, provider: provider, startedAt: startedAt) {
                    failure = issue; state = .null; url = ""; return
                }
                if state["status"] == .string("done") { done(); return }
                if provider == nil && Date().timeIntervalSince(started) > 180 { failure = "登录超时。"; return }
                try await Task.sleep(for: .milliseconds(1500))
                if busy || cancelling { continue }
                let current = generation
                let next = try await api.settings(path)
                if !Task.isCancelled && current == generation { state = provider == nil ? next : next["state"] }
            }
        } catch { if !Task.isCancelled { failure = error.localizedDescription } }
    }
}
