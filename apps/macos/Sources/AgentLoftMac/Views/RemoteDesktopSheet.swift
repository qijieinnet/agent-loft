import AppKit
import CoreGraphics
import LoftKit
import SwiftUI

/// Native macOS Remote Desktop Viewer over `/ws/desktop`.
/// Supports macOS Native High-Speed (VideoToolbox H.264 / Metal JPEG) & VNC modes,
/// ContinuousUpdates, Fence RTT HUD, full mouse/keyboard/modifier capture, and clipboard sync.
struct RemoteDesktopSheet: View {
    @Bindable var fleet: FleetStore
    let serverProfileId: String

    @ViewState private var store: RemoteDesktopStore? = nil
    @ViewState private var showClipboardPopover = false
    @ViewState private var clipboardDraft = ""

    var body: some View {
        Group {
            if let store {
                desktopContent(store)
            } else {
                ProgressView()
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .frame(minWidth: 920, idealWidth: 1140, minHeight: 620, idealHeight: 740)
        .onAppear {
            if store == nil {
                let created = RemoteDesktopStore(fleet: fleet, serverProfileId: serverProfileId)
                store = created
                Task { await created.initializeAndConnect() }
            }
        }
        .onDisappear {
            store?.dispose()
        }
    }

    @ViewBuilder
    private func desktopContent(_ store: RemoteDesktopStore) -> some View {
        VStack(spacing: 0) {
            toolbar(store)
            Divider()

            if store.isConnected && store.activeSource == "native" && store.accessibilityGranted == false {
                accessibilityBanner(store)
                Divider()
            }

            ZStack {
                Color.black

                if let cgImage = store.frameImage, store.fbWidth > 0, store.fbHeight > 0 {
                    DesktopInteractiveViewport(
                        image: cgImage,
                        revision: store.frameRevision,
                        fbWidth: store.fbWidth,
                        fbHeight: store.fbHeight,
                        fitToWindow: store.fitToWindow,
                        viewOnly: store.viewOnly,
                        onPointer: { x, y, mask in store.sendPointer(x: x, y: y, mask: mask) },
                        onKey: { sym, down in store.sendKey(keysym: sym, down: down) }
                    )
                    .opacity(store.isConnected ? 1 : 0.45)
                }

                // State overlay (Idle / Connecting / Error)
                switch store.phase {
                case .idle:
                    idleOverlay(store)
                case .connecting(let msg):
                    if store.frameImage == nil {
                        VStack(spacing: 10) {
                            ProgressView().controlSize(.regular)
                            Text(msg)
                                .font(.callout)
                                .foregroundStyle(.white.opacity(0.85))
                        }
                    }
                case .error(let msg):
                    errorOverlay(store, message: msg)
                case .connected:
                    EmptyView()
                }

                // Top-right Performance HUD
                if store.isConnected && store.showStats {
                    VStack {
                        HStack {
                            Spacer()
                            performanceHUD(store)
                                .padding(12)
                        }
                        Spacer()
                    }
                }

                // Bottom toast pill
                if let toast = store.toastMessage {
                    VStack {
                        Spacer()
                        Text(toast)
                            .font(.caption.weight(.medium))
                            .padding(.horizontal, 12)
                            .padding(.vertical, 6)
                            .background(.regularMaterial, in: Capsule())
                            .padding(.bottom, 14)
                    }
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }

    // MARK: - Top Toolbar

    private func toolbar(_ store: RemoteDesktopStore) -> some View {
        let dotColor: Color = {
            switch store.phase {
            case .connected: return .green
            case .connecting: return .orange
            case .error: return .red
            case .idle: return .secondary.opacity(0.5)
            }
        }()

        return HStack(spacing: 8) {
            HStack(spacing: 6) {
                Circle().fill(dotColor).frame(width: 7, height: 7)
                Text(store.desktopTitle)
                    .font(.system(size: 13.5, weight: .semibold))
                    .lineLimit(1)
                if store.fbWidth > 0 && store.fbHeight > 0 {
                    Text("\(store.fbWidth)×\(store.fbHeight)")
                        .font(.system(size: 11, design: .monospaced))
                        .foregroundStyle(.secondary)
                }
                if store.isConnected && !store.activeSource.isEmpty {
                    Text(store.activeSource == "native" ? "原生高速" : "VNC")
                        .font(.system(size: 10, weight: .medium))
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1.5)
                        .background(SidebarPalette.hover, in: Capsule())
                        .foregroundStyle(.secondary)
                }
            }

            Spacer(minLength: 8)

            // Multi-monitor picker
            if store.screens.count > 1 {
                Picker("屏幕", selection: Binding(
                    get: { store.selectedScreen },
                    set: { store.setScreen($0) }
                )) {
                    Text("全部屏幕").tag(0)
                    ForEach(Array(store.screens.enumerated()), id: \.offset) { idx, sc in
                        Text(sc.name).tag(idx + 1)
                    }
                }
                .labelsHidden()
                .frame(maxWidth: 145)
                .controlSize(.small)
            }

            // Quality & Mode Menu
            Menu {
                Section("画质档位") {
                    ForEach(DesktopQualityPreset.allCases) { preset in
                        Button {
                            store.setQuality(preset)
                        } label: {
                            HStack {
                                Text("\(preset.title) · \(preset.detail)")
                                if store.quality == preset { Image(systemName: "checkmark") }
                            }
                        }
                    }
                }
                if store.canSwitchMode {
                    Divider()
                    Section("传输引擎") {
                        Button {
                            store.setMode("native")
                        } label: {
                            HStack {
                                Text("macOS 原生高速（硬件 H.264 60fps）")
                                if store.effectiveMode == "native" { Image(systemName: "checkmark") }
                            }
                        }
                        Button {
                            store.setMode("vnc")
                        } label: {
                            HStack {
                                Text("VNC 模式（兼容锁屏界面）")
                                if store.effectiveMode == "vnc" { Image(systemName: "checkmark") }
                            }
                        }
                    }
                }
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: "sparkles.tv")
                        .font(.system(size: 11.5))
                    Text(store.quality.title)
                        .font(.system(size: 12))
                }
                .padding(.horizontal, 7)
                .padding(.vertical, 3)
                .background(SidebarPalette.hover.opacity(0.75), in: RoundedRectangle(cornerRadius: 6))
            }
            .menuStyle(.borderlessButton)
            .fixedSize()
            .help("画质与传输引擎")

            // Fit vs 1:1 scale
            Button {
                store.toggleFitToWindow()
            } label: {
                Image(systemName: store.fitToWindow ? "arrow.down.right.and.arrow.up.left" : "1.square")
                    .font(.system(size: 12.5))
                    .frame(width: 26, height: 24)
            }
            .buttonStyle(.borderless)
            .help(store.fitToWindow ? "当前：适应窗口（点击切换 1:1 原始大小）" : "当前：1:1 原始大小（点击适应窗口）")

            // View-only toggle
            Button {
                store.viewOnly.toggle()
            } label: {
                Image(systemName: store.viewOnly ? "eye.fill" : "cursorarrow.click")
                    .font(.system(size: 12.5))
                    .foregroundStyle(store.viewOnly ? .orange : .primary)
                    .frame(width: 26, height: 24)
            }
            .buttonStyle(.borderless)
            .help(store.viewOnly ? "当前：仅观看（点击恢复键鼠控制）" : "当前：可控制（点击切为仅观看）")

            // Special Key Combos
            Menu {
                Button("Spotlight（⌘ Space）") { store.sendKeyCombo([DesktopKeyMapper.superL, 0x0020]) }
                Button("切换应用（⌘ Tab）") { store.sendKeyCombo([DesktopKeyMapper.superL, DesktopKeyMapper.tab]) }
                Button("复制（⌘ C）") { store.sendKeyCombo([DesktopKeyMapper.superL, 0x0063]) }
                Button("粘贴（⌘ V）") { store.sendKeyCombo([DesktopKeyMapper.superL, 0x0076]) }
                Divider()
                Button("Alt + Tab") { store.sendKeyCombo([DesktopKeyMapper.altL, DesktopKeyMapper.tab]) }
                Button("Alt + F4") { store.sendKeyCombo([DesktopKeyMapper.altL, DesktopKeyMapper.f4]) }
                Button("Ctrl + Alt + Del") { store.sendKeyCombo([DesktopKeyMapper.controlL, DesktopKeyMapper.altL, DesktopKeyMapper.delete]) }
                Divider()
                Button("Esc") { store.sendKeyCombo([DesktopKeyMapper.escape]) }
                Button("Print Screen") { store.sendKeyCombo([DesktopKeyMapper.printScr]) }
            } label: {
                Image(systemName: "keyboard")
                    .font(.system(size: 12.5))
                    .frame(width: 26, height: 24)
            }
            .menuStyle(.borderlessButton)
            .fixedSize()
            .disabled(!store.isConnected || store.viewOnly)
            .help("发送快捷组合键")

            // Clipboard Sync Popover
            Button {
                clipboardDraft = store.remoteClipboard
                showClipboardPopover.toggle()
            } label: {
                Image(systemName: "doc.on.clipboard")
                    .font(.system(size: 12.5))
                    .frame(width: 26, height: 24)
            }
            .buttonStyle(.borderless)
            .disabled(!store.isConnected)
            .help("剪贴板同步")
            .popover(isPresented: $showClipboardPopover, arrowEdge: .bottom) {
                clipboardPopover(store)
            }

            // Performance HUD Toggle
            Button {
                store.toggleShowStats()
            } label: {
                Image(systemName: "gauge.with.dots.needle.67percent")
                    .font(.system(size: 12.5))
                    .foregroundStyle(store.showStats ? Color.accentColor : .primary)
                    .frame(width: 26, height: 24)
            }
            .buttonStyle(.borderless)
            .help("显示/隐藏实时性能指标")

            if store.isConnected || store.isConnecting {
                Button("断开") { store.disconnectByUser() }
                    .controlSize(.small)
            } else {
                Button("连接") { store.reconnect() }
                    .controlSize(.small)
                    .buttonStyle(.borderedProminent)
            }
        }
        .padding(.horizontal, 12)
        .frame(height: 42)
        .background(.bar)
    }

    // MARK: - Banners, Overlays, HUD & Clipboard Popover

    private func accessibilityBanner(_ store: RemoteDesktopStore) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "hand.raised.fill").foregroundStyle(.orange)
            Text("远程主机未授予「辅助功能」权限：当前仅可观看，授权后可恢复键鼠控制")
                .font(.caption)
            Spacer()
            if store.canSwitchMode {
                Button("改用 VNC") { store.setMode("vnc") }
                    .controlSize(.small)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
        .background(Color.orange.opacity(0.12))
    }

    private func idleOverlay(_ store: RemoteDesktopStore) -> some View {
        VStack(spacing: 12) {
            Image(systemName: "display")
                .font(.system(size: 38, weight: .light))
                .foregroundStyle(.white.opacity(0.6))
            Text("远程桌面未连接")
                .font(.callout)
                .foregroundStyle(.white.opacity(0.8))
            Button {
                store.reconnect()
            } label: {
                Label("连接桌面", systemImage: "bolt.horizontal.fill")
            }
            .buttonStyle(.borderedProminent)
        }
        .padding(24)
        .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 14))
    }

    private func errorOverlay(_ store: RemoteDesktopStore, message: String) -> some View {
        VStack(spacing: 10) {
            Image(systemName: "exclamationmark.triangle.fill")
                .font(.title2)
                .foregroundStyle(.orange)
            Text(message)
                .font(.callout)
                .foregroundStyle(.white.opacity(0.92))
                .multilineTextAlignment(.center)
                .frame(maxWidth: 420)
            HStack(spacing: 8) {
                Button("重试") { store.reconnect() }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                if store.canSwitchMode && store.effectiveMode == "native" {
                    Button("改用 VNC") { store.setMode("vnc") }
                        .controlSize(.small)
                }
            }
        }
        .padding(20)
        .background(Color.black.opacity(0.75), in: RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Color.white.opacity(0.15), lineWidth: 0.7))
    }

    private func performanceHUD(_ store: RemoteDesktopStore) -> some View {
        let s = store.stats
        let healthColor: Color = {
            guard let s else { return .secondary }
            if (s.rttMs ?? 0) >= 200 || (s.engine != "vnc-bridge" && s.fps < 5) { return .red }
            if (s.rttMs ?? 0) >= 80 || (s.engine != "vnc-bridge" && s.fps < 15) { return .orange }
            return .green
        }()
        let engineTag: String = {
            guard let s else { return "采集中…" }
            if s.engine == "macos-native" { return s.codec == "h264" ? "原生 H.264" : "原生 JPEG" }
            if s.engine == "vnc-bridge" { return "VNC 原画" }
            return "VNC 转码"
        }()
        let rateText: String = {
            guard let kbps = s?.kbps else { return "—" }
            if kbps >= 1000 { return String(format: "%.1f Mbps", kbps / 1000) }
            return String(format: "%.0f KB/s", kbps / 8)
        }()

        return Button {
            store.statsExpanded.toggle()
        } label: {
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 7) {
                    Circle().fill(healthColor).frame(width: 7, height: 7)
                    Text(engineTag).font(.system(size: 11, weight: .semibold))
                    if let s {
                        if s.engine != "vnc-bridge" {
                            Text(String(format: "%.0f fps", s.fps))
                        }
                        if let rtt = s.rttMs {
                            Text("\(rtt) ms")
                        }
                        Text(rateText)
                    }
                }
                .font(.system(size: 11, design: .monospaced))

                if store.statsExpanded, let s {
                    HStack(spacing: 8) {
                        Text("\(s.srcWidth)×\(s.srcHeight) → \(s.width)×\(s.height)")
                        if let cap = s.captureMs { Text(String(format: "采集 %.1fms", cap)) }
                        if let enc = s.encodeMs { Text(String(format: "编码 %.1fms", enc)) }
                        if s.droppedFrames > 0 { Text("丢帧 \(s.droppedFrames)") }
                        if s.continuous { Text("持续推送") }
                    }
                    .font(.system(size: 10, design: .monospaced))
                    .foregroundStyle(.white.opacity(0.75))
                }
            }
            .foregroundStyle(.white)
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(Color.black.opacity(0.72), in: RoundedRectangle(cornerRadius: 8))
            .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(Color.white.opacity(0.16), lineWidth: 0.5))
        }
        .buttonStyle(.plain)
    }

    private func clipboardPopover(_ store: RemoteDesktopStore) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text("远程剪贴板").font(.headline)
                Spacer()
                Button("读取本机") {
                    clipboardDraft = NSPasteboard.general.string(forType: .string) ?? ""
                }
                .controlSize(.small)
            }
            TextEditor(text: $clipboardDraft)
                .font(.system(size: 12.5, design: .monospaced))
                .frame(height: 110)
                .overlay(RoundedRectangle(cornerRadius: 6).strokeBorder(SidebarPalette.border, lineWidth: 0.7))
            HStack {
                Button("复制到本机") {
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(clipboardDraft, forType: .string)
                    store.showToast("已复制到本机剪贴板")
                    showClipboardPopover = false
                }
                .disabled(clipboardDraft.isEmpty)
                Spacer()
                Button("发送到远程") {
                    store.sendClipboardToRemote(clipboardDraft)
                    showClipboardPopover = false
                }
                .buttonStyle(.borderedProminent)
                .disabled(clipboardDraft.isEmpty || store.viewOnly)
            }
        }
        .padding(14)
        .frame(width: 340)
    }
}

// MARK: - Native Interactive Desktop Canvas (Fit or 1:1 Scrollable, Full Mouse + Keyboard + Modifiers)

private struct DesktopInteractiveViewport: NSViewRepresentable {
    let image: CGImage
    let revision: UInt64
    let fbWidth: Int
    let fbHeight: Int
    let fitToWindow: Bool
    let viewOnly: Bool
    let onPointer: (Int, Int, UInt8) -> Void
    let onKey: (UInt32, Bool) -> Void

    func makeNSView(context: Context) -> NSScrollView {
        let scroll = NSScrollView()
        scroll.hasVerticalScroller = true
        scroll.hasHorizontalScroller = true
        scroll.autohidesScrollers = true
        scroll.backgroundColor = .black
        scroll.drawsBackground = true
        scroll.borderType = .noBorder

        let canvas = DesktopCanvasNSView()
        canvas.onPointer = onPointer
        canvas.onKey = onKey
        scroll.documentView = canvas
        return scroll
    }

    func updateNSView(_ scroll: NSScrollView, context: Context) {
        guard let canvas = scroll.documentView as? DesktopCanvasNSView else { return }
        canvas.cgImage = image
        canvas.fbWidth = fbWidth
        canvas.fbHeight = fbHeight
        canvas.fitToWindow = fitToWindow
        canvas.viewOnly = viewOnly
        canvas.onPointer = onPointer
        canvas.onKey = onKey

        let targetSize: NSSize
        if fitToWindow {
            targetSize = scroll.contentSize
        } else {
            targetSize = NSSize(
                width: max(scroll.contentSize.width, CGFloat(fbWidth)),
                height: max(scroll.contentSize.height, CGFloat(fbHeight))
            )
        }
        if canvas.frame.size != targetSize {
            canvas.frame = NSRect(origin: .zero, size: targetSize)
        }
        if canvas.lastRevision != revision {
            canvas.lastRevision = revision
            canvas.needsDisplay = true
        }
    }
}

private final class DesktopCanvasNSView: NSView {
    var cgImage: CGImage?
    var lastRevision: UInt64 = 0
    var fbWidth: Int = 1
    var fbHeight: Int = 1
    var fitToWindow: Bool = true { didSet { needsDisplay = true } }
    var viewOnly: Bool = false
    var onPointer: ((Int, Int, UInt8) -> Void)?
    var onKey: ((UInt32, Bool) -> Void)?

    private var buttonMask: UInt8 = 0
    private var activeModifiers: NSEvent.ModifierFlags = []
    private var trackingAreaRef: NSTrackingArea? = nil

    override var acceptsFirstResponder: Bool { true }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let existing = trackingAreaRef { removeTrackingArea(existing) }
        let area = NSTrackingArea(
            rect: bounds,
            options: [.mouseMoved, .activeInKeyWindow, .inVisibleRect],
            owner: self,
            userInfo: nil
        )
        addTrackingArea(area)
        trackingAreaRef = area
    }

    override func draw(_ dirtyRect: NSRect) {
        guard let ctx = NSGraphicsContext.current?.cgContext else { return }
        ctx.setFillColor(NSColor.black.cgColor)
        ctx.fill(dirtyRect)
        guard let cgImage else { return }
        ctx.interpolationQuality = fitToWindow ? .high : .none
        ctx.draw(cgImage, in: imageRect())
    }

    private func imageRect() -> NSRect {
        guard fbWidth > 0, fbHeight > 0, bounds.width > 0, bounds.height > 0 else { return bounds }
        if !fitToWindow {
            let w = CGFloat(fbWidth)
            let h = CGFloat(fbHeight)
            return NSRect(x: max(0, (bounds.width - w) / 2), y: max(0, (bounds.height - h) / 2), width: w, height: h)
        }
        let scale = min(bounds.width / CGFloat(fbWidth), bounds.height / CGFloat(fbHeight))
        let w = CGFloat(fbWidth) * scale
        let h = CGFloat(fbHeight) * scale
        return NSRect(x: (bounds.width - w) / 2, y: (bounds.height - h) / 2, width: w, height: h)
    }

    private func mappedPoint(for event: NSEvent) -> (Int, Int)? {
        let p = convert(event.locationInWindow, from: nil)
        let r = imageRect()
        guard r.width > 0, r.height > 0, r.contains(p) else { return nil }
        let nx = (p.x - r.minX) / r.width
        let ny = 1.0 - (p.y - r.minY) / r.height
        return (
            min(max(0, Int(nx * CGFloat(fbWidth))), fbWidth - 1),
            min(max(0, Int(ny * CGFloat(fbHeight))), fbHeight - 1)
        )
    }

    // MARK: - Full Mouse & Scroll Capture

    override func mouseDown(with event: NSEvent) {
        window?.makeFirstResponder(self)
        guard !viewOnly else { return }
        buttonMask |= 1
        if let (x, y) = mappedPoint(for: event) { onPointer?(x, y, buttonMask) }
    }

    override func mouseUp(with event: NSEvent) {
        guard !viewOnly else { return }
        buttonMask &= ~1
        if let (x, y) = mappedPoint(for: event) { onPointer?(x, y, buttonMask) }
    }

    override func otherMouseDown(with event: NSEvent) {
        window?.makeFirstResponder(self)
        guard !viewOnly else { return }
        buttonMask |= 2
        if let (x, y) = mappedPoint(for: event) { onPointer?(x, y, buttonMask) }
    }

    override func otherMouseUp(with event: NSEvent) {
        guard !viewOnly else { return }
        buttonMask &= ~2
        if let (x, y) = mappedPoint(for: event) { onPointer?(x, y, buttonMask) }
    }

    override func rightMouseDown(with event: NSEvent) {
        window?.makeFirstResponder(self)
        guard !viewOnly else { return }
        buttonMask |= 4
        if let (x, y) = mappedPoint(for: event) { onPointer?(x, y, buttonMask) }
    }

    override func rightMouseUp(with event: NSEvent) {
        guard !viewOnly else { return }
        buttonMask &= ~4
        if let (x, y) = mappedPoint(for: event) { onPointer?(x, y, buttonMask) }
    }

    override func mouseDragged(with event: NSEvent) {
        guard !viewOnly, let (x, y) = mappedPoint(for: event) else { return }
        onPointer?(x, y, buttonMask)
    }

    override func rightMouseDragged(with event: NSEvent) {
        guard !viewOnly, let (x, y) = mappedPoint(for: event) else { return }
        onPointer?(x, y, buttonMask)
    }

    override func otherMouseDragged(with event: NSEvent) {
        guard !viewOnly, let (x, y) = mappedPoint(for: event) else { return }
        onPointer?(x, y, buttonMask)
    }

    override func mouseMoved(with event: NSEvent) {
        guard !viewOnly, let (x, y) = mappedPoint(for: event) else { return }
        onPointer?(x, y, buttonMask)
    }

    override func scrollWheel(with event: NSEvent) {
        guard !viewOnly, let (x, y) = mappedPoint(for: event) else {
            super.scrollWheel(with: event)
            return
        }
        if abs(event.scrollingDeltaY) >= 0.5 {
            let bit: UInt8 = event.scrollingDeltaY > 0 ? 8 : 16
            onPointer?(x, y, buttonMask | bit)
            onPointer?(x, y, buttonMask)
        }
        if abs(event.scrollingDeltaX) >= 0.5 {
            let bit: UInt8 = event.scrollingDeltaX > 0 ? 32 : 64
            onPointer?(x, y, buttonMask | bit)
            onPointer?(x, y, buttonMask)
        }
    }

    // MARK: - Full Keyboard + Modifiers

    override func flagsChanged(with event: NSEvent) {
        guard !viewOnly else { return }
        let next = event.modifierFlags.intersection([.shift, .control, .option, .command])
        let diffs = DesktopKeyMapper.modifierDiff(previous: activeModifiers, current: next)
        activeModifiers = next
        for (sym, down) in diffs {
            onKey?(sym, down)
        }
    }

    override func keyDown(with event: NSEvent) {
        guard !viewOnly else { return }
        if let sym = DesktopKeyMapper.keysym(
            keyCode: event.keyCode,
            characters: event.characters,
            charactersIgnoringModifiers: event.charactersIgnoringModifiers
        ) {
            onKey?(sym, true)
        }
    }

    override func keyUp(with event: NSEvent) {
        guard !viewOnly else { return }
        if let sym = DesktopKeyMapper.keysym(
            keyCode: event.keyCode,
            characters: event.characters,
            charactersIgnoringModifiers: event.charactersIgnoringModifiers
        ) {
            onKey?(sym, false)
        }
    }

    override func resignFirstResponder() -> Bool {
        // Release any held modifiers when focus leaves the desktop canvas
        let diffs = DesktopKeyMapper.modifierDiff(previous: activeModifiers, current: [])
        activeModifiers = []
        for (sym, down) in diffs { onKey?(sym, down) }
        return super.resignFirstResponder()
    }
}
