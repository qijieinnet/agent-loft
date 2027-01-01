import Foundation
import LoftKit

struct SidebarLanding: Equatable {
    let tab: WorkspaceTab
    let topic: String?
}

struct SidebarActivity: Equatable {
    var pending = 0
    var busy = 0
}

extension FleetStore {
    var sidebarPreferenceProfile: ServerProfile? {
        guard let id = selectedServerFilterId else { return profiles.first }
        return profiles.first { $0.id == id }
    }

    var sidebarProfiles: [ServerProfile] {
        guard selectedServerFilterId != nil else { return profiles }
        return sidebarPreferenceProfile.map { [$0] } ?? []
    }

    var sidebarManager: String? {
        guard let id = sidebarPreferenceProfile?.id, currentUserByServer[id]?.role == "admin" else { return nil }
        return id
    }

    func pendingCount(on id: String) -> Int {
        pendingInteractionsByServer[id]?.count(where: { $0.settled == nil }) ?? 0
    }

    var otherServerPending: Int {
        guard let selectedServerFilterId else { return 0 }
        return profiles.reduce(into: 0) { count, profile in
            if profile.id != selectedServerFilterId { count += pendingCount(on: profile.id) }
        }
    }

    // A running group can also have a conversation record. Match Web reportDesktop, not their sum.
    func sidebarActivity() -> [String: SidebarActivity] {
        var result: [String: SidebarActivity] = [:]
        for conv in conversations where conv.busy { result[conv.serverProfileId, default: .init()].busy += 1 }
        for profile in profiles {
            let id = profile.id
            let groups = channelsByServer[id]?.count(where: { $0.busy == true }) ?? 0
            result[id] = SidebarActivity(pending: pendingCount(on: id), busy: max(groups, result[id]?.busy ?? 0))
        }
        return result
    }

    // First visit only. A previously open tab keeps its own selected topic when switching back.
    func sidebarLanding(on server: String) -> SidebarLanding? {
        var best: SidebarLanding?
        var running = false
        var latest: Int64 = -1
        func consider(_ tab: WorkspaceTab, topic: String? = nil, at: Int64, busy: Bool) {
            guard (busy != running ? busy : at > latest) else { return }
            best = SidebarLanding(tab: tab, topic: topic)
            running = busy
            latest = at
        }
        let botKeys = Set((botsByServer[server] ?? []).flatMap(\.allConvKeys))
        for conv in conversations where conv.serverProfileId == server {
            let info = sessionInfo[conv.id]
            guard info?.hidden != true, info?.botThreadArchivedAt == nil,
                  conv.botRole != "channel", conv.botRole != "analysis", conv.botRole != "delegation",
                  conv.botId == nil || botKeys.contains(conv.key) else { continue }
            consider(.conversation(serverProfileId: server, convKey: conv.key), at: conv.updatedAt, busy: conv.busy)
        }
        for group in channelsByServer[server] ?? [] where group.archivedAt == nil {
            let tab = WorkspaceTab.channel(serverProfileId: server, channelId: group.id)
            let topics = group.topics ?? []
            let message = max(group.mainState?.lastMessageAt ?? 0, group.lastMessage?.createdAt ?? 0)
            let mainAt = topics.contains(where: { $0.archivedAt == nil })
                ? (message > 0 ? message : group.createdAt ?? group.updatedAt ?? 0)
                : max(message, group.updatedAt ?? 0, group.createdAt ?? 0)
            consider(tab, at: mainAt, busy: group.mainState?.busy ?? group.busy ?? false)
            for topic in topics where topic.archivedAt == nil {
                consider(tab, topic: topic.id, at: max(topic.lastMessageAt ?? 0, topic.updatedAt ?? 0, topic.createdAt ?? 0),
                         busy: topic.busy == true)
            }
        }
        return best
    }
}
