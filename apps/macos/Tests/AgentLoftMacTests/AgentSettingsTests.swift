import Testing
import LoftKit
@testable import AgentLoftMac

@Test("个人引擎遵守账号授权与启用状态，暂未登录不影响配置")
func agentSettingsEngineScope() {
    let agents = [
        AgentDescriptor(id: "agy", label: "Antigravity", enabled: true, allowed: false),
        AgentDescriptor(id: "codex", label: "Codex", enabled: false),
        AgentDescriptor(id: "claude", label: "Claude Code", enabled: true, allowed: nil),
        AgentDescriptor(id: "pi", label: "Pi", enabled: true)
    ]
    #expect(AgentSettingsContext.choices(agents, personal: true) == ["pi", "claude"])
    let instance = AgentSettingsContext.choices(agents, personal: false)
    #expect(instance.contains("codex") && instance.contains("agy"))
}

@Test("个人默认区分清空和继承，不能越权提交本机工具、自动权限或 TRAE 不支持的工具")
func agentSettingsToolPatch() {
    let prior: AgentFields = ["skills": .null, "permission": .string("ask"), "mcp": .array([])]
    let draft: AgentFields = ["skills": .array([]), "permission": .string("auto"), "machineSkills": .bool(true), "mcp": .null,
                              "memoAccess": .object(["library": .null])]
    let member = AgentToolPolicy.defaultsPatch(draft, previous: prior, engine: "claude", admin: false)
    #expect(member == ["skills": .array([]), "memoAccess": .object(["library": .null])])
    let admin = AgentToolPolicy.defaultsPatch(draft, previous: prior, engine: "claude", admin: true)
    #expect(admin["mcp"] == .null && admin["permission"] == .string("auto"))
    let trae = AgentToolPolicy.defaultsPatch(draft, previous: prior, engine: "trae", admin: true)
    #expect(trae == ["skills": .array([])])
    let unchanged = AgentToolPolicy.defaultsPatch(prior, previous: prior, engine: "codex", admin: true)
    #expect(unchanged.isEmpty)
}

@Test("恢复命令默认值保留并显示本地自定义命令，去掉同名引擎命令")
func agentSettingsCommandReset() {
    let prompt: AgentFields = ["name": .string("review"), "description": .string("审查"), "prompt": .string("检查 $ARGUMENTS")]
    var list = AgentCommandList(rows: [.object(prompt.merging(["hidden": .bool(true), "source": .string("custom")]) { _, new in new })])
    list.reset([
        .object(["name": .string("help"), "source": .string("agent-loft")]),
        .object(["name": .string("review"), "source": .string("agent")]),
        .object(["name": .string("compact"), "source": .string("agent"), "hidden": .bool(true)])
    ])
    #expect(list.preferences["order"].agentStrings == ["help", "review", "compact"])
    #expect(list.preferences["hidden"].agentStrings == ["compact"])
    #expect(list.preferences["custom"] == .array([.object(prompt)]))
    #expect(AgentCommandList.normalize(" ／ReView ") == "review")
}

@Test("保存已有服务商时空 Key 不覆盖，主动清除时探测也不能使用原凭据")
func agentSettingsCredentialHandling() {
    let keep = AgentProviderPolicy.credential(existingID: "gateway", key: "  ", clear: false, discovery: false)
    let reuse = AgentProviderPolicy.credential(existingID: "gateway", key: "", clear: false, discovery: true)
    let clear = AgentProviderPolicy.credential(existingID: "gateway", key: "discard", clear: true, discovery: true)
    #expect(keep.isEmpty)
    #expect(reuse == ["id": .string("gateway")])
    #expect(clear == ["apiKey": .string("")])
}

@Test("空选不能误存为全部模型，全选时未来新增模型也可见")
func agentSettingsModelVisibility() {
    let models = ["default", "fast", "pro"]
    #expect(AgentEnginePolicy.modelSelection([], available: models) == nil)
    #expect(AgentEnginePolicy.modelSelection(["pro", "fast"], available: models) == .agentList(["fast", "pro"]))
    #expect(AgentEnginePolicy.modelSelection(models, available: models) == .array([]))
}
