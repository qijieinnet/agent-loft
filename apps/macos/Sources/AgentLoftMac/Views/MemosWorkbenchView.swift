import LoftKit
import SwiftUI

struct MemosWorkbenchView: View {
    @Environment(\.dismiss) private var dismiss
    @Bindable var fleet: FleetStore
    let serverProfileId: String

    @ViewState private var sources: [MemoSourceItem] = []
    @ViewState private var selectedSourceId: String = ""
    @ViewState private var currentDir: String = ""
    @ViewState private var entries: [MemoTreeEntry] = []
    @ViewState private var activeFilePath: String? = nil
    @ViewState private var editorText: String = ""
    @ViewState private var fileVersion: String? = nil
    @ViewState private var editRevision: Int = 0
    @ViewState private var savedRevision: Int = 0
    @ViewState private var saving: Bool = false
    @ViewState private var conflictMessage: String? = nil
    @ViewState private var showPreview: Bool = true
    @ViewState private var showOutline: Bool = false
    @ViewState private var showFindBar: Bool = false
    @ViewState private var findQuery: String = ""
    @ViewState private var replaceQuery: String = ""
    @ViewState private var statusText: String = ""

    private struct OutlineHeading: Identifiable {
        let id: Int
        let level: Int
        let title: String
        let line: Int
    }

    private var outlineHeadings: [OutlineHeading] {
        var result: [OutlineHeading] = []
        var inCodeFence = false
        for (idx, rawLine) in editorText.components(separatedBy: "\n").enumerated() {
            let trimmed = rawLine.trimmingCharacters(in: .whitespaces)
            if trimmed.hasPrefix("```") {
                inCodeFence.toggle()
                continue
            }
            if inCodeFence { continue }
            var level = 0
            for ch in trimmed {
                if ch == "#" { level += 1 } else { break }
            }
            if level >= 1 && level <= 4 {
                let rest = trimmed.dropFirst(level)
                if rest.first == " " {
                    let title = rest.trimmingCharacters(in: .whitespaces)
                    if !title.isEmpty {
                        result.append(OutlineHeading(id: idx, level: level, title: title, line: idx + 1))
                    }
                }
            }
        }
        return result
    }

    private var findMatchCount: Int {
        guard !findQuery.isEmpty else { return 0 }
        var count = 0
        var searchRange = editorText.startIndex..<editorText.endIndex
        while let found = editorText.range(of: findQuery, options: .caseInsensitive, range: searchRange) {
            count += 1
            searchRange = found.upperBound..<editorText.endIndex
        }
        return count
    }
    @ViewState private var showNewNotePrompt: Bool = false
    @ViewState private var newNoteName: String = ""
    @ViewState private var pendingNavigationAction: (() -> Void)? = nil
    @ViewState private var loadGeneration: Int = 0

    private var isDirty: Bool { editRevision != savedRevision }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                Label("备忘录", systemImage: "note.text")
                    .font(.headline)

                Picker("", selection: Binding(
                    get: { selectedSourceId },
                    set: { next in
                        guard next != selectedSourceId else { return }
                        guardUnsavedChanges {
                            selectedSourceId = next
                            currentDir = ""
                            clearActiveEditor()
                            Task { await loadTree() }
                        }
                    }
                )) {
                    ForEach(sources) { src in
                        Text(src.name).tag(src.id)
                    }
                }
                .labelsHidden()
                .frame(maxWidth: 180)

                Button {
                    guardUnsavedChanges {
                        newNoteName = ""
                        showNewNotePrompt = true
                    }
                } label: {
                    Label("新建笔记", systemImage: "plus")
                }
                .controlSize(.small)
                .disabled(selectedSourceId.isEmpty)

                Spacer()

                if !statusText.isEmpty {
                    Text(statusText).font(.caption).foregroundStyle(.secondary)
                }

                Button {
                    showFindBar.toggle()
                } label: {
                    Image(systemName: "magnifyingglass")
                }
                .controlSize(.small)
                .keyboardShortcut("f", modifiers: [.command])
                .disabled(activeFilePath == nil)
                .help("文内查找与替换（⌘F）")

                Button {
                    showOutline.toggle()
                } label: {
                    Image(systemName: "list.bullet.indent")
                }
                .controlSize(.small)
                .disabled(activeFilePath == nil)
                .help("显示/隐藏 Markdown 大纲")

                Button("发送到对话") {
                    sendNoteToActiveChat()
                }
                .controlSize(.small)
                .disabled(activeFilePath == nil || (fleet.activeConversation == nil && fleet.activeChannel == nil))
                .help("将当前笔记内容填入当前会话输入框")

                Toggle("预览", isOn: $showPreview)
                    .toggleStyle(.switch)
                    .controlSize(.mini)

                Button(saving ? "保存中…" : "保存") {
                    Task { await saveCurrent() }
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
                .disabled(!isDirty || saving || activeFilePath == nil)
                .keyboardShortcut("s", modifiers: [.command])

                Button("关闭") {
                    guardUnsavedChanges { dismiss() }
                }
                .controlSize(.small)
            }
            .padding(12)
            .background(.bar)

            if let conflict = conflictMessage {
                Divider()
                HStack(spacing: 8) {
                    Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.orange)
                    Text("版本冲突（409）：\(conflict) —— 本地草稿已保留")
                        .font(.caption)
                    Spacer()
                    Button("重新加载远端版本") {
                        if let path = activeFilePath {
                            guardUnsavedChanges {
                                conflictMessage = nil
                                Task { await openNote(path: path) }
                            }
                        }
                    }
                    .controlSize(.small)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 7)
                .background(Color.orange.opacity(0.12))
            }

            Divider()

            HSplitView {
                // Left file tree
                VStack(spacing: 0) {
                    if !currentDir.isEmpty {
                        HStack {
                            Button {
                                currentDir = (currentDir as NSString).deletingLastPathComponent
                                Task { await loadTree() }
                            } label: {
                                Label(currentDir, systemImage: "chevron.left")
                                    .font(.caption.monospaced())
                            }
                            .buttonStyle(.borderless)
                            Spacer()
                        }
                        .padding(8)
                        Divider()
                    }
                    List(entries) { entry in
                        let path = currentDir.isEmpty ? entry.name : "\(currentDir)/\(entry.name)"
                        Button {
                            if entry.directory {
                                currentDir = path
                                Task { await loadTree() }
                            } else {
                                guardUnsavedChanges {
                                    Task { await openNote(path: path) }
                                }
                            }
                        } label: {
                            HStack(spacing: 6) {
                                Image(systemName: entry.directory ? "folder.fill" : "doc.text")
                                    .foregroundStyle(entry.directory ? .blue : .secondary)
                                    .font(.caption)
                                Text(entry.name)
                                    .font(.callout.weight(activeFilePath == path ? .semibold : .regular))
                                    .lineLimit(1)
                                Spacer()
                            }
                            .padding(.vertical, 2)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                    .listStyle(.sidebar)
                }
                .frame(minWidth: 200, idealWidth: 230, maxWidth: 300)

                // Right editor + optional live preview
                if let activeFilePath {
                    HSplitView {
                        VStack(alignment: .leading, spacing: 0) {
                            HStack {
                                Text(activeFilePath)
                                    .font(.caption.monospaced())
                                    .foregroundStyle(.secondary)
                                if isDirty {
                                    Text("· 未保存").font(.caption2).foregroundStyle(.orange)
                                }
                                Spacer()
                            }
                            .padding(.horizontal, 12)
                            .padding(.vertical, 6)
                            if showFindBar {
                                Divider()
                                HStack(spacing: 6) {
                                    TextField("查找…", text: $findQuery)
                                        .textFieldStyle(.roundedBorder)
                                        .controlSize(.small)
                                    Text("\(findMatchCount) 处")
                                        .font(.caption2.monospacedDigit())
                                        .foregroundStyle(.secondary)
                                        .frame(minWidth: 38)
                                    TextField("替换为…", text: $replaceQuery)
                                        .textFieldStyle(.roundedBorder)
                                        .controlSize(.small)
                                    Button("全部替换") {
                                        guard !findQuery.isEmpty, findMatchCount > 0 else { return }
                                        editorText = editorText.replacingOccurrences(of: findQuery, with: replaceQuery, options: .caseInsensitive)
                                        editRevision += 1
                                        statusText = "已替换全部匹配项"
                                    }
                                    .controlSize(.small)
                                    .disabled(findQuery.isEmpty || findMatchCount == 0)
                                    Button { showFindBar = false } label: {
                                        Image(systemName: "xmark.circle.fill").font(.caption)
                                    }
                                    .buttonStyle(.plain)
                                }
                                .padding(.horizontal, 10)
                                .padding(.vertical, 6)
                                .background(Color.primary.opacity(0.03))
                            }
                            Divider()
                            TextEditor(text: Binding(
                                get: { editorText },
                                set: { next in
                                    editorText = next
                                    editRevision += 1
                                }
                            ))
                            .font(.system(size: 13, design: .monospaced))
                            .padding(6)
                        }
                        .frame(minWidth: 280)

                        if showPreview {
                            ScrollView {
                                MarkdownBlocksView(text: editorText)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .padding(14)
                            }
                            .frame(minWidth: 240)
                        }

                        if showOutline {
                            VStack(alignment: .leading, spacing: 0) {
                                Text("大纲（\(outlineHeadings.count)）")
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(.secondary)
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 7)
                                Divider()
                                if outlineHeadings.isEmpty {
                                    Text("未检测到 Markdown 标题")
                                        .font(.caption)
                                        .foregroundStyle(.tertiary)
                                        .padding(10)
                                    Spacer()
                                } else {
                                    List(outlineHeadings) { heading in
                                        Button {
                                            findQuery = heading.title
                                            showFindBar = true
                                        } label: {
                                            HStack(spacing: 4) {
                                                Text(heading.title)
                                                    .font(.caption)
                                                    .lineLimit(1)
                                                Spacer()
                                                Text("L\(heading.line)")
                                                    .font(.caption2.monospacedDigit())
                                                    .foregroundStyle(.tertiary)
                                            }
                                            .padding(.leading, CGFloat((heading.level - 1) * 10))
                                        }
                                        .buttonStyle(.plain)
                                    }
                                    .listStyle(.inset)
                                }
                            }
                            .frame(minWidth: 170, idealWidth: 190, maxWidth: 230)
                        }
                    }
                } else {
                    ContentUnavailableView("选择或新建一条笔记", systemImage: "doc.text")
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
        }
        .frame(minWidth: 820, minHeight: 540)
        .task {
            await loadSources()
        }
        .alert("新建笔记", isPresented: $showNewNotePrompt) {
            TextField("文件名（如 ideas.md）", text: $newNoteName)
            Button("取消", role: .cancel) {}
            Button("创建") {
                Task { await createNewNote() }
            }
        }
        .alert("存在未保存的修改", isPresented: Binding(
            get: { pendingNavigationAction != nil },
            set: { if !$0 { pendingNavigationAction = nil } }
        )) {
            Button("取消", role: .cancel) { pendingNavigationAction = nil }
            Button("放弃修改并继续", role: .destructive) {
                let action = pendingNavigationAction
                pendingNavigationAction = nil
                action?()
            }
        } message: {
            Text("当前笔记有尚未保存的更改，切换将丢失这些编辑。")
        }
    }

    private func guardUnsavedChanges(_ proceed: @escaping () -> Void) {
        if isDirty {
            pendingNavigationAction = proceed
        } else {
            proceed()
        }
    }

    private func sendNoteToActiveChat() {
        guard let path = activeFilePath else { return }
        let snippet = "【备忘录：\(path)】\n\(editorText.prefix(4000))"
        if let conv = fleet.activeConversation {
            let existing = fleet.draftTextByConv[conv.id] ?? ""
            fleet.draftTextByConv[conv.id] = existing.isEmpty ? snippet : "\(existing)\n\n\(snippet)"
            dismiss()
        } else if let ch = fleet.activeChannel {
            let topicId = fleet.channelTopicIdByKey["\(ch.serverProfileId)::ch::\(ch.channel.id)"]
            let bucket = fleet.channelMessageBucketKey(serverProfileId: ch.serverProfileId, channelId: ch.channel.id, topicId: topicId)
            let existing = fleet.draftTextByChannelBucket[bucket] ?? ""
            fleet.draftTextByChannelBucket[bucket] = existing.isEmpty ? snippet : "\(existing)\n\n\(snippet)"
            dismiss()
        }
    }

    private func clearActiveEditor() {
        loadGeneration += 1
        activeFilePath = nil
        editorText = ""
        fileVersion = nil
        editRevision = 0
        savedRevision = 0
        conflictMessage = nil
        statusText = ""
    }

    private func loadSources() async {
        let list = await fleet.listMemoSources(serverProfileId: serverProfileId)
        sources = list
        if let first = list.first {
            selectedSourceId = first.id
            await loadTree()
        }
    }

    private func loadTree() async {
        guard !selectedSourceId.isEmpty else { return }
        if let resp = await fleet.listMemoTree(serverProfileId: serverProfileId, sourceId: selectedSourceId, path: currentDir) {
            entries = resp.entries.filter { $0.name != ".agent-loft-trash" }.sorted { a, b in
                if a.directory != b.directory { return a.directory }
                return a.name.localizedCaseInsensitiveCompare(b.name) == .orderedAscending
            }
        }
    }

    private func openNote(path: String) async {
        let capturedSource = selectedSourceId
        guard !capturedSource.isEmpty else { return }
        loadGeneration += 1
        let capturedGen = loadGeneration
        let capturedActivePath = activeFilePath
        let capturedEditRev = editRevision
        if let file = await fleet.readMemoFile(serverProfileId: serverProfileId, sourceId: capturedSource, path: path),
           capturedSource == selectedSourceId,
           capturedGen == loadGeneration {
            // Never clobber concurrent edits made to the currently open note while awaiting network read (fixes P1-09)
            if activeFilePath == capturedActivePath && editRevision != capturedEditRev {
                return
            }
            activeFilePath = path
            editorText = file.text
            fileVersion = file.version
            editRevision = 0
            savedRevision = 0
            conflictMessage = nil
            statusText = ""
        }
    }

    private func saveCurrent() async {
        guard let targetPath = activeFilePath, !selectedSourceId.isEmpty else { return }
        let capturedSource = selectedSourceId
        let capturedText = editorText
        let capturedVersion = fileVersion
        let capturedRev = editRevision

        saving = true
        conflictMessage = nil
        statusText = "保存中…"
        defer { saving = false }

        do {
            let saved = try await fleet.saveMemoFile(
                serverProfileId: serverProfileId,
                sourceId: capturedSource,
                path: targetPath,
                text: capturedText,
                version: capturedVersion
            )
            // Only apply saved state if user is still on the exact same source + file.
            guard selectedSourceId == capturedSource && activeFilePath == targetPath else { return }
            fileVersion = saved.version
            // If user typed while save was in-flight, keep `isDirty == true`!
            savedRevision = capturedRev
            statusText = isDirty ? "已保存旧快照（有新编辑）" : "已保存"
        } catch LoftAPIError.conflict(let msg) {
            conflictMessage = msg
            statusText = "版本冲突"
        } catch {
            statusText = "保存失败：\(error.localizedDescription)"
        }
    }

    private func createNewNote() async {
        var name = newNoteName.trimmingCharacters(in: .whitespacesAndNewlines)
        let capturedSource = selectedSourceId
        guard !name.isEmpty, !capturedSource.isEmpty else { return }
        if !name.lowercased().hasSuffix(".md") && !name.lowercased().hasSuffix(".txt") {
            name += ".md"
        }
        loadGeneration += 1
        let capturedGen = loadGeneration
        let capturedActivePath = activeFilePath
        let capturedEditRev = editRevision
        let target = currentDir.isEmpty ? name : "\(currentDir)/\(name)"
        let initialBody = "# \(name.replacingOccurrences(of: ".md", with: ""))\n\n"
        do {
            let saved = try await fleet.saveMemoFile(
                serverProfileId: serverProfileId,
                sourceId: capturedSource,
                path: target,
                text: initialBody,
                version: nil
            )
            // Guard against source switch or concurrent edits during create (fixes P1-09)
            guard capturedSource == selectedSourceId, capturedGen == loadGeneration else { return }
            if activeFilePath == capturedActivePath && editRevision != capturedEditRev {
                await loadTree()
                return
            }
            activeFilePath = target
            editorText = initialBody
            fileVersion = saved.version
            editRevision = 0
            savedRevision = 0
            conflictMessage = nil
            await loadTree()
        } catch {
            if capturedSource == selectedSourceId {
                statusText = "创建失败：\(error.localizedDescription)"
            }
        }
    }
}
