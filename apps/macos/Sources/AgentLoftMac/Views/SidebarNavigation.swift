import LoftKit
import SwiftUI

struct SidebarNavigation: View {
    let fleet: FleetStore
    let tools: SidebarWindows
    @Environment(\.openSettings) private var openSettings
    @ViewState private var popup: SidebarMenuState
    @ViewState private var editor: SidebarScope? = nil
    @FocusState private var focused: SidebarMenuState.Menu?

    init(fleet: FleetStore, tools: SidebarWindows, popup: SidebarMenuState = SidebarMenuState()) {
        self.fleet = fleet
        self.tools = tools
        _popup = ViewState(wrappedValue: popup)
    }

    private var profile: ServerProfile? { fleet.sidebarPreferenceProfile }
    private var active: SidebarCommand? {
        if fleet.showNewConversationSheet { return .new }
        if fleet.showCommandPalette { return .search }
        if let tool = tools.current(on: fleet.workspaceServerId) { return tool }
        if let server = fleet.activeSettingsServer, server == fleet.workspaceServerId { return .settings }
        return nil
    }

    var remoteItems: [SidebarMenuItem] {
        let profiles = fleet.sidebarProfiles
        var result: [SidebarMenuItem] = []
        for profile in profiles {
            let id = profile.id
            var first = true
            for tool in [SidebarWindows.Tool.desktop, .terminal] where tool.allowed(on: id, fleet: fleet) {
                let title = profiles.count == 1 ? tool.title : profile.name + " · " + tool.title
                let desktop = tool == .desktop
                result.append(.init(id: desktop ? .desktop(id) : .terminal(id), title: title,
                                    icon: desktop ? "display" : "terminal", separator: first && !result.isEmpty,
                                    disabled: fleet.statuses[id]?.isConnected != true))
                first = false
            }
        }
        return result
    }

    var commands: [SidebarNavItemDTO] {
        let saved = fleet.sidebarScope.map { fleet.navigation(for: $0) } ?? SidebarLayoutHelper.navigation([])
        let showRemote = fleet.sidebarProfiles.contains { profile in
            let access = fleet.sidebarRemoteByServer[profile.id]
            return access?.canOpenTerminal == true || access?.canOpenDesktop == true
        }
        return saved.filter { $0.id != "remote" || showRemote }
    }

    var servers: [SidebarMenuItem] {
        let counts = fleet.sidebarActivity()
        var total = SidebarActivity()
        var rows = [SidebarMenuItem(id: .server(nil), title: "全部", selected: fleet.selectedServerFilterId == nil)]
        for profile in fleet.profiles {
            let activity = counts[profile.id] ?? .init()
            total.pending += activity.pending
            total.busy += activity.busy
            let down: Bool = switch fleet.statuses[profile.id] {
            case .none, .probing, .connecting, .connected: false
            default: true
            }
            rows.append(.init(id: .server(profile.id), title: profile.name, selected: profile.id == fleet.selectedServerFilterId,
                              activity: activity, down: down, separator: rows.count == 1))
        }
        rows[0].activity = total
        if fleet.sidebarManager != nil { rows.append(.init(id: .manage, title: "管理服务器…", separator: true)) }
        return rows
    }

    func moreItems(_ commands: [SidebarNavItemDTO]) -> [SidebarMenuItem] {
        var rows = commands.compactMap { item -> SidebarMenuItem? in
            guard item.visible == false, let command = SidebarCommand(rawValue: item.id) else { return nil }
            return row(command)
        }
        rows.append(.init(id: .edit, title: "编辑侧边栏", icon: "pencil", separator: !rows.isEmpty, disabled: fleet.sidebarScope == nil))
        return rows
    }

    private func row(_ command: SidebarCommand) -> SidebarMenuItem {
        let live = command == .remote && fleet.liveRemoteSessions.values.contains { id in
            (fleet.selectedServerFilterId == nil || id == fleet.selectedServerFilterId) &&
                (fleet.sidebarRemoteByServer[id]?.canOpenTerminal == true || fleet.sidebarRemoteByServer[id]?.canOpenDesktop == true)
        }
        return .init(id: .command(command), title: command.label, icon: command.icon, selected: active == command, live: live,
                     disabled: fleet.sidebarScope == nil && [.tasks, .memos, .library].contains(command))
    }

    var body: some View {
        let items = commands
        let folded = moreItems(items)
        let remoteFolded = folded.contains { $0.id == .command(.remote) }
        VStack(spacing: 10) {
            if fleet.profiles.count > 1 { switcher }
            VStack(spacing: 4) {
                ForEach(items.filter { $0.visible != false }) { item in
                    if let command = SidebarCommand(rawValue: item.id) {
                        let item = row(command)
                        if command == .remote {
                            SidebarNavRow(icon: command.icon, title: item.title, selected: item.selected || popup.menu == .remote,
                                          live: item.live) { choose(item.id) }
                                .focused($focused, equals: .remote)
                                .onKeyPress(.downArrow) { popup.open(.remote, keyboard: true); return .handled }
                                .background { if popup.menu == .remote { anchor(.remote, remoteItems) } }
                        } else {
                            SidebarNavRow(icon: command.icon, title: item.title, selected: item.selected,
                                          disabled: item.disabled) { choose(item.id) }
                        }
                    }
                }
                let expanded = popup.menu == .more || (remoteFolded && popup.menu == .remote)
                SidebarNavRow(icon: "ellipsis", title: "更多", selected: expanded || folded.contains(where: \.selected),
                              live: folded.contains(where: \.live)) {
                    if expanded && popup.menu == .remote { popup.close() } else { popup.toggle(.more) }
                }
                .focused($focused, equals: .more)
                .onKeyPress(.downArrow) { popup.open(.more, keyboard: true); return .handled }
                .onHover { popup.hover($0) }
                .accessibilityValue(expanded ? "已展开" : "已收起")
                .background {
                    if popup.menu == .more { anchor(.more, folded) }
                    if remoteFolded && popup.menu == .remote { anchor(.remote, remoteItems) }
                }
            }
        }
        .padding(.horizontal, 10).padding(.top, 10).padding(.bottom, 8)
        .sheet(item: $editor, onDismiss: { focused = .more }) { SidebarEditor(fleet: fleet, scope: $0) }
        .onChange(of: items) { if popup.menu != .servers { popup.close() } }
        .onChange(of: popup.menu == .remote ? remoteItems.map(\.id) : []) { old, new in
            if popup.menu == .remote && !old.isEmpty && new != old { popup.close() }
        }
        .onChange(of: fleet.selectedServerFilterId) { popup.close() }
        .onChange(of: fleet.profiles.map(\.id)) { popup.close() }
        .onDisappear { popup.close() }
    }

    private var switcher: some View {
        let count = fleet.otherServerPending
        let name = fleet.selectedServerFilterId == nil ? "全部" : profile?.name ?? "全部"
        return HStack(spacing: 8) {
            SidebarNavRow(icon: nil, title: name, selected: popup.menu == .servers) { popup.toggle(.servers) }
                .focused($focused, equals: .servers)
                .onKeyPress(.downArrow) { popup.open(.servers, keyboard: true); return .handled }
                .accessibilityLabel("切换服务器，当前：\(name)").help("切换服务器")
                .background { if popup.menu == .servers { anchor(.servers, servers) } }
            if count > 0 {
                SidebarBadge(count: count).help("别的服务器上有 \(count) 项等你处理")
            }
        }
    }

    private func anchor(_ menu: SidebarMenuState.Menu, _ rows: [SidebarMenuItem]) -> some View {
        SidebarMenuAnchor(state: popup, menu: menu, items: rows, choose: choose) {
            focused = menu == .remote && commands.contains { $0.id == "remote" && $0.visible == false } ? .more : menu
        }
    }

    private func choose(_ action: SidebarMenuItem.Action) {
        let previous = popup.menu
        let keyboard = popup.cursor != nil
        popup.close()
        switch action {
        case .server(let id): fleet.switchServer(to: id)
        case .manage:
            if let server = fleet.sidebarManager { fleet.settingsDestination = .init(server: server, page: "servers") }
        case .terminal(let id): tools.open(.terminal, fleet: fleet, on: id)
        case .desktop(let id): tools.open(.desktop, fleet: fleet, on: id)
        case .edit: editor = fleet.sidebarScope
        case .command(let command):
            switch command {
            case .new: fleet.openNewConversation()
            case .search: fleet.showCommandPalette = true
            case .tasks: tools.open(.tasks, fleet: fleet)
            case .memos: tools.open(.memos, fleet: fleet)
            case .library: tools.open(.library, fleet: fleet)
            case .settings:
                if let id = fleet.workspaceServerId { fleet.settingsDestination = .init(server: id) }
                else { openSettings() }
            case .remote:
                if previous != .remote { popup.open(.remote, keyboard: keyboard) }
            }
        }
    }
}

private struct SidebarNavRow: View {
    let icon: String?
    let title: String
    let selected: Bool
    var live = false
    var disabled = false
    let action: () -> Void
    @ViewState private var hovered = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: icon == nil ? 6 : 8) {
                if let icon { Image(systemName: icon).font(.system(size: 14)).frame(width: 16) }
                Text(title).font(.system(size: icon == nil ? 15 : 14, weight: icon == nil ? .semibold : .regular)).lineLimit(1)
                if icon == nil {
                    Image(systemName: "chevron.down").font(.system(size: 10, weight: .semibold)).foregroundStyle(SidebarPalette.soft)
                }
                Spacer(minLength: 0)
                if live { SidebarLiveDot() }
            }
            .frame(height: icon == nil ? 34 : 32).padding(.horizontal, 10)
            .background(selected || hovered ? SidebarPalette.hover : .clear, in: RoundedRectangle(cornerRadius: 10))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain).disabled(disabled).onHover { hovered = $0 }
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}
