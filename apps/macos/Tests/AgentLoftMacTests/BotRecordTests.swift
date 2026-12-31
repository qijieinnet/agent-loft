import Foundation
import LoftKit
import Testing
@testable import AgentLoftMac

@Test("Shared members can dismiss but cannot confirm access requests, and access never transmits a credential")
func workspaceAccessRequest() {
    let request = BotRecordRequest(value: .object(["kind": .string("access"), "state": .string("open")]))
    #expect(request.payload(.done, owner: false) == nil)
    #expect(request.payload(.answer, owner: true, answer: "credential") == nil)
    #expect(request.payload(.done, owner: true, answer: "credential") == ["action": .string("done")])
    #expect(request.payload(.dismiss, owner: false, answer: "credential") == ["action": .string("dismiss")])
    #expect(request.payload(.reopen, owner: true) == nil)
}

@Test("Responses use trimmed nonempty text, and a dismissed request can only reopen within 24 hours")
func workspaceRequestResponses() {
    let question = BotRecordRequest(value: .object(["kind": .string("question"), "state": .string("open")]))
    #expect(question.payload(.answer, owner: false, answer: " \n ") == nil)
    #expect(question.payload(.answer, owner: false, answer: " 甲；乙\n") == ["action": .string("answer"), "answer": .string("甲；乙")])
    #expect(question.payload(.answer, owner: false, answer: String(repeating: "a", count: 2001)) == nil)
    let dismissed = BotRecordRequest(value: .object(["state": .string("dismissed"), "closedAt": .number(1_000_000)]))
    #expect(dismissed.payload(.done, owner: true) == nil)
    #expect(dismissed.payload(.reopen, owner: false, now: Date(timeIntervalSince1970: 87_399)) == ["action": .string("reopen")])
    #expect(dismissed.payload(.reopen, owner: true, now: Date(timeIntervalSince1970: 87_400)) == nil)
}

@Test("External steps only open HTTPS links without embedded credentials")
func workspaceRequestLinks() {
    func link(_ raw: String) -> URL? { BotRecordRequest(value: .object(["linkUrl": .string(raw)])).link }
    #expect(link("https://example.test/setup")?.host == "example.test")
    #expect(link("http://example.test/setup") == nil)
    #expect(link("https://someone@example.test/setup") == nil)
    #expect(link("file:///tmp/config") == nil)
}

@Test("A shared request's reply opens the member's own chat, never the source chat or another server's key")
func workspaceRequestDestination() {
    let bot: SettingValue = .object(["isOwner": .bool(false), "dmConvKey": .string("mine"), "defaultConvKey": .string("mine")])
    func result(_ key: String) -> SettingValue {
        .object(["request": .object(["convKey": .string("other")]), "deliveredConvKey": .string(key)])
    }
    #expect(BotRecordRequest.destination(result("mine"), bot: bot) == "mine")
    #expect(BotRecordRequest.destination(result("other"), bot: bot) == nil)
    #expect(BotRecordRequest.destination(result("foreign::mine"), bot: bot) == nil)
}

@Test("Weixin switches to the member's default chat, and unavailable Bots can only be detached")
func workspaceWeixinBinding() {
    let linked: SettingValue = .object(["linked": .bool(true), "bound": .bool(false), "boundBotId": .string("old")])
    var bot: AgentFields = ["id": .string("shared"), "defaultConvKey": .string("mine"), "isOwner": .bool(false)]
    #expect(BotRecordWeixin(bot: .object(bot), binding: .null).body == nil)
    #expect(BotRecordWeixin(bot: .object(bot), binding: linked).body == ["botId": .string("shared"), "convKey": .string("mine")])
    bot["unavailable"] = .string("引擎停用")
    #expect(BotRecordWeixin(bot: .object(bot), binding: linked).body == nil)
    let bound: SettingValue = .object(["linked": .bool(true), "bound": .bool(true), "boundBotId": .string("shared")])
    #expect(BotRecordWeixin(bot: .object(bot), binding: bound).body == ["botId": .null])
}

@Test("Member delivery edits patch only notifyPolicy and preserve independent overnight quiet hours")
func workspacePersonalNotificationPolicy() {
    let quiet: SettingValue = .object(["enabled": .bool(true), "start": .string("23:45"), "end": .string("06:15")])
    let bot: SettingValue = .object([
        "isOwner": .bool(false), "ownerNotifyPolicy": .object(["channels": .array([.string("web")])]),
        "notifyPolicy": .object(["channels": .array([.string("feishu")]), "quietHours": quiet, "feishuBot": .string("mine")])
    ])
    let options: SettingValue = .object(["feishu": .array([.object(["id": .string("mine")])]), "weixin": .bool(true)])
    var draft = PersonalDeliveryDraft(bot, isBot: true, options: options)
    draft.fallback = false
    #expect(draft.botRecordPatch == ["notifyPolicy": .object([
        "channels": .array([.string("feishu")]), "feishuBot": .string("mine"), "quietHours": quiet, "fallback": .bool(false)
    ])])
    draft.channels = []
    #expect(draft.botRecordPatch["notifyPolicy"]?["channels"] == .array([]))
    #expect(draft.botRecordPatch["notifyPolicy"]?["feishuBot"] == .string("mine"))
}

@Test("在渠道临时断开时只修改安静时段，不会清掉推送偏好")
func workspaceBotUnlinkedPreferences() {
    let bot: SettingValue = .object(["notifyPolicy": .object([
        "channels": .agentList(["feishu", "weixin"]), "feishuBot": .string("owned")
    ])])
    var draft = PersonalDeliveryDraft.botRecord(bot, options: .object(["weixin": .bool(false)]))
    draft.quiet = true
    let patch = draft.botRecordPatch["notifyPolicy"]
    #expect(patch?["channels"] == .agentList(["feishu", "weixin"]))
    #expect(patch?["feishuBot"] == .string("owned"))
    #expect(patch?["quietHours"]["enabled"] == .bool(true))
}

@Test("尚未刷新的过期请求不能再提交回复或忽略")
func workspaceBotExpiredRequest() {
    let request = BotRecordRequest(value: .object(["kind": .string("question"), "state": .string("open"), "expiresAt": .number(60_000)]))
    let now = Date(timeIntervalSince1970: 60)
    #expect(request.payload(.answer, owner: true, answer: "回复", now: now) == nil)
    #expect(request.payload(.dismiss, owner: false, now: now) == nil)
}
