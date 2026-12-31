import LoftKit
import SwiftUI

struct SaveReplySheet: View {
    @Environment(\.closeLoftWindow) private var dismiss
    let fleet: FleetStore
    let server, text: String
    @ViewState private var sources: [MemoSourceItem] = []
    @ViewState private var target: MemoSourceItem? = nil
    @ViewState private var append = false
    @ViewState private var path = ""
    @ViewState private var existing = ""
    @ViewState private var paths: [String] = []
    @ViewState private var bodyText = ""
    @ViewState private var busy = false
    @ViewState private var error: String? = nil

    private var preference: String { "memoChatTarget.\(server).\(fleet.currentUserByServer[server]?.id ?? "")" }

    static func filename(_ text: String) -> String {
        let first = String(text.trimmingCharacters(in: .whitespacesAndNewlines).prefix { !$0.isNewline })
            .replacing(#/^#{1,6}(?:\s+|$)/#, with: "")
            .replacing(#/[<>:"/\\|?*%\x00-\x1f\x7f\s]+/#, with: " ")
            .trimmingCharacters(in: CharacterSet(charactersIn: ". "))
        return (first.isEmpty ? "对话摘录" : String(first.prefix(48))) + ".md"
    }

    var body: some View {
        SessionSheet(title: "保存到备忘录", busy: busy, error: error) {
            if sources.isEmpty {
                if !busy && error == nil {
                    Button("一键创建本地笔记库") {
                        perform { api in
                            let created = try await api.createLocalMemoSource()
                            sources = [created]
                            target = created
                        }
                    }
                } else if error != nil { Button("重试") { load() } }
            } else {
                Picker("笔记库", selection: $target) {
                    ForEach(sources, id: \.self) { source in
                        Text(source.name + (source.sharedBy.map { "（\($0.name)共享）" } ?? "")).tag(Optional(source))
                    }
                }
                Picker("保存方式", selection: $append) {
                    Text("新建笔记").tag(false)
                    Text("追加到已有笔记").tag(true)
                }.pickerStyle(.segmented)
                if append {
                    Picker("目标笔记", selection: $existing) {
                        if paths.isEmpty { Text("暂无可追加的笔记").tag("") }
                        ForEach(paths, id: \.self) { Text($0).tag($0) }
                    }
                } else { TextField("文件路径", text: $path) }
            }
            Section("内容") { TextEditor(text: $bodyText).frame(minHeight: 100) }
            Button("保存到备忘录") { save() }.buttonStyle(.borderedProminent)
                .disabled(target == nil || bodyText.isEmpty || (append ? existing : path).trimmingCharacters(in: .whitespaces).isEmpty)
        }
        .onAppear {
            bodyText = text.trimmingCharacters(in: .whitespacesAndNewlines)
            path = Self.filename(text)
            load()
        }
        .onChange(of: target) { _, _ in listNotes() }
        .onChange(of: append) { _, _ in listNotes() }
    }

    private func load() {
        perform { api in
            sources = try await api.listMemoSources().filter { $0.permission != "read" && $0.readOnly != true }
            target = sources.first { $0.id == UserDefaults.standard.string(forKey: preference) } ?? sources.first
        }
    }

    private func listNotes() {
        existing = ""
        paths = []
        guard append, let target else { return }
        perform { api in
            var list = target.sharedBy == nil ? try await api.recentNotePaths(source: target.id) : []
            if list.isEmpty {
                list = try await api.listMemoTree(sourceId: target.id, owner: target.sharedBy?.id).entries.compactMap {
                    !$0.directory && ["md", "txt", "markdown"].contains(($0.name as NSString).pathExtension.lowercased()) ? $0.name : nil
                }
            }
            paths = list
            existing = list.first ?? ""
        }
    }

    private func save() {
        guard let target else { return }
        perform { api in
            let owner = target.sharedBy?.id
            var file = append ? existing : String(path.trimmingCharacters(in: .whitespaces).drop { $0 == "/" })
            var content = bodyText
            var version: String?
            if append {
                let latest = try await api.readMemoFile(sourceId: target.id, path: file, owner: owner)
                guard let rev = latest.version else { throw LoftAPIError.invalidResponse }
                version = rev
                let separator = latest.text.isEmpty ? "" : latest.text.hasSuffix("\n") ? "\n" : "\n\n"
                content = latest.text + separator + bodyText
            } else if (file as NSString).pathExtension.isEmpty { file += ".md" }
            _ = try await api.saveMemoFile(sourceId: target.id, path: file, text: content, version: version, owner: owner)
            UserDefaults.standard.set(target.id, forKey: preference)
            dismiss()
        }
    }

    private func perform(_ operation: @escaping @MainActor (LoftAPIClient) async throws -> Void) {
        error = nil
        busy = true
        Task {
            defer { busy = false }
            do { try await operation(fleet.sessionClient(server)) }
            catch { self.error = error.localizedDescription }
        }
    }
}
