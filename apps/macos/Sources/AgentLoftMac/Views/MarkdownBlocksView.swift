import AppKit
import SwiftUI

enum MarkdownBlock: Identifiable, Hashable {
    case paragraph(id: Int, text: String)
    case heading(id: Int, level: Int, text: String)
    case code(id: Int, language: String, code: String)
    case quote(id: Int, text: String)
    case divider(id: Int)

    var id: Int {
        switch self {
        case .paragraph(let id, _),
             .heading(let id, _, _),
             .code(let id, _, _),
             .quote(let id, _),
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
                        .font(level == 1 ? .title3.bold() : (level == 2 ? .headline : .subheadline.bold()))
                        .padding(.top, 2)

                case .paragraph(_, let content):
                    inlineMarkdownText(content)
                        .font(.system(size: 13.5))
                        .lineSpacing(3)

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

    @ViewBuilder
    private func inlineMarkdownText(_ raw: String) -> some View {
        if let attr = try? AttributedString(
            markdown: raw,
            options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        ) {
            Text(attr)
        } else {
            Text(raw)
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
                    .font(.system(size: 12, design: .monospaced))
                    .textSelection(.enabled)
                    .padding(10)
            }
        }
        .background(RoundedRectangle(cornerRadius: 8).fill(Color.primary.opacity(0.035)))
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
    @ViewState private var expanded = false

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Button {
                withAnimation(.easeInOut(duration: 0.15)) { expanded.toggle() }
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: expanded ? "chevron.down" : "chevron.right")
                        .font(.caption2)
                    Image(systemName: "gearshape.2")
                        .font(.caption2)
                    Text("\(steps.count) 个执行步骤")
                        .font(.caption.weight(.medium))
                }
                .foregroundStyle(.secondary)
            }
            .buttonStyle(.plain)

            if expanded {
                VStack(alignment: .leading, spacing: 3) {
                    ForEach(Array(steps.enumerated()), id: \.offset) { _, step in
                        Text("· \(step)")
                            .font(.caption.monospaced())
                            .foregroundStyle(.secondary)
                            .lineLimit(3)
                    }
                }
                .padding(.leading, 14)
                .padding(.top, 2)
            }
        }
        .padding(.vertical, 2)
    }
}
