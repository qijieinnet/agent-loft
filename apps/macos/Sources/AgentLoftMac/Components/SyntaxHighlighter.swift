import SwiftUI

/// Lightweight, zero-dependency pure Swift syntax highlighter producing native AttributedString.
enum NativeSyntaxHighlighter {
    private static let keywords: Set<String> = [
        // Swift / TS / JS / Rust / Go / Python / SQL common keywords
        "func", "let", "var", "struct", "class", "enum", "actor", "protocol", "extension",
        "import", "return", "if", "else", "guard", "switch", "case", "default", "for",
        "while", "in", "break", "continue", "async", "await", "try", "catch", "throw",
        "throws", "public", "private", "internal", "fileprivate", "static", "final",
        "const", "function", "export", "from", "type", "interface", "new", "typeof",
        "def", "class", "elif", "lambda", "with", "as", "pass", "yield", "True", "False", "None",
        "fn", "pub", "mut", "impl", "trait", "match", "use", "mod", "crate", "where",
        "package", "go", "defer", "chan", "select", "range",
        "SELECT", "FROM", "WHERE", "INSERT", "INTO", "VALUES", "UPDATE", "SET", "DELETE",
        "CREATE", "TABLE", "INDEX", "PRIMARY", "KEY", "NOT", "NULL", "ORDER", "BY", "LIMIT",
        "true", "false", "null", "nil", "self", "Self", "this", "super"
    ]

    static func highlight(code: String, language: String) -> AttributedString {
        var result = AttributedString()
        let lines = code.split(separator: "\n", omittingEmptySubsequences: false)
        let isHashCommentLang = ["python", "py", "bash", "sh", "zsh", "shell", "yaml", "yml", "toml", "ruby"].contains(language.lowercased())
        let isSqlLang = language.lowercased() == "sql"

        for (lineIdx, rawLine) in lines.enumerated() {
            let line = String(rawLine)
            result.append(highlightLine(line, hashComments: isHashCommentLang, sqlComments: isSqlLang))
            if lineIdx < lines.count - 1 {
                result.append(AttributedString("\n"))
            }
        }
        return result
    }

    private static func highlightLine(_ line: String, hashComments: Bool, sqlComments: Bool) -> AttributedString {
        var out = AttributedString()
        let chars = Array(line)
        var i = 0

        func appendStyled(_ text: String, color: Color? = nil, italic: Bool = false) {
            var seg = AttributedString(text)
            if let color { seg.foregroundColor = color }
            if italic { seg.font = .system(size: 12, design: .monospaced).italic() }
            out.append(seg)
        }

        while i < chars.count {
            let c = chars[i]

            // Line comments
            if (c == "/" && i + 1 < chars.count && chars[i + 1] == "/")
                || (hashComments && c == "#")
                || (sqlComments && c == "-" && i + 1 < chars.count && chars[i + 1] == "-") {
                appendStyled(String(chars[i...]), color: .secondary, italic: true)
                break
            }

            // Strings
            if c == "\"" || c == "'" || c == "`" {
                let quote = c
                var j = i + 1
                while j < chars.count {
                    if chars[j] == "\\" && j + 1 < chars.count {
                        j += 2
                        continue
                    }
                    if chars[j] == quote {
                        j += 1
                        break
                    }
                    j += 1
                }
                appendStyled(String(chars[i..<j]), color: Color(nsColor: .systemRed))
                i = j
                continue
            }

            // Numbers
            if c.isNumber {
                var j = i
                while j < chars.count && (chars[j].isNumber || chars[j] == "." || chars[j] == "_" || chars[j] == "x" || chars[j].isHexDigit) {
                    j += 1
                }
                appendStyled(String(chars[i..<j]), color: Color(nsColor: .systemTeal))
                i = j
                continue
            }

            // Identifiers / Keywords / Types / @Attributes
            if c.isLetter || c == "_" || c == "@" {
                var j = i + 1
                while j < chars.count && (chars[j].isLetter || chars[j].isNumber || chars[j] == "_") {
                    j += 1
                }
                let word = String(chars[i..<j])
                if c == "@" {
                    appendStyled(word, color: Color(nsColor: .systemOrange))
                } else if keywords.contains(word) {
                    appendStyled(word, color: Color(nsColor: .systemPurple))
                } else if word.first?.isUppercase == true && word.count > 1 {
                    appendStyled(word, color: Color(nsColor: .systemBlue))
                } else {
                    appendStyled(word)
                }
                i = j
                continue
            }

            appendStyled(String(c))
            i += 1
        }
        return out
    }
}
