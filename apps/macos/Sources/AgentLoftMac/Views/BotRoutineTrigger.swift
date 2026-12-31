import LoftKit
import SwiftUI

struct BotRoutineTrigger: Equatable {
    var name = ""
    var kind = "webhook"
    var mode = "notify_direct"
    var severity = "normal"
    var match = "any"
    var value = ""
    var cooldown = "60"
    var url = ""
    var interval = "30"
    var cursor = ""
    var headers = ""
    var allowPrivate = false
    var onlyFailures = true
    var analysis = ""
    var originalURL: String? = nil

    static func editing(_ item: SettingValue) -> Self {
        let config = item["config"]
        let address = config["url"].string ?? ""
        let fields = config["headers"].object.sorted { $0.key < $1.key }.map { "\($0.key): \($0.value.string ?? "")" }
        return Self(name: item.agentName, kind: item["kind"].string ?? "webhook", mode: item["mode"].string ?? "notify_direct",
                    severity: item["severity"].string ?? "normal", match: config["matchOp"].string ?? "any",
                    value: config["matchValue"].string ?? "", cooldown: String(config["cooldownSec"].int ?? 0), url: address,
                    interval: String(config["intervalMin"].int ?? 30), cursor: config["cursorPath"].string ?? "",
                    headers: fields.joined(separator: "\n"), allowPrivate: config["allowPrivate"].bool == true,
                    onlyFailures: config["onlyOnFailure"].bool != false, analysis: config["analysisPrompt"].string ?? "", originalURL: config["url"].string)
    }

    var needsValue: Bool { match == "equals" || match == "not_equals" }

    func payload(owner: Bool, admin: Bool, blocked: Bool) throws -> AgentFields {
        guard owner else { throw BotRoutineIssue("只有 Bot 所有者可以创建事件监听") }
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { throw BotRoutineIssue("请填写监听名称") }
        let response = blocked && mode == "analyze_and_notify" ? "notify_direct" : mode
        var config: AgentFields = ["analysisPrompt": .string(response == "analyze_and_notify" ? analysis.trimmingCharacters(in: .whitespacesAndNewlines) : "")]
        switch kind {
        case "webhook":
            let expected = value.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !needsValue || !expected.isEmpty else { throw BotRoutineIssue("请填写状态匹配值") }
            guard let seconds = Int(cooldown.isEmpty ? "0" : cooldown), (0...86400).contains(seconds) else { throw BotRoutineIssue("冷却时间应为 0–86400 秒") }
            config["matchOp"] = .string(match)
            config["matchValue"] = .string(needsValue ? expected : "")
            config["cooldownSec"] = .number(Double(seconds))
        case "http_poll":
            let address = url.trimmingCharacters(in: .whitespacesAndNewlines)
            guard let parts = URLComponents(string: address), ["http", "https"].contains(parts.scheme?.lowercased() ?? ""),
                  !(parts.host ?? "").isEmpty else { throw BotRoutineIssue("请填写有效的 HTTP 或 HTTPS 网址") }
            guard parts.scheme?.lowercased() == "https" || (admin && allowPrivate) else { throw BotRoutineIssue("公网轮询必须使用 HTTPS") }
            guard parts.user == nil && parts.password == nil else { throw BotRoutineIssue("请使用请求头认证，不要将凭据写入网址") }
            guard let minutes = Int(interval.isEmpty ? "30" : interval), (5...1440).contains(minutes) else { throw BotRoutineIssue("轮询间隔应为 5–1440 分钟") }
            var fields: AgentFields = [:]
            var names = Set<String>()
            for line in headers.split(whereSeparator: \.isNewline) {
                let text = line.trimmingCharacters(in: .whitespaces)
                if text.isEmpty { continue }
                let pair = text.split(separator: ":", maxSplits: 1, omittingEmptySubsequences: false).map { $0.trimmingCharacters(in: .whitespaces) }
                guard pair.count == 2, !pair[0].isEmpty, !pair[1].isEmpty else { throw BotRoutineIssue("请求头每行应为 名称: 值") }
                let key = pair[0].lowercased()
                guard pair[0].utf16.count <= 64, pair[0].allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-") }),
                      !["host", "content-length", "connection", "transfer-encoding"].contains(key),
                      names.insert(key).inserted else { throw BotRoutineIssue("请求头名称无效、受限或重复：\(pair[0])") }
                guard pair[1].utf16.count <= 2000 else { throw BotRoutineIssue("请求头的值最多 2000 个字符") }
                if pair[1] == "••••" && address != originalURL {
                    throw BotRoutineIssue("更换轮询地址后，请重新填写或移除已脱敏的请求头。")
                }
                fields[pair[0]] = .string(pair[1])
            }
            guard fields.count <= 10 else { throw BotRoutineIssue("最多支持 10 个请求头") }
            config["url"] = .string(address)
            config["intervalMin"] = .number(Double(minutes))
            config["cursorPath"] = .string(cursor.trimmingCharacters(in: .whitespacesAndNewlines))
            config["headers"] = .object(fields)
            config["allowPrivate"] = .bool(admin && allowPrivate)
        case "internal" where admin:
            config["eventType"] = .string("backup")
            config["onlyOnFailure"] = .bool(onlyFailures)
        default: throw BotRoutineIssue("只有管理员可创建内部事件监听")
        }
        return ["name": .string(trimmed), "kind": .string(kind), "mode": .string(response), "severity": .string(severity), "config": .object(config)]
    }
}

struct BotRoutineTriggerEditor: View {
    let store: WorkspaceSettingsStore
    let cancel: () -> Void
    let submit: (AgentFields) -> Void
    private let initial: BotRoutineTrigger
    @ViewState private var draft: BotRoutineTrigger
    @ViewState private var discard = false
    private let editing: Bool

    init(store: WorkspaceSettingsStore, trigger: SettingValue? = nil, cancel: @escaping () -> Void, submit: @escaping (AgentFields) -> Void) {
        self.store = store
        self.cancel = cancel
        self.submit = submit
        editing = trigger != nil
        let seed = trigger.map(BotRoutineTrigger.editing) ?? BotRoutineTrigger()
        initial = seed
        _draft = ViewState(wrappedValue: seed)
    }
    private var admin: Bool { store.detail["isAdmin"].bool == true }
    private var blocked: Bool { store.entity["analysisBlocked"].bool == true }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text(editing ? "编辑事件监听" : "新建事件监听").font(.headline)
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    if !editing { presets }
                    WorkspaceField("名称", text: $draft.name, placeholder: "如：NAS 备份状态", limit: 60)
                    WorkspaceSelect("事件来源", selection: $draft.kind, options: [
                        ("webhook", "Webhook（外部推送，独立 Bearer 令牌）"), ("http_poll", "HTTP 轮询（游标 / 哈希预检）")
                    ] + (admin ? [("internal", "内部事件（本机数据库备份）")] : [])).disabled(editing)
                    WorkspaceSelect("响应方式", selection: $draft.mode, options: [
                        ("notify_direct", "规则直推（命中立即推送）"), ("analyze_and_notify", "AI 分析后推送（隔离会话，权限封顶询问）"),
                        ("record_only", "仅记录到收件箱")
                    ], disabled: { blocked && $0 == "analyze_and_notify" })
                    if blocked { Text("Antigravity 不允许高频事件 AI 分析，请在概览中先配置其他 Scout 引擎。 ").foregroundStyle(.secondary) }
                    WorkspaceSelect("提醒级别", selection: $draft.severity, options: [("normal", "普通（遵循安静时段）"), ("urgent", "紧急（穿透安静时段）")])
                    sourceFields
                    if draft.mode == "analyze_and_notify" {
                        WorkspaceField("AI 分析补充说明（可选）", text: $draft.analysis, placeholder: "关注重点和输出格式", lines: 2, limit: 1000)
                    }
                }.padding(4)
            }
            if let error = store.error { Text(error).foregroundStyle(.red).textSelection(.enabled) }
            WorkspaceSheetActions(cancel: {
                if draft != initial { discard = true } else { cancel() }
            }, busy: store.busy) {
                Button(editing ? "保存" : "创建监听") {
                    do { submit(try draft.payload(owner: store.owner, admin: admin, blocked: blocked)) }
                    catch { store.error = error.localizedDescription }
                }.keyboardShortcut(.defaultAction).disabled(!store.owner || (editing && initial == draft))
            }
        }.padding(20).frame(width: 490, height: 560)
        .confirmationDialog("放弃未保存的监听修改？", isPresented: $discard, titleVisibility: .visible) {
            Button("放弃修改", role: .destructive, action: cancel)
        }
    }

    private var presets: some View {
        HStack {
            Button("备份失败告警") {
                draft = BotRoutineTrigger(name: "外部备份失败告警", mode: blocked ? "notify_direct" : "analyze_and_notify",
                                          severity: "urgent", match: "equals", value: "failed", cooldown: "300")
            }
            Button("GitHub Release") {
                draft = BotRoutineTrigger(name: "GitHub 新版本追踪", kind: "http_poll", mode: blocked ? "notify_direct" : "analyze_and_notify",
                                          url: "https://api.github.com/repos/owner/repo/releases/latest", interval: "60", cursor: "tag_name")
            }
            Button("状态变化直推") {
                draft = BotRoutineTrigger(name: "服务状态变化告警", severity: "urgent", match: "status_changed")
            }
        }.buttonBorderShape(.capsule)
    }

    @ViewBuilder private var sourceFields: some View {
        switch draft.kind {
        case "webhook":
            WorkspaceSelect("匹配规则", selection: $draft.match, options: [
                ("any", "全部放行（仅去重）"), ("equals", "状态字段等于指定值"),
                ("not_equals", "状态字段不等于指定值"), ("status_changed", "状态字段发生变化时")
            ])
            Text("默认读取 JSON 的 status / eventId / message。").font(.caption).foregroundStyle(.secondary)
            if draft.needsValue { WorkspaceField("匹配值", text: $draft.value, placeholder: "failed / error", limit: 120) }
            WorkspaceField("冷却时间（秒，防重复告警）", text: $draft.cooldown)
        case "http_poll":
            WorkspaceField("轮询 URL（公网须使用 HTTPS）", text: $draft.url, placeholder: "https://api.github.com/repos/owner/repo/releases/latest", limit: 1000)
            WorkspaceField("轮询间隔（分钟，最小 5）", text: $draft.interval)
            WorkspaceField("JSON 游标路径（留空对比正文哈希 / ETag）", text: $draft.cursor, placeholder: "tag_name 或 0.id", limit: 120)
            WorkspaceField("自定义请求头（每行一条，敏感头保存后自动脱敏）", text: $draft.headers, placeholder: "Authorization: Bearer xxx", lines: 2)
            if editing { Text("保留 •••• 表示沿用原值，删除一整行将移除该请求头。更换地址后须重新输入敏感值。").font(.caption).foregroundStyle(.secondary) }
            if admin { WorkspaceToggle("允许轮询局域网/内网地址（管理员）", isOn: $draft.allowPrivate) }
        default:
            WorkspaceToggle("仅在数据库备份失败时触发", isOn: $draft.onlyFailures)
        }
    }
}
