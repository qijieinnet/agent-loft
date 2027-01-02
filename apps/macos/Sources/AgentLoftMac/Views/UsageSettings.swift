import Charts
import LoftKit
import SwiftUI

struct UsageSettings: View {
    @Bindable var fleet: FleetStore
    let server: String
    let page: String
    @ViewState private var period = Calendar.Component.month
    @ViewState private var date = Date()
    @ViewState private var aggregateAllServers = false
    @ViewState private var summary: UsageReport? = nil
    @ViewState private var baseline: QuotaPolicy? = nil
    @ViewState private var enabled = true
    @ViewState private var minutes = ""
    @ViewState private var busy = false
    @ViewState private var error: String? = nil
    @ViewState private var saved = false
    @ViewState private var retry = 0

    private var interval: DateInterval { Calendar(identifier: .gregorian).dateInterval(of: period, for: date)! }
    private var title: String {
        let format = Date.FormatStyle(locale: Locale(identifier: "zh_CN"), calendar: Calendar(identifier: .gregorian)).year()
        return date.formatted(period == .day ? format.month().day() : period == .month ? format.month() : format)
    }
    private var draft: QuotaPolicy? {
        guard let baseline else { return nil }
        if !enabled { return QuotaPolicy(enabled: false, minutes: baseline.minutes) }
        guard let value = Int(minutes), (0...1440).contains(value) else { return nil }
        return QuotaPolicy(enabled: true, minutes: value)
    }

    var body: some View {
        Form {
            if page == "usage" { periodPicker }
            if let error {
                HStack {
                    Text(error).foregroundStyle(.red).textSelection(.enabled)
                    Spacer()
                    if baseline == nil { Button("重试") { retry += 1 }.disabled(busy) }
                }
            }
            if busy { ProgressView().progressViewStyle(.linear) }
            if page == "quota" { picker }
            else if page == "quota-query", baseline != nil { query }
            else if let summary { UsageSummary(report: summary) }
        }
        .formStyle(.grouped)
        .task(id: "\(page)-\(period)-\(interval.start)-\(aggregateAllServers)-\(retry)") { await load() }
        .settingsSaving(busy && baseline != nil)
        .preference(key: SettingsDirty.self, value: baseline != nil && draft != baseline)
    }

    private var periodPicker: some View {
        HStack {
            Picker("周期", selection: Binding(get: { period }, set: { next in
                if next != period { period = next; date = .now }
            })) {
                Text("按日").tag(Calendar.Component.day)
                Text("按月").tag(Calendar.Component.month)
                Text("按年").tag(Calendar.Component.year)
            }.labelsHidden().pickerStyle(.segmented).frame(width: 168)
            if fleet.profiles.count > 1 {
                Picker("范围", selection: $aggregateAllServers) {
                    Text("当前服").tag(false)
                    Text("全部汇总").tag(true)
                }
                .labelsHidden()
                .pickerStyle(.segmented)
                .frame(width: 132)
            }
            Spacer()
            Button { shift(-1) } label: { Image(systemName: "chevron.left") }.accessibilityLabel("上一个周期")
            Text(title).monospacedDigit().frame(minWidth: 108)
            Button { shift(1) } label: { Image(systemName: "chevron.right") }.accessibilityLabel("下一个周期")
                .disabled(interval.end > Date())
            if interval.end <= Date() {
                Button(period == .day ? "今天" : period == .month ? "本月" : "今年") { date = .now }
            }
        }
    }

    private var query: some View {
        Section("订阅额度查询") {
            Toggle("查询额度", isOn: $enabled)
            if enabled {
                TextField("自动刷新间隔（分钟）", text: $minutes)
                if draft == nil { Text("请输入 0 至 1440 的整数").foregroundStyle(.red) }
                else if draft?.minutes == 0 { Text("仅在会话完成后或手动刷新时查询").foregroundStyle(.secondary) }
            }
            HStack {
                if saved { Label("已保存", systemImage: "checkmark").foregroundStyle(.secondary) }
                Spacer()
                Button("保存额度设置") { if let draft { Task { await save(draft) } } }
                    .buttonStyle(.borderedProminent).disabled(draft == nil || draft == baseline).keyboardShortcut("s")
            }
        }.disabled(busy).onChange(of: draft) { if draft != baseline { saved = false } }
    }

    struct Choice: Identifiable {
        let id, label: String
        let initial: Bool
    }

    var choices: [Choice] {
        (fleet.quotasByServer[server] ?? []).flatMap { quota in
            (quota.windows ?? []).enumerated().map { index, window in
                let id = fleet.quotaPreferenceKey(server: server, agent: quota.agent, window: window, index: index)
                return Choice(id: id, label: quota.label + " · " + (window.label ?? window.short ?? window.name ?? "额度"), initial: index < 2)
            }
        }
    }

    private var picker: some View {
        Section("侧边栏快捷显示") {
            LabeledContent("额度显示方式") { UsageModePicker(fleet: fleet) }
            let options = choices
            ForEach(options) { option in
                Toggle(option.label, isOn: Binding(get: { fleet.sidebarQuotaWindows[option.id] ?? option.initial },
                                                   set: { fleet.sidebarQuotaWindows[option.id] = $0 }))
            }
            if fleet.quotaPolicyByServer[server]?.enabled == false {
                Text("服务器已关闭额度查询").foregroundStyle(.secondary)
            } else {
                if options.isEmpty && !busy && error == nil { Text("暂无可显示的额度").foregroundStyle(.secondary) }
                if error == nil { Button("刷新额度") { retry += 1 }.disabled(busy) }
            }
        }
    }

    private func shift(_ offset: Int) {
        if let next = Calendar(identifier: .gregorian).date(byAdding: period, value: offset, to: interval.start) { date = next }
    }

    private func load() async {
        error = nil; busy = true; summary = nil
        defer { if !Task.isCancelled { busy = false } }
        do {
            if page == "quota" {
                await fleet.refreshQuota(for: server, force: retry > 0)
                if !Task.isCancelled { error = fleet.quotaErrors[server] }
                return
            }
            let api = try fleet.sessionClient(server)
            if page == "quota-query" {
                guard fleet.currentUserByServer[server]?.role == "admin" else { return }
                let cfg = try await api.settings(["config"])
                try Task.checkCancellation()
                apply(cfg["web"])
            } else {
                let formatter = DateFormatter()
                formatter.locale = Locale(identifier: "en_US_POSIX")
                formatter.dateFormat = "yyyy-MM-dd"
                let range = interval
                let queryItems = [
                    URLQueryItem(name: "from", value: formatter.string(from: range.start)),
                    URLQueryItem(name: "to", value: formatter.string(from: range.end.addingTimeInterval(-1)))
                ]
                if aggregateAllServers && fleet.profiles.count > 1 {
                    var batches: [(serverId: String, serverName: String, data: SettingValue, agents: [AgentDescriptor])] = []
                    for profile in fleet.profiles where fleet.statuses[profile.id]?.isConnected == true {
                        guard let client = try? fleet.sessionClient(profile.id) else { continue }
                        if let res = try? await client.settings(["usage"], query: queryItems) {
                            batches.append((profile.id, "\(profile.icon) \(profile.name)", res, fleet.agentsByServer[profile.id] ?? []))
                        }
                    }
                    try Task.checkCancellation()
                    summary = UsageReport(aggregating: batches, period: period, date: range.start)
                } else {
                    let result = try await api.settings(["usage"], query: queryItems)
                    try Task.checkCancellation()
                    summary = UsageReport(result, period: period, date: range.start, agents: fleet.agentsByServer[server] ?? [])
                }
            }
        } catch { if !Task.isCancelled { self.error = error.localizedDescription } }
    }

    private func apply(_ web: SettingValue) {
        let policy = QuotaPolicy(enabled: web["quotaEnabled"].bool ?? true, minutes: web["quotaRefreshMin"].int ?? 10)
        baseline = policy; enabled = policy.enabled; minutes = String(policy.minutes)
        fleet.configureQuota(for: server, policy: policy)
    }

    private func save(_ policy: QuotaPolicy) async {
        guard !busy, fleet.currentUserByServer[server]?.role == "admin" else { return }
        let owner = fleet.currentUserByServer[server]?.id
        busy = true; error = nil
        defer { busy = false }
        do {
            let api = try fleet.sessionClient(server)
            let result = try await api.settings(["config"], method: "PUT", body: ["web": .object([
                "quotaEnabled": .bool(policy.enabled), "quotaRefreshMin": .number(Double(policy.minutes))])])
            guard try fleet.sessionClient(server) === api, fleet.currentUserByServer[server]?.id == owner else { return }
            apply(result["web"])
            saved = true
            if enabled { Task { await fleet.refreshQuota(for: server) } }
        } catch { self.error = error.localizedDescription }
    }
}

struct UsageReport {
    struct Total {
        var tokens = 0
        var cost = 0.0
        mutating func add(_ count: Int, _ usd: Double) { tokens += count; cost += usd }
        var price: String { cost == 0 ? "—" : String(format: "$%.2f", cost) }
    }
    struct Group: Identifiable {
        let id, name: String
        let value: Total
    }
    static let parts = [("input", "输入"), ("cacheWrite", "缓存写入"), ("cacheRead", "缓存读取"), ("output", "输出")]
    let admin, includesLocal: Bool
    var total = Total()
    var unpriced = 0
    var estimated = 0.0
    var reasoning = 0
    var composition: [String: Int] = [:]
    let activeDays: Int
    let trend, servers, engines, models, members: [Group]

    init(_ data: SettingValue, period: Calendar.Component, date: Date, agents: [AgentDescriptor]) {
        self.init(aggregating: [(serverId: "", serverName: "", data: data, agents: agents)], period: period, date: date)
    }

    init(aggregating batches: [(serverId: String, serverName: String, data: SettingValue, agents: [AgentDescriptor])], period: Calendar.Component, date: Date) {
        let isMulti = batches.count > 1 || (batches.count == 1 && !batches[0].serverId.isEmpty)
        admin = batches.contains { $0.data["admin"].bool == true }
        includesLocal = batches.contains { $0.data["admin"].bool == true && $0.data["localUsageIncluded"].bool == true }
        var days = Set<String>()
        var byServer = [String: Total]()
        var serverLabels = [String: String]()
        var byEngine = [String: Total](), byModel = [String: Total](), byOwner = [String: Total](), buckets = [Int: Total]()
        var userNames = [String: String]()
        var allAgents = [AgentDescriptor]()
        var hasLocal = false

        for batch in batches {
            allAgents.append(contentsOf: batch.agents)
            let batchAdmin = batch.data["admin"].bool == true
            if isMulti && !batch.serverId.isEmpty {
                serverLabels[batch.serverId] = batch.serverName
            }
            for row in batch.data["rows"].array {
                var count = 0
                for (key, _) in Self.parts {
                    let n = row[key].int ?? 0
                    composition[key, default: 0] += n; count += n
                }
                let usd = row["costUsd"].double ?? 0
                reasoning += row["reasoning"].int ?? 0
                if row["estimated"].bool == true { estimated += usd }
                if usd == 0 { unpriced += count }
                total.add(count, usd)
                if isMulti && !batch.serverId.isEmpty {
                    byServer[batch.serverId, default: Total()].add(count, usd)
                }
                let source = row["source"].string ?? ""
                if !source.isEmpty { hasLocal = true }
                else if batchAdmin {
                    let owner = row["owner"].string ?? ""
                    let ownerKey = isMulti && !batch.serverId.isEmpty ? "\(batch.serverId):\(owner)" : owner
                    if !owner.isEmpty, let name = batch.data["users"][owner].string {
                        userNames[ownerKey] = isMulti ? "\(name)（\(batch.serverName)）" : name
                    }
                    byOwner[ownerKey, default: Total()].add(count, usd)
                }
                let engine = row["agent"].string ?? "未知"
                byEngine[engine + "/" + source, default: Total()].add(count, usd)
                byModel[row["model"].string ?? "", default: Total()].add(count, usd)
                if let day = row["day"].string {
                    days.insert(day)
                    let unit = period == .year ? day.prefix(7).suffix(2) : day.suffix(2)
                    if let index = Int(unit) { buckets[index, default: Total()].add(count, usd) }
                }
            }
        }
        activeDays = days.count
        let range = Calendar(identifier: .gregorian).range(of: .day, in: .month, for: date)
        let size = period == .year ? 12 : period == .month ? range?.count ?? 0 : 0
        trend = (0..<size).map { i in
            Group(id: String(i + 1), name: "\(i + 1)" + (period == .year ? "月" : "日"), value: buckets[i + 1] ?? Total())
        }
        func groups(_ values: [String: Total], name: (String) -> String) -> [Group] {
            values.map { Group(id: $0.key, name: name($0.key), value: $0.value) }.sorted {
                $0.value.tokens == $1.value.tokens ? $0.id < $1.id : $0.value.tokens > $1.value.tokens
            }
        }
        servers = isMulti ? groups(byServer) { serverLabels[$0] ?? $0 } : []
        engines = groups(byEngine) { key in
            let pieces = key.components(separatedBy: "/")
            let id = pieces[0], source = pieces[1]
            let label = allAgents.first { $0.id == id }?.label ?? id
            if source.isEmpty { return hasLocal ? label + " · Agent Loft" : label }
            return label + " · " + (["desktop": "桌面端", "cli": "CLI", "other": "其他"][source] ?? source)
        }
        models = groups(byModel) { $0.isEmpty ? "未记录模型" : $0 }
        members = byOwner.keys.contains(where: { !$0.isEmpty }) ? groups(byOwner) {
            if $0.isEmpty || $0.hasSuffix(":") { return "未归属（飞书等）" }
            return userNames[$0] ?? "已删除的用户"
        } : []
    }
}

private struct UsageSummary: View {
    let report: UsageReport
    private var total: UsageReport.Total { report.total }
    var body: some View {
        Section(report.admin ? "实例用量与参考费用" : "我的用量与参考费用") {
            if total.tokens == 0 { Text("此周期没有用量记录").foregroundStyle(.secondary) }
            else {
                HStack(spacing: 16) {
                    metric("Token 合计", total.tokens.formatted())
                    Divider()
                    metric("参考费用", total.price).help(String(format: "$%.4f，其中按单价估算 $%.4f", total.cost, report.estimated))
                    Divider()
                    if report.trend.isEmpty { metric("输出", (report.composition["output"] ?? 0).formatted()) }
                    else { metric("日均 Token", Int((Double(total.tokens) / Double(max(1, report.activeDays))).rounded()).formatted())
                        .help("按有用量的 \(report.activeDays) 天计算") }
                }
                if !report.trend.isEmpty { UsageTrend(items: report.trend) }
                ForEach(UsageReport.parts, id: \.0) { key, name in
                    if let sum = report.composition[key], sum > 0 {
                        HStack {
                            Text(name).frame(width: 65, alignment: .leading)
                            if key == "output" && report.reasoning > 0 { Text("含推理 \(report.reasoning.formatted())").font(.caption).foregroundStyle(.secondary) }
                            meter(sum)
                        }
                    }
                }
            }
            VStack(alignment: .leading, spacing: 4) {
                Text("按 API 价格估算，不代表订阅账单。")
                if report.includesLocal { Text("包含服务端本机的桌面端和 CLI 历史用量，按服务器时区统计，已排除重复会话。") }
                if report.unpriced > 0 { Text("\(report.unpriced.formatted()) Token 缺少单价，未计入金额。") }
            }.font(.caption).foregroundStyle(.secondary)
        }
        if total.tokens > 0 {
            if !report.servers.isEmpty { breakdown("按服务器", report.servers) }
            breakdown("按引擎", report.engines)
            breakdown("按模型", report.models)
            if !report.members.isEmpty { breakdown("按成员", report.members) }
        }
    }

    private func metric(_ title: String, _ value: String) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title).font(.caption).foregroundStyle(.secondary)
            Text(value).font(.title3.weight(.semibold)).monospacedDigit().lineLimit(1).minimumScaleFactor(0.7)
        }.frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder private func meter(_ n: Int) -> some View {
        let ratio = Double(n) / Double(total.tokens)
        ProgressView(value: ratio).frame(minWidth: 40)
        Text(n.formatted()).monospacedDigit().frame(minWidth: 80, alignment: .trailing)
        Text(ratio > 0 && ratio < 0.01 ? "<1%" : ratio.formatted(.percent.precision(.fractionLength(0))))
            .monospacedDigit().foregroundStyle(.secondary).frame(width: 46, alignment: .trailing)
    }

    private func breakdown(_ label: String, _ items: [UsageReport.Group]) -> some View {
        Section(label) {
            ForEach(items) { item in
                HStack {
                    Text(item.name).lineLimit(1).truncationMode(.middle).frame(maxWidth: 166, alignment: .leading).help(item.name)
                    meter(item.value.tokens)
                    Text(item.value.price).monospacedDigit().frame(minWidth: 80, alignment: .trailing)
                }
            }
        }
    }
}

private struct UsageTrend: View {
    let items: [UsageReport.Group]
    @ViewState private var hover: String? = nil

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let item = items.first(where: { $0.id == hover }) {
                Text(item.name + " · " + (item.value.tokens > 0 ? item.value.tokens.formatted() + " tokens · " + item.value.price : "没有用量"))
            } else { Text("最高 \(items.map(\.value.tokens).max()?.formatted() ?? "0") tokens").foregroundStyle(.secondary) }
            Chart(items) { item in
                BarMark(x: .value("日期", item.id), y: .value("Tokens", item.value.tokens))
                    .cornerRadius(3).opacity(hover == nil || hover == item.id ? 1 : 0.35)
            }
            .chartXAxis {
                AxisMarks(values: items.compactMap { item in
                    items.count == 12 || item.id == "1" || (Int(item.id) ?? 0) % 5 == 0 ? item.id : nil
                }) { AxisValueLabel() }
            }
            .chartOverlay { proxy in
                GeometryReader { geo in
                    Color.clear.contentShape(Rectangle()).onContinuousHover { phase in
                        if case .active(let location) = phase, let plot = proxy.plotFrame, geo[plot].contains(location) {
                            hover = proxy.value(atX: location.x - geo[plot].minX, as: String.self)
                        } else { hover = nil }
                    }
                }
            }.frame(height: 130)
        }.font(.caption.monospacedDigit())
    }
}
