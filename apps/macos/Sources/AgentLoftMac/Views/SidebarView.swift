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

private func hexColor(_ hex: String?) -> Color? {
    guard let hex else { return nil }
    let clean = hex.trimmingCharacters(in: CharacterSet.alphanumerics.inverted)
    guard clean.count == 6, let val = UInt64(clean, radix: 16) else { return nil }
    let r = Double((val >> 16) & 0xFF) / 255.0
    let g = Double((val >> 8) & 0xFF) / 255.0
    let b = Double(val & 0xFF) / 255.0
    return Color(red: r, green: g, blue: b)
}

// MARK: - Web-Faithful Native macOS Sidebar

struct WebFaithfulSidebarView: View {
    @Bindable var fleet: FleetStore
    let onOpenMemos: () -> Void
    let onOpenTasks: () -> Void
    let onOpenTerminal: () -> Void
    let onOpenDesktop: () -> Void

    @Environment(\.openWindow) private var openWindow

    @ViewState private var foldedSections: Set<String> = []
    @ViewState private var openProjectDirs: Set<String> = []
    @ViewState private var recentLimit: Int = 6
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
        fleet.profiles.filter { profile in
            switch fleet.statuses[profile.id] {
            case .connected, .probing, .connecting, .none: return false
            default: return true
            }
        }
    }

    private var activeServerId: String? {
        fleet.selectedServerFilterId ?? fleet.activeTab?.serverProfileId ?? fleet.profiles.first?.id
    }

    var body: some View {
        VStack(spacing: 0) {
            serverSwitcherHeader
                .padding(.horizontal, 10)
                .padding(.top, 8)
                .padding(.bottom, 4)

            if !problemProfiles.isEmpty {
                serverAttentionStrip
                    .padding(.horizontal, 10)
                    .padding(.bottom, 6)
            }

            functionalNavSection
                .padding(.horizontal, 8)
                .padding(.bottom, 6)

            Divider()
                .opacity(0.6)

            ScrollView {
                LazyVStack(alignment: .leading, spacing: 2) {
                    botsAndChannelsSection
                    recentConversationsSection
                    projectsSection
                    imSection
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 8)
            }

            sidebarBottomFooter
        }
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
        Menu {
            if fleet.profiles.count > 1 {
                Button {
                    fleet.selectedServerFilterId = nil
                } label: {
                    HStack {
                        Text("全部服务器（\(fleet.profiles.count)）")
                        if fleet.selectedServerFilterId == nil {
                            Image(systemName: "checkmark")
                        }
                    }
                }
                Divider()
            }

            ForEach(fleet.profiles) { profile in
                Button {
                    fleet.selectedServerFilterId = profile.id
                } label: {
                    HStack {
                        Text("\(profile.icon.isEmpty ? "🖥️" : profile.icon) \(profile.name)\(serverLatencySuffix(profile))")
                        if fleet.selectedServerFilterId == profile.id {
                            Image(systemName: "checkmark")
                        }
                    }
                }
            }

            Divider()

            Button("添加服务器…") {
                fleet.editingServerProfile = nil
                fleet.showAddServerSheet = true
            }
            if let plan = fleet.legacyImportPlan, plan.hasImportableServers {
                Button("从旧版桌面端导入 (\(plan.importableCandidates.count))…") {
                    fleet.showLegacyImportSheet = true
                }
            }
            Button("重新连接全部") {
                Task { await fleet.reconnectAll() }
            }
        } label: {
            HStack(spacing: 7) {
                if let selectedId = fleet.selectedServerFilterId,
                   let selected = fleet.profiles.first(where: { $0.id == selectedId }) {
                    Text(selected.icon.isEmpty ? "🖥️" : selected.icon)
                        .font(.system(size: 13))
                    Text(selected.name)
                        .font(.system(size: 13, weight: .semibold))
                        .lineLimit(1)
                    if let resolved = fleet.resolvedEndpoints[selected.id],
                       fleet.statuses[selected.id]?.isConnected == true {
                        Text(resolved.endpoint.kind.displayLabel)
                            .font(.system(size: 10, weight: .medium))
                            .foregroundStyle(.secondary)
                            .padding(.horizontal, 5)
                            .padding(.vertical, 1)
                            .background(Capsule().fill(Color.primary.opacity(0.06)))
                    }
                } else if fleet.profiles.count == 1, let single = fleet.profiles.first {
                    Text(single.icon.isEmpty ? "🖥️" : single.icon)
                        .font(.system(size: 13))
                    Text(single.name)
                        .font(.system(size: 13, weight: .semibold))
                        .lineLimit(1)
                } else {
                    Image(systemName: "square.stack.3d.up")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(.secondary)
                    Text("全部服务器")
                        .font(.system(size: 13, weight: .semibold))
                        .lineLimit(1)
                }
                Spacer()
                if !problemProfiles.isEmpty {
                    Circle()
                        .fill(Color.orange)
                        .frame(width: 6, height: 6)
                }
                Image(systemName: "chevron.up.chevron.down")
                    .font(.system(size: 10, weight: .medium))
                    .foregroundStyle(.tertiary)
            }
            .padding(.horizontal, 9)
            .padding(.vertical, 6)
            .background(RoundedRectangle(cornerRadius: 8).fill(Color.primary.opacity(0.05)))
        }
        .menuStyle(.borderlessButton)
        .menuIndicator(.hidden)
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
        VStack(spacing: 4) {
            ForEach(problemProfiles) { profile in
                Button {
                    handleProblemServerTap(profile)
                } label: {
                    HStack(spacing: 6) {
                        Circle()
                            .fill(problemDotColor(fleet.statuses[profile.id]))
                            .frame(width: 6, height: 6)
                        Text("\(profile.icon) \(profile.name)")
                            .font(.system(size: 11.5, weight: .medium))
                            .lineLimit(1)
                        Spacer()
                        Text(problemActionLabel(fleet.statuses[profile.id]))
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(.orange)
                    }
                    .padding(.horizontal, 8)
                    .padding(.vertical, 5)
                    .background(RoundedRectangle(cornerRadius: 7).fill(Color.orange.opacity(0.11)))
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

    private var functionalNavSection: some View {
        VStack(spacing: 1) {
            SidebarNavRow(icon: "plus", title: "新建", shortcut: "⌘N") {
                fleet.openNewConversation()
            }
            SidebarNavRow(icon: "magnifyingglass", title: "搜索", shortcut: "⌘K") {
                fleet.showCommandPalette = true
            }
            SidebarNavRow(icon: "clock", title: "定时任务", disabled: activeServerId == nil) {
                onOpenTasks()
            }
            SidebarNavRow(icon: "photo.on.rectangle.angled", title: "资料库", disabled: activeServerId == nil) {
                fleet.showLibrarySheet = true
            }
            SidebarNavRow(icon: "note.text", title: "备忘录", disabled: activeServerId == nil) {
                onOpenMemos()
            }
            Menu {
                Button {
                    onOpenTerminal()
                } label: {
                    Label("交互式终端", systemImage: "terminal")
                }
                Button {
                    onOpenDesktop()
                } label: {
                    Label("远程桌面", systemImage: "display")
                }
            } label: {
                SidebarNavRowLabel(icon: "desktopcomputer", title: "远程控制")
            }
            .menuStyle(.borderlessButton)
            .menuIndicator(.hidden)
            .disabled(activeServerId == nil)

            Menu {
                Button {
                    fleet.showAdminCenterSheet = true
                } label: {
                    Label("管理中心（Bots / Skills / MCP）", systemImage: "slider.horizontal.3")
                }
                .disabled(activeServerId == nil)

                Button {
                    fleet.openQuickAsk()
                } label: {
                    Label("快速提问 (⌘⇧Q)", systemImage: "bolt.circle")
                }
                .disabled(activeServerId == nil)

                Divider()

                Button {
                    fleet.showCreateBotSheet = true
                } label: {
                    Label("新建 Bot…", systemImage: "cpu")
                }
                Button {
                    fleet.showCreateChannelSheet = true
                } label: {
                    Label("新建群组…", systemImage: "bubble.left.and.bubble.right")
                }
            } label: {
                SidebarNavRowLabel(icon: "ellipsis", title: "更多")
            }
            .menuStyle(.borderlessButton)
            .menuIndicator(.hidden)
        }
    }

    // MARK: 3. Bot & Channel Section (Unified, Real Avatars, Ordered by `botItemOrder`)

    @ViewBuilder
    private var botsAndChannelsSection: some View {
        let serverBuckets: [(profile: ServerProfile, items: [UnifiedBotOrChannel])] = visibleProfiles.compactMap { profile in
            let bots = fleet.botsByServer[profile.id] ?? []
            let channels = fleet.channelsByServer[profile.id] ?? []
            let order = fleet.botItemOrderByServer[profile.id] ?? []
            let merged = SidebarLayoutHelper.mergeBotsAndChannels(
                serverProfileId: profile.id,
                bots: bots,
                channels: channels,
                order: order
            )
            if merged.isEmpty && visibleProfiles.count > 1 { return nil }
            return (profile, merged)
        }

        if serverBuckets.count <= 1 {
            let bucket = serverBuckets.first
            let items = bucket?.items ?? []
            let foldKey = "bots"
            let folded = foldedSections.contains(foldKey)
            let foldedStatus = folded ? rollupBotAndChannelStatus(items) : .idle

            SidebarSectionHeader(
                title: "Bot",
                serverBadge: nil,
                folded: folded,
                foldedStatus: foldedStatus,
                onToggle: { toggleFold(foldKey) },
                trailingContent: {
                    Menu {
                        Button("新建 Bot") { fleet.showCreateBotSheet = true }
                        Button("新建群组") { fleet.showCreateChannelSheet = true }
                    } label: {
                        Image(systemName: "plus")
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(.secondary)
                            .frame(width: 20, height: 20)
                            .contentShape(Rectangle())
                    }
                    .menuStyle(.borderlessButton)
                    .menuIndicator(.hidden)
                    .help("新建 Bot 或群组")
                }
            )

            if !folded {
                if items.isEmpty {
                    Text("还没有 Bot 或群组")
                        .font(.system(size: 12))
                        .foregroundStyle(.tertiary)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 4)
                } else {
                    ForEach(items) { item in
                        botOrChannelRow(item)
                    }
                }
            }
        } else {
            // Multi-server All mode: per-server Bot & Channel groups with folded status rollup
            ForEach(serverBuckets, id: \.profile.id) { bucket in
                let foldKey = "bots::\(bucket.profile.id)"
                let folded = foldedSections.contains(foldKey)
                let foldedStatus = folded ? rollupBotAndChannelStatus(bucket.items) : .idle

                SidebarSectionHeader(
                    title: "Bot",
                    serverBadge: "\(bucket.profile.icon) \(bucket.profile.name)",
                    folded: folded,
                    foldedStatus: foldedStatus,
                    onToggle: { toggleFold(foldKey) },
                    trailingContent: {
                        Menu {
                            Button("新建 Bot") { fleet.showCreateBotSheet = true }
                            Button("新建群组") { fleet.showCreateChannelSheet = true }
                        } label: {
                            Image(systemName: "plus")
                                .font(.system(size: 11, weight: .medium))
                                .foregroundStyle(.secondary)
                                .frame(width: 20, height: 20)
                                .contentShape(Rectangle())
                        }
                        .menuStyle(.borderlessButton)
                        .menuIndicator(.hidden)
                    }
                )

                if !folded {
                    ForEach(bucket.items) { item in
                        botOrChannelRow(item)
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func botOrChannelRow(_ item: UnifiedBotOrChannel) -> some View {
        switch item {
        case .bot(let serverProfileId, let bot):
            let active = isBotSelected(serverProfileId: serverProfileId, bot: bot)
            let status = statusForBot(serverProfileId: serverProfileId, bot: bot)
            SidebarSelectableRow(selected: active) {
                if let key = bot.primaryConvKey {
                    Task { await fleet.openConversation(serverProfileId: serverProfileId, convKey: key) }
                }
            } content: {
                HStack(spacing: 8) {
                    BotAvatarView(bot: bot, size: 20)
                    HStack(spacing: 5) {
                        Text(bot.name)
                            .font(.system(size: 13, weight: active ? .medium : .regular))
                            .lineLimit(1)
                        if let desc = bot.description, !desc.isEmpty {
                            Text(desc)
                                .font(.system(size: 11.5))
                                .foregroundStyle(.tertiary)
                                .lineLimit(1)
                        }
                    }
                    Spacer(minLength: 4)
                    if bot.unavailable != nil {
                        Text("不可用")
                            .font(.system(size: 10))
                            .padding(.horizontal, 5)
                            .padding(.vertical, 1)
                            .background(Capsule().fill(Color.orange.opacity(0.16)))
                            .foregroundStyle(.orange)
                    }
                    SidebarStatusIndicator(status: status)
                }
            }
            .contextMenu {
                if let key = bot.primaryConvKey {
                    Button("在独立新窗口打开") {
                        Task { await fleet.openConversation(serverProfileId: serverProfileId, convKey: key) }
                        openWindow(
                            id: "detached-workspace",
                            value: DetachedWindowTarget(kind: "conversation", serverProfileId: serverProfileId, targetId: key)
                        )
                    }
                }
                if let threads = bot.threads, threads.count > 1 {
                    Menu("并行会话窗口 (\(threads.count))") {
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
            SidebarSelectableRow(selected: active) {
                Task { await fleet.openChannel(serverProfileId: serverProfileId, channelId: ch.id) }
            } content: {
                HStack(spacing: 8) {
                    ChannelBadgeView(channel: ch, size: 20)
                    HStack(spacing: 5) {
                        Text(ch.displayTitle)
                            .font(.system(size: 13, weight: active ? .medium : .regular))
                            .lineLimit(1)
                        if let sub = ch.displaySubtitle {
                            Text(sub)
                                .font(.system(size: 11.5))
                                .foregroundStyle(.tertiary)
                                .lineLimit(1)
                        }
                    }
                    Spacer(minLength: 4)
                    if let bots = ch.bots, !bots.isEmpty {
                        ChannelMemberStackView(bots: bots)
                    }
                    SidebarStatusIndicator(status: status)
                }
            }
            .contextMenu {
                Button("在独立新窗口打开") {
                    Task { await fleet.openChannel(serverProfileId: serverProfileId, channelId: ch.id) }
                    openWindow(
                        id: "detached-workspace",
                        value: DetachedWindowTarget(kind: "channel", serverProfileId: serverProfileId, targetId: ch.id)
                    )
                }
                Divider()
                Button("开启新对话（插入分隔线）") {
                    Task { await fleet.resetChannel(serverProfileId: serverProfileId, channelId: ch.id) }
                }
                Button("压缩群组上下文") {
                    Task { await fleet.compactChannel(serverProfileId: serverProfileId, channelId: ch.id) }
                }
            }
        }
    }

    // MARK: 4. Recent Conversations Section (Non-Bot Web Only, Matches Web `recent`)

    @ViewBuilder
    private var recentConversationsSection: some View {
        let allWebConvs = fleet.webConversations()
        let filteredWebConvs = onlyActiveRecent
            ? allWebConvs.filter { convStatus($0) != .idle }
            : allWebConvs
        let foldKey = "recent"
        let folded = foldedSections.contains(foldKey)
        let foldedStatus = folded ? rollupConvStatus(allWebConvs) : .idle
        let defaultCap = isAllServerMode ? 8 : 5
        let effectiveCap = max(defaultCap, recentLimit)

        SidebarSectionHeader(
            title: "最近",
            serverBadge: nil,
            folded: folded,
            foldedStatus: foldedStatus,
            onToggle: { toggleFold(foldKey) },
            trailingContent: {
                Button {
                    onlyActiveRecent.toggle()
                } label: {
                    Image(systemName: onlyActiveRecent ? "line.3.horizontal.decrease.circle.fill" : "line.3.horizontal.decrease")
                        .font(.system(size: 11))
                        .foregroundStyle(onlyActiveRecent ? Color.accentColor : Color.secondary)
                        .frame(width: 20, height: 20)
                }
                .buttonStyle(.plain)
                .help(onlyActiveRecent ? "显示全部最近会话" : "仅显示运行中 / 待处理 / 未读")
            }
        )

        if !folded {
            if filteredWebConvs.isEmpty {
                Text(onlyActiveRecent ? "暂无活跃会话" : "还没有会话")
                    .font(.system(size: 12))
                    .foregroundStyle(.tertiary)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 4)
            } else {
                ForEach(filteredWebConvs.prefix(effectiveCap)) { conv in
                    conversationItemRow(conv, showServerTag: isAllServerMode, showForkMark: conv.forkOf != nil)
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
        let serverDirBuckets: [(profile: ServerProfile, dirs: [String], byDir: [String: [ConversationSummary]])] = visibleProfiles.compactMap { profile in
            let webConvs = fleet.webConversations(serverProfileId: profile.id)
            let byDir = Dictionary(grouping: webConvs) { $0.effectiveProjectDir ?? "" }.filter { !$0.key.isEmpty }
            let dirs = SidebarLayoutHelper.orderedProjectDirs(
                convs: webConvs,
                sidebarDirs: fleet.sidebarDirsByServer[profile.id] ?? [],
                dirOrder: fleet.dirOrderByServer[profile.id] ?? []
            )
            guard !dirs.isEmpty else { return nil }
            return (profile, dirs, byDir)
        }

        if serverDirBuckets.count == 1, let bucket = serverDirBuckets.first {
            let foldKey = "projects"
            let folded = foldedSections.contains(foldKey)
            let allConvs = bucket.byDir.values.flatMap { $0 }
            SidebarSectionHeader(
                title: "项目",
                serverBadge: nil,
                folded: folded,
                foldedStatus: folded ? rollupConvStatus(allConvs) : .idle,
                onToggle: { toggleFold(foldKey) }
            )
            if !folded {
                projectFolderList(profile: bucket.profile, dirs: bucket.dirs, byDir: bucket.byDir)
            }
        } else if serverDirBuckets.count > 1 {
            ForEach(serverDirBuckets, id: \.profile.id) { bucket in
                let foldKey = "projects::\(bucket.profile.id)"
                let folded = foldedSections.contains(foldKey)
                let allConvs = bucket.byDir.values.flatMap { $0 }
                SidebarSectionHeader(
                    title: "项目",
                    serverBadge: "\(bucket.profile.icon) \(bucket.profile.name)",
                    folded: folded,
                    foldedStatus: folded ? rollupConvStatus(allConvs) : .idle,
                    onToggle: { toggleFold(foldKey) }
                )
                if !folded {
                    projectFolderList(profile: bucket.profile, dirs: bucket.dirs, byDir: bucket.byDir)
                }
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
                        if !fleet.loadedProjectDirs.contains(dirKey) {
                            Task { await fleet.loadProjectDirectoryPage(serverProfileId: profile.id, dir: dir, limit: 15) }
                        }
                    }
                },
                onCreateNew: {
                    fleet.openNewConversation(serverProfileId: profile.id, cwd: dir)
                }
            )

            if expanded {
                let forest = SidebarLayoutHelper.buildForkForest(convs)
                let cap = dirLimits[dirKey] ?? 5
                if forest.isEmpty && fleet.loadingProjectDirs.contains(dirKey) {
                    HStack(spacing: 6) {
                        ProgressView().controlSize(.mini)
                        Text("加载中…").font(.system(size: 11.5)).foregroundStyle(.secondary)
                    }
                    .padding(.leading, 28)
                    .padding(.vertical, 3)
                } else {
                    ForEach(forest.prefix(cap)) { node in
                        forkTreeView(node, depth: 0)
                            .padding(.leading, 18)
                    }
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
                    } else if cap > 5 && forest.count > 5 {
                        Button {
                            dirLimits[dirKey] = 5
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

    private func forkTreeView(_ node: ForkTreeNode, depth: Int) -> AnyView {
        AnyView(
            VStack(alignment: .leading, spacing: 1) {
                conversationItemRow(
                    node.conv,
                    showServerTag: false,
                    showForkMark: depth > 0 || node.conv.worktreeBranch != nil
                )
                if !node.children.isEmpty {
                    VStack(alignment: .leading, spacing: 1) {
                        ForEach(node.children) { child in
                            forkTreeView(child, depth: depth + 1)
                        }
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

    @ViewBuilder
    private var imSection: some View {
        let feishuEntries: [(serverProfileId: String, bot: FeishuBotSummary, convs: [ConversationSummary])] = visibleProfiles.flatMap { profile in
            let bots = fleet.feishuBotsByServer[profile.id] ?? []
            return bots.compactMap { bot -> (String, FeishuBotSummary, [ConversationSummary])? in
                let convs = fleet.conversations
                    .filter { $0.serverProfileId == profile.id && $0.channel == "feishu" && $0.channelId == bot.id }
                    .sorted { $0.updatedAt > $1.updatedAt }
                if bot.enabled == false && convs.isEmpty { return nil }
                return (profile.id, bot, convs)
            }
        }
        let weixinConvs = fleet.conversations
            .filter { conv in
                if let filter = fleet.selectedServerFilterId, conv.serverProfileId != filter { return false }
                return conv.channel == "weixin"
            }
            .sorted { $0.updatedAt > $1.updatedAt }

        if !feishuEntries.isEmpty || !weixinConvs.isEmpty {
            let foldKey = "im"
            let folded = foldedSections.contains(foldKey)
            let allImConvs = feishuEntries.flatMap(\.convs) + weixinConvs

            SidebarSectionHeader(
                title: "IM",
                serverBadge: nil,
                folded: folded,
                foldedStatus: folded ? rollupConvStatus(allImConvs) : .idle,
                onToggle: { toggleFold(foldKey) }
            )

            if !folded {
                ForEach(feishuEntries, id: \.bot.id) { entry in
                    let latest = entry.convs.first
                    let active = latest.map { fleet.activeTab == .conversation(serverProfileId: entry.serverProfileId, convKey: $0.key) } ?? false
                    SidebarSelectableRow(selected: active) {
                        if let target = latest {
                            Task { await fleet.openConversation(serverProfileId: entry.serverProfileId, convKey: target.key) }
                        }
                    } content: {
                        HStack(spacing: 8) {
                            Image(systemName: "paperplane.fill")
                                .font(.system(size: 11))
                                .foregroundStyle(.blue)
                                .frame(width: 18)
                            Text(entry.bot.name)
                                .font(.system(size: 13))
                                .lineLimit(1)
                            Spacer(minLength: 4)
                            SidebarStatusIndicator(status: rollupConvStatus(entry.convs))
                        }
                    }
                }
                if let wx = weixinConvs.first {
                    let active = fleet.activeTab == .conversation(serverProfileId: wx.serverProfileId, convKey: wx.key)
                    SidebarSelectableRow(selected: active) {
                        Task { await fleet.openConversation(serverProfileId: wx.serverProfileId, convKey: wx.key) }
                    } content: {
                        HStack(spacing: 8) {
                            Image(systemName: "message.fill")
                                .font(.system(size: 11))
                                .foregroundStyle(.green)
                                .frame(width: 18)
                            Text("微信")
                                .font(.system(size: 13))
                                .lineLimit(1)
                            Spacer(minLength: 4)
                            SidebarStatusIndicator(status: rollupConvStatus(weixinConvs))
                        }
                    }
                }
            }
        }
    }

    // MARK: 7. Bottom Footer (Quota Strip + Account & Settings)

    private var sidebarBottomFooter: some View {
        let activeQuotas = activeServerId.flatMap { fleet.quotasByServer[$0] } ?? []
        let userName = activeServerId.flatMap { fleet.currentUserByServer[$0]?.name }
            ?? fleet.currentUserByServer.values.first?.name
            ?? NSUserName()

        return VStack(spacing: 0) {
            Divider().opacity(0.6)

            if !activeQuotas.isEmpty {
                VStack(spacing: 5) {
                    ForEach(activeQuotas.prefix(2)) { quota in
                        if let win = quota.windows?.first {
                            HStack(spacing: 6) {
                                Text(quota.label)
                                    .font(.system(size: 10.5, weight: .medium))
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                                    .frame(width: 62, alignment: .leading)
                                ProgressView(value: win.displayPercentUsed, total: 100)
                                    .progressViewStyle(.linear)
                                    .tint(win.displayPercentUsed > 85 ? .red : .accentColor)
                                Text("\(Int(win.displayPercentUsed))%")
                                    .font(.system(size: 10, design: .monospaced))
                                    .foregroundStyle(.tertiary)
                                    .frame(width: 28, alignment: .trailing)
                            }
                        }
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 7)
                Divider().opacity(0.4)
            }

            HStack(spacing: 8) {
                Image(systemName: "person.crop.circle.fill")
                    .font(.system(size: 16))
                    .foregroundStyle(.secondary)
                Text(userName)
                    .font(.system(size: 12.5, weight: .medium))
                    .lineLimit(1)
                Spacer()
                Button {
                    fleet.showAdminCenterSheet = true
                } label: {
                    Image(systemName: "slider.horizontal.3")
                        .font(.system(size: 12.5))
                        .foregroundStyle(.secondary)
                        .frame(width: 24, height: 24)
                }
                .buttonStyle(.plain)
                .help("管理中心")
                .disabled(activeServerId == nil)

                SettingsLink {
                    Image(systemName: "gearshape")
                        .font(.system(size: 13))
                        .foregroundStyle(.secondary)
                        .frame(width: 24, height: 24)
                }
                .buttonStyle(.plain)
                .help("设置 (⌘,)")
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
        }
    }

    // MARK: - Conversation Row & Status Computation

    private func conversationItemRow(
        _ conv: ConversationSummary,
        showServerTag: Bool,
        showForkMark: Bool
    ) -> some View {
        let selected = fleet.activeTab == .conversation(serverProfileId: conv.serverProfileId, convKey: conv.key)
        let status = selected ? (conv.busy ? SidebarItemStatus.busy : .idle) : convStatus(conv)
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
                Text(conv.title.isEmpty ? "新对话" : conv.title)
                    .font(.system(size: 13, weight: selected ? .medium : .regular))
                    .lineLimit(1)
                Spacer(minLength: 4)
                if let serverName {
                    Text(serverName)
                        .font(.system(size: 10))
                        .foregroundStyle(.tertiary)
                        .padding(.horizontal, 5)
                        .padding(.vertical, 1)
                        .background(Capsule().fill(Color.primary.opacity(0.05)))
                }
                if conv.taskId != nil {
                    Image(systemName: "clock")
                        .font(.system(size: 10))
                        .foregroundStyle(.tertiary)
                        .help("定时任务会话")
                }
                SidebarStatusIndicator(status: status)
            }
        }
        .contextMenu {
            Button("在独立新窗口打开") {
                Task { await fleet.openConversation(serverProfileId: conv.serverProfileId, convKey: conv.key) }
                openWindow(
                    id: "detached-workspace",
                    value: DetachedWindowTarget(kind: "conversation", serverProfileId: conv.serverProfileId, targetId: conv.key)
                )
            }
            Divider()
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
        if fleet.hasUnreadConversation(conv) { return .unread(max(1, conv.unreadCount)) }
        return .idle
    }

    private func statusForBot(serverProfileId: String, bot: BotSummary) -> SidebarItemStatus {
        let pendingCount = (bot.pending ?? 0) + (bot.openRequestCount ?? 0)
        if pendingCount > 0 { return .pending(pendingCount) }
        if bot.allConvKeys.contains(where: { fleet.hasPendingInteraction(serverProfileId: serverProfileId, convKey: $0) }) {
            return .pending(1)
        }
        if bot.busy == true || (bot.threads?.contains(where: { $0.busy == true }) == true) {
            return .busy
        }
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
    var shortcut: String? = nil
    var disabled: Bool = false
    let action: () -> Void

    @ViewState private var hovered = false

    var body: some View {
        Button(action: action) {
            SidebarNavRowLabel(icon: icon, title: title, shortcut: shortcut, hovered: hovered)
        }
        .buttonStyle(.plain)
        .disabled(disabled)
        .opacity(disabled ? 0.45 : 1)
        .onHover { hovered = $0 }
    }
}

private struct SidebarNavRowLabel: View {
    let icon: String
    let title: String
    var shortcut: String? = nil
    var hovered: Bool = false

    var body: some View {
        HStack(spacing: 9) {
            Image(systemName: icon)
                .font(.system(size: 13, weight: .regular))
                .foregroundStyle(.secondary)
                .frame(width: 18, alignment: .center)
            Text(title)
                .font(.system(size: 13))
                .foregroundStyle(.primary)
            Spacer()
            if let shortcut {
                Text(shortcut)
                    .font(.system(size: 11))
                    .foregroundStyle(.tertiary)
            }
        }
        .padding(.horizontal, 9)
        .padding(.vertical, 6)
        .background(RoundedRectangle(cornerRadius: 7).fill(hovered ? Color.primary.opacity(0.06) : Color.clear))
        .contentShape(Rectangle())
    }
}

private struct SidebarSectionHeader<Trailing: View>: View {
    let title: String
    let serverBadge: String?
    let folded: Bool
    let foldedStatus: SidebarItemStatus
    let onToggle: () -> Void
    @ViewBuilder var trailingContent: () -> Trailing

    @ViewState private var hovered = false

    init(
        title: String,
        serverBadge: String?,
        folded: Bool,
        foldedStatus: SidebarItemStatus,
        onToggle: @escaping () -> Void,
        @ViewBuilder trailingContent: @escaping () -> Trailing = { EmptyView() }
    ) {
        self.title = title
        self.serverBadge = serverBadge
        self.folded = folded
        self.foldedStatus = foldedStatus
        self.onToggle = onToggle
        self.trailingContent = trailingContent
    }

    var body: some View {
        HStack(spacing: 5) {
            Button(action: onToggle) {
                HStack(spacing: 5) {
                    Text(title)
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(.secondary)
                    if let serverBadge {
                        Text(serverBadge)
                            .font(.system(size: 10.5))
                            .foregroundStyle(.tertiary)
                            .padding(.horizontal, 5)
                            .padding(.vertical, 1)
                            .background(Capsule().fill(Color.primary.opacity(0.05)))
                    }
                    Image(systemName: folded ? "chevron.right" : "chevron.down")
                        .font(.system(size: 9, weight: .semibold))
                        .foregroundStyle(.tertiary)
                        .opacity(hovered || folded ? 1 : 0.45)
                    Spacer(minLength: 4)
                    if folded {
                        SidebarStatusIndicator(status: foldedStatus)
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            trailingContent()
                .opacity(hovered ? 1 : 0.55)
        }
        .padding(.horizontal, 9)
        .padding(.top, 10)
        .padding(.bottom, 3)
        .onHover { hovered = $0 }
    }
}

private struct ProjectFolderRowView: View {
    let folderName: String
    let fullPath: String
    let expanded: Bool
    let status: SidebarItemStatus
    let onToggle: () -> Void
    let onCreateNew: () -> Void

    @ViewState private var hovered = false

    var body: some View {
        HStack(spacing: 6) {
            Button(action: onToggle) {
                HStack(spacing: 7) {
                    Image(systemName: expanded ? "folder.fill" : "folder")
                        .font(.system(size: 12.5))
                        .foregroundStyle(.secondary)
                        .frame(width: 16)
                    Text(folderName)
                        .font(.system(size: 13))
                        .foregroundStyle(.primary.opacity(0.88))
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    if !expanded {
                        SidebarStatusIndicator(status: status)
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .help(fullPath)

            if hovered {
                Button(action: onCreateNew) {
                    Image(systemName: "plus")
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(.secondary)
                        .frame(width: 20, height: 20)
                }
                .buttonStyle(.plain)
                .help("在 \(folderName) 中新建会话")
            }
        }
        .padding(.horizontal, 9)
        .padding(.vertical, 5)
        .background(RoundedRectangle(cornerRadius: 7).fill(hovered ? Color.primary.opacity(0.05) : Color.clear))
        .onHover { hovered = $0 }
    }
}

private struct SidebarSelectableRow<Content: View>: View {
    let selected: Bool
    let action: () -> Void
    @ViewBuilder let content: () -> Content

    @ViewState private var hovered = false

    var body: some View {
        Button(action: action) {
            content()
                .padding(.horizontal, 9)
                .padding(.vertical, 6)
                .background(
                    RoundedRectangle(cornerRadius: 8)
                        .fill(
                            selected
                                ? Color.accentColor.opacity(0.14)
                                : (hovered ? Color.primary.opacity(0.055) : Color.clear)
                        )
                )
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hovered = $0 }
    }
}

private struct SidebarStatusIndicator: View {
    let status: SidebarItemStatus

    var body: some View {
        switch status {
        case .idle:
            EmptyView()
        case .pending(let count):
            HStack(spacing: 3) {
                Circle()
                    .fill(Color.orange)
                    .frame(width: 7, height: 7)
                if count > 1 {
                    Text("\(count)")
                        .font(.system(size: 10, weight: .semibold, design: .monospaced))
                        .foregroundStyle(.orange)
                }
            }
        case .busy:
            ProgressView()
                .controlSize(.mini)
                .scaleEffect(0.75)
        case .unread(let count):
            if count > 1 {
                Text(count > 99 ? "99+" : "\(count)")
                    .font(.system(size: 10, weight: .semibold, design: .monospaced))
                    .padding(.horizontal, 5)
                    .padding(.vertical, 1)
                    .background(Capsule().fill(Color.accentColor))
                    .foregroundStyle(.white)
            } else {
                Circle()
                    .fill(Color.accentColor)
                    .frame(width: 7, height: 7)
            }
        }
    }
}

struct BotAvatarView: View {
    let bot: BotSummary
    var size: CGFloat = 20

    var body: some View {
        Group {
            if let avatar = bot.avatar, avatar.hasPrefix("data:image/"),
               let nsImg = BotAvatarImageCache.image(for: avatar) {
                Image(nsImage: nsImg)
                    .resizable()
                    .scaledToFill()
                    .frame(width: size, height: size)
                    .clipShape(Circle())
            } else {
                Text(bot.displayEmoji)
                    .font(.system(size: size * 0.72))
                    .frame(width: size, height: size)
                    .background(
                        Circle()
                            .fill((hexColor(bot.expert?.color) ?? Color.primary).opacity(0.08))
                    )
            }
        }
    }
}

struct ChannelBadgeView: View {
    let channel: ChannelSummary
    var size: CGFloat = 20

    var body: some View {
        let tint = hexColor(channel.color) ?? Color.accentColor
        Text(channel.displayIcon)
            .font(.system(size: channel.displayIcon == "#" ? size * 0.68 : size * 0.7, weight: .semibold))
            .foregroundStyle(channel.displayIcon == "#" ? tint : .primary)
            .frame(width: size, height: size)
            .background(RoundedRectangle(cornerRadius: 6).fill(tint.opacity(0.12)))
    }
}

private struct ChannelMemberStackView: View {
    let bots: [ChannelBotItem]

    var body: some View {
        HStack(spacing: -5) {
            ForEach(bots.prefix(3)) { bot in
                Group {
                    if let avatar = bot.avatar, avatar.hasPrefix("data:image/"),
                       let nsImg = BotAvatarImageCache.image(for: avatar) {
                        Image(nsImage: nsImg)
                            .resizable()
                            .scaledToFill()
                    } else if let avatar = bot.avatar, !avatar.isEmpty {
                        Text(avatar).font(.system(size: 9))
                    } else {
                        Text(String(bot.name.prefix(1)))
                            .font(.system(size: 8.5, weight: .semibold))
                            .foregroundStyle(.secondary)
                    }
                }
                .frame(width: 15, height: 15)
                .background(Circle().fill(Color(nsColor: .controlBackgroundColor)))
                .clipShape(Circle())
                .overlay(Circle().stroke(Color(nsColor: .windowBackgroundColor), lineWidth: 1))
            }
        }
    }
}
