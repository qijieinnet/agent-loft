import LoftKit
import SwiftUI

struct ChannelActions: View {
    let fleet: FleetStore
    let server: String
    let channel: ChannelSummary
    @Environment(\.workspacePanel) private var workspace
    @ViewState private var archive = false
    @ViewState private var opening = false

    var body: some View {
        SessionMenu {
            Button("新建并行话题", systemImage: "plus") { create("topic") }
            if channel.canReadOnlyTopic == true {
                Button("新建只读话题", systemImage: "eye") { create("read") }
                Button("新建独立问答", systemImage: "questionmark.bubble") { create("ask") }
            }
            if let count = channel.archivedTopicCount, count > 0 {
                Button("已归档话题（\(count)）", systemImage: "clock") { archive = true }
            }
            Divider()
            Button("开启新对话", systemImage: "bubble.left") {
                fleet.startWorkspaceSession(.init(server: server, kind: .channel, id: channel.id))
            }
            Button("压缩上下文", systemImage: "arrow.down.right.and.arrow.up.left") {
                fleet.startWorkspaceSession(.init(server: server, kind: .channel, id: channel.id), compact: true)
            }
            Divider()
            Button(workspace.open ? "收起群组设置" : "群组设置", systemImage: "gearshape") { workspace.toggle() }
            Button("成员 Bot", systemImage: "person.2") { workspace.show(.bots) }
            Button("状态本与记忆", systemImage: "book.closed") { workspace.show(.memory) }
            Button("定时与任务", systemImage: "clock") { workspace.show(.tasks) }
        }
        .disabled(opening)
        .loftWindow("已归档话题 · " + channel.displayTitle, isPresented: $archive) {
            ChannelArchiveSheet(fleet: fleet, server: server, channel: channel)
        }
    }

    private func create(_ mode: String) {
        opening = true
        Task {
            defer { opening = false }
            do { try await fleet.openChannelTopic(server: server, channel: channel, mode: mode) }
            catch { fleet.lastActionError = error.localizedDescription }
        }
    }
}

extension FleetStore {
    func openChannelTopic(server: String, channel: ChannelSummary, mode: String = "topic", restore: String? = nil) async throws {
        let key = "\(server)::ch::\(channel.id)"
        let previous = channelTopicIdByKey[key]
        let topic = try await sessionClient(server).openTopic(channel: channel.id, restore: restore, mode: mode)
        if let index = channelsByServer[server]?.firstIndex(where: { $0.id == channel.id }),
           var item = channelsByServer[server]?[index], item.topics?.contains(where: { $0.id == topic.id }) != true {
            item.topics = (item.topics ?? []) + [topic]
            channelsByServer[server]?[index] = item
        }
        if previous == channelTopicIdByKey[key] {
            await selectChannelTopic(serverProfileId: server, channelId: channel.id, topicId: topic.id)
        }
        await refreshBootstrap(for: server)
    }
}

struct SessionSheet<Content: View>: View {
    let title: String
    let busy: Bool
    let error: String?
    @ViewBuilder let content: () -> Content
    var body: some View {
        VStack(spacing: 0) {
            if busy { ProgressView().progressViewStyle(.linear) }
            if let error { Text(error).foregroundStyle(.red).textSelection(.enabled).padding(10) }
            Form { content() }.formStyle(.grouped).disabled(busy)
        }.frame(minWidth: 480, idealWidth: 520, minHeight: 400, idealHeight: 510).navigationTitle(title).loftScrollbars()
    }
}

private struct ChannelArchiveSheet: View {
    @Environment(\.closeLoftWindow) private var dismiss
    let fleet: FleetStore
    let server: String
    let channel: ChannelSummary
    @ViewState private var topics: [ChannelTopicItem] = []
    @ViewState private var busy = false
    @ViewState private var error: String? = nil

    var body: some View {
        SessionSheet(title: "已归档话题 · " + channel.displayTitle, busy: busy, error: error) {
            if topics.isEmpty && !busy { Text("暂无已归档话题").foregroundStyle(.secondary) }
            ForEach(topics.reversed()) { topic in
                LabeledContent(topic.title) {
                    Button("恢复") {
                        perform { _ in
                            try await fleet.openChannelTopic(server: server, channel: channel, restore: topic.id)
                            dismiss()
                        }
                    }
                }
            }
        }
        .onAppear { perform { api in topics = try await api.archivedTopics(channel: channel.id) } }
    }

    private func perform(_ operation: @escaping @MainActor (LoftAPIClient) async throws -> Void) {
        busy = true
        error = nil
        Task {
            defer { busy = false }
            do { try await operation(fleet.sessionClient(server)) }
            catch { self.error = error.localizedDescription }
        }
    }
}
