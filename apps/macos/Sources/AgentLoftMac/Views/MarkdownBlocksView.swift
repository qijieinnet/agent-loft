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
            if raw.last == "|" && !raw.hasSuffix("\\|") { raw.removeLast() }
            var out: [String] = []
            var current = ""
            var inCode = false
            var escaped = false
            for ch in raw {
                if escaped {
                    current.append(ch)
                    escaped = false
                    continue
                }
                if ch == "\\" && !inCode {
                    escaped = true
                    continue
                }
                if ch == "`" {
                    inCode.toggle()
                    current.append(ch)
                    continue
                }
                if ch == "|" && !inCode {
                    out.append(current.trimmingCharacters(in: .whitespaces))
                    current = ""
                } else {
                    current.append(ch)
                }
            }
            if escaped { current.append("\\") }
            out.append(current.trimmingCharacters(in: .whitespaces))
            return out
        }

        func fenceStart(_ trimmed: String) -> (char: Character, length: Int, info: String)? {
            guard let first = trimmed.first, first == "`" || first == "~" else { return nil }
            let count = trimmed.prefix(while: { $0 == first }).count
            guard count >= 3 else { return nil }
            let info = String(trimmed.dropFirst(count)).trimmingCharacters(in: .whitespaces)
            if first == "`" && info.contains("`") { return nil }
            return (first, count, info)
        }

        func isFenceClose(_ trimmed: String, char: Character, minLength: Int) -> Bool {
            let count = trimmed.prefix(while: { $0 == char }).count
            return count >= minLength && trimmed.dropFirst(count).allSatisfy(\.isWhitespace)
        }

        while i < lines.count {
            let line = lines[i]
            let trimmed = line.trimmingCharacters(in: .whitespaces)

            if let fence = fenceStart(trimmed) {
                flushParagraph()
                var codeLines: [String] = []
                i += 1
                while i < lines.count && !isFenceClose(lines[i].trimmingCharacters(in: .whitespaces), char: fence.char, minLength: fence.length) {
                    codeLines.append(lines[i])
                    i += 1
                }
                blocks.append(.code(id: nextId, language: fence.info, code: codeLines.joined(separator: "\n")))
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
                if !titles.isEmpty && rules.count == titles.count && rules.allSatisfy({ rule in
                    let dashes = rule.trimmingCharacters(in: CharacterSet(charactersIn: ":"))
                    return dashes.count >= 1 && dashes.allSatisfy { $0 == "-" }
                }) {
                    flushParagraph()
                    var rows = [titles]
                    i += 2
                    while i < lines.count && lines[i].contains("|") && fenceStart(lines[i].trimmingCharacters(in: .whitespaces)) == nil {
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

            let hashes = trimmed.prefix(while: { $0 == "#" }).count
            if (1...6).contains(hashes), trimmed.dropFirst(hashes).first == " " {
                flushParagraph()
                blocks.append(.heading(id: nextId, level: hashes, text: String(trimmed.dropFirst(hashes + 1))))
                nextId += 1
                i += 1
                continue
            }

            if trimmed == ">" || trimmed.hasPrefix("> ") {
                flushParagraph()
                var qLines: [String] = []
                while i < lines.count {
                    let qt = lines[i].trimmingCharacters(in: .whitespaces)
                    if qt == ">" {
                        qLines.append("")
                    } else if qt.hasPrefix("> ") {
                        qLines.append(String(qt.dropFirst(2)))
                    } else {
                        break
                    }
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
    // Approval details are read-only. Show code literally, including UI/HTML payloads.
    var approvalFontSize: CGFloat? = nil
    var media: ChatPhotoSource? = nil
    var streaming = false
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
                    paragraph(content)
                        .font(.system(size: approvalFontSize ?? 15))
                        .lineSpacing(5)

                case .listItem(_, let marker, let content, let depth):
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text(marker).frame(minWidth: 14, alignment: .trailing)
                        paragraph(content).lineSpacing(5)
                    }
                    .font(.system(size: approvalFontSize ?? 15))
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
                            .fill(SidebarPalette.text.opacity(0.6))
                            .frame(width: 3)
                        inlineMarkdownText(content)
                            .font(.system(size: 13))
                            .foregroundStyle(.secondary)
                    }
                    .padding(.vertical, 2)

                case .divider:
                    Divider().padding(.vertical, 2)

                case .code(_, let language, let code):
                    if approvalFontSize == nil && language.lowercased() == "openui" {
                        OpenUIRendererView(source: code, media: media, streaming: streaming, onToAssistant: onToAssistant)
                    } else if approvalFontSize == nil && language.lowercased() == "mermaid" {
                        MermaidRendererView(source: code)
                    } else {
                        CodeBlockCard(language: language, code: code, canPreview: approvalFontSize == nil)
                    }
                }
            }
        }
        .textSelection(.enabled)
    }

    @ViewBuilder private func paragraph(_ text: String) -> some View {
        if let media, text.contains("!["), let parts = ReplyGallery.markdown(text) {
            VStack(alignment: .leading, spacing: 8) {
                ForEach(parts.indices, id: \.self) { i in
                    switch parts[i] {
                    case .text(let raw): inlineMarkdownText(raw)
                    case .photos(let gallery):
                        if streaming { ProgressView().controlSize(.small) }
                        else { ReplyGalleryView(gallery: gallery, source: media).id(gallery) }
                    }
                }
            }
        } else { inlineMarkdownText(text) }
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
    var canPreview = true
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
                if canPreview && isHTML {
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

/// Smooth left-to-right sweep matching Web `.shimmer` for live steps & thinking states.
struct ShimmerText: View {
    let text: String
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        if reduceMotion {
            Text(text).foregroundStyle(SidebarPalette.soft)
        } else {
            TimelineView(.animation(minimumInterval: 1.0 / 30.0)) { context in
                let period = 1.8
                let progress = (context.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: period)) / period
                let center = CGFloat(progress * 1.8 - 0.4)
                Text(text)
                    .foregroundStyle(SidebarPalette.faint)
                    .overlay {
                        LinearGradient(
                            stops: [
                                .init(color: .clear, location: max(0, center - 0.28)),
                                .init(color: SidebarPalette.text, location: min(1, max(0, center))),
                                .init(color: .clear, location: min(1, center + 0.28)),
                            ],
                            startPoint: .leading,
                            endPoint: .trailing
                        )
                        .mask(Text(text))
                    }
            }
        }
    }
}

/// Official spinning 3-arm rotor ("汇合") + shimmer hint + live elapsed timer matching Web `syncThinkingView`.
struct LoftThinkingView: View {
    let hasContent: Bool
    let startAt: Int64
    var hint: String = "思考中…"
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        TimelineView(.animation(minimumInterval: reduceMotion ? 1.0 : 1.0 / 30.0)) { context in
            let now = context.date.timeIntervalSinceReferenceDate
            let cycle = 1.8
            let phase = reduceMotion ? 0 : (now.truncatingRemainder(dividingBy: cycle)) / cycle
            let rotation = phase * 360
            HStack(spacing: 8) {
                Canvas { graphics, size in
                    graphics.withCGContext { cg in
                        let scale = (min(size.width, size.height) * 0.92) / AgentLoftLogoGeometry.visualWidth
                        let armPath = CGPath(
                            roundedRect: AgentLoftLogoGeometry.armRect,
                            cornerWidth: AgentLoftLogoGeometry.armCornerRadius,
                            cornerHeight: AgentLoftLogoGeometry.armCornerRadius,
                            transform: nil
                        )
                        let r = AgentLoftLogoGeometry.centerHoleRadius
                        let hole = CGRect(x: -r, y: -r, width: r * 2, height: r * 2)
                        cg.saveGState()
                        cg.beginTransparencyLayer(auxiliaryInfo: nil)
                        cg.translateBy(x: size.width / 2, y: size.height / 2)
                        cg.rotate(by: CGFloat(rotation * .pi / 180))
                        cg.scaleBy(x: scale, y: scale)
                        for (idx, deg) in AgentLoftLogoGeometry.armAnglesDegrees.enumerated() {
                            let armPhase = (phase + Double(idx) / 3.0).truncatingRemainder(dividingBy: 1.0)
                            let alpha: CGFloat = reduceMotion ? 1.0 : CGFloat(0.5 + 0.5 * (0.5 - 0.5 * cos(armPhase * 2 * .pi)))
                            cg.saveGState()
                            cg.rotate(by: deg * .pi / 180)
                            cg.setFillColor(AgentLoftLogoGeometry.armColors[idx].withAlphaComponent(alpha).cgColor)
                            cg.addPath(armPath)
                            cg.fillPath()
                            cg.restoreGState()
                        }
                        cg.setBlendMode(.clear)
                        cg.fillEllipse(in: hole)
                        cg.endTransparencyLayer()
                        cg.restoreGState()
                    }
                }
                .frame(width: 18, height: 18)

                if !hasContent {
                    ShimmerText(text: hint.isEmpty ? "思考中…" : hint)
                        .font(.system(size: 14))
                        .lineLimit(1)
                }

                if startAt > 0 {
                    let elapsedSec = max(0, Int(Date().timeIntervalSince1970 - Double(startAt) / 1000.0))
                    Text(Self.formatElapsed(elapsedSec))
                        .font(.system(size: 13))
                        .monospacedDigit()
                        .foregroundStyle(SidebarPalette.faint)
                }
            }
            .padding(.vertical, 2)
        }
    }

    static func formatElapsed(_ seconds: Int) -> String {
        if seconds < 60 { return "\(seconds) 秒" }
        let m = seconds / 60
        let s = seconds % 60
        if m < 60 { return s == 0 ? "\(m) 分" : "\(m) 分 \(s) 秒" }
        let h = m / 60
        let remM = m % 60
        return remM == 0 ? "\(h) 小时" : "\(h) 小时 \(remM) 分"
    }
}

/// Web-faithful collapsible tool execution steps (`web/views/chat-primitives.js` + `.steps ol { max-height: 320px }`).
struct CollapsibleStepsView: View {
    let steps: [String]
    var streaming = false
    @ViewState private var expanded = false

    private var summaryText: String {
        if streaming {
            let lastLine = (steps.last ?? "").split(separator: "\n", maxSplits: 1).first.map(String.init) ?? ""
            return lastLine.isEmpty ? "执行中…" : lastLine
        }
        return "已完成 \(steps.count) 步"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Button {
                withAnimation(.easeOut(duration: 0.15)) { expanded.toggle() }
            } label: {
                HStack(spacing: 4) {
                    if streaming {
                        ShimmerText(text: summaryText)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    } else {
                        Text(summaryText)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }
                    Image(systemName: "chevron.right")
                        .font(.system(size: 10, weight: .medium))
                        .rotationEffect(.degrees(expanded ? 90 : 0))
                }
                .padding(.vertical, 2)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if expanded {
                ScrollViewReader { proxy in
                    ScrollView(.vertical) {
                        VStack(alignment: .leading, spacing: 6) {
                            ForEach(Array(steps.enumerated()), id: \.offset) { idx, step in
                                Text(verbatim: step)
                                    .font(.system(size: 12, design: .monospaced))
                                    .foregroundStyle(SidebarPalette.soft)
                                    .textSelection(.enabled)
                                    .fixedSize(horizontal: false, vertical: true)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .id(idx)
                            }
                        }
                        .padding(.vertical, 6)
                        .padding(.leading, 14)
                        .padding(.trailing, 8)
                    }
                    .frame(maxHeight: 320)
                    .fixedSize(horizontal: false, vertical: true)
                    .overlay(alignment: .leading) {
                        Rectangle().fill(SidebarPalette.border).frame(width: 2)
                    }
                    .onChange(of: steps.count) { _, count in
                        if streaming, count > 0 {
                            proxy.scrollTo(count - 1, anchor: .bottom)
                        }
                    }
                    .onAppear {
                        if streaming, !steps.isEmpty {
                            proxy.scrollTo(steps.count - 1, anchor: .bottom)
                        }
                    }
                }
            }
        }
        .font(.system(size: 13))
        .foregroundStyle(SidebarPalette.soft)
    }
}
