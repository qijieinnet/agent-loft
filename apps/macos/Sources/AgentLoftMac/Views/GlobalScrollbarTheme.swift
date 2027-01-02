import AppKit
import SwiftUI

/// Overlay scroller with a completely transparent track (no gutter, border, or shadow)
/// that stays hidden by default and appears when the pointer hovers its scroll region
/// or while actively scrolling / dragging the thumb.
final class HoverTransparentScroller: NSScroller {
    override class var isCompatibleWithOverlayScrollers: Bool { true }

    private var tracking: NSTrackingArea?
    private var scrollerHovered = false
    private var trackingKnob = false
    private var settingOwnAlpha = false

    var regionHovered = false {
        didSet {
            guard oldValue != regionHovered else { return }
            syncVisibility(animated: true)
        }
    }

    var liveScrolling = false {
        didSet {
            guard oldValue != liveScrolling else { return }
            syncVisibility(animated: !liveScrolling)
        }
    }

    var shouldDisplayKnob: Bool {
        guard knobProportion > 0, knobProportion < 0.999 else { return false }
        return regionHovered || liveScrolling || trackingKnob || scrollerHovered
    }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        configureAppearance()
    }

    required init?(coder: NSCoder) {
        super.init(coder: coder)
        configureAppearance()
    }

    private func configureAppearance() {
        wantsLayer = true
        layer?.backgroundColor = nil
        layer?.borderWidth = 0
        layer?.shadowOpacity = 0
        setOwnAlpha(0, animated: false)
    }

    override var alphaValue: CGFloat {
        get { super.alphaValue }
        set {
            let target: CGFloat = settingOwnAlpha ? newValue : (shouldDisplayKnob ? 1 : 0)
            if abs(super.alphaValue - target) > 0.001 {
                super.alphaValue = target
            }
        }
    }

    override var knobProportion: CGFloat {
        get { super.knobProportion }
        set {
            super.knobProportion = newValue
            let target: CGFloat = shouldDisplayKnob ? 1 : 0
            if abs(super.alphaValue - target) > 0.001 {
                settingOwnAlpha = true
                super.alphaValue = target
                settingOwnAlpha = false
            }
            needsDisplay = true
        }
    }

    override var doubleValue: Double {
        get { super.doubleValue }
        set {
            super.doubleValue = newValue
            needsDisplay = true
        }
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        layer?.backgroundColor = nil
        layer?.shadowOpacity = 0
        syncVisibility(animated: false)
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let tracking { removeTrackingArea(tracking) }
        let area = NSTrackingArea(
            rect: .zero,
            options: [.inVisibleRect, .mouseEnteredAndExited, .activeInKeyWindow],
            owner: self
        )
        addTrackingArea(area)
        tracking = area
    }

    override func hitTest(_ point: NSPoint) -> NSView? {
        guard shouldDisplayKnob else { return nil }
        return super.hitTest(point)
    }

    override func mouseEntered(with event: NSEvent) {
        scrollerHovered = true
        syncVisibility(animated: false)
        needsDisplay = true
    }

    override func mouseExited(with event: NSEvent) {
        scrollerHovered = false
        syncVisibility(animated: true)
        needsDisplay = true
    }

    override func mouseDown(with event: NSEvent) {
        trackingKnob = true
        syncVisibility(animated: false)
        needsDisplay = true
        super.mouseDown(with: event)
        trackingKnob = false
        syncVisibility(animated: true)
        needsDisplay = true
    }

    override func drawKnobSlot(in slotRect: NSRect, highlight flag: Bool) {
        // Intentionally empty: keep scrollbar track 100% transparent with no shadow or gutter.
    }

    override func draw(_ dirtyRect: NSRect) {
        layer?.backgroundColor = nil
        layer?.shadowOpacity = 0
        guard shouldDisplayKnob else { return }
        drawKnob()
    }

    override func drawKnob() {
        let knobRect = rect(for: .knob)
        guard knobRect.width > 1, knobRect.height > 1 else { return }
        let isVertical = bounds.height >= bounds.width
        let thickness: CGFloat = (scrollerHovered || trackingKnob) ? 5.5 : 4.0
        let inset: CGFloat = 2.0
        let pill: NSRect
        if isVertical {
            let x = bounds.maxX - thickness - inset
            let y = knobRect.minY + inset
            let h = max(12, knobRect.height - inset * 2)
            pill = NSRect(x: x, y: y, width: thickness, height: min(h, max(1, bounds.height - inset * 2)))
        } else {
            let x = knobRect.minX + inset
            let y = bounds.maxY - thickness - inset
            let w = max(12, knobRect.width - inset * 2)
            pill = NSRect(x: x, y: y, width: min(w, max(1, bounds.width - inset * 2)), height: thickness)
        }
        let radius = thickness / 2
        let path = NSBezierPath(roundedRect: pill, xRadius: radius, yRadius: radius)
        let alpha: CGFloat = (scrollerHovered || trackingKnob) ? 0.56 : 0.34
        NSColor(SidebarPalette.faint).withAlphaComponent(alpha).setFill()
        path.fill()
    }

    func syncVisibility(animated: Bool) {
        let target: CGFloat = shouldDisplayKnob ? 1 : 0
        setOwnAlpha(target, animated: animated)
        if target > 0 { needsDisplay = true }
    }

    private func setOwnAlpha(_ value: CGFloat, animated: Bool) {
        let previous = super.alphaValue
        guard abs(previous - value) > 0.001 else { return }
        settingOwnAlpha = true
        super.alphaValue = value
        settingOwnAlpha = false
        if animated && window != nil && !isHiddenOrHasHiddenAncestor, let layer {
            let fade = CABasicAnimation(keyPath: "opacity")
            fade.fromValue = Float(previous)
            fade.toValue = Float(value)
            fade.duration = 0.14
            fade.timingFunction = CAMediaTimingFunction(name: .easeOut)
            layer.add(fade, forKey: "loftScrollerFade")
        }
    }
}

/// Applies hover-revealed, transparent-track overlay scrollbars to every NSScrollView across all windows.
@MainActor
final class AppScrollbarCoordinator {
    static let shared = AppScrollbarCoordinator()

    private var installed = false
    private var observers: [NSObjectProtocol] = []
    private var eventMonitor: Any?
    private weak var hoveredScrollView: NSScrollView?

    func install() {
        guard !installed else { return }
        installed = true
        let nc = NotificationCenter.default
        observers.append(
            nc.addObserver(forName: NSScrollView.willStartLiveScrollNotification, object: nil, queue: nil) { [weak self] note in
                guard let scrollView = note.object as? NSScrollView else { return }
                let box = WeakBox(scrollView)
                if Thread.isMainThread {
                    MainActor.assumeIsolated {
                        guard let sv = box.value else { return }
                        self?.style(sv)
                        self?.setLiveScrolling(true, on: sv)
                    }
                } else {
                    Task { @MainActor [weak self] in
                        guard let sv = box.value else { return }
                        self?.style(sv)
                        self?.setLiveScrolling(true, on: sv)
                    }
                }
            }
        )
        observers.append(
            nc.addObserver(forName: NSScrollView.didEndLiveScrollNotification, object: nil, queue: nil) { [weak self] note in
                guard let scrollView = note.object as? NSScrollView else { return }
                let box = WeakBox(scrollView)
                if Thread.isMainThread {
                    MainActor.assumeIsolated {
                        guard let sv = box.value else { return }
                        self?.setLiveScrolling(false, on: sv)
                    }
                } else {
                    Task { @MainActor [weak self] in
                        guard let sv = box.value else { return }
                        self?.setLiveScrolling(false, on: sv)
                    }
                }
            }
        )
        observers.append(
            nc.addObserver(forName: NSScroller.preferredScrollerStyleDidChangeNotification, object: nil, queue: nil) { [weak self] _ in
                Task { @MainActor [weak self] in self?.applyToAllWindows() }
            }
        )
        observers.append(
            nc.addObserver(forName: NSWindow.didBecomeKeyNotification, object: nil, queue: nil) { [weak self] note in
                guard let window = note.object as? NSWindow else { return }
                let box = WeakBox(window)
                Task { @MainActor [weak self] in
                    guard let w = box.value else { return }
                    self?.apply(in: w)
                }
            }
        )
        observers.append(
            nc.addObserver(forName: NSWindow.didResignKeyNotification, object: nil, queue: nil) { [weak self] _ in
                Task { @MainActor [weak self] in self?.updateHoveredScrollView(nil) }
            }
        )
        observers.append(
            nc.addObserver(forName: NSWindow.didResizeNotification, object: nil, queue: nil) { [weak self] note in
                guard let window = note.object as? NSWindow else { return }
                let box = WeakBox(window)
                Task { @MainActor [weak self] in
                    guard let w = box.value else { return }
                    self?.apply(in: w)
                }
            }
        )
        eventMonitor = NSEvent.addLocalMonitorForEvents(matching: [.mouseMoved, .mouseEntered, .mouseExited, .scrollWheel]) { [weak self] event in
            MainActor.assumeIsolated {
                self?.handlePointerEvent(event)
            }
            return event
        }
        applyToAllWindows()
    }

    private final class WeakBox<T: AnyObject>: @unchecked Sendable {
        weak var value: T?
        init(_ value: T) { self.value = value }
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
        guard scrollView.hasVerticalScroller || scrollView.hasHorizontalScroller else { return }
        if scrollView.scrollerStyle != .overlay {
            scrollView.scrollerStyle = .overlay
        }
        if !scrollView.autohidesScrollers {
            scrollView.autohidesScrollers = true
        }
        if scrollView.hasVerticalScroller, !(scrollView.verticalScroller is HoverTransparentScroller) {
            let old = scrollView.verticalScroller
            let replacement = HoverTransparentScroller(frame: old?.frame ?? .zero)
            if let old {
                replacement.controlSize = old.controlSize
                replacement.doubleValue = old.doubleValue
                replacement.knobProportion = old.knobProportion
            }
            scrollView.verticalScroller = replacement
        }
        if scrollView.hasHorizontalScroller, !(scrollView.horizontalScroller is HoverTransparentScroller) {
            let old = scrollView.horizontalScroller
            let replacement = HoverTransparentScroller(frame: old?.frame ?? .zero)
            if let old {
                replacement.controlSize = old.controlSize
                replacement.doubleValue = old.doubleValue
                replacement.knobProportion = old.knobProportion
            }
            scrollView.horizontalScroller = replacement
        }
        if hoveredScrollView === scrollView {
            setRegionHovered(true, on: scrollView)
        }
    }

    func handlePointerEvent(_ event: NSEvent) {
        guard let window = event.window, let content = window.contentView else {
            if event.type == .mouseExited { updateHoveredScrollView(nil) }
            return
        }
        let point = event.locationInWindow
        guard content.bounds.contains(content.convert(point, from: nil)) else {
            updateHoveredScrollView(nil)
            return
        }
        let scroll = scrollableScrollView(at: point, in: content)
        if let scroll { style(scroll) }
        updateHoveredScrollView(scroll)
    }

    private func scrollableScrollView(at windowPoint: NSPoint, in root: NSView) -> NSScrollView? {
        var cursor: NSView? = root.hitTest(root.superview?.convert(windowPoint, from: nil) ?? windowPoint)
        var fallback: NSScrollView?
        while let view = cursor {
            if let scroll = view as? NSScrollView,
               scroll.hasVerticalScroller || scroll.hasHorizontalScroller {
                style(scroll)
                if isScrollable(scroll) { return scroll }
                if fallback == nil { fallback = scroll }
            }
            cursor = view.superview
        }
        return fallback
    }

    private func isScrollable(_ scroll: NSScrollView) -> Bool {
        if let doc = scroll.documentView {
            let visible = scroll.contentView.bounds.size
            if scroll.hasVerticalScroller && doc.frame.height > visible.height + 1 { return true }
            if scroll.hasHorizontalScroller && doc.frame.width > visible.width + 1 { return true }
        }
        if scroll.hasVerticalScroller, let v = scroll.verticalScroller, v.knobProportion > 0, v.knobProportion < 0.999 { return true }
        if scroll.hasHorizontalScroller, let h = scroll.horizontalScroller, h.knobProportion > 0, h.knobProportion < 0.999 { return true }
        return false
    }

    func updateHoveredScrollView(_ next: NSScrollView?) {
        guard hoveredScrollView !== next else { return }
        if let previous = hoveredScrollView {
            setRegionHovered(false, on: previous)
        }
        hoveredScrollView = next
        if let next {
            setRegionHovered(true, on: next)
        }
    }

    private func setRegionHovered(_ hovered: Bool, on scrollView: NSScrollView) {
        (scrollView.verticalScroller as? HoverTransparentScroller)?.regionHovered = hovered
        (scrollView.horizontalScroller as? HoverTransparentScroller)?.regionHovered = hovered
    }

    private func setLiveScrolling(_ active: Bool, on scrollView: NSScrollView) {
        (scrollView.verticalScroller as? HoverTransparentScroller)?.liveScrolling = active
        (scrollView.horizontalScroller as? HoverTransparentScroller)?.liveScrolling = active
    }
}
