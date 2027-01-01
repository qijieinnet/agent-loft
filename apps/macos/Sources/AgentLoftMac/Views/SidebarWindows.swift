import AppKit
import LoftKit
import SwiftUI

/// Workbenches belong to a server. Reopening one raises it without replacing another server's draft.
@MainActor @Observable
final class SidebarWindows {
    enum Tool: String {
        case tasks, library, memos, terminal, desktop
        var command: SidebarCommand {
            switch self {
            case .tasks: .tasks
            case .library: .library
            case .memos: .memos
            case .terminal, .desktop: .remote
            }
        }
        var title: String {
            switch self {
            case .tasks: "定时任务与记忆"
            case .library: "资料库与相册"
            case .memos: "备忘录"
            case .terminal: "交互式终端"
            case .desktop: "远程桌面"
            }
        }
        @MainActor func allowed(on server: String, fleet: FleetStore) -> Bool {
            switch self {
            case .terminal: fleet.sidebarRemoteByServer[server]?.canOpenTerminal == true
            case .desktop: fleet.sidebarRemoteByServer[server]?.canOpenDesktop == true
            default: true
            }
        }
    }

    private struct Key: Hashable {
        let server: String
        let tool: Tool
    }
    @ObservationIgnored private var panels: [Key: LoftPanel] = [:]
    private var active: Key?

    func current(on server: String?) -> SidebarCommand? {
        active?.server == server ? active?.tool.command : nil
    }

    func activated(_ window: NSWindow) {
        if let key = panels.first(where: { $0.value === window })?.key { active = key }
        else if window.canBecomeMain { active = nil }
    }

    func closeRemovedServers(_ ids: [String]) {
        for (key, panel) in panels where !ids.contains(key.server) { panel.close() }
    }

    func open(_ tool: Tool, fleet: FleetStore, on server: String? = nil) {
        guard let id = server ?? fleet.workspaceServerId, let profile = fleet.profiles.first(where: { $0.id == id }),
              tool.allowed(on: id, fleet: fleet), tool.command != .remote || fleet.statuses[id]?.isConnected == true else { return }
        let key = Key(server: id, tool: tool)
        if let panel = panels[key] {
            panel.makeKeyAndOrderFront(nil)
            return
        }
        let title = fleet.profiles.count > 1 ? "\(tool.title) · \(profile.name)" : tool.title
        let panel = LoftPanel(title: title, content: content(tool, server: id, fleet: fleet)) { [weak self] in
            self?.panels[key] = nil
            if self?.active == key { self?.active = nil }
        }
        panels[key] = panel
        active = key
        panel.makeKeyAndOrderFront(nil)
    }

    @ViewBuilder private func content(_ tool: Tool, server: String, fleet: FleetStore) -> some View {
        switch tool {
        case .tasks: TasksMemorySheet(fleet: fleet, serverProfileId: server)
        case .library: LibrarySheet(serverProfileId: server, fleet: fleet)
        case .memos: MemosWorkbenchView(fleet: fleet, serverProfileId: server)
        case .terminal:
            TerminalSheetView(fleet: fleet, serverProfileId: server,
                              defaultCwd: fleet.activeConversation?.serverProfileId == server ? fleet.activeConversation?.cwd : nil)
        case .desktop: RemoteDesktopSheet(fleet: fleet, serverProfileId: server)
        }
    }
}
