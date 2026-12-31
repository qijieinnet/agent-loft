import LoftKit
import SwiftUI

struct WorkspaceDirectory: View {
    let server: String
    let fleet: FleetStore
    @Binding var path: String
    var disabled = false
    @ViewState private var browsing = false
    @ViewState private var hovered = false
    @FocusState private var focus: Part?
    private enum Part { case open, clear }

    var body: some View {
        HStack(spacing: 8) {
            Button { browsing = true } label: {
                HStack(spacing: 10) {
                    MessageGlyph.folder.image(18)
                    Text(path.isEmpty ? "点击选择工作目录（留空使用默认目录）" : path)
                        .lineLimit(2).truncationMode(.middle).font(.system(size: 13))
                        .foregroundStyle(path.isEmpty ? SidebarPalette.soft : SidebarPalette.text)
                    Spacer(minLength: 0)
                }.frame(minHeight: 40).contentShape(Rectangle())
            }.buttonStyle(.plain).focused($focus, equals: .open).help(path.isEmpty ? "点击选择工作目录" : path)
            if !path.isEmpty && !disabled {
                WorkspaceIcon(.x, "清除工作目录") { path = "" }.focused($focus, equals: .clear)
                    .opacity(hovered || focus != nil ? 1 : 0)
            }
        }.workspaceInput()
            .disabled(disabled).onHover { hovered = $0 }
            .sheet(isPresented: $browsing) { WorkspaceDirectoryBrowser(server: server, fleet: fleet, path: $path) }
    }
}

struct WorkspaceFolders: View {
    let store: WorkspaceSettingsStore
    @ViewState private var path: String
    @ViewState private var folders: [String]
    @ViewState private var browsing = false

    init(store: WorkspaceSettingsStore) {
        self.store = store
        _path = ViewState(wrappedValue: store.entity["cwd"].string ?? "")
        _folders = ViewState(wrappedValue: store.entity["folders"].agentStrings)
    }

    static func append(_ directory: String, to folders: inout [String]) throws {
        guard !directory.isEmpty else { return }
        guard !folders.contains(directory) else { throw LoftAPIError.conflict("该目录已在共享列表中") }
        guard folders.count < 8 else { throw LoftAPIError.conflict("最多添加 8 个共享目录") }
        folders.append(directory)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 7) {
            WorkspaceCaption(title: "默认工作目录")
            WorkspaceDirectory(server: store.server, fleet: store.fleet, path: $path, disabled: !store.owner)
        }
        WorkspaceGroup("共享目录（\(folders.count) / 8）") {
            ForEach(folders, id: \.self) { item in
                HStack {
                    MessageGlyph.folder.image(17)
                    Text(item).lineLimit(2).truncationMode(.middle).textSelection(.enabled).help(item)
                    Spacer()
                    if store.owner { Button("移除", role: .destructive) { folders.removeAll { $0 == item } } }
                }
            }
            if store.owner && folders.count < 8 {
                Button("选择添加共享目录", systemImage: "folder.badge.plus") { browsing = true }.buttonBorderShape(.capsule)
            } else if folders.isEmpty { Text("暂无额外共享目录").foregroundStyle(.secondary) }
        }
        .sheet(isPresented: $browsing) {
            WorkspaceDirectoryBrowser(server: store.server, fleet: store.fleet, path: Binding(get: { "" }, set: { new in
                do { try Self.append(new, to: &folders); store.error = nil }
                catch { store.error = error.localizedDescription }
            }))
        }
        WorkspaceSave(dirty: store.owner && (path != (store.entity["cwd"].string ?? "") || folders != store.entity["folders"].agentStrings)) {
            store.patch(["cwd": path.isEmpty ? .null : .string(path), "folders": .agentList(folders)])
        }
    }
}

/// All directory operations are scoped to the server's workspace, including on a remote NAS.
struct WorkspaceDirectoryBrowser: View {
    let server: String
    let fleet: FleetStore
    @Binding var path: String
    @Environment(\.dismiss) private var dismiss
    @AppStorage("workspace.showHidden") private var showHidden = false
    @ViewState private var listing: WorkspaceDirListing? = nil
    @ViewState private var manual = ""
    @ViewState private var folder = ""
    @ViewState private var busy = false
    @ViewState private var failure: String? = nil
    @ViewState private var creating = false
    @ViewState private var deleting = false

    private var parts: [String] { (listing?.rel ?? "").split { $0 == "/" || $0 == "\\" }.map(String.init) }

    static func relative(_ path: String, root: String?) -> String {
        guard let root, !root.isEmpty else { return path }
        let base = root.replacingOccurrences(of: "\\", with: "/")
        let prefix = base.hasSuffix("/") ? base : base + "/"
        let value = path.replacingOccurrences(of: "\\", with: "/")
        return value.hasPrefix(prefix) ? String(value.dropFirst(prefix.count)) : ""
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("选择工作目录").font(.headline)
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    Button("工作区") { load("") }
                    ForEach(parts.indices, id: \.self) { i in
                        Image(systemName: "chevron.right").font(.caption2).foregroundStyle(.secondary)
                        Button(parts[i]) { load(parts[...i].joined(separator: "/")) }
                    }
                }.buttonStyle(.plain)
            }.frame(height: 24)
            HStack {
                WorkspaceField("", text: $manual, placeholder: "直接输入路径（相对工作区）").onSubmit { load(manual) }
                Button("前往") { load(manual) }
            }
            HStack {
                Toggle("显示隐藏", isOn: $showHidden)
                Spacer()
                Button("新建文件夹", systemImage: "plus") { folder = ""; creating = true }.disabled(listing == nil || creating)
                if !parts.isEmpty { Button("删除文件夹…", role: .destructive) { deleting = true }.disabled(creating) }
            }
            if creating {
                HStack {
                    WorkspaceField("", text: $folder, placeholder: "文件夹名称", limit: 255, autofocus: true).onSubmit(create)
                    Button("取消") { creating = false }
                    Button("创建", action: create).disabled(folder.trimmingCharacters(in: .whitespaces).isEmpty)
                }
            }
            let rows = showHidden ? listing?.dirs ?? [] : listing?.dirs.filter { !$0.hidden } ?? []
            let relative = Self.relative(path, root: listing?.path)
            List {
                if !parts.isEmpty { Button("上一级", systemImage: "arrow.turn.up.left") { load(parts.dropLast().joined(separator: "/")) } }
                ForEach(rows) { dir in
                    Button { load((parts + [dir.name]).joined(separator: "/")) } label: {
                        HStack {
                            MessageGlyph.folder.image(18)
                            Text(dir.name).lineLimit(1)
                            Spacer()
                            if relative == dir.name { Text("当前").foregroundStyle(.secondary) }
                            else if relative.hasPrefix(dir.name + "/") { Text("当前在内").foregroundStyle(.secondary) }
                            Image(systemName: "chevron.right").font(.caption2)
                        }.frame(height: 30).contentShape(Rectangle())
                    }
                }
                if rows.isEmpty && !busy, let listing {
                    Text(listing.dirs.isEmpty ? "没有子目录" : "\(listing.dirs.count) 个隐藏目录未显示").foregroundStyle(.secondary)
                }
                if listing?.truncated == true { Text("仅显示部分子目录，可输入路径直接访问").font(.caption) }
            }.buttonStyle(.plain)
            Text(listing?.path ?? "").lineLimit(2).truncationMode(.middle).textSelection(.enabled).foregroundStyle(.secondary)
        }
        .padding(18).disabled(busy)
        .safeAreaInset(edge: .bottom, spacing: 0) {
            VStack(spacing: 0) {
                if let failure { Text(failure).foregroundStyle(.red).padding(.horizontal) }
                Divider()
                WorkspaceSheetActions(cancel: { if creating { creating = false } else { dismiss() } }, busy: busy) {
                    Button(listing?.path == path ? "已是当前目录" : "使用此目录") {
                        if let directory = listing?.path { path = directory; dismiss() }
                    }.keyboardShortcut(.defaultAction).disabled(listing?.path == nil || listing?.path == path || creating)
                }.padding(14)
            }
        }
        .workspaceForm().frame(width: 500, height: 450)
        .interactiveDismissDisabled(busy)
        .onAppear { load(Self.relative(path, root: fleet.workspaceRoots[server])) }
        .alert("删除项目？", isPresented: $deleting) {
            Button("取消", role: .cancel) {}
            Button("删除项目", role: .destructive) { remove() }
        } message: { Text("\(listing?.path ?? "")\n文件夹、所有子目录、会话、附件、资料库文件和定时发送将被删除，无法恢复。") }
    }

    private func load(_ destination: String) {
        visit { _ in destination.trimmingCharacters(in: .whitespacesAndNewlines) }
    }

    private func create() {
        guard let parent = listing?.path else { return }
        let name = folder.trimmingCharacters(in: .whitespaces)
        guard !name.isEmpty else { return }
        visit { api in
            let response = try await api.settings(["dirs"], method: "POST", body: ["path": .string(parent), "name": .string(name)])
            guard let path = response["path"].string else { throw LoftAPIError.invalidResponse }
            return path
        }
    }

    private func remove() {
        guard let directory = listing?.path, !parts.isEmpty else { return }
        let parent = parts.dropLast().joined(separator: "/")
        visit { api in
            let response = try await api.settings(["dirs"], method: "DELETE", body: ["path": .string(directory)])
            guard try fleet.sessionClient(server) === api else { throw CancellationError() }
            await fleet.forgetProject(server: server, result: response)
            if path == directory || path.hasPrefix(directory + "/") || path.hasPrefix(directory + "\\") { path = "" }
            listing = nil
            return parent
        }
    }

    private func visit(_ destination: @escaping @MainActor (LoftAPIClient) async throws -> String) {
        guard !busy else { return }
        busy = true; failure = nil
        Task {
            defer { busy = false }
            do {
                let api = try fleet.sessionClient(server)
                let requested = try await destination(api)
                let next = try await api.listDirs(path: requested)
                guard try fleet.sessionClient(server) === api else { return }
                listing = next; manual = ""; creating = false
            } catch { failure = error.localizedDescription }
        }
    }
}
