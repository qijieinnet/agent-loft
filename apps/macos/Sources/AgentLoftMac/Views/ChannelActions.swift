import LoftKit
import SwiftUI

enum ChannelPanel: String, Identifiable {
    case archive = "已归档话题", settings = "群组设置", bots = "成员 Bot", knowledge = "状态本与记忆", tasks = "定时与任务"
    var id: String { rawValue }
}

struct ChannelActions: View {
    let fleet: FleetStore
    let server: String
    let channel: ChannelSummary
    @ViewState private var panel: ChannelPanel? = nil
    @ViewState private var opening = false

    var body: some View {
        SessionMenu {
            Button("新建并行话题", systemImage: "plus") { create("topic") }
            if channel.canReadOnlyTopic == true {
                Button("新建只读话题", systemImage: "eye") { create("read") }
                Button("新建独立问答", systemImage: "questionmark.bubble") { create("ask") }
            }
            if let count = channel.archivedTopicCount, count > 0 {
                Button("已归档话题（\(count)）", systemImage: "clock") { panel = .archive }
            }
            Divider()
            Button("开启新对话", systemImage: "bubble.left") {
                Task { await fleet.resetChannel(serverProfileId: server, channelId: channel.id) }
            }
            Button("压缩上下文", systemImage: "arrow.down.right.and.arrow.up.left") {
                Task { await fleet.compactChannel(serverProfileId: server, channelId: channel.id) }
            }
            Divider()
            Button("群组设置", systemImage: "gearshape") { panel = .settings }
            Button("成员 Bot", systemImage: "person.2") { panel = .bots }
            Button("状态本与记忆", systemImage: "book.closed") { panel = .knowledge }
            Button("定时与任务", systemImage: "clock") { panel = .tasks }
        }
        .disabled(opening)
        .sheet(item: $panel) { item in
            if item == .knowledge {
                ChannelKnowledgeSheet(fleet: fleet, serverProfileId: server, channel: channel)
            } else {
                ChannelPanelSheet(fleet: fleet, server: server, channel: channel, panel: item)
            }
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
    @Environment(\.dismiss) private var dismiss
    let title: String
    let busy: Bool
    let error: String?
    @ViewBuilder let content: () -> Content
    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text(title).font(.headline).lineLimit(1)
                Spacer()
                if busy { ProgressView().controlSize(.small) }
                Button("关闭") { dismiss() }.keyboardShortcut(.cancelAction)
            }.padding()
            Divider()
            if let error { Text(error).foregroundStyle(.red).textSelection(.enabled).padding(10) }
            Form { content() }.formStyle(.grouped).disabled(busy)
        }.frame(width: 480, height: 480).loftScrollbars()
    }
}

private struct ChannelPanelSheet: View {
    @Environment(\.dismiss) private var dismiss
    let fleet: FleetStore
    let server: String
    let channel: ChannelSummary
    let panel: ChannelPanel
    @ViewState private var detail: ChannelPanelDetail? = nil
    @ViewState private var topics: [ChannelTopicItem] = []
    @ViewState private var busy = false
    @ViewState private var error: String? = nil
    @ViewState private var name = ""
    @ViewState private var title = ""
    @ViewState private var instructions = ""
    @ViewState private var cwd = ""
    @ViewState private var isolated = false
    @ViewState private var route = false
    @ViewState private var notes: [String: String] = [:]
    @ViewState private var removing: ChannelBotItem? = nil
    @ViewState private var time = "09:00"
    @ViewState private var bot = ""

    var body: some View {
        SessionSheet(title: panel.rawValue + " · " + channel.displayTitle, busy: busy, error: error) {
            switch panel {
            case .archive:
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
            case .settings: settings
            case .bots: members
            case .tasks: tasks
            case .knowledge: EmptyView()
            }
        }
        .onAppear {
            perform { api in
                if panel == .archive { topics = try await api.archivedTopics(channel: channel.id); return }
                let data = try await api.channelPanel(channel.id)
                detail = data
                if panel == .settings {
                    let ch = data.channel
                    name = ch.name
                    title = ch.title ?? ""
                    instructions = ch.instructions ?? ""
                    cwd = ch.cwd ?? ""
                    isolated = ch.isolated == true
                    route = ch.autoRoute == true
                }
            }
        }
        .alert("移除 \(removing?.name ?? "")？", isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } }),
               presenting: removing) { member in
            Button("移除", role: .destructive) { update(member.id, .remove) }
            Button("取消", role: .cancel) {}
        }
    }

    private var settings: some View {
        Group {
            Section {
                TextField("名称", text: $name)
                TextField("简介", text: $title)
                TextField("工作目录", text: $cwd)
                Toggle("隔离群组记忆", isOn: $isolated)
                Toggle("负责人智能路由", isOn: $route)
            }
            Section("群组专属指令") {
                TextEditor(text: $instructions).frame(minHeight: 76)
            }
            Button("保存") {
                perform { api in
                    let result = try await api.editChannel(channel.id, name: name, title: title, instructions: instructions,
                                                           cwd: cwd, isolated: isolated, autoRoute: route)
                    apply(result)
                    dismiss()
                }
            }.buttonStyle(.borderedProminent).disabled(name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }.disabled(detail?.channel.isOwner != true)
    }

    @ViewBuilder private var members: some View {
        let owner = detail?.channel.isOwner == true
        ForEach(detail?.channel.bots ?? []) { member in
            Section {
                HStack {
                    MemberAvatar(member: member)
                    Text(member.name).bold()
                    Spacer()
                    if member.isLead == true { Text("负责人").foregroundStyle(.secondary) }
                    else if owner { Button("设为负责人") { update(member.id, .lead) } }
                    if owner { Button("移除", role: .destructive) { removing = member } }
                }
                TextField("分工", text: Binding(get: { notes[member.id] ?? member.roleNote ?? "" }, set: { notes[member.id] = $0 }), axis: .vertical).disabled(!owner)
                if let note = notes[member.id], note != member.roleNote, owner {
                    Button("保存分工") { update(member.id, .note(note)) }
                }
            }
        }
        if owner, let available = detail?.availableBots, !available.isEmpty {
            Section("可添加的 Bot") {
                ForEach(available) { candidate in
                    LabeledContent(candidate.name) { Button("加入") { update(candidate.id, .add) } }
                }
            }
        }
    }

    @ViewBuilder private var tasks: some View {
        Section("群组定时任务") {
            if detail?.scheduledTasks?.isEmpty == true { Text("暂无定时任务").foregroundStyle(.secondary) }
            ForEach(detail?.scheduledTasks ?? []) { task in
                LabeledContent(task.displayTitle) {
                    Button("立即运行") { perform { try await $0.runTaskNow(id: task.id) } }
                }
            }
        }
        Section("新建每日群组定时任务") {
            TextField("标题", text: $title)
            TextField("执行内容", text: $instructions, axis: .vertical)
            TextField("每天时间", text: $time)
            Picker("执行 Bot", selection: $bot) {
                Text("负责人").tag("")
                ForEach(detail?.channel.bots ?? []) { Text($0.name).tag($0.id) }
            }
            Button("创建任务") {
                perform { api in
                    try await api.dailyChannelTask(channel.id, title: title, prompt: instructions, time: time, bot: bot.isEmpty ? nil : bot)
                    title = ""
                    instructions = ""
                    detail = try await api.channelPanel(channel.id)
                }
            }.disabled(title.isEmpty || instructions.isEmpty || detail == nil)
        }
        Section("近期群组协作任务") {
            ForEach(Array((detail?.tasks ?? []).prefix(15).enumerated()), id: \.offset) { _, task in
                VStack(alignment: .leading) {
                    LabeledContent(channel.bots?.first { $0.id == task.ownerBotId }?.name ?? "未分配", value: task.state)
                    Text(task.instruction).lineLimit(3).foregroundStyle(.secondary)
                }
            }
        }
    }

    private func apply(_ result: ChannelPanelDetail) {
        detail = result
        if let index = fleet.channelsByServer[server]?.firstIndex(where: { $0.id == channel.id }) {
            fleet.channelsByServer[server]?[index] = result.channel
        }
    }

    private func update(_ id: String, _ action: LoftAPIClient.MemberAction) {
        perform { api in
            apply(try await api.channelMember(channel.id, bot: id, action: action))
            notes[id] = nil
        }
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
