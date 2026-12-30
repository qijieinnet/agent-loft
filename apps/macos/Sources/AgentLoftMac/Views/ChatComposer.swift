import AppKit
import LoftKit
import SwiftUI
import UniformTypeIdentifiers

struct ChatComposer: View {
    let target: ChatTarget
    @Bindable var fleet: FleetStore
    @ViewState private var importer = false
    @ViewState private var picker = false
    @ViewState private var scheduling = false
    @ViewState private var height: CGFloat = 26
    @ViewState private var focus = 0
    @ViewState private var cursor = 0
    @ViewState private var dismissFor: String? = nil
    @ViewState private var recipients = false

    private var key: String { target.bucket }
    private var draft: Binding<String> {
        let bucket = key
        if target.channel != nil {
            return Binding(get: { fleet.draftTextByChannelBucket[bucket] ?? "" },
                           set: { fleet.draftTextByChannelBucket[bucket] = $0 })
        }
        return Binding(get: { fleet.draftTextByConv[bucket] ?? "" }, set: { fleet.draftTextByConv[bucket] = $0 })
    }
    private var text: String { draft.wrappedValue }
    private var uploads: [StagedUpload] { fleet.stagedUploadsByConv[key] ?? [] }
    private var selected: Set<String> { fleet.mentionedBotIdsByChannelBucket[key] ?? [] }
    private var quote: String? {
        if let reply = fleet.quoteByChannelBucket[key] { return "\(reply.authorName)  \(reply.text)" }
        return fleet.quoteByConv[key]?.text
    }
    private var busy: Bool { target.channel?.busy ?? target.conversation?.busy ?? false }
    private var sending: Bool { fleet.draftSubmissions.contains(key) }
    private var canSend: Bool {
        !sending && target.channel?.archivedAt == nil && (!text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !uploads.isEmpty)
    }
    private var choices: [ChatCompletion] {
        guard dismissFor != text else { return [] }
        var commands = target.channel?.commands ?? []
        if let conv = target.conversation {
            commands = fleet.botsByServer[target.server]?.first(where: { $0.id == conv.botId })?.commands ?? []
            commands += [("new", "开启新会话"), ("compact", "压缩上下文"), ("status", "查看会话状态"),
                         ("fork", "分叉当前会话"), ("stop", "停止回复")].map { CustomSlashCommand(name: $0.0, description: $0.1) }
        }
        return ChatCompletion.matches(text, bots: target.bots, commands: commands)
    }
    private var bot: ChannelBotItem? {
        target.modelBot(selected: selected, text: text, quote: fleet.quoteByChannelBucket[key])
    }

    var body: some View {
        VStack(spacing: 6) {
            outbox
            if !choices.isEmpty { suggestions }
            if !target.bots.isEmpty && (recipients || !selected.isEmpty || quote != nil) { recipientBar }
            VStack(spacing: 0) {
                if let quote { replyBar(quote) }
                if !uploads.isEmpty { attachmentStrip }
                editor
                actions
            }
            .background(ChatColor.input, in: RoundedRectangle(cornerRadius: 22))
            .overlay(RoundedRectangle(cornerRadius: 22).strokeBorder(SidebarPalette.border))
            .shadow(color: .black.opacity(0.055), radius: 8, y: 3)
        }
        .frame(maxWidth: 820)
        .padding(.horizontal, 16)
        .padding(.bottom, 12)
        .padding(.top, 4)
        .onChange(of: text) { _, value in
            cursor = 0
            if dismissFor != value { dismissFor = nil }
        }
        .onChange(of: bot?.botId) { _, _ in picker = false }
        .fileImporter(isPresented: $importer, allowedContentTypes: [.item], allowsMultipleSelection: true) { result in
            if case .success(let urls) = result { fleet.stageFileURLs(urls, server: target.server, bucket: key) }
        }
    }

    private var editor: some View {
        ChatEditor(text: draft, height: $height, placeholder: target.channel.map { "发消息到 #\($0.name)，输入 @ 提及 Bot" } ?? "输入消息…",
                   submit: {
                       if choices.indices.contains(cursor) { complete(choices[cursor]) }
                       else { send() }
                   }, navigate: { step in
                       let count = choices.count
                       guard count > 0 else { return false }
                       cursor = (cursor + step + count) % count
                       return true
                   }, dismissSuggestions: {
                       guard !choices.isEmpty else { return false }
                       dismissFor = text
                       return true
                   }, pasteImage: { data in
                       fleet.stageAttachment(data, name: "截图-\(Int(Date().timeIntervalSince1970)).png", server: target.server, bucket: key)
                   }, addFiles: { urls in
                       fleet.stageFileURLs(urls, server: target.server, bucket: key)
                   }, focusRequest: focus)
            .frame(height: height)
            .padding(.horizontal, 16)
            .padding(.top, 14)
            .padding(.bottom, 6)
    }

    private var actions: some View {
        HStack(spacing: 2) {
            ChatIcon("plus", "添加文件或图片") { importer = true }
            if target.channel != nil {
                ChatIcon("at", "选择接收消息的 Bot") { recipients.toggle() }
            } else if let conv = target.conversation {
                ChatIcon("clock", "定时发送") { scheduling = true }
                    .popover(isPresented: $scheduling) { ChatSchedule(fleet: fleet, conversation: conv) }
            }
            if target.channel == nil || !(target.channel?.commands ?? []).isEmpty {
                ChatIcon("slash.circle", "快捷指令") {
                    if !text.hasSuffix("/") { draft.wrappedValue = text + (text.isEmpty || text.hasSuffix(" ") ? "/" : " /") }
                    dismissFor = nil
                    focus += 1
                }
                .disabled(!text.split(whereSeparator: \.isWhitespace).allSatisfy { $0.hasPrefix("@") || $0 == "/" })
            }
            Spacer(minLength: 0)
            if target.conversation != nil || bot != nil {
                modelButton
            }
            if busy {
                ChatIcon("stop.fill", "停止回复") {
                    Task {
                        if let c = target.conversation { await fleet.stopConversation(c) }
                        else if let c = target.channel { await fleet.stopChannel(serverProfileId: target.server, channelId: c.id) }
                    }
                }
            }
            Button(action: send) {
                Group {
                    if sending { ProgressView().controlSize(.mini) }
                    else { Image(systemName: "arrow.up").font(.system(size: 16, weight: .semibold)) }
                }
                .frame(width: 32, height: 32)
                .foregroundStyle(ChatColor.background)
                .background(canSend ? SidebarPalette.text : SidebarPalette.faint.opacity(0.48), in: Circle())
            }
            .buttonStyle(.plain)
            .help("发送消息（回车），换行（⇧ 回车）")
            .disabled(!canSend)
        }
        .padding(.leading, 8).padding(.trailing, 10).padding(.top, 4).padding(.bottom, 10)
    }

    private var modelButton: some View {
        let current = bot
        let config = target.topic.flatMap { current?.topicEngines?[$0] }
        let agent = config?.agent ?? current?.agent ?? target.conversation?.agent ?? "claude"
        let model = config == nil ? (current?.model ?? target.conversation?.model) : config?.model
        let effort = config == nil ? (current?.effort ?? target.conversation?.effort) : config?.effort
        let label = fleet.agentsByServer[target.server]?.first { $0.id == agent }?.label ?? agent
        return Button { picker.toggle() } label: {
            HStack(spacing: 6) {
                if let current { MemberAvatar(member: current) }
                if target.readOnly { Image(systemName: "lock").font(.caption) }
                Text(model ?? label).lineLimit(1).truncationMode(.middle)
                if let effort, !effort.isEmpty { Text(effort).foregroundStyle(SidebarPalette.soft) }
                Image(systemName: "chevron.down").font(.system(size: 10))
            }.font(.system(size: 13.5)).padding(.horizontal, 8).frame(height: 32).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help([current?.name, label, model].compactMap { $0 }.joined(separator: " · "))
        .popover(isPresented: $picker) {
            ChatModelPicker(target: target, fleet: fleet, bot: current, currentAgent: agent,
                            currentModel: model, currentEffort: effort)
        }
    }

    @ViewBuilder private var outbox: some View {
        let entries = fleet.outboxByConv[key] ?? []
        if !entries.isEmpty {
            VStack(alignment: .leading, spacing: 4) {
                ForEach(entries) { entry in
                    HStack {
                        Image(systemName: "clock.arrow.circlepath")
                        Text(entry.isPastIdempotencyWindow ? "已过期" : entry.lastError ?? "等待发送").lineLimit(1)
                        Text(entry.text.isEmpty ? "\(entry.expectedAttachmentCount) 个附件" : entry.text).lineLimit(1)
                        Spacer()
                        if entry.isPastIdempotencyWindow {
                            Button("确认重发") { Task { await fleet.confirmResendExpiredOutbox(entry) } }
                            Button("放弃") { Task { await fleet.discardOutboxEntry(entry) } }
                        } else if entry.lastError != nil {
                            Button("重试") { Task { await fleet.flushOutbox(forServerProfileId: target.server) } }
                        }
                    }
                }
            }.font(.caption).foregroundStyle(.secondary).padding(.horizontal, 12).controlSize(.small)
        }
    }

    private func replyBar(_ quote: String) -> some View {
        HStack {
            Text(quote).lineLimit(2).font(.system(size: 12.5)).foregroundStyle(SidebarPalette.soft)
                .padding(.leading, 9).overlay(alignment: .leading) { Rectangle().fill(SidebarPalette.faint).frame(width: 2) }
            Spacer()
            ChatIcon("xmark", "取消引用", size: 24) {
                fleet.quoteByChannelBucket.removeValue(forKey: key)
                fleet.quoteByConv.removeValue(forKey: key)
            }
        }
        .padding(.horizontal, 14).padding(.vertical, 7)
        .background(ChatColor.soft, in: UnevenRoundedRectangle(topLeadingRadius: 21, topTrailingRadius: 21))
    }

    private var recipientBar: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 5) {
                Text("回复给").foregroundStyle(SidebarPalette.faint)
                ForEach(target.bots) { member in
                    let chosen = selected.contains(member.botId)
                    Button {
                        if chosen { fleet.mentionedBotIdsByChannelBucket[key]?.remove(member.botId) }
                        else { fleet.mentionedBotIdsByChannelBucket[key, default: []].insert(member.botId) }
                    } label: {
                        Text("@\(member.name)").padding(.horizontal, 8).padding(.vertical, 4)
                            .foregroundStyle(chosen ? Color.white : SidebarPalette.soft)
                            .background(chosen ? SidebarPalette.accent : Color.clear, in: Capsule())
                    }.buttonStyle(.plain)
                }
            }.font(.system(size: 12.5)).padding(.horizontal, 12)
        }
    }

    private var suggestions: some View {
        let options = choices
        return ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(spacing: 0) {
                    ForEach(Array(options.enumerated()), id: \.offset) { i, item in
                        Button { complete(item) } label: {
                            HStack {
                                Text(item.token).fontWeight(.medium)
                                Text(item.detail).foregroundStyle(SidebarPalette.soft).lineLimit(1)
                                Spacer()
                                if cursor == i { Image(systemName: "return").foregroundStyle(.secondary) }
                            }
                            .font(.system(size: 14)).padding(.horizontal, 12).frame(height: 34)
                            .background(i == cursor ? SidebarPalette.hover : .clear, in: RoundedRectangle(cornerRadius: 8))
                            .contentShape(Rectangle())
                        }.buttonStyle(.plain).id(i).onHover { if $0 { cursor = i } }
                    }
                }
            }.frame(height: CGFloat(min(5, options.count)) * 34)
            .onChange(of: cursor) { _, i in proxy.scrollTo(i) }
        }
        .padding(6)
        .background(ChatColor.input, in: RoundedRectangle(cornerRadius: 14))
        .overlay(RoundedRectangle(cornerRadius: 14).strokeBorder(SidebarPalette.border))
    }

    private var attachmentStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(uploads) { upload in
                    HStack(spacing: 6) {
                        if upload.kind == "image", let path = upload.localPath {
                            StagedPreview(path: path)
                        } else {
                            Image(systemName: "doc").padding(.leading, 6)
                            Text(upload.name).lineLimit(1).frame(maxWidth: 142)
                        }
                        ChatIcon("xmark", "移除附件", size: 22) {
                            fleet.removeStagedUpload(id: upload.id, bucket: key)
                        }.disabled(sending)
                    }
                    .help(upload.name)
                    .padding(4).background(ChatColor.soft, in: RoundedRectangle(cornerRadius: 12))
                }
            }.padding(.horizontal, 12)
        }.padding(.top, 10)
    }

    private func complete(_ choice: ChatCompletion) {
        draft.wrappedValue = choice.replacement
        focus += 1
    }

    private func send() {
        guard canSend else { return }
        let captured = target
        Task {
            if await fleet.submitChatDraft(captured) { recipients = false }
        }
    }
}

private struct StagedPreview: View {
    let path: String
    @ViewState private var image: NSImage? = nil
    @ViewState private var preview = false
    var body: some View {
        Group {
            if let image { Image(nsImage: image).resizable().scaledToFill() }
            else { Image(systemName: "photo") }
        }
        .frame(width: 54, height: 54).clipShape(RoundedRectangle(cornerRadius: 9))
        .task(id: path) { image = NSImage(contentsOfFile: path) }
        .onTapGesture { preview = image != nil }
        .help("预览待发送图片")
        .sheet(isPresented: $preview) {
            if let image {
                Image(nsImage: image).resizable().scaledToFit().padding(16)
                    .frame(minWidth: 420, idealWidth: 720, minHeight: 300, idealHeight: 540)
                    .overlay(alignment: .topTrailing) {
                        ChatIcon("xmark", "关闭") { preview = false }.keyboardShortcut(.cancelAction)
                            .background(ChatColor.background, in: Circle()).padding(8)
                    }
            }
        }
    }
}

private struct ChatSchedule: View {
    let fleet: FleetStore
    let conversation: ConversationSummary
    @Environment(\.dismiss) private var dismiss
    @ViewState private var date = Date().addingTimeInterval(600)
    @ViewState private var saving = false

    var body: some View {
        let key = conversation.id
        let raw = fleet.draftTextByConv[key] ?? ""
        let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let unsupported = !(fleet.stagedUploadsByConv[key] ?? []).isEmpty || fleet.quoteByConv[key] != nil
        VStack(alignment: .leading, spacing: 10) {
            Text("定时发送消息").font(.headline)
            DatePicker("发送时间", selection: $date, in: Date().addingTimeInterval(60)...Date().addingTimeInterval(30 * 86400))
                .datePickerStyle(.compact)
            HStack {
                ForEach([5, 15, 60], id: \.self) { minutes in
                    Button("\(minutes) 分钟后") { date = Date().addingTimeInterval(Double(minutes) * 60) }
                        .controlSize(.small)
                }
            }
            ForEach(fleet.scheduledByConv[key] ?? []) { item in
                HStack {
                    Text(item.text).font(.caption).lineLimit(1)
                    Spacer()
                    Button("取消", role: .destructive) {
                        Task { await fleet.cancelScheduledMessage(conv: conversation, scheduledId: item.id) }
                    }.controlSize(.mini)
                }
            }
            if unsupported { Text("定时发送只支持纯文字").foregroundStyle(.secondary) }
            HStack {
                Spacer()
                Button("取消") { dismiss() }
                Button("定时发送") {
                    saving = true
                    Task {
                        defer { saving = false }
                        do {
                            try await fleet.scheduleMessage(conv: conversation, text: text, at: date)
                            if fleet.draftTextByConv[key] == raw { fleet.draftTextByConv[key] = "" }
                            dismiss()
                        } catch { fleet.lastActionError = error.localizedDescription }
                    }
                }.buttonStyle(.borderedProminent).disabled(text.isEmpty || saving || unsupported)
            }
        }.padding(14).frame(width: 324)
    }
}

private struct ChatModelPicker: View {
    let target: ChatTarget
    let fleet: FleetStore
    let bot: ChannelBotItem?
    let currentAgent: String
    let currentModel: String?
    let currentEffort: String?
    @Environment(\.dismiss) private var dismiss
    @ViewState private var selected: String? = nil
    @ViewState private var model: String? = nil
    @ViewState private var effort: String? = nil
    @ViewState private var catalog: [ConversationModelItem] = []
    @ViewState private var loading = true
    @ViewState private var saving = false
    @ViewState private var errorText: String? = nil

    private var agent: String { selected ?? currentAgent }
    private var agents: [AgentDescriptor] {
        (fleet.agentsByServer[target.server] ?? []).filter { $0.enabled && $0.allowed != false && target.permits($0.id) }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if let bot {
                HStack {
                    MemberAvatar(member: bot)
                    Text(bot.name).font(.headline)
                    Spacer()
                    if target.readOnly { Label("只读话题", systemImage: "lock").font(.caption) }
                }
            }
            Picker("引擎", selection: Binding(get: { agent }, set: { next in
                selected = next
                model = nil
                effort = nil
                catalog = []
                loading = true
            })) {
                ForEach(agents) { item in Text(item.label).tag(item.id) }
            }
            if loading { ProgressView().controlSize(.small) }
            else {
                Picker("模型", selection: Binding(get: { model ?? "" }, set: { next in
                    model = next
                    effort = nil
                })) {
                    Text("默认").tag("")
                    if let model, !model.isEmpty, !catalog.contains(where: { $0.value == model }) {
                        Text(model).tag(model)
                    }
                    ForEach(catalog) { item in Text(item.label).tag(item.value) }
                }
                if let efforts = catalog.first(where: { $0.value == model })?.efforts, !efforts.isEmpty {
                    Picker("思考", selection: Binding(get: { effort ?? "" }, set: { effort = $0 })) {
                        Text("默认").tag("")
                        ForEach(efforts, id: \.self) { level in Text(level).tag(level) }
                    }
                }
            }
            if let errorText { Text(errorText).foregroundStyle(.red).font(.caption) }
            HStack {
                Spacer()
                Button("取消") { dismiss() }
                Button("应用") {
                    saving = true
                    Task {
                        defer { saving = false }
                        do {
                            try await fleet.switchChatModel(target, botId: bot?.botId, agent: agent, model: model, effort: effort)
                            dismiss()
                        } catch { errorText = error.localizedDescription }
                    }
                }
                .buttonStyle(.borderedProminent)
                .disabled(loading || !agents.contains(where: { $0.id == agent }))
            }
        }
        .disabled(saving)
        .padding(16).frame(width: 332)
        .task(id: agent) {
            let requested = agent
            guard let descriptor = agents.first(where: { $0.id == requested }) else {
                loading = false
                return
            }
            model = requested == currentAgent ? currentModel : nil
            effort = requested == currentAgent ? currentEffort : nil
            errorText = nil
            do {
                let items = try await fleet.agentModels(server: target.server, agent: requested)
                guard !Task.isCancelled else { return }
                let allowed = descriptor.models ?? []
                catalog = items.filter { !$0.value.isEmpty && (allowed.isEmpty || allowed.contains($0.value)) }
            } catch {
                guard !Task.isCancelled else { return }
                catalog = (descriptor.models ?? []).map { ConversationModelItem(value: $0, label: $0) }
                errorText = error.localizedDescription
            }
            loading = false
        }
    }
}
