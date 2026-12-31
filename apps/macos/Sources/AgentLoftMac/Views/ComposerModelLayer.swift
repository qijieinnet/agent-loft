import LoftKit
import SwiftUI

private struct ModelPickerPresented: EnvironmentKey {
    static let defaultValue = Binding.constant(false)
}

extension EnvironmentValues {
    var modelPickerPresented: Binding<Bool> {
        get { self[ModelPickerPresented.self] }
        set { self[ModelPickerPresented.self] = newValue }
    }
}

private struct ModelAnchor: PreferenceKey {
    static var defaultValue: Anchor<CGRect>? { nil }
    static func reduce(value: inout Anchor<CGRect>?, nextValue: () -> Anchor<CGRect>?) {
        if let next = nextValue() { value = next }
    }
}

/// Keep the picker in the chat's coordinate space, above the input even as the draft grows.
struct ComposerModelLayer: ViewModifier {
    let target: ChatTarget
    let fleet: FleetStore
    @ViewState private var presented = false
    @Environment(\.accessibilityReduceMotion) private var reduced

    func body(content: Content) -> some View {
        content.environment(\.modelPickerPresented, $presented)
            .overlayPreferenceValue(ModelAnchor.self) { anchor in
                if let anchor, presented {
                    GeometryReader { proxy in
                        let rect = proxy[anchor]
                        let width = min(292, max(0, proxy.size.width - 24))
                        let bottom = max(0, rect.minY - 6)
                        let left = max(8, min(rect.maxX - width, proxy.size.width - width - 8))
                        let selection = ComposerSelection(target: target, fleet: fleet)
                        Button { presented = false } label: {
                            Color.clear.frame(width: proxy.size.width, height: proxy.size.height).contentShape(Rectangle())
                        }.buttonStyle(.plain).focusable(false).accessibilityLabel("关闭模型选择器")
                        ComposerModelPicker(selection: selection, fleet: fleet, width: width, availableHeight: bottom - 10)
                            .id(selection.key)
                            .onExitCommand { presented = false }
                            .frame(width: width, height: bottom, alignment: .bottom)
                            .offset(x: left)
                    }.transition(.asymmetric(insertion: reduced ? .identity : .opacity.combined(with: .offset(y: 3)), removal: .identity))
                }
            }
            .animation(reduced ? nil : .easeOut(duration: 0.14), value: presented)
            .onChange(of: target.bucket) { presented = false }
            .onChange(of: target.channel?.archivedAt) { presented = false }
    }
}

struct ComposerModelButton: View {
    let selection: ComposerSelection
    let fleet: FleetStore
    @Binding var expanded: Bool
    @ViewState private var hovered = false
    @Environment(\.accessibilityReduceMotion) private var reduced

    var body: some View {
        let active = selection.active
        let catalog = selection.catalog(active.agent, fleet: fleet)
        let options = ModelOptions(catalog, active: active, expertEffort: selection.expertEffort)
        let model = ChatModelFormatter.displayModelName(agent: active.agent, id: active.model,
            models: catalog.models, defaultModel: catalog.defaults?.model,
            fallbackLabel: selection.bot != nil ? catalog.label : "选择模型")
        let effort = selection.bot == nil ? options.effort : active.effort
        let pinned = selection.preferred?.botId == selection.bot?.botId && selection.preferred != nil
        return Button { expanded.toggle() } label: {
            HStack(spacing: 5) {
                if let member = selection.bot {
                    ComposerStackedAvatar(member: member, agent: active.agent).fixedSize()
                    if pinned {
                        Text("@" + member.name).lineLimit(1).fontWeight(.medium).layoutPriority(1)
                    }
                } else {
                    EngineBrandIcon(agent: active.agent, size: 14)
                    if options.fast { MessageGlyph.fast.image(13).accessibilityLabel("快速模式已开启") }
                }
                Text(model).lineLimit(1).truncationMode(.tail)
                if let effort, !effort.isEmpty {
                    Text(ChatModelFormatter.effortLabel(effort)).lineLimit(1).fixedSize().foregroundStyle(SidebarPalette.soft)
                }
            }
            .font(.system(size: 13.5)).foregroundStyle(SidebarPalette.text)
            .padding(.horizontal, 10).frame(height: 32)
            .background((expanded || hovered) ? SidebarPalette.hover : Color.clear, in: Capsule())
            .contentShape(Capsule())
            .animation(reduced ? nil : .easeInOut(duration: 0.14), value: expanded || hovered)
        }
        .buttonStyle(.plain)
        .onHover { hovered = $0 }
        .help(selection.bot.map { "\($0.name) · \(catalog.label) · \(model)" } ?? "切换引擎、模型和思考程度")
        .accessibilityLabel(selection.bot.map { "切换 \($0.name) 的引擎与模型" } ?? "切换引擎、模型和思考程度")
        .accessibilityValue(model)
        .anchorPreference(key: ModelAnchor.self, value: .bounds) { $0 }
        .frame(maxWidth: 280, alignment: .trailing).fixedSize(horizontal: true, vertical: false)
    }
}
