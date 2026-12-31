import LoftKit
import Testing
@testable import AgentLoftMac

@Test("同名笔记库不能自动合并，复用空库时不能再把空库作为上传源")
func connectionMemoReuseIsExclusive() throws {
    let preview = SettingValue.object([
        "local": .array([.object(["key": .string("local-key"), "name": .string("笔记"), "reusable": .bool(true)])]),
        "remote": .array([.object(["key": .string("remote-key"), "name": .string("笔记")])])
    ])
    var plan = ConnectionMemoPlan(state: .object([:]), linkID: "link", preview: preview)
    #expect(plan.selected.isEmpty)
    let local = try #require(plan.rows.first { $0.id == "local-key" })
    let remote = try #require(plan.rows.first { $0.id == "remote-key" })
    plan.choose(local, true)
    plan.choose(remote, true)
    plan.reuseEmpty(remote, true)
    plan.choose(local, true)
    #expect(plan.body["keys"] == .array([.string("remote-key")]))
    #expect(plan.body["reuse"] == .array([.object(["local": .string("local-key"), "remote": .string("remote-key")])]))
    plan.choose(remote, false)
    #expect(plan.reuse.isEmpty)
    #expect(!plan.disabled(local))
}

@Test("已有路由的空选择与旧版全库选择不同，不能跨通道抢占已选笔记库")
func connectionMemoLegacyRouteLocks() throws {
    let preview = SettingValue.object(["local": .array([.object(["key": .string("local-key"), "name": .string("笔记")])])])
    let legacy = SettingValue.object(["routes": .array([.object(["linkId": .string("first"), "keys": .null])])])
    let first = ConnectionMemoPlan(state: legacy, linkID: "first", preview: preview)
    #expect(first.selected.contains("local-key"))
    var second = ConnectionMemoPlan(state: legacy, linkID: "second", preview: preview)
    let row = try #require(second.rows.first)
    second.choose(row, true)
    #expect(second.selected.isEmpty)
    let paused = SettingValue.object(["routes": .array([.object(["linkId": .string("first"), "keys": .array([])])])])
    #expect(ConnectionMemoPlan(state: paused, linkID: "first", preview: preview).selected.isEmpty)
    #expect(ConnectionMemoPlan(state: paused, linkID: "second", preview: preview).selected.contains("local-key"))
}

@Test("飞书机器人保存不回填掩码、不覆盖并发改动，允许解绑并从共享专家推导默认引擎")
func connectionFeishuIndependentSave() throws {
    let original = SettingValue.object(["id": .string("bot_a"), "appSecret": .string("••••••abcd"), "boundBotId": .string("bot_b")])
    let other = SettingValue.object(["id": .string("bot_c"), "enabled": .bool(false)])
    var form = ConnectionBotDraft(original, register: false)
    form.selected = ["e_aaa", "e_bbb"]
    form.preferred = "e_bbb"
    form.bound = ""
    let body = form.payload([ConnectionExpert(id: "e_aaa", label: "A", engine: "pi"),
                             ConnectionExpert(id: "e_bbb", label: "B", engine: "codex")], register: false)
    #expect(body["appSecret"] == .string(""))
    #expect(body["defaultAgent"] == .string("codex"))
    #expect(body["boundBotId"] == nil)
    let saved = try form.updating([other, original], with: .object(body))
    #expect(saved == [other, .object(body)])
    let concurrent = SettingValue.object(["id": .string("bot_a"), "name": .string("新名称")])
    #expect(throws: LoftAPIError.self) { try form.updating([other, concurrent], with: nil) }
}

@Test("实例凭据必须成对且只能发送到不含登录信息及查询参数的 HTTPS 地址")
func connectionAccessValidation() {
    #expect(ConnectionAccess(id: "client", secret: "").value == nil)
    #expect(ConnectionAccess(id: "client", secret: "left\nright").value == nil)
    #expect(ConnectionAccess.endpoint("http://example.com") == nil)
    #expect(ConnectionAccess.endpoint("https://user:pass@example.com") == nil)
    #expect(ConnectionAccess.endpoint("https://example.com/?key=1") == nil)
    #expect(ConnectionAccess.endpoint(" https://example.com/loft ") == "https://example.com/loft")
}
