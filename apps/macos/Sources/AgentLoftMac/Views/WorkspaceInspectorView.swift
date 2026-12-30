import AppKit
import LoftKit
import SwiftUI

enum InspectorTab: String, CaseIterable {
    case files = "文件"
    case git = "Git"
    case network = "网络"
}

struct WorkspaceInspectorView: View {
    @Bindable var fleet: FleetStore
    @ViewState private var selectedTab: InspectorTab = .files
    @ViewState private var currentDir: String = ""
    @ViewState private var treeEntries: [WorkspaceEntry] = []
    @ViewState private var gitStatus: GitStatusResponse? = nil
    @ViewState private var previewTitle: String? = nil
    @ViewState private var previewContent: String? = nil
    @ViewState private var previewIsDiff: Bool = false
    @ViewState private var loading: Bool = false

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

            switch selectedTab {
            case .files:
                filesPane
            case .git:
                gitPane
            case .network:
                networkPane
            }
        }
        .task(id: "\(fleet.activeConversation?.id ?? "")-\(selectedTab.rawValue)") {
            await refreshActivePane()
        }
        .sheet(isPresented: Binding(
            get: { previewContent != nil },
            set: { if !$0 { previewContent = nil; previewTitle = nil } }
        )) {
            if let title = previewTitle, let content = previewContent {
                CodeOrDiffSheet(title: title, content: content, isDiff: previewIsDiff)
            }
        }
    }

    @ViewBuilder
    private var filesPane: some View {
        if let conv = fleet.activeConversation {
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
                        Button {
                            let target = currentDir.isEmpty ? entry.name : "\(currentDir)/\(entry.name)"
                            if entry.isDirectory {
                                currentDir = target
                                Task { await loadTree(conv: conv) }
                            } else {
                                Task { await openFile(conv: conv, path: target) }
                            }
                        } label: {
                            HStack(spacing: 6) {
                                Image(systemName: entry.isDirectory ? "folder.fill" : "doc.text")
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
        if let conv = fleet.activeConversation {
            VStack(spacing: 0) {
                HStack {
                    if let branch = gitStatus?.branch, !branch.isEmpty {
                        Label(branch, systemImage: "arrow.triangle.branch")
                            .font(.caption.weight(.medium))
                    } else {
                        Text("Git 状态").font(.caption).foregroundStyle(.secondary)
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

                List {
                    if let staged = gitStatus?.staged, !staged.isEmpty {
                        Section("已暂存 (\(staged.count))") {
                            ForEach(staged) { file in
                                gitFileRow(conv: conv, path: file.path, status: file.status, staged: true)
                            }
                        }
                    }
                    if let unstaged = gitStatus?.unstaged, !unstaged.isEmpty {
                        Section("未暂存 (\(unstaged.count))") {
                            ForEach(unstaged) { file in
                                gitFileRow(conv: conv, path: file.path, status: file.status, staged: false)
                            }
                        }
                    }
                    if let untracked = gitStatus?.untracked, !untracked.isEmpty {
                        Section("未跟踪 (\(untracked.count))") {
                            ForEach(untracked, id: \.self) { path in
                                gitFileRow(conv: conv, path: path, status: "?", staged: false)
                            }
                        }
                    }
                    if let files = gitStatus?.files, !files.isEmpty,
                       (gitStatus?.staged ?? []).isEmpty && (gitStatus?.unstaged ?? []).isEmpty {
                        Section("变更 (\(files.count))") {
                            ForEach(files) { file in
                                gitFileRow(conv: conv, path: file.path, status: file.status, staged: file.staged == true)
                            }
                        }
                    }
                }
                .listStyle(.inset)
            }
        } else {
            ContentUnavailableView("选择会话查看 Git", systemImage: "arrow.triangle.branch")
        }
    }

    private func gitFileRow(conv: ConversationSummary, path: String, status: String, staged: Bool) -> some View {
        HStack(spacing: 6) {
            Text(status.isEmpty ? "M" : status)
                .font(.caption2.monospaced().bold())
                .foregroundStyle(staged ? .green : .orange)
                .frame(width: 18)
            Button {
                Task { await openDiff(conv: conv, path: path, staged: staged) }
            } label: {
                Text(path)
                    .font(.caption.monospaced())
                    .lineLimit(1)
                    .truncationMode(.middle)
            }
            .buttonStyle(.plain)
            Spacer()
            Button {
                Task {
                    if staged {
                        await fleet.gitUnstage(conv: conv, path: path)
                    } else {
                        await fleet.gitStage(conv: conv, path: path)
                    }
                    await loadGit(conv: conv)
                }
            } label: {
                Image(systemName: staged ? "minus.circle" : "plus.circle")
                    .font(.caption)
            }
            .buttonStyle(.borderless)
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
                        if case .gatewayAuthRequired(let url) = fleet.statuses[profile.id] {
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

    private func refreshActivePane() async {
        guard let conv = fleet.activeConversation else { return }
        switch selectedTab {
        case .files: await loadTree(conv: conv)
        case .git: await loadGit(conv: conv)
        case .network: break
        }
    }

    private func loadTree(conv: ConversationSummary) async {
        loading = true
        defer { loading = false }
        if let resp = await fleet.fetchWorkspaceTree(conv: conv, path: currentDir) {
            treeEntries = resp.entries.sorted { a, b in
                if a.isDirectory != b.isDirectory { return a.isDirectory }
                return a.name.localizedCaseInsensitiveCompare(b.name) == .orderedAscending
            }
        }
    }

    private func loadGit(conv: ConversationSummary) async {
        loading = true
        defer { loading = false }
        gitStatus = await fleet.fetchGitStatus(conv: conv)
    }

    private func openFile(conv: ConversationSummary, path: String) async {
        if let text = await fleet.fetchWorkspaceText(conv: conv, path: path) {
            previewTitle = path
            previewIsDiff = false
            previewContent = text.content
        }
    }

    private func openDiff(conv: ConversationSummary, path: String, staged: Bool) async {
        if let diff = await fleet.fetchGitDiff(conv: conv, path: path, staged: staged) {
            previewTitle = "\(staged ? "[Staged] " : "")\(path)"
            previewIsDiff = true
            previewContent = diff.unifiedText.isEmpty ? "（无文本差异或为二进制文件）" : diff.unifiedText
        }
    }
}

private struct CodeOrDiffSheet: View {
    @Environment(\.dismiss) private var dismiss
    let title: String
    let content: String
    let isDiff: Bool

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text(title).font(.headline.monospaced())
                Spacer()
                Button("复制") {
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(content, forType: .string)
                }
                .controlSize(.small)
                Button("关闭") { dismiss() }
                    .keyboardShortcut(.cancelAction)
                    .controlSize(.small)
            }
            .padding(12)

            Divider()

            ScrollView([.vertical, .horizontal]) {
                if isDiff {
                    VStack(alignment: .leading, spacing: 1) {
                        ForEach(Array(content.split(separator: "\n", omittingEmptySubsequences: false).enumerated()), id: \.offset) { _, lineSub in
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
                    Text(content)
                        .font(.system(size: 12, design: .monospaced))
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(12)
                }
            }
        }
        .frame(minWidth: 680, minHeight: 460)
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
