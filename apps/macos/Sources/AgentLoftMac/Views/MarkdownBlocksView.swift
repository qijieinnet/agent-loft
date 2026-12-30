import AppKit
import SwiftUI

enum MarkdownBlock: Identifiable, Hashable {
    case paragraph(id: Int, text: String)
    case heading(id: Int, level: Int, text: String)
    case code(id: Int, language: String, code: String)
    case quote(id: Int, text: String)
    case listItem(id: Int, marker: String, content: String, depth: Int)
    case table(id: Int, rows: [[String]])
    case divider(id: Int)

    var id: Int {
        switch self {
        case .paragraph(let id, _),
             .heading(let id, _, _),
             .code(let id, _, _),
             .quote(let id, _),
             .table(let id, _),
             .listItem(let id, _, _, _),
             .divider(let id):
            return id
        }
    }
}

enum NativeMarkdownParser {
    static func parse(_ source: String) -> [MarkdownBlock] {
        var blocks: [MarkdownBlock] = []
        let lines = source.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        var i = 0
        var nextId = 0
        var paragraphBuffer: [String] = []

        func flushParagraph() {
            guard !paragraphBuffer.isEmpty else { return }
            let joined = paragraphBuffer.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
            if !joined.isEmpty {
                blocks.append(.paragraph(id: nextId, text: joined))
                nextId += 1
            }
            paragraphBuffer.removeAll()
        }

        func cells(_ line: String) -> [String] {
            var raw = line.trimmingCharacters(in: .whitespaces)
            if raw.first == "|" { raw.removeFirst() }
            if raw.last == "|" { raw.removeLast() }
            return raw.split(separator: "|", omittingEmptySubsequences: false).map { $0.trimmingCharacters(in: .whitespaces) }
        }

        while i < lines.count {
            let line = lines[i]
            let trimmed = line.trimmingCharacters(in: .whitespaces)

            if trimmed.hasPrefix("```") {
                flushParagraph()
                let lang = String(trimmed.dropFirst(3)).trimmingCharacters(in: .whitespaces)
                var codeLines: [String] = []
                i += 1
                while i < lines.count && !lines[i].trimmingCharacters(in: .whitespaces).hasPrefix("```") {
                    codeLines.append(lines[i])
                    i += 1
                }
                blocks.append(.code(id: nextId, language: lang, code: codeLines.joined(separator: "\n")))
                nextId += 1
                i += 1
                continue
            }

            if trimmed == "---" || trimmed == "***" {
                flushParagraph()
                blocks.append(.divider(id: nextId))
                nextId += 1
                i += 1
                continue
            }

            if trimmed.contains("|"), i + 1 < lines.count, lines[i + 1].contains("|") {
                let titles = cells(trimmed)
                let rules = cells(lines[i + 1])
                if rules.count == titles.count && rules.allSatisfy({ rule in
                    let dashes = rule.trimmingCharacters(in: CharacterSet(charactersIn: ":"))
                    return dashes.count >= 3 && dashes.allSatisfy { $0 == "-" }
                }) {
                    flushParagraph()
                    var rows = [titles]
                    i += 2
                    while i < lines.count && lines[i].contains("|") && !lines[i].hasPrefix("```") {
                        let row = cells(lines[i])
                        rows.append(Array((row + Array(repeating: "", count: max(0, titles.count - row.count))).prefix(titles.count)))
                        i += 1
                    }
                    blocks.append(.table(id: nextId, rows: rows))
                    nextId += 1
                    continue
                }
            }

            if let space = trimmed.firstIndex(of: " ") {
                let mark = String(trimmed[..<space])
                let numbered = mark.count > 1 && mark.last == "." && mark.dropLast().allSatisfy(\.isNumber)
                if numbered || ["-", "*", "+"].contains(mark) {
                    flushParagraph()
                    let depth = min(5, line.prefix(while: \.isWhitespace).count / 2)
                    let item = String(trimmed[trimmed.index(after: space)...])
                    blocks.append(.listItem(id: nextId, marker: numbered ? mark : "•", content: item, depth: depth))
                    nextId += 1
                    i += 1
                    continue
                }
            }

            if trimmed.hasPrefix("### ") {
                flushParagraph()
                blocks.append(.heading(id: nextId, level: 3, text: String(trimmed.dropFirst(4))))
                nextId += 1
                i += 1
                continue
            }
            if trimmed.hasPrefix("## ") {
                flushParagraph()
                blocks.append(.heading(id: nextId, level: 2, text: String(trimmed.dropFirst(3))))
                nextId += 1
                i += 1
                continue
            }
            if trimmed.hasPrefix("# ") {
                flushParagraph()
                blocks.append(.heading(id: nextId, level: 1, text: String(trimmed.dropFirst(2))))
                nextId += 1
                i += 1
                continue
            }

            if trimmed.hasPrefix("> ") {
                flushParagraph()
                var qLines: [String] = []
                while i < lines.count && lines[i].trimmingCharacters(in: .whitespaces).hasPrefix("> ") {
                    qLines.append(String(lines[i].trimmingCharacters(in: .whitespaces).dropFirst(2)))
                    i += 1
                }
                blocks.append(.quote(id: nextId, text: qLines.joined(separator: "\n")))
                nextId += 1
                continue
            }

            if trimmed.isEmpty {
                flushParagraph()
            } else {
                paragraphBuffer.append(line)
            }
            i += 1
        }
        flushParagraph()
        return blocks
    }
}

struct MarkdownBlocksView: View {
    let text: String
    var onToAssistant: ((String, [String: String]) -> Void)? = nil

    var body: some View {
        let blocks = NativeMarkdownParser.parse(text)
        VStack(alignment: .leading, spacing: 8) {
            ForEach(blocks) { block in
                switch block {
                case .heading(_, let level, let content):
                    inlineMarkdownText(content)
                        .font(.system(size: level == 1 ? 21 : (level == 2 ? 18 : 16), weight: .semibold))
                        .padding(.top, block.id == 0 ? 0 : 8)

                case .paragraph(_, let content):
                    inlineMarkdownText(content)
                        .font(.system(size: 15))
                        .lineSpacing(5)

                case .listItem(_, let marker, let content, let depth):
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text(marker).frame(minWidth: 14, alignment: .trailing)
                        inlineMarkdownText(content).lineSpacing(5)
                    }
                    .font(.system(size: 15))
                    .padding(.leading, CGFloat(4 + 18 * depth))

                case .table(_, let rows):
                    ScrollView(.horizontal) {
                        Grid(alignment: .leading, horizontalSpacing: 0, verticalSpacing: 0) {
                            ForEach(Array(rows.enumerated()), id: \.offset) { index, row in
                                GridRow {
                                    ForEach(Array(row.enumerated()), id: \.offset) { _, cell in
                                        inlineMarkdownText(cell).font(.system(size: 14, weight: index == 0 ? .semibold : .regular))
                                            .frame(maxWidth: 260, alignment: .leading)
                                            .padding(.horizontal, 12).padding(.vertical, 9)
                                    }
                                }
                                .background(index == 0 ? ChatColor.soft : .clear)
                                Divider().gridCellUnsizedAxes(.horizontal)
                            }
                        }
                    }

                case .quote(_, let content):
                    HStack(spacing: 8) {
                        RoundedRectangle(cornerRadius: 1.5)
                            .fill(Color.accentColor.opacity(0.6))
                            .frame(width: 3)
                        inlineMarkdownText(content)
                            .font(.system(size: 13))
                            .foregroundStyle(.secondary)
                    }
                    .padding(.vertical, 2)

                case .divider:
                    Divider().padding(.vertical, 2)

                case .code(_, let language, let code):
                    if language.lowercased() == "openui" {
                        OpenUIRendererView(source: code, onToAssistant: onToAssistant)
                    } else if language.lowercased() == "mermaid" {
                        MermaidRendererView(source: code)
                    } else {
                        CodeBlockCard(language: language, code: code)
                    }
                }
            }
        }
        .textSelection(.enabled)
    }

    private func inlineMarkdownText(_ raw: String) -> Text {
        if let attr = try? AttributedString(
            markdown: raw,
            options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        ) {
            var styled = attr
            for run in attr.runs where run.inlinePresentationIntent?.contains(.code) == true {
                styled[run.range].font = .system(size: 13.5, design: .monospaced)
                styled[run.range].backgroundColor = SidebarPalette.hover
            }
            return Text(styled)
        } else {
            return Text(raw)
        }
    }
}

private struct CodeBlockCard: View {
    let language: String
    let code: String
    @ViewState private var copied = false

    private var isHTML: Bool {
        let lower = language.lowercased()
        return lower == "html" || lower == "htm" || lower == "svg"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Text(language.isEmpty ? "code" : language)
                    .font(.caption2.monospaced().weight(.medium))
                    .foregroundStyle(.secondary)
                Spacer()
                if isHTML {
                    Button {
                        openHTMLInSystemBrowser()
                    } label: {
                        Label("浏览器预览", systemImage: "safari")
                            .font(.caption2)
                    }
                    .buttonStyle(.borderless)
                }
                Button {
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(code, forType: .string)
                    copied = true
                    Task {
                        try? await Task.sleep(for: .seconds(1.4))
                        copied = false
                    }
                } label: {
                    Label(copied ? "已复制" : "复制", systemImage: copied ? "checkmark" : "doc.on.doc")
                        .font(.caption2)
                }
                .buttonStyle(.borderless)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .background(Color.primary.opacity(0.05))

            Divider()

            ScrollView(.horizontal, showsIndicators: true) {
                Text(NativeSyntaxHighlighter.highlight(code: code, language: language))
                    .font(.system(size: 13, design: .monospaced))
                    .textSelection(.enabled)
                    .padding(10)
            }
        }
        .background(ChatColor.soft)
        .clipShape(RoundedRectangle(cornerRadius: 8))
        .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(Color.primary.opacity(0.09), lineWidth: 1))
    }

    private func openHTMLInSystemBrowser() {
        let ext = language.lowercased() == "svg" ? "svg" : "html"
        let tmp = FileManager.default.temporaryDirectory
            .appendingPathComponent("agent-loft-preview-\(UUID().uuidString.prefix(8)).\(ext)")
        try? code.write(to: tmp, atomically: true, encoding: .utf8)
        NSWorkspace.shared.open(tmp)
    }
}

struct CollapsibleStepsView: View {
    let steps: [String]
    var streaming = false
    @ViewState private var expanded = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Button {
                withAnimation(.easeOut(duration: 0.15)) { expanded.toggle() }
            } label: {
                HStack(spacing: 5) {
                    if streaming { ProgressView().controlSize(.mini) }
                    Text(streaming ? (steps.last ?? "处理中") : "已完成 \(steps.count) 个步骤")
                        .lineLimit(1).truncationMode(.tail)
                    Image(systemName: "chevron.right").font(.system(size: 10, weight: .medium))
                        .rotationEffect(.degrees(expanded ? 90 : 0))
                }.padding(.vertical, 2).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            if expanded {
                VStack(alignment: .leading, spacing: 9) {
                    ForEach(Array(steps.enumerated()), id: \.offset) { i, step in
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            Text("\(i + 1)").monospacedDigit().foregroundStyle(SidebarPalette.faint)
                            Text(verbatim: step).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                        }
                    }
                }
                .padding(.leading, 12)
                .overlay(alignment: .leading) { Rectangle().fill(SidebarPalette.border).frame(width: 1) }
            }
        }
        .font(.system(size: 13)).foregroundStyle(SidebarPalette.soft)
    }
}
