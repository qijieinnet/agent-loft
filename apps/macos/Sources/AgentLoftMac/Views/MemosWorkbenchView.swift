import AppKit
import LoftKit
import SwiftUI
import UniformTypeIdentifiers

struct MemosWorkbenchView: View {
    @Environment(\.closeLoftWindow) private var dismiss
    @Bindable var fleet: FleetStore
    let serverProfileId: String

    @ViewState private var store: MemoWorkbenchStore? = nil

    // Sheets & prompts
    @ViewState private var showConnectSource = false
    @ViewState private var showManageSource = false
    @ViewState private var showVersionHistory = false
    @ViewState private var showConflictSheet = false
    @ViewState private var showTemplatePicker = false
    @ViewState private var showLinkSheet = false
    @ViewState private var organizeTarget: OrganizeTarget? = nil
    @ViewState private var newFolderParent: String? = nil
    @ViewState private var newFolderName = ""
    @ViewState private var newNoteDir: String? = nil
    @ViewState private var newNoteName = ""
    @ViewState private var folderToDelete: String? = nil
    @ViewState private var pendingUnsavedAction: (() -> Void)? = nil

    private struct OrganizeTarget: Identifiable {
        let id = UUID()
        let path: String
        let isDirectory: Bool
    }

    var body: some View {
        Group {
            if let store {
                workbenchContent(store)
            } else {
                ProgressView()
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .frame(minWidth: 860, idealWidth: 1080, minHeight: 580, idealHeight: 720)
        .onAppear {
            if store == nil {
                let backend = LiveMemoBackend { [fleet, serverProfileId] in
                    try fleet.sessionClient(serverProfileId)
                }
                let created = MemoWorkbenchStore(serverProfileId: serverProfileId, backend: backend)
                store = created
                Task { await created.loadSources() }
            }
        }
    }

    @ViewBuilder
    private func workbenchContent(_ store: MemoWorkbenchStore) -> some View {
        ZStack(alignment: .bottom) {
            if store.loadingSources && store.sources.isEmpty {
                VStack(spacing: 10) {
                    ProgressView()
                    Text("正在读取笔记库…").font(.caption).foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if store.sources.isEmpty {
                noSourcesEmptyState(store)
            } else {
                HSplitView {
                    if store.sidebarVisible {
                        MemoSidebarView(
                            store: store,
                            guardUnsaved: { action in guardUnsavedChanges(store, action) },
                            onNewNoteInDir: { dir in
                                guardUnsavedChanges(store) {
                                    newNoteName = ""
                                    newNoteDir = dir
                                }
                            },
                            onNewFolderInDir: { dir in
                                newFolderName = ""
                                newFolderParent = dir
                            },
                            onRenameOrMoveFile: { path in
                                organizeTarget = OrganizeTarget(path: path, isDirectory: false)
                            },
                            onRenameOrMoveFolder: { dir in
                                organizeTarget = OrganizeTarget(path: dir, isDirectory: true)
                            },
                            onDeleteFolder: { dir in
                                folderToDelete = dir
                            },
                            onImportToDir: { dir in
                                pickAndImportFiles(store, intoDir: dir)
                            },
                            onOpenTemplatePicker: {
                                guardUnsavedChanges(store) { showTemplatePicker = true }
                            },
                            onConnectSource: { showConnectSource = true },
                            onManageSource: { showManageSource = true }
                        )
                        .frame(minWidth: 220, idealWidth: 256, maxWidth: 340)
                    }

                    mainPane(store)
                        .frame(minWidth: 520, maxWidth: .infinity, maxHeight: .infinity)
                }
            }

            if let toast = store.toastMessage {
                Text(toast)
                    .font(.caption.weight(.medium))
                    .padding(.horizontal, 12)
                    .padding(.vertical, 6)
                    .background(.regularMaterial, in: Capsule())
                    .overlay(Capsule().strokeBorder(SidebarPalette.border, lineWidth: 0.5))
                    .shadow(color: .black.opacity(0.1), radius: 6, y: 2)
                    .padding(.bottom, 14)
                    .transition(.opacity.combined(with: .move(edge: .bottom)))
            }
        }
        .animation(.easeInOut(duration: 0.16), value: store.toastMessage)
        .panelEdited(store.isDirty)
        .sheet(isPresented: $showConnectSource) {
            MemoConnectSourceSheet(store: store)
        }
        .sheet(isPresented: $showManageSource) {
            MemoManageSourceSheet(
                store: store,
                onImport: { pickAndImportFiles(store, intoDir: store.activeDir) },
                onExportZip: { exportZip(store) }
            )
        }
        .sheet(isPresented: $showVersionHistory) {
            MemoVersionHistorySheet(store: store)
        }
        .sheet(isPresented: $showConflictSheet) {
            if let conflict = store.conflict {
                MemoConflictSheet(store: store, conflict: conflict)
            }
        }
        .sheet(isPresented: $showTemplatePicker) {
            MemoTemplatePickerSheet { tpl in
                Task { await store.createFromTemplate(tpl) }
            }
        }
        .sheet(isPresented: $showLinkSheet) {
            MemoInsertLinkSheet { label, url in
                store.triggerFormat(.link(text: label, url: url))
            }
        }
        .sheet(item: $organizeTarget) { target in
            MemoOrganizeSheet(store: store, originalPath: target.path, isDirectory: target.isDirectory)
        }
        .alert("新建文件夹", isPresented: Binding(
            get: { newFolderParent != nil },
            set: { if !$0 { newFolderParent = nil } }
        )) {
            TextField("文件夹名称", text: $newFolderName)
            Button("取消", role: .cancel) { newFolderParent = nil }
            Button("创建") {
                let parent = newFolderParent ?? ""
                let name = newFolderName
                newFolderParent = nil
                Task { await store.createFolder(name: name, parentDir: parent) }
            }
        }
        .alert("新建笔记", isPresented: Binding(
            get: { newNoteDir != nil },
            set: { if !$0 { newNoteDir = nil } }
        )) {
            TextField("文件名（如 ideas.md）", text: $newNoteName)
            Button("取消", role: .cancel) { newNoteDir = nil }
            Button("创建") {
                let dir = newNoteDir ?? ""
                let name = newNoteName
                newNoteDir = nil
                Task { await store.startNewNote(inDir: dir, name: name) }
            }
        }
        .alert("确认删除文件夹？", isPresented: Binding(
            get: { folderToDelete != nil },
            set: { if !$0 { folderToDelete = nil } }
        )) {
            Button("取消", role: .cancel) { folderToDelete = nil }
            Button("永久删除", role: .destructive) {
                if let dir = folderToDelete {
                    folderToDelete = nil
                    Task { await store.deleteFolder(dir) }
                }
            }
        } message: {
            Text("将永久删除文件夹「\(folderToDelete ?? "")」及其中的所有文件，不可恢复。")
        }
        .alert("存在未保存的修改", isPresented: Binding(
            get: { pendingUnsavedAction != nil },
            set: { if !$0 { pendingUnsavedAction = nil } }
        )) {
            Button("取消", role: .cancel) { pendingUnsavedAction = nil }
            Button("放弃修改并继续", role: .destructive) {
                let action = pendingUnsavedAction
                pendingUnsavedAction = nil
                action?()
            }
            Button("保存并继续") {
                let action = pendingUnsavedAction
                pendingUnsavedAction = nil
                Task {
                    await store.saveNow()
                    if store.conflict == nil { action?() }
                }
            }
        } message: {
            Text("当前笔记有尚未保存的更改。")
        }
    }

    // MARK: - Empty State (No Libraries Yet)

    private func noSourcesEmptyState(_ store: MemoWorkbenchStore) -> some View {
        VStack(spacing: 14) {
            Image(systemName: "book.closed")
                .font(.system(size: 38, weight: .light))
                .foregroundStyle(.secondary)
            Text("还没有连接的笔记库")
                .font(.title3.weight(.semibold))
            if let err = store.sourceError {
                Text(err).font(.caption).foregroundStyle(.red)
            }
            HStack(spacing: 10) {
                Button {
                    Task { await store.createQuickLocalSource() }
                } label: {
                    Label("创建本地笔记库", systemImage: "plus")
                }
                .buttonStyle(.borderedProminent)

                Button("连接 WebDAV / S3…") {
                    showConnectSource = true
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    // MARK: - Right Main Pane

    @ViewBuilder
    private func mainPane(_ store: MemoWorkbenchStore) -> some View {
        VStack(spacing: 0) {
            noteToolbar(store)
            Divider()

            if let conflict = store.conflict {
                conflictBanner(store, conflict: conflict)
                Divider()
            }

            if store.loadingFile {
                ProgressView()
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if let path = store.activeFilePath {
                if let imgData = store.activeImageData, let decoded = PhotoImageDecoder.decode(data: imgData) {
                    MemoImageFilePreview(image: decoded.image, pixelSize: decoded.pixelSize, data: imgData, path: path)
                        .id(path)
                } else if let binaryMsg = store.activeBinaryMessage {
                    ContentUnavailableView(MemoMarkdownHelper.fileName(of: path), systemImage: "doc", description: Text(binaryMsg))
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    editorWorkspace(store)
                }
            } else {
                noteEmptyState(store)
            }
        }
        .background(Color(nsColor: .textBackgroundColor))
    }

    // MARK: - Top Note Toolbar

    private func noteToolbar(_ store: MemoWorkbenchStore) -> some View {
        HStack(spacing: 8) {
            Button {
                withAnimation(.easeInOut(duration: 0.16)) { store.sidebarVisible.toggle() }
            } label: {
                Image(systemName: "sidebar.left")
                    .font(.system(size: 13.5))
                    .frame(width: 26, height: 26)
            }
            .buttonStyle(.borderless)
            .help("显示/隐藏侧栏")

            if let path = store.activeFilePath {
                VStack(alignment: .leading, spacing: 1) {
                    Text(MemoMarkdownHelper.stem(of: path))
                        .font(.system(size: 13.5, weight: .semibold))
                        .lineLimit(1)
                    let dir = MemoMarkdownHelper.parentDir(of: path)
                    if !dir.isEmpty {
                        Text(dir)
                            .font(.system(size: 10.5))
                            .foregroundStyle(.tertiary)
                            .lineLimit(1)
                    }
                }
                .help(path)
            }

            Spacer(minLength: 8)

            if let path = store.activeFilePath, !store.isImageActive && store.activeBinaryMessage == nil {
                // Mode Switcher (Edit / Split / Preview) for writable Markdown
                if store.canWrite && store.isMarkdownActive {
                    Picker("", selection: Binding(
                        get: { store.viewMode },
                        set: { store.setViewMode($0) }
                    )) {
                        ForEach(MemoViewMode.allCases) { mode in
                            Image(systemName: mode.icon)
                                .help(mode.title)
                                .tag(mode)
                        }
                    }
                    .pickerStyle(.segmented)
                    .labelsHidden()
                    .frame(width: 96)
                }

                Button {
                    store.showFindBar.toggle()
                    if store.showFindBar && store.effectiveViewMode == .preview && store.canWrite {
                        store.setViewMode(.split)
                    }
                } label: {
                    Image(systemName: "magnifyingglass")
                        .font(.system(size: 13))
                        .frame(width: 26, height: 26)
                }
                .buttonStyle(.borderless)
                .keyboardShortcut("f", modifiers: [.command])
                .help("文内查找与替换（⌘F）")

                if store.isMarkdownActive {
                    Button {
                        store.showOutline.toggle()
                    } label: {
                        Image(systemName: "list.bullet.indent")
                            .font(.system(size: 13))
                            .frame(width: 26, height: 26)
                    }
                    .buttonStyle(.borderless)
                    .help("文章目录大纲")
                    .popover(isPresented: Binding(
                        get: { store.showOutline },
                        set: { store.showOutline = $0 }
                    ), arrowEdge: .bottom) {
                        outlinePopover(store)
                    }
                }

                Button {
                    store.toggleStar(path)
                } label: {
                    Image(systemName: store.isStarred(path) ? "star.fill" : "star")
                        .font(.system(size: 13))
                        .foregroundStyle(store.isStarred(path) ? .orange : .primary)
                        .frame(width: 26, height: 26)
                }
                .buttonStyle(.borderless)
                .help(store.isStarred(path) ? "取消收藏" : "收藏笔记")

                Menu {
                    if !store.isUnbornNote {
                        Button { showVersionHistory = true } label: { Label("版本历史…", systemImage: "clock.arrow.circlepath") }
                    }
                    Button {
                        sendNoteToActiveChat(store)
                    } label: { Label("围绕此笔记对话", systemImage: "bubble.left.and.bubble.right") }
                    .disabled(fleet.activeTab?.serverProfileId != serverProfileId)

                    Divider()
                    Button {
                        exportNote(store, format: "md")
                    } label: { Label("导出 Markdown…", systemImage: "doc.text") }
                    Button {
                        exportNote(store, format: "html")
                    } label: { Label("导出 HTML…", systemImage: "globe") }
                    Button {
                        NSPasteboard.general.clearContents()
                        NSPasteboard.general.setString(store.editorText, forType: .string)
                        store.showToast("已复制正文")
                    } label: { Label("复制全文", systemImage: "doc.on.doc") }

                    if store.canWrite && !store.isUnbornNote {
                        Divider()
                        Button {
                            organizeTarget = OrganizeTarget(path: path, isDirectory: false)
                        } label: { Label("重命名 / 移动…", systemImage: "pencil") }
                        Button(role: .destructive) {
                            Task { await store.trashFile(path) }
                        } label: { Label("移入回收站", systemImage: "trash") }
                    }
                } label: {
                    Image(systemName: "ellipsis.circle")
                        .font(.system(size: 14))
                        .frame(width: 26, height: 26)
                }
                .menuStyle(.borderlessButton)
                .fixedSize()
                .help("更多笔记操作")
            }
        }
        .padding(.horizontal, 12)
        .frame(height: 44)
        .background(.bar)
        .background(
            Group {
                Button("") {
                    if store.canWrite && store.isMarkdownActive {
                        store.setViewMode(store.viewMode == .split ? .edit : .split)
                    }
                }
                .keyboardShortcut("\\", modifiers: [.command])
                .hidden()

                Button("") {
                    if store.canWrite {
                        guardUnsavedChanges(store) { Task { await store.openDailyNote() } }
                    }
                }
                .keyboardShortcut("d", modifiers: [.command, .shift])
                .hidden()
            }
        )
    }

    // MARK: - Conflict Banner

    private func conflictBanner(_ store: MemoWorkbenchStore, conflict: MemoConflictState) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.orange)
            Text("远端版本已更新，本地草稿已保留").font(.caption.weight(.medium))
            Spacer()
            Button("对比与合并") { showConflictSheet = true }
                .controlSize(.small)
                .buttonStyle(.borderedProminent)
            Button("另存副本") { Task { await store.resolveConflictSaveCopy() } }
                .controlSize(.small)
            Button("采用远端") { Task { await store.resolveConflictUseRemote() } }
                .controlSize(.small)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 7)
        .background(Color.orange.opacity(0.12))
    }

    // MARK: - Editor + Preview Workspace + Quiet Floating Status Pill

    private func editorWorkspace(_ store: MemoWorkbenchStore) -> some View {
        let mode = store.effectiveViewMode
        return ZStack(alignment: .bottomTrailing) {
            VStack(spacing: 0) {
                if store.canWrite && store.isMarkdownActive && (mode == .edit || mode == .split) {
                    MemoFormatToolbar(
                        store: store,
                        showLinkPopover: $showLinkSheet,
                        onPickImage: { pickAndUploadInlineImage(store) }
                    )
                    Divider()
                }

                if store.showFindBar {
                    MemoFindBar(store: store)
                    Divider()
                }

                switch mode {
                case .edit:
                    nativeEditor(store, widePadding: true)
                case .preview:
                    MemoPreviewView(store: store)
                case .split:
                    HSplitView {
                        nativeEditor(store, widePadding: false)
                            .frame(minWidth: 260)
                        MemoPreviewView(store: store)
                            .frame(minWidth: 260)
                    }
                }
            }

            floatingStatusPill(store)
                .padding(.trailing, 14)
                .padding(.bottom, 12)
        }
    }

    private func nativeEditor(_ store: MemoWorkbenchStore, widePadding: Bool) -> some View {
        MemoTextEditor(
            text: Binding(
                get: { store.editorText },
                set: { _ in }
            ),
            isMarkdown: store.isMarkdownActive,
            isEditable: store.canWrite,
            widePadding: widePadding,
            findQuery: store.showFindBar ? store.findQuery : "",
            findCaseSensitive: store.findCaseSensitive,
            currentMatchIndex: store.currentMatchIndex,
            command: store.editorCommand,
            onTextEdited: { store.applyUserEdit($0) },
            onPasteImage: { data, mime in
                Task {
                    if let rel = await store.uploadImageAttachment(data: data, contentType: mime) {
                        store.triggerFormat(.insertText("\n![图片](\(rel))\n"))
                    }
                }
            },
            onShortcutLink: { showLinkSheet = true },
            onShortcutSave: { Task { await store.saveNow() } }
        )
    }

    private func floatingStatusPill(_ store: MemoWorkbenchStore) -> some View {
        let stats = store.documentStats
        let (dotColor, label): (Color, String) = {
            if !store.canWrite { return (.secondary, "只读") }
            switch store.saveState {
            case .idle: return (.secondary.opacity(0.6), "\(stats.chars) 字")
            case .dirty: return (.orange, "未保存 · \(stats.chars) 字")
            case .saving: return (.accentColor, "保存中…")
            case .saved: return (.green, "已保存 · \(stats.chars) 字")
            case .conflict: return (.orange, "版本冲突")
            case .error: return (.red, "保存失败")
            }
        }()

        return HStack(spacing: 6) {
            Circle()
                .fill(dotColor)
                .frame(width: 6, height: 6)
            Text(label)
                .font(.system(size: 11).monospacedDigit())
                .foregroundStyle(.secondary)
            if case .error = store.saveState {
                Button("重试") { Task { await store.saveNow() } }
                    .font(.system(size: 11, weight: .medium))
                    .buttonStyle(.borderless)
            } else if store.isDirty && store.canWrite {
                Button("保存") { Task { await store.saveNow() } }
                    .font(.system(size: 11, weight: .medium))
                    .buttonStyle(.borderless)
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 5)
        .background(.regularMaterial, in: Capsule())
        .overlay(Capsule().strokeBorder(SidebarPalette.border.opacity(0.8), lineWidth: 0.5))
    }

    // MARK: - Outline Popover, Image Viewer & Empty Note State

    private func outlinePopover(_ store: MemoWorkbenchStore) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text("文章目录")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)
                Spacer()
                Text("\(store.outlineHeadings.count)")
                    .font(.caption2.monospacedDigit())
                    .foregroundStyle(.tertiary)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            Divider()
            if store.outlineHeadings.isEmpty {
                Text("暂无 Markdown 标题")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .padding(16)
            } else {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 2) {
                        ForEach(store.outlineHeadings) { heading in
                            Button {
                                store.jumpToOutlineHeading(heading)
                                store.showOutline = false
                            } label: {
                                HStack(spacing: 6) {
                                    Text(heading.title)
                                        .font(.system(size: 12.5, weight: heading.level == 1 ? .semibold : .regular))
                                        .lineLimit(1)
                                    Spacer()
                                    Text("L\(heading.line)")
                                        .font(.caption2.monospacedDigit())
                                        .foregroundStyle(.tertiary)
                                }
                                .padding(.leading, CGFloat((heading.level - 1) * 12))
                                .padding(.horizontal, 8)
                                .padding(.vertical, 5)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(6)
                }
                .frame(maxHeight: 320)
            }
        }
        .frame(width: 260)
    }

    private func noteEmptyState(_ store: MemoWorkbenchStore) -> some View {
        VStack(spacing: 12) {
            Image(systemName: "note.text")
                .font(.system(size: 36, weight: .light))
                .foregroundStyle(.tertiary)
            Text("选择或新建一篇笔记")
                .font(.callout)
                .foregroundStyle(.secondary)
            if store.canWrite {
                HStack(spacing: 8) {
                    Button {
                        Task { await store.startNewNote() }
                    } label: { Label("新建笔记", systemImage: "square.and.pencil") }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)

                    Button {
                        Task { await store.openDailyNote() }
                    } label: { Label("今日日记", systemImage: "calendar") }
                    .controlSize(.small)

                    Button {
                        showTemplatePicker = true
                    } label: { Label("从模板新建", systemImage: "doc.on.clipboard") }
                    .controlSize(.small)
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    // MARK: - Actions (Chat Bridge, Native File Open/Save Panels)

    private func guardUnsavedChanges(_ store: MemoWorkbenchStore, _ proceed: @escaping () -> Void) {
        if store.isDirty && store.canWrite {
            pendingUnsavedAction = proceed
        } else {
            proceed()
        }
    }

    private func sendNoteToActiveChat(_ store: MemoWorkbenchStore) {
        guard let path = store.activeFilePath, fleet.activeTab?.serverProfileId == serverProfileId else { return }
        let snippet = "【备忘录：\(path)】\n\(store.editorText.prefix(6000))"
        if let conv = fleet.activeConversation {
            let existing = fleet.draftTextByConv[conv.id] ?? ""
            fleet.draftTextByConv[conv.id] = existing.isEmpty ? snippet : "\(existing)\n\n\(snippet)"
            dismiss()
        } else if let ch = fleet.activeChannel {
            let topicId = fleet.channelTopicIdByKey["\(ch.serverProfileId)::ch::\(ch.channel.id)"]
            let bucket = fleet.channelMessageBucketKey(serverProfileId: ch.serverProfileId, channelId: ch.channel.id, topicId: topicId)
            let existing = fleet.draftTextByChannelBucket[bucket] ?? ""
            fleet.draftTextByChannelBucket[bucket] = existing.isEmpty ? snippet : "\(existing)\n\n\(snippet)"
            dismiss()
        }
    }

    private func pickAndUploadInlineImage(_ store: MemoWorkbenchStore) {
        let panel = NSOpenPanel()
        panel.allowedContentTypes = [.png, .jpeg, .gif, .webP]
        panel.allowsMultipleSelection = false
        guard panel.runModal() == .OK, let url = panel.url, let data = try? Data(contentsOf: url) else { return }
        let ext = url.pathExtension.lowercased()
        let mime = ext == "jpg" || ext == "jpeg" ? "image/jpeg" : ext == "gif" ? "image/gif" : ext == "webp" ? "image/webp" : "image/png"
        Task {
            if let rel = await store.uploadImageAttachment(data: data, contentType: mime) {
                store.triggerFormat(.insertText("\n![\(url.deletingPathExtension().lastPathComponent)](\(rel))\n"))
            }
        }
    }

    private func pickAndImportFiles(_ store: MemoWorkbenchStore, intoDir dir: String) {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = true
        panel.canChooseDirectories = false
        panel.allowedContentTypes = [.plainText, .png, .jpeg, .gif, .webP, .json, .yaml, .html]
        guard panel.runModal() == .OK, !panel.urls.isEmpty else { return }
        Task { await store.importFiles(urls: panel.urls, intoDir: dir) }
    }

    private func exportNote(_ store: MemoWorkbenchStore, format: String) {
        guard let path = store.activeFilePath else { return }
        let panel = NSSavePanel()
        let base = MemoMarkdownHelper.stem(of: path)
        panel.nameFieldStringValue = format == "html" ? "\(base).html" : "\(base).md"
        guard panel.runModal() == .OK, let url = panel.url else { return }
        Task {
            do {
                let data = try await store.exportCurrentNote(format: format)
                try data.write(to: url)
                store.showToast("已导出至 \(url.lastPathComponent)")
            } catch {
                store.showToast("导出失败：\(error.localizedDescription)")
            }
        }
    }

    private func exportZip(_ store: MemoWorkbenchStore) {
        let panel = NSSavePanel()
        panel.nameFieldStringValue = "\(store.activeSource?.name ?? "memos").zip"
        panel.allowedContentTypes = [.zip]
        guard panel.runModal() == .OK, let url = panel.url else { return }
        Task {
            do {
                let data = try await store.exportLibraryZip()
                try data.write(to: url)
                store.showToast("已导出整库 ZIP")
            } catch {
                store.showToast("导出失败：\(error.localizedDescription)")
            }
        }
    }
}

private struct MemoImageFilePreview: View {
    let image: NSImage
    let pixelSize: CGSize
    let data: Data
    let path: String
    @ViewState private var showLightbox = false

    var body: some View {
        VStack(spacing: 14) {
            Button {
                showLightbox = true
            } label: {
                Image(nsImage: image)
                    .resizable()
                    .scaledToFit()
                    .frame(maxWidth: 820, maxHeight: 580)
                    .clipShape(RoundedRectangle(cornerRadius: 10))
                    .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(SidebarPalette.border))
            }
            .buttonStyle(.plain)
            .help("点击打开大图预览")

            HStack(spacing: 10) {
                Text("\(MemoMarkdownHelper.fileName(of: path)) · \(Int(pixelSize.width)) × \(Int(pixelSize.height)) · \(ByteCountFormatter.string(fromByteCount: Int64(data.count), countStyle: .file))")
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(.secondary)
                Button {
                    showLightbox = true
                } label: {
                    Label("大图预览", systemImage: "arrow.up.left.and.arrow.down.right")
                        .font(.caption)
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
            }
        }
        .padding(24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .loftPhotoWindow(MemoMarkdownHelper.fileName(of: path), isPresented: $showLightbox) {
            ChatPhotoViewer(
                source: .memory(image, data: data),
                items: [ChatPhotoItem(path: path, title: MemoMarkdownHelper.fileName(of: path))]
            )
        }
    }
}
