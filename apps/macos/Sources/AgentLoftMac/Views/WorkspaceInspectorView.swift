import AppKit
import LoftKit
import SwiftUI

enum InspectorTab: String, CaseIterable {
    case files = "文件"
    case search = "搜索"
    case git = "Git"
    case network = "网络"
}

struct WorkspaceInspectorView: View {
    @Bindable var fleet: FleetStore
    var windowConversation: ConversationSummary? = nil
    private var inspectedConversation: ConversationSummary? { windowConversation ?? fleet.activeConversation }
    @ViewState private var selectedTab: InspectorTab = .files
    @ViewState private var currentDir: String = ""
    @ViewState private var treeEntries: [WorkspaceEntry] = []
    @ViewState private var searchQuery: String = ""
    @ViewState private var searchMode: String = "content"
    @ViewState private var searchHits: [RepoSearchHit] = []
    @ViewState private var searchTruncated: Bool = false
    @ViewState private var searching: Bool = false
    @ViewState private var gitStatus: GitStatusResponse? = nil
    @ViewState private var previewTitle: String? = nil
    @ViewState private var previewContent: String? = nil
    @ViewState private var previewBaseHash: String? = nil
    @ViewState private var previewConv: ConversationSummary? = nil
    @ViewState private var previewIsDiff: Bool = false
    @ViewState private var previewPDFData: Data? = nil
    @ViewState private var showNewEntrySheet: Bool = false
    @ViewState private var newEntryType: String = "file"
    @ViewState private var newEntryName: String = ""
    @ViewState private var renamingPath: String? = nil
    @ViewState private var renameText: String = ""
    @ViewState private var loading: Bool = false
    @ViewState private var errorMessage: String? = nil

    var body: some View {
        VStack(spacing: 0) {
            Picker("", selection: $selectedTab) {
                ForEach(InspectorTab.allCases, id: \.self) { tab in
                    Text(tab.rawValue).tag(tab)
                }
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .padding(10)

            Divider()

            if let errorMessage {
                HStack(spacing: 6) {
                    Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.orange).font(.caption2)
                    Text(errorMessage).font(.caption2).foregroundStyle(.secondary).lineLimit(2)
                    Spacer()
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                Divider()
            }

            switch selectedTab {
            case .files:
                filesPane
            case .search:
                searchPane
            case .git:
                gitPane
            case .network:
                networkPane
            }
        }
        .task(id: "\(inspectedConversation?.id ?? "")-\(selectedTab.rawValue)") {
            currentDir = ""
            treeEntries = []
            gitStatus = nil
            errorMessage = nil
            await refreshActivePane()
        }
        .sheet(isPresented: Binding(
            get: { previewContent != nil },
            set: { if !$0 { previewContent = nil; previewTitle = nil; previewBaseHash = nil; previewConv = nil } }
        )) {
            if let title = previewTitle, let content = previewContent {
                CodeOrDiffSheet(
                    fleet: fleet,
                    conv: previewConv,
                    title: title,
                    initialContent: content,
                    initialHash: previewBaseHash,
                    isDiff: previewIsDiff
                )
            }
        }
        .alert(newEntryType == "dir" ? "新建文件夹" : "新建文件", isPresented: $showNewEntrySheet) {
            TextField("名称", text: $newEntryName)
            Button("取消", role: .cancel) {}
            Button("创建") {
                let name = newEntryName.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !name.isEmpty, let conv = inspectedConversation else { return }
                Task {
                    do {
                        try await fleet.createWorkspaceEntry(conv: conv, dir: currentDir, name: name, type: newEntryType)
                        await loadTree(conv: conv)
                    } catch {
                        errorMessage = error.localizedDescription
                    }
                }
            }
        }
        .alert("重命名", isPresented: Binding(
            get: { renamingPath != nil },
            set: { if !$0 { renamingPath = nil } }
        )) {
            TextField("新名称", text: $renameText)
            Button("取消", role: .cancel) { renamingPath = nil }
            Button("确定") {
                let name = renameText.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !name.isEmpty, let path = renamingPath, let conv = inspectedConversation else { return }
                renamingPath = nil
                Task {
                    do {
                        try await fleet.renameWorkspaceEntry(conv: conv, path: path, name: name)
                        await loadTree(conv: conv)
                    } catch {
                        errorMessage = error.localizedDescription
                    }
                }
            }
        }
        .sheet(isPresented: Binding(
            get: { previewPDFData != nil },
            set: { if !$0 { previewPDFData = nil; previewTitle = nil } }
        )) {
            if let title = previewTitle, let pdfData = previewPDFData {
                NativePDFPreviewSheet(title: title, data: pdfData)
            }
        }
    }

    @ViewBuilder
    private var filesPane: some View {
        if let conv = inspectedConversation {
            VStack(spacing: 0) {
                HStack(spacing: 6) {
                    if !currentDir.isEmpty {
                        Button {
                            currentDir = (currentDir as NSString).deletingLastPathComponent
                            Task { await loadTree(conv: conv) }
                        } label: {
                            Image(systemName: "chevron.left")
                        }
                        .buttonStyle(.borderless)
                    }
                    Text(currentDir.isEmpty ? (conv.cwd ?? "/") : currentDir)
                        .font(.caption.monospaced())
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .truncationMode(.head)
                    Spacer()
                    Menu {
                        Button("新建文件…") {
                            newEntryType = "file"
                            newEntryName = ""
                            showNewEntrySheet = true
                        }
                        Button("新建文件夹…") {
                            newEntryType = "dir"
                            newEntryName = ""
                            showNewEntrySheet = true
                        }
                    } label: {
                        Image(systemName: "plus").font(.caption)
                    }
                    .menuStyle(.borderlessButton)
                    .frame(width: 20)
                    .help("在当前目录新建文件或文件夹")

                    Button {
                        Task { await loadTree(conv: conv) }
                    } label: {
                        Image(systemName: "arrow.clockwise").font(.caption)
                    }
                    .buttonStyle(.borderless)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 6)

                Divider()

                if loading && treeEntries.isEmpty {
                    ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    List(treeEntries) { entry in
                        let target = currentDir.isEmpty ? entry.name : "\(currentDir)/\(entry.name)"
                        Button {
                            if entry.isDirectory {
                                currentDir = target
                                Task { await loadTree(conv: conv) }
                            } else {
                                Task { await openFile(conv: conv, path: target) }
                            }
                        } label: {
                            HStack(spacing: 6) {
                                Image(systemName: entry.isDirectory ? "folder.fill" : (entry.name.lowercased().hasSuffix(".pdf") ? "doc.richtext" : "doc.text"))
                                    .foregroundStyle(entry.isDirectory ? .blue : .secondary)
                                    .font(.caption)
                                Text(entry.name)
                                    .font(.callout)
                                    .foregroundStyle(entry.ignored == true ? .tertiary : .primary)
                                    .lineLimit(1)
                                Spacer()
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .contextMenu {
                            Button("复制相对路径") {
                                NSPasteboard.general.clearContents()
                                NSPasteboard.general.setString(target, forType: .string)
                            }
                            Button("重命名…") {
                                renamingPath = target
                                renameText = entry.name
                            }
                            Divider()
                            Button("删除", role: .destructive) {
                                Task {
                                    do {
                                        try await fleet.deleteWorkspaceEntry(conv: conv, path: target)
                                        await loadTree(conv: conv)
                                    } catch {
                                        errorMessage = error.localizedDescription
                                    }
                                }
                            }
                        }
                    }
                    .listStyle(.inset)
                }
            }
        } else {
            ContentUnavailableView("选择会话查看文件", systemImage: "folder")
        }
    }

    @ViewBuilder
    private var gitPane: some View {
        if let conv = inspectedConversation {
            VStack(spacing: 0) {
                HStack {
                    if let branch = gitStatus?.branch, !branch.isEmpty {
                        Label(branch, systemImage: "arrow.triangle.branch")
                            .font(.caption.weight(.medium))
                    } else if let head = gitStatus?.head, !head.isEmpty {
                        Label(head, systemImage: "number")
                            .font(.caption.monospaced())
                    } else {
                        Text("Git 状态").font(.caption).foregroundStyle(.secondary)
                    }
                    if let stats = gitStatus?.stats {
                        Text("+\(stats.added) -\(stats.removed)")
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(.secondary)
                    }
                    Spacer()
                    Button {
                        Task { await loadGit(conv: conv) }
                    } label: {
                        Image(systemName: "arrow.clockwise").font(.caption)
                    }
                    .buttonStyle(.borderless)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 6)

                Divider()

                if let status = gitStatus, !status.isGitRepo {
                    ContentUnavailableView("此目录不是 Git 仓库", systemImage: "folder.badge.questionmark")
                } else {
                    let stagedFiles = gitStatus?.stagedFiles ?? []
                    let unstagedFiles = gitStatus?.unstagedFiles ?? []
                    if stagedFiles.isEmpty && unstagedFiles.isEmpty {
                        ContentUnavailableView("工作区干净", systemImage: "checkmark.circle")
                    } else {
                        List {
                            if !stagedFiles.isEmpty {
                                Section("已暂存 (\(stagedFiles.count))") {
                                    ForEach(stagedFiles) { file in
                                        gitFileRow(conv: conv, file: file, staged: true)
                                    }
                                }
                            }
                            if !unstagedFiles.isEmpty {
                                Section("未暂存 (\(unstagedFiles.count))") {
                                    ForEach(unstagedFiles) { file in
                                        gitFileRow(conv: conv, file: file, staged: false)
                                    }
                                }
                            }
                        }
                        .listStyle(.inset)
                    }
                }
            }
        } else {
            ContentUnavailableView("选择会话查看 Git", systemImage: "arrow.triangle.branch")
        }
    }

    private func gitFileRow(conv: ConversationSummary, file: GitFileChange, staged: Bool) -> some View {
        let code = staged ? file.stagedShortCode : file.unstagedShortCode
        return HStack(spacing: 6) {
            Text(code.isEmpty ? "M" : code)
                .font(.caption2.monospaced().bold())
                .foregroundStyle(staged ? .green : .orange)
                .frame(width: 18)
            Button {
                Task { await openDiff(conv: conv, path: file.path, staged: staged) }
            } label: {
                VStack(alignment: .leading, spacing: 1) {
                    Text(file.path)
                        .font(.caption.monospaced())
                        .lineLimit(1)
                        .truncationMode(.middle)
                    if let oldPath = file.oldPath, !oldPath.isEmpty {
                        Text("← \(oldPath)")
                            .font(.caption2.monospaced())
                            .foregroundStyle(.tertiary)
                            .lineLimit(1)
                    }
                }
            }
            .buttonStyle(.plain)
            Spacer()
            Button {
                Task {
                    if staged {
                        await fleet.gitUnstage(conv: conv, path: file.path)
                    } else {
                        await fleet.gitStage(conv: conv, path: file.path)
                    }
                    await loadGit(conv: conv)
                }
            } label: {
                Image(systemName: staged ? "minus.circle" : "plus.circle")
                    .font(.caption)
            }
            .buttonStyle(.borderless)
            .help(staged ? "取消暂存" : "暂存文件")
        }
    }

    private var networkPane: some View {
        List {
            Section("本机网络") {
                LabeledContent("状态", value: fleet.networkSnapshot.isSatisfied ? "在线" : "离线")
                LabeledContent("接口", value: fleet.networkSnapshot.interfaceKind.rawValue)
            }
            Section("服务器路由") {
                ForEach(fleet.profiles) { profile in
                    VStack(alignment: .leading, spacing: 6) {
                        HStack {
                            Text("\(profile.icon) \(profile.name)").fontWeight(.medium)
                            Spacer()
                            if let resolved = fleet.resolvedEndpoints[profile.id] {
                                Text("\(resolved.endpoint.kind.displayLabel) \(resolved.latencyMs)ms")
                                    .font(.caption.monospacedDigit())
                                    .foregroundStyle(.green)
                            }
                        }
                        if case .setupRequired = fleet.statuses[profile.id] {
                            Button("设置登录密码") {
                                fleet.showLocalSetupSheet = true
                            }
                            .buttonStyle(.borderedProminent)
                            .controlSize(.small)
                        } else if case .serverUpgradeRequired = fleet.statuses[profile.id] {
                            Button("升级服务端") {
                                fleet.pendingServerUpgradeProfile = profile
                            }
                            .buttonStyle(.borderedProminent)
                            .controlSize(.small)
                        } else if case .authRequired = fleet.statuses[profile.id] {
                            Button("重新登录") {
                                fleet.editingServerProfile = profile
                                fleet.showAddServerSheet = true
                            }
                            .buttonStyle(.borderedProminent)
                            .controlSize(.small)
                        } else if case .gatewayAuthRequired(let url) = fleet.statuses[profile.id] {
                            Button("完成网关登录") {
                                Task { await fleet.launchGatewayAuth(for: profile, url: url) }
                            }
                            .buttonStyle(.borderedProminent)
                            .controlSize(.small)
                        }
                        if let serverId = profile.serverId {
                            Text(serverId)
                                .font(.caption2.monospaced())
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                        }
                    }
                    .padding(.vertical, 2)
                }
            }
        }
    }

    @ViewBuilder
    private var searchPane: some View {
        if let conv = inspectedConversation {
            VStack(spacing: 0) {
                VStack(spacing: 6) {
                    HStack(spacing: 6) {
                        TextField("搜索仓库代码或文件名…", text: $searchQuery)
                            .textFieldStyle(.roundedBorder)
                            .onSubmit { Task { await runRepoSearch(conv: conv) } }
                        Button {
                            Task { await runRepoSearch(conv: conv) }
                        } label: {
                            Image(systemName: "magnifyingglass")
                        }
                        .disabled(searching || searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                    Picker("", selection: $searchMode) {
                        Text("代码内容").tag("content")
                        Text("文件路径").tag("path")
                    }
                    .pickerStyle(.segmented)
                    .labelsHidden()
                    .controlSize(.small)
                }
                .padding(8)

                Divider()

                if searching {
                    ProgressView("正在检索仓库…")
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if searchHits.isEmpty {
                    ContentUnavailableView(
                        searchQuery.isEmpty ? "工作区全文搜索" : "未找到匹配项",
                        systemImage: "doc.text.magnifyingglass",
                        description: Text(searchQuery.isEmpty ? "输入关键字按回车搜索 Git 仓库内容或路径" : "尝试更换关键字或切换路径模式")
                    )
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    if searchTruncated {
                        Text("结果超过 100 条，仅展示前 100 条")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                            .padding(.vertical, 4)
                    }
                    List(searchHits) { hit in
                        Button {
                            Task { await openFile(conv: conv, path: hit.path) }
                        } label: {
                            VStack(alignment: .leading, spacing: 3) {
                                HStack(spacing: 4) {
                                    Text(hit.path)
                                        .font(.caption.monospaced().weight(.medium))
                                        .lineLimit(1)
                                        .truncationMode(.middle)
                                    if let line = hit.line {
                                        Text(":\(line)")
                                            .font(.caption2.monospacedDigit())
                                            .foregroundStyle(.secondary)
                                    }
                                }
                                if let match = hit.match, !match.isEmpty {
                                    (Text(hit.before ?? "").foregroundColor(.secondary)
                                     + Text(match).foregroundColor(.accentColor).bold()
                                     + Text(hit.after ?? "").foregroundColor(.secondary))
                                        .font(.system(size: 11, design: .monospaced))
                                        .lineLimit(2)
                                }
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                    .listStyle(.inset)
                }
            }
        } else {
            ContentUnavailableView("选择会话进行搜索", systemImage: "magnifyingglass")
        }
    }

    private func runRepoSearch(conv: ConversationSummary) async {
        let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !q.isEmpty else { return }
        searching = true
        errorMessage = nil
        defer { searching = false }
        do {
            let resp = try await fleet.searchRepo(conv: conv, query: q, mode: searchMode)
            searchHits = resp.hits
            searchTruncated = resp.truncated ?? false
        } catch {
            errorMessage = error.localizedDescription
            searchHits = []
        }
    }

    private func refreshActivePane() async {
        guard let conv = inspectedConversation else { return }
        switch selectedTab {
        case .files: await loadTree(conv: conv)
        case .search: break
        case .git: await loadGit(conv: conv)
        case .network: break
        }
    }

    private func loadTree(conv: ConversationSummary) async {
        loading = true
        errorMessage = nil
        defer { loading = false }
        do {
            let resp = try await fleet.fetchWorkspaceTree(conv: conv, path: currentDir)
            treeEntries = resp.entries.sorted { a, b in
                if a.isDirectory != b.isDirectory { return a.isDirectory }
                return a.name.localizedCaseInsensitiveCompare(b.name) == .orderedAscending
            }
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func loadGit(conv: ConversationSummary) async {
        loading = true
        errorMessage = nil
        defer { loading = false }
        do {
            gitStatus = try await fleet.fetchGitStatus(conv: conv)
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func openFile(conv: ConversationSummary, path: String) async {
        do {
            if path.lowercased().hasSuffix(".pdf") {
                let data = try await fleet.fetchWorkspaceFileData(conv: conv, path: path)
                previewTitle = path
                previewPDFData = data
            } else {
                let text = try await fleet.fetchWorkspaceText(conv: conv, path: path)
                previewTitle = path
                previewConv = conv
                previewBaseHash = text.hash
                previewIsDiff = false
                previewContent = text.content
            }
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func openDiff(conv: ConversationSummary, path: String, staged: Bool) async {
        do {
            let diff = try await fleet.fetchGitDiff(conv: conv, path: path, staged: staged)
            previewTitle = "\(staged ? "[Staged] " : "")\(path)"
            previewConv = nil
            previewBaseHash = nil
            previewIsDiff = true
            previewContent = diff.unifiedText.isEmpty ? "（无文本差异或为二进制文件）" : diff.unifiedText
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}

private struct CodeOrDiffSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Bindable var fleet: FleetStore
    let conv: ConversationSummary?
    let title: String
    let initialContent: String
    let initialHash: String?
    let isDiff: Bool

    @ViewState private var text: String = ""
    @ViewState private var savedText: String = ""
    @ViewState private var currentHash: String? = nil
    @ViewState private var editing: Bool = false
    @ViewState private var saving: Bool = false
    @ViewState private var conflictMsg: String? = nil
    @ViewState private var statusText: String = ""
    @ViewState private var loaded: Bool = false

    private var canEdit: Bool { !isDiff && conv != nil }
    private var isDirty: Bool { text != savedText }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                Text(title).font(.headline.monospaced()).lineLimit(1)
                if isDirty {
                    Text("· 未保存").font(.caption2).foregroundStyle(.orange)
                }
                if !statusText.isEmpty {
                    Text(statusText).font(.caption2).foregroundStyle(.secondary)
                }
                Spacer()
                if canEdit {
                    Picker("", selection: $editing) {
                        Text("高亮预览").tag(false)
                        Text("编辑").tag(true)
                    }
                    .pickerStyle(.segmented)
                    .labelsHidden()
                    .frame(width: 140)
                    .controlSize(.small)

                    Button(saving ? "保存中…" : "保存") {
                        Task { await save(force: false) }
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    .disabled(!isDirty || saving)
                    .keyboardShortcut("s", modifiers: [.command])
                }
                Button("复制") {
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(text, forType: .string)
                }
                .controlSize(.small)
                Button("关闭") { dismiss() }
                    .keyboardShortcut(.cancelAction)
                    .controlSize(.small)
            }
            .padding(12)

            if let conflictMsg {
                Divider()
                HStack(spacing: 8) {
                    Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.orange)
                    Text("文件版本冲突（409）：\(conflictMsg)").font(.caption)
                    Spacer()
                    Button("重新加载远端") {
                        Task { await reloadFromServer() }
                    }
                    .controlSize(.small)
                    Button("强制覆盖") {
                        Task { await save(force: true) }
                    }
                    .controlSize(.small)
                    .tint(.red)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .background(Color.orange.opacity(0.12))
            }

            Divider()

            if editing && canEdit {
                TextEditor(text: $text)
                    .font(.system(size: 12.5, design: .monospaced))
                    .padding(6)
            } else {
                ScrollView([.vertical, .horizontal]) {
                    if isDiff {
                        VStack(alignment: .leading, spacing: 1) {
                            ForEach(Array(text.split(separator: "\n", omittingEmptySubsequences: false).enumerated()), id: \.offset) { _, lineSub in
                                let line = String(lineSub)
                                Text(line.isEmpty ? " " : line)
                                    .font(.system(size: 12, design: .monospaced))
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .padding(.horizontal, 8)
                                    .background(diffLineBackground(line))
                                    .foregroundStyle(diffLineForeground(line))
                            }
                        }
                        .padding(.vertical, 8)
                        .textSelection(.enabled)
                    } else {
                        Text(NativeSyntaxHighlighter.highlight(code: text, language: (title as NSString).pathExtension))
                            .font(.system(size: 12.5, design: .monospaced))
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(12)
                    }
                }
            }
        }
        .frame(minWidth: 740, minHeight: 540)
        .onAppear {
            guard !loaded else { return }
            loaded = true
            text = initialContent
            savedText = initialContent
            currentHash = initialHash
        }
    }

    private func save(force: Bool) async {
        guard let conv else { return }
        saving = true
        conflictMsg = nil
        statusText = "保存中…"
        defer { saving = false }
        do {
            let res = try await fleet.saveWorkspaceText(conv: conv, path: title, content: text, baseHash: currentHash, force: force)
            currentHash = res.hash
            savedText = text
            statusText = "已保存"
        } catch LoftAPIError.conflict(let msg) {
            conflictMsg = msg
            statusText = "版本冲突"
        } catch {
            statusText = "保存失败：\(error.localizedDescription)"
        }
    }

    private func reloadFromServer() async {
        guard let conv else { return }
        do {
            let latest = try await fleet.fetchWorkspaceText(conv: conv, path: title)
            text = latest.content
            savedText = latest.content
            currentHash = latest.hash
            conflictMsg = nil
            statusText = "已加载最新版本"
        } catch {
            statusText = "重新加载失败：\(error.localizedDescription)"
        }
    }

    private func diffLineBackground(_ line: String) -> Color {
        if line.hasPrefix("+") && !line.hasPrefix("+++") { return Color.green.opacity(0.14) }
        if line.hasPrefix("-") && !line.hasPrefix("---") { return Color.red.opacity(0.14) }
        if line.hasPrefix("@@") { return Color.blue.opacity(0.12) }
        return .clear
    }

    private func diffLineForeground(_ line: String) -> Color {
        if line.hasPrefix("+") && !line.hasPrefix("+++") { return .green }
        if line.hasPrefix("-") && !line.hasPrefix("---") { return .red }
        if line.hasPrefix("@@") { return .blue }
        return .primary
    }
}
