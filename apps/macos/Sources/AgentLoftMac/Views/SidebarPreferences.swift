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
    static let accent = Color(red: 0.145, green: 0.388, blue: 0.922)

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
    let profile: ServerProfile
    @Environment(\.dismiss) private var dismiss
    @ViewState private var items: [SidebarNavItemDTO] = []
    @ViewState private var drag = SidebarDrag()
    @ViewState private var saving = false
    @ViewState private var errorMessage: String? = nil

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("编辑侧边栏").font(.headline)
                Spacer()
                Text(profile.name).foregroundStyle(.secondary)
            }
            ForEach(Array(items.enumerated()), id: \.element.id) { index, item in
                if let command = SidebarCommand(rawValue: item.id) {
                    HStack(spacing: 10) {
                        Image(systemName: "line.3.horizontal").foregroundStyle(.tertiary).help("拖动排序")
                        Image(systemName: command.icon).frame(width: 18)
                        Text(command.label)
                        Spacer()
                        Button { items.swapAt(index, index - 1) } label: {
                            Image(systemName: "chevron.up")
                        }.disabled(index == 0).help("上移")
                        Button { items.swapAt(index, index + 1) } label: {
                            Image(systemName: "chevron.down")
                        }.disabled(index + 1 == items.count).help("下移")
                        Toggle(command.label, isOn: Binding(get: { item.visible != false }, set: { shown in
                            items[index] = .init(id: item.id, visible: shown)
                        })).labelsHidden().toggleStyle(.switch).controlSize(.small)
                    }
                    .buttonStyle(.borderless)
                    .frame(height: 28)
                    .modifier(SidebarReorder(drag: drag, scope: "nav", id: item.id, ids: items.map(\.id)) { from, to, after in
                        guard let i = items.firstIndex(where: { $0.id == from }),
                              let j = items.firstIndex(where: { $0.id == to }) else { return }
                        items.move(fromOffsets: [i], toOffset: j + (after ? 1 : 0))
                    })
                }
            }
            if let errorMessage { Text(errorMessage).foregroundStyle(.red) }
            Divider()
            HStack {
                Button("恢复默认") { items = SidebarLayoutHelper.navigation([]) }
                Spacer()
                Button("取消") { dismiss() }.keyboardShortcut(.cancelAction)
                Button("保存") {
                    saving = true
                    Task {
                        defer { saving = false }
                        do {
                            try await fleet.saveSidebarNavigation(items, for: profile.id)
                            dismiss()
                        } catch { errorMessage = error.localizedDescription }
                    }
                }.keyboardShortcut(.defaultAction)
            }
        }
        .onAppear { items = SidebarLayoutHelper.navigation(fleet.sidebarNavByServer[profile.id] ?? []) }
        .disabled(saving)
        .interactiveDismissDisabled(saving)
        .padding(20)
        .frame(width: 340)
    }
}

/// Private pasteboard type per sidebar. The payload never includes server IDs, paths or titles.
final class SidebarDrag {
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
