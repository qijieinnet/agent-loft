import LoftKit
import Testing
@testable import AgentLoftMac

@Test("一句话预览只有 ready 可提交，成员可建个人目标但不可创建监听")
func workspaceRoutinePreviewPermissions() throws {
    let bot: SettingValue = .object(["id": .string("bot"), "isOwner": .bool(false), "defaultConvKey": .string("dm:me")])
    let schedule: SettingValue = .object(["kind": .string("daily"), "time": .string("09:00")])
    let draft: SettingValue = .object(["draftKind": .string("task"), "title": .string("检查"), "prompt": .string("检查更新"),
                                      "schedule": schedule, "notify": .string("smart"), "goalCondition": .string("发布完成")])
    let partial: SettingValue = .object(["outcome": .string("needsMore"), "draft": draft])
    #expect(throws: BotRoutineIssue.self) { try BotRoutineCreation(preview: partial, bot: bot) }
    let ready: SettingValue = .object(["outcome": .string("ready"), "draft": draft])
    let request = try BotRoutineCreation(preview: ready, bot: bot)
    #expect(request.path == ["tasks"])
    #expect(request.body["target"] == .object(["kind": .string("conv"), "key": .string("dm:me")]))
    #expect(request.body["goalCondition"] == .string("发布完成"))
    #expect(request.body["schedule"] == schedule)
    #expect(request.body["draftKind"] == nil)
    let trigger: SettingValue = .object(["outcome": .string("ready"), "draft": .object([
        "draftKind": .string("trigger"), "triggerKind": .string("http_poll"), "name": .string("检查"),
        "url": .string("https://example.org"), "severity": .string("urgent"), "mode": .string("analyze_and_notify")])])
    #expect(throws: BotRoutineIssue.self) { try BotRoutineCreation(preview: trigger, bot: bot) }
    let owner: SettingValue = .object(["id": .string("bot"), "isOwner": .bool(true), "analysisBlocked": .bool(true)])
    let downgraded = try BotRoutineCreation(preview: trigger, bot: owner)
    #expect(downgraded.path == ["bots", "bot", "triggers"])
    #expect(downgraded.body["mode"] == .string("notify_direct"))
    #expect(downgraded.body["config"]?["intervalMin"] == .number(30))
}

@Test("监听表单不越权轮询内网、保留请求头值内冒号并隔离切换前的字段")
func workspaceRoutineTriggerPolicy() throws {
    var draft = BotRoutineTrigger(name: "检查", kind: "http_poll", url: "https://example.org", interval: "4",
                                  headers: "X-Test: one:two", allowPrivate: true)
    #expect(throws: BotRoutineIssue.self) { try draft.payload(owner: true, admin: false, blocked: false) }
    draft.interval = "5"
    let poll = try draft.payload(owner: true, admin: false, blocked: false)
    #expect(poll["config"]?["allowPrivate"] == .bool(false))
    #expect(poll["config"]?["headers"]["X-Test"] == .string("one:two"))
    draft.kind = "internal"
    #expect(throws: BotRoutineIssue.self) { try draft.payload(owner: true, admin: false, blocked: false) }
    let backup = try draft.payload(owner: true, admin: true, blocked: false)
    #expect(backup["config"]?["eventType"] == .string("backup"))
    #expect(backup["config"]?["headers"] == .null)
    draft.kind = "webhook"
    draft.match = "equals"
    #expect(throws: BotRoutineIssue.self) { try draft.payload(owner: true, admin: true, blocked: false) }
}

@Test("每周跨午夜最小间隔按实际连续日期计算，执行时刻排序且不能重复")
func workspaceRoutineScheduleGap() throws {
    var schedule = BotRoutineSchedule(.object(["kind": .string("weekly"), "days": .array([.number(0), .number(1)]),
                                               "times": .agentList(["23:55", "00:05"])]))
    #expect(throws: BotRoutineIssue.self) { try schedule.payload() }
    schedule.days = [1, 3]
    let payload = try schedule.payload()
    #expect(payload["time"] == .string("00:05"))
    #expect(payload["times"] == .agentList(["00:05", "23:55"]))
    schedule.times = [60, 60]
    #expect(throws: BotRoutineIssue.self) { try schedule.payload() }
    schedule.times = [60, 75]
    let boundary = try schedule.payload()
    #expect(boundary["times"] == .agentList(["01:00", "01:15"]))
}

@Test("编辑任务可清除目标，解绑后不再推送；专用专家与对话权限互不泄漏")
func workspaceRoutineTaskPatch() throws {
    let task: SettingValue = .object(["id": .string("t"), "goalCondition": .string("发布完成"), "prompt": .string("检查"),
        "target": .object(["kind": .string("conv"), "key": .string("c")]), "push": .agentList(["feishu"]),
        "convPermissionMax": .string("edit"), "convPermission": .string("ask"), "expert": .string("reader")])
    var draft = BotRoutineTask(task: task, bot: .object(["id": .string("b")]), data: .object(["channels": .object([:])]), conversations: [])
    draft.goal = ""
    draft.convPermission = "full"
    let patch = try draft.payload(expert: .null, admin: true)
    #expect(patch["goalCondition"] == .string(""))
    #expect(patch["push"] == .array([]))
    #expect(patch["convPermission"] == nil && patch["expert"] == nil)
    draft.target = ""
    draft.cwd = "/private"
    draft.permission = "full"
    let reader: SettingValue = .object(["id": .string("reader"), "access": .string("web")])
    let dedicated = try draft.payload(expert: reader, admin: true)
    #expect(dedicated["permission"] == .string(""))
    #expect(dedicated["cwd"] == .string(""))
    #expect(dedicated["convPermission"] == nil)
}

@Test("编辑监听不会把已脱敏的凭据转发到新地址，重填或移除后才可保存")
func workspaceTriggerMaskedHeaders() throws {
    let item: SettingValue = .object(["name": .string("状态"), "kind": .string("http_poll"), "config": .object([
        "url": .string("https://example.test/status"), "intervalMin": .number(15),
        "headers": .object(["Authorization": .string("••••")])
    ])])
    var draft = BotRoutineTrigger.editing(item)
    let preserving = try draft.payload(owner: true, admin: false, blocked: false)
    #expect(preserving["config"]?["headers"]["Authorization"] == .string("••••"))
    draft.url = "https://other.test/status"
    #expect(throws: BotRoutineIssue.self) { try draft.payload(owner: true, admin: true, blocked: false) }
    draft.headers = ""
    let cleared = try draft.payload(owner: true, admin: false, blocked: false)
    #expect(cleared["config"]?["headers"] == .object([:]))
    draft.url = "http://other.test/status"
    #expect(throws: BotRoutineIssue.self) { try draft.payload(owner: true, admin: true, blocked: false) }
    draft.allowPrivate = true
    #expect(throws: BotRoutineIssue.self) { try draft.payload(owner: true, admin: false, blocked: false) }
}

@Test("只修改已完成单次任务时不重交过期时间；时区与版本变化阻止旧表单提交")
func workspaceTaskStaleForm() throws {
    let task: SettingValue = .object(["id": .string("t"), "updatedAt": .number(1), "prompt": .string("检查"),
        "schedule": .object(["kind": .string("once"), "at": .number(60_000)]), "agent": .string("claude"),
        "target": .object(["kind": .string("conv"), "key": .string("c")]), "convPermissionMax": .string("full")])
    let data: SettingValue = .object(["tz": .string("Asia/Shanghai"), "now": .number(120_000), "tasks": .array([task])])
    var draft = BotRoutineTask(task: task, bot: .object(["id": .string("b")]), data: data, conversations: [])
    draft.title = "稍后复盘"
    draft.convPermission = "auto"
    let body = try draft.payload(expert: .null, admin: true)
    #expect(body["schedule"] == nil)
    #expect(body["convPermission"] == .string("auto"))
    var newer = data.object
    newer["tz"] = .string("UTC")
    #expect(throws: BotRoutineIssue.self) { try draft.validateSubmission(.object(newer), schedule: .null) }
    newer["tz"] = data["tz"]
    newer["tasks"] = .array([.object(["id": .string("t"), "updatedAt": .number(2)])])
    #expect(throws: BotRoutineIssue.self) { try draft.validateSubmission(.object(newer), schedule: .null) }
    #expect(throws: BotRoutineIssue.self) { try draft.validateSubmission(data, schedule: task["schedule"]) }
}
