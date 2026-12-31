import Foundation
import LoftKit
import Testing
@testable import AgentLoftMac

@Test("群组只允许创建者把候选 Bot 连同分工一起加入，不可重复添加或越过人数限制")
func workspaceChannelBotJoin() throws {
    let detail = try JSONDecoder().decode(SettingValue.self, from: Data(#"""
    {"channel":{"isOwner":true,"bots":[{"botId":"lead","name":"负责人","isLead":true}]},
     "availableBots":[{"id":"design","name":"设计"}]}
    """#.utf8))
    let join = ChannelBotJoin(id: "design", role: "负责界面")
    #expect(join.payload(in: detail) == ["botId": .string("design"), "roleNote": .string("负责界面")])
    #expect(ChannelBotJoin(id: "missing").payload(in: detail) == nil)
    var fields = detail.object
    fields["channel"] = .object(["isOwner": .bool(false)])
    #expect(join.payload(in: .object(fields)) == nil)
    fields["channel"] = .object(["isOwner": .bool(true), "bots": .array([.object(["botId": .string("design")])])])
    #expect(join.payload(in: .object(fields)) == nil)
    let bots = (0..<12).map { SettingValue.object(["botId": .string("b\($0)")]) }
    fields["channel"] = .object(["isOwner": .bool(true), "bots": .array(bots)])
    #expect(join.payload(in: .object(fields)) == nil)
}

@Test("群组每日任务保留账号本地时刻，默认执行人省略 botId，指定执行人必须仍在群中")
func workspaceChannelDailyTaskPayload() {
    var draft = ChannelDailyDraft(prompt: "  检查构建  ", hour: 0, minute: 7)
    #expect(draft.payload(bots: []) == [
        "title": .string(""), "prompt": .string("检查构建"), "notify": .string("smart"),
        "schedule": .object(["kind": .string("daily"), "time": .string("00:07")])
    ])
    draft.botID = "runner"
    let members: [SettingValue] = [.object(["botId": .string("runner")])]
    #expect(draft.payload(bots: []) == nil)
    #expect(draft.payload(bots: members)?["botId"] == .string("runner"))
    draft.minute = 60
    #expect(draft.payload(bots: members) == nil)
    draft.minute = 59
    draft.prompt = "\n  "
    #expect(draft.payload(bots: members) == nil)
    draft.prompt = String(repeating: "\u{20000}", count: 2000)
    #expect(draft.payload(bots: members) != nil)
    draft.prompt += "字"
    #expect(draft.payload(bots: members) == nil)
}

@Test("群组任务只有任务创建者可以立即运行，与群主和暂停状态无关")
func workspaceChannelTaskRunAccess() {
    let shared: SettingValue = .object(["owner": .string("member"), "enabled": .bool(false), "channelId": .string("group")])
    #expect(ChannelDailyDraft.canRun(shared, userID: "member"))
    #expect(!ChannelDailyDraft.canRun(shared, userID: "channel-owner"))
    #expect(!ChannelDailyDraft.canRun(.object([:]), userID: nil))
}

@Test("委托操作仅限发起人，巡检中仍可纠偏，停止过程中禁止二次操作")
func workspaceChannelDelegationAccess() {
    var run: AgentFields = ["taskId": .string("task"), "actorId": .string("creator"),
                            "canSteer": .bool(true), "canInspect": .bool(true)]
    #expect(ChannelDelegationAction.inspect.allowed(.object(run), userID: "creator"))
    #expect(!ChannelDelegationAction.stop.allowed(.object(run), userID: "channel-owner"))
    run["checkinInFlight"] = .bool(true)
    #expect(!ChannelDelegationAction.inspect.allowed(.object(run), userID: "creator"))
    #expect(ChannelDelegationAction.steer.allowed(.object(run), userID: "creator"))
    run["stopping"] = .bool(true)
    #expect(!ChannelDelegationAction.steer.allowed(.object(run), userID: "creator"))
    #expect(!ChannelDelegationAction.stop.allowed(.object(run), userID: "creator"))
    run["stopping"] = .bool(false)
    run["actorId"] = nil
    #expect(!ChannelDelegationAction.stop.allowed(.object(run), userID: nil))
    #expect(!ChannelDelegationAction.stop.allowed(.object(run), userID: "creator"))
}

@Test("群组状态本第一次写入版本号仍为 1，不能覆盖同时保存的不同内容")
func workspaceChannelNotebookConflict() {
    let blank = ChannelNotebook(.object(["rev": .number(1), "content": .string(""), "updatedAt": .number(0)]))
    let first = ChannelNotebook(.object(["rev": .number(1), "content": .string("约定 A"), "updatedAt": .number(200)]))
    #expect(blank.conflicts(with: first, draft: "约定 B"))
    #expect(!blank.conflicts(with: first, draft: "约定 A"))
    #expect(!first.conflicts(with: first, draft: "约定 B"))
}

@Test("群组画像纠偏只归档所选段落的引用，禁区允许空备注且须预留服务端前缀")
func workspaceChannelProfileCorrection() throws {
    let content = "旧约定 [^cmem_10]\n新约定 [^cmem_ab] [^cmem_12]"
    let selected = try #require(PersonalProfileSelection.extract(content, range: (content as NSString).range(of: "新约定")))
    var change = ChannelProfileCorrection(text: "  ", recompile: false)
    #expect(change.payload(for: selected, forbid: false) == nil)
    #expect(change.payload(for: selected, forbid: true) == [
        "mode": .string("forbid"), "selectedText": .string("新约定"), "correction": .string(""),
        "citedItemIds": .array([.string("cmem_ab"), .string("cmem_12")]), "recompile": .bool(false)
    ])
    change.text = String(repeating: "字", count: 500)
    #expect(change.payload(for: selected, forbid: false) != nil)
    #expect(change.payload(for: selected, forbid: true) == nil)
}
