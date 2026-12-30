import Foundation

public struct OpenUIEntry: Sendable, Equatable {
    public let key: String
    public let value: OpenUIValue

    public init(key: String, value: OpenUIValue) {
        self.key = key
        self.value = value
    }
}

public indirect enum OpenUIValue: Sendable, Equatable {
    case string(String)
    case number(Double)
    case bool(Bool)
    case null
    case array([OpenUIValue])
    case object([OpenUIEntry])
    case component(name: String, args: [OpenUIValue])
    case action(name: String, args: [OpenUIValue])
    case stateRef(String)
    case ref(String)

    public var stringValue: String? {
        switch self {
        case .string(let s): return s
        case .number(let n):
            return n.truncatingRemainder(dividingBy: 1) == 0 ? String(Int64(n)) : String(n)
        case .bool(let b): return b ? "true" : "false"
        default: return nil
        }
    }

    public var doubleValue: Double? {
        switch self {
        case .number(let n): return n
        case .string(let s): return Double(s)
        default: return nil
        }
    }

    public var boolValue: Bool? {
        switch self {
        case .bool(let b): return b
        default: return nil
        }
    }

    public var arrayValue: [OpenUIValue]? {
        if case .array(let arr) = self { return arr }
        return nil
    }

    public var objectDict: [String: OpenUIValue]? {
        guard case .object(let pairs) = self else { return nil }
        var dict: [String: OpenUIValue] = [:]
        for entry in pairs { dict[entry.key] = entry.value }
        return dict
    }
}

public struct OpenUIDocument: Sendable, Equatable {
    public let root: OpenUIValue
    public let initialState: [String: OpenUIValue]
    public let bindings: [String: OpenUIValue]

    public func resolve(_ value: OpenUIValue, depth: Int = 0) -> OpenUIValue {
        guard depth < 32 else { return value }
        if case .ref(let name) = value, let target = bindings[name] {
            return resolve(target, depth: depth + 1)
        }
        return value
    }
}

/// Pure Swift recursive-descent parser for OpenUI Lang (`root = Stack([...])`, `$var = ...`, forward refs).
public enum OpenUIParser {
    public static func parse(_ source: String) -> OpenUIDocument? {
        var lexer = Lexer(source: source)
        let tokens = lexer.tokenize()
        var parser = Parser(tokens: tokens)
        return parser.parseDocument()
    }

    private enum Token: Equatable {
        case ident(String)
        case stateVar(String)
        case atAction(String)
        case string(String)
        case number(Double)
        case lParen, rParen, lBracket, rBracket, lBrace, rBrace
        case comma, colon, equals, newline, eof
    }

    private struct Lexer {
        let chars: [Character]
        var idx: Int = 0

        init(source: String) {
            self.chars = Array(source)
        }

        mutating func tokenize() -> [Token] {
            var out: [Token] = []
            while idx < chars.count {
                let c = chars[idx]
                if c == " " || c == "\t" || c == "\r" {
                    idx += 1
                    continue
                }
                if c == "\n" {
                    out.append(.newline)
                    idx += 1
                    continue
                }
                if c == "/" && idx + 1 < chars.count && chars[idx + 1] == "/" {
                    while idx < chars.count && chars[idx] != "\n" { idx += 1 }
                    continue
                }
                switch c {
                case "(": out.append(.lParen); idx += 1
                case ")": out.append(.rParen); idx += 1
                case "[": out.append(.lBracket); idx += 1
                case "]": out.append(.rBracket); idx += 1
                case "{": out.append(.lBrace); idx += 1
                case "}": out.append(.rBrace); idx += 1
                case ",": out.append(.comma); idx += 1
                case ":": out.append(.colon); idx += 1
                case "=": out.append(.equals); idx += 1
                case "\"", "'":
                    out.append(.string(readString(quote: c)))
                case "$":
                    idx += 1
                    out.append(.stateVar("$" + readWord()))
                case "@":
                    idx += 1
                    out.append(.atAction(readWord()))
                default:
                    if c.isNumber || (c == "-" && idx + 1 < chars.count && chars[idx + 1].isNumber) {
                        out.append(.number(readNumber()))
                    } else if c.isLetter || c == "_" {
                        out.append(.ident(readWord()))
                    } else {
                        idx += 1
                    }
                }
            }
            out.append(.eof)
            return out
        }

        private mutating func readString(quote: Character) -> String {
            idx += 1
            var result = ""
            while idx < chars.count {
                let c = chars[idx]
                if c == "\\" && idx + 1 < chars.count {
                    idx += 1
                    let esc = chars[idx]
                    switch esc {
                    case "n": result.append("\n")
                    case "t": result.append("\t")
                    case "r": result.append("\r")
                    case "\"": result.append("\"")
                    case "'": result.append("'")
                    case "\\": result.append("\\")
                    default: result.append(esc)
                    }
                    idx += 1
                    continue
                }
                if c == quote {
                    idx += 1
                    break
                }
                result.append(c)
                idx += 1
            }
            return result
        }

        private mutating func readWord() -> String {
            var s = ""
            while idx < chars.count {
                let c = chars[idx]
                if c.isLetter || c.isNumber || c == "_" {
                    s.append(c)
                    idx += 1
                } else {
                    break
                }
            }
            return s
        }

        private mutating func readNumber() -> Double {
            var s = ""
            if idx < chars.count && chars[idx] == "-" {
                s.append("-")
                idx += 1
            }
            var seenDot = false
            while idx < chars.count {
                let c = chars[idx]
                if c.isNumber {
                    s.append(c)
                    idx += 1
                } else if c == "." && !seenDot {
                    seenDot = true
                    s.append(c)
                    idx += 1
                } else {
                    break
                }
            }
            return Double(s) ?? 0
        }
    }

    private struct Parser {
        let tokens: [Token]
        var pos: Int = 0

        var current: Token { pos < tokens.count ? tokens[pos] : .eof }

        mutating func skipNewlines() {
            while current == .newline { pos += 1 }
        }

        mutating func parseDocument() -> OpenUIDocument? {
            var state: [String: OpenUIValue] = [:]
            var bindings: [String: OpenUIValue] = [:]
            var firstBinding: String?

            skipNewlines()
            while current != .eof {
                switch current {
                case .stateVar(let name):
                    pos += 1
                    guard current == .equals else { skipToNextLine(); continue }
                    pos += 1
                    if let val = parseExpr() {
                        state[name] = val
                    }
                case .ident(let name):
                    pos += 1
                    guard current == .equals else { skipToNextLine(); continue }
                    pos += 1
                    if let val = parseExpr() {
                        bindings[name] = val
                        if firstBinding == nil { firstBinding = name }
                    }
                default:
                    pos += 1
                }
                skipNewlines()
            }

            if let root = bindings["root"] {
                return OpenUIDocument(root: root, initialState: state, bindings: bindings)
            }
            if let first = firstBinding, let root = bindings[first] {
                return OpenUIDocument(root: root, initialState: state, bindings: bindings)
            }
            return nil
        }

        mutating func skipToNextLine() {
            while current != .newline && current != .eof { pos += 1 }
        }

        mutating func parseExpr() -> OpenUIValue? {
            skipNewlines()
            switch current {
            case .string(let s):
                pos += 1
                return .string(s)
            case .number(let n):
                pos += 1
                return .number(n)
            case .stateVar(let name):
                pos += 1
                return .stateRef(name)
            case .atAction(let name):
                pos += 1
                if current == .lParen {
                    let args = parseArgList()
                    return .action(name: name, args: args)
                }
                return .action(name: name, args: [])
            case .ident(let name):
                pos += 1
                if name == "true" { return .bool(true) }
                if name == "false" { return .bool(false) }
                if name == "null" { return .null }
                if current == .lParen {
                    let args = parseArgList()
                    return .component(name: name, args: args)
                }
                return .ref(name)
            case .lBracket:
                return parseArray()
            case .lBrace:
                return parseObject()
            default:
                return nil
            }
        }

        mutating func parseArgList() -> [OpenUIValue] {
            guard current == .lParen else { return [] }
            pos += 1
            var args: [OpenUIValue] = []
            skipNewlines()
            while current != .rParen && current != .eof {
                if let expr = parseExpr() {
                    args.append(expr)
                } else {
                    pos += 1
                }
                skipNewlines()
                if current == .comma {
                    pos += 1
                    skipNewlines()
                }
            }
            if current == .rParen { pos += 1 }
            return args
        }

        mutating func parseArray() -> OpenUIValue {
            pos += 1 // [
            var items: [OpenUIValue] = []
            skipNewlines()
            while current != .rBracket && current != .eof {
                if let expr = parseExpr() {
                    items.append(expr)
                } else {
                    pos += 1
                }
                skipNewlines()
                if current == .comma {
                    pos += 1
                    skipNewlines()
                }
            }
            if current == .rBracket { pos += 1 }
            return .array(items)
        }

        mutating func parseObject() -> OpenUIValue {
            pos += 1 // {
            var pairs: [OpenUIEntry] = []
            skipNewlines()
            while current != .rBrace && current != .eof {
                let key: String
                switch current {
                case .ident(let k): key = k; pos += 1
                case .string(let k): key = k; pos += 1
                default: pos += 1; continue
                }
                skipNewlines()
                guard current == .colon else { continue }
                pos += 1
                if let val = parseExpr() {
                    pairs.append(OpenUIEntry(key: key, value: val))
                }
                skipNewlines()
                if current == .comma {
                    pos += 1
                    skipNewlines()
                }
            }
            if current == .rBrace { pos += 1 }
            return .object(pairs)
        }
    }
}
