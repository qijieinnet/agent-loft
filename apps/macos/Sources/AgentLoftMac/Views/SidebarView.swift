import AppKit
import LoftKit
import SwiftUI

// MARK: - Pure Sidebar Helpers (Testable)

enum SidebarItemStatus: Equatable, Sendable {
    case idle
    case pending(Int)
    case busy
    case unread(Int)
}

enum UnifiedBotOrChannel: Identifiable, Hashable {
    case bot(serverProfileId: String, bot: BotSummary)
    case channel(serverProfileId: String, channel: ChannelSummary)

    var id: String {
        switch self {
        case .bot(let srv, let b): return "\(srv)::bot:\(b.id)"
        case .channel(let srv, let ch): return "\(srv)::channel:\(ch.id)"
        }
    }

    var orderKey: String {
        switch self {
        case .bot(_, let b): return "bot:\(b.id)"
        case .channel(_, let ch): return "channel:\(ch.id)"
        }
    }
}

struct ForkTreeNode: Identifiable {
    var id: String { conv.id }
    let conv: ConversationSummary
    let children: [ForkTreeNode]
    let latestAt: Int64
}

enum SidebarLayoutHelper {
    /// Combines Bots and Channels in the exact Web `botItemOrder` (`["bot:...", "channel:..."]`),
    /// appending any unordered items cleanly at the end.
    static func mergeBotsAndChannels(
        serverProfileId: String,
        bots: [BotSummary],
        channels: [ChannelSummary],
        order: [String]
    ) -> [UnifiedBotOrChannel] {
        var map: [String: UnifiedBotOrChannel] = [:]
        var defaultOrder: [String] = []
        for b in bots {
            let key = "bot:\(b.id)"
            map[key] = .bot(serverProfileId: serverProfileId, bot: b)
            defaultOrder.append(key)
        }
        for ch in channels {
            let key = "channel:\(ch.id)"
            map[key] = .channel(serverProfileId: serverProfileId, channel: ch)
            defaultOrder.append(key)
        }
        var seen = Set<String>()
        var result: [UnifiedBotOrChannel] = []
        for key in order + defaultOrder {
            if seen.insert(key).inserted, let item = map[key] {
                result.append(item)
            }
        }
        return result
    }

    /// Builds a fork forest matching Web `forkForest(convs)` (parent->children sorted by latest subtree activity).
    static func buildForkForest(_ convs: [ConversationSummary]) -> [ForkTreeNode] {
        let byKey = Dictionary(uniqueKeysWithValues: convs.map { ($0.key, $0) })
        var childrenByParent: [String: [ConversationSummary]] = [:]
        var roots: [ConversationSummary] = []

        func validParentKey(for conv: ConversationSummary) -> String? {
            guard let forkOf = conv.forkOf, !forkOf.isEmpty, byKey[forkOf] != nil else { return nil }
            var cursor = byKey[forkOf]
            var steps = 0
            while let p = cursor, steps < 50 {
                if p.key == conv.key { return nil }
                cursor = p.forkOf.flatMap { byKey[$0] }
                steps += 1
            }
            return forkOf
        }

        for conv in convs {
            if let parentKey = validParentKey(for: conv) {
                childrenByParent[parentKey, default: []].append(conv)
            } else {
                roots.append(conv)
            }
        }

        func makeNode(_ conv: ConversationSummary) -> ForkTreeNode {
            let kids = (childrenByParent[conv.key] ?? []).map(makeNode).sorted { $0.latestAt > $1.latestAt }
            let maxAt = max(conv.updatedAt, kids.map(\.latestAt).max() ?? conv.updatedAt)
            return ForkTreeNode(conv: conv, children: kids, latestAt: maxAt)
        }

        return roots.map(makeNode).sorted { $0.latestAt > $1.latestAt }
    }

    /// Resolves ordered project directories for one server from `sidebar.dirs` + loaded conversations + `dirOrder`.
    static func orderedProjectDirs(
        convs: [ConversationSummary],
        sidebarDirs: [SidebarDirMeta],
        dirOrder: [String]
    ) -> [String] {
        var dirAt: [String: Int64] = [:]
        for d in sidebarDirs where !d.dir.isEmpty {
            dirAt[d.dir] = max(dirAt[d.dir] ?? 0, d.at)
        }
        for c in convs {
            if let dir = c.effectiveProjectDir, !dir.isEmpty {
                dirAt[dir] = max(dirAt[dir] ?? 0, c.updatedAt)
            }
        }
        let byActivity = dirAt.keys.sorted { (dirAt[$0] ?? 0) > (dirAt[$1] ?? 0) }
        var seen = Set<String>()
        var ordered: [String] = []
        for dir in dirOrder where dirAt[dir] != nil {
            if seen.insert(dir).inserted { ordered.append(dir) }
        }
        for dir in byActivity where seen.insert(dir).inserted {
            ordered.append(dir)
        }
        return ordered
    }

    static func folderDisplayName(_ path: String) -> String {
        let trimmed = path.trimmingCharacters(in: CharacterSet(charactersIn: "/\\"))
        guard !trimmed.isEmpty else { return path }
        let last = (trimmed as NSString).lastPathComponent
        return last.isEmpty ? trimmed : last
    }
}

// MARK: - Cached Base64 Avatar Image Decoder

@MainActor
private enum BotAvatarImageCache {
    private static var cache: [String: NSImage] = [:]

    static func image(for dataURI: String) -> NSImage? {
        if let hit = cache[dataURI] { return hit }
        guard let comma = dataURI.firstIndex(of: ",") else { return nil }
        let b64 = String(dataURI[dataURI.index(after: comma)...])
        guard let data = Data(base64Encoded: b64, options: .ignoreUnknownCharacters),
              let img = NSImage(data: data) else {
            return nil
        }
        if cache.count > 120 { cache.removeAll() }
        cache[dataURI] = img
        return img
    }
}

// MARK: - Web-Faithful Native macOS Sidebar

struct WebFaithfulSidebarView: View {
    @Bindable var fleet: FleetStore
    let onOpenMemos: () -> Void
    let onOpenTasks: () -> Void
    let onOpenTerminal: (String) -> Void
    let onOpenDesktop: (String) -> Void

    @Environment(\.openWindow) private var openWindow
    @Environment(\.openSettings) private var openSettings
    @ViewState private var editorProfile: ServerProfile? = nil
    @ViewState private var serverMenu = false
    @ViewState private var moreMenu = false
    @ViewState private var remoteMenu = false
    @ViewState private var drag = SidebarDrag()
    @ViewState private var foldedSections = Set(UserDefaults.standard.stringArray(forKey: "sidebar.folded") ?? [])
    @ViewState private var openProjectDirs = Set(UserDefaults.standard.stringArray(forKey: "sidebar.open") ?? [])
    @ViewState private var recentLimit: Int = 0
    @ViewState private var dirLimits: [String: Int] = [:]
    @ViewState private var onlyActiveRecent: Bool = false
    @ViewState private var renamingConv: ConversationSummary? = nil
    @ViewState private var renameText: String = ""

    private var isAllServerMode: Bool {
        fleet.selectedServerFilterId == nil && fleet.profiles.count > 1
    }

    private var visibleProfiles: [ServerProfile] {
        if let filterId = fleet.selectedServerFilterId {
            return fleet.profiles.filter { $0.id == filterId }
        }
        return fleet.profiles
    }

    private var problemProfiles: [ServerProfile] {
        visibleProfiles.filter { profile in
            switch fleet.statuses[profile.id] {
            case .connected, .probing, .connecting, .none: return false
            default: return true
            }
        }
    }

    private var activeServerId: String? {
        fleet.selectedServerFilterId ?? fleet.activeTab?.serverProfileId ?? fleet.profiles.first?.id
    }

    private var preferenceProfile: ServerProfile? { visibleProfiles.first }

    private var groupOrder: [String] {
        guard !isAllServerMode, let profile = preferenceProfile else { return ["bots", "recent", "projects", "im"] }
        return SidebarLayoutHelper.groups(saved: fleet.dirOrderByServer[profile.id] ?? [],
                                         directories: Set((fleet.sidebarDirsByServer[profile.id] ?? []).map(\.dir)))
    }

    var body: some View {
        VStack(spacing: 0) {
            if fleet.profiles.count > 1 {
                serverSwitcherHeader.padding(.horizontal, 10).padding(.top, 10)
            }
            functionalNavSection
                .padding(.horizontal, 10)
                .padding(.top, 10)
                .padding(.bottom, 8)

            ScrollView {
                VStack(alignment: .leading, spacing: 4) {
                    if !problemProfiles.isEmpty { serverAttentionStrip.padding(.bottom, 4) }
                    ForEach(groupOrder, id: \.self) { group in
                        switch group {
                        case "bots": botsAndChannelsSection
                        case "recent": recentConversationsSection
                        case "projects": projectsSection
                        default: imSection
                        }
                    }
                }
                .padding(.horizontal, 8)
                .padding(.bottom, 8)
            }
            .loftScrollbars()
            SidebarUsageStrip(fleet: fleet)
        }
        .foregroundStyle(SidebarPalette.text)
        .background(SidebarPalette.background.ignoresSafeArea())
        .onChange(of: foldedSections) { _, value in UserDefaults.standard.set(Array(value), forKey: "sidebar.folded") }
        .onChange(of: openProjectDirs) { _, value in UserDefaults.standard.set(Array(value), forKey: "sidebar.open") }
        .onChange(of: fleet.activeConversation?.id, initial: true) { _, _ in
            if let current = fleet.activeConversation, current.channel == "web", current.botId == nil,
               let dir = current.effectiveProjectDir {
                openProjectDirs.insert("\(current.serverProfileId)::\(dir)")
            }
        }
        .task(id: fleet.usageProfile?.id) {
            if let id = fleet.usageProfile?.id { await fleet.refreshMetrics(for: id) }
        }
        .onChange(of: fleet.selectedServerFilterId) { _, _ in
            onlyActiveRecent = false
            recentLimit = 0
        }
        .sheet(item: $editorProfile) { profile in SidebarEditor(fleet: fleet, profile: profile) }
        .alert("重命名会话", isPresented: Binding(
            get: { renamingConv != nil },
            set: { if !$0 { renamingConv = nil } }
        )) {
            TextField("新标题", text: $renameText)
            Button("取消", role: .cancel) { renamingConv = nil }
            Button("保存") {
                if let target = renamingConv {
                    let trimmed = renameText.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !trimmed.isEmpty {
                        Task { await fleet.renameConversation(target, title: trimmed) }
                    }
                }
                renamingConv = nil
            }
        }
    }

    // MARK: 1. Server Switcher Header

    private var serverSwitcherHeader: some View {
        SidebarNavRow(icon: "", title: fleet.selectedServerFilterId == nil ? "全部" : preferenceProfile?.name ?? "全部",
                      isSwitcher: true) { serverMenu.toggle() }
            .popover(isPresented: $serverMenu, arrowEdge: .trailing) {
                VStack(alignment: .leading, spacing: 3) {
                    SidebarNavRow(icon: fleet.selectedServerFilterId == nil ? "checkmark" : "square.stack", title: "全部") {
                        serverMenu = false
                        fleet.selectedServerFilterId = nil
                    }
                    ForEach(fleet.profiles) { profile in
                        SidebarNavRow(icon: fleet.selectedServerFilterId == profile.id ? "checkmark" : "server.rack",
                                      title: profile.name + serverLatencySuffix(profile)) {
                            serverMenu = false
                            fleet.selectedServerFilterId = profile.id
                        }
                    }
                    Divider()
                    serverActions
                }.padding(6).frame(width: 254)
            }
    }

    @ViewBuilder private var serverActions: some View {
        SidebarNavRow(icon: "plus", title: "添加服务器…") {
            serverMenu = false
            moreMenu = false
            fleet.editingServerProfile = nil
            fleet.showAddServerSheet = true
        }
        if let plan = fleet.legacyImportPlan, plan.hasImportableServers {
            SidebarNavRow(icon: "square.and.arrow.down", title: "从旧版桌面端导入…") {
                serverMenu = false
                moreMenu = false
                fleet.showLegacyImportSheet = true
            }
        }
        SidebarNavRow(icon: "arrow.clockwise", title: "重新连接全部") {
            serverMenu = false
            moreMenu = false
            Task { await fleet.reconnectAll() }
        }
    }

    private func serverLatencySuffix(_ profile: ServerProfile) -> String {
        switch fleet.statuses[profile.id] {
        case .connected(let kind, let ms): return " · \(kind.displayLabel) \(ms)ms"
        case .setupRequired: return " · 需设密码"
        case .serverUpgradeRequired: return " · 需升级"
        case .authRequired: return " · 需登录"
        case .gatewayAuthRequired: return " · 网关登录"
        case .error: return " · 离线"
        default: return ""
        }
    }

    private var serverAttentionStrip: some View {
        VStack(alignment: .leading, spacing: 4) {
            ForEach(problemProfiles) { profile in
                Button {
                    handleProblemServerTap(profile)
                } label: {
                    HStack(spacing: 6) {
                        Circle()
                            .fill(problemDotColor(fleet.statuses[profile.id]))
                            .frame(width: 6, height: 6)
                        Text(profile.name)
                            .font(.system(size: 11.5, weight: .medium))
                            .lineLimit(1)
                        Text(problemActionLabel(fleet.statuses[profile.id]))
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(SidebarPalette.accent)
                    }
                    .padding(.horizontal, 8)
                    .padding(.vertical, 5)
                    .overlay(Capsule().stroke(SidebarPalette.border))
                }
                .buttonStyle(.plain)
            }
        }
    }

    private func handleProblemServerTap(_ profile: ServerProfile) {
        switch fleet.statuses[profile.id] {
        case .setupRequired:
            fleet.showLocalSetupSheet = true
        case .serverUpgradeRequired:
            fleet.pendingServerUpgradeProfile = profile
        case .authRequired:
            fleet.editingServerProfile = profile
            fleet.showAddServerSheet = true
        case .gatewayAuthRequired(let url):
            Task { await fleet.launchGatewayAuth(for: profile, url: url) }
        default:
            Task { await fleet.connectServer(profile) }
        }
    }

    private func problemDotColor(_ status: ServerConnectionStatus?) -> Color {
        switch status {
        case .error: return .red
        default: return .orange
        }
    }

    private func problemActionLabel(_ status: ServerConnectionStatus?) -> String {
        switch status {
        case .setupRequired: return "设置密码"
        case .serverUpgradeRequired: return "升级服务端"
        case .authRequired: return "登录"
        case .gatewayAuthRequired: return "网关登录"
        case .error: return "重试"
        default: return "重连"
        }
    }

    // MARK: 2. Functional Navigation (Matches Web `sidebar-nav.js`)

    private var commands: [SidebarNavItemDTO] {
        let saved = preferenceProfile.flatMap { fleet.sidebarNavByServer[$0.id] } ?? []
        return SidebarLayoutHelper.navigation(saved).filter { item in
            item.id != "remote" || !remoteTargets.isEmpty
        }
    }

    private var remoteTargets: [ServerProfile] {
        visibleProfiles.filter { profile in
            guard let access = fleet.sidebarRemoteByServer[profile.id] else { return true }
            return access.terminal?.allowed == true || access.desktop?.allowed == true
        }
    }

    private var functionalNavSection: some View {
        let items = commands
        return VStack(spacing: 4) {
            ForEach(items.filter { $0.visible != false }) { item in
                commandRow(item)
            }
            SidebarNavRow(icon: "ellipsis", title: "更多") { moreMenu.toggle() }
                .popover(isPresented: $moreMenu, arrowEdge: .trailing) {
                    VStack(alignment: .leading, spacing: 2) {
                        ForEach(items.filter { $0.visible == false }) { item in
                            commandRow(item)
                        }
                        if let profile = preferenceProfile {
                            SidebarNavRow(icon: "pencil", title: "编辑侧边栏") {
                                moreMenu = false
                                editorProfile = profile
                            }
                        }
                        Divider()
                        SidebarNavRow(icon: "slider.horizontal.3", title: "管理中心", disabled: activeServerId == nil) {
                            moreMenu = false
                            fleet.showAdminCenterSheet = true
                        }
                        SidebarNavRow(icon: "bolt.circle", title: "快速提问", disabled: activeServerId == nil) {
                            moreMenu = false
                            fleet.openQuickAsk()
                        }
                        SidebarNavRow(icon: "cpu", title: "新建 Bot…", disabled: activeServerId == nil) {
                            moreMenu = false
                            fleet.showCreateBotSheet = true
                        }
                        SidebarNavRow(icon: "bubble.left.and.bubble.right", title: "新建群组…", disabled: activeServerId == nil) {
                            moreMenu = false
                            fleet.showCreateChannelSheet = true
                        }
                        if fleet.profiles.count < 2 {
                            Divider()
                            serverActions
                        }
                    }
                    .padding(6).frame(width: 210)
                }
        }
    }

    @ViewBuilder private func commandRow(_ item: SidebarNavItemDTO) -> some View {
        if let command = SidebarCommand(rawValue: item.id) {
            if command == .remote {
                SidebarNavRow(icon: command.icon, title: command.label) { remoteMenu.toggle() }
                    .popover(isPresented: $remoteMenu, arrowEdge: .trailing) {
                        VStack(alignment: .leading, spacing: 3) {
                            ForEach(remoteTargets) { profile in
                                let access = fleet.sidebarRemoteByServer[profile.id]
                                if isAllServerMode {
                                    Text(profile.name).font(.caption).foregroundStyle(.secondary).padding(.horizontal, 10)
                                }
                                if access?.terminal?.allowed != false {
                                    SidebarNavRow(icon: "terminal", title: "交互式终端") {
                                        remoteMenu = false
                                        moreMenu = false
                                        onOpenTerminal(profile.id)
                                    }
                                }
                                if access?.desktop?.allowed != false {
                                    SidebarNavRow(icon: "display", title: "远程桌面") {
                                        remoteMenu = false
                                        moreMenu = false
                                        onOpenDesktop(profile.id)
                                    }
                                }
                            }
                        }.padding(6).frame(width: 190)
                    }
            } else {
                SidebarNavRow(icon: command.icon, title: command.label,
                              disabled: activeServerId == nil && [.tasks, .library, .memos].contains(command)) {
                    moreMenu = false
                    switch command {
                    case .new: fleet.openNewConversation()
                    case .search: fleet.showCommandPalette = true
                    case .tasks: onOpenTasks()
                    case .library: fleet.showLibrarySheet = true
                    case .memos: onOpenMemos()
                    case .settings: openSettings()
                    case .remote: break
                    }
                }
            }
        }
    }

    // MARK: 3. Bot & Channel Section (Unified, Real Avatars, Ordered by `botItemOrder`)

    @ViewBuilder
    private var botsAndChannelsSection: some View {
        let profiles = SidebarLayoutHelper.ordered(visibleProfiles, by: fleet.localSidebarOrders["botServers"], key: \.id)
        let serverBuckets: [(profile: ServerProfile, items: [UnifiedBotOrChannel])] = profiles.compactMap { profile in
            let bots = fleet.botsByServer[profile.id] ?? []
            let channels = fleet.channelsByServer[profile.id] ?? []
            let order = (isAllServerMode ? fleet.localSidebarOrders["bots:" + profile.id] : nil) ?? fleet.botItemOrderByServer[profile.id] ?? []
            let merged = SidebarLayoutHelper.mergeBotsAndChannels(
                serverProfileId: profile.id,
                bots: bots,
                channels: channels,
                order: order
            )
            if merged.isEmpty && visibleProfiles.count > 1 { return nil }
            return (profile, merged)
        }

        ForEach(serverBuckets, id: \.profile.id) { bucket in
            let id = bucket.profile.id
            let foldKey = "bots::\(id)"
            let folded = foldedSections.contains(foldKey)
            SidebarSectionHeader(
                title: "Bot", serverBadge: isAllServerMode ? bucket.profile.name : nil,
                folded: folded, foldedStatus: folded ? rollupBotAndChannelStatus(bucket.items) : .idle,
                onToggle: { toggleFold(foldKey) },
                trailingContent: {
                    Menu {
                        Button("新建 Bot") {
                            fleet.sidebarCreationServerId = id
                            fleet.showCreateBotSheet = true
                        }
                        Button("新建群组") {
                            fleet.sidebarCreationServerId = id
                            fleet.showCreateChannelSheet = true
                        }
                    } label: {
                        Image(systemName: "plus").frame(width: 24, height: 24)
                    }
                    .menuStyle(.borderlessButton)
                    .menuIndicator(.hidden)
                    .fixedSize()
                    .help("新建 Bot 或群组")
                }
            )
            .modifier(groupReorder("bots", profile: bucket.profile, servers: serverBuckets.map { $0.profile.id }))
            if !folded {
                let ids = bucket.items.map(\.orderKey)
                ForEach(bucket.items) { item in
                    botOrChannelRow(item)
                        .modifier(reorder(profile: bucket.profile, category: "bots", id: item.orderKey,
                                          ids: ids))
                }
            }
        }
    }

    private func groupReorder(_ id: String, profile: ServerProfile?, servers: [String] = []) -> SidebarReorder {
        if isAllServerMode && !servers.isEmpty {
            return localReorder(id == "bots" ? "botServers" : "projectServers", id: profile?.id ?? "", ids: servers)
        }
        return reorder(profile: profile, category: "groups", id: id, ids: isAllServerMode ? [] : groupOrder)
    }

    private func localReorder(_ scope: String, id: String, ids: [String]) -> SidebarReorder {
        SidebarReorder(drag: drag, scope: scope, id: id, ids: ids) { from, to, after in
            let saved = fleet.localSidebarOrders[scope] ?? []
            if let next = SidebarLayoutHelper.movedOrder(ids, saved: saved, from: from, to: to, after: after) {
                fleet.localSidebarOrders[scope] = next
            }
        }
    }

    private func reorder(profile: ServerProfile?, category: String, id: String, ids: [String]) -> SidebarReorder {
        let server = profile?.id ?? ""
        let scope = category + ":" + server
        if isAllServerMode { return localReorder(scope, id: id, ids: ids) }
        return SidebarReorder(drag: drag, scope: scope, id: id, ids: ids) { from, to, after in
            let bots = category == "bots"
            let saved = (bots ? fleet.botItemOrderByServer[server] : fleet.dirOrderByServer[server]) ?? []
            if let next = SidebarLayoutHelper.movedOrder(ids, saved: saved, from: from, to: to, after: after) {
                fleet.saveSidebarOrder(next, for: server, botItems: bots)
            }
        }
    }

    private func entryKey(_ bot: BotSummary, server: String) -> String? {
        let keys = Set(bot.allConvKeys)
        let conversations = fleet.conversations.filter { $0.serverProfileId == server && keys.contains($0.key) }
        let pending = (fleet.pendingInteractionsByServer[server] ?? []).filter { $0.settled == nil }
        return SidebarLayoutHelper.entryKey(
            bot: bot, current: isBotSelected(serverProfileId: server, bot: bot) ? fleet.activeConversation?.key : nil,
            conversations: Dictionary(uniqueKeysWithValues: conversations.map { ($0.key, $0) }),
            pending: Set(pending.map(\.convKey))
        )
    }

    @ViewBuilder
    private func botOrChannelRow(_ item: UnifiedBotOrChannel) -> some View {
        switch item {
        case .bot(let serverProfileId, let bot):
            let active = isBotSelected(serverProfileId: serverProfileId, bot: bot)
            let status = statusForBot(serverProfileId: serverProfileId, bot: bot)
            SidebarSelectableRow(selected: active) {
                if let key = entryKey(bot, server: serverProfileId) {
                    Task { await fleet.openConversation(serverProfileId: serverProfileId, convKey: key) }
                }
            } content: {
                HStack(spacing: 8) {
                    BotAvatarView(bot: bot, size: 18)
                    SidebarTitle(title: bot.name, detail: bot.description)
                    Spacer(minLength: 4)
                    if !active, let key = bot.primaryConvKey, !(fleet.draftTextByConv["\(serverProfileId)::\(key)"] ?? "").isEmpty {
                        Image(systemName: "pencil").foregroundStyle(SidebarPalette.soft).help("有草稿")
                    }
                    if bot.unavailable != nil {
                        Text("不可用")
                            .font(.system(size: 10))
                            .padding(.horizontal, 5)
                            .padding(.vertical, 1)
                            .background(Capsule().fill(Color.orange.opacity(0.16)))
                            .foregroundStyle(.orange)
                    }
                    SidebarExpertMark(fleet: fleet, server: serverProfileId, expert: bot.expert,
                                      engine: bot.engine ?? bot.agent, status: status)
                }
            }
            .help([bot.name, bot.description].compactMap { $0 }.joined(separator: "\n"))
            .contextMenu {
                if let key = entryKey(bot, server: serverProfileId) {
                    Button("在独立新窗口打开") {
                        Task { await fleet.openConversation(serverProfileId: serverProfileId, convKey: key) }
                        openWindow(
                            id: "detached-workspace",
                            value: DetachedWindowTarget(kind: "conversation", serverProfileId: serverProfileId, targetId: key)
                        )
                    }
                }
                if let key = entryKey(bot, server: serverProfileId) {
                    Button("Bot 设置", systemImage: "gearshape") {
                        fleet.showWorkspace(.init(server: serverProfileId, kind: .bot, id: bot.id, convKey: key))
                    }
                }
                if let threads = bot.threads, !threads.isEmpty {
                    Menu("并行会话窗口 (\(threads.count))") {
                        if let primary = bot.primaryConvKey {
                            Button("主会话") {
                                Task { await fleet.openConversation(serverProfileId: serverProfileId, convKey: primary) }
                            }
                        }
                        ForEach(threads) { thread in
                            Button(thread.title?.isEmpty == false ? thread.title! : thread.key) {
                                Task { await fleet.openConversation(serverProfileId: serverProfileId, convKey: thread.key) }
                            }
                        }
                    }
                }
            }

        case .channel(let serverProfileId, let ch):
            let active = fleet.activeTab == .channel(serverProfileId: serverProfileId, channelId: ch.id)
            let status = statusForChannel(serverProfileId: serverProfileId, channel: ch, isActive: active)
            SidebarSelectableRow(selected: active, members: ch.bots ?? []) {
                Task { await fleet.openChannel(serverProfileId: serverProfileId, channelId: ch.id) }
            } content: {
                HStack(spacing: 8) {
                    ChannelBadgeView(channel: ch, size: 18)
                    SidebarTitle(title: ch.displayTitle, detail: ch.displaySubtitle)
                    Spacer(minLength: 4)
                    let topic = fleet.channelTopicIdByKey["\(serverProfileId)::ch::\(ch.id)"]
                    let bucket = fleet.channelMessageBucketKey(serverProfileId: serverProfileId, channelId: ch.id, topicId: topic)
                    if !active && !(fleet.draftTextByChannelBucket[bucket] ?? "").isEmpty {
                        Image(systemName: "pencil").foregroundStyle(SidebarPalette.soft).help("有草稿")
                    }
                    SidebarStatusIndicator(status: status, channel: true)
                }
            }
            .help([ch.displayTitle, ch.displaySubtitle].compactMap { $0 }.joined(separator: " · "))
            .contextMenu {
                Button("在独立新窗口打开") {
                    Task { await fleet.openChannel(serverProfileId: serverProfileId, channelId: ch.id) }
                    openWindow(
                        id: "detached-workspace",
                        value: DetachedWindowTarget(kind: "channel", serverProfileId: serverProfileId, targetId: ch.id)
                    )
                }
                Divider()
                let subject = WorkspaceSubject(server: serverProfileId, kind: .channel, id: ch.id)
                Button("群组设置", systemImage: "gearshape") { fleet.showWorkspace(subject) }
                Button("开启新对话（插入分隔线）") { fleet.startWorkspaceSession(subject) }
                Button("压缩群组上下文") { fleet.startWorkspaceSession(subject, compact: true) }
            }
        }
    }

    // MARK: 4. Recent Conversations Section (Non-Bot Web Only, Matches Web `recent`)

    @ViewBuilder
    private var recentConversationsSection: some View {
        let scope = "recent:" + (isAllServerMode ? "*" : preferenceProfile?.id ?? "")
        let allWebConvs = SidebarLayoutHelper.ordered(fleet.webConversations(), by: fleet.localSidebarOrders[scope], key: \.id)
        let active = allWebConvs.filter { convStatus($0) != .idle }
        let filteredWebConvs = isAllServerMode && onlyActiveRecent ? active : allWebConvs
        let foldKey = "recent"
        let folded = foldedSections.contains(foldKey)
        let foldedStatus = folded ? rollupConvStatus(allWebConvs) : .idle
        let defaultCap = isAllServerMode ? 10 : 5
        let effectiveCap = max(defaultCap, recentLimit)

        SidebarSectionHeader(
            title: "最近",
            serverBadge: nil,
            folded: folded,
            foldedStatus: foldedStatus,
            onToggle: { toggleFold(foldKey) },
            showAction: true,
            trailingContent: {
                if isAllServerMode && (!active.isEmpty || onlyActiveRecent) {
                    Button {
                        onlyActiveRecent.toggle()
                        if onlyActiveRecent { foldedSections.remove(foldKey) }
                    } label: {
                        HStack(spacing: 4) {
                            Circle().fill(onlyActiveRecent ? SidebarPalette.background : SidebarPalette.accent)
                                .frame(width: 6, height: 6)
                            Text("\(active.count)").font(.system(size: 11))
                        }
                        .padding(.horizontal, 7).frame(height: 22)
                        .foregroundStyle(onlyActiveRecent ? SidebarPalette.background : SidebarPalette.soft)
                        .background(Capsule().fill(onlyActiveRecent ? SidebarPalette.text : SidebarPalette.background))
                        .overlay(Capsule().stroke(SidebarPalette.border))
                    }
                    .buttonStyle(.plain)
                    .help(onlyActiveRecent ? "显示全部最近会话" : "仅看待处理、运行中或未读")
                }
            }
        )
        .modifier(groupReorder("recent", profile: preferenceProfile))

        if !folded {
            if filteredWebConvs.isEmpty {
                Text(onlyActiveRecent ? "暂无活跃会话" : "还没有会话")
                    .font(.system(size: 12))
                    .foregroundStyle(.tertiary)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 4)
            } else {
                let visible = filteredWebConvs.prefix(effectiveCap)
                let ids = visible.map(\.id)
                ForEach(visible) { conv in
                    conversationItemRow(conv, scope: scope, showServerTag: isAllServerMode, showForkMark: conv.forkOf != nil)
                        .modifier(localReorder(scope, id: conv.id, ids: ids))
                }
                if filteredWebConvs.count > effectiveCap {
                    Button {
                        recentLimit = effectiveCap + 10
                    } label: {
                        Text("展开显示")
                            .font(.system(size: 12))
                            .foregroundStyle(.secondary)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 4)
                    }
                    .buttonStyle(.plain)
                } else if recentLimit > defaultCap && filteredWebConvs.count > defaultCap {
                    Button {
                        recentLimit = defaultCap
                    } label: {
                        Text("收起")
                            .font(.system(size: 12))
                            .foregroundStyle(.secondary)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 4)
                    }
                    .buttonStyle(.plain)
                }
            }
        }
    }

    // MARK: 5. Projects Section (Collapsible Folder Tree + Hover `+` + Fork Trees)

    @ViewBuilder
    private var projectsSection: some View {
        let profiles = SidebarLayoutHelper.ordered(visibleProfiles, by: fleet.localSidebarOrders["projectServers"], key: \.id)
        let serverDirBuckets: [(profile: ServerProfile, dirs: [String], byDir: [String: [ConversationSummary]])] = profiles.compactMap { profile in
            let webConvs = fleet.webConversations(serverProfileId: profile.id)
            let byDir = Dictionary(grouping: webConvs) { $0.effectiveProjectDir ?? "" }.filter { !$0.key.isEmpty }
            let dirs = SidebarLayoutHelper.orderedProjectDirs(
                convs: webConvs,
                sidebarDirs: fleet.sidebarDirsByServer[profile.id] ?? [],
                dirOrder: (isAllServerMode ? fleet.localSidebarOrders["directories:" + profile.id] : nil) ?? fleet.dirOrderByServer[profile.id] ?? []
            )
            guard !dirs.isEmpty else { return nil }
            return (profile, dirs, byDir)
        }

        ForEach(serverDirBuckets, id: \.profile.id) { bucket in
            let foldKey = "projects::\(bucket.profile.id)"
            let folded = foldedSections.contains(foldKey)
            SidebarSectionHeader(
                title: "项目", serverBadge: isAllServerMode ? bucket.profile.name : nil,
                folded: folded, foldedStatus: folded ? rollupConvStatus(bucket.byDir.values.flatMap { $0 }) : .idle,
                onToggle: { toggleFold(foldKey) }
            )
            .modifier(groupReorder("projects", profile: bucket.profile, servers: serverDirBuckets.map { $0.profile.id }))
            if !folded {
                projectFolderList(profile: bucket.profile, dirs: bucket.dirs, byDir: bucket.byDir)
            }
        }
    }

    @ViewBuilder
    private func projectFolderList(
        profile: ServerProfile,
        dirs: [String],
        byDir: [String: [ConversationSummary]]
    ) -> some View {
        ForEach(dirs, id: \.self) { dir in
            let dirKey = "\(profile.id)::\(dir)"
            let expanded = openProjectDirs.contains(dirKey)
            let convs = byDir[dir] ?? []
            let folderStatus = expanded ? .idle : rollupConvStatus(convs)

            ProjectFolderRowView(
                folderName: SidebarLayoutHelper.folderDisplayName(dir),
                fullPath: dir,
                expanded: expanded,
                status: folderStatus,
                onToggle: {
                    if expanded {
                        openProjectDirs.remove(dirKey)
                    } else {
                        openProjectDirs.insert(dirKey)
                    }
                },
                onCreateNew: {
                    fleet.openNewConversation(serverProfileId: profile.id, cwd: dir)
                }
            )
            .modifier(reorder(profile: profile, category: "directories", id: dir, ids: dirs))
            .task(id: expanded && fleet.statuses[profile.id]?.isConnected == true) {
                if expanded && !fleet.loadedProjectDirs.contains(dirKey) {
                    await fleet.loadProjectDirectoryPage(serverProfileId: profile.id, dir: dir)
                }
            }

            if expanded {
                let forest = SidebarLayoutHelper.buildForkForest(convs)
                let pageSize = isAllServerMode ? 8 : 5
                let cap = dirLimits[dirKey] ?? pageSize
                if forest.isEmpty && fleet.loadingProjectDirs.contains(dirKey) {
                    HStack(spacing: 6) {
                        ProgressView().controlSize(.mini)
                        Text("加载中…").font(.system(size: 11.5)).foregroundStyle(.secondary)
                    }
                    .padding(.leading, 28)
                    .padding(.vertical, 3)
                } else {
                    forkRows(forest, scope: "project:" + dirKey, limit: cap, depth: 0)
                        .padding(.leading, 26)
                    if forest.count > cap {
                        Button {
                            dirLimits[dirKey] = cap + 10
                            Task { await fleet.loadProjectDirectoryPage(serverProfileId: profile.id, dir: dir, limit: cap + 15) }
                        } label: {
                            Text("展开显示")
                                .font(.system(size: 11.5))
                                .foregroundStyle(.secondary)
                                .padding(.leading, 28)
                                .padding(.vertical, 3)
                        }
                        .buttonStyle(.plain)
                    } else if cap > pageSize && forest.count > pageSize {
                        Button {
                            dirLimits[dirKey] = pageSize
                        } label: {
                            Text("收起")
                                .font(.system(size: 11.5))
                                .foregroundStyle(.secondary)
                                .padding(.leading, 28)
                                .padding(.vertical, 3)
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
        }
    }

    private func forkRows(_ nodes: [ForkTreeNode], scope: String, limit: Int, depth: Int) -> AnyView {
        let rows = SidebarLayoutHelper.ordered(nodes, by: fleet.localSidebarOrders[scope], key: \.id).prefix(limit)
        let ids = rows.map(\.id)
        return AnyView(
            ForEach(rows) { node in
                conversationItemRow(
                    node.conv, scope: scope,
                    showServerTag: false,
                    showForkMark: depth > 0 || node.conv.worktreeBranch != nil
                )
                .modifier(localReorder(scope, id: node.id, ids: ids))
                if !node.children.isEmpty {
                    VStack(alignment: .leading, spacing: 1) {
                        forkRows(node.children, scope: "fork:" + node.id, limit: node.children.count, depth: depth + 1)
                    }
                    .padding(.leading, 12)
                    .overlay(alignment: .leading) {
                        Rectangle()
                            .fill(Color.primary.opacity(0.1))
                            .frame(width: 1)
                            .padding(.leading, 5)
                            .padding(.vertical, 4)
                    }
                }
            }
        )
    }

    // MARK: 6. IM Section (Only When Feishu / Weixin Present)

    private struct IMEntry: Identifiable {
        let server: ServerProfile
        let orderKey: String
        let title: String
        let conversations: [ConversationSummary]
        var id: String { server.id + "::" + orderKey }
    }

    private var imEntries: [IMEntry] {
        var entries: [IMEntry] = []
        for server in visibleProfiles {
            let chats = fleet.conversations.filter { $0.serverProfileId == server.id }
            for bot in fleet.feishuBotsByServer[server.id] ?? [] {
                let matches = chats.filter { $0.channel == "feishu" && $0.channelId == bot.id }
                if bot.enabled == false && matches.isEmpty { continue }
                entries.append(IMEntry(server: server, orderKey: "feishu:\(bot.id)", title: bot.name,
                                       conversations: matches.sorted { $0.updatedAt > $1.updatedAt }))
            }
            let groups = Dictionary(grouping: chats.filter { $0.channel == "weixin" }, by: { $0.channelId ?? "" })
            for (user, messages) in groups {
                entries.append(IMEntry(server: server, orderKey: "weixin:weixin:\(user)", title: "微信",
                                       conversations: messages.sorted { $0.updatedAt > $1.updatedAt }))
            }
        }
        let saved = isAllServerMode ? fleet.localSidebarOrders["allIM"] : preferenceProfile.flatMap { fleet.dirOrderByServer[$0.id] }
        entries.sort { ($0.conversations.first?.updatedAt ?? 0) > ($1.conversations.first?.updatedAt ?? 0) }
        return SidebarLayoutHelper.ordered(entries, by: saved) { isAllServerMode ? $0.id : $0.orderKey }
    }

    @ViewBuilder private var imSection: some View {
        let entries = imEntries
        if !entries.isEmpty {
            let folded = foldedSections.contains("im")
            SidebarSectionHeader(title: "IM", serverBadge: nil, folded: folded,
                                 foldedStatus: folded ? rollupConvStatus(entries.flatMap(\.conversations)) : .idle,
                                 onToggle: { toggleFold("im") })
                .modifier(groupReorder("im", profile: preferenceProfile))
            if !folded {
                let ids = entries.map { isAllServerMode ? $0.id : $0.orderKey }
                ForEach(entries) { entry in
                    imRow(entry)
                        .modifier(isAllServerMode ? localReorder("allIM", id: entry.id, ids: ids)
                                  : reorder(profile: entry.server, category: "im", id: entry.orderKey, ids: ids))
                }
            }
        }
    }

    private func imRow(_ entry: IMEntry) -> some View {
        let server = entry.server.id
        let chats = entry.conversations
        let current = chats.first { fleet.activeTab == .conversation(serverProfileId: server, convKey: $0.key) }
        let feishu = entry.orderKey.hasPrefix("feishu:")
        return SidebarSelectableRow(selected: current != nil) {
            let pending = chats.first { fleet.hasPendingInteraction(serverProfileId: server, convKey: $0.key) }
            if let target = current ?? pending ?? chats.first(where: \.busy) ?? chats.first {
                Task { await fleet.openConversation(serverProfileId: server, convKey: target.key) }
            }
        } content: {
            HStack(spacing: 8) {
                SidebarTitle(title: entry.title)
                if isAllServerMode { SidebarServerTag(name: entry.server.name) }
                Spacer(minLength: 0)
                SidebarStatusIndicator(status: rollupConvStatus(chats))
                (feishu ? MessageGlyph.feishu : .weixin).image(16).help(feishu ? "飞书" : "微信")
            }
        }.disabled(chats.isEmpty)
    }

    // MARK: - Conversation Row & Status Computation

    private func conversationItemRow(
        _ conv: ConversationSummary,
        scope: String,
        showServerTag: Bool,
        showForkMark: Bool
    ) -> some View {
        let selected = fleet.activeTab == .conversation(serverProfileId: conv.serverProfileId, convKey: conv.key)
        let status = convStatus(conv)
        let serverName = showServerTag
            ? fleet.profiles.first(where: { $0.id == conv.serverProfileId })?.name
            : nil

        return SidebarSelectableRow(selected: selected) {
            Task { await fleet.openConversation(serverProfileId: conv.serverProfileId, convKey: conv.key) }
        } content: {
            HStack(spacing: 6) {
                if showForkMark {
                    Image(systemName: "arrow.triangle.branch")
                        .font(.system(size: 10))
                        .foregroundStyle(.tertiary)
                }
                SidebarTitle(title: conv.title.isEmpty ? "新对话" : conv.title)
                Spacer(minLength: 4)
                if let serverName { SidebarServerTag(name: serverName) }
                if !selected && (!(fleet.draftTextByConv[conv.id] ?? "").isEmpty || !(fleet.stagedUploadsByConv[conv.id] ?? []).isEmpty) {
                    Image(systemName: "pencil").font(.system(size: 12)).foregroundStyle(SidebarPalette.soft).help("有草稿")
                }
                SidebarExpertMark(fleet: fleet, server: conv.serverProfileId, expert: fleet.sessionInfo[conv.id]?.expert,
                                  engine: conv.agent, status: status, scheduled: conv.taskId != nil)
            }
        }
        .help(conv.title)
        .contextMenu {
            Button("在独立新窗口打开") {
                Task { await fleet.openConversation(serverProfileId: conv.serverProfileId, convKey: conv.key) }
                openWindow(
                    id: "detached-workspace",
                    value: DetachedWindowTarget(kind: "conversation", serverProfileId: conv.serverProfileId, targetId: conv.key)
                )
            }
            Divider()
            if fleet.localSidebarOrders[scope] != nil {
                Button("恢复按时间排序") { fleet.localSidebarOrders[scope] = nil }
            }
            Button("重命名…") {
                renamingConv = conv
                renameText = conv.title
            }
            Button("分叉为新会话") {
                Task { await fleet.forkConversation(conv) }
            }
            if let cwd = conv.effectiveProjectDir {
                Button("复制项目路径") {
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(cwd, forType: .string)
                }
            }
            if conv.busy {
                Button("停止执行") {
                    Task { await fleet.stopConversation(conv) }
                }
            }
            Divider()
            Button("删除会话", role: .destructive) {
                Task { await fleet.deleteConversation(conv) }
            }
        }
    }

    private func toggleFold(_ key: String) {
        if foldedSections.contains(key) {
            foldedSections.remove(key)
        } else {
            foldedSections.insert(key)
        }
    }

    private func isBotSelected(serverProfileId: String, bot: BotSummary) -> Bool {
        guard case .conversation(let srv, let key) = fleet.activeTab, srv == serverProfileId else { return false }
        return bot.allConvKeys.contains(key)
    }

    private func convStatus(_ conv: ConversationSummary) -> SidebarItemStatus {
        if fleet.hasPendingInteraction(serverProfileId: conv.serverProfileId, convKey: conv.key) {
            return .pending(1)
        }
        if conv.busy { return .busy }
        if fleet.activeTab != .conversation(serverProfileId: conv.serverProfileId, convKey: conv.key), fleet.hasUnreadConversation(conv) { return .unread(max(1, conv.unreadCount)) }
        return .idle
    }

    private func statusForBot(serverProfileId: String, bot: BotSummary) -> SidebarItemStatus {
        let pendingCount = (bot.pending ?? 0) + (bot.openRequestCount ?? 0)
        if pendingCount > 0 { return .pending(pendingCount) }
        if bot.threads?.contains(where: { ($0.pending ?? 0) > 0 }) == true { return .pending(1) }
        if bot.allConvKeys.contains(where: { fleet.hasPendingInteraction(serverProfileId: serverProfileId, convKey: $0) }) {
            return .pending(1)
        }
        if bot.busy == true || (bot.threads?.contains(where: { $0.busy == true }) == true) {
            return .busy
        }
        if isBotSelected(serverProfileId: serverProfileId, bot: bot) { return .idle }
        if bot.threads?.contains(where: { $0.unread == true }) == true {
            return .unread(1)
        }
        if let primary = bot.primaryConvKey,
           let conv = fleet.conversations.first(where: { $0.serverProfileId == serverProfileId && $0.key == primary }),
           fleet.hasUnreadConversation(conv) {
            return .unread(1)
        }
        return .idle
    }

    private func statusForChannel(serverProfileId: String, channel: ChannelSummary, isActive: Bool) -> SidebarItemStatus {
        if let pending = channel.pendingCount, pending > 0 {
            return .pending(pending)
        }
        if !fleet.pendingInteractionsForChannel(serverProfileId: serverProfileId, channelId: channel.id).isEmpty {
            return .pending(fleet.pendingInteractionsForChannel(serverProfileId: serverProfileId, channelId: channel.id).count)
        }
        if channel.busy == true { return .busy }
        if !isActive, let unread = channel.unreadCount, unread > 0 {
            return .unread(unread)
        }
        return .idle
    }

    private func rollupBotAndChannelStatus(_ items: [UnifiedBotOrChannel]) -> SidebarItemStatus {
        var totalPending = 0
        var anyBusy = false
        var totalUnread = 0
        for item in items {
            let st: SidebarItemStatus
            switch item {
            case .bot(let srv, let b): st = statusForBot(serverProfileId: srv, bot: b)
            case .channel(let srv, let ch): st = statusForChannel(serverProfileId: srv, channel: ch, isActive: false)
            }
            switch st {
            case .pending(let n): totalPending += n
            case .busy: anyBusy = true
            case .unread(let n): totalUnread += n
            case .idle: break
            }
        }
        if totalPending > 0 { return .pending(totalPending) }
        if anyBusy { return .busy }
        if totalUnread > 0 { return .unread(totalUnread) }
        return .idle
    }

    private func rollupConvStatus(_ convs: [ConversationSummary]) -> SidebarItemStatus {
        var pending = 0
        var busy = false
        var unread = 0
        for c in convs {
            switch convStatus(c) {
            case .pending(let n): pending += n
            case .busy: busy = true
            case .unread(let n): unread += n
            case .idle: break
            }
        }
        if pending > 0 { return .pending(pending) }
        if busy { return .busy }
        if unread > 0 { return .unread(unread) }
        return .idle
    }
}

// MARK: - Subcomponents

private struct SidebarNavRow: View {
    let icon: String
    let title: String
    var disabled = false
    var isSwitcher = false
    let action: () -> Void
    @ViewState private var hovered = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 8) {
                if !icon.isEmpty {
                    Image(systemName: icon).font(.system(size: 14)).frame(width: 16)
                }
                Text(title).font(.system(size: isSwitcher ? 15 : 14, weight: isSwitcher ? .semibold : .regular))
                    .lineLimit(1)
                if isSwitcher {
                    Image(systemName: "chevron.down").font(.system(size: 10, weight: .medium))
                        .foregroundStyle(SidebarPalette.soft)
                }
                Spacer(minLength: 0)
            }
            .frame(height: 32)
            .padding(.horizontal, 10)
            .background(hovered ? SidebarPalette.hover : .clear, in: RoundedRectangle(cornerRadius: 8))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(disabled)
        .onHover { hovered = $0 }
    }
}

private struct SidebarServerTag: View {
    let name: String
    var body: some View {
        Text(name)
            .font(.system(size: 11))
            .foregroundStyle(SidebarPalette.faint)
            .lineLimit(1)
            .frame(maxWidth: 72, alignment: .leading)
            .fixedSize()
    }
}

private struct SidebarSectionHeader<Trailing: View>: View {
    let title: String
    let serverBadge: String?
    let folded: Bool
    let foldedStatus: SidebarItemStatus
    let onToggle: () -> Void
    var showAction = false
    @ViewBuilder var trailingContent: () -> Trailing

    init(title: String, serverBadge: String?, folded: Bool, foldedStatus: SidebarItemStatus,
         onToggle: @escaping () -> Void, showAction: Bool = false,
         @ViewBuilder trailingContent: @escaping () -> Trailing = { EmptyView() }) {
        self.title = title
        self.serverBadge = serverBadge
        self.folded = folded
        self.foldedStatus = foldedStatus
        self.onToggle = onToggle
        self.showAction = showAction
        self.trailingContent = trailingContent
    }
    @ViewState private var hovered = false

    var body: some View {
        HStack(spacing: 4) {
            Button(action: onToggle) {
                HStack(spacing: 7) {
                    Text(title).font(.system(size: 14))
                    if let serverBadge { SidebarServerTag(name: serverBadge) }
                    Image(systemName: "chevron.right")
                        .font(.system(size: 9, weight: .semibold))
                        .rotationEffect(.degrees(folded ? 0 : 90))
                        .animation(.easeOut(duration: 0.15), value: folded)
                        .foregroundStyle(SidebarPalette.faint)
                    Spacer(minLength: 0)
                    if folded { SidebarStatusIndicator(status: foldedStatus) }
                }
                .foregroundStyle(hovered ? SidebarPalette.text : SidebarPalette.soft)
                .padding(.leading, 10)
                .frame(height: 32)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityValue(folded ? "已折叠" : "已展开")
            if hovered || showAction { trailingContent() }
        }
        .padding(.trailing, 6)
        .background(hovered ? SidebarPalette.hover : .clear, in: RoundedRectangle(cornerRadius: 8))
        .onHover { hovered = $0 }
    }
}

struct ProjectFolderRowView: View {
    let folderName: String
    let fullPath: String
    let expanded: Bool
    let status: SidebarItemStatus
    let onToggle: () -> Void
    let onCreateNew: () -> Void
    @ViewState private var hovered = false

    var body: some View {
        HStack(spacing: 0) {
            Button(action: onToggle) {
                HStack(spacing: 8) {
                    (expanded ? MessageGlyph.folderOpen : .folder).image(18).accessibilityHidden(true)
                    Text(folderName).font(.system(size: 14)).lineLimit(1)
                    Spacer(minLength: 4)
                    if !expanded { SidebarStatusIndicator(status: status) }
                }
                .foregroundStyle(hovered ? SidebarPalette.text : SidebarPalette.soft)
                .frame(height: 32)
                .padding(.leading, 10)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .help(fullPath)
            if hovered {
                Button(action: onCreateNew) {
                    Image(systemName: "plus").frame(width: 28, height: 28).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help("在 \(folderName) 中新建会话")
            }
        }
        .padding(.trailing, hovered ? 4 : 10)
        .background(hovered ? SidebarPalette.hover : .clear, in: RoundedRectangle(cornerRadius: 8))
        .onHover { hovered = $0 }
    }
}

private enum SidebarHoverKey: EnvironmentKey {
    static let defaultValue = false
}

extension EnvironmentValues {
    var sidebarHovered: Bool {
        get { self[SidebarHoverKey.self] }
        set { self[SidebarHoverKey.self] = newValue }
    }
}

/// Only clipped titles need a mask or a scrolling timeline. Match Web's 45 pt/s and 700 ms pauses.
private struct SidebarTitle: View {
    let title: String
    var detail: String? = nil
    @Environment(\.sidebarHovered) private var hovered
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @ViewState private var started = Date()
    @ViewState private var width: CGFloat = 0

    private var label: some View {
        HStack(spacing: 6) {
            Text(title).font(.system(size: 14))
            if let detail, !detail.isEmpty {
                Text(detail).font(.system(size: 12)).foregroundStyle(SidebarPalette.faint)
            }
        }.lineLimit(1).fixedSize()
    }

    var body: some View {
        ViewThatFits(in: .horizontal) {
            label
            GeometryReader { geo in
                let distance = max(0, width - geo.size.width)
                let scrolling = hovered && !reduceMotion && distance > 2
                TimelineView(.animation(minimumInterval: 1 / 30, paused: !scrolling)) { context in
                    let run = TimeInterval(distance) / 45
                    let t = max(0, context.date.timeIntervalSince(started)).truncatingRemainder(dividingBy: 2 * (0.7 + run))
                    let x = min(run, max(0, min(t - 0.7, 2 * (run + 0.7) - t))) * 45
                    label
                        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
                        .offset(x: scrolling ? -CGFloat(x) : 0)
                        .frame(width: geo.size.width, height: geo.size.height, alignment: .leading)
                        .mask {
                            if scrolling { Rectangle() }
                            else {
                                LinearGradient(stops: [.init(color: .black, location: 0.8), .init(color: .clear, location: 1)],
                                               startPoint: .leading, endPoint: .trailing)
                            }
                        }
                }
            }
            .frame(height: 20)
            .onChange(of: hovered, initial: true) { _, _ in started = Date() }
        }
    }
}

private struct SidebarSelectableRow<Content: View>: View {
    let selected: Bool
    var members: [ChannelBotItem] = []
    let action: () -> Void
    @ViewBuilder let content: () -> Content
    @ViewState private var hovered = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 6) {
                content().environment(\.sidebarHovered, hovered)
                if hovered && !members.isEmpty { ChannelMemberStackView(bots: members) }
            }
            .frame(maxWidth: .infinity, minHeight: 32, alignment: .leading)
            .padding(.horizontal, 10)
            .background(selected || hovered ? SidebarPalette.hover : .clear, in: RoundedRectangle(cornerRadius: 8))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hovered = $0 }
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

struct SidebarExpertMark: View {
    @Environment(\.sidebarHovered) private var hovered
    let fleet: FleetStore
    let server: String
    let expert: BotExpertBadge?
    let engine: String?
    let status: SidebarItemStatus
    var scheduled = false

    var body: some View {
        if hovered {
            let agent = expert?.engine ?? engine ?? "claude"
            ExpertMark(fleet: fleet, server: server, expert: expert, agent: agent, size: 14)
                .help("专家：" + (expert?.name ?? fleet.agentsByServer[server]?.first { $0.id == agent }?.label ?? agent))
        } else if scheduled && status != .busy {
            Image(systemName: "clock").font(.system(size: 12)).foregroundStyle(SidebarPalette.faint).help("定时任务会话")
        }
        if !hovered || status != .busy { SidebarStatusIndicator(status: status) }
    }
}

private struct SidebarStatusIndicator: View {
    let status: SidebarItemStatus
    var channel = false

    var body: some View {
        switch status {
        case .idle: EmptyView()
        case .pending(let count):
            Circle().fill(Color(red: 0.96, green: 0.624, blue: 0)).frame(width: 8, height: 8)
                .help("\(count) 项待处理").accessibilityLabel("待处理")
        case .busy:
            ProgressView().controlSize(.mini).frame(width: 13, height: 13).help("进行中")
        case .unread(let count):
            if channel {
                Text(count > 99 ? "99+" : "\(count)")
                    .font(.system(size: 11, weight: .semibold))
                    .padding(.horizontal, 5).frame(minWidth: 18, minHeight: 18)
                    .background(SidebarPalette.accent, in: Capsule())
                    .foregroundStyle(ChatColor.background)
            } else {
                Circle().fill(SidebarPalette.faint).frame(width: 8, height: 8).help("有未读回复")
            }
        }
    }
}

struct SidebarAvatar: View {
    let source: String?
    let fallback: String
    let size: CGFloat

    var body: some View {
        Group {
            if let source, source.hasPrefix("data:image/"), let image = BotAvatarImageCache.image(for: source) {
                Image(nsImage: image).resizable().scaledToFill().frame(width: size, height: size).clipShape(Circle())
            } else {
                Text(fallback).font(.system(size: size < 18 ? 11 : size * 0.83, weight: fallback == "#" ? .semibold : .regular))
                    .lineLimit(1).foregroundStyle(SidebarPalette.soft)
            }
        }.frame(width: size, height: size).accessibilityHidden(true)
    }
}

private struct BotAvatarView: View {
    let bot: BotSummary
    let size: CGFloat
    var body: some View {
        SidebarAvatar(source: bot.avatar ?? bot.expert?.icon, fallback: bot.displayEmoji, size: size)
    }
}

struct ChannelBadgeView: View {
    let channel: ChannelSummary
    var size: CGFloat = 18
    var body: some View {
        SidebarAvatar(source: channel.avatar, fallback: channel.displayIcon, size: size)
    }
}

private struct ChannelMemberStackView: View {
    let bots: [ChannelBotItem]
    var body: some View {
        HStack(spacing: -6) {
            ForEach(bots.prefix(4)) { bot in
                let source = bot.avatar ?? bot.expert?.icon
                let fallback = source?.hasPrefix("data:image/") == false ? source : nil
                SidebarAvatar(source: source, fallback: fallback ?? String(bot.name.prefix(1)), size: 16)
                    .background(Color(nsColor: .controlBackgroundColor), in: Circle())
                    .overlay(Circle().stroke(SidebarPalette.hover, lineWidth: 1.5))
            }
            if bots.count > 4 {
                Text("+\(bots.count - 4)").font(.system(size: 9, weight: .medium))
                    .frame(width: 16, height: 16)
                    .background(Color(nsColor: .controlBackgroundColor), in: Circle())
            }
        }.help(bots.map(\.name).joined(separator: "、"))
    }
}
