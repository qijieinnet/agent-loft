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
    #expect(SettingsPage.search("全量备份", in: primary, usable: []).map(\.id) == ["service/backup"])
    #expect(SettingsPage.search("全量备份", in: other, usable: []).isEmpty)
    #expect(SettingsPage.search("MCP", in: other, usable: ["codex"]).first?.id == "mcp")
    #expect(SettingsPage.search("定时任务 时区", in: primary, usable: []).first?.id == "account/timezone")
    #expect(SettingsPage.search("改端口", in: primary, usable: []).first?.id == "network/port")
    #expect(SettingsPage.search("改端口", in: other, usable: []).isEmpty)
    #expect(SettingsPage.search("Codex沙箱", in: primary, usable: []).first?.id == "engines/codex-sandbox")
    #expect(SettingsPage.search("Codex MCP", in: other, usable: ["claude"]).isEmpty)
    #expect(SettingsPage.search("Codex MCP", in: other, usable: ["codex"]).first?.id == "defaults/codex-mcp")
    #expect(SettingsTarget("engines/codex-sandbox").resolved(in: other, usable: ["codex"]).page == "account")
    #expect(SettingsTarget("defaults/trae").resolved(in: other, usable: ["codex"]).page == "experts")
    #expect(SettingsTarget("bots/b/memory").section == "b/memory")
    #expect(other.filter { $0.root == "bindings" }.map(\.id) == ["bindings"])
    #expect(SettingsPage.pages(server: nil, user: nil).allSatisfy { $0.local })
}

@Test("Usage includes unpriced tokens and idle dates, keeps reasoning inside output, and excludes direct CLI work from member totals")
func settingsUsageReport() throws {
    let raw = #"""
    {"users":{"a":"同名","b":"同名"},"admin":true,"localUsageIncluded":true,"rows":[
      {"owner":"a","day":"2024-02-01","agent":"codex","input":80,"output":20,"reasoning":12,"costUsd":0.1,"estimated":true},
      {"owner":"b","day":"2024-02-01","agent":"codex","input":24,"cacheRead":16,"cacheWrite":10},
      {"source":"cli","day":"2024-02-29","agent":"codex","input":50,"costUsd":0.2}]}
    """#
    let data = try JSONDecoder().decode(SettingValue.self, from: Data(raw.utf8))
    let date = try #require(Calendar(identifier: .gregorian).date(from: DateComponents(year: 2024, month: 2, day: 1)))
    let month = UsageReport(data, period: .month, date: date, agents: [])
    #expect(month.total.tokens == 200 && month.activeDays == 2 && month.reasoning == 12)
    #expect(month.unpriced == 50 && month.estimated == 0.1)
    #expect(month.members.map(\.value.tokens) == [100, 50])
    #expect(month.engines.map(\.value.tokens) == [150, 50])
    #expect(month.trend.count == 29 && month.trend[1].value.tokens == 0 && month.trend.last?.value.tokens == 50)
    let year = UsageReport(data, period: .year, date: date, agents: [])
    #expect(year.trend.count == 12 && year.trend[1].value.tokens == 200)
    let member = UsageReport(.object(["rows": data["rows"]]), period: .day, date: date, agents: [])
    #expect(member.trend.isEmpty && member.members.isEmpty && !member.includesLocal)
}

@Test("A zero interval stops idle requests but still allows post-turn refresh after the server cache expires")
func settingsQuotaTiming() {
    let now = Date(timeIntervalSince1970: 500)
    var policy = QuotaPolicy(enabled: true, minutes: 0)
    #expect(policy.delay(afterTurn: false, lastUpdate: nil, now: now) == nil)
    #expect(policy.delay(afterTurn: true, lastUpdate: now.addingTimeInterval(-12), now: now) == 49)
    #expect(policy.delay(afterTurn: true, lastUpdate: now.addingTimeInterval(-90), now: now) == 10)
    policy.minutes = 1440
    #expect(policy.delay(afterTurn: false, lastUpdate: nil, now: now) == 86_400)
    policy.enabled = false
    #expect(policy.delay(afterTurn: true, lastUpdate: nil, now: now) == nil)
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

@MainActor @Observable private final class SettingsSaveState { var saving = true }

@MainActor @Test("Settings protect pending writes, let users cancel closing, and restore the original window delegate")
func settingsCloseProtection() async throws {
    _ = NSApplication.shared
    var closed = false
    var confirm: (@MainActor () -> Void)?
    struct Editor: View {
        let form: SettingsSaveState
        let confirm: (@escaping @MainActor () -> Void) -> Void
        var body: some View {
            Text("修改中的设置").frame(width: 460, height: 260)
                .background(SettingsCloseGuard(dirty: true, saving: form.saving, requestClose: confirm))
        }
    }
    let form = SettingsSaveState()
    let panel = LoftPanel(title: "设置", content: Editor(form: form) { confirm = $0 }) { closed = true }
    panel.setFrameOrigin(NSPoint(x: -4000, y: -4000))
    panel.orderBack(nil)
    defer { if !closed { panel.close() } }
    try await Task.sleep(for: .milliseconds(80))
    let guardView = try #require(panel.delegate as? SettingsCloseGuard.GuardView)
    #expect(!guardView.windowShouldClose(panel) && confirm == nil)
    form.saving = false
    for _ in 0..<40 where guardView.state?.saving == true { try await Task.sleep(for: .milliseconds(15)) }
    #expect(!guardView.windowShouldClose(panel) && confirm != nil)
    confirm = nil
    #expect(!closed && panel.isVisible && !guardView.windowShouldClose(panel))
    let proceed = try #require(confirm)
    proceed()
    #expect(closed && panel.delegate === panel)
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
        let panel = LoftPanel(title: "设置", content: SettingsView(fleet: fleet, route: "quota", lastPage: .constant(""))) { didClose = true }
        panel.appearance = NSAppearance(named: mode)
        panel.setFrameOrigin(NSPoint(x: -4000, y: -4000))
        panel.orderBack(nil)
        try await Task.sleep(for: .milliseconds(160))
        let close = try #require(panel.standardWindowButton(.closeButton))
        #expect(close.isEnabled && !close.isHidden && panel.standardWindowButton(.miniaturizeButton) != nil)
        let content = try #require(panel.contentView)
        try capture(content, mode == .aqua ? "settings" : "settings-dark")
        if mode == .aqua {
            // The server tabs now end at the header's trailing padding.
            let point = NSPoint(x: content.bounds.width - 70, y: content.bounds.height - 29)
            func quotaTabs(_ view: NSView) -> NSSegmentedControl? {
                if let control = view as? NSSegmentedControl,
                   (0..<control.segmentCount).contains(where: { control.label(forSegment: $0) == "侧栏额度" }) {
                    return control
                }
                return view.subviews.lazy.compactMap { quotaTabs($0) }.first
            }
            func labels() throws -> [String] {
                let control = try #require(quotaTabs(content))
                return (0..<control.segmentCount).compactMap { control.label(forSegment: $0) }
            }
            #expect(try labels() == ["用量统计", "侧栏额度", "额度查询"])
            for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
                let mouse = try #require(NSEvent.mouseEvent(with: type, location: point, modifierFlags: [],
                    timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: panel.windowNumber, context: nil,
                    eventNumber: 1, clickCount: 1, pressure: 1))
                panel.sendEvent(mouse)
            }
            try await Task.sleep(for: .milliseconds(200))
            try capture(content, "settings-member")
            #expect(try labels() == ["用量统计", "侧栏额度"])
            #expect(fleet.selectedServerFilterId == "mac")
        }
        #expect(panel.styleMask.contains(.resizable))
        // AppKit clamps a visible panel to the screen, including the title bar and Dock.
        let screen = try #require(panel.screen ?? NSScreen.main)
        let available = panel.contentRect(forFrameRect: screen.visibleFrame).size
        let large = NSSize(width: min(1150, floor(available.width) - 16),
                           height: min(790, floor(available.height) - 16))
        let small = NSSize(width: 830, height: 600)
        try #require(large.width > small.width && large.height > small.height)
        for size in [small, large, small] {
            panel.setContentSize(size)
            content.layoutSubtreeIfNeeded()
            #expect(content.bounds.size == size)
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
