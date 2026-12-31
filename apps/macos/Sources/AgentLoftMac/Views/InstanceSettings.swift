import LoftKit
import Observation
import SwiftUI

struct InstanceSettings: View {
    let fleet: FleetStore
    let server: String
    let page: String
    @ViewState private var actions = InstanceActions()
    @ViewState private var config: SettingValue = .null
    @ViewState private var loadError: String? = nil

    var body: some View {
        let scope = InstanceScope(fleet: fleet, server: server, actions: actions)
        Group {
            switch page {
            case "service": InstanceService(scope: scope)
            case "device-control": InstanceDevices(scope: scope)
            default:
                Group {
                    if let loadError {
                        ContentUnavailableView {
                            Label("无法读取实例配置", systemImage: "exclamationmark.triangle")
                        } description: { Text(loadError) } actions: {
                            Button("重试") { Task { await load(scope) } }
                        }
                    } else if config == .null {
                        ProgressView("正在读取配置…")
                    } else {
                        switch page {
                        case "sessions": InstanceSessions(scope: scope, draft: .init(config))
                        case "remote": InstanceRemote(scope: scope, draft: .init(config["remote"]))
                        case "network": InstanceNetwork(scope: scope, draft: .init(config))
                        case "servers": InstanceServers(scope: scope, draft: .init(config["servers"]))
                        default: EmptyView()
                        }
                    }
                }
                .task { await load(scope) }
            }
        }
        .instanceFeedback(actions)
    }

    private func load(_ scope: InstanceScope) async {
        loadError = nil
        do { config = try await scope.client.settings(["config"]) }
        catch { loadError = error.localizedDescription }
    }
}

@MainActor
struct InstanceScope {
    let fleet: FleetStore
    let server: String
    let actions: InstanceActions
    var client: LoftAPIClient { get throws { try fleet.sessionClient(server) } }
    var profile: ServerProfile? { fleet.profiles.first { $0.id == server } }
    var endpoint: ServerEndpoint? { fleet.resolvedEndpoints[server]?.endpoint }

    func save(_ patch: [String: SettingValue]) async throws -> SettingValue {
        try await client.settings(["config"], method: "PUT", body: patch)
    }
}

@Observable @MainActor
final class InstanceActions {
    struct Prompt {
        let title: String
        let message: String
        let action: @MainActor () -> Void
    }
    var prompt: Prompt?
    var busy = false
    var notice: String?
    var error: String?

    func run(_ message: String? = nil, confirm: String? = nil, detail: String = "",
             _ operation: @escaping @MainActor () async throws -> Void) {
        if let confirm {
            prompt = Prompt(title: confirm, message: detail) { [weak self] in self?.run(message, operation) }
            return
        }
        guard !busy else { return }
        error = nil
        notice = nil
        busy = true
        Task {
            defer { busy = false }
            do {
                try await operation()
                if let message { notice = message }
            } catch { self.error = error.localizedDescription }
        }
    }
}

extension View {
    func instanceFeedback(_ actions: InstanceActions) -> some View {
        disabled(actions.busy)
            .safeAreaInset(edge: .bottom, spacing: 0) {
                if actions.busy || actions.error != nil || actions.notice != nil {
                    HStack {
                        if actions.busy {
                            ProgressView().controlSize(.small)
                            Text("正在处理…")
                        } else {
                            Text(actions.error ?? actions.notice ?? "").textSelection(.enabled)
                                .foregroundStyle(actions.error == nil ? Color.secondary : .red)
                            Spacer()
                            Button("知道了") { actions.notice = nil; actions.error = nil }.controlSize(.small)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(10).background(.bar)
                }
            }
            .alert(actions.prompt?.title ?? "", isPresented: Binding(
                get: { actions.prompt != nil }, set: { if !$0 { actions.prompt = nil } }
            ), presenting: actions.prompt) { prompt in
                Button("取消", role: .cancel) {}
                Button("确认", role: .destructive) { prompt.action() }
            } message: { prompt in Text(prompt.message) }
            .onDisappear { actions.prompt = nil }
    }
}

struct InstanceIssue: LocalizedError {
    let errorDescription: String?
    init(_ text: String) { errorDescription = text }
}

struct InstanceRulesDraft {
    private var saved: SettingValue
    var root: String
    var hours: String
    var minutes: String

    init(_ config: SettingValue) {
        saved = config
        root = config["workspaceRoot"].string ?? ""
        hours = Self.units(config["sessionTtlMs"], 3_600_000)
        minutes = Self.units(config["approvalTimeoutMs"], 60_000)
    }

    private static func units(_ ms: SettingValue, _ divisor: Double) -> String {
        guard let value = ms.double else { return "" }
        return String(Int((value / divisor).rounded()))
    }

    // Compare displayed units first so a workspace-only edit cannot round a custom timeout.
    func patch(approval: Bool) throws -> [String: SettingValue] {
        var result: [String: SettingValue] = [:]
        if !approval {
            let path = root.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !path.isEmpty else { throw InstanceIssue("请填写工作目录") }
            if saved["workspaceRoot"].string != path { result["workspaceRoot"] = .string(path) }
        }
        let key = approval ? "approvalTimeoutMs" : "sessionTtlMs"
        let scale = approval ? 60_000.0 : 3_600_000.0
        guard let n = Int(approval ? minutes : hours), n >= (approval ? 1 : 0),
              Double(n) * scale <= 9_007_199_254_740_991 else {
            throw InstanceIssue(approval ? "等待时间至少为 1 分钟，请填写整数" : "闲置时间须为非负整数小时")
        }
        if String(n) != Self.units(saved[key], scale) { result[key] = .number(Double(n) * scale) }
        return result
    }

    mutating func accept(_ response: SettingValue, approval: Bool) {
        var next = Self(response)
        if approval { next.root = root; next.hours = hours } else { next.minutes = minutes }
        self = next
    }
}

private struct InstanceSessions: View {
    let scope: InstanceScope
    @ViewState var draft: InstanceRulesDraft
    @ViewState private var list = ""
    @ViewState private var savedList: String? = nil
    @ViewState private var listError: String? = nil

    var body: some View {
        Form {
            Section("工作区与期限") {
                TextField("工作目录", text: $draft.root)
                TextField("闲置后开启新会话（小时）", text: $draft.hours)
                Text("/cd 仅限工作目录内。闲置时间为 0 时永不过期。")
                    .font(.caption).foregroundStyle(.secondary)
                save(false)
            }
            Section("操作授权") {
                TextField("授权卡等待时间（分钟）", text: $draft.minutes)
                Text("超时未处理将自动拒绝。").font(.caption).foregroundStyle(.secondary)
                save(true)
            }
            Section("Claude「总是允许」名单") {
                if let listError {
                    Text(listError).foregroundStyle(.red)
                    Button("重新加载名单") { Task { await loadList() } }
                } else if savedList != nil {
                    Text("每行一条，例如 Bash:git 或 Edit:/路径。删除即撤销。")
                        .font(.caption).foregroundStyle(.secondary)
                    TextEditor(text: $list).font(.body.monospaced()).frame(minHeight: 110)
                        .accessibilityLabel("Claude 总是允许名单")
                    Button("保存允许名单") {
                        scope.actions.run("已保存允许名单", confirm: "更新 Claude 允许名单？",
                                          detail: "名单中的操作将不再弹出授权卡。") {
                            let entries = list.components(separatedBy: .newlines).map(SettingValue.string)
                            let value = try await scope.client.settings(["claude", "allowlist"], method: "PUT", body: ["list": .array(entries)])
                            setList(value)
                        }
                    }.disabled(list == savedList)
                } else { ProgressView().controlSize(.small) }
            }
        }.formStyle(.grouped).task { await loadList() }
            .preference(key: SettingsDirty.self, value: list != savedList || (try? draft.patch(approval: true).isEmpty) != true || (try? draft.patch(approval: false).isEmpty) != true)
    }

    private func save(_ approval: Bool) -> some View {
        Button(approval ? "保存授权等待时间" : "保存会话设置") {
            do {
                let patch = try draft.patch(approval: approval)
                scope.actions.run("设置已保存", confirm: patch["workspaceRoot"] == nil ? nil : "更改工作目录？",
                                  detail: "新目录将作为所有会话的默认工作区。") {
                    let result = try await scope.save(patch)
                    draft.accept(result, approval: approval)
                }
            } catch { scope.actions.error = error.localizedDescription }
        }.disabled((try? draft.patch(approval: approval).isEmpty) == true)
    }

    private func loadList() async {
        listError = nil
        do { setList(try await scope.client.settings(["claude", "allowlist"])) }
        catch { listError = error.localizedDescription }
    }

    private func setList(_ value: SettingValue) {
        list = value.array.compactMap(\.string).joined(separator: "\n")
        savedList = list
    }
}
