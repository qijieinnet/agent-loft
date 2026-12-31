import LoftKit
import SwiftUI

struct PersonalProfileSelection: Equatable {
    let text: String
    let citations: [String]

    static func extract(_ content: String, range: NSRange) -> Self? {
        let source = content as NSString
        guard range.length > 0, range.location != NSNotFound, NSMaxRange(range) <= source.length else { return nil }
        let text = source.substring(with: range).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return nil }
        // Use the actual selected paragraph, not the first matching phrase elsewhere in the document.
        let lines = source.substring(with: source.lineRange(for: range))
        var ids: [String] = []
        for match in lines.matches(of: /\[\^((?:m|cmem)_[a-f0-9]+)\]/) {
            let id = String(match.1)
            if !ids.contains(id) { ids.append(id) }
        }
        return Self(text: text, citations: ids)
    }
}

private struct PersonalProfileText: NSViewRepresentable {
    let content: String
    @Binding var selection: PersonalProfileSelection?
    @Binding var evidence: PersonalEvidenceID?

    @MainActor final class Coordinator: NSObject, NSTextViewDelegate {
        let parent: PersonalProfileText
        init(_ parent: PersonalProfileText) { self.parent = parent }
        func textViewDidChangeSelection(_ notification: Notification) {
            guard let view = notification.object as? NSTextView else { return }
            parent.selection = PersonalProfileSelection.extract(view.string, range: view.selectedRange())
        }
        func textView(_ textView: NSTextView, clickedOnLink link: Any, at charIndex: Int) -> Bool {
            if let id = link as? String { parent.evidence = PersonalEvidenceID(id: id) }
            return true
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator(self) }
    func makeNSView(context: Context) -> NSScrollView {
        let scroll = NSTextView.scrollableTextView()
        guard let view = scroll.documentView as? NSTextView else { return scroll }
        view.isEditable = false
        view.isSelectable = true
        view.drawsBackground = false
        view.textContainerInset = NSSize(width: 4, height: 5)
        scroll.drawsBackground = false
        let style = NSMutableParagraphStyle()
        style.paragraphSpacing = 4
        style.lineSpacing = 2
        let value = NSMutableAttributedString(string: content, attributes: [
            .font: NSFont.systemFont(ofSize: 13), .foregroundColor: NSColor.labelColor, .paragraphStyle: style
        ])
        for heading in content.matches(of: /(?m)^#{1,6} .+$/) {
            value.addAttribute(.font, value: NSFont.boldSystemFont(ofSize: 15), range: NSRange(heading.range, in: content))
        }
        for citation in content.matches(of: /\[\^((?:m|cmem)_[a-f0-9]+)\]/) {
            value.addAttributes([.link: String(citation.1), .font: NSFont.systemFont(ofSize: 11)], range: NSRange(citation.range, in: content))
        }
        view.textStorage?.setAttributedString(value)
        view.delegate = context.coordinator
        return scroll
    }
    func updateNSView(_ scroll: NSScrollView, context: Context) {
        if selection == nil, let view = scroll.documentView as? NSTextView, view.selectedRange().length != 0 {
            view.setSelectedRange(NSRange(location: 0, length: 0))
        }
    }
}

struct PersonalProfile: View {
    let context: PersonalContext
    let scope: PersonalMemoryScope
    let memory: SettingValue
    let action: PersonalAction
    @Binding var evidence: PersonalEvidenceID?
    let reload: PersonalAction.Operation
    @ViewState private var selection: PersonalProfileSelection? = nil
    @ViewState private var correction = ""
    @ViewState private var recompile = true
    @ViewState private var revisions: [SettingValue]? = nil
    @ViewState private var expanded = false

    private var profile: SettingValue { memory["profile"] }
    private var content: String { profile["content"].string ?? "" }
    private var revision: Int { profile["rev"].int ?? 0 }
    private var pending: Int { memory["unsynthesizedCount"].int ?? 0 }

    var body: some View {
        Section {
            HStack {
                VStack(alignment: .leading, spacing: 3) {
                    Text(content.isEmpty ? "\(scope.rows(memory).count) 条事实" : "MEMORY.md · v\(revision)").fontWeight(.medium)
                    if !content.isEmpty {
                        Text((pending == 0 ? "已同步" : "\(pending) 条待合入") + " · " + profile["updatedAt"].personalDate)
                            .font(.caption).foregroundStyle(.secondary)
                    }
                }
                Spacer()
                Button(content.isEmpty ? "生成综合画像" : "重新综合") { synthesize() }
                if !content.isEmpty && scope.canClear {
                    Button("清空画像", role: .destructive) {
                        action.confirm("清空「\(scope.name)」的综合画像？", "画像和版本历史将被删除，保留底层记忆条目。", "清空画像") {
                            try await context.api.settings(scope.profile, method: "DELETE")
                            try await reload()
                        }
                    }
                }
            }
            if !content.isEmpty {
                PersonalProfileText(content: content, selection: $selection, evidence: $evidence)
                    .id(content).frame(height: 235)
                if let selection { correctionControls(selection) }
                else { Text("选中文字可纠偏或设为禁区，点引用可查看来源。 ").font(.caption).foregroundStyle(.secondary) }
            }
        }
        .onChange(of: content) { _, _ in
            selection = nil; correction = ""; revisions = nil; expanded = false
        }
        if !content.isEmpty {
            Section {
                DisclosureGroup("版本历史", isExpanded: $expanded) {
                    if let revisions {
                        if revisions.isEmpty { Text("暂无历史版本").foregroundStyle(.secondary) }
                        ForEach(revisions, id: \.personalID) { row in revisionRow(row) }
                    } else { Button("加载历史版本") { action.run(loadRevisions) } }
                }.onChange(of: expanded) { _, open in if open && revisions == nil { action.run(loadRevisions) } }
            }
        }
    }

    @ViewBuilder private func correctionControls(_ selected: PersonalProfileSelection) -> some View {
        let tooLong = selected.text.utf16.count > 500
        Text(tooLong ? "请选择不超过 500 个字符的内容" : "已选：\(selected.text)")
            .lineLimit(3).font(.callout).foregroundStyle(.secondary)
        TextField("纠正后的内容（设禁区时可不填）", text: $correction, axis: .vertical).lineLimit(1...4)
        HStack {
            Toggle("立即重新综合", isOn: $recompile)
            Spacer()
            Button("取消") { selection = nil; correction = "" }
            Button("设为禁区") { correct(selected, forbid: true) }.disabled(tooLong)
            Button("保存纠偏") { correct(selected, forbid: false) }
                .disabled(tooLong || correction.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
    }

    private func correct(_ selected: PersonalProfileSelection, forbid: Bool) {
        let title = forbid ? "设为禁区" : "保存纠偏"
        let body: [String: SettingValue] = [
            "mode": .string(forbid ? "forbid" : "correct"), "selectedText": .string(selected.text),
            "correction": .string(correction), "citedItemIds": .array(selected.citations.map { .string($0) }),
            "recompile": .bool(recompile)
        ]
        action.confirm(title + "？", "将在「\(scope.name)」新增受保护的记忆，并归档所选段落引用的 \(selected.citations.count) 条旧记忆。", title, destructive: false) {
            try await context.api.settings(scope.profile + ["correct"], method: "POST", body: body)
            selection = nil; correction = ""
            action.notice = forbid ? "已设为禁区" : "已保存纠偏"
            try await reload()
        }
    }

    private func synthesize() {
        action.run {
            let result = try await context.api.settings(scope.profile + ["synthesize"], method: "POST")
            if let error = result["error"].string { action.error = error; return }
            action.notice = result["skipped"].string ?? "已更新综合画像"
            try await reload()
        }
    }
    private func loadRevisions() async throws {
        revisions = try await context.api.settings(scope.profile)["revisions"].array
    }
    private func revisionRow(_ entry: SettingValue) -> some View {
        let rev = entry["rev"].int ?? 0
        return HStack {
            DisclosureGroup {
                Text(entry["content"].string ?? "").textSelection(.enabled)
            } label: {
                VStack(alignment: .leading) {
                    Text("v\(rev)  \(entry["note"].string ?? "")")
                    Text("\(entry.personalActor) · \(entry["at"].personalDate)").font(.caption).foregroundStyle(.secondary)
                }
            }
            Spacer()
            if rev == revision { Text("当前").foregroundStyle(.secondary) }
            else {
                Button("恢复") {
                    action.confirm("恢复到 v\(rev)？", "将使用这一版替换当前画像。", "恢复") {
                        try await context.api.settings(scope.profile + ["revisions", entry.personalID, "restore"], method: "POST")
                        try await reload()
                    }
                }
            }
        }
    }
}

private extension SettingValue {
    var personalActor: String {
        let actor = self["actor"].string ?? ""
        return ["user": "你", "agent": "AI", "auto": "自动", "system": "系统"][actor] ?? actor
    }
}

struct PersonalLogRow: View {
    let entry: SettingValue
    private var title: String {
        let operation = entry["action"].string ?? ""
        if operation == "about" { return "更新「关于我」" }
        if operation == "tier" {
            let tiers = ["core": "核心", "active": "活跃", "archive": "归档"]
            return (tiers[entry["oldTier"].string ?? ""] ?? "") + " → " + (tiers[entry["newTier"].string ?? ""] ?? "")
        }
        return ["add": "新增", "update": "更新", "delete": "删除", "restore": "恢复"][operation] ?? operation
    }
    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(title + (entry["note"].string.map { " · " + $0 } ?? "")).fontWeight(.medium)
            if let old = entry["oldText"].string, !old.isEmpty, old != entry["newText"].string {
                Text(old).strikethrough(entry["newText"].string != nil).foregroundStyle(.secondary)
            }
            if let next = entry["newText"].string, !next.isEmpty { Text(next) }
            Text("\(entry.personalActor) · \(entry["at"].personalDate)" + (entry["undoneAt"] == .null ? "" : " · 已撤销"))
                .font(.caption).foregroundStyle(.secondary)
        }.textSelection(.enabled)
    }
}

struct PersonalEvidence: View {
    let context: PersonalContext
    let path: [String]
    @Environment(\.dismiss) private var dismiss
    @ViewState private var action = PersonalAction()
    @ViewState private var detail: SettingValue = .null

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text("来源追溯").font(.headline)
                Spacer()
                Button("完成") { dismiss() }.keyboardShortcut(.cancelAction)
            }.padding()
            Divider()
            PersonalForm(action: action, load: { detail = try await context.api.settings(path) }) {
                if detail != .null {
                    let item = detail["item"]
                    Section("记忆条目") {
                        Text(item["text"].string ?? "").textSelection(.enabled)
                        if item["locked"].bool == true || ["user", "asked"].contains(item["source"].string ?? "") {
                            Label("受保护", systemImage: "lock").font(.caption)
                        }
                    }
                    let sources = detail["sources"].array
                    Section("原始对话（\(sources.count)）") {
                        if sources.isEmpty { Text("暂无关联对话").foregroundStyle(.secondary) }
                        ForEach(sources.indices, id: \.self) { source(sources[$0]) }
                    }
                    let logs = detail["logs"].array
                    Section("演化历史（\(logs.count)）") {
                        ForEach(logs, id: \.personalID) { PersonalLogRow(entry: $0) }
                    }
                }
            }
        }.frame(width: 510, height: 410)
    }

    @ViewBuilder private func source(_ source: SettingValue) -> some View {
        if source["deleted"].bool == true { Text("原对话已删除，内容已隐去").foregroundStyle(.secondary) }
        else {
            let channel = source["kind"].string == "channel" ? source["channelId"].string : nil
            let key = source["convKey"].string
            HStack {
                Text(source["title"].string ?? key ?? "").fontWeight(.medium)
                Spacer()
                Button(channel == nil ? "打开对话" : "打开群组") {
                    dismiss()
                    Task {
                        if let channel { await context.fleet.openChannel(serverProfileId: context.server, channelId: channel) }
                        else if let key { await context.fleet.openConversation(serverProfileId: context.server, convKey: key) }
                    }
                }.disabled(channel == nil && key == nil)
            }
            let snippets = source["snippets"].array
            if snippets.isEmpty { Text(source["excerpt"].string ?? "已关联此对话").textSelection(.enabled) }
            ForEach(snippets.indices, id: \.self) { i in
                let snippet = snippets[i]
                let author = snippet["author"].string ?? (snippet["role"].string == "user" ? "你" : "助手")
                VStack(alignment: .leading, spacing: 3) {
                    Text(author + " · " + snippet["at"].personalDate).font(.caption).foregroundStyle(.secondary)
                    Text(snippet["text"].string ?? "").textSelection(.enabled)
                        .fontWeight(snippet["highlight"].bool == true ? .medium : .regular)
                }
            }
        }
    }
}
