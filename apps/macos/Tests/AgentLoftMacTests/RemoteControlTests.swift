import AppKit
import Foundation
import LoftKit
import Testing
@testable import AgentLoftMac

@Test("TerminalScreenBuffer handles CR in-place progress bars, cursor addressing, erase, and SGR colors")
func terminalScreenBufferCoreRendering() {
    let buf = TerminalScreenBuffer(cols: 40, rows: 6)

    // In-place progress overwrite via \r (must NOT create extra lines!)
    buf.feed("Downloading 10%\rDownloading 50%\rDownloading 100%\r\n")
    #expect(buf.screen[0].plainText == "Downloading 100%")
    #expect(buf.cursorRow == 1)

    // 256-color + TrueColor SGR + Bold
    buf.feed("\u{1B}[1;38;5;196;48;2;10;20;30mERR\u{1B}[0m ok")
    #expect(buf.screen[1].plainText == "ERR ok")
    #expect(buf.screen[1].cells[0].style.bold == true)
    #expect(buf.screen[1].cells[0].style.fg == .indexed(196))
    #expect(buf.screen[1].cells[0].style.bg == .rgb(10, 20, 30))
    #expect(buf.screen[1].cells[4].style == .default)

    // Cursor positioning + Erase to End of Line (CSI H + CSI K)
    buf.feed("\u{1B}[2;5H\u{1B}[KFIXED")
    #expect(buf.screen[1].plainText == "ERR FIXED")
}

@Test("TerminalScreenBuffer supports alternate screen save/restore, OSC titles, bracketed paste, CJK width, and search")
func terminalScreenBufferAdvancedModes() {
    let buf = TerminalScreenBuffer(cols: 20, rows: 4)
    var capturedTitle = ""
    buf.onTitleChange = { capturedTitle = $0 }

    buf.feed("\u{1B}]0;vim main.swift\u{07}")
    #expect(capturedTitle == "vim main.swift")
    #expect(buf.title == "vim main.swift")

    // CJK wide character takes 2 columns
    buf.feed("中文AB\r\n")
    #expect(buf.screen[0].cells[0].scalar == "中")
    #expect(buf.screen[0].cells[0].width == 2)
    #expect(buf.screen[0].cells[1].width == 0)
    #expect(buf.screen[0].cells[4].scalar == "A")

    // Alternate screen (vim/htop) isolates screen and restores main screen on exit
    buf.feed("\u{1B}[?1049h\u{1B}[?2004h")
    #expect(buf.inAlternateScreen == true)
    #expect(buf.bracketedPaste == true)
    buf.feed("INSIDE ALT SCREEN")
    #expect(buf.screen[0].plainText == "INSIDE ALT SCREEN")

    buf.feed("\u{1B}[?1049l\u{1B}[?2004l")
    #expect(buf.inAlternateScreen == false)
    #expect(buf.bracketedPaste == false)
    #expect(buf.screen[0].plainText == "中文AB")

    // Scrollback search
    for i in 1...6 { buf.feed("line-\(i) needle\r\n") }
    #expect(buf.scrollback.count > 0)
    let hits = buf.search("needle")
    #expect(hits.count == 6)
}

@Test("TerminalKeyEncoder encodes arrows, Ctrl combos, Alt meta, and application cursor mode")
func terminalKeyEncoding() {
    #expect(TerminalKeyEncoder.encode(keyCode: 126, characters: nil, charactersIgnoringModifiers: nil, modifiers: [], applicationCursorKeys: false) == "\u{1B}[A")
    #expect(TerminalKeyEncoder.encode(keyCode: 126, characters: nil, charactersIgnoringModifiers: nil, modifiers: [], applicationCursorKeys: true) == "\u{1B}OA")
    #expect(TerminalKeyEncoder.encode(keyCode: 48, characters: "\t", charactersIgnoringModifiers: "\t", modifiers: [.shift], applicationCursorKeys: false) == "\u{1B}[Z")
    #expect(TerminalKeyEncoder.encode(keyCode: 8, characters: "\u{03}", charactersIgnoringModifiers: "c", modifiers: [.control], applicationCursorKeys: false) == "\u{03}")
    #expect(TerminalKeyEncoder.encode(keyCode: 11, characters: "b", charactersIgnoringModifiers: "b", modifiers: [.option], applicationCursorKeys: false) == "\u{1B}b")
    #expect(TerminalKeyEncoder.encode(keyCode: 8, characters: "c", charactersIgnoringModifiers: "c", modifiers: [.command], applicationCursorKeys: false) == nil)
}

@Test("DesktopKeyMapper maps arrows, function keys, Unicode, and modifier diffs accurately")
func desktopKeyMapperAccuracy() {
    #expect(DesktopKeyMapper.keysym(keyCode: 36, characters: "\r", charactersIgnoringModifiers: "\r") == 0xFF0D)
    #expect(DesktopKeyMapper.keysym(keyCode: 122, characters: nil, charactersIgnoringModifiers: nil) == 0xFFBE)
    #expect(DesktopKeyMapper.keysym(keyCode: 117, characters: nil, charactersIgnoringModifiers: nil) == 0xFFFF)
    #expect(DesktopKeyMapper.keysym(keyCode: 0, characters: "a", charactersIgnoringModifiers: "a") == 0x0061)
    #expect(DesktopKeyMapper.keysym(keyCode: 8, characters: "\u{03}", charactersIgnoringModifiers: "c") == 0x0063)
    let cjkSym = DesktopKeyMapper.keysym(keyCode: 0, characters: "中", charactersIgnoringModifiers: "中")
    #expect(cjkSym == UInt32(0x0100_4E2D))

    let pressed = DesktopKeyMapper.modifierDiff(previous: [], current: [.command, .shift])
    #expect(pressed.count == 2)
    #expect(pressed.contains { $0.keysym == DesktopKeyMapper.superL && $0.down == true })
    #expect(pressed.contains { $0.keysym == DesktopKeyMapper.shiftL && $0.down == true })

    let released = DesktopKeyMapper.modifierDiff(previous: [.command, .shift], current: [.shift])
    #expect(released.count == 1)
    #expect(released[0].keysym == DesktopKeyMapper.superL && released[0].down == false)
}

@Test("DesktopH264Decoder extracts 3-byte and 4-byte Annex-B NAL units cleanly")
func desktopH264AnnexBParsing() {
    var stream = Data()
    stream.append(contentsOf: [0x00, 0x00, 0x00, 0x01, 0x67, 0x64, 0x00, 0x1F]) // SPS (4-byte start code)
    stream.append(contentsOf: [0x00, 0x00, 0x01, 0x68, 0xEE, 0x3C])             // PPS (3-byte start code)
    stream.append(contentsOf: [0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84])       // IDR slice

    let nals = DesktopH264Decoder.extractNALUnits(from: stream)
    #expect(nals.count == 3)
    #expect(nals[0] == Data([0x67, 0x64, 0x00, 0x1F]))
    #expect(nals[1] == Data([0x68, 0xEE, 0x3C]))
    #expect(nals[2] == Data([0x65, 0x88, 0x84]))

    // Verify Tight compact length decoder across 1, 2, and 3 byte forms
    #expect(LoftDesktopClient.decodeTightCompactLength(from: [0x42])?.length == 0x42)
    #expect(LoftDesktopClient.decodeTightCompactLength(from: [0x80, 0x01])?.length == 128)
    #expect(LoftDesktopClient.decodeTightCompactLength(from: [0x80, 0x80, 0x01])?.length == 16384)
}
