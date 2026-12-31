import SwiftUI

/// Controls shared by the chat drawer, the Bot browser and their modal editors.
extension View {
    func workspaceForm() -> some View {
        font(.system(size: 13)).foregroundStyle(SidebarPalette.text).tint(SidebarPalette.text)
            .buttonStyle(WorkspaceButtonStyle()).toggleStyle(WorkspaceCheckStyle())
    }

    func workspaceInput(focused: Bool = false) -> some View {
        modifier(WorkspaceInputChrome(focused: focused))
    }
}

private struct WorkspaceInputChrome: ViewModifier {
    let focused: Bool
    @ViewState private var hovered = false
    @Environment(\.isEnabled) private var enabled

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: 10, style: .continuous)
        content.font(.system(size: 14))
            .padding(.horizontal, 12).frame(maxWidth: .infinity, minHeight: 40, alignment: .leading)
            .background(ChatColor.soft, in: shape)
            .overlay(shape.strokeBorder(focused ? SidebarPalette.text : hovered && enabled ? SidebarPalette.faint : .clear))
            .contentShape(shape).onHover { hovered = $0 }
    }
}

struct WorkspaceButtonStyle: ButtonStyle {
    var primary = false
    @Environment(\.controlSize) private var size
    @Environment(\.isEnabled) private var enabled
    @ViewState private var hovered = false

    func makeBody(configuration: Configuration) -> some View {
        let small = size == .small || size == .mini
        let inverse = primary && enabled
        let ink = configuration.role == .destructive ? Color.red : SidebarPalette.text
        let fill = inverse ? ink : enabled ? ChatColor.background : ChatColor.soft
        configuration.label
            .font(.system(size: small ? 12 : 13, weight: .medium))
            .foregroundStyle(inverse ? ChatColor.background : enabled ? ink : SidebarPalette.soft)
            .lineLimit(1).padding(.horizontal, small ? 10 : 14)
            .frame(minHeight: small ? 28 : size == .large ? 40 : 34)
            .background(fill, in: Capsule())
            .overlay(Capsule().strokeBorder(inverse ? .clear : SidebarPalette.border))
            .overlay(Capsule().fill((inverse ? ChatColor.background : ink).opacity(configuration.isPressed ? 0.15 : hovered && enabled ? 0.07 : 0)))
            .opacity(enabled ? 1 : 0.5).contentShape(Capsule()).onHover { hovered = $0 }
    }
}

struct WorkspaceSheetActions<Primary: View>: View {
    let cancel: () -> Void
    var busy = false
    @ViewBuilder let primary: () -> Primary

    var body: some View {
        HStack {
            Spacer()
            if busy { ProgressView().controlSize(.small) }
            Button("取消", action: cancel).keyboardShortcut(.cancelAction)
            primary().buttonStyle(WorkspaceButtonStyle(primary: true))
        }.disabled(busy)
    }
}

struct WorkspaceCheckStyle: ToggleStyle {
    @Environment(\.isEnabled) private var enabled
    func makeBody(configuration: Configuration) -> some View {
        Button { configuration.isOn.toggle() } label: {
            HStack(spacing: 7) {
                RoundedRectangle(cornerRadius: 5).fill(configuration.isOn ? SidebarPalette.text : ChatColor.background)
                    .frame(width: 16, height: 16)
                    .overlay(RoundedRectangle(cornerRadius: 5).strokeBorder(configuration.isOn ? .clear : SidebarPalette.faint))
                    .overlay { if configuration.isOn { MessageGlyph.check.image(12).foregroundStyle(ChatColor.background) } }
                configuration.label.font(.system(size: 13)).fixedSize(horizontal: false, vertical: true)
            }.frame(minHeight: 24).contentShape(Rectangle())
        }.buttonStyle(.plain).opacity(enabled ? 1 : 0.5)
            .accessibilityValue(configuration.isOn ? "已选" : "未选")
    }
}

struct WorkspaceSelect<Value: Hashable>: View {
    let label: String
    @Binding var selection: Value
    let options: [(Value, String)]
    var showLabel: Bool
    var disabled: (Value) -> Bool
    @Environment(\.isEnabled) private var enabled

    init(_ label: String, selection: Binding<Value>, options: [(Value, String)], showLabel: Bool = true,
         disabled: @escaping (Value) -> Bool = { _ in false }) {
        self.label = label
        _selection = selection
        self.options = options
        self.showLabel = showLabel
        self.disabled = disabled
    }

    var body: some View {
        let value = options.first { $0.0 == selection }?.1 ?? String(describing: selection)
        VStack(alignment: .leading, spacing: 7) {
            if showLabel { WorkspaceCaption(title: label) }
            Menu {
                ForEach(options, id: \.0) { id, name in
                    Button { selection = id } label: {
                        if selection == id { Label(name, systemImage: "checkmark") }
                        else { Text(name) }
                    }.disabled(disabled(id))
                }
            } label: {
                HStack(spacing: 8) {
                    Text(value).lineLimit(1).truncationMode(.middle)
                    Spacer(minLength: 0)
                    Image(systemName: "chevron.down").font(.system(size: 11, weight: .medium)).foregroundStyle(SidebarPalette.soft)
                }.workspaceInput()
            }.menuStyle(.button).menuIndicator(.hidden).buttonStyle(.plain)
                .accessibilityLabel(label).accessibilityValue(value).help(value).opacity(enabled ? 1 : 0.55)
        }
    }
}

struct WorkspaceSegments<Value: Hashable>: View {
    let title: String
    @Binding var selection: Value
    let options: [(Value, String)]
    @Environment(\.isEnabled) private var enabled

    var body: some View {
        HStack(spacing: 2) {
            ForEach(options, id: \.0) { id, name in
                let selected = selection == id
                Button { selection = id } label: {
                    Text(name).font(.system(size: 13, weight: selected ? .medium : .regular))
                        .foregroundStyle(selected ? SidebarPalette.text : SidebarPalette.soft)
                        .lineLimit(1).frame(maxWidth: .infinity, minHeight: 30)
                        .background(selected ? ChatColor.background : .clear, in: RoundedRectangle(cornerRadius: 8))
                        .contentShape(Rectangle())
                }.buttonStyle(.plain).accessibilityAddTraits(selected ? .isSelected : [])
            }
        }.padding(3).background(ChatColor.soft, in: RoundedRectangle(cornerRadius: 10))
            .opacity(enabled ? 1 : 0.55).accessibilityElement(children: .contain).accessibilityLabel(title)
    }
}

// Quiet hours are wall-clock values, not instants in the Mac's time zone.
struct WorkspaceClock: View {
    let label: String
    @Binding var value: String

    private func component(_ hours: Bool) -> Binding<Int> {
        Binding(get: { Int(hours ? value.prefix(2) : value.suffix(2)) ?? 0 }, set: { number in
            let hh = hours ? number : Int(value.prefix(2)) ?? 0
            let mm = hours ? Int(value.suffix(2)) ?? 0 : number
            value = String(format: "%02d:%02d", hh, mm)
        })
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 7) {
            WorkspaceCaption(title: label)
            WorkspaceTime(label: label, hour: component(true), minute: component(false))
        }
    }
}

struct WorkspaceTime: View {
    let label: String
    @Binding var hour: Int
    @Binding var minute: Int

    var body: some View {
        HStack(spacing: 6) {
            Image(systemName: "clock").foregroundStyle(SidebarPalette.soft)
            component("时", $hour, 24)
            Text(":").foregroundStyle(SidebarPalette.soft)
            component("分", $minute, 60)
        }.workspaceInput().fixedSize()
    }

    private func component(_ unit: String, _ value: Binding<Int>, _ limit: Int) -> some View {
        Menu {
            ForEach(0..<limit, id: \.self) { n in
                Button { value.wrappedValue = n } label: {
                    let name = String(format: "%02d", n)
                    if value.wrappedValue == n { Label(name, systemImage: "checkmark") } else { Text(name) }
                }
            }
        } label: {
            Text(String(format: "%02d", value.wrappedValue)).monospacedDigit().frame(minWidth: 22, minHeight: 32).contentShape(Rectangle())
        }.menuStyle(.button).menuIndicator(.hidden).buttonStyle(.plain)
            .accessibilityLabel(label + unit).accessibilityValue(String(value.wrappedValue))
    }
}

struct WorkspaceEmpty: View {
    let symbol: String
    let label: String
    init(_ symbol: String, _ label: String) { self.symbol = symbol; self.label = label }
    var body: some View {
        VStack(spacing: 9) {
            Image(systemName: symbol).font(.system(size: 20)).foregroundStyle(SidebarPalette.faint)
            Text(label).font(.system(size: 13)).foregroundStyle(SidebarPalette.soft).multilineTextAlignment(.center)
        }.frame(maxWidth: .infinity).padding(.vertical, 12)
    }
}
