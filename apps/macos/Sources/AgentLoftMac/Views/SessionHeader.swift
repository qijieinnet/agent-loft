import AppKit
import LoftKit
import SwiftUI

// Keep the empty part of the title bar draggable without intercepting controls.
struct DragRegion: NSViewRepresentable {
    final class Region: NSView {
        override func mouseDown(with event: NSEvent) { window?.performDrag(with: event) }
    }
    func makeNSView(context: Context) -> Region {
        let view = Region()
        view.identifier = NSUserInterfaceItemIdentifier("SessionTitleBar")
        return view
    }
    func updateNSView(_ nsView: Region, context: Context) {}
}

struct SessionHeader<Icon: View, Card: View, Tabs: View, Actions: View>: View {
    let title: String
    let detached: Bool
    var avatarAtTrailingEdge = false
    var doubleAction: (() -> Void)? = nil
    @ViewBuilder let icon: () -> Icon
    @ViewBuilder let card: () -> Card
    @ViewBuilder let tabs: () -> Tabs
    @ViewBuilder let actions: () -> Actions

    var body: some View {
        HStack(spacing: 6) {
            if !avatarAtTrailingEdge { SessionAvatar(title: title, doubleAction: nil, icon: icon, card: card) }
            Text(title).font(.system(size: 15, weight: .semibold)).lineLimit(1)
                .truncationMode(.tail).help(title).allowsHitTesting(false)
            tabs()
            Spacer(minLength: 8)
            if avatarAtTrailingEdge { SessionAvatar(title: title, doubleAction: doubleAction, icon: icon, card: card) }
            actions()
        }
        .padding(.leading, detached ? 82 : 10)
        .padding(.trailing, 12)
        .frame(height: 44)
        .background(DragRegion())
    }
}

private struct SessionAvatar<Icon: View, Card: View>: View {
    let title: String
    let doubleAction: (() -> Void)?
    @ViewBuilder let icon: () -> Icon
    @ViewBuilder let card: () -> Card
    @ViewState private var hovered = false
    @ViewState private var inside = false
    @ViewState private var visible = false
    @ViewState private var pinned = false
    @ViewState private var timer: Task<Void, Never>? = nil
    @ViewState private var tap: Task<Void, Never>? = nil

    var body: some View {
        Button(action: activate) {
            icon().frame(width: 30, height: 30)
                .background(hovered || visible ? SidebarPalette.hover : .clear, in: Circle())
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("\(title) 信息")
        .accessibilityAction { toggleCard() }
        .accessibilityHint(doubleAction == nil ? "" : "双击开启新对话并保留聊天记录")
        .onHover { hovered = $0; update() }
        .popover(isPresented: $visible, arrowEdge: .bottom) {
            card().onHover { inside = $0; update() }
        }
        .onChange(of: visible) { _, shown in
            if !shown { pinned = false; inside = false; timer?.cancel() }
        }
        .onDisappear { timer?.cancel(); tap?.cancel(); tap = nil; visible = false }
    }

    private func toggleCard() {
        timer?.cancel()
        pinned.toggle()
        visible = pinned
    }

    private func activate() {
        timer?.cancel()
        guard let doubleAction, NSApp.currentEvent?.type != .keyDown else { toggleCard(); return }
        if let tap {
            tap.cancel()
            self.tap = nil
            visible = false
            pinned = false
            doubleAction()
        } else {
            // Match Web's 320 ms double-tap window; don't open a popover under the second click.
            tap = Task { @MainActor in
                do { try await Task.sleep(for: .milliseconds(320)) } catch { return }
                self.tap = nil
                toggleCard()
            }
        }
    }

    private func update() {
        timer?.cancel()
        guard tap == nil, !pinned, (hovered || inside) != visible else { return }
        let opening = hovered || inside
        timer = Task { @MainActor in
            do { try await Task.sleep(for: .milliseconds(opening ? 250 : 200)) } catch { return }
            visible = opening
        }
    }
}

struct SessionMenu<Content: View>: View {
    @ViewBuilder let content: () -> Content
    @ViewState private var hovered = false
    var body: some View {
        Menu(content: content) {
            Image(systemName: "ellipsis").font(.system(size: 16)).frame(width: 30, height: 30)
                .background(hovered ? SidebarPalette.hover : .clear, in: Circle()).contentShape(Circle())
        }
        .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
        .onHover { hovered = $0 }.accessibilityLabel("更多").help("更多")
    }
}

struct SessionIcon: View {
    let fleet: FleetStore
    let conv: ConversationSummary
    let bot: BotSummary?
    let size: CGFloat
    var engineSize: CGFloat = 18
    var body: some View {
        if let bot {
            if let avatar = bot.avatar, !avatar.isEmpty {
                SidebarAvatar(source: avatar, fallback: bot.displayEmoji, size: size)
            } else {
                ExpertMark(fleet: fleet, server: conv.serverProfileId, expert: bot.expert,
                           agent: bot.agent ?? conv.agent, size: size, engineSize: engineSize)
            }
        } else {
            ExpertMark(fleet: fleet, server: conv.serverProfileId, expert: fleet.sessionInfo[conv.id]?.expert,
                       agent: conv.agent, size: size, engineSize: engineSize)
        }
    }
}

struct ExpertMark: View {
    let fleet: FleetStore
    let server: String
    let expert: BotExpertBadge?
    let agent: String
    let size: CGFloat
    var engineSize: CGFloat = 14
    @ViewState private var image: NSImage? = nil

    var body: some View {
            Group {
                if let image {
                    Image(nsImage: image).resizable().scaledToFill().frame(width: size, height: size).clipShape(Circle())
                } else if let emoji = expert?.icon, !emoji.isEmpty {
                    SidebarAvatar(source: nil, fallback: emoji, size: size)
                } else {
                    EngineBrandIcon(agent: agent, size: engineSize, tint: SidebarPalette.soft)
                }
            }.task(id: expert?.avatar) {
                image = nil
                guard let id = expert?.id, let path = expert?.avatar, path.hasPrefix("/api/experts/\(id)/avatar"),
                      let api = try? fleet.sessionClient(server) else { return }
                let version = URLComponents(string: path)?.queryItems?.first { $0.name == "v" }?.value ?? ""
                if let data = try? await api.expertAvatar(id: id, version: version), !Task.isCancelled {
                    image = NSImage(data: data)
                }
            }
    }
}

private struct InfoCard<Icon: View, Rows: View>: View {
    let title: String
    let subtitle: String
    let description: String?
    let usage: TokenUsage?
    let scope: String
    @ViewBuilder let icon: () -> Icon
    @ViewBuilder let rows: () -> Rows

    var body: some View {
        VStack(alignment: .leading, spacing: 11) {
            HStack(spacing: 10) {
                icon().frame(width: 36, height: 36).background(ChatColor.soft, in: RoundedRectangle(cornerRadius: 10))
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).font(.headline).lineLimit(1)
                    Text(subtitle).font(.caption).foregroundStyle(.secondary).lineLimit(2)
                }
                Spacer(minLength: 0)
            }
            if let description, !description.isEmpty {
                Text(description).font(.callout).foregroundStyle(.secondary).lineLimit(3)
            }
            Divider()
            Grid(alignment: .leadingFirstTextBaseline, horizontalSpacing: 12, verticalSpacing: 6) {
                rows()
            }.font(.callout)
            Divider()
            TokenBreakdown(usage: usage, scope: scope)
        }.textSelection(.enabled).padding(16).frame(width: 316)
    }
}

private func infoRow(_ label: String, _ value: String) -> some View {
    GridRow {
        Text(label).foregroundStyle(.secondary).fixedSize()
        Text(value).lineLimit(2).truncationMode(.middle).help(value)
    }
}

struct ConversationInfoCard: View {
    let fleet: FleetStore
    let conv: ConversationSummary
    let bot: BotSummary?

    var body: some View {
        let server = conv.serverProfileId
        let info = fleet.sessionInfo[conv.id]
        let badge = info?.expert ?? bot?.expert
        let mine = fleet.expertsByServer[server]?.first { $0.id == badge?.id }
        let catalog = fleet.agentCatalogsByServer[server]?.first { $0.id == conv.agent }
        let engine = ChatModelFormatter.shortProviderLabel(id: conv.agent, label: catalog?.label)
        let model = ChatModelFormatter.displayModelName(agent: conv.agent, id: info?.runtimeModel ?? conv.model,
            models: catalog?.models ?? [], defaultModel: catalog?.defaults?.model)
        let expertName = badge?.name ?? engine
        let builtin = badge == nil || badge?.builtin == true
        let access = mine?.access ?? badge?.access
        let subtitle = bot.map {
            ($0.isShared == true ? "共享 Bot（\($0.members?.count ?? 0) 人）" : "个人 Bot") + " · " + expertName
        } ?? (builtin ? "内置专家" : badge?.missing == true ? "专家已删除或未共享" : "自定义专家 · \(engine)")
        let abilities = [mine?.webSearch != false ? "联网搜索" : nil,
                         mine?.webFetch != false && conv.agent == "claude" ? "读网页" : nil,
                         ["read":"读文件", "edit":"改文件", "exec":"跑命令"][access ?? ""]].compactMap { $0 }
        InfoCard(title: bot?.name ?? expertName, subtitle: subtitle,
                 description: [bot?.description, bot?.soul, mine?.description].compactMap { $0 }.first { !$0.isEmpty },
                 usage: info?.usage, scope: "本会话") {
            SessionIcon(fleet: fleet, conv: conv, bot: bot, size: 29, engineSize: 24)
        } rows: {
            infoRow("引擎", engine)
            infoRow("模型", [model, info?.runtimeEffort ?? conv.effort].compactMap { $0 }.joined(separator: " · "))
            infoRow("能力", builtin ? "所有工具" : abilities.isEmpty ? "只能聊天" : abilities.joined(separator: "、"))
            if access != "web", let cwd = conv.effectiveProjectDir { infoRow("工作目录", cwd) }
            if let branch = conv.worktreeBranch {
                infoRow("隔离工作树", branch + (info?.worktree?.baseBranch.map { " ← " + $0 } ?? ""))
            }
        }
    }
}

struct ChannelInfoCard: View {
    let fleet: FleetStore
    let server: String
    let channel: ChannelSummary
    @ViewState private var latest: ChannelSummary? = nil

    var body: some View {
        let ch = latest ?? channel
        let bots = ch.bots ?? []
        let kind = ch.isShared == true ? "共享群组（\(ch.userCount ?? 0) 人）" : "群组"
        InfoCard(title: ch.displayTitle, subtitle: kind + (bots.isEmpty ? "" : " · \(bots.count) 个 Bot"),
                 description: ch.displaySubtitle, usage: ch.usage, scope: "本群组") {
            ChannelBadgeView(channel: ch, size: 28)
        } rows: {
            if !bots.isEmpty {
                infoRow("成员", bots.map { $0.name + ($0.isLead == true && bots.count > 1 ? "（负责人）" : "") }.joined(separator: "、"))
            }
            if bots.count == 1, let bot = bots.first {
                if let agent = bot.agent { infoRow("引擎", ChatModelFormatter.shortProviderLabel(id: agent, label: nil)) }
                if let model = bot.model { infoRow("模型", [model, bot.effort].compactMap { $0 }.joined(separator: " · ")) }
            }
            if let cwd = ch.cwd ?? fleet.workspaceRoots[server], !cwd.isEmpty { infoRow("工作目录", cwd) }
            infoRow("记忆", ch.isolated == true ? "群组隔离" : "与个人共享")
            if bots.count > 1 { infoRow("路由", ch.autoRoute == true ? "负责人智能路由" : "默认由负责人回复") }
        }
        .task(id: channel.id) {
            latest = try? await fleet.sessionClient(server).channelPanel(channel.id).channel
        }
    }
}

private struct TokenBreakdown: View {
    let usage: TokenUsage?
    let scope: String

    var body: some View {
        let parts: [(String, Int, Color)] = [
            ("输入", usage?.input ?? 0, .blue), ("缓存写入", usage?.cacheWrite ?? 0, .orange),
            ("缓存读取", usage?.cacheRead ?? 0, .teal), ("输出", usage?.output ?? 0, .purple)
        ].filter { $0.1 > 0 }
        let total = parts.reduce(0) { $0 + $1.1 }
        if total == 0 {
            Text("\(scope)还没有 token 用量记录").font(.caption).foregroundStyle(.secondary)
        } else {
            VStack(spacing: 6) {
                HStack { Text("\(scope) Token"); Spacer(); Text(total.formatted()).bold() }
                GeometryReader { geometry in
                    HStack(spacing: 0) {
                        ForEach(parts.indices, id: \.self) { i in
                            parts[i].2.frame(width: geometry.size.width * CGFloat(parts[i].1) / CGFloat(total))
                        }
                    }
                }.frame(height: 6).clipShape(Capsule()).padding(.vertical, 2)
                ForEach(parts.indices, id: \.self) { i in
                    let part = parts[i]
                    let percent = Double(part.1) * 100 / Double(total)
                    HStack(spacing: 6) {
                        Circle().fill(part.2).frame(width: 7, height: 7)
                        Text(part.0)
                        if part.0 == "输出", let n = usage?.reasoning, n > 0 {
                            Text("含推理 \(n.formatted())").foregroundStyle(.secondary)
                        }
                        Spacer()
                        Text(part.1.formatted())
                        Text(percent < 1 ? "<1%" : "\(Int(percent.rounded()))%")
                            .foregroundStyle(.secondary).frame(width: 36, alignment: .trailing)
                    }.font(.caption)
                }
                if let usd = usage?.costUsd, usd > 0 {
                    Text("按 API 价格约 $\(usd, specifier: "%.2f")").font(.caption).foregroundStyle(.secondary)
                        .frame(maxWidth: .infinity, alignment: .trailing)
                }
            }.monospacedDigit()
        }
    }
}
