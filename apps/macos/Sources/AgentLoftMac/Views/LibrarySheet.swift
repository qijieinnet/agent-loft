import AppKit
import LoftKit
import PDFKit
import SwiftUI

struct LibrarySheet: View {
    @Environment(\.closeLoftWindow) private var dismiss
    let serverProfileId: String
    @Bindable var fleet: FleetStore

    @ViewState private var store: LibraryWorkbenchStore
    @ViewState private var galleryStartIndex: Int? = nil
    @ViewState private var previewPDF: (title: String, data: Data)? = nil
    @ViewState private var previewText: (title: String, content: String, data: Data)? = nil
    @ViewState private var pendingDeleteIds: [String] = []
    @ViewState private var pendingDeleteTitle: String = ""

    init(serverProfileId: String, fleet: FleetStore) {
        self.serverProfileId = serverProfileId
        self.fleet = fleet
        let backend = LiveLibraryWorkbenchBackend { [weak fleet] in
            try? fleet?.sessionClient(serverProfileId)
        }
        _store = ViewState(wrappedValue: LibraryWorkbenchStore(backend: backend))
    }

    private var activeConvOnSameServer: ConversationSummary? {
        guard let active = fleet.activeConversation,
              active.serverProfileId == serverProfileId else { return nil }
        return active
    }

    var body: some View {
        VStack(spacing: 0) {
            headerBar
            Divider()
            filterBar
            Divider()
            bannerStrip
            contentArea

            if store.selecting {
                Divider()
                selectionActionBar
            }
        }
        .frame(minWidth: 780, minHeight: 540)
        .task {
            await store.reload()
        }
        .loftPhotoWindow(
            "图片预览",
            isPresented: Binding(
                get: { galleryStartIndex != nil },
                set: { if !$0 { galleryStartIndex = nil } }
            ),
            updateKey: galleryStartIndex
        ) {
            if let start = galleryStartIndex {
                let items = buildPhotoItems()
                if !items.isEmpty {
                    ChatPhotoViewer(
                        source: .server(fleet, serverProfileId, convKey: nil),
                        items: items,
                        start: min(start, items.count - 1)
                    )
                }
            }
        }
        .sheet(isPresented: Binding(
            get: { previewPDF != nil },
            set: { if !$0 { previewPDF = nil } }
        )) {
            if let pdf = previewPDF {
                LibraryPDFPreviewSheet(title: pdf.title, data: pdf.data) {
                    saveDataToDisk(data: pdf.data, suggestedName: pdf.title)
                }
            }
        }
        .sheet(isPresented: Binding(
            get: { previewText != nil },
            set: { if !$0 { previewText = nil } }
        )) {
            if let doc = previewText {
                LibraryTextPreviewSheet(title: doc.title, content: doc.content) {
                    saveDataToDisk(data: doc.data, suggestedName: doc.title)
                }
            }
        }
        .alert("删除文件？", isPresented: Binding(
            get: { !pendingDeleteIds.isEmpty },
            set: { if !$0 { pendingDeleteIds = []; pendingDeleteTitle = "" } }
        )) {
            Button("取消", role: .cancel) {
                pendingDeleteIds = []
                pendingDeleteTitle = ""
            }
            Button("删除", role: .destructive) {
                let ids = pendingDeleteIds
                pendingDeleteIds = []
                pendingDeleteTitle = ""
                Task { await store.deleteFiles(ids: ids) }
            }
        } message: {
            Text(pendingDeleteTitle)
        }
    }

    // MARK: - Header & Filter Bars

    private var headerBar: some View {
        HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 8) {
                    Text("资料库")
                        .font(.headline)
                    Text("\(store.totalCount) 个文件 · \(ByteCountFormatter.string(fromByteCount: store.totalBytes, countStyle: .file))")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 2)
                        .background(Capsule().fill(Color.primary.opacity(0.06)))
                }
            }

            Spacer()

            Picker("", selection: Bindable(store).layoutMode) {
                Image(systemName: "square.grid.2x2").tag(LibraryLayoutMode.grid)
                Image(systemName: "list.bullet").tag(LibraryLayoutMode.list)
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .frame(width: 72)
            .help("切换网格/列表视图")

            Button(store.selecting ? "完成" : "选择") {
                store.toggleSelecting()
            }
            .controlSize(.small)
            .disabled(store.files.isEmpty && !store.selecting)

            Button {
                Task { await store.reload() }
            } label: {
                Image(systemName: "arrow.clockwise")
            }
            .controlSize(.small)
            .disabled(store.loading)
            .help("刷新")
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(.bar)
    }

    private var filterBar: some View {
        HStack(spacing: 10) {
            Picker("", selection: Binding(
                get: { store.kind },
                set: { store.selectKind($0) }
            )) {
                ForEach(LibraryKindFilter.allCases) { k in
                    Text(k.label).tag(k)
                }
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .frame(width: 280)

            HStack(spacing: 6) {
                Image(systemName: "magnifyingglass")
                    .foregroundStyle(.secondary)
                    .font(.caption)
                TextField("搜索文件名…", text: Bindable(store).searchText)
                    .textFieldStyle(.plain)
                    .font(.callout)
                    .onChange(of: store.searchText) { _, _ in
                        store.scheduleSearchReload()
                    }
                    .onSubmit {
                        store.scheduleSearchReload(delayNanoseconds: 0)
                    }
                if !store.searchText.isEmpty {
                    Button {
                        store.searchText = ""
                        store.scheduleSearchReload(delayNanoseconds: 0)
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .foregroundStyle(.tertiary)
                            .font(.caption)
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 5)
            .background(RoundedRectangle(cornerRadius: 7).fill(Color.primary.opacity(0.05)))
            .frame(maxWidth: 260)

            Spacer()

            if store.loading {
                ProgressView().controlSize(.mini)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
    }

    @ViewBuilder
    private var bannerStrip: some View {
        if let err = store.errorMessage {
            HStack(spacing: 8) {
                Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.red)
                Text(err).font(.caption).foregroundStyle(.red)
                Spacer()
                Button { store.errorMessage = nil } label: {
                    Image(systemName: "xmark").font(.caption2)
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 7)
            .background(Color.red.opacity(0.08))
            Divider()
        } else if let notice = store.noticeMessage {
            HStack(spacing: 8) {
                Image(systemName: "checkmark.circle.fill").foregroundStyle(.green)
                Text(notice).font(.caption)
                Spacer()
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 6)
            .background(Color.green.opacity(0.08))
            Divider()
        }
    }

    // MARK: - Main Content Area

    @ViewBuilder
    private var contentArea: some View {
        if store.loading && store.files.isEmpty {
            ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if store.files.isEmpty {
            ContentUnavailableView(
                store.searchText.isEmpty ? "暂无文件" : "没有匹配的文件",
                systemImage: store.kind == .image ? "photo.on.rectangle" : "folder",
                description: Text(store.searchText.isEmpty ? "你在对话里上传的文件和助手生成的产物会自动汇集到这里。" : "换个关键词或切换分类试试。")
            )
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if store.layoutMode == .grid {
            gridView
        } else {
            listView
        }
    }

    private var gridView: some View {
        ScrollView {
            LazyVGrid(
                columns: [GridItem(.adaptive(minimum: 156, maximum: 196), spacing: 12)],
                spacing: 12
            ) {
                ForEach(store.files) { file in
                    LibraryTileCard(
                        file: file,
                        thumbnailData: store.thumbnailDataById[file.id],
                        selecting: store.selecting,
                        selected: store.selectedIds.contains(file.id),
                        canAttachActive: activeConvOnSameServer != nil,
                        onPrimaryTap: { handlePrimaryTap(file) },
                        onPreview: { Task { await previewFile(file) } },
                        onDownload: { Task { await downloadFile(file) } },
                        onAttachActive: { Task { await attachToActive([file.id], label: file.name) } },
                        onOpenNewChat: { Task { await openInNewChat([file.id]) } },
                        onOpenConv: { key in openSourceConversation(key) },
                        onDelete: { requestDelete([file]) }
                    )
                    .task(id: file.id) {
                        await store.loadThumbnailIfNeeded(for: file)
                    }
                }
            }
            .padding(14)

            if store.hasMore {
                loadMoreFooter
            }
        }
    }

    private var listView: some View {
        ScrollView {
            LazyVStack(spacing: 2) {
                ForEach(store.files) { file in
                    LibraryListRow(
                        file: file,
                        thumbnailData: store.thumbnailDataById[file.id],
                        selecting: store.selecting,
                        selected: store.selectedIds.contains(file.id),
                        canAttachActive: activeConvOnSameServer != nil,
                        onPrimaryTap: { handlePrimaryTap(file) },
                        onPreview: { Task { await previewFile(file) } },
                        onDownload: { Task { await downloadFile(file) } },
                        onAttachActive: { Task { await attachToActive([file.id], label: file.name) } },
                        onOpenNewChat: { Task { await openInNewChat([file.id]) } },
                        onOpenConv: { key in openSourceConversation(key) },
                        onDelete: { requestDelete([file]) }
                    )
                    .task(id: file.id) {
                        await store.loadThumbnailIfNeeded(for: file)
                    }
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)

            if store.hasMore {
                loadMoreFooter
            }
        }
    }

    private var loadMoreFooter: some View {
        HStack {
            Spacer()
            Button {
                Task { await store.loadMore() }
            } label: {
                if store.loadingMore {
                    ProgressView().controlSize(.small)
                } else {
                    Text("加载更多")
                }
            }
            .controlSize(.small)
            .disabled(store.loadingMore)
            Spacer()
        }
        .padding(.vertical, 12)
    }

    // MARK: - Batch Selection Action Bar

    private var selectionActionBar: some View {
        HStack(spacing: 10) {
            Text("已选 \(store.selectedIds.count) 项")
                .font(.callout.weight(.medium))

            Button("全选当前") { store.selectAllVisible() }
                .controlSize(.small)
                .disabled(store.selectedIds.count == store.files.count)

            if !store.selectedIds.isEmpty {
                Button("清空") { store.clearSelection() }
                    .controlSize(.small)
            }

            Spacer()

            if activeConvOnSameServer != nil {
                Button {
                    let ids = Array(store.selectedIds)
                    Task {
                        await attachToActive(ids, label: "\(ids.count) 个文件")
                        store.toggleSelecting()
                    }
                } label: {
                    Label("附加到当前对话", systemImage: "paperclip")
                }
                .controlSize(.small)
                .disabled(store.selectedIds.isEmpty || store.busy)
            }

            Button {
                let ids = Array(store.selectedIds)
                Task { await openInNewChat(ids) }
            } label: {
                Label("在新对话里用", systemImage: "plus.bubble")
            }
            .controlSize(.small)
            .disabled(store.selectedIds.isEmpty || store.busy)

            Button(role: .destructive) {
                requestDelete(store.selectedFiles)
            } label: {
                Label("删除", systemImage: "trash")
            }
            .controlSize(.small)
            .disabled(store.selectedIds.isEmpty || store.busy)

            Button("取消") { store.toggleSelecting() }
                .controlSize(.small)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(.bar)
    }

    // MARK: - Actions

    private func handlePrimaryTap(_ file: LibraryFileDTO) {
        if store.selecting {
            store.toggleSelection(file.id)
            return
        }
        if LibraryWorkbenchStore.isViewableImage(file) {
            let images = store.viewableImageFiles
            if let idx = images.firstIndex(where: { $0.id == file.id }) {
                galleryStartIndex = idx
                return
            }
        }
        if LibraryWorkbenchStore.isPDF(file) || LibraryWorkbenchStore.isTextPreviewable(file) {
            Task { await previewFile(file) }
            return
        }
        Task { await downloadFile(file) }
    }

    private func buildPhotoItems() -> [ChatPhotoItem] {
        store.viewableImageFiles.compactMap { file in
            guard let path = LibraryWorkbenchStore.extractFilePath(from: file.url) else { return nil }
            let detail = "\(ByteCountFormatter.string(fromByteCount: file.size, countStyle: .file)) · \(LibraryWorkbenchStore.relativeTimeText(ms: file.createdAt))"
            return ChatPhotoItem(path: path, title: file.name, detail: detail)
        }
    }

    private func previewFile(_ file: LibraryFileDTO) async {
        if LibraryWorkbenchStore.isViewableImage(file),
           let idx = store.viewableImageFiles.firstIndex(where: { $0.id == file.id }) {
            galleryStartIndex = idx
            return
        }
        do {
            let data = try await store.downloadData(for: file)
            if LibraryWorkbenchStore.isPDF(file) {
                previewPDF = (file.name, data)
            } else if LibraryWorkbenchStore.isTextPreviewable(file) {
                let text = String(data: data, encoding: .utf8) ?? String(decoding: data, as: UTF8.self)
                previewText = (file.name, text, data)
            } else {
                saveDataToDisk(data: data, suggestedName: file.name)
            }
        } catch {
            store.errorMessage = "预览失败：\(error.localizedDescription)"
        }
    }

    private func downloadFile(_ file: LibraryFileDTO) async {
        do {
            let data = try await store.downloadData(for: file)
            saveDataToDisk(data: data, suggestedName: file.name)
        } catch {
            store.errorMessage = "下载失败：\(error.localizedDescription)"
        }
    }

    private func saveDataToDisk(data: Data, suggestedName: String) {
        let panel = NSSavePanel()
        panel.nameFieldStringValue = suggestedName
        panel.canCreateDirectories = true
        if panel.runModal() == .OK, let url = panel.url {
            do {
                try data.write(to: url, options: .atomic)
                store.showNotice("已保存到 \(url.lastPathComponent)")
            } catch {
                store.errorMessage = "保存失败：\(error.localizedDescription)"
            }
        }
    }

    private func attachToActive(_ ids: [String], label: String) async {
        guard let conv = activeConvOnSameServer, !ids.isEmpty else { return }
        do {
            try await fleet.attachLibraryFiles(conv: conv, fileIds: ids)
            store.showNotice("已将「\(label)」附加到当前对话")
        } catch {
            store.errorMessage = "附加失败：\(error.localizedDescription)"
        }
    }

    private func openInNewChat(_ ids: [String]) async {
        guard !ids.isEmpty else { return }
        do {
            try await fleet.openNewConversationWithLibraryFiles(serverProfileId: serverProfileId, fileIds: ids)
            dismiss()
        } catch {
            store.errorMessage = "打开新对话失败：\(error.localizedDescription)"
        }
    }

    private func openSourceConversation(_ convKey: String) {
        dismiss()
        Task {
            await fleet.openConversation(serverProfileId: serverProfileId, convKey: convKey)
        }
    }

    private func requestDelete(_ targets: [LibraryFileDTO]) {
        guard !targets.isEmpty else { return }
        pendingDeleteIds = targets.map(\.id)
        if targets.count == 1 {
            pendingDeleteTitle = "确认从服务器永久删除「\(targets[0].name)」？此操作不可恢复。"
        } else {
            pendingDeleteTitle = "确认从服务器永久删除选中的 \(targets.count) 个文件？此操作不可恢复。"
        }
    }
}

// MARK: - Grid Tile Card

private struct LibraryTileCard: View {
    let file: LibraryFileDTO
    let thumbnailData: Data?
    let selecting: Bool
    let selected: Bool
    let canAttachActive: Bool
    let onPrimaryTap: () -> Void
    let onPreview: () -> Void
    let onDownload: () -> Void
    let onAttachActive: () -> Void
    let onOpenNewChat: () -> Void
    let onOpenConv: (String) -> Void
    let onDelete: () -> Void

    @ViewState private var hovered: Bool = false

    private var isPreviewable: Bool {
        LibraryWorkbenchStore.isViewableImage(file)
            || LibraryWorkbenchStore.isPDF(file)
            || LibraryWorkbenchStore.isTextPreviewable(file)
    }

    private var badgeColor: Color {
        if LibraryWorkbenchStore.isPDF(file) { return .red }
        if file.kind == "media" { return .purple }
        if LibraryWorkbenchStore.isTextPreviewable(file) { return .blue }
        return .secondary
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            ZStack {
                RoundedRectangle(cornerRadius: 8)
                    .fill(Color.primary.opacity(0.05))

                if LibraryWorkbenchStore.isViewableImage(file) {
                    if let thumbnailData, let img = NSImage(data: thumbnailData) {
                        Image(nsImage: img)
                            .resizable()
                            .aspectRatio(contentMode: .fill)
                    } else {
                        Image(systemName: "photo")
                            .font(.title2)
                            .foregroundStyle(.tertiary)
                    }
                } else {
                    VStack(spacing: 4) {
                        Text(LibraryWorkbenchStore.badgeText(for: file))
                            .font(.system(size: 18, weight: .bold, design: .rounded))
                            .foregroundStyle(badgeColor.opacity(0.85))
                    }
                }
            }
            .frame(height: 118)
            .frame(maxWidth: .infinity)
            .clipShape(RoundedRectangle(cornerRadius: 8))
            .overlay(alignment: .topLeading) {
                if selecting {
                    Image(systemName: selected ? "checkmark.circle.fill" : "circle")
                        .font(.system(size: 18))
                        .foregroundStyle(selected ? Color.accentColor : .white)
                        .shadow(color: .black.opacity(0.35), radius: 2)
                        .padding(6)
                }
            }
            .overlay(alignment: .bottomLeading) {
                if file.source == "agent" {
                    Text("生成")
                        .font(.system(size: 10, weight: .semibold))
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(Capsule().fill(.ultraThinMaterial))
                        .padding(6)
                }
            }
            .overlay(alignment: .topTrailing) {
                if !selecting && hovered {
                    Menu {
                        fileMenuItems
                    } label: {
                        Image(systemName: "ellipsis")
                            .font(.caption.weight(.bold))
                            .foregroundStyle(.primary)
                            .frame(width: 24, height: 24)
                            .background(Circle().fill(.ultraThinMaterial))
                    }
                    .menuStyle(.borderlessButton)
                    .menuIndicator(.hidden)
                    .padding(6)
                }
            }
            .contentShape(Rectangle())
            .onTapGesture(perform: onPrimaryTap)

            VStack(alignment: .leading, spacing: 2) {
                Text(file.name)
                    .font(.caption.weight(.medium))
                    .lineLimit(1)
                    .help(file.name)

                HStack(spacing: 4) {
                    Text(ByteCountFormatter.string(fromByteCount: file.size, countStyle: .file))
                    Text("·")
                    Text(LibraryWorkbenchStore.relativeTimeText(ms: file.createdAt))
                }
                .font(.caption2)
                .foregroundStyle(.secondary)
                .lineLimit(1)

                if let convLabel = LibraryWorkbenchStore.conversationLabel(for: file) {
                    Text(convLabel)
                        .font(.caption2)
                        .foregroundStyle(.tertiary)
                        .lineLimit(1)
                }
            }
        }
        .padding(8)
        .background(
            RoundedRectangle(cornerRadius: 10)
                .fill(selected ? Color.accentColor.opacity(0.1) : Color.primary.opacity(hovered ? 0.055 : 0.03))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 10)
                .stroke(selected ? Color.accentColor : Color.primary.opacity(0.07), lineWidth: selected ? 1.5 : 1)
        )
        .onHover { hovered = $0 }
        .contextMenu { fileMenuItems }
    }

    @ViewBuilder
    private var fileMenuItems: some View {
        if isPreviewable {
            Button(LibraryWorkbenchStore.isViewableImage(file) ? "查看大图" : "预览", action: onPreview)
        }
        Button("下载到本地…", action: onDownload)
        Divider()
        if canAttachActive {
            Button("附加到当前对话", action: onAttachActive)
        }
        Button("在新对话里用", action: onOpenNewChat)
        if let conv = file.conv, conv.hidden != true {
            Button("打开所在对话") { onOpenConv(conv.key) }
        }
        Divider()
        Button("删除…", role: .destructive, action: onDelete)
    }
}

// MARK: - List Row

private struct LibraryListRow: View {
    let file: LibraryFileDTO
    let thumbnailData: Data?
    let selecting: Bool
    let selected: Bool
    let canAttachActive: Bool
    let onPrimaryTap: () -> Void
    let onPreview: () -> Void
    let onDownload: () -> Void
    let onAttachActive: () -> Void
    let onOpenNewChat: () -> Void
    let onOpenConv: (String) -> Void
    let onDelete: () -> Void

    @ViewState private var hovered: Bool = false

    private var isPreviewable: Bool {
        LibraryWorkbenchStore.isViewableImage(file)
            || LibraryWorkbenchStore.isPDF(file)
            || LibraryWorkbenchStore.isTextPreviewable(file)
    }

    var body: some View {
        HStack(spacing: 10) {
            if selecting {
                Image(systemName: selected ? "checkmark.circle.fill" : "circle")
                    .foregroundStyle(selected ? Color.accentColor : .secondary)
            }

            ZStack {
                RoundedRectangle(cornerRadius: 6)
                    .fill(Color.primary.opacity(0.06))
                if LibraryWorkbenchStore.isViewableImage(file),
                   let thumbnailData, let img = NSImage(data: thumbnailData) {
                    Image(nsImage: img)
                        .resizable()
                        .aspectRatio(contentMode: .fill)
                } else {
                    Text(LibraryWorkbenchStore.badgeText(for: file))
                        .font(.system(size: 10, weight: .bold, design: .rounded))
                        .foregroundStyle(.secondary)
                }
            }
            .frame(width: 34, height: 34)
            .clipShape(RoundedRectangle(cornerRadius: 6))

            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(file.name)
                        .font(.callout.weight(.medium))
                        .lineLimit(1)
                    if file.source == "agent" {
                        Text("生成")
                            .font(.system(size: 10, weight: .semibold))
                            .padding(.horizontal, 5)
                            .padding(.vertical, 1)
                            .background(Capsule().fill(Color.accentColor.opacity(0.14)))
                            .foregroundStyle(Color.accentColor)
                    }
                }
                HStack(spacing: 6) {
                    Text(ByteCountFormatter.string(fromByteCount: file.size, countStyle: .file))
                    Text("·")
                    Text(LibraryWorkbenchStore.relativeTimeText(ms: file.createdAt))
                    if let convLabel = LibraryWorkbenchStore.conversationLabel(for: file) {
                        Text("·")
                        Text(convLabel).lineLimit(1)
                    }
                }
                .font(.caption2)
                .foregroundStyle(.secondary)
            }

            Spacer()

            if !selecting {
                HStack(spacing: 6) {
                    if isPreviewable {
                        Button("预览", action: onPreview)
                            .controlSize(.small)
                    }
                    Button {
                        onDownload()
                    } label: {
                        Image(systemName: "arrow.down.circle")
                    }
                    .buttonStyle(.borderless)
                    .help("下载到本地")

                    Menu {
                        if isPreviewable {
                            Button(LibraryWorkbenchStore.isViewableImage(file) ? "查看大图" : "预览", action: onPreview)
                        }
                        Button("下载到本地…", action: onDownload)
                        Divider()
                        if canAttachActive {
                            Button("附加到当前对话", action: onAttachActive)
                        }
                        Button("在新对话里用", action: onOpenNewChat)
                        if let conv = file.conv, conv.hidden != true {
                            Button("打开所在对话") { onOpenConv(conv.key) }
                        }
                        Divider()
                        Button("删除…", role: .destructive, action: onDelete)
                    } label: {
                        Image(systemName: "ellipsis.circle")
                            .foregroundStyle(.secondary)
                    }
                    .menuStyle(.borderlessButton)
                    .menuIndicator(.hidden)
                    .frame(width: 22)
                }
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(
            RoundedRectangle(cornerRadius: 8)
                .fill(selected ? Color.accentColor.opacity(0.1) : (hovered ? Color.primary.opacity(0.04) : .clear))
        )
        .contentShape(Rectangle())
        .onTapGesture(perform: onPrimaryTap)
        .onHover { hovered = $0 }
    }
}

// MARK: - Native Preview Sheets

private struct LibraryPDFPreviewSheet: View {
    @Environment(\.dismiss) private var dismiss
    let title: String
    let data: Data
    let onSave: () -> Void

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text(title).font(.headline).lineLimit(1)
                Spacer()
                Button("下载到本地…", action: onSave)
                    .controlSize(.small)
                Button("关闭") { dismiss() }
                    .controlSize(.small)
                    .keyboardShortcut(.cancelAction)
            }
            .padding(12)
            .background(.bar)
            Divider()
            PDFKitView(data: data)
        }
        .frame(minWidth: 720, minHeight: 560)
    }
}

private struct LibraryTextPreviewSheet: View {
    @Environment(\.dismiss) private var dismiss
    let title: String
    let content: String
    let onSave: () -> Void

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text(title).font(.headline).lineLimit(1)
                Spacer()
                Button("复制全部") {
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(content, forType: .string)
                }
                .controlSize(.small)
                Button("下载到本地…", action: onSave)
                    .controlSize(.small)
                Button("关闭") { dismiss() }
                    .controlSize(.small)
                    .keyboardShortcut(.cancelAction)
            }
            .padding(12)
            .background(.bar)
            Divider()
            ScrollView([.vertical, .horizontal]) {
                Text(content)
                    .font(.system(.callout, design: .monospaced))
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(14)
            }
        }
        .frame(minWidth: 680, minHeight: 500)
    }
}

private struct PDFKitView: NSViewRepresentable {
    let data: Data

    func makeNSView(context: Context) -> PDFView {
        let view = PDFView()
        view.autoScales = true
        view.document = PDFDocument(data: data)
        return view
    }

    func updateNSView(_ nsView: PDFView, context: Context) {
        nsView.document = PDFDocument(data: data)
    }
}
