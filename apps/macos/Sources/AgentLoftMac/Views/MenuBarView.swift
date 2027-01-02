import AppKit
import LoftKit
import SwiftUI

struct MenuBarView: View {
    @Bindable var fleet: FleetStore
    var onOpenServer: ((String?) -> Void)? = nil
    var onOpenSettings: (() -> Void)? = nil
    var onPreferredHeightChange: (() -> Void)? = nil
    @Environment(\.openWindow) private var openWindow
    @Environment(\.openSettings) private var openSettings
    @ViewState private var refreshing: Bool = false
    private var awake: AwakeManager { AwakeManager.shared }

    private var latestUpdateDate: Date? {
        let dates = Array(fleet.quotaUpdatedAtByServer.values) + Array(fleet.metricsUpdatedAtByServer.values)
        return dates.max()
    }

    var body: some View {
        let duplicates = UsageRing.duplicateQuotaMap(profiles: fleet.profiles, quotasByServer: fleet.quotasByServer)
        VStack(alignment: .leading, spacing: 0) {
            // Header (matches Electron `popover.js` `.head`)
            HStack(spacing: 6) {
                AgentLoftBrandMark(size: 16)
                Text("Agent Loft")
                    .font(.system(size: 13.5, weight: .semibold))
                if let updated = latestUpdateDate {
                    Text(UsageFormatting.relativeUpdateLabel(updated))
                        .font(.system(size: 10.5))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
                Spacer(minLength: 4)
                Menu {
                    Section("当前状态：\(awake.status.summaryLabel)") {
                        ForEach(AwakeMode.allCases) { mode in
                            Button {
                                awake.setMode(mode)
                            } label: {
                                if awake.prefs.awakeMode == mode {
                                    Label(mode.label, systemImage: "checkmark")
                                } else {
                                    Text(mode.label)
                                }
                            }
                        }
                    }
                    Divider()
                    Button {
                        awake.setKeepAwakeWhenBusy(!awake.prefs.keepAwakeWhenBusy)
                    } label: {
                        if awake.prefs.keepAwakeWhenBusy {
                            Label("本机有会话时防休眠", systemImage: "checkmark")
                        } else {
                            Text("本机有会话时防休眠")
                        }
                    }
                    Divider()
                    Button("打开启动与休眠设置…") {
                        fleet.settingsDestination = SettingsDestination(server: fleet.workspaceServerId ?? "", page: "power")
                        if let onOpenSettings {
                            onOpenSettings()
                        } else {
                            NSApp.activate(ignoringOtherApps: true)
                            openSettings()
                        }
                    }
                } label: {
                    HStack(spacing: 3) {
                        Image(systemName: awake.status.keeping ? "cup.and.saucer.fill" : (awake.status.waiting.isEmpty ? "cup.and.saucer" : "moon.zzz"))
                            .font(.caption2)
                        Text(awake.status.keeping ? (awake.status.reason.isEmpty ? "防休眠" : awake.status.reason) : (awake.status.waiting.isEmpty ? "休眠" : awake.status.waiting))
                            .font(.caption2)
                            .lineLimit(1)
                    }
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(Capsule().fill(awake.status.keeping ? Color.green.opacity(0.18) : (awake.status.waiting.isEmpty ? Color.secondary.opacity(0.12) : Color.orange.opacity(0.16))))
                    .foregroundStyle(awake.status.keeping ? .green : (awake.status.waiting.isEmpty ? .secondary : .orange))
                }
                .menuStyle(.borderlessButton)
                .fixedSize()
                .help("防休眠与休眠计划：\(awake.status.summaryLabel)")

                Button {
                    Task {
                        refreshing = true
                        for profile in fleet.profiles where fleet.statuses[profile.id]?.isConnected != true {
                            await fleet.connectServer(profile)
                        }
                        await refreshUsage(force: true)
                        refreshing = false
                    }
                } label: {
                    Image(systemName: "arrow.clockwise")
                        .font(.system(size: 12))
                        .rotationEffect(.degrees(refreshing ? 360 : 0))
                        .animation(refreshing ? .linear(duration: 0.8).repeatForever(autoreverses: false) : .default, value: refreshing)
                        .frame(width: 22, height: 22)
                }
                .buttonStyle(.plain)
                .help("刷新额度和设备资源")
            }
            .padding(.horizontal, 12)
            .padding(.top, 10)
            .padding(.bottom, 8)

            Divider()

            // Flush-edge scroll area: padding lives INSIDE the ScrollView so the overlay scrollbar hugs the popover edge.
            UsagePanel(maxHeight: 430) {
                VStack(spacing: 8) {
                    if fleet.profiles.isEmpty {
                        Text("尚未连接服务器")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 20)
                    } else {
                        ForEach(fleet.profiles) { profile in
                            serverCard(profile, duplicates: duplicates)
                        }
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 10)
            }

            Divider()

            HStack(spacing: 10) {
                Button("打开主窗口") {
                    if let onOpenServer {
                        onOpenServer(nil)
                    } else {
                        NSApp.activate(ignoringOtherApps: true)
                        NotificationManager.shared.clearAllDelivered()
                        if let win = NSApp.windows.first(where: { $0.canBecomeMain && !($0 is NSPanel) }) {
                            win.makeKeyAndOrderFront(nil)
                        } else {
                            openWindow(id: "main-workspace")
                        }
                    }
                }
                Spacer()
                Button("设置…") {
                    if let onOpenSettings {
                        onOpenSettings()
                    } else {
                        NSApp.activate(ignoringOtherApps: true)
                        openSettings()
                    }
                }
                Button("退出") {
                    NSApp.terminate(nil)
                }
            }
            .font(.system(size: 12))
            .buttonStyle(.borderless)
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
        }
        .frame(width: 344)
        .task { await refreshUsage() }
        .onChange(of: fleet.profiles.count) { _, _ in onPreferredHeightChange?() }
        .onChange(of: fleet.quotasByServer.count) { _, _ in onPreferredHeightChange?() }
        .onChange(of: fleet.metricsByServer.count) { _, _ in onPreferredHeightChange?() }
    }

    private func refreshUsage(force: Bool = false) async {
        await withTaskGroup(of: Void.self) { group in
            for profile in fleet.profiles where fleet.statuses[profile.id]?.isConnected == true {
                group.addTask { await fleet.refreshMetrics(for: profile.id) }
                if force || fleet.quotasByServer[profile.id] == nil {
                    group.addTask { await fleet.refreshQuota(for: profile.id, force: force) }
                }
            }
        }
        onPreferredHeightChange?()
    }

    private func serverCard(_ profile: ServerProfile, duplicates: [String: String]) -> some View {
        let connected = fleet.statuses[profile.id]?.isConnected == true
        let quotas = fleet.quotasByServer[profile.id] ?? []
        let pending = (fleet.pendingInteractionsByServer[profile.id] ?? []).filter { $0.settled == nil }
        let busyCount = fleet.conversations.filter { $0.serverProfileId == profile.id && $0.busy }.count
            + (fleet.channelsByServer[profile.id] ?? []).filter { $0.busy == true }.count

        return VStack(alignment: .leading, spacing: 8) {
            Button {
                if let onOpenServer {
                    onOpenServer(profile.id)
                } else {
                    fleet.switchServer(to: profile.id)
                    NSApp.activate(ignoringOtherApps: true)
                    if let win = NSApp.windows.first(where: { $0.canBecomeMain && !($0 is NSPanel) }) {
                        win.makeKeyAndOrderFront(nil)
                    } else {
                        openWindow(id: "main-workspace")
                    }
                }
            } label: {
                HStack(spacing: 6) {
                    Circle().fill(connected ? Color.green : Color.orange).frame(width: 7, height: 7)
                    Text("\(profile.icon) \(profile.name)")
                        .font(.system(size: 13, weight: .semibold))
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    if busyCount > 0 {
                        Text("\(busyCount) 运行中")
                            .font(.system(size: 10.5, weight: .medium))
                            .foregroundStyle(SidebarPalette.text)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1.5)
                            .background(Capsule().fill(SidebarPalette.text.opacity(0.14)))
                    }
                    if !connected {
                        Text(statusLabel(fleet.statuses[profile.id]))
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                    Image(systemName: "chevron.right")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(.tertiary)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if connected {
                if quotas.isEmpty {
                    Text(fleet.quotaUpdatedAtByServer[profile.id] != nil ? "没有可显示的额度" : "正在读取额度…")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                } else {
                    VStack(alignment: .leading, spacing: 10) {
                        ForEach(quotas) { quota in
                            if let firstServer = duplicates["\(profile.id):\(quota.agent)"] {
                                HStack(spacing: 6) {
                                    EngineBrandIcon(agent: quota.agent, size: 14)
                                    Text("\(quota.label)：和「\(firstServer)」是同一个账号")
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                        .lineLimit(1)
                                }
                            } else {
                                QuotaAgentProgressSection(quota: quota, showUsed: fleet.showUsedQuota)
                            }
                        }
                    }
                }

                // Compact per-server resource footer at the bottom of the server card (hover/click opens full breakdown)
                if fleet.canMonitor(profile.id), let metrics = fleet.metricsByServer[profile.id] {
                    ServerCompactMetricsFooter(
                        metrics: metrics,
                        serverName: "\(profile.icon) \(profile.name)",
                        updatedAt: fleet.metricsUpdatedAtByServer[profile.id]
                    )
                }

                if !pending.isEmpty {
                    VStack(alignment: .leading, spacing: 4) {
                        ForEach(pending.prefix(3)) { ix in
                            HStack(spacing: 6) {
                                Button {
                                    if ix.spec.kind == "approval" {
                                        MenuBarStatusController.shared.showApprovalPopover(activateApp: false)
                                    } else if let onOpenServer {
                                        onOpenServer(profile.id)
                                    }
                                } label: {
                                    HStack(spacing: 6) {
                                        Circle().fill(Color.orange).frame(width: 6, height: 6)
                                        Text(ix.spec.title)
                                            .font(.caption)
                                            .lineLimit(1)
                                        Spacer(minLength: 4)
                                    }
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .help("查看并处理授权详情")

                                if ix.spec.kind == "approval" {
                                    Button {
                                        Task { await fleet.submitApproval(serverProfileId: profile.id, ids: [ix.id], decision: "allow-once") }
                                    } label: {
                                        Image(systemName: "checkmark")
                                            .font(.system(size: 10, weight: .bold))
                                            .foregroundStyle(ApprovalPalette.ok)
                                            .frame(width: 20, height: 20)
                                            .background(ApprovalPalette.ok.opacity(0.14), in: Circle())
                                    }
                                    .buttonStyle(.plain)
                                    .help("允许一次")

                                    Button {
                                        Task { await fleet.submitApproval(serverProfileId: profile.id, ids: [ix.id], decision: "deny") }
                                    } label: {
                                        Image(systemName: "xmark")
                                            .font(.system(size: 10, weight: .bold))
                                            .foregroundStyle(ApprovalPalette.danger)
                                            .frame(width: 20, height: 20)
                                            .background(ApprovalPalette.danger.opacity(0.14), in: Circle())
                                    }
                                    .buttonStyle(.plain)
                                    .help("拒绝")
                                }
                            }
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(Color.orange.opacity(0.10), in: RoundedRectangle(cornerRadius: 6))
                        }
                        if pending.count > 3 {
                            Button {
                                MenuBarStatusController.shared.showApprovalPopover(activateApp: false)
                            } label: {
                                Text("查看全部 \(pending.count) 项待授权…")
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
            }
        }
        .padding(10)
        .background(Color.primary.opacity(0.05), in: RoundedRectangle(cornerRadius: 12))
        .overlay(
            RoundedRectangle(cornerRadius: 12)
                .strokeBorder(Color.primary.opacity(0.07), lineWidth: 0.5)
        )
    }

    private func statusLabel(_ status: ServerConnectionStatus?) -> String {
        switch status {
        case .connected(let kind, let ms): return "\(kind.displayLabel) · \(ms)ms"
        case .probing: return "选路中"
        case .connecting: return "连接中"
        case .setupRequired: return "需设密码"
        case .serverUpgradeRequired: return "需升级服务端"
        case .authRequired: return "需登录"
        case .gatewayAuthRequired: return "需网关认证"
        case .error: return "不可达"
        case .offline, .none: return "离线"
        }
    }
}

struct DeviceSettings: View {
    @Bindable var fleet: FleetStore
    let page: String
    @ViewState private var editing: ServerProfile? = nil
    @ViewState private var adding = false
    @ViewState private var removing: ServerProfile? = nil
    @ViewState private var upgrading: ServerProfile? = nil
    @ViewState private var confirmUninstallLocal = false
    @ViewState private var showSettingsLocalSetup = false
    @ViewState private var showSettingsLegacyImport = false
    @ViewState private var syncing: String? = nil
    @ViewState private var syncResult: String? = nil
    @ViewState private var syncFailure = false

    var body: some View {
        Group {
            switch page {
            case "local-service": localServerSettingsTab
            case "power": PowerSettingsView(fleet: fleet)
            case "apple": AppleAppsSettingsView()
            case "resources": ResourcesAndCacheTab(fleet: fleet)
            case "about": AboutAndUpdatesTab()
            default: serverList
            }
        }
        .settingsSaving(syncing != nil || fleet.localServerAction != nil && page == "local-service")
        .sheet(isPresented: $adding, onDismiss: { editing = nil }) { AddServerSheet(fleet: fleet, editingProfile: editing) }
        .sheet(item: $upgrading) { profile in LegacyServerUpgradeSheet(fleet: fleet, profile: profile) }
        .alert("移除服务器「\(removing?.name ?? "")」？", isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } }), presenting: removing) { profile in
            Button("取消", role: .cancel) {}
            Button("移除", role: .destructive) { Task { await fleet.removeServer(profile) } }
        } message: { _ in Text("将清除本机上的登录信息和缓存，服务器数据不受影响。") }
        .sheet(isPresented: $showSettingsLocalSetup) { LocalServerSetupSheet(fleet: fleet) }
        .sheet(isPresented: $showSettingsLegacyImport) { LegacyDesktopImportSheet(fleet: fleet) }
        .alert("卸载本机后台服务？", isPresented: $confirmUninstallLocal) {
            Button("取消", role: .cancel) {}
            Button("卸载服务", role: .destructive) { Task { await fleet.uninstallLocalServer() } }
        } message: { Text("将停止服务并移除 LaunchAgent 开机自启配置；~/.agent-loft 中的数据与对话记录不会被删除。") }
    }

    private var serverList: some View {
            VStack(spacing: 0) {
                HStack(spacing: 8) {
                    Button {
                        editing = nil
                        adding = true
                    } label: {
                        Label("添加服务器", systemImage: "plus")
                    }
                    .controlSize(.small)

                    if let plan = fleet.legacyImportPlan, plan.hasImportableServers {
                        Button {
                            showSettingsLegacyImport = true
                        } label: {
                            Label("从旧版桌面端导入 (\(plan.importableCandidates.count))", systemImage: "square.and.arrow.down")
                        }
                        .controlSize(.small)
                        .buttonStyle(.borderedProminent)
                    } else {
                        Button {
                            fleet.refreshLegacyImportPlan()
                            showSettingsLegacyImport = true
                        } label: {
                            Label("检测旧版配置", systemImage: "arrow.triangle.2.circlepath")
                        }
                        .controlSize(.small)
                    }
                    Spacer()
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)

                Divider()

                List {
                    ForEach(fleet.profiles) { profile in
                        HStack {
                            Circle()
                                .fill(serverDotColor(fleet.statuses[profile.id]))
                                .frame(width: 7, height: 7)
                            VStack(alignment: .leading, spacing: 2) {
                                HStack(spacing: 6) {
                                    Text("\(profile.icon) \(profile.name)").fontWeight(.medium)
                                    if let badge = serverStatusBadge(fleet.statuses[profile.id]) {
                                        Text(badge.text)
                                            .font(.caption2)
                                            .foregroundStyle(badge.color)
                                            .lineLimit(1)
                                    }
                                }
                                Text(profile.endpoints.map { "\($0.kind.displayLabel): \($0.url.absoluteString)" }.joined(separator: " · "))
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                            }
                            Spacer()
                            if case .setupRequired = fleet.statuses[profile.id] {
                                Button("设密码") {
                                    showSettingsLocalSetup = true
                                }
                                .controlSize(.small)
                                .buttonStyle(.borderedProminent)
                            } else if case .serverUpgradeRequired = fleet.statuses[profile.id] {
                                Button("升级服务端") {
                                    upgrading = profile
                                }
                                .controlSize(.small)
                                .buttonStyle(.borderedProminent)
                            } else if case .gatewayAuthRequired(let url) = fleet.statuses[profile.id] {
                                Button("网关登录") {
                                    Task { await fleet.launchGatewayAuth(for: profile, url: url) }
                                }
                                .controlSize(.small)
                                .buttonStyle(.borderedProminent)
                            } else {
                                Button("编辑/重登") {
                                    editing = profile
                                    adding = true
                                }
                                .controlSize(.small)
                            }
                            Button(syncing == profile.id ? "同步中…" : "同步目录") {
                                syncing = profile.id; syncResult = nil
                                Task {
                                    defer { syncing = nil }
                                    do {
                                        let count = try await fleet.syncDirectoryFromServer(profileId: profile.id)
                                        syncFailure = false
                                        syncResult = "\(profile.name) · " + (count == 0 ? "没有新增服务器" : "已添加 \(count) 台服务器")
                                    } catch { syncFailure = true; syncResult = error.localizedDescription }
                                }
                            }
                            .controlSize(.small).disabled(syncing != nil || fleet.statuses[profile.id]?.isConnected != true)
                            Button(role: .destructive) {
                                removing = profile
                            } label: {
                                Image(systemName: "trash")
                            }
                            .buttonStyle(.borderless).accessibilityLabel("移除服务器「\(profile.name)」")
                        }
                    }
                }.disabled(syncing != nil)
                if let syncResult {
                    Text(syncResult).font(.callout).foregroundStyle(syncFailure ? Color.red : Color.secondary)
                        .textSelection(.enabled).padding(10)
                }
            }
    }

    private func serverDotColor(_ status: ServerConnectionStatus?) -> Color {
        switch status {
        case .connected: return .green
        case .probing, .connecting, .setupRequired, .serverUpgradeRequired: return .orange
        case .authRequired, .gatewayAuthRequired: return .yellow
        case .error: return .red
        case .offline, .none: return .secondary
        }
    }

    private func serverStatusBadge(_ status: ServerConnectionStatus?) -> (text: String, color: Color)? {
        switch status {
        case .connected(let kind, let latencyMs):
            return ("\(kind.displayLabel) · \(latencyMs)ms", .secondary)
        case .probing:
            return ("探测中…", .orange)
        case .connecting(let kind):
            return ("正在连接（\(kind.displayLabel)）…", .orange)
        case .authRequired:
            return ("需要重新登录", .orange)
        case .gatewayAuthRequired:
            return ("需要网关登录", .orange)
        case .setupRequired:
            return ("等待初始化密码", .orange)
        case .serverUpgradeRequired:
            return ("服务端需升级", .orange)
        case .error(let msg):
            return (msg, .red)
        case .offline:
            return ("离线", .secondary)
        case .none:
            return nil
        }
    }

    private var localServerSettingsTab: some View {
        Form {
            Section("本机服务端（agent-loft）") {
                if let snap = fleet.localServerSnapshot {
                    HStack(spacing: 10) {
                        Circle()
                            .fill(snap.running ? Color.green : (snap.launchAgentInstalled ? Color.orange : Color.secondary))
                            .frame(width: 9, height: 9)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(localStatusTitle(snap))
                                .fontWeight(.medium)
                            Text(snap.url.absoluteString)
                                .font(.caption.monospaced())
                                .foregroundStyle(.secondary)
                        }
                        Spacer()
                        if let action = fleet.localServerAction {
                            HStack(spacing: 6) {
                                ProgressView().controlSize(.small)
                                Text(action.displayLabel)
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                        } else if !snap.launchAgentInstalled && !snap.running {
                            Button("一键安装") {
                                Task { await fleet.installLocalServer() }
                            }
                            .buttonStyle(.borderedProminent)
                        } else if snap.needsSetup {
                            Button("设置密码") {
                                showSettingsLocalSetup = true
                            }
                            .buttonStyle(.borderedProminent)
                        }
                    }

                    LabeledContent("数据目录", value: snap.homeDir)

                    if snap.launchAgentInstalled {
                        Toggle("随桌面端启停", isOn: Binding(
                            get: { snap.runWithDesktopOnly },
                            set: { fleet.setLocalRunWithDesktopOnly($0) }
                        ))
                        .disabled(fleet.localServerAction != nil)
                    }

                    HStack(spacing: 8) {
                        if snap.launchAgentInstalled {
                            Button(snap.running ? "重启服务" : "启动服务") {
                                Task { await fleet.restartLocalServer() }
                            }
                            .buttonStyle(.borderedProminent)
                            .disabled(fleet.localServerAction != nil)

                            if snap.running {
                                Button("停止") {
                                    Task { await fleet.stopLocalServer() }
                                }
                                .disabled(fleet.localServerAction != nil)
                            }

                            Button("卸载服务", role: .destructive) {
                                confirmUninstallLocal = true
                            }
                            .disabled(fleet.localServerAction != nil)
                        } else if snap.running {
                            Button("注册为后台服务") {
                                Task { await fleet.installLocalServer() }
                            }
                            .disabled(fleet.localServerAction != nil)
                        }

                        Button("打开日志") {
                            LocalServerManager.openLogsFolder()
                        }
                        Spacer()
                        Button {
                            Task { await fleet.refreshLocalServerStatus() }
                        } label: {
                            Image(systemName: "arrow.clockwise")
                        }
                        .buttonStyle(.borderless)
                        .disabled(fleet.localServerAction != nil)
                    }
                } else {
                    Button("检测本机服务端") {
                        Task { await fleet.refreshLocalServerStatus() }
                    }
                }

                if let err = fleet.localServerError {
                    Text(err)
                        .font(.caption)
                        .foregroundStyle(.red)
                }
            }

            if let snap = fleet.localServerSnapshot, snap.running, !snap.needsSetup {
                Section("本机 Agent 环境") {
                    if fleet.loadingLocalAgentHealth {
                        HStack(spacing: 8) {
                            ProgressView().controlSize(.small)
                            Text("正在检测 Claude Code / Codex…")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    } else if fleet.localAgentHealth.isEmpty {
                        HStack {
                            Text(fleet.localAgentHealthError ?? "检测本机 Claude Code / Codex 登录状态")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                            Spacer()
                            Button("检测") {
                                Task { await fleet.refreshLocalAgentHealth(refresh: true) }
                            }
                            .controlSize(.small)
                        }
                    } else {
                        ForEach(fleet.localAgentHealth.filter { $0.id == "claude" || $0.id == "codex" || $0.enabled }) { item in
                            AgentHealthRowView(item: item) {
                                fleet.openLocalAgentLogin(agentId: item.id)
                            }
                        }
                        HStack {
                            Spacer()
                            Button("重新检测") {
                                Task { await fleet.refreshLocalAgentHealth(refresh: true) }
                            }
                            .controlSize(.small)
                        }
                    }
                }
            }
        }
        .formStyle(.grouped)
        .task { await fleet.refreshLocalServerStatus() }
    }

    private func localStatusTitle(_ snap: LocalServerSnapshot) -> String {
        let mode = snap.runWithDesktopOnly ? "随桌面端运行" : "开机自动运行"
        if snap.running {
            if snap.needsSetup { return "运行中 · 待设置密码" }
            return snap.launchAgentInstalled ? "运行中 · \(mode)" : "运行中（手动启动）"
        }
        if snap.launchAgentInstalled {
            return "已停止 · \(mode)"
        }
        return "未安装"
    }
}

private struct ResourcesAndCacheTab: View {
    @Bindable var fleet: FleetStore
    @ViewState private var metrics: AppResourceMetrics? = nil
    @ViewState private var actionMessage: String = ""

    private var quotaScopes: [(id: String, label: String, quotasList: [[AgentQuotaDTO]])] {
        var rows: [(String, String, [[AgentQuotaDTO]])] = [
            ("*", "全部（最高）", fleet.profiles.compactMap { fleet.quotasByServer[$0.id] })
        ]
        for profile in fleet.profiles {
            rows.append((profile.id, "\(profile.icon) \(profile.name)", [fleet.quotasByServer[profile.id] ?? []]))
        }
        return rows
    }

    private let metricDefinitions: [(id: String, label: String)] = [
        ("cpu", "CPU"),
        ("mem", "内存"),
        ("disk", "磁盘")
    ]

    var body: some View {
        Form {
            Section("菜单栏与侧边栏显示") {
                LabeledContent("额度显示方式") {
                    UsageModePicker(fleet: fleet)
                }

                LabeledContent("顶部菜单栏图标") {
                    HStack(spacing: 8) {
                        Picker("", selection: Binding(
                            get: { fleet.menuBarUseCustomSelection },
                            set: { custom in
                                if custom {
                                    if !fleet.menuBarUseCustomSelection {
                                        fleet.menuBarUseCustomSelection = true
                                    }
                                } else {
                                    fleet.resetMenuBarSelectionToAuto()
                                }
                            }
                        )) {
                            Text("跟随当前服").tag(false)
                            Text("自定义多服").tag(true)
                        }
                        .labelsHidden()
                        .pickerStyle(.segmented)
                        .controlSize(.small)
                        .frame(width: 176)

                        Text("\(fleet.menuBarRingItems.count) 个图标")
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(.secondary)
                    }
                }

                Text("每个图标独立显示在顶部菜单栏，按住 ⌘ 可自由拖动排序并自动记住位置；悬停即可查看详情浮窗。")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }

            Section("菜单栏订阅额度") {
                ForEach(quotaScopes, id: \.id) { scope in
                    let choices = UsageRing.quotaChoices(from: scope.quotasList)
                    VStack(alignment: .leading, spacing: 6) {
                        Text(scope.label)
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.secondary)
                        FlowChipsLayout(spacing: 6) {
                            ForEach(choices) { choice in
                                let fullKey = "\(scope.id):\(choice.key)"
                                let selected = fleet.menuBarUseCustomSelection && fleet.menuBarQuotaItems.contains(fullKey)
                                Toggle(isOn: Binding(
                                    get: { selected },
                                    set: { _ in fleet.toggleMenuBarQuotaItem(fullKey) }
                                )) {
                                    HStack(spacing: 4) {
                                        EngineBrandIcon(agent: choice.agent, size: 12)
                                        Text(choice.label).font(.caption)
                                    }
                                }
                                .toggleStyle(.button)
                                .controlSize(.small)
                            }
                        }
                    }
                    .padding(.vertical, 2)
                }
            }

            Section("菜单栏服务器资源") {
                LabeledContent("采样间隔") {
                    HStack(spacing: 8) {
                        Stepper(value: Binding(
                            get: { fleet.metricsRefreshSec },
                            set: { fleet.metricsRefreshSec = $0 }
                        ), in: 3...300, step: 5) {
                            Text("\(fleet.metricsRefreshSec) 秒")
                                .monospacedDigit()
                                .frame(minWidth: 46, alignment: .trailing)
                        }
                    }
                }
                if fleet.profiles.isEmpty {
                    Text("连接服务器后可勾选 CPU / 内存 / 磁盘图标")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                } else {
                    ForEach(fleet.profiles) { profile in
                        let connected = fleet.statuses[profile.id]?.isConnected == true
                        let canMon = fleet.canMonitor(profile.id)
                        let reason: String? = !connected ? "离线" : (canMon ? nil : "需管理员")
                        HStack(spacing: 8) {
                            Text("\(profile.icon) \(profile.name)")
                                .font(.callout)
                                .lineLimit(1)
                            if let reason {
                                Text(reason)
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                                    .padding(.horizontal, 5)
                                    .padding(.vertical, 1)
                                    .background(Capsule().fill(Color.secondary.opacity(0.14)))
                            }
                            Spacer()
                            HStack(spacing: 6) {
                                ForEach(metricDefinitions, id: \.id) { m in
                                    let fullKey = "\(profile.id):\(m.id)"
                                    let selected = fleet.menuBarUseCustomSelection && fleet.menuBarMetricItems.contains(fullKey)
                                    Toggle(m.label, isOn: Binding(
                                        get: { selected },
                                        set: { _ in fleet.toggleMenuBarMetricItem(fullKey) }
                                    ))
                                    .toggleStyle(.button)
                                    .controlSize(.small)
                                    .disabled(reason != nil && !selected)
                                }
                            }
                        }
                    }
                }
            }

            Section("实时进程资源（Apple Silicon arm64 · 零浏览器内核）") {
                if let m = metrics {
                    LabeledContent("常驻内存 (RSS)", value: String(format: "%.1f MB", m.residentMemoryMB))
                    LabeledContent("进程线程数", value: "\(m.threadCount)")
                    LabeledContent("内存中缓存会话", value: "\(fleet.messagesByConv.count) 个私聊 · \(fleet.channelMessagesById.count) 个群话题")
                    LabeledContent("SQLite 离线缓存", value: formatBytes(m.sqliteCacheBytes))
                    LabeledContent("附件暂存目录", value: formatBytes(m.stagingBytes))
                } else {
                    ProgressView().controlSize(.small)
                }
            }

            Section("内存与缓存维护") {
                HStack(spacing: 10) {
                    Button("释放非活跃会话内存") {
                        let freed = fleet.trimMemoryForBackgroundWindow()
                        actionMessage = "已释放 \(freed) 个非活跃会话缓存（仍保存在 SQLite）"
                        refresh()
                    }
                    Button("清理孤立暂存附件") {
                        Task {
                            let removed = await fleet.cleanOrphanStagingFiles()
                            actionMessage = "已清理 \(removed) 个孤立暂存文件"
                            refresh()
                        }
                    }
                    Button("刷新采样") { refresh() }
                }
                if !actionMessage.isEmpty {
                    Text(actionMessage).font(.caption).foregroundStyle(.secondary)
                }
            }
        }
        .formStyle(.grouped)
        .onAppear { refresh() }
    }

    private func refresh() {
        metrics = fleet.sampleResourceMetrics()
    }

    private func formatBytes(_ bytes: Int64) -> String {
        ByteCountFormatter.string(fromByteCount: bytes, countStyle: .file)
    }
}

private struct AboutAndUpdatesTab: View {
    @ViewState private var checkingUpdate: Bool = false
    @ViewState private var installingUpdate: Bool = false
    @ViewState private var updateStatus: String = ""
    @ViewState private var availableUpdate: ReleaseUpdateInfo? = nil

    private var currentVersion: String {
        Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "0.1.12"
    }

    var body: some View {
        Form {
            Section("应用") {
                LabeledContent("版本", value: "\(currentVersion)（Apple Silicon arm64）")
                LabeledContent("架构", value: "纯原生 SwiftUI / AppKit · 零浏览器内核")
            }

            Section("更新（支持无开发者账号 App 内一键原地更新）") {
                HStack {
                    Button(checkingUpdate ? "检查中…" : "检查更新") {
                        Task { await checkNow() }
                    }
                    .disabled(checkingUpdate || installingUpdate)
                    if !updateStatus.isEmpty {
                        Text(updateStatus).font(.caption).foregroundStyle(.secondary)
                    }
                }

                if let update = availableUpdate {
                    VStack(alignment: .leading, spacing: 6) {
                        Text("发现新版本 v\(update.version)").font(.callout.weight(.semibold))
                        if !update.notes.isEmpty {
                            Text(update.notes).font(.caption).foregroundStyle(.secondary).lineLimit(4)
                        }
                        HStack {
                            if update.zipURL != nil {
                                Button(installingUpdate ? "更新中…" : "一键下载并原地更新") {
                                    Task { await installInPlace(update) }
                                }
                                .buttonStyle(.borderedProminent)
                                .controlSize(.small)
                                .disabled(installingUpdate)
                            }
                            if let dmg = update.dmgURL {
                                Button("下载 DMG") { NSWorkspace.shared.open(dmg) }
                                    .controlSize(.small)
                                    .disabled(installingUpdate)
                            }
                            Button("查看发布页") { NSWorkspace.shared.open(update.htmlURL) }
                                .controlSize(.small)
                        }
                    }
                }
            }
        }
        .formStyle(.grouped)
        .settingsSaving(installingUpdate)
    }

    private func installInPlace(_ update: ReleaseUpdateInfo) async {
        installingUpdate = true
        defer { installingUpdate = false }
        do {
            try await AppSelfUpdater.downloadAndInstall(update: update) { progress in
                updateStatus = progress
            }
        } catch {
            updateStatus = "自动更新失败：\(error.localizedDescription)"
        }
    }

    private func checkNow() async {
        checkingUpdate = true
        updateStatus = ""
        defer { checkingUpdate = false }
        do {
            if let info = try await ReleaseUpdater.checkLatest(currentVersion: currentVersion) {
                availableUpdate = info
                updateStatus = "可升级至 v\(info.version)"
            } else {
                availableUpdate = nil
                updateStatus = "已是最新版本"
            }
        } catch {
            updateStatus = "检查失败：\(error.localizedDescription)"
        }
    }
}

private struct FlowChipsLayout: Layout {
    var spacing: CGFloat = 6

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let maxWidth = proposal.width ?? 480
        var x: CGFloat = 0
        var y: CGFloat = 0
        var rowHeight: CGFloat = 0
        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if x > 0 && x + size.width > maxWidth {
                x = 0
                y += rowHeight + spacing
                rowHeight = 0
            }
            rowHeight = max(rowHeight, size.height)
            x += size.width + spacing
        }
        return CGSize(width: maxWidth, height: y + rowHeight)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var x = bounds.minX
        var y = bounds.minY
        var rowHeight: CGFloat = 0
        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if x > bounds.minX && x + size.width > bounds.maxX {
                x = bounds.minX
                y += rowHeight + spacing
                rowHeight = 0
            }
            subview.place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(size))
            rowHeight = max(rowHeight, size.height)
            x += size.width + spacing
        }
    }
}
