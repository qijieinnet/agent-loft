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

@Test("飞书保存前阻止被服务端静默忽略的掩码和白名单项")
func connectionBotCredentialValidation() {
    var draft = ConnectionBotDraft(.null, register: false)
    draft.secret = " ••••••1234"
    draft.owners = "ou_one,not_an_open_id"
    #expect(draft.maskedSecret)
    #expect(draft.invalidOwners)
    draft.owners = "OU_ONE, ou_two\nou_three"
    #expect(!draft.invalidOwners)
    #expect(draft.payload([], register: false)["allowFrom"]?.cStrings == ["ou_one", "ou_two", "ou_three"])
}

@Test("实例配对码使用服务端的小写十六进制格式，不能用飞书绑定码或全角字符替代")
func connectionInstanceInviteFormat() {
    #expect(ConnectionAccess.validInvite("0123456789abcdef0123456789abcdef"))
    #expect(!ConnectionAccess.validInvite("ABCDEFGH"))
    #expect(!ConnectionAccess.validInvite("0123456789abcdef0123456789abcdeF"))
    #expect(!ConnectionAccess.validInvite(String(repeating: "a", count: 29) + "１"))
}

@Test("记忆合并按服务端 UTF-16 长度校验，只有画像和关于我允许清空")
func connectionMemoryResolutionLimits() {
    let profile = ConnectionMemoryMerge(kind: "profile")
    let about = ConnectionMemoryMerge(kind: "about")
    let item = ConnectionMemoryMerge(kind: "scope_item")
    #expect(profile.valid(""))
    #expect(about.valid(""))
    #expect(!item.valid(" \n"))
    #expect(!ConnectionMemoryMerge(kind: "item").valid("\t"))
    let text = String(repeating: "𠀀", count: 250)
    #expect(item.valid(text))
    #expect(!item.valid(text + "字"))
    let long = String(repeating: "字", count: 2001)
    #expect(!about.valid(long))
    #expect(profile.valid(long))
    #expect(!profile.valid(long + long))
}

@Test("备忘录同步范围不能取消有未处理冲突的库，其他库仍可停用并可还原草稿")
func connectionMemoConflictSelection() throws {
    let state = SettingValue.object([
        "routes": .array([.object(["linkId": .string("link"), "keys": .array([.string("a"), .string("b")])])]),
        "conflicts": .array([.object(["vaultKey": .string("a")])])
    ])
    let preview = SettingValue.object(["local": .array([
        .object(["key": .string("a"), "name": .string("有冲突")]),
        .object(["key": .string("b"), "name": .string("可停用")])
    ])])
    var plan = ConnectionMemoPlan(state: state, linkID: "link", preview: preview)
    let a = try #require(plan.rows.first { $0.id == "a" })
    let b = try #require(plan.rows.first { $0.id == "b" })
    plan.choose(a, false)
    plan.choose(b, false)
    #expect(plan.body["keys"] == .array([.string("a")]))
    #expect(plan.dirty && plan.canApply)
    plan.choose(b, true)
    #expect(!plan.dirty)
    let changed = ConnectionMemoPlan(state: state, linkID: "link", preview: .object([:]))
    #expect(!changed.canApply)
}

@Test("备忘录合并按 UTF-8 字节限制并拒绝空字符")
func connectionMemoResolutionLimits() {
    let text = String(repeating: "é", count: 1024 * 1024)
    #expect(ConnectionMemoMerge.valid(text))
    #expect(!ConnectionMemoMerge.valid(text + "a"))
    #expect(!ConnectionMemoMerge.valid("笔记\0正文"))
}
