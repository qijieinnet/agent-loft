import LoftKit
import SwiftUI

struct WorkspacePanelLink: Sendable {
    let open: Bool
    let show: @MainActor (WorkspacePage) -> Void
    let toggle: @MainActor () -> Void
}

private struct WorkspacePanelKey: EnvironmentKey {
    static let defaultValue = WorkspacePanelLink(open: false, show: { _ in }, toggle: {})
}

extension EnvironmentValues {
    var workspacePanel: WorkspacePanelLink {
        get { self[WorkspacePanelKey.self] }
        set { self[WorkspacePanelKey.self] = newValue }
    }
}

/// One drawer per conversation window, including detached windows. Never derive the
/// API destination from the currently selected tab in another window.
struct WorkspaceSettingsHost: ViewModifier {
    let fleet: FleetStore
    let subject: WorkspaceSubject?
    let detached: Bool
    @ViewState private var store: WorkspaceSettingsStore? = nil
    @ViewState private var width: CGFloat = 0
    @Environment(\.accessibilityReduceMotion) private var reduced

    private func show(_ page: WorkspacePage) {
        guard let subject else { return }
        if let store { store.go(page) }
        else {
            let drawer = WorkspaceSettingsStore(fleet: fleet, subject: subject, page: page)
            store = drawer
            if !detached { fleet.workspaceDrawer = drawer }
        }
    }

    func body(content: Content) -> some View {
        let panelWidth = min(width, max(320, min(460, (width + (detached ? 0 : 272)) * 0.43)))
        let stacked = width - panelWidth < 384
        let link = WorkspacePanelLink(open: store != nil, show: { show($0) }, toggle: {
            if let store { store.close() } else { show(.overview) }
        })
        content
            .environment(\.workspacePanel, link)
            .padding(.trailing, store == nil || stacked ? 0 : panelWidth)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .onGeometryChange(for: CGFloat.self, of: { $0.size.width }) { width = $0 }
            .overlay(alignment: .trailing) {
                if let store, store.subject == subject, store.account == store.user?.id {
                    if stacked {
                        Color.black.opacity(0.14).contentShape(Rectangle()).onTapGesture { store.close() }
                    }
                    WorkspaceDrawer(store: store, windowInset: detached && width - panelWidth < 82 ? 78 : 0)
                        .frame(width: panelWidth)
                        .overlay(alignment: .leading) { Divider() }
                        .transition(.move(edge: .trailing))
                }
            }
            .overlay(alignment: .bottom) {
                if let subject, let result = fleet.sessionFeedback[subject.actionID] {
                    Text(result).font(.callout).padding(.horizontal, 14).padding(.vertical, 8)
                        .background(.regularMaterial, in: Capsule()).shadow(color: .black.opacity(0.1), radius: 6, y: 2)
                        .padding(.bottom, 124).padding(.trailing, store == nil || stacked ? 0 : panelWidth)
                        .opacity(stacked && store != nil ? 0 : 1).allowsHitTesting(false)
                        .task(id: result) {
                            do { try await Task.sleep(for: .seconds(2.5)) } catch { return }
                            fleet.sessionFeedback[subject.actionID] = nil
                        }
                }
            }
            .animation(reduced ? nil : .easeOut(duration: 0.18), value: store != nil)
            .onChange(of: store?.closed) { if store?.closed == true { store = nil } }
            .onDisappear { if let subject { fleet.sessionFeedback[subject.actionID] = nil } }
            .onChange(of: subject) { store = nil }
            .onChange(of: store?.user?.id) { if store?.account != store?.user?.id { store = nil } }
            .onChange(of: fleet.requestedWorkspace, initial: true) { _, requested in
                guard !detached, let requested, subject == requested else { return }
                fleet.requestedWorkspace = nil
                show(.overview)
            }
    }
}

struct BotSettingsBrowser: View {
    let fleet: FleetStore
    let server: String
    let destination: String?
    let onSelection: (String) -> Void
    @ViewState private var selected: WorkspaceSettingsStore? = nil
    private var bots: [BotSummary] { fleet.botsByServer[server] ?? [] }

    private func select(_ bot: BotSummary, page: WorkspacePage = .overview) {
        guard selected?.id != bot.id else { return }
        let next = WorkspaceSubject(server: server, kind: .bot, id: bot.id, convKey: bot.primaryConvKey)
        let change = { selected = WorkspaceSettingsStore(fleet: fleet, subject: next, page: next.subpages.contains(page) ? page : .overview) }
        if let selected { selected.leave(change) } else { change() }
    }

    var body: some View {
        HStack(spacing: 0) {
            if !bots.isEmpty {
                ScrollView {
                    LazyVStack(spacing: 2) {
                        ForEach(bots) { bot in
                            Button { select(bot) } label: {
                                HStack {
                                    SidebarAvatar(source: bot.avatar, fallback: bot.displayEmoji, size: 22)
                                    Text(bot.name).lineLimit(1)
                                    Spacer(minLength: 0)
                                    if bot.isPrimary == true { Image(systemName: "star.fill").foregroundStyle(.secondary).accessibilityLabel("主 Bot") }
                                }.padding(9).contentShape(Rectangle())
                                    .background(selected?.id == bot.id ? SidebarPalette.hover : .clear, in: RoundedRectangle(cornerRadius: 10))
                            }.buttonStyle(.plain)
                        }
                    }.padding(8)
                }.frame(minWidth: 150, idealWidth: 180, maxWidth: 220)
                Divider()
                if let selected { WorkspaceDrawer(store: selected).id(selected.subject).frame(minWidth: 310) }
                else { ContentUnavailableView("此 Bot 已移除或不再共享", systemImage: "person.slash") }
            } else { ContentUnavailableView("暂无 Bot", systemImage: "person.2") }
        }
        .onChange(of: bots.map(\.id), initial: true) { _, ids in
            if let id = selected?.id, ids.contains(id) { return }
            let initial = selected == nil
            selected = nil
            if initial, let destination {
                let pair = destination.split(separator: "/", maxSplits: 1)
                if let id = pair.first, let bot = bots.first(where: { $0.id == id }) {
                    let page = pair.count == 2 ? WorkspacePage(rawValue: String(pair[1])) : nil
                    select(bot, page: page ?? .overview)
                }
            } else if let first = bots.first { select(first) }
        }
        .onChange(of: selected.map { $0.id + "/" + $0.page.rawValue }) { _, path in
            if let path { onSelection(path) }
        }
        .settingsSaving(selected?.busy == true && selected?.detail != .null)
        .onChange(of: selected?.closed) {
            if selected?.closed == true { selected = nil; if let first = bots.first { select(first) } }
        }
    }
}

struct WorkspaceDrawer: View {
    @Bindable var store: WorkspaceSettingsStore
    var windowInset: CGFloat? = nil
    private var home: Bool { store.page == .overview }
    private var title: String { store.page.title(bot: store.isBot) }

    var body: some View {
        VStack(spacing: 0) {
            ZStack {
                DragRegion()
                Text(title).font(.system(size: 16, weight: .semibold)).lineLimit(1).allowsHitTesting(false)
                HStack {
                    if !home {
                        WorkspaceIcon(.back, "返回设置") { store.go(.overview) }
                    }
                    Spacer()
                    if windowInset != nil {
                        WorkspaceIcon(.x, "关闭设置") { store.close() }
                    }
                }.padding(.horizontal, 14).disabled(store.busy)
            }.frame(height: 64).padding(.leading, windowInset ?? 0)
            Divider()
            if let message = store.error {
                HStack {
                    Text(message).foregroundStyle(.red).textSelection(.enabled)
                    Spacer()
                    if store.needsRefresh { Button("重新加载") { store.reload() }.disabled(store.busy) }
                    else if store.detail != .null { ChatIcon("xmark", "关闭提示", size: 24) { store.error = nil } }
                }.font(.callout).padding(12)
            }
            if store.detail == .null {
                Spacer()
                if store.busy { ProgressView().controlSize(.small) }
                else if store.error != nil { Button("重试") { store.reload() } }
                Spacer()
            } else {
                ScrollViewReader { proxy in
                    ScrollView {
                        VStack(alignment: .leading, spacing: 20) {
                            page
                        }.frame(maxWidth: .infinity, alignment: .leading).workspaceForm()
                            .padding(.horizontal, 20).padding(.top, 20).padding(.bottom, 32)
                            .id(store.page == .commands ? 0 : store.revision)
                    }
                    .disabled(store.busy || store.needsRefresh)
                    .id(store.page)
                    .onAppear {
                        if home, let previous = store.returnTo { proxy.scrollTo(previous) }
                    }
                }
            }
        }
        .overlay(alignment: .top) {
            if store.busy { ProgressView().progressViewStyle(.linear).padding(.top, 62) }
            else if let notice = store.notice {
                Text(notice).font(.callout).padding(.horizontal, 12).padding(.vertical, 8).background(.regularMaterial, in: Capsule())
                    .padding(.top, 68).allowsHitTesting(false).task(id: notice) {
                        do { try await Task.sleep(for: .seconds(2.5)) } catch { return }
                        store.notice = nil
                    }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .foregroundStyle(SidebarPalette.text).tint(SidebarPalette.text).background(ChatColor.background)
        .scrollContentBackground(.hidden)
        .loftScrollbars()
        .onPreferenceChange(SettingsDirty.self) { [binding = $store.dirty] value in binding.wrappedValue = value }
        .onExitCommand { if !home { store.go(.overview) } else if windowInset != nil { store.close() } }
        .alert("有修改还没保存", isPresented: Binding(get: { store.pending != nil }, set: { if !$0 { store.pending = nil } }), presenting: store.pending) { proceed in
            Button("取消", role: .cancel) { store.pending = nil }
            Button("不保存", role: .destructive) { store.dirty = false; store.pending = nil; proceed() }
        } message: { _ in Text("离开后将丢弃当前表单的修改。") }
        .onReceive(store.fleet.channelWorkEvents) { update in store.receiveWork(update.event, server: update.server) }
        .task(id: store.subject) { if store.detail == .null { await store.load() } }
    }

    @ViewBuilder private var page: some View {
        switch store.page {
        case .overview: WorkspaceOverview(store: store)
        case .identity: BotIdentityPage(store: store)
        case .commands: WorkspaceCommands(store: store)
        case .runner: BotRunnerPage(store: store)
        case .ops: BotAutomationPage(store: store)
        case .notebook: WorkspaceNotebook(store: store)
        case .routines: BotRoutinesPage(store: store)
        case .requests: BotRequestsPage(store: store)
        case .activity: BotActivityPage(store: store)
        case .members: WorkspaceMembers(store: store)
        case .memory:
            if store.isBot { BotNotificationsPage(store: store) }
            else { ChannelMemoryPage(store: store) }
        case .bots: ChannelBotsPage(store: store)
        case .tasks: ChannelTasksPage(store: store)
        case .rules: WorkspaceRules(store: store)
        case .folders: WorkspaceFolders(store: store)
        case .feishu: WorkspaceFeishu(store: store)
        case .history: WorkspaceHistory(store: store)
        }
    }
}
