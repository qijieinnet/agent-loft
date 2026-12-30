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
                Text("\(fleet.connectedCount)/\(fleet.profiles.count) 在线")
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(.secondary)
            }

            Divider()

            ForEach(fleet.profiles) { profile in
                HStack(spacing: 8) {
                    Circle()
                        .fill(fleet.statuses[profile.id]?.isConnected == true ? Color.green : Color.orange)
                        .frame(width: 7, height: 7)
                    Text("\(profile.icon) \(profile.name)")
                        .font(.callout)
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
            }

            Divider()

            HStack {
                Button("打开主窗口") {
                    NSApp.activate(ignoringOtherApps: true)
                    if let win = NSApp.windows.first(where: { $0.canBecomeMain }) {
                        win.makeKeyAndOrderFront(nil)
                    } else {
                        openWindow(id: "Agent Loft")
                    }
                }
                Spacer()
                Button("重连") {
                    Task { await fleet.reconnectAll() }
                }
                Button("退出") {
                    NSApp.terminate(nil)
                }
            }
            .buttonStyle(.borderless)
        }
        .padding(12)
        .frame(width: 280)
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

            VStack(spacing: 8) {
                Label("纯原生 macOS 14+ 客户端", systemImage: "macwindow")
                    .font(.headline)
                Text("零浏览器内核 · 原生 URLSession / NWPathMonitor / SQLite3")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .tabItem { Label("关于", systemImage: "info.circle") }
        }
        .frame(width: 520, height: 340)
    }
}
