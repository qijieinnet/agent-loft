import LoftKit
import SwiftUI

struct ChannelNotebook: Equatable {
    let rev: Int
    let content: String

    init(_ value: SettingValue) {
        rev = value["rev"].int ?? 1
        content = value["content"].string ?? ""
    }

    func conflicts(with latest: Self, draft: String) -> Bool {
        // Both the empty notebook and its first saved version have rev 1.
        self != latest && draft != latest.content
    }
}

struct ChannelProfileCorrection {
    var text = ""
    var recompile = true

    func payload(for selection: PersonalProfileSelection, forbid: Bool) -> AgentFields? {
        let value = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !selection.text.isEmpty, selection.text.utf16.count <= 500,
              forbid || !value.isEmpty else { return nil }
        // The server prefixes a nonempty constraint before validating its memory-item length.
        let prefix = forbid ? "不要主动提及：" : ""
        guard prefix.utf16.count + value.utf16.count <= 500 else { return nil }
        return ["mode": .string(forbid ? "forbid" : "correct"), "selectedText": .string(selection.text),
                "correction": .string(value), "citedItemIds": .agentList(selection.citations), "recompile": .bool(recompile)]
    }
}

private struct ChannelMemoryConfirmation {
    let title: String
    let message: String
    let button: String
    let action: @MainActor () -> Void
}

private struct ChannelSynthesisIssue: LocalizedError {
    let errorDescription: String?
}

struct ChannelMemoryPage: View {
    let store: WorkspaceSettingsStore
    @ViewState private var draft: String? = nil
    @ViewState private var base: ChannelNotebook? = nil
    private var conflict: ChannelNotebook? {
        guard let base, let draft, base.conflicts(with: notebook, draft: draft) else { return nil }
        return notebook
    }
    @ViewState private var showProfile: Bool? = nil
    @ViewState private var newItem = ""
    @ViewState private var kind = PersonalMemoryKind.fact
    @ViewState private var selection: PersonalProfileSelection? = nil
    @ViewState private var correction = ChannelProfileCorrection()
    @ViewState private var revisions: [SettingValue]? = nil
    @ViewState private var expanded = false
    @ViewState private var evidence: PersonalEvidenceID? = nil
    @ViewState private var confirmation: ChannelMemoryConfirmation? = nil

    private var notebook: ChannelNotebook { ChannelNotebook(store.detail["notebook"]) }
    private var items: [SettingValue] { store.detail["memories"].array }
    private var profile: SettingValue { store.detail["memoryProfile"] }
    private var content: String { profile["content"].string ?? "" }
    private var pending: Int { store.detail["memoryUnsynthesizedCount"].int ?? 0 }
    private var profilePath: [String] { store.path + ["memory-profile"] }
    private var profileActive: Bool { showProfile ?? !content.isEmpty }
    private var editingMemory: Bool { !newItem.isEmpty || !correction.text.isEmpty }

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            notebookEditor.disabled(editingMemory)
            WorkspaceGroup(store.entity["isolated"].bool == true ? "群组记忆 · 已隔离" : "群组记忆 · 共享") {
                WorkspaceSegments(title: "群组记忆", selection: Binding(get: { profileActive }, set: { showProfile = $0; selection = nil }),
                                  options: [(true, pending > 0 ? "综合画像 · +\(pending)" : "综合画像"), (false, "条目 \(items.count)")])
                    .disabled(editingMemory)
                if content.isEmpty && (profileActive || !items.isEmpty) {
                    Text("将 \(items.count) 条记忆综合为 MEMORY.md，生成后可划词纠偏。")
                        .font(.callout).foregroundStyle(SidebarPalette.soft)
                    Button("生成综合画像") { synthesize() }.disabled(editingMemory)
                }
                if !profileActive { itemList }
                else if !content.isEmpty { profileEditor }
            }.disabled(draft != nil)
        }
        .buttonBorderShape(.capsule)
        .preference(key: SettingsDirty.self, value: draft != nil || editingMemory)
        .sheet(item: $evidence) { source in
            PersonalEvidence(context: PersonalContext(fleet: store.fleet, server: store.server),
                             path: store.path + ["memories", source.id, "evidence"])
        }
        .alert(confirmation?.title ?? "", isPresented: Binding(
            get: { confirmation != nil }, set: { if !$0 { confirmation = nil } }
        ), presenting: confirmation) { item in
            Button("取消", role: .cancel) {}
            Button(item.button, role: .destructive) { item.action() }
        } message: { Text($0.message) }
    }

    private var notebookEditor: some View {
        VStack(alignment: .leading, spacing: 7) {
            WorkspaceField("共享状态本 · 版本 \(notebook.rev)", text: Binding(
                get: { draft ?? notebook.content },
                set: { value in
                    if value == notebook.content { discardNotebook() }
                    else {
                        if base == nil { base = notebook }
                        draft = value
                    }
                }
            ), placeholder: "项目约定、进展与待办…", lines: 5, limit: 8000)
            if let conflict {
                Text("状态本已被其他成员修改 · rev \(conflict.rev)").fontWeight(.medium)
                Text(conflict.content.isEmpty ? "（空）" : conflict.content)
                    .foregroundStyle(SidebarPalette.soft).textSelection(.enabled)
                Button("放弃草稿并载入最新状态本") {
                    confirmation = .init(title: "放弃当前草稿？", message: "将重新载入共享状态本。", button: "放弃草稿") {
                        discardNotebook()
                    }
                }
            }
            if let draft {
                HStack {
                    if conflict == nil { Button("取消") { discardNotebook() } }
                    WorkspaceSave(dirty: true) {
                        if conflict != nil || draft.isEmpty {
                            confirmation = .init(title: draft.isEmpty ? "清空共享状态本？" : "覆盖最新状态本？",
                                                 message: "所有成员都将看到新的内容。", button: draft.isEmpty ? "清空" : "覆盖") {
                                saveNotebook(draft)
                            }
                        } else { saveNotebook(draft) }
                    }.disabled(draft.utf16.count > 8000)
                }
            }
        }
    }

    private func discardNotebook() {
        draft = nil
        base = nil
        store.error = nil
    }

    private func saveNotebook(_ text: String) {
        let expected = notebook
        store.perform("状态本已保存") { api in
            // Group PUT accepts only content. Compare against the exact copy the user reviewed.
            try await store.refreshDetail(api)
            if expected.conflicts(with: notebook, draft: text) {
                base = expected
                throw LoftAPIError.conflict("状态本有更新，请对照最新内容后再保存。")
            }
            if notebook.content != text {
                try await api.settings(store.path + ["notebook"], method: "PUT", body: ["content": .string(text)])
            }
        }
    }

    @ViewBuilder private var itemList: some View {
        WorkspaceField("添加群组记忆", text: $newItem, placeholder: "输入内容，回车保存…", limit: 500)
            .onSubmit { addItem() }
        HStack {
            WorkspaceSegments(title: "类型", selection: $kind, options: PersonalMemoryKind.allCases.map { ($0, $0.title) })
            Button("添加") { addItem() }.buttonStyle(WorkspaceButtonStyle(primary: true)).disabled(!canAdd)
        }
        if items.isEmpty { WorkspaceEmpty("bookmark", "暂无群组记忆") }
        ForEach(items, id: \.agentID) { item in
            Divider()
            let count = max(item["evidence"].array.count, item["sourceConv"].string == nil ? 0 : 1)
            HStack {
                let type = PersonalMemoryKind(rawValue: item["kind"].string ?? "") ?? .fact
                Text(type.title).foregroundStyle(SidebarPalette.soft)
                Spacer()
                Button(count > 0 ? "来源追溯 · \(count)" : "来源追溯") { evidence = PersonalEvidenceID(id: item.agentID) }
                Button("删除", role: .destructive) {
                    confirmation = .init(title: "删除这条群组记忆？", message: item["text"].string ?? "", button: "删除") {
                        store.perform("", reload: false) { api in
                            try await api.settings(store.path + ["memories", item.agentID], method: "DELETE")
                            try await refreshItems(api, notice: "已删除群组记忆")
                        }
                    }
                }.disabled(editingMemory)
            }.controlSize(.small)
            Text(item["text"].string ?? "").textSelection(.enabled)
        }
    }

    private var trimmedItem: String { newItem.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var canAdd: Bool { !trimmedItem.isEmpty && trimmedItem.utf16.count <= 500 }

    private func addItem() {
        guard canAdd else { return }
        let fields: AgentFields = ["text": .string(trimmedItem), "kind": .string(kind.rawValue)]
        store.perform("", reload: false) { api in
            try await api.settings(store.path + ["memories"], method: "POST", body: fields)
            newItem = ""
            kind = .fact
            try await refreshItems(api, notice: "已添加群组记忆")
        }
    }

    private func refreshItems(_ api: LoftAPIClient, notice: String) async throws {
        guard try store.api === api else { return }
        showProfile = false
        store.notice = notice
        try await store.refreshDetail(api)
    }

    @ViewBuilder private var profileEditor: some View {
        HStack {
            Text("MEMORY.md · v\(profile["rev"].int ?? 0)").fontWeight(.medium)
            Spacer()
            Button("更新") { synthesize() }.disabled(editingMemory)
            if store.owner {
                Button("清空", role: .destructive) {
                    confirmation = .init(title: "清空综合画像？", message: "将删除画像和版本历史，保留所有底层记忆条目。", button: "清空") {
                        store.perform("已清空综合画像") { api in
                            try await api.settings(profilePath, method: "DELETE")
                        }
                    }
                }.disabled(editingMemory)
            }
        }
        Text((pending > 0 ? "\(pending) 条待合入" : "已同步") + " · " + profile["updatedAt"].personalDate)
            .font(.caption).foregroundStyle(SidebarPalette.soft)
        PersonalProfileText(content: content, selection: $selection, evidence: $evidence)
            .frame(height: 235).allowsHitTesting(!editingMemory)
        if let selection { correctionEditor(selection) }
        else { Text("选中文字可纠偏或设为禁区，点击引用可追溯来源。")
                .font(.caption).foregroundStyle(SidebarPalette.soft) }
        let sources = profile["sourceItemIds"].agentStrings
        if !sources.isEmpty {
            Menu("\(sources.count) 处来源") {
                ForEach(sources.indices, id: \.self) { index in
                    Button("\(index + 1) · \(sources[index])") { evidence = PersonalEvidenceID(id: sources[index]) }
                }
            }.fixedSize()
        }
        DisclosureGroup("版本历史", isExpanded: $expanded) {
            if let revisions {
                if revisions.isEmpty { Text("暂无历史版本").foregroundStyle(SidebarPalette.soft) }
                ForEach(revisions, id: \.personalID) { revisionRow($0) }
            } else { Button("加载历史版本") { loadRevisions() } }
        }.onChange(of: expanded) { _, open in if open && revisions == nil { loadRevisions() } }
    }

    private func synthesize() {
        store.perform("已更新综合画像") { api in
            let result = try await api.settings(profilePath + ["synthesize"], method: "POST")
            if let message = result["error"].string ?? result["skipped"].string {
                throw ChannelSynthesisIssue(errorDescription: message)
            }
        }
    }

    @ViewBuilder private func correctionEditor(_ selected: PersonalProfileSelection) -> some View {
        let tooLong = selected.text.utf16.count > 500
        Text(tooLong ? "请选择不超过 500 个字符的内容" : "已选：\(selected.text)")
            .font(.callout).lineLimit(3).foregroundStyle(SidebarPalette.soft)
        WorkspaceField("纠正后的内容", text: $correction.text, placeholder: "设为禁区时可不填", lines: 2, limit: 500)
        WorkspaceToggle("重编译整篇文档", isOn: $correction.recompile)
        HStack {
            Button("取消") { selection = nil; correction = ChannelProfileCorrection() }
            Spacer(minLength: 0)
            correctionButton(selected, forbid: true)
            correctionButton(selected, forbid: false)
        }.controlSize(.small)
    }

    private func correctionButton(_ selected: PersonalProfileSelection, forbid: Bool) -> some View {
        let title = forbid ? "设为禁区" : "保存纠偏"
        let fields = correction.payload(for: selected, forbid: forbid)
        return Button(title) {
            guard let fields else { return }
            confirmation = .init(title: title + "？", message: "将新增受保护的群组记忆，并归档所选段落引用的 \(selected.citations.count) 条旧记忆。", button: title) {
                store.perform("", reload: false) { api in
                    let result = try await api.settings(profilePath + ["correct"], method: "POST", body: fields)
                    guard try store.api === api else { return }
                    let compiled = result["recompiled"].bool == true ? "已重编译" : "已局部更新"
                    store.notice = "\(compiled)画像，已归档 \(result["archivedIds"].array.count) 条旧记忆"
                    selection = nil
                    correction = ChannelProfileCorrection()
                    revisions = result["revisions"].array
                    try await store.refreshDetail(api)
                }
            }
        }.disabled(fields == nil)
    }

    private func loadRevisions() {
        store.perform("", reload: false) { api in
            revisions = try await api.settings(profilePath)["revisions"].array
        }
    }

    private func revisionRow(_ row: SettingValue) -> some View {
        let rev = row["rev"].int ?? 0
        let actor = row["actor"].string ?? ""
        let author = ["user": "用户", "agent": "AI", "auto": "自动", "system": "系统"][actor] ?? actor
        let text = row["content"].string ?? ""
        return HStack {
            DisclosureGroup {
                Text(text).textSelection(.enabled)
            } label: {
                VStack(alignment: .leading, spacing: 3) {
                    Text("v\(rev)  \(row["note"].string ?? "")")
                    Text("\(author) · \(row["at"].personalDate) · \(text.count) 字")
                        .font(.caption).foregroundStyle(SidebarPalette.soft)
                }
            }
            Spacer(minLength: 0)
            if rev == profile["rev"].int { Text("当前").foregroundStyle(SidebarPalette.soft) }
            else {
                Button("恢复") {
                    confirmation = .init(title: "恢复至 v\(rev)？", message: "将使用该版本替换当前群组画像。", button: "恢复") {
                        store.perform("已恢复至 v\(rev)") { api in
                            try await api.settings(profilePath + ["revisions", row.personalID, "restore"], method: "POST")
                        }
                    }
                }.disabled(editingMemory)
            }
        }.padding(.vertical, 4)
    }
}
