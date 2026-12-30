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

    private static func gray(_ light: Int, _ dark: Int) -> Color {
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

/// The drag payload contains no paths or user data. Only accept drops from the same sibling list.
struct SidebarReorder: ViewModifier {
    let scope: String
    let id: String
    let ids: [String]
    let move: (String, String, Bool) -> Void
    @ViewState private var targeted = false

    func body(content: Content) -> some View {
        if ids.count > 1, ids.contains(id) {
            content
            .draggable(scope + ":\(id.hashValue)")
            .dropDestination(for: String.self) { values, point in
                guard let value = values.first, value.hasPrefix(scope + ":"),
                      let hash = Int(value.dropFirst(scope.count + 1)),
                      let source = ids.first(where: { $0.hashValue == hash }), source != id else { return false }
                move(source, id, point.y >= 16)
                return true
            } isTargeted: { targeted = $0 }
            .overlay {
                if targeted {
                    RoundedRectangle(cornerRadius: 8).stroke(SidebarPalette.accent, lineWidth: 1)
                        .allowsHitTesting(false)
                }
            }
        } else {
            content
        }
    }
}
