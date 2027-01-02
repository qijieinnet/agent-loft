import SwiftUI

struct AppleAppsSettingsView: View {
    private var bridge: AppleBridgeManager { AppleBridgeManager.shared }
    private var mcp: AppleMcpServer { bridge.mcpServer }

    @ViewState private var selectedSigning: AppleBridgeSigningMode = AppleBridgeManager.shared.state.signing
    @ViewState private var portInput: String = String(AppleBridgeManager.shared.mcpServer.state.port)
    @ViewState private var selectedEndpoint: String = AppleBridgeManager.shared.mcpServer.state.localUrl
    @ViewState private var copiedFormat: AppleMcpCopyFormat? = nil
    @ViewState private var mcpError: String? = nil
    @ViewState private var confirmDisable = false
    @ViewState private var confirmResignTarget: AppleBridgeSigningMode? = nil
    @ViewState private var confirmRegenerate = false

    private let columns = [
        GridItem(.flexible(minimum: 220), spacing: 10),
        GridItem(.flexible(minimum: 220), spacing: 10)
    ]

    var body: some View {
        Form {
            if !bridge.state.installed {
                setupCard
            } else {
                connectedHeaderSection
                appsGridSection
                mcpServiceSection
            }
        }
        .formStyle(.grouped)
        .settingsSaving(bridge.state.busy)
        .task {
            bridge.startIfNeeded()
            selectedSigning = bridge.state.signing
            portInput = String(mcp.state.port)
            selectedEndpoint = mcp.state.localUrl
            if bridge.state.installed {
                await bridge.refreshStatus()
                mcp.refreshEndpointURLs()
            }
        }
        .onChange(of: mcp.state.localUrl) { _, next in
            let all = [next] + mcp.state.lanUrls
            if !all.contains(selectedEndpoint) {
                selectedEndpoint = next
            }
        }
        .alert("断开苹果应用？", isPresented: $confirmDisable) {
            Button("取消", role: .cancel) {}
            Button("断开连接", role: .destructive) {
                Task { await bridge.disable() }
            }
        } message: {
            Text("将撤销系统给 Agent Loft Bridge 的隐私授权并移除本机签名证书；日历、提醒事项和备忘录本身的数据不受影响。")
        }
        .alert(
            confirmResignTarget == .adhoc ? "切换为无证书签名？" : "切换为本机证书签名？",
            isPresented: Binding(get: { confirmResignTarget != nil }, set: { if !$0 { confirmResignTarget = nil } }),
            presenting: confirmResignTarget
        ) { target in
            Button("取消", role: .cancel) {}
            Button("切换并重签", role: .destructive) {
                Task {
                    await bridge.resign(signing: target)
                    selectedSigning = bridge.state.signing
                }
            }
        } message: { target in
            Text("更换签名后 macOS 会重新核验隐私权限，需要重新授权一次。\(target == .adhoc ? "本机签名证书将被删除。" : "")")
        }
        .alert("重置 MCP Token？", isPresented: $confirmRegenerate) {
            Button("取消", role: .cancel) {}
            Button("重置", role: .destructive) {
                do {
                    _ = try mcp.regenerateToken()
                    mcpError = nil
                    flashCopied(.token)
                } catch {
                    mcpError = error.localizedDescription
                }
            }
        } message: {
            Text("旧 Token 将立即失效，已配置的智能体或 Claude Code 需更新为新 Token。")
        }
    }

    // MARK: - Disconnected Setup Card

    private var setupCard: some View {
        Section {
            VStack(alignment: .leading, spacing: 14) {
                HStack(spacing: 10) {
                    ForEach(AppleServiceKind.allCases) { kind in
                        ZStack {
                            RoundedRectangle(cornerRadius: 9)
                                .fill(serviceTint(kind).opacity(0.14))
                                .frame(width: 34, height: 34)
                            Image(systemName: kind.systemImage)
                                .font(.system(size: 15, weight: .semibold))
                                .foregroundStyle(serviceTint(kind))
                        }
                        .help(kind.label)
                    }
                    Spacer()
                }

                VStack(alignment: .leading, spacing: 4) {
                    Text("通过本机 MCP 连接苹果原生应用")
                        .font(.system(size: 14, weight: .semibold))
                    Text("授权后智能体可读写日历、提醒事项、备忘录、通讯录，查看照片并起草邮件（绝不自动发送）。")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }

                HStack(spacing: 10) {
                    Picker("签名方式", selection: $selectedSigning) {
                        ForEach(AppleBridgeSigningMode.allCases) { mode in
                            Text(mode.label).tag(mode)
                        }
                    }
                    .pickerStyle(.segmented)
                    .frame(width: 220)

                    Text(selectedSigning == .local ? "升级后自动保留系统授权" : "每次升级需重新授权")
                        .font(.caption)
                        .foregroundStyle(.secondary)

                    Spacer()

                    Button {
                        Task { await bridge.enable(signing: selectedSigning) }
                    } label: {
                        if bridge.state.busy {
                            HStack(spacing: 6) {
                                ProgressView().controlSize(.small)
                                Text("正在配置…")
                            }
                        } else {
                            Label("连接苹果应用", systemImage: "link.badge.plus")
                        }
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(!bridge.state.available || bridge.state.busy)
                }

                if !bridge.state.available {
                    Label("当前开发运行环境未找到 Agent Loft Bridge.app，请使用正式打包应用或先编译 desktop/bridge。", systemImage: "exclamationmark.triangle")
                        .font(.caption)
                        .foregroundStyle(.orange)
                }
                if let err = bridge.state.error {
                    Text(err)
                        .font(.caption)
                        .foregroundStyle(.red)
                }
            }
            .padding(.vertical, 6)
        }
    }

    // MARK: - Connected Header

    private var connectedHeaderSection: some View {
        Section {
            HStack(spacing: 10) {
                Circle()
                    .fill(mcp.state.running ? Color.green : Color.orange)
                    .frame(width: 9, height: 9)
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text("苹果应用已连接")
                            .font(.system(size: 13.5, weight: .semibold))
                        if let ver = bridge.state.version {
                            Text("Bridge \(ver)")
                                .font(.caption2.monospacedDigit())
                                .foregroundStyle(.secondary)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 1.5)
                                .background(Capsule().fill(Color.primary.opacity(0.06)))
                        }
                        Text(bridge.state.signing.label)
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1.5)
                            .background(Capsule().fill(Color.primary.opacity(0.06)))
                    }
                    Text("已启用 \(enabledCount) / \(AppleServiceKind.allCases.count) 个应用 · \(AppleMcpTools.toolList(enabledServices: bridge.state.services).count) 个 MCP 工具")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                Spacer()
                Button {
                    Task {
                        await bridge.refreshStatus()
                        mcp.refreshEndpointURLs()
                    }
                } label: {
                    Image(systemName: "arrow.clockwise")
                }
                .buttonStyle(.borderless)
                .help("刷新权限与服务状态")

                Menu {
                    let alt: AppleBridgeSigningMode = bridge.state.signing == .local ? .adhoc : .local
                    Button("切换为「\(alt.label)」签名…") {
                        confirmResignTarget = alt
                    }
                    Divider()
                    Button("断开苹果应用…", role: .destructive) {
                        confirmDisable = true
                    }
                } label: {
                    Image(systemName: "ellipsis.circle")
                }
                .menuStyle(.borderlessButton)
                .frame(width: 24)
            }

            Toggle(isOn: Binding(
                get: { bridge.state.confirmWrites },
                set: { bridge.setConfirmWrites($0) }
            )) {
                VStack(alignment: .leading, spacing: 2) {
                    Text("修改或删除前在本机弹窗确认")
                    Text("防止智能体误删日程、提醒、备忘录或联系人")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }

            if let err = bridge.state.error {
                Text(err)
                    .font(.caption)
                    .foregroundStyle(.red)
            }
        }
    }

    // MARK: - 6-App Permission Grid

    private var appsGridSection: some View {
        Section("应用与系统授权") {
            LazyVGrid(columns: columns, spacing: 10) {
                ForEach(AppleServiceKind.allCases) { kind in
                    serviceCard(kind)
                }
            }
            .padding(.vertical, 4)
        }
    }

    private func serviceCard(_ kind: AppleServiceKind) -> some View {
        let enabled = bridge.state.services[kind.rawValue] ?? kind.defaultEnabled
        let rawStatus = bridge.state.permissions[kind.rawValue] ?? "unknown"
        let badge = permissionBadge(rawStatus, for: kind)

        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                ZStack {
                    RoundedRectangle(cornerRadius: 7)
                        .fill(serviceTint(kind).opacity(enabled ? 0.16 : 0.08))
                        .frame(width: 28, height: 28)
                    Image(systemName: kind.systemImage)
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(enabled ? serviceTint(kind) : .secondary)
                }
                VStack(alignment: .leading, spacing: 1) {
                    Text(kind.label)
                        .font(.system(size: 13, weight: .medium))
                    HStack(spacing: 4) {
                        Circle().fill(badge.color).frame(width: 6, height: 6)
                        Text(badge.label)
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                }
                Spacer(minLength: 4)
                Toggle("", isOn: Binding(
                    get: { enabled },
                    set: { bridge.setService(kind, enabled: $0) }
                ))
                .labelsHidden()
                .toggleStyle(.switch)
                .controlSize(.mini)
            }

            if enabled && badge.action != .none {
                HStack(spacing: 6) {
                    Spacer()
                    if badge.action == .request {
                        Button("请求授权") {
                            Task { await bridge.requestPermission(kind) }
                        }
                        .controlSize(.mini)
                        .buttonStyle(.borderedProminent)
                    } else if badge.action == .openSettings {
                        Button("打开系统设置") {
                            bridge.openPrivacySettings(for: kind)
                        }
                        .controlSize(.mini)
                        .buttonStyle(.bordered)
                    }
                }
            }
        }
        .padding(10)
        .background(Color.primary.opacity(enabled ? 0.045 : 0.02), in: RoundedRectangle(cornerRadius: 10))
        .overlay(
            RoundedRectangle(cornerRadius: 10)
                .strokeBorder(Color.primary.opacity(enabled ? 0.09 : 0.05), lineWidth: 0.5)
        )
    }

    // MARK: - Local MCP Service Card

    private var mcpServiceSection: some View {
        Section("本机 MCP 服务") {
            HStack(spacing: 10) {
                Circle()
                    .fill(mcp.state.running ? Color.green : Color.red)
                    .frame(width: 8, height: 8)
                Text(mcp.state.running ? "运行中" : "未运行")
                    .font(.callout.weight(.medium))
                Spacer()
                Picker("", selection: Binding(
                    get: { mcp.state.scope },
                    set: { scope in
                        mcpError = nil
                        Task { await mcp.setScope(scope) }
                    }
                )) {
                    ForEach(AppleMcpScope.allCases) { scope in
                        Text(scope.label).tag(scope)
                    }
                }
                .labelsHidden()
                .pickerStyle(.segmented)
                .frame(width: 148)

                HStack(spacing: 4) {
                    Text("端口")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    TextField("8823", text: $portInput)
                        .textFieldStyle(.roundedBorder)
                        .frame(width: 68)
                        .monospacedDigit()
                        .onSubmit { applyPort() }
                    if Int(portInput) != mcp.state.port {
                        Button("应用") { applyPort() }
                            .controlSize(.small)
                    }
                }
            }

            let allEndpoints = [mcp.state.localUrl] + mcp.state.lanUrls
            if allEndpoints.count > 1 {
                Picker("连接地址", selection: $selectedEndpoint) {
                    ForEach(allEndpoints, id: \.self) { url in
                        Text(url).tag(url)
                    }
                }
                .font(.caption.monospaced())
            } else {
                LabeledContent("端点地址") {
                    Text(mcp.state.localUrl)
                        .font(.caption.monospaced())
                        .textSelection(.enabled)
                        .foregroundStyle(.secondary)
                }
            }

            HStack(spacing: 8) {
                copyButton("复制 JSON", format: .json, prominent: true)
                copyButton("Claude 命令", format: .claude)
                copyButton("Header", format: .header)
                copyButton("Token", format: .token)
                Spacer()
                Button("重置 Token", role: .destructive) {
                    confirmRegenerate = true
                }
                .controlSize(.small)
            }

            if let err = mcpError ?? mcp.state.error {
                Text(err)
                    .font(.caption)
                    .foregroundStyle(.red)
            }
        }
    }

    // MARK: - Helpers

    private var enabledCount: Int {
        AppleServiceKind.allCases.filter { bridge.state.services[$0.rawValue] ?? $0.defaultEnabled }.count
    }

    private func applyPort() {
        guard let port = Int(portInput.trimmingCharacters(in: .whitespacesAndNewlines)) else {
            mcpError = "请输入 1024–65535 的端口号"
            return
        }
        mcpError = nil
        Task {
            do {
                try await mcp.setPort(port)
            } catch {
                mcpError = error.localizedDescription
            }
        }
    }

    private func copyButton(_ label: String, format: AppleMcpCopyFormat, prominent: Bool = false) -> some View {
        let isCopied = copiedFormat == format
        return Group {
            if prominent {
                Button {
                    performCopy(format)
                } label: {
                    Label(isCopied ? "已复制" : label, systemImage: isCopied ? "checkmark" : "doc.on.doc")
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
            } else {
                Button {
                    performCopy(format)
                } label: {
                    Text(isCopied ? "已复制" : label)
                }
                .controlSize(.small)
            }
        }
    }

    private func performCopy(_ format: AppleMcpCopyFormat) {
        do {
            _ = try mcp.copyToPasteboard(format: format, targetUrl: selectedEndpoint)
            mcpError = nil
            flashCopied(format)
        } catch {
            mcpError = error.localizedDescription
        }
    }

    private func flashCopied(_ format: AppleMcpCopyFormat) {
        copiedFormat = format
        Task { @MainActor in
            try? await Task.sleep(for: .seconds(1.5))
            if copiedFormat == format { copiedFormat = nil }
        }
    }

    private enum PermissionAction {
        case none, request, openSettings
    }

    private func permissionBadge(_ status: String, for kind: AppleServiceKind) -> (label: String, color: Color, action: PermissionAction) {
        switch status {
        case "fullAccess", "granted":
            return ("已授权", .green, .none)
        case "limited":
            return ("部分授权", .orange, .openSettings)
        case "writeOnly":
            return ("仅限写入", .orange, .openSettings)
        case "notDetermined":
            return ("未授权", .secondary, .request)
        case "denied", "restricted":
            return ("已拒绝", .red, .openSettings)
        case "unknown":
            if kind == .notes || kind == .mail {
                return ("待触发授权", .secondary, .request)
            }
            return ("未知", .secondary, .request)
        default:
            return (status, .secondary, .none)
        }
    }

    private func serviceTint(_ kind: AppleServiceKind) -> Color {
        switch kind {
        case .calendars: return .red
        case .reminders: return .orange
        case .notes: return .yellow
        case .contacts: return .brown
        case .photos: return .pink
        case .mail: return .blue
        }
    }
}
