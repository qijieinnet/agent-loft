import Foundation
import LoftKit

/// Captured when the user starts an action. Changing the main selection must not redirect it.
enum ChatTarget {
    case direct(ConversationSummary)
    case group(String, ChannelSummary, String?)

    var server: String {
        switch self {
        case .direct(let c): c.serverProfileId
        case .group(let server, _, _): server
        }
    }
    var conversation: ConversationSummary? {
        if case .direct(let c) = self { return c }
        return nil
    }
    var channel: ChannelSummary? {
        if case .group(_, let c, _) = self { return c }
        return nil
    }
    var topic: String? {
        if case .group(_, _, let topic) = self { return topic }
        return nil
    }
    var bucket: String {
        switch self {
        case .direct(let c): c.id
        case .group(let server, let c, let topic): "\(server)::ch::\(c.id)::\(topic ?? "main")"
        }
    }
    var readOnly: Bool {
        guard let topic else { return false }
        return topic.hasPrefix("read_") || topic.hasPrefix("ask_") ||
            channel?.topics?.first(where: { $0.id == topic })?.isReadOnly == true
    }
    func permits(_ agent: String) -> Bool {
        !readOnly || ["claude", "codex"].contains(agent)
    }
    var bots: [ChannelBotItem] { (channel?.bots ?? []).filter { $0.unavailableReason == nil } }

    func modelBot(selected: Set<String>, text: String, quote: ChannelMessage?) -> ChannelBotItem? {
        let available = bots
        if selected.count == 1, let hit = available.first(where: { selected.contains($0.botId) }) { return hit }
        let mentioned = available.filter { text.contains("@\($0.name)") }
        if mentioned.count == 1 { return mentioned.first }
        if quote?.authorKind == "bot", let hit = available.first(where: { $0.botId == quote?.authorId }) { return hit }
        return available.first(where: { $0.isLead == true }) ?? available.first
    }
}

struct ChatCompletion: Identifiable, Equatable {
    let prefix: String
    let token: String
    let detail: String
    var id: String { token }
    var replacement: String { prefix + token + " " }

    static func matches(_ text: String, bots: [ChannelBotItem], commands: [CustomSlashCommand]) -> [Self] {
        let start = text.lastIndex(where: { $0.isWhitespace }).map { text.index(after: $0) } ?? text.startIndex
        let prefix = String(text[..<start])
        let token = text[start...]
        let query = String(token.dropFirst())
        if token.first == "@" {
            return bots.filter { query.isEmpty || $0.name.localizedCaseInsensitiveContains(query) }.map {
                Self(prefix: prefix, token: "@" + $0.name, detail: $0.isLead == true ? "群负责人" : $0.model ?? "")
            }
        }
        guard token.first == "/" || token.first == "／",
              !prefix.contains("\n"), prefix.split(whereSeparator: \.isWhitespace).allSatisfy({ $0.hasPrefix("@") })
        else { return [] }
        var seen = Set<String>()
        return commands.compactMap { command in
            guard seen.insert(command.name).inserted,
                  query.isEmpty || command.name.localizedCaseInsensitiveContains(query) ||
                  command.description?.localizedCaseInsensitiveContains(query) == true else { return nil }
            return Self(prefix: prefix, token: "/" + command.name, detail: command.description ?? "")
        }
    }
}
