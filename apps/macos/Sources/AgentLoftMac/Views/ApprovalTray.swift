import LoftKit
import SwiftUI

/// Background approvals share the same decision logic as the cards inside a conversation.
struct ApprovalSource: Identifiable {
    let id: String
    let tab: WorkspaceTab
    let topic: String?
    let title: String
    let items: [InteractionRecord]
    let inline: Bool

    @MainActor static func pending(in fleet: FleetStore, includeAllServers: Bool = false) -> [Self] {
        var entries: [Self] = []
        for profile in fleet.profiles {
            let server = profile.id
            if !includeAllServers, let selected = fleet.selectedServerFilterId, selected != server { continue }
            let approvals = fleet.pendingInteractionsByServer[server]?.filter { $0.spec.kind == "approval" } ?? []
            for group in InteractionGroup.pending(approvals) {
                guard let first = group.items.first else { continue }
                let key = first.convKey
                let tab: WorkspaceTab
                let inline: Bool
                var parts: [String] = []
                if (includeAllServers || fleet.selectedServerFilterId == nil) && fleet.profiles.count > 1 { parts.append(profile.name) }
                let channelID = key.hasPrefix("ch:") ? key.split(separator: ":").dropFirst().first.map(String.init)
                    : key.hasPrefix("channel/") ? String(key.dropFirst("channel/".count)) : nil
                if let channelID {
                    tab = .channel(serverProfileId: server, channelId: channelID)
                    let channel = fleet.channelsByServer[server]?.first { $0.id == channelID }
                    inline = fleet.activeTab == tab && channel != nil &&
                        first.channelTopic == fleet.channelTopicIdByKey["\(server)::ch::\(channelID)"]
                    parts.append("#" + (channel?.displayTitle ?? channelID))
                    if let topic = first.channelTopic {
                        parts.append(channel?.topics?.first { $0.id == topic }?.title ?? "已归档话题")
                    }
                    if let bot = first.ownerName(in: channel) { parts.append(bot) }
                } else {
                    tab = .conversation(serverProfileId: server, convKey: key)
                    inline = fleet.activeTab == tab
                    let name = fleet.tabTitle(for: tab)
                    if let bot = fleet.botsByServer[server]?.first(where: { $0.allConvKeys.contains(key) }),
                       name != bot.name { parts.append(bot.name) }
                    parts.append(name)
                }
                let uid = first.isBatchableApproval ? "batch:\(key)" : "single:\(first.id)"
                entries.append(Self(id: "\(server)::\(uid)", tab: tab, topic: first.channelTopic,
                                    title: parts.joined(separator: " · "), items: group.items, inline: inline))
            }
        }
        return entries
    }

    @MainActor func open(in fleet: FleetStore) async {
        switch tab {
        case .conversation(let server, let key):
            await fleet.openConversation(serverProfileId: server, convKey: key)
        case .channel(let server, let channel):
            fleet.channelTopicIdByKey["\(server)::ch::\(channel)"] = topic
            await fleet.openChannel(serverProfileId: server, channelId: channel)
        }
    }
}

struct ApprovalTray: View {
    let fleet: FleetStore
    @Environment(\.colorScheme) private var scheme
    @ViewState private var folded = Set<String>()

    var body: some View {
        let all = ApprovalSource.pending(in: fleet)
        let entries = all.filter { !$0.inline }
        let expanded = entries.contains { !folded.contains($0.id) }
        GeometryReader { bounds in
            if !entries.isEmpty {
                let width = min(420, max(0, bounds.size.width - 24))
                let height = max(42, min(bounds.size.height * 0.56, bounds.size.height - 170))
                let limit = min(200, bounds.size.height * 0.24)
                let shape = RoundedRectangle(cornerRadius: expanded ? 16 : 22)
                VStack(spacing: 0) {
                    toggle(entries, expanded: expanded)
                    if expanded {
                        ViewThatFits(in: .vertical) {
                            rows(entries, limit: limit).fixedSize(horizontal: false, vertical: true)
                            ScrollView { rows(entries, limit: limit) }
                        }
                        .frame(maxHeight: height - 42)
                        .fixedSize(horizontal: false, vertical: true)
                    }
                }
                .frame(width: expanded ? width : nil)
                .foregroundStyle(SidebarPalette.text)
                .background(ChatColor.background)
                .clipShape(shape)
                .overlay(shape.strokeBorder(ApprovalPalette.border(scheme)).allowsHitTesting(false))
                .shadow(color: .black.opacity(0.14), radius: 20, y: 10)
                .padding(.top, 60).padding(.trailing, 12)
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topTrailing)
            }
        }
        // A request seen inline comes back collapsed when the reader changes conversations.
        .onChange(of: all.map { $0.id + ($0.inline ? ":inline" : ":tray") }, initial: true) {
            folded.formIntersection(all.map(\.id))
            folded.formUnion(all.filter(\.inline).map(\.id))
        }
    }

    private func toggle(_ entries: [ApprovalSource], expanded: Bool) -> some View {
        Button {
            if expanded { folded.formUnion(entries.map(\.id)) }
            else { folded.subtract(entries.map(\.id)) }
        } label: {
            HStack(spacing: 7) {
                Image(systemName: "shield")
                Text("待授权")
                Text("\(entries.reduce(0) { $0 + $1.items.count })")
                    .font(.system(size: 12).monospacedDigit())
                    .padding(.horizontal, 5).frame(minWidth: 20, minHeight: 20)
                    .background(ApprovalPalette.border(scheme), in: Capsule())
                if expanded {
                    Spacer(minLength: 0)
                    Text(entries.count > 1 ? "全部收起" : "收起")
                        .font(.system(size: 12)).foregroundStyle(SidebarPalette.soft)
                }
                Image(systemName: expanded ? "chevron.up" : "chevron.down").font(.system(size: 11))
            }
            .font(.system(size: 14, weight: .semibold))
            .padding(.horizontal, 14).frame(height: 42)
            .background(ApprovalPalette.background(scheme))
            .contentShape(Rectangle())
        }.buttonStyle(.plain)
    }

    private func rows(_ entries: [ApprovalSource], limit: CGFloat) -> some View {
        VStack(spacing: 0) {
            ForEach(entries) { entry in
                let server = entry.tab.serverProfileId
                let closed = folded.contains(entry.id)
                if entry.id != entries.first?.id { Divider() }
                HStack(spacing: 7) {
                    Button { Task { await entry.open(in: fleet) } } label: {
                        HStack(spacing: 7) {
                            Image(systemName: "bubble.left")
                            Text(verbatim: entry.title).lineLimit(1)
                            Image(systemName: "arrow.right").font(.system(size: 11))
                        }.frame(minHeight: 36).contentShape(Rectangle())
                    }.buttonStyle(.plain).help("打开「\(entry.title)」")
                    Spacer(minLength: 0)
                    if entries.count > 1 {
                        Button {
                            if closed { folded.remove(entry.id) } else { folded.insert(entry.id) }
                        } label: {
                            HStack(spacing: 7) {
                                if closed {
                                    Text(verbatim: entry.items.count > 1 ? "\(entry.items.count) 项待授权" : entry.items.first?.spec.title ?? "")
                                        .lineLimit(1).frame(maxWidth: 180)
                                }
                                Image(systemName: closed ? "chevron.down" : "chevron.up")
                            }.frame(minWidth: 36, minHeight: 36).contentShape(Rectangle())
                        }.buttonStyle(.plain).help(closed ? "展开此授权" : "收起此授权")
                    }
                }
                .font(.system(size: 13)).foregroundStyle(SidebarPalette.soft)
                .padding(.leading, 14).padding(.trailing, 7).padding(.vertical, 2)
                if !closed {
                    ApprovalCard(items: entry.items, owner: nil, isAdmin: fleet.currentUserByServer[server]?.role == "admin",
                                 trayLimit: limit) { ids, decision in
                        await fleet.submitApproval(serverProfileId: server, ids: ids, decision: decision)
                    }
                }
            }
        }
    }
}
