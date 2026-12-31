import AppKit
import LoftKit
import SwiftUI

struct WorkspaceIcon: View {
    let glyph: MessageGlyph
    let label: String
    let action: () -> Void
    @ViewState private var hovered = false

    init(_ glyph: MessageGlyph, _ label: String, action: @escaping () -> Void) {
        self.glyph = glyph
        self.label = label
        self.action = action
    }

    var body: some View {
        Button(action: action) {
            glyph.image(18).frame(width: 36, height: 36).contentShape(Circle())
                .foregroundStyle(SidebarPalette.soft).background(hovered ? SidebarPalette.hover : .clear, in: Circle())
        }.buttonStyle(.plain).onHover { hovered = $0 }.help(label).accessibilityLabel(label)
    }
}

struct WorkspaceCaption: View {
    let title: String
    var body: some View {
        Text(title).font(.system(size: 13, weight: .medium)).foregroundStyle(SidebarPalette.soft)
            .fixedSize(horizontal: false, vertical: true)
    }
}

struct WorkspaceGroup<Content: View>: View {
    let title: String
    @ViewBuilder let content: () -> Content
    init(_ title: String, @ViewBuilder content: @escaping () -> Content) {
        self.title = title
        self.content = content
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 7) {
            if !title.isEmpty { WorkspaceCaption(title: title) }
            VStack(alignment: .leading, spacing: 14, content: content)
                .padding(16).frame(maxWidth: .infinity, alignment: .leading)
                .overlay(RoundedRectangle(cornerRadius: 14).strokeBorder(SidebarPalette.border).allowsHitTesting(false))
                .environment(\.inWorkspaceGroup, true)
        }
    }
}

private struct InsideGroup: EnvironmentKey { static let defaultValue = false }
private extension EnvironmentValues {
    var inWorkspaceGroup: Bool {
        get { self[InsideGroup.self] }
        set { self[InsideGroup.self] = newValue }
    }
}

struct WorkspaceField: View {
    let title: String
    @Binding var text: String
    let placeholder: String
    let lines: Int
    let limit: Int
    let autofocus: Bool
    @FocusState private var focused: Bool
    init(_ title: String, text: Binding<String>, placeholder: String = "", lines: Int = 1, limit: Int = 0, autofocus: Bool = false) {
        self.title = title; _text = text; self.placeholder = placeholder; self.lines = lines; self.limit = limit
        self.autofocus = autofocus
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 7) {
            if !title.isEmpty { WorkspaceCaption(title: title) }
            TextField(placeholder, text: $text, axis: lines > 1 ? .vertical : .horizontal)
                .accessibilityLabel(title.isEmpty ? placeholder : title).textFieldStyle(.plain)
                .lineLimit(lines > 1 ? nil : 1).lineSpacing(4).focused($focused)
                .padding(.vertical, lines > 1 ? 10 : 0)
                .frame(minHeight: lines > 1 ? CGFloat(lines) * 21 + 20 : 40, alignment: lines > 1 ? .topLeading : .leading)
                .workspaceInput(focused: focused).onTapGesture { focused = true }
                .onAppear { if autofocus { focused = true } }
                .onChange(of: text) { _, value in
                    if limit > 0 && value.utf16.count > limit {
                        var size = 0
                        text = String(value.prefix { ch in size += ch.utf16.count; return size <= limit })
                    }
                }
        }
    }
}

struct WorkspaceToggle: View {
    let title: String
    @Binding var isOn: Bool
    let detail: String
    @Environment(\.inWorkspaceGroup) private var nested
    init(_ title: String, isOn: Binding<Bool>, detail: String = "") {
        self.title = title; _isOn = isOn; self.detail = detail
    }
    var body: some View {
        Toggle(isOn: $isOn) {
            VStack(alignment: .leading, spacing: 4) {
                Text(title).font(.system(size: 14, weight: .medium))
                if !detail.isEmpty { Text(detail).font(.system(size: 12)).foregroundStyle(SidebarPalette.soft) }
            }.fixedSize(horizontal: false, vertical: true).frame(maxWidth: .infinity, alignment: .leading)
        }.toggleStyle(WorkspaceSwitch()).padding(nested ? 0 : 16)
            .overlay(RoundedRectangle(cornerRadius: 14).strokeBorder(nested ? .clear : SidebarPalette.border).allowsHitTesting(false))
    }
}

private struct WorkspaceSwitch: ToggleStyle {
    @Environment(\.accessibilityReduceMotion) private var reduced
    @Environment(\.isEnabled) private var enabled
    func makeBody(configuration: Configuration) -> some View {
        Button { configuration.isOn.toggle() } label: {
            HStack(spacing: 12) {
                configuration.label
                Capsule().fill(configuration.isOn ? SidebarPalette.text : SidebarPalette.hover)
                    .overlay(Capsule().strokeBorder(configuration.isOn ? .clear : SidebarPalette.faint))
                    .overlay(alignment: configuration.isOn ? .trailing : .leading) {
                        Circle().fill(configuration.isOn ? ChatColor.background : SidebarPalette.soft).frame(width: 15, height: 15).padding(4)
                    }
                    .frame(width: 38, height: 23)
                    .animation(reduced ? nil : .easeOut(duration: 0.14), value: configuration.isOn)
            }.contentShape(Rectangle())
        }.buttonStyle(.plain).opacity(enabled ? 1 : 0.55).accessibilityValue(configuration.isOn ? "开" : "关")
    }
}

struct WorkspaceSave: View {
    let dirty: Bool
    let action: () -> Void
    var body: some View {
        if dirty {
            Button("保存更改", action: action)
                .buttonStyle(WorkspaceButtonStyle(primary: true))
                .keyboardShortcut("s").frame(maxWidth: .infinity, alignment: .trailing)
                .preference(key: SettingsDirty.self, value: true)
        }
    }
}

struct WorkspaceLink: Identifiable {
    let page: WorkspacePage
    let glyph: MessageGlyph
    let summary: String?
    var id: WorkspacePage { page }
    init(_ page: WorkspacePage, _ glyph: MessageGlyph, _ summary: String? = nil) {
        self.page = page; self.glyph = glyph; self.summary = summary
    }
}

struct WorkspaceRows: View {
    let title: String
    let store: WorkspaceSettingsStore
    let links: [WorkspaceLink]
    @FocusState private var focused: WorkspacePage?
    var body: some View {
        VStack(alignment: .leading, spacing: 7) {
            if !title.isEmpty { WorkspaceCaption(title: title) }
            VStack(spacing: 0) {
                ForEach(links) { link in
                    if link.id != links.first?.id { Divider().padding(.leading, 48) }
                    WorkspaceRow(link.page.title(bot: store.isBot), link.glyph, summary: link.summary) {
                        store.go(link.page)
                    }.id(link.id).focused($focused, equals: link.id)
                }
            }.onAppear {
                if let previous = store.returnTo, links.contains(where: { $0.id == previous }) { focused = previous }
            }.clipShape(RoundedRectangle(cornerRadius: 14))
                .overlay(RoundedRectangle(cornerRadius: 14).strokeBorder(SidebarPalette.border).allowsHitTesting(false))
        }
    }
}

struct WorkspaceRow: View {
    let title: String
    let glyph: MessageGlyph
    let summary: String?
    let danger: Bool
    let action: () -> Void
    @ViewState private var hovered = false
    init(_ title: String, _ glyph: MessageGlyph, summary: String? = nil, danger: Bool = false, action: @escaping () -> Void) {
        self.title = title; self.glyph = glyph; self.summary = summary; self.danger = danger; self.action = action
    }
    var body: some View {
        Button(action: action) {
            HStack(spacing: 13) {
                glyph.image(19).foregroundStyle(danger ? Color.red : SidebarPalette.soft)
                VStack(alignment: .leading, spacing: 3) {
                    Text(title).font(.system(size: 14, weight: .medium)).foregroundStyle(danger ? Color.red : SidebarPalette.text)
                    if let summary, !summary.isEmpty {
                        Text(summary).font(.system(size: 12)).foregroundStyle(SidebarPalette.soft)
                            .lineLimit(2).truncationMode(.middle).help(summary)
                    }
                }
                Spacer(minLength: 0)
                if !danger { Image(systemName: "chevron.right").font(.system(size: 11, weight: .medium)).foregroundStyle(SidebarPalette.faint) }
            }.padding(.vertical, 12).padding(.horizontal, 16).frame(minHeight: 50)
                .background(hovered ? ChatColor.soft : danger ? Color.red.opacity(0.055) : ChatColor.background).contentShape(Rectangle())
        }.buttonStyle(.plain).onHover { hovered = $0 }
    }
}
