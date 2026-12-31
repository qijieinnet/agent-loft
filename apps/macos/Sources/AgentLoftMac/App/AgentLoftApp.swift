import AppKit
import LoftKit
import SwiftUI

/// CommandLineTools-compatible DynamicProperty wrapper delegating directly to `SwiftUI.State<Value>`
/// (avoids macOS 27 SDK's Xcode-only `SwiftUIMacros` plugin while preserving identical SwiftUI state semantics).
@propertyWrapper
struct ViewState<Value>: DynamicProperty {
    private var storage: SwiftUI.State<Value>

    init(wrappedValue: Value) {
        self.storage = SwiftUI.State(initialValue: wrappedValue)
    }

    var wrappedValue: Value {
        get { storage.wrappedValue }
        nonmutating set { storage.wrappedValue = newValue }
    }

    var projectedValue: Binding<Value> {
        storage.projectedValue
    }
}

/// Payload identifying a conversation or channel opened in an independent macOS window.
struct DetachedWindowTarget: Codable, Hashable {
    let kind: String // "conversation" | "channel"
    let serverProfileId: String
    let targetId: String
}

@main
struct AgentLoftApp: App {
    @ViewState private var fleet = FleetStore()

    init() {
        Task { @MainActor in
            AppScrollbarCoordinator.shared.install()
        }
    }

    var body: some Scene {
        WindowGroup("Agent Loft") {
            MainShellView(fleet: fleet)
                .frame(minWidth: 960, minHeight: 620)
                .task {
                    await fleet.bootstrapIfNeeded()
                }
                .onReceive(NotificationCenter.default.publisher(for: NSApplication.willTerminateNotification)) { _ in
                    LocalServerManager.stopWithDesktopSyncIfNeeded()
                }
                .onReceive(NotificationCenter.default.publisher(for: NSWindow.willCloseNotification)) { _ in
                    // Release non-active message caches when the main window closes while keeping WS & notifications alive
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) {
                        let visibleMain = NSApp.windows.contains { $0.isVisible && $0.canBecomeMain }
                        if !visibleMain {
                            fleet.trimMemoryForBackgroundWindow()
                        }
                    }
                }
        }
        .windowStyle(.hiddenTitleBar)
        .windowToolbarStyle(.unified(showsTitle: false))
        .commands {
            CommandGroup(after: .newItem) {
                Button("快速跳转 / 命令面板…") {
                    fleet.showCommandPalette = true
                }
                .keyboardShortcut("k", modifiers: [.command])

                Button("新建会话…") {
                    fleet.showNewConversationSheet = true
                }
                .keyboardShortcut("n", modifiers: [.command])

                Button("新建 Bot…") {
                    fleet.showCreateBotSheet = true
                }
                .keyboardShortcut("b", modifiers: [.command, .shift])

                Button("新建群组…") {
                    fleet.showCreateChannelSheet = true
                }
                .keyboardShortcut("g", modifiers: [.command, .shift])

                Button("快速提问…") {
                    fleet.openQuickAsk()
                }
                .keyboardShortcut("q", modifiers: [.command, .shift])

                Button("管理中心（Bots / Skills / MCP）…") {
                    fleet.showAdminCenterSheet = true
                }
                .keyboardShortcut("m", modifiers: [.command, .shift])

                Button("资料库与相册…") {
                    fleet.showLibrarySheet = true
                }
                .keyboardShortcut("l", modifiers: [.command, .shift])

                Divider()

                Button("添加服务器…") {
                    fleet.editingServerProfile = nil
                    fleet.showAddServerSheet = true
                }
                .keyboardShortcut("k", modifiers: [.command, .shift])

                Button("从旧版桌面端导入服务器…") {
                    fleet.refreshLegacyImportPlan()
                    fleet.showLegacyImportSheet = true
                }

                Button("重新选路与同步") {
                    Task { await fleet.reconnectAll() }
                }
                .keyboardShortcut("r", modifiers: [.command, .shift])
            }
        }

        WindowGroup("独立会话", id: "detached-workspace", for: DetachedWindowTarget.self) { $target in
            Group {
                if let target {
                    if target.kind == "channel",
                       let ch = (fleet.channelsByServer[target.serverProfileId] ?? []).first(where: { $0.id == target.targetId }) {
                        ChannelDetailView(serverProfileId: target.serverProfileId, channel: ch, fleet: fleet)
                    } else if target.kind == "conversation",
                              let conv = fleet.conversations.first(where: { $0.serverProfileId == target.serverProfileId && $0.key == target.targetId }) {
                        ConversationDetailView(fleet: fleet, conversation: conv)
                    } else {
                        ContentUnavailableView("会话已关闭或不可用", systemImage: "macwindow")
                    }
                } else {
                    ContentUnavailableView("未指定会话", systemImage: "macwindow")
                }
            }
            .frame(minWidth: 680, minHeight: 500)
            .task {
                await fleet.bootstrapIfNeeded()
            }
        }

        Settings {
            SettingsView(fleet: fleet)
        }

        MenuBarExtra {
            MenuBarView(fleet: fleet)
        } label: {
            let rings = fleet.compactUsage
            let pending = fleet.totalPendingApprovals
            if rings.isEmpty {
                let description = pending > 0 ? "Agent Loft · \(pending) 待审批" : "Agent Loft"
                Image(nsImage: AgentLoftLogoImage.menuBarTemplate(alert: pending > 0))
                    .renderingMode(.template)
                    .accessibilityLabel(description)
                    .help(description)
            } else {
                let source = fleet.usageProfile?.name ?? ""
                let mode = fleet.showUsedQuota ? "已用额度" : "剩余额度"
                let description = (["Agent Loft", source, mode] + rings.map(\.help) +
                                   (pending > 0 ? ["\(pending) 待审批"] : [])).joined(separator: "\n")
                Image(nsImage: UsageRingImage.image(rings, alert: pending > 0))
                    .renderingMode(.template)
                    .accessibilityLabel(description)
                    .help(description)
            }
        }
        .menuBarExtraStyle(.window)
    }
}
