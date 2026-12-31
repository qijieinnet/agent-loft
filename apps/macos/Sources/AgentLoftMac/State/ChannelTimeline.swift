import LoftKit

extension FleetStore {
    /// A steer gets its own (later) seq but belongs immediately before its target.
    /// Keep the backing array in seq order for both pagination directions.
    func channelTimelineMessages(in bucket: String) -> [ChannelMessage] {
        guard let rows = channelMessagesById[bucket] else { return [] }
        var supplements: [String: [ChannelMessage]] = [:]
        for row in rows where row.authorKind == "user" && row.taskId != nil {
            if let target = row.replyToId { supplements[target, default: []].append(row) }
        }
        guard !supplements.isEmpty else { return rows }
        let targets = Set(rows.lazy.filter { $0.authorKind == "bot" || $0.authorKind == "task" }.map(\.id))
        var ordered: [ChannelMessage] = []
        ordered.reserveCapacity(rows.count)
        for row in rows {
            if row.authorKind == "user", row.taskId != nil, let target = row.replyToId, targets.contains(target) { continue }
            if targets.contains(row.id), let before = supplements[row.id] { ordered.append(contentsOf: before) }
            ordered.append(row)
        }
        return ordered
    }

    enum ChannelProgress {
        case delta(String)
        case step(ChannelMessageStep)
    }

    func appendChannelProgress(_ progress: ChannelProgress, profileId: String, channelId: String,
                               messageId: String, topicId: String?) {
        let key = "\(profileId)::\(channelId)::\(messageId)"
        guard !deletedChannelMessages.contains(key) else { return }
        if let topicId { channelMessageTopicMap[key] = .some(topicId == "main" ? nil : topicId) }
        if let topic = channelMessageTopicMap[key] {
            let bucket = channelMessageBucketKey(serverProfileId: profileId, channelId: channelId, topicId: topic)
            if let i = channelMessagesById[bucket]?.lastIndex(where: { $0.id == messageId }) {
                guard !Self.isTerminalChannelStatus(channelMessagesById[bucket]?[i].status) else { return }
                switch progress {
                case .delta(let text): channelMessagesById[bucket]?[i].text += text
                case .step(let step): channelMessagesById[bucket]?[i].steps.append(step)
                }
                return
            }
        }
        // A delta carries no seq. Fabricating one can advance the sync cursor past
        // the actual message or even put it into the wrong topic.
        switch progress {
        case .delta(let text): pendingChannelDeltas[key, default: ("", [])].text += text
        case .step(let step): pendingChannelDeltas[key, default: ("", [])].steps.append(step)
        }
    }

    func mergeChannelSnapshot(_ incoming: [ChannelMessage], profileId: String, channelId: String, topicId: String?) {
        guard !incoming.isEmpty else { return }
        let bucket = channelMessageBucketKey(serverProfileId: profileId, channelId: channelId, topicId: topicId)
        var rows = channelMessagesById[bucket] ?? []
        var reorder = false
        for var message in incoming where message.topicId == topicId {
            let key = "\(profileId)::\(channelId)::\(message.id)"
            guard !deletedChannelMessages.contains(key) else { continue }
            channelMessageTopicMap[key] = .some(topicId)
            if let progress = pendingChannelDeltas.removeValue(forKey: key) {
                if message.text.isEmpty && !Self.isTerminalChannelStatus(message.status) { message.text = progress.text }
                if message.steps.isEmpty { message.steps = progress.steps }
            }
            if let i = rows.lastIndex(where: { $0.id == message.id }) {
                reorder = reorder || rows[i].seq != message.seq
                rows[i] = Self.mergeChannelMessage(existing: rows[i], incoming: message)
            } else {
                reorder = reorder || (rows.last?.seq ?? 0) > message.seq
                rows.append(message)
            }
        }
        if reorder { rows.sort { $0.seq < $1.seq } }
        channelMessagesById[bucket] = rows
    }

    func deleteChannelRow(profileId: String, channelId: String, messageId: String) {
        let key = "\(profileId)::\(channelId)::\(messageId)"
        // The HTTP page may have been taken before ch-msg-del.
        deletedChannelMessages.insert(key)
        pendingChannelDeltas[key] = nil
        channelMessageTopicMap[key] = nil
        let prefix = "\(profileId)::ch::\(channelId)::"
        for bucket in channelMessagesById.keys where bucket.hasPrefix(prefix) {
            if let i = channelMessagesById[bucket]?.lastIndex(where: { $0.id == messageId }) {
                channelMessagesById[bucket]?.remove(at: i)
                break
            }
        }
        syncChannelBusy(profileId: profileId, channelId: channelId)
    }
}
