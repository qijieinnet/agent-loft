import LoftKit
import SwiftUI

struct ChatPhotoItem: Hashable {
    let path: String
    let preview: String
    let title: String
    let detail: String

    init(path: String, preview: String = "", title: String = "", detail: String = "") {
        self.path = path
        self.preview = preview.isEmpty ? path : preview
        self.title = title
        self.detail = detail
    }

    init(_ upload: AttachmentInfo) { self.init(path: upload.path, title: upload.name) }

    var name: String { title.isEmpty ? (path as NSString).lastPathComponent : title }
}

struct ReplyGallery: Hashable {
    let items: [ChatPhotoItem]
    let title: String
    let columns: Int
    let total: Int

    enum Invalid: LocalizedError {
        case path, limit
        var errorDescription: String? {
            switch self {
            case .path: "图片需要使用服务器上的绝对路径"
            case .limit: "每组最多展示 200 张图片"
            }
        }
    }

    init(items: [ChatPhotoItem], title: String = "", columns: Int = 0, total: Int = 0) {
        self.items = items
        self.title = title
        let count = items.count
        self.columns = columns > 0 ? min(4, columns) : (count <= 1 ? 1 : count == 2 || count == 4 ? 2 : 3)
        self.total = max(total, count)
    }

    init(component: String, args: [OpenUIValue], resolve: (OpenUIValue) -> OpenUIValue) throws {
        func arg(_ n: Int) -> OpenUIValue { args.indices.contains(n) ? resolve(args[n]) : .null }
        func text(_ value: OpenUIValue?) -> String {
            guard let value, case .string(let s) = resolve(value) else { return "" }
            return s.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        func valid(_ path: String) -> Bool {
            guard path.rangeOfCharacter(from: .controlCharacters) == nil else { return false }
            if path.hasPrefix("/") { return !path.hasPrefix("//") }
            return path.prefix(3).wholeMatch(of: /[A-Za-z]:[\\\/]/) != nil
        }
        func item(_ path: String, _ preview: String, _ title: String, _ detail: String) throws -> ChatPhotoItem {
            guard valid(path), preview.isEmpty || valid(preview) else { throw Invalid.path }
            return ChatPhotoItem(path: path, preview: preview, title: title, detail: detail)
        }
        if component == "Image" {
            self.init(items: [try item(text(arg(0)), text(arg(2)), "", text(arg(1)))])
            return
        }
        guard let values = arg(0).arrayValue, values.count <= 200 else { throw Invalid.limit }
        let photos = try values.map { value in
            let raw = resolve(value)
            guard let fields = raw.objectDict else { return try item(text(raw), "", "", "") }
            let title = text(fields["title"])
            let detail = [text(fields["date"]), text(fields["caption"])].filter { !$0.isEmpty }.joined(separator: " · ")
            return try item(text(fields["src"]), text(fields["preview"]), title.isEmpty ? text(fields["name"]) : title, detail)
        }
        let count = arg(2).doubleValue ?? (args.count == 2 ? arg(1).doubleValue : nil) ?? 0
        self.init(items: photos, title: text(arg(1)), columns: Int(max(0, min(4, count.rounded()))),
                  total: Int(exactly: arg(3).doubleValue ?? 0) ?? 0)
    }

    enum Part: Equatable { case text(String), photos(ReplyGallery) }

    // Keep inline code literal and send only local image references to the reply-file endpoint.
    static func markdown(_ raw: String) -> [Part]? {
        var parts: [Part] = []
        var pending: [ChatPhotoItem] = []
        var start = raw.startIndex
        func flush() {
            if !pending.isEmpty { parts.append(.photos(ReplyGallery(items: pending))); pending = [] }
        }
        func appendText(_ slice: Substring) {
            let text = slice.trimmingCharacters(in: .whitespacesAndNewlines)
            if !text.isEmpty { flush(); parts.append(.text(text)) }
        }
        let pattern = #/`[^`\n]*`|\\!|!\[([^\]\n]*)\]\((<[^>\n]+>|(?:[^()\n]|\([^()\n]*\))+)\)/#
        for match in raw.matches(of: pattern) {
            guard let reference = match.2 else { continue }
            var path = reference.trimmingCharacters(in: .whitespaces)
            if path.hasPrefix("<"), path.hasSuffix(">") { path = String(path.dropFirst().dropLast()) }
            if let quote = path.range(of: #" ""#), path.last == "\"" { path = String(path[..<quote.lowerBound]) }
            path = path.removingPercentEncoding ?? path
            guard !path.isEmpty, !path.hasPrefix("//"), path.rangeOfCharacter(from: .controlCharacters) == nil,
                  path.hasPrefix("file:///") || path.firstMatch(of: #/^[a-zA-Z][\w+.-]*:/#) == nil else { continue }
            appendText(raw[start..<match.range.lowerBound])
            if pending.count == 200 { flush() }
            pending.append(ChatPhotoItem(path: path, title: String(match.1 ?? "")))
            start = match.range.upperBound
        }
        guard start != raw.startIndex else { return nil }
        appendText(raw[start...])
        flush()
        return parts
    }
}

struct ReplyGalleryView: View {
    let gallery: ReplyGallery
    let source: ChatPhotoSource
    @ViewState private var selected: Int? = nil
    @ViewState private var expanded = false

    var body: some View {
        let items = gallery.items
        let limit = expanded ? items.count : min(items.count, gallery.columns * 3)
        VStack(alignment: .leading, spacing: 10) {
            if !gallery.title.isEmpty || items.count > 1 {
                HStack {
                    Text(gallery.title).font(.headline).lineLimit(2)
                    Spacer()
                    Label("\(gallery.total)", systemImage: "photo.stack").font(.caption).foregroundStyle(.secondary)
                }
            }
            if items.isEmpty { Text("没有图片").foregroundStyle(.secondary) }
            LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 10, alignment: .top), count: gallery.columns), spacing: 12) {
                ForEach(0..<limit, id: \.self) { i in
                    let item = items[i]
                    Button { selected = i } label: {
                        VStack(alignment: .leading, spacing: 4) {
                            ChatThumbnail(source: source, item: item, fit: items.count == 1)
                                .aspectRatio(items.count == 1 ? 1.65 : 1.45, contentMode: .fit)
                                .clipShape(RoundedRectangle(cornerRadius: 12))
                                .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(SidebarPalette.border))
                            if !item.title.isEmpty { Text(item.title).font(.callout.weight(.medium)).lineLimit(2) }
                            if !item.detail.isEmpty { Text(item.detail).foregroundStyle(.secondary).font(.caption).lineLimit(2) }
                        }.contentShape(Rectangle())
                    }.buttonStyle(.plain).help(item.name).accessibilityLabel("预览 \(item.name)")
                }
            }
            if items.count > limit {
                Button("展开其余 \(items.count - limit) 张") { expanded = true }.buttonStyle(.link)
            }
        }
        .textSelection(.disabled)
        .loftPhotoWindow(
            gallery.title.isEmpty ? "图片预览" : gallery.title,
            isPresented: Binding(get: { selected != nil }, set: { if !$0 { selected = nil } }),
            updateKey: selected
        ) {
            if let selected { ChatPhotoViewer(source: source, items: items, start: selected) }
        }
    }
}
