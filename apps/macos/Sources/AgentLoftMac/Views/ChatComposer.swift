import AppKit
import LoftKit
import SwiftUI
import UniformTypeIdentifiers

struct ChatComposer: View {
    let target: ChatTarget
    @Bindable var fleet: FleetStore
    @ViewState private var importer = false
    @ViewState private var picker = false
    @ViewState private var modelHovered = false
    @ViewState private var height: CGFloat = 26
    @ViewState private var focus = 0
    @ViewState private var cursor = 0
    @ViewState private var dismissFor: String? = nil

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
    private var hasDraft: Bool {
        !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !uploads.isEmpty
    }
    private var canSend: Bool {
        !sending && target.channel?.archivedAt == nil && hasDraft
    }
    private var showStopButton: Bool {
        !sending && busy && !hasDraft && target.channel?.archivedAt == nil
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
            if let conv = target.conversation, fleet.scheduledByConv[key]?.isEmpty == false {
                ScheduledRows(fleet: fleet, conv: conv)
            }
            if !choices.isEmpty { suggestions }
            if !target.bots.isEmpty && (!selected.isEmpty || quote != nil) { recipientBar }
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
        HStack(spacing: 4) {
            ChatIcon("plus", "添加文件或图片") { importer = true }
            if let conv = target.conversation {
                ComposerPermissionButton(conversation: conv, fleet: fleet)
            }
            Spacer(minLength: 0)
            if let conv = target.conversation, let ctx = conv.context {
                ComposerContextRing(context: ctx)
            }
            if target.conversation != nil || bot != nil {
                modelButton
            }
            Button(action: primaryAction) {
                Group {
                    if sending {
                        ProgressView().controlSize(.mini)
                    } else if showStopButton {
                        Image(systemName: "stop.fill").font(.system(size: 11, weight: .bold))
                    } else {
                        Image(systemName: "arrow.up").font(.system(size: 15, weight: .semibold))
                    }
                }
                .frame(width: 30, height: 30)
                .foregroundStyle(ChatColor.background)
                .background(SidebarPalette.text, in: Circle())
                .opacity((sending || showStopButton || canSend) ? 1 : 0.4)
            }
            .buttonStyle(.plain)
            .help(showStopButton ? "停止当前回复" : "发送消息（回车），换行（⇧ 回车）")
            .disabled(!sending && !showStopButton && !canSend)
        }
        .padding(.leading, 8).padding(.trailing, 10).padding(.top, 4).padding(.bottom, 10)
    }

    private var modelButton: some View {
        let current = bot
        let config = target.topic.flatMap { current?.topicEngines?[$0] }
        let agent = config?.agent ?? current?.agent ?? target.conversation?.agent ?? "claude"
        let rawModel = config == nil ? (current?.model ?? target.conversation?.model) : config?.model
        let rawEffort = config == nil ? (current?.effort ?? target.conversation?.effort) : config?.effort
        let catalog = fleet.agentCatalogsByServer[target.server]?.first { $0.id == agent }
        let descriptor = fleet.agentsByServer[target.server]?.first { $0.id == agent }
        let models = catalog?.models ?? []
        let displayModel = ChatModelFormatter.displayModelName(
            agent: agent,
            id: rawModel,
            models: models,
            defaultModel: catalog?.defaults?.model,
            fallbackLabel: descriptor?.label
        )
        let selectedItem = ChatModelFormatter.selectedModel(
            agent: agent,
            currentModelId: rawModel,
            models: models,
            defaultModel: catalog?.defaults?.model
        )
        let resolvedEffort: String? = {
            let candidate = (rawEffort?.isEmpty == false ? rawEffort : nil) ?? catalog?.defaults?.effort ?? selectedItem?.defaultEffort
            guard let candidate, !candidate.isEmpty else { return nil }
            if let supported = selectedItem?.efforts, !supported.isEmpty, !supported.contains(candidate) {
                return nil
            }
            return candidate
        }()
        return Button { picker.toggle() } label: {
            HStack(spacing: 6) {
                if let current {
                    ComposerStackedAvatar(member: current, agent: agent)
                } else {
                    EngineBrandIcon(agent: agent, size: 14)
                }
                if target.readOnly { Image(systemName: "lock").font(.caption2).foregroundStyle(SidebarPalette.soft) }
                Text(displayModel)
                    .foregroundStyle(SidebarPalette.text)
                    .lineLimit(1)
                    .truncationMode(.tail)
                if let resolvedEffort {
                    Text(ChatModelFormatter.effortLabel(resolvedEffort))
                        .foregroundStyle(SidebarPalette.soft)
                        .lineLimit(1)
                }
            }
            .font(.system(size: 13.5))
            .padding(.horizontal, 8)
            .frame(height: 30)
            .background(
                RoundedRectangle(cornerRadius: 8)
                    .fill((picker || modelHovered) ? SidebarPalette.hover : Color.clear)
            )
            .contentShape(RoundedRectangle(cornerRadius: 8))
        }
        .buttonStyle(.plain)
        .onHover { modelHovered = $0 }
        .help([current?.name, ChatModelFormatter.shortProviderLabel(id: agent, label: descriptor?.label), displayModel].compactMap { $0 }.joined(separator: " · "))
        .popover(isPresented: $picker, arrowEdge: .top) {
            WebFaithfulModelPicker(
                target: target,
                fleet: fleet,
                bot: current,
                activeAgent: agent,
                activeModel: rawModel,
                activeEffort: resolvedEffort
            )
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

    private func primaryAction() {
        if showStopButton {
            Task {
                if let c = target.conversation { await fleet.stopConversation(c) }
                else if let c = target.channel { await fleet.stopChannel(serverProfileId: target.server, channelId: c.id) }
            }
        } else {
            send()
        }
    }

    private func send() {
        guard canSend else { return }
        let captured = target
        Task {
            _ = await fleet.submitChatDraft(captured)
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
