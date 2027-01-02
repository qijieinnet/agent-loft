import LoftKit
import SwiftUI
import UniformTypeIdentifiers

struct MemoSidebarView: View {
    @Bindable var store: MemoWorkbenchStore
    let guardUnsaved: (@escaping () -> Void) -> Void
    let onNewNoteInDir: (String) -> Void
    let onNewFolderInDir: (String) -> Void
    let onRenameOrMoveFile: (String) -> Void
    let onRenameOrMoveFolder: (String) -> Void
    let onDeleteFolder: (String) -> Void
    let onImportToDir: (String) -> Void
    let onOpenTemplatePicker: () -> Void
    let onConnectSource: () -> Void
    let onManageSource: () -> Void

    @FocusState private var searchFocused: Bool
    @ViewState private var rootDropHighlighted = false

    var body: some View {
        VStack(spacing: 0) {
            libraryHeader
            searchBar
            if !store.searchActive && !store.showingTrash {
                viewTabsBar
            }
            Divider()

            if store.showingTrash {
                trashPanel
            } else if store.searchActive {
                searchResultsPanel
            } else {
                switch store.sidebarTab {
                case .tree:
                    fileTreePanel
                case .recent:
                    recentAndStarsPanel
                case .tags:
                    tagsPanel
                case .tasks:
                    tasksPanel
                }
            }
        }
        .background(SidebarPalette.background)
    }

    // MARK: - Header

    private var libraryHeader: some View {
        HStack(spacing: 6) {
            Menu {
                ForEach(store.sources) { src in
                    Button {
                        guard src.id != store.selectedSourceId else { return }
                        guardUnsaved {
                            Task { await store.selectSource(src.id) }
                        }
                    } label: {
                        HStack {
                            Text(store.displayName(for: src))
                            if src.id == store.selectedSourceId {
                                Image(systemName: "checkmark")
                            }
                        }
                    }
                }
                Divider()
                Button { onConnectSource() } label: {
                    Label("连接笔记库…", systemImage: "plus")
                }
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: store.activeSource?.isShared == true ? "person.2" : "book.closed")
                        .font(.system(size: 12.5, weight: .medium))
                        .foregroundStyle(SidebarPalette.soft)
                    Text(store.activeSource?.name ?? "笔记库")
                        .font(.system(size: 13.5, weight: .semibold))
                        .lineLimit(1)
                    if store.activeSource?.isReadOnly == true {
                        Text("只读")
                            .font(.system(size: 10, weight: .medium))
                            .padding(.horizontal, 5)
                            .padding(.vertical, 1)
                            .background(SidebarPalette.hover, in: Capsule())
                            .foregroundStyle(.secondary)
                    }
                    Image(systemName: "chevron.up.chevron.down")
                        .font(.system(size: 9.5, weight: .semibold))
                        .foregroundStyle(.tertiary)
                }
                .padding(.horizontal, 6)
                .padding(.vertical, 4)
                .contentShape(Rectangle())
            }
            .menuStyle(.borderlessButton)
            .fixedSize(horizontal: false, vertical: true)

            Spacer(minLength: 4)

            if store.canWrite {
                Button {
                    guardUnsaved {
                        Task { await store.startNewNote() }
                    }
                } label: {
                    Image(systemName: "square.and.pencil")
                        .font(.system(size: 13.5))
                        .frame(width: 26, height: 26)
                }
                .buttonStyle(.borderless)
                .help("新建笔记（⌘N）")
                .keyboardShortcut("n", modifiers: [.command])
            }

            Menu {
                if store.canWrite {
                    Button { onNewFolderInDir(store.activeDir) } label: { Label("新建文件夹", systemImage: "folder.badge.plus") }
                    Button {
                        guardUnsaved { Task { await store.openDailyNote() } }
                    } label: { Label("今日日记", systemImage: "calendar") }
                    Button { onOpenTemplatePicker() } label: { Label("从模板新建…", systemImage: "doc.on.clipboard") }
                    Divider()
                }
                Button {
                    store.sortBy = store.sortBy == .name ? .mtime : .name
                } label: {
                    Label(store.sortBy == .name ? "切换为按修改时间排序" : "切换为按名称排序", systemImage: "arrow.up.arrow.down")
                }
                if !store.expandedDirs.isEmpty {
                    Button { store.collapseAllFolders() } label: { Label("全部折叠", systemImage: "arrow.down.right.and.arrow.up.left") }
                }
                Button { Task { await store.refreshTree() } } label: { Label("刷新目录", systemImage: "arrow.clockwise") }
                Divider()
                if store.canWrite {
                    Button {
                        store.showingTrash.toggle()
                        if store.showingTrash { Task { await store.loadTrash() } }
                    } label: { Label("回收站", systemImage: "trash") }
                }
                Button { onConnectSource() } label: { Label("连接新笔记库…", systemImage: "plus.circle") }
                if store.activeSource?.isShared == false {
                    Button { onManageSource() } label: { Label("管理当前库…", systemImage: "gearshape") }
                }
            } label: {
                Image(systemName: "ellipsis")
                    .font(.system(size: 13))
                    .frame(width: 26, height: 26)
            }
            .menuStyle(.borderlessButton)
            .fixedSize()
            .help("笔记库操作")
        }
        .padding(.horizontal, 10)
        .padding(.top, 10)
        .padding(.bottom, 6)
    }

    // MARK: - Search Bar

    private var searchBar: some View {
        HStack(spacing: 6) {
            HStack(spacing: 5) {
                Image(systemName: "magnifyingglass")
                    .font(.system(size: 11.5))
                    .foregroundStyle(.secondary)
                TextField("搜索笔记", text: Binding(
                    get: { store.searchQuery },
                    set: { store.updateSearchQuery($0) }
                ))
                .textFieldStyle(.plain)
                .font(.system(size: 12.5))
                .focused($searchFocused)
                .onSubmit {
                    Task { await store.performSearch(reset: true) }
                }
                if !store.searchQuery.isEmpty || store.searchActive {
                    Button {
                        store.stopSearch()
                        searchFocused = false
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .font(.system(size: 12))
                            .foregroundStyle(.tertiary)
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 5)
            .background(Color(nsColor: .controlBackgroundColor).opacity(0.85), in: RoundedRectangle(cornerRadius: 7))
            .overlay(RoundedRectangle(cornerRadius: 7).strokeBorder(SidebarPalette.border.opacity(0.8), lineWidth: 0.7))
        }
        .padding(.horizontal, 10)
        .padding(.bottom, 8)
        .background(
            Button("") {
                store.sidebarVisible = true
                store.showingTrash = false
                searchFocused = true
            }
            .keyboardShortcut("o", modifiers: [.command])
            .hidden()
        )
    }

    // MARK: - 4 View Tabs

    private var viewTabsBar: some View {
        HStack(spacing: 2) {
            ForEach(MemoSidebarTab.allCases) { tab in
                let selected = store.sidebarTab == tab
                Button {
                    store.sidebarTab = tab
                    if tab == .tags { Task { await store.loadMeta() } }
                    if tab == .tasks { Task { await store.loadTasks() } }
                } label: {
                    Text(tab.title)
                        .font(.system(size: 11.5, weight: selected ? .semibold : .regular))
                        .foregroundStyle(selected ? SidebarPalette.text : SidebarPalette.soft)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 4)
                        .background(selected ? SidebarPalette.hover : .clear, in: RoundedRectangle(cornerRadius: 6))
                }
                .buttonStyle(.plain)
            }
        }
        .padding(3)
        .background(Color.primary.opacity(0.035), in: RoundedRectangle(cornerRadius: 8))
        .padding(.horizontal, 10)
        .padding(.bottom, 8)
    }

    // MARK: - File Tree (Obsidian-style expandable + drag & drop)

    private var fileTreePanel: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 1) {
                let rootState = store.treeCache[""]
                if rootState?.loading == true && (rootState?.entries.isEmpty ?? true) {
                    ProgressView().controlSize(.small)
                        .frame(maxWidth: .infinity)
                        .padding(.top, 24)
                } else if let err = rootState?.error, (rootState?.entries.isEmpty ?? true) {
                    VStack(spacing: 8) {
                        Text(err).font(.caption).foregroundStyle(.secondary).multilineTextAlignment(.center)
                        Button("重试") { Task { await store.loadFolder("") } }.controlSize(.small)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(20)
                } else if store.sortedEntries(in: "").isEmpty {
                    VStack(spacing: 8) {
                        Image(systemName: "doc.text")
                            .font(.title3)
                            .foregroundStyle(.tertiary)
                        Text("暂无笔记")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                        if store.canWrite {
                            Button("新建笔记") {
                                guardUnsaved { Task { await store.startNewNote() } }
                            }
                            .controlSize(.small)
                        }
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.top, 36)
                } else {
                    MemoTreeBranchView(
                        store: store,
                        dir: "",
                        depth: 0,
                        guardUnsaved: guardUnsaved,
                        onNewNoteInDir: onNewNoteInDir,
                        onNewFolderInDir: onNewFolderInDir,
                        onRenameOrMoveFile: onRenameOrMoveFile,
                        onRenameOrMoveFolder: onRenameOrMoveFolder,
                        onDeleteFolder: onDeleteFolder,
                        onImportToDir: onImportToDir
                    )
                }
            }
            .padding(.horizontal, 6)
            .padding(.vertical, 6)
            .frame(maxWidth: .infinity, minHeight: 240, alignment: .topLeading)
        }
        .overlay(
            RoundedRectangle(cornerRadius: 6)
                .strokeBorder(rootDropHighlighted ? Color.accentColor : .clear, lineWidth: 1.5)
                .padding(4)
        )
        .dropDestination(for: String.self) { items, _ in
            guard store.canWrite, let payload = items.first,
                  let (isDir, srcPath) = MemoDragPayload.decode(payload) else { return false }
            Task { await store.moveItem(from: srcPath, isDirectory: isDir, toDir: "") }
            return true
        } isTargeted: { targeting in
            rootDropHighlighted = targeting && store.canWrite
        }
    }

    // MARK: - Recent & Favorites

    private var recentAndStarsPanel: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 2) {
                if !store.stars.isEmpty {
                    sectionHeader("收藏", count: store.stars.count)
                    ForEach(store.stars, id: \.self) { path in
                        flatNoteRow(path: path, starred: true)
                    }
                }
                if !store.recent.isEmpty {
                    sectionHeader("最近打开", count: store.recent.count)
                        .padding(.top, store.stars.isEmpty ? 0 : 10)
                    ForEach(store.recent, id: \.self) { path in
                        flatNoteRow(path: path, starred: store.isStarred(path))
                    }
                }
                if store.stars.isEmpty && store.recent.isEmpty {
                    emptyHint("暂无收藏或最近记录", icon: "clock")
                }
            }
            .padding(8)
        }
    }

    // MARK: - Tags

    private var tagsPanel: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 8) {
                if !store.metaReady {
                    indexPromptView
                } else if let selected = store.selectedTag {
                    HStack {
                        Button {
                            Task { await store.selectTag(nil) }
                        } label: {
                            Label("#\(selected)", systemImage: "chevron.left")
                                .font(.caption.weight(.semibold))
                        }
                        .buttonStyle(.borderless)
                        Spacer()
                        Text("\(store.tagHits.count)")
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(.secondary)
                    }
                    .padding(.horizontal, 4)

                    if store.loadingTags {
                        ProgressView().controlSize(.small).frame(maxWidth: .infinity).padding()
                    } else if store.tagHits.isEmpty {
                        emptyHint("该标签下暂无笔记", icon: "number")
                    } else {
                        ForEach(store.tagHits) { hit in
                            Button {
                                guardUnsaved { Task { await store.openFile(hit.path) } }
                            } label: {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(MemoMarkdownHelper.stem(of: hit.path))
                                        .font(.system(size: 13, weight: store.activeFilePath == hit.path ? .semibold : .regular))
                                        .lineLimit(1)
                                    if let snippet = hit.snippet, !snippet.isEmpty {
                                        Text(snippet.replacingOccurrences(of: "\n", with: " "))
                                            .font(.caption2)
                                            .foregroundStyle(.secondary)
                                            .lineLimit(2)
                                    }
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(.horizontal, 8)
                                .padding(.vertical, 6)
                                .background(store.activeFilePath == hit.path ? SidebarPalette.hover : .clear, in: RoundedRectangle(cornerRadius: 6))
                            }
                            .buttonStyle(.plain)
                        }
                    }
                } else if store.tags.isEmpty {
                    emptyHint("暂无标签（在正文中使用 #标签）", icon: "number")
                } else {
                    MemoTagFlowLayout(spacing: 6) {
                        ForEach(store.tags) { item in
                            Button {
                                Task { await store.selectTag(item.tag) }
                            } label: {
                                HStack(spacing: 4) {
                                    Text("#\(item.tag)")
                                        .font(.system(size: 12))
                                    Text("\(item.count)")
                                        .font(.system(size: 10.5).monospacedDigit())
                                        .foregroundStyle(.secondary)
                                }
                                .padding(.horizontal, 9)
                                .padding(.vertical, 4)
                                .background(Color(nsColor: .controlBackgroundColor), in: Capsule())
                                .overlay(Capsule().strokeBorder(SidebarPalette.border, lineWidth: 0.6))
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
            }
            .padding(10)
        }
    }

    // MARK: - Tasks

    private var tasksPanel: some View {
        VStack(spacing: 0) {
            HStack {
                Text(store.showDoneTasks ? "全部待办" : "未完成")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)
                Spacer()
                Button(store.showDoneTasks ? "仅看未完成" : "含已完成") {
                    store.showDoneTasks.toggle()
                    Task { await store.loadTasks() }
                }
                .font(.caption)
                .buttonStyle(.borderless)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 6)

            ScrollView {
                LazyVStack(alignment: .leading, spacing: 2) {
                    if !store.metaReady {
                        indexPromptView
                    } else if store.loadingTasks && store.tasks.isEmpty {
                        ProgressView().controlSize(.small).frame(maxWidth: .infinity).padding()
                    } else if store.tasks.isEmpty {
                        emptyHint("暂无待办事项", icon: "checklist")
                    } else {
                        ForEach(store.tasks) { item in
                            HStack(alignment: .top, spacing: 7) {
                                Button {
                                    Task { await store.toggleTaskItem(item) }
                                } label: {
                                    Image(systemName: item.done ? "checkmark.square.fill" : "square")
                                        .font(.system(size: 13))
                                        .foregroundStyle(item.done ? Color.accentColor : .secondary)
                                        .padding(.top, 2)
                                }
                                .buttonStyle(.plain)
                                .disabled(!store.canWrite)

                                Button {
                                    guardUnsaved { Task { await store.openFile(item.path, jumpToLine: item.line) } }
                                } label: {
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(item.text)
                                            .font(.system(size: 12.5))
                                            .strikethrough(item.done)
                                            .foregroundStyle(item.done ? .secondary : .primary)
                                            .lineLimit(2)
                                        Text("\(MemoMarkdownHelper.stem(of: item.path)) · L\(item.line)")
                                            .font(.caption2)
                                            .foregroundStyle(.tertiary)
                                            .lineLimit(1)
                                    }
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                }
                                .buttonStyle(.plain)
                            }
                            .padding(.horizontal, 8)
                            .padding(.vertical, 6)
                            .background(store.activeFilePath == item.path ? SidebarPalette.hover.opacity(0.6) : .clear, in: RoundedRectangle(cornerRadius: 6))
                        }
                    }
                }
                .padding(.horizontal, 6)
                .padding(.bottom, 10)
            }
        }
    }

    // MARK: - Search Results

    private var searchResultsPanel: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 3) {
                if store.searching && store.searchHits.isEmpty {
                    ProgressView().controlSize(.small).frame(maxWidth: .infinity).padding(.top, 24)
                } else if !store.searchReady {
                    indexPromptView
                } else if store.searchHits.isEmpty {
                    emptyHint("未找到匹配笔记", icon: "magnifyingglass")
                } else {
                    ForEach(store.searchHits) { hit in
                        Button {
                            guardUnsaved { Task { await store.openFile(hit.path) } }
                        } label: {
                            VStack(alignment: .leading, spacing: 3) {
                                Text(MemoMarkdownHelper.stem(of: hit.path))
                                    .font(.system(size: 13, weight: store.activeFilePath == hit.path ? .semibold : .medium))
                                    .lineLimit(1)
                                if let snippet = hit.snippet, !snippet.isEmpty {
                                    Text(snippet.replacingOccurrences(of: "\n", with: " "))
                                        .font(.caption2)
                                        .foregroundStyle(.secondary)
                                        .lineLimit(2)
                                }
                                Text(hit.path)
                                    .font(.system(size: 10.5, design: .monospaced))
                                    .foregroundStyle(.tertiary)
                                    .lineLimit(1)
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 6)
                            .background(store.activeFilePath == hit.path ? SidebarPalette.hover : .clear, in: RoundedRectangle(cornerRadius: 6))
                        }
                        .buttonStyle(.plain)
                    }
                    if store.searchHasMore {
                        Button("加载更多") {
                            Task { await store.performSearch(reset: false) }
                        }
                        .controlSize(.small)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 6)
                    }
                }
            }
            .padding(8)
        }
    }

    // MARK: - Trash Panel

    private var trashPanel: some View {
        VStack(spacing: 0) {
            HStack(spacing: 6) {
                Button {
                    store.showingTrash = false
                } label: {
                    Label("回收站", systemImage: "chevron.left")
                        .font(.caption.weight(.semibold))
                }
                .buttonStyle(.borderless)
                Spacer()
                if !store.trashItems.isEmpty && store.canWrite {
                    Button("清空", role: .destructive) {
                        Task { await store.emptyTrash() }
                    }
                    .font(.caption)
                    .buttonStyle(.borderless)
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)

            Divider()

            ScrollView {
                LazyVStack(alignment: .leading, spacing: 4) {
                    if store.loadingTrash {
                        ProgressView().controlSize(.small).frame(maxWidth: .infinity).padding(.top, 24)
                    } else if store.trashItems.isEmpty {
                        emptyHint("回收站为空", icon: "trash")
                    } else {
                        ForEach(store.trashItems) { item in
                            HStack(spacing: 6) {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(MemoMarkdownHelper.fileName(of: item.originalPath))
                                        .font(.system(size: 12.5, weight: .medium))
                                        .lineLimit(1)
                                    Text(item.originalPath)
                                        .font(.caption2)
                                        .foregroundStyle(.tertiary)
                                        .lineLimit(1)
                                }
                                Spacer(minLength: 4)
                                Button {
                                    Task { await store.restoreFromTrash(item) }
                                } label: {
                                    Image(systemName: "arrow.uturn.backward")
                                        .font(.caption)
                                }
                                .buttonStyle(.borderless)
                                .help("恢复")
                                Button(role: .destructive) {
                                    Task { await store.purgeFromTrash(item) }
                                } label: {
                                    Image(systemName: "xmark")
                                        .font(.caption)
                                }
                                .buttonStyle(.borderless)
                                .help("永久删除")
                            }
                            .padding(.horizontal, 8)
                            .padding(.vertical, 6)
                            .background(Color.primary.opacity(0.03), in: RoundedRectangle(cornerRadius: 6))
                        }
                    }
                }
                .padding(8)
            }
        }
    }

    // MARK: - Small Reusable Parts

    private func sectionHeader(_ title: String, count: Int) -> some View {
        HStack {
            Text(title)
                .font(.caption.weight(.semibold))
                .foregroundStyle(.secondary)
            Text("\(count)")
                .font(.caption2.monospacedDigit())
                .foregroundStyle(.tertiary)
            Spacer()
        }
        .padding(.horizontal, 6)
        .padding(.vertical, 3)
    }

    private func flatNoteRow(path: String, starred: Bool) -> some View {
        let selected = store.activeFilePath == path
        return HStack(spacing: 6) {
            Button {
                guardUnsaved { Task { await store.openFile(path) } }
            } label: {
                HStack(spacing: 7) {
                    Image(systemName: MemoMarkdownHelper.isImage(path) ? "photo" : "doc.text")
                        .font(.system(size: 12))
                        .foregroundStyle(selected ? SidebarPalette.text : SidebarPalette.soft)
                    VStack(alignment: .leading, spacing: 1) {
                        Text(MemoMarkdownHelper.stem(of: path))
                            .font(.system(size: 13, weight: selected ? .semibold : .regular))
                            .lineLimit(1)
                        let dir = MemoMarkdownHelper.parentDir(of: path)
                        if !dir.isEmpty {
                            Text(dir)
                                .font(.caption2)
                                .foregroundStyle(.tertiary)
                                .lineLimit(1)
                        }
                    }
                    Spacer(minLength: 0)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            Button {
                store.toggleStar(path)
            } label: {
                Image(systemName: starred ? "star.fill" : "star")
                    .font(.system(size: 11))
                    .foregroundStyle(starred ? .orange : .secondary)
            }
            .buttonStyle(.plain)
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 5)
        .background(selected ? SidebarPalette.hover : .clear, in: RoundedRectangle(cornerRadius: 6))
    }

    private var indexPromptView: some View {
        VStack(spacing: 8) {
            Image(systemName: "sparkle.magnifyingglass")
                .font(.title3)
                .foregroundStyle(.tertiary)
            Text(store.metaIndexEnabled ? "索引构建中…" : "全文索引未开启")
                .font(.caption)
                .foregroundStyle(.secondary)
            if !store.metaIndexEnabled && store.activeSource?.isShared == false {
                Button("开启全文索引") {
                    Task { await store.enableSearchIndex() }
                }
                .controlSize(.small)
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.top, 32)
    }

    private func emptyHint(_ title: String, icon: String) -> some View {
        VStack(spacing: 6) {
            Image(systemName: icon)
                .font(.title3)
                .foregroundStyle(.tertiary)
            Text(title)
                .font(.caption)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity)
        .padding(.top, 36)
    }
}

// MARK: - Recursive Tree Branch & Drag-and-Drop

enum MemoDragPayload {
    static func encode(isDirectory: Bool, path: String) -> String {
        (isDirectory ? "d:" : "f:") + path
    }
    static func decode(_ raw: String) -> (Bool, String)? {
        if raw.hasPrefix("d:") { return (true, String(raw.dropFirst(2))) }
        if raw.hasPrefix("f:") { return (false, String(raw.dropFirst(2))) }
        return nil
    }
}

private struct MemoTreeBranchView: View {
    @Bindable var store: MemoWorkbenchStore
    let dir: String
    let depth: Int
    let guardUnsaved: (@escaping () -> Void) -> Void
    let onNewNoteInDir: (String) -> Void
    let onNewFolderInDir: (String) -> Void
    let onRenameOrMoveFile: (String) -> Void
    let onRenameOrMoveFolder: (String) -> Void
    let onDeleteFolder: (String) -> Void
    let onImportToDir: (String) -> Void

    var body: some View {
        let entries = store.sortedEntries(in: dir)
        ForEach(entries) { entry in
            let fullPath = MemoMarkdownHelper.join(dir, entry.name)
            if entry.directory {
                MemoFolderRowView(
                    store: store,
                    path: fullPath,
                    name: entry.name,
                    depth: depth,
                    guardUnsaved: guardUnsaved,
                    onNewNoteInDir: onNewNoteInDir,
                    onNewFolderInDir: onNewFolderInDir,
                    onRenameOrMoveFile: onRenameOrMoveFile,
                    onRenameOrMoveFolder: onRenameOrMoveFolder,
                    onDeleteFolder: onDeleteFolder,
                    onImportToDir: onImportToDir
                )
            } else {
                MemoFileRowView(
                    store: store,
                    path: fullPath,
                    name: entry.name,
                    depth: depth,
                    guardUnsaved: guardUnsaved,
                    onRenameOrMoveFile: onRenameOrMoveFile
                )
            }
        }
        if let nextCursor = store.treeCache[dir]?.nextCursor {
            Button("加载更多…") {
                Task { await store.loadFolder(dir, appendCursor: nextCursor) }
            }
            .font(.caption)
            .buttonStyle(.borderless)
            .padding(.leading, CGFloat(10 + depth * 14))
            .padding(.vertical, 4)
        }
    }
}

private struct MemoFolderRowView: View {
    @Bindable var store: MemoWorkbenchStore
    let path: String
    let name: String
    let depth: Int
    let guardUnsaved: (@escaping () -> Void) -> Void
    let onNewNoteInDir: (String) -> Void
    let onNewFolderInDir: (String) -> Void
    let onRenameOrMoveFile: (String) -> Void
    let onRenameOrMoveFolder: (String) -> Void
    let onDeleteFolder: (String) -> Void
    let onImportToDir: (String) -> Void

    @ViewState private var hovering = false
    @ViewState private var dropTargeted = false

    var body: some View {
        let expanded = store.expandedDirs.contains(path)
        VStack(alignment: .leading, spacing: 1) {
            HStack(spacing: 4) {
                Button {
                    store.activeDir = path
                    Task { await store.toggleFolder(path) }
                } label: {
                    HStack(spacing: 5) {
                        Image(systemName: "chevron.right")
                            .font(.system(size: 9, weight: .semibold))
                            .foregroundStyle(.tertiary)
                            .rotationEffect(.degrees(expanded ? 90 : 0))
                            .frame(width: 12)
                        Image(systemName: expanded ? "folder.fill" : "folder")
                            .font(.system(size: 12.5))
                            .foregroundStyle(SidebarPalette.soft)
                        Text(name)
                            .font(.system(size: 13))
                            .lineLimit(1)
                        Spacer(minLength: 0)
                    }
                    .padding(.vertical, 5)
                    .padding(.leading, CGFloat(6 + depth * 14))
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)

                if store.canWrite && hovering {
                    Menu {
                        folderMenuItems
                    } label: {
                        Image(systemName: "ellipsis")
                            .font(.system(size: 11))
                            .foregroundStyle(.secondary)
                            .frame(width: 22, height: 22)
                    }
                    .menuStyle(.borderlessButton)
                    .fixedSize()
                }
            }
            .padding(.trailing, 4)
            .background(
                dropTargeted
                    ? Color.accentColor.opacity(0.16)
                    : (hovering ? SidebarPalette.hover.opacity(0.7) : .clear),
                in: RoundedRectangle(cornerRadius: 6)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 6)
                    .strokeBorder(dropTargeted ? Color.accentColor : .clear, lineWidth: 1.2)
            )
            .onHover { hovering = $0 }
            .contextMenu { if store.canWrite { folderMenuItems } }
            .draggable(MemoDragPayload.encode(isDirectory: true, path: path))
            .dropDestination(for: String.self) { items, _ in
                guard store.canWrite, let payload = items.first,
                      let (isDir, srcPath) = MemoDragPayload.decode(payload) else { return false }
                Task { await store.moveItem(from: srcPath, isDirectory: isDir, toDir: path) }
                return true
            } isTargeted: { targeted in
                dropTargeted = targeted && store.canWrite
            }

            if expanded {
                let childState = store.treeCache[path]
                if childState?.loading == true && (childState?.entries.isEmpty ?? true) {
                    ProgressView().controlSize(.mini)
                        .padding(.leading, CGFloat(24 + depth * 14))
                        .padding(.vertical, 4)
                } else {
                    MemoTreeBranchView(
                        store: store,
                        dir: path,
                        depth: depth + 1,
                        guardUnsaved: guardUnsaved,
                        onNewNoteInDir: onNewNoteInDir,
                        onNewFolderInDir: onNewFolderInDir,
                        onRenameOrMoveFile: onRenameOrMoveFile,
                        onRenameOrMoveFolder: onRenameOrMoveFolder,
                        onDeleteFolder: onDeleteFolder,
                        onImportToDir: onImportToDir
                    )
                }
            }
        }
    }

    @ViewBuilder
    private var folderMenuItems: some View {
        Button { onNewNoteInDir(path) } label: { Label("在此新建笔记", systemImage: "square.and.pencil") }
        Button { onNewFolderInDir(path) } label: { Label("在此新建子文件夹", systemImage: "folder.badge.plus") }
        Button { onImportToDir(path) } label: { Label("导入文件到此目录…", systemImage: "square.and.arrow.down") }
        Divider()
        Button { onRenameOrMoveFolder(path) } label: { Label("重命名 / 移动…", systemImage: "pencil") }
        Button(role: .destructive) { onDeleteFolder(path) } label: { Label("删除文件夹", systemImage: "trash") }
    }
}

private struct MemoFileRowView: View {
    @Bindable var store: MemoWorkbenchStore
    let path: String
    let name: String
    let depth: Int
    let guardUnsaved: (@escaping () -> Void) -> Void
    let onRenameOrMoveFile: (String) -> Void

    @ViewState private var hovering = false

    var body: some View {
        let selected = store.activeFilePath == path
        let isImg = MemoMarkdownHelper.isImage(path)
        let starred = store.isStarred(path)
        HStack(spacing: 4) {
            Button {
                guardUnsaved { Task { await store.openFile(path) } }
            } label: {
                HStack(spacing: 6) {
                    Spacer().frame(width: 12)
                    Image(systemName: isImg ? "photo" : (MemoMarkdownHelper.isMarkdown(path) ? "doc.text" : "doc.plaintext"))
                        .font(.system(size: 12))
                        .foregroundStyle(selected ? SidebarPalette.text : SidebarPalette.soft)
                    Text(MemoMarkdownHelper.stem(of: name))
                        .font(.system(size: 13, weight: selected ? .semibold : .regular))
                        .lineLimit(1)
                    if starred {
                        Image(systemName: "star.fill")
                            .font(.system(size: 9))
                            .foregroundStyle(.orange)
                    }
                    Spacer(minLength: 0)
                }
                .padding(.vertical, 5)
                .padding(.leading, CGFloat(6 + depth * 14))
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if hovering || selected {
                Menu {
                    fileMenuItems
                } label: {
                    Image(systemName: "ellipsis")
                        .font(.system(size: 11))
                        .foregroundStyle(.secondary)
                        .frame(width: 22, height: 22)
                }
                .menuStyle(.borderlessButton)
                .fixedSize()
                .opacity(hovering ? 1 : 0.45)
            }
        }
        .padding(.trailing, 4)
        .background(
            selected ? SidebarPalette.hover : (hovering ? SidebarPalette.hover.opacity(0.6) : .clear),
            in: RoundedRectangle(cornerRadius: 6)
        )
        .onHover { hovering = $0 }
        .contextMenu { fileMenuItems }
        .draggable(MemoDragPayload.encode(isDirectory: false, path: path))
    }

    @ViewBuilder
    private var fileMenuItems: some View {
        Button { store.toggleStar(path) } label: {
            Label(store.isStarred(path) ? "取消收藏" : "收藏", systemImage: store.isStarred(path) ? "star.slash" : "star")
        }
        if store.canWrite {
            Divider()
            Button { onRenameOrMoveFile(path) } label: { Label("重命名 / 移动…", systemImage: "pencil") }
            Button(role: .destructive) {
                Task { await store.trashFile(path) }
            } label: { Label("移入回收站", systemImage: "trash") }
        }
    }
}

// MARK: - Simple Flow Layout for Tag Chips

private struct MemoTagFlowLayout: Layout {
    var spacing: CGFloat = 6

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let maxW = proposal.width ?? 220
        var x: CGFloat = 0
        var y: CGFloat = 0
        var rowH: CGFloat = 0
        for sub in subviews {
            let size = sub.sizeThatFits(.unspecified)
            if x > 0 && x + size.width > maxW {
                x = 0
                y += rowH + spacing
                rowH = 0
            }
            rowH = max(rowH, size.height)
            x += size.width + spacing
        }
        return CGSize(width: maxW, height: y + rowH)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var x = bounds.minX
        var y = bounds.minY
        var rowH: CGFloat = 0
        for sub in subviews {
            let size = sub.sizeThatFits(.unspecified)
            if x > bounds.minX && x + size.width > bounds.maxX {
                x = bounds.minX
                y += rowH + spacing
                rowH = 0
            }
            sub.place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(size))
            rowH = max(rowH, size.height)
            x += size.width + spacing
        }
    }
}
