import AppKit
import ImageIO
import SwiftUI

/// Pure viewport math for zoom, pan clamping, cursor-anchored scaling, and rotation.
enum PhotoViewportMath {
    static func normalizedQuarterTurns(_ turns: Int) -> Int {
        ((turns % 4) + 4) % 4
    }

    static func effectiveImageSize(_ imageSize: CGSize, quarterTurns: Int) -> CGSize {
        let safeW = max(1, imageSize.width)
        let safeH = max(1, imageSize.height)
        return normalizedQuarterTurns(quarterTurns) % 2 == 1
            ? CGSize(width: safeH, height: safeW)
            : CGSize(width: safeW, height: safeH)
    }

    /// Fits the photo inside the viewport without upscaling small images above `maxInitialScale`.
    static func fitScale(
        imageSize: CGSize,
        viewportSize: CGSize,
        quarterTurns: Int = 0,
        inset: CGFloat = 0,
        maxInitialScale: CGFloat = 1.0
    ) -> CGFloat {
        let eff = effectiveImageSize(imageSize, quarterTurns: quarterTurns)
        let availW = max(1, viewportSize.width - inset * 2)
        let availH = max(1, viewportSize.height - inset * 2)
        let raw = min(availW / eff.width, availH / eff.height)
        return max(0.05, min(maxInitialScale, raw))
    }

    static func scaleBounds(fitScale: CGFloat) -> ClosedRange<CGFloat> {
        let lower = min(max(0.05, fitScale), 0.1)
        let upper = max(16.0, fitScale * 16.0)
        return lower...upper
    }

    static func isPannable(
        scale: CGFloat,
        imageSize: CGSize,
        viewportSize: CGSize,
        quarterTurns: Int = 0
    ) -> Bool {
        let eff = effectiveImageSize(imageSize, quarterTurns: quarterTurns)
        return eff.width * scale > viewportSize.width + 1 || eff.height * scale > viewportSize.height + 1
    }

    static func clampedOffset(
        _ offset: CGSize,
        scale: CGFloat,
        imageSize: CGSize,
        viewportSize: CGSize,
        quarterTurns: Int = 0
    ) -> CGSize {
        let eff = effectiveImageSize(imageSize, quarterTurns: quarterTurns)
        let maxX = max(0, (eff.width * scale - viewportSize.width) / 2)
        let maxY = max(0, (eff.height * scale - viewportSize.height) / 2)
        return CGSize(
            width: min(maxX, max(-maxX, offset.width)),
            height: min(maxY, max(-maxY, offset.height))
        )
    }

    /// Zooms while keeping the image point under `anchorInViewport` fixed under the cursor.
    static func zoomed(
        currentScale: CGFloat,
        currentOffset: CGSize,
        targetScale: CGFloat,
        anchorInViewport: CGPoint,
        viewportSize: CGSize,
        imageSize: CGSize,
        quarterTurns: Int = 0,
        fitScale: CGFloat
    ) -> (scale: CGFloat, offset: CGSize) {
        let bounds = scaleBounds(fitScale: fitScale)
        let safeCurrent = max(0.001, currentScale)
        let nextScale = min(bounds.upperBound, max(bounds.lowerBound, targetScale))
        let ratio = nextScale / safeCurrent
        let anchorRelX = anchorInViewport.x - viewportSize.width / 2
        let anchorRelY = anchorInViewport.y - viewportSize.height / 2
        let rawOffset = CGSize(
            width: anchorRelX - (anchorRelX - currentOffset.width) * ratio,
            height: anchorRelY - (anchorRelY - currentOffset.height) * ratio
        )
        let clamped = clampedOffset(
            rawOffset,
            scale: nextScale,
            imageSize: imageSize,
            viewportSize: viewportSize,
            quarterTurns: quarterTurns
        )
        return (nextScale, clamped)
    }

    /// Double-click / smart-magnify toggle: Fit -> 100% (or 200% if already near 100%) -> Fit.
    static func nextDoubleClickScale(currentScale: CGFloat, fitScale: CGFloat) -> CGFloat {
        let tolerance = max(0.02, fitScale * 0.03)
        if abs(currentScale - fitScale) <= tolerance {
            return fitScale < 0.92 ? 1.0 : 2.0
        }
        return fitScale
    }

    static func stepZoom(currentScale: CGFloat, fitScale: CGFloat, zoomIn: Bool) -> CGFloat {
        let bounds = scaleBounds(fitScale: fitScale)
        let next = zoomIn ? currentScale * 1.25 : currentScale / 1.25
        return min(bounds.upperBound, max(bounds.lowerBound, next))
    }
}

/// Decodes raw image bytes with true pixel dimensions and EXIF orientation normalized.
enum PhotoImageDecoder {
    struct Decoded {
        let image: NSImage
        let pixelSize: CGSize
        let hasAlpha: Bool
    }

    static func pixelSize(of image: NSImage) -> CGSize {
        if let rep = image.representations.first, rep.pixelsWide > 0, rep.pixelsHigh > 0 {
            return CGSize(width: rep.pixelsWide, height: rep.pixelsHigh)
        }
        return CGSize(width: max(1, image.size.width), height: max(1, image.size.height))
    }

    static func hasAlpha(_ cgImage: CGImage?) -> Bool {
        guard let alpha = cgImage?.alphaInfo else { return false }
        switch alpha {
        case .first, .last, .premultipliedFirst, .premultipliedLast, .alphaOnly:
            return true
        default:
            return false
        }
    }

    static func decode(data: Data) -> Decoded? {
        if let source = CGImageSourceCreateWithData(data as CFData, nil) {
            let props = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any]
            let pw = (props?[kCGImagePropertyPixelWidth] as? CGFloat) ?? 0
            let ph = (props?[kCGImagePropertyPixelHeight] as? CGFloat) ?? 0
            let orientation = (props?[kCGImagePropertyOrientation] as? Int) ?? 1

            let cgImage: CGImage?
            if orientation != 1, max(pw, ph) > 0 {
                let options: [CFString: Any] = [
                    kCGImageSourceCreateThumbnailFromImageAlways: true,
                    kCGImageSourceCreateThumbnailWithTransform: true,
                    kCGImageSourceThumbnailMaxPixelSize: Int(max(pw, ph))
                ]
                cgImage = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary)
                    ?? CGImageSourceCreateImageAtIndex(source, 0, nil)
            } else {
                cgImage = CGImageSourceCreateImageAtIndex(source, 0, nil)
            }

            if let cgImage {
                let size = CGSize(width: cgImage.width, height: cgImage.height)
                let nsImage = NSImage(cgImage: cgImage, size: size)
                return Decoded(image: nsImage, pixelSize: size, hasAlpha: hasAlpha(cgImage))
            }
        }
        guard let fallback = NSImage(data: data) else { return nil }
        let size = pixelSize(of: fallback)
        return Decoded(image: fallback, pixelSize: size, hasAlpha: false)
    }

    static func wrap(_ image: NSImage) -> Decoded {
        let size = pixelSize(of: image)
        var rect = CGRect(origin: .zero, size: image.size)
        let cg = image.cgImage(forProposedRect: &rect, context: nil, hints: nil)
        return Decoded(image: image, pixelSize: size, hasAlpha: hasAlpha(cg))
    }
}

/// Commands issued from the SwiftUI toolbar into the AppKit photo canvas.
struct PhotoCanvasCommand: Equatable {
    enum Kind: Equatable {
        case zoomIn
        case zoomOut
        case zoomFit
        case zoomActual
        case rotate(Int)
    }
    let id: Int
    let kind: Kind
}

/// Native AppKit image canvas supporting smooth drag-to-pan, cursor-anchored wheel/pinch zoom,
/// 2-finger swipe navigation, rotation, double-click zoom, and immediate keyboard shortcuts.
struct PhotoCanvasView: NSViewRepresentable {
    let image: NSImage?
    let pixelSize: CGSize
    let hasAlpha: Bool
    let photoIdentity: String
    let canNavigate: Bool
    let command: PhotoCanvasCommand?
    let onMetricsChange: @MainActor (_ scale: CGFloat, _ fitScale: CGFloat, _ quarterTurns: Int, _ fromGesture: Bool) -> Void
    let onToggleChrome: @MainActor () -> Void
    let onNavigate: @MainActor (Int) -> Void
    let onJumpBoundary: @MainActor (Bool) -> Void
    let onClose: @MainActor () -> Void
    let onCopy: @MainActor () -> Void
    let onSave: @MainActor () -> Void
    let onOpenExternal: @MainActor () -> Void

    func makeNSView(context: Context) -> PhotoCanvasNSView {
        let view = PhotoCanvasNSView()
        applyCallbacks(to: view)
        return view
    }

    func updateNSView(_ view: PhotoCanvasNSView, context: Context) {
        applyCallbacks(to: view)
        view.canNavigate = canNavigate
        view.updatePhoto(image: image, pixelSize: pixelSize, hasAlpha: hasAlpha, identity: photoIdentity)
        if let command, command.id != view.lastCommandId {
            view.lastCommandId = command.id
            view.perform(command: command.kind)
        }
    }

    private func applyCallbacks(to view: PhotoCanvasNSView) {
        view.onMetricsChange = onMetricsChange
        view.onToggleChrome = onToggleChrome
        view.onNavigate = onNavigate
        view.onJumpBoundary = onJumpBoundary
        view.onClose = onClose
        view.onCopy = onCopy
        view.onSave = onSave
        view.onOpenExternal = onOpenExternal
    }
}

@MainActor
final class PhotoCanvasNSView: NSView {
    var onMetricsChange: ((_ scale: CGFloat, _ fitScale: CGFloat, _ quarterTurns: Int, _ fromGesture: Bool) -> Void)?
    var onToggleChrome: (() -> Void)?
    var onNavigate: ((Int) -> Void)?
    var onJumpBoundary: ((Bool) -> Void)?
    var onClose: (() -> Void)?
    var onCopy: (() -> Void)?
    var onSave: (() -> Void)?
    var onOpenExternal: (() -> Void)?
    var canNavigate = false
    var lastCommandId = 0

    private var image: NSImage?
    private var pixelSize: CGSize = .zero
    private var hasAlpha = false
    private var photoIdentity = ""

    private var scale: CGFloat = 1
    private var offset: CGSize = .zero
    private var quarterTurns = 0
    private var visualDegrees: CGFloat = 0
    private var isFitted = true
    private var hasInitializedForPhoto = false

    private var dragStartPoint: CGPoint?
    private var dragStartOffset: CGSize = .zero
    private var isDragging = false
    private var pendingSingleClickTask: Task<Void, Never>?

    private var swipeAccumX: CGFloat = 0
    private var swipeTriggeredInPhase = false

    // Lightweight animation state for button/double-click/rotation transitions
    private var animTimer: Timer?
    private var animStartTime: TimeInterval = 0
    private var animDuration: TimeInterval = 0.18
    private var animFromScale: CGFloat = 1
    private var animToScale: CGFloat = 1
    private var animFromOffset: CGSize = .zero
    private var animToOffset: CGSize = .zero
    private var animFromDegrees: CGFloat = 0
    private var animToDegrees: CGFloat = 0

    override var isFlipped: Bool { true }
    override var acceptsFirstResponder: Bool { true }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    override func viewWillMove(toWindow newWindow: NSWindow?) {
        super.viewWillMove(toWindow: newWindow)
        if newWindow == nil {
            stopAnimation()
            pendingSingleClickTask?.cancel()
            pendingSingleClickTask = nil
        }
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if let window {
            DispatchQueue.main.async { [weak self, weak window] in
                guard let self, let window, window.firstResponder !== self else { return }
                window.makeFirstResponder(self)
            }
        }
    }

    override func layout() {
        super.layout()
        guard bounds.width > 1, bounds.height > 1, image != nil else { return }
        if !hasInitializedForPhoto || isFitted {
            let fit = currentFitScale()
            scale = fit
            offset = .zero
            isFitted = true
            hasInitializedForPhoto = true
            emitMetrics(fromGesture: false)
        } else {
            offset = PhotoViewportMath.clampedOffset(
                offset, scale: scale, imageSize: pixelSize, viewportSize: bounds.size, quarterTurns: quarterTurns
            )
            emitMetrics(fromGesture: false)
        }
        needsDisplay = true
        window?.invalidateCursorRects(for: self)
    }

    func updatePhoto(image: NSImage?, pixelSize: CGSize, hasAlpha: Bool, identity: String) {
        let photoChanged = identity != photoIdentity
        let oldSize = self.pixelSize
        self.image = image
        self.pixelSize = pixelSize
        self.hasAlpha = hasAlpha
        self.photoIdentity = identity

        if photoChanged {
            stopAnimation()
            quarterTurns = 0
            visualDegrees = 0
            offset = .zero
            isFitted = true
            hasInitializedForPhoto = false
        }

        if image != nil, bounds.width > 1, bounds.height > 1 {
            if !hasInitializedForPhoto || (isFitted && animTimer == nil) {
                let fit = currentFitScale()
                let changed = !hasInitializedForPhoto || abs(scale - fit) > 0.001 || offset != .zero
                scale = fit
                offset = .zero
                isFitted = true
                hasInitializedForPhoto = true
                if changed {
                    DispatchQueue.main.async { [weak self] in
                        self?.emitMetrics(fromGesture: false)
                    }
                }
            } else if oldSize.width > 0, oldSize.height > 0, pixelSize != oldSize {
                // Upgraded from thumbnail to full-res while already zoomed: preserve apparent visual size
                let oldEff = PhotoViewportMath.effectiveImageSize(oldSize, quarterTurns: quarterTurns)
                let newEff = PhotoViewportMath.effectiveImageSize(pixelSize, quarterTurns: quarterTurns)
                let adjust = oldEff.width / max(1, newEff.width)
                let fit = currentFitScale()
                let boundsRange = PhotoViewportMath.scaleBounds(fitScale: fit)
                scale = min(boundsRange.upperBound, max(boundsRange.lowerBound, scale * adjust))
                offset = PhotoViewportMath.clampedOffset(
                    offset, scale: scale, imageSize: pixelSize, viewportSize: bounds.size, quarterTurns: quarterTurns
                )
                DispatchQueue.main.async { [weak self] in
                    self?.emitMetrics(fromGesture: false)
                }
            }
        }
        needsDisplay = true
        window?.invalidateCursorRects(for: self)
    }

    func perform(command: PhotoCanvasCommand.Kind) {
        guard image != nil, bounds.width > 1, bounds.height > 1 else { return }
        let center = CGPoint(x: bounds.width / 2, y: bounds.height / 2)
        let fit = currentFitScale()
        switch command {
        case .zoomIn:
            let target = PhotoViewportMath.stepZoom(currentScale: scale, fitScale: fit, zoomIn: true)
            animateZoom(to: target, anchor: center, fromGesture: true)
        case .zoomOut:
            let target = PhotoViewportMath.stepZoom(currentScale: scale, fitScale: fit, zoomIn: false)
            animateZoom(to: target, anchor: center, fromGesture: true)
        case .zoomFit:
            isFitted = true
            animateTo(scale: fit, offset: .zero, degrees: visualDegrees, fromGesture: true)
        case .zoomActual:
            let clamped = PhotoViewportMath.zoomed(
                currentScale: scale, currentOffset: offset, targetScale: 1.0,
                anchorInViewport: center, viewportSize: bounds.size, imageSize: pixelSize,
                quarterTurns: quarterTurns, fitScale: fit
            )
            isFitted = abs(clamped.scale - fit) <= max(0.015, fit * 0.02)
            animateTo(scale: clamped.scale, offset: clamped.offset, degrees: visualDegrees, fromGesture: true)
        case .rotate(let delta):
            quarterTurns = PhotoViewportMath.normalizedQuarterTurns(quarterTurns + delta)
            let newDegrees = visualDegrees + CGFloat(delta * 90)
            let newFit = currentFitScale()
            let nextScale = isFitted ? newFit : max(PhotoViewportMath.scaleBounds(fitScale: newFit).lowerBound, scale)
            let nextOffset = PhotoViewportMath.clampedOffset(
                offset, scale: nextScale, imageSize: pixelSize, viewportSize: bounds.size, quarterTurns: quarterTurns
            )
            animateTo(scale: nextScale, offset: nextOffset, degrees: newDegrees, fromGesture: false)
        }
    }

    // MARK: - Cursor & Mouse

    override func resetCursorRects() {
        super.resetCursorRects()
        guard image != nil else { return }
        if isDragging {
            addCursorRect(bounds, cursor: .closedHand)
        } else if isCurrentlyPannable() {
            addCursorRect(bounds, cursor: .openHand)
        } else {
            addCursorRect(bounds, cursor: .arrow)
        }
    }

    override func mouseDown(with event: NSEvent) {
        window?.makeFirstResponder(self)
        stopAnimation()
        let point = convert(event.locationInWindow, from: nil)
        if event.clickCount == 2 {
            pendingSingleClickTask?.cancel()
            pendingSingleClickTask = nil
            dragStartPoint = nil
            isDragging = false
            guard image != nil else { return }
            let fit = currentFitScale()
            let target = PhotoViewportMath.nextDoubleClickScale(currentScale: scale, fitScale: fit)
            animateZoom(to: target, anchor: point, fromGesture: true)
            return
        }
        dragStartPoint = point
        dragStartOffset = offset
        isDragging = false
    }

    override func mouseDragged(with event: NSEvent) {
        guard let start = dragStartPoint, image != nil else { return }
        let point = convert(event.locationInWindow, from: nil)
        let dx = point.x - start.x
        let dy = point.y - start.y
        if !isDragging && hypot(dx, dy) > 3 {
            isDragging = true
            pendingSingleClickTask?.cancel()
            pendingSingleClickTask = nil
            if isCurrentlyPannable() {
                NSCursor.closedHand.set()
            }
        }
        guard isDragging, isCurrentlyPannable() else { return }
        let candidate = CGSize(width: dragStartOffset.width + dx, height: dragStartOffset.height + dy)
        offset = PhotoViewportMath.clampedOffset(
            candidate, scale: scale, imageSize: pixelSize, viewportSize: bounds.size, quarterTurns: quarterTurns
        )
        needsDisplay = true
    }

    override func mouseUp(with event: NSEvent) {
        let wasDragging = isDragging
        let start = dragStartPoint
        dragStartPoint = nil
        isDragging = false
        window?.invalidateCursorRects(for: self)
        if isCurrentlyPannable() {
            NSCursor.openHand.set()
        } else {
            NSCursor.arrow.set()
        }
        if !wasDragging, event.clickCount == 1, let start {
            let point = convert(event.locationInWindow, from: nil)
            if hypot(point.x - start.x, point.y - start.y) <= 4 {
                pendingSingleClickTask?.cancel()
                pendingSingleClickTask = Task { @MainActor [weak self] in
                    try? await Task.sleep(for: .milliseconds(220))
                    guard !Task.isCancelled else { return }
                    self?.onToggleChrome?()
                }
            }
        }
    }

    // MARK: - Trackpad & Scroll Wheel

    override func magnify(with event: NSEvent) {
        guard image != nil else { return }
        stopAnimation()
        let point = convert(event.locationInWindow, from: nil)
        let factor = max(0.25, 1.0 + event.magnification)
        applyImmediateZoom(to: scale * factor, anchor: point)
    }

    override func smartMagnify(with event: NSEvent) {
        guard image != nil else { return }
        let point = convert(event.locationInWindow, from: nil)
        let fit = currentFitScale()
        let target = PhotoViewportMath.nextDoubleClickScale(currentScale: scale, fitScale: fit)
        animateZoom(to: target, anchor: point, fromGesture: true)
    }

    override func scrollWheel(with event: NSEvent) {
        guard image != nil else { return }
        let point = convert(event.locationInWindow, from: nil)
        let zoomModifier = event.modifierFlags.contains(.command) || event.modifierFlags.contains(.option)

        if !event.hasPreciseScrollingDeltas || zoomModifier {
            // Discrete mouse wheel OR ⌘/⌥ + trackpad scroll -> cursor-anchored smooth zoom
            stopAnimation()
            let rawDelta = event.hasPreciseScrollingDeltas ? event.scrollingDeltaY : event.scrollingDeltaY * 14
            let clamped = max(-240, min(240, rawDelta))
            let factor = exp(clamped * 0.0045)
            applyImmediateZoom(to: scale * factor, anchor: point)
            return
        }

        // Trackpad 2-finger pan when zoomed in
        if isCurrentlyPannable() {
            stopAnimation()
            let candidate = CGSize(
                width: offset.width + event.scrollingDeltaX,
                height: offset.height + event.scrollingDeltaY
            )
            offset = PhotoViewportMath.clampedOffset(
                candidate, scale: scale, imageSize: pixelSize, viewportSize: bounds.size, quarterTurns: quarterTurns
            )
            needsDisplay = true
            return
        }

        // Trackpad 2-finger horizontal swipe switches photos when fitted in a gallery
        guard canNavigate else { return }
        if event.phase == .began {
            swipeAccumX = 0
            swipeTriggeredInPhase = false
        }
        if event.momentumPhase != [] { return }
        guard !swipeTriggeredInPhase else { return }
        if abs(event.scrollingDeltaX) > abs(event.scrollingDeltaY) * 1.2 {
            swipeAccumX += event.scrollingDeltaX
            if abs(swipeAccumX) >= 48 {
                swipeTriggeredInPhase = true
                let dir = swipeAccumX < 0 ? 1 : -1
                swipeAccumX = 0
                onNavigate?(dir)
            }
        }
    }

    // MARK: - Keyboard

    override func keyDown(with event: NSEvent) {
        if handleKeyEvent(event) { return }
        super.keyDown(with: event)
    }

    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        if handleKeyEvent(event) { return true }
        return super.performKeyEquivalent(with: event)
    }

    private func handleKeyEvent(_ event: NSEvent) -> Bool {
        let mods = event.modifierFlags.intersection([.command, .option, .control, .shift])
        let chars = event.charactersIgnoringModifiers?.lowercased() ?? ""

        switch event.keyCode {
        case 53: // Escape
            onClose?()
            return true
        case 49: // Space
            if mods.isEmpty {
                onToggleChrome?()
                return true
            }
        case 123: // Left Arrow
            if mods.isEmpty && canNavigate {
                onNavigate?(-1)
                return true
            }
        case 124: // Right Arrow
            if mods.isEmpty && canNavigate {
                onNavigate?(1)
                return true
            }
        case 115: // Home
            if mods.isEmpty && canNavigate {
                onJumpBoundary?(true)
                return true
            }
        case 119: // End
            if mods.isEmpty && canNavigate {
                onJumpBoundary?(false)
                return true
            }
        default:
            break
        }

        if mods == .command {
            switch chars {
            case "c":
                guard window?.firstResponder === self else { return false }
                onCopy?()
                return true
            case "s": onSave?(); return true
            case "o": onOpenExternal?(); return true
            case "r": perform(command: .rotate(1)); return true
            case "l": perform(command: .rotate(-1)); return true
            case "=", "+": perform(command: .zoomIn); return true
            case "-": perform(command: .zoomOut); return true
            case "0": perform(command: .zoomFit); return true
            case "1": perform(command: .zoomActual); return true
            default: break
            }
        } else if mods == [.command, .shift] {
            if chars == "r" { perform(command: .rotate(-1)); return true }
            if chars == "+" || chars == "=" { perform(command: .zoomIn); return true }
        } else if mods.isEmpty || mods == .shift {
            switch chars {
            case "=", "+": perform(command: .zoomIn); return true
            case "-", "_": perform(command: .zoomOut); return true
            case "0": perform(command: .zoomFit); return true
            case "1": perform(command: .zoomActual); return true
            case "r":
                perform(command: .rotate(mods.contains(.shift) ? -1 : 1))
                return true
            default: break
            }
        }
        return false
    }

    // MARK: - Drawing

    override func draw(_ dirtyRect: NSRect) {
        guard let image, pixelSize.width > 0, pixelSize.height > 0, bounds.width > 1, bounds.height > 1 else { return }
        if !hasInitializedForPhoto {
            scale = currentFitScale()
            offset = .zero
            isFitted = true
            hasInitializedForPhoto = true
        }
        guard let ctx = NSGraphicsContext.current else { return }
        ctx.saveGraphicsState()
        defer { ctx.restoreGraphicsState() }
        ctx.imageInterpolation = scale >= 3.0 ? .none : .high

        let centerX = bounds.width / 2 + offset.width
        let centerY = bounds.height / 2 + offset.height
        let drawW = pixelSize.width * scale
        let drawH = pixelSize.height * scale
        let destRect = CGRect(x: -drawW / 2, y: -drawH / 2, width: drawW, height: drawH)

        let cg = ctx.cgContext
        cg.translateBy(x: centerX, y: centerY)
        if abs(visualDegrees) > 0.001 {
            cg.rotate(by: visualDegrees * .pi / 180)
        }

        // Subtle elevation shadow around the image frame
        cg.saveGState()
        cg.setShadow(offset: CGSize(width: 0, height: 10), blur: 28, color: NSColor.black.withAlphaComponent(0.45).cgColor)
        NSColor(white: 0.12, alpha: 0.9).setFill()
        cg.fill(destRect)
        cg.restoreGState()

        if hasAlpha {
            drawCheckerboard(in: destRect, cg: cg)
        }

        image.draw(in: destRect, from: .zero, operation: .sourceOver, fraction: 1.0, respectFlipped: true, hints: nil)

        // Subtle hairline border so dark images separate cleanly from the dark stage
        NSColor.white.withAlphaComponent(0.08).setStroke()
        let border = NSBezierPath(rect: destRect.insetBy(dx: 0.5, dy: 0.5))
        border.lineWidth = 1
        border.stroke()
    }

    private func drawCheckerboard(in rect: CGRect, cg: CGContext) {
        cg.saveGState()
        cg.clip(to: rect)
        let tile: CGFloat = 10
        NSColor(white: 0.18, alpha: 1).setFill()
        cg.fill(rect)
        NSColor(white: 0.24, alpha: 1).setFill()
        let cols = Int(ceil(rect.width / tile))
        let rows = Int(ceil(rect.height / tile))
        for r in 0..<rows {
            for c in 0..<cols where (r + c).isMultiple(of: 2) {
                cg.fill(CGRect(x: rect.minX + CGFloat(c) * tile, y: rect.minY + CGFloat(r) * tile, width: tile, height: tile))
            }
        }
        cg.restoreGState()
    }

    // MARK: - Helpers & Animation

    private func currentFitScale() -> CGFloat {
        PhotoViewportMath.fitScale(
            imageSize: pixelSize,
            viewportSize: bounds.size,
            quarterTurns: quarterTurns,
            inset: 16,
            maxInitialScale: 1.0
        )
    }

    private func isCurrentlyPannable() -> Bool {
        PhotoViewportMath.isPannable(
            scale: scale, imageSize: pixelSize, viewportSize: bounds.size, quarterTurns: quarterTurns
        )
    }

    private func applyImmediateZoom(to targetScale: CGFloat, anchor: CGPoint) {
        let fit = currentFitScale()
        let result = PhotoViewportMath.zoomed(
            currentScale: scale,
            currentOffset: offset,
            targetScale: targetScale,
            anchorInViewport: anchor,
            viewportSize: bounds.size,
            imageSize: pixelSize,
            quarterTurns: quarterTurns,
            fitScale: fit
        )
        scale = result.scale
        offset = result.offset
        isFitted = abs(scale - fit) <= max(0.015, fit * 0.02) && hypot(offset.width, offset.height) < 1
        emitMetrics(fromGesture: true)
        needsDisplay = true
        window?.invalidateCursorRects(for: self)
    }

    private func animateZoom(to targetScale: CGFloat, anchor: CGPoint, fromGesture: Bool) {
        let fit = currentFitScale()
        let result = PhotoViewportMath.zoomed(
            currentScale: scale,
            currentOffset: offset,
            targetScale: targetScale,
            anchorInViewport: anchor,
            viewportSize: bounds.size,
            imageSize: pixelSize,
            quarterTurns: quarterTurns,
            fitScale: fit
        )
        isFitted = abs(result.scale - fit) <= max(0.015, fit * 0.02) && hypot(result.offset.width, result.offset.height) < 1
        animateTo(scale: result.scale, offset: result.offset, degrees: visualDegrees, fromGesture: fromGesture)
    }

    private func animateTo(scale targetScale: CGFloat, offset targetOffset: CGSize, degrees targetDegrees: CGFloat, fromGesture: Bool) {
        stopAnimation()
        animFromScale = scale
        animToScale = targetScale
        animFromOffset = offset
        animToOffset = targetOffset
        animFromDegrees = visualDegrees
        animToDegrees = targetDegrees
        animStartTime = CACurrentMediaTime()
        animDuration = 0.16

        let timer = Timer.scheduledTimer(withTimeInterval: 1.0 / 120.0, repeats: true) { [weak self] _ in
            Task { @MainActor in
                self?.stepAnimation(fromGesture: fromGesture)
            }
        }
        RunLoop.main.add(timer, forMode: .common)
        animTimer = timer
        stepAnimation(fromGesture: fromGesture)
    }

    private func stepAnimation(fromGesture: Bool) {
        let elapsed = CACurrentMediaTime() - animStartTime
        let rawT = min(1.0, max(0.0, elapsed / animDuration))
        // Cubic ease-out
        let t = 1 - pow(1 - rawT, 3)
        scale = animFromScale + (animToScale - animFromScale) * t
        offset = CGSize(
            width: animFromOffset.width + (animToOffset.width - animFromOffset.width) * t,
            height: animFromOffset.height + (animToOffset.height - animFromOffset.height) * t
        )
        visualDegrees = animFromDegrees + (animToDegrees - animFromDegrees) * t
        needsDisplay = true
        if rawT >= 1.0 {
            stopAnimation()
            scale = animToScale
            offset = animToOffset
            visualDegrees = animToDegrees
            emitMetrics(fromGesture: fromGesture)
            window?.invalidateCursorRects(for: self)
        } else {
            emitMetrics(fromGesture: fromGesture)
        }
    }

    private func stopAnimation() {
        animTimer?.invalidate()
        animTimer = nil
    }

    private func emitMetrics(fromGesture: Bool) {
        onMetricsChange?(scale, currentFitScale(), quarterTurns, fromGesture)
    }
}
