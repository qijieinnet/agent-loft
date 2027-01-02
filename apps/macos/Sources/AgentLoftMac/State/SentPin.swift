import Foundation
import LoftKit

struct SentPin: Equatable {
    let clientID: String
    let text: String
}

extension FleetStore {
    func beginSentPin(bucket: String, entry: OutboxEntry, waitForStart: Bool) {
        pendingSentPins[bucket, default: []].append(SentPin(clientID: entry.clientMsgId, text: entry.text))
        if !waitForStart { sentMessagePins[bucket] = entry.clientMsgId }
    }

    func clearSentPin(bucket: String) {
        sentMessagePins[bucket] = nil
        pendingSentPins[bucket] = nil
        queuedSentPins[bucket] = nil
    }

    func removeSentPin(bucket: String, clientID: String) {
        pendingSentPins[bucket]?.removeAll { $0.clientID == clientID }
        if pendingSentPins[bucket]?.isEmpty == true { pendingSentPins[bucket] = nil }
        if sentMessagePins[bucket] == clientID { sentMessagePins[bucket] = nil }
    }

    /// The direct WS echo uses a server-generated ID rather than the local outbox ID.
    /// Matches exact text first, then falls back to an expanded slash command (`/cmd`) in FIFO order.
    func acceptSentUser(bucket: String, id: String, text: String, queued: Bool) {
        guard var list = pendingSentPins[bucket], !list.isEmpty else { return }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let matchIndex = list.firstIndex { $0.text.trimmingCharacters(in: .whitespacesAndNewlines) == trimmed }
            ?? list.firstIndex { $0.text.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix("/") }
        guard let matchIndex else { return }
        let pending = list.remove(at: matchIndex)
        pendingSentPins[bucket] = list.isEmpty ? nil : list
        if queued {
            queuedSentPins[bucket, default: []].insert(id)
            if sentMessagePins[bucket] == pending.clientID { sentMessagePins[bucket] = nil }
        } else {
            sentMessagePins[bucket] = id
        }
    }

    func resolveQueuedPin(bucket: String, id: String, state: String) {
        guard queuedSentPins[bucket]?.remove(id) != nil else { return }
        if queuedSentPins[bucket]?.isEmpty == true { queuedSentPins[bucket] = nil }
        if state == "started" { sentMessagePins[bucket] = id }
    }
}
