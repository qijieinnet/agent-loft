import AppKit

// Web declares each engine as ICON.<id> = '<svg …>' or wraps a local asset in <image>.
// Keep the build independent of Node and embed the bytes in the executable, including for `swift run`.
let dom = URL(fileURLWithPath: CommandLine.arguments[1])
let output = URL(fileURLWithPath: CommandLine.arguments[2])
let source = try String(contentsOf: dom, encoding: .utf8)

func iconData(_ markup: String) throws -> (Data, Bool) {
    var svg = markup
    if let link = markup.firstMatch(of: #/new URL\(["'](\.\./[\w.-]+)["'],\s*import\.meta\.url\)/#) {
        let file = dom.deletingLastPathComponent().appending(path: String(link.1)).standardizedFileURL
        if file.pathExtension == "png" { return (try Data(contentsOf: file), false) }
        svg = try String(contentsOf: file, encoding: .utf8)
    }
    if svg.contains("<feGaussianBlur") { return (try rasterizeBlurredMark(svg), false) }
    let template = svg.contains("currentColor")
    if template { svg = svg.replacingOccurrences(of: "currentColor", with: "black") }
    let root = svg.prefix { $0 != ">" }
    var attributes = ""
    if !root.contains("xmlns=") { attributes += " xmlns=\"http://www.w3.org/2000/svg\"" }
    if !root.contains("width=") { attributes += " width=\"96\" height=\"96\"" }
    svg.insert(contentsOf: attributes, at: svg.index(svg.startIndex, offsetBy: 4))
    return (Data(svg.utf8), template)
}

var entries = [String: String]()
for line in source.split(separator: "\n") {
    let text = line.trimmingCharacters(in: .whitespaces)
    let id: String
    if let assignment = text.firstMatch(of: #/^ICON\.(\w+)\s*=/#) { id = String(assignment.1) }
    else if text.hasPrefix("laptop:") { id = "laptop" }
    else { continue }
    guard let match = text.firstMatch(of: #/<svg\b.*</svg>/#) else {
        fatalError("Unsupported Web icon declaration for \(id) in \(dom.path)")
    }
    let (data, template) = try iconData(String(match.0))
    guard NSImage(data: data) != nil else { fatalError("AppKit could not decode Web icon \(id)") }
    entries[id] = "    \"\(id)\": (\"\(data.base64EncodedString())\", \(template)),"
}
guard entries["laptop"] != nil, entries.count > 1 else { fatalError("Missing Web icon definitions in \(dom.path)") }
let result = """
// Generated from web/lib/dom.js. Do not edit.
let webEngineArt: [String: (base64: String, template: Bool)] = [
\(entries.values.sorted().joined(separator: "\n"))
]

"""
try result.write(to: output, atomically: true, encoding: .utf8)
