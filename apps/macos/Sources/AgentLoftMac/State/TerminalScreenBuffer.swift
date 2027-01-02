import AppKit
import Foundation

// MARK: - Cell & Attribute Model

enum TerminalColor: Equatable, Hashable, Sendable {
    case defaultFg
    case defaultBg
    case ansi(UInt8)        // 0...15
    case indexed(UInt8)     // 0...255
    case rgb(UInt8, UInt8, UInt8)
}

struct TerminalStyle: Equatable, Hashable, Sendable {
    var fg: TerminalColor = .defaultFg
    var bg: TerminalColor = .defaultBg
    var bold: Bool = false
    var dim: Bool = false
    var italic: Bool = false
    var underline: Bool = false
    var inverse: Bool = false
    var strikethrough: Bool = false

    static let `default` = TerminalStyle()
}

struct TerminalCell: Equatable, Sendable {
    var scalar: Character = " "
    var style: TerminalStyle = .default
    /// 1 for normal, 2 for wide (CJK/emoji), 0 for trailing continuation half of a wide char.
    var width: UInt8 = 1

    static let blank = TerminalCell()
}

struct TerminalLine: Equatable, Sendable {
    var cells: [TerminalCell]
    var wrapped: Bool = false

    init(cols: Int, style: TerminalStyle = .default) {
        self.cells = Array(repeating: TerminalCell(scalar: " ", style: style, width: 1), count: max(1, cols))
    }

    var plainText: String {
        var out = String()
        out.reserveCapacity(cells.count)
        for c in cells where c.width > 0 {
            out.append(c.scalar)
        }
        while out.last == " " { out.removeLast() }
        return out
    }
}

struct TerminalGridPos: Equatable, Comparable, Sendable {
    /// Row index across combined (scrollback + screen) lines.
    var row: Int
    var col: Int

    static func < (lhs: TerminalGridPos, rhs: TerminalGridPos) -> Bool {
        lhs.row != rhs.row ? lhs.row < rhs.row : lhs.col < rhs.col
    }
}

struct TerminalSearchMatch: Equatable, Sendable {
    let row: Int
    let startCol: Int
    let length: Int
}

// MARK: - Pure Swift VT100 / xterm-256color Screen Buffer

/// Self-contained VT100 / ANSI / xterm-256color / TrueColor terminal emulator.
/// Supports 2D cursor addressing, in-place `\r` progress bars, alternate screen (`?1049h/l`),
/// scroll regions (`CSI r`), 16/256/RGB SGR, OSC window titles, bracketed paste (`?2004h/l`),
/// application cursor keys (`?1h/l`), CJK double-width cells, and 4,000-line scrollback.
final class TerminalScreenBuffer {
    private(set) var cols: Int
    private(set) var rows: Int
    private(set) var scrollback: [TerminalLine] = []
    private(set) var screen: [TerminalLine]

    private(set) var cursorRow: Int = 0
    private(set) var cursorCol: Int = 0
    private(set) var cursorVisible: Bool = true
    private(set) var bracketedPaste: Bool = false
    private(set) var applicationCursorKeys: Bool = false
    private(set) var inAlternateScreen: Bool = false
    private(set) var title: String? = nil

    /// Monotonically incremented whenever visible content or cursor changes.
    private(set) var revision: UInt64 = 0

    private let maxScrollback: Int
    private var style = TerminalStyle.default
    private var scrollTop: Int = 0
    private var scrollBottom: Int
    private var pendingWrap: Bool = false

    // Saved cursor state (ESC 7 / CSI s)
    private var savedRow: Int = 0
    private var savedCol: Int = 0
    private var savedStyle = TerminalStyle.default

    // Alternate screen snapshot
    private var mainScreenSnapshot: [TerminalLine]? = nil
    private var mainCursorRow: Int = 0
    private var mainCursorCol: Int = 0
    private var mainStyle = TerminalStyle.default

    // Escape parser state machine
    private enum ParseState {
        case ground
        case escape
        case escapeIntermediate
        case csi
        case osc
        case oscEscape
        case dcs
    }
    private var parseState: ParseState = .ground
    private var csiBuffer: String = ""
    private var oscBuffer: String = ""

    var onTitleChange: ((String) -> Void)?

    init(cols: Int = 100, rows: Int = 30, maxScrollback: Int = 4000) {
        let initCols = max(10, cols)
        let initRows = max(4, rows)
        self.cols = initCols
        self.rows = initRows
        self.maxScrollback = maxScrollback
        self.scrollBottom = initRows - 1
        self.screen = (0..<initRows).map { _ in TerminalLine(cols: initCols) }
    }

    var totalLineCount: Int {
        (inAlternateScreen ? 0 : scrollback.count) + screen.count
    }

    func line(at combinedRow: Int) -> TerminalLine? {
        if inAlternateScreen {
            guard combinedRow >= 0 && combinedRow < screen.count else { return nil }
            return screen[combinedRow]
        }
        if combinedRow < scrollback.count {
            return combinedRow >= 0 ? scrollback[combinedRow] : nil
        }
        let idx = combinedRow - scrollback.count
        guard idx >= 0 && idx < screen.count else { return nil }
        return screen[idx]
    }

    func reset() {
        scrollback.removeAll(keepingCapacity: false)
        inAlternateScreen = false
        mainScreenSnapshot = nil
        screen = (0..<rows).map { _ in TerminalLine(cols: cols) }
        cursorRow = 0
        cursorCol = 0
        scrollTop = 0
        scrollBottom = rows - 1
        style = .default
        pendingWrap = false
        cursorVisible = true
        bracketedPaste = false
        applicationCursorKeys = false
        parseState = .ground
        csiBuffer = ""
        oscBuffer = ""
        revision &+= 1
    }

    func clearScrollbackAndScreen() {
        scrollback.removeAll(keepingCapacity: false)
        for r in 0..<rows { screen[r] = TerminalLine(cols: cols) }
        cursorRow = 0
        cursorCol = 0
        pendingWrap = false
        revision &+= 1
    }

    func resize(cols newCols: Int, rows newRows: Int) {
        let c = max(10, min(500, newCols))
        let r = max(4, min(200, newRows))
        guard c != cols || r != rows else { return }

        // Resize existing lines horizontally
        for i in 0..<screen.count {
            screen[i] = resizedLine(screen[i], to: c)
        }
        if r > rows {
            for _ in 0..<(r - rows) {
                screen.append(TerminalLine(cols: c))
            }
        } else if r < rows {
            let overflow = rows - r
            // Keep cursor visible by pushing top lines into scrollback when not in alt screen
            let pushCount = min(overflow, max(0, cursorRow - (r - 1)))
            if pushCount > 0 {
                if !inAlternateScreen {
                    scrollback.append(contentsOf: screen.prefix(pushCount))
                    trimScrollback()
                }
                screen.removeFirst(pushCount)
                cursorRow = max(0, cursorRow - pushCount)
            }
            if screen.count > r {
                screen.removeLast(screen.count - r)
            }
        }

        cols = c
        rows = r
        scrollTop = 0
        scrollBottom = rows - 1
        cursorRow = min(max(0, cursorRow), rows - 1)
        cursorCol = min(max(0, cursorCol), cols - 1)
        pendingWrap = false
        revision &+= 1
    }

    private func resizedLine(_ line: TerminalLine, to newCols: Int) -> TerminalLine {
        var out = line
        if out.cells.count < newCols {
            out.cells.append(contentsOf: repeatElement(TerminalCell.blank, count: newCols - out.cells.count))
        } else if out.cells.count > newCols {
            out.cells.removeLast(out.cells.count - newCols)
            if let last = out.cells.last, last.width == 2 {
                out.cells[out.cells.count - 1] = .blank
            }
        }
        return out
    }

    // MARK: - Feed Input Stream

    func feed(_ text: String) {
        guard !text.isEmpty else { return }
        for ch in text {
            processCharacter(ch)
        }
        revision &+= 1
    }

    private func processCharacter(_ ch: Character) {
        switch parseState {
        case .ground:
            handleGround(ch)
        case .escape:
            handleEscape(ch)
        case .escapeIntermediate:
            // Consume final byte of charset designators like ESC ( B
            if let v = ch.asciiValue, v >= 0x30 && v <= 0x7E {
                parseState = .ground
            }
        case .csi:
            handleCSI(ch)
        case .osc:
            handleOSC(ch)
        case .oscEscape:
            if ch == "\\" {
                finishOSC()
                parseState = .ground
            } else {
                oscBuffer.append("\u{1B}")
                oscBuffer.append(ch)
                parseState = .osc
            }
        case .dcs:
            if ch == "\u{07}" || ch == "\\" {
                parseState = .ground
            }
        }
    }

    private func handleGround(_ ch: Character) {
        // In Swift, "\r\n" is a single Extended Grapheme Cluster Character!
        if ch == "\r\n" {
            cursorCol = 0
            pendingWrap = false
            lineFeed()
            return
        }
        if let ascii = ch.asciiValue {
            switch ascii {
            case 0x1B: // ESC
                parseState = .escape
                return
            case 0x0D: // CR \r
                cursorCol = 0
                pendingWrap = false
                return
            case 0x0A, 0x0B, 0x0C: // LF / VT / FF
                lineFeed()
                return
            case 0x08: // BS \b
                pendingWrap = false
                if cursorCol > 0 { cursorCol -= 1 }
                return
            case 0x09: // TAB \t
                pendingWrap = false
                let nextTab = ((cursorCol / 8) + 1) * 8
                cursorCol = min(cols - 1, nextTab)
                return
            case 0x07: // BEL
                return
            case 0x00..<0x20, 0x7F:
                return
            default:
                break
            }
        }
        putCharacter(ch)
    }

    private func handleEscape(_ ch: Character) {
        switch ch {
        case "[":
            csiBuffer = ""
            parseState = .csi
        case "]":
            oscBuffer = ""
            parseState = .osc
        case "P", "^", "_":
            parseState = .dcs
        case "(", ")", "*", "+":
            parseState = .escapeIntermediate
        case "7": // DECSC save cursor
            savedRow = cursorRow; savedCol = cursorCol; savedStyle = style
            parseState = .ground
        case "8": // DECRC restore cursor
            cursorRow = min(savedRow, rows - 1)
            cursorCol = min(savedCol, cols - 1)
            style = savedStyle
            pendingWrap = false
            parseState = .ground
        case "D": // IND index
            lineFeed()
            parseState = .ground
        case "E": // NEL next line
            cursorCol = 0
            lineFeed()
            parseState = .ground
        case "M": // RI reverse index
            reverseIndex()
            parseState = .ground
        case "c": // RIS full reset
            reset()
        default:
            parseState = .ground
        }
    }

    private func handleCSI(_ ch: Character) {
        if let v = ch.asciiValue, v >= 0x40 && v <= 0x7E {
            executeCSI(final: ch, params: csiBuffer)
            parseState = .ground
            csiBuffer = ""
        } else {
            if csiBuffer.count < 64 { csiBuffer.append(ch) }
        }
    }

    private func handleOSC(_ ch: Character) {
        if ch == "\u{07}" {
            finishOSC()
            parseState = .ground
        } else if ch == "\u{1B}" {
            parseState = .oscEscape
        } else if oscBuffer.count < 512 {
            oscBuffer.append(ch)
        }
    }

    private func finishOSC() {
        // OSC 0;<title> or OSC 2;<title>
        if let semi = oscBuffer.firstIndex(of: ";") {
            let code = oscBuffer[..<semi]
            if code == "0" || code == "2" {
                let nextTitle = String(oscBuffer[oscBuffer.index(after: semi)...]).trimmingCharacters(in: .whitespacesAndNewlines)
                if !nextTitle.isEmpty && nextTitle != title {
                    title = nextTitle
                    onTitleChange?(nextTitle)
                }
            }
        }
        oscBuffer = ""
    }

    // MARK: - Character Placement & Scrolling

    private func putCharacter(_ ch: Character) {
        let charWidth: Int = Self.displayWidth(of: ch)
        if pendingWrap {
            screen[cursorRow].wrapped = true
            cursorCol = 0
            lineFeed()
            pendingWrap = false
        }
        if charWidth == 2 && cursorCol >= cols - 1 {
            screen[cursorRow].cells[cursorCol] = TerminalCell(scalar: " ", style: style, width: 1)
            screen[cursorRow].wrapped = true
            cursorCol = 0
            lineFeed()
        }

        // Clear broken wide-char neighbor if overwriting half of one
        if screen[cursorRow].cells[cursorCol].width == 0 && cursorCol > 0 {
            screen[cursorRow].cells[cursorCol - 1] = .blank
        }
        if screen[cursorRow].cells[cursorCol].width == 2 && cursorCol + 1 < cols {
            screen[cursorRow].cells[cursorCol + 1] = .blank
        }

        screen[cursorRow].cells[cursorCol] = TerminalCell(scalar: ch, style: style, width: UInt8(charWidth))
        if charWidth == 2 && cursorCol + 1 < cols {
            if screen[cursorRow].cells[cursorCol + 1].width == 2 && cursorCol + 2 < cols {
                screen[cursorRow].cells[cursorCol + 2] = .blank
            }
            screen[cursorRow].cells[cursorCol + 1] = TerminalCell(scalar: " ", style: style, width: 0)
        }

        if cursorCol + charWidth >= cols {
            cursorCol = cols - 1
            pendingWrap = true
        } else {
            cursorCol += charWidth
        }
    }

    private func lineFeed() {
        pendingWrap = false
        if cursorRow == scrollBottom {
            scrollUp(count: 1)
        } else if cursorRow < rows - 1 {
            cursorRow += 1
        }
    }

    private func reverseIndex() {
        pendingWrap = false
        if cursorRow == scrollTop {
            scrollDown(count: 1)
        } else if cursorRow > 0 {
            cursorRow -= 1
        }
    }

    private func scrollUp(count: Int) {
        let n = max(1, min(count, scrollBottom - scrollTop + 1))
        if scrollTop == 0 && scrollBottom == rows - 1 && !inAlternateScreen {
            scrollback.append(contentsOf: screen.prefix(n))
            trimScrollback()
        }
        for r in scrollTop...(scrollBottom - n) {
            screen[r] = screen[r + n]
        }
        for r in (scrollBottom - n + 1)...scrollBottom {
            screen[r] = TerminalLine(cols: cols, style: blankStyle())
        }
    }

    private func scrollDown(count: Int) {
        let n = max(1, min(count, scrollBottom - scrollTop + 1))
        for r in stride(from: scrollBottom, through: scrollTop + n, by: -1) {
            screen[r] = screen[r - n]
        }
        for r in scrollTop..<(scrollTop + n) {
            screen[r] = TerminalLine(cols: cols, style: blankStyle())
        }
    }

    private func blankStyle() -> TerminalStyle {
        var s = TerminalStyle.default
        s.bg = style.bg
        return s
    }

    private func trimScrollback() {
        if scrollback.count > maxScrollback {
            scrollback.removeFirst(scrollback.count - maxScrollback)
        }
    }

    // MARK: - CSI Command Execution

    private func executeCSI(final: Character, params raw: String) {
        let isPrivate = raw.hasPrefix("?")
        let body = isPrivate ? String(raw.dropFirst()) : raw
        let nums = body.isEmpty ? [] : body.split(separator: ";", omittingEmptySubsequences: false).map { Int($0) ?? 0 }
        func p(_ idx: Int, default def: Int) -> Int {
            guard idx < nums.count, nums[idx] > 0 else { return def }
            return nums[idx]
        }

        if isPrivate {
            let set = final == "h"
            let reset = final == "l"
            guard set || reset else { return }
            for mode in nums {
                switch mode {
                case 1: applicationCursorKeys = set
                case 25: cursorVisible = set
                case 2004: bracketedPaste = set
                case 47, 1047, 1049:
                    if set { enterAlternateScreen() } else { leaveAlternateScreen() }
                default: break
                }
            }
            return
        }

        switch final {
        case "A": // CUU Cursor Up
            pendingWrap = false
            cursorRow = max(scrollTop, cursorRow - p(0, default: 1))
        case "B", "e": // CUD Cursor Down
            pendingWrap = false
            cursorRow = min(scrollBottom, cursorRow + p(0, default: 1))
        case "C", "a": // CUF Cursor Forward
            pendingWrap = false
            cursorCol = min(cols - 1, cursorCol + p(0, default: 1))
        case "D": // CUB Cursor Back
            pendingWrap = false
            cursorCol = max(0, cursorCol - p(0, default: 1))
        case "E": // CNL Next Line
            pendingWrap = false
            cursorCol = 0
            cursorRow = min(scrollBottom, cursorRow + p(0, default: 1))
        case "F": // CPL Prev Line
            pendingWrap = false
            cursorCol = 0
            cursorRow = max(scrollTop, cursorRow - p(0, default: 1))
        case "G", "`": // CHA Cursor Horizontal Absolute
            pendingWrap = false
            cursorCol = min(cols - 1, max(0, p(0, default: 1) - 1))
        case "d": // VPA Vertical Position Absolute
            pendingWrap = false
            cursorRow = min(rows - 1, max(0, p(0, default: 1) - 1))
        case "H", "f": // CUP Cursor Position
            pendingWrap = false
            cursorRow = min(rows - 1, max(0, p(0, default: 1) - 1))
            cursorCol = min(cols - 1, max(0, p(1, default: 1) - 1))
        case "J": // ED Erase in Display
            let mode = nums.first ?? 0
            let blank = TerminalCell(scalar: " ", style: blankStyle(), width: 1)
            switch mode {
            case 0: // cursor to end
                for c in cursorCol..<cols { screen[cursorRow].cells[c] = blank }
                if cursorRow + 1 < rows {
                    for r in (cursorRow + 1)..<rows { screen[r] = TerminalLine(cols: cols, style: blankStyle()) }
                }
            case 1: // start to cursor
                for r in 0..<cursorRow { screen[r] = TerminalLine(cols: cols, style: blankStyle()) }
                for c in 0...cursorCol { screen[cursorRow].cells[c] = blank }
            case 2: // entire screen
                for r in 0..<rows { screen[r] = TerminalLine(cols: cols, style: blankStyle()) }
            case 3: // screen + scrollback
                scrollback.removeAll(keepingCapacity: false)
                for r in 0..<rows { screen[r] = TerminalLine(cols: cols, style: blankStyle()) }
            default: break
            }
        case "K": // EL Erase in Line
            let mode = nums.first ?? 0
            let blank = TerminalCell(scalar: " ", style: blankStyle(), width: 1)
            switch mode {
            case 0: for c in cursorCol..<cols { screen[cursorRow].cells[c] = blank }
            case 1: for c in 0...cursorCol { screen[cursorRow].cells[c] = blank }
            case 2: screen[cursorRow] = TerminalLine(cols: cols, style: blankStyle())
            default: break
            }
        case "L": // IL Insert Lines
            if cursorRow >= scrollTop && cursorRow <= scrollBottom {
                let n = min(p(0, default: 1), scrollBottom - cursorRow + 1)
                for r in stride(from: scrollBottom, through: cursorRow + n, by: -1) {
                    screen[r] = screen[r - n]
                }
                for r in cursorRow..<(cursorRow + n) {
                    screen[r] = TerminalLine(cols: cols, style: blankStyle())
                }
            }
        case "M": // DL Delete Lines
            if cursorRow >= scrollTop && cursorRow <= scrollBottom {
                let n = min(p(0, default: 1), scrollBottom - cursorRow + 1)
                for r in cursorRow...(scrollBottom - n) {
                    screen[r] = screen[r + n]
                }
                for r in (scrollBottom - n + 1)...scrollBottom {
                    screen[r] = TerminalLine(cols: cols, style: blankStyle())
                }
            }
        case "P": // DCH Delete Characters
            let n = min(p(0, default: 1), cols - cursorCol)
            let blank = TerminalCell(scalar: " ", style: blankStyle(), width: 1)
            screen[cursorRow].cells.removeSubrange(cursorCol..<(cursorCol + n))
            screen[cursorRow].cells.append(contentsOf: repeatElement(blank, count: n))
        case "@": // ICH Insert Characters
            let n = min(p(0, default: 1), cols - cursorCol)
            let blank = TerminalCell(scalar: " ", style: blankStyle(), width: 1)
            screen[cursorRow].cells.insert(contentsOf: repeatElement(blank, count: n), at: cursorCol)
            screen[cursorRow].cells.removeLast(n)
        case "X": // ECH Erase Characters
            let n = min(p(0, default: 1), cols - cursorCol)
            let blank = TerminalCell(scalar: " ", style: blankStyle(), width: 1)
            for c in cursorCol..<(cursorCol + n) { screen[cursorRow].cells[c] = blank }
        case "S": // SU Scroll Up
            scrollUp(count: p(0, default: 1))
        case "T": // SD Scroll Down
            scrollDown(count: p(0, default: 1))
        case "r": // DECSTBM Set Scroll Region
            let top = max(0, min(rows - 1, p(0, default: 1) - 1))
            let bottom = max(top, min(rows - 1, p(1, default: rows) - 1))
            scrollTop = top
            scrollBottom = bottom
            cursorRow = 0
            cursorCol = 0
            pendingWrap = false
        case "s":
            savedRow = cursorRow; savedCol = cursorCol; savedStyle = style
        case "u":
            cursorRow = min(savedRow, rows - 1); cursorCol = min(savedCol, cols - 1); style = savedStyle
        case "m": // SGR
            applySGR(nums.isEmpty ? [0] : nums)
        default:
            break
        }
    }

    private func enterAlternateScreen() {
        guard !inAlternateScreen else { return }
        mainScreenSnapshot = screen
        mainCursorRow = cursorRow
        mainCursorCol = cursorCol
        mainStyle = style
        inAlternateScreen = true
        screen = (0..<rows).map { _ in TerminalLine(cols: cols) }
        cursorRow = 0
        cursorCol = 0
        scrollTop = 0
        scrollBottom = rows - 1
        pendingWrap = false
    }

    private func leaveAlternateScreen() {
        guard inAlternateScreen else { return }
        inAlternateScreen = false
        if let saved = mainScreenSnapshot {
            screen = saved.map { resizedLine($0, to: cols) }
            while screen.count < rows { screen.append(TerminalLine(cols: cols)) }
            if screen.count > rows { screen.removeLast(screen.count - rows) }
        }
        mainScreenSnapshot = nil
        cursorRow = min(mainCursorRow, rows - 1)
        cursorCol = min(mainCursorCol, cols - 1)
        style = mainStyle
        scrollTop = 0
        scrollBottom = rows - 1
        pendingWrap = false
    }

    private func applySGR(_ codes: [Int]) {
        var i = 0
        while i < codes.count {
            let code = codes[i]
            switch code {
            case 0: style = .default
            case 1: style.bold = true
            case 2: style.dim = true
            case 3: style.italic = true
            case 4: style.underline = true
            case 7: style.inverse = true
            case 9: style.strikethrough = true
            case 22: style.bold = false; style.dim = false
            case 23: style.italic = false
            case 24: style.underline = false
            case 27: style.inverse = false
            case 29: style.strikethrough = false
            case 30...37: style.fg = .ansi(UInt8(code - 30))
            case 39: style.fg = .defaultFg
            case 40...47: style.bg = .ansi(UInt8(code - 40))
            case 49: style.bg = .defaultBg
            case 90...97: style.fg = .ansi(UInt8(code - 90 + 8))
            case 100...107: style.bg = .ansi(UInt8(code - 100 + 8))
            case 38, 48:
                let isFg = code == 38
                if i + 2 < codes.count && codes[i + 1] == 5 {
                    let color = TerminalColor.indexed(UInt8(clamping: codes[i + 2]))
                    if isFg { style.fg = color } else { style.bg = color }
                    i += 2
                } else if i + 4 < codes.count && codes[i + 1] == 2 {
                    let color = TerminalColor.rgb(
                        UInt8(clamping: codes[i + 2]),
                        UInt8(clamping: codes[i + 3]),
                        UInt8(clamping: codes[i + 4])
                    )
                    if isFg { style.fg = color } else { style.bg = color }
                    i += 4
                }
            default:
                break
            }
            i += 1
        }
    }

    // MARK: - Selection, Search & Display Width

    func text(from start: TerminalGridPos, to end: TerminalGridPos) -> String {
        let a = min(start, end)
        let b = max(start, end)
        var lines: [String] = []
        for r in a.row...b.row {
            guard let rowLine = line(at: r) else { continue }
            let cStart = r == a.row ? max(0, a.col) : 0
            let cEnd = r == b.row ? min(rowLine.cells.count - 1, b.col) : rowLine.cells.count - 1
            guard cStart <= cEnd else { lines.append(""); continue }
            var piece = ""
            for c in cStart...cEnd where rowLine.cells[c].width > 0 {
                piece.append(rowLine.cells[c].scalar)
            }
            if r < b.row && !rowLine.wrapped {
                while piece.last == " " { piece.removeLast() }
            }
            lines.append(piece)
        }
        return lines.joined(separator: "\n")
    }

    func search(_ query: String) -> [TerminalSearchMatch] {
        guard !query.isEmpty else { return [] }
        let lowerQuery = query.lowercased()
        var results: [TerminalSearchMatch] = []
        for r in 0..<totalLineCount {
            guard let rowLine = line(at: r) else { continue }
            let text = rowLine.plainText
            guard !text.isEmpty else { continue }
            let lower = text.lowercased()
            var idx = lower.startIndex
            while let range = lower.range(of: lowerQuery, range: idx..<lower.endIndex) {
                let charOffset = lower.distance(from: lower.startIndex, to: range.lowerBound)
                // Map character offset to display column
                var col = 0
                var seen = 0
                for c in 0..<rowLine.cells.count {
                    if seen == charOffset { col = c; break }
                    if rowLine.cells[c].width > 0 { seen += 1 }
                }
                let matchCols = text[range].reduce(0) { $0 + Self.displayWidth(of: $1) }
                results.append(TerminalSearchMatch(row: r, startCol: col, length: max(1, matchCols)))
                idx = range.upperBound
            }
        }
        return results
    }

    static func displayWidth(of ch: Character) -> Int {
        guard let scalar = ch.unicodeScalars.first else { return 1 }
        let v = scalar.value
        // Wide East Asian & Emoji ranges
        if (0x1100...0x115F).contains(v) ||
            (0x2E80...0xA4CF).contains(v) ||
            (0xAC00...0xD7A3).contains(v) ||
            (0xF900...0xFAFF).contains(v) ||
            (0xFE10...0xFE6F).contains(v) ||
            (0xFF01...0xFF60).contains(v) ||
            (0xFFE0...0xFFE6).contains(v) ||
            (0x1F300...0x1FAFF).contains(v) ||
            (0x20000...0x3FFFD).contains(v) {
            return 2
        }
        return 1
    }
}
