import AppKit
import SwiftUI
import Testing
@testable import AgentLoftMac

@MainActor
@Test("Brand colors survive inverted selection, while monochrome marks follow the current Web surface")
func engineIconColors() throws {
    _ = NSApplication.shared
    let agents = ["claude", "codex", "workbuddy", "agy", "pi", "omp", "dsh", "trae"]
    let edge = 72
    for dark in [false, true] {
        let root = VStack(spacing: 0) {
            ForEach(0..<3, id: \.self) { row in
                HStack(spacing: 0) {
                    ForEach(agents, id: \.self) { agent in
                        EngineBrandIcon(agent: agent, size: 44, tint: [SidebarPalette.soft, SidebarPalette.text, ChatColor.background][row])
                            .frame(width: CGFloat(edge), height: CGFloat(edge))
                    }
                }.background(row == 2 ? SidebarPalette.text : ChatColor.background)
            }
        }.environment(\.colorScheme, dark ? .dark : .light)
        let host = NSHostingView(rootView: root)
        host.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
        host.setFrameSize(host.fittingSize)
        host.layoutSubtreeIfNeeded()
        let rep = try #require(host.bitmapImageRepForCachingDisplay(in: host.bounds))
        host.cacheDisplay(in: host.bounds, to: rep)
        if let folder = ProcessInfo.processInfo.environment["LOFT_CHAT_RENDER"] {
            let png = try #require(rep.representation(using: .png, properties: [:]))
            try png.write(to: URL(fileURLWithPath: folder).appendingPathComponent(dark ? "engines-dark.png" : "engines-light.png"))
        }

        let cell = rep.pixelsWide / agents.count
        for (column, agent) in agents.enumerated() {
            for row in 0..<3 {
                let expected = (dark ? [180, 236, 33] : [93, 13, 255])[row]
                let background = row == 2 ? (dark ? 236 : 13) : (dark ? 33 : 255)
                var tone = background
                var red = false, green = false, blue = false
                var blended = 0
                for y in stride(from: cell / 5, to: cell * 4 / 5, by: 2) {
                    for x in stride(from: cell / 5, to: cell * 4 / 5, by: 2) {
                        guard let color = rep.colorAt(x: column * cell + x, y: row * cell + y)?.usingColorSpace(.sRGB) else { continue }
                        let r = Int((color.redComponent * 255).rounded())
                        let g = Int((color.greenComponent * 255).rounded())
                        let b = Int((color.blueComponent * 255).rounded())
                        if abs(r - background) > abs(tone - background) { tone = r }
                        if r > max(g, b) + 20 { red = true }
                        if g > r + 20 && g > b { green = true }
                        if b > r + 20 && b > g { blue = true }
                        // The Web blur blends yellow/green into the blue base, not a hard seam.
                        if (70...175).contains(r), (110...205).contains(g), (75...200).contains(b) { blended += 1 }
                    }
                }
                let context = Comment(rawValue: "\(agent) dark=\(dark), row=\(row)")
                switch agent {
                case "claude": #expect(red && !blue, context)
                case "workbuddy": #expect(green, context)
                case "agy": #expect(red && green && blue && blended > 12, context)
                case "pi", "omp": #expect(red && blue, context)
                default: #expect(abs(tone - expected) <= 3, context)
                }
            }
        }
    }
}
