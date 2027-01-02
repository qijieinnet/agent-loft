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
        !sending && target.channel?.archivedAt == nil && hasDraft && uploads.allSatisfy(\.canQueue)
    }
    private var showStopButton: Bool {
        !sending && busy && !hasDraft && target.channel?.archivedAt == nil
    }
    private var choices: [ChatCompletion] {
        guard dismissFor != text else { return [] }
        var commands = target.channel?.commands ?? []
        if let botID = target.conversation?.botId {
            commands = fleet.botsByServer[target.server]?.first(where: { $0.id == botID })?.commands ?? []
        } else if target.conversation != nil {
            commands = [("new", "开启新会话"), ("compact", "压缩上下文"), ("status", "查看会话状态"),
                         ("fork", "分叉当前会话"), ("stop", "停止回复")].map { CustomSlashCommand(name: $0.0, description: $0.1) }
        }
        return ChatCompletion.matches(text, bots: target.bots, commands: commands)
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
        .onChange(of: fleet.quoteByChannelBucket[key]?.id) { _, id in
            if id != nil { focus += 1 }
        }
        .onChange(of: fleet.editFocusByBucket[key]) { _, request in
            if request != nil { focus += 1 }
        }
        .onChange(of: target.bots.map(\.botId)) { _, ids in
            if let pinned = fleet.preferredBotByChannelBucket[key], !ids.contains(pinned) {
                fleet.preferredBotByChannelBucket[key] = nil
            }
        }
        .fileImporter(isPresented: $importer, allowedContentTypes: [.item], allowsMultipleSelection: true) { result in
            if case .success(let urls) = result { fleet.stageFileURLs(urls, target: target) }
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
                   }, pasteImage: { fleet.stagePastedImage($0, target: target) },
                   addFiles: { fleet.stageFileURLs($0, target: target) }, focusRequest: focus)
            .onChange(of: !sending && fleet.statuses[target.server]?.isConnected == true, initial: true) { _, available in
                if available { fleet.uploadStagedFiles(for: target) }
            }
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
            if target.conversation != nil || (!target.bots.isEmpty && target.channel?.archivedAt == nil) {
                ComposerModelButton(selection: .init(target: target, fleet: fleet), fleet: fleet, expanded: picker)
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
                    HStack(spacing: 6) {
                        if upload.kind == "image", let path = upload.localPath {
                            StagedPreview(path: path)
                        } else {
                            Image(systemName: "doc").padding(.leading, 6)
                            Text(upload.name).lineLimit(1).frame(maxWidth: 142)
                        }
                        switch upload.state {
                        case .waiting:
                            Image(systemName: "clock").help(fleet.statuses[target.server]?.isConnected == true ? "等待上传" : "已暂存，联网后上传")
                        case .uploading:
                            ProgressView().controlSize(.mini).help("正在上传")
                        case .ready:
                            Image(systemName: "checkmark.circle").help("已上传")
                        case .failed(let message):
                            Button("重试", systemImage: "arrow.clockwise") {
                                fleet.retryStagedUpload(id: upload.id, target: target)
                            }
                            .buttonStyle(.plain).foregroundStyle(.red).help("上传失败：\(message)")
                        }
                        ChatIcon("xmark", "移除附件", size: 22) {
                            fleet.removeStagedUpload(id: upload.id, target: target)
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
    @ViewState private var rawData: Data? = nil
    @ViewState private var preview = false
    var body: some View {
        Group {
            if let image { Image(nsImage: image).resizable().scaledToFill() }
            else { Image(systemName: "photo") }
        }
        .frame(width: 54, height: 54).clipShape(RoundedRectangle(cornerRadius: 9))
        .task(id: path) {
            let data = try? Data(contentsOf: URL(fileURLWithPath: path))
            rawData = data
            image = data.flatMap { PhotoImageDecoder.decode(data: $0)?.image } ?? NSImage(contentsOfFile: path)
        }
        .onTapGesture { preview = image != nil }
        .help("预览待发送图片")
        .loftPhotoWindow("图片预览", isPresented: $preview) {
            if let image {
                ChatPhotoViewer(source: .memory(image, data: rawData), items: [ChatPhotoItem(path: path)])
            }
        }
    }
}
