import AppKit
import SwiftUI
import Testing
@testable import AgentLoftMac
@testable import LoftKit

@MainActor
@Test("Native sidebar renders in light and dark mode, with one or two servers")
func renderSidebarFixture() throws {
    let folder = ProcessInfo.processInfo.environment["LOFT_SIDEBAR_RENDER"]
    _ = NSApplication.shared
    let fleet = FleetStore(credentialStore: InMemoryCredentialStore(), database: try LoftDatabase(path: ":memory:"))
    fleet.profiles = [
        ServerProfile(id: "mac", name: "Mac", endpoints: []),
        ServerProfile(id: "nas", name: "Qnap", endpoints: [])
    ]
    let json = #"""
    {"sidebarNav":[{"id":"new"},{"id":"search"},{"id":"library","visible":false},{"id":"remote","visible":false}],
    "personalBots":[{"id":"a","name":"奥托","avatar":"🦉","description":"个人助理"},{"id":"b","name":"大白","avatar":"🐻‍❄️","description":"健康管家"},{"id":"c","name":"马文","avatar":"🪐","description":"高级全栈开发工程师","pending":1},{"id":"d","name":"伊娃","avatar":"🌿"},{"id":"e","name":"莫斯","avatar":"🧠","description":"群组负责人"}],
    "botChannels":[{"id":"loft","name":"Agent Loft","title":"开发群","bots":[{"botId":"a","name":"奥托"},{"botId":"b","name":"大白"}]}],"conversations":[]}
    """#
    let bootstrap = try JSONDecoder().decode(BootstrapResponse.self, from: Data(json.utf8))
    fleet.sidebarNavByServer["mac"] = bootstrap.sidebarNav
    fleet.botsByServer["mac"] = bootstrap.personalBots
    fleet.channelsByServer["mac"] = bootstrap.botChannels
    fleet.botsByServer["nas"] = Array((bootstrap.personalBots ?? []).prefix(1))
    fleet.activeTab = .channel(serverProfileId: "mac", channelId: "loft")
    fleet.conversations = ["调整侧边栏与群聊信息的呈现方式", "修复登录问题", "整理项目文档"].enumerated().map { i, title in
        ConversationSummary(
            serverProfileId: "mac", key: "test-\(i)", title: title,
            cwd: i == 2 ? "/projects/fin-nest" : "/projects/agent-loft",
            unreadCount: i == 1 ? 1 : 0, updatedAt: Int64(10 - i)
        )
    }
    let quota = #"[{"agent":"codex","label":"Codex","windows":[{"short":"5h","percent":18},{"short":"7d","percent":53}]}]"#
    fleet.statuses["mac"] = .connected(.local, latencyMs: 1)
    fleet.quotasByServer["mac"] = try JSONDecoder().decode([AgentQuotaDTO].self, from: Data(quota.utf8))
    for (mode, width) in [(ColorScheme.light, 272), (ColorScheme.dark, 236), (ColorScheme.light, 270)] {
        if width == 270 { fleet.profiles.removeLast() }
        let view = WebFaithfulSidebarView(
            fleet: fleet, onOpenMemos: {}, onOpenTasks: {}, onOpenTerminal: { _ in }, onOpenDesktop: { _ in }
        )
        .frame(width: CGFloat(width), height: 970)
        .environment(\.colorScheme, mode)
        let host = NSHostingView(rootView:view)
        host.appearance = NSAppearance(named: mode == .dark ? .darkAqua : .aqua)
        host.frame = NSRect(x: 0, y: 0, width: width, height: 970)
        host.layoutSubtreeIfNeeded()
        let rep = try #require(host.bitmapImageRepForCachingDisplay(in: host.bounds))
        host.cacheDisplay(in: host.bounds, to: rep)
        let data = try #require(rep.representation(using: .png, properties: [:]))
        #expect(data.count > 1000)
        if let folder { try data.write(to: URL(fileURLWithPath: folder).appendingPathComponent("sidebar-\(width).png")) }
    }
}

@Test("Sidebar follows the Web menu order, hidden commands, and legacy defaults")
func sidebarNavigationPreferences() throws {
    let json = #"""
    {
      "conversations": [],
      "sidebarNav": [{"id":"memos","visible":false},{"id":"memos"},{"id":"unused"},{"id":"search"}],
      "botChannels": [{"id":"g","name":"Group","avatar":"data:image/png;base64,AA=="}],
      "remote": {"terminal":{"allowed":false},"desktop":{"allowed":true}}
    }
    """#
    let bootstrap = try JSONDecoder().decode(BootstrapResponse.self, from: Data(json.utf8))
    let items = SidebarLayoutHelper.navigation(bootstrap.sidebarNav ?? [])
    #expect(items.map(\.id) == ["new", "memos", "search", "tasks", "library", "remote", "settings"])
    #expect(items[1].visible == false)
    #expect(bootstrap.botChannels?.first?.avatar == "data:image/png;base64,AA==")
    #expect(bootstrap.remote?.desktop?.allowed == true)
    #expect(bootstrap.remote?.terminal?.allowed == false)
}

@Test("Sidebar drag keeps hidden entries, IM preferences and directory positions")
func sidebarOrderPreservesUnrelatedKeys() {
    let saved = ["recent", "/one", "bots", "feishu:a", "im", "/two"]
    let groups = SidebarLayoutHelper.groups(saved: saved, directories: ["/one", "/two"])
    #expect(groups == ["recent", "projects", "bots", "im"])
    let reordered = SidebarLayoutHelper.movedOrder(["/one", "/two"], saved: saved, from: "/two", to: "/one", after: false)
    #expect(reordered == ["recent", "/two", "bots", "feishu:a", "im", "/one"])
    let invalid = SidebarLayoutHelper.movedOrder(["/one"], saved: saved, from: "/other", to: "/one", after: true)
    #expect(invalid == nil)
    let savedBots = ["channel:a", "bot:hidden", "bot:b"]
    let moved = SidebarLayoutHelper.movedOrder(["channel:a", "bot:b"], saved: savedBots,
                                              from: "channel:a", to: "bot:b", after: true)
    #expect(moved == ["bot:b", "bot:hidden", "channel:a"])
}

@Test("Bot entry stays on the current thread, then prefers approvals, busy threads and latest activity")
func sidebarSelectsThread() throws {
    let data = #"""
    {"id":"a","name":"Bot","defaultConvKey":"main","threads":[
        {"key":"running","busy":true,"activeAt":3},{"key":"new","activeAt":7}
    ]}
    """#
    let bot = try JSONDecoder().decode(BotSummary.self, from: Data(data.utf8))
    #expect(SidebarLayoutHelper.entryKey(bot: bot, current: "new", conversations: [:], pending: ["main"]) == "new")
    #expect(SidebarLayoutHelper.entryKey(bot: bot, current: nil, conversations: [:], pending: ["main"]) == "main")
    #expect(SidebarLayoutHelper.entryKey(bot: bot, current: nil, conversations: [:], pending: []) == "running")
    let finished = ConversationSummary(key: "running", title: "Done", busy: false)
    #expect(SidebarLayoutHelper.entryKey(bot: bot, current: nil, conversations: ["running": finished], pending: []) == "new")
}

@MainActor
@Test("Removing a filtered server restores the remaining sidebar and keeps its preferences")
func sidebarRemoveFilteredServer() async throws {
    let store = FleetStore(credentialStore: InMemoryCredentialStore(), database: try LoftDatabase(path: ":memory:"))
    let a = ServerProfile(id: "side-A", name: "A", endpoints: [])
    let b = ServerProfile(id: "side-B", name: "B", endpoints: [])
    store.profiles = [a, b]
    store.selectedServerFilterId = b.id
    store.sidebarNavByServer = [a.id: [.init(id: "search")], b.id: [.init(id: "tasks")]]
    store.loadedProjectDirs = ["side-A::/example", "side-B::/example"]
    await store.removeServer(b)
    #expect(store.selectedServerFilterId == nil)
    #expect(store.sidebarNavByServer[b.id] == nil)
    #expect(store.sidebarNavByServer[a.id]?.first?.id == "search")
    #expect(store.loadedProjectDirs == ["side-A::/example"])
}
