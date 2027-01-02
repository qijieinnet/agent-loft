import AppKit
import LoftKit
import SwiftUI
import UniformTypeIdentifiers

// MARK: - Connect New Source Sheet

struct MemoConnectSourceSheet: View {
    @Environment(\.dismiss) private var dismiss
    let store: MemoWorkbenchStore

    @ViewState private var kind: String = "local"
    @ViewState private var name: String = ""
    @ViewState private var endpoint: String = ""
    @ViewState private var username: String = ""
    @ViewState private var secret: String = ""
    @ViewState private var bucket: String = ""
    @ViewState private var region: String = "auto"
    @ViewState private var prefix: String = ""
    @ViewState private var access: String = "off"
    @ViewState private var indexEnabled: Bool = true
    @ViewState private var busy = false
    @ViewState private var error: String? = nil

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text("连接笔记库").font(.headline)
                Spacer()
                Button("取消") { dismiss() }
            }
            .padding(14)
            Divider()

            Form {
                Picker("类型", selection: $kind) {
                    Text("本地笔记库").tag("local")
                    Text("WebDAV").tag("webdav")
                    Text("S3 / 兼容存储").tag("s3")
                }
                .pickerStyle(.segmented)

                TextField("笔记库名称", text: $name, prompt: Text(kind == "local" ? "我的笔记" : "工作知识库"))

                if kind == "webdav" {
                    TextField("WebDAV 地址", text: $endpoint, prompt: Text("https://dav.example.com/notes/"))
                    TextField("用户名", text: $username)
                    SecureField("密码 / 应用密钥", text: $secret)
                } else if kind == "s3" {
                    TextField("Endpoint", text: $endpoint, prompt: Text("https://s3.amazonaws.com"))
                    TextField("Bucket", text: $bucket)
                    TextField("Region", text: $region)
                    TextField("路径前缀（可选）", text: $prefix)
                    TextField("Access Key", text: $username)
                    SecureField("Secret Key", text: $secret)
                }

                Picker("智能体默认权限", selection: $access) {
                    Text("关闭").tag("off")
                    Text("只读").tag("read")
                    Text("读写").tag("write")
                }

                if kind != "local" {
                    Toggle("开启全文搜索与标签索引", isOn: $indexEnabled)
                }

                if let error {
                    Text(error).font(.caption).foregroundStyle(.red)
                }
            }
            .formStyle(.grouped)

            Divider()
            HStack {
                Spacer()
                Button(busy ? "连接中…" : "确认连接") {
                    submit()
                }
                .buttonStyle(.borderedProminent)
                .disabled(busy || name.trimmingCharacters(in: .whitespaces).isEmpty)
            }
            .padding(12)
        }
        .frame(width: 460, height: kind == "local" ? 320 : 470)
    }

    private func submit() {
        busy = true
        error = nil
        let input = MemoSourceInput(
            name: name.trimmingCharacters(in: .whitespaces),
            kind: kind,
            endpoint: kind == "local" ? nil : endpoint.trimmingCharacters(in: .whitespaces),
            username: kind == "local" ? nil : username.trimmingCharacters(in: .whitespaces),
            secret: kind == "local" ? nil : secret,
            bucket: kind == "s3" ? bucket.trimmingCharacters(in: .whitespaces) : nil,
            region: kind == "s3" ? region.trimmingCharacters(in: .whitespaces) : nil,
            prefix: kind == "s3" ? prefix.trimmingCharacters(in: .whitespaces) : nil,
            access: access,
            indexEnabled: kind == "local" ? true : indexEnabled
        )
        Task {
            defer { busy = false }
            do {
                try await store.createSource(input)
                dismiss()
            } catch {
                self.error = error.localizedDescription
            }
        }
    }
}

// MARK: - Manage Active Library Sheet (Edit, Access/Index, Sharing, Import/Export, Disconnect)

struct MemoManageSourceSheet: View {
    @Environment(\.dismiss) private var dismiss
    let store: MemoWorkbenchStore
    let onImport: () -> Void
    let onExportZip: () -> Void

    enum Tab: String, CaseIterable, Identifiable {
        case general, sharing, danger
        var id: String { rawValue }
        var title: String {
            switch self {
            case .general: "常规与索引"
            case .sharing: "成员共享"
            case .danger: "导入导出与断开"
            }
        }
    }

    @ViewState private var tab: Tab = .general
    @ViewState private var config: MemoSourceConfigDTO? = nil
    @ViewState private var name = ""
    @ViewState private var endpoint = ""
    @ViewState private var username = ""
    @ViewState private var secret = ""
    @ViewState private var bucket = ""
    @ViewState private var region = ""
    @ViewState private var prefix = ""
    @ViewState private var access = "off"
    @ViewState private var indexEnabled = true
    @ViewState private var indexStatus: MemoIndexStatusDTO? = nil
    @ViewState private var members: [MemoSharingMemberDTO] = []
    @ViewState private var sharingDraft: [String: String] = [:]
    @ViewState private var confirmDeleteName = ""
    @ViewState private var busy = false
    @ViewState private var error: String? = nil

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text("管理笔记库").font(.headline)
                Spacer()
                Picker("", selection: $tab) {
                    ForEach(Tab.allCases) { t in Text(t.title).tag(t) }
                }
                .pickerStyle(.segmented)
                .labelsHidden()
                .frame(width: 280)
                Spacer()
                Button("完成") { dismiss() }
            }
            .padding(14)
            Divider()

            if let error {
                HStack {
                    Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.red)
                    Text(error).font(.caption).foregroundStyle(.red)
                    Spacer()
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 6)
                .background(Color.red.opacity(0.08))
            }

            switch tab {
            case .general:
                generalTab
            case .sharing:
                sharingTab
            case .danger:
                dangerTab
            }
        }
        .frame(width: 520, height: 470)
        .task { await loadAll() }
    }

    private var generalTab: some View {
        Form {
            Section("连接信息") {
                TextField("名称", text: $name)
                if config?.kind == "webdav" {
                    TextField("WebDAV 地址", text: $endpoint)
                    TextField("用户名", text: $username)
                    SecureField("密钥（留空保留原值）", text: $secret)
                } else if config?.kind == "s3" {
                    TextField("Endpoint", text: $endpoint)
                    TextField("Bucket", text: $bucket)
                    TextField("Region", text: $region)
                    TextField("Prefix", text: $prefix)
                    TextField("Access Key", text: $username)
                    SecureField("Secret Key（留空保留原值）", text: $secret)
                }
                HStack {
                    Spacer()
                    Button("保存连接") { saveConfig() }
                        .disabled(busy || name.trimmingCharacters(in: .whitespaces).isEmpty)
                }
            }

            Section("智能体与全文索引") {
                Picker("智能体默认权限", selection: $access) {
                    Text("关闭").tag("off")
                    Text("只读").tag("read")
                    Text("读写").tag("write")
                }
                Toggle("开启全文索引（支持正文搜索、标签、待办、双链）", isOn: $indexEnabled)
                HStack {
                    if let st = indexStatus {
                        Text(st.running == true ? "索引扫描中…" : (st.success != nil ? "索引就绪" : "尚未建立索引"))
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    Spacer()
                    Button("重建索引") {
                        Task { indexStatus = try? await store.rebuildActiveIndex() }
                    }
                    .disabled(!indexEnabled || busy)
                    Button("保存权限") { saveAccess() }
                        .buttonStyle(.borderedProminent)
                        .disabled(busy)
                }
            }
        }
        .formStyle(.grouped)
    }

    private var sharingTab: some View {
        Form {
            if members.isEmpty {
                ContentUnavailableView("暂无其他成员可共享", systemImage: "person.2")
                    .frame(maxWidth: .infinity, minHeight: 200)
            } else {
                Section("成员访问权限") {
                    ForEach(members) { member in
                        Picker(member.name, selection: Binding(
                            get: { sharingDraft[member.id] ?? member.access },
                            set: { sharingDraft[member.id] = $0 }
                        )) {
                            Text("未共享").tag("off")
                            Text("只读").tag("read")
                            Text("读写").tag("write")
                        }
                    }
                    HStack {
                        Spacer()
                        Button("保存共享设置") { saveSharing() }
                            .buttonStyle(.borderedProminent)
                            .disabled(busy || sharingDraft.isEmpty)
                    }
                }
            }
        }
        .formStyle(.grouped)
    }

    private var dangerTab: some View {
        Form {
            Section("数据迁移") {
                HStack {
                    Button {
                        dismiss()
                        onImport()
                    } label: { Label("批量导入文件…", systemImage: "square.and.arrow.down") }
                    Spacer()
                    Button {
                        dismiss()
                        onExportZip()
                    } label: { Label("导出整库 ZIP…", systemImage: "archivebox") }
                }
            }
            Section("断开笔记库") {
                TextField("输入「\(store.activeSource?.name ?? "")」确认断开", text: $confirmDeleteName)
                HStack {
                    Spacer()
                    Button("断开笔记库", role: .destructive) {
                        busy = true
                        Task {
                            defer { busy = false }
                            do {
                                try await store.deleteActiveSource()
                                dismiss()
                            } catch {
                                self.error = error.localizedDescription
                            }
                        }
                    }
                    .disabled(busy || confirmDeleteName != store.activeSource?.name)
                }
            }
        }
        .formStyle(.grouped)
    }

    private func loadAll() async {
        busy = true
        defer { busy = false }
        if let cfg = try? await store.fetchActiveSourceConfig() {
            config = cfg
            name = cfg.name
            endpoint = cfg.endpoint ?? ""
            username = cfg.username ?? ""
            bucket = cfg.bucket ?? ""
            region = cfg.region ?? ""
            prefix = cfg.prefix ?? ""
            access = cfg.access ?? "off"
            indexEnabled = cfg.indexEnabled ?? true
        }
        indexStatus = try? await store.fetchActiveIndexStatus()
        members = (try? await store.fetchActiveSharing()) ?? []
    }

    private func saveConfig() {
        guard let cfg = config else { return }
        busy = true; error = nil
        let input = MemoSourceInput(
            name: name.trimmingCharacters(in: .whitespaces),
            kind: cfg.kind,
            endpoint: cfg.kind == "local" ? nil : endpoint.trimmingCharacters(in: .whitespaces),
            username: cfg.kind == "local" ? nil : username.trimmingCharacters(in: .whitespaces),
            secret: secret.isEmpty ? nil : secret,
            bucket: cfg.kind == "s3" ? bucket.trimmingCharacters(in: .whitespaces) : nil,
            region: cfg.kind == "s3" ? region.trimmingCharacters(in: .whitespaces) : nil,
            prefix: cfg.kind == "s3" ? prefix.trimmingCharacters(in: .whitespaces) : nil,
            access: access,
            indexEnabled: indexEnabled
        )
        Task {
            defer { busy = false }
            do { try await store.updateActiveSource(input) }
            catch { self.error = error.localizedDescription }
        }
    }

    private func saveAccess() {
        busy = true; error = nil
        Task {
            defer { busy = false }
            do {
                try await store.updateActiveAccess(access: access, indexEnabled: indexEnabled)
                indexStatus = try? await store.fetchActiveIndexStatus()
            } catch {
                self.error = error.localizedDescription
            }
        }
    }

    private func saveSharing() {
        busy = true; error = nil
        Task {
            defer { busy = false }
            do {
                try await store.updateActiveSharing(sharingDraft)
                members = (try? await store.fetchActiveSharing()) ?? members
                sharingDraft = [:]
            } catch {
                self.error = error.localizedDescription
            }
        }
    }
}

// MARK: - Version History Sheet

struct MemoVersionHistorySheet: View {
    @Environment(\.dismiss) private var dismiss
    let store: MemoWorkbenchStore

    @ViewState private var versions: [MemoVersionSummaryDTO] = []
    @ViewState private var selectedId: Int? = nil
    @ViewState private var selectedText: String = ""
    @ViewState private var showDiff: Bool = true
    @ViewState private var loading = false
    @ViewState private var error: String? = nil

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Label("版本历史", systemImage: "clock.arrow.circlepath").font(.headline)
                if let path = store.activeFilePath {
                    Text(MemoMarkdownHelper.fileName(of: path)).font(.caption).foregroundStyle(.secondary)
                }
                Spacer()
                Picker("", selection: $showDiff) {
                    Text("与当前对比").tag(true)
                    Text("完整正文").tag(false)
                }
                .pickerStyle(.segmented)
                .labelsHidden()
                .frame(width: 180)
                Button("关闭") { dismiss() }
            }
            .padding(12)
            Divider()

            HSplitView {
                List(versions, selection: $selectedId) { ver in
                    VStack(alignment: .leading, spacing: 2) {
                        Text(formatTime(ver.at))
                            .font(.system(size: 12.5, weight: .medium))
                        if let actor = ver.actor, !actor.isEmpty {
                            Text(actor)
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                        }
                    }
                    .padding(.vertical, 3)
                    .tag(ver.id)
                }
                .listStyle(.sidebar)
                .frame(minWidth: 190, idealWidth: 210, maxWidth: 260)

                VStack(spacing: 0) {
                    if loading {
                        ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
                    } else if versions.isEmpty {
                        ContentUnavailableView("暂无历史版本", systemImage: "clock")
                            .frame(maxWidth: .infinity, maxHeight: .infinity)
                    } else if selectedId != nil {
                        ScrollView {
                            if showDiff {
                                MemoDiffBlockView(lines: MemoMarkdownHelper.lineDiff(old: selectedText, new: store.editorText))
                                    .padding(12)
                            } else {
                                Text(selectedText)
                                    .font(.system(size: 13, design: .monospaced))
                                    .textSelection(.enabled)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .padding(14)
                            }
                        }
                        Divider()
                        HStack {
                            if let error { Text(error).font(.caption).foregroundStyle(.red) }
                            Spacer()
                            if store.canWrite {
                                Button("恢复此版本") {
                                    let text = selectedText
                                    Task {
                                        await store.restoreVersionText(text)
                                        dismiss()
                                    }
                                }
                                .buttonStyle(.borderedProminent)
                            }
                        }
                        .padding(10)
                    }
                }
            }
        }
        .frame(width: 760, height: 520)
        .task {
            loading = true
            defer { loading = false }
            do {
                versions = try await store.fetchVersions()
                if let first = versions.first {
                    selectedId = first.id
                    selectedText = try await store.fetchVersionText(first.id)
                }
            } catch {
                self.error = error.localizedDescription
            }
        }
        .onChange(of: selectedId) { _, next in
            guard let next else { return }
            Task {
                loading = true
                defer { loading = false }
                do { selectedText = try await store.fetchVersionText(next) }
                catch { self.error = error.localizedDescription }
            }
        }
    }

    private func formatTime(_ ms: Int64) -> String {
        let d = Date(timeIntervalSince1970: Double(ms) / 1000)
        let f = DateFormatter()
        f.locale = Locale(identifier: "zh_CN")
        f.dateFormat = "MM-dd HH:mm:ss"
        return f.string(from: d)
    }
}

// MARK: - 409 Conflict Resolution Sheet

struct MemoConflictSheet: View {
    @Environment(\.dismiss) private var dismiss
    let store: MemoWorkbenchStore
    let conflict: MemoConflictState

    @ViewState private var mergedText: String = ""

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Label("版本冲突对比与合并", systemImage: "exclamationmark.triangle.fill")
                    .font(.headline)
                    .foregroundStyle(.orange)
                Spacer()
                Button("取消") { dismiss() }
            }
            .padding(12)
            Divider()

            VSplitView {
                ScrollView {
                    MemoDiffBlockView(lines: MemoMarkdownHelper.lineDiff(
                        old: conflict.remoteText ?? "",
                        new: store.editorText
                    ))
                    .padding(12)
                }
                .frame(minHeight: 160)

                VStack(alignment: .leading, spacing: 6) {
                    Text("合并结果（可手工编辑后保存）")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.secondary)
                        .padding(.horizontal, 12)
                        .padding(.top, 8)
                    TextEditor(text: $mergedText)
                        .font(.system(size: 13, design: .monospaced))
                        .padding(.horizontal, 8)
                        .padding(.bottom, 8)
                }
                .frame(minHeight: 150)
            }

            Divider()
            HStack(spacing: 8) {
                Button("采用远端") {
                    Task {
                        await store.resolveConflictUseRemote()
                        dismiss()
                    }
                }
                Button("另存为副本") {
                    Task {
                        await store.resolveConflictSaveCopy()
                        dismiss()
                    }
                }
                Spacer()
                Button("保存合并版本") {
                    let final = mergedText
                    Task {
                        await store.resolveConflictApplyMerged(final)
                        dismiss()
                    }
                }
                .buttonStyle(.borderedProminent)
            }
            .padding(12)
        }
        .frame(width: 720, height: 520)
        .onAppear {
            mergedText = store.editorText
        }
    }
}

// MARK: - Rename / Move Sheet

struct MemoOrganizeSheet: View {
    @Environment(\.dismiss) private var dismiss
    let store: MemoWorkbenchStore
    let originalPath: String
    let isDirectory: Bool

    @ViewState private var destination: String = ""
    @ViewState private var updateLinks: Bool = true
    @ViewState private var busy = false

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text(isDirectory ? "重命名 / 移动文件夹" : "重命名 / 移动笔记")
                .font(.headline)
            TextField("目标路径", text: $destination)
                .textFieldStyle(.roundedBorder)
            if !isDirectory && MemoMarkdownHelper.isMarkdown(originalPath) {
                Toggle("同步更新其他笔记中的引用链接", isOn: $updateLinks)
                    .font(.callout)
            }
            HStack {
                Spacer()
                Button("取消") { dismiss() }
                Button(busy ? "处理中…" : "确认") {
                    busy = true
                    let target = destination.trimmingCharacters(in: .whitespacesAndNewlines)
                    Task {
                        defer { busy = false }
                        if isDirectory {
                            await store.renameOrMoveFolder(from: originalPath, to: target)
                        } else {
                            await store.renameOrMoveFile(from: originalPath, to: target, updateLinks: updateLinks)
                        }
                        dismiss()
                    }
                }
                .buttonStyle(.borderedProminent)
                .disabled(busy || destination.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || destination == originalPath)
            }
        }
        .padding(18)
        .frame(width: 420)
        .onAppear { destination = originalPath }
    }
}

// MARK: - Template Picker Sheet

struct MemoTemplatePickerSheet: View {
    @Environment(\.dismiss) private var dismiss
    let onSelect: (MemoTemplate) -> Void

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text("从模板新建").font(.headline)
                Spacer()
                Button("取消") { dismiss() }
            }
            .padding(12)
            Divider()
            ScrollView {
                LazyVGrid(columns: [GridItem(.adaptive(minimum: 150), spacing: 10)], spacing: 10) {
                    ForEach(MemoMarkdownHelper.builtinTemplates()) { tpl in
                        Button {
                            dismiss()
                            onSelect(tpl)
                        } label: {
                            VStack(alignment: .leading, spacing: 6) {
                                Image(systemName: tpl.icon)
                                    .font(.title3)
                                    .foregroundStyle(SidebarPalette.soft)
                                Text(tpl.title)
                                    .font(.callout.weight(.semibold))
                                Text(tpl.defaultName)
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(12)
                            .background(SidebarPalette.background, in: RoundedRectangle(cornerRadius: 10))
                            .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(SidebarPalette.border, lineWidth: 0.7))
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(14)
            }
        }
        .frame(width: 440, height: 320)
    }
}

// MARK: - Insert Link Sheet

struct MemoInsertLinkSheet: View {
    @Environment(\.dismiss) private var dismiss
    let onInsert: (String, String) -> Void
    @ViewState private var label = ""
    @ViewState private var url = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("插入链接").font(.headline)
            TextField("显示文字（可选）", text: $label).textFieldStyle(.roundedBorder)
            TextField("https://example.com", text: $url).textFieldStyle(.roundedBorder)
            HStack {
                Spacer()
                Button("取消") { dismiss() }
                Button("插入") {
                    var target = url.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !target.contains("://") && !target.hasPrefix("/") && !target.hasPrefix("#") {
                        target = "https://" + target
                    }
                    onInsert(label.trimmingCharacters(in: .whitespacesAndNewlines), target)
                    dismiss()
                }
                .buttonStyle(.borderedProminent)
                .disabled(url.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }
        .padding(18)
        .frame(width: 380)
    }
}

// MARK: - Diff Block Renderer

struct MemoDiffBlockView: View {
    let lines: [MemoDiffLine]

    var body: some View {
        LazyVStack(alignment: .leading, spacing: 1) {
            ForEach(lines) { line in
                HStack(alignment: .top, spacing: 6) {
                    Text(line.kind == .added ? "+" : (line.kind == .removed ? "-" : " "))
                        .font(.system(size: 12, design: .monospaced).weight(.semibold))
                        .foregroundStyle(line.kind == .added ? .green : (line.kind == .removed ? .red : .secondary))
                        .frame(width: 12)
                    Text(line.text.isEmpty ? " " : line.text)
                        .font(.system(size: 12, design: .monospaced))
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(.horizontal, 6)
                .padding(.vertical, 1.5)
                .background(
                    line.kind == .added ? Color.green.opacity(0.12)
                        : (line.kind == .removed ? Color.red.opacity(0.12) : .clear)
                )
            }
        }
        .textSelection(.enabled)
        .background(SidebarPalette.background, in: RoundedRectangle(cornerRadius: 8))
    }
}
