import AppKit
import SwiftUI

/// A path in an assistant reply is never a client filesystem path.
@MainActor
enum ChatPhotoSource {
    case server(FleetStore, String, convKey: String?)
    case memory(NSImage, data: Data?)

    func cached(_ path: String) -> NSImage? {
        switch self {
        case .memory(let image, _): return image
        case .server(let fleet, let server, let key): return fleet.cachedThumbnail(server: server, path: path, convKey: key)
        }
    }

    func thumbnail(_ item: ChatPhotoItem) async -> NSImage? {
        switch self {
        case .memory(let image, _): return image
        case .server(let fleet, let server, let key):
            if let image = await fleet.fetchThumbnail(server: server, path: item.path, convKey: key) { return image }
            guard !Task.isCancelled, item.path != item.preview else { return nil }
            return await fleet.fetchThumbnail(server: server, path: item.preview, convKey: key)
        }
    }

    struct Original {
        let image: NSImage
        let pixelSize: CGSize
        let hasAlpha: Bool
        let data: Data?
        let path: String
    }

    func original(_ item: ChatPhotoItem) async -> Original? {
        switch self {
        case .memory(let image, let data):
            let decoded = data.flatMap(PhotoImageDecoder.decode(data:)) ?? PhotoImageDecoder.wrap(image)
            return Original(
                image: decoded.image,
                pixelSize: decoded.pixelSize,
                hasAlpha: decoded.hasAlpha,
                data: data,
                path: item.path
            )
        case .server(let fleet, let server, let key):
            for path in item.preview == item.path ? [item.path] : [item.preview, item.path] {
                if Task.isCancelled { return nil }
                if let data = try? await fleet.chatImageData(server: server, path: path, convKey: key),
                   let decoded = PhotoImageDecoder.decode(data: data) {
                    return Original(
                        image: decoded.image,
                        pixelSize: decoded.pixelSize,
                        hasAlpha: decoded.hasAlpha,
                        data: data,
                        path: path
                    )
                }
            }
            return nil
        }
    }
}

struct ChatThumbnail: View {
    let source: ChatPhotoSource
    let item: ChatPhotoItem
    var fit = false
    @ViewState private var image: NSImage? = nil
    @ViewState private var failed = false

    var body: some View {
        GeometryReader { proxy in
            ZStack {
                ChatColor.soft
                if let bitmap = image ?? source.cached(item.path) {
                    Image(nsImage: bitmap).resizable().aspectRatio(contentMode: fit ? .fit : .fill)
                        .frame(width: proxy.size.width, height: proxy.size.height, alignment: fit ? .center : .top)
                } else if failed {
                    Image(systemName: "photo.badge.exclamationmark").foregroundStyle(.secondary)
                } else { ProgressView().controlSize(.small) }
            }.frame(width: proxy.size.width, height: proxy.size.height).clipped()
        }
        .task(id: item) {
            failed = false
            image = nil
            let result = await source.thumbnail(item)
            guard !Task.isCancelled else { return }
            image = result
            failed = result == nil
        }
    }
}

struct ChatPhotoViewer: View {
    @Environment(\.closeLoftWindow) private var closeWindow
    @Environment(\.loftWindowStyle) private var windowStyle
    @Environment(\.setLoftWindowTitle) private var setWindowTitle

    let source: ChatPhotoSource
    let items: [ChatPhotoItem]
    @ViewState private var index: Int
    @ViewState private var originalCache: [Int: ChatPhotoSource.Original] = [:]
    @ViewState private var isLoadingOriginal = false
    @ViewState private var failed = false
    @ViewState private var retry = 0
    @ViewState private var saveError: String? = nil

    // Viewport state reported from PhotoCanvasView
    @ViewState private var currentScale: CGFloat = 1
    @ViewState private var currentFitScale: CGFloat = 1
    @ViewState private var quarterTurns: Int = 0
    @ViewState private var canvasCommand: PhotoCanvasCommand? = nil
    @ViewState private var commandSeq: Int = 0

    // HUD visibility & transient feedback
    @ViewState private var chromeVisible = true
    @ViewState private var feedbackText: String? = nil
    @ViewState private var copiedFeedback = false
    @ViewState private var feedbackGeneration = 0

    private static let maxCachedOriginals = 24

    init(source: ChatPhotoSource, items: [ChatPhotoItem], start: Int = 0) {
        self.source = source
        self.items = items
        let clamped = items.isEmpty ? 0 : min(max(0, start), items.count - 1)
        _index = ViewState(wrappedValue: clamped)
    }

    private var item: ChatPhotoItem { items[index] }
    private var currentOriginal: ChatPhotoSource.Original? { originalCache[index] }
    private var displayedImage: NSImage? { currentOriginal?.image ?? source.cached(item.path) }
    private var displayedPixelSize: CGSize {
        if let orig = currentOriginal { return orig.pixelSize }
        if let cached = source.cached(item.path) { return PhotoImageDecoder.pixelSize(of: cached) }
        return .zero
    }
    private var displayedHasAlpha: Bool { currentOriginal?.hasAlpha ?? false }
    private var isNearFit: Bool {
        abs(currentScale - currentFitScale) <= max(0.02, currentFitScale * 0.03)
    }
    private var scaleBounds: ClosedRange<CGFloat> {
        PhotoViewportMath.scaleBounds(fitScale: currentFitScale)
    }

    var body: some View {
        if items.isEmpty {
            ContentUnavailableView("暂无可预览的图片", systemImage: "photo")
                .frame(minWidth: 420, minHeight: 320)
        } else {
            viewerBody
        }
    }

    private var viewerBody: some View {
        ZStack {
            LinearGradient(
                colors: [Color(white: 0.115), Color(white: 0.065)],
                startPoint: .top,
                endPoint: .bottom
            )
            .ignoresSafeArea()

            // Full-bleed interactive AppKit canvas
            PhotoCanvasView(
                image: displayedImage,
                pixelSize: displayedPixelSize,
                hasAlpha: displayedHasAlpha,
                photoIdentity: "\(index)::\(item.path)::\(item.preview)",
                canNavigate: items.count > 1,
                command: canvasCommand,
                onMetricsChange: { scale, fitScale, turns, fromGesture in
                    currentScale = scale
                    currentFitScale = fitScale
                    quarterTurns = turns
                    if fromGesture {
                        showTransientFeedback("\(Int((scale * 100).rounded()))%", duration: 0.9)
                    }
                },
                onToggleChrome: {
                    withAnimation(.easeInOut(duration: 0.18)) {
                        chromeVisible.toggle()
                    }
                },
                onNavigate: { delta in move(to: index + delta) },
                onJumpBoundary: { first in move(to: first ? 0 : items.count - 1) },
                onClose: { closeWindow() },
                onCopy: copyImage,
                onSave: save,
                onOpenExternal: openInExternalApp
            )
            .ignoresSafeArea()

            // Empty / Loading / Error fallback when neither original nor thumbnail is ready
            if displayedImage == nil {
                if failed {
                    VStack(spacing: 12) {
                        Image(systemName: "photo.badge.exclamationmark")
                            .font(.system(size: 36, weight: .light))
                            .foregroundStyle(.secondary)
                        Text("图片无法加载")
                            .font(.headline)
                        Button {
                            retry += 1
                        } label: {
                            Label("重新加载", systemImage: "arrow.clockwise")
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(.white.opacity(0.18))
                    }
                } else {
                    ProgressView()
                        .controlSize(.regular)
                        .tint(.white)
                }
            }

            // Floating HUD (top bar, side navigation arrows, bottom caption & filmstrip)
            if chromeVisible {
                floatingChrome
                    .transition(.opacity)
            }

            // Transient zoom / copy / save pill feedback
            if let feedbackText {
                VStack {
                    Spacer()
                    Text(feedbackText)
                        .font(.callout.weight(.medium).monospacedDigit())
                        .foregroundStyle(.white)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 7)
                        .background(.black.opacity(0.72), in: Capsule())
                        .overlay(Capsule().strokeBorder(.white.opacity(0.14), lineWidth: 0.5))
                        .shadow(color: .black.opacity(0.35), radius: 10, y: 4)
                        .padding(.bottom, items.count > 1 ? 86 : 28)
                }
                .allowsHitTesting(false)
                .transition(.opacity.combined(with: .scale(scale: 0.96)))
            }
        }
        .frame(minWidth: 520, idealWidth: 980, maxWidth: .infinity, minHeight: 380, idealHeight: 680, maxHeight: .infinity)
        .foregroundStyle(.white)
        .environment(\.colorScheme, .dark)
        .task(id: LoadID(index: index, retry: retry)) {
            syncWindowTitle()
            await loadCurrentAndPrefetch()
        }
        .alert("操作失败", isPresented: Binding(get: { saveError != nil }, set: { if !$0 { saveError = nil } })) {
            Button("好") {}
        } message: {
            Text(saveError ?? "")
        }
    }

    // MARK: - Floating Chrome

    private var floatingChrome: some View {
        ZStack {
            // Left / Right floating navigation arrows
            if items.count > 1 {
                HStack {
                    PhotoNavArrow(systemImage: "chevron.left", help: "上一张 (←)", disabled: index == 0) {
                        move(to: index - 1)
                    }
                    Spacer()
                    PhotoNavArrow(systemImage: "chevron.right", help: "下一张 (→)", disabled: index == items.count - 1) {
                        move(to: index + 1)
                    }
                }
                .padding(.horizontal, 16)
            }

            VStack(spacing: 0) {
                topBar
                Spacer(minLength: 0)
                if !item.detail.isEmpty || items.count > 1 {
                    bottomTray
                }
            }
        }
    }

    private var topBar: some View {
        HStack(spacing: 10) {
            if windowStyle != .mediaLightbox {
                PhotoBarButton(icon: "xmark", help: "关闭 (Esc)") { closeWindow() }
                    .background(.white.opacity(0.1), in: Circle())
            }

            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 8) {
                    Text(item.name)
                        .font(.subheadline.weight(.semibold))
                        .lineLimit(1)
                        .truncationMode(.middle)
                        .help(item.name)
                    if items.count > 1 {
                        Text("\(index + 1) / \(items.count)")
                            .font(.caption.monospacedDigit().weight(.medium))
                            .foregroundStyle(.white.opacity(0.75))
                            .padding(.horizontal, 7)
                            .padding(.vertical, 2)
                            .background(.white.opacity(0.12), in: Capsule())
                    }
                    if isLoadingOriginal && displayedImage != nil {
                        ProgressView()
                            .controlSize(.mini)
                            .tint(.white.opacity(0.7))
                            .help("正在加载原图…")
                    }
                }
                if let meta = imageMetadataText {
                    Text(meta)
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(.white.opacity(0.55))
                        .lineLimit(1)
                }
            }

            if windowStyle == .mediaLightbox {
                PhotoWindowDragArea()
                    .frame(minWidth: 12, maxWidth: .infinity, minHeight: 28, maxHeight: 32)
            } else {
                Spacer(minLength: 12)
            }

            // Zoom control capsule
            HStack(spacing: 0) {
                PhotoBarButton(icon: "minus", help: "缩小 (-)", disabled: displayedImage == nil || currentScale <= scaleBounds.lowerBound + 0.001) {
                    sendCommand(.zoomOut)
                }
                Button {
                    sendCommand(isNearFit ? .zoomActual : .zoomFit)
                } label: {
                    Text("\(Int((currentScale * 100).rounded()))%")
                        .font(.caption.weight(.medium).monospacedDigit())
                        .frame(width: 48, height: 28)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(displayedImage == nil)
                .help(isNearFit ? "实际大小 100% (1)" : "适应窗口 (0)")

                PhotoBarButton(icon: "plus", help: "放大 (+)", disabled: displayedImage == nil || currentScale >= scaleBounds.upperBound - 0.001) {
                    sendCommand(.zoomIn)
                }
                Divider()
                    .frame(height: 14)
                    .overlay(.white.opacity(0.18))
                    .padding(.horizontal, 2)
                PhotoBarButton(
                    icon: isNearFit ? "1.magnifyingglass" : "arrow.down.right.and.arrow.up.left",
                    help: isNearFit ? "实际大小 100% (1)" : "适应窗口 (0)",
                    disabled: displayedImage == nil
                ) {
                    sendCommand(isNearFit ? .zoomActual : .zoomFit)
                }
            }
            .padding(.horizontal, 4)
            .background(.black.opacity(0.42), in: Capsule())
            .overlay(Capsule().strokeBorder(.white.opacity(0.14), lineWidth: 0.5))

            // Utility action capsule
            HStack(spacing: 2) {
                PhotoBarButton(icon: "rotate.right", help: "向右旋转 90° (R)", disabled: displayedImage == nil) {
                    sendCommand(.rotate(1))
                }
                PhotoBarButton(
                    icon: copiedFeedback ? "checkmark" : "doc.on.doc",
                    tint: copiedFeedback ? .green : .white,
                    help: "复制图片 (⌘C)",
                    disabled: displayedImage == nil
                ) {
                    copyImage()
                }
                if currentOriginal?.data != nil || displayedImage != nil {
                    PhotoBarButton(icon: "arrow.up.forward.app", help: "在「预览」中打开 (⌘O)", disabled: displayedImage == nil) {
                        openInExternalApp()
                    }
                }
                if failed {
                    PhotoBarButton(icon: "arrow.clockwise", help: "重新加载原图") { retry += 1 }
                } else {
                    PhotoBarButton(
                        icon: "arrow.down.to.line",
                        help: "另存为 (⌘S)",
                        disabled: currentOriginal?.data == nil && displayedImage == nil
                    ) {
                        save()
                    }
                }
            }
            .padding(.horizontal, 4)
            .background(.black.opacity(0.42), in: Capsule())
            .overlay(Capsule().strokeBorder(.white.opacity(0.14), lineWidth: 0.5))
        }
        .padding(.leading, windowStyle == .mediaLightbox ? 78 : 14)
        .padding(.trailing, 14)
        .padding(.top, windowStyle == .mediaLightbox ? 10 : 12)
        .padding(.bottom, 16)
        .background(
            LinearGradient(
                colors: [.black.opacity(0.68), .black.opacity(0.32), .clear],
                startPoint: .top,
                endPoint: .bottom
            )
            .allowsHitTesting(false)
        )
    }

    private var bottomTray: some View {
        VStack(spacing: 10) {
            if !item.detail.isEmpty {
                Text(item.detail)
                    .font(.callout)
                    .foregroundStyle(.white.opacity(0.86))
                    .lineLimit(2)
                    .multilineTextAlignment(.center)
                    .textSelection(.enabled)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 6)
                    .background(.black.opacity(0.46), in: Capsule())
                    .padding(.horizontal, 24)
            }
            if items.count > 1 {
                filmstrip
            }
        }
        .padding(.top, 18)
        .padding(.bottom, 14)
        .frame(maxWidth: .infinity)
        .background(
            LinearGradient(
                colors: [.clear, .black.opacity(0.42), .black.opacity(0.72)],
                startPoint: .top,
                endPoint: .bottom
            )
            .allowsHitTesting(false)
        )
    }

    private var filmstrip: some View {
        ScrollViewReader { proxy in
            ScrollView(.horizontal, showsIndicators: false) {
                LazyHStack(spacing: 8) {
                    ForEach(items.indices, id: \.self) { i in
                        Button { move(to: i) } label: {
                            ChatThumbnail(source: source, item: items[i])
                                .frame(width: 54, height: 40)
                                .clipShape(RoundedRectangle(cornerRadius: 6))
                                .padding(2)
                                .overlay(
                                    RoundedRectangle(cornerRadius: 8)
                                        .strokeBorder(i == index ? .white : .white.opacity(0.14), lineWidth: i == index ? 2 : 0.75)
                                )
                                .opacity(i == index ? 1 : 0.62)
                                .scaleEffect(i == index ? 1.04 : 1)
                        }
                        .buttonStyle(.plain)
                        .id(i)
                        .help(items[i].name)
                        .animation(.easeOut(duration: 0.14), value: index)
                    }
                }
                .padding(.horizontal, 18)
                .containerRelativeFrame(.horizontal) { width, _ in max(width, CGFloat(items.count * 66 + 28)) }
            }
            .frame(height: 50)
            .onChange(of: index, initial: true) { _, i in
                withAnimation(.easeOut(duration: 0.18)) {
                    proxy.scrollTo(i, anchor: .center)
                }
            }
        }
    }

    // MARK: - Metadata & Actions

    private var imageMetadataText: String? {
        guard displayedPixelSize.width > 0, displayedPixelSize.height > 0 else { return nil }
        let eff = PhotoViewportMath.effectiveImageSize(displayedPixelSize, quarterTurns: quarterTurns)
        var parts = ["\(Int(eff.width.rounded())) × \(Int(eff.height.rounded()))"]
        if let bytes = currentOriginal?.data?.count, bytes > 0 {
            parts.append(ByteCountFormatter.string(fromByteCount: Int64(bytes), countStyle: .file))
        }
        return parts.joined(separator: " · ")
    }

    private struct LoadID: Equatable { let index, retry: Int }

    private func loadCurrentAndPrefetch() async {
        let selected = index
        failed = false

        if originalCache[selected] == nil {
            isLoadingOriginal = true
            let result = await source.original(items[selected])
            guard !Task.isCancelled else { return }
            isLoadingOriginal = false
            if let result {
                storeOriginal(result, for: selected)
            } else if index == selected {
                failed = true
                return
            }
        } else {
            isLoadingOriginal = false
        }

        // Silently prefetch neighbors so next/previous navigation feels instantaneous
        let neighbors = [selected + 1, selected - 1].filter { items.indices.contains($0) && originalCache[$0] == nil }
        for neighbor in neighbors {
            if Task.isCancelled { return }
            if let prefetched = await source.original(items[neighbor]) {
                guard !Task.isCancelled else { return }
                storeOriginal(prefetched, for: neighbor)
            }
        }
    }

    private func storeOriginal(_ value: ChatPhotoSource.Original, for idx: Int) {
        originalCache[idx] = value
        if originalCache.count > Self.maxCachedOriginals {
            let victims = originalCache.keys
                .filter { $0 != index }
                .sorted { abs($0 - index) > abs($1 - index) }
            for key in victims.prefix(originalCache.count - Self.maxCachedOriginals) {
                originalCache.removeValue(forKey: key)
            }
        }
    }

    private func move(to next: Int) {
        guard items.indices.contains(next), next != index else { return }
        failed = false
        quarterTurns = 0
        index = next
        syncWindowTitle()
    }

    private func syncWindowTitle() {
        guard items.indices.contains(index) else { return }
        let title = items.count > 1 ? "\(item.name) (\(index + 1) / \(items.count))" : item.name
        setWindowTitle(title)
    }

    private func sendCommand(_ kind: PhotoCanvasCommand.Kind) {
        commandSeq += 1
        canvasCommand = PhotoCanvasCommand(id: commandSeq, kind: kind)
    }

    private func exportData() -> Data? {
        if let data = currentOriginal?.data { return data }
        guard let image = displayedImage,
              let tiff = image.tiffRepresentation,
              let rep = NSBitmapImageRep(data: tiff) else { return nil }
        return rep.representation(using: .png, properties: [:])
    }

    private func suggestedFilename() -> String {
        let base = (currentOriginal?.path ?? item.path) as NSString
        let last = base.lastPathComponent
        if !last.isEmpty { return last }
        let fallback = item.name.trimmingCharacters(in: .whitespacesAndNewlines)
        return fallback.isEmpty ? "image.png" : (fallback.contains(".") ? fallback : "\(fallback).png")
    }

    private func copyImage() {
        guard let image = displayedImage else { return }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.writeObjects([image])
        copiedFeedback = true
        showTransientFeedback("已复制图片", duration: 1.2)
        Task {
            try? await Task.sleep(for: .seconds(1.2))
            copiedFeedback = false
        }
    }

    private func save() {
        guard let data = exportData() else { return }
        let panel = NSSavePanel()
        panel.nameFieldStringValue = suggestedFilename()
        guard panel.runModal() == .OK, let url = panel.url else { return }
        do {
            try data.write(to: url, options: .atomic)
            showTransientFeedback("已保存", duration: 1.3)
        } catch {
            saveError = error.localizedDescription
        }
    }

    private func openInExternalApp() {
        guard let data = exportData() else { return }
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("agent-loft-photo-preview", isDirectory: true)
        do {
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            let name = suggestedFilename()
            let ext = (name as NSString).pathExtension
            let stem = (name as NSString).deletingPathExtension
            let safeName = "\(stem.isEmpty ? "image" : stem)-\(UUID().uuidString.prefix(6)).\(ext.isEmpty ? "png" : ext)"
            let url = dir.appendingPathComponent(safeName)
            try data.write(to: url, options: .atomic)
            NSWorkspace.shared.open(url)
        } catch {
            saveError = "无法用外部应用打开：\(error.localizedDescription)"
        }
    }

    private func showTransientFeedback(_ text: String, duration: Double) {
        feedbackGeneration += 1
        let gen = feedbackGeneration
        withAnimation(.easeOut(duration: 0.14)) {
            feedbackText = text
        }
        Task {
            try? await Task.sleep(for: .seconds(duration))
            guard feedbackGeneration == gen else { return }
            withAnimation(.easeIn(duration: 0.2)) {
                feedbackText = nil
            }
        }
    }
}

private struct PhotoBarButton: View {
    let icon: String
    var tint: Color = .white
    let help: String
    var disabled: Bool = false
    let action: () -> Void
    @ViewState private var hovered = false

    var body: some View {
        Button(action: action) {
            Image(systemName: icon)
                .font(.system(size: 13, weight: .medium))
                .foregroundStyle(tint.opacity(disabled ? 0.35 : 0.95))
                .frame(width: 28, height: 28)
                .background(hovered && !disabled ? .white.opacity(0.14) : .clear, in: Circle())
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .disabled(disabled)
        .onHover { hovered = $0 }
        .help(help)
    }
}

private struct PhotoNavArrow: View {
    let systemImage: String
    let help: String
    let disabled: Bool
    let action: () -> Void
    @ViewState private var hovered = false

    var body: some View {
        Button(action: action) {
            Image(systemName: systemImage)
                .font(.system(size: 16, weight: .semibold))
                .foregroundStyle(.white.opacity(disabled ? 0.28 : 0.95))
                .frame(width: 40, height: 40)
                .background(
                    (hovered && !disabled ? Color.black.opacity(0.68) : Color.black.opacity(0.42)),
                    in: Circle()
                )
                .overlay(Circle().strokeBorder(.white.opacity(disabled ? 0.08 : 0.18), lineWidth: 0.75))
                .shadow(color: .black.opacity(0.32), radius: 8, y: 2)
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .disabled(disabled)
        .opacity(disabled ? 0.45 : 1)
        .onHover { hovered = $0 }
        .help(help)
    }
}

private struct PhotoWindowDragArea: NSViewRepresentable {
    func makeNSView(context: Context) -> DragNSView { DragNSView() }
    func updateNSView(_ nsView: DragNSView, context: Context) {}

    final class DragNSView: NSView {
        override func mouseDown(with event: NSEvent) {
            if event.clickCount == 2 {
                window?.performZoom(nil)
            } else {
                window?.performDrag(with: event)
            }
        }
    }
}
