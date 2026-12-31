import Charts
import LoftKit
import SwiftUI

struct UsageSettings: View {
    @Bindable var fleet: FleetStore
    let server: String
    let page: String
    @ViewState private var period = Calendar.Component.month
    @ViewState private var date = Date()
    @ViewState private var data: SettingValue = .null
    @ViewState private var enabled = false
    @ViewState private var minutes = 10
    @ViewState private var busy = false
    @ViewState private var error: String? = nil
    @ViewState private var saved = false
    @ViewState private var retry = 0

    private var calendar: Calendar { Calendar(identifier: .gregorian) }
    private var interval: DateInterval { calendar.dateInterval(of: period, for: date)! }
    private var title: String {
        let format = Date.FormatStyle(locale: Locale(identifier: "zh_CN"), calendar: calendar).year()
        return date.formatted(period == .day ? format.month().day() : period == .month ? format.month() : format)
    }

    var body: some View {
        Form {
            if page == "usage" {
                HStack {
                    Picker("周期", selection: $period) {
                        Text("日").tag(Calendar.Component.day)
                        Text("月").tag(Calendar.Component.month)
                        Text("年").tag(Calendar.Component.year)
                    }.labelsHidden().pickerStyle(.segmented).frame(width: 148)
                    Spacer()
                    Button { shift(-1) } label: { Image(systemName: "chevron.left") }.accessibilityLabel("上一个周期")
                    Text(title).monospacedDigit().frame(minWidth: 108)
                    Button { shift(1) } label: { Image(systemName: "chevron.right") }.accessibilityLabel("下一个周期")
                        .disabled(interval.end > Date())
                    Button("当前") { date = Date() }.disabled(interval.end > Date())
                }
            }
            if let error {
                HStack { Text(error).foregroundStyle(.red); Spacer(); Button("重试") { retry += 1 } }
            }
            if busy { ProgressView().progressViewStyle(.linear) }
            if page == "quota" { picker }
            else if page == "quota-query" && data != .null {
                Section("订阅额度查询") {
                    Toggle("查询额度", isOn: $enabled)
                    if enabled {
                        Stepper(value: $minutes, in: 0...1440) {
                            TextField("自动刷新间隔（分钟）", value: $minutes, format: .number.grouping(.never))
                        }
                        if minutes == 0 { Text("已停用自动刷新").foregroundStyle(.secondary) }
                    }
                    HStack {
                        if saved { Label("已保存", systemImage: "checkmark").foregroundStyle(.secondary) }
                        Spacer()
                        Button("保存额度设置") { Task { await save() } }.buttonStyle(.borderedProminent)
                            .disabled(busy || !(0...1440).contains(minutes))
                    }
                }.onChange(of: enabled) { saved = false }.onChange(of: minutes) { saved = false }
            } else if page == "usage", data != .null { UsageSummary(data: data, period: period, agents: fleet.agentsByServer[server] ?? []) }
        }.formStyle(.grouped).task(id: "\(period)-\(interval.start)-\(retry)") { await load() }
            .preference(key: SettingsDirty.self, value: page == "quota-query" && data != .null &&
                (minutes != (data["quotaRefreshMin"].int ?? 10) || enabled != (data["quotaEnabled"].bool ?? true)))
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
            if options.isEmpty && !busy { Text("暂无可显示的额度").foregroundStyle(.secondary) }
            Button("刷新额度") { retry += 1 }.disabled(busy)
        }
    }

    private func shift(_ offset: Int) {
        if let next = calendar.date(byAdding: period, value: offset, to: interval.start) { date = next }
    }

    private func load() async {
        error = nil; busy = true; data = .null
        defer { if !Task.isCancelled { busy = false } }
        do {
            if page == "quota" { await fleet.refreshQuota(for: server); return }
            let api = try fleet.sessionClient(server)
            if page == "quota-query" {
                let cfg = try await api.settings(["config"])
                guard !Task.isCancelled else { return }
                enabled = cfg["web"]["quotaEnabled"].bool ?? true
                minutes = cfg["web"]["quotaRefreshMin"].int ?? 10
                data = cfg["web"]
            } else {
                let formatter = DateFormatter()
                formatter.locale = Locale(identifier: "en_US_POSIX")
                formatter.dateFormat = "yyyy-MM-dd"
                let range = interval
                let result = try await api.settings(["usage"], query: [
                    URLQueryItem(name: "from", value: formatter.string(from: range.start)),
                    URLQueryItem(name: "to", value: formatter.string(from: range.end.addingTimeInterval(-1)))])
                if !Task.isCancelled { data = result }
            }
        } catch { if !Task.isCancelled { self.error = error.localizedDescription } }
    }

    private func save() async {
        busy = true; error = nil
        defer { busy = false }
        do {
            let result = try await fleet.sessionClient(server).settings(["config"], method: "PUT", body: ["web": .object([
                "quotaEnabled": .bool(enabled), "quotaRefreshMin": .number(Double(minutes))])])
            data = result["web"]
            saved = true
            await fleet.refreshQuota(for: server)
        } catch { self.error = error.localizedDescription }
    }
}

private struct UsageSummary: View {
    let data: SettingValue
    let period: Calendar.Component
    let agents: [AgentDescriptor]

    struct Total {
        var tokens = 0
        var cost = 0.0
        mutating func add(_ row: SettingValue) {
            for key in ["input", "output", "cacheRead", "cacheWrite"] { tokens += row[key].int ?? 0 }
            cost += row["costUsd"].double ?? 0
        }
    }

    var body: some View {
        let rows = data["rows"].array
        let total = rows.reduce(into: Total()) { $0.add($1) }
        Section(data["admin"].bool == true ? "实例用量与参考费用" : "我的用量与参考费用") {
            if total.tokens == 0 { Text("此周期没有用量记录").foregroundStyle(.secondary) }
            else {
                HStack {
                    LabeledContent("Token 合计", value: total.tokens.formatted())
                    Divider().padding(.horizontal)
                    LabeledContent("参考费用", value: total.cost.formatted(.currency(code: "USD")))
                }.font(.headline).monospacedDigit()
                if period != .day {
                    let trend = grouped(rows) { String(($0["day"].string ?? "").prefix(period == .year ? 7 : 10)) }.sorted { $0.key < $1.key }
                    Chart(trend, id: \.key) { item in
                        BarMark(x: .value("日期", String(item.key.suffix(2))), y: .value("Tokens", item.value.tokens))
                            .cornerRadius(3)
                    }.frame(height: 130)
                }
                ForEach(["input", "cacheRead", "cacheWrite", "output"], id: \.self) { key in
                    let sum = rows.reduce(0) { $0 + ($1[key].int ?? 0) }
                    let name = ["input": "输入", "output": "输出", "cacheRead": "缓存读取", "cacheWrite": "缓存写入"][key] ?? key
                    HStack {
                        Text(name).frame(width: 65, alignment: .leading)
                        ProgressView(value: Double(sum), total: Double(total.tokens))
                        Text(sum.formatted()).monospacedDigit().frame(minWidth: 96, alignment: .trailing)
                    }
                }
                Text("按 API 单价估算，不代表订阅账单。未识别单价的模型不计入费用。")
                    .font(.caption).foregroundStyle(.secondary)
            }
        }
        if total.tokens > 0 {
            breakdown("按引擎", grouped(rows) { row in
                let engine = row["agent"].string ?? "未知"
                let label = agents.first { $0.id == engine }?.label ?? engine
                return label + (row["source"].string.map { " · " + $0 } ?? "")
            })
            breakdown("按模型", grouped(rows) { $0["model"].string ?? "未记录模型" })
            if data["admin"].bool == true {
                breakdown("按成员", grouped(rows.filter { $0["source"].string == nil }) { data["users"][$0["owner"].string ?? ""].string ?? "未归属" })
            }
        }
    }

    private func grouped(_ rows: [SettingValue], key: (SettingValue) -> String) -> [String: Total] {
        rows.reduce(into: [:]) { $0[key($1), default: Total()].add($1) }
    }

    private func breakdown(_ label: String, _ items: [String: Total]) -> some View {
        Section(label) {
            ForEach(items.sorted { $0.value.tokens > $1.value.tokens }, id: \.key) { item in
                HStack {
                    Text(item.key); Spacer(); Text(item.value.tokens.formatted() + " tokens")
                    Text(item.value.cost.formatted(.currency(code: "USD"))).frame(minWidth: 96, alignment: .trailing)
                }.monospacedDigit()
            }
        }
    }
}
