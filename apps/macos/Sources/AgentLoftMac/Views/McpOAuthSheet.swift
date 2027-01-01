import AppKit
import LoftKit
import SwiftUI

struct McpOAuthTarget: Identifiable {
    let server: SettingValue
    var id: String { server.agentID }
}

struct McpOAuthPill: View {
    let oauth: SettingValue

    private var meta: (label: String, color: Color)? {
        guard oauth["enabled"].bool == true else { return nil }
        switch oauth["status"].string {
        case "authorized": return ("OAuth 已授权", .green)
        case "expired": return ("授权已过期", .orange)
        case "error": return ("授权异常", .red)
        default: return ("待授权", .orange)
        }
    }

    var body: some View {
        if let meta {
            HStack(spacing: 4) {
                Circle().fill(meta.color).frame(width: 6, height: 6)
                Text(meta.label).font(.caption).fontWeight(.medium)
            }
            .foregroundStyle(meta.color)
            .padding(.horizontal, 7)
            .padding(.vertical, 2)
            .background(meta.color.opacity(0.12), in: Capsule())
        }
    }
}

struct McpOAuthSheet: View {
    @Environment(\.dismiss) private var dismiss
    let context: PersonalContext
    let server: SettingValue
    let onAuthorized: (String) -> Void

    private enum Stage { case starting, pending, error }

    @ViewState private var stage: Stage = .starting
    @ViewState private var flowID = ""
    @ViewState private var authorizationURL = ""
    @ViewState private var manualRecommended = false
    @ViewState private var manualExpanded = false
    @ViewState private var manualInput = ""
    @ViewState private var manualBusy = false
    @ViewState private var manualError: String? = nil
    @ViewState private var failure = ""
    @ViewState private var attempt = 0
    @ViewState private var cancelling = false

    private var serverID: String { server.agentID }
    private var serverName: String { server.agentName }

    var body: some View {
        VStack(spacing: 0) {
            VStack(spacing: 16) {
                stepper
                content
            }
            .padding(20)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
            Divider()
            HStack {
                Button(stage == .error ? "关闭" : "取消") {
                    cancelling = true
                    Task {
                        if !flowID.isEmpty, stage == .pending, let api = try? context.api {
                            _ = try? await api.settings(["mcp", serverID, "oauth", "cancel"], method: "POST", body: ["flowId": .string(flowID)])
                        }
                        dismiss()
                    }
                }
                .keyboardShortcut(.cancelAction)
                .disabled(manualBusy)
                Spacer()
                if stage == .error {
                    Button("重新授权") { attempt += 1 }.buttonStyle(.borderedProminent)
                }
            }
            .padding(14)
        }
        .frame(width: 500, height: 390)
        .disabled(cancelling)
        .interactiveDismissDisabled()
        .task(id: attempt) { await runFlow() }
    }

    private var stepper: some View {
        let activeIndex = stage == .starting ? 0 : 1
        let failed = stage == .error
        let labels = ["发现服务端", "浏览器授权", "保存令牌"]
        return HStack(spacing: 8) {
            ForEach(Array(labels.enumerated()), id: \.offset) { idx, label in
                let done = idx < activeIndex
                let current = idx == activeIndex
                let color: Color = done ? .green : current ? (failed ? .red : .accentColor) : .secondary
                HStack(spacing: 6) {
                    Text(done ? "✓" : "\(idx + 1)")
                        .font(.caption2.weight(.semibold))
                        .frame(width: 18, height: 18)
                        .background(color.opacity(0.14), in: Circle())
                    Text(label).font(.caption).fontWeight(current ? .semibold : .regular)
                }
                .foregroundStyle(color)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .background(.quaternary.opacity(0.4), in: RoundedRectangle(cornerRadius: 8))
                .overlay(
                    RoundedRectangle(cornerRadius: 8)
                        .strokeBorder(current || done ? color.opacity(0.45) : Color.secondary.opacity(0.2), lineWidth: 1)
                )
            }
        }
    }

    @ViewBuilder private var content: some View {
        switch stage {
        case .starting:
            VStack(spacing: 12) {
                ProgressView()
                Text("正在发现 OAuth 配置并注册客户端…").font(.headline)
                if let url = server["url"].string, !url.isEmpty {
                    Text(url).font(.caption.monospaced()).foregroundStyle(.secondary).lineLimit(2)
                }
            }
            .frame(maxWidth: .infinity)
            .padding(24)
            .background(.quaternary.opacity(0.35), in: RoundedRectangle(cornerRadius: 12))

        case .error:
            VStack(alignment: .leading, spacing: 8) {
                Label("授权未完成", systemImage: "exclamationmark.triangle.fill").foregroundStyle(.red).font(.headline)
                Text(failure.isEmpty ? "授权失败，请重试" : failure)
                    .font(.callout)
                    .foregroundStyle(.secondary)
                    .textSelection(.enabled)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(16)
            .background(Color.red.opacity(0.08), in: RoundedRectangle(cornerRadius: 12))

        case .pending:
            VStack(spacing: 14) {
                VStack(spacing: 12) {
                    HStack(spacing: 8) {
                        ProgressView().controlSize(.small)
                        Text("等待在浏览器中完成「\(serverName)」授权…").font(.headline)
                    }
                    HStack(spacing: 10) {
                        Button("打开授权页") { openBrowser() }.buttonStyle(.borderedProminent)
                        Button("复制链接") {
                            NSPasteboard.general.clearContents()
                            NSPasteboard.general.setString(authorizationURL, forType: .string)
                        }
                    }
                }
                .frame(maxWidth: .infinity)
                .padding(18)
                .background(.quaternary.opacity(0.35), in: RoundedRectangle(cornerRadius: 12))

                if manualRecommended {
                    VStack(alignment: .leading, spacing: 8) {
                        Text("完成授权后粘贴浏览器跳转地址").font(.callout.weight(.medium))
                        manualInputRow
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                } else {
                    DisclosureGroup("没有自动返回？手动粘贴回调地址", isExpanded: $manualExpanded) {
                        manualInputRow.padding(.top, 6)
                    }
                    .font(.callout)
                }
            }
        }
    }

    private var manualInputRow: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                TextField("粘贴跳转后的完整回调地址（含 code=...）", text: $manualInput)
                    .textFieldStyle(.roundedBorder)
                    .font(.caption.monospaced())
                    .disabled(manualBusy)
                    .onSubmit { Task { await submitManual() } }
                Button("提交") { Task { await submitManual() } }
                    .buttonStyle(.borderedProminent)
                    .disabled(manualBusy || manualInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
            if let manualError {
                Text(manualError).font(.caption).foregroundStyle(.red).textSelection(.enabled)
            }
        }
    }

    private func openBrowser() {
        guard let url = URL(string: authorizationURL), ["http", "https"].contains(url.scheme?.lowercased() ?? "") else { return }
        NSWorkspace.shared.open(url)
    }

    private func originString(from url: URL) -> String? {
        guard let scheme = url.scheme, let host = url.host else { return nil }
        if let port = url.port { return "\(scheme)://\(host):\(port)" }
        return "\(scheme)://\(host)"
    }

    private func submitManual() async {
        let trimmed = manualInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !manualBusy, !flowID.isEmpty else { return }
        manualBusy = true
        manualError = nil
        defer { manualBusy = false }
        do {
            let api = try context.api
            _ = try await api.settings(["mcp", serverID, "oauth", "callback"], method: "POST", body: [
                "flowId": .string(flowID),
                "input": .string(trimmed),
            ])
            onAuthorized("已完成「\(serverName)」OAuth 授权")
            dismiss()
        } catch {
            manualError = error.localizedDescription
        }
    }

    private func runFlow() async {
        stage = .starting
        failure = ""
        flowID = ""
        authorizationURL = ""
        manualInput = ""
        manualError = nil
        do {
            let api = try context.api
            let baseURL = await api.currentBaseURL()
            var body: AgentFields = [:]
            if let origin = originString(from: baseURL) { body["redirectOrigin"] = .string(origin) }
            let start = try await api.settings(["mcp", serverID, "oauth", "start"], method: "POST", body: body)
            guard !Task.isCancelled else { return }
            let flow = start["flow"]
            flowID = flow["flowId"].string ?? ""
            authorizationURL = flow["authorizationUrl"].string ?? ""
            manualRecommended = flow["manualRecommended"].bool == true
            guard !flowID.isEmpty, !authorizationURL.isEmpty else {
                stage = .error
                failure = "服务端未返回 OAuth 授权地址"
                return
            }
            stage = .pending
            openBrowser()

            while !Task.isCancelled && !cancelling {
                try await Task.sleep(for: .milliseconds(1500))
                if manualBusy || cancelling { continue }
                let status = try? await api.settings(["mcp", serverID, "oauth", "status"], query: [.init(name: "flowId", value: flowID)])
                guard !Task.isCancelled, let status else { continue }
                let flowStatus = status["flow"]["status"].string
                if flowStatus == "done" || (status["flow"] == .null && status["oauth"]["status"].string == "authorized") {
                    onAuthorized("已完成「\(serverName)」OAuth 授权")
                    dismiss()
                    return
                }
                if flowStatus == "error" {
                    stage = .error
                    failure = status["flow"]["error"].string ?? "授权失败"
                    return
                }
                if flowStatus == "cancelled" {
                    stage = .error
                    failure = "授权已取消"
                    return
                }
            }
        } catch {
            if !Task.isCancelled {
                stage = .error
                failure = error.localizedDescription
            }
        }
    }
}
