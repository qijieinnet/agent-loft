import AppKit
import LoftKit
import SwiftUI

/// Native Library & Albums workbench (`⌘⇧L`): browse images/files/media across conversations, preview, attach to active chat, or delete.
struct LibrarySheet: View {
    let serverProfileId: String
    @Bindable var fleet: FleetStore
    @Environment(\.dismiss) private var dismiss

    enum KindFilter: String, CaseIterable {
        case all = "全部"
        case image = "相册图片"
        case file = "文档文件"
        case media = "音视频"

        var apiValue: String? {
            switch self {
            case .all: return nil
            case .image: return "image"
            case .file: return "file"
            case .media: return "media"
            }
        }
    }

    @ViewState private var filter: KindFilter = .all
    @ViewState private var query: String = ""
    @ViewState private var files: [LibraryFileDTO] = []
    @ViewState private var hasMore: Bool = false
    @ViewState private var totalCount: Int = 0
    @ViewState private var totalBytes: Int64 = 0
    @ViewState private var loading: Bool = false
    @ViewState private var statusMessage: String? = nil
    @ViewState private var errorMessage: String? = nil
    @ViewState private var previewImageData: Data? = nil
    @ViewState private var previewPDFData: Data? = nil
    @ViewState private var previewTitle: String = ""

    private var activeConvOnSameServer: ConversationSummary? {
        guard let conv = fleet.activeConversation, conv.serverProfileId == serverProfileId else { return nil }
        return conv
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                Label("资料库与相册", systemImage: "photo.on.rectangle.angled")
                    .font(.headline)
                if totalCount > 0 {
                    Text("\(totalCount) 项 · \(ByteCountFormatter.string(fromByteCount: totalBytes, countStyle: .file))")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                Spacer()
                Picker("", selection: $filter) {
                    ForEach(KindFilter.allCases, id: \.self) { k in
                        Text(k.rawValue).tag(k)
                    }
                }
                .pickerStyle(.segmented)
                .labelsHidden()
                .frame(width: 280)

                Button("关闭") { dismiss() }
                    .keyboardShortcut(.cancelAction)
            }
            .padding(14)

            HStack(spacing: 8) {
                TextField("搜索文件名…", text: $query)
                    .textFieldStyle(.roundedBorder)
                    .onSubmit { Task { await reload() } }
                Button("搜索") { Task { await reload() } }
                    .disabled(loading)
                if let statusMessage {
                    Text(statusMessage).font(.caption).foregroundStyle(.green)
                } else if let errorMessage {
                    Text(errorMessage).font(.caption).foregroundStyle(.red)
                }
            }
            .padding(.horizontal, 14)
            .padding(.bottom, 10)

            Divider()

            if loading && files.isEmpty {
                ProgressView("加载资料库…")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if files.isEmpty {
                ContentUnavailableView("暂无文件", systemImage: "tray", description: Text("对话中上传或生成的图片与文件会自动归档到资料库"))
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if filter == .image {
                ScrollView {
                    LazyVGrid(columns: [GridItem(.adaptive(minimum: 150), spacing: 12)], spacing: 12) {
                        ForEach(files) { file in
                            LibraryImageCard(
                                serverProfileId: serverProfileId,
                                file: file,
                                fleet: fleet,
                                canAttach: activeConvOnSameServer != nil,
                                onPreview: { data in
                                    previewTitle = file.name
                                    previewImageData = data
                                },
                                onAttach: { Task { await attachToCurrent(file) } },
                                onDelete: { Task { await deleteFile(file) } }
                            )
                        }
                    }
                    .padding(14)
                    if hasMore {
                        Button("加载更多") { Task { await loadMore() } }
                            .padding(.bottom, 12)
                    }
                }
            } else {
                List {
                    ForEach(files) { file in
                        HStack(spacing: 10) {
                            Image(systemName: iconFor(file))
                                .font(.title3)
                                .foregroundStyle(file.kind == "image" ? .blue : .secondary)
                                .frame(width: 26)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(file.name).font(.callout.weight(.medium)).lineLimit(1)
                                HStack(spacing: 6) {
                                    Text(ByteCountFormatter.string(fromByteCount: file.size, countStyle: .file))
                                    if let title = file.conv?.title, !title.isEmpty {
                                        Text("· \(title)")
                                    }
                                }
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                            }
                            Spacer()
                            if file.kind == "image" || file.name.lowercased().hasSuffix(".pdf") {
                                Button("预览") { Task { await previewFile(file) } }
                                    .controlSize(.small)
                            }
                            if activeConvOnSameServer != nil {
                                Button("附加到对话") { Task { await attachToCurrent(file) } }
                                    .controlSize(.small)
                            }
                            Button(role: .destructive) {
                                Task { await deleteFile(file) }
                            } label: {
                                Image(systemName: "trash")
                            }
                            .buttonStyle(.borderless)
                        }
                        .padding(.vertical, 2)
                    }
                    if hasMore {
                        Button("加载更多") { Task { await loadMore() } }
                            .frame(maxWidth: .infinity)
                    }
                }
            }
        }
        .frame(width: 780, height: 560)
        .task(id: filter) {
            await reload()
        }
        .sheet(isPresented: Binding(
            get: { previewImageData != nil },
            set: { if !$0 { previewImageData = nil } }
        )) {
            if let data = previewImageData, let nsImage = NSImage(data: data) {
                VStack(spacing: 0) {
                    HStack {
                        Text(previewTitle).font(.headline)
                        Spacer()
                        Button("关闭") { previewImageData = nil }
                            .keyboardShortcut(.cancelAction)
                    }
                    .padding(12)
                    Divider()
                    Image(nsImage: nsImage)
                        .resizable()
                        .aspectRatio(contentMode: .fit)
                        .padding(16)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
                .frame(minWidth: 640, minHeight: 480)
            }
        }
        .sheet(isPresented: Binding(
            get: { previewPDFData != nil },
            set: { if !$0 { previewPDFData = nil } }
        )) {
            if let data = previewPDFData {
                NativePDFPreviewSheet(title: previewTitle, data: data)
            }
        }
    }

    private func iconFor(_ file: LibraryFileDTO) -> String {
        if file.kind == "image" { return "photo" }
        if file.kind == "media" { return "film" }
        if file.name.lowercased().hasSuffix(".pdf") { return "doc.richtext" }
        return "doc"
    }

    private func extractFilePath(from urlString: String) -> String? {
        guard let comps = URLComponents(string: "http://localhost" + urlString) else { return nil }
        return comps.queryItems?.first(where: { $0.name == "path" })?.value
    }

    private func reload() async {
        loading = true
        errorMessage = nil
        defer { loading = false }
        do {
            let resp = try await fleet.fetchLibrary(
                serverProfileId: serverProfileId,
                kind: filter.apiValue,
                query: query.trimmingCharacters(in: .whitespacesAndNewlines)
            )
            files = resp.files
            hasMore = resp.more ?? false
            totalCount = resp.summary?.count ?? resp.files.count
            totalBytes = resp.summary?.bytes ?? 0
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func loadMore() async {
        guard let last = files.last else { return }
        loading = true
        defer { loading = false }
        do {
            let resp = try await fleet.fetchLibrary(
                serverProfileId: serverProfileId,
                kind: filter.apiValue,
                query: query.trimmingCharacters(in: .whitespacesAndNewlines),
                beforeAt: last.createdAt,
                beforeId: last.id
            )
            files.append(contentsOf: resp.files)
            hasMore = resp.more ?? false
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func previewFile(_ file: LibraryFileDTO) async {
        guard let path = extractFilePath(from: file.url) else { return }
        do {
            let data = try await fleet.downloadAuthorizedFile(serverProfileId: serverProfileId, path: path)
            previewTitle = file.name
            if file.name.lowercased().hasSuffix(".pdf") {
                previewPDFData = data
            } else {
                previewImageData = data
            }
        } catch {
            errorMessage = "预览失败：\(error.localizedDescription)"
        }
    }

    private func attachToCurrent(_ file: LibraryFileDTO) async {
        guard let conv = activeConvOnSameServer else { return }
        do {
            try await fleet.attachLibraryFiles(conv: conv, fileIds: [file.id])
            statusMessage = "已将「\(file.name)」附加到当前会话"
        } catch {
            errorMessage = "附加失败：\(error.localizedDescription)"
        }
    }

    private func deleteFile(_ file: LibraryFileDTO) async {
        do {
            _ = try await fleet.deleteLibraryFiles(serverProfileId: serverProfileId, ids: [file.id])
            files.removeAll { $0.id == file.id }
            totalCount = max(0, totalCount - 1)
            statusMessage = "已删除「\(file.name)」"
        } catch {
            errorMessage = "删除失败：\(error.localizedDescription)"
        }
    }
}

private struct LibraryImageCard: View {
    let serverProfileId: String
    let file: LibraryFileDTO
    @Bindable var fleet: FleetStore
    let canAttach: Bool
    let onPreview: (Data) -> Void
    let onAttach: () -> Void
    let onDelete: () -> Void

    @ViewState private var imageData: Data? = nil

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            ZStack {
                RoundedRectangle(cornerRadius: 8)
                    .fill(Color.secondary.opacity(0.1))
                    .frame(height: 118)
                if let imageData, let img = NSImage(data: imageData) {
                    Image(nsImage: img)
                        .resizable()
                        .aspectRatio(contentMode: .fill)
                        .frame(height: 118)
                        .clipShape(RoundedRectangle(cornerRadius: 8))
                } else {
                    Image(systemName: "photo")
                        .font(.title2)
                        .foregroundStyle(.tertiary)
                }
            }
            .onTapGesture {
                if let imageData { onPreview(imageData) }
            }

            Text(file.name)
                .font(.caption.weight(.medium))
                .lineLimit(1)
            HStack(spacing: 6) {
                Text(ByteCountFormatter.string(fromByteCount: file.size, countStyle: .file))
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                Spacer()
                if canAttach {
                    Button { onAttach() } label: { Image(systemName: "paperclip").font(.caption2) }
                        .buttonStyle(.plain)
                        .help("附加到当前会话")
                }
                Button(role: .destructive) { onDelete() } label: { Image(systemName: "trash").font(.caption2) }
                    .buttonStyle(.plain)
                    .help("删除")
            }
        }
        .padding(8)
        .background(RoundedRectangle(cornerRadius: 10).fill(Color.primary.opacity(0.04)))
        .task(id: file.id) {
            guard let comps = URLComponents(string: "http://localhost" + file.url),
                  let path = comps.queryItems?.first(where: { $0.name == "path" })?.value else { return }
            imageData = try? await fleet.downloadAuthorizedFile(serverProfileId: serverProfileId, path: path)
        }
    }
}
