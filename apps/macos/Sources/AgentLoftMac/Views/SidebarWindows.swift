import AppKit
import LoftKit
import SwiftUI

@MainActor @Observable
final class WorkbenchServerState {
    var serverId: String
    var pendingServerId: String? = nil

    init(serverId: String) {
        self.serverId = serverId
    }
}

/// Workbenches belong to a server. Reopening one raises it without replacing another server's draft,
/// and Tasks / Library / Memos windows support switching servers directly from the top-right titlebar.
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
        var supportsServerSwitch: Bool {
            switch self {
            case .tasks, .library, .memos: true
            case .terminal, .desktop: false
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
        let title = windowTitle(tool: tool, profile: profile, count: fleet.profiles.count)
        if tool.supportsServerSwitch {
            let state = WorkbenchServerState(serverId: id)
            weak var panelRef: LoftPanel?
            let performSwitch: @MainActor (String) -> Void = { [weak self, weak fleet] nextId in
                guard let self, let fleet, let panel = panelRef,
                      nextId != state.serverId,
                      let targetProfile = fleet.profiles.first(where: { $0.id == nextId }) else { return }
                let oldKey = Key(server: state.serverId, tool: tool)
                let newKey = Key(server: nextId, tool: tool)
                if let existing = self.panels[newKey], existing !== panel {
                    existing.makeKeyAndOrderFront(nil)
                    return
                }
                self.panels.removeValue(forKey: oldKey)
                self.panels[newKey] = panel
                if self.active == oldKey { self.active = newKey }
                state.serverId = nextId
                panel.isDocumentEdited = false
                panel.title = self.windowTitle(tool: tool, profile: targetProfile, count: fleet.profiles.count)
                if fleet.statuses[nextId]?.isConnected != true {
                    Task { await fleet.connectServer(targetProfile) }
                }
            }
            let requestSwitch: @MainActor (String) -> Void = { nextId in
                guard nextId != state.serverId else { return }
                if panelRef?.isDocumentEdited == true {
                    state.pendingServerId = nextId
                } else {
                    performSwitch(nextId)
                }
            }
            let trailing = AnyView(
                WorkbenchTitlebarServerSwitcher(fleet: fleet, state: state, onSelect: requestSwitch)
            )
            let body = WorkbenchServerHost(
                tool: tool,
                fleet: fleet,
                state: state,
                onConfirmSwitch: performSwitch
            )
            let panel = LoftPanel(title: title, titlebarTrailing: trailing, content: body) { [weak self] in
                guard let self else { return }
                let closingKey = Key(server: state.serverId, tool: tool)
                self.panels[closingKey] = nil
                if self.active == closingKey { self.active = nil }
            }
            panelRef = panel
            panels[key] = panel
            active = key
            panel.makeKeyAndOrderFront(nil)
            return
        }

        let panel = LoftPanel(title: title, content: content(tool, server: id, fleet: fleet)) { [weak self] in
            self?.panels[key] = nil
            if self?.active == key { self?.active = nil }
        }
        panels[key] = panel
        active = key
        panel.makeKeyAndOrderFront(nil)
    }

    private func windowTitle(tool: Tool, profile: ServerProfile, count: Int) -> String {
        count > 1 ? "\(tool.title) · \(profile.name)" : tool.title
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

private struct WorkbenchServerHost: View {
    let tool: SidebarWindows.Tool
    @Bindable var fleet: FleetStore
    @Bindable var state: WorkbenchServerState
    let onConfirmSwitch: @MainActor (String) -> Void

    var body: some View {
        Group {
            switch tool {
            case .tasks:
                TasksMemorySheet(fleet: fleet, serverProfileId: state.serverId)
            case .library:
                LibrarySheet(serverProfileId: state.serverId, fleet: fleet)
            case .memos:
                MemosWorkbenchView(fleet: fleet, serverProfileId: state.serverId)
            default:
                EmptyView()
            }
        }
        .id(state.serverId)
        .alert(
            "有修改还没保存",
            isPresented: Binding(
                get: { state.pendingServerId != nil },
                set: { if !$0 { state.pendingServerId = nil } }
            )
        ) {
            Button("取消", role: .cancel) { state.pendingServerId = nil }
            Button("放弃修改并切换", role: .destructive) {
                if let next = state.pendingServerId {
                    state.pendingServerId = nil
                    onConfirmSwitch(next)
                }
            }
        } message: {
            Text("切换服务器将丢弃当前未保存的更改。")
        }
    }
}

struct WorkbenchTitlebarServerSwitcher: View {
    @Bindable var fleet: FleetStore
    @Bindable var state: WorkbenchServerState
    let onSelect: @MainActor (String) -> Void

    private var currentProfile: ServerProfile? {
        fleet.profiles.first { $0.id == state.serverId } ?? fleet.profiles.first
    }

    var body: some View {
        if fleet.profiles.count > 1, let current = currentProfile {
            Group {
                if (2...3).contains(fleet.profiles.count) {
                    HStack(spacing: 2) {
                        ForEach(fleet.profiles) { profile in
                            let selected = profile.id == current.id
                            Button { onSelect(profile.id) } label: {
                                HStack(spacing: 5) {
                                    Circle()
                                        .fill(fleet.statuses[profile.id]?.isConnected == true ? Color.green : Color.orange)
                                        .frame(width: 6, height: 6)
                                    Text(profile.name)
                                        .font(.system(size: 12, weight: selected ? .medium : .regular))
                                        .lineLimit(1)
                                        .truncationMode(.middle)
                                }
                                .padding(.horizontal, 8)
                                .padding(.vertical, 3)
                                .frame(minWidth: 46, maxWidth: 96)
                                .background(
                                    selected ? Color(nsColor: .controlBackgroundColor) : .clear,
                                    in: RoundedRectangle(cornerRadius: 6)
                                )
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .help("切换到 \(profile.name)")
                            .accessibilityLabel(profile.name)
                            .accessibilityAddTraits(selected ? .isSelected : [])
                        }
                    }
                    .padding(2)
                    .background(.quaternary, in: RoundedRectangle(cornerRadius: 8))
                } else {
                    Menu {
                        ForEach(fleet.profiles) { profile in
                            Button { onSelect(profile.id) } label: {
                                let account = fleet.currentUserByServer[profile.id]?.name ?? "未连接"
                                Label("\(profile.name) · \(account)", systemImage: profile.id == current.id ? "checkmark" : "server.rack")
                            }
                        }
                    } label: {
                        HStack(spacing: 5) {
                            Circle()
                                .fill(fleet.statuses[current.id]?.isConnected == true ? Color.green : Color.orange)
                                .frame(width: 6, height: 6)
                            Text(current.name)
                                .font(.system(size: 12, weight: .medium))
                                .lineLimit(1)
                                .truncationMode(.middle)
                        }
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(.quaternary, in: RoundedRectangle(cornerRadius: 7))
                    }
                    .menuStyle(.borderlessButton)
                    .fixedSize()
                    .accessibilityLabel("切换服务器")
                    .help("切换服务器")
                }
            }
            .padding(.trailing, 8)
        }
    }
}
