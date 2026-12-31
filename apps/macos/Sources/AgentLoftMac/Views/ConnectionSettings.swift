import AppKit
import LoftKit
import SwiftUI

extension SettingValue {
    func cText(_ key: String) -> String { self[key].string ?? "" }
    var cID: String { cText("id") }
    var cName: String { cText("name") }
    var cDevice: String { cText("device") }
    var cKey: String { cText("syncKey") }
    var cStrings: [String] { array.compactMap(\.string) }
    var cTime: String {
        guard let double, double > 0 else { return "暂无" }
        return Date(timeIntervalSince1970: double / 1000).formatted(date: .abbreviated, time: .shortened)
    }
}

struct ConnectionCaption: View {
    let text: String
    init(_ text: String) { self.text = text }
    var body: some View {
        Text(verbatim: text).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
    }
}

struct ConnectionCode: View {
    let value: String
    let expires: Double
    @ViewState private var copied = false

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { context in
            let end = Date(timeIntervalSince1970: expires / 1000)
            if context.date < end {
                HStack {
                    Text(verbatim: value).font(.body.monospaced()).textSelection(.enabled).privacySensitive()
                    Spacer()
                    Text("\(end.formatted(date: .omitted, time: .standard)) 失效").foregroundStyle(.secondary)
                    Button(copied ? "已复制" : "复制") {
                        let board = NSPasteboard.general
                        board.clearContents()
                        board.setData(Data(), forType: .init("org.nspasteboard.ConcealedType"))
                        copied = board.setString(value, forType: .string)
                    }
                }
            } else { ConnectionCaption("已过期，请重新生成。") }
        }
    }
}

@MainActor @Observable
final class ConnectionSession {
    let fleet: FleetStore
    let server: String
    let page: String
    let path: [String]
    var data: SettingValue = .null
    var busy = false
    var notice = ""
    var failure = ""
    var prompt: Prompt?
    var scan: ConnectionScan?
    var admin = ConnectionFeishuState()
    @ObservationIgnored private var operation: Task<Void, Never>?

    struct Prompt {
        let title: String
        let message: String
        let destructive: Bool
        let action: @MainActor () -> Void
    }

    init(fleet: FleetStore, server: String, page: String) {
        self.fleet = fleet
        self.server = server
        self.page = page
        path = switch page {
        case "memory-sync": ["account", "memory", "sync"]
        case "memo-sync": ["account", "memos", "sync"]
        case "bindings": ["account", "feishu"]
        case "feishu": ["config"]
        default: ["account", page]
        }
    }

    func confirm(_ title: String, _ message: String, destructive: Bool = false, action: @escaping @MainActor () -> Void) {
        prompt = Prompt(title: title, message: message, destructive: destructive, action: action)
    }

    func stop() {
        operation?.cancel()
        prompt = nil
        scan = nil
    }

    func refresh() { run() }

    func run(_ success: String = "", reload: Bool = true, bootstrap: Bool = false, privateFailure: String? = nil,
             action: (@MainActor (LoftAPIClient) async throws -> Void)? = nil) {
        guard !busy else { return }
        busy = true
        notice = ""
        failure = ""
        operation = Task {
            defer { busy = false; operation = nil }
            do {
                let api = try fleet.sessionClient(server)
                try Task.checkCancellation()
                try await action?(api)
                try Task.checkCancellation()
                if !success.isEmpty { notice = success }
                if bootstrap { await fleet.refreshBootstrap(for: server, api: api) }
                if reload {
                    if page == "feishu" {
                        let next = try await ConnectionFeishuState.load(api: api, agents: fleet.agentsByServer[server] ?? [])
                        admin = next
                        data = next.bots
                    } else {
                        data = try await api.settings(path)
                    }
                }
            } catch {
                guard !Task.isCancelled else { return }
                if !notice.isEmpty { failure = notice + "，但刷新状态失败，请手动刷新。" }
                else if let privateFailure, case LoftAPIError.serverError = error { failure = privateFailure }
                else { failure = connectionError(error) }
            }
        }
    }

    func change(_ suffix: [String], _ body: [String: SettingValue] = [:], method: String = "POST",
                notice: String = "已保存", bootstrap: Bool = false, then: (@MainActor (SettingValue) -> Void)? = nil) {
        let sensitive = body["code"] != nil || body["access"] != nil
        run(notice, bootstrap: bootstrap, privateFailure: sensitive ? "连接失败，请检查对端地址、配对码和 Cloudflare Access 凭据。" : nil) { [path] api in
            let response = try await api.settings(path + suffix, method: method, body: body)
            then?(response)
        }
    }

    func syncNow() {
        run { api in
            do { _ = try await api.settings(self.path + ["now"], method: "POST", body: [:]) }
            catch { self.failure = connectionError(error) }
        }
    }
}

// Do not echo network diagnostics (which may contain a gateway URL or provider credentials).
func connectionError(_ error: Error) -> String {
    guard let error = error as? LoftAPIError else { return "连接失败，请检查网络和服务器后重试。" }
    switch error {
    case .gatewayLoginRequired: return "需要重新登录网关。"
    case .serverError(let code, _) where code >= 500: return "服务器请求失败（\(code)），请稍后重试。"
    default: return error.localizedDescription
    }
}

struct ConnectionSettings: View {
    @ViewState private var session: ConnectionSession

    init(fleet: FleetStore, server: String, page: String) {
        _session = ViewState(wrappedValue: ConnectionSession(fleet: fleet, server: server, page: page))
    }

    var body: some View {
        @Bindable var state = session
        VStack(spacing: 0) {
            HStack {
                if session.busy { ProgressView().controlSize(.small) }
                if !session.failure.isEmpty {
                    Text(verbatim: session.failure).foregroundStyle(.red).textSelection(.enabled)
                } else if !session.notice.isEmpty {
                    Text(verbatim: session.notice).foregroundStyle(.secondary)
                }
                Spacer()
                Button("刷新", systemImage: "arrow.clockwise") { session.refresh() }
            }
            .padding(.horizontal, 20).padding(.vertical, 5)
            Form {
                if session.data != .null {
                    switch session.page {
                    case "weixin": ConnectionWeixin(session: session)
                    case "bindings": ConnectionBindings(session: session)
                    case "feishu": ConnectionFeishu(session: session)
                    case "links": ConnectionLinks(session: session)
                    case "memory-sync": ConnectionMemorySync(session: session)
                    case "memo-sync": ConnectionMemoSync(session: session)
                    default: EmptyView()
                    }
                }
            }
            .formStyle(.grouped)
        }
        .disabled(session.busy)
        .alert(session.prompt?.title ?? "", isPresented: Binding(get: { session.prompt != nil }, set: { if !$0 { session.prompt = nil } }), presenting: session.prompt) { prompt in
            Button("取消", role: .cancel) {}
            Button("确认", role: prompt.destructive ? .destructive : nil, action: prompt.action)
        } message: { prompt in Text(verbatim: prompt.message) }
        .sheet(item: $state.scan) { scan in ConnectionScanSheet(scan: scan, session: session) }
        .onAppear { session.refresh() }
        .onDisappear { session.stop() }
    }
}
