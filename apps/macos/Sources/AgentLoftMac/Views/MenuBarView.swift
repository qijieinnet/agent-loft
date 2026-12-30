import AppKit
import LoftKit
import SwiftUI

struct MenuBarView: View {
    @Bindable var fleet: FleetStore
    @Environment(\.openWindow) private var openWindow
    private var awake: AwakeManager { AwakeManager.shared }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Label("Agent Loft", systemImage: "sparkles")
                    .font(.headline)
                Spacer()
                Button {
                    awake.toggle()
                } label: {
                    HStack(spacing: 3) {
                        Image(systemName: awake.isEnabled ? "cup.and.saucer.fill" : "cup.and.saucer")
                            .font(.caption2)
                        Text(awake.isEnabled ? "防休眠" : "休眠默认")
                            .font(.caption2)
                    }
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(Capsule().fill(awake.isEnabled ? Color.green.opacity(0.2) : Color.secondary.opacity(0.12)))
                    .foregroundStyle(awake.isEnabled ? .green : .secondary)
                }
                .buttonStyle(.plain)
                .help("开启后阻止 macOS 空闲休眠，保障后台长任务持续运行")
                if fleet.totalPendingApprovals > 0 {
                    Text("\(fleet.totalPendingApprovals) 待审批")
                        .font(.caption2.weight(.semibold))
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(Capsule().fill(Color.orange.opacity(0.2)))
                        .foregroundStyle(.orange)
                }
                Text("\(fleet.connectedCount)/\(fleet.profiles.count)")
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(.secondary)
            }

            Divider()

            ForEach(fleet.profiles) { profile in
                VStack(alignment: .leading, spacing: 6) {
                    HStack(spacing: 8) {
                        Circle()
                            .fill(fleet.statuses[profile.id]?.isConnected == true ? Color.green : Color.orange)
                            .frame(width: 7, height: 7)
                        Text("\(profile.icon) \(profile.name)")
                            .font(.callout.weight(.medium))
                        Spacer()
                        if let resolved = fleet.resolvedEndpoints[profile.id] {
                            Text("\(resolved.endpoint.kind.displayLabel) · \(resolved.latencyMs)ms")
                                .font(.caption2.monospacedDigit())
                                .foregroundStyle(.secondary)
                        } else {
                            Text(statusLabel(fleet.statuses[profile.id]))
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                        }
                    }

                    if let quotas = fleet.quotasByServer[profile.id], !quotas.isEmpty {
                        ForEach(quotas) { quota in
                            VStack(alignment: .leading, spacing: 3) {
                                HStack {
                                    Text(quota.label).font(.caption2.weight(.medium))
                                    Spacer()
                                    if let summary = quota.summary {
                                        Text(summary).font(.caption2).foregroundStyle(.secondary)
                                    }
                                }
                                if let windows = quota.windows {
                                    ForEach(windows.prefix(2)) { win in
                                        ProgressView(value: win.displayPercentUsed, total: 100)
                                            .progressViewStyle(.linear)
                                            .tint(win.displayPercentUsed > 85 ? .red : .accentColor)
                                    }
                                }
                            }
                            .padding(.leading, 14)
                        }
                    }
                }
            }

            Divider()

            HStack {
                Button("打开主窗口") {
                    NSApp.activate(ignoringOtherApps: true)
                    NotificationManager.shared.clearAllDelivered()
                    if let win = NSApp.windows.first(where: { $0.canBecomeMain }) {
                        win.makeKeyAndOrderFront(nil)
                    } else {
                        openWindow(id: "Agent Loft")
                    }
                }
                Spacer()
                Button("刷新") {
                    Task {
                        await fleet.reconnectAll()
                        await fleet.refreshAllQuotas()
                    }
                }
                Button("退出") {
                    NSApp.terminate(nil)
                }
            }
            .buttonStyle(.borderless)
        }
        .padding(12)
        .frame(width: 300)
        .task {
            await fleet.refreshAllQuotas()
        }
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

struct SettingsView: View {
    @Bindable var fleet: FleetStore
    @ViewState private var confirmUninstallLocal = false
    @ViewState private var showSettingsLocalSetup = false
    @ViewState private var showSettingsLegacyImport = false

    var body: some View {
        TabView {
            VStack(spacing: 0) {
                HStack(spacing: 8) {
                    Button {
                        fleet.editingServerProfile = nil
                        fleet.showAddServerSheet = true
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
                                Text("\(profile.icon) \(profile.name)").fontWeight(.medium)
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
                                    fleet.pendingServerUpgradeProfile = profile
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
                                    fleet.editingServerProfile = profile
                                    fleet.showAddServerSheet = true
                                }
                                .controlSize(.small)
                            }
                            Button("同步目录") {
                                Task { _ = await fleet.syncDirectoryFromServer(profileId: profile.id) }
                            }
                            .controlSize(.small)
                            Button(role: .destructive) {
                                Task { await fleet.removeServer(profile) }
                            } label: {
                                Image(systemName: "trash")
                            }
                            .buttonStyle(.borderless)
                        }
                    }
                }
            }
            .tabItem { Label("服务器", systemImage: "server.rack") }

            localServerSettingsTab
                .tabItem { Label("本机服务", systemImage: "desktopcomputer") }

            List {
                ForEach(fleet.profiles) { profile in
                    Section("\(profile.icon) \(profile.name)") {
                        let devices = fleet.devicesByServer[profile.id] ?? []
                        if devices.isEmpty {
                            Button("加载已登录设备") {
                                Task { await fleet.refreshDevices(for: profile.id) }
                            }
                            .buttonStyle(.borderless)
                        } else {
                            ForEach(devices) { dev in
                                HStack {
                                    VStack(alignment: .leading, spacing: 2) {
                                        HStack(spacing: 6) {
                                            Text(dev.deviceName).fontWeight(.medium)
                                            if dev.current == true {
                                                Text("当前设备")
                                                    .font(.caption2)
                                                    .padding(.horizontal, 5)
                                                    .padding(.vertical, 1)
                                                    .background(Capsule().fill(Color.green.opacity(0.18)))
                                                    .foregroundStyle(.green)
                                            }
                                        }
                                        Text("\(dev.platform) · \(dev.ip ?? "")")
                                            .font(.caption2)
                                            .foregroundStyle(.secondary)
                                    }
                                    Spacer()
                                    if dev.current != true {
                                        Button("下线") {
                                            Task { await fleet.revokeDevice(profileId: profile.id, deviceId: dev.id) }
                                        }
                                        .controlSize(.small)
                                    }
                                }
                            }
                        }
                    }
                }
            }
            .tabItem { Label("设备", systemImage: "laptopcomputer") }

            ResourcesAndCacheTab(fleet: fleet)
                .tabItem { Label("资源与缓存", systemImage: "gauge.with.dots.needle.33percent") }

            AboutAndUpdatesTab()
                .tabItem { Label("关于与更新", systemImage: "info.circle") }
        }
        .frame(width: 620, height: 450)
        .sheet(isPresented: $showSettingsLocalSetup) {
            LocalServerSetupSheet(fleet: fleet)
        }
        .sheet(isPresented: $showSettingsLegacyImport) {
            LegacyDesktopImportSheet(fleet: fleet)
        }
        .alert("卸载本机后台服务？", isPresented: $confirmUninstallLocal) {
            Button("取消", role: .cancel) {}
            Button("卸载服务", role: .destructive) {
                Task { await fleet.uninstallLocalServer() }
            }
        } message: {
            Text("将停止服务并移除 LaunchAgent 开机自启配置；~/.agent-loft 中的数据与对话记录不会被删除。")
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
        .task {
            await fleet.refreshLocalServerStatus()
        }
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

    var body: some View {
        Form {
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
    @ViewState private var launchAtLogin: Bool = LaunchAtLoginManager.isEnabled
    @ViewState private var checkingUpdate: Bool = false
    @ViewState private var installingUpdate: Bool = false
    @ViewState private var updateStatus: String = ""
    @ViewState private var availableUpdate: ReleaseUpdateInfo? = nil

    private var currentVersion: String {
        Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "0.1.3"
    }

    var body: some View {
        Form {
            Section("应用") {
                LabeledContent("版本", value: "\(currentVersion)（Apple Silicon arm64）")
                LabeledContent("架构", value: "纯原生 SwiftUI / AppKit · 零浏览器内核")
                Toggle("开机自动启动", isOn: $launchAtLogin)
                    .onChange(of: launchAtLogin) { _, next in
                        if !LaunchAtLoginManager.setEnabled(next) {
                            launchAtLogin = LaunchAtLoginManager.isEnabled
                        }
                    }
                Toggle("保持唤醒（防止 macOS 空闲休眠）", isOn: Binding(
                    get: { AwakeManager.shared.isEnabled },
                    set: { AwakeManager.shared.setEnabled($0) }
                ))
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
