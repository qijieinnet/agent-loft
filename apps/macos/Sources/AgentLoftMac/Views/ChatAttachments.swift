import AppKit
import LoftKit
import SwiftUI

/// Wrap a mix of fixed-size thumbnails and wider document cards without overflowing the chat.
struct AttachmentFlow: Layout {
    let right: Bool
    var spacing: CGFloat = 6

    static func rows(_ sizes: [CGSize], width: CGFloat, spacing: CGFloat = 6) -> [[Int]] {
        var result: [[Int]] = []
        var used: CGFloat = 0
        for i in sizes.indices {
            if result.isEmpty || used + spacing + sizes[i].width > width {
                result.append([i])
                used = sizes[i].width
            } else {
                result[result.count - 1].append(i)
                used += spacing + sizes[i].width
            }
        }
        return result
    }

    private func measured(_ views: Subviews, width: CGFloat?) -> [CGSize] {
        views.map { view in
            let ideal = view.sizeThatFits(.unspecified)
            guard let width, ideal.width > width else { return ideal }
            return view.sizeThatFits(.init(width: width, height: nil))
        }
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let sizes = measured(subviews, width: proposal.width)
        let width = proposal.width ?? sizes.reduce(0) { $0 + $1.width + spacing }
        let rows = Self.rows(sizes, width: width, spacing: spacing)
        let height = rows.reduce(CGFloat.zero) { sum, row in sum + (row.map { sizes[$0].height }.max() ?? 0) }
        return CGSize(width: width, height: height + CGFloat(max(0, rows.count - 1)) * spacing)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let sizes = measured(subviews, width: bounds.width)
        var y = bounds.minY
        for row in Self.rows(sizes, width: bounds.width, spacing: spacing) {
            let width = row.reduce(-spacing) { $0 + sizes[$1].width + spacing }
            y += row.map { sizes[$0].height }.max() ?? 0
            var x = right ? bounds.maxX - width : bounds.minX
            for i in row {
                subviews[i].place(at: CGPoint(x: x, y: y), anchor: .bottomLeading, proposal: ProposedViewSize(sizes[i]))
                x += sizes[i].width + spacing
            }
            y += spacing
        }
    }
}

struct ChatAttachments: View {
    let server: String
    let items: [AttachmentInfo]
    let alignRight: Bool
    let fleet: FleetStore

    var body: some View {
        let photos = items.filter { $0.kind == "image" }
        let files = items.filter { $0.kind != "image" }
        VStack(alignment: alignRight ? .trailing : .leading, spacing: 6) {
            if !photos.isEmpty {
                ChatAlbum(server: server, photos: photos, fleet: fleet)
                    .id([server] + photos.map(\.path))
            }
            if !files.isEmpty {
                AttachmentFlow(right: alignRight) {
                    ForEach(Array(files.enumerated()), id: \.offset) { _, item in
                        AttachmentTile(server: server, item: item, fleet: fleet)
                            .id(server + "::" + item.path)
                    }
                }
            }
        }
    }
}

private struct ChatAlbum: View {
    let server: String
    let photos: [AttachmentInfo]
    let fleet: FleetStore
    @ViewState private var preview = false
    @ViewState private var index = 0
    @ViewState private var zoom: CGFloat = 1

    var body: some View {
        let count = min(photos.count, 3)
        let stacked = count > 1
        let rise = CGFloat(count - 1) * 10
        Button {
            index = 0
            zoom = 1
            preview = true
        } label: {
            ZStack {
                ForEach(Array((0..<count).reversed()), id: \.self) { i in
                    ChatPhoto(server: server, photo: photos[i], fleet: fleet, thumbnail: true)
                        .clipShape(RoundedRectangle(cornerRadius: stacked ? 16 : 12))
                        .overlay(RoundedRectangle(cornerRadius: stacked ? 16 : 12).strokeBorder(SidebarPalette.border))
                        .shadow(color: .black.opacity(stacked ? 0.1 : 0), radius: 3, y: 1)
                        .scaleEffect(1 - CGFloat(i) * 0.065, anchor: .top)
                        .offset(y: -CGFloat(i) * 10)
                }
            }
            .overlay(alignment: .bottomTrailing) {
                if stacked {
                    Label("\(photos.count)", systemImage: "photo.on.rectangle")
                        .foregroundStyle(.white).font(.callout.weight(.medium))
                        .padding(.horizontal, 9).padding(.vertical, 5)
                        .background(.black.opacity(0.52), in: Capsule()).padding(10)
                }
            }
            .frame(maxWidth: stacked ? 354 : 128)
            .padding(.top, rise)
            .aspectRatio(stacked ? 1.52 : 1, contentMode: .fit)
            .frame(maxWidth: stacked ? 354 : 128)
        }
        .buttonStyle(.plain)
        .help("查看图片")
        .sheet(isPresented: $preview) {
            VStack(spacing: 0) {
                HStack {
                    Text(photos[index].name).lineLimit(1)
                    Spacer()
                    if stacked {
                        ChatIcon("chevron.left", "上一张") { index -= 1 }
                            .keyboardShortcut(.leftArrow, modifiers: []).disabled(index == 0)
                        Text("\(index + 1) / \(photos.count)").monospacedDigit()
                        ChatIcon("chevron.right", "下一张") { index += 1 }
                            .keyboardShortcut(.rightArrow, modifiers: []).disabled(index + 1 >= photos.count)
                    }
                    ChatIcon("minus.magnifyingglass", "缩小") { zoom -= 0.5 }.disabled(zoom <= 1)
                    Button("\(Int(zoom * 100))%") { zoom = 1 }
                        .buttonStyle(.plain).monospacedDigit().help("适应窗口")
                    ChatIcon("plus.magnifyingglass", "放大") { zoom += 0.5 }.disabled(zoom >= 5)
                    ChatIcon("arrow.down.to.line", "另存为") {
                        let item = photos[index]
                        Task { await fleet.saveAttachment(server: server, item: item) }
                    }
                    ChatIcon("xmark", "关闭") { preview = false }.keyboardShortcut(.cancelAction)
                }.padding(10)
                Divider()
                ChatPhoto(server: server, photo: photos[index], fleet: fleet, thumbnail: false, zoom: zoom)
                    .id(photos[index].path).padding(12)
                    .onChange(of: index) { _, _ in zoom = 1 }
            }
            .frame(minWidth: 480, idealWidth: 840, minHeight: 360, idealHeight: 600)
        }
    }
}

private struct ChatPhoto: View {
    let server: String
    let photo: AttachmentInfo
    let fleet: FleetStore
    let thumbnail: Bool
    var zoom: CGFloat = 1
    @ViewState private var image: NSImage? = nil
    @ViewState private var failed = false
    @ViewState private var retry = 0

    var body: some View {
        GeometryReader { proxy in
            ZStack {
                ChatColor.soft
                if let image = image ?? (thumbnail ? fleet.cachedThumbnail(server: server, path: photo.path) : nil) {
                    if thumbnail {
                        Image(nsImage: image).resizable().scaledToFill()
                            .frame(width: proxy.size.width, height: proxy.size.height, alignment: .top)
                    } else {
                        ScrollView([.vertical, .horizontal]) {
                            Image(nsImage: image).resizable().scaledToFit()
                                .frame(width: proxy.size.width * zoom, height: proxy.size.height * zoom)
                        }.defaultScrollAnchor(.center)
                    }
                } else if failed {
                    if thumbnail { Image(systemName: "photo.badge.exclamationmark") }
                    else { Button("重新加载图片") { retry += 1 } }
                } else { ProgressView().controlSize(.small) }
            }.frame(width: proxy.size.width, height: proxy.size.height).clipped()
        }
        .task(id: retry) {
            failed = false
            let result = await fleet.fetchAttachmentImage(serverProfileId: server, path: photo.path, thumbnail: thumbnail)
            guard !Task.isCancelled else { return }
            image = result
            failed = result == nil
        }
    }
}

private struct AttachmentTile: View {
    let server: String
    let item: AttachmentInfo
    let fleet: FleetStore
    @ViewState private var saving = false

    var body: some View {
        Button {
            saving = true
            Task {
                await fleet.saveAttachment(server: server, item: item)
                saving = false
            }
        } label: {
            HStack(spacing: 10) {
                let ext = (item.name as NSString).pathExtension.uppercased()
                Text(ext.isEmpty ? "FILE" : String(ext.prefix(5))).font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(.white).frame(width: 36, height: 36)
                    .background(SidebarPalette.accent, in: RoundedRectangle(cornerRadius: 8))
                VStack(alignment: .leading, spacing: 3) {
                    Text(item.name).lineLimit(1).truncationMode(.middle)
                    if item.path.isEmpty { Text("已失效").font(.caption) }
                    else if let size = item.size {
                        Text(ByteCountFormatter.string(fromByteCount: size, countStyle: .file))
                            .foregroundStyle(SidebarPalette.faint).font(.caption)
                    }
                }
                Spacer(minLength: 0)
                if saving { ProgressView().controlSize(.small) }
                else if !item.path.isEmpty { Image(systemName: "arrow.down.to.line").foregroundStyle(.secondary) }
            }
            .padding(8).frame(width: 240).contentShape(Rectangle())
        }
        .disabled(saving || item.path.isEmpty)
        .buttonStyle(.plain)
        .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(SidebarPalette.border).allowsHitTesting(false))
        .help(item.path.isEmpty ? "旧版消息没有附件路径" : "另存为 \(item.name)")
    }
}

extension FleetStore {
    func saveAttachment(server: String, item: AttachmentInfo) async {
        let panel = NSSavePanel()
        panel.nameFieldStringValue = (item.name as NSString).lastPathComponent
        guard panel.runModal() == .OK, let url = panel.url else { return }
        do {
            let data = try await downloadAuthorizedFile(serverProfileId: server, path: item.path)
            try data.write(to: url, options: .atomic)
        } catch { lastActionError = "保存附件失败：\(error.localizedDescription)" }
    }
}
