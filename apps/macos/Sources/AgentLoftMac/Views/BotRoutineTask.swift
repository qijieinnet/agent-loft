import Foundation
import LoftKit

struct BotRoutineSchedule: Equatable {
    static let week = [1, 2, 3, 4, 5, 6, 0]
    var kind: String
    var days: Set<Int>
    var times: [Int]
    var day: Int
    var every: Int
    var minute: Int
    var expression: String
    var once: Date

    init(_ source: SettingValue) {
        kind = source["kind"].string ?? "daily"
        day = source["day"].int ?? 1
        every = source["every"].int ?? 2
        minute = source["minute"].int ?? 0
        expression = source["expr"].string ?? "0 9 * * *"
        once = source["at"].double.map { Date(timeIntervalSince1970: $0 / 1000) } ?? Date().addingTimeInterval(3600)
        days = source["days"] == .null ? [1] : Set(source["days"].array.compactMap(\.int))
        let clocks = source["times"].agentStrings
        times = (clocks.isEmpty ? [source["time"].string ?? "09:00"] : clocks).map { clock in
            let parts = clock.split(separator: ":")
            guard parts.count == 2, let hour = Int(parts[0]), (0...23).contains(hour),
                  let minute = Int(parts[1]), (0...59).contains(minute) else { return -1 }
            return hour * 60 + minute
        }
        applyPreset()
    }

    mutating func applyPreset() {
        if kind == "daily" { days = Set(Self.week) }
        if kind == "weekdays" { days = Set(1...5) }
    }

    mutating func addTime() {
        let last = times.last ?? 480
        for step in [60, 15] {
            for offset in stride(from: step, through: 1440, by: step) {
                let candidate = (last + offset) % 1440
                if times.allSatisfy({ (15...1425).contains(abs(candidate - $0)) }) {
                    times.append(candidate)
                    return
                }
            }
        }
    }

    func payload() throws -> SettingValue {
        var fields: AgentFields = ["kind": .string(kind)]
        switch kind {
        case "once": fields["at"] = .number((once.timeIntervalSince1970 / 60).rounded(.down) * 60000)
        case "cron":
            guard !expression.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { throw BotRoutineIssue("请填写 cron 表达式") }
            fields["expr"] = .string(expression)
        case "hourly":
            fields["every"] = .number(Double(every))
            fields["minute"] = .number(Double(minute))
        default:
            if kind == "weekly" {
                guard !days.isEmpty else { throw BotRoutineIssue("至少选择一个执行星期") }
                fields["days"] = .array(days.sorted().map { .number(Double($0)) })
            } else if kind == "monthly" { fields["day"] = .number(Double(day)) }
            let sorted = times.sorted()
            guard (1...24).contains(sorted.count), sorted.allSatisfy({ (0..<1440).contains($0) }),
                  let first = sorted.first, let last = sorted.last else { throw BotRoutineIssue("请填写 1–24 个有效执行时间") }
            let consecutive = kind == "daily" || kind == "weekdays" || (kind == "weekly" && days.contains { days.contains(($0 + 1) % 7) })
            if zip(sorted, sorted.dropFirst()).contains(where: { $0.1 - $0.0 < 15 }) || (consecutive && first + 1440 - last < 15) {
                throw BotRoutineIssue("执行时间不能重复，两次运行至少要隔 15 分钟")
            }
            let clocks = sorted.map { String(format: "%02d:%02d", $0 / 60, $0 % 60) }
            fields["time"] = .string(clocks[0])
            if clocks.count > 1 { fields["times"] = .agentList(clocks) }
        }
        return .object(fields)
    }
}

struct BotRoutineTask: Equatable {
    let original: SettingValue
    let botID: String
    let zone: String
    let channels: SettingValue
    let conversations: [SettingValue]
    var title: String
    var prompt: String
    var goal: String
    var schedule: BotRoutineSchedule
    var notify: String
    var push: Set<String>
    var feishuBot: String
    var fresh: Bool
    var target: String
    var expert: String
    var cwd: String
    var model: String
    var effort: String
    var permission: String
    var convPermission = ""

    init(task: SettingValue?, bot: SettingValue, data: SettingValue, conversations: [SettingValue]) {
        let item = task ?? .null
        original = item
        botID = item["botId"].string ?? bot.agentID
        zone = data["tz"].string ?? ""
        channels = data["channels"]
        title = item["title"].string ?? ""
        prompt = item["prompt"].string ?? ""
        goal = item["goalCondition"].string ?? ""
        schedule = BotRoutineSchedule(item["schedule"])
        notify = item["notify"].string ?? "smart"
        push = item["push"] == .null ? ["web"] : Set(item["push"].agentStrings)
        let selected = item["feishuBot"].string ?? ""
        feishuBot = channels["feishu"].array.contains { $0.agentID == selected } ? selected : ""
        fresh = item["freshContext"].bool == true
        expert = item["expert"].string ?? item["agent"].string ?? bot["expertId"].string ?? bot["engine"].string ?? ""
        cwd = item["cwd"].string ?? (task == nil ? bot["cwd"].string : nil) ?? ""
        model = item["model"].string ?? ""
        effort = item["effort"].string ?? ""
        permission = item["permission"].string ?? ""
        let key = task == nil ? bot["defaultConvKey"].string : (item["target"]["kind"].string == "conv" ? item["target"]["key"].string : nil)
        target = key ?? ""
        var choices = conversations.filter { $0["personal"].bool == true && $0["hidden"].bool != true && $0["taskId"] == .null && $0["key"].string != key }
        choices.sort { ($0["activeAt"].double ?? 0) > ($1["activeAt"].double ?? 0) }
        var list = Array(choices.prefix(50))
        if let key {
            let fallback: SettingValue = .object(["key": .string(key), "title": task == nil ? bot["name"] : item["convTitle"],
                "cwd": task == nil ? bot["cwd"] : item["convCwd"], "expert": task == nil ? bot["expert"] : item["convExpert"],
                "agent": task == nil ? bot["agent"] : item["agent"],
                "permission": item["convPermission"], "permissionMax": item["convPermissionMax"]])
            list.insert(conversations.first { $0["key"].string == key } ?? fallback, at: 0)
        }
        self.conversations = list
    }

    var editing: Bool { original != .null }
    var dedicated: Bool { target.isEmpty }
    var conversation: SettingValue { conversations.first { $0["key"].string == target } ?? .null }
    var conversationEngine: String? { conversation["agent"].string ?? conversation["expert"]["engine"].string }

    static func choices(_ data: SettingValue, agents: [AgentDescriptor]) -> [SettingValue] {
        let enabled = agents.filter(\.enabled)
        let available = enabled.filter { $0.available != false }
        let usable = Set((available.isEmpty ? enabled : available).map(\.id))
        let order = data["expertOrder"].agentStrings
        let all = data["builtin"].array + data["experts"].array
        return all.filter { agents.isEmpty || usable.contains($0["engine"].string ?? "") }.sorted {
            (order.firstIndex(of: $0.agentID) ?? .max) < (order.firstIndex(of: $1.agentID) ?? .max)
        }
    }

    func validateSubmission(_ data: SettingValue, schedule: SettingValue) throws {
        guard data["tz"].string == zone else { throw BotRoutineIssue("任务时区已改变，请重新打开表单。") }
        if editing {
            guard let latest = data["tasks"].array.first(where: { $0.agentID == original.agentID }) else {
                throw BotRoutineIssue("这个任务不存在了。")
            }
            guard latest["updatedAt"] == original["updatedAt"] else {
                throw BotRoutineIssue("任务已在别处修改，请保留需要的内容后重新打开。")
            }
        }
        if let at = schedule["at"].double, let now = data["now"].double {
            guard at > now else { throw BotRoutineIssue("运行时间要在现在之后") }
            guard at - now <= 366 * 86_400_000 else { throw BotRoutineIssue("最多只能排到一年以后") }
        }
    }

    var availablePush: [String] {
        var options = ["web"]
        if !channels["feishu"].array.isEmpty { options.append("feishu") }
        if channels["weixin"].bool == true { options.append("weixin") }
        return options
    }

    func permissions(expert choice: SettingValue, admin: Bool) -> [String] {
        let cap: String
        if dedicated {
            switch choice["access"].string {
            case nil, "exec": cap = admin ? "full" : "edit"
            case "edit": cap = "edit"
            default: return []
            }
        } else {
            guard conversation["taskId"] == .null, let max = conversation["permissionMax"].string else { return [] }
            cap = max
        }
        let engine = dedicated ? choice["engine"].string : conversationEngine
        guard ChatPermissionRule.order.contains(cap) else { return [] }
        return ChatPermissionRule.permissionsUpTo(max: cap, agent: engine ?? "").filter { $0 != "full" || admin }
    }

    func payload(expert choice: SettingValue, admin: Bool) throws -> AgentFields {
        guard !prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { throw BotRoutineIssue("写一下要让 agent 做什么") }
        let selected = availablePush.filter(push.contains)
        let timing = try schedule.payload()
        var fields: AgentFields = ["title": .string(title), "prompt": .string(prompt),
            "notify": .string(notify), "push": .agentList(selected), "feishuBot": .string(selected.contains("feishu") ? feishuBot : ""),
            "freshContext": .bool(fresh), "botId": .string(botID)]
        // A past one-shot can still be renamed or edited. Re-sending its time would reject the entire PATCH.
        if timing["kind"].string != "once" || timing != original["schedule"] { fields["schedule"] = timing }
        let condition = goal.trimmingCharacters(in: .whitespacesAndNewlines)
        if condition != (original["goalCondition"].string ?? "") { fields["goalCondition"] = .string(condition) }
        let levels = permissions(expert: choice, admin: admin)
        if dedicated {
            guard !expert.isEmpty, choice.agentID == expert else { throw BotRoutineIssue("请选择可用专家") }
            fields["target"] = .object(["kind": .string("dedicated")])
            fields["expert"] = .string(expert)
            fields["cwd"] = .string(choice["access"].string == "web" ? "" : cwd)
            fields["model"] = .string(model)
            fields["effort"] = .string(effort)
            fields["permission"] = .string(levels.contains(permission) ? permission : "")
        } else {
            fields["target"] = .object(["kind": .string("conv"), "key": .string(target)])
            if levels.contains(convPermission), convPermission != conversation["permission"].string {
                fields["convPermission"] = .string(convPermission)
            }
        }
        return fields
    }
}
