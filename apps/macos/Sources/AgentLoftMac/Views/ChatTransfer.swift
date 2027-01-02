import AppKit
import CoreTransferable
import ImageIO
import UniformTypeIdentifiers

/// A Finder item can advertise both its URL and several image previews. Accept exactly
/// one representation per item, preferring the original file (including its filename).
enum ChatTransfer: Transferable {
    case file(URL)
    case image(Data)

    static var transferRepresentation: some TransferRepresentation {
        DataRepresentation(importedContentType: .fileURL) { data in
            guard let url = URL(dataRepresentation: data, relativeTo: nil), url.isFileURL else {
                throw CocoaError(.fileReadUnsupportedScheme)
            }
            return Self.file(url)
        }
        DataRepresentation(importedContentType: .image) { Self.image($0) }
    }

    private static let imageTypes: [NSPasteboard.PasteboardType] = {
        let types = CGImageSourceCopyTypeIdentifiers() as? [String] ?? []
        let preferred: [NSPasteboard.PasteboardType] = [.png, .init(UTType.jpeg.identifier), .tiff]
        return preferred + types.compactMap { id in
            let type = NSPasteboard.PasteboardType(id)
            guard !preferred.contains(type), UTType(id)?.conforms(to: .image) == true else { return nil }
            return type
        }
    }()

    static let pasteboardTypes = [.fileURL] + imageTypes

    private static let richTextTypes: [NSPasteboard.PasteboardType] = [
        .rtf, .rtfd, .tabularText, .html
    ]

    init?(_ item: NSPasteboardItem) {
        if let value = item.string(forType: .fileURL), let url = URL(string: value), url.isFileURL {
            self = .file(url)
            return
        }
        // Office / spreadsheet / rich-text apps attach a TIFF/PNG preview alongside RTF/tabular text.
        // Prefer pasting text in that case so copying cells or formatted text does not upload a screenshot.
        if (item.availableType(from: Self.richTextTypes) ?? Self.richTextTypes.first(where: { item.types.contains($0) })) != nil,
           let plain = item.string(forType: .string),
           !plain.isEmpty {
            return nil
        }
        guard let type = item.availableType(from: Self.imageTypes) ?? Self.imageTypes.first(where: { item.types.contains($0) }),
              let data = item.data(forType: type) else { return nil }
        self = .image(data)
    }

    @MainActor
    static func receive(_ items: some Sequence<Self>, addFiles: ([URL]) -> Void, pasteImage: (Data) -> Void) -> Bool {
        var files: [URL] = []
        var seen = Set<URL>()
        var received = false
        for item in items {
            switch item {
            case .file(let url):
                if seen.insert(url.standardizedFileURL).inserted { files.append(url) }
            case .image(let data):
                if !files.isEmpty {
                    addFiles(files)
                    files.removeAll(keepingCapacity: true)
                }
                pasteImage(data)
            }
            received = true
        }
        if !files.isEmpty { addFiles(files) }
        return received
    }
}
