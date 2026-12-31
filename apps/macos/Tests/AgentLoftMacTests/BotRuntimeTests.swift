import LoftKit
import Testing
@testable import AgentLoftMac

@Test("旧专家未迁移时不重绑引擎，不提交工具或未改目录，成员不能代为迁移")
func workspaceBotLegacyIdentity() {
    let bot = SettingValue.object([
        "expertId": .string("writer"), "expert": .object(["name": .string("写作")]),
        "agent": .string("claude"), "cwd": .string("/workspace"), "isOwner": .bool(true)
    ])
    let original = BotIdentityDraft(bot, agents: [AgentDescriptor(id: "claude", label: "Claude", enabled: true)])
    var draft = original
    draft.soul = "保留专家"
    draft.primary = true
    #expect(draft.patch(from: original, owner: true) == ["soul": .string("保留专家"), "isPrimary": .bool(true)])
    draft.engine = "claude"
    draft.cwd = ""
    let migrated = draft.patch(from: original, owner: true)
    #expect(migrated["engine"] == .string("claude"))
    #expect(migrated["cwd"] == .null && migrated["tools"] == .null)
    #expect(draft.patch(from: original, owner: false).isEmpty)
}

@Test("成员私聊从共享工具开始，保留暂不可用项，明确区分全不选和重新继承")
func workspaceBotMemberTools() {
    let shared = SettingValue.object(["skills": .agentList(["inactive"]), "mcp": .agentList(["private"])])
    let original = BotIdentityDraft(.object(["engine": .string("codex"), "tools": shared]), agents: [])
    var draft = original
    draft.custom = true
    draft.primary = true
    draft.cwd = "/another"
    draft.soul = "不能越权"
    #expect(draft.patch(from: original, owner: false) == ["tools": shared])
    draft.tools = ["skills": .array([]), "mcp": .array([])]
    #expect(draft.patch(from: original, owner: false) == ["tools": .object(["skills": .array([]), "mcp": .array([])])])
    draft.custom = false
    #expect(draft.patch(from: original, owner: false) == ["tools": .null])
    let personal = BotIdentityDraft(.object(["engine": .string("codex"), "tools": shared, "memberToolsCustom": .bool(true)]), agents: [])
    #expect(personal.patch(from: personal, owner: false) == ["tools": shared])
}

@Test("切换 TRAE 不提交 MCP，切回保留勾选；本机工具仅管理员且引擎支持时可选")
func workspaceBotEngineTools() {
    let tools = SettingValue.object(["skills": .agentList(["skill"]), "mcp": .agentList(["machine:local"])])
    let original = BotIdentityDraft(.object(["isOwner": .bool(true), "engine": .string("codex"), "tools": tools]), agents: [])
    let catalog = SettingValue.object(["machinePrefix": .string("machine:"), "machineMcp": .object([
        "codex": .agentList(["local"]), "agy": .agentList(["other"])
    ])])
    var draft = original
    #expect(draft.servers(catalog, admin: false).isEmpty)
    #expect(draft.servers(catalog, admin: true).map(\.agentID) == ["machine:local"])
    draft.engine = "agy"
    #expect(draft.servers(catalog, admin: true).isEmpty)
    draft.engine = "trae"
    #expect(draft.patch(from: original, owner: true)["tools"] == .object(["skills": .agentList(["skill"]), "mcp": .array([])]))
    draft.engine = "codex"
    #expect(draft.patch(from: original, owner: true)["tools"] == tools)
}

@Test("共享 Bot 保留现有受限引擎但禁止切入；Scout 不提供 AGY，共享时也不提供 TRAE")
func workspaceBotEngineEligibility() {
    let agents = [
        AgentDescriptor(id: "codex", label: "Codex", enabled: true, allowed: false),
        AgentDescriptor(id: "agy", label: "AGY", enabled: true),
        AgentDescriptor(id: "trae", label: "TRAE", enabled: true),
        AgentDescriptor(id: "pi", label: "Pi", enabled: false),
        AgentDescriptor(id: "claude", label: "Claude", enabled: true, allowed: nil)
    ]
    #expect(BotIdentityDraft.engines(agents).map(\.id) == ["agy", "trae", "claude"])
    #expect(BotIdentityDraft.restricted("trae", shared: true, current: "agy"))
    #expect(!BotIdentityDraft.restricted("agy", shared: true, current: "agy"))
    #expect(BotRunnerDraft.engines(agents, shared: true).map(\.id) == ["codex", "claude"])
    #expect(BotRunnerDraft.engines(agents, shared: false).map(\.id) == ["codex", "trae", "claude"])
}

@Test("Scout 切回跟随 AGY 强制关闭巡检，保留巡检要求，空模型用 null 清除")
func workspaceBotScoutHeartbeat() {
    let agents = [AgentDescriptor(id: "codex", label: "Codex", enabled: true, models: ["custom", "gpt-5.4-mini"])]
    var draft = BotRunnerDraft(.object([
        "agent": .string("agy"), "scoutAgent": .string("codex"), "scoutModel": .string(" custom "),
        "heartbeat": .object(["enabled": .bool(true), "prompt": .string("检查构建"), "lastRunAt": .number(123)])
    ]))
    #expect(draft.suggestions(agents) == ["custom", "gpt-5.4-mini", "claude-haiku-4-5", "deepseek-chat"])
    #expect(draft.patch?["scoutModel"] == .string("custom"))
    draft.interval.text = "14"
    #expect(draft.patch == nil)
    draft.interval.text = "1440"
    #expect(draft.patch?["heartbeat"] == .object(["enabled": .bool(true), "prompt": .string("检查构建"), "intervalMin": .number(1440)]))
    draft.scout = ""
    draft.model = "  "
    draft.interval.text = ""
    #expect(draft.patch == ["scoutAgent": .null, "scoutModel": .null, "heartbeat": .object([
        "enabled": .bool(false), "intervalMin": .number(60), "prompt": .string("检查构建")
    ])])
    draft.scout = "codex"
    #expect(!draft.enabled)
}

@Test("Scout 临时停用时编辑巡检内容不会改用主引擎，个人绑定引擎不可越权选择")
func workspaceBotScoutUnavailable() {
    let agents = [AgentDescriptor(id: "trae", label: "TRAE", enabled: true, allowed: false)]
    var draft = BotRunnerDraft(.object(["agent": .string("agy"), "scoutAgent": .string("claude"),
                                         "heartbeat": .object(["enabled": .bool(true)])]))
    draft.prompt = "提醒待办"
    #expect(draft.patch?["scoutAgent"] == .string("claude"))
    #expect(draft.patch?["heartbeat"]?["enabled"] == .bool(true))
    #expect(BotRunnerDraft.engines(agents, shared: false).isEmpty)
}

@Test("滚存及本机调用不越界提交，折叠后仍保留自定义值和关闭的摘要开关")
func workspaceBotAutomationBounds() {
    var draft = BotAutomationDraft(.object(["autoRollover": .object(["summarize": .bool(false)])]))
    draft.threshold.text = "96"
    #expect(draft.patch == nil)
    draft.threshold.text = "50"
    draft.rate.text = "0"
    #expect(draft.patch == nil)
    draft.rate.text = "300"
    #expect(draft.patch == [
        "autoRollover": .object(["enabled": .bool(false), "summarize": .bool(false), "thresholdPct": .number(50)]),
        "automation": .object(["enabled": .bool(false), "runsPerHour": .number(300)])
    ])
}

@Test("复制 CLI 命令时将名字里的命令替换、引号作为字面量传递")
func workspaceBotShellName() {
    let command = BotAutomationDraft.command(name: "Sam's $(build)")
    #expect(command == #"agent-loft bot run 'Sam'\''s $(build)' "检查最新构建结果" --wait"#)
}
