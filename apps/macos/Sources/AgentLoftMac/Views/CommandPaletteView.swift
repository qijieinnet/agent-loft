import LoftKit
import SwiftUI

struct CommandPaletteItem: Identifiable {
    let id: String
    let icon: String
    let title: String
    let subtitle: String
    let badge: String
    let perform: @MainActor () -> Void
}

/// Native macOS `⌘K` Quick Switcher & Command Palette across all connected servers.
struct CommandPaletteSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Bindable var fleet: FleetStore
    let tools: SidebarWindows

    @ViewState private var query: String = ""
    @ViewState private var selectedIndex: Int = 0
    @ViewState private var messageHits: [OfflineSearchHit] = []
    @FocusState private var searchFocused: Bool

    private var items: [CommandPaletteItem] {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        var result: [CommandPaletteItem] = []

        // 1. Quick Actions
        var actions: [CommandPaletteItem] = [
            CommandPaletteItem(id: "act:new-conv", icon: "square.and.pencil", title: "新建会话", subtitle: "选择服务器、引擎和项目目录", badge: "动作") {
                fleet.openNewConversation()
            },
            CommandPaletteItem(id: "act:new-bot", icon: "cpu", title: "新建 Bot", subtitle: "创建常驻专属智能体", badge: "动作") {
                fleet.showCreateBotSheet = true
            },
            CommandPaletteItem(id: "act:new-ch", icon: "bubble.left.and.bubble.right", title: "新建群组", subtitle: "组建多 Bot 协作群组", badge: "动作") {
                fleet.showCreateChannelSheet = true
            },
            CommandPaletteItem(id: "act:memos", icon: "note.text", title: "打开备忘录工作台", subtitle: "原生 Markdown 笔记浏览与编辑", badge: "工具") {
                tools.open(.memos, fleet: fleet)
            },
            CommandPaletteItem(id: "act:quickask", icon: "bolt.circle", title: "打开快速提问浮窗", subtitle: "轻量级划词/随手问答（⌘⇧Q）", badge: "工具") {
                fleet.openQuickAsk()
            },
            CommandPaletteItem(id: "act:admin", icon: "slider.horizontal.3", title: "打开管理中心", subtitle: "管理 Bots、Skills、MCP、用户与微信飞书（⌘⇧M）", badge: "管理") {
                fleet.showAdminCenterSheet = true
            },
            CommandPaletteItem(id: "act:library", icon: "photo.on.rectangle.angled", title: "打开资料库与相册", subtitle: "浏览历史图片、文档并一键附加到对话（⌘⇧L）", badge: "工具") {
                fleet.showLibrarySheet = true
            },
            CommandPaletteItem(
                id: "act:awake",
                icon: AwakeManager.shared.isEnabled ? "cup.and.saucer.fill" : "cup.and.saucer",
                title: AwakeManager.shared.prefs.awakeMode == .always ? "切换为跟随系统休眠" : "开启永不休眠（保持唤醒）",
                subtitle: "当前：\(AwakeManager.shared.status.summaryLabel)",
                badge: "系统"
            ) {
                AwakeManager.shared.toggle()
            },
            CommandPaletteItem(id: "act:power-settings", icon: "moon.zzz", title: "打开启动与休眠设置", subtitle: "定时休眠时段、本机会话防休眠与合盖不休眠", badge: "系统") {
                fleet.settingsDestination = SettingsDestination(server: fleet.workspaceServerId ?? "", page: "power")
            },
            CommandPaletteItem(id: "act:apple-mcp", icon: "calendar.badge.clock", title: "打开苹果应用与本机 MCP", subtitle: "连接日历、提醒事项、备忘录、通讯录、照片与邮件", badge: "系统") {
                fleet.settingsDestination = SettingsDestination(server: fleet.workspaceServerId ?? "", page: "apple")
            },
            CommandPaletteItem(id: "act:tasks", icon: "brain", title: "定时任务与长期记忆", subtitle: "管理自动化任务与记忆条目", badge: "工具") {
                tools.open(.tasks, fleet: fleet)
            },
            CommandPaletteItem(id: "act:add-srv", icon: "server.rack", title: "添加或连接服务器", subtitle: "多地址选路与网关配置", badge: "系统") {
                fleet.editingServerProfile = nil
                fleet.showAddServerSheet = true
            },
            CommandPaletteItem(id: "act:reconnect", icon: "arrow.clockwise", title: "重新选路并同步全部服务器", subtitle: "强制刷新连接与额度", badge: "系统") {
                Task {
                    await fleet.reconnectAll()
                    await fleet.refreshAllQuotas()
                }
            }
        ]

        let profiles = fleet.sidebarProfiles
        for profile in profiles where fleet.statuses[profile.id]?.isConnected == true {
            for tool in [SidebarWindows.Tool.terminal, .desktop] where tool.allowed(on: profile.id, fleet: fleet) {
                actions.append(CommandPaletteItem(id: "act:\(tool):\(profile.id)", icon: tool == .terminal ? "terminal" : "display",
                    title: "打开" + tool.title, subtitle: profile.name, badge: "工具") { tools.open(tool, fleet: fleet, on: profile.id) })
            }
        }

        for profile in profiles {
            for bot in fleet.botsByServer[profile.id] ?? [] {
                guard let key = bot.primaryConvKey else { continue }
                result.append(CommandPaletteItem(
                    id: "bot:\(profile.id):\(bot.id)",
                    icon: "sparkles",
                    title: bot.name,
                    subtitle: "\(profile.icon) \(profile.name) · \(bot.engine ?? "")",
                    badge: "Bot"
                ) {
                    Task { await fleet.openConversation(serverProfileId: profile.id, convKey: key) }
                })
            }
        }

        for profile in profiles {
            for ch in fleet.channelsByServer[profile.id] ?? [] {
                result.append(CommandPaletteItem(
                    id: "ch:\(profile.id):\(ch.id)",
                    icon: "number",
                    title: ch.displayTitle,
                    subtitle: "\(profile.icon) \(profile.name) · \(ch.bots?.count ?? 0) 个 Bot",
                    badge: "群组"
                ) {
                    Task { await fleet.openChannel(serverProfileId: profile.id, channelId: ch.id) }
                })
            }
        }

        for conv in fleet.filteredConversations.prefix(60) {
            let srvName = fleet.profiles.first(where: { $0.id == conv.serverProfileId })?.name ?? ""
            result.append(CommandPaletteItem(
                id: "conv:\(conv.id)",
                icon: "bubble.left",
                title: conv.title,
                subtitle: "\(srvName) · \(conv.agent)\(conv.cwd.map { " · \(($0 as NSString).lastPathComponent)" } ?? "")",
                badge: "会话"
            ) {
                Task { await fleet.openConversation(serverProfileId: conv.serverProfileId, convKey: conv.key) }
            })
        }

        let messageItems: [CommandPaletteItem] = messageHits.map { hit in
            CommandPaletteItem(
                id: "msg:\(hit.id)",
                icon: "text.magnifyingglass",
                title: hit.snippet,
                subtitle: "历史消息 · \(hit.convTitle)",
                badge: "消息"
            ) {
                Task { await fleet.openConversation(serverProfileId: hit.serverProfileId, convKey: hit.convKey) }
            }
        }

        let all = q.isEmpty ? (actions + result) : ((result + actions).filter { item in
            item.title.lowercased().contains(q)
                || item.subtitle.lowercased().contains(q)
                || item.badge.lowercased().contains(q)
        } + messageItems)
        return Array(all.prefix(40))
    }

    var body: some View {
        let list = items
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                Image(systemName: "magnifyingglass")
                    .foregroundStyle(.secondary)
                    .font(.title3)
                TextField("快速跳转 Bot、群组、会话或命令…", text: $query)
                    .textFieldStyle(.plain)
                    .font(.system(size: 16))
                    .focused($searchFocused)
                    .onSubmit {
                        executeSelected(in: list)
                    }
                Text("⌘K")
                    .font(.caption.monospaced())
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(RoundedRectangle(cornerRadius: 4).fill(Color.primary.opacity(0.08)))
                    .foregroundStyle(.secondary)
            }
            .padding(14)

            Divider()

            if list.isEmpty {
                ContentUnavailableView("无匹配项", systemImage: "magnifyingglass")
                    .frame(height: 220)
            } else {
                ScrollViewReader { proxy in
                    ScrollView {
                        LazyVStack(spacing: 2) {
                            ForEach(Array(list.enumerated()), id: \.element.id) { idx, item in
                                let selected = idx == min(selectedIndex, max(0, list.count - 1))
                                Button {
                                    dismiss()
                                    item.perform()
                                } label: {
                                    HStack(spacing: 10) {
                                        Image(systemName: item.icon)
                                            .frame(width: 20)
                                            .foregroundStyle(selected ? ChatColor.background : SidebarPalette.text)
                                        VStack(alignment: .leading, spacing: 1) {
                                            Text(item.title)
                                                .font(.callout.weight(.medium))
                                                .foregroundStyle(selected ? ChatColor.background : .primary)
                                                .lineLimit(1)
                                            Text(item.subtitle)
                                                .font(.caption2)
                                                .foregroundStyle(selected ? ChatColor.background.opacity(0.85) : .secondary)
                                                .lineLimit(1)
                                        }
                                        Spacer()
                                        Text(item.badge)
                                            .font(.caption2)
                                            .padding(.horizontal, 6)
                                            .padding(.vertical, 2)
                                            .background(Capsule().fill(selected ? Color.white.opacity(0.22) : Color.primary.opacity(0.06)))
                                            .foregroundStyle(selected ? ChatColor.background : .secondary)
                                    }
                                    .padding(.horizontal, 12)
                                    .padding(.vertical, 8)
                                    .background(RoundedRectangle(cornerRadius: 8).fill(selected ? Color.accentColor : Color.clear))
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .id(item.id)
                            }
                        }
                        .padding(8)
                    }
                    .frame(maxHeight: 340)
                    .onChange(of: selectedIndex) { _, next in
                        if next >= 0 && next < list.count {
                            proxy.scrollTo(list[next].id, anchor: .center)
                        }
                    }
                }
            }

            Divider()

            HStack(spacing: 12) {
                Text("↑↓ 选择").font(.caption2).foregroundStyle(.secondary)
                Text("↵ 打开").font(.caption2).foregroundStyle(.secondary)
                Text("Esc 关闭").font(.caption2).foregroundStyle(.secondary)
                Spacer()
                Text("\(list.count) 项").font(.caption2.monospacedDigit()).foregroundStyle(.tertiary)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 7)
        }
        .frame(width: 560)
        .onAppear {
            searchFocused = true
            selectedIndex = 0
        }
        .onChange(of: query) { _, next in
            selectedIndex = 0
            let trimmed = next.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.count >= 2 {
                Task {
                    let hits = await fleet.searchOfflineMessages(query: trimmed, limit: 12)
                    if query.trimmingCharacters(in: .whitespacesAndNewlines) == trimmed {
                        messageHits = hits
                    }
                }
            } else {
                messageHits = []
            }
        }
        .onKeyPress(.upArrow) {
            selectedIndex = max(0, selectedIndex - 1)
            return .handled
        }
        .onKeyPress(.downArrow) {
            selectedIndex = min(max(0, items.count - 1), selectedIndex + 1)
            return .handled
        }
        .onKeyPress(.escape) {
            dismiss()
            return .handled
        }
    }

    private func executeSelected(in list: [CommandPaletteItem]) {
        guard !list.isEmpty else { return }
        let idx = min(max(0, selectedIndex), list.count - 1)
        let target = list[idx]
        dismiss()
        target.perform()
    }
}
