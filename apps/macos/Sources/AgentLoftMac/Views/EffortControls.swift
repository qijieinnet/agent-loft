import LoftKit
import SwiftUI

struct EffortControls: View {
    let options: ModelOptions
    let openingEffort: String?
    let apply: (ModelUpdate) -> Void
    @GestureState private var drag: CGFloat? = nil
    @ViewState private var hover: MessageGlyph? = nil
    @Environment(\.accessibilityReduceMotion) private var reduced

    private var levels: [String] { options.levels }
    private var last: Int { levels.count - 1 }
    private var index: Int { options.effort.flatMap(levels.firstIndex) ?? 0 }
    private var value: String? {
        if let drag { return levels[Int(drag.rounded())] }
        return options.effort
    }

    var body: some View {
        let reset = options.fallback ?? openingEffort.flatMap { levels.contains($0) ? $0 : nil }
        VStack(spacing: 2) {
            HStack(spacing: 4) {
                if options.current, let model = options.selected, let fast = model.fastMode {
                    let speed = fast.description?.firstMatch(of: #/([0-9]+(?:\.[0-9]+)?)\s*[x×X]/#)?.1
                    let label = speed.map { "快速模式（\($0) 倍速度，用量更多）" } ?? "快速模式（用量更多）"
                    icon(options.fast ? .fast : .bolt, help: label, enabled: true) {
                        apply(.fast(options.fast ? "" : model.id))
                    }.accessibilityLabel("快速模式").accessibilityValue(options.fast ? "开" : "关")
                }
                Text(levels.isEmpty ? "快速模式" : "思考程度").foregroundStyle(SidebarPalette.soft).font(.system(size: 12))
                Spacer()
                if let reset {
                    icon(.undo, help: options.fallback == nil ? "还原打开时的思考程度" : "恢复默认思考程度",
                         enabled: reset != value) { select(reset) }
                }
                if !levels.isEmpty {
                    Text(value.map(ChatModelFormatter.effortLabel) ?? "默认")
                        .font(.system(size: 12.5, weight: .semibold)).foregroundStyle(SidebarPalette.text)
                }
            }
            if !levels.isEmpty { slider }
        }.padding(.horizontal, 7).padding(.top, 8).padding(.bottom, 3)
    }

    private func icon(_ glyph: MessageGlyph, help: String, enabled: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            glyph.image(14).foregroundStyle(glyph == .fast || hover == glyph ? SidebarPalette.text : SidebarPalette.faint)
                .frame(width: 24, height: 24).contentShape(Rectangle())
                .background(hover == glyph && enabled ? SidebarPalette.hover : .clear, in: RoundedRectangle(cornerRadius: 7))
        }.buttonStyle(.plain).disabled(!enabled).opacity(enabled ? 1 : 0.35).help(help).accessibilityLabel(help)
            .onHover { inside in if inside { hover = glyph } else if hover == glyph { hover = nil } }
    }

    private func select(_ level: String) {
        if options.current {
            if level != options.effort { apply(.effort(level)) }
        } else if let model = options.selected { apply(options.switching(to: model, effort: level)) }
    }

    private var slider: some View {
        GeometryReader { geo in
            let lane = max(1, geo.size.width - 26)
            let step = lane / CGFloat(max(1, last))
            let position = drag ?? CGFloat(index)
            let handle = 13 + position * step
            ZStack(alignment: .leading) {
                ZStack(alignment: .leading) {
                    SidebarPalette.text.opacity(0.1)
                    SidebarPalette.text.frame(width: handle)
                }.frame(height: 24).clipShape(Capsule())
                    .overlay(Capsule().strokeBorder(SidebarPalette.text.opacity(0.06)))
                ForEach(levels.indices, id: \.self) { i in
                    Circle().fill(CGFloat(i) < position ? ChatColor.background.opacity(0.55) : SidebarPalette.text.opacity(0.24))
                        .frame(width: 4, height: 4).offset(x: 11 + CGFloat(i) * step)
                }
                Circle().fill(ChatColor.input).frame(width: 27, height: 27)
                    .overlay(Circle().strokeBorder(SidebarPalette.text.opacity(0.22)))
                    .shadow(color: .black.opacity(0.13), radius: 1.5, y: 1).offset(x: handle - 13.5)
            }.frame(height: 36).contentShape(Rectangle())
                .animation(reduced || drag != nil ? nil : .easeOut(duration: 0.15), value: position)
                .gesture(DragGesture(minimumDistance: 0)
                    .updating($drag) { gesture, state, _ in state = positionFor(gesture, step: step) }
                    .onEnded { gesture in select(levels[Int(positionFor(gesture, step: step).rounded())]) })
        }.frame(height: 36).disabled(last < 1).focusable()
            .accessibilityElement(children: .ignore).accessibilityLabel("思考程度")
            .accessibilityValue(value.map(ChatModelFormatter.effortLabel) ?? "默认")
            .accessibilityAdjustableAction { dir in select(levels[min(last, max(0, index + (dir == .increment ? 1 : -1)))]) }
            .onKeyPress(keys: [.upArrow, .rightArrow, .downArrow, .leftArrow, .home, .end]) { key in
                let next = key.key == .home ? 0 : key.key == .end ? last : index + ([.upArrow, .rightArrow].contains(key.key) ? 1 : -1)
                select(levels[min(last, max(0, next))]); return .handled
            }
    }

    private func positionFor(_ event: DragGesture.Value, step: CGFloat) -> CGFloat {
        let offset = event.startLocation.x - 13 - CGFloat(index) * step
        return min(CGFloat(last), max(0, (event.location.x - 13 - (abs(offset) < 13 ? offset : 0)) / step))
    }
}
