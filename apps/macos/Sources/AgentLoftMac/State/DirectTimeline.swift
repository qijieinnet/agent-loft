import Foundation
import LoftKit

extension FleetStore {
    struct DirectStream {
        var startedAt: Int64?
        // Only complete blocks. Deltas append to the rendered row, not a second buffer.
        var committed: String?
    }

    // A supplement is a user row, not a turn boundary. In particular, the current
    // assistant is not necessarily the last row, even when no input is queued.
    @discardableResult
    private func currentReply(_ bucket: String, key: String, startedAt: Int64? = nil) -> Int {
        if let i = messagesByConv[bucket]?.lastIndex(where: \.isStreaming) { return i }
        let index = messagesByConv[bucket]?.count ?? 0
        messagesByConv[bucket, default: []].append(ChatMessage(
            id: "stream_\(UUID().uuidString)", convKey: key, seq: 0, role: .assistant, text: "",
            ts: startedAt ?? Int64(Date().timeIntervalSince1970 * 1000), isStreaming: true
        ))
        return index
    }

    func clearDirectTurn(_ bucket: String) {
        activeTurnIdByConv[bucket] = nil
        steerIds[bucket] = nil
        directStreams[bucket] = nil
        liveStatusByConv[bucket] = nil
    }

    func endDirectTurn(_ bucket: String, note: String? = nil) {
        clearDirectTurn(bucket)
        guard let i = messagesByConv[bucket]?.lastIndex(where: \.isStreaming) else { return }
        if let note {
            messagesByConv[bucket]?[i].steps.append(note)
        } else if let row = messagesByConv[bucket]?[i], row.text.isEmpty && row.steps.isEmpty {
            messagesByConv[bucket]?.remove(at: i)
            return
        }
        messagesByConv[bucket]?[i].isStreaming = false
    }

    func discardDirectReplay(_ bucket: String) {
        clearDirectTurn(bucket)
        pendingUserRows[bucket] = nil
        if let i = messagesByConv[bucket]?.lastIndex(where: \.isStreaming) {
            messagesByConv[bucket]?.removeSubrange(i...)
        }
    }

    private func receiveUser(_ message: ChatMessage, profileId: String, queued: Bool, supplement: Bool, fromWeb: Bool) {
        let bucket = "\(profileId)::\(message.convKey)"
        if fromWeb && !supplement {
            var sentText = message.text
            if let name = currentUserByServer[profileId]?.name, sentText.hasPrefix("【\(name)】"),
               conversations.first(where: { $0.id == bucket })?.botRole == "shared" {
                sentText.removeFirst(name.count + 2)
            }
            acceptSentUser(bucket: bucket, id: message.id, text: sentText, queued: queued)
            if let i = messagesByConv[bucket]?.firstIndex(where: { row in
                guard row.clientMsgId != nil else { return false }
                if sentText.isEmpty { return row.text == "[\(message.attachments.count) 个附件]" }
                return row.text == sentText
            }) ?? messagesByConv[bucket]?.firstIndex(where: { row in
                // Bot/custom slash commands are expanded server-side before echoing back.
                row.clientMsgId != nil && row.text.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix("/")
            }) {
                messagesByConv[bucket]?.remove(at: i)
            }
        }
        if pendingUserRows[bucket]?.contains(where: { $0.id == message.id }) == true { return }
        var user = message
        if let i = messagesByConv[bucket]?.lastIndex(where: { $0.id == message.id }) {
            // REST may have seen an input before the WS replay explains that it is queued.
            if supplement || activeTurnIdByConv[bucket] == message.id { return }
            if let stored = messagesByConv[bucket]?.remove(at: i) { user = stored }
        }
        if queued {
            pendingUserRows[bucket, default: []].append(PendingUserRow(message: user))
            return
        }
        if !supplement, let i = messagesByConv[bucket]?.lastIndex(where: \.isStreaming),
           let reply = messagesByConv[bucket]?[i], reply.text.isEmpty, reply.steps.isEmpty {
            messagesByConv[bucket]?.remove(at: i)
            clearDirectTurn(bucket)
        }
        messagesByConv[bucket, default: []].append(user)
        guard !supplement else { return }
        activeTurnIdByConv[bucket] = user.id
        steerIds[bucket] = nil
        currentReply(bucket, key: user.convKey, startedAt: user.ts)
        setConversationBusy(profileId: profileId, convKey: user.convKey, busy: true)
    }

    func receiveQueueState(profileId: String, key: String, id: String, state: String) async {
        let bucket = "\(profileId)::\(key)"
        resolveQueuedPin(bucket: bucket, id: id, state: state)
        let index = pendingUserRows[bucket]?.firstIndex { $0.id == id }
        var user = index.flatMap { pendingUserRows[bucket]?.remove(at: $0).message }
        if state == "started" {
            if let user { messagesByConv[bucket, default: []].append(user) }
            // A queued input can also answer an outstanding question in this turn.
            guard messagesByConv[bucket]?.contains(where: \.isStreaming) != true else { return }
            activeTurnIdByConv[bucket] = id
            steerIds[bucket] = nil
            currentReply(bucket, key: key)
            setConversationBusy(profileId: profileId, convKey: key, busy: true)
            return
        }
        if user == nil, let i = messagesByConv[bucket]?.lastIndex(where: { $0.id == id }) {
            user = messagesByConv[bucket]?.remove(at: i)
        }
        guard let user else { return }
        if state == "dropped" {
            pendingUserRows[bucket, default: []].insert(PendingUserRow(message: user, state: state), at: index ?? 0)
        }
        await invalidateQueuedHistory(server: profileId, key: key, seq: user.seq)
    }

    // Both the subscribed state event and the conversation summary can be the last frame
    // seen for a turn. Clear the live row as well as the composer's stop button on idle.
    func receiveDirectState(profileId: String, key: String, busy: Bool) {
        setConversationBusy(profileId: profileId, convKey: key, busy: busy)
        if !busy { endDirectTurn("\(profileId)::\(key)") }
    }

    func receiveDirectEvent(_ event: LoftWSEvent, profileId: String) async {
        switch event {
        case .streamUser(let user, let queued, let supplement, let fromWeb):
            receiveUser(user, profileId: profileId, queued: queued, supplement: supplement, fromWeb: fromWeb)
        case .queueState(let key, let id, let state):
            await receiveQueueState(profileId: profileId, key: key, id: id, state: state)
        case .turnUpdated(let key, let turnId, let steerId, let startedAt):
            let bucket = "\(profileId)::\(key)"
            directStreams[bucket, default: DirectStream()].startedAt = startedAt
            if let turnId { activeTurnIdByConv[bucket] = turnId }
            steerIds[bucket] = steerId
            liveStatusByConv[bucket] = nil
            currentReply(bucket, key: key)
            setConversationBusy(profileId: profileId, convKey: key, busy: true)
        case .streamStatus(let key, let text):
            liveStatusByConv["\(profileId)::\(key)"] = text
        case .streamState(let key, let busy):
            receiveDirectState(profileId: profileId, key: key, busy: busy)
        case .streamStep(let key, _, let text):
            let bucket = "\(profileId)::\(key)"
            let i = currentReply(bucket, key: key)
            messagesByConv[bucket]?[i].steps.append(text)
        case .streamDelta(let key, let delta):
            let bucket = "\(profileId)::\(key)"
            let i = currentReply(bucket, key: key)
            liveStatusByConv[bucket] = nil
            if let committed = directStreams[bucket]?.committed, !committed.isEmpty,
               messagesByConv[bucket]?[i].text.utf8.count == committed.utf8.count {
                messagesByConv[bucket]?[i].text += "\n\n"
            }
            messagesByConv[bucket]?[i].text += delta
        case .streamText(let key, let text):
            let bucket = "\(profileId)::\(key)"
            let i = currentReply(bucket, key: key)
            liveStatusByConv[bucket] = nil
            let prior = directStreams[bucket]?.committed ?? ""
            let committed = prior.isEmpty ? text : prior + "\n\n" + text
            directStreams[bucket, default: DirectStream()].committed = committed
            messagesByConv[bucket]?[i].text = committed
        case .streamResult(let key, let text, let footer, let anchor, let at, let agent, let model):
            let bucket = "\(profileId)::\(key)"
            let i = currentReply(bucket, key: key)
            guard let row = messagesByConv[bucket]?[i] else { return }
            let result = ChatMessage(id: row.id, convKey: key, seq: 0, role: .assistant, agent: agent, model: model,
                text: directStreams[bucket]?.committed ?? (text.isEmpty ? row.text : text), steps: row.steps,
                footer: footer, ts: at ?? row.ts, anchor: anchor)
            if let at, let other = messagesByConv[bucket]?.lastIndex(where: { $0.role == .assistant && $0.seq > 0 && $0.ts == at }),
               let stored = messagesByConv[bucket]?[other] {
                messagesByConv[bucket]?[i] = Self.mergedResult(result, stored: stored)
                messagesByConv[bucket]?.remove(at: other)
            } else {
                messagesByConv[bucket]?[i] = result
            }
            clearDirectTurn(bucket)
            setConversationBusy(profileId: profileId, convKey: key, busy: false)
            await syncConversationDelta(serverProfileId: profileId, convKey: key)
        case .streamError(let key, let message):
            let bucket = "\(profileId)::\(key)"
            let errNote = "⚠️ 错误：\(message)"
            if let i = messagesByConv[bucket]?.lastIndex(where: \.isStreaming) {
                clearDirectTurn(bucket)
                if messagesByConv[bucket]?[i].text.isEmpty == true {
                    messagesByConv[bucket]?[i].text = errNote
                } else {
                    messagesByConv[bucket]?[i].text += "\n\n\(errNote)"
                }
                messagesByConv[bucket]?[i].isStreaming = false
            } else {
                clearDirectTurn(bucket)
                messagesByConv[bucket, default: []].append(ChatMessage(
                    id: "err_\(UUID().uuidString)", convKey: key, seq: 0, role: .system,
                    text: errNote, ts: Int64(Date().timeIntervalSince1970 * 1000)
                ))
            }
            setConversationBusy(profileId: profileId, convKey: key, busy: false)
        case .streamInterrupted(let key, let text):
            let bucket = "\(profileId)::\(key)"
            let note = text.isEmpty ? "已停止回复" : text
            if let i = messagesByConv[bucket]?.lastIndex(where: \.isStreaming) {
                clearDirectTurn(bucket)
                if messagesByConv[bucket]?[i].text.isEmpty == true {
                    messagesByConv[bucket]?[i].text = "⏹ \(note)"
                } else {
                    messagesByConv[bucket]?[i].steps.append(note)
                }
                messagesByConv[bucket]?[i].isStreaming = false
            } else {
                clearDirectTurn(bucket)
            }
            setConversationBusy(profileId: profileId, convKey: key, busy: false)
        default: break
        }
    }

    // REST can race ahead of the WS result. Stop the persistent cursor before
    // the unclaimed reply; result will fetch it again and bind it by exact `at`.
    func applyDirectPage(_ page: [SyncDeltaMessageDTO], bucket: String, key: String) -> [ChatMessage] {
        var end = page.endIndex
        if let startedAt = directStreams[bucket]?.startedAt {
            end = page.firstIndex { row in
                row.role == "assistant" && row.segment != true && row.ts >= startedAt &&
                    messagesByConv[bucket]?.contains(where: { $0.role == .assistant && !$0.isStreaming && $0.ts == row.ts }) != true
            } ?? end
        }
        let mapped = page[..<end].map { dto in
            ChatMessage(id: dto.id, convKey: key, seq: dto.seq, role: MessageRole(rawValue: dto.role) ?? .assistant,
                        agent: dto.agent, model: dto.model, text: dto.text, steps: dto.steps ?? [],
                        attachments: dto.attachments ?? [], footer: dto.footer, ts: dto.ts,
                        anchor: dto.anchor, segment: dto.segment ?? false)
        }
        if !mapped.isEmpty { mergeDirectHistory(mapped, bucket: bucket) }
        return mapped
    }

    private static func mergedResult(_ rendered: ChatMessage, stored: ChatMessage) -> ChatMessage {
        var result = stored
        if !rendered.text.isEmpty { result.text = rendered.text }
        if rendered.steps.count > result.steps.count { result.steps = rendered.steps }
        result.anchor = stored.anchor ?? rendered.anchor
        result.footer = stored.footer ?? rendered.footer
        return result
    }

    /// `seq` is a storage cursor, not display order. An already-dispatched queued
    /// input may precede the current result in SQLite. Supplements are WS-only.
    /// Upgrade rows in place by user id or by the server's unique result.at == ts.
    private func mergeDirectHistory(_ incoming: [ChatMessage], bucket: String) {
        let pending = pendingUserRows[bucket] ?? []
        if pending.isEmpty && directStreams[bucket] == nil, let first = incoming.first,
           let last = messagesByConv[bucket]?.last, last.seq > 0, last.role == .assistant,
           last.seq < first.seq, last.ts < first.ts {
            messagesByConv[bucket]?.append(contentsOf: incoming)
            return
        }
        var rows = messagesByConv[bucket] ?? []
        if rows.isEmpty && pending.isEmpty {
            messagesByConv[bucket] = incoming
            return
        }
        var indices: [String: Int] = [:]
        var results: [Int64: Int] = [:]
        for i in rows.indices {
            let row = rows[i]
            indices[row.id] = i
            if row.role == .assistant && row.seq == 0 && !row.isStreaming { results[row.ts] = i }
        }
        var additions: [ChatMessage] = []
        var insertion: Int?
        for var stored in incoming {
            if let i = pending.firstIndex(where: { $0.id == stored.id }) {
                stored.anchor = stored.anchor ?? pending[i].message.anchor
                pendingUserRows[bucket]?[i].message = stored
            } else if let i = indices[stored.id] {
                if !additions.isEmpty && insertion == nil { insertion = i }
                stored.anchor = stored.anchor ?? rows[i].anchor
                rows[i] = stored.role == .assistant ? Self.mergedResult(rows[i], stored: stored) : stored
            } else if stored.role == .assistant, let i = results[stored.ts] {
                if !additions.isEmpty && insertion == nil { insertion = i }
                rows[i] = Self.mergedResult(rows[i], stored: stored)
            } else {
                additions.append(stored)
            }
        }
        if !additions.isEmpty {
            // During cold-open replay the unfinished turn can arrive before any history page.
            let turnId = activeTurnIdByConv[bucket]
            let beforeLive = rows.firstIndex { $0.isStreaming || $0.clientMsgId != nil || $0.id == turnId }
            rows.insert(contentsOf: additions, at: insertion ?? beforeLive ?? rows.endIndex)
        }
        messagesByConv[bucket] = rows
    }
}
