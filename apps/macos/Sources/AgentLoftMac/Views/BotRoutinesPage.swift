import AppKit
import LoftKit
import SwiftUI

struct BotRoutineIssue: LocalizedError {
    let message: String
    init(_ message: String) { self.message = message }
    var errorDescription: String? { message }
}

struct BotRoutineCreation {
    let path: [String]
    let body: AgentFields

    init(preview: SettingValue, bot: SettingValue) throws {
        guard preview["outcome"].string == "ready", let id = bot["id"].string,
              bot["unavailable"].string == nil else { throw BotRoutineIssue("请重新解析预览") }
        let draft = preview["draft"]
        switch draft["draftKind"].string {
        case "task":
            guard let key = bot["defaultConvKey"].string else { throw BotRoutineIssue("找不到 Bot 对话") }
            path = ["tasks"]
            var fields: AgentFields = ["title": draft["title"], "prompt": draft["prompt"], "schedule": draft["schedule"],
                                       "notify": draft["notify"], "target": .object(["kind": .string("conv"), "key": .string(key)]),
                                       "botId": .string(id)]
            if let goal = draft["goalCondition"].string, !goal.isEmpty { fields["goalCondition"] = .string(goal) }
            body = fields
        case "trigger":
            guard bot["isOwner"].bool == true else { throw BotRoutineIssue("只有 Bot 所有者可以创建事件监听") }
            path = ["bots", id, "triggers"]
            var config: AgentFields = ["analysisPrompt": .string(draft["analysisPrompt"].string ?? "")]
            switch draft["triggerKind"].string {
            case "http_poll":
                config["url"] = draft["url"]
                config["intervalMin"] = .number(draft["intervalMin"].double ?? 30)
            case "webhook":
                config["matchOp"] = .string(draft["matchOp"].string ?? "any")
                config["matchValue"] = .string(draft["matchValue"].string ?? "")
            default: throw BotRoutineIssue("不支持的监听类型")
            }
            let direct = bot["analysisBlocked"].bool == true && draft["mode"].string == "analyze_and_notify"
            body = ["name": draft["name"], "kind": draft["triggerKind"], "mode": direct ? .string("notify_direct") : draft["mode"],
                    "severity": draft["severity"], "config": .object(config)]
        default: throw BotRoutineIssue("无法识别预览，请重新解析")
        }
    }
}

// Mutations here share the page with independent drafts. Refresh data without resetting view identity.
extension WorkspaceSettingsStore {
    func performBotChange(_ message: String, operation: @escaping @MainActor (LoftAPIClient) async throws -> Void) {
        perform(message, reload: false) { [self] api in
            try await operation(api)
            do { try await refreshDetail(api) }
            catch { throw BotRoutineIssue("操作已完成，刷新失败：\(error.localizedDescription)") }
        }
    }
}

private enum RoutineSheet {
    case trigger(SettingValue?), task(BotRoutineTask), credential(String), test(String)
}

private struct RoutineConfirmation {
    let title: String
    let detail: String
    let action: () -> Void
}

struct BotRoutinesPage: View {
    let store: WorkspaceSettingsStore
    @ViewState private var sentence = ""
    @ViewState private var preview: SettingValue = .null
    @ViewState private var sheet: RoutineSheet? = nil
    @ViewState private var copyResult = ""
    @ViewState private var confirmation: RoutineConfirmation? = nil

    private var blocked: Bool { store.entity["analysisBlocked"].bool == true }
    private var unavailable: Bool { store.entity["unavailable"].string != nil }
    private static let labels = ["running": "运行中", "warning": "需关注", "active": "启用中", "paused": "已暂停", "completed": "已完成",
                                 "pending": "待处理", "analyzing": "AI 分析中", "notified": "已推送", "silent": "静默记录", "archived": "仅留档",
                                 "failed": "投递失败", "cancelled": "已取消", "error": "出错", "skipped": "跳过", "interrupted": "中断"]

    var body: some View {
        let routines = store.detail["routines"].array
        let events = store.detail["events"].array
        let tasks = Dictionary(uniqueKeysWithValues: store.detail["tasks"].array.map { ($0.agentID, $0) })
        let triggers = Dictionary(uniqueKeysWithValues: store.detail["triggers"].array.map { ($0.agentID, $0) })
        VStack(alignment: .leading, spacing: 18) {
            quickCreate
            Button("刷新例行与事件", systemImage: "arrow.clockwise") { store.reload() }
            WorkspaceGroup("全部例行与监听（\(routines.count)）") {
                if blocked { Text("Antigravity 不支持高频监控分析。监听仅限规则直推或仅记录；如需 AI 分析，请在概览配置其他 Scout 引擎。").foregroundStyle(.secondary) }
                if routines.isEmpty { WorkspaceEmpty("clock", "还没有定时任务、目标或事件监听") }
                ForEach(routines, id: \.agentID) { item in
                    if item.agentID != routines.first?.agentID { Divider() }
                    routine(item)
                    if let id = item["taskId"].string, let task = tasks[id] {
                        taskActions(task)
                    } else if store.owner, let id = item["triggerId"].string, let trigger = triggers[id] {
                        triggerActions(trigger)
                    } else if item["kind"].string == "checkin" {
                        Button("配置后台巡检") { store.go(.runner) }
                    }
                }
            }
            WorkspaceGroup("事件收件箱（最近 \(events.count) 条）") {
                if events.isEmpty { WorkspaceEmpty("tray", "暂无捕获到的事件") }
                ForEach(events.indices, id: \.self) { index in
                    if index > 0 { Divider() }
                    event(events[index])
                }
            }
        }
        .buttonBorderShape(.capsule)
        .preference(key: SettingsDirty.self, value: !sentence.isEmpty)
        .sheet(isPresented: Binding(get: { sheet != nil }, set: { if !$0 { sheet = nil } })) {
            modal.workspaceForm().interactiveDismissDisabled().disabled(store.busy)
        }
        .alert(confirmation?.title ?? "", isPresented: Binding(get: { confirmation != nil }, set: { if !$0 { confirmation = nil } }), presenting: confirmation) { request in
            Button("取消", role: .cancel) {}
            Button("确认", role: .destructive, action: request.action)
        } message: { request in Text(request.detail) }
    }

    @ViewBuilder private var modal: some View {
        switch sheet {
        case .task(let initial): BotRoutineTaskEditor(store: store, initial: initial, cancel: closeEditor)
        case .trigger(let trigger):
            BotRoutineTriggerEditor(store: store, trigger: trigger, cancel: closeEditor) { body in
                let path = store.path + ["triggers"]
                if let trigger {
                    store.performBotChange("已保存监听") { api in
                        try await api.settings(path + [trigger.agentID], method: "PATCH", body: body.filter { $0.key != "kind" })
                        closeEditor()
                    }
                } else { create(path, body: body) }
            }
        case .credential(let sample):
            VStack(alignment: .leading, spacing: 16) {
                Text("Webhook 凭据（仅展示这一次）").font(.headline)
                Text("服务端只保存密钥哈希，关闭后无法再次查看明文，可随时轮换新密钥。")
                Text(sample).font(.system(.body, design: .monospaced)).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                HStack {
                    Button("复制 curl 示例") {
                        NSPasteboard.general.clearContents()
                        copyResult = NSPasteboard.general.setString(sample, forType: .string) ? "已复制" : "复制失败"
                    }
                    if !copyResult.isEmpty { Text(copyResult).font(.caption) }
                    Spacer()
                    Button("我已保存") { finishResult() }.buttonStyle(WorkspaceButtonStyle(primary: true))
                }
            }.padding(24).frame(width: 500)
        case .test(let result):
            VStack(spacing: 16) {
                Text(result).textSelection(.enabled)
                Button("知道了") { finishResult() }.keyboardShortcut(.defaultAction)
            }.padding(24).frame(width: 360)
        case nil: EmptyView()
        }
    }

    private func closeEditor() {
        store.error = nil
        sheet = nil
    }

    private func finishResult() {
        sheet = nil
        store.reload()
    }

    private var quickCreate: some View {
        WorkspaceGroup("一句话快速新建") {
            WorkspaceField("", text: $sentence, placeholder: "每天早上 9 点检查待办并汇总，直到 v1.2 发布完成", lines: 2, limit: 2000)
                .onChange(of: sentence) { _, _ in preview = .null }
            if let reason = store.entity["unavailable"].string { Text(reason).foregroundStyle(.secondary) }
            Button("解析预览") {
                let text = sentence.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !text.isEmpty else { store.error = "请先输入一句话描述"; return }
                store.perform("", reload: false) { api in
                    preview = .null
                    let result = try await api.settings(store.path + ["routines", "parse"], method: "POST", body: ["sentence": .string(text)])
                    if sentence.trimmingCharacters(in: .whitespacesAndNewlines) == text { preview = result }
                }
            }.buttonStyle(WorkspaceButtonStyle(primary: true))
                .disabled(unavailable || sentence.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            if preview["outcome"].string == "ready" {
                let draft = preview["draft"]
                Text(preview["summary"].string ?? "").bold()
                if let goal = draft["goalCondition"].string { Text("目标达成条件：\(goal)") }
                if let url = draft["url"].string { Text(url).textSelection(.enabled) }
                if blocked && draft["mode"].string == "analyze_and_notify" { Text("当前引擎受限，将改为规则直推。") }
                let denied = draft["draftKind"].string == "trigger" && !store.owner
                if denied { Text("只有 Bot 所有者可以创建事件监听。") }
                HStack {
                    Button("确认创建") {
                        do {
                            let creation = try BotRoutineCreation(preview: preview, bot: store.entity)
                            create(creation.path, body: creation.body, fromPreview: true)
                        } catch { store.error = error.localizedDescription }
                    }.buttonStyle(WorkspaceButtonStyle(primary: true)).disabled(denied || unavailable)
                    Button("取消") { preview = .null }
                }
            } else if let detail = preview["detail"].string {
                if preview["outcome"].string == "needsMore" { Text("还需要补充信息").bold() }
                Text(detail)
            }
            Divider()
            ViewThatFits(in: .horizontal) {
                HStack { createButtons }.fixedSize()
                VStack(alignment: .leading, spacing: 8) { createButtons }
            }
        }
    }

    @ViewBuilder private var createButtons: some View {
        Button("定时或目标任务", systemImage: "plus") { openTask(nil) }.disabled(unavailable)
        if store.owner {
            Button("事件监听", systemImage: "plus") { store.error = nil; sheet = .trigger(nil) }
        }
    }

    private func create(_ path: [String], body: AgentFields, fromPreview: Bool = false) {
        let webhook = body["kind"]?.string == "webhook"
        let submit: @MainActor (LoftAPIClient) async throws -> Void = { api in
            let result = try await api.settings(path, method: "POST", body: body)
            if fromPreview { preview = .null; sentence = "" }
            if webhook { try await showCredential(result, api: api) }
            else { sheet = nil }
        }
        if webhook { store.perform("已创建", reload: false, operation: submit) }
        else { store.performBotChange("已创建", operation: submit) }
    }

    private func showCredential(_ result: SettingValue, api: LoftAPIClient) async throws {
        let base = await api.currentBaseURL()
        guard let id = result["trigger"]["id"].string, let secret = result["secret"].string,
              let url = LoftURLBuilder.buildURL(baseURL: base, segments: ["api", "bot-hooks", id]) else {
            sheet = nil
            throw BotRoutineIssue("操作已完成，但未取得 Webhook 凭据，请刷新后轮换密钥")
        }
        copyResult = ""
        let endpoint = url.absoluteString.replacingOccurrences(of: "'", with: "'\\''")
        sheet = .credential("""
        curl -X POST '\(endpoint)' \\
          -H 'Authorization: Bearer \(secret)' \\
          -H 'Content-Type: application/json' \\
          -d '{"eventId":"run-001","status":"failed","message":"备份校验失败"}'
        """)
    }

    private func openTask(_ id: String?) {
        store.perform("", reload: false) { api in
            async let targets = api.settings(["conversations"])
            let data = try await api.settings(["tasks"])
            let task = data["tasks"].array.first { $0.agentID == id }
            if id != nil && task == nil { throw BotRoutineIssue("这个任务不存在了") }
            let conversations = try await targets
            sheet = .task(BotRoutineTask(task: task, bot: store.entity, data: data, conversations: conversations.array))
        }
    }

    private func status(_ item: SettingValue) -> Text {
        let code = item["status"].string ?? ""
        return Text(Self.labels[code] ?? code).font(.caption).foregroundColor(.secondary)
    }

    private func routine(_ item: SettingValue) -> some View {
        let icons = ["schedule": "clock", "goal": "target", "trigger": "bolt", "checkin": "eye"]
        return VStack(alignment: .leading, spacing: 7) {
            HStack {
                Label(item["title"].string ?? "", systemImage: icons[item["kind"].string ?? ""] ?? "circle").bold()
                Spacer()
                status(item)
            }
            if let fact = item["fact"].string, !fact.isEmpty {
                Text(fact).foregroundStyle(.secondary)
            }
            Grid(alignment: .topLeading, horizontalSpacing: 12) {
                ForEach(["what", "starts", "does", "until"], id: \.self) { key in
                    GridRow {
                        Text(["what": "做什么", "starts": "触发", "does": "行为", "until": "直到"][key] ?? key).fixedSize().foregroundStyle(.secondary)
                        Text(item["parts"][key].string ?? "").textSelection(.enabled)
                    }
                }
            }
            if let progress = item["goalProgress"].string { Text("进展：\(progress)") }
        }
    }

    @ViewBuilder private func taskActions(_ task: SettingValue) -> some View {
        let path = ["tasks", task.agentID]
        let name = task["title"].string ?? "任务"
        let runs = task["runs"].array
        let running = runs.contains { $0["status"].string == "running" }
        let push = task["push"] == .null ? ["web"] : task["push"].agentStrings
        let destinations = push.map { ["web": "Web", "feishu": "飞书", "weixin": "微信"][$0] ?? $0 }
        Text((push.isEmpty ? "不推送" : "推送到" + destinations.joined(separator: "、")) + (task["freshContext"].bool == true ? " · 不带上下文" : ""))
            .font(.caption).foregroundStyle(.secondary)
        if task["target"]["kind"].string == "dedicated" && task["permission"].string == "full" {
            Text("专用对话：完全允许").foregroundStyle(.orange)
        }
        HStack(spacing: 5) {
            Button(running ? "运行中" : "立即运行") {
                store.performBotChange("已开始运行，结果会发到对话里") { api in try await api.settings(path + ["run"], method: "POST") }
            }.disabled(running)
            Button("编辑") { openTask(task.agentID) }
            if task["goalStatus"].string == "completed" {
                Button("重启目标") {
                    confirmation = RoutineConfirmation(title: "重新启用「\(name)」？", detail: "将清除已完成状态，继续按原计划运行。") {
                        store.performBotChange("目标已重新启用") { api in
                            try await api.settings(path, method: "PATCH", body: ["enabled": .bool(true)])
                        }
                    }
                }
            } else { toggle(task, path: path, resume: "恢复") }
        }.controlSize(.small)
        HStack {
            if let key = task["target"]["key"].string { Button("打开对话") { store.openConversation(key: key) } }
            Button("删除", role: .destructive) { remove(path, name: name, detail: "删除后不再执行，已产生的对话仍保留。") }
        }.controlSize(.small)
        if let latest = runs.first {
            runLine(latest)
            if runs.count > 1 {
                DisclosureGroup("更早的 \(runs.count - 1) 次运行") {
                    ForEach(runs.dropFirst(), id: \.agentID) { runLine($0) }
                }
            }
        } else { Text("还没有运行过").font(.caption).foregroundStyle(.secondary) }
    }

    private func runLine(_ run: SettingValue) -> some View {
        let code = run["status"].string ?? ""
        let preview = run["preview"].string ?? ""
        return VStack(alignment: .leading, spacing: 4) {
            HStack {
                if code == "running" { ProgressView().controlSize(.mini) }
                Text(["notified": "已提醒", "silent": "无需提醒"][code] ?? Self.labels[code] ?? code).font(.caption)
                timestamp(run["at"])
            }
            Text(verbatim: preview.isEmpty ? run["note"].string ?? "" : preview).textSelection(.enabled)
            if let key = run["convKey"].string { Button("查看运行对话") { store.openConversation(key: key) }.controlSize(.small) }
        }.frame(maxWidth: .infinity, alignment: .leading)
    }

    private func toggle(_ item: SettingValue, path: [String], resume: String) -> some View {
        let enabled = item["enabled"].bool == true
        return Button(enabled ? "暂停" : resume) {
            store.performBotChange(enabled ? "已暂停" : "已启用") { api in
                try await api.settings(path, method: "PATCH", body: ["enabled": .bool(!enabled)])
            }
        }
    }

    private func remove(_ path: [String], name: String, detail: String) {
        confirmation = RoutineConfirmation(title: "删除「\(name)」？", detail: detail) {
            store.performBotChange("已删除") { api in try await api.settings(path, method: "DELETE") }
        }
    }

    private func triggerActions(_ trigger: SettingValue) -> some View {
        let path = store.path + ["triggers", trigger.agentID]
        return VStack(alignment: .leading, spacing: 6) {
            HStack {
                toggle(trigger, path: path, resume: "启用")
                if store.detail["isAdmin"].bool == true || (trigger["kind"].string != "internal" && trigger["config"]["allowPrivate"].bool != true) {
                    Button("编辑") { store.error = nil; sheet = .trigger(trigger) }
                }
                Button("试运行") {
                    store.perform("", reload: false) { api in
                        let result = try await api.settings(path + ["test"], method: "POST")
                        let reason = result["reason"].string ?? result["error"].string ?? "无变化"
                        let fired = result["accepted"].bool == true || result["changed"].bool == true
                        sheet = .test(fired ? "已触发测试事件" : "未触发（\(reason)）")
                    }
                }
                Button("删除", role: .destructive) { remove(path, name: trigger.agentName, detail: "会同时吊销密钥并清除该监听的事件记录。") }
            }
            if trigger["kind"].string == "webhook" {
                Button("轮换密钥") {
                    confirmation = RoutineConfirmation(title: "轮换「\(trigger.agentName)」的密钥？", detail: "原密钥会立即失效。请保存新密钥并更新外部系统。") {
                        store.perform("", reload: false) { api in
                            let result = try await api.settings(path + ["rotate"], method: "POST")
                            try await showCredential(result, api: api)
                        }
                    }
                }
            }
        }.controlSize(.small)
    }

    @ViewBuilder private func timestamp(_ value: SettingValue) -> some View {
        if let ms = value.double { Text(Date(timeIntervalSince1970: ms / 1000), format: .dateTime.month().day().hour().minute()).font(.caption) }
    }

    @ViewBuilder private func event(_ event: SettingValue) -> some View {
        HStack { Text(event["summary"].string ?? "").bold(); Spacer(); status(event) }
        HStack { timestamp(event["createdAt"]); Text(event["dedupKey"].string ?? "").textSelection(.enabled) }.foregroundStyle(.secondary)
        if let error = event["deliveryState"]["error"].string { Text(error).textSelection(.enabled) }
        HStack {
            if let key = event["analysisConvKey"].string { Button("查看分析会话") { store.openConversation(key: key) } }
            if ["failed", "cancelled"].contains(event["status"].string ?? ""), let id = event["id"].int {
                Button("重试投递") {
                    store.performBotChange("已重新排队投递") { api in try await api.settings(store.path + ["events", String(id), "retry"], method: "POST") }
                }
            }
        }.controlSize(.small)
    }
}
