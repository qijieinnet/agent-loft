import LoftKit
import SwiftUI

struct BotRecordRequest {
    enum Action: String { case answer, done, dismiss, reopen }
    let value: SettingValue
    var kind: String { value["kind"].string ?? "" }
    var state: String { value["state"].string ?? "" }
    var isQuestion: Bool { kind == "question" }
    var isAccess: Bool { kind == "access" }
    var link: URL? {
        guard let raw = value["linkUrl"].string, let url = URL(string: raw), url.scheme?.lowercased() == "https",
              let host = url.host, !host.isEmpty, url.user == nil, url.password == nil else { return nil }
        return url
    }

    func payload(_ action: Action, owner: Bool, answer: String = "", now: Date = .now) -> AgentFields? {
        if action == .reopen {
            guard state == "dismissed" else { return nil }
            if let closed = value["closedAt"].double, now.timeIntervalSince1970 * 1000 - closed >= 86_400_000 { return nil }
        } else {
            guard state == "open" else { return nil }
            if let expiry = value["expiresAt"].double, expiry <= now.timeIntervalSince1970 * 1000 { return nil }
            if action == .answer {
                let text = answer.trimmingCharacters(in: .whitespacesAndNewlines)
                guard isQuestion, !text.isEmpty, text.utf16.count <= 2000 else { return nil }
                return ["action": .string("answer"), "answer": .string(text)]
            }
            if action == .done && (isQuestion || (isAccess && !owner)) { return nil }
        }
        return ["action": .string(action.rawValue)]
    }

    // The inbox is shared, but delivery goes to the responding member's own default conversation.
    static func destination(_ result: SettingValue, bot: SettingValue) -> String? {
        let personalKey = bot[bot["isOwner"].bool == true ? "mainConvKey" : "dmConvKey"].string
        guard let key = result["deliveredConvKey"].string, !key.isEmpty,
              key == personalKey, key == bot["defaultConvKey"].string else { return nil }
        return key
    }
}

private struct BotReplyDraft {
    var title: String
    var answer = ""
    var picked: [String] = []
}

struct BotRequestsPage: View {
    let store: WorkspaceSettingsStore
    @ViewState private var receipt: SettingValue? = nil
    @ViewState private var replies: [String: BotReplyDraft] = [:]

    var body: some View {
        let requests = store.detail["requests"].array
        let open = requests.filter { $0["state"].string == "open" }
        let closed = requests.filter { $0["state"].string != "open" }
        let pending = Set(open.map(\.personalID))
        let orphaned = replies.keys.filter { !pending.contains($0) }.sorted()
        VStack(alignment: .leading, spacing: 18) {
            Button("刷新请求", systemImage: "arrow.clockwise") { store.reload() }
            ForEach(orphaned, id: \.self) { id in
                if let draft = replies[id] {
                    WorkspaceGroup("请求已处理或不再显示：\(draft.title)") {
                        Text("此回复未提交，请复制保留需要的内容。").foregroundStyle(.secondary)
                        Text(verbatim: draft.answer).textSelection(.enabled)
                        Button("丢弃回复", role: .destructive) { replies[id] = nil }
                    }
                }
            }
            WorkspaceGroup("待处理请求（\(open.count)）") {
                Text("后台巡检或执行任务时发起的请求会保存在这里。你的回复会送回你与 Bot 的对话，让它继续处理。").font(.callout).foregroundStyle(.secondary)
                if open.isEmpty { WorkspaceEmpty("tray", "暂无待处理请求") }
                cards(open)
            }
            if !closed.isEmpty {
                WorkspaceGroup("最近已处理（\(closed.count)）") { cards(closed) }
            }
        }
        .preference(key: SettingsDirty.self, value: !replies.isEmpty)
        .alert("请求已处理", isPresented: Binding(get: { receipt != nil }, set: { if !$0 { receipt = nil } }), presenting: receipt) { result in
            if let key = BotRecordRequest.destination(result, bot: store.entity) {
                Button("查看会话") { store.openConversation(key: key) }
            }
            Button("关闭", role: .cancel) {}
        } message: { result in
            if let error = result["deliveryError"].string {
                Text("已记录，但回传失败：\(error.prefix(220))")
            } else {
                Text("已回传给 Bot 继续推进。")
            }
        }
    }

    private func cards(_ rows: [SettingValue]) -> some View {
        ForEach(rows, id: \.personalID) { row in
            if row.personalID != rows.first?.personalID { Divider() }
            BotRecordCard(store: store, request: BotRecordRequest(value: row), receipt: $receipt, reply: Binding(
                get: { replies[row.personalID] ?? BotReplyDraft(title: row["title"].string ?? "") },
                set: { replies[row.personalID] = $0.answer.isEmpty ? nil : $0 }
            ))
        }
    }
}

private struct BotRecordCard: View {
    let store: WorkspaceSettingsStore
    let request: BotRecordRequest
    @Binding var receipt: SettingValue?
    @Binding var reply: BotReplyDraft
    @ViewState private var confirmDismiss = false

    private static let kinds = ["question": "提问", "step": "外部步骤", "notice": "须知", "access": "凭据/权限"]
    private static let states = ["open": "待处理", "answered": "已回复", "done": "已完成", "dismissed": "已忽略", "withdrawn": "已撤回", "expired": "已过期"]
    private var value: SettingValue { request.value }

    var body: some View {
        VStack(alignment: .leading, spacing: 9) {
            HStack(alignment: .firstTextBaseline) {
                Text("\(Self.kinds[request.kind] ?? request.kind) · \(value["title"].string ?? "")")
                    .fontWeight(.medium).textSelection(.enabled)
                Spacer(minLength: 4)
                Text(Self.states[request.state] ?? request.state).font(.caption).fixedSize()
                    .padding(.horizontal, 8).padding(.vertical, 3).background(ChatColor.soft, in: Capsule())
            }
            if request.state == "open" { openCard } else { closedCard }
        }
        .buttonBorderShape(.capsule)
        .confirmationDialog("忽略这个请求？", isPresented: $confirmDismiss, titleVisibility: .visible) {
            Button("忽略", role: .destructive) { respond(.dismiss) }
        } message: { Text("忽略后 24 小时内可以重新打开。") }
    }

    @ViewBuilder private var openCard: some View {
        if let text = value["body"].string, !text.isEmpty {
            Text(verbatim: text).foregroundStyle(SidebarPalette.soft).textSelection(.enabled)
        }
        if let link = request.link {
            Link(destination: link) { Label("打开外部链接", systemImage: "arrow.up.right") }.help(link.host ?? "")
        }
        if request.isQuestion {
            ForEach(value["options"].agentStrings, id: \.self) { option in
                Button { select(option) } label: {
                    Label(option, systemImage: reply.picked.contains(option) ? "checkmark.circle.fill" : "circle")
                        .multilineTextAlignment(.leading).frame(maxWidth: .infinity, alignment: .leading)
                        .contentShape(Rectangle())
                }.buttonStyle(.plain)
            }
            WorkspaceField("回复", text: Binding(get: { reply.answer }, set: { text in
                if text != reply.picked.joined(separator: "；") { reply.picked = [] }
                reply.answer = text
            }), placeholder: "输入回复内容…", lines: 2, limit: 2000)
        } else if request.isAccess {
            Text(store.owner ? "请在安全的设置页面配置凭据，不要在回复中粘贴明文密钥。" : "只有 Bot 所有者可以确认凭据或权限已配置。")
                .font(.callout).foregroundStyle(SidebarPalette.soft)
        }
        let created = value["createdAt"].recordTime
        let validity = value["expiresAt"].double.map { "到期：" + Date(timeIntervalSince1970: $0 / 1000).formatted(date: .abbreviated, time: .shortened) } ?? "7 天内有效"
        Text(created.isEmpty ? validity : "发起于 \(created) · \(validity)").font(.caption).foregroundStyle(SidebarPalette.soft)
        HStack {
            if request.isQuestion {
                Button("提交回复") { respond(.answer) }.buttonStyle(WorkspaceButtonStyle(primary: true))
                    .disabled(request.payload(.answer, owner: store.owner, answer: reply.answer) == nil)
            } else if request.payload(.done, owner: store.owner) != nil {
                Button(request.kind == "notice" ? "知道了" : "我已完成") { respond(.done) }.buttonStyle(WorkspaceButtonStyle(primary: true))
            }
            Button("忽略") { confirmDismiss = true }
        }.disabled(request.payload(.dismiss, owner: store.owner) == nil)
    }

    @ViewBuilder private var closedCard: some View {
        if let body = value["body"].string, !body.isEmpty {
            DisclosureGroup("原请求内容") { Text(verbatim: body).textSelection(.enabled) }
        }
        if let text = value["answerText"].string, !text.isEmpty {
            Text("处理记录：\(text)").foregroundStyle(SidebarPalette.soft).textSelection(.enabled)
        }
        let updated = value["updatedAt"].recordTime
        if !updated.isEmpty { Text("更新于 \(updated)").font(.caption).foregroundStyle(SidebarPalette.soft) }
        if request.payload(.reopen, owner: store.owner) != nil {
            Button("重新打开") { respond(.reopen) }
        }
    }

    private func select(_ option: String) {
        var next = reply
        if value["multiSelect"].bool != true { next.picked = [option] }
        else if let index = next.picked.firstIndex(of: option) { next.picked.remove(at: index) }
        else { next.picked.append(option) }
        next.answer = next.picked.joined(separator: "；")
        reply = next
    }

    private func respond(_ action: BotRecordRequest.Action) {
        guard let body = request.payload(action, owner: store.owner, answer: reply.answer) else {
            store.error = "无法提交，请检查回复内容或刷新请求状态。"
            return
        }
        let success = action == .dismiss ? "已忽略，24 小时内可重新打开" : action == .reopen ? "已重新打开请求" : "已处理"
        store.perform(success, reload: false) { api in
            let response = try await api.settings(store.path + ["requests", value.personalID, "respond"], method: "POST", body: body)
            reply = BotReplyDraft(title: reply.title)
            // Present only after the busy operation ends so the receipt's navigation is actionable.
            defer {
                if response["deliveredConvKey"].string != nil || response["deliveryError"].string != nil { receipt = response }
            }
            do { try await store.refreshDetail(api) }
            catch { throw BotRoutineIssue("请求已处理，刷新失败：\(error.localizedDescription)") }
        }
    }
}
