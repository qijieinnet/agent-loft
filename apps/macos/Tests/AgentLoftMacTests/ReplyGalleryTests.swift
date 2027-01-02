import AppKit
import LoftKit
import SwiftUI
import Testing
@testable import AgentLoftMac

private func gallery(_ expression: String) throws -> ReplyGallery {
    let doc = try #require(OpenUIParser.parse("root = \(expression)"))
    guard case .component(let name, let args) = doc.root else { throw ReplyGallery.Invalid.path }
    return try ReplyGallery(component: name, args: args) { doc.resolve($0) }
}

@Test("Reply images preserve original paths and captions and never treat remote URLs as local files")
func replyGalleryParsing() throws {
    let single = try gallery(#"Image("/tmp/缩略 图.png", "预览", "/tmp/原图.png")"#)
    #expect(single.items == [ChatPhotoItem(path: "/tmp/缩略 图.png", preview: "/tmp/原图.png", detail: "预览")])
    let entry = #"{src:"/p/s.png",preview:"/p/l.png", title:"设计", date:"12月", caption:"终稿"}"#
    let full = try gallery("ImageGallery([" + Array(repeating: entry, count: 200).joined(separator: ",") + "], \"截图\", 2, 220)")
    #expect(full.items.last?.detail == "12月 · 终稿" && full.items.count == 200 && full.total == 220)
    let tooMany = Array(repeating: "\"/p/s.png\"", count: 201).joined(separator: ",")
    #expect(throws: ReplyGallery.Invalid.limit) { try gallery("ImageGallery([\(tooMany)])") }
    for bad in [#"Image("https://host/a.jpg")"#, #"ImageGallery([{src:"/p.png",preview:"//host/a"}])"#, #"ImageGallery(["a.png"])"#] {
        #expect(throws: ReplyGallery.Invalid.path) { try gallery(bad) }
    }
    let parts = ReplyGallery.markdown("截图 ![A](/tmp/a%20b.png)\n![](/tmp/c(2).png) 完成")
    #expect(parts == [.text("截图"), .photos(.init(items: [.init(path: "/tmp/a b.png", title: "A"), .init(path: "/tmp/c(2).png")])), .text("完成")])
    #expect(ReplyGallery.markdown("`![](/tmp/code.png)` ![](https://host/a.png)") == nil)
}

@MainActor
@Test("Native group reply renders forward-referenced OpenUI photos; direct Markdown and preview use the correct image")
func replyGalleryRendering() throws {
    _ = NSApplication.shared
    let fleet = FleetStore(credentialStore: InMemoryCredentialStore(), database: try LoftDatabase(path: ":memory:"))
    let key = "ch:g:b:topic:ask_1"
    let channel = try JSONDecoder().decode(ChannelSummary.self, from: Data(#"{"id":"g","name":"开发群"}"#.utf8))
    let text = #"""
    ```openui
    root = Stack([photos])
    photos = ImageGallery([{src:"/a.png",title:"窗口布局"},{src:"/b.png",title:"滚动状态"}],"原生界面",2,2)
    ```
    """#
    let msg = ChannelMessage(id: "m", channelId: "g", seq: 1, authorKind: "bot", authorId: "b", authorName: "马文",
                             text: text, convKey: key, status: "completed", topicId: "ask_1", createdAt: 0)
    let items = [ChatPhotoItem(path: "/a.png", title: "窗口布局"), ChatPhotoItem(path: "/b.png", title: "滚动状态")]
    for (i, color) in [NSColor.systemOrange, NSColor.systemBlue].enumerated() {
        let picture = NSImage(size: NSSize(width: 480, height: 320), flipped: false) { rect in
            color.setFill()
            rect.fill()
            return true
        }
        fleet.cacheThumbnail(picture, server: "mac", path: items[i].path, convKey: key)
        fleet.cacheThumbnail(picture, server: "mac", path: items[i].path, convKey: "web:dm")
    }
    #expect(fleet.cachedThumbnail(server: "mac", path: "/a.png") == nil)
    #expect(fleet.cachedThumbnail(server: "mac", path: "/a.png", convKey: "ch:other") == nil)
    let row = ChatRow(target: .group("mac", channel, "ask_1"), fleet: fleet, message: nil, group: msg)
    let conv = ConversationSummary(serverProfileId: "mac", key: "web:dm", title: "设计")
    let reply = ChatMessage(id: "r", convKey: conv.key, seq: 1, role: .assistant, text: "![设计](/a.png)", ts: 0)
    let direct = ChatRow(target: .direct(conv), fleet: fleet, message: reply, group: nil)
    let source = ChatPhotoSource.server(fleet, "mac", convKey: key)
    let viewer = ChatPhotoViewer(source: source, items: items, start: 1)
    func snapshot<V: View>(_ view: V, width: CGFloat, height: CGFloat, name: String) throws -> NSBitmapImageRep {
        let host = NSHostingView(rootView: view.frame(width: width, height: height).background(ChatColor.background))
        host.frame = NSRect(x: 0, y: 0, width: width, height: height)
        host.layoutSubtreeIfNeeded()
        let rep = try #require(host.bitmapImageRepForCachingDisplay(in: host.bounds))
        host.cacheDisplay(in: host.bounds, to: rep)
        if let folder = ProcessInfo.processInfo.environment["LOFT_CHAT_RENDER"], let png = rep.representation(using: .png, properties: [:]) {
            try png.write(to: URL(fileURLWithPath: folder).appendingPathComponent(name + ".png"))
        }
        return rep
    }
    func center(_ rep: NSBitmapImageRep, at fraction: Double = 0.5) throws -> NSColor {
        try #require(rep.colorAt(x: Int(Double(rep.pixelsWide) * fraction), y: rep.pixelsHigh / 2)?.usingColorSpace(.sRGB))
    }
    let group = try snapshot(row, width: 560, height: 360, name: "reply-gallery")
    #expect(try center(group, at: 0.25).redComponent > 0.9 && center(group, at: 0.25).blueComponent < 0.3)
    #expect(try center(group, at: 0.75).redComponent < 0.3 && center(group, at: 0.75).blueComponent > 0.9)
    let single = OpenUIRendererView(source: #"root = Image("/a.png", "窗口布局")"#, media: source)
    let singlePhoto = try snapshot(single, width: 390, height: 300, name: "reply-single")
    #expect(try center(singlePhoto).blueComponent < 0.3)
    let dm = try snapshot(direct, width: 390, height: 330, name: "reply-markdown")
    #expect(try center(dm).blueComponent < 0.3)
    let preview = try snapshot(viewer, width: 760, height: 520, name: "reply-preview")
    #expect(try center(preview).redComponent < 0.3 && center(preview).blueComponent > 0.9)
    if let folder = ProcessInfo.processInfo.environment["LOFT_CHAT_RENDER"] {
        let screenshots = ["conv-window-preview.png", "group-window-preview.png"].compactMap { name in
            NSImage(contentsOf: URL(fileURLWithPath: folder).appendingPathComponent(name))
        }
        if screenshots.count == 2 {
            for i in items.indices { fleet.cacheThumbnail(screenshots[i], server: "mac", path: items[i].path, convKey: key) }
            _ = try snapshot(row.padding(18), width: 760, height: 410, name: "reply-window-gallery")
            let data = try #require(screenshots[0].tiffRepresentation)
            let window = ChatPhotoViewer(source: .memory(screenshots[0], data: data), items: [ChatPhotoItem(path: "开发会话.tiff")])
            _ = try snapshot(window, width: 880, height: 620, name: "reply-window-viewer")
        }
    }
}

@Test("PhotoViewportMath handles fit without upscaling small images, cursor-anchored zoom, pan clamping, and rotation")
func photoViewportMathBehavior() {
    // Large photo fits down to viewport without exceeding 100%
    let largeFit = PhotoViewportMath.fitScale(
        imageSize: CGSize(width: 2000, height: 1000),
        viewportSize: CGSize(width: 1000, height: 600),
        inset: 0
    )
    #expect(abs(largeFit - 0.5) < 0.001)

    // Small icon/screenshot stays crisp at 100% instead of getting upscaled blurry
    let smallFit = PhotoViewportMath.fitScale(
        imageSize: CGSize(width: 240, height: 160),
        viewportSize: CGSize(width: 1000, height: 600),
        inset: 0
    )
    #expect(abs(smallFit - 1.0) < 0.001)

    // 90° rotation swaps width and height for fit calculation
    let rotatedFit = PhotoViewportMath.fitScale(
        imageSize: CGSize(width: 2000, height: 1000),
        viewportSize: CGSize(width: 1000, height: 1000),
        quarterTurns: 1,
        inset: 0
    )
    #expect(abs(rotatedFit - 0.5) < 0.001)

    // Double-click toggles Fit -> 100% for large images, Fit -> 200% for small images, and back to Fit
    #expect(abs(PhotoViewportMath.nextDoubleClickScale(currentScale: 0.5, fitScale: 0.5) - 1.0) < 0.001)
    #expect(abs(PhotoViewportMath.nextDoubleClickScale(currentScale: 1.0, fitScale: 0.5) - 0.5) < 0.001)
    #expect(abs(PhotoViewportMath.nextDoubleClickScale(currentScale: 1.0, fitScale: 1.0) - 2.0) < 0.001)
    #expect(abs(PhotoViewportMath.nextDoubleClickScale(currentScale: 2.0, fitScale: 1.0) - 1.0) < 0.001)

    // Cursor-anchored zoom keeps the hovered quadrant shifted cleanly toward the cursor and clamped inside bounds
    let zoomed = PhotoViewportMath.zoomed(
        currentScale: 0.5,
        currentOffset: .zero,
        targetScale: 1.0,
        anchorInViewport: CGPoint(x: 750, y: 300),
        viewportSize: CGSize(width: 1000, height: 600),
        imageSize: CGSize(width: 2000, height: 1000),
        fitScale: 0.5
    )
    #expect(abs(zoomed.scale - 1.0) < 0.001)
    #expect(abs(zoomed.offset.width - (-250)) < 0.01)
    #expect(abs(zoomed.offset.height - 0) < 0.01)

    // Panning cannot drag the image past its edges into empty void
    let clamped = PhotoViewportMath.clampedOffset(
        CGSize(width: 9999, height: -9999),
        scale: 1.0,
        imageSize: CGSize(width: 2000, height: 1000),
        viewportSize: CGSize(width: 1000, height: 600)
    )
    #expect(abs(clamped.width - 500) < 0.01)
    #expect(abs(clamped.height - (-200)) < 0.01)
    #expect(PhotoViewportMath.isPannable(scale: 1.0, imageSize: CGSize(width: 2000, height: 1000), viewportSize: CGSize(width: 1000, height: 600)))
    #expect(!PhotoViewportMath.isPannable(scale: 0.5, imageSize: CGSize(width: 2000, height: 1000), viewportSize: CGSize(width: 1000, height: 600)))
}

@Test("PhotoImageDecoder extracts exact pixel dimensions and alpha channel from PNG data")
func photoImageDecoderBehavior() throws {
    let rep = try #require(NSBitmapImageRep(
        bitmapDataPlanes: nil,
        pixelsWide: 320,
        pixelsHigh: 180,
        bitsPerSample: 8,
        samplesPerPixel: 4,
        hasAlpha: true,
        isPlanar: false,
        colorSpaceName: .deviceRGB,
        bytesPerRow: 0,
        bitsPerPixel: 0
    ))
    let png = try #require(rep.representation(using: .png, properties: [:]))
    let decoded = try #require(PhotoImageDecoder.decode(data: png))
    #expect(decoded.pixelSize == CGSize(width: 320, height: 180))
    #expect(decoded.hasAlpha == true)
}
