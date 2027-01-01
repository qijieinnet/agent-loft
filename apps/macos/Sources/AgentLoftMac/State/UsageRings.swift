import Foundation
import LoftKit

struct QuotaPolicy: Equatable {
    var enabled: Bool
    var minutes: Int

    func delay(afterTurn: Bool, lastUpdate: Date?, now: Date = .now) -> TimeInterval? {
        guard enabled else { return nil }
        if afterTurn { return max(10, 61 - (lastUpdate.map { now.timeIntervalSince($0) } ?? 61)) }
        return minutes > 0 ? Double(minutes) * 60 : nil
    }
}

/// Both surfaces use the same percentages. Quotas default to remaining, host resources
/// always show consumption. Missing readings never turn into an apparently full allowance.
struct UsageRing: Identifiable, Equatable, Sendable {
    struct Reading: Equatable, Sendable {
        let label: String
        let percent: Int
        let detail: String?

        var summary: String { "\(label) \(percent)%" }
    }

    let id: String
    let mark: String
    let title: String
    let first: Reading
    let second: Reading?
    var isMetric: Bool { id.hasPrefix("host:") }
    var readings: [Reading] { [first, second].compactMap { $0 } }

    var help: String {
        ([title] + readings.map { [$0.summary, $0.detail].compactMap { $0 }.joined(separator: " · ") })
            .joined(separator: "\n")
    }

    static func windowSlot(_ w: QuotaWindowDTO) -> String? {
        for raw in [w.windowID, w.short] {
            guard let text = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty else { continue }
            let lower = text.lowercased()
            if lower == "5h" || lower.hasSuffix("-5h") || lower.hasSuffix("_5h") || lower.hasSuffix(" 5h") {
                return "5h"
            }
            if lower == "7d" || lower == "weekly"
                || lower.hasSuffix("-7d") || lower.hasSuffix("_7d") || lower.hasSuffix(" 7d")
                || lower.hasSuffix("-weekly") || lower.hasSuffix("_weekly") || lower.hasSuffix(" weekly") {
                return "7d"
            }
        }
        return nil
    }

    static func agyGroup(_ w: QuotaWindowDTO) -> String {
        let id = (w.windowID ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let short = (w.short ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if id == "gemini" || id.hasPrefix("gemini-") || id.hasPrefix("gemini_") || short == "g" || short.hasPrefix("g ") {
            return "gemini"
        }
        if id == "3p" || id.hasPrefix("3p-") || id.hasPrefix("3p_") || short == "3p" || short.hasPrefix("3p ") {
            return "3p"
        }
        return "other"
    }

    static func resetDescription(for w: QuotaWindowDTO) -> String? {
        if let text = w.resetText, !text.isEmpty { return text }
        guard let ts = w.resetsAt else { return nil }
        let target = Date(timeIntervalSince1970: Double(ts) / 1000)
        if target <= Date() { return "即将重置" }
        let cal = Calendar.current
        let timeFmt = DateFormatter()
        timeFmt.locale = Locale(identifier: "zh_CN")
        timeFmt.dateFormat = "HH:mm"
        let hm = timeFmt.string(from: target)
        if cal.isDateInToday(target) {
            return "\(hm) 重置"
        }
        if cal.isDateInTomorrow(target) {
            return "明天 \(hm) 重置"
        }
        let dateFmt = DateFormatter()
        dateFmt.locale = Locale(identifier: "zh_CN")
        dateFmt.dateFormat = cal.component(.year, from: target) == cal.component(.year, from: Date())
            ? "M月d日 HH:mm" : "yyyy年M月d日 HH:mm"
        return "\(dateFmt.string(from: target)) 重置"
    }

    static func quotaRings(_ quotas: [AgentQuotaDTO], used: Bool,
                           include: (String, QuotaWindowDTO, Int) -> Bool = { _, _, _ in true }) -> [Self] {
        var result: [Self] = []
        for quota in quotas {
            let windows = (quota.windows ?? []).enumerated().compactMap { i, window -> QuotaWindowDTO? in
                guard include(quota.agent, window, i),
                      [window.percent, window.usedPercent, window.remainingPercent].contains(where: { $0?.isFinite == true }) else { return nil }
                return window
            }
            func reading(_ w: QuotaWindowDTO) -> Reading {
                let percent = Int(w.displayPercentUsed.rounded())
                return Reading(
                    label: w.label ?? w.short ?? w.name ?? "额度",
                    percent: used ? percent : 100 - percent,
                    detail: resetDescription(for: w)
                )
            }
            // Scoped weekly limits (e.g. Opus) must not replace the primary 7d arc.
            func slot(_ w: QuotaWindowDTO) -> String {
                (w.windowID ?? w.short ?? "").lowercased()
            }
            let groups = quota.agent == "agy" ? ["gemini-", "3p-"] : [""]
            var paired = Set<Int>()
            for group in groups {
                let top = windows.indices.first { slot(windows[$0]) == group + "5h" }
                let bottom = windows.indices.first { [group + "7d", group + "weekly"].contains(slot(windows[$0])) }
                let indices = [top, bottom].compactMap { $0 }
                guard let first = indices.first else { continue }
                paired.formUnion(indices)
                result.append(Self(id: "quota:\(quota.agent):\(group)main", mark: quota.agent, title: quota.label,
                                   first: reading(windows[first]), second: indices.dropFirst().first.map { reading(windows[$0]) }))
            }
            for i in windows.indices where !paired.contains(i) {
                result.append(Self(id: "quota:\(quota.agent):\(i)", mark: quota.agent, title: quota.label,
                                   first: reading(windows[i]), second: nil))
            }
        }
        return result
    }

    static func hostRings(_ sample: SystemMetricsDTO, sidebar: Bool = false) -> [Self] {
        var result: [Self] = []
        func append(_ mark: String, _ title: String, _ value: Double, _ detail: String) {
            guard value.isFinite else { return }
            let reading = Reading(label: "已用", percent: Int(min(100, max(0, value)).rounded()), detail: detail)
            result.append(Self(id: "host:" + mark, mark: mark, title: title, first: reading, second: nil))
        }
        func capacity(_ used: Int64, _ total: Int64) -> String {
            [used, total].map { ByteCountFormatter.string(fromByteCount: $0, countStyle: .memory) }
                .joined(separator: " / ")
        }
        append("cpu", "CPU", sample.cpu.percent, "\(sample.cpu.cores) 核")
        append("mem", "内存", sample.memory.percent, capacity(sample.memory.usedBytes, sample.memory.totalBytes))
        if let disk = sample.disk {
            append("disk", "磁盘", disk.percent, capacity(disk.usedBytes, disk.totalBytes))
        }
        if sidebar {
            if let load = sample.cpu.loadAvg?.first, sample.cpu.cores > 0 {
                append("load", "负载", load * 100 / Double(sample.cpu.cores), String(format: "1 分钟 %.2f · %d 核", load, sample.cpu.cores))
            }
            if sample.memory.totalBytes > 0 {
                let rss = sample.process.rssBytes
                append("process", "服务进程", Double(rss) * 100 / Double(sample.memory.totalBytes),
                       "RSS " + ByteCountFormatter.string(fromByteCount: rss, countStyle: .memory))
            }
        }
        return result
    }

    /// Keep menu width predictable. Extra model-specific windows remain in the details panel.
    static func compact(_ rings: [Self]) -> [Self] {
        var seen = Set<String>()
        let quotas = rings.filter { !$0.isMetric && seen.insert($0.mark).inserted }
        return Array(quotas.prefix(4)) + rings.filter(\.isMetric)
    }

    /// Applies user's persisted drag order while keeping any newly added items appended at the end.
    static func ordered(_ rings: [Self], savedOrder: [String]) -> [Self] {
        guard !savedOrder.isEmpty else { return rings }
        let byId = Dictionary(uniqueKeysWithValues: rings.map { ($0.id, $0) })
        var seen = Set<String>()
        var out: [Self] = []
        for id in savedOrder {
            if let ring = byId[id], seen.insert(id).inserted {
                out.append(ring)
            }
        }
        for ring in rings where seen.insert(ring.id).inserted {
            out.append(ring)
        }
        return out
    }

    /// Matches Electron `quotaChoices`: provides canonical Claude/Codex 5h & 7d options plus all discovered windows.
    struct QuotaChoice: Identifiable, Equatable, Sendable {
        let key: String // "<agent>:<windowId>"
        let agent: String
        let windowId: String
        let label: String
        var id: String { key }
    }

    static func quotaChoices(from quotasList: [[AgentQuotaDTO]]) -> [QuotaChoice] {
        var seen = Set<String>()
        var result: [QuotaChoice] = []
        func add(agent: String, name: String, windowId: String, label: String) {
            let trimmed = windowId.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { return }
            let encoded = trimmed.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(CharacterSet(charactersIn: "-_."))) ?? trimmed
            let key = "\(agent):\(encoded)"
            guard seen.insert(key).inserted else { return }
            result.append(QuotaChoice(key: key, agent: agent, windowId: trimmed, label: "\(name) · \(label)"))
        }
        add(agent: "claude", name: "Claude", windowId: "5h", label: "5 小时")
        add(agent: "claude", name: "Claude", windowId: "7d", label: "每周")
        add(agent: "codex", name: "Codex", windowId: "5h", label: "5 小时")
        add(agent: "codex", name: "Codex", windowId: "7d", label: "每周")
        for quotas in quotasList {
            for q in quotas {
                for w in q.windows ?? [] {
                    let wid = w.windowID ?? w.short ?? ""
                    let wLabel = w.label ?? w.short ?? w.name ?? wid
                    add(agent: q.agent, name: q.label, windowId: wid, label: wLabel)
                }
            }
        }
        return result
    }

    /// Matches Electron `duplicateQuotas`: maps `"<serverId>:<agent>"` -> first server's name when identical account/quota appears on multiple hosts.
    static func duplicateQuotaMap(profiles: [ServerProfile], quotasByServer: [String: [AgentQuotaDTO]]) -> [String: String] {
        var seen: [String: String] = [:]
        var dup: [String: String] = [:]
        for profile in profiles {
            for q in quotasByServer[profile.id] ?? [] {
                let winSig = (q.windows ?? []).map { w in
                    "\(w.short ?? w.windowID ?? ""):\(Int(w.displayPercentUsed.rounded())):\((w.resetsAt ?? 0) / 60_000)"
                }.joined(separator: "|")
                let sig = "\(q.agent)::\(q.plan ?? "")::\(winSig)"
                if let firstServer = seen[sig] {
                    dup["\(profile.id):\(q.agent)"] = firstServer
                } else {
                    seen[sig] = profile.name
                }
            }
        }
        return dup
    }
}

/// Represents one independent status-bar ring item in the macOS top menu bar (`NSStatusItem`).
struct MenuBarRingItem: Identifiable, Equatable, Sendable {
    /// Globally stable identifier used for `NSStatusItem.autosaveName` so macOS remembers `⌘`-dragged position.
    let id: String
    let serverId: String?
    let serverName: String?
    let ring: UsageRing

    var signature: String {
        let p1 = ring.first.percent
        let p2 = ring.second?.percent ?? -1
        return "\(ring.mark):\(p1):\(p2)"
    }
}

extension FleetStore {
    func usageRings(for id: String) -> [UsageRing] {
        guard networkSnapshot.isSatisfied, statuses[id]?.isConnected == true else { return [] }
        var rings = UsageRing.quotaRings(quotasByServer[id] ?? [], used: showUsedQuota)
        if canMonitor(id), let metrics = metricsByServer[id] {
            rings += UsageRing.hostRings(metrics)
        }
        return rings
    }

    var compactUsage: [UsageRing] {
        guard let profile = usageProfile else { return [] }
        return UsageRing.compact(usageRings(for: profile.id))
    }

    /// Sidebar bottom-left rings ordered according to the user's persisted drag arrangement (no divider, mixed freely).
    func quotaPreferenceKey(server: String, agent: String, window: QuotaWindowDTO, index: Int) -> String {
        [server, currentUserByServer[server]?.id ?? "", agent, window.windowID ?? window.short ?? String(index)].joined(separator: "::")
    }

    private func metricKey(_ server: String, _ metric: String) -> String {
        [server, currentUserByServer[server]?.id ?? "", metric].joined(separator: "::")
    }

    func sidebarMetricEnabled(server: String, metric: String) -> Bool {
        sidebarMetrics[metricKey(server, metric)] ?? (metric == "cpu" || metric == "mem")
    }

    func setSidebarMetric(server: String, metric: String, enabled: Bool) {
        sidebarMetrics[metricKey(server, metric)] = enabled
    }

    var orderedSidebarUsage: [UsageRing] {
        guard let server = usageProfile?.id, networkSnapshot.isSatisfied, statuses[server]?.isConnected == true else { return [] }
        var rings = UsageRing.quotaRings(quotasByServer[server] ?? [], used: showUsedQuota) { agent, window, index in
            sidebarQuotaWindows[quotaPreferenceKey(server: server, agent: agent, window: window, index: index)] ?? (index < 2)
        }
        if canMonitor(server), let metrics = metricsByServer[server] {
            rings += UsageRing.hostRings(metrics, sidebar: true).filter { sidebarMetricEnabled(server: server, metric: $0.mark) }
        }
        return UsageRing.ordered(rings, savedOrder: sidebarUsageOrder)
    }

    func moveSidebarUsageRing(from fromId: String, to targetId: String, after: Bool) {
        guard fromId != targetId else { return }
        let visible = orderedSidebarUsage.map(\.id)
        var full: [String] = []
        var seen = Set<String>()
        for id in sidebarUsageOrder + visible where seen.insert(id).inserted {
            full.append(id)
        }
        guard let fromIdx = full.firstIndex(of: fromId) else { return }
        full.remove(at: fromIdx)
        if let targetIdx = full.firstIndex(of: targetId) {
            full.insert(fromId, at: after ? targetIdx + 1 : targetIdx)
        } else {
            full.append(fromId)
        }
        sidebarUsageOrder = full
    }

    /// Builds the independent status-bar items for the macOS menu bar.
    /// - When `menuBarUseCustomSelection` is `false`, mirrors the active server's compact rings.
    /// - When `menuBarUseCustomSelection` is `true`, builds exact per-server / global-highest items from `menuBarQuotaItems` & `menuBarMetricItems`.
    var menuBarRingItems: [MenuBarRingItem] {
        guard networkSnapshot.isSatisfied else { return [] }
        if !menuBarUseCustomSelection {
            guard let profile = usageProfile else { return [] }
            return orderedSidebarUsage.map { ring in
                MenuBarRingItem(
                    id: "auto:\(ring.id)",
                    serverId: profile.id,
                    serverName: profile.name,
                    ring: ring
                )
            }
        }

        var result: [MenuBarRingItem] = []

        // 1. Selected subscription quota items (grouped by scope + agent + agy group, pairing 5h + 7d into dual arcs)
        struct QuotaCandidate {
            let scope: String
            let serverName: String?
            let agent: String
            let label: String
            let window: QuotaWindowDTO
            let usedPercent: Double
        }

        let selectedQuotaSet = Set(menuBarQuotaItems)
        var bestByKey: [String: QuotaCandidate] = [:]
        for profile in profiles where statuses[profile.id]?.isConnected == true {
            for q in quotasByServer[profile.id] ?? [] {
                for w in q.windows ?? [] {
                    guard [w.percent, w.usedPercent, w.remainingPercent].contains(where: { $0?.isFinite == true }) else { continue }
                    let rawId = (w.windowID ?? w.short ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    guard !rawId.isEmpty else { continue }
                    let encoded = rawId.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(CharacterSet(charactersIn: "-_."))) ?? rawId
                    let suffix = "\(q.agent):\(encoded)"
                    let used = w.displayPercentUsed
                    for scope in ["*", profile.id] {
                        let key = "\(scope):\(suffix)"
                        guard selectedQuotaSet.contains(key) else { continue }
                        if let existing = bestByKey[key], existing.usedPercent >= used { continue }
                        bestByKey[key] = QuotaCandidate(
                            scope: scope,
                            serverName: scope == "*" ? "全部服务器" : profile.name,
                            agent: q.agent,
                            label: q.label,
                            window: w,
                            usedPercent: used
                        )
                    }
                }
            }
        }

        struct GroupedQuota {
            let key: String
            let scope: String
            let serverName: String?
            let agent: String
            let title: String
            var top: UsageRing.Reading?
            var bottom: UsageRing.Reading?
            var single: UsageRing.Reading?
        }

        var groupedOrder: [String] = []
        var groupedMap: [String: GroupedQuota] = [:]
        for key in menuBarQuotaItems {
            guard let cand = bestByKey[key] else { continue }
            let slot = UsageRing.windowSlot(cand.window)
            let group: String
            if cand.agent == "agy" {
                group = UsageRing.agyGroup(cand.window)
            } else if slot != nil {
                group = "main"
            } else {
                group = cand.window.windowID ?? cand.window.short ?? "other"
            }
            let groupKey = "quota:\(cand.scope):\(cand.agent):\(group)"
            let usedInt = Int(cand.usedPercent.rounded())
            let reading = UsageRing.Reading(
                label: cand.window.label ?? cand.window.short ?? cand.window.name ?? "额度",
                percent: showUsedQuota ? usedInt : 100 - usedInt,
                detail: UsageRing.resetDescription(for: cand.window)
            )
            var entry = groupedMap[groupKey] ?? GroupedQuota(
                key: groupKey,
                scope: cand.scope,
                serverName: cand.serverName,
                agent: cand.agent,
                title: cand.label
            )
            if groupedMap[groupKey] == nil {
                groupedOrder.append(groupKey)
            }
            if slot == "5h" {
                entry.top = reading
            } else if slot == "7d" {
                entry.bottom = reading
            } else {
                entry.single = reading
            }
            groupedMap[groupKey] = entry
        }

        for gKey in groupedOrder {
            guard let g = groupedMap[gKey] else { continue }
            let first: UsageRing.Reading
            let second: UsageRing.Reading?
            if let t = g.top, let b = g.bottom {
                first = t
                second = b
            } else if let only = g.single ?? g.top ?? g.bottom {
                first = only
                second = nil
            } else {
                continue
            }
            let ring = UsageRing(id: g.key, mark: g.agent, title: g.title, first: first, second: second)
            result.append(MenuBarRingItem(
                id: g.key,
                serverId: g.scope == "*" ? nil : g.scope,
                serverName: g.serverName,
                ring: ring
            ))
        }

        // 2. Selected per-server host resource items (`<serverId>:cpu|mem|disk`)
        var seenMetrics = Set<String>()
        for key in menuBarMetricItems where seenMetrics.insert(key).inserted {
            let parts = key.split(separator: ":")
            guard parts.count == 2 else { continue }
            let serverId = String(parts[0])
            let metric = String(parts[1])
            guard canMonitor(serverId),
                  let profile = profiles.first(where: { $0.id == serverId }),
                  let sample = metricsByServer[serverId],
                  let ring = UsageRing.hostRings(sample).first(where: { $0.mark == metric }) else {
                continue
            }
            result.append(MenuBarRingItem(
                id: "metric:\(serverId):\(metric)",
                serverId: serverId,
                serverName: profile.name,
                ring: ring
            ))
        }

        return result
    }

    func toggleMenuBarQuotaItem(_ key: String) {
        if !menuBarUseCustomSelection {
            seedCustomMenuBarSelectionFromCurrent()
        }
        if let idx = menuBarQuotaItems.firstIndex(of: key) {
            menuBarQuotaItems.remove(at: idx)
        } else {
            menuBarQuotaItems.append(key)
        }
    }

    func toggleMenuBarMetricItem(_ key: String) {
        if !menuBarUseCustomSelection {
            seedCustomMenuBarSelectionFromCurrent()
        }
        if let idx = menuBarMetricItems.firstIndex(of: key) {
            menuBarMetricItems.remove(at: idx)
        } else {
            menuBarMetricItems.append(key)
            if let serverId = key.split(separator: ":").first.map(String.init) {
                Task { await refreshMetrics(for: serverId) }
            }
        }
    }

    func resetMenuBarSelectionToAuto() {
        menuBarUseCustomSelection = false
        menuBarQuotaItems = []
        menuBarMetricItems = []
    }

    private func seedCustomMenuBarSelectionFromCurrent() {
        menuBarUseCustomSelection = true
        guard menuBarQuotaItems.isEmpty && menuBarMetricItems.isEmpty,
              let profile = usageProfile else { return }
        var qKeys: [String] = []
        for q in quotasByServer[profile.id] ?? [] {
            for w in (q.windows ?? []).prefix(2) {
                let rawId = (w.windowID ?? w.short ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                guard !rawId.isEmpty else { continue }
                let encoded = rawId.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(CharacterSet(charactersIn: "-_."))) ?? rawId
                qKeys.append("\(profile.id):\(q.agent):\(encoded)")
            }
        }
        var mKeys: [String] = []
        if canMonitor(profile.id), let sample = metricsByServer[profile.id] {
            for r in UsageRing.hostRings(sample) {
                mKeys.append("\(profile.id):\(r.mark)")
            }
        }
        menuBarQuotaItems = qKeys
        menuBarMetricItems = mKeys
    }
}

/// Hold existing NSStatusItems across a short sampling gap, never across a change of owner or selection.
struct MenuBarContinuity {
    struct Selection: Equatable {
        let follow: String?
        let quotaKeys, metricKeys: [String]
        let metrics, windows: [String: Bool]
        let accounts: [String: String]
        let disabledQuotas, disabledMetrics: Set<String>

        @MainActor init(_ fleet: FleetStore) {
            let custom = fleet.menuBarUseCustomSelection
            let followed = custom ? nil : fleet.usageProfile?.id
            follow = followed
            quotaKeys = custom ? fleet.menuBarQuotaItems : []
            metricKeys = custom ? fleet.menuBarMetricItems : []
            metrics = custom ? [:] : fleet.sidebarMetrics
            windows = custom ? [:] : fleet.sidebarQuotaWindows
            let servers = fleet.profiles.map(\.id).filter { custom || $0 == followed }
            var users = [String: String]()
            var disabled = Set<String>()
            for id in servers {
                guard let user = fleet.currentUserByServer[id] else { continue }
                switch fleet.statuses[id] {
                case .authRequired, .gatewayAuthRequired, .setupRequired, .serverUpgradeRequired: continue
                default: users[id] = user.id
                }
                if user.role != "admin" || fleet.metricsUnavailable.contains(id) { disabled.insert(id) }
            }
            accounts = users
            disabledMetrics = disabled
            disabledQuotas = Set(servers.filter { fleet.quotaPolicyByServer[$0]?.enabled == false })
        }
    }

    private var selection: Selection?
    private var last: [MenuBarRingItem] = []
    private var missingSince: [String: ContinuousClock.Instant] = [:]
    private(set) var waiting = Set<String>()
    private(set) var nextUpdate: ContinuousClock.Instant?

    mutating func resolve(_ live: [MenuBarRingItem], selection next: Selection,
                          now: ContinuousClock.Instant = .now) -> [MenuBarRingItem] {
        defer { selection = next }
        waiting.removeAll()
        nextUpdate = nil
        guard selection == next else {
            missingSince.removeAll()
            last = live
            return live
        }
        let active = Set(live.map(\.id))
        var result = live
        for (index, item) in last.enumerated() where !active.contains(item.id) {
            // Brief reconnects should not even redraw the ring. Longer gaps show an empty track.
            let start = missingSince[item.id] ?? now
            let placeholder = start.advanced(by: .seconds(3))
            let expiry = start.advanced(by: .seconds(60))
            guard now < expiry else {
                missingSince[item.id] = nil
                continue
            }
            missingSince[item.id] = start
            if now >= placeholder { waiting.insert(item.id) }
            let deadline = now < placeholder ? placeholder : expiry
            nextUpdate = min(nextUpdate ?? deadline, deadline)
            result.insert(item, at: min(index, result.count))
        }
        for id in active { missingSince[id] = nil }
        last = result
        return result
    }
}
