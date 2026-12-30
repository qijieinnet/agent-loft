import Foundation

public enum MermaidDirection: String, Sendable, Equatable {
    case td = "TD"
    case tb = "TB"
    case lr = "LR"
    case rl = "RL"
    case bt = "BT"

    public var isHorizontal: Bool { self == .lr || self == .rl }
}

public enum MermaidNodeShape: String, Sendable, Equatable {
    case rect       // [label]
    case rounded    // (label)
    case stadium    // ([label])
    case diamond    // {label}
    case circle     // ((label))
    case startEnd   // [*]
}

public struct MermaidFlowNode: Sendable, Equatable, Identifiable {
    public let id: String
    public var label: String
    public var shape: MermaidNodeShape
    public var subgraph: String?

    public init(id: String, label: String, shape: MermaidNodeShape = .rect, subgraph: String? = nil) {
        self.id = id
        self.label = label
        self.shape = shape
        self.subgraph = subgraph
    }
}

public struct MermaidFlowEdge: Sendable, Equatable, Identifiable {
    public let id: String
    public let from: String
    public let to: String
    public let label: String?
    public let dashed: Bool

    public init(id: String, from: String, to: String, label: String? = nil, dashed: Bool = false) {
        self.id = id
        self.from = from
        self.to = to
        self.label = label
        self.dashed = dashed
    }
}

public struct MermaidSequenceMessage: Sendable, Equatable, Identifiable {
    public let id: String
    public let from: String
    public let to: String
    public let label: String
    public let dashed: Bool

    public init(id: String, from: String, to: String, label: String, dashed: Bool = false) {
        self.id = id
        self.from = from
        self.to = to
        self.label = label
        self.dashed = dashed
    }
}

public enum MermaidDiagram: Sendable, Equatable {
    case flowchart(direction: MermaidDirection, nodes: [MermaidFlowNode], edges: [MermaidFlowEdge])
    case sequence(participants: [String], messages: [MermaidSequenceMessage])
    case state(nodes: [MermaidFlowNode], edges: [MermaidFlowEdge])
}

/// Pure Swift Mermaid diagram parser (zero WebView / zero JS runtime).
/// Supports `flowchart`/`graph` (TD/TB/LR/RL/BT), `sequenceDiagram`, and `stateDiagram` / `stateDiagram-v2`.
public enum MermaidParser {
    private static let maxNodes = 120
    private static let maxEdges = 240

    public static func parse(_ source: String) -> MermaidDiagram? {
        let rawLines = source
            .replacingOccurrences(of: "\r\n", with: "\n")
            .split(separator: "\n", omittingEmptySubsequences: false)
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .filter { !$0.isEmpty && !$0.hasPrefix("%%") }

        guard let header = rawLines.first else { return nil }
        let body = Array(rawLines.dropFirst())

        if header.hasPrefix("flowchart") || header.hasPrefix("graph") {
            let dirToken = header.split(whereSeparator: { $0.isWhitespace }).dropFirst().first.map { String($0).uppercased() } ?? "TD"
            let dir = MermaidDirection(rawValue: dirToken) ?? .td
            return parseFlowchart(direction: dir, lines: body)
        }
        if header.hasPrefix("sequenceDiagram") {
            return parseSequence(lines: body)
        }
        if header.hasPrefix("stateDiagram") {
            return parseState(lines: body)
        }
        return nil
    }

    // MARK: - Flowchart / Graph

    private static func parseFlowchart(direction: MermaidDirection, lines: [String]) -> MermaidDiagram? {
        var nodesOrder: [String] = []
        var nodesById: [String: MermaidFlowNode] = [:]
        var edges: [MermaidFlowEdge] = []
        var currentSubgraph: String? = nil

        func upsertNode(_ parsed: MermaidFlowNode) {
            if var existing = nodesById[parsed.id] {
                if existing.label == existing.id && parsed.label != parsed.id {
                    existing.label = parsed.label
                    existing.shape = parsed.shape
                }
                if existing.subgraph == nil, let sg = parsed.subgraph ?? currentSubgraph {
                    existing.subgraph = sg
                }
                nodesById[parsed.id] = existing
            } else if nodesOrder.count < maxNodes {
                var node = parsed
                if node.subgraph == nil { node.subgraph = currentSubgraph }
                nodesOrder.append(node.id)
                nodesById[node.id] = node
            }
        }

        for line in lines {
            if line.hasPrefix("subgraph ") {
                let rawTitle = String(line.dropFirst("subgraph ".count)).trimmingCharacters(in: .whitespaces)
                currentSubgraph = stripQuotes(rawTitle)
                continue
            }
            if line == "end" {
                currentSubgraph = nil
                continue
            }
            if line.hasPrefix("style ") || line.hasPrefix("classDef ") || line.hasPrefix("class ") || line.hasPrefix("linkStyle ") {
                continue
            }

            // Support semicolon-separated statements on one line
            let statements = line.split(separator: ";").map { String($0).trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
            for stmt in statements {
                if let edgeMatch = parseFlowEdge(stmt) {
                    let fromNode = parseFlowNodeToken(edgeMatch.fromRaw)
                    let toNode = parseFlowNodeToken(edgeMatch.toRaw)
                    upsertNode(fromNode)
                    upsertNode(toNode)
                    if edges.count < maxEdges {
                        edges.append(MermaidFlowEdge(
                            id: "e_\(edges.count)",
                            from: fromNode.id,
                            to: toNode.id,
                            label: edgeMatch.label,
                            dashed: edgeMatch.dashed
                        ))
                    }
                } else {
                    let node = parseFlowNodeToken(stmt)
                    if !node.id.isEmpty && !node.id.contains(" ") {
                        upsertNode(node)
                    }
                }
            }
        }

        let nodes = nodesOrder.compactMap { nodesById[$0] }
        guard !nodes.isEmpty else { return nil }
        return .flowchart(direction: direction, nodes: nodes, edges: edges)
    }

    private struct RawEdgeMatch {
        let fromRaw: String
        let toRaw: String
        let label: String?
        let dashed: Bool
    }

    private static func parseFlowEdge(_ stmt: String) -> RawEdgeMatch? {
        // Check labeled inline arrow patterns first:
        // 1) A -. label .-> B
        // 2) A -- label --> B
        // 3) A -->|label| B, A -.->|label| B, A ==>|label| B, A ---|label| B
        // 4) A --> B, A -.-> B, A ==> B, A --- B

        // Pattern: `A -. label .-> B`
        if let r1 = stmt.range(of: " -."), let r2 = stmt.range(of: ".->", range: r1.upperBound..<stmt.endIndex) {
            let fromRaw = String(stmt[..<r1.lowerBound]).trimmingCharacters(in: .whitespaces)
            let label = stripQuotes(String(stmt[r1.upperBound..<r2.lowerBound]).trimmingCharacters(in: .whitespaces))
            let toRaw = String(stmt[r2.upperBound...]).trimmingCharacters(in: .whitespaces)
            if !fromRaw.isEmpty && !toRaw.isEmpty {
                return RawEdgeMatch(fromRaw: fromRaw, toRaw: toRaw, label: label.isEmpty ? nil : label, dashed: true)
            }
        }

        // Pattern: `A -- label --> B`
        if let r1 = stmt.range(of: " -- "), let r2 = stmt.range(of: " --> ", range: r1.upperBound..<stmt.endIndex) {
            let fromRaw = String(stmt[..<r1.lowerBound]).trimmingCharacters(in: .whitespaces)
            let label = stripQuotes(String(stmt[r1.upperBound..<r2.lowerBound]).trimmingCharacters(in: .whitespaces))
            let toRaw = String(stmt[r2.upperBound...]).trimmingCharacters(in: .whitespaces)
            if !fromRaw.isEmpty && !toRaw.isEmpty {
                return RawEdgeMatch(fromRaw: fromRaw, toRaw: toRaw, label: label.isEmpty ? nil : label, dashed: false)
            }
        }

        let operators: [(op: String, dashed: Bool)] = [
            ("-.->", true),
            ("==>", false),
            ("-->", false),
            ("---", false)
        ]

        for item in operators {
            guard let opRange = stmt.range(of: item.op) else { continue }
            let fromRaw = String(stmt[..<opRange.lowerBound]).trimmingCharacters(in: .whitespaces)
            var rest = String(stmt[opRange.upperBound...]).trimmingCharacters(in: .whitespaces)
            var label: String? = nil
            if rest.hasPrefix("|"), let endBar = rest.dropFirst().firstIndex(of: "|") {
                label = stripQuotes(String(rest[rest.index(after: rest.startIndex)..<endBar]).trimmingCharacters(in: .whitespaces))
                rest = String(rest[rest.index(after: endBar)...]).trimmingCharacters(in: .whitespaces)
            }
            if !fromRaw.isEmpty && !rest.isEmpty {
                return RawEdgeMatch(fromRaw: fromRaw, toRaw: rest, label: label, dashed: item.dashed)
            }
        }
        return nil
    }

    private static func parseFlowNodeToken(_ raw: String) -> MermaidFlowNode {
        let trimmed = raw.trimmingCharacters(in: .whitespaces)
        // Order matters: check two-char delimiters first
        let shapeDelimiters: [(open: String, close: String, shape: MermaidNodeShape)] = [
            ("([", "])", .stadium),
            ("((", "))", .circle),
            ("[", "]", .rect),
            ("(", ")", .rounded),
            ("{", "}", .diamond)
        ]
        for delim in shapeDelimiters {
            if let openRange = trimmed.range(of: delim.open),
               trimmed.hasSuffix(delim.close) {
                let id = String(trimmed[..<openRange.lowerBound]).trimmingCharacters(in: .whitespaces)
                let labelStart = openRange.upperBound
                let labelEnd = trimmed.index(trimmed.endIndex, offsetBy: -delim.close.count)
                if !id.isEmpty && labelStart <= labelEnd {
                    let rawLabel = String(trimmed[labelStart..<labelEnd])
                    let label = cleanLabel(rawLabel)
                    return MermaidFlowNode(id: id, label: label.isEmpty ? id : label, shape: delim.shape)
                }
            }
        }
        let cleaned = trimmed.trimmingCharacters(in: .whitespaces)
        return MermaidFlowNode(id: cleaned, label: cleaned, shape: .rect)
    }

    // MARK: - Sequence Diagram

    private static func parseSequence(lines: [String]) -> MermaidDiagram? {
        var participants: [String] = []
        var aliasMap: [String: String] = [:]
        var messages: [MermaidSequenceMessage] = []

        func registerParticipant(_ id: String, label: String? = nil) {
            let cleanId = id.trimmingCharacters(in: .whitespaces)
            guard !cleanId.isEmpty else { return }
            if let label, !label.isEmpty {
                aliasMap[cleanId] = cleanLabel(label)
            }
            if !participants.contains(cleanId) && participants.count < maxNodes {
                participants.append(cleanId)
            }
        }

        let arrows: [(op: String, dashed: Bool)] = [
            ("-->>", true),
            ("->>", false),
            ("-->", true),
            ("->", false)
        ]

        for line in lines {
            if line.hasPrefix("participant ") || line.hasPrefix("actor ") {
                let prefix = line.hasPrefix("participant ") ? "participant " : "actor "
                let rest = String(line.dropFirst(prefix.count)).trimmingCharacters(in: .whitespaces)
                if let asRange = rest.range(of: " as ") {
                    let id = String(rest[..<asRange.lowerBound])
                    let label = String(rest[asRange.upperBound...])
                    registerParticipant(id, label: label)
                } else {
                    registerParticipant(rest)
                }
                continue
            }
            if line.hasPrefix("Note ") || line.hasPrefix("alt ") || line.hasPrefix("else") || line.hasPrefix("opt ") || line.hasPrefix("loop ") || line == "end" || line.hasPrefix("activate ") || line.hasPrefix("deactivate ") {
                continue
            }
            for arrow in arrows {
                guard let opRange = line.range(of: arrow.op) else { continue }
                let from = String(line[..<opRange.lowerBound]).trimmingCharacters(in: .whitespaces)
                let after = String(line[opRange.upperBound...]).trimmingCharacters(in: .whitespaces)
                let parts = after.split(separator: ":", maxSplits: 1)
                let to = String(parts.first ?? "").trimmingCharacters(in: .whitespaces).trimmingCharacters(in: CharacterSet(charactersIn: "+-"))
                let label = parts.count > 1 ? cleanLabel(String(parts[1])) : ""
                guard !from.isEmpty && !to.isEmpty else { break }
                registerParticipant(from)
                registerParticipant(to)
                if messages.count < maxEdges {
                    messages.append(MermaidSequenceMessage(
                        id: "seq_\(messages.count)",
                        from: aliasMap[from] ?? from,
                        to: aliasMap[to] ?? to,
                        label: label,
                        dashed: arrow.dashed
                    ))
                }
                break
            }
        }

        let displayParticipants = participants.map { aliasMap[$0] ?? $0 }
        guard !displayParticipants.isEmpty else { return nil }
        return .sequence(participants: displayParticipants, messages: messages)
    }

    // MARK: - State Diagram

    private static func parseState(lines: [String]) -> MermaidDiagram? {
        var nodesOrder: [String] = []
        var nodesById: [String: MermaidFlowNode] = [:]
        var edges: [MermaidFlowEdge] = []
        var startCounter = 0

        func ensureState(_ rawId: String, isStart: Bool = false) -> String {
            let trimmed = rawId.trimmingCharacters(in: .whitespaces)
            if trimmed == "[*]" {
                let id = isStart ? "__start__" : "__end__\(startCounter)"
                if !isStart { startCounter += 1 }
                if nodesById[id] == nil && nodesOrder.count < maxNodes {
                    nodesOrder.append(id)
                    nodesById[id] = MermaidFlowNode(id: id, label: isStart ? "开始" : "结束", shape: .startEnd)
                }
                return id
            }
            if nodesById[trimmed] == nil && nodesOrder.count < maxNodes {
                nodesOrder.append(trimmed)
                nodesById[trimmed] = MermaidFlowNode(id: trimmed, label: trimmed, shape: .rounded)
            }
            return trimmed
        }

        for line in lines {
            if line.hasPrefix("state ") || line == "{" || line == "}" { continue }
            guard let arrowRange = line.range(of: "-->") else { continue }
            let fromRaw = String(line[..<arrowRange.lowerBound]).trimmingCharacters(in: .whitespaces)
            let right = String(line[arrowRange.upperBound...]).trimmingCharacters(in: .whitespaces)
            let parts = right.split(separator: ":", maxSplits: 1)
            let toRaw = String(parts.first ?? "").trimmingCharacters(in: .whitespaces)
            let label = parts.count > 1 ? cleanLabel(String(parts[1])) : nil
            guard !fromRaw.isEmpty && !toRaw.isEmpty else { continue }

            let fromId = ensureState(fromRaw, isStart: true)
            let toId = ensureState(toRaw, isStart: false)
            if edges.count < maxEdges {
                edges.append(MermaidFlowEdge(id: "st_\(edges.count)", from: fromId, to: toId, label: label, dashed: false))
            }
        }

        let nodes = nodesOrder.compactMap { nodesById[$0] }
        guard !nodes.isEmpty else { return nil }
        return .state(nodes: nodes, edges: edges)
    }

    // MARK: - Helpers

    private static func stripQuotes(_ s: String) -> String {
        var out = s.trimmingCharacters(in: .whitespaces)
        if (out.hasPrefix("\"") && out.hasSuffix("\"")) || (out.hasPrefix("'") && out.hasSuffix("'")) {
            out = String(out.dropFirst().dropLast())
        }
        return out
    }

    private static func cleanLabel(_ raw: String) -> String {
        let unquoted = stripQuotes(raw)
        return unquoted
            .replacingOccurrences(of: "<br/>", with: "\n")
            .replacingOccurrences(of: "<br />", with: "\n")
            .replacingOccurrences(of: "<br>", with: "\n")
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }
}
