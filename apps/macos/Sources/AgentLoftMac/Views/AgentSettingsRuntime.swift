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
                ProgressView("正在服务器安装…").controlSize(.small)
            }
            if let error = install["error"].string { Text(error).foregroundStyle(.red) }
            if let output = install["output"].string, !output.isEmpty, installing || install["error"] != .null {
                Text(output).font(.caption.monospaced()).textSelection(.enabled)
            }
            if (engine == "codex" || engine == "omp") && (health?.fix?.action == "install" || install["error"] != .null) {
                Button("在服务器安装 \(AgentSettingsContext.label(engine))") { Task { await installAgent() } }.disabled(installing || install["busy"].bool == true)
            }
            if sdk || health?.installed == true {
                AgentPackages(api: context.api, engine: engine, sdk: sdk) { changed(nil) }
            }
        }
        .task(id: [refresh, retry]) {
            checking = true; failure = ""
            do {
                let items = try await context.api.fetchAgentsHealth(refresh: retry > 0 || refresh > 0)
                if !Task.isCancelled { health = items.first { $0.id == engine } }
            } catch { if !Task.isCancelled { failure = error.localizedDescription } }
            if !Task.isCancelled { checking = false }
        }
        .task(id: retry) { if engine == "omp" { await checkInstall() } }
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
            if finished { changed(next["path"].string) }
        } catch { if !Task.isCancelled { failure = error.localizedDescription; install = .null } }
    }

    private func installAgent() async {
        installing = true; failure = ""
        defer { installing = false }
        do {
            install = try await context.api.settings(path, method: "POST")
            if engine == "codex" && install["ok"].bool != true { failure = install["output"].string ?? "安装失败" }
            if install["busy"].bool != true { changed(install["path"].string) }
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
    private var target: String { state["latest"].string ?? state["baseline"].string ?? "" }
    private var current: String { state["current"].string ?? "" }
    private var path: [String] { ["engine-packages", engine] }
    private var canInstall: Bool {
        if !sdk { return state["updateAvailable"].bool == true }
        if current.isEmpty { return !target.isEmpty }
        return target.compare(current, options: .numeric) == .orderedDescending
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if restarted { Text("服务正在重启，请稍后重新连接。") }
            else {
                HStack {
                    Text((sdk ? "SDK " : "CLI ") + current)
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
                if let previous = state["previous"].string { Button("回退到 \(previous)") { request = "rollback" } }
                if let error = state["error"].string { Text(error).foregroundStyle(.red) }
                if !failure.isEmpty { Text(failure).foregroundStyle(.red) }
            }
        }.disabled(working)
        .confirmationDialog("确认更改服务器引擎？", isPresented: Binding(
            get: { !request.isEmpty }, set: { if !$0 { request = "" } }
        ), titleVisibility: .visible, presenting: request) { action in
            Button("继续") { run(action) }
            Button("取消", role: .cancel) {}
        } message: { action in
            switch action {
            case "restart": Text("重启期间服务会短暂离线。")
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
                            if provider != nil { try await api.settings(path, method: "DELETE") }
                            dismiss()
                        } catch { failure = error.localizedDescription; cancelling = false }
                    }
                }.keyboardShortcut(.cancelAction)
                Spacer()
                if !failure.isEmpty { Button("重新登录") { attempt += 1 } }
            }.padding()
        }.frame(width: 500, height: 370)
        .disabled(cancelling).interactiveDismissDisabled()
        .task(id: attempt) { await start() }
        .onChange(of: prompt.agentID) { _, _ in answer = "" }
    }

    private func auth(_ address: String) -> some View {
        VStack(alignment: .leading) {
            Text("在浏览器打开以下地址完成服务商授权，登录结果会自动同步。")
            AgentCopyText(text: address, label: "复制登录地址")
        }
    }

    @ViewBuilder private func notice(_ item: SettingValue) -> some View {
        if let address = item["url"].string ?? item["verificationUri"].string { auth(address) }
        if let code = item["userCode"].string { AgentCopyText(text: code, label: "复制设备码") }
        if let text = item["instructions"].string ?? item["message"].string { Text(text).textSelection(.enabled) }
        let links = item["links"].array
        ForEach(links.indices, id: \.self) { index in
            AgentCopyText(text: links[index]["url"].string ?? "", label: links[index]["label"].string ?? "复制地址")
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
                Button("提交") { submit(answer) }.disabled(busy)
            }
        }
    }

    private func submit(_ text: String) {
        busy = true; generation += 1
        let id = prompt.agentID
        Task {
            defer { busy = false }
            do {
                let response = try await api.settings(path + ["answer"], method: "POST", body: ["id": .string(id), "value": .string(text)])
                state = response["state"]; answer = ""; failure = ""
            } catch { failure = error.localizedDescription }
        }
    }

    private func start() async {
        failure = ""; answer = ""; state = .null; url = ""
        let started = Date()
        do {
            let result = try await api.settings(path, method: "POST", body: provider.map { ["provider": .string($0)] })
            state = provider == nil ? result : result["state"]
            url = result["url"].string ?? ""
            while !Task.isCancelled && !cancelling {
                if state["status"] == .string("done") { done(); return }
                if state["status"] == .string("failed") || state["status"] == .string("cancelled") || (provider != nil && state == .null) {
                    failure = state["error"].string ?? "登录已取消或过期。"; return
                }
                if provider == nil && Date().timeIntervalSince(started) > 180 { failure = "登录超时。"; return }
                try await Task.sleep(for: .milliseconds(1500))
                if busy { continue }
                let current = generation
                let next = try await api.settings(path)
                if current == generation { state = provider == nil ? next : next["state"] }
            }
        } catch { if !Task.isCancelled { failure = error.localizedDescription } }
    }
}
