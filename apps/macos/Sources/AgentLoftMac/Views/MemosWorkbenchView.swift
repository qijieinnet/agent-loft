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
    @ViewState private var showPreview: Bool = true
    @ViewState private var dirty: Bool = false
    @ViewState private var statusText: String = ""
    @ViewState private var showNewNotePrompt: Bool = false
    @ViewState private var newNoteName: String = ""

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                Label("备忘录", systemImage: "note.text")
                    .font(.headline)

                Picker("", selection: $selectedSourceId) {
                    ForEach(sources) { src in
                        Text(src.name).tag(src.id)
                    }
                }
                .labelsHidden()
                .frame(maxWidth: 180)
                .onChange(of: selectedSourceId) { _, _ in
                    currentDir = ""
                    Task { await loadTree() }
                }

                Button {
                    newNoteName = ""
                    showNewNotePrompt = true
                } label: {
                    Label("新建笔记", systemImage: "plus")
                }
                .controlSize(.small)
                .disabled(selectedSourceId.isEmpty)

                Spacer()

                if !statusText.isEmpty {
                    Text(statusText).font(.caption).foregroundStyle(.secondary)
                }

                Toggle("预览", isOn: $showPreview)
                    .toggleStyle(.switch)
                    .controlSize(.mini)

                Button("保存") {
                    Task { await saveCurrent() }
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
                .disabled(!dirty || activeFilePath == nil)
                .keyboardShortcut("s", modifiers: [.command])

                Button("关闭") { dismiss() }
                    .controlSize(.small)
            }
            .padding(12)
            .background(.bar)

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
                                Task { await openNote(path: path) }
                            }
                        } label: {
                            HStack(spacing: 6) {
                                Image(systemName: entry.directory ? "folder.fill" : "doc.text")
                                    .foregroundStyle(entry.directory ? .blue : .secondary)
                                    .font(.caption)
                                Text(entry.name)
                                    .font(.callout)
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
                            Text(activeFilePath)
                                .font(.caption.monospaced())
                                .foregroundStyle(.secondary)
                                .padding(.horizontal, 12)
                                .padding(.vertical, 6)
                            Divider()
                            TextEditor(text: $editorText)
                                .font(.system(size: 13, design: .monospaced))
                                .padding(6)
                                .onChange(of: editorText) { _, _ in
                                    dirty = true
                                }
                        }
                        .frame(minWidth: 280)

                        if showPreview {
                            ScrollView {
                                MarkdownBlocksView(text: editorText)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .padding(14)
                            }
                            .frame(minWidth: 260)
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
        guard !selectedSourceId.isEmpty else { return }
        if let file = await fleet.readMemoFile(serverProfileId: serverProfileId, sourceId: selectedSourceId, path: path) {
            activeFilePath = path
            editorText = file.text
            fileVersion = file.version
            dirty = false
            statusText = ""
        }
    }

    private func saveCurrent() async {
        guard let activeFilePath, !selectedSourceId.isEmpty else { return }
        statusText = "保存中…"
        if let saved = await fleet.saveMemoFile(
            serverProfileId: serverProfileId,
            sourceId: selectedSourceId,
            path: activeFilePath,
            text: editorText,
            version: fileVersion
        ) {
            fileVersion = saved.version
            dirty = false
            statusText = "已保存"
        } else {
            statusText = "保存失败"
        }
    }

    private func createNewNote() async {
        var name = newNoteName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty, !selectedSourceId.isEmpty else { return }
        if !name.lowercased().hasSuffix(".md") && !name.lowercased().hasSuffix(".txt") {
            name += ".md"
        }
        let target = currentDir.isEmpty ? name : "\(currentDir)/\(name)"
        if let saved = await fleet.saveMemoFile(
            serverProfileId: serverProfileId,
            sourceId: selectedSourceId,
            path: target,
            text: "# \(name.replacingOccurrences(of: ".md", with: ""))\n\n",
            version: nil
        ) {
            activeFilePath = target
            editorText = "# \(name.replacingOccurrences(of: ".md", with: ""))\n\n"
            fileVersion = saved.version
            dirty = false
            await loadTree()
        }
    }
}
