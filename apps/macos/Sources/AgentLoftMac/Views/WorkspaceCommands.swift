import AppKit
import LoftKit
import SwiftUI

struct ScopedCommand: Identifiable, Equatable {
    var originalName: String?
    var id: String { originalName ?? "" }
    var name, description, prompt: String

    init(_ item: SettingValue = .null) {
        originalName = item["name"].string
        name = originalName ?? ""
        description = item["description"].string ?? ""
        prompt = item["prompt"].string ?? ""
    }

    static func normalize(_ raw: String) -> String {
        String(raw.trimmingCharacters(in: .whitespacesAndNewlines).drop { $0 == "/" || $0 == "／" }).lowercased()
    }

    func saving(in list: [SettingValue]) throws -> [SettingValue] {
        let command = Self.normalize(name)
        guard command.wholeMatch(of: #/[a-z0-9\u{4E00}-\u{9FFF}][a-z0-9\u{4E00}-\u{9FFF}_-]{0,31}/#) != nil else {
            throw LoftAPIError.conflict("指令名支持中文、小写字母、数字、- 和 _，最长 32 字")
        }
        guard command == originalName || !list.contains(where: { $0.agentName == command }) else {
            throw LoftAPIError.conflict("已有 /\(command)，换一个名称")
        }
        let body = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !body.isEmpty else { throw LoftAPIError.conflict("提示词不能为空") }
        let entry: SettingValue = .object(["name": .string(command), "description": .string(description.trimmingCharacters(in: .whitespacesAndNewlines)), "prompt": .string(body)])
        var next = list
        if let index = next.firstIndex(where: { $0.agentName == originalName }) { next[index] = entry }
        else { next.append(entry) }
        return next
    }
}

struct WorkspaceCommands: View {
    let store: WorkspaceSettingsStore
    @ViewState private var filter = ""
    @ViewState private var editor: ScopedCommand? = nil
    @ViewState private var removing: ScopedCommand? = nil
    @ViewState private var drag = SidebarDrag()
    private var commands: [SettingValue] { store.entity["commands"].array }

    var body: some View {
        let term = ScopedCommand.normalize(filter)
        let rows = commands.map(ScopedCommand.init).filter { command in
            term.isEmpty || [command.name, command.description, command.prompt].contains { $0.localizedCaseInsensitiveContains(term) }
        }
        let ids = store.owner && term.isEmpty ? rows.map(\.name) : []
        if !commands.isEmpty {
            HStack {
                if commands.count > 4 || !term.isEmpty {
                    WorkspaceField("", text: $filter, placeholder: "筛选指令")
                } else { WorkspaceCaption(title: "\(commands.count) 条指令") }
                Spacer(minLength: 0)
                if store.owner {
                    Button("新建指令", systemImage: "plus") { editor = .init() }.buttonStyle(WorkspaceButtonStyle(primary: true)).fixedSize()
                }
            }
        }
        if rows.isEmpty {
            if commands.isEmpty {
                VStack(spacing: 8) {
                    WorkspaceEmpty("terminal", "暂无快捷指令")
                    if store.owner { Button("新建指令", systemImage: "plus") { editor = .init() }.buttonStyle(WorkspaceButtonStyle(primary: true)) }
                }.padding(.vertical, 20)
            } else { Button("没有匹配的指令 · 清除") { filter = "" } }
        }
        VStack(spacing: 10) {
            ForEach(rows) { item in
                row(item, draggable: ids.count > 1)
                    .modifier(SidebarReorder(drag: drag, scope: store.subject.actionID, id: item.name, ids: ids) { from, to, after in
                        guard let start = ids.firstIndex(of: from), let end = ids.firstIndex(of: to) else { return }
                        move(start, to: end + (after ? 1 : 0))
                    })
            }
        }
        .sheet(item: $editor) { entry in ScopedCommandForm(store: store, entry: entry) }
        .alert("删除 /\(removing?.name ?? "")？", isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } }), presenting: removing) { item in
            Button("取消", role: .cancel) {}
            Button("删除", role: .destructive) { save(commands.filter { $0.agentName != item.name }) }
        } message: { _ in Text("删除后在输入框输入 / 时将不再出现。") }
    }

    private func row(_ item: ScopedCommand, draggable: Bool) -> some View {
        HStack(spacing: 8) {
            if draggable { Image(systemName: "line.3.horizontal").foregroundStyle(SidebarPalette.faint).help("拖动排序") }
            Button { editor = item } label: {
                VStack(alignment: .leading, spacing: 6) {
                    HStack {
                        Text("/" + item.name).font(.body.monospaced().weight(.medium)).lineLimit(1)
                        if item.prompt.contains("$ARGUMENTS") {
                            Text("参数").font(.caption).padding(.horizontal, 6).padding(.vertical, 2).background(ChatColor.soft, in: Capsule())
                        }
                    }
                    Text(item.description.isEmpty ? item.prompt : item.description).lineLimit(2).font(.callout).foregroundStyle(SidebarPalette.soft)
                }.frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
            }.buttonStyle(.plain)
            if store.owner, let index = commands.firstIndex(where: { $0.agentName == item.name }) {
                SessionMenu {
                    Button("编辑") { editor = item }
                    if index > 0 { Button("上移") { move(index, to: index - 1) } }
                    if index + 1 < commands.count { Button("下移") { move(index, to: index + 2) } }
                    Button("删除", role: .destructive) { removing = item }
                }
            }
        }.padding(14).overlay(RoundedRectangle(cornerRadius: 14).strokeBorder(SidebarPalette.border).allowsHitTesting(false))
    }

    private func move(_ index: Int, to target: Int) {
        var next = commands
        next.move(fromOffsets: [index], toOffset: target)
        if next != commands { save(next) }
    }

    private func save(_ list: [SettingValue]) { store.patch(["commands": .array(list)]) }
}

struct ScopedCommandForm: View {
    let store: WorkspaceSettingsStore
    @ViewState private var draft: ScopedCommand
    private let original: ScopedCommand
    @ViewState private var discard = false
    @Environment(\.dismiss) private var dismiss
    @ViewState private var editor = PromptSelection()
    @ViewState private var validation: String? = nil
    init(store: WorkspaceSettingsStore, entry: ScopedCommand) {
        self.store = store
        original = entry
        _draft = ViewState(wrappedValue: entry)
    }
    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text(!store.owner ? "/" + draft.name : draft.id.isEmpty ? "新建\(store.isBot ? "Bot" : "群组")指令" : "编辑 /" + draft.id).font(.headline)
            WorkspaceField("指令名", text: $draft.name, placeholder: "如 review、发布、日报", autofocus: store.owner && draft.id.isEmpty).disabled(!store.owner)
            WorkspaceField("说明", text: $draft.description, placeholder: "一句话说明（可选）", limit: 200).disabled(!store.owner)
            HStack {
                WorkspaceCaption(title: "触发提示词")
                Spacer()
                if store.owner { Button("+ $ARGUMENTS") { editor.insert() }.buttonStyle(.plain).help("在光标处插入参数占位符") }
            }
            CommandPrompt(selection: editor, text: $draft.prompt, editable: store.owner)
                .frame(height: 146).padding(.vertical, 8).workspaceInput()
            if let problem = validation ?? store.error { Text(problem).foregroundStyle(.red) }
            WorkspaceSheetActions(cancel: {
                if original != draft { discard = true } else { dismiss() }
            }, busy: store.busy) {
                if store.owner {
                    Button(draft.id.isEmpty ? "添加" : "保存") {
                        do {
                            validation = nil
                            let next = try draft.saving(in: store.entity["commands"].array)
                            store.patch(["commands": .array(next)], success: "快捷指令已保存")
                        } catch { validation = error.localizedDescription }
                    }.keyboardShortcut(.defaultAction)
                } else {
                    Button("复制 /" + draft.name) {
                        NSPasteboard.general.clearContents()
                        if NSPasteboard.general.setString("/" + draft.name, forType: .string) {
                            store.notice = "已复制 /" + draft.name
                            dismiss()
                        } else { validation = "复制失败，请重试" }
                    }
                }
            }
        }.workspaceForm().disabled(store.busy).padding(20).frame(width: 440)
            .interactiveDismissDisabled(store.busy || original != draft)
            .alert("放弃未保存的修改？", isPresented: $discard) {
                Button("继续编辑", role: .cancel) {}
                Button("放弃修改", role: .destructive) { dismiss() }
            }
            .onAppear {
                if store.owner, !draft.id.isEmpty, let view = editor.editor { view.window?.makeFirstResponder(view) }
            }
            .onChange(of: store.revision) { dismiss() }
    }
}

@MainActor private final class PromptSelection: NSObject, NSTextViewDelegate {
    weak var editor: NSTextView?
    var text: Binding<String>?
    func textDidChange(_ notification: Notification) { if let editor { text?.wrappedValue = editor.string } }
    func insert() {
        guard let editor else { return }
        editor.window?.makeFirstResponder(editor)
        editor.insertText("$ARGUMENTS", replacementRange: editor.selectedRange())
    }
}

private struct CommandPrompt: NSViewRepresentable {
    let selection: PromptSelection
    @Binding var text: String
    let editable: Bool
    func makeNSView(context: Context) -> NSScrollView {
        let scroll = NSTextView.scrollableTextView()
        if let view = scroll.documentView as? NSTextView {
            view.isRichText = false; view.isEditable = editable
            view.drawsBackground = false; scroll.drawsBackground = false
            view.font = .systemFont(ofSize: 14)
            view.insertionPointColor = NSColor(SidebarPalette.text)
            view.string = text; view.delegate = selection
            selection.editor = view
            selection.text = $text
        }
        return scroll
    }
    func updateNSView(_ nsView: NSScrollView, context: Context) { selection.text = $text }
}
