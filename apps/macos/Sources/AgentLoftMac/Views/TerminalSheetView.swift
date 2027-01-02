import AppKit
import LoftKit
import SwiftUI

struct TerminalSheetView: View {
    @Bindable var fleet: FleetStore
    let serverProfileId: String
    let defaultCwd: String?

    @ViewState private var store: TerminalWorkbenchStore? = nil

    var body: some View {
        Group {
            if let store {
                terminalBody(store)
            } else {
                ProgressView()
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .frame(minWidth: 780, idealWidth: 960, minHeight: 500, idealHeight: 620)
        .onAppear {
            if store == nil {
                let created = TerminalWorkbenchStore(fleet: fleet, serverProfileId: serverProfileId, defaultCwd: defaultCwd)
                store = created
                Task { await created.loadInitial() }
            }
        }
        .onDisappear {
            store?.detachAll()
        }
    }

    @ViewBuilder
    private func terminalBody(_ store: TerminalWorkbenchStore) -> some View {
        VStack(spacing: 0) {
            tabBar(store)
            Divider()

            if store.showFindBar {
                findBar(store)
                Divider()
            }

            if store.loading && store.tabs.isEmpty {
                VStack(spacing: 10) {
                    ProgressView()
                    Text("正在连接终端…").font(.caption).foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if let unavailable = store.unavailableMessage, store.tabs.isEmpty {
                ContentUnavailableView {
                    Label("终端不可用", systemImage: "terminal")
                } description: {
                    Text(unavailable)
                } actions: {
                    Button("重试") { Task { await store.loadInitial() } }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if let tab = store.activeTab {
                ZStack(alignment: .topTrailing) {
                    TerminalCanvasView(
                        buffer: tab.buffer,
                        revision: tab.bufferRevision,
                        fontSize: store.fontSize,
                        themeMode: store.themeMode,
                        searchMatches: store.showFindBar ? store.findMatches : [],
                        activeMatchIndex: store.currentMatchIndex,
                        onInput: { store.sendInput($0) },
                        onPaste: { store.pasteText($0) },
                        onResize: { c, r in store.syncResize(cols: c, rows: r) },
                        onClear: { store.clearActiveBuffer() }
                    )
                    .id(tab.id)

                    if case .exited = tab.state {
                        HStack(spacing: 8) {
                            Text(tab.displaySubtitle)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                            Button("新建终端") {
                                Task { await store.createTab(cwd: tab.cwd.isEmpty ? nil : tab.cwd) }
                            }
                            .controlSize(.small)
                            .buttonStyle(.borderedProminent)
                        }
                        .padding(.horizontal, 12)
                        .padding(.vertical, 6)
                        .background(.regularMaterial, in: Capsule())
                        .padding(12)
                    } else if case .reconnecting(let msg) = tab.state {
                        HStack(spacing: 6) {
                            ProgressView().controlSize(.mini)
                            Text(msg).font(.caption)
                            Button("立即重连") { store.reconnectActive() }
                                .font(.caption)
                                .buttonStyle(.borderless)
                        }
                        .padding(.horizontal, 12)
                        .padding(.vertical, 6)
                        .background(.regularMaterial, in: Capsule())
                        .padding(12)
                    } else if case .error(let msg) = tab.state {
                        HStack(spacing: 6) {
                            Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.orange).font(.caption)
                            Text(msg).font(.caption).lineLimit(1)
                            Button("重试") { store.reconnectActive() }
                                .font(.caption)
                                .buttonStyle(.borderless)
                        }
                        .padding(.horizontal, 12)
                        .padding(.vertical, 6)
                        .background(.regularMaterial, in: Capsule())
                        .padding(12)
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ContentUnavailableView {
                    Label("暂无活动终端", systemImage: "terminal")
                } actions: {
                    Button("新建终端") { Task { await store.createTab() } }
                        .buttonStyle(.borderedProminent)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .background(
            Group {
                Button("") { Task { await store.createTab() } }
                    .keyboardShortcut("t", modifiers: [.command])
                    .hidden()
                Button("") {
                    if let id = store.activeTabId {
                        Task { await store.closeTab(id) }
                    }
                }
                .keyboardShortcut("w", modifiers: [.command, .shift])
                .hidden()
                Button("") {
                    store.showFindBar.toggle()
                    store.refreshSearchMatches()
                }
                .keyboardShortcut("f", modifiers: [.command])
                .hidden()
                Button("") { store.setFontSize(store.fontSize + 1) }
                    .keyboardShortcut("+", modifiers: [.command])
                    .hidden()
                Button("") { store.setFontSize(store.fontSize - 1) }
                    .keyboardShortcut("-", modifiers: [.command])
                    .hidden()
                Button("") { store.setFontSize(13) }
                    .keyboardShortcut("0", modifiers: [.command])
                    .hidden()
            }
        )
    }

    // MARK: - Top Tab Strip & Compact Toolbar

    private func tabBar(_ store: TerminalWorkbenchStore) -> some View {
        HStack(spacing: 6) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 4) {
                    ForEach(store.tabs) { tab in
                        tabPill(tab, store: store)
                    }
                }
                .padding(.vertical, 4)
            }

            // New tab button (+ right-click / menu for specific workspace directory)
            HStack(spacing: 0) {
                Button {
                    Task { await store.createTab() }
                } label: {
                    Image(systemName: "plus")
                        .font(.system(size: 12, weight: .semibold))
                        .frame(width: 24, height: 24)
                }
                .buttonStyle(.borderless)
                .help("新建终端（⌘T）")

                if !store.availableDirs.isEmpty {
                    Menu {
                        if let root = store.workspaceRoot {
                            Button { Task { await store.createTab(cwd: root) } } label: {
                                Label("工作区根目录", systemImage: "folder")
                            }
                            Divider()
                            ForEach(store.availableDirs.prefix(20), id: \.self) { dir in
                                Button(dir) {
                                    let full = (root as NSString).appendingPathComponent(dir)
                                    Task { await store.createTab(cwd: full) }
                                }
                            }
                        }
                    } label: {
                        Image(systemName: "chevron.down")
                            .font(.system(size: 8.5, weight: .semibold))
                            .frame(width: 14, height: 24)
                    }
                    .menuStyle(.borderlessButton)
                    .fixedSize()
                    .help("在指定目录新建终端")
                }
            }

            Spacer(minLength: 4)

            if let tab = store.activeTab {
                Text("\(store.viewportCols)×\(store.viewportRows)")
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(.tertiary)
                    .help(tab.cwd)
            }

            Button {
                store.showFindBar.toggle()
                store.refreshSearchMatches()
            } label: {
                Image(systemName: "magnifyingglass")
                    .font(.system(size: 12.5))
                    .frame(width: 24, height: 24)
            }
            .buttonStyle(.borderless)
            .help("在输出历史中查找（⌘F）")

            Button {
                store.clearActiveBuffer()
            } label: {
                Image(systemName: "eraser")
                    .font(.system(size: 12.5))
                    .frame(width: 24, height: 24)
            }
            .buttonStyle(.borderless)
            .disabled(store.activeTab == nil)
            .help("清屏（⌘K）")

            Menu {
                Section("字体大小（\(Int(store.fontSize)) pt）") {
                    Button("放大（⌘+）") { store.setFontSize(store.fontSize + 1) }
                    Button("缩小（⌘-）") { store.setFontSize(store.fontSize - 1) }
                    Button("重置默认（⌘0）") { store.setFontSize(13) }
                }
                Section("主题") {
                    ForEach(TerminalThemeMode.allCases) { mode in
                        Button {
                            store.setTheme(mode)
                        } label: {
                            HStack {
                                Text(mode.title)
                                if store.themeMode == mode { Image(systemName: "checkmark") }
                            }
                        }
                    }
                }
                Divider()
                Button("发送 Ctrl+C") { store.sendInput("\u{03}") }
                Button("发送 Ctrl+D") { store.sendInput("\u{04}") }
            } label: {
                Image(systemName: "ellipsis.circle")
                    .font(.system(size: 13.5))
                    .frame(width: 24, height: 24)
            }
            .menuStyle(.borderlessButton)
            .fixedSize()
            .help("终端外观与快捷控制")
        }
        .padding(.horizontal, 10)
        .frame(height: 38)
        .background(.bar)
    }

    private func tabPill(_ tab: TerminalTabModel, store: TerminalWorkbenchStore) -> some View {
        let active = tab.id == store.activeTabId
        let dotColor: Color = {
            switch tab.state {
            case .connected: return .green
            case .connecting, .reconnecting: return .orange
            case .exited: return .secondary.opacity(0.45)
            case .error: return .red
            }
        }()

        return HStack(spacing: 5) {
            Button {
                store.selectTab(tab.id)
            } label: {
                HStack(spacing: 5) {
                    Circle()
                        .fill(dotColor)
                        .frame(width: 6, height: 6)
                    Text(tab.title)
                        .font(.system(size: 12, weight: active ? .semibold : .regular))
                        .strikethrough(tab.isEnded)
                        .foregroundStyle(tab.isEnded ? .secondary : (active ? .primary : .secondary))
                        .lineLimit(1)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            Button {
                Task { await store.closeTab(tab.id) }
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 9, weight: .semibold))
                    .foregroundStyle(.secondary)
                    .frame(width: 14, height: 14)
            }
            .buttonStyle(.plain)
            .help("关闭终端")
        }
        .padding(.horizontal, 9)
        .padding(.vertical, 4)
        .background(
            active ? SidebarPalette.hover : Color.primary.opacity(0.03),
            in: RoundedRectangle(cornerRadius: 7)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 7)
                .strokeBorder(active ? SidebarPalette.border : .clear, lineWidth: 0.7)
        )
        .help(tab.displaySubtitle)
    }

    private func findBar(_ store: TerminalWorkbenchStore) -> some View {
        HStack(spacing: 6) {
            Image(systemName: "magnifyingglass").font(.caption).foregroundStyle(.secondary)
            TextField("查找终端历史…", text: Binding(
                get: { store.findQuery },
                set: {
                    store.findQuery = $0
                    store.refreshSearchMatches()
                }
            ))
            .textFieldStyle(.plain)
            .font(.system(size: 12.5))
            .onSubmit { store.stepSearchMatch(1) }

            if !store.findQuery.isEmpty {
                Text(store.findMatches.isEmpty ? "0 / 0" : "\(store.currentMatchIndex + 1) / \(store.findMatches.count)")
                    .font(.caption2.monospacedDigit())
                    .foregroundStyle(.secondary)
            }
            Button { store.stepSearchMatch(-1) } label: { Image(systemName: "chevron.up").font(.caption) }
                .buttonStyle(.borderless)
                .disabled(store.findMatches.isEmpty)
            Button { store.stepSearchMatch(1) } label: { Image(systemName: "chevron.down").font(.caption) }
                .buttonStyle(.borderless)
                .disabled(store.findMatches.isEmpty)
            Spacer()
            Button {
                store.showFindBar = false
                store.findQuery = ""
                store.findMatches = []
            } label: {
                Image(systemName: "xmark").font(.caption).foregroundStyle(.secondary)
            }
            .buttonStyle(.borderless)
            .keyboardShortcut(.escape, modifiers: [])
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
        .background(SidebarPalette.background)
    }
}
