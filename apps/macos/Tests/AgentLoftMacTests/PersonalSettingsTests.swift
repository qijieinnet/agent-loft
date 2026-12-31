import Foundation
import LoftKit
import Testing
@testable import AgentLoftMac

@Test("Personal web sessions exclude other accounts even for admins, retaining legacy sessions only for admins")
func personalSessionIsolation() {
    func session(_ id: String, _ owner: String?, _ timestamp: Double, current: Bool = false) -> SettingValue {
        .object(["id": .string(id), "userId": owner.map(SettingValue.string) ?? .null,
                 "lastSeen": .number(timestamp), "current": .bool(current)])
    }
    let input = [session("other", "u2", 900), session("old", "u1", 10), session("legacy", nil, 200),
                 session("current", "u1", 1, current: true), session("new", "u1", 300)]
    let admin = PublicUser(id: "u1", name: "甲", role: "admin")
    let member = PublicUser(id: "u1", name: "甲", role: "member")
    #expect(PersonalSessions.owned(input, by: admin).map(\.personalID) == ["current", "new", "legacy", "old"])
    #expect(PersonalSessions.owned(input, by: member).map(\.personalID) == ["current", "new", "old"])
    #expect(PersonalSessions.owned(input, by: admin, native: true).map(\.personalID) == ["current", "new", "old"])
}

@Test("Correcting a repeated phrase archives only citations in the selected paragraph")
func personalProfileSelectionCitations() throws {
    let content = "第一段：同名 [^m_f00]\n第二段：同名 [^cmem_a1] [^cmem_a1] [^cmem_b2]\n第三段 [^cmem_02]"
    let range = (content as NSString).range(of: "同名", options: .backwards)
    let selection = try #require(PersonalProfileSelection.extract(content, range: range))
    #expect(selection.text == "同名")
    #expect(selection.citations == ["cmem_a1", "cmem_b2"])
    #expect(PersonalProfileSelection.extract(content, range: NSRange(location: 0, length: 0)) == nil)
}

@MainActor
@Test("Rendered profile corrections strip only citation links and keep distinct evidence for repeated text")
func personalRenderedProfileEvidence() throws {
    let rendered = PersonalProfileText.render("## 项目\n**项目[23]** [^m_01]\n项目[23] [^m_a] [^m_a] [^m_b]")
    let text = rendered.string as NSString
    let prefix = text.range(of: "项目[23]", options: .backwards)
    let line = text.lineRange(for: prefix)
    let selection = try #require(PersonalProfileSelection.extract(rendered.string, range: line, rendered: rendered))
    #expect(selection.text == "项目[23]")
    #expect(selection.citations == ["m_a", "m_b"])
    let link = text.range(of: "[3]")
    #expect(link.location != NSNotFound)
    #expect(PersonalProfileSelection.extract(rendered.string, range: link, rendered: rendered) == nil)
}

@MainActor
@Test("A second unsaved memory edit keeps the page dirty after saving the first")
func personalMemoryUnsubmittedChanges() {
    let draft = PersonalMemoryDraft()
    draft.edits["a"] = .init(original: "old", text: "new")
    draft.edits["b"] = .init(original: "second", text: "")
    draft.edits["a"] = nil
    #expect(draft.dirty)
    draft.edits["b"]?.text = "second"
    #expect(!draft.dirty)
    draft.correction.text = "修正内容"
    #expect(draft.dirty)
}

@Test("Editing reminders keeps opt-out distinct from missing channels and clears obsolete bindings")
func personalDeliveryOptOut() {
    let options: SettingValue = .object(["feishu": .array([]), "weixin": .bool(false)])
    let task: SettingValue = .object(["push": .array([]), "notify": .string("always")])
    let disabled = PersonalDeliveryDraft(task, isBot: false, options: options)
    #expect(disabled.patch(isBot: false)["push"] == .array([]))
    let stale: SettingValue = .object(["push": .array([.string("web"), .string("feishu"), .string("weixin")]),
                                       "feishuBot": .string("retired")])
    let patch = PersonalDeliveryDraft(stale, isBot: false, options: options).patch(isBot: false)
    #expect(patch["push"] == .array([.string("web")]))
    #expect(patch["feishuBot"] == .string(""))
    let bot: SettingValue = .object(["notifyPolicy": .object(["channels": .array([]), "fallback": .bool(false)])])
    let policy = PersonalDeliveryDraft(bot, isBot: true, options: options).patch(isBot: true)["notifyPolicy"]
    #expect(policy?["channels"] == .array([]))
    #expect(policy?["fallback"] == .bool(false))
}

@Test("A shared Bot and a group with the same identifier cannot share memory operations or clear permissions")
func personalMemoryScopeIsolation() {
    let bot = PersonalMemoryScope(kind: .bot, key: "same", name: "Bot", owner: true)
    let channel = PersonalMemoryScope(kind: .channel, key: "same", name: "群组", owner: false)
    #expect(bot.id != channel.id)
    #expect(!bot.canClear && !channel.canClear)
    let data: SettingValue = .object(["items": .array([.string("private")]), "memories": .array([.string("shared")])])
    #expect(bot.rows(data) == [.string("private")])
    #expect(channel.rows(data) == [.string("shared")])
}
