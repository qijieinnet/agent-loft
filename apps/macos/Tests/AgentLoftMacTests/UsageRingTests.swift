import AppKit
import SwiftUI
import Testing
@testable import AgentLoftMac
@testable import LoftKit

private func fixtureQuotas() throws -> [AgentQuotaDTO] {
    let json = #"""
    [
      {"agent":"claude","label":"Claude","plan":"Max","windows":[
        {"short":"7d","label":"7 天","percent":76,"resetText":"周五 10:00 重置"},
        {"short":"5h","label":"5 小时","percent":28,"resetText":"14:00 重置"}]},
      {"agent":"codex","label":"Codex","plan":"Pro","windows":[
        {"short":"5h","label":"5 小时","usedPercent":64,"resetText":"15:30 重置"},
        {"short":"7d","label":"7 天","remainingPercent":82,"resetText":"周三 11:00 重置"}]}
    ]
    """#
    return try JSONDecoder().decode([AgentQuotaDTO].self, from: Data(json.utf8))
}

private func fixtureMetrics() throws -> SystemMetricsDTO {
    try JSONDecoder().decode(SystemMetricsDTO.self, from: Data(#"""
    {"at":10,"hostname":"Mac","platform":"darwin","arch":"arm64",
     "cpu":{"percent":23.6,"cores":12},
     "memory":{"totalBytes":34359738368,"availableBytes":12884901888,"usedBytes":21474836480,"percent":62.5},
     "disk":{"path":"/","totalBytes":1099511627776,"availableBytes":274877906944,"usedBytes":824633720832,"percent":75},
     "process":{"rssBytes":100,"heapUsedBytes":30,"uptimeSec":42}}
    """#.utf8))
}

@Test("Tray and sidebar agree on window direction, missing values, primary limits and AGY groups")
func usageWindowSelection() throws {
    let quotas = try fixtureQuotas()
    let remaining = UsageRing.quotaRings(quotas, used: false)
    #expect(remaining.map { $0.readings.map(\.percent) } == [[72, 24], [36, 82]])
    #expect(UsageRing.quotaRings(quotas, used: true).map { $0.readings.map(\.percent) } == [[28, 76], [64, 18]])
    let extra = try JSONDecoder().decode([AgentQuotaDTO].self, from: Data(#"""
    [{"agent":"claude","label":"Claude","windows":[
        {"short":"7d","percent":118},{"short":"7d Opus","percent":-1},{"short":"5h"}]},
     {"agent":"agy","label":"AGY","windows":[
        {"id":"3p-weekly","short":"3P 7d","percent":12},{"id":"gemini-5h","short":"G 5h","percent":68},
        {"id":"gemini-weekly","short":"G 7d","percent":41}]}]
    """#.utf8))
    let rings = UsageRing.quotaRings(extra, used: true)
    #expect(rings.map { $0.readings.map(\.percent) } == [[100], [0], [68, 41], [12]])
    #expect(UsageRing.compact(rings).map(\.mark) == ["claude", "agy"])
}

@MainActor
@Test("Resource usage stays on the active host and requires a connected administrator")
func usageServerScope() throws {
    let fleet = FleetStore(credentialStore: InMemoryCredentialStore(), database: try LoftDatabase(path: ":memory:"))
    fleet.profiles = [ServerProfile(id: "nas", name: "NAS", endpoints: []), ServerProfile(id: "mac", name: "Mac", endpoints: [])]
    fleet.statuses["mac"] = .connected(.local, latencyMs: 1)
    fleet.quotasByServer["mac"] = try fixtureQuotas()
    fleet.metricsByServer["mac"] = try fixtureMetrics()
    #expect(fleet.usageProfile?.id == "mac")
    #expect(!fleet.canMonitor("mac"))
    fleet.currentUserByServer["mac"] = PublicUser(id: "user", name: "User", role: "member")
    #expect(fleet.compactUsage.map(\.mark) == ["claude", "codex"])
    fleet.currentUserByServer["mac"] = PublicUser(id: "admin", name: "Admin", role: "admin")
    #expect(fleet.compactUsage.map(\.mark) == ["claude", "codex", "cpu", "mem", "disk"])
    #expect(fleet.compactUsage.suffix(3).map(\.first.percent) == [24, 63, 75])
    fleet.activeTab = .channel(serverProfileId: "nas", channelId: "group")
    #expect(fleet.compactUsage.isEmpty)
    fleet.selectedServerFilterId = "mac"
    #expect(fleet.compactUsage.count == 5)
    fleet.statuses["mac"] = .offline
    #expect(fleet.compactUsage.isEmpty && !fleet.canMonitor("mac"))
}

@MainActor
@Test("Native template strip, popover and narrow sidebar render in both appearances")
func renderUsageFixture() throws {
    _ = NSApplication.shared
    let fleet = FleetStore(credentialStore: InMemoryCredentialStore(), database: try LoftDatabase(path: ":memory:"))
    fleet.profiles = [ServerProfile(id: "mac", name: "Mac", icon: "🖥️", endpoints: [])]
    fleet.statuses["mac"] = .connected(.local, latencyMs: 1)
    fleet.currentUserByServer["mac"] = PublicUser(id: "admin", name: "Admin", role: "admin")
    fleet.quotasByServer["mac"] = try fixtureQuotas()
    fleet.metricsByServer["mac"] = try fixtureMetrics()
    #expect(UsageRingImage.marks["load"] != nil && UsageRingImage.marks["process"] != nil)
    let strip = UsageRingImage.image(fleet.compactUsage)
    #expect(strip.isTemplate && strip.size == NSSize(width: 118, height: 22))
    let alert = UsageRingImage.image(fleet.compactUsage, alert: true)
    #expect(alert.size.width == strip.size.width + 20)
    for scheme in [ColorScheme.light, .dark] {
        let view = VStack(spacing: 14) {
            Image(nsImage: strip).renderingMode(.template)
                .frame(width: 326, height: 30, alignment: .trailing).padding(.trailing, 14)
            MenuBarView(fleet: fleet).background(Color(nsColor: .windowBackgroundColor), in: RoundedRectangle(cornerRadius: 14))
            SidebarUsageStrip(fleet: fleet).frame(width: 236).background(SidebarPalette.background)
        }
        .padding(16).background(Color(nsColor: .controlBackgroundColor))
        .environment(\.colorScheme, scheme)
        let host = NSHostingView(rootView: view)
        host.appearance = NSAppearance(named: scheme == .dark ? .darkAqua : .aqua)
        host.setFrameSize(host.fittingSize)
        host.layoutSubtreeIfNeeded()
        #expect(host.bounds.width < 410 && host.bounds.height < 700)
        let rep = try #require(host.bitmapImageRepForCachingDisplay(in: host.bounds))
        host.cacheDisplay(in: host.bounds, to: rep)
        let data = try #require(rep.representation(using: .png, properties: [:]))
        #expect(data.count > 5000)
        if let folder = ProcessInfo.processInfo.environment["LOFT_USAGE_RENDER"] {
            let file = scheme == .dark ? "usage-dark.png" : "usage-light.png"
            try data.write(to: URL(fileURLWithPath: folder).appendingPathComponent(file))
        }
    }
}

@MainActor
@Test("Long server lists keep the menu actions visible and diskless hosts have only two resource icons")
func usagePanelSizing() throws {
    _ = NSApplication.shared
    let sample = try fixtureMetrics()
    var payload = try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(sample)) as? [String: Any])
    payload["disk"] = NSNull()
    payload["cpu"] = ["percent": 23.6, "cores": 12, "loadAvg": [3.0, 2.0, 1.0]]
    payload["history"] = [["at": 1, "cpuPercent": 32, "memPercent": 16]]
    let diskless = try JSONDecoder().decode(SystemMetricsDTO.self, from: JSONSerialization.data(withJSONObject: payload))
    #expect(UsageRing.hostRings(diskless).map(\.mark) == ["cpu", "mem"])
    #expect(UsageRing.hostRings(diskless, sidebar: true).first { $0.mark == "load" }?.first.percent == 25)
    #expect(diskless.history?.last?.cpuPercent == 32)
    let fleet = FleetStore(credentialStore: InMemoryCredentialStore(), database: try LoftDatabase(path: ":memory:"))
    for index in 1...5 {
        let id = "server-\(index)"
        fleet.profiles.append(ServerProfile(id: id, name: id, endpoints: []))
        fleet.statuses[id] = .connected(.local, latencyMs: 1)
        fleet.currentUserByServer[id] = PublicUser(id: "admin", name: "Admin", role: "admin")
        fleet.quotasByServer[id] = try fixtureQuotas()
        fleet.metricsByServer[id] = sample
    }
    let host = NSHostingView(rootView: MenuBarView(fleet: fleet))
    let size = host.fittingSize
    #expect(size.width == 344 && size.height > 450 && size.height < 620)
}

@MainActor
@Test("Menu bar fallback logo renders official Agent Loft template mark and color brand mark")
func agentLoftLogoRendering() throws {
    _ = NSApplication.shared
    let logo = AgentLoftLogoImage.menuBarTemplate(alert: false)
    #expect(logo.isTemplate && logo.size == NSSize(width: 18, height: 22))
    let alertLogo = AgentLoftLogoImage.menuBarTemplate(alert: true)
    #expect(alertLogo.isTemplate && alertLogo.size == NSSize(width: 38, height: 22))
    let colorLogo = AgentLoftLogoImage.colorMark(size: 48)
    #expect(!colorLogo.isTemplate && colorLogo.size == NSSize(width: 48, height: 48))

    if let folder = ProcessInfo.processInfo.environment["LOFT_USAGE_RENDER"] {
        let preview = VStack(spacing: 12) {
            ForEach([ColorScheme.light, .dark], id: \.self) { scheme in
                HStack(spacing: 18) {
                    Image(nsImage: logo).renderingMode(.template)
                    Image(nsImage: alertLogo).renderingMode(.template)
                    AgentLoftBrandMark(size: 20)
                    AgentLoftBrandMark(size: 44)
                }
                .padding(.horizontal, 18)
                .padding(.vertical, 12)
                .background(scheme == .dark ? Color(white: 0.14) : Color(white: 0.94), in: RoundedRectangle(cornerRadius: 10))
                .environment(\.colorScheme, scheme)
            }
        }
        .padding(12)
        let host = NSHostingView(rootView: preview)
        host.setFrameSize(host.fittingSize)
        host.layoutSubtreeIfNeeded()
        let rep = try #require(host.bitmapImageRepForCachingDisplay(in: host.bounds))
        host.cacheDisplay(in: host.bounds, to: rep)
        let data = try #require(rep.representation(using: .png, properties: [:]))
        #expect(data.count > 1000)
        try data.write(to: URL(fileURLWithPath: folder).appendingPathComponent("logo-preview.png"))
    }
}

@MainActor
@Test("Sidebar drag order, multi-server menu bar custom selection, and busy indicator clearing")
func usageDragOrderMenuBarSelectionAndBusySync() throws {
    let ud = UserDefaults.standard
    let savedSidebarOrder = ud.stringArray(forKey: "usage.sidebarOrder")
    let savedMetrics = ud.dictionary(forKey: "usage.sidebarMetrics")
    defer { ud.set(savedMetrics, forKey: "usage.sidebarMetrics") }
    let savedCustom = ud.object(forKey: "usage.menuBarCustomSelection")
    let savedQuotaItems = ud.stringArray(forKey: "usage.menuBarQuotaItems")
    let savedMetricItems = ud.stringArray(forKey: "usage.menuBarMetricItems")
    defer {
        if let savedSidebarOrder { ud.set(savedSidebarOrder, forKey: "usage.sidebarOrder") } else { ud.removeObject(forKey: "usage.sidebarOrder") }
        if let savedCustom { ud.set(savedCustom, forKey: "usage.menuBarCustomSelection") } else { ud.removeObject(forKey: "usage.menuBarCustomSelection") }
        if let savedQuotaItems { ud.set(savedQuotaItems, forKey: "usage.menuBarQuotaItems") } else { ud.removeObject(forKey: "usage.menuBarQuotaItems") }
        if let savedMetricItems { ud.set(savedMetricItems, forKey: "usage.menuBarMetricItems") } else { ud.removeObject(forKey: "usage.menuBarMetricItems") }
    }
    let fleet = FleetStore(credentialStore: InMemoryCredentialStore(), database: try LoftDatabase(path: ":memory:"))
    fleet.sidebarUsageOrder = []
    fleet.resetMenuBarSelectionToAuto()
    fleet.profiles = [
        ServerProfile(id: "mac", name: "Mac", icon: "🖥️", endpoints: []),
        ServerProfile(id: "nas", name: "NAS", icon: "🗄️", endpoints: [])
    ]
    fleet.statuses["mac"] = .connected(.local, latencyMs: 1)
    fleet.statuses["nas"] = .connected(.lan, latencyMs: 8)
    fleet.currentUserByServer["mac"] = PublicUser(id: "admin", name: "Admin", role: "admin")
    fleet.currentUserByServer["nas"] = PublicUser(id: "admin", name: "Admin", role: "admin")
    fleet.quotasByServer["mac"] = try fixtureQuotas()
    fleet.quotasByServer["nas"] = try fixtureQuotas()
    fleet.metricsByServer["mac"] = try fixtureMetrics()
    fleet.metricsByServer["nas"] = try fixtureMetrics()

    // 1. Sidebar rings can be dragged freely across quota & host resources (no divider restriction)
    fleet.sidebarMetrics = [:]
    fleet.setSidebarMetric(server: "mac", metric: "disk", enabled: true)
    fleet.setSidebarMetric(server: "mac", metric: "process", enabled: false)
    #expect(fleet.orderedSidebarUsage.map(\.id) == ["quota:claude:main", "quota:codex:main", "host:cpu", "host:mem", "host:disk"])
    fleet.moveSidebarUsageRing(from: "host:cpu", to: "quota:claude:main", after: false)
    #expect(fleet.orderedSidebarUsage.map(\.id) == ["host:cpu", "quota:claude:main", "quota:codex:main", "host:mem", "host:disk"])

    fleet.setSidebarMetric(server: "mac", metric: "process", enabled: true)
    #expect(fleet.orderedSidebarUsage.last?.mark == "process")
    #expect(!fleet.sidebarMetricEnabled(server: "nas", metric: "process"))
    fleet.setSidebarMetric(server: "mac", metric: "cpu", enabled: false)
    #expect(!fleet.orderedSidebarUsage.contains { $0.mark == "cpu" })
    #expect(fleet.compactUsage.contains { $0.mark == "cpu" })

    func checkMenuContinuity() {
        var continuity = MenuBarContinuity()
        let now = ContinuousClock.now
        let original = fleet.menuBarRingItems.map(\.id)
        #expect(!original.isEmpty)
        func snapshot(_ seconds: Int) -> [String] {
            continuity.resolve(fleet.menuBarRingItems, selection: .init(fleet),
                               now: now.advanced(by: .seconds(seconds))).map(\.id)
        }
        #expect(snapshot(0) == original)
        let metrics = fleet.metricsByServer
        fleet.metricsByServer = [:]
        #expect(snapshot(1) == original && continuity.waiting.isEmpty && continuity.nextUpdate != nil)
        #expect(snapshot(40) == original && !continuity.waiting.isEmpty)
        #expect(snapshot(62) == fleet.menuBarRingItems.map(\.id))
        fleet.metricsByServer = metrics
        #expect(snapshot(63) == original && continuity.nextUpdate == nil)
        let statuses = fleet.statuses
        fleet.statuses = ["mac": .probing, "nas": .probing]
        #expect(snapshot(64) == original)
        fleet.statuses = statuses
        #expect(snapshot(65) == original && continuity.nextUpdate == nil)
        let users = fleet.currentUserByServer
        fleet.statuses = ["mac": .probing, "nas": .probing]
        fleet.currentUserByServer = [:]
        #expect(snapshot(66).isEmpty)
        fleet.currentUserByServer = users
        fleet.statuses = statuses
    }
    checkMenuContinuity()

    // 2. Custom multi-server menu bar selection builds independent status items with stable autosave names
    fleet.menuBarUseCustomSelection = true
    fleet.menuBarQuotaItems = ["*:claude:5h", "*:claude:7d", "nas:codex:5h"]
    fleet.menuBarMetricItems = ["mac:cpu", "nas:mem"]
    checkMenuContinuity()
    let barItems = fleet.menuBarRingItems
    #expect(barItems.map(\.id) == ["quota:*:claude:main", "quota:nas:codex:main", "metric:mac:cpu", "metric:nas:mem"])
    #expect(barItems[0].ring.second != nil)
    #expect(barItems[1].ring.second == nil)
    #expect(MenuBarStatusController.autosaveName(for: barItems[0].id) == MenuBarStatusController.autosaveName(for: barItems[0].id))
    #expect(MenuBarStatusController.autosaveName(for: barItems[0].id) != MenuBarStatusController.autosaveName(for: barItems[1].id))

    // 3. Duplicate quota detection across servers
    let dups = UsageRing.duplicateQuotaMap(profiles: fleet.profiles, quotasByServer: fleet.quotasByServer)
    #expect(dups["nas:claude"] == "Mac")
    #expect(dups["mac:claude"] == nil)

    // 4. Sidebar busy indicator clears cleanly for conversations, bots, and channels
    fleet.conversations = [
        ConversationSummary(serverProfileId: "mac", key: "bot:b1", title: "莫斯", botId: "b1", busy: true, updatedAt: 100)
    ]
    let botJSON = #"{"id":"b1","name":"莫斯","mainConvKey":"bot:b1","busy":true,"threads":[{"key":"bot:b1","busy":true}]}"#
    fleet.botsByServer["mac"] = [try JSONDecoder().decode(BotSummary.self, from: Data(botJSON.utf8))]
    fleet.setConversationBusy(profileId: "mac", convKey: "bot:b1", busy: false)
    #expect(fleet.conversations[0].busy == false)
    #expect(fleet.botsByServer["mac"]?[0].busy == false)
    #expect(fleet.botsByServer["mac"]?[0].threads?[0].busy == false)

    let chJSON = #"{"id":"ch_1","name":"Agent Loft","busy":true,"bots":[{"botId":"b1","name":"莫斯","busy":true}]}"#
    fleet.channelsByServer["mac"] = [try JSONDecoder().decode(ChannelSummary.self, from: Data(chJSON.utf8))]
    let bucket = fleet.channelMessageBucketKey(serverProfileId: "mac", channelId: "ch_1", topicId: nil)
    fleet.channelMessagesById[bucket] = [
        ChannelMessage(id: "m1", channelId: "ch_1", seq: 1, authorKind: "bot", authorId: "b1", authorName: "莫斯", text: "done", status: "completed", createdAt: 10, isStreaming: false)
    ]
    fleet.channelScheduleById["mac::ch::ch_1"] = []
    fleet.syncChannelBusy(profileId: "mac", channelId: "ch_1")
    #expect(fleet.channelsByServer["mac"]?[0].busy == false)
    #expect(fleet.channelsByServer["mac"]?[0].bots?[0].busy == false)
}
