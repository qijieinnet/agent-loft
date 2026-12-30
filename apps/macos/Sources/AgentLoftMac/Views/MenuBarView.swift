import AppKit
import LoftKit
import SwiftUI

struct MenuBarView: View {
    @Bindable var fleet: FleetStore
    @Environment(\.openWindow) private var openWindow

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Label("Agent Loft", systemImage: "sparkles")
                    .font(.headline)
                Spacer()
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
        case .authRequired: return "需登录"
        case .gatewayAuthRequired: return "需网关认证"
        case .error: return "不可达"
        case .offline, .none: return "离线"
        }
    }
}

struct SettingsView: View {
    @Bindable var fleet: FleetStore

    var body: some View {
        TabView {
            List {
                ForEach(fleet.profiles) { profile in
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("\(profile.icon) \(profile.name)").fontWeight(.medium)
                            Text(profile.endpoints.map { "\($0.kind.displayLabel): \($0.url.absoluteString)" }.joined(separator: " · "))
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                        }
                        Spacer()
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
            .tabItem { Label("服务器", systemImage: "server.rack") }

            Form {
                if let snap = fleet.localServerSnapshot {
                    LabeledContent("运行状态", value: snap.running ? "运行中" : "未运行")
                    LabeledContent("本地地址", value: snap.url.absoluteString)
                    LabeledContent("数据目录", value: snap.homeDir)
                    LabeledContent("LaunchAgent", value: snap.launchAgentInstalled ? "已安装开机自启" : "未安装")
                    HStack(spacing: 10) {
                        Button("重启本机服务") {
                            Task { await fleet.restartLocalServer() }
                        }
                        .buttonStyle(.borderedProminent)
                        Button("停止服务") {
                            Task { await fleet.stopLocalServer() }
                        }
                        Button("打开日志目录") {
                            LocalServerManager.openLogsFolder()
                        }
                    }
                } else {
                    Button("检测本机服务端") {
                        Task { await fleet.refreshLocalServerStatus() }
                    }
                }
            }
            .formStyle(.grouped)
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

            VStack(spacing: 8) {
                Label("纯原生 macOS 14+ 客户端（Apple Silicon）", systemImage: "macwindow")
                    .font(.headline)
                Text("零浏览器内核 · Apple Silicon (arm64) 专版 · 原生 URLSession / NWPathMonitor / SQLite3 / Swift Charts")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .tabItem { Label("关于", systemImage: "info.circle") }
        }
        .frame(width: 540, height: 360)
    }
}
