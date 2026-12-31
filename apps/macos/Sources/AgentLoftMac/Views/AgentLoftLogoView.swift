import AppKit
import SwiftUI

/// Official Agent Loft 3-arm rotor ("汇合") brand mark matching `web/icon.svg` and `desktop/assets/trayTemplate.png`.
enum AgentLoftLogoGeometry {
    static let armRect = CGRect(x: -33, y: -133, width: 66, height: 139)
    static let armCornerRadius: CGFloat = 33
    static let centerHoleRadius: CGFloat = 21
    static let visualWidth: CGFloat = 239.2
    static let opticalCenterOffsetY: CGFloat = 25

    static let armAnglesDegrees: [CGFloat] = [0, 120, 240]
    static let armColors: [NSColor] = [
        NSColor(srgbRed: 1.0, green: 0.455, blue: 0.267, alpha: 1.0), // #FF7444
        NSColor(srgbRed: 1.0, green: 0.694, blue: 0.357, alpha: 1.0), // #FFB15B
        NSColor(srgbRed: 0.965, green: 0.325, blue: 0.392, alpha: 1.0), // #F65364
    ]
}

@MainActor
enum AgentLoftLogoImage {
    /// Monochrome template image for the macOS menu bar (`18×22` pt, or `38×22` pt with pending-approval bell).
    static func menuBarTemplate(alert: Bool = false) -> NSImage {
        let iconSize: CGFloat = 18
        let width: CGFloat = alert ? 38 : iconSize
        let image = NSImage(size: NSSize(width: width, height: 22), flipped: true) { _ in
            guard let cg = NSGraphicsContext.current?.cgContext else { return false }
            var x: CGFloat = 0
            if alert {
                NSImage(systemSymbolName: "bell.badge.fill", accessibilityDescription: nil)?
                    .draw(in: NSRect(x: 0, y: 3, width: 16, height: 16), from: .zero,
                          operation: .sourceOver, fraction: 1, respectFlipped: true, hints: nil)
                x += 20
            }
            drawRotor(
                in: cg,
                center: CGPoint(x: x + iconSize / 2, y: 11),
                boxSize: 16.5,
                monochromeColor: .black
            )
            return true
        }
        image.isTemplate = true
        return image
    }

    /// Full-color rotor rendered as an `NSImage` (useful for tests, previews, and AppKit contexts).
    static func colorMark(size: CGFloat) -> NSImage {
        let image = NSImage(size: NSSize(width: size, height: size), flipped: true) { _ in
            guard let cg = NSGraphicsContext.current?.cgContext else { return false }
            drawRotor(
                in: cg,
                center: CGPoint(x: size / 2, y: size / 2),
                boxSize: size * 0.92,
                monochromeColor: nil
            )
            return true
        }
        image.isTemplate = false
        return image
    }

    static func drawRotor(
        in cg: CGContext,
        center: CGPoint,
        boxSize: CGFloat,
        monochromeColor: NSColor?
    ) {
        let scale = boxSize / AgentLoftLogoGeometry.visualWidth
        let armPath = CGPath(
            roundedRect: AgentLoftLogoGeometry.armRect,
            cornerWidth: AgentLoftLogoGeometry.armCornerRadius,
            cornerHeight: AgentLoftLogoGeometry.armCornerRadius,
            transform: nil
        )
        let holeRadius = AgentLoftLogoGeometry.centerHoleRadius
        let holeRect = CGRect(
            x: -holeRadius,
            y: -holeRadius,
            width: holeRadius * 2,
            height: holeRadius * 2
        )

        cg.saveGState()
        cg.beginTransparencyLayer(auxiliaryInfo: nil)
        cg.translateBy(x: center.x, y: center.y + AgentLoftLogoGeometry.opticalCenterOffsetY * scale)
        cg.scaleBy(x: scale, y: scale)

        for (index, degrees) in AgentLoftLogoGeometry.armAnglesDegrees.enumerated() {
            cg.saveGState()
            cg.rotate(by: degrees * .pi / 180)
            let fill = monochromeColor ?? AgentLoftLogoGeometry.armColors[index]
            cg.setFillColor(fill.cgColor)
            cg.addPath(armPath)
            cg.fillPath()
            cg.restoreGState()
        }

        cg.setBlendMode(.clear)
        cg.fillEllipse(in: holeRect)
        cg.endTransparencyLayer()
        cg.restoreGState()
    }
}

/// SwiftUI view rendering the official 3-color Agent Loft rotor mark.
struct AgentLoftBrandMark: View {
    var size: CGFloat = 18

    var body: some View {
        Canvas { context, canvasSize in
            context.withCGContext { cg in
                AgentLoftLogoImage.drawRotor(
                    in: cg,
                    center: CGPoint(x: canvasSize.width / 2, y: canvasSize.height / 2),
                    boxSize: min(canvasSize.width, canvasSize.height) * 0.92,
                    monochromeColor: nil
                )
            }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}
