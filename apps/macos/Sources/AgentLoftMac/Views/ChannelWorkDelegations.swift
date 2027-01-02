import LoftKit
import SwiftUI

struct ChannelWorkTopic: View {
    let store: WorkspaceSettingsStore
    let source: SettingValue

    var body: some View {
        let topic = source["topicId"].string
        Button(topic == nil ? "前往主对话" : "前往任务话题") {
            store.leave {
                store.close()
                Task {
                    guard store.account == store.user?.id else { return }
                    await store.fleet.selectChannelTopic(serverProfileId: store.server, channelId: store.id, topicId: topic)
                }
            }
        }
    }
}

enum ChannelDelegationAction: String {
    case inspect, steer, stop

    func allowed(_ run: SettingValue, userID: String?) -> Bool {
        guard let userID, run["actorId"].string == userID, run["stopping"].bool != true,
              let id = run["taskId"].string, !id.isEmpty else { return false }
        switch self {
        case .inspect: return run["canInspect"].bool == true && run["checkinInFlight"].bool != true
        case .steer: return run["canSteer"].bool == true
        case .stop: return true
        }
    }
}

private extension SettingValue {
    var delegationID: String { self["taskId"].string ?? "" }
}

struct ChannelWorkDelegations: View {
    let store: WorkspaceSettingsStore
    @Binding var instruction: String
    @ViewState private var target: String? = nil
    @ViewState private var stopping: SettingValue? = nil
    @ViewState private var verdict = ""
    @ViewState private var inspectingIds: Set<String> = []

    private var runs: [SettingValue] { store.detail["delegations"].array }
    private var selected: SettingValue? { runs.first { $0.delegationID == target } }
    private var trimmed: String { instruction.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        if !runs.isEmpty || target != nil || !verdict.isEmpty {
            WorkspaceGroup("进行中的委托（\(runs.count)）") {
                if !verdict.isEmpty { Text(verdict).textSelection(.enabled) }
                ForEach(runs, id: \.delegationID) { run in
                    if run.delegationID != runs.first?.delegationID { Divider() }
                    monitor(run)
                }
                if target != nil {
                    WorkspaceField("补充纠偏", text: $instruction, placeholder: "输入补充指令，不打断当前上下文…", lines: 3)
                    HStack {
                        Button("取消") { target = nil; instruction = "" }
                        if let selected, ChannelDelegationAction.steer.allowed(selected, userID: store.user?.id) {
                            Button("发送给\(botName(selected))") { perform(.steer, selected) }
                                .keyboardShortcut(.return, modifiers: .command).disabled(trimmed.isEmpty)
                        } else { Text("该任务已结束或不可补充。").foregroundStyle(.secondary) }
                    }
                }
            }
            .alert("停止委托任务？", isPresented: Binding(get: { stopping != nil }, set: { if !$0 { stopping = nil } }), presenting: stopping) { run in
                Button("取消", role: .cancel) {}
                Button("停止", role: .destructive) { perform(.stop, run) }
            } message: { run in Text("将中断\(botName(run))的当前任务及关联子任务。") }
        }
    }

    private func botName(_ run: SettingValue) -> String {
        let id = run["botId"].string
        return store.entity["bots"].array.first { $0["botId"].string == id }?.agentName ?? id ?? "子 Bot"
    }

    @ViewBuilder private func monitor(_ run: SettingValue) -> some View {
        HStack {
            Text(botName(run)).fontWeight(.medium)
            Spacer()
            ChannelWorkTopic(store: store, source: run)
        }
        Text("已执行 \(run["totalSteps"].int ?? 0) 步 · 最近活动 \(run["lastActivityAt"].personalDate)")
            .font(.caption).foregroundStyle(.secondary)
        if let warning = run["alert"]["message"].string { Label(warning, systemImage: "exclamationmark.triangle").foregroundStyle(.orange) }
        if let summary = run["lastCheckin"]["summary"].string {
            Text((run["lastCheckin"]["byBotName"].string ?? "主 Bot") + "巡检：" + summary).textSelection(.enabled)
        }
        if run["stopping"].bool == true { Text("正在停止…") }
        else if ChannelDelegationAction.stop.allowed(run, userID: store.user?.id) {
            HStack {
                if run["canInspect"].bool == true {
                    let isInspecting = run["checkinInFlight"].bool == true || inspectingIds.contains(run.delegationID)
                    Button(isInspecting ? "巡检中…" : "让主 Bot 检查") { perform(.inspect, run) }
                        .disabled(isInspecting || !ChannelDelegationAction.inspect.allowed(run, userID: store.user?.id))
                }
                if ChannelDelegationAction.steer.allowed(run, userID: store.user?.id) {
                    Button("补充纠偏") { target = run.delegationID }.disabled(target != nil)
                }
                Button("停止", role: .destructive) { stopping = run }
            }.controlSize(.small)
        }
    }

    private func perform(_ action: ChannelDelegationAction, _ run: SettingValue) {
        guard action.allowed(run, userID: store.user?.id) else { return }
        if action == .inspect {
            let id = run.delegationID
            guard inspectingIds.insert(id).inserted else { return }
            Task {
                defer { inspectingIds.remove(id) }
                do {
                    let api = try store.api
                    let response = try await api.settings(store.path + ["tasks", id, action.rawValue], method: "POST", body: [:])
                    guard (try? store.api) === api else { return }
                    let result = response["result"]
                    let label = ["ok": "巡检正常", "steer": "已发出纠偏", "stop": "已叫停任务"][result["verdict"].string ?? ""] ?? "已巡检"
                    verdict = (result["byBotName"].string ?? "主 Bot") + label + "：" + (result["summary"].string ?? "")
                    try? await store.refreshDetail(api)
                } catch {
                    verdict = "巡检失败：\(error.localizedDescription)"
                }
            }
            return
        }
        let body: AgentFields = action == .steer ? ["text": .string(trimmed)] : [:]
        store.perform("", reload: false) { api in
            _ = try await api.settings(store.path + ["tasks", run.delegationID, action.rawValue], method: "POST", body: body)
            guard try store.api === api else { return }
            switch action {
            case .inspect:
                break
            case .steer:
                target = nil
                instruction = ""
                verdict = "已向\(botName(run))发送补充指令"
            case .stop: verdict = "已请求停止\(botName(run))的任务"
            }
            try await store.refreshDetail(api)
        }
    }
}
