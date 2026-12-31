import LoftKit
import SwiftUI

struct PersonalMemoryScope: Identifiable, Hashable {
    enum Kind: String { case user, channel, bot }
    let kind: Kind
    let key: String
    let name: String
    let owner: Bool
    var id: String { kind.rawValue + ":" + key }
    static let me = Self(kind: .user, key: "me", name: "个人", owner: true)
    var canClear: Bool { kind == .user || (kind == .channel && owner) }
    var base: [String] {
        switch kind {
        case .user: ["account", "memory"]
        case .channel: ["channels", key]
        case .bot: ["bots", key]
        }
    }
    var items: [String] { base + [kind == .user ? "items" : "memories"] }
    var root: [String] { kind == .user ? base : items }
    var profile: [String] { base + [kind == .user ? "profile" : "memory-profile"] }
    func rows(_ data: SettingValue) -> [SettingValue] { data[kind == .channel ? "memories" : "items"].array }

    static func choices(_ data: SettingValue) -> [Self] {
        var output = [Self.me]
        for item in data["channels"].array {
            output.append(Self(kind: .channel, key: item.personalID, name: "#" + (item["name"].string ?? item.personalID), owner: item["isOwner"].bool == true))
        }
        for item in data["bots"].array {
            output.append(Self(kind: .bot, key: item.personalID, name: "Bot · " + (item["name"].string ?? item.personalID), owner: item["isOwner"].bool == true))
        }
        return output
    }
}

enum PersonalMemoryKind: String, CaseIterable {
    case fact, preference, constraint
    var title: String {
        switch self { case .fact: "事实"; case .preference: "偏好"; case .constraint: "禁区" }
    }
}

private enum PersonalMemoryMode: String {
    case profile = "综合画像", live = "事实台账", archive = "归档", trash = "回收站", log = "改动记录", summaries = "对话摘要"
}

struct PersonalEvidenceID: Identifiable { let id: String }

struct PersonalMemory: View {
    let context: PersonalContext
    @Environment(\.openSettingsPage) private var openPage
    @ViewState private var action = PersonalAction()
    @ViewState private var scopes: [PersonalMemoryScope] = [.me]
    @ViewState private var scope = PersonalMemoryScope.me
    @ViewState private var memory: SettingValue = .null
    @ViewState private var sync: SettingValue = .null
    @ViewState private var mode = PersonalMemoryMode.live
    @ViewState private var records: [SettingValue] = []
    @ViewState private var more = false
    @ViewState private var offset = 0
    @ViewState private var evidence: PersonalEvidenceID? = nil

    private var counts: SettingValue { memory["counts"] }
    private var totalSummaries: Int { (memory["summaries"]["conv"].int ?? 0) + (memory["summaries"]["month"].int ?? 0) }
    private var syncLabel: String {
        if sync["error"].string != nil { return "同步异常" }
        let conflicts = sync["conflicts"].array.count
        if conflicts > 0 { return "\(conflicts) 个冲突" }
        switch sync["mode"].string {
        case "off": return "同步未开"
        case "client": return "同步中"
        case "relay": return "中转中"
        default: return "跨实例同步"
        }
    }

    var body: some View {
        PersonalForm(action: action, load: load) {
            if memory != .null {
                Section {
                    HStack {
                        Picker("记忆范围", selection: Binding(get: { scope }, set: switchScope)) {
                            ForEach(scopes) { Text($0.name).tag($0) }
                        }
                        if scope.kind == .user { Button(syncLabel) { openPage("memory-sync") } }
                        Button { action.run(load) } label: { Image(systemName: "arrow.clockwise") }.help("刷新")
                    }
                    modePicker
                }
                Group {
                    switch mode {
                    case .profile:
                        PersonalProfile(context: context, scope: scope, memory: memory, action: action,
                                        evidence: $evidence, reload: reload)
                    case .live, .archive, .trash:
                        PersonalLedger(context: context, scope: scope, mode: mode, items: records,
                                       limit: memory["limits"]["item"].int ?? 500, action: action,
                                       evidence: $evidence, reload: reload)
                        if mode == .live && scope.canClear { clearButton }
                    case .log, .summaries: history
                    }
                }.id(scope.id + mode.rawValue)
            }
        }
        .sheet(item: $evidence) { item in
            PersonalEvidence(context: context, path: scope.items + [item.id, "evidence"])
        }
    }

    private var modePicker: some View {
        Picker("内容", selection: Binding(get: { mode }, set: { next in
            action.run { try await show(next, in: scope, data: memory) }
        })) {
            if scope.kind != .bot { Text("综合画像").tag(PersonalMemoryMode.profile) }
            Text("事实 \(scope.rows(memory).count)").tag(PersonalMemoryMode.live)
            Text("归档 \(counts["archive"].int ?? 0)").tag(PersonalMemoryMode.archive)
            Text("回收站 \(counts["trash"].int ?? 0)").tag(PersonalMemoryMode.trash)
            Text("改动记录").tag(PersonalMemoryMode.log)
            if scope.kind == .user { Text("摘要 \(totalSummaries)").tag(PersonalMemoryMode.summaries) }
        }.labelsHidden().pickerStyle(.segmented)
    }

    private var clearButton: some View {
        let personal = scope.kind == .user
        let title = personal ? "清空全部个人记忆" : "清空群组记忆"
        return Button(title, role: .destructive) {
            let warning = personal ? "将永久删除「关于我」、个人记忆、画像、改动记录和摘要。不影响 Bot 和群组记忆。" : "将永久删除「\(scope.name)」全部群组记忆、改动记录和画像，所有成员都会受到影响。"
            action.confirm(title + "？", warning, "永久清空") {
                try await context.api.settings(scope.root, method: "DELETE")
                try await reload()
            }
        }
    }

    private var history: some View {
        Section(mode.rawValue) {
            if records.isEmpty { Text("暂无内容").foregroundStyle(.secondary) }
            ForEach(records, id: \.personalID) { row in
                if mode == .log {
                    HStack {
                        PersonalLogRow(entry: row)
                        Spacer()
                        if row["undoneAt"] == .null {
                            Button("撤销") {
                                action.confirm("撤销这项改动？", "将恢复对应记忆的上一状态。", "撤销") {
                                    try await context.api.settings(scope.root + ["log", row.personalID, "undo"], method: "POST")
                                    try await reload()
                                }
                            }
                        }
                    }
                } else { summary(row) }
            }
            if more { Button("加载更早") { action.run { try await show(mode, in: scope, data: memory, append: true) } } }
        }
    }

    private func summary(_ row: SettingValue) -> some View {
        let title = row["title"].string ?? row["convTitle"].string ?? ""
        return VStack(alignment: .leading, spacing: 5) {
            HStack {
                if row["kind"].string == "month" { Text(row["scope"].string ?? "").foregroundStyle(.secondary) }
                Text(title).fontWeight(.medium)
                Spacer()
                Button("删除", role: .destructive) {
                    action.confirm("删除摘要？", title, "删除") {
                        try await context.api.settings(scope.root + ["summaries", row.personalID], method: "DELETE")
                        try await reload()
                    }
                }
            }
            Text(row["text"].string ?? "").textSelection(.enabled)
            Text([row["toTs"].personalDate, row["project"].string].compactMap { $0 }.joined(separator: " · "))
                .font(.caption).foregroundStyle(.secondary)
        }
    }

    private func load() async throws {
        let api = try context.api
        let choices = PersonalMemoryScope.choices(try await api.settings(["account", "memory", "scopes"]))
        let target = choices.first { $0.id == scope.id } ?? .me
        try await loadScope(target, preserve: memory != .null && target.id == scope.id)
        scopes = choices
        sync = (try? await api.settings(["account", "memory", "sync"])) ?? .null
    }

    private func switchScope(_ next: PersonalMemoryScope) {
        action.run { try await loadScope(next, preserve: false) }
    }
    private func reload() async throws { try await loadScope(scope, preserve: true) }
    private func loadScope(_ next: PersonalMemoryScope, preserve: Bool) async throws {
        let data = try await context.api.settings(next.root)
        let hasProfile = next.kind != .bot && data["profile"]["content"].string?.isEmpty == false
        try await show(preserve ? mode : hasProfile ? .profile : .live, in: next, data: data)
        scope = next
        memory = data
    }

    private func show(_ next: PersonalMemoryMode, in target: PersonalMemoryScope, data: SettingValue, append: Bool = false) async throws {
        let api = try context.api
        let rows: [SettingValue]
        var hasMore = false
        var nextOffset = 0
        switch next {
        case .profile: rows = []
        case .live:
            rows = target.rows(data).sorted { $0.personalActivity > $1.personalActivity }
        case .archive, .trash:
            let query = URLQueryItem(name: "view", value: next == .archive ? "archive" : "trash")
            rows = target.rows(try await api.settings(target.items, query: [query]))
        case .log:
            let query = append ? [URLQueryItem(name: "before", value: records.last?.personalID)] : []
            rows = try await api.settings(target.root + ["log"], query: query)["log"].array
            hasMore = rows.count == 30
        case .summaries:
            let start = append ? offset : 0
            let query = URLQueryItem(name: "offset", value: String(start))
            rows = try await api.settings(target.root + ["summaries"], query: [query])["summaries"].array
            nextOffset = start + 30 // Hidden conversations are filtered after server-side pagination.
            hasMore = nextOffset < (data["summaries"]["conv"].int ?? 0) + (data["summaries"]["month"].int ?? 0)
        }
        mode = next
        more = hasMore
        offset = nextOffset
        if append { records.append(contentsOf: rows) } else { records = rows }
    }
}

private extension SettingValue {
    var personalActivity: Double { max(self["updatedAt"].double ?? 0, self["lastUsedAt"].double ?? 0) }
}

private struct PersonalLedger: View {
    let context: PersonalContext
    let scope: PersonalMemoryScope
    let mode: PersonalMemoryMode
    let items: [SettingValue]
    let limit: Int
    let action: PersonalAction
    @Binding var evidence: PersonalEvidenceID?
    let reload: PersonalAction.Operation
    @ViewState private var draft = ""
    @ViewState private var kind = PersonalMemoryKind.fact
    @ViewState private var search = ""
    @ViewState private var filter = ""
    @ViewState private var shown = 50
    @ViewState private var editing = ""
    @ViewState private var edit = ""

    private var filtered: [SettingValue] {
        let query = search.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !query.isEmpty || !filter.isEmpty else { return items }
        return items.filter { item in
            if item.personalID == editing { return true }
            return (filter.isEmpty || (item["kind"].string ?? "fact") == filter)
                && (query.isEmpty || item["text"].string?.localizedCaseInsensitiveContains(query) == true)
        }
    }

    var body: some View {
        if mode == .live {
            Section {
                HStack {
                    TextField("添加一条记忆…", text: $draft).textFieldStyle(.roundedBorder)
                        .onSubmit { if valid(draft) { add() } }
                    Picker("类型", selection: $kind) {
                        ForEach(PersonalMemoryKind.allCases, id: \.self) { Text($0.title).tag($0) }
                    }.labelsHidden().frame(width: 78)
                    Button("添加", action: add).disabled(!valid(draft))
                }
                if draft.utf16.count > limit { Text("最多 \(limit) 个字符").foregroundStyle(.red) }
            }
        }
        Section(mode.rawValue) {
            if !items.isEmpty {
                HStack {
                    TextField("搜索记忆", text: $search).textFieldStyle(.roundedBorder)
                    Picker("类型", selection: $filter) {
                        Text("全部").tag("")
                        ForEach(PersonalMemoryKind.allCases, id: \.self) { Text($0.title).tag($0.rawValue) }
                    }.labelsHidden().pickerStyle(.segmented).frame(maxWidth: 220)
                }
            }
            let rows = filtered
            if rows.isEmpty { Text(items.isEmpty ? "暂无记忆" : "无匹配记忆").foregroundStyle(.secondary) }
            ForEach(rows.prefix(shown), id: \.personalID) { item in row(item) }
            if rows.count > shown { Button("展开更多（剩余 \(rows.count - shown) 条）") { shown += 50 } }
        }
    }

    private func valid(_ text: String) -> Bool {
        !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && text.utf16.count <= limit
    }

    private func row(_ item: SettingValue) -> some View {
        let id = item.personalID
        let text = item["text"].string ?? ""
        return HStack(alignment: .top) {
            if editing == id {
                VStack(alignment: .leading) {
                    TextEditor(text: $edit).frame(minHeight: 70)
                    HStack {
                        Text("\(edit.utf16.count) / \(limit)").foregroundStyle(.secondary)
                        Spacer()
                        Button("取消") { editing = ""; edit = "" }
                        Button("保存") { patch(id, "text", edit) }.disabled(!valid(edit) || edit == text)
                    }
                }
            } else {
                VStack(alignment: .leading, spacing: 4) {
                    Text(text).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                    Text(meta(item)).font(.caption).foregroundStyle(.secondary)
                }
                Spacer()
                Button { evidence = PersonalEvidenceID(id: id) } label: { Image(systemName: "eye") }.help("来源追溯")
                if mode == .live {
                    Menu {
                        Button("编辑") { editing = id; edit = text }.disabled(!editing.isEmpty)
                        let core = item["tier"].string == "core"
                        Button(core ? "取消置顶" : "置顶为核心") { patch(id, "tier", core ? "active" : "core") }
                        Menu("语义类型") {
                            ForEach(PersonalMemoryKind.allCases, id: \.self) { type in
                                Button(type.title) { patch(id, "kind", type.rawValue) }
                            }
                        }
                        Button("归档") { patch(id, "tier", "archive") }
                        Divider()
                        deleteButton(item)
                    } label: { Image(systemName: "ellipsis.circle") }.menuStyle(.borderlessButton).fixedSize()
                } else {
                    Button("恢复") {
                        if mode == .archive { patch(id, "tier", "active") }
                        else {
                            action.run {
                                try await context.api.settings(scope.items + [id, "restore"], method: "POST")
                                try await reload()
                            }
                        }
                    }
                    if mode == .archive || scope.kind == .user { deleteButton(item) }
                }
            }
        }
    }

    private func meta(_ item: SettingValue) -> String {
        let type = PersonalMemoryKind(rawValue: item["kind"].string ?? "fact") ?? .fact
        var parts = [type.title]
        if item["tier"].string == "core" { parts.append(item["locked"].bool == true ? "置顶" : "核心") }
        let source = item["source"].string ?? ""
        parts.append(item["origin"].string == "manual" ? "手动" : ["user": "手动", "asked": "指定", "auto": "自动整理"][source] ?? "AI")
        parts.append(mode == .trash ? "删除于 \(item["deletedAt"].personalDate)" : item["updatedAt"].personalDate)
        if item["observedAt"].double != nil { parts.append("发生于 \(item["observedAt"].personalDate)") }
        if item["validUntil"].double != nil { parts.append("至 \(item["validUntil"].personalDate)") }
        return parts.joined(separator: " · ")
    }

    private func add() {
        action.run {
            if scope.kind == .user { try await context.api.addMemoryItem(text: draft, kind: kind.rawValue, tier: "core") }
            else { try await context.api.settings(scope.items, method: "POST", body: ["text": .string(draft), "kind": .string(kind.rawValue)]) }
            draft = ""; kind = .fact
            try await reload()
        }
    }

    private func patch(_ id: String, _ key: String, _ value: String) {
        action.run {
            try await context.api.settings(scope.items + [id], method: "PATCH", body: [key: .string(value)])
            if editing == id { editing = ""; edit = "" }
            try await reload()
        }
    }

    private func deleteButton(_ item: SettingValue) -> some View {
        let purge = mode == .trash
        let title = purge ? "彻底删除" : "删除"
        return Button(title, role: .destructive) {
            let warning = purge ? "连同改动记录一并清除，无法恢复。" : "这条记忆将移入回收站。"
            action.confirm(title + "记忆？", warning + "\n" + String((item["text"].string ?? "").prefix(100)), title) {
                if scope.kind == .user && !purge { try await context.api.deleteMemoryItem(id: item.personalID) }
                else {
                    let query = purge ? [URLQueryItem(name: "purge", value: "1")] : []
                    try await context.api.settings(scope.items + [item.personalID], method: "DELETE", query: query)
                }
                try await reload()
            }
        }
    }
}
