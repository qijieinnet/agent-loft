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
        let data: Data?
        let path: String
    }

    func original(_ item: ChatPhotoItem) async -> Original? {
        switch self {
        case .memory(let image, let data): return Original(image: image, data: data, path: item.path)
        case .server(let fleet, let server, let key):
            for path in item.preview == item.path ? [item.path] : [item.preview, item.path] {
                if Task.isCancelled { return nil }
                if let data = try? await fleet.chatImageData(server: server, path: path, convKey: key),
                   let image = NSImage(data: data) { return Original(image: image, data: data, path: path) }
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
    let source: ChatPhotoSource
    let items: [ChatPhotoItem]
    @Environment(\.dismiss) private var dismiss
    @ViewState private var index: Int
    @ViewState private var original: ChatPhotoSource.Original? = nil
    @ViewState private var zoom: CGFloat = 1
    @ViewState private var pinch: CGFloat = 1
    @ViewState private var failed = false
    @ViewState private var retry = 0
    @ViewState private var saveError: String? = nil

    init(source: ChatPhotoSource, items: [ChatPhotoItem], start: Int = 0) {
        self.source = source
        self.items = items
        _index = ViewState(wrappedValue: start)
    }

    private var item: ChatPhotoItem { items[index] }
    private var scale: CGFloat { min(8, max(1, zoom * pinch)) }

    var body: some View {
        VStack(spacing: 0) {
            toolbar.padding(.horizontal, 18).padding(.vertical, 12)
            ZStack {
                canvas.padding(.horizontal, items.count > 1 ? 54 : 18)
                if items.count > 1 {
                    HStack {
                        ChatIcon("chevron.left", "上一张", size: 36) { move(to: index - 1) }
                            .keyboardShortcut(.leftArrow, modifiers: []).background(.white.opacity(0.09), in: Circle())
                            .disabled(index == 0).opacity(index == 0 ? 0.25 : 1)
                        Spacer()
                        ChatIcon("chevron.right", "下一张", size: 36) { move(to: index + 1) }
                            .keyboardShortcut(.rightArrow, modifiers: []).background(.white.opacity(0.09), in: Circle())
                            .disabled(index == items.count - 1).opacity(index == items.count - 1 ? 0.25 : 1)
                    }.padding(.horizontal, 9)
                }
            }
            if !item.detail.isEmpty {
                Text(item.detail).font(.callout).foregroundStyle(.secondary).lineLimit(2).textSelection(.enabled)
                    .padding(.horizontal, 20).padding(.top, 10)
            }
            if items.count > 1 { filmstrip.padding(.top, 12) }
        }
        .padding(.bottom, 16)
        .frame(minWidth: 440, idealWidth: 900, maxWidth: .infinity, minHeight: 320, idealHeight: 640, maxHeight: .infinity)
        .foregroundStyle(.white)
        .background(LinearGradient(colors: [Color(white: 0.135), Color(white: 0.065)], startPoint: .top, endPoint: .bottom))
        .environment(\.colorScheme, .dark)
        .task(id: LoadID(index: index, retry: retry)) { await load() }
        .alert("保存图片失败", isPresented: Binding(get: { saveError != nil }, set: { if !$0 { saveError = nil } })) {
            Button("好") {}
        } message: { Text(saveError ?? "") }
    }

    private var toolbar: some View {
        HStack(spacing: 10) {
            ChatIcon("xmark", "关闭") { dismiss() }.keyboardShortcut(.cancelAction)
                .background(.white.opacity(0.09), in: Circle())
            VStack(alignment: .leading, spacing: 2) {
                Text(item.name).font(.headline).lineLimit(1).truncationMode(.middle).help(item.name)
                if items.count > 1 {
                    Text("\(index + 1) / \(items.count)").font(.caption).monospacedDigit().foregroundStyle(.secondary)
                }
            }
            Spacer(minLength: 0)
            HStack(spacing: 0) {
                ChatIcon("minus", "缩小") { zoom = max(1, zoom / 1.5) }.disabled(scale <= 1)
                Button("\(Int((scale * 100).rounded()))%") { zoom = 1 }.keyboardShortcut("0")
                    .buttonStyle(.plain).font(.callout.monospacedDigit()).frame(width: 50).help("适应窗口")
                ChatIcon("plus", "放大") { zoom = min(8, zoom * 1.5) }.disabled(scale >= 8)
            }.background(.white.opacity(0.09), in: Capsule())
            ChatIcon("doc.on.doc", "复制图片") {
                guard let image = original?.image else { return }
                NSPasteboard.general.clearContents()
                NSPasteboard.general.writeObjects([image])
            }.keyboardShortcut("c").disabled(original == nil)
            if failed {
                ChatIcon("arrow.clockwise", "重新加载原图") { retry += 1 }
            } else if original?.data != nil {
                ChatIcon("arrow.down.to.line", "另存为", action: save).keyboardShortcut("s")
            }
        }
    }

    private var canvas: some View {
        GeometryReader { geometry in
            let size = geometry.size
            ZStack {
                if let image = original?.image ?? source.cached(item.path) {
                    let ratio = min(size.width / max(1, image.size.width), size.height / max(1, image.size.height)) * scale
                    ScrollView([.horizontal, .vertical], showsIndicators: false) {
                        Image(nsImage: image).resizable()
                            .frame(width: image.size.width * ratio, height: image.size.height * ratio)
                            .frame(minWidth: size.width, minHeight: size.height)
                            .contentShape(Rectangle())
                            .onTapGesture(count: 2) { zoom = zoom > 1 ? 1 : 2 }
                    }
                    .defaultScrollAnchor(.center)
                    .simultaneousGesture(MagnifyGesture().onChanged { pinch = $0.magnification }
                        .onEnded { _ in zoom = scale; pinch = 1 })
                }
                else if failed {
                    ContentUnavailableView("图片无法加载", systemImage: "photo.badge.exclamationmark")
                } else { ProgressView().controlSize(.small) }
            }.frame(width: size.width, height: size.height).clipped()
        }
    }

    private var filmstrip: some View {
        ScrollViewReader { proxy in
            ScrollView(.horizontal, showsIndicators: false) {
                LazyHStack(spacing: 8) {
                    ForEach(items.indices, id: \.self) { i in
                        Button { move(to: i) } label: {
                            ChatThumbnail(source: source, item: items[i]).frame(width: 52, height: 40)
                                .clipShape(RoundedRectangle(cornerRadius: 6)).padding(3)
                                .overlay(RoundedRectangle(cornerRadius: 9).strokeBorder(i == index ? .white : .clear, lineWidth: 2))
                                .opacity(i == index ? 1 : 0.6)
                        }.buttonStyle(.plain).id(i).help(items[i].name)
                    }
                }.padding(.horizontal, 18)
                    .containerRelativeFrame(.horizontal) { width, _ in max(width, CGFloat(items.count * 66 + 28)) }
            }.frame(height: 48)
            .onChange(of: index, initial: true) { _, i in proxy.scrollTo(i, anchor: .center) }
        }
    }

    private struct LoadID: Equatable { let index, retry: Int }

    private func load() async {
        failed = false
        let selected = index
        let result = await source.original(item)
        guard !Task.isCancelled, index == selected else { return }
        original = result
        failed = result == nil
    }

    private func move(to next: Int) {
        guard items.indices.contains(next), next != index else { return }
        original = nil
        failed = false
        zoom = 1
        pinch = 1
        index = next
    }

    private func save() {
        guard let original, let data = original.data else { return }
        let panel = NSSavePanel()
        panel.nameFieldStringValue = (original.path as NSString).lastPathComponent
        guard panel.runModal() == .OK, let url = panel.url else { return }
        do { try data.write(to: url, options: .atomic) }
        catch { saveError = error.localizedDescription }
    }
}
