import AppKit
import SwiftUI

/// Match Web's 8 pt transparent track and 4 pt thumb. AppKit owns the hit area and dragging.
final class ThinOverlayScroller: NSScroller {
    override class var isCompatibleWithOverlayScrollers: Bool { true }

    override class func scrollerWidth(
        for controlSize: NSControl.ControlSize,
        scrollerStyle: NSScroller.Style
    ) -> CGFloat {
        8
    }

    private var hovered = false
    private var tracking: NSTrackingArea?

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let tracking { removeTrackingArea(tracking) }
        let area = NSTrackingArea(rect: .zero, options: [.inVisibleRect, .mouseEnteredAndExited, .activeInKeyWindow], owner: self)
        addTrackingArea(area)
        tracking = area
    }

    override func mouseEntered(with event: NSEvent) { hovered = true; needsDisplay = true }
    override func mouseExited(with event: NSEvent) { hovered = false; needsDisplay = true }

    override func drawKnobSlot(in slotRect: NSRect, highlight flag: Bool) {
        // Intentionally empty: never paint an opaque legacy track gutter.
    }

    override func drawKnob() {
        let knobRect = rect(for: .knob)
        guard knobRect.width > 1, knobRect.height > 1 else { return }
        let isVertical = bounds.height >= bounds.width
        let pill = isVertical
            ? NSRect(x: bounds.midX - 2, y: knobRect.minY + 2, width: 4, height: max(1, knobRect.height - 4))
            : NSRect(x: knobRect.minX + 2, y: bounds.midY - 2, width: max(1, knobRect.width - 4), height: 4)
        let path = NSBezierPath(roundedRect: pill, xRadius: 2, yRadius: 2)
        NSColor(SidebarPalette.faint).withAlphaComponent(hovered ? 0.55 : 0.32).setFill()
        path.fill()
    }
}

/// AppKit's overlay scrollers fade even when autohidesScrollers is false. Use a thin regular
/// scroller that hides only when everything fits. The auto-sizing text editor needs a fixed clip width.
@MainActor
final class AppScrollbarCoordinator {
    static let shared = AppScrollbarCoordinator()
    private var installed = false
    private var observers: [NSObjectProtocol] = []

    func install() {
        guard !installed else { return }
        installed = true
        let nc = NotificationCenter.default
        observers.append(
            nc.addObserver(forName: NSScrollView.willStartLiveScrollNotification, object: nil, queue: .main) { [weak self] note in
                guard let scrollView = note.object as? NSScrollView else { return }
                MainActor.assumeIsolated { self?.style(scrollView) }
            }
        )
        observers.append(
            nc.addObserver(forName: NSScroller.preferredScrollerStyleDidChangeNotification, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.applyToAllWindows() }
            }
        )
        observers.append(
            nc.addObserver(forName: NSWindow.didBecomeKeyNotification, object: nil, queue: .main) { [weak self] note in
                guard let window = note.object as? NSWindow else { return }
                MainActor.assumeIsolated { self?.apply(in: window) }
            }
        )
        applyToAllWindows()
    }

    func applyToAllWindows() {
        for window in NSApp.windows {
            apply(in: window)
        }
    }

    func apply(in window: NSWindow) {
        guard let root = window.contentView else { return }
        apply(in: root)
    }

    func apply(in view: NSView) {
        if let scrollView = view as? NSScrollView {
            style(scrollView)
        }
        for child in view.subviews {
            apply(in: child)
        }
    }

    func style(_ scrollView: NSScrollView) {
        guard !(scrollView is EditorScrollView), scrollView.hasVerticalScroller || scrollView.hasHorizontalScroller else { return }
        if scrollView.scrollerStyle != .legacy {
            scrollView.scrollerStyle = .legacy
        }
        if !scrollView.autohidesScrollers {
            scrollView.autohidesScrollers = true
        }
        if scrollView.hasVerticalScroller, !(scrollView.verticalScroller is ThinOverlayScroller) {
            let scroller = ThinOverlayScroller()
            scroller.controlSize = .small
            scrollView.verticalScroller = scroller
        }
        if scrollView.hasHorizontalScroller, !(scrollView.horizontalScroller is ThinOverlayScroller) {
            let scroller = ThinOverlayScroller()
            scroller.controlSize = .small
            scrollView.horizontalScroller = scroller
        }
    }
}

private struct ScrollbarStyleBridge: NSViewRepresentable {
    func makeNSView(context: Context) -> ProbeView { ProbeView() }
    func updateNSView(_ nsView: ProbeView, context: Context) {
        if !nsView.hasAppliedInWindow {
            nsView.scheduleApply()
        }
    }

    final class ProbeView: NSView {
        private var pending = false
        private(set) var hasAppliedInWindow = false

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            hasAppliedInWindow = false
            scheduleApply()
        }

        override func viewDidMoveToSuperview() {
            super.viewDidMoveToSuperview()
            scheduleApply()
        }

        func scheduleApply() {
            guard !pending else { return }
            pending = true
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                self.pending = false
                AppScrollbarCoordinator.shared.install()
                if let window = self.window {
                    self.hasAppliedInWindow = true
                    AppScrollbarCoordinator.shared.apply(in: window)
                } else if let root = self.superview {
                    AppScrollbarCoordinator.shared.apply(in: root)
                }
            }
        }
    }
}

extension View {
    func loftScrollbars() -> some View {
        background(ScrollbarStyleBridge().frame(width: 0, height: 0).allowsHitTesting(false))
    }
}
