import AppKit
import SwiftUI

/// Minimal thin overlay scroller with no opaque gutter track, unified across all scroll views in the app.
final class ThinOverlayScroller: NSScroller {
    override class var isCompatibleWithOverlayScrollers: Bool { true }

    override class func scrollerWidth(
        for controlSize: NSControl.ControlSize,
        scrollerStyle: NSScroller.Style
    ) -> CGFloat {
        7
    }

    override func drawKnobSlot(in slotRect: NSRect, highlight flag: Bool) {
        // Intentionally empty: never paint an opaque legacy track gutter.
    }

    override func drawKnob() {
        let knobRect = rect(for: .knob)
        guard knobRect.width > 1, knobRect.height > 1 else { return }
        let isVertical = bounds.height >= bounds.width
        let pill: NSRect
        if isVertical {
            let w: CGFloat = 4.5
            pill = NSRect(
                x: bounds.maxX - w - 1,
                y: knobRect.minY + 2,
                width: w,
                height: max(20, knobRect.height - 4)
            )
        } else {
            let h: CGFloat = 4.5
            pill = NSRect(
                x: knobRect.minX + 2,
                y: bounds.maxY - h - 1,
                width: max(20, knobRect.width - 4),
                height: h
            )
        }
        let radius = min(pill.width, pill.height) / 2
        let path = NSBezierPath(roundedRect: pill, xRadius: radius, yRadius: radius)
        NSColor.secondaryLabelColor.withAlphaComponent(0.38).setFill()
        path.fill()
    }
}

/// Globally styles every `NSScrollView` across all windows to use `ThinOverlayScroller` and `.overlay` mode,
/// overriding macOS legacy track bars even when an external mouse is attached.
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
        if scrollView.scrollerStyle != .overlay {
            scrollView.scrollerStyle = .overlay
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
