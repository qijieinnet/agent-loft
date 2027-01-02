import LoftKit
import SwiftUI

private struct SettingsLinkKey: EnvironmentKey {
    static let defaultValue: @MainActor (String) -> Void = { _ in }
}

extension EnvironmentValues {
    var openSettingsPage: @MainActor (String) -> Void {
        get { self[SettingsLinkKey.self] }
        set { self[SettingsLinkKey.self] = newValue }
    }
}

struct SettingsPage: Identifiable, Hashable {
    let id, label, icon, group, keywords: String
    let admin: Bool
    let parent, tab: String?
    var root: String { parent ?? id }
    var local: Bool { group == "此 Mac" }

    init(_ id: String, _ label: String, _ icon: String, _ group: String, _ keywords: String,
         admin: Bool = false, parent: String? = nil, tab: String? = nil) {
        self.id = id; self.label = label; self.icon = icon; self.group = group; self.keywords = keywords
        self.admin = admin; self.parent = parent; self.tab = tab
    }

    static let device = SettingsPage("profiles", "服务器连接", "server.rack", "此 Mac", "添加 编辑 登录 密码 导入 删除 网关")
    static let directory: [SettingsPage] = [
        .init("account", "账号与设备", "person.crop.circle", "个人", "名称 定时任务时区 退出 下线 登录设备 密码 账号与安全"),
        .init("notifications", "通知", "bell", "个人", "系统通知 设备通知 开启通知 推送 测试通知 已订阅设备 免打扰 安静时段 Bot 提醒 定时任务"),
        .init("memory", "记忆与历史", "clock.arrow.circlepath", "个人", "画像 归档 回收站 摘要 日志 溯源", tab: "记忆库"),
        .init("memory-prefs", "记忆偏好", "slider.horizontal.3", "个人", "自我介绍 整理 历史 关于我", parent: "memory", tab: "记忆偏好"),
        .init("memory-data", "个人数据导入导出", "square.and.arrow.up", "个人", "记忆 聊天记录", parent: "memory", tab: "导入导出"),
        .init("experts", "专家与引擎", "sparkles", "智能体", "换模型 专家模型 工具 内置权限 默认加载 自定义专家 新建专家 共享"),
        .init("defaults", "我的默认", "slider.horizontal.3", "智能体", "专家 引擎 权限 默认加载 工具 技能 MCP 备忘录", parent: "experts", tab: "我的默认"),
        .init("engines", "引擎与模型", "cpu", "智能体", "API Key 沙箱 默认模型 推理强度 运行环境 Claude Code Codex Pi OMP WorkBuddy Antigravity TRAE dsh", admin: true, parent: "experts", tab: "实例配置"),
        .init("commands", "斜杠命令", "terminal", "智能体", "快捷命令 自定义命令", admin: true, parent: "experts", tab: "斜杠命令"),
        .init("bots", "Bot 管理", "person.2", "智能体", "助手 角色 工作目录"),
        .init("skills", "技能", "bolt", "智能体", "安装 上传 共享 变量 Skills"),
        .init("mcp", "MCP", "puzzlepiece.extension", "智能体", "添加服务 工具服务 共享 MCP 凭据 密钥"),
        .init("usage", "用量与额度", "chart.bar", "智能体", "统计 成本 费用 Token", tab: "用量统计"),
        .init("quota", "侧栏额度", "gauge.with.dots.needle.50percent", "智能体", "订阅 侧边栏 快捷显示", parent: "usage", tab: "侧栏额度"),
        .init("quota-query", "额度查询", "clock", "智能体", "订阅 自动刷新间隔", admin: true, parent: "usage", tab: "额度查询"),
        .init("weixin", "微信", "message", "连接与同步", "扫码 重连 绑定 Bot 专家 ClawBot"),
        .init("bindings", "飞书", "paperplane", "连接与同步", "生成绑定码 配对 个人账号", tab: "我的绑定"),
        .init("feishu", "机器人管理", "paperplane", "连接与同步", "飞书 Lark 配对请求 指令面板 默认专家 绑定 Bot", admin: true, parent: "bindings", tab: "机器人管理"),
        .init("links", "跨实例同步", "link", "连接与同步", "互联 通道 配对码 Cloudflare Access 中转", tab: "实例通道"),
        .init("memory-sync", "记忆同步", "arrow.triangle.2.circlepath", "连接与同步", "冲突 通道 中转", parent: "links", tab: "记忆同步"),
        .init("memo-sync", "备忘录同步", "book", "连接与同步", "笔记库 冲突 同步范围", parent: "links", tab: "备忘录同步"),
        .init("users", "成员与权限", "person.2", "实例管理", "用户 密码 远程控制 工作区 Git", admin: true),
        .init("sessions", "会话规则", "shield", "实例管理", "工作目录 闲置 超时 Claude 允许名单 授权", admin: true),
        .init("remote", "终端与桌面", "display", "实例管理", "远程控制 VNC 屏幕共享", admin: true),
        .init("device-control", "设备控制", "cursorarrow", "实例管理", "电脑 浏览器 桌面 agent-browser cua-driver 自动化", admin: true),
        .init("network", "网络访问", "network", "实例管理", "局域网 监听地址 端口 LAN", admin: true),
        .init("servers", "服务器切换", "rectangle.connected.to.line.below", "实例管理", "允许嵌入 iframe", admin: true),
        .init("service", "服务维护", "wrench.and.screwdriver", "实例管理", "全量备份 WebDAV S3 升级 版本 重启 设备资源 CPU 内存 磁盘 负载", admin: true),
        device,
        .init("local-service", "本机服务", "desktopcomputer", "此 Mac", "启动 安装 卸载 本地 日志"),
        .init("power", "启动与休眠", "moon.zzz", "此 Mac", "开机 自启 登录 防休眠 保持唤醒 定时休眠 休眠时段 合盖 pmset 锁屏"),
        .init("apple", "苹果应用", "calendar.badge.clock", "此 Mac", "Apple Bridge 本机 MCP 日历 提醒事项 备忘录 通讯录 照片 邮件 授权 Token"),
        .init("resources", "资源与缓存", "internaldrive", "此 Mac", "菜单栏 侧边栏 额度 采样 清理"),
        .init("about", "关于与更新", "info.circle", "此 Mac", "版本 检查更新 升级 原地更新")
    ]

    static func pages(server: String?, user: PublicUser?) -> [Self] {
        directory.filter { $0.local || (server != nil && (!$0.admin || user?.role == "admin")) }
    }

}

struct SettingsDirty: PreferenceKey {
    static let defaultValue = false
    static func reduce(value: inout Bool, nextValue: () -> Bool) { value = value || nextValue() }
}

struct SettingsSceneContent: View {
    let fleet: FleetStore
    @SceneStorage("settings.lastPage") private var lastPage = ""

    var body: some View { SettingsView(fleet: fleet, lastPage: $lastPage) }
}

struct SettingsView: View {
    @Bindable var fleet: FleetStore
    @ViewState private var selected: String? = nil
    @ViewState var route = ""
    @ViewState private var trail: [SettingsTarget] = []
    @ViewState private var revision = 0
    @ViewState private var anchorRevision = 0
    @ViewState private var dirty = false
    @ViewState private var saving = false
    @ViewState private var pending: (() -> Void)? = nil
    @ViewState private var search = ""
    @ViewState private var cursor: Int? = nil
    @ViewState private var connectedPage: [String] = []
    @Binding var lastPage: String
    @FocusState private var searching: Bool
    @Environment(\.closeLoftWindow) private var closeWindow
    @Environment(\.controlActiveState) private var activeState

    private var profile: ServerProfile? {
        let preferred = selected ?? fleet.workspaceServerId
        return fleet.profiles.first { $0.id == preferred } ?? fleet.profiles.first
    }
    private var usable: [String] {
        AgentSettingsContext.choices(profile.flatMap { fleet.agentsByServer[$0.id] } ?? [], personal: true)
    }
    private var user: PublicUser? { profile.flatMap { fleet.currentUserByServer[$0.id] } }
    private var pages: [SettingsPage] { SettingsPage.pages(server: profile?.id, user: user) }
    private var target: SettingsTarget { SettingsTarget(route).resolved(in: pages, usable: usable) }

    var body: some View {
        let pages = self.pages
        let current = target
        let page = pages.first { $0.id == current.page } ?? .device
        let root = pages.first { $0.id == page.root } ?? page
        let tabs = pages.filter { $0.root == page.root && $0.tab != nil && page.tab != nil &&
            ($0.id != "defaults" || current.engine.map { usable.contains($0) } == true) }
        HStack(spacing: 0) {
            directory(current: page).disabled(saving)
            Divider()
            VStack(spacing: 0) {
                HStack(spacing: 10) {
                    if !trail.isEmpty || page.parent == "experts" {
                        Button(action: back) { Image(systemName: "chevron.left").frame(width: 24, height: 24).contentShape(Rectangle()) }
                            .buttonStyle(.plain).keyboardShortcut("[", modifiers: .command).accessibilityLabel("返回原页面").help("返回原页面")
                    }
                    Text(root.label).font(.system(size: 18, weight: .semibold)).lineLimit(1)
                    if !page.local && page.id != "experts" {
                        Text(page.id == "quota" ? "此 Mac" : page.admin || (page.id == "usage" && user?.role == "admin") ? "本实例" : "我的账号")
                            .font(.caption).foregroundStyle(.secondary).fixedSize()
                    }
                    Spacer()
                    if page.local { Label("此 Mac", systemImage: "desktopcomputer").foregroundStyle(.secondary) }
                    else if let profile { serverMenu(profile) }
                }.padding(.horizontal, 22).frame(height: 58).disabled(saving)
                if tabs.count > 1 {
                    Picker(root.label, selection: Binding(get: { page.id }, set: { id in
                        navigate(id + (current.engine.map { "/" + $0 } ?? ""), mode: .tab)
                    })) {
                        ForEach(tabs) { tab in Text(tab.tab ?? tab.label).tag(tab.id) }
                    }.labelsHidden().pickerStyle(.segmented).fixedSize().disabled(saving)
                        .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 22).padding(.bottom, 14)
                }
                Divider()
                Group {
                    if page.local { DeviceSettings(fleet: fleet, page: page.id) }
                    else if let profile { serverPage(profile, page: page, current: current) }
                }.frame(maxWidth: .infinity, maxHeight: .infinity)
            }
            .background(Color(nsColor: .windowBackgroundColor))
        }
        .frame(minWidth: 816, idealWidth: 980, maxWidth: .infinity, minHeight: 590, idealHeight: 710, maxHeight: .infinity)
        .navigationTitle("设置")
        .environment(\.openSettingsPage, { path in if path == ".." { back() } else { navigate(path, mode: .follow) } })
        .background(SettingsCloseGuard(dirty: dirty, saving: saving) { close in
            guard pending == nil else { return }
            pending = {
                revision += 1
                Task { @MainActor in await Task.yield(); close() }
            }
        })
        .onPreferenceChange(SettingsDirty.self) { [binding = $dirty] changed in binding.wrappedValue = changed }
        .onPreferenceChange(SettingsSaving.self) { [binding = $saving] changed in binding.wrappedValue = changed }
        .alert("有修改还没保存", isPresented: Binding(get: { pending != nil }, set: { if !$0 { pending = nil } }), presenting: pending) { proceed in
            Button("取消", role: .cancel) { pending = nil }
            Button("不保存", role: .destructive) { pending = nil; dirty = false; proceed() }
        } message: { _ in Text("离开后将丢弃当前表单的修改。") }
        .onAppear {
            fleet.activeSettingsServer = profile?.id
            if selected == nil { selected = profile?.id }
            if route.isEmpty { route = profile == nil ? "profiles" : lastPage.isEmpty ? "account" : lastPage }
        }
        .onChange(of: activeState) { _, state in fleet.activeSettingsServer = state == .key ? profile?.id : nil }
        .onDisappear { fleet.activeSettingsServer = nil }
        .onChange(of: fleet.showAdminCenterSheet, initial: true) { _, requested in
            if requested {
                if let server = fleet.workspaceServerId { navigate("bots", server: server) }
                fleet.showAdminCenterSheet = false
            }
        }
        .onChange(of: fleet.settingsDestination, initial: true) { _, destination in
            guard let destination else { return }
            fleet.settingsDestination = nil
            if let page = destination.page {
                navigate(page + (destination.engine.map { "/" + $0 } ?? ""), mode: .follow, server: destination.server)
            } else if destination.server != profile?.id {
                navigate(target.page, server: destination.server)
            }
        }
        .onChange(of: profile?.id) { _, value in
            fleet.activeSettingsServer = value
            selected = value
            trail.removeAll()
            if value == nil { route = "profiles" }
        }
        .onChange(of: [user?.id, user?.role]) { _, _ in
            trail.removeAll(); pending = nil
            if user != nil { route = target.path }
        }
        .onExitCommand {
            if !search.isEmpty { search = "" }
            else if searching { searching = false }
            else if !trail.isEmpty || page.parent == "experts" { back() }
            else { closeWindow() }
        }
    }

    @ViewBuilder private func serverPage(_ profile: ServerProfile, page: SettingsPage, current: SettingsTarget) -> some View {
        let status = fleet.statuses[profile.id]
        let connected = status?.isConnected == true
        let identity = [profile.id, user?.id ?? "", user?.role ?? "", page.id, String(revision)]
        let transient: Bool = switch status {
        case .connecting, .probing, .error, .offline: true
        default: false
        }
        if user != nil && (connected || (transient && connectedPage == identity)) {
            ScrollViewReader { proxy in
                content(page: page.id, server: profile.id)
                    .id(identity).disabled(!connected)
                    .environment(\.settingsAnchor, current.section)
                    .environment(\.settingsEngineChanged, { id in
                        guard target.page == page.id, target.engine != id else { return }
                        route = page.id + "/" + id
                        lastPage = route
                    })
                    .onChange(of: identity, initial: true) { if connected { connectedPage = identity } }
                    .onPreferenceChange(SettingsReveal.self) { key in
                        guard let key else { return }
                        Task { @MainActor in
                            if target == current { proxy.scrollTo(key) }
                        }
                    }
                    .task(id: anchorRevision) {
                        guard let key = current.section, page.id != "bots" else { return }
                        await Task.yield()
                        if !Task.isCancelled { proxy.scrollTo(key) }
                    }
                    .safeAreaInset(edge: .top) {
                        if !connected {
                            HStack {
                                Label("连接中断，已保留当前页面", systemImage: "wifi.slash")
                                Spacer()
                                Button("重新连接") { Task { await fleet.connectServer(profile) } }
                            }.padding(10).background(.bar)
                        }
                    }
            }
        } else { disconnected(profile) }
    }

    private enum Navigation { case root, follow, tab, back }

    private func back() {
        if let previous = trail.last { navigate(previous.path, mode: .back) }
        else if target.engine != nil { navigate("experts") }
        else { closeWindow() }
    }

    private func navigate(_ path: String, mode: Navigation = .root, server: String? = nil) {
        guard !saving, pending == nil else { return }
        let nextServer = server ?? profile?.id
        if let nextServer, !fleet.profiles.contains(where: { $0.id == nextServer }) { return }
        let choices = AgentSettingsContext.choices(nextServer.flatMap { fleet.agentsByServer[$0] } ?? [], personal: true)
        let permitted = SettingsPage.pages(server: nextServer, user: nextServer.flatMap { fleet.currentUserByServer[$0] })
        let next = SettingsTarget(path).resolved(in: permitted, usable: choices)
        let old = target
        let switching = nextServer != profile?.id
        let replacing = switching || old.page != next.page || (next.engine != nil && next.engine != old.engine) ||
            (next.page == "bots" && next.section != nil && next != old)
        let apply = {
            if switching || mode == .root { trail.removeAll() }
            else if mode == .back { _ = trail.popLast() }
            else if mode == .follow && replacing {
                if let index = trail.firstIndex(of: next) { trail.removeSubrange(index...) }
                else { trail.append(old) }
            }
            if replacing { revision += 1 }
            if next.section != nil { anchorRevision += 1 }
            selected = nextServer
            let keepSelection = !replacing && next.section == nil && (old.engine != nil || old.page == "bots")
            route = keepSelection ? old.path : next.path
            lastPage = next.page == "bots" ? "bots" : next.engine.map { next.page + "/" + $0 } ?? next.page
            search = ""; searching = false
        }
        if dirty && replacing { pending = apply } else { apply() }
    }

    private func switchTo(_ server: ServerProfile) {
        if profile?.id != server.id { navigate(target.page, server: server.id) }
    }

    private func directory(current: SettingsPage) -> some View {
        let results = SettingsPage.search(search, in: pages, usable: usable)
        let currentPath = target.path
        let filtering = !search.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let active = cursor.flatMap { results.indices.contains($0) ? results[$0].id : nil }
        return VStack(spacing: 10) {
            HStack(spacing: 6) {
                Button { searching = true } label: { Image(systemName: "magnifyingglass").foregroundStyle(.secondary) }
                    .accessibilityLabel("搜索设置").buttonStyle(.plain).keyboardShortcut("f", modifiers: .command)
                TextField("搜索设置和工具", text: $search).textFieldStyle(.plain).focused($searching)
                    .onSubmit { if let path = active ?? results.first?.id { navigate(path) } }
                    .onChange(of: search) { cursor = nil }
                    .onKeyPress(.downArrow) {
                        if !results.isEmpty { cursor = min((cursor ?? -1) + 1, results.count - 1) }
                        return .handled
                    }
                    .onKeyPress(.upArrow) { cursor = (cursor ?? 0) > 0 ? (cursor ?? 0) - 1 : nil; return .handled }
                if !search.isEmpty {
                    Button { search = ""; searching = true } label: { Image(systemName: "xmark.circle.fill").foregroundStyle(.secondary) }
                        .buttonStyle(.plain).accessibilityLabel("清除搜索")
                }
            }.padding(8).background(.quaternary.opacity(0.6), in: RoundedRectangle(cornerRadius: 9))
                .padding(.horizontal, 12).padding(.top, 12)
            ScrollViewReader { scroll in
                ScrollView {
                    VStack(alignment: .leading, spacing: 2) {
                        if results.isEmpty { Text("没有匹配的设置").foregroundStyle(.secondary).padding() }
                        ForEach(Array(results.enumerated()), id: \.element.id) { i, hit in
                            if !filtering && (i == 0 || results[i - 1].page.group != hit.page.group) {
                                Text(hit.page.group).font(.caption.weight(.medium)).foregroundStyle(.secondary)
                                    .padding(.top, i == 0 ? 2 : 12).padding(.horizontal, 10).padding(.bottom, 4)
                            }
                            SettingsLink(hit: hit, filtering: filtering, selected: hit.id == (active ?? (filtering ? currentPath : current.root))) {
                                navigate(hit.id)
                            }.id(hit.id)
                        }
                    }.padding(.horizontal, 10).padding(.bottom, 16)
                }
                .onChange(of: active) { if let active { scroll.scrollTo(active) } }
                .onChange(of: search) { if let first = results.first { scroll.scrollTo(filtering ? first.id : current.root) } }
                .onChange(of: current.id, initial: true) { if !filtering { scroll.scrollTo(current.root) } }
            }
        }.frame(width: 214).background(.regularMaterial)
    }

    @ViewBuilder private func serverMenu(_ profile: ServerProfile) -> some View {
        if (2...3).contains(fleet.profiles.count) {
            HStack(spacing: 2) {
                ForEach(fleet.profiles) { item in
                    Button { switchTo(item) } label: {
                        HStack(spacing: 6) {
                            Circle().fill(fleet.statuses[item.id]?.isConnected == true ? .green : .orange).frame(width: 6, height: 6)
                            Text(item.name).lineLimit(1).truncationMode(.middle)
                        }.frame(minWidth: 60, maxWidth: 94).padding(.vertical, 5)
                            .background(profile.id == item.id ? Color(nsColor: .controlBackgroundColor) : .clear,
                                        in: RoundedRectangle(cornerRadius: 7))
                            .contentShape(Rectangle())
                    }.buttonStyle(.plain).help(item.name).accessibilityLabel(item.name)
                        .accessibilityAddTraits(profile.id == item.id ? .isSelected : [])
                }
            }.padding(3).background(.quaternary, in: RoundedRectangle(cornerRadius: 10))
            .contextMenu { manageConnections }
        } else {
            Menu {
                ForEach(fleet.profiles) { server in
                    Button { switchTo(server) } label: {
                        let account = fleet.currentUserByServer[server.id]?.name ?? "未连接"
                        Label("\(server.name) · \(account)", systemImage: profile.id == server.id ? "checkmark" : "server.rack")
                    }
                }
                Divider()
                manageConnections
            } label: {
                Text(profile.name).lineLimit(1).truncationMode(.middle)
            }.menuStyle(.borderlessButton).frame(width: 104).accessibilityLabel("切换设置服务器")
        }
    }

    private var manageConnections: some View {
        Button("管理服务器连接…") { navigate("profiles", mode: .follow) }
    }

    private func disconnected(_ profile: ServerProfile) -> some View {
        ContentUnavailableView {
            Label("未连接到「\(profile.name)」", systemImage: "network.slash")
        } actions: {
            Button("管理连接") { navigate("profiles", mode: .follow) }
            Button("重新连接") { Task { await fleet.connectServer(profile) } }.buttonStyle(.borderedProminent)
        }
    }

    @ViewBuilder private func content(page: String, server: String) -> some View {
        switch page {
        case "account", "notifications", "memory", "memory-prefs", "memory-data":
            PersonalSettings(fleet: fleet, server: server, page: page)
        case "experts", "defaults", "engines", "commands":
            AgentSettings(fleet: fleet, server: server, page: page, preferredEngine: target.engine)
        case "bots":
            BotSettingsBrowser(fleet: fleet, server: server, destination: target.section) { path in
                if target.page == "bots", profile?.id == server { route = "bots/" + path }
            }
        case "skills": AdminCenterSheet(serverProfileId: server, fleet: fleet, section: .skills)
        case "mcp": AdminCenterSheet(serverProfileId: server, fleet: fleet, section: .mcp)
        case "users": AdminCenterSheet(serverProfileId: server, fleet: fleet, section: .users)
        case "usage", "quota", "quota-query": UsageSettings(fleet: fleet, server: server, page: page)
        case "weixin", "bindings", "feishu", "links", "memory-sync", "memo-sync":
            ConnectionSettings(fleet: fleet, server: server, page: page)
        default: InstanceSettings(fleet: fleet, server: server, page: page)
        }
    }
}

private struct SettingsLink: View {
    let hit: SettingsHit
    let filtering: Bool
    let selected: Bool
    let action: () -> Void
    @ViewState private var hovered = false
    var body: some View {
        let page = hit.page
        Button(action: action) {
            HStack(spacing: 10) {
                Group {
                    if page.id == "weixin" { MessageGlyph.weixin.image(17) }
                    else if page.id == "bindings" { MessageGlyph.feishu.image(17) }
                    else { Image(systemName: page.icon).foregroundStyle(selected ? SidebarPalette.text : SidebarPalette.soft) }
                }.frame(width: 18)
                VStack(alignment: .leading, spacing: 3) {
                    Text(hit.title).font(.system(size: 13, weight: selected ? .medium : .regular))
                    if filtering { Text(hit.breadcrumb).font(.caption).foregroundStyle(.secondary) }
                }.fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
            }.padding(.vertical, filtering ? 7 : 0).frame(minHeight: 32).padding(.horizontal, 10).contentShape(Rectangle())
                .background(selected ? SidebarPalette.text.opacity(0.15) : hovered ? SidebarPalette.hover : .clear,
                            in: RoundedRectangle(cornerRadius: 8))
        }.buttonStyle(.plain).onHover { hovered = $0 }.accessibilityAddTraits(selected ? .isSelected : [])
    }
}
