import AppKit
import LoftKit
import SwiftUI
import Testing
@testable import AgentLoftMac

@Test("Switching from an administrator to a member cannot expose admin search results or instance tools")
func settingsServerScope() {
    let admin = PublicUser(id: "a", name: "Admin", role: "admin")
    let member = PublicUser(id: "b", name: "Member", role: "member")
    let primary = SettingsPage.pages(server: "local", user: admin)
    let other = SettingsPage.pages(server: "other", user: member)
    #expect(SettingsPage.search("全量备份", in: primary).map(\.id) == ["service"])
    #expect(SettingsPage.search("全量备份", in: other).isEmpty)
    #expect(SettingsPage.search("MCP", in: other).contains { $0.id == "mcp" })
    #expect(SettingsPage.search("定时任务 时区", in: primary).contains { $0.id == "account" })
    #expect(other.filter { $0.root == "bindings" }.map(\.id) == ["bindings"])
    #expect(SettingsPage.pages(server: nil, user: nil).allSatisfy { $0.local })
}

@Test("Unchanged protected values are omitted, clearing a value is explicit, and partial updates retain boolean types")
func settingsProtectedFields() throws {
    var entry = ToolField(.object(["name": .string("Authorization"), "secret": .bool(true), "set": .bool(true)]))
    #expect(entry.change == nil)
    entry.clear = true
    #expect(entry.change == .null)
    let data = Data(#"{"permissions":{"agents":[],"servers":null},"port":8800,"disabled":false,"max":1}"#.utf8)
    let decoded = try JSONDecoder().decode(SettingValue.self, from: data)
    #expect(decoded["disabled"].bool == false && decoded["max"].bool == nil && decoded["max"].int == 1)
    #expect(decoded["permissions"]["agents"] == .array([]) && decoded["permissions"]["servers"] == .null)
    #expect(try JSONDecoder().decode(SettingValue.self, from: JSONEncoder().encode(decoded)) == decoded)
}

@Test("A sidebar drop only reorders siblings, including same-named entries on different servers")
func sidebarScopedDrag() {
    let drag = SidebarDrag()
    let ids = ["a::foo", "b::foo", "a::bar"]
    _ = drag.start(scope: "recent:*", id: ids[2])
    #expect(drag.accepts(scope: "recent:*", target: ids[0], siblings: ids))
    #expect(!drag.accepts(scope: "project:a", target: ids[0], siblings: ids))
    #expect(!drag.accepts(scope: "recent:*", target: ids[2], siblings: ids))
    #expect(!drag.accepts(scope: "recent:*", target: ids[0], siblings: [ids[0]]))
    var order: [String]?
    _ = drag.drop(scope: "recent:*", target: ids[0], siblings: ids, y: 17, height: 40) { from, to, after in
        order = SidebarLayoutHelper.movedOrder(ids, saved: [ids[0], "hidden", ids[1]], from: from, to: to, after: after)
    }
    #expect(order == ["a::bar", "hidden", "a::foo", "b::foo"])
    #expect(SidebarLayoutHelper.ordered(ids + ["new"], by: order, key: { $0 }) == ["a::bar", "a::foo", "b::foo", "new"])
    _ = drag.start(scope: "bots:mac", id: "bot:1")
    let bots = ["bot:1", "channel:1", "bot:2"]
    _ = drag.drop(scope: "bots:mac", target: "channel:1", siblings: bots, y: 22, height: 28) { from, to, after in
        order = SidebarLayoutHelper.movedOrder(bots, saved: [], from: from, to: to, after: after)
    }
    #expect(order == ["channel:1", "bot:1", "bot:2"])
    #expect(!drag.accepts(scope: "bots:mac", target: "bot:2", siblings: bots))
}

@MainActor
@Test("Native preferences and auxiliary panels expose actual titlebar controls in both appearances")
func settingsWindowControls() async throws {
    _ = NSApplication.shared
    let fleet = FleetStore(credentialStore: InMemoryCredentialStore(), database: try LoftDatabase(path: ":memory:"))
    fleet.profiles = [ServerProfile(id: "mac", name: "Mac", endpoints: []), ServerProfile(id: "nas", name: "Qnap", endpoints: [])]
    fleet.currentUserByServer["mac"] = PublicUser(id: "u", name: "Qijie", role: "admin")
    fleet.currentUserByServer["nas"] = PublicUser(id: "m", name: "Member", role: "member")
    fleet.selectedServerFilterId = "mac"
    fleet.statuses["mac"] = .connected(.local, latencyMs: 3)
    fleet.statuses["nas"] = .connected(.lan, latencyMs: 30)
    let quotas = #"[{"agent":"codex","label":"Codex","windows":[{"id":"5h","label":"5 小时","percent":18},{"id":"7d","label":"每周","percent":53}]},{"agent":"claude","label":"Claude Code","windows":[{"id":"5h","label":"5 小时","percent":80}]}]"#
    fleet.quotasByServer["mac"] = try JSONDecoder().decode([AgentQuotaDTO].self, from: Data(quotas.utf8))
    let choices = UsageSettings(fleet: fleet, server: "mac", page: "quota").choices
    #expect(choices.map(\.label) == ["Codex · 5 小时", "Codex · 每周", "Claude Code · 5 小时"])
    #expect(Set(choices.map(\.id)).count == 3)
    let windowSlot = try #require(fleet.quotasByServer["mac"]?.first?.windows?.first)
    #expect(fleet.quotaPreferenceKey(server: "mac", agent: "codex", window: windowSlot, index: 0) != fleet.quotaPreferenceKey(server: "nas", agent: "codex", window: windowSlot, index: 0))
    let folder = ProcessInfo.processInfo.environment["LOFT_SIDEBAR_RENDER"]
    func capture(_ view: NSView, _ name: String) throws {
        guard let folder else { return }
        view.layoutSubtreeIfNeeded()
        let image = try #require(view.bitmapImageRepForCachingDisplay(in: view.bounds))
        view.cacheDisplay(in: view.bounds, to: image)
        try #require(image.representation(using: .png, properties: [:])).write(to: URL(fileURLWithPath: folder).appendingPathComponent(name + ".png"))
    }
    for mode in [NSAppearance.Name.aqua, .darkAqua] {
        var didClose = false
        let panel = LoftPanel(title: "设置", content: SettingsView(fleet: fleet, route: "quota")) { didClose = true }
        panel.appearance = NSAppearance(named: mode)
        panel.setFrameOrigin(NSPoint(x: -4000, y: -4000))
        panel.orderBack(nil)
        try await Task.sleep(for: .milliseconds(160))
        let close = try #require(panel.standardWindowButton(.closeButton))
        #expect(close.isEnabled && !close.isHidden && panel.standardWindowButton(.miniaturizeButton) != nil)
        let content = try #require(panel.contentView)
        try capture(content, mode == .aqua ? "settings" : "settings-dark")
        if mode == .aqua {
            let point = NSPoint(x: content.bounds.width - 184, y: content.bounds.height - 29)
            let before = try #require(content.bitmapImageRepForCachingDisplay(in: content.bounds))
            content.cacheDisplay(in: content.bounds, to: before)
            for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
                let mouse = try #require(NSEvent.mouseEvent(with: type, location: point, modifierFlags: [],
                    timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: panel.windowNumber, context: nil,
                    eventNumber: 1, clickCount: 1, pressure: 1))
                panel.sendEvent(mouse)
            }
            try await Task.sleep(for: .milliseconds(200))
            try capture(content, "settings-member")
            let after = try #require(content.bitmapImageRepForCachingDisplay(in: content.bounds))
            content.cacheDisplay(in: content.bounds, to: after)
            // Member mode removes the third, admin-only quota-query tab, not just the account label.
            func shade(_ rep: NSBitmapImageRep) throws -> CGFloat {
                let x = Int(450 * CGFloat(rep.pixelsWide) / content.bounds.width)
                let y = Int(69 * CGFloat(rep.pixelsHigh) / content.bounds.height)
                return try #require(rep.colorAt(x: x, y: y)?.usingColorSpace(.sRGB)).redComponent
            }
            #expect(try shade(after) > shade(before) + 0.02)
            #expect(fleet.selectedServerFilterId == "mac")
        }
        close.performClick(nil)
        #expect(didClose && !panel.isVisible)
    }
    let rows = VStack(alignment: .leading, spacing: 5) {
        ProjectFolderRowView(folderName: "agent-loft", fullPath: "/project/agent-loft", expanded: true, status: .idle, onToggle: {}, onCreateNew: {})
        HStack {
            Text("会话设置"); Spacer()
            SidebarExpertMark(fleet: fleet, server: "mac", expert: nil, engine: "codex", status: .busy)
        }.environment(\.sidebarHovered, true).padding(8).background(SidebarPalette.hover, in: RoundedRectangle(cornerRadius: 8)).padding(.leading, 22)
        ProjectFolderRowView(folderName: "fin-nest", fullPath: "/project/fin-nest", expanded: false, status: .idle, onToggle: {}, onCreateNew: {})
        HStack { Text("微信"); Spacer(); MessageGlyph.weixin.image(16) }.padding(8)
        HStack { Text("飞书"); Spacer(); MessageGlyph.feishu.image(16) }.padding(8)
    }.padding(10).frame(width: 270).background(SidebarPalette.background)
    let host = NSHostingView(rootView: rows)
    host.setFrameSize(host.fittingSize)
    try capture(host, "sidebar-icons")
}
