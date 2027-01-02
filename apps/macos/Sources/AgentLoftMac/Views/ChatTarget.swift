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

    /// An explicit recipient belongs to one draft. The picker preference survives sending.
    /// Leave textual mentions to the server, including multiple recipients and @all.
    func routing(selected: Set<String>, text: String, quote: ChannelMessage?, preferred: String?) -> ChannelRouting {
        let available = bots
        let explicit = available.filter { selected.contains($0.botId) }
        let pinned = available.first { $0.botId == preferred }
        let lead = available.first { $0.isLead == true } ?? available.first
        if !explicit.isEmpty { return .init(bot: explicit.first, ids: explicit.map(\.botId).sorted()) }
        if text.contains("@") {
            if text.firstMatch(of: #/(?:^|[\s(（])@(?:all|全体|所有人)(?=$|[\s,，.。:：;；)）!！?？])/#.ignoresCase()) != nil {
                return .init(bot: lead, ids: [])
            }
            var mentions: [ChannelBotItem] = []
            for member in available where Self.mentions(member.name, in: text) || Self.mentions(member.botId, in: text) {
                mentions.append(member)
            }
            if !mentions.isEmpty { return .init(bot: mentions.count == 1 ? mentions.first : lead, ids: []) }
        }
        if let pinned { return .init(bot: pinned, ids: [pinned.botId]) }
        let replied = quote?.authorKind == "bot" ? available.first { $0.botId == quote?.authorId } : nil
        return .init(bot: replied ?? lead, ids: [])
    }

    private static func mentions(_ name: String, in text: String) -> Bool {
        guard !name.isEmpty else { return false }
        let token = "@" + name
        var rest = text[...]
        while let range = rest.range(of: token, options: .caseInsensitive) {
            let left = text[..<range.lowerBound].last
            let right = text[range.upperBound...].first
            if right == " " || ((left == nil || left?.isWhitespace == true || left == "(" || left == "（") &&
                (right == nil || right?.isWhitespace == true || right.map { ",，.。:：;；)）!！?？".contains($0) } == true)) { return true }
            rest = text[range.upperBound...]
        }
        return false
    }
}

struct ChannelRouting {
    let bot: ChannelBotItem?
    let ids: [String]
}

struct ChatCompletion: Identifiable, Equatable {
    let prefix: String
    let token: String
    let suffix: String
    let detail: String
    var id: String { token }
    var replacement: String { prefix + token + " " + suffix }
    var cursorAfterUTF16: Int { (prefix + token + " ").utf16.count }

    static func matches(
        _ text: String,
        cursorUTF16: Int? = nil,
        bots: [ChannelBotItem],
        commands: [CustomSlashCommand]
    ) -> [Self] {
        let clampedOffset = min(max(0, cursorUTF16 ?? text.utf16.count), text.utf16.count)
        let cursorIdx = String.Index(utf16Offset: clampedOffset, in: text)
        let beforeCursor = text[..<cursorIdx]
        let afterCursor = String(text[cursorIdx...])

        let start = beforeCursor.lastIndex(where: { $0.isWhitespace || $0 == "(" || $0 == "（" })
            .map { beforeCursor.index(after: $0) } ?? beforeCursor.startIndex
        let prefix = String(beforeCursor[..<start])
        let token = beforeCursor[start...]
        guard !token.isEmpty else { return [] }
        let query = String(token.dropFirst())
        let suffix = afterCursor.hasPrefix(" ") ? String(afterCursor.dropFirst()) : afterCursor

        if token.first == "@" {
            var results: [Self] = []
            if bots.count > 1 {
                let allMatches = query.isEmpty
                    || "all".localizedCaseInsensitiveContains(query)
                    || "全体".localizedCaseInsensitiveContains(query)
                    || "所有人".localizedCaseInsensitiveContains(query)
                if allMatches {
                    results.append(Self(prefix: prefix, token: "@全体", suffix: suffix, detail: "通知群内全部 Bot"))
                }
            }
            for bot in bots where query.isEmpty || bot.name.localizedCaseInsensitiveContains(query) {
                results.append(Self(prefix: prefix, token: "@" + bot.name, suffix: suffix, detail: bot.isLead == true ? "群负责人" : bot.model ?? ""))
            }
            return results
        }
        guard token.first == "/" || token.first == "／",
              !prefix.contains("\n"), prefix.split(whereSeparator: \.isWhitespace).allSatisfy({ $0.hasPrefix("@") })
        else { return [] }
        var seen = Set<String>()
        var matches: [[Self]] = [[], [], []]
        let lower = query.lowercased()
        for command in commands where seen.insert(command.name).inserted {
            let name = command.name.lowercased()
            let description = command.description ?? ""
            let prompt = command.prompt ?? ""
            let tier: Int
            if lower.isEmpty || name.hasPrefix(lower) { tier = 0 }
            else if name.contains(lower) { tier = 1 }
            else if description.localizedCaseInsensitiveContains(query) || prompt.localizedCaseInsensitiveContains(query) { tier = 2 }
            else { continue }
            let detail = description.isEmpty ? String(prompt.prefix(80)) : description
            matches[tier].append(Self(prefix: prefix, token: "/" + command.name, suffix: suffix, detail: detail))
        }
        return matches.flatMap { $0 }
    }
}
