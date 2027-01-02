import AppKit
import LoftKit
import SwiftUI
import UniformTypeIdentifiers

// MARK: - Native NSTextView Markdown / Code Editor

struct MemoTextEditor: NSViewRepresentable {
    @Binding var text: String
    let isMarkdown: Bool
    let isEditable: Bool
    let widePadding: Bool
    let findQuery: String
    let findCaseSensitive: Bool
    let currentMatchIndex: Int
    let command: MemoEditorCommand?
    let onTextEdited: (String) -> Void
    let onPasteImage: (Data, String) -> Void
    let onShortcutLink: () -> Void
    let onShortcutSave: () -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(self)
    }

    func makeNSView(context: Context) -> NSScrollView {
        let scroll = NSScrollView()
        scroll.hasVerticalScroller = true
        scroll.hasHorizontalScroller = !isMarkdown
        scroll.autohidesScrollers = true
        scroll.borderType = .noBorder
        scroll.drawsBackground = false

        let tv = MemoNSTextView()
        tv.delegate = context.coordinator
        tv.coordinator = context.coordinator
        tv.isRichText = false
        tv.importsGraphics = false
        tv.allowsUndo = true
        tv.isAutomaticQuoteSubstitutionEnabled = false
        tv.isAutomaticDashSubstitutionEnabled = false
        tv.isAutomaticTextReplacementEnabled = false
        tv.isAutomaticSpellingCorrectionEnabled = false
        tv.usesFindPanel = false
        tv.usesFindBar = false
        tv.drawsBackground = true
        tv.backgroundColor = .textBackgroundColor
        tv.textColor = .labelColor
        tv.insertionPointColor = .labelColor
        tv.minSize = NSSize(width: 0, height: 0)
        tv.maxSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
        tv.isVerticallyResizable = true
        tv.isHorizontallyResizable = !isMarkdown
        tv.autoresizingMask = isMarkdown ? [.width] : [.width, .height]
        tv.textContainer?.widthTracksTextView = isMarkdown
        tv.textContainer?.containerSize = NSSize(
            width: isMarkdown ? scroll.contentSize.width : CGFloat.greatestFiniteMagnitude,
            height: CGFloat.greatestFiniteMagnitude
        )

        scroll.documentView = tv
        context.coordinator.textView = tv
        applyStyling(to: tv)
        tv.string = text
        return scroll
    }

    func updateNSView(_ scroll: NSScrollView, context: Context) {
        context.coordinator.parent = self
        guard let tv = scroll.documentView as? MemoNSTextView else { return }

        if tv.isEditable != isEditable { tv.isEditable = isEditable }
        applyStyling(to: tv)

        if !context.coordinator.isUpdatingFromTextView && tv.string != text {
            let savedSelection = tv.selectedRange()
            let savedOrigin = scroll.contentView.bounds.origin
            tv.string = text
            let maxLen = (text as NSString).length
            let clampedLoc = min(savedSelection.location, maxLen)
            let clampedLen = min(savedSelection.length, max(0, maxLen - clampedLoc))
            tv.setSelectedRange(NSRange(location: clampedLoc, length: clampedLen))
            scroll.contentView.scroll(to: savedOrigin)
            scroll.reflectScrolledClipView(scroll.contentView)
        }

        context.coordinator.applyFindHighlights(
            in: tv,
            query: findQuery,
            caseSensitive: findCaseSensitive,
            activeIndex: currentMatchIndex
        )

        if let command, command.id != context.coordinator.lastHandledCommandId {
            context.coordinator.lastHandledCommandId = command.id
            context.coordinator.execute(command, on: tv)
        }
    }

    private func applyStyling(to tv: MemoNSTextView) {
        let targetFont: NSFont = isMarkdown
            ? .systemFont(ofSize: 14.5, weight: .regular)
            : .monospacedSystemFont(ofSize: 13, weight: .regular)
        if tv.font != targetFont { tv.font = targetFont }

        let para = NSMutableParagraphStyle()
        para.lineSpacing = isMarkdown ? 6 : 3
        para.paragraphSpacing = isMarkdown ? 4 : 0
        tv.defaultParagraphStyle = para
        tv.typingAttributes = [
            .font: targetFont,
            .foregroundColor: NSColor.labelColor,
            .paragraphStyle: para,
        ]

        let insetX: CGFloat = widePadding ? 44 : 20
        let insetY: CGFloat = 20
        if tv.textContainerInset.width != insetX || tv.textContainerInset.height != insetY {
            tv.textContainerInset = NSSize(width: insetX, height: insetY)
        }
    }

    @MainActor
    final class Coordinator: NSObject, NSTextViewDelegate {
        var parent: MemoTextEditor
        weak var textView: MemoNSTextView?
        var isUpdatingFromTextView = false
        var lastHandledCommandId: UUID? = nil

        init(_ parent: MemoTextEditor) {
            self.parent = parent
        }

        func textDidChange(_ notification: Notification) {
            guard let tv = notification.object as? NSTextView else { return }
            isUpdatingFromTextView = true
            let next = tv.string
            parent.text = next
            parent.onTextEdited(next)
            isUpdatingFromTextView = false
        }

        func applyFindHighlights(in tv: NSTextView, query: String, caseSensitive: Bool, activeIndex: Int) {
            guard let lm = tv.layoutManager else { return }
            let full = NSRange(location: 0, length: (tv.string as NSString).length)
            lm.removeTemporaryAttribute(.backgroundColor, forCharacterRange: full)
            guard !query.isEmpty else { return }
            let matches = MemoMarkdownHelper.findMatches(in: tv.string, query: query, caseSensitive: caseSensitive)
            for (idx, range) in matches.enumerated() {
                let color = idx == activeIndex
                    ? NSColor.systemOrange.withAlphaComponent(0.45)
                    : NSColor.systemYellow.withAlphaComponent(0.28)
                lm.addTemporaryAttribute(.backgroundColor, value: color, forCharacterRange: range)
            }
        }

        func execute(_ command: MemoEditorCommand, on tv: MemoNSTextView) {
            switch command.kind {
            case .scrollToLine(let line):
                let ns = tv.string as NSString
                var offset = 0
                var current = 1
                var target = NSRange(location: 0, length: 0)
                while offset <= ns.length {
                    let lr = ns.lineRange(for: NSRange(location: offset, length: 0))
                    if current == line {
                        target = NSRange(location: lr.location, length: max(0, lr.length - (ns.substring(with: lr).hasSuffix("\n") ? 1 : 0)))
                        break
                    }
                    current += 1
                    let next = lr.location + lr.length
                    if next <= offset || next >= ns.length { break }
                    offset = next
                }
                tv.window?.makeFirstResponder(tv)
                tv.setSelectedRange(target)
                tv.scrollRangeToVisible(target)
                tv.showFindIndicator(for: target)

            case .selectRange(let range):
                let maxLen = (tv.string as NSString).length
                guard range.location != NSNotFound, range.location + range.length <= maxLen else { return }
                tv.setSelectedRange(range)
                tv.scrollRangeToVisible(range)
                tv.showFindIndicator(for: range)

            case .replaceRange(let range, let replacement):
                let maxLen = (tv.string as NSString).length
                guard tv.isEditable, range.location != NSNotFound, range.location + range.length <= maxLen else { return }
                if tv.shouldChangeText(in: range, replacementString: replacement) {
                    tv.replaceCharacters(in: range, with: replacement)
                    tv.didChangeText()
                    let newSel = NSRange(location: range.location, length: (replacement as NSString).length)
                    tv.setSelectedRange(newSel)
                    tv.scrollRangeToVisible(newSel)
                }

            case .format(let action):
                guard tv.isEditable else { return }
                tv.window?.makeFirstResponder(tv)
                applyFormat(action, on: tv)
            }
        }

        func applyFormat(_ action: MemoFormatAction, on tv: NSTextView) {
            let sel = tv.selectedRange()
            let ns = tv.string as NSString
            let selectedText = ns.substring(with: sel)

            func replace(_ range: NSRange, with text: String, select offset: Int, length: Int) {
                guard tv.shouldChangeText(in: range, replacementString: text) else { return }
                tv.replaceCharacters(in: range, with: text)
                tv.didChangeText()
                let target = NSRange(location: range.location + offset, length: length)
                tv.setSelectedRange(target)
                tv.scrollRangeToVisible(target)
            }

            func wrap(_ prefix: String, _ suffix: String, placeholder: String) {
                let inner = selectedText.isEmpty ? placeholder : selectedText
                let combined = prefix + inner + suffix
                let pLen = (prefix as NSString).length
                let iLen = (inner as NSString).length
                replace(sel, with: combined, select: pLen, length: iLen)
            }

            func prefixLine(_ prefix: String, stripHeadings: Bool = false) {
                let lineRange = ns.lineRange(for: sel)
                var line = ns.substring(with: lineRange)
                let hadNewline = line.hasSuffix("\n")
                if hadNewline { line.removeLast() }
                if stripHeadings {
                    line = line.replacing(#/^#{1,6}\s+/#, with: "")
                }
                let updated: String
                if !prefix.isEmpty && line.hasPrefix(prefix) {
                    updated = String(line.dropFirst(prefix.count)) + (hadNewline ? "\n" : "")
                } else {
                    updated = prefix + line + (hadNewline ? "\n" : "")
                }
                let newCursor = (updated as NSString).length - (hadNewline ? 1 : 0)
                replace(lineRange, with: updated, select: newCursor, length: 0)
            }

            switch action {
            case .heading(let level):
                let prefix = level > 0 ? String(repeating: "#", count: min(6, level)) + " " : ""
                prefixLine(prefix, stripHeadings: true)
            case .bold:
                wrap("**", "**", placeholder: "加粗文字")
            case .italic:
                wrap("*", "*", placeholder: "斜体文字")
            case .strikethrough:
                wrap("~~", "~~", placeholder: "删除线文字")
            case .inlineCode:
                wrap("`", "`", placeholder: "code")
            case .bulletList:
                prefixLine("- ")
            case .numberedList:
                prefixLine("1. ")
            case .taskList:
                prefixLine("- [ ] ")
            case .blockquote:
                prefixLine("> ")
            case .codeBlock(let lang):
                let body = selectedText.isEmpty ? "代码内容" : selectedText
                let block = "\n```\(lang)\n\(body)\n```\n"
                let start = ("\n```\(lang)\n" as NSString).length
                replace(sel, with: block, select: start, length: (body as NSString).length)
            case .divider:
                let block = "\n\n---\n\n"
                replace(sel, with: block, select: (block as NSString).length, length: 0)
            case .link(let label, let url):
                let display = label.isEmpty ? (selectedText.isEmpty ? url : selectedText) : label
                let md = "[\(display)](\(url))"
                replace(sel, with: md, select: (md as NSString).length, length: 0)
            case .table(let rows, let cols):
                let table = "\n" + MemoMarkdownHelper.buildTable(rows: rows, cols: cols) + "\n"
                replace(sel, with: table, select: 3, length: 2)
            case .insertText(let snippet):
                replace(sel, with: snippet, select: (snippet as NSString).length, length: 0)
            case .wikiLink:
                wrap("[[", "]]", placeholder: "笔记名称")
            case .todayDate:
                let today = MemoMarkdownHelper.todayString()
                replace(sel, with: today, select: (today as NSString).length, length: 0)
            case .collapsible:
                let block = "\n<details>\n<summary>点击展开详情</summary>\n\n在此填写折叠内容…\n\n</details>\n"
                let start = ("\n<details>\n<summary>" as NSString).length
                replace(sel, with: block, select: start, length: ("点击展开详情" as NSString).length)
            }
        }
    }
}

final class MemoNSTextView: NSTextView {
    weak var coordinator: MemoTextEditor.Coordinator?

    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
        guard flags == .command, let key = event.charactersIgnoringModifiers?.lowercased(), let coordinator else {
            return super.performKeyEquivalent(with: event)
        }
        switch key {
        case "b":
            if isEditable { coordinator.applyFormat(.bold, on: self); return true }
        case "i":
            if isEditable { coordinator.applyFormat(.italic, on: self); return true }
        case "e":
            if isEditable { coordinator.applyFormat(.inlineCode, on: self); return true }
        case "k":
            if isEditable { coordinator.parent.onShortcutLink(); return true }
        case "s":
            coordinator.parent.onShortcutSave(); return true
        default:
            break
        }
        return super.performKeyEquivalent(with: event)
    }

    override func insertTab(_ sender: Any?) {
        guard isEditable else { super.insertTab(sender); return }
        let sel = selectedRange()
        if sel.length == 0 {
            insertText("  ", replacementRange: sel)
        } else {
            indentSelectedLines(outdent: false)
        }
    }

    override func insertBacktab(_ sender: Any?) {
        guard isEditable else { super.insertBacktab(sender); return }
        indentSelectedLines(outdent: true)
    }

    override func insertNewline(_ sender: Any?) {
        guard isEditable, coordinator?.parent.isMarkdown == true else {
            super.insertNewline(sender)
            return
        }
        let sel = selectedRange()
        let ns = string as NSString
        let lineRange = ns.lineRange(for: NSRange(location: sel.location, length: 0))
        let currentLine = ns.substring(with: lineRange).trimmingCharacters(in: .newlines)

        // Check task, bullet, numbered list, or blockquote continuation
        let patterns: [(NSRegularExpression, (String, String) -> String)] = [
            (try! NSRegularExpression(pattern: #"^(\s*(?:[-+*])\s+\[[ xX]\]\s+)(.*)$"#), { prefix, _ in
                prefix.replacingOccurrences(of: "[x]", with: "[ ]", options: .caseInsensitive)
            }),
            (try! NSRegularExpression(pattern: #"^(\s*[-+*]\s+)(.*)$"#), { prefix, _ in prefix }),
            (try! NSRegularExpression(pattern: #"^(\s*)(\d+)\.\s+(.*)$"#), { _, _ in "" }),
            (try! NSRegularExpression(pattern: #"^(\s*>\s+)(.*)$"#), { prefix, _ in prefix }),
        ]

        // Ordered list special case
        if let regex = try? NSRegularExpression(pattern: #"^(\s*)(\d+)\.\s+(.*)$"#),
           let m = regex.firstMatch(in: currentLine, range: NSRange(location: 0, length: (currentLine as NSString).length)) {
            let lineNS = currentLine as NSString
            let indent = lineNS.substring(with: m.range(at: 1))
            let num = Int(lineNS.substring(with: m.range(at: 2))) ?? 1
            let body = lineNS.substring(with: m.range(at: 3))
            if body.trimmingCharacters(in: .whitespaces).isEmpty {
                let clearRange = NSRange(location: lineRange.location, length: (currentLine as NSString).length)
                if shouldChangeText(in: clearRange, replacementString: "") {
                    replaceCharacters(in: clearRange, with: "")
                    didChangeText()
                }
                return
            }
            insertText("\n\(indent)\(num + 1). ", replacementRange: sel)
            return
        }

        for (regex, nextPrefix) in patterns where regex.pattern != #"^(\s*)(\d+)\.\s+(.*)$"# {
            let lineNS = currentLine as NSString
            if let m = regex.firstMatch(in: currentLine, range: NSRange(location: 0, length: lineNS.length)) {
                let prefix = lineNS.substring(with: m.range(at: 1))
                let body = lineNS.substring(with: m.range(at: 2))
                if body.trimmingCharacters(in: .whitespaces).isEmpty {
                    let clearRange = NSRange(location: lineRange.location, length: lineNS.length)
                    if shouldChangeText(in: clearRange, replacementString: "") {
                        replaceCharacters(in: clearRange, with: "")
                        didChangeText()
                    }
                    return
                }
                insertText("\n" + nextPrefix(prefix, body), replacementRange: sel)
                return
            }
        }

        super.insertNewline(sender)
    }

    override func paste(_ sender: Any?) {
        if isEditable, let coordinator, let (data, mime) = clipboardImageData() {
            coordinator.parent.onPasteImage(data, mime)
            return
        }
        super.paste(sender)
    }

    private func clipboardImageData() -> (Data, String)? {
        let pb = NSPasteboard.general
        if let str = pb.string(forType: .string), !str.isEmpty { return nil }
        if let png = pb.data(forType: .png) { return (png, "image/png") }
        if let tiff = pb.data(forType: .tiff),
           let rep = NSBitmapImageRep(data: tiff),
           let png = rep.representation(using: .png, properties: [:]) {
            return (png, "image/png")
        }
        return nil
    }

    private func indentSelectedLines(outdent: Bool) {
        let sel = selectedRange()
        let ns = string as NSString
        let lineRange = ns.lineRange(for: sel)
        let block = ns.substring(with: lineRange)
        let lines = block.components(separatedBy: "\n")
        let updated = lines.enumerated().map { idx, line -> String in
            if idx == lines.count - 1 && line.isEmpty { return "" }
            if outdent {
                if line.hasPrefix("  ") { return String(line.dropFirst(2)) }
                if line.hasPrefix("\t") { return String(line.dropFirst()) }
                return line
            }
            return "  " + line
        }.joined(separator: "\n")
        if shouldChangeText(in: lineRange, replacementString: updated) {
            replaceCharacters(in: lineRange, with: updated)
            didChangeText()
            setSelectedRange(NSRange(location: lineRange.location, length: (updated as NSString).length))
        }
    }
}

// MARK: - Formatting Toolbar

struct MemoFormatToolbar: View {
    @Bindable var store: MemoWorkbenchStore
    @Binding var showLinkPopover: Bool
    let onPickImage: () -> Void

    @ViewState private var showTablePopover = false
    @ViewState private var hoverRows = 3
    @ViewState private var hoverCols = 3

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 2) {
                Menu {
                    Button("正文") { store.triggerFormat(.heading(0)) }
                    Button("一级标题 H1") { store.triggerFormat(.heading(1)) }
                    Button("二级标题 H2") { store.triggerFormat(.heading(2)) }
                    Button("三级标题 H3") { store.triggerFormat(.heading(3)) }
                } label: {
                    HStack(spacing: 2) {
                        Text("H")
                            .font(.system(size: 12.5, weight: .semibold))
                        Image(systemName: "chevron.down")
                            .font(.system(size: 8.5, weight: .semibold))
                    }
                    .frame(height: 24)
                    .padding(.horizontal, 6)
                }
                .menuStyle(.borderlessButton)
                .fixedSize()
                .help("标题级别")

                fmtDivider

                fmtIcon("bold", help: "加粗（⌘B）") { store.triggerFormat(.bold) }
                fmtIcon("italic", help: "斜体（⌘I）") { store.triggerFormat(.italic) }
                fmtIcon("strikethrough", help: "删除线") { store.triggerFormat(.strikethrough) }
                fmtIcon("chevron.left.forwardslash.chevron.right", help: "行内代码（⌘E）") { store.triggerFormat(.inlineCode) }

                fmtDivider

                fmtIcon("list.bullet", help: "无序列表") { store.triggerFormat(.bulletList) }
                fmtIcon("list.number", help: "有序列表") { store.triggerFormat(.numberedList) }
                fmtIcon("checklist", help: "待办清单") { store.triggerFormat(.taskList) }
                fmtIcon("text.quote", help: "引用块") { store.triggerFormat(.blockquote) }

                fmtDivider

                fmtIcon("link", help: "插入链接（⌘K）") { showLinkPopover = true }

                Button {
                    hoverRows = 3; hoverCols = 3
                    showTablePopover.toggle()
                } label: {
                    Image(systemName: "tablecells")
                        .font(.system(size: 12.5))
                        .frame(width: 26, height: 24)
                }
                .buttonStyle(.borderless)
                .help("插入表格")
                .popover(isPresented: $showTablePopover, arrowEdge: .bottom) {
                    tableGridPopover
                }

                Menu {
                    ForEach(["", "swift", "typescript", "python", "bash", "json", "sql", "yaml", "mermaid"], id: \.self) { lang in
                        Button(lang.isEmpty ? "纯文本" : lang) {
                            store.triggerFormat(.codeBlock(lang))
                        }
                    }
                } label: {
                    Image(systemName: "curlybraces.square")
                        .font(.system(size: 12.5))
                        .frame(width: 26, height: 24)
                }
                .menuStyle(.borderlessButton)
                .fixedSize()
                .help("插入代码块")

                fmtIcon("photo", help: "插入图片") { onPickImage() }

                Menu {
                    Button { store.triggerFormat(.wikiLink) } label: { Label("双链 [[笔记]]", systemImage: "link.badge.plus") }
                    Button { store.triggerFormat(.todayDate) } label: { Label("今日日期", systemImage: "calendar") }
                    Button { store.triggerFormat(.divider) } label: { Label("分割线", systemImage: "minus") }
                    Button { store.triggerFormat(.collapsible) } label: { Label("折叠区块", systemImage: "chevron.down.square") }
                } label: {
                    Image(systemName: "plus.circle")
                        .font(.system(size: 12.5))
                        .frame(width: 26, height: 24)
                }
                .menuStyle(.borderlessButton)
                .fixedSize()
                .help("更多插入项")
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
        }
        .background(SidebarPalette.background.opacity(0.6))
    }

    private var fmtDivider: some View {
        Rectangle()
            .fill(SidebarPalette.border)
            .frame(width: 1, height: 14)
            .padding(.horizontal, 4)
    }

    private func fmtIcon(_ systemImage: String, help: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: systemImage)
                .font(.system(size: 12.5))
                .frame(width: 26, height: 24)
                .contentShape(Rectangle())
        }
        .buttonStyle(.borderless)
        .help(help)
    }

    private var tableGridPopover: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("\(hoverRows) 行 × \(hoverCols) 列")
                .font(.caption.weight(.semibold))
                .monospacedDigit()
            VStack(spacing: 4) {
                ForEach(1...6, id: \.self) { r in
                    HStack(spacing: 4) {
                        ForEach(1...6, id: \.self) { c in
                            let active = r <= hoverRows && c <= hoverCols
                            RoundedRectangle(cornerRadius: 3)
                                .fill(active ? Color.accentColor.opacity(0.75) : SidebarPalette.hover)
                                .overlay(RoundedRectangle(cornerRadius: 3).strokeBorder(SidebarPalette.border, lineWidth: 0.5))
                                .frame(width: 22, height: 18)
                                .onHover { inside in
                                    if inside {
                                        hoverRows = max(2, r)
                                        hoverCols = c
                                    }
                                }
                                .onTapGesture {
                                    store.triggerFormat(.table(rows: max(2, r), cols: c))
                                    showTablePopover = false
                                }
                        }
                    }
                }
            }
        }
        .padding(12)
    }
}

// MARK: - In-Note Find & Replace Bar

struct MemoFindBar: View {
    @Bindable var store: MemoWorkbenchStore

    var body: some View {
        let matches = store.findMatches
        let countText = store.findQuery.isEmpty ? "" : (matches.isEmpty ? "0 / 0" : "\(min(store.currentMatchIndex + 1, matches.count)) / \(matches.count)")

        HStack(spacing: 6) {
            HStack(spacing: 4) {
                Image(systemName: "magnifyingglass")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                TextField("文内查找", text: $store.findQuery)
                    .textFieldStyle(.plain)
                    .font(.system(size: 12.5))
                    .onSubmit { store.navigateFindMatch(delta: 1) }
                    .onChange(of: store.findQuery) { _, _ in
                        store.currentMatchIndex = 0
                        if let first = store.findMatches.first {
                            store.editorCommand = MemoEditorCommand(kind: .selectRange(first))
                        }
                    }
                if !countText.isEmpty {
                    Text(countText)
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(.secondary)
                }
                Button {
                    store.findCaseSensitive.toggle()
                } label: {
                    Text("Aa")
                        .font(.caption2.weight(.semibold))
                        .padding(.horizontal, 4)
                        .padding(.vertical, 1)
                        .background(store.findCaseSensitive ? Color.accentColor.opacity(0.2) : .clear, in: RoundedRectangle(cornerRadius: 4))
                }
                .buttonStyle(.plain)
                .help("区分大小写")
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 6))
            .overlay(RoundedRectangle(cornerRadius: 6).strokeBorder(SidebarPalette.border, lineWidth: 0.7))
            .frame(minWidth: 180, maxWidth: 260)

            Button { store.navigateFindMatch(delta: -1) } label: { Image(systemName: "chevron.up").font(.caption) }
                .buttonStyle(.borderless)
                .disabled(matches.isEmpty)
                .help("上一处")
            Button { store.navigateFindMatch(delta: 1) } label: { Image(systemName: "chevron.down").font(.caption) }
                .buttonStyle(.borderless)
                .disabled(matches.isEmpty)
                .help("下一处")

            if store.canWrite {
                TextField("替换为", text: $store.replaceQuery)
                    .textFieldStyle(.roundedBorder)
                    .controlSize(.small)
                    .frame(minWidth: 120, maxWidth: 180)
                Button("替换") { store.replaceCurrentMatch() }
                    .controlSize(.small)
                    .disabled(matches.isEmpty)
                Button("全部") { store.replaceAllMatches() }
                    .controlSize(.small)
                    .disabled(matches.isEmpty)
            }

            Spacer(minLength: 0)

            Button {
                store.showFindBar = false
            } label: {
                Image(systemName: "xmark")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            .buttonStyle(.borderless)
            .keyboardShortcut(.escape, modifiers: [])
            .help("关闭查找")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
        .background(SidebarPalette.background)
    }
}

// MARK: - Rich Markdown Preview + Interactive Tasks + Relative Images + Backlinks

struct MemoPreviewView: View {
    @Bindable var store: MemoWorkbenchStore

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                if let path = store.activeFilePath, !startsWithH1(store.editorText) {
                    Text(MemoMarkdownHelper.stem(of: path))
                        .font(.system(size: 26, weight: .bold))
                        .padding(.bottom, 6)
                    Divider()
                }

                // Split out inline images and interactive task rows while delegating rich blocks to MarkdownBlocksView
                let segments = MemoPreviewSegment.parse(store.editorText)
                ForEach(segments) { seg in
                    switch seg.kind {
                    case .markdown(let chunk):
                        MarkdownBlocksView(text: chunk)
                    case .task(let line, let done, let content):
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            Button {
                                guard store.canWrite else { return }
                                if let updated = MemoMarkdownHelper.toggleTaskLine(in: store.editorText, line: line) {
                                    store.applyUserEdit(updated)
                                }
                            } label: {
                                Image(systemName: done ? "checkmark.square.fill" : "square")
                                    .font(.system(size: 14))
                                    .foregroundStyle(done ? Color.accentColor : .secondary)
                            }
                            .buttonStyle(.plain)
                            .disabled(!store.canWrite)
                            Text(inlineText(content))
                                .font(.system(size: 15))
                                .strikethrough(done)
                                .foregroundStyle(done ? .secondary : .primary)
                        }
                        .padding(.vertical, 1)
                    case .image(let alt, let ref):
                        MemoInlineImageView(store: store, alt: alt, ref: ref)
                    }
                }

                if !store.backlinks.isEmpty {
                    Divider().padding(.top, 24)
                    VStack(alignment: .leading, spacing: 8) {
                        Label("反向链接（\(store.backlinks.count)）", systemImage: "arrow.uturn.backward.circle")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.secondary)
                        ForEach(store.backlinks) { hit in
                            Button {
                                Task { await store.openFile(hit.path) }
                            } label: {
                                VStack(alignment: .leading, spacing: 3) {
                                    HStack {
                                        Text(MemoMarkdownHelper.stem(of: hit.path))
                                            .font(.callout.weight(.medium))
                                            .foregroundStyle(.primary)
                                        Spacer()
                                        Text(hit.path)
                                            .font(.caption2.monospaced())
                                            .foregroundStyle(.tertiary)
                                            .lineLimit(1)
                                    }
                                    if let snippet = hit.snippet, !snippet.isEmpty {
                                        Text(snippet.replacingOccurrences(of: "\n", with: " "))
                                            .font(.caption)
                                            .foregroundStyle(.secondary)
                                            .lineLimit(2)
                                    }
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(10)
                                .background(SidebarPalette.background, in: RoundedRectangle(cornerRadius: 8))
                                .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(SidebarPalette.border.opacity(0.7), lineWidth: 0.5))
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
            }
            .frame(maxWidth: 700, alignment: .leading)
            .padding(.horizontal, 28)
            .padding(.vertical, 24)
            .frame(maxWidth: .infinity)
        }
        .environment(\.openURL, OpenURLAction { url in
            if url.scheme == nil || url.scheme == "memo" {
                let raw = url.scheme == "memo" ? url.absoluteString.replacingOccurrences(of: "memo://", with: "") : url.absoluteString
                Task { await store.openRelativeLink(raw) }
                return .handled
            }
            return .systemAction
        })
    }

    private func startsWithH1(_ text: String) -> Bool {
        text.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix("# ")
    }

    private func inlineText(_ raw: String) -> AttributedString {
        let withWiki = convertWikiLinks(raw)
        return (try? AttributedString(markdown: withWiki, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)))
            ?? AttributedString(raw)
    }

    private func convertWikiLinks(_ raw: String) -> String {
        guard raw.contains("[[") else { return raw }
        guard let regex = try? NSRegularExpression(pattern: #"\[\[([^\]\n|]+)(?:\|([^\]\n]+))?\]\]"#) else { return raw }
        let ns = raw as NSString
        var result = raw
        let matches = regex.matches(in: raw, range: NSRange(location: 0, length: ns.length)).reversed()
        for m in matches {
            let target = ns.substring(with: m.range(at: 1)).trimmingCharacters(in: .whitespaces)
            let alias = m.range(at: 2).location != NSNotFound ? ns.substring(with: m.range(at: 2)) : target
            let encoded = target.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? target
            let replacement = "[\(alias)](memo://\(encoded))"
            if let r = Range(m.range, in: result) {
                result.replaceSubrange(r, with: replacement)
            }
        }
        return result
    }
}

private struct MemoInlineImageView: View {
    @Bindable var store: MemoWorkbenchStore
    let alt: String
    let ref: String
    @ViewState private var image: NSImage? = nil
    @ViewState private var imageData: Data? = nil
    @ViewState private var failed = false
    @ViewState private var showPreview = false

    var body: some View {
        Group {
            if let image {
                Button {
                    showPreview = true
                } label: {
                    Image(nsImage: image)
                        .resizable()
                        .scaledToFit()
                        .frame(maxHeight: 420)
                        .clipShape(RoundedRectangle(cornerRadius: 8))
                }
                .buttonStyle(.plain)
                .help("点击预览大图")
            } else if failed {
                Label(alt.isEmpty ? ref : alt, systemImage: "photo.badge.exclamationmark")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .padding(10)
                    .background(SidebarPalette.background, in: RoundedRectangle(cornerRadius: 8))
            } else {
                ProgressView().controlSize(.small).padding(12)
            }
        }
        .loftPhotoWindow(alt.isEmpty ? (ref as NSString).lastPathComponent : alt, isPresented: $showPreview) {
            if let image {
                ChatPhotoViewer(
                    source: .memory(image, data: imageData),
                    items: [ChatPhotoItem(path: ref, title: alt)]
                )
            }
        }
        .task(id: "\(store.selectedSourceId)::\(store.activeFilePath ?? "")::\(ref)") {
            imageData = nil
            if let url = URL(string: ref), let scheme = url.scheme, scheme.hasPrefix("http") {
                if let (data, _) = try? await URLSession.shared.data(from: url),
                   let decoded = PhotoImageDecoder.decode(data: data) {
                    imageData = data
                    image = decoded.image
                } else {
                    failed = true
                }
            } else if let data = await store.loadPreviewImage(relativeRef: ref),
                      let decoded = PhotoImageDecoder.decode(data: data) {
                imageData = data
                image = decoded.image
            } else {
                failed = true
            }
        }
    }
}

private struct MemoPreviewSegment: Identifiable {
    enum Kind {
        case markdown(String)
        case task(line: Int, done: Bool, content: String)
        case image(alt: String, ref: String)
    }
    let id: Int
    let kind: Kind

    static func parse(_ raw: String) -> [MemoPreviewSegment] {
        let lines = raw.components(separatedBy: "\n")
        var segments: [MemoPreviewSegment] = []
        var buffer: [String] = []
        var fence: Character? = nil
        var nextId = 0

        let taskRegex = try? NSRegularExpression(pattern: #"^\s*[-+*]\s+\[([ xX])\]\s+(.*)$"#)
        let imgRegex = try? NSRegularExpression(pattern: #"^\s*!\[([^\]]*)\]\(([^)\s]+)\)\s*$"#)

        func flushBuffer() {
            guard !buffer.isEmpty else { return }
            let joined = buffer.joined(separator: "\n")
            if !joined.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                segments.append(MemoPreviewSegment(id: nextId, kind: .markdown(joined)))
                nextId += 1
            }
            buffer.removeAll(keepingCapacity: true)
        }

        for (idx, line) in lines.enumerated() {
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if trimmed.hasPrefix("```") || trimmed.hasPrefix("~~~") {
                let ch = trimmed.first!
                if fence == nil { fence = ch }
                else if fence == ch && trimmed.allSatisfy({ $0 == ch }) { fence = nil }
                buffer.append(line)
                continue
            }
            if fence != nil {
                buffer.append(line)
                continue
            }

            let ns = line as NSString
            if let taskRegex, let m = taskRegex.firstMatch(in: line, range: NSRange(location: 0, length: ns.length)) {
                flushBuffer()
                let flag = ns.substring(with: m.range(at: 1))
                let text = ns.substring(with: m.range(at: 2))
                segments.append(MemoPreviewSegment(id: nextId, kind: .task(line: idx + 1, done: flag != " ", content: text)))
                nextId += 1
                continue
            }
            if let imgRegex, let m = imgRegex.firstMatch(in: line, range: NSRange(location: 0, length: ns.length)) {
                flushBuffer()
                let alt = ns.substring(with: m.range(at: 1))
                let ref = ns.substring(with: m.range(at: 2))
                segments.append(MemoPreviewSegment(id: nextId, kind: .image(alt: alt, ref: ref)))
                nextId += 1
                continue
            }
            buffer.append(line)
        }
        flushBuffer()
        return segments
    }
}
