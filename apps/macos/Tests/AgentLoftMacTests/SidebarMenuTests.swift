import AppKit
import SwiftUI
import Testing
@testable import AgentLoftMac
@testable import LoftKit

private func sidebarJSON<T: Decodable>(_ value: String) throws -> T {
    try JSONDecoder().decode(T.self, from: Data(value.utf8))
}

@MainActor private func sidebarFleet(defaults: UserDefaults = UserDefaults(suiteName: "SidebarTests." + UUID().uuidString)!) throws -> FleetStore {
    let fleet = FleetStore(credentialStore: InMemoryCredentialStore(), database: try LoftDatabase(path: ":memory:"), sidebarDefaults: defaults)
    fleet.profiles = [.init(id: "a", name: "Mac Studio", endpoints: []), .init(id: "b", name: "开发服务器", endpoints: []),
                      .init(id: "c", name: "家庭 NAS", endpoints: [])]
    fleet.statuses = ["a": .connected(.local, latencyMs: 2), "b": .connected(.lan, latencyMs: 3), "c": .offline]
    fleet.currentUserByServer["a"] = PublicUser(id: "u", name: "林青", role: "admin")
    fleet.currentUserByServer["b"] = PublicUser(id: "m", name: "林青", role: "member")
    fleet.pendingInteractionsByServer["a"] = try sidebarJSON(#"[{"id":"1","convKey":"a","spec":{"kind":"approval","title":"授权"},"createdAt":2}]"#)
    fleet.pendingInteractionsByServer["b"] = try sidebarJSON(#"""
    [{"id":"2","convKey":"b","spec":{"kind":"approval","title":"授权"},"createdAt":2},
     {"id":"3","convKey":"b","spec":{"kind":"question","title":"提问"},"createdAt":3},
     {"id":"4","convKey":"b","spec":{"kind":"approval","title":"已处理"},"createdAt":3,"settled":{"settlement":"allow","at":4,"by":"u"}}]
    """#)
    fleet.conversations = [.init(serverProfileId: "a", key: "first", title: "项目讨论", updatedAt: 50),
                           .init(serverProfileId: "a", key: "second", title: "另一个会话", updatedAt: 60),
                           .init(serverProfileId: "b", key: "one", title: "开发", busy: true, updatedAt: 100),
                           .init(serverProfileId: "b", key: "two", title: "讨论", updatedAt: 500)]
    fleet.channelsByServer["b"] = try sidebarJSON(#"""
    [{"id":"g","name":"开发群","busy":true,"mainState":{"lastMessageAt":105,"busy":false},
      "topics":[{"id":"t","title":"新功能","lastMessageAt":120,"busy":true},{"id":"gone","title":"归档","updatedAt":300,"archivedAt":301,"busy":true}]}]
    """#)
    fleet.sidebarRemoteByServer["a"] = try sidebarJSON(#"{"allowed":true,"terminal":{"allowed":true},"desktop":{"allowed":true,"available":false}}"#)
    fleet.sidebarNavByServer["a"] = [.init(id: "new"), .init(id: "search"), .init(id: "library", visible: false),
                                     .init(id: "tasks", visible: false), .init(id: "remote", visible: false), .init(id: "settings", visible: false)]
    return fleet
}

@MainActor private func waitSidebar(_ predicate: () -> Bool, sourceLocation: SourceLocation = #_sourceLocation) async throws {
    for _ in 0..<80 {
        if predicate() { return }
        try await Task.sleep(for: .milliseconds(15))
    }
    try #require(predicate(), sourceLocation: sourceLocation)
}

@MainActor @Test("Switching restores each server's last tab and topic, protects drafts and leaves the active stage in All")
func sidebarSwitchWorkspace() async throws {
    let fleet = try sidebarFleet()
    await fleet.openConversation(serverProfileId: "a", convKey: "first")
    await fleet.openConversation(serverProfileId: "a", convKey: "second")
    await fleet.openConversation(serverProfileId: "a", convKey: "first")
    fleet.draftTextByConv["a::first"] = "未提交的内容"
    let drawer = WorkspaceSettingsStore(fleet: fleet, subject: .init(server: "a", kind: .bot, id: "bot"))
    fleet.workspaceDrawer = drawer
    drawer.dirty = true
    fleet.switchServer(to: "b")
    #expect(fleet.activeConversation?.key == "first" && fleet.selectedServerFilterId == nil)
    let proceed = try #require(drawer.pending)
    drawer.pending = nil
    drawer.dirty = false
    proceed()
    try await waitSidebar { fleet.activeChannel?.channel.id == "g" }
    #expect(fleet.channelTopicIdByKey["b::ch::g"] == "t")
    #expect(fleet.sidebarProfiles.map(\.id) == ["b"] && fleet.otherServerPending == 1)
    fleet.switchServer(to: nil)
    #expect(fleet.activeChannel?.serverProfileId == "b" && fleet.otherServerPending == 0)
    fleet.openNewConversation()
    #expect(fleet.newConversationPresetServerId == "b")
    fleet.switchServer(to: "a")
    try await waitSidebar { fleet.activeConversation?.key == "first" }
    #expect(fleet.draftTextByConv["a::first"] == "未提交的内容")
    #expect(fleet.openTabs.count == 3 && fleet.otherServerPending == 2)
    fleet.switchServer(to: "b")
    fleet.switchServer(to: "c")
    await Task.yield()
    #expect(fleet.activeTab == nil && fleet.workspaceServerId == "c")
    fleet.switchServer(to: "unknown")
    fleet.switchServer(to: nil)
    #expect(fleet.workspaceServerId == "c" && fleet.usageProfile?.id == "c")
    fleet.switchServer(to: "b")
    try await waitSidebar { fleet.activeChannel?.channel.id == "g" }
    fleet.closeTab(.channel(serverProfileId: "b", channelId: "g"))
    #expect(fleet.activeTab == nil && fleet.workspaceServerId == "b")
}

@MainActor @Test("Sidebar totals count unsettled interactions, not unread messages or duplicate group work; permissions filter actions")
func sidebarMenuScope() throws {
    let suite = "SidebarTests." + UUID().uuidString
    let defaults = try #require(UserDefaults(suiteName: suite))
    defer { defaults.removePersistentDomain(forName: suite) }
    let fleet = try sidebarFleet(defaults: defaults)
    let nav = SidebarNavigation(fleet: fleet, tools: SidebarWindows())
    let rows = nav.servers
    #expect(rows.map(\.title) == ["全部", "Mac Studio", "开发服务器", "家庭 NAS", "管理服务器…"])
    #expect(rows[0].selected && rows[0].activity == SidebarActivity(pending: 3, busy: 1))
    #expect(rows[2].activity == SidebarActivity(pending: 2, busy: 1) && rows[3].down)
    #expect(nav.remoteItems.map(\.id) == [.terminal("a")])
    fleet.liveRemoteSessions[UUID()] = "a"
    #expect(nav.moreItems(nav.commands).map(\.id) == [.edit])
    fleet.allSidebarNavigation = fleet.sidebarNavByServer["a"] ?? []
    let folded = nav.moreItems(nav.commands)
    #expect(folded.map(\.title) == ["资料库", "定时任务", "远程控制", "设置", "编辑侧边栏"])
    #expect(folded[2].live && folded[4].separator)
    fleet.sidebarRemoteByServer["a"] = try sidebarJSON(#"{"allowed":false,"terminal":{"allowed":true}}"#)
    #expect(!nav.commands.contains { $0.id == "remote" })
    fleet.sidebarRemoteByServer["b"] = try sidebarJSON(#"{"allowed":true,"desktop":{"allowed":true,"available":true}}"#)
    #expect(nav.remoteItems.map(\.id) == [.desktop("b")])
    fleet.switchServer(to: "b")
    #expect(!nav.servers.contains { $0.id == .manage })
    #expect(nav.moreItems(nav.commands).map(\.id) == [.edit])
}

@MainActor @Test("Hover bridges the gap into More, click pins it and leaving only dismisses previews")
func sidebarHoverPinning() async throws {
    let state = SidebarMenuState()
    state.hover(true)
    state.hover(false)
    try await Task.sleep(for: .milliseconds(240))
    #expect(state.menu == nil)
    state.hover(true)
    try await waitSidebar { state.menu == .more }
    state.hover(false)
    state.hover(true, panel: true)
    try await Task.sleep(for: .milliseconds(240))
    #expect(state.menu == .more && !state.pinned)
    state.hover(false, panel: true)
    try await waitSidebar { state.menu == nil }
    state.hover(true)
    try await waitSidebar { state.menu == .more }
    state.toggle(.more)
    state.hover(false)
    try await Task.sleep(for: .milliseconds(240))
    #expect(state.menu == .more && state.pinned)
    state.toggle(.more)
    #expect(state.menu == nil)
}

@MainActor @Test("Native sidebar menus open below or alongside the anchor, update live, and route clicks and keys")
func sidebarPopupWindow() async throws {
    _ = NSApplication.shared
    let fleet = try sidebarFleet()
    let popup = SidebarMenuState()
    let tools = SidebarWindows()
    let nav = SidebarNavigation(fleet: fleet, tools: tools, popup: popup)
    let content = HStack(alignment: .top, spacing: 0) {
        nav.frame(width: 236).frame(maxHeight: .infinity, alignment: .top).background(SidebarPalette.background)
        Divider()
        ChatColor.background
    }.frame(width: 720, height: 540)
    let window = LoftPanel(title: "侧边栏", content: content) {}
    window.setFrameOrigin(.init(x: -4000, y: -4000))
    window.appearance = NSAppearance(named: .aqua)
    window.orderBack(nil)
    defer { popup.close(); window.close() }
    func child() -> NSWindow? { window.childWindows?.first(where: { $0 is NSPanel && $0.isVisible }) }
    func click(_ target: NSWindow, x: CGFloat, y: CGFloat) throws {
        let point = NSPoint(x: x, y: target.contentView!.bounds.height - y)
        for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
            let event = try #require(NSEvent.mouseEvent(with: type, location: point, modifierFlags: [],
                timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: target.windowNumber, context: nil,
                eventNumber: 1, clickCount: 1, pressure: 1))
            target.sendEvent(event)
        }
    }
    func key(_ code: UInt16, _ text: String) throws {
        let event = try #require(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [],
            timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber, context: nil,
            characters: text, charactersIgnoringModifiers: text, isARepeat: false, keyCode: code))
        NSApp.sendEvent(event)
    }
    func shot(_ view: NSView?, _ name: String) throws {
        guard let folder = ProcessInfo.processInfo.environment["LOFT_SIDEBAR_RENDER"], let view else { return }
        view.layoutSubtreeIfNeeded()
        let rep = try #require(view.bitmapImageRepForCachingDisplay(in: view.bounds))
        view.cacheDisplay(in: view.bounds, to: rep)
        try #require(rep.representation(using: .png, properties: [:])).write(to: URL(fileURLWithPath: folder).appendingPathComponent(name + ".png"))
    }
    try await Task.sleep(for: .milliseconds(130))
    try click(window, x: 58, y: 26)
    try await waitSidebar { child() != nil }
    let servers = try #require(child())
    #expect(servers.frame.minX - window.frame.minX < 20 && window.frame.contains(servers.frame))
    try shot(servers.contentView, "servers")
    try shot(window.contentView, "servers-parent")
    fleet.pendingInteractionsByServer["b"]?.removeFirst()
    try await Task.sleep(for: .milliseconds(90))
    #expect(child() === servers && nav.servers[0].activity.pending == 2)
    try click(servers, x: 48, y: 66)
    try await waitSidebar { fleet.selectedServerFilterId == "a" && child() == nil }
    window.appearance = NSAppearance(named: .darkAqua)
    fleet.liveRemoteSessions[UUID()] = "a"
    try await Task.sleep(for: .milliseconds(110))
    try click(window, x: 53, y: 178)
    try await waitSidebar { popup.menu == .more && child() != nil }
    let more = try #require(child())
    #expect(more.frame.minX - window.frame.minX >= 230 && window.frame.contains(more.frame))
    try shot(window.contentView, "more-parent")
    try shot(more.contentView, "more")
    try key(125, "\u{f701}")
    #expect(popup.cursor == 0)
    try key(126, "\u{f700}")
    #expect(popup.cursor == 4)
    try key(115, "\u{f729}")
    #expect(popup.cursor == 0)
    try key(119, "\u{f72b}")
    #expect(popup.cursor == 4)
    try key(53, "\u{1b}")
    try await waitSidebar { popup.menu == nil && child() == nil }
    try click(window, x: 50, y: 178)
    try await waitSidebar { child() != nil }
    let folded = try #require(child())
    try click(folded, x: 52, y: 97)
    try await waitSidebar { popup.menu == .remote && child() != nil && child() !== folded }
    let remote = try #require(child())
    #expect(nav.remoteItems.map(\.id) == [.terminal("a")])
    #expect(remote.frame.height < more.frame.height && window.frame.contains(remote.frame))
    try shot(remote.contentView, "remote")
    try key(53, "\u{1b}")
    try await waitSidebar { child() == nil }
    try click(window, x: 50, y: 178)
    try await waitSidebar { child() != nil }
    try click(try #require(child()), x: 66, y: 176)
    try await waitSidebar { window.attachedSheet != nil && popup.menu == nil }
    let editor = try #require(window.attachedSheet)
    try await Task.sleep(for: .milliseconds(200))
    try shot(editor.contentView, "editor")
    try click(editor, x: 45, y: 92)
    try click(editor, x: 40, y: editor.contentView!.bounds.height - 38)
    try await Task.sleep(for: .milliseconds(60))
    try shot(editor.contentView, "editor-default")
    try click(editor, x: 295, y: editor.contentView!.bounds.height - 38)
    try await waitSidebar { window.attachedSheet == nil }
    #expect(nav.moreItems(nav.commands).count == 5)
    try click(window, x: 48, y: 28)
    try await waitSidebar { child() != nil }
    try key(119, "\u{f72b}")
    try key(36, "\r")
    try await waitSidebar { fleet.settingsDestination?.page == "servers" }
    #expect(fleet.settingsDestination?.server == "a")
}

@MainActor @Test("All has independent shortcuts and draggable sections that survive relaunch and profile reordering")
func sidebarAllLayout() async throws {
    _ = NSApplication.shared
    let suite = "SidebarTests." + UUID().uuidString
    let defaults = try #require(UserDefaults(suiteName: suite))
    defer { defaults.removePersistentDomain(forName: suite) }
    let fleet = try sidebarFleet(defaults: defaults)
    let scope = try #require(fleet.sidebarScope)
    #expect(scope.title == "全部" && scope.profile == nil)
    let original = fleet.sidebarNavByServer
    try await fleet.saveNavigation([.init(id: "settings"), .init(id: "new"), .init(id: "search", visible: false)], in: scope)
    #expect(fleet.sidebarNavByServer == original)
    let content = WebFaithfulSidebarView(fleet: fleet, tools: SidebarWindows()).frame(width: 272, height: 900)
    let window = LoftPanel(title: "全部", content: content) {}
    window.setFrameOrigin(.init(x: -4000, y: -4000))
    window.orderBack(nil)
    defer { window.close() }
    try await Task.sleep(for: .milliseconds(160))
    func tracks(_ view: NSView) -> [SidebarRowTrack.TrackView] {
        var found: [SidebarRowTrack.TrackView] = []
        if let track = view as? SidebarRowTrack.TrackView { found.append(track) }
        for child in view.subviews { found.append(contentsOf: tracks(child)) }
        return found
    }
    func grips(_ view: NSView) -> [NSView] {
        if view.identifier?.rawValue == "SidebarReorderGrip" { return [view] }
        return view.subviews.flatMap { grips($0) }
    }
    let root = try #require(window.contentView)
    #expect(grips(root).isEmpty)
    let rows = tracks(root).sorted { $0.convert($0.bounds, to: nil).midY > $1.convert($1.bounds, to: nil).midY }
    try #require(rows.count >= 2)
    let drag = try #require(rows[0].row?.drag)
    let start = rows[0].convert(NSPoint(x: rows[0].bounds.midX, y: rows[0].bounds.midY), to: nil)
    let dest = rows[1].convert(NSPoint(x: rows[1].bounds.midX, y: rows[1].bounds.maxY - 2), to: nil)
    for (type, point) in [(NSEvent.EventType.leftMouseDown, start), (.leftMouseDragged, dest), (.leftMouseUp, dest)] {
        let event = try #require(NSEvent.mouseEvent(with: type, location: point, modifierFlags: [],
            timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber, context: nil,
            eventNumber: 1, clickCount: 1, pressure: 1))
        if !drag.processConsumes(event) {
            window.sendEvent(event)
        }
    }
    try await waitSidebar { fleet.localSidebarOrders["allSections"] == ["recent", "bots::b"] }
    #expect(fleet.dirOrderByServer.isEmpty)
    let restored = try sidebarFleet(defaults: defaults)
    restored.profiles.reverse()
    let nav = SidebarNavigation(fleet: restored, tools: SidebarWindows())
    #expect(nav.commands.first?.id == "settings")
    #expect(nav.moreItems(nav.commands).map(\.id) == [.command(.search), .edit])
    #expect(restored.localSidebarOrders["allSections"] == ["recent", "bots::b"])
    restored.switchServer(to: "a")
    #expect(nav.commands.first?.id == "new" && nav.commands[1].visible != false)
}

@MainActor @Test("Workbench windows expose a trailing titlebar server switcher when multiple servers exist")
func workbenchTitlebarServerSwitcher() async throws {
    _ = NSApplication.shared
    let suite = "WorkbenchSwitcher." + UUID().uuidString
    let defaults = try #require(UserDefaults(suiteName: suite))
    defer { defaults.removePersistentDomain(forName: suite) }
    let fleet = try sidebarFleet(defaults: defaults)
    let tools = SidebarWindows()
    for tool in [SidebarWindows.Tool.tasks, .library, .memos] {
        tools.open(tool, fleet: fleet, on: "a")
        let panel = try #require(NSApp.windows.first { $0.title == "\(tool.title) · Mac Studio" })
        defer { panel.close() }
        panel.setFrameOrigin(NSPoint(x: -4000, y: -4000))
        let trailing = try #require(panel.titlebarAccessoryViewControllers.first { $0.layoutAttribute == .trailing })
        #expect(trailing.view.bounds.width > 40)
    }
}
