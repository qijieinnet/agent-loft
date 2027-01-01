import AppKit
import LoftKit
import SwiftUI

/// Matches web/css/base.css, including the neutral background for an active conversation.
enum SidebarPalette {
    static let background = gray(0xf9, 0x17)
    static let hover = gray(0xec, 0x33)
    static let text = gray(0x0d, 0xec)
    static let soft = gray(0x5d, 0xb4)
    static let faint = gray(0x8f, 0x8a)
    static let border = gray(0xe5, 0x3a)
    static let accent = text

    static func gray(_ light: Int, _ dark: Int) -> Color {
        Color(nsColor: NSColor(name: nil) { appearance in
            let value = appearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua ? dark : light
            let v = CGFloat(value) / 255
            return NSColor(srgbRed: v, green: v, blue: v, alpha: 1)
        })
    }
}

enum SidebarCommand: String, CaseIterable, Identifiable {
    case new, search, tasks, library, memos, remote, settings
    var id: String { rawValue }
    var label: String {
        switch self {
        case .new: "新建"
        case .search: "搜索"
        case .tasks: "定时任务"
        case .library: "资料库"
        case .memos: "备忘录"
        case .remote: "远程控制"
        case .settings: "设置"
        }
    }
    var icon: String {
        switch self {
        case .new: "plus"
        case .search: "magnifyingglass"
        case .tasks: "clock"
        case .library: "books.vertical"
        case .memos: "list.clipboard"
        case .remote: "desktopcomputer"
        case .settings: "gearshape"
        }
    }
}

extension SidebarLayoutHelper {
    static func navigation(_ saved: [SidebarNavItemDTO]) -> [SidebarNavItemDTO] {
        var seen = Set<String>()
        var result = saved.filter { SidebarCommand(rawValue: $0.id) != nil && seen.insert($0.id).inserted }
        if seen.insert("new").inserted { result.insert(.init(id: "new"), at: 0) }
        for cmd in SidebarCommand.allCases where !seen.contains(cmd.id) {
            result.append(.init(id: cmd.id))
        }
        return result
    }

    static func groups(saved: [String], directories: Set<String>) -> [String] {
        let ids = ["bots", "recent", "projects", "im"]
        var seen = Set<String>()
        var result = saved.filter { ids.contains($0) && seen.insert($0).inserted }
        // Old Web preferences only have directory paths. Preserve their position.
        if !result.contains("projects") {
            let index: Int
            if let first = saved.firstIndex(where: directories.contains) {
                index = saved.prefix(first).filter(ids.contains).count
            } else {
                index = (result.firstIndex(of: "recent") ?? result.firstIndex(of: "bots") ?? -1) + 1
            }
            result.insert("projects", at: index)
        }
        for key in ["recent", "bots"] where !result.contains(key) { result.insert(key, at: 0) }
        if !result.contains("im") { result.append("im") }
        return result
    }

    static func ordered<T>(_ rows: [T], by keys: [String]?, key: (T) -> String) -> [T] {
        guard let keys, !keys.isEmpty else { return rows }
        let ranks = Dictionary(keys.enumerated().map { ($0.element, $0.offset) }, uniquingKeysWith: min)
        return rows.sorted { (ranks[key($0)] ?? .max) < (ranks[key($1)] ?? .max) }
    }

    /// dirOrder contains sections, IM entries and folder paths together. Reorder only the visible slots.
    static func movedOrder(_ visible: [String], saved: [String], from: String, to: String, after: Bool) -> [String]? {
        guard from != to, visible.contains(from), visible.contains(to) else { return nil }
        var reordered = visible.filter { $0 != from }
        guard let index = reordered.firstIndex(of: to) else { return nil }
        reordered.insert(from, at: index + (after ? 1 : 0))
        guard reordered != visible else { return nil }
        let keys = Set(visible)
        var rest = reordered.makeIterator()
        let merged = saved.map { keys.contains($0) ? rest.next() ?? $0 : $0 }
        return merged + Array(rest)
    }

    static func entryKey(bot: BotSummary, current: String?, conversations: [String: ConversationSummary],
                         pending: Set<String>) -> String? {
        if let current, bot.allConvKeys.contains(current) { return current }
        let threads = (bot.threads ?? []).reduce(into: [String: BotThreadSummary]()) { $0[$1.key] = $1 }
        func rank(_ key: String) -> (Int, Int, Int64) {
            let thread = threads[key], conv = conversations[key]
            let waiting = pending.contains(key) || (thread?.pending ?? 0) > 0
            let busy = conv?.busy ?? thread?.busy ?? false
            return (waiting ? 1 : 0, busy ? 1 : 0,
                    max(conv?.updatedAt ?? 0, thread?.activeAt ?? 0, thread?.createdAt ?? 0))
        }
        return bot.allConvKeys.max { rank($0) < rank($1) }
    }
}

struct SidebarEditor: View {
    let fleet: FleetStore
    let scope: SidebarScope
    @Environment(\.dismiss) private var dismiss
    @ViewState private var items: [SidebarNavItemDTO] = []
    @ViewState private var original: [SidebarNavItemDTO] = []
    @ViewState private var moving: String? = nil
    @ViewState private var hovered: String? = nil
    @ViewState private var saving = false
    @ViewState private var errorMessage: String? = nil
    @FocusState private var focus: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack {
                Text("编辑侧边栏").font(.system(size: 17, weight: .semibold))
                Spacer()
                Text(scope.title).foregroundStyle(SidebarPalette.soft).lineLimit(1)
                WorkspaceIcon(.x, "关闭") { dismiss() }
            }
            VStack(spacing: 4) {
                ForEach(items) { item in
                    if let command = SidebarCommand(rawValue: item.id) { row(item, command) }
                }
            }
            if let errorMessage {
                Text("侧边栏保存失败：" + errorMessage).foregroundStyle(.red).fixedSize(horizontal: false, vertical: true)
            }
            Divider()
            HStack {
                Button("恢复默认") { items = SidebarLayoutHelper.navigation([]) }
                Spacer()
                Button("取消") { dismiss() }
                Button(saving ? "保存中…" : "完成", action: save)
                    .keyboardShortcut(.defaultAction).buttonStyle(WorkspaceButtonStyle(primary: true))
            }
        }
        .onAppear {
            original = fleet.navigation(for: scope)
            items = original
            focus = items.first?.id
        }
        .onChange(of: scope.profile.flatMap { fleet.currentUserByServer[$0.id]?.id }) { dismiss() }
        .onChange(of: scope.profile.map { profile in fleet.profiles.contains { $0.id == profile.id } } ?? fleet.isAllServerMode) { _, present in if !present { dismiss() } }
        .disabled(saving).interactiveDismissDisabled(saving || items != original)
        .onExitCommand { if !saving && items == original { dismiss() } }
        .workspaceForm().padding(20).frame(width: 420).background(ChatColor.background)
    }

    private func row(_ item: SidebarNavItemDTO, _ command: SidebarCommand) -> some View {
        HStack(spacing: 8) {
            Toggle(isOn: Binding(get: { item.visible != false }, set: { visible in
                guard let index = items.firstIndex(where: { $0.id == item.id }) else { return }
                items[index] = .init(id: item.id, visible: visible)
            })) {
                HStack(spacing: 12) {
                    Image(systemName: command.icon).frame(width: 17).foregroundStyle(SidebarPalette.soft)
                    Text(command.label)
                    Spacer(minLength: 0)
                    if item.visible == false { Text("更多").font(.callout).foregroundStyle(SidebarPalette.faint) }
                }.padding(.leading, 5).font(.system(size: 14)).frame(height: 44).contentShape(Rectangle())
            }.focused($focus, equals: item.id).accessibilityLabel(command.label)
            SidebarGrip(enabled: !saving, command: command.label, move: { move(item.id, by: $0) },
                        dragging: { moving = $0 ? item.id : nil })
            .frame(width: 36, height: 40)
            .accessibilityLabel("调整\(command.label)顺序").help("拖动排序，也可用上下方向键调整")
            .accessibilityAdjustableAction { direction in move(item.id, by: direction == .increment ? 1 : -1) }
        }
        .padding(.leading, 10).padding(.trailing, 4).frame(height: 44)
        .background(hovered == item.id || moving == item.id ? SidebarPalette.hover : .clear, in: RoundedRectangle(cornerRadius: 8))
        .opacity(moving == item.id ? 0.65 : 1)
        .onHover { inside in if inside { hovered = item.id } else if hovered == item.id { hovered = nil } }
    }

    private func move(_ id: String, by delta: Int) {
        guard !saving, let from = items.firstIndex(where: { $0.id == id }) else { return }
        let to = max(0, min(items.count - 1, from + delta))
        guard to != from else { return }
        items.move(fromOffsets: [from], toOffset: to > from ? to + 1 : to)
    }

    private func save() {
        guard !saving else { return }
        saving = true
        errorMessage = nil
        Task {
            defer { saving = false }
            do {
                try await fleet.saveNavigation(items, in: scope)
                dismiss()
            } catch { errorMessage = error.localizedDescription }
        }
    }
}

private struct SidebarGrip: NSViewRepresentable {
    let enabled: Bool
    let command: String
    let move: (Int) -> Void
    let dragging: (Bool) -> Void

    func makeNSView(context: Context) -> GripView { GripView() }
    func updateNSView(_ view: GripView, context: Context) {
        view.grip = self
        view.setAccessibilityLabel("调整\(command)顺序")
        view.needsDisplay = true
    }

    final class GripView: NSView {
        var grip: SidebarGrip?
        override var acceptsFirstResponder: Bool { grip?.enabled == true }
        override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
        override func becomeFirstResponder() -> Bool { needsDisplay = true; return true }
        override func resignFirstResponder() -> Bool { needsDisplay = true; return true }
        override func resetCursorRects() { addCursorRect(bounds, cursor: .openHand) }
        override func mouseDown(with event: NSEvent) {
            guard acceptsFirstResponder else { return }
            window?.makeFirstResponder(self)
            grip?.dragging(true)
        }
        override func mouseDragged(with event: NSEvent) {
            guard acceptsFirstResponder else { return }
            let y = convert(event.locationInWindow, from: nil).y
            // Recompute the offset from the grip after every move, including a drag back over the original row.
            let distance = isFlipped ? y - bounds.midY : bounds.midY - y
            let rows = Int((distance / 48).rounded())
            if rows != 0 { grip?.move(rows) }
        }
        override func mouseUp(with event: NSEvent) { grip?.dragging(false) }
        override func keyDown(with event: NSEvent) {
            if event.keyCode == 125 || event.keyCode == 126 { grip?.move(event.keyCode == 125 ? 1 : -1) }
            else { super.keyDown(with: event) }
        }
        override func draw(_ dirtyRect: NSRect) {
            let selected = window?.firstResponder === self
            (selected ? NSColor.labelColor : NSColor.secondaryLabelColor).setFill()
            for x in [-3, 3] {
                for y in [-6, 0, 6] {
                    NSBezierPath(ovalIn: NSRect(x: bounds.midX + CGFloat(x) - 1.5, y: bounds.midY + CGFloat(y) - 1.5,
                                                width: 3, height: 3)).fill()
                }
            }
        }
    }
}

/// Private pasteboard type per sidebar. The payload never includes server IDs, paths or titles.
final class SidebarDrag {
    fileprivate let handles = NSHashTable<SidebarRowGrip.Handle>.weakObjects()
    let type = "app.agent-loft.row-" + UUID().uuidString.lowercased()
    var source: (scope: String, id: String)?

    func start(scope: String, id: String) -> NSItemProvider {
        source = (scope, id)
        let provider = NSItemProvider()
        provider.registerDataRepresentation(forTypeIdentifier: type, visibility: .ownProcess) { finish in
            finish(Data(), nil)
            return nil
        }
        return provider
    }

    func drop(scope: String, target: String, siblings: [String], y: CGFloat, height: CGFloat,
              move: (String, String, Bool) -> Void) -> Bool {
        guard accepts(scope: scope, target: target, siblings: siblings), let source else { return false }
        self.source = nil
        move(source.id, target, y > height / 2)
        return true
    }

    func accepts(scope: String, target: String, siblings: [String]) -> Bool {
        guard let source, source.scope == scope, source.id != target else { return false }
        return siblings.contains(source.id) && siblings.contains(target)
    }
}

struct SidebarReorder: ViewModifier {
    let drag: SidebarDrag
    let scope: String
    let id: String
    let ids: [String]
    var showGrip = false
    @ViewState private var hovered = false
    let move: (String, String, Bool) -> Void
    @ViewState private var after: Bool? = nil
    @ViewState private var height: CGFloat = 32

    func body(content: Content) -> some View {
        if ids.count > 1 {
            content.contentShape(Rectangle())
                .onGeometryChange(for: CGFloat.self, of: { $0.size.height }) { height = $0 }
                .onDrag { drag.start(scope: scope, id: id) }
                .onDrop(of: [drag.type], delegate: Destination(drag: drag, scope: scope, id: id, ids: ids,
                                                               height: height, move: move, position: $after))
                .overlay(alignment: .leading) {
                    if showGrip {
                        SidebarRowGrip(row: self, visible: hovered, position: $after)
                            .frame(width: 10).help("拖动排序")
                    }
                }
                .onHover { if showGrip { hovered = $0 } }
                .overlay(alignment: after == true ? .bottom : .top) {
                    if after != nil { Capsule().fill(SidebarPalette.accent).frame(height: 2).allowsHitTesting(false) }
                }
        } else { content }
    }

    private struct Destination: DropDelegate {
        let drag: SidebarDrag
        let scope, id: String
        let ids: [String]
        let height: CGFloat
        let move: (String, String, Bool) -> Void
        @Binding var position: Bool?
        func validateDrop(info: DropInfo) -> Bool {
            drag.accepts(scope: scope, target: id, siblings: ids)
        }
        func dropEntered(info: DropInfo) { position = info.location.y > height / 2 }
        func dropUpdated(info: DropInfo) -> DropProposal? {
            position = info.location.y > height / 2
            return DropProposal(operation: .move)
        }
        func dropExited(info: DropInfo) { position = nil }
        func performDrop(info: DropInfo) -> Bool {
            position = nil
            return drag.drop(scope: scope, target: id, siblings: ids, y: info.location.y, height: height, move: move)
        }
    }
}

/// A dedicated drag target in the leading inset avoids competing with row buttons and context menus.
private struct SidebarRowGrip: NSViewRepresentable {
    let row: SidebarReorder
    let visible: Bool
    @Binding var position: Bool?

    func makeNSView(context: Context) -> Handle { Handle() }
    func updateNSView(_ view: Handle, context: Context) {
        if view.grip?.row.drag !== row.drag {
            view.grip?.row.drag.handles.remove(view)
            row.drag.handles.add(view)
        }
        view.grip = self
        view.identifier = NSUserInterfaceItemIdentifier("SidebarReorderGrip")
        view.needsDisplay = true
    }

    final class Handle: NSView {
        var grip: SidebarRowGrip?
        weak var target: Handle?
        override var isFlipped: Bool { true }
        override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
        override func resetCursorRects() { addCursorRect(bounds, cursor: .openHand) }
        override func draw(_ dirtyRect: NSRect) {
            guard grip?.visible == true else { return }
            NSColor.tertiaryLabelColor.setFill()
            for x in [-2, 2] {
                for y in [-4, 0, 4] {
                    NSBezierPath(ovalIn: NSRect(x: bounds.midX + CGFloat(x) - 1, y: bounds.midY + CGFloat(y) - 1,
                                                width: 2, height: 2)).fill()
                }
            }
        }
        override func mouseDown(with event: NSEvent) {
            guard let row = grip?.row else { return }
            row.drag.source = (row.scope, row.id)
        }
        override func mouseDragged(with event: NSEvent) {
            autoscroll(with: event)
            guard let row = grip?.row else { return }
            let point = event.locationInWindow
            let next = row.drag.handles.allObjects.first { handle in
                guard handle.window === window, let dest = handle.grip?.row,
                      row.drag.accepts(scope: dest.scope, target: dest.id, siblings: dest.ids),
                      let scroll = handle.enclosingScrollView, scroll.bounds.contains(scroll.convert(point, from: nil))
                else { return false }
                let y = handle.convert(point, from: nil).y
                return y >= handle.bounds.minY && y < handle.bounds.maxY
            }
            if next !== target { target?.grip?.position = nil }
            target = next
            if let next { next.grip?.position = next.convert(point, from: nil).y > next.bounds.midY }
        }
        override func mouseUp(with event: NSEvent) {
            defer {
                grip?.row.drag.source = nil
                target?.grip?.position = nil
                target = nil
            }
            guard let target, target.window === window, let row = target.grip?.row else { return }
            _ = row.drag.drop(scope: row.scope, target: row.id, siblings: row.ids,
                              y: target.convert(event.locationInWindow, from: nil).y, height: target.bounds.height,
                              move: row.move)
        }
    }
}
