import AppKit
import SwiftUI

@MainActor @Observable
final class SidebarMenuState {
    enum Menu { case servers, more, remote }
    private(set) var menu: Menu?
    var cursor: Int?
    private(set) var pinned = false
    private var overTrigger = false
    private var overMenu = false
    @ObservationIgnored private var timer: Task<Void, Never>?

    func close() {
        timer?.cancel()
        overTrigger = false
        overMenu = false
        menu = nil
        pinned = false
        cursor = nil
    }

    func open(_ target: Menu, keyboard: Bool = false) {
        timer?.cancel()
        menu = target
        pinned = true
        cursor = keyboard ? 0 : nil
    }

    func toggle(_ target: Menu) {
        if menu == target && pinned { close() } else { open(target) }
    }

    func hover(_ entering: Bool, panel: Bool = false) {
        if panel { overMenu = entering } else { overTrigger = entering }
        timer?.cancel()
        let inside = overTrigger || overMenu
        guard !pinned, inside != (menu == .more) else { return }
        timer = Task { @MainActor [weak self] in
            do { try await Task.sleep(for: .milliseconds(200)) } catch { return }
            self?.menu = inside ? .more : nil
            self?.cursor = nil
        }
    }
}

struct SidebarMenuItem: Identifiable {
    enum Action: Hashable {
        case server(String?), manage, command(SidebarCommand), edit, terminal(String), desktop(String)
    }
    let id: Action
    let title: String
    var icon: String? = nil
    var selected = false
    var live = false
    var activity = SidebarActivity()
    var down = false
    var separator = false
    var disabled = false

    var help: String {
        var parts = [title]
        if activity.busy > 0 { parts.append("\(activity.busy) 个对话正在运行") }
        if activity.pending > 0 { parts.append("\(activity.pending) 项等你处理") }
        if live { parts.append("在后台连着") }
        return parts.joined(separator: " · ")
    }
}

struct SidebarBadge: View {
    let count: Int
    var body: some View {
        Text(String(count)).font(.system(size: 11, weight: .semibold).monospacedDigit())
            .foregroundStyle(.white).padding(.horizontal, 5).frame(minWidth: 18, minHeight: 18)
            .background(Color(red: 0.85, green: 0.247, blue: 0.247), in: Capsule())
            .fixedSize().accessibilityLabel("\(count) 项待处理")
    }
}

struct SidebarLiveDot: View {
    var body: some View {
        Circle().fill(Color(red: 0.102, green: 0.616, blue: 0.333)).frame(width: 7, height: 7)
            .accessibilityLabel("远程控制在后台连着").help("远程控制在后台连着")
    }
}

private struct SidebarMenuContent: View {
    let anchor: SidebarMenuAnchor
    @ViewState private var hovered: SidebarMenuItem.Action? = nil
    @Environment(\.accessibilityReduceMotion) private var reduced

    var body: some View {
        let state = anchor.state
        ScrollViewReader { scroll in
            ScrollView {
                VStack(spacing: 0) {
                    ForEach(Array(anchor.items.enumerated()), id: \.element.id) { i, item in
                        if item.separator { Rectangle().fill(SidebarPalette.border).frame(height: 1).padding(.vertical, 4) }
                        let active = item.selected && anchor.menu != .servers
                        Button { anchor.choose(item.id) } label: {
                            HStack(spacing: 10) {
                                if let icon = item.icon { Image(systemName: icon).frame(width: 16) }
                                if item.activity.busy > 0 && !reduced { ShimmerText(text: item.title) }
                                else { Text(item.title).underline(item.activity.busy > 0, pattern: .dot) }
                                Spacer(minLength: 0)
                                if item.activity.pending > 0 { SidebarBadge(count: item.activity.pending) }
                                else if item.down { Text("没连上").font(.system(size: 12)).foregroundStyle(SidebarPalette.faint).fixedSize() }
                                if item.live { SidebarLiveDot() }
                            }
                            .font(.system(size: 14, weight: item.selected && !active ? .semibold : .regular))
                            .lineLimit(1).foregroundStyle(item.id == .manage ? SidebarPalette.soft : SidebarPalette.text)
                            .padding(.horizontal, anchor.menu == .servers ? 10 : 12).frame(height: anchor.rowHeight)
                            .background(active || (state.cursor.map { $0 == i } ?? (hovered == item.id)) ? SidebarPalette.hover : .clear,
                                        in: RoundedRectangle(cornerRadius: 8))
                            .contentShape(Rectangle())
                        }.buttonStyle(.plain).disabled(item.disabled).id(i)
                            .onHover { inside in
                                if inside { hovered = item.id; state.cursor = nil }
                                else if hovered == item.id { hovered = nil }
                            }
                            .accessibilityLabel(item.title).accessibilityAddTraits(item.selected ? .isSelected : [])
                            .help(item.help)
                    }
                }
            }
            .scrollBounceBehavior(.basedOnSize)
            .onChange(of: state.cursor) { _, index in if let index { scroll.scrollTo(index) } }
            .onAppear { if let index = state.cursor ?? anchor.items.firstIndex(where: \.selected) { scroll.scrollTo(index) } }
        }
        .padding(6).background(ChatColor.background, in: RoundedRectangle(cornerRadius: 12))
        .overlay { RoundedRectangle(cornerRadius: 12).strokeBorder(SidebarPalette.border) }
        .contentShape(Rectangle()).onHover { if anchor.menu == .more { state.hover($0, panel: true) } }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(anchor.menu == .servers ? "切换服务器" : anchor.menu == .more ? "更多菜单" : "远程控制")
    }
}

/// A nonactivating child panel can cross the split-view divider without taking focus from the composer on hover.
struct SidebarMenuAnchor: NSViewRepresentable {
    let state: SidebarMenuState
    let menu: SidebarMenuState.Menu
    let items: [SidebarMenuItem]
    let choose: (SidebarMenuItem.Action) -> Void
    let restoreFocus: () -> Void
    var rowHeight: CGFloat { menu == .servers ? 34 : 36 }

    func makeNSView(context: Context) -> AnchorView { AnchorView() }
    func updateNSView(_ view: AnchorView, context: Context) { view.update(self) }
    static func dismantleNSView(_ view: AnchorView, coordinator: ()) { view.dismiss() }

    final class AnchorView: NSView {
        private var anchor: SidebarMenuAnchor?
        private var panel: NSPanel?
        private var monitor: Any?
        override func hitTest(_ point: NSPoint) -> NSView? { nil }
        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            if window == nil { dismiss() } else if let anchor { update(anchor) }
        }
        override func viewDidChangeEffectiveAppearance() {
            super.viewDidChangeEffectiveAppearance()
            panel?.appearance = effectiveAppearance
        }
        override func layout() { super.layout(); position() }
        override func setFrameOrigin(_ newOrigin: NSPoint) { super.setFrameOrigin(newOrigin); position() }

        func update(_ anchor: SidebarMenuAnchor) {
            self.anchor = anchor
            guard let window, !anchor.items.isEmpty else { return }
            if let host = panel?.contentView as? NSHostingView<SidebarMenuContent> {
                host.rootView = SidebarMenuContent(anchor: anchor)
                position()
                return
            }
            let child = NSPanel(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
            child.isReleasedWhenClosed = false
            child.hidesOnDeactivate = false
            child.becomesKeyOnlyIfNeeded = true
            child.isOpaque = false
            child.backgroundColor = .clear
            child.hasShadow = true
            child.isMovable = false
            child.appearance = window.effectiveAppearance
            let host = NSHostingView(rootView: SidebarMenuContent(anchor: anchor))
            host.sizingOptions = []
            child.contentView = host
            panel = child
            position()
            window.addChildWindow(child, ordered: .above)
            child.orderFront(nil)
            monitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown, .otherMouseDown, .keyDown]) { [weak self] event in
                self?.handle(event) == true ? nil : event
            }
            NotificationCenter.default.addObserver(self, selector: #selector(closeMenu), name: NSWindow.didResignKeyNotification, object: window)
            NotificationCenter.default.addObserver(self, selector: #selector(position), name: NSWindow.didResizeNotification, object: window)
        }

        @objc private func position() {
            guard let panel, let anchor, let window, let root = window.contentView else { return }
            let bounds = window.convertToScreen(root.convert(root.bounds, to: nil).intersection(window.contentLayoutRect)).insetBy(dx: 8, dy: 8)
            guard bounds.width > 0, bounds.height > 0 else { return }
            let rect = window.convertToScreen(convert(self.bounds, to: nil))
            let width = min(bounds.width, anchor.menu == .servers ? 234 : 202)
            let separators = anchor.items.count(where: \.separator)
            let height = min(bounds.height, 12 + CGFloat(separators) * 9 + CGFloat(anchor.items.count) * anchor.rowHeight)
            let beside = anchor.menu != .servers && rect.maxX + 8 + width <= bounds.maxX
            let x = beside ? rect.maxX + 8 : rect.minX
            let top = beside ? rect.maxY : rect.minY - 6
            let frame = NSRect(x: min(max(bounds.minX, x), bounds.maxX - width),
                               y: min(max(bounds.minY, top - height), bounds.maxY - height), width: width, height: height)
            if frame != panel.frame { panel.setFrame(frame, display: true) }
        }

        private func handle(_ event: NSEvent) -> Bool {
            guard let anchor, anchor.state.menu == anchor.menu, let window, let panel else { return false }
            if event.type != .keyDown {
                if event.window !== panel && (event.window !== window || !bounds.contains(convert(event.locationInWindow, from: nil))) {
                    closeMenu()
                }
                return false
            }
            guard event.window === window || event.window === panel else { return false }
            let state = anchor.state
            if event.keyCode == 53 {
                let restore = state.pinned
                closeMenu()
                if restore { anchor.restoreFocus() }
                return true
            }
            guard state.pinned, event.modifierFlags.intersection([.command, .control, .option]).isEmpty else { return false }
            let indices = anchor.items.indices.filter { !anchor.items[$0].disabled }
            guard !indices.isEmpty else { closeMenu(); return false }
            let current = state.cursor.flatMap { indices.firstIndex(of: $0) }
            switch event.keyCode {
            case 115: state.cursor = indices.first
            case 119: state.cursor = indices.last
            case 125: state.cursor = indices[((current ?? -1) + 1) % indices.count]
            case 126: state.cursor = indices[((current ?? 0) + indices.count - 1) % indices.count]
            case 36, 76, 49:
                if let current { anchor.choose(anchor.items[indices[current]].id) }
                else { state.cursor = indices.first }
            default: closeMenu(); return false
            }
            return true
        }

        @objc private func closeMenu() {
            guard let anchor, anchor.menu == anchor.state.menu else { return }
            anchor.state.close()
        }
        func dismiss() {
            if let monitor { NSEvent.removeMonitor(monitor); self.monitor = nil }
            NotificationCenter.default.removeObserver(self)
            if let panel {
                panel.parent?.removeChildWindow(panel)
                panel.orderOut(nil)
                panel.contentView = nil
                self.panel = nil
            }
            anchor = nil
        }
    }
}
