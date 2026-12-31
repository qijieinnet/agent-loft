import Foundation
import LoftKit

struct SentPin {
    let clientID: String
    let text: String
}

extension FleetStore {
    func beginSentPin(bucket: String, entry: OutboxEntry, waitForStart: Bool) {
        pendingSentPins[bucket] = SentPin(clientID: entry.clientMsgId, text: entry.text)
        if !waitForStart { sentMessagePins[bucket] = entry.clientMsgId }
    }

    func clearSentPin(bucket: String) {
        sentMessagePins[bucket] = nil
        pendingSentPins[bucket] = nil
        queuedSentPins[bucket] = nil
    }

    /// The direct WS echo uses a server-generated ID rather than the local outbox ID.
    func acceptSentUser(bucket: String, id: String, text: String, queued: Bool) {
        guard let pending = pendingSentPins[bucket], pending.text == text.trimmingCharacters(in: .whitespacesAndNewlines) else { return }
        pendingSentPins[bucket] = nil
        if queued {
            queuedSentPins[bucket, default: []].insert(id)
            if sentMessagePins[bucket] == pending.clientID { sentMessagePins[bucket] = nil }
        } else { sentMessagePins[bucket] = id }
    }

    func resolveQueuedPin(bucket: String, id: String, state: String) {
        guard queuedSentPins[bucket]?.remove(id) != nil else { return }
        if queuedSentPins[bucket]?.isEmpty == true { queuedSentPins[bucket] = nil }
        if state == "started" { sentMessagePins[bucket] = id }
    }
}
