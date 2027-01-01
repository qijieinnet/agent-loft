import AppKit
import CoreGraphics
import LoftKit
import SwiftUI

/// Pure Native macOS Remote Desktop Viewer over `/ws/desktop` (RFB 3.8 + Tight-JPEG, zero WebView).
struct RemoteDesktopSheet: View {
    @Bindable var fleet: FleetStore
    let serverProfileId: String

    @ViewState private var quality: String = "standard"
    @ViewState private var selectedScreen: Int = 0
    @ViewState private var screens: [DesktopScreenDTO] = []
    @ViewState private var statusText: String = "准备连接…"
    @ViewState private var desktopTitle: String = "远程桌面"
    @ViewState private var fbWidth: Int = 0
    @ViewState private var fbHeight: Int = 0
    @ViewState private var frameImage: NSImage? = nil
    @ViewState private var frameCount: Int = 0
    @ViewState private var client: LoftDesktopClient? = nil
    @ViewState private var streamTask: Task<Void, Never>? = nil
    @ViewState private var liveID = UUID()
    @ViewState private var backingContext: CGContext? = nil

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                Label(desktopTitle, systemImage: "display")
                    .font(.headline)
                if fbWidth > 0 && fbHeight > 0 {
                    Text("\(fbWidth)×\(fbHeight)")
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(.secondary)
                }
                Text("· \(statusText)")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)

                Spacer()

                if screens.count > 1 {
                    Picker("屏幕", selection: $selectedScreen) {
                        Text("全部屏幕").tag(0)
                        ForEach(Array(screens.enumerated()), id: \.offset) { idx, sc in
                            Text(sc.name).tag(idx + 1)
                        }
                    }
                    .frame(width: 140)
                    .controlSize(.small)
                    .onChange(of: selectedScreen) { _, _ in
                        Task { await connectDesktop() }
                    }
                }

                Picker("画质", selection: $quality) {
                    Text("流畅").tag("smooth")
                    Text("标准").tag("standard")
                    Text("高清").tag("high")
                }
                .pickerStyle(.segmented)
                .frame(width: 160)
                .controlSize(.small)
                .onChange(of: quality) { _, _ in
                    Task { await connectDesktop() }
                }

                Button("重连") {
                    Task { await connectDesktop() }
                }
                .controlSize(.small)

            }
            .padding(10)
            .background(.bar)

            Divider()

            ZStack {
                Color.black
                if let img = frameImage, fbWidth > 0, fbHeight > 0 {
                    DesktopInteractiveCanvas(
                        image: img,
                        fbWidth: fbWidth,
                        fbHeight: fbHeight,
                        onPointer: { x, y, mask in
                            Task { await client?.sendPointerEvent(x: x, y: y, buttonMask: mask) }
                        },
                        onKey: { keysym, down in
                            Task { await client?.sendKeyEvent(keysym: keysym, down: down) }
                        }
                    )
                } else {
                    VStack(spacing: 10) {
                        ProgressView()
                        Text(statusText)
                            .font(.callout)
                            .foregroundStyle(.white.opacity(0.85))
                            .multilineTextAlignment(.center)
                            .padding(.horizontal, 24)
                    }
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .frame(minWidth: 920, minHeight: 620)
        .task {
            screens = (try? await fleet.fetchDesktopScreens(serverProfileId: serverProfileId)) ?? []
            await connectDesktop()
        }
        .onDisappear {
            disconnectDesktop()
        }
    }

    private func disconnectDesktop() {
        fleet.liveRemoteSessions[liveID] = nil
        streamTask?.cancel()
        streamTask = nil
        let existing = client
        client = nil
        Task { await existing?.disconnect() }
    }

    private func connectDesktop() async {
        disconnectDesktop()
        statusText = "正在初始化远程桌面会话…"
        do {
            _ = try await fleet.prepareDesktopSession(serverProfileId: serverProfileId, mode: "vnc")
            try Task.checkCancellation()
            guard let desktopClient = fleet.makeDesktopClient(serverProfileId: serverProfileId) else {
                statusText = "当前服务器尚未登录"
                return
            }
            client = desktopClient
            let stream = await desktopClient.events()
            streamTask = Task {
                defer { if client === desktopClient { fleet.liveRemoteSessions[liveID] = nil } }
                for await event in stream {
                    guard !Task.isCancelled else { break }
                    await MainActor.run {
                        handleEvent(event)
                    }
                }
            }
            statusText = "正在握手 RFB 3.8…"
            try await desktopClient.connect(quality: quality, screen: selectedScreen)
        } catch {
            statusText = "连接失败：\(error.localizedDescription)"
        }
    }

    @MainActor
    private func handleEvent(_ event: DesktopStreamEvent) {
        switch event {
        case .ready(let w, let h, let name):
            fleet.liveRemoteSessions[liveID] = serverProfileId
            desktopTitle = name.isEmpty ? "远程桌面" : name
            resizeBackingContext(width: w, height: h)
            statusText = "已连接（原生 RFB Tight-JPEG）"

        case .resized(let w, let h):
            resizeBackingContext(width: w, height: h)

        case .jpegRect(let x, let y, let w, let h, let jpegData):
            guard let ctx = backingContext,
                  let nsImg = NSImage(data: jpegData),
                  let cgImg = nsImg.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
                return
            }
            // Flip Y coordinate from top-left RFB to bottom-left CoreGraphics
            let flippedY = fbHeight - y - h
            ctx.draw(cgImg, in: CGRect(x: x, y: flippedY, width: w, height: h))
            publishFrame(from: ctx)

        case .rawRect(let x, let y, let w, let h, let rgbaData):
            guard let ctx = backingContext, w > 0, h > 0, rgbaData.count >= w * h * 4 else { return }
            let colorSpace = CGColorSpaceCreateDeviceRGB()
            guard let provider = CGDataProvider(data: rgbaData as CFData),
                  let cgImg = CGImage(
                    width: w,
                    height: h,
                    bitsPerComponent: 8,
                    bitsPerPixel: 32,
                    bytesPerRow: w * 4,
                    space: colorSpace,
                    bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.noneSkipLast.rawValue),
                    provider: provider,
                    decode: nil,
                    shouldInterpolate: false,
                    intent: .defaultIntent
                  ) else {
                return
            }
            let flippedY = fbHeight - y - h
            ctx.draw(cgImg, in: CGRect(x: x, y: flippedY, width: w, height: h))
            publishFrame(from: ctx)

        case .disconnected(let reason):
            fleet.liveRemoteSessions[liveID] = nil
            statusText = "已断开：\(reason)"
        }
    }

    @MainActor
    private func resizeBackingContext(width: Int, height: Int) {
        guard width > 0, height > 0 else { return }
        fbWidth = width
        fbHeight = height
        let colorSpace = CGColorSpaceCreateDeviceRGB()
        backingContext = CGContext(
            data: nil,
            width: width,
            height: height,
            bitsPerComponent: 8,
            bytesPerRow: width * 4,
            space: colorSpace,
            bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue
        )
    }

    @MainActor
    private func publishFrame(from ctx: CGContext) {
        guard let img = ctx.makeImage() else { return }
        frameCount += 1
        frameImage = NSImage(cgImage: img, size: NSSize(width: fbWidth, height: fbHeight))
    }
}

/// Captures native mouse & keyboard input over the remote desktop image and maps coordinates cleanly.
private struct DesktopInteractiveCanvas: NSViewRepresentable {
    let image: NSImage
    let fbWidth: Int
    let fbHeight: Int
    let onPointer: (Int, Int, UInt8) -> Void
    let onKey: (UInt32, Bool) -> Void

    func makeNSView(context: Context) -> DesktopCanvasNSView {
        let view = DesktopCanvasNSView()
        view.onPointer = onPointer
        view.onKey = onKey
        return view
    }

    func updateNSView(_ nsView: DesktopCanvasNSView, context: Context) {
        nsView.image = image
        nsView.fbWidth = fbWidth
        nsView.fbHeight = fbHeight
        nsView.onPointer = onPointer
        nsView.onKey = onKey
        nsView.needsDisplay = true
    }
}

private final class DesktopCanvasNSView: NSView {
    var image: NSImage?
    var fbWidth: Int = 1
    var fbHeight: Int = 1
    var onPointer: ((Int, Int, UInt8) -> Void)?
    var onKey: ((UInt32, Bool) -> Void)?
    private var buttonMask: UInt8 = 0

    override var acceptsFirstResponder: Bool { true }

    override func draw(_ dirtyRect: NSRect) {
        NSColor.black.setFill()
        dirtyRect.fill()
        guard let image else { return }
        image.draw(in: fittedRect(), from: .zero, operation: .copy, fraction: 1.0)
    }

    private func fittedRect() -> NSRect {
        guard fbWidth > 0, fbHeight > 0, bounds.width > 0, bounds.height > 0 else { return bounds }
        let scale = min(bounds.width / CGFloat(fbWidth), bounds.height / CGFloat(fbHeight))
        let w = CGFloat(fbWidth) * scale
        let h = CGFloat(fbHeight) * scale
        return NSRect(x: (bounds.width - w) / 2, y: (bounds.height - h) / 2, width: w, height: h)
    }

    private func mappedPoint(for event: NSEvent) -> (Int, Int)? {
        let p = convert(event.locationInWindow, from: nil)
        let r = fittedRect()
        guard r.width > 0, r.height > 0, r.contains(p) else { return nil }
        let nx = (p.x - r.minX) / r.width
        let ny = 1.0 - (p.y - r.minY) / r.height
        return (Int(nx * CGFloat(fbWidth)), Int(ny * CGFloat(fbHeight)))
    }

    override func mouseDown(with event: NSEvent) {
        window?.makeFirstResponder(self)
        buttonMask |= 1
        if let (x, y) = mappedPoint(for: event) { onPointer?(x, y, buttonMask) }
    }

    override func mouseUp(with event: NSEvent) {
        buttonMask &= ~1
        if let (x, y) = mappedPoint(for: event) { onPointer?(x, y, buttonMask) }
    }

    override func rightMouseDown(with event: NSEvent) {
        window?.makeFirstResponder(self)
        buttonMask |= 4
        if let (x, y) = mappedPoint(for: event) { onPointer?(x, y, buttonMask) }
    }

    override func rightMouseUp(with event: NSEvent) {
        buttonMask &= ~4
        if let (x, y) = mappedPoint(for: event) { onPointer?(x, y, buttonMask) }
    }

    override func mouseDragged(with event: NSEvent) {
        if let (x, y) = mappedPoint(for: event) { onPointer?(x, y, buttonMask) }
    }

    override func mouseMoved(with event: NSEvent) {
        if let (x, y) = mappedPoint(for: event) { onPointer?(x, y, buttonMask) }
    }

    override func scrollWheel(with event: NSEvent) {
        guard let (x, y) = mappedPoint(for: event) else { return }
        let scrollBit: UInt8 = event.scrollingDeltaY > 0 ? 8 : 16
        onPointer?(x, y, buttonMask | scrollBit)
        onPointer?(x, y, buttonMask)
    }

    override func keyDown(with event: NSEvent) {
        if let sym = keysym(for: event) { onKey?(sym, true) }
    }

    override func keyUp(with event: NSEvent) {
        if let sym = keysym(for: event) { onKey?(sym, false) }
    }

    private func keysym(for event: NSEvent) -> UInt32? {
        switch event.keyCode {
        case 36: return 0xff0d // Return
        case 51: return 0xff08 // BackSpace
        case 53: return 0xff1b // Escape
        case 48: return 0xff09 // Tab
        case 123: return 0xff51 // Left
        case 124: return 0xff53 // Right
        case 125: return 0xff54 // Down
        case 126: return 0xff52 // Up
        default:
            if let scalar = event.characters?.unicodeScalars.first {
                return scalar.value < 0x100 ? scalar.value : (0x01000000 | scalar.value)
            }
            return nil
        }
    }
}
