import Foundation
import LoftKit

enum QueueAction { case edit, steer(String), ask, read }

extension FleetStore {
    private func appendText(_ text: String, to target: ChatTarget) {
        guard !text.isEmpty else { return }
        let key = target.bucket
        let prior = target.channel == nil ? draftTextByConv[key] : draftTextByChannelBucket[key]
        let combined = (prior?.isEmpty == false ? (prior ?? "") + "\n" : "") + text
        if target.channel == nil { draftTextByConv[key] = combined }
        else { draftTextByChannelBucket[key] = combined }
    }

    private func restoreUploads(_ draft: RewindDraftDTO?, to bucket: String) {
        let existing = Set((stagedUploadsByConv[bucket] ?? []).map(\.id))
        for file in draft?.uploads ?? [] where !existing.contains(file.id) {
            stagedUploadsByConv[bucket, default: []].append(
                StagedUpload(id: file.id, name: file.name, kind: file.kind, size: file.size, remotePath: file.resolvedRemotePath)
            )
        }
        if (draft?.missing ?? 0) > 0 { lastActionError = "部分附件已被清理，请重新添加" }
    }

    func restoreDraft(_ draft: RewindDraftDTO?, message: ChatMessage, to conv: ConversationSummary) {
        appendText(draft?.text ?? message.text, to: .direct(conv))
        restoreUploads(draft, to: conv.id)
        editFocusByBucket[conv.id, default: 0] += 1
    }

    func rewind(_ conv: ConversationSummary, message: ChatMessage, api: LoftAPIClient) async throws {
        let result = try await api.rewindConversation(convKey: conv.key, id: message.id, anchor: message.anchor,
                                                      sessionId: sessionInfo[conv.id]?.sessionId)
        restoreDraft(result.draft, message: message, to: conv)
        if result.queued != true, messagesByConv[conv.id]?.contains(where: { $0.id == message.id }) == true {
            await resetHistory(server: conv.serverProfileId, key: conv.key, from: message.seq, messageId: message.id)
        }
    }

    func changeQueued(_ conv: ConversationSummary, message: ChatMessage, action: QueueAction, api: LoftAPIClient) async throws {
        let result = try await api.cancelQueued(convKey: conv.key, id: message.id)
        if pendingUserRows[conv.id]?.contains(where: { $0.id == message.id }) == true {
            await receiveQueueState(profileId: conv.serverProfileId, key: conv.key, id: message.id, state: "removed")
        }
        let text = result.draft?.text ?? message.text
        switch action {
        case .edit, .read: restoreDraft(result.draft, message: message, to: conv)
        case .ask: queuedQuestion = (conv, text); showQuickAskSheet = true
        case .steer(let steerId):
            do { try await steerQueued(conv, text: text, steerId: steerId) }
            catch { restoreDraft(result.draft, message: message, to: conv); throw error }
        }
    }

    func changeQueued(_ target: ChatTarget, message: ChannelMessage, task: ChannelScheduleItem, action: QueueAction,
                      api: LoftAPIClient) async throws {
        guard let id = task.taskId, let bot = task.botId else { throw LoftAPIError.invalidResponse }
        let channel = message.channelId
        let draft = try await api.cancelQueued(channel: channel, message: message.id, task: id)
        let text = draft.text ?? message.text
        let key = target.bucket
        do {
            switch action {
            case .edit:
                if let reply = message.replyToId {
                    if let found = channelMessagesById[key]?.first(where: { $0.id == reply }) {
                        quoteByChannelBucket[key] = found
                    } else if let quoteText = message.quoteText, !quoteText.isEmpty {
                        quoteByChannelBucket[key] = ChannelMessage(
                            id: reply,
                            channelId: channel,
                            seq: 0,
                            authorKind: "user",
                            authorId: "",
                            authorName: "引用消息",
                            text: quoteText,
                            status: "done",
                            topicId: message.topicId,
                            createdAt: message.createdAt
                        )
                    }
                }
                mentionedBotIdsByChannelBucket[key] = Set(draft.targetBotIds ?? [bot])
                appendText(text, to: target)
                restoreUploads(draft, to: key)
                editFocusByBucket[key, default: 0] += 1
            case .steer(let peer): try await api.steerTask(channel: channel, task: peer, text: text)
            case .ask, .read:
                let mode = if case .ask = action { "ask" } else { "read" }
                if let topic = try await api.requeue(channel: channel, text: text, bot: bot, mode: mode),
                   activeChannel?.serverProfileId == target.server, activeChannel?.channel.id == channel,
                   channelTopicIdByKey["\(target.server)::ch::\(channel)"] == target.topic {
                    await selectChannelTopic(serverProfileId: target.server, channelId: channel, topicId: topic)
                }
            }
        } catch {
            appendText(text, to: target)
            restoreUploads(draft, to: key)
            throw error
        }
    }
}
