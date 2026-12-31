import AppKit
import Accelerate

// NSImage ignores feGaussianBlur. Antigravity layers blurred shapes over one opaque
// silhouette using a matching alpha mask. Bake those layers once in sRGB at build time.
func rasterizeBlurredMark(_ source: String) throws -> Data {
    let doc = try XMLDocument(xmlString: source)
    guard let root = doc.rootElement(), let base = root.elements(forName: "path").first,
          let group = root.elements(forName: "g").first,
          group.attribute(forName: "mask") != nil,
          let width = root.attribute(forName: "width")?.stringValue.flatMap(Int.init),
          let height = root.attribute(forName: "height")?.stringValue.flatMap(Int.init) else {
        fatalError("Expected an SVG silhouette with masked blur layers")
    }
    let space = CGColorSpace(name: CGColorSpace.sRGB)!
    func canvas(_ w: Int, _ h: Int) -> CGContext {
        CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0,
                  space: space, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
    }
    func pixels(_ context: CGContext) -> vImage_Buffer {
        vImage_Buffer(data: context.data, height: vImagePixelCount(context.height),
                      width: vImagePixelCount(context.width), rowBytes: context.bytesPerRow)
    }
    func layer(_ shape: XMLElement, padding: Int = 0) -> CGContext {
        // The artwork extends past the view box. Blur it before clipping to the original bounds.
        let w = width + padding * 2, h = height + padding * 2
        let svg = """
        <svg xmlns="http://www.w3.org/2000/svg" width="\(w)" height="\(h)" viewBox="-\(padding) -\(padding) \(w) \(h)">
          \(shape.xmlString)
        </svg>
        """
        guard let bitmap = NSImage(data: Data(svg.utf8))?.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
            fatalError("Cannot render SVG layer: \(shape.name ?? "unknown")")
        }
        let context = canvas(w, h)
        context.draw(bitmap, in: CGRect(x: 0, y: 0, width: w, height: h))
        return context
    }
    var radii: [String: Double] = [:]
    for filter in root.elements(forName: "defs").flatMap({ $0.elements(forName: "filter") }) {
        if let id = filter.attribute(forName: "id")?.stringValue,
           let radius = filter.elements(forName: "feGaussianBlur").first?.attribute(forName: "stdDeviation")?.stringValue {
            radii["url(#\(id))"] = Double(radius)
        }
    }
    let result = layer(base)
    result.setBlendMode(.sourceAtop)
    let layers = group.elements(forName: "g")
    guard !layers.isEmpty else { fatalError("Missing SVG blur layers") }
    for item in layers {
        guard let reference = item.attribute(forName: "filter")?.stringValue, let radius = radii[reference],
              let shape = item.children?.first(where: { $0.kind == .element }) as? XMLElement else {
            fatalError("Unsupported layer in filtered Web icon")
        }
        let padding = Int(ceil(radius * 3))
        let image = layer(shape, padding: padding)
        let blurred = canvas(image.width, image.height)
        var input = pixels(image), output = pixels(blurred)
        // SVG's three-box approximation for a Gaussian, on the CPU even on a headless build runner.
        let diameter = UInt32((radius * 3 * sqrt(2 * Double.pi) / 4).rounded()) | 1
        for _ in 0..<3 {
            guard vImageBoxConvolve_ARGB8888(&input, &output, nil, 0, 0, diameter, diameter,
                                              nil, vImage_Flags(kvImageEdgeExtend)) == kvImageNoError else {
                fatalError("Cannot blur SVG layer")
            }
            swap(&input, &output)
        }
        result.draw(blurred.makeImage()!, in: CGRect(x: -padding, y: -padding, width: image.width, height: image.height))
    }
    guard let png = NSBitmapImageRep(cgImage: result.makeImage()!).representation(using: .png, properties: [:]) else {
        fatalError("Cannot encode filtered Web icon")
    }
    return png
}
