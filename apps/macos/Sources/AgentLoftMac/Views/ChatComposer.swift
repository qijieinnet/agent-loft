import AppKit
import LoftKit
import SwiftUI
import UniformTypeIdentifiers

struct ChatComposer: View {
    let target: ChatTarget
    @Bindable var fleet: FleetStore
    @ViewState private var importer = false
    @Environment(\.modelPickerPresented) private var picker
    @ViewState private var height: CGFloat = 26
    @ViewState private var focus = 0
    @ViewState private var cursor = 0
    @ViewState private var cursorUTF16: Int? = nil
    @ViewState private var desiredCursorUTF16: Int? = nil
    @ViewState private var dismissFor: String? = nil
    @ViewState private var confirmStopAllChannel = false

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
    private var isArchivedChannel: Bool {
        target.channel?.archivedAt != nil
    }
    private var topicActiveTasks: [ChannelScheduleItem] {
        guard let ch = target.channel else { return [] }
        let items = fleet.channelScheduleById["\(target.server)::ch::\(ch.id)"] ?? []
        let activeTopic = target.topic ?? "main"
        return items.filter { item in
            let itemTopic = item.topicId ?? "main"
            return itemTopic == activeTopic && (item.state == "running" || item.state == "queued") && item.stopping != true
        }
    }
    private var myTopicRunningTasks: [ChannelScheduleItem] {
        let me = fleet.currentUserByServer[target.server]?.id
        return topicActiveTasks.filter { $0.state == "running" && (me == nil || $0.actorId == nil || $0.actorId == me) }
    }
    private var busy: Bool {
        if let ch = target.channel {
            if !topicActiveTasks.isEmpty { return true }
            if (fleet.channelMessagesById[key] ?? []).contains(where: { $0.status == "streaming" || $0.status == "waiting" }) {
                return true
            }
            if target.topic == nil {
                return ch.mainState?.busy == true
            }
            return ch.topics?.first(where: { $0.id == target.topic })?.busy == true
        }
        return target.conversation?.busy ?? false
    }
    private var sending: Bool { fleet.draftSubmissions.contains(key) }
    private var hasDraft: Bool {
        !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !uploads.isEmpty
    }
    private var canSend: Bool {
        !sending && !isArchivedChannel && hasDraft && uploads.allSatisfy(\.canQueue)
    }
    private var showStopButton: Bool {
        !sending && busy && !hasDraft && !isArchivedChannel
    }
    private var choices: [ChatCompletion] {
        guard !isArchivedChannel, dismissFor != text else { return [] }
        var commands = target.channel?.commands ?? []
        if let botID = target.conversation?.botId {
            commands = fleet.botsByServer[target.server]?.first(where: { $0.id == botID })?.commands ?? []
        } else if let conv = target.conversation {
            if let cached = fleet.cachedAgentCommands(serverProfileId: target.server, agent: conv.agent, cwd: conv.cwd), !cached.isEmpty {
                commands = cached
            } else {
                commands = [("new", "开启新会话"), ("compact", "压缩上下文"), ("status", "查看会话状态"),
                             ("fork", "分叉当前会话"), ("stop", "停止回复")].map { CustomSlashCommand(name: $0.0, description: $0.1) }
            }
        }
        return ChatCompletion.matches(text, cursorUTF16: cursorUTF16, bots: target.bots, commands: commands)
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
        .onAppear {
            if !isArchivedChannel { focus += 1 }
            if let conv = target.conversation, conv.botId == nil {
                Task { await fleet.loadAgentCommandsIfNeeded(serverProfileId: target.server, agent: conv.agent, convKey: conv.key, cwd: conv.cwd) }
            }
        }
        .onChange(of: text) { _, value in
            cursor = 0
            if dismissFor != value { dismissFor = nil }
        }
        .onChange(of: choices.count) { _, count in
            if count == 0 { cursor = 0 }
            else if cursor >= count { cursor = count - 1 }
        }
        .onChange(of: fleet.quoteByChannelBucket[key]?.id) { _, id in
            if id != nil { focus += 1 }
        }
        .onChange(of: fleet.quoteByConv[key]?.id) { _, id in
            if id != nil { focus += 1 }
        }
        .onChange(of: fleet.editFocusByBucket[key]) { _, request in
            if request != nil { focus += 1 }
        }
        .onChange(of: target.bots.map(\.botId)) { _, ids in
            let idSet = Set(ids)
            if let pinned = fleet.preferredBotByChannelBucket[key], !idSet.contains(pinned) {
                fleet.preferredBotByChannelBucket[key] = nil
            }
            if let existing = fleet.mentionedBotIdsByChannelBucket[key] {
                let pruned = existing.intersection(idSet)
                fleet.mentionedBotIdsByChannelBucket[key] = pruned.isEmpty ? nil : pruned
            }
        }
        .fileImporter(isPresented: $importer, allowedContentTypes: [.item], allowsMultipleSelection: true) { result in
            guard !isArchivedChannel else { return }
            if case .success(let urls) = result { fleet.stageFileURLs(urls, target: target) }
        }
        .alert("停止群组中的全部任务？", isPresented: $confirmStopAllChannel) {
            Button("取消", role: .cancel) {}
            Button("全部停止", role: .destructive) {
                if let ch = target.channel {
                    Task { await fleet.stopChannel(serverProfileId: target.server, channelId: ch.id, all: true) }
                }
            }
        } message: {
            Text("将中断本群组中所有成员（含其他用户）当前正在运行的 Bot 任务。")
        }
    }

    private var editor: some View {
        ChatEditor(text: draft, height: $height, isEditable: !isArchivedChannel,
                   placeholder: isArchivedChannel ? "此群组已归档，仅可查看历史消息" : (target.channel.map { "发消息到 #\($0.name)，输入 @ 提及 Bot" } ?? "输入消息…"),
                   submit: {
                       let options = choices
                       let idx = min(cursor, max(0, options.count - 1))
                       if options.indices.contains(idx) { complete(options[idx]) }
                       else { send() }
                   }, acceptSuggestion: {
                       let options = choices
                       let idx = min(cursor, max(0, options.count - 1))
                       guard options.indices.contains(idx) else { return false }
                       complete(options[idx])
                       return true
                   }, navigate: { step in
                       let count = choices.count
                       guard count > 0 else { return false }
                       cursor = (cursor + step + count) % count
                       return true
                   }, dismissSuggestions: {
                       guard !choices.isEmpty else { return false }
                       dismissFor = text
                       return true
                   }, pasteImage: { fleet.stagePastedImage($0, target: target) },
                   addFiles: { fleet.stageFileURLs($0, target: target) }, focusRequest: focus,
                   desiredCursorUTF16: desiredCursorUTF16,
                   onSelectionChange: { loc in
                       cursorUTF16 = loc
                       desiredCursorUTF16 = nil
                   })
            .onChange(of: !sending && !isArchivedChannel && fleet.statuses[target.server]?.isConnected == true, initial: true) { _, available in
                if available { fleet.uploadStagedFiles(for: target) }
            }
            .frame(height: height)
            .padding(.horizontal, 16)
            .padding(.top, 14)
            .padding(.bottom, 6)
    }

    private var actions: some View {
        HStack(spacing: 4) {
            ChatIcon("plus", isArchivedChannel ? "已归档群组不可上传附件" : "添加文件或图片") { importer = true }
                .disabled(isArchivedChannel || sending)
                .opacity(isArchivedChannel ? 0.4 : 1)
            if let conv = target.conversation {
                ComposerPermissionButton(conversation: conv, fleet: fleet)
            }
            Spacer(minLength: 0)
            if let conv = target.conversation, let ctx = conv.context {
                ComposerContextRing(context: ctx)
            }
            if target.conversation != nil || (!target.bots.isEmpty && !isArchivedChannel) {
                ComposerModelButton(selection: .init(target: target, fleet: fleet), fleet: fleet, expanded: picker)
            }
            if showStopButton, let ch = target.channel, (myTopicRunningTasks.count > 1 || (myTopicRunningTasks.isEmpty && ch.isOwner == true)) {
                Menu {
                    ForEach(myTopicRunningTasks) { task in
                        if let tid = task.taskId {
                            let label = ch.bots?.first(where: { $0.botId == task.botId })?.name ?? task.botName ?? "Bot"
                            Button("停止 \(label)") {
                                Task { await fleet.stopChannelTask(serverProfileId: target.server, channelId: ch.id, taskId: tid) }
                            }
                        }
                    }
                    if !myTopicRunningTasks.isEmpty {
                        Divider()
                        Button("停止我的全部任务") {
                            Task { await fleet.stopChannel(serverProfileId: target.server, channelId: ch.id) }
                        }
                    }
                    if ch.isOwner == true {
                        Button("停止群组全部成员任务…", role: .destructive) {
                            confirmStopAllChannel = true
                        }
                    }
                } label: {
                    Image(systemName: "stop.fill")
                        .font(.system(size: 11, weight: .bold))
                        .frame(width: 30, height: 30)
                        .foregroundStyle(ChatColor.background)
                        .background(SidebarPalette.text, in: Circle())
                }
                .menuStyle(.borderlessButton)
                .fixedSize()
                .help("选择要停止的群组任务")
            } else {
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
        }
        .padding(.leading, 8).padding(.trailing, 10).padding(.top, 4).padding(.bottom, 10)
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
                            Button("放弃") { Task { await fleet.discardOutboxEntry(entry) } }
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
                            .foregroundStyle(chosen ? ChatColor.background : SidebarPalette.soft)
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
                    if upload.kind == "image" && (upload.localPath != nil || upload.remotePath != nil) {
                        StagedImageChip(
                            upload: upload,
                            target: target,
                            fleet: fleet,
                            connected: fleet.statuses[target.server]?.isConnected == true,
                            sending: sending,
                            onRetry: { fleet.retryStagedUpload(id: upload.id, target: target) },
                            onRemove: { fleet.removeStagedUpload(id: upload.id, target: target) }
                        )
                    } else {
                        StagedFileChip(
                            upload: upload,
                            connected: fleet.statuses[target.server]?.isConnected == true,
                            sending: sending,
                            onRetry: { fleet.retryStagedUpload(id: upload.id, target: target) },
                            onRemove: { fleet.removeStagedUpload(id: upload.id, target: target) }
                        )
                    }
                }
            }.padding(.horizontal, 14)
        }.padding(.top, 12)
    }

    private func complete(_ choice: ChatCompletion) {
        desiredCursorUTF16 = choice.cursorAfterUTF16
        cursorUTF16 = choice.cursorAfterUTF16
        draft.wrappedValue = choice.replacement
        focus += 1
    }

    private func primaryAction() {
        if showStopButton {
            Task {
                if let c = target.conversation {
                    await fleet.stopConversation(c)
                } else if let c = target.channel {
                    if myTopicRunningTasks.count == 1, let tid = myTopicRunningTasks[0].taskId {
                        await fleet.stopChannelTask(serverProfileId: target.server, channelId: c.id, taskId: tid)
                    } else if !myTopicRunningTasks.isEmpty {
                        await fleet.stopChannel(serverProfileId: target.server, channelId: c.id)
                    } else {
                        fleet.lastActionError = "当前话题中的任务由其他成员发起，仅群主可停止全部任务"
                    }
                }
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

private struct StagedImageChip: View {
    let upload: StagedUpload
    let target: ChatTarget
    let fleet: FleetStore
    let connected: Bool
    let sending: Bool
    let onRetry: () -> Void
    let onRemove: () -> Void

    @ViewState private var image: NSImage? = nil
    @ViewState private var rawData: Data? = nil
    @ViewState private var preview = false
    @ViewState private var hovered = false

    private var isFailed: Bool {
        if case .failed = upload.state { return true }
        return false
    }

    private var isBusy: Bool {
        switch upload.state {
        case .uploading, .waiting: true
        case .ready, .failed: false
        }
    }

    var body: some View {
        ZStack {
            Group {
                if upload.localPath != nil {
                    if let image {
                        Image(nsImage: image).resizable().scaledToFill()
                    } else {
                        Rectangle().fill(ChatColor.soft)
                            .overlay { Image(systemName: "photo").foregroundStyle(SidebarPalette.faint) }
                    }
                } else if let remotePath = upload.remotePath {
                    ChatThumbnail(
                        source: .server(fleet, target.server, convKey: nil),
                        item: ChatPhotoItem(AttachmentInfo(kind: "image", name: upload.name, path: remotePath, size: upload.size))
                    )
                }
            }
            .frame(width: 56, height: 56)
            .opacity(isBusy || isFailed ? 0.5 : 1)
            .contentShape(Rectangle())
            .onTapGesture {
                if upload.localPath != nil { preview = image != nil }
                else if upload.remotePath != nil { preview = true }
            }

            switch upload.state {
            case .uploading:
                ProgressView().controlSize(.small)
                    .allowsHitTesting(false)
            case .waiting:
                Image(systemName: "clock")
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(.white)
                    .padding(5)
                    .background(.black.opacity(0.55), in: Circle())
                    .allowsHitTesting(false)
                    .help(connected ? "等待上传" : "已暂存，联网后上传")
            case .failed(let message):
                Button(action: onRetry) {
                    Image(systemName: "arrow.clockwise")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(.white)
                        .frame(width: 24, height: 24)
                        .background(Color.red.opacity(0.88), in: Circle())
                }
                .buttonStyle(.plain)
                .help("上传失败：\(message)（点击重试）")
            case .ready:
                EmptyView()
            }
        }
        .frame(width: 56, height: 56)
        .clipShape(RoundedRectangle(cornerRadius: 10))
        .overlay(
            RoundedRectangle(cornerRadius: 10)
                .strokeBorder(isFailed ? Color.red.opacity(0.65) : SidebarPalette.border, lineWidth: isFailed ? 1 : 0.5)
                .allowsHitTesting(false)
        )
        .overlay(alignment: .topTrailing) {
            if !sending {
                Button(action: onRemove) {
                    Image(systemName: "xmark")
                        .font(.system(size: 8.5, weight: .bold))
                        .foregroundStyle(.white)
                        .frame(width: 18, height: 18)
                        .background(.black.opacity(0.62), in: Circle())
                        .contentShape(Circle())
                }
                .buttonStyle(.plain)
                .padding(3)
                .opacity(hovered || isFailed ? 1 : 0)
                .animation(.easeOut(duration: 0.12), value: hovered)
                .accessibilityLabel("移除附件")
                .help("移除")
            }
        }
        .onHover { hovered = $0 }
        .help(upload.name)
        .task(id: upload.localPath) {
            guard let path = upload.localPath else { return }
            let data = try? Data(contentsOf: URL(fileURLWithPath: path))
            rawData = data
            image = data.flatMap { PhotoImageDecoder.decode(data: $0)?.image } ?? NSImage(contentsOfFile: path)
        }
        .loftPhotoWindow("图片预览", isPresented: $preview) {
            if let path = upload.localPath, let image {
                ChatPhotoViewer(source: .memory(image, data: rawData), items: [ChatPhotoItem(path: path)])
            } else if let remotePath = upload.remotePath {
                ChatPhotoViewer(
                    source: .server(fleet, target.server, convKey: nil),
                    items: [ChatPhotoItem(AttachmentInfo(kind: "image", name: upload.name, path: remotePath, size: upload.size))]
                )
            }
        }
    }
}

private struct StagedFileChip: View {
    let upload: StagedUpload
    let connected: Bool
    let sending: Bool
    let onRetry: () -> Void
    let onRemove: () -> Void

    @ViewState private var hovered = false

    private var isFailed: Bool {
        if case .failed = upload.state { return true }
        return false
    }

    private var ext: String {
        let e = (upload.name as NSString).pathExtension.uppercased()
        return e.isEmpty ? "" : String(e.prefix(4))
    }

    var body: some View {
        HStack(spacing: 7) {
            ZStack {
                RoundedRectangle(cornerRadius: 6)
                    .fill(isFailed ? Color.red.opacity(0.14) : SidebarPalette.hover)
                    .frame(width: 24, height: 24)
                switch upload.state {
                case .uploading:
                    ProgressView().controlSize(.mini)
                case .waiting:
                    Image(systemName: "clock")
                        .font(.system(size: 11))
                        .foregroundStyle(SidebarPalette.soft)
                        .help(connected ? "等待上传" : "已暂存，联网后上传")
                case .failed(let message):
                    Button(action: onRetry) {
                        Image(systemName: "arrow.clockwise")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(.red)
                    }
                    .buttonStyle(.plain)
                    .help("上传失败：\(message)（点击重试）")
                case .ready:
                    if ext.isEmpty {
                        Image(systemName: "doc")
                            .font(.system(size: 11))
                            .foregroundStyle(SidebarPalette.soft)
                    } else {
                        Text(ext)
                            .font(.system(size: 8.5, weight: .semibold))
                            .foregroundStyle(SidebarPalette.soft)
                    }
                }
            }

            VStack(alignment: .leading, spacing: 1) {
                Text(upload.name)
                    .font(.system(size: 12.5))
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .frame(maxWidth: 150, alignment: .leading)
                if case .failed = upload.state {
                    Text("上传失败")
                        .font(.system(size: 10.5))
                        .foregroundStyle(.red)
                } else if let size = upload.size, size > 0 {
                    Text(ByteCountFormatter.string(fromByteCount: size, countStyle: .file))
                        .font(.system(size: 10.5))
                        .foregroundStyle(SidebarPalette.faint)
                }
            }

            if !sending {
                Button(action: onRemove) {
                    Image(systemName: "xmark")
                        .font(.system(size: 10, weight: .medium))
                        .foregroundStyle(hovered ? SidebarPalette.text : SidebarPalette.faint)
                        .frame(width: 18, height: 18)
                        .background(hovered ? SidebarPalette.hover : .clear, in: Circle())
                        .contentShape(Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("移除附件")
                .help("移除")
            }
        }
        .padding(.leading, 6)
        .padding(.trailing, 6)
        .frame(height: 38)
        .background(ChatColor.soft, in: RoundedRectangle(cornerRadius: 10))
        .overlay(
            RoundedRectangle(cornerRadius: 10)
                .strokeBorder(isFailed ? Color.red.opacity(0.6) : SidebarPalette.border, lineWidth: 0.5)
                .allowsHitTesting(false)
        )
        .onHover { hovered = $0 }
        .help(upload.name)
    }
}
