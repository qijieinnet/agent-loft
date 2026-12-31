import LoftKit
import SwiftUI

struct PersonalProfileSelection: Equatable {
    let text: String
    let citations: [String]

    static func ids(in text: String) -> [String] {
        var seen = Set<String>()
        return text.matches(of: /\[\^((?:m|cmem)_[a-f0-9]+)\]/).compactMap {
            let id = String($0.1)
            return seen.insert(id).inserted ? id : nil
        }
    }

    static func extract(_ content: String, range: NSRange, rendered: NSAttributedString? = nil) -> Self? {
        let source = content as NSString
        guard range.length > 0, range.location != NSNotFound, NSMaxRange(range) <= source.length else { return nil }
        let paragraph = source.lineRange(for: range)
        var text = source.substring(with: range)
        var citations: [String] = []
        if let rendered {
            // Remove only actual citation links, not literal numbers such as a project name “[23]”.
            let selected = NSMutableString(string: text)
            rendered.enumerateAttribute(.link, in: paragraph, options: .reverse) { value, link, _ in
                guard let id = value as? String else { return }
                citations.append(id)
                let overlap = NSIntersectionRange(range, link)
                if overlap.length > 0 {
                    selected.deleteCharacters(in: NSRange(location: overlap.location - range.location, length: overlap.length))
                }
            }
            var seen = Set<String>()
            citations = citations.reversed().filter { seen.insert($0).inserted }
            text = selected as String
        } else {
            citations = ids(in: source.substring(with: paragraph))
            text = text.replacing(/\[\^(?:m|cmem)_[a-f0-9]+\]/, with: "")
        }
        text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard text.utf16.count >= 2 else { return nil }
        return Self(text: text, citations: citations)
    }
}

struct PersonalProfileText: NSViewRepresentable {
    let content: String
    @Binding var selection: PersonalProfileSelection?
    @Binding var evidence: PersonalEvidenceID?

    @MainActor final class Coordinator: NSObject, NSTextViewDelegate {
        let parent: PersonalProfileText
        init(_ parent: PersonalProfileText) { self.parent = parent }
        func textViewDidChangeSelection(_ notification: Notification) {
            guard let view = notification.object as? NSTextView else { return }
            parent.selection = PersonalProfileSelection.extract(view.string, range: view.selectedRange(), rendered: view.textStorage)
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
        let value = Self.render(content, style: style)
        view.textStorage?.setAttributedString(value)
        view.delegate = context.coordinator
        return scroll
    }
    static func render(_ content: String, style: NSParagraphStyle = .default) -> NSAttributedString {
        let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        let parsed = (try? AttributedString(markdown: content, options: options)) ?? AttributedString(content)
        let value = NSMutableAttributedString(string: "")
        for run in parsed.runs {
            let intent = run.inlinePresentationIntent
            let font: NSFont = intent?.contains(.code) == true ? .monospacedSystemFont(ofSize: 13, weight: .regular)
                : .systemFont(ofSize: 13, weight: intent?.contains(.stronglyEmphasized) == true ? .bold : .regular)
            value.append(NSAttributedString(string: String(parsed[run.range].characters), attributes: [
                .font: font, .foregroundColor: NSColor.labelColor, .paragraphStyle: style
            ]))
        }
        let text = value.string
        let ids = PersonalProfileSelection.ids(in: text)
        let numbers = Dictionary(uniqueKeysWithValues: ids.enumerated().map { ($0.element, $0.offset + 1) })
        for citation in text.matches(of: /\[\^((?:m|cmem)_[a-f0-9]+)\]/).reversed() {
            let id = String(citation.1)
            guard let number = numbers[id] else { continue }
            value.replaceCharacters(in: NSRange(citation.range, in: text), with: NSAttributedString(string: "[\(number)]", attributes: [
                .link: id, .font: NSFont.systemFont(ofSize: 11), .paragraphStyle: style, .foregroundColor: NSColor.linkColor
            ]))
        }
        let numbered = value.string
        for heading in numbered.matches(of: /(?m)^(#{1,6} ).+$/).reversed() {
            value.addAttribute(.font, value: NSFont.boldSystemFont(ofSize: 15), range: NSRange(heading.range, in: numbered))
            value.deleteCharacters(in: NSRange(heading.1.startIndex..<heading.1.endIndex, in: numbered))
        }
        return value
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
    @Bindable var draft: PersonalMemoryDraft
    @ViewState private var citations: [String] = []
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
                Button(content.isEmpty ? "生成综合画像" : "重新综合") { synthesize() }.disabled(draft.dirty)
                if !content.isEmpty && scope.canClear {
                    Button("清空画像", role: .destructive) {
                        action.confirm("清空「\(scope.name)」的综合画像？", "画像和版本历史将被删除，保留底层记忆条目。", "清空画像") {
                            try await context.api.settings(scope.profile, method: "DELETE")
                            action.notice = "已清空综合文档"
                            try await reload()
                        }
                    }.disabled(draft.dirty)
                }
            }
            if !content.isEmpty {
                PersonalProfileText(content: content, selection: $selection, evidence: $evidence)
                    .id(content).frame(height: 235)
                    .allowsHitTesting(!draft.dirty && !action.busy)
                if !citations.isEmpty {
                    HStack {
                        Text("\(citations.count) 处来源").foregroundStyle(.secondary)
                        ScrollView(.horizontal) {
                            HStack {
                                ForEach(citations.indices, id: \.self) { index in
                                    Button("\(index + 1)") { evidence = PersonalEvidenceID(id: citations[index]) }
                                        .help("追溯原对话")
                                }
                            }
                        }
                    }
                }
                if let selection { correctionControls(selection) }
                else { Text("选中文字可纠偏或设为禁区，点引用可查看来源。 ").font(.caption).foregroundStyle(.secondary) }
            }
        }
        .onChange(of: content, initial: true) { _, next in
            citations = PersonalProfileSelection.ids(in: next)
        }
        .onChange(of: revision) { _, _ in
            selection = nil; draft.correction = ChannelProfileCorrection(); revisions = nil; expanded = false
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
        TextField("纠正后的内容（设禁区时可不填）", text: $draft.correction.text, axis: .vertical).lineLimit(1...4)
            .onKeyPress(keys: [.return], phases: .down) { key in
                guard key.modifiers.contains(.command) || key.modifiers.contains(.control) else { return .ignored }
                correct(selected, forbid: false)
                return .handled
            }
        let length = draft.correction.text.trimmingCharacters(in: .whitespacesAndNewlines).utf16.count
        if length > 500 { Text("纠偏内容最多 500 个字符").foregroundStyle(.red) }
        else if length + "不要主动提及：".utf16.count > 500 { Text("禁区备注连同前缀不能超过 500 个字符").foregroundStyle(.red) }
        HStack {
            Toggle("立即重新综合", isOn: $draft.correction.recompile)
            Spacer()
            Button("取消") { selection = nil; draft.correction = ChannelProfileCorrection() }
            Button("设为禁区", role: .destructive) { correct(selected, forbid: true) }
                .disabled(draft.correction.payload(for: selected, forbid: true) == nil)
            Button("保存纠偏") { correct(selected, forbid: false) }
                .disabled(draft.correction.payload(for: selected, forbid: false) == nil)
        }
    }

    private func correct(_ selected: PersonalProfileSelection, forbid: Bool) {
        let title = forbid ? "设为禁区" : "保存纠偏"
        guard let body = draft.correction.payload(for: selected, forbid: forbid) else { return }
        action.confirm(title + "？", "将在「\(scope.name)」新增受保护的记忆，并归档所选段落引用的 \(selected.citations.count) 条旧记忆。", title, destructive: forbid) {
            let result = try await context.api.settings(scope.profile + ["correct"], method: "POST", body: body)
            selection = nil; draft.correction = ChannelProfileCorrection()
            let status = result["recompiled"].bool == true ? "，已重新综合画像" : ""
            action.notice = (forbid ? "已设为禁区" : "已保存纠偏") + status
            try await reload()
        }
    }

    private func synthesize() {
        action.save {
            let result = try await context.api.settings(scope.profile + ["synthesize"], method: "POST")
            if let error = result["error"].string { action.error = error }
            else { action.notice = result["skipped"].string ?? "已更新综合画像" }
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
                    Text("\(entry.personalActor) · \(entry["at"].personalDate) · \(entry["content"].string?.utf16.count ?? 0) 字")
                        .font(.caption).foregroundStyle(.secondary)
                }
            }
            Spacer()
            if rev == revision { Text("当前").foregroundStyle(.secondary) }
            else {
                Button("恢复") {
                    action.confirm("恢复到 v\(rev)？", "将使用这一版替换当前画像。", "恢复") {
                        try await context.api.settings(scope.profile + ["revisions", entry.personalID, "restore"], method: "POST")
                        action.notice = "已恢复至 v\(rev)"
                        try await reload()
                    }
                }.disabled(draft.dirty)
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
    @Environment(\.openWindow) private var openWindow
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
                        HStack {
                            let tier = item["tier"].string ?? ""
                            Text(["core": "核心", "active": "活跃", "archive": "归档"][tier] ?? tier)
                            Text(PersonalMemoryKind(rawValue: item["kind"].string ?? "fact")?.title ?? "事实")
                            Spacer()
                            Text(item.personalID).textSelection(.enabled)
                        }.font(.caption).foregroundStyle(.secondary)
                        Text(item["text"].string ?? "").textSelection(.enabled)
                        if item["locked"].bool == true || ["user", "asked"].contains(item["source"].string ?? "") {
                            Label("受保护", systemImage: "lock").font(.caption)
                        }
                        VStack(alignment: .leading) {
                            Text("更新于 " + item["updatedAt"].personalDate)
                            if item["observedAt"].double != nil { Text("发生于 " + item["observedAt"].personalDate) }
                            if item["validUntil"].double != nil { Text("有效期至 " + item["validUntil"].personalDate) }
                        }.font(.caption).foregroundStyle(.secondary)
                    }
                    let sources = detail["sources"].array
                    Section("原始对话（\(sources.count)）") {
                        if sources.isEmpty { Text("暂无关联对话").foregroundStyle(.secondary) }
                        ForEach(sources.indices, id: \.self) { source(sources[$0]) }
                    }
                    let logs = detail["logs"].array
                    Section("演化历史（\(logs.count)）") {
                        if logs.isEmpty { Text("暂无演化记录").foregroundStyle(.secondary) }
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
                    if let main = NSApp.windows.first(where: {
                        $0.canBecomeMain && ($0.identifier?.rawValue.hasPrefix("main-workspace") == true || $0.title == "Agent Loft")
                    }) { main.makeKeyAndOrderFront(nil) }
                    else { openWindow(id: "main-workspace") }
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
