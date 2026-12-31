import LoftKit
import SwiftUI

/// Guides the user through first-time password initialization (`POST /api/setup`)
/// using `~/.agent-loft/data/web-setup-token` and optional local Agent login check.
struct LocalServerSetupSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Bindable var fleet: FleetStore

    @ViewState private var step: Int = 0 // 0 = set password, 1 = agent environment check
    @ViewState private var username: String = ""
    @ViewState private var password: String = ""
    @ViewState private var confirmPassword: String = ""
    @ViewState private var manualToken: String = ""
    @ViewState private var working: Bool = false
    @ViewState private var errorMessage: String? = nil

    private var hasAutoToken: Bool {
        fleet.localServerSnapshot?.hasSetupToken == true || LocalServerManager.readSetupToken() != nil
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                Image(systemName: step == 0 ? "key.fill" : "checkmark.shield.fill")
                    .font(.title3)
                    .foregroundStyle(step == 0 ? SidebarPalette.text : Color.green)
                VStack(alignment: .leading, spacing: 2) {
                    Text(step == 0 ? "设置本机服务端密码" : "检查本机 Agent 环境")
                        .font(.headline)
                    if let url = fleet.localServerSnapshot?.url.absoluteString {
                        Text(url)
                            .font(.caption.monospaced())
                            .foregroundStyle(.secondary)
                    }
                }
                Spacer()
                if step == 0 && hasAutoToken {
                    Label("已自动读取设置码", systemImage: "checkmark.seal.fill")
                        .font(.caption)
                        .foregroundStyle(.green)
                }
            }
            .padding()

            Divider()

            if step == 0 {
                Form {
                    SecureField("登录密码（至少 8 位）", text: $password)
                    SecureField("确认密码", text: $confirmPassword)
                    TextField("管理员名称（可选，默认单用户）", text: $username)

                    if !hasAutoToken {
                        TextField("设置码（来自启动日志）", text: $manualToken)
                    }

                    if let errorMessage {
                        Text(errorMessage)
                            .font(.caption)
                            .foregroundStyle(.red)
                    }
                }
                .formStyle(.grouped)
            } else {
                VStack(alignment: .leading, spacing: 10) {
                    if fleet.loadingLocalAgentHealth {
                        HStack(spacing: 8) {
                            ProgressView().controlSize(.small)
                            Text("正在检测 Claude Code / Codex…")
                                .font(.callout)
                                .foregroundStyle(.secondary)
                        }
                        .frame(maxWidth: .infinity, alignment: .center)
                        .padding(.vertical, 24)
                    } else if fleet.localAgentHealth.isEmpty {
                        ContentUnavailableView(
                            fleet.localAgentHealthError ?? "点击下方检测 Agent 环境",
                            systemImage: "cpu"
                        )
                        .frame(maxWidth: .infinity, minHeight: 140)
                    } else {
                        List(fleet.localAgentHealth.filter { $0.id == "claude" || $0.id == "codex" || $0.enabled }) { item in
                            AgentHealthRowView(item: item) {
                                fleet.openLocalAgentLogin(agentId: item.id)
                            }
                        }
                        .listStyle(.inset)
                        .frame(minHeight: 170)
                    }
                }
                .padding()
            }

            Divider()

            HStack {
                if step == 0 {
                    Button("稍后设置") { dismiss() }
                        .keyboardShortcut(.cancelAction)
                    Spacer()
                    Button(working ? "正在初始化…" : "设置并连接") {
                        Task { await submitPassword() }
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(working || password.count < 8 || password != confirmPassword)
                    .keyboardShortcut(.defaultAction)
                } else {
                    Button("重新检测") {
                        Task { await fleet.refreshLocalAgentHealth(refresh: true) }
                    }
                    .disabled(fleet.loadingLocalAgentHealth)
                    Spacer()
                    Button("完成") { dismiss() }
                        .buttonStyle(.borderedProminent)
                        .keyboardShortcut(.defaultAction)
                }
            }
            .padding()
        }
        .frame(width: 480)
    }

    private func submitPassword() async {
        errorMessage = nil
        guard password.count >= 8 else {
            errorMessage = "密码至少需要 8 位"
            return
        }
        guard password == confirmPassword else {
            errorMessage = "两次输入的密码不一致"
            return
        }
        working = true
        defer { working = false }
        do {
            try await fleet.setupLocalServerPassword(
                username: username,
                password: password,
                manualToken: hasAutoToken ? nil : manualToken
            )
            step = 1
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}

struct AgentHealthRowView: View {
    let item: AgentHealthItem
    let onTerminalLogin: () -> Void

    private var isReady: Bool {
        item.installed && item.loggedIn == true
    }

    private var statusColor: Color {
        if isReady { return .green }
        if item.installed { return .orange }
        return .secondary
    }

    private var subtitle: String {
        let base: String
        if !item.installed {
            base = "未安装"
        } else if item.loggedIn == true {
            base = "已就绪"
        } else if item.loggedIn == false {
            base = "未登录"
        } else {
            base = "待确认"
        }
        return [base, item.account, item.version].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
    }

    var body: some View {
        HStack(spacing: 10) {
            Circle()
                .fill(statusColor)
                .frame(width: 8, height: 8)
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(item.label).fontWeight(.medium)
                    if !item.enabled {
                        Text("未启用")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                }
                Text(subtitle)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
            Spacer()
            if item.installed && item.loggedIn != true && (item.id == "claude" || item.id == "codex") {
                Button("终端登录", action: onTerminalLogin)
                    .controlSize(.small)
                    .buttonStyle(.borderedProminent)
            }
        }
        .padding(.vertical, 2)
    }
}

/// Interactive picker to import servers from the legacy Electron desktop config.json.
struct LegacyDesktopImportSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Bindable var fleet: FleetStore

    @ViewState private var selectedIds: Set<String> = []
    @ViewState private var syncDesktopOnlyPref: Bool = false
    @ViewState private var importing: Bool = false
    @ViewState private var initialized: Bool = false

    private var candidates: [LegacyServerCandidate] {
        fleet.legacyImportPlan?.candidates ?? []
    }

    private var selectedCandidates: [LegacyServerCandidate] {
        candidates.filter { !$0.alreadyExists && selectedIds.contains($0.id) }
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                Image(systemName: "square.and.arrow.down.on.square")
                    .font(.title3)
                    .foregroundStyle(SidebarPalette.text)
                VStack(alignment: .leading, spacing: 2) {
                    Text("从旧版桌面端导入服务器")
                        .font(.headline)
                    if let path = fleet.legacyImportPlan?.configURL.path {
                        Text(path)
                            .font(.caption2.monospaced())
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }
                }
                Spacer()
            }
            .padding()

            Divider()

            if candidates.isEmpty {
                ContentUnavailableView(
                    "未检测到旧版桌面端服务器配置",
                    systemImage: "tray",
                    description: Text("~/Library/Application Support/Agent Loft/config.json")
                )
                .frame(height: 200)
            } else {
                List {
                    ForEach(candidates) { item in
                        HStack(spacing: 10) {
                            Toggle("", isOn: Binding(
                                get: { selectedIds.contains(item.id) },
                                set: { checked in
                                    if checked { selectedIds.insert(item.id) }
                                    else { selectedIds.remove(item.id) }
                                }
                            ))
                            .labelsHidden()
                            .disabled(item.alreadyExists)

                            Text(item.icon)
                                .font(.title3)

                            VStack(alignment: .leading, spacing: 3) {
                                HStack(spacing: 6) {
                                    Text(item.name).fontWeight(.medium)
                                    Text(item.endpointKind.displayLabel)
                                        .font(.caption2)
                                        .padding(.horizontal, 5)
                                        .padding(.vertical, 1)
                                        .background(Capsule().fill(Color.secondary.opacity(0.14)))
                                        .foregroundStyle(.secondary)
                                    if item.alreadyExists {
                                        Text("已存在")
                                            .font(.caption2)
                                            .padding(.horizontal, 5)
                                            .padding(.vertical, 1)
                                            .background(Capsule().fill(Color.green.opacity(0.15)))
                                            .foregroundStyle(.green)
                                    }
                                    if item.normalizedCertSHA256 != nil {
                                        Label("证书指纹", systemImage: "lock.shield")
                                            .font(.caption2)
                                            .foregroundStyle(.secondary)
                                    }
                                    if item.requiresCFSecretReentry {
                                        Text("需补填 CF Secret")
                                            .font(.caption2)
                                            .padding(.horizontal, 5)
                                            .padding(.vertical, 1)
                                            .background(Capsule().fill(Color.orange.opacity(0.16)))
                                            .foregroundStyle(.orange)
                                    }
                                }
                                Text(item.url.absoluteString)
                                    .font(.caption.monospaced())
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                            }
                            Spacer()
                        }
                        .padding(.vertical, 2)
                        .opacity(item.alreadyExists ? 0.6 : 1.0)
                    }
                }
                .listStyle(.inset)
                .frame(minHeight: 190, maxHeight: 300)

                if let legacyDesktopOnly = fleet.legacyImportPlan?.legacyLocalWithDesktop, legacyDesktopOnly {
                    Divider()
                    Toggle("同步旧版「随桌面端启停本机服务」设置", isOn: $syncDesktopOnlyPref)
                        .font(.callout)
                        .padding(.horizontal)
                        .padding(.vertical, 10)
                }
            }

            Divider()

            HStack {
                Button("取消") { dismiss() }
                    .keyboardShortcut(.cancelAction)
                Spacer()
                Button(importing ? "正在导入…" : "导入选中 (\(selectedCandidates.count)) 并连接") {
                    Task {
                        importing = true
                        _ = await fleet.importLegacyDesktopServers(
                            selectedCandidates,
                            syncDesktopOnlyPref: syncDesktopOnlyPref
                        )
                        importing = false
                        dismiss()
                    }
                }
                .buttonStyle(.borderedProminent)
                .disabled(importing || selectedCandidates.isEmpty)
                .keyboardShortcut(.defaultAction)
            }
            .padding()
        }
        .frame(width: 540)
        .onAppear {
            guard !initialized else { return }
            initialized = true
            fleet.refreshLegacyImportPlan()
            selectedIds = Set(candidates.filter { !$0.alreadyExists }.map(\.id))
            syncDesktopOnlyPref = fleet.legacyImportPlan?.legacyLocalWithDesktop ?? false
        }
    }
}
