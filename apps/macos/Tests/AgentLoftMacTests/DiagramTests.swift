import AppKit
import SwiftUI
import Testing
@testable import AgentLoftMac

@MainActor
@Test("Dense chart axes keep the first and last dates without dropping data categories")
func chartAxisTicks() {
    let days = (1...30).map { String(format: "2026-12-%02d", $0) }
    let ticks = ReplyChart.ticks(days, width: 720)
    #expect(ticks.first == days.first && ticks.last == days.last)
    #expect(ticks.count > 2 && ticks.count < days.count)
    #expect(ReplyChart.ticks(days, width: 150) == [days[0], days[29]])
    #expect(ReplyChart.ticks(days, width: 3200) == days)
}

@MainActor
private func diagramCapture(_ view: NSView, _ name: String) throws -> Data {
    let rep = try #require(view.bitmapImageRepForCachingDisplay(in: view.bounds))
    view.cacheDisplay(in: view.bounds, to: rep)
    let data = try #require(rep.representation(using: .png, properties: [:]))
    if let path = ProcessInfo.processInfo.environment["LOFT_CHAT_RENDER"] {
        try data.write(to: URL(fileURLWithPath: path).appendingPathComponent(name + ".png"))
    }
    return data
}

@MainActor
private func diagramMouse(_ window: NSWindow, _ type: NSEvent.EventType, _ point: CGPoint) throws {
    let event = try #require(NSEvent.mouseEvent(with: type, location: point, modifierFlags: [],
        timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
        context: nil, eventNumber: 1, clickCount: 1, pressure: 1))
    if type == .mouseMoved {
        func find(_ view: NSView) -> NSView? {
            if view.identifier?.rawValue == "ChartPointer" { return view }
            return view.subviews.lazy.compactMap { find($0) }.first
        }
        let tracker = try #require(window.contentView.flatMap(find))
        // The test window is not key. Deliver the event to its registered tracking area directly.
        try #require(tracker.trackingAreas.contains { $0.options.contains(.mouseMoved) && $0.owner === tracker })
        tracker.mouseMoved(with: event)
    } else { window.sendEvent(event) }
}

@MainActor
@Test("Native reply charts inspect dense dates and open a live zoom sheet")
func inspectReplyChart() async throws {
    _ = NSApplication.shared
    let days = (1...30).map { String(format: "\"2026-12-%02d\"", $0) }.joined(separator: ",")
    let values = (1...30).map { String(118.25 + Double($0) / 10) }.joined(separator: ",")
    let more = (1...30).map { String(80 + $0) }.joined(separator: ",")
    let source = """
    root = Chart("line", [{name: "基金份额", data: [\(values)]}, {name: "参考值", data: [\(more)]}], "最近 30 个交易日", [\(days)], "亿份")
    """
    let window = NSWindow(contentRect: NSRect(x: -4100, y: -4100, width: 780, height: 228),
                          styleMask: [.titled, .resizable], backing: .buffered, defer: false)
    let host = NSHostingView(rootView: OpenUIRendererView(source: source).textSelection(.enabled).background(.background))
    window.contentView = host
    window.orderBack(nil)
    defer {
        if let sheet = window.attachedSheet { window.endSheet(sheet) }
        window.orderOut(nil)
    }
    try await Task.sleep(for: .milliseconds(200))
    let normal = try diagramCapture(host, "chart")
    var previous = normal
    for x in [46, 360, 710] {
        let location = CGPoint(x: x, y: 140)
        try diagramMouse(window, .mouseMoved, location)
        try await Task.sleep(for: .milliseconds(90))
        let hover = try diagramCapture(host, "chart-\(x)")
        #expect(hover != normal && hover != previous)
        previous = hover
    }
    try diagramMouse(window, .mouseMoved, CGPoint(x: 360, y: 13))
    try await Task.sleep(for: .milliseconds(90))
    let cleared = try diagramCapture(host, "chart-cleared")
    #expect(cleared == normal)
    for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
        try diagramMouse(window, type, CGPoint(x: 350, y: 140))
    }
    try await Task.sleep(for: .milliseconds(360))
    let sheet = try #require(window.attachedSheet)
    let viewer = try #require(sheet.contentView)
    #expect(viewer.bounds.height > 450)
    let normalZoom = try diagramCapture(viewer, "chart-zoom")
    try diagramMouse(sheet, .mouseMoved, CGPoint(x: viewer.bounds.midX, y: viewer.bounds.midY))
    try await Task.sleep(for: .milliseconds(100))
    let zoomHover = try diagramCapture(viewer, "chart-zoom-hover")
    #expect(zoomHover != normalZoom)
    try await checkZoom(sheet, name: "chart")
}

@MainActor
private func checkZoom(_ sheet: NSWindow, name: String) async throws {
    let viewer = try #require(sheet.contentView)
    func scrollView(_ view: NSView) -> NSScrollView? {
        if let scroll = view as? NSScrollView { return scroll }
        return view.subviews.lazy.compactMap { scrollView($0) }.first
    }
    let scroll = try #require(scrollView(viewer))
    let doc = try #require(scroll.documentView)
    let initial = doc.frame.size
    #expect(initial.width <= viewer.bounds.width + 2 && initial.height <= viewer.bounds.height + 2)
    for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
        try diagramMouse(sheet, type, CGPoint(x: viewer.bounds.width - 66, y: viewer.bounds.height - 26))
    }
    try await Task.sleep(for: .milliseconds(180))
    #expect(doc.frame.width > initial.width * 1.4 || doc.frame.height > initial.height * 1.4)
    if name == "chart" {
        try diagramMouse(sheet, .mouseMoved, CGPoint(x: viewer.bounds.midX, y: viewer.bounds.midY))
        try await Task.sleep(for: .milliseconds(100))
    }
    _ = try diagramCapture(viewer, name + "-150")
    for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
        try diagramMouse(sheet, type, CGPoint(x: viewer.bounds.width - 107, y: viewer.bounds.height - 26))
    }
    try await Task.sleep(for: .milliseconds(160))
    #expect(abs(doc.frame.width - initial.width) < 2 && abs(doc.frame.height - initial.height) < 2)
}

@MainActor
@Test("A wide Mermaid flowchart opens fitted to the sheet and can zoom beyond it")
func zoomMermaid() async throws {
    _ = NSApplication.shared
    let branches = (1...7).map { "A[主节点] --> B\($0)[分支 \($0)]" }.joined(separator: "\n")
    let window = NSWindow(contentRect: NSRect(x: -4100, y: -4100, width: 720, height: 300),
                          styleMask: [.titled, .resizable], backing: .buffered, defer: false)
    let host = NSHostingView(rootView: MermaidRendererView(source: "flowchart TD\n" + branches)
        .textSelection(.enabled).background(.background))
    window.contentView = host
    window.orderBack(nil)
    defer {
        if let sheet = window.attachedSheet { window.endSheet(sheet) }
        window.orderOut(nil)
    }
    try await Task.sleep(for: .milliseconds(200))
    _ = try diagramCapture(host, "mermaid")
    for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
        try diagramMouse(window, type, CGPoint(x: 300, y: 160))
    }
    try await Task.sleep(for: .milliseconds(360))
    let sheet = try #require(window.attachedSheet)
    _ = try diagramCapture(try #require(sheet.contentView), "mermaid-zoom")
    try await checkZoom(sheet, name: "mermaid")
}
