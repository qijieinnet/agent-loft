import AppKit
import LoftKit
import SwiftUI

/// An empty number field uses the Web form's default. Never silently round or clamp a typed value.
struct BotRuntimeNumber: Equatable {
    var text: String
    let range: ClosedRange<Int>
    let fallback: Int

    init(_ saved: SettingValue, range: ClosedRange<Int>, fallback: Int) {
        self.range = range
        self.fallback = fallback
        text = String(saved.int ?? fallback)
    }

    var value: Int? {
        let raw = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if raw.isEmpty { return fallback }
        guard let number = Int(raw), range.contains(number) else { return nil }
        return number
    }
}

struct BotRunnerDraft: Equatable {
    let main: String
    var scout: String {
        didSet { if blocked { enabled = false } }
    }
    var model: String
    var enabled: Bool
    var interval: BotRuntimeNumber
    var prompt: String
    var effectiveEngine: String { scout.isEmpty ? main : scout }
    var blocked: Bool { effectiveEngine == "agy" }

    static func engines(_ agents: [AgentDescriptor], shared: Bool) -> [AgentDescriptor] {
        agents.filter { $0.enabled && $0.id != "agy" && !(shared && $0.id == "trae") }
    }

    init(_ bot: SettingValue, agents: [AgentDescriptor]) {
        main = bot["agent"].string ?? ""
        let saved = bot["scoutAgent"].string
        scout = Self.engines(agents, shared: bot["isShared"].bool == true).first { $0.id == saved }?.id ?? ""
        model = bot["scoutModel"].string ?? ""
        let heartbeat = bot["heartbeat"]
        enabled = heartbeat["enabled"].bool == true
        interval = BotRuntimeNumber(heartbeat["intervalMin"], range: 15...1440, fallback: 60)
        prompt = heartbeat["prompt"].string ?? ""
        if blocked { enabled = false }
    }

    func suggestions(_ agents: [AgentDescriptor]) -> [String] {
        let models = agents.first { $0.id == effectiveEngine }?.models ?? []
        var seen = Set<String>()
        return (models + ["claude-haiku-4-5", "gpt-5.4-mini", "deepseek-chat"]).filter { seen.insert($0).inserted }
    }

    var patch: AgentFields? {
        guard let minutes = interval.value else { return nil }
        let trimmed = model.trimmingCharacters(in: .whitespacesAndNewlines)
        return [
            "scoutAgent": scout.isEmpty ? .null : .string(scout),
            "scoutModel": trimmed.isEmpty ? .null : .string(trimmed),
            "heartbeat": .object(["enabled": .bool(enabled && !blocked), "intervalMin": .number(Double(minutes)), "prompt": .string(prompt)])
        ]
    }
}

struct BotAutomationDraft: Equatable {
    var rollover: Bool
    var threshold: BotRuntimeNumber
    var summarize: Bool
    var automation: Bool
    var rate: BotRuntimeNumber

    init(_ bot: SettingValue) {
        let context = bot["autoRollover"], scripts = bot["automation"]
        rollover = context["enabled"].bool == true
        threshold = BotRuntimeNumber(context["thresholdPct"], range: 50...95, fallback: 85)
        summarize = context["summarize"].bool != false
        automation = scripts["enabled"].bool == true
        rate = BotRuntimeNumber(scripts["runsPerHour"], range: 1...300, fallback: 30)
    }

    var patch: AgentFields? {
        guard let percent = threshold.value, let runs = rate.value else { return nil }
        return [
            "autoRollover": .object(["enabled": .bool(rollover), "thresholdPct": .number(Double(percent)), "summarize": .bool(summarize)]),
            "automation": .object(["enabled": .bool(automation), "runsPerHour": .number(Double(runs))])
        ]
    }

    static func command(name: String) -> String {
        // Names may contain shell substitutions, quotes or history expansion characters.
        let argument = name.rangeOfCharacter(from: CharacterSet(charactersIn: "\"\\$`!")) != nil
            ? "'" + name.replacingOccurrences(of: "'", with: "'\\''") + "'"
            : "\"\(name)\""
        return "agent-loft bot run \(argument) \"检查最新构建结果\" --wait"
    }
}

struct BotRunnerPage: View {
    let store: WorkspaceSettingsStore
    private let original: BotRunnerDraft
    @ViewState private var draft: BotRunnerDraft

    init(store: WorkspaceSettingsStore) {
        self.store = store
        let initial = BotRunnerDraft(store.entity, agents: store.fleet.agentsByServer[store.server] ?? [])
        original = initial
        _draft = ViewState(wrappedValue: initial)
    }

    private var agents: [AgentDescriptor] { store.fleet.agentsByServer[store.server] ?? [] }

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            WorkspaceGroup("Scout 引擎") {
                let engines = BotRunnerDraft.engines(agents, shared: store.entity["isShared"].bool == true)
                let fallback = draft.main == "agy" ? "不单独指定（AGY 不支持后台巡检/事件分析）" : "跟随 Bot 主引擎"
                WorkspaceSelect("Scout 引擎", selection: $draft.scout, options: [("", fallback)] + engines.map { ($0.id, $0.label) }, showLabel: false)
                HStack(alignment: .bottom) {
                    WorkspaceField("Scout 模型（可选）", text: $draft.model, placeholder: "输入或选择模型")
                    Menu {
                        ForEach(draft.suggestions(agents), id: \.self) { model in
                            Button(model) { draft.model = model }
                        }
                    } label: {
                        Image(systemName: "chevron.down").font(.system(size: 11, weight: .medium))
                            .frame(width: 40, height: 40).background(ChatColor.soft, in: RoundedRectangle(cornerRadius: 10))
                    }.menuStyle(.button).menuIndicator(.hidden).buttonStyle(.plain).help("选择 Scout 模型").accessibilityLabel("选择 Scout 模型")
                }
                Text("用于事件分析和周期巡检，无新事项时不消耗 Token。")
                    .font(.callout).foregroundStyle(SidebarPalette.soft)
            }
            WorkspaceGroup("后台巡检") {
                WorkspaceToggle("启用周期自主巡检（Heartbeat）", isOn: $draft.enabled).disabled(draft.blocked)
                if draft.blocked {
                    Text("Antigravity（agy）不支持周期自主巡检（Heartbeat）与事件 AI 自动分析；如需使用请先在上方选择其他 Scout 引擎。")
                        .font(.caption).foregroundStyle(SidebarPalette.soft)
                } else if draft.enabled {
                    WorkspaceField("巡检间隔（分钟，15–1440）", text: $draft.interval.text, placeholder: "60")
                    WorkspaceField("巡检附加要求", text: $draft.prompt, placeholder: "可选巡检重点，如：检查是否有逾期未闭环的事项", lines: 2, limit: 1000)
                }
                if draft.interval.value == nil { Text("巡检间隔须为 15–1440 分钟的整数").foregroundStyle(.red) }
            }
            if store.owner {
                WorkspaceSave(dirty: draft != original) {
                    if let patch = draft.patch { store.patch(patch, success: "后台巡检设置已保存") }
                }.disabled(draft.interval.value == nil)
            }
        }.disabled(!store.owner)
    }
}

struct BotAutomationPage: View {
    let store: WorkspaceSettingsStore
    private let original: BotAutomationDraft
    @ViewState private var draft: BotAutomationDraft
    @ViewState private var copied = false

    init(store: WorkspaceSettingsStore) {
        self.store = store
        let initial = BotAutomationDraft(store.entity)
        original = initial
        _draft = ViewState(wrappedValue: initial)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            WorkspaceGroup("自动滚存") {
                WorkspaceToggle("上下文超阈值时自动滚存", isOn: $draft.rollover, detail: "空闲时静默执行")
                if draft.rollover {
                    WorkspaceField("触发阈值（%，50–95）", text: $draft.threshold.text, placeholder: "85")
                    WorkspaceToggle("滚存前自动摘录近期交接要点到工作状态本", isOn: $draft.summarize)
                }
                if draft.threshold.value == nil { Text("触发阈值须为 50–95 的整数").foregroundStyle(.red) }
            }.disabled(!store.owner)
            WorkspaceGroup("本机脚本自动化") {
                WorkspaceToggle("允许本机脚本 / CLI 调用", isOn: $draft.automation,
                                detail: "仅限 127.0.0.1。可从本机终端、CI 或脚本派发任务，Agent 无法自行开启。")
                    .disabled(!store.owner)
                if draft.automation {
                    WorkspaceField("每小时最大脚本触发次数（1–300）", text: $draft.rate.text, placeholder: "30").disabled(!store.owner)
                    let command = BotAutomationDraft.command(name: store.entity["name"].string ?? "")
                    Text(command).font(.callout.monospaced()).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                    Button(copied ? "已复制 CLI 调用命令" : "复制命令") {
                        NSPasteboard.general.clearContents()
                        copied = NSPasteboard.general.setString(command, forType: .string)
                        if !copied { store.error = "复制命令失败" }
                    }.controlSize(.small)
                }
                if draft.rate.value == nil { Text("每小时最大脚本触发次数须为 1–300 的整数").foregroundStyle(.red) }
            }
            if store.owner {
                WorkspaceSave(dirty: draft != original) {
                    if let patch = draft.patch { store.patch(patch, success: "自动化与滚存设置已保存") }
                }.disabled(draft.threshold.value == nil || draft.rate.value == nil)
            }
        }
    }
}
