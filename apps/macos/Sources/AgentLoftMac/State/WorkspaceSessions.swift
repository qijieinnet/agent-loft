import Foundation
import LoftKit

extension ConversationSummary {
    var allowsBotRollover: Bool {
        botId != nil && botRole != "analysis" && botRole != "delegation"
    }
}

extension FleetStore {
    func showWorkspace(_ subject: WorkspaceSubject) {
        requestedWorkspace = subject
        Task {
            if let key = subject.convKey { await openConversation(serverProfileId: subject.server, convKey: key) }
            else { await openChannel(serverProfileId: subject.server, channelId: subject.id) }
        }
    }

    func startWorkspaceSession(_ subject: WorkspaceSubject, compact: Bool = false) {
        let action = subject.actionID
        guard workspaceActions.insert(action).inserted else { return }
        let server = subject.server
        let owner = currentUserByServer[server]?.id
        sessionFeedback[action] = nil
        Task {
            defer { workspaceActions.remove(action) }
            do {
                guard currentUserByServer[server]?.id == owner else { return }
                let api = try sessionClient(server)
                let message: String
                if subject.isBot {
                    guard let key = subject.convKey else { return }
                    let result = try await api.rolloverBotConversation(botId: subject.id, convKey: key)
                    guard try sessionClient(server) === api else { return }
                    message = result.rolled ? "已开启新话题，聊天记录和工作状态本已保留" : "当前没有需要滚存的上下文"
                    await syncConversationDelta(serverProfileId: server, convKey: key)
                } else {
                    let id = subject.id
                    let group = "\(server)::ch::\(id)"
                    let topic = channelTopicIdByKey[group]
                    if compact {
                        let count = try await api.compactChannel(channelId: id)
                        guard try sessionClient(server) === api else { return }
                        message = "已压缩 \(count) 条消息"
                    } else {
                        let main = channelMessageBucketKey(serverProfileId: server, channelId: id, topicId: nil)
                        let draft = draftTextByChannelBucket[main]
                        let uploads = stagedUploadsByConv[main]?.map(\.id)
                        let divider = try await api.resetChannel(channelId: id)
                        guard try sessionClient(server) === api, divider.channelId == id else { return }
                        message = "已开启新对话"
                        if draftTextByChannelBucket[main] == draft && stagedUploadsByConv[main]?.map(\.id) == uploads {
                            discardChannelDraft(bucket: main)
                        }
                        mergeChannelSnapshot([divider], profileId: server, channelId: id, topicId: nil)
                    }
                    // Reset/compact operate on the main thread, never on a parallel topic.
                    if channelTopicIdByKey[group] == topic { channelTopicIdByKey[group] = nil }
                    await syncChannelDelta(serverProfileId: server, channelId: id, topicId: nil, refreshRecentTail: true)
                }
                guard try sessionClient(server) === api else { return }
                sessionFeedback[action] = message
            } catch {
                if owner == currentUserByServer[server]?.id { lastActionError = error.localizedDescription }
            }
        }
    }

    private func discardChannelDraft(bucket: String) {
        draftTextByChannelBucket[bucket] = nil
        quoteByChannelBucket[bucket] = nil
        mentionedBotIdsByChannelBucket[bucket] = nil
        clearSentPin(bucket: bucket)
        discardStagedUploads(bucket: bucket)
    }

    func discardChannelHistory(server: String, channel: String) {
        let group = "\(server)::ch::\(channel)"
        let prefix = group + "::"
        let stream = "\(server)::\(channel)::"
        channelRevisions[group, default: 0] += 1
        channelTopicIdByKey[group] = nil
        channelScheduleById[group] = nil
        channelMessageTopicMap = channelMessageTopicMap.filter { !$0.key.hasPrefix(stream) }
        pendingChannelDeltas = pendingChannelDeltas.filter { !$0.key.hasPrefix(stream) }
        deletedChannelMessages = deletedChannelMessages.filter { !$0.hasPrefix(stream) }
        channelHasMoreById = channelHasMoreById.filter { !$0.key.hasPrefix(prefix) }
        var buckets = Set(channelMessagesById.keys.filter { $0.hasPrefix(prefix) })
        buckets.formUnion(draftTextByChannelBucket.keys.lazy.filter { $0.hasPrefix(prefix) })
        buckets.formUnion(stagedUploadsByConv.keys.lazy.filter { $0.hasPrefix(prefix) })
        buckets.formUnion(quoteByChannelBucket.keys.lazy.filter { $0.hasPrefix(prefix) })
        buckets.formUnion(mentionedBotIdsByChannelBucket.keys.lazy.filter { $0.hasPrefix(prefix) })
        buckets.formUnion(preferredBotByChannelBucket.keys.lazy.filter { $0.hasPrefix(prefix) })
        for bucket in buckets {
            channelMessagesById[bucket] = nil
            preferredBotByChannelBucket[bucket] = nil
            discardChannelDraft(bucket: bucket)
        }
    }
}
