import AppKit
import SwiftUI

// MARK: - Keyboard to VT100 Escape Sequence Encoder (Testable)

enum TerminalKeyEncoder {
    static func encode(
        keyCode: UInt16,
        characters: String?,
        charactersIgnoringModifiers: String?,
        modifiers: NSEvent.ModifierFlags,
        applicationCursorKeys: Bool
    ) -> String? {
        let mods = modifiers.intersection([.control, .option, .shift, .command])
        if mods.contains(.command) { return nil }

        // Special non-character keys
        switch keyCode {
        case 36, 76: return "\r"                                                 // Return / Enter
        case 51: return mods.contains(.option) ? "\u{1B}\u{7F}" : "\u{7F}"       // Backspace
        case 53: return "\u{1B}"                                                 // Escape
        case 48: return mods.contains(.shift) ? "\u{1B}[Z" : "\t"                // Tab / Shift-Tab
        case 117: return "\u{1B}[3~"                                             // Forward Delete
        case 115: return applicationCursorKeys ? "\u{1B}OH" : "\u{1B}[H"         // Home
        case 119: return applicationCursorKeys ? "\u{1B}OF" : "\u{1B}[F"         // End
        case 116: return "\u{1B}[5~"                                             // Page Up
        case 121: return "\u{1B}[6~"                                             // Page Down
        case 126: return arrowSequence("A", mods: mods, appMode: applicationCursorKeys) // Up
        case 125: return arrowSequence("B", mods: mods, appMode: applicationCursorKeys) // Down
        case 124: return arrowSequence("C", mods: mods, appMode: applicationCursorKeys) // Right
        case 123: return arrowSequence("D", mods: mods, appMode: applicationCursorKeys) // Left
        case 122: return "\u{1B}OP"   // F1
        case 120: return "\u{1B}OQ"   // F2
        case 99:  return "\u{1B}OR"   // F3
        case 118: return "\u{1B}OS"   // F4
        case 96:  return "\u{1B}[15~" // F5
        case 97:  return "\u{1B}[17~" // F6
        case 98:  return "\u{1B}[18~" // F7
        case 100: return "\u{1B}[19~" // F8
        case 101: return "\u{1B}[20~" // F9
        case 109: return "\u{1B}[21~" // F10
        case 103: return "\u{1B}[23~" // F11
        case 111: return "\u{1B}[24~" // F12
        default: break
        }

        // Control + key
        if mods.contains(.control), let base = charactersIgnoringModifiers?.lowercased().unicodeScalars.first {
            let v = base.value
            if v >= 0x61 && v <= 0x7A { // a...z -> 0x01...0x1A
                return String(UnicodeScalar(v - 0x60)!)
            }
            switch base {
            case " ", "@", "2": return "\u{00}"
            case "[", "3": return "\u{1B}"
            case "\\", "4": return "\u{1C}"
            case "]", "5": return "\u{1D}"
            case "^", "6": return "\u{1E}"
            case "_", "7": return "\u{1F}"
            default: break
            }
        }

        // Option / Alt as Meta (matching macOptionIsMeta on Web)
        if mods.contains(.option), let base = charactersIgnoringModifiers, !base.isEmpty {
            return "\u{1B}\(base)"
        }

        return nil
    }

    private static func arrowSequence(_ code: String, mods: NSEvent.ModifierFlags, appMode: Bool) -> String {
        var modParam = 1
        if mods.contains(.shift) { modParam += 1 }
        if mods.contains(.option) { modParam += 2 }
        if mods.contains(.control) { modParam += 4 }
        if modParam > 1 {
            return "\u{1B}[1;\(modParam)\(code)"
        }
        return appMode ? "\u{1B}O\(code)" : "\u{1B}[\(code)"
    }
}

// MARK: - Color Palette (Matches Web THEMES.light & THEMES.dark)

struct TerminalPalette {
    let background: NSColor
    let foreground: NSColor
    let cursor: NSColor
    let selection: NSColor
    let ansi: [NSColor]

    static func resolve(mode: TerminalThemeMode, appearance: NSAppearance) -> TerminalPalette {
        let isDark: Bool = {
            switch mode {
            case .dark: return true
            case .light: return false
            case .system: return appearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua
            }
        }()
        return isDark ? .dark : .light
    }

    private static func hex(_ rgb: UInt32, alpha: CGFloat = 1) -> NSColor {
        NSColor(
            srgbRed: CGFloat((rgb >> 16) & 0xFF) / 255,
            green: CGFloat((rgb >> 8) & 0xFF) / 255,
            blue: CGFloat(rgb & 0xFF) / 255,
            alpha: alpha
        )
    }

    static let dark = TerminalPalette(
        background: hex(0x141619),
        foreground: hex(0xE6E8EC),
        cursor: hex(0xE6E8EC),
        selection: hex(0x264F78, alpha: 0.72),
        ansi: [
            hex(0x484F58), hex(0xFF7B72), hex(0x3FB950), hex(0xD29922),
            hex(0x58A6FF), hex(0xBC8CFF), hex(0x39C5CF), hex(0xB1BAC4),
            hex(0x6E7681), hex(0xFFA198), hex(0x56D364), hex(0xE3B341),
            hex(0x79C0FF), hex(0xD2A8FF), hex(0x56D4DD), hex(0xF0F6FC),
        ]
    )

    static let light = TerminalPalette(
        background: hex(0xFFFFFF),
        foreground: hex(0x1F2328),
        cursor: hex(0x1F2328),
        selection: hex(0xB6D6FD, alpha: 0.75),
        ansi: [
            hex(0x24292F), hex(0xCF222E), hex(0x116329), hex(0x9A6700),
            hex(0x0969DA), hex(0x8250DF), hex(0x1B7C83), hex(0x6E7781),
            hex(0x57606A), hex(0xA40E26), hex(0x1A7F37), hex(0x633C01),
            hex(0x218BFF), hex(0xA475F9), hex(0x3192AA), hex(0x8C959F),
        ]
    )

    func color(for tc: TerminalColor, isForeground: Bool) -> NSColor {
        switch tc {
        case .defaultFg: return foreground
        case .defaultBg: return background
        case .ansi(let idx): return ansi[Int(idx) % 16]
        case .indexed(let n):
            if n < 16 { return ansi[Int(n)] }
            if n < 232 {
                let c = Int(n) - 16
                let r = c / 36
                let g = (c % 36) / 6
                let b = c % 6
                let map: [CGFloat] = [0, 95, 135, 175, 215, 255].map { $0 / 255 }
                return NSColor(srgbRed: map[r], green: map[g], blue: map[b], alpha: 1)
            }
            let gray = CGFloat(8 + (Int(n) - 232) * 10) / 255
            return NSColor(srgbRed: gray, green: gray, blue: gray, alpha: 1)
        case .rgb(let r, let g, let b):
            return NSColor(srgbRed: CGFloat(r) / 255, green: CGFloat(g) / 255, blue: CGFloat(b) / 255, alpha: 1)
        }
    }
}

// MARK: - SwiftUI Representable Bridge

struct TerminalCanvasView: NSViewRepresentable {
    let buffer: TerminalScreenBuffer
    let revision: UInt64
    let fontSize: Double
    let themeMode: TerminalThemeMode
    let searchMatches: [TerminalSearchMatch]
    let activeMatchIndex: Int
    let onInput: (String) -> Void
    let onPaste: (String) -> Void
    let onResize: (Int, Int) -> Void
    let onClear: () -> Void

    func makeNSView(context: Context) -> TerminalNSView {
        let view = TerminalNSView()
        view.buffer = buffer
        view.fontSize = CGFloat(fontSize)
        view.themeMode = themeMode
        view.onInput = onInput
        view.onPaste = onPaste
        view.onResize = onResize
        view.onClear = onClear
        return view
    }

    func updateNSView(_ view: TerminalNSView, context: Context) {
        let switchedBuffer = view.buffer !== buffer
        view.buffer = buffer
        view.onInput = onInput
        view.onPaste = onPaste
        view.onResize = onResize
        view.onClear = onClear
        view.searchMatches = searchMatches
        view.activeMatchIndex = activeMatchIndex

        let fontChanged = abs(view.fontSize - CGFloat(fontSize)) > 0.1
        if fontChanged {
            view.fontSize = CGFloat(fontSize)
            view.recalculateMetricsAndResize()
        }
        if view.themeMode != themeMode {
            view.themeMode = themeMode
        }
        if switchedBuffer {
            view.resetScrollAndSelection()
            view.recalculateMetricsAndResize()
        }
        if !searchMatches.isEmpty, activeMatchIndex < searchMatches.count {
            view.scrollToRowIfNeeded(searchMatches[activeMatchIndex].row)
        }
        view.syncRevision(revision)
    }
}

// MARK: - Native AppKit Interactive Terminal NSView (NSTextInputClient for full IME)

final class TerminalNSView: NSView, @preconcurrency NSTextInputClient {
    var buffer: TerminalScreenBuffer = TerminalScreenBuffer()
    var fontSize: CGFloat = 13 { didSet { updateFontMetrics() } }
    var themeMode: TerminalThemeMode = .dark { didSet { needsDisplay = true } }
    var searchMatches: [TerminalSearchMatch] = [] { didSet { needsDisplay = true } }
    var activeMatchIndex: Int = 0 { didSet { needsDisplay = true } }

    var onInput: ((String) -> Void)?
    var onPaste: ((String) -> Void)?
    var onResize: ((Int, Int) -> Void)?
    var onClear: (() -> Void)?

    private var regularFont: NSFont = .monospacedSystemFont(ofSize: 13, weight: .regular)
    private var boldFont: NSFont = .monospacedSystemFont(ofSize: 13, weight: .bold)
    private var cellWidth: CGFloat = 7.8
    private var cellHeight: CGFloat = 17.5
    private var baselineOffset: CGFloat = 4
    private let paddingX: CGFloat = 10
    private let paddingY: CGFloat = 8

    private var scrollOffsetFromBottom: Int = 0
    private var selectionStart: TerminalGridPos? = nil
    private var selectionEnd: TerminalGridPos? = nil
    private var lastRevision: UInt64 = 0
    private var cursorBlinkOn: Bool = true
    private var blinkTask: Task<Void, Never>? = nil
    private var resizeTask: Task<Void, Never>? = nil

    // IME marked text state
    private var markedTextStorage: String = ""
    private var markedRangeStorage: NSRange = NSRange(location: NSNotFound, length: 0)

    override var acceptsFirstResponder: Bool { true }
    override var isFlipped: Bool { true }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        updateFontMetrics()
        startCursorBlink()
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) not supported") }

    deinit {
        blinkTask?.cancel()
        resizeTask?.cancel()
    }

    private func startCursorBlink() {
        blinkTask?.cancel()
        blinkTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 550_000_000)
                guard let self, !Task.isCancelled else { return }
                self.cursorBlinkOn.toggle()
                self.needsDisplay = true
            }
        }
    }

    private func updateFontMetrics() {
        regularFont = NSFont.monospacedSystemFont(ofSize: fontSize, weight: .regular)
        boldFont = NSFont.monospacedSystemFont(ofSize: fontSize, weight: .bold)
        let measure = ("M" as NSString).size(withAttributes: [.font: regularFont])
        cellWidth = max(5, measure.width)
        cellHeight = max(12, ceil(regularFont.ascender - regularFont.descender + regularFont.leading) + 3)
        baselineOffset = ceil(-regularFont.descender) + 1.5
    }

    func resetScrollAndSelection() {
        scrollOffsetFromBottom = 0
        selectionStart = nil
        selectionEnd = nil
        needsDisplay = true
    }

    func syncRevision(_ rev: UInt64) {
        guard rev != lastRevision else { return }
        lastRevision = rev
        let maxOffset = buffer.inAlternateScreen ? 0 : buffer.scrollback.count
        if scrollOffsetFromBottom > maxOffset {
            scrollOffsetFromBottom = maxOffset
        }
        needsDisplay = true
    }

    func scrollToRowIfNeeded(_ row: Int) {
        let total = buffer.totalLineCount
        let topVisible = max(0, total - buffer.rows - scrollOffsetFromBottom)
        let bottomVisible = topVisible + buffer.rows - 1
        if row < topVisible || row > bottomVisible {
            let desiredTop = max(0, row - buffer.rows / 3)
            scrollOffsetFromBottom = max(0, min(buffer.scrollback.count, total - buffer.rows - desiredTop))
            needsDisplay = true
        }
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window != nil {
            window?.makeFirstResponder(self)
            recalculateMetricsAndResize()
        }
    }

    override func setFrameSize(_ newSize: NSSize) {
        super.setFrameSize(newSize)
        recalculateMetricsAndResize()
    }

    func recalculateMetricsAndResize() {
        let usableW = bounds.width - paddingX * 2
        let usableH = bounds.height - paddingY * 2
        guard usableW > cellWidth * 10, usableH > cellHeight * 3 else { return }
        let cols = max(20, min(500, Int(floor(usableW / cellWidth))))
        let rows = max(5, min(200, Int(floor(usableH / cellHeight))))
        resizeTask?.cancel()
        resizeTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 50_000_000)
            guard let self, !Task.isCancelled else { return }
            self.onResize?(cols, rows)
            self.needsDisplay = true
        }
    }

    // MARK: - Drawing

    override func draw(_ dirtyRect: NSRect) {
        let palette = TerminalPalette.resolve(mode: themeMode, appearance: effectiveAppearance)
        palette.background.setFill()
        dirtyRect.fill()

        let total = buffer.totalLineCount
        let scrollbackCount = buffer.inAlternateScreen ? 0 : buffer.scrollback.count
        let topRow = max(0, total - buffer.rows - scrollOffsetFromBottom)

        let selRange: (TerminalGridPos, TerminalGridPos)? = {
            guard let a = selectionStart, let b = selectionEnd, a != b else { return nil }
            return a < b ? (a, b) : (b, a)
        }()

        // Pre-index search matches by row for fast lookup
        var matchesByRow: [Int: [(TerminalSearchMatch, Bool)]] = [:]
        for (idx, m) in searchMatches.enumerated() {
            matchesByRow[m.row, default: []].append((m, idx == activeMatchIndex))
        }

        for visibleRow in 0..<buffer.rows {
            let combinedRow = topRow + visibleRow
            guard let line = buffer.line(at: combinedRow) else { continue }
            let y = paddingY + CGFloat(visibleRow) * cellHeight

            // 1. Background cells, selection, and search highlights
            for c in 0..<line.cells.count {
                let cell = line.cells[c]
                if cell.width == 0 { continue }
                let x = paddingX + CGFloat(c) * cellWidth
                let w = cellWidth * CGFloat(cell.width)
                let rect = NSRect(x: x, y: y, width: w, height: cellHeight)

                let bgColor: NSColor? = {
                    if cell.style.inverse {
                        return palette.color(for: cell.style.fg, isForeground: true)
                    }
                    if cell.style.bg != .defaultBg {
                        return palette.color(for: cell.style.bg, isForeground: false)
                    }
                    return nil
                }()
                if let bgColor {
                    bgColor.setFill()
                    rect.fill()
                }
                if let (sA, sB) = selRange {
                    let pos = TerminalGridPos(row: combinedRow, col: c)
                    if pos >= sA && pos <= sB {
                        palette.selection.setFill()
                        rect.fill()
                    }
                }
            }

            // Search match overlays
            if let rowMatches = matchesByRow[combinedRow] {
                for (m, isActive) in rowMatches {
                    let rect = NSRect(
                        x: paddingX + CGFloat(m.startCol) * cellWidth,
                        y: y,
                        width: CGFloat(m.length) * cellWidth,
                        height: cellHeight
                    )
                    (isActive ? NSColor.systemOrange.withAlphaComponent(0.55) : NSColor.systemYellow.withAlphaComponent(0.32)).setFill()
                    rect.fill()
                }
            }

            // 2. Foreground characters (batched runs per style for fast 60fps rendering)
            var c = 0
            while c < line.cells.count {
                let cell = line.cells[c]
                if cell.width == 0 || (cell.scalar == " " && !cell.style.underline && !cell.style.strikethrough) {
                    c += 1
                    continue
                }
                let startCol = c
                let runStyle = cell.style
                var text = ""
                if cell.width == 2 {
                    text.append(cell.scalar)
                    c += 2
                } else {
                    while c < line.cells.count {
                        let cur = line.cells[c]
                        if cur.width != 1 || cur.style != runStyle { break }
                        if cur.scalar == " " && !runStyle.underline && !runStyle.strikethrough { break }
                        text.append(cur.scalar)
                        c += 1
                    }
                }

                var fg = runStyle.inverse
                    ? palette.color(for: runStyle.bg, isForeground: false)
                    : palette.color(for: runStyle.fg, isForeground: true)
                if runStyle.dim { fg = fg.withAlphaComponent(0.55) }

                var attrs: [NSAttributedString.Key: Any] = [
                    .font: runStyle.bold ? boldFont : regularFont,
                    .foregroundColor: fg,
                ]
                if runStyle.underline { attrs[.underlineStyle] = NSUnderlineStyle.single.rawValue }
                if runStyle.strikethrough { attrs[.strikethroughStyle] = NSUnderlineStyle.single.rawValue }

                let point = NSPoint(x: paddingX + CGFloat(startCol) * cellWidth, y: y + (cellHeight - regularFont.ascender + regularFont.descender) / 2)
                (text as NSString).draw(at: point, withAttributes: attrs)
            }
        }

        // 3. Cursor (only when scrolled to bottom or cursor visible inside viewport)
        let cursorCombinedRow = scrollbackCount + buffer.cursorRow
        let cursorVisibleRow = cursorCombinedRow - topRow
        if buffer.cursorVisible && cursorVisibleRow >= 0 && cursorVisibleRow < buffer.rows {
            let cx = paddingX + CGFloat(buffer.cursorCol) * cellWidth
            let cy = paddingY + CGFloat(cursorVisibleRow) * cellHeight
            let isFocused = window?.firstResponder === self
            let cursorRect = NSRect(x: cx, y: cy + 1, width: max(2, cellWidth), height: cellHeight - 2)
            if isFocused {
                if cursorBlinkOn {
                    palette.cursor.withAlphaComponent(0.8).setFill()
                    cursorRect.fill()
                }
            } else {
                palette.cursor.withAlphaComponent(0.5).setStroke()
                NSBezierPath(rect: cursorRect).stroke()
            }
        }

        // 4. IME composition overlay
        if !markedTextStorage.isEmpty && cursorVisibleRow >= 0 && cursorVisibleRow < buffer.rows {
            let cx = paddingX + CGFloat(buffer.cursorCol) * cellWidth
            let cy = paddingY + CGFloat(cursorVisibleRow) * cellHeight
            let attrs: [NSAttributedString.Key: Any] = [
                .font: regularFont,
                .foregroundColor: palette.foreground,
                .backgroundColor: palette.selection,
                .underlineStyle: NSUnderlineStyle.single.rawValue,
            ]
            (markedTextStorage as NSString).draw(at: NSPoint(x: cx, y: cy + 1), withAttributes: attrs)
        }
    }

    // MARK: - Mouse Selection & Scrollback

    private func gridPosition(for event: NSEvent) -> TerminalGridPos {
        let pt = convert(event.locationInWindow, from: nil)
        let total = buffer.totalLineCount
        let topRow = max(0, total - buffer.rows - scrollOffsetFromBottom)
        let relRow = max(0, min(buffer.rows - 1, Int(floor((pt.y - paddingY) / cellHeight))))
        let col = max(0, min(buffer.cols - 1, Int(floor((pt.x - paddingX) / cellWidth))))
        return TerminalGridPos(row: topRow + relRow, col: col)
    }

    override func mouseDown(with event: NSEvent) {
        window?.makeFirstResponder(self)
        let pos = gridPosition(for: event)
        if event.clickCount == 2, let line = buffer.line(at: pos.row) {
            // Double-click selects word
            var l = pos.col
            var r = pos.col
            let isWord: (Character) -> Bool = { $0.isLetter || $0.isNumber || $0 == "_" || $0 == "-" || $0 == "." || $0 == "/" }
            while l > 0 && isWord(line.cells[l - 1].scalar) { l -= 1 }
            while r + 1 < line.cells.count && isWord(line.cells[r + 1].scalar) { r += 1 }
            selectionStart = TerminalGridPos(row: pos.row, col: l)
            selectionEnd = TerminalGridPos(row: pos.row, col: r)
        } else {
            selectionStart = pos
            selectionEnd = pos
        }
        needsDisplay = true
    }

    override func mouseDragged(with event: NSEvent) {
        selectionEnd = gridPosition(for: event)
        needsDisplay = true
    }

    override func scrollWheel(with event: NSEvent) {
        let delta = Int(round(event.scrollingDeltaY * (event.hasPreciseScrollingDeltas ? 0.25 : 1.5)))
        guard delta != 0 else { return }
        if buffer.inAlternateScreen {
            // Send arrow keys inside alternate screen apps (vim/less/htop)
            let seq = delta > 0 ? "\u{1B}[A" : "\u{1B}[B"
            for _ in 0..<min(5, abs(delta)) { onInput?(seq) }
            return
        }
        let maxOffset = buffer.scrollback.count
        scrollOffsetFromBottom = max(0, min(maxOffset, scrollOffsetFromBottom + delta))
        needsDisplay = true
    }

    override func menu(for event: NSEvent) -> NSMenu? {
        let menu = NSMenu()
        let copyItem = NSMenuItem(title: "复制", action: #selector(copySelection(_:)), keyEquivalent: "c")
        copyItem.target = self
        copyItem.isEnabled = selectionStart != nil && selectionEnd != nil && selectionStart != selectionEnd
        menu.addItem(copyItem)

        let pasteItem = NSMenuItem(title: "粘贴", action: #selector(pasteFromClipboard(_:)), keyEquivalent: "v")
        pasteItem.target = self
        menu.addItem(pasteItem)

        menu.addItem(.separator())
        let clearItem = NSMenuItem(title: "清屏", action: #selector(clearAction(_:)), keyEquivalent: "k")
        clearItem.target = self
        menu.addItem(clearItem)
        return menu
    }

    @objc private func copySelection(_ sender: Any?) {
        guard let a = selectionStart, let b = selectionEnd, a != b else { return }
        let text = buffer.text(from: a, to: b)
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
    }

    @objc private func pasteFromClipboard(_ sender: Any?) {
        guard let text = NSPasteboard.general.string(forType: .string), !text.isEmpty else { return }
        scrollOffsetFromBottom = 0
        onPaste?(text)
    }

    @objc private func clearAction(_ sender: Any?) {
        resetScrollAndSelection()
        onClear?()
    }

    // MARK: - Direct Keyboard & Shortcuts

    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        let mods = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
        guard window?.firstResponder === self, mods == .command,
              let key = event.charactersIgnoringModifiers?.lowercased() else {
            return super.performKeyEquivalent(with: event)
        }
        switch key {
        case "c":
            if let a = selectionStart, let b = selectionEnd, a != b {
                copySelection(nil)
                return true
            }
            return false
        case "v":
            pasteFromClipboard(nil)
            return true
        case "k":
            clearAction(nil)
            return true
        default:
            return super.performKeyEquivalent(with: event)
        }
    }

    override func keyDown(with event: NSEvent) {
        cursorBlinkOn = true
        if scrollOffsetFromBottom > 0 {
            scrollOffsetFromBottom = 0
            needsDisplay = true
        }
        if !hasMarkedText(),
           let encoded = TerminalKeyEncoder.encode(
            keyCode: event.keyCode,
            characters: event.characters,
            charactersIgnoringModifiers: event.charactersIgnoringModifiers,
            modifiers: event.modifierFlags,
            applicationCursorKeys: buffer.applicationCursorKeys
           ) {
            selectionStart = nil
            selectionEnd = nil
            onInput?(encoded)
            needsDisplay = true
            return
        }
        interpretKeyEvents([event])
    }

    // MARK: - NSTextInputClient (Full Chinese / CJK IME Support)

    func insertText(_ string: Any, replacementRange: NSRange) {
        let text: String
        if let s = string as? String { text = s }
        else if let attr = string as? NSAttributedString { text = attr.string }
        else { return }
        markedTextStorage = ""
        markedRangeStorage = NSRange(location: NSNotFound, length: 0)
        selectionStart = nil
        selectionEnd = nil
        if !text.isEmpty { onInput?(text) }
        needsDisplay = true
    }

    func setMarkedText(_ string: Any, selectedRange: NSRange, replacementRange: NSRange) {
        if let s = string as? String { markedTextStorage = s }
        else if let attr = string as? NSAttributedString { markedTextStorage = attr.string }
        markedRangeStorage = markedTextStorage.isEmpty ? NSRange(location: NSNotFound, length: 0) : NSRange(location: 0, length: (markedTextStorage as NSString).length)
        needsDisplay = true
    }

    func unmarkText() {
        markedTextStorage = ""
        markedRangeStorage = NSRange(location: NSNotFound, length: 0)
        needsDisplay = true
    }

    func selectedRange() -> NSRange { NSRange(location: 0, length: 0) }
    func markedRange() -> NSRange { markedRangeStorage }
    func hasMarkedText() -> Bool { !markedTextStorage.isEmpty }
    func attributedSubstring(forProposedRange range: NSRange, actualRange: NSRangePointer?) -> NSAttributedString? { nil }
    func validAttributesForMarkedText() -> [NSAttributedString.Key] { [] }
    func characterIndex(for point: NSPoint) -> Int { 0 }

    func firstRect(forCharacterRange range: NSRange, actualRange: NSRangePointer?) -> NSRect {
        let cx = paddingX + CGFloat(buffer.cursorCol) * cellWidth
        let cy = paddingY + CGFloat(buffer.cursorRow) * cellHeight
        let local = NSRect(x: cx, y: cy, width: cellWidth, height: cellHeight)
        let inWindow = convert(local, to: nil)
        return window?.convertToScreen(inWindow) ?? inWindow
    }
}
