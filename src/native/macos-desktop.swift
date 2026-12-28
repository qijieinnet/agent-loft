// macOS 原生远程桌面采集与控制辅助程序（ScreenCaptureKit + VideoToolbox + CGEvent）。
// 绕过 macOS 自带 screensharingd 对第三方 VNC 约 1 FPS 的 5K Raw 瓶颈：
//   - ScreenCaptureKit：由 WindowServer/GPU 直接缩放到目标分辨率并按变化推送（30–60 FPS，静止 0 CPU）；
//   - VideoToolbox：Apple Silicon 硬件 H.264 编码（无 B 帧，每帧 1–3ms，2–6 Mbps）；
//   - CoreImage/Metal：纯 HTTP 浏览器不支持 WebCodecs 时回退为 GPU 缩放 + 硬件 JPEG；
//   - CGEvent + NSPasteboard：原生键鼠、拖拽、双击、滚轮与剪贴板同步。
//
// 协议：
//   stdout（二进制帧）：[type:u8][flags:u8][meta:u16be][length:u32be][payload...]
//     type 1 = READY (JSON)
//     type 2 = H264_FRAME (payload 前 4 字节为 captureMs:u16be + encodeMs:u16be，后接 Annex-B NAL)
//     type 3 = JPEG_FRAME (payload 前 4 字节为 captureMs:u16be + encodeMs:u16be，后接 JPEG)
//     type 4 = CLIPBOARD (UTF-8)
//     type 6 = ERROR (UTF-8)
//   stdin（每行一个 JSON）：
//     {"t":"ptr","x":123,"y":456,"mask":1}
//     {"t":"key","sym":97,"down":true}
//     {"t":"clip","text":"..."}
//     {"t":"idr"}
//     {"t":"stop"}
import AppKit
import ApplicationServices
import Carbon.HIToolbox
import CoreGraphics
import CoreImage
import CoreMedia
import CoreVideo
import Foundation
import ScreenCaptureKit
import VideoToolbox

// MARK: - Frame Writer (thread-safe stdout binary framing)

private let writeQueue = DispatchQueue(label: "agent-loft.desktop.write")
private let stdoutFd = FileHandle.standardOutput.fileDescriptor

private func writeAll(_ data: Data) {
    data.withUnsafeBytes { raw in
        guard let base = raw.baseAddress else { return }
        var sent = 0
        while sent < data.count {
            let n = Darwin.write(stdoutFd, base.advanced(by: sent), data.count - sent)
            if n <= 0 {
                if errno == EINTR { continue }
                exit(0)
            }
            sent += n
        }
    }
}

private func sendPacket(type: UInt8, flags: UInt8 = 0, meta: UInt16 = 0, payload: Data) {
    writeQueue.async {
        var header = Data(count: 8)
        header[0] = type
        header[1] = flags
        header[2] = UInt8((meta >> 8) & 0xff)
        header[3] = UInt8(meta & 0xff)
        let len = UInt32(payload.count)
        header[4] = UInt8((len >> 24) & 0xff)
        header[5] = UInt8((len >> 16) & 0xff)
        header[6] = UInt8((len >> 8) & 0xff)
        header[7] = UInt8(len & 0xff)
        writeAll(header)
        if !payload.isEmpty {
            writeAll(payload)
        }
    }
}

private func sendPacketSync(type: UInt8, flags: UInt8 = 0, meta: UInt16 = 0, payload: Data) {
    writeQueue.sync {
        var header = Data(count: 8)
        header[0] = type
        header[1] = flags
        header[2] = UInt8((meta >> 8) & 0xff)
        header[3] = UInt8(meta & 0xff)
        let len = UInt32(payload.count)
        header[4] = UInt8((len >> 24) & 0xff)
        header[5] = UInt8((len >> 16) & 0xff)
        header[6] = UInt8((len >> 8) & 0xff)
        header[7] = UInt8(len & 0xff)
        writeAll(header)
        if !payload.isEmpty {
            writeAll(payload)
        }
    }
}

private func sendError(_ message: String) {
    sendPacketSync(type: 6, payload: Data(message.utf8))
}

private func logErr(_ message: String) {
    FileHandle.standardError.write(Data("[macos-desktop] \(message)\n".utf8))
}

// MARK: - Display Enumeration (Quartz coordinates, sorted left-to-right)

struct DisplayInfo: Codable {
    let id: UInt32
    let name: String
    let x: Double
    let y: Double
    let w: Double
    let h: Double
    let pxW: Int
    let pxH: Int
    let scale: Double
    let primary: Bool
}

struct CheckResult: Codable {
    let screenRecording: Bool
    let accessibility: Bool
    let screens: [DisplayInfo]
}

private func listDisplays() -> [DisplayInfo] {
    let mainId = CGMainDisplayID()
    var list: [DisplayInfo] = []
    for screen in NSScreen.screens {
        guard let num = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber else { continue }
        let did = CGDirectDisplayID(num.uint32Value)
        let bounds = CGDisplayBounds(did)
        let scale = Double(screen.backingScaleFactor)
        let pxW = Int(round(bounds.width * scale))
        let pxH = Int(round(bounds.height * scale))
        list.append(DisplayInfo(
            id: did,
            name: screen.localizedName,
            x: bounds.origin.x,
            y: bounds.origin.y,
            w: bounds.size.width,
            h: bounds.size.height,
            pxW: pxW,
            pxH: pxH,
            scale: scale,
            primary: did == mainId
        ))
    }
    list.sort { a, b in
        if a.x != b.x { return a.x < b.x }
        return a.y < b.y
    }
    return list
}

private func printCheckJson(requestPermissions: Bool) {
    if requestPermissions {
        _ = CGRequestScreenCaptureAccess()
        let opts = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
        _ = AXIsProcessTrustedWithOptions(opts)
    }
    let res = CheckResult(
        screenRecording: CGPreflightScreenCaptureAccess(),
        accessibility: AXIsProcessTrusted(),
        screens: listDisplays()
    )
    let enc = JSONEncoder()
    if let data = try? enc.encode(res), let str = String(data: data, encoding: .utf8) {
        print(str)
    }
}

// MARK: - Input Injection (CGEvent + NSPasteboard)

private final class InputController {
    private let lock = NSLock()
    private var prevMask: UInt32 = 0
    private var lastClickTime: Double = 0
    private var lastClickPos: CGPoint = .zero
    private var clickCount: Int64 = 0
    private var activeMods: CGEventFlags = []

    // Display mapping
    private var dispOriginX: Double = 0
    private var dispOriginY: Double = 0
    private var dispWidth: Double = 1
    private var dispHeight: Double = 1
    private var outWidth: Double = 1
    private var outHeight: Double = 1

    // Clipboard tracking
    private var lastPasteboardCount: Int = NSPasteboard.general.changeCount
    private var clipboardTimer: DispatchSourceTimer?

    func setGeometry(originX: Double, originY: Double, dispW: Double, dispH: Double, outW: Int, outH: Int) {
        lock.lock()
        dispOriginX = originX
        dispOriginY = originY
        dispWidth = max(1, dispW)
        dispHeight = max(1, dispH)
        outWidth = max(1, Double(outW))
        outHeight = max(1, Double(outH))
        lock.unlock()
    }

    func startClipboardWatcher() {
        let timer = DispatchSource.makeTimerSource(queue: DispatchQueue.global(qos: .utility))
        timer.schedule(deadline: .now() + .milliseconds(500), repeating: .milliseconds(500))
        timer.setEventHandler { [weak self] in
            guard let self = self else { return }
            let count = NSPasteboard.general.changeCount
            self.lock.lock()
            let changed = count != self.lastPasteboardCount
            if changed { self.lastPasteboardCount = count }
            self.lock.unlock()
            if changed, let text = NSPasteboard.general.string(forType: .string), !text.isEmpty {
                let bytes = Data(text.utf8.prefix(256 * 1024))
                sendPacket(type: 4, payload: bytes)
            }
        }
        timer.resume()
        clipboardTimer = timer
    }

    func stopClipboardWatcher() {
        clipboardTimer?.cancel()
        clipboardTimer = nil
    }

    func setClipboard(_ text: String) {
        let pb = NSPasteboard.general
        pb.clearContents()
        pb.setString(text, forType: .string)
        lock.lock()
        lastPasteboardCount = pb.changeCount
        lock.unlock()
    }

    func handlePointer(x: Double, y: Double, mask: UInt32) {
        lock.lock()
        let pt = CGPoint(
            x: dispOriginX + ((x + 0.5) / outWidth) * dispWidth,
            y: dispOriginY + ((y + 0.5) / outHeight) * dispHeight
        )
        let prev = prevMask
        prevMask = mask
        let mods = activeMods
        lock.unlock()

        // Scroll wheel (bits 3=up, 4=down, 5=left, 6=right)
        let wheelBits: UInt32 = 8 | 16 | 32 | 64
        let wheelDown = mask & wheelBits & ~prev
        if wheelDown != 0 {
            var dy: Int32 = 0
            var dx: Int32 = 0
            if (wheelDown & 8) != 0 { dy += 3 }
            if (wheelDown & 16) != 0 { dy -= 3 }
            if (wheelDown & 32) != 0 { dx += 3 }
            if (wheelDown & 64) != 0 { dx -= 3 }
            if let ev = CGEvent(scrollWheelEvent2Source: nil, units: .line, wheelCount: 2, wheel1: dy, wheel2: dx, wheel3: 0) {
                ev.flags = mods
                ev.post(tap: .cghidEventTap)
            }
        }

        let buttonChanges = (mask ^ prev) & 0x07
        let leftNow = (mask & 1) != 0
        let midNow = (mask & 2) != 0
        let rightNow = (mask & 4) != 0

        if (buttonChanges & 1) != 0 {
            let now = CFAbsoluteTimeGetCurrent()
            if leftNow {
                let dist = hypot(pt.x - lastClickPos.x, pt.y - lastClickPos.y)
                if now - lastClickTime <= NSEvent.doubleClickInterval && dist <= 6.0 {
                    clickCount = min(clickCount + 1, 3)
                } else {
                    clickCount = 1
                }
                lastClickTime = now
                lastClickPos = pt
            }
            if let ev = CGEvent(mouseEventSource: nil, mouseType: leftNow ? .leftMouseDown : .leftMouseUp, mouseCursorPosition: pt, mouseButton: .left) {
                ev.setIntegerValueField(.mouseEventClickState, value: max(1, clickCount))
                ev.flags = mods
                ev.post(tap: .cghidEventTap)
            }
        }
        if (buttonChanges & 4) != 0 {
            if let ev = CGEvent(mouseEventSource: nil, mouseType: rightNow ? .rightMouseDown : .rightMouseUp, mouseCursorPosition: pt, mouseButton: .right) {
                ev.flags = mods
                ev.post(tap: .cghidEventTap)
            }
        }
        if (buttonChanges & 2) != 0 {
            if let ev = CGEvent(mouseEventSource: nil, mouseType: midNow ? .otherMouseDown : .otherMouseUp, mouseCursorPosition: pt, mouseButton: .center) {
                ev.flags = mods
                ev.post(tap: .cghidEventTap)
            }
        }

        if buttonChanges == 0 && wheelDown == 0 {
            let moveType: CGEventType
            let btn: CGMouseButton
            if leftNow {
                moveType = .leftMouseDragged; btn = .left
            } else if rightNow {
                moveType = .rightMouseDragged; btn = .right
            } else if midNow {
                moveType = .otherMouseDragged; btn = .center
            } else {
                moveType = .mouseMoved; btn = .left
            }
            if let ev = CGEvent(mouseEventSource: nil, mouseType: moveType, mouseCursorPosition: pt, mouseButton: btn) {
                ev.flags = mods
                ev.post(tap: .cghidEventTap)
            }
        }
    }

    func handleKey(sym: UInt32, down: Bool) {
        // Modifier keys
        if let modFlag = modifierFlag(for: sym) {
            lock.lock()
            if down { activeMods.insert(modFlag) } else { activeMods.remove(modFlag) }
            let mods = activeMods
            lock.unlock()
            if let kc = keyCode(for: sym), let ev = CGEvent(keyboardEventSource: nil, virtualKey: kc, keyDown: down) {
                ev.flags = mods
                ev.post(tap: .cghidEventTap)
            }
            return
        }

        lock.lock()
        let mods = activeMods
        lock.unlock()

        if let (kc, needsShift) = mappedKey(for: sym) {
            if let ev = CGEvent(keyboardEventSource: nil, virtualKey: kc, keyDown: down) {
                var f = mods
                if needsShift { f.insert(.maskShift) }
                ev.flags = f
                ev.post(tap: .cghidEventTap)
            }
            return
        }

        // Unicode character (X11 0x01000000 | codepoint or Latin-1)
        var scalarVal: UInt32? = nil
        if (sym & 0xff000000) == 0x01000000 {
            scalarVal = sym & 0x00ffffff
        } else if sym >= 0x20 && sym <= 0xff {
            scalarVal = sym
        }
        if let sv = scalarVal, let scalar = UnicodeScalar(sv) {
            let str = String(scalar)
            let utf16 = Array(str.utf16)
            if let ev = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: down) {
                ev.flags = mods
                ev.keyboardSetUnicodeString(stringLength: utf16.count, unicodeString: utf16)
                ev.post(tap: .cghidEventTap)
            }
        }
    }

    private func modifierFlag(for sym: UInt32) -> CGEventFlags? {
        switch sym {
        case 0xffe1, 0xffe2: return .maskShift
        case 0xffe3, 0xffe4: return .maskControl
        case 0xffe9, 0xffea, 0xff7e: return .maskAlternate
        case 0xffeb, 0xffec, 0xffe7, 0xffe8: return .maskCommand
        case 0xffe5: return .maskAlphaShift
        default: return nil
        }
    }

    private func keyCode(for sym: UInt32) -> CGKeyCode? {
        switch sym {
        case 0xffe1: return CGKeyCode(kVK_Shift)
        case 0xffe2: return CGKeyCode(kVK_RightShift)
        case 0xffe3: return CGKeyCode(kVK_Control)
        case 0xffe4: return CGKeyCode(kVK_RightControl)
        case 0xffe9: return CGKeyCode(kVK_Option)
        case 0xffea, 0xff7e: return CGKeyCode(kVK_RightOption)
        case 0xffeb, 0xffe7: return CGKeyCode(kVK_Command)
        case 0xffec, 0xffe8: return CGKeyCode(kVK_RightCommand)
        case 0xffe5: return CGKeyCode(kVK_CapsLock)
        default: return nil
        }
    }

    private func mappedKey(for sym: UInt32) -> (CGKeyCode, Bool)? {
        switch sym {
        // Special keys
        case 0xff08: return (CGKeyCode(kVK_Delete), false)
        case 0xff09: return (CGKeyCode(kVK_Tab), false)
        case 0xff0d, 0xff8d: return (CGKeyCode(kVK_Return), false)
        case 0xff1b: return (CGKeyCode(kVK_Escape), false)
        case 0xffff: return (CGKeyCode(kVK_ForwardDelete), false)
        case 0xff50: return (CGKeyCode(kVK_Home), false)
        case 0xff51: return (CGKeyCode(kVK_LeftArrow), false)
        case 0xff52: return (CGKeyCode(kVK_UpArrow), false)
        case 0xff53: return (CGKeyCode(kVK_RightArrow), false)
        case 0xff54: return (CGKeyCode(kVK_DownArrow), false)
        case 0xff55: return (CGKeyCode(kVK_PageUp), false)
        case 0xff56: return (CGKeyCode(kVK_PageDown), false)
        case 0xff57: return (CGKeyCode(kVK_End), false)
        case 0xffbe: return (CGKeyCode(kVK_F1), false)
        case 0xffbf: return (CGKeyCode(kVK_F2), false)
        case 0xffc0: return (CGKeyCode(kVK_F3), false)
        case 0xffc1: return (CGKeyCode(kVK_F4), false)
        case 0xffc2: return (CGKeyCode(kVK_F5), false)
        case 0xffc3: return (CGKeyCode(kVK_F6), false)
        case 0xffc4: return (CGKeyCode(kVK_F7), false)
        case 0xffc5: return (CGKeyCode(kVK_F8), false)
        case 0xffc6: return (CGKeyCode(kVK_F9), false)
        case 0xffc7: return (CGKeyCode(kVK_F10), false)
        case 0xffc8: return (CGKeyCode(kVK_F11), false)
        case 0xffc9: return (CGKeyCode(kVK_F12), false)
        case 0x0020: return (CGKeyCode(kVK_Space), false)
        // Lowercase letters
        case 0x61: return (CGKeyCode(kVK_ANSI_A), false)
        case 0x62: return (CGKeyCode(kVK_ANSI_B), false)
        case 0x63: return (CGKeyCode(kVK_ANSI_C), false)
        case 0x64: return (CGKeyCode(kVK_ANSI_D), false)
        case 0x65: return (CGKeyCode(kVK_ANSI_E), false)
        case 0x66: return (CGKeyCode(kVK_ANSI_F), false)
        case 0x67: return (CGKeyCode(kVK_ANSI_G), false)
        case 0x68: return (CGKeyCode(kVK_ANSI_H), false)
        case 0x69: return (CGKeyCode(kVK_ANSI_I), false)
        case 0x6a: return (CGKeyCode(kVK_ANSI_J), false)
        case 0x6b: return (CGKeyCode(kVK_ANSI_K), false)
        case 0x6c: return (CGKeyCode(kVK_ANSI_L), false)
        case 0x6d: return (CGKeyCode(kVK_ANSI_M), false)
        case 0x6e: return (CGKeyCode(kVK_ANSI_N), false)
        case 0x6f: return (CGKeyCode(kVK_ANSI_O), false)
        case 0x70: return (CGKeyCode(kVK_ANSI_P), false)
        case 0x71: return (CGKeyCode(kVK_ANSI_Q), false)
        case 0x72: return (CGKeyCode(kVK_ANSI_R), false)
        case 0x73: return (CGKeyCode(kVK_ANSI_S), false)
        case 0x74: return (CGKeyCode(kVK_ANSI_T), false)
        case 0x75: return (CGKeyCode(kVK_ANSI_U), false)
        case 0x76: return (CGKeyCode(kVK_ANSI_V), false)
        case 0x77: return (CGKeyCode(kVK_ANSI_W), false)
        case 0x78: return (CGKeyCode(kVK_ANSI_X), false)
        case 0x79: return (CGKeyCode(kVK_ANSI_Y), false)
        case 0x7a: return (CGKeyCode(kVK_ANSI_Z), false)
        // Uppercase letters
        case 0x41: return (CGKeyCode(kVK_ANSI_A), true)
        case 0x42: return (CGKeyCode(kVK_ANSI_B), true)
        case 0x43: return (CGKeyCode(kVK_ANSI_C), true)
        case 0x44: return (CGKeyCode(kVK_ANSI_D), true)
        case 0x45: return (CGKeyCode(kVK_ANSI_E), true)
        case 0x46: return (CGKeyCode(kVK_ANSI_F), true)
        case 0x47: return (CGKeyCode(kVK_ANSI_G), true)
        case 0x48: return (CGKeyCode(kVK_ANSI_H), true)
        case 0x49: return (CGKeyCode(kVK_ANSI_I), true)
        case 0x4a: return (CGKeyCode(kVK_ANSI_J), true)
        case 0x4b: return (CGKeyCode(kVK_ANSI_K), true)
        case 0x4c: return (CGKeyCode(kVK_ANSI_L), true)
        case 0x4d: return (CGKeyCode(kVK_ANSI_M), true)
        case 0x4e: return (CGKeyCode(kVK_ANSI_N), true)
        case 0x4f: return (CGKeyCode(kVK_ANSI_O), true)
        case 0x50: return (CGKeyCode(kVK_ANSI_P), true)
        case 0x51: return (CGKeyCode(kVK_ANSI_Q), true)
        case 0x52: return (CGKeyCode(kVK_ANSI_R), true)
        case 0x53: return (CGKeyCode(kVK_ANSI_S), true)
        case 0x54: return (CGKeyCode(kVK_ANSI_T), true)
        case 0x55: return (CGKeyCode(kVK_ANSI_U), true)
        case 0x56: return (CGKeyCode(kVK_ANSI_V), true)
        case 0x57: return (CGKeyCode(kVK_ANSI_W), true)
        case 0x58: return (CGKeyCode(kVK_ANSI_X), true)
        case 0x59: return (CGKeyCode(kVK_ANSI_Y), true)
        case 0x5a: return (CGKeyCode(kVK_ANSI_Z), true)
        // Digits & shifted symbols
        case 0x30: return (CGKeyCode(kVK_ANSI_0), false)
        case 0x31: return (CGKeyCode(kVK_ANSI_1), false)
        case 0x32: return (CGKeyCode(kVK_ANSI_2), false)
        case 0x33: return (CGKeyCode(kVK_ANSI_3), false)
        case 0x34: return (CGKeyCode(kVK_ANSI_4), false)
        case 0x35: return (CGKeyCode(kVK_ANSI_5), false)
        case 0x36: return (CGKeyCode(kVK_ANSI_6), false)
        case 0x37: return (CGKeyCode(kVK_ANSI_7), false)
        case 0x38: return (CGKeyCode(kVK_ANSI_8), false)
        case 0x39: return (CGKeyCode(kVK_ANSI_9), false)
        case 0x29: return (CGKeyCode(kVK_ANSI_0), true) // )
        case 0x21: return (CGKeyCode(kVK_ANSI_1), true) // !
        case 0x40: return (CGKeyCode(kVK_ANSI_2), true) // @
        case 0x23: return (CGKeyCode(kVK_ANSI_3), true) // #
        case 0x24: return (CGKeyCode(kVK_ANSI_4), true) // $
        case 0x25: return (CGKeyCode(kVK_ANSI_5), true) // %
        case 0x5e: return (CGKeyCode(kVK_ANSI_6), true) // ^
        case 0x26: return (CGKeyCode(kVK_ANSI_7), true) // &
        case 0x2a: return (CGKeyCode(kVK_ANSI_8), true) // *
        case 0x28: return (CGKeyCode(kVK_ANSI_9), true) // (
        // Punctuation
        case 0x2d: return (CGKeyCode(kVK_ANSI_Minus), false)
        case 0x5f: return (CGKeyCode(kVK_ANSI_Minus), true)
        case 0x3d: return (CGKeyCode(kVK_ANSI_Equal), false)
        case 0x2b: return (CGKeyCode(kVK_ANSI_Equal), true)
        case 0x5b: return (CGKeyCode(kVK_ANSI_LeftBracket), false)
        case 0x7b: return (CGKeyCode(kVK_ANSI_LeftBracket), true)
        case 0x5d: return (CGKeyCode(kVK_ANSI_RightBracket), false)
        case 0x7d: return (CGKeyCode(kVK_ANSI_RightBracket), true)
        case 0x5c: return (CGKeyCode(kVK_ANSI_Backslash), false)
        case 0x7c: return (CGKeyCode(kVK_ANSI_Backslash), true)
        case 0x3b: return (CGKeyCode(kVK_ANSI_Semicolon), false)
        case 0x3a: return (CGKeyCode(kVK_ANSI_Semicolon), true)
        case 0x27: return (CGKeyCode(kVK_ANSI_Quote), false)
        case 0x22: return (CGKeyCode(kVK_ANSI_Quote), true)
        case 0x60: return (CGKeyCode(kVK_ANSI_Grave), false)
        case 0x7e: return (CGKeyCode(kVK_ANSI_Grave), true)
        case 0x2c: return (CGKeyCode(kVK_ANSI_Comma), false)
        case 0x3c: return (CGKeyCode(kVK_ANSI_Comma), true)
        case 0x2e: return (CGKeyCode(kVK_ANSI_Period), false)
        case 0x3e: return (CGKeyCode(kVK_ANSI_Period), true)
        case 0x2f: return (CGKeyCode(kVK_ANSI_Slash), false)
        case 0x3f: return (CGKeyCode(kVK_ANSI_Slash), true)
        default: return nil
        }
    }
}

// MARK: - VideoToolbox H.264 Encoder

private final class H264Encoder {
    private var session: VTCompressionSession?
    private let lock = NSLock()
    private var forceNextIdr = true
    private var frameIndex: Int64 = 0
    private let fps: Int

    init?(width: Int, height: Int, fps: Int, bitrate: Int) {
        self.fps = max(1, fps)
        var s: VTCompressionSession?
        let spec: [String: Any] = [
            kVTVideoEncoderSpecification_EnableHardwareAcceleratedVideoEncoder as String: true,
        ]
        let status = VTCompressionSessionCreate(
            allocator: kCFAllocatorDefault,
            width: Int32(width),
            height: Int32(height),
            codecType: kCMVideoCodecType_H264,
            encoderSpecification: spec as CFDictionary,
            imageBufferAttributes: nil,
            compressedDataAllocator: nil,
            outputCallback: nil,
            refcon: nil,
            compressionSessionOut: &s
        )
        guard status == noErr, let sess = s else {
            logErr("VTCompressionSessionCreate failed: \(status)")
            return nil
        }
        session = sess

        VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_RealTime, value: kCFBooleanTrue)
        VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_AllowFrameReordering, value: kCFBooleanFalse)
        VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_ProfileLevel, value: kVTProfileLevel_H264_Main_AutoLevel)
        VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_H264EntropyMode, value: kVTH264EntropyMode_CABAC)
        VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_ExpectedFrameRate, value: NSNumber(value: self.fps))
        VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_MaxKeyFrameInterval, value: NSNumber(value: self.fps * 3))
        VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration, value: NSNumber(value: 3.0))
        VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_AverageBitRate, value: NSNumber(value: bitrate))
        let byteLimit = max(128 * 1024, (bitrate / 8) * 3 / 2)
        VTSessionSetProperty(sess, key: kVTCompressionPropertyKey_DataRateLimits, value: [NSNumber(value: byteLimit), NSNumber(value: 1.0)] as CFArray)
        VTCompressionSessionPrepareToEncodeFrames(sess)
    }

    func requestIdr() {
        lock.lock()
        forceNextIdr = true
        lock.unlock()
    }

    func encode(pixelBuffer: CVPixelBuffer, captureMs: UInt16) {
        guard let sess = session else { return }
        lock.lock()
        let isForced = forceNextIdr
        forceNextIdr = false
        let idx = frameIndex
        frameIndex += 1
        lock.unlock()

        let startNs = DispatchTime.now().uptimeNanoseconds
        let pts = CMTime(value: idx, timescale: CMTimeScale(fps))
        let duration = CMTime(value: 1, timescale: CMTimeScale(fps))
        var frameProps: CFDictionary? = nil
        if isForced {
            frameProps = [kVTEncodeFrameOptionKey_ForceKeyFrame: kCFBooleanTrue] as CFDictionary
        }

        let status = VTCompressionSessionEncodeFrame(
            sess,
            imageBuffer: pixelBuffer,
            presentationTimeStamp: pts,
            duration: duration,
            frameProperties: frameProps,
            infoFlagsOut: nil
        ) { status, _, sampleBuffer in
            guard status == noErr, let sb = sampleBuffer, CMSampleBufferDataIsReady(sb) else { return }
            let encMs = UInt16(min(65535, (DispatchTime.now().uptimeNanoseconds - startNs) / 1_000_000))
            Self.emitSampleBuffer(sb, captureMs: captureMs, encodeMs: encMs)
        }
        if status != noErr {
            logErr("VTCompressionSessionEncodeFrame error: \(status)")
        }
    }

    private static func emitSampleBuffer(_ sb: CMSampleBuffer, captureMs: UInt16, encodeMs: UInt16) {
        var isKey = true
        if let arr = CMSampleBufferGetSampleAttachmentsArray(sb, createIfNecessary: false) as? [[CFString: Any]],
           let first = arr.first,
           let notSync = first[kCMSampleAttachmentKey_NotSync] as? Bool,
           notSync {
            isKey = false
        }

        var out = Data(capacity: 65536)
        // Header inside payload: captureMs (u16be) + encodeMs (u16be)
        out.append(UInt8((captureMs >> 8) & 0xff))
        out.append(UInt8(captureMs & 0xff))
        out.append(UInt8((encodeMs >> 8) & 0xff))
        out.append(UInt8(encodeMs & 0xff))

        let startCode: [UInt8] = [0x00, 0x00, 0x00, 0x01]

        // Prepend SPS + PPS on keyframes so WebCodecs H264Decoder can configure immediately
        if isKey, let fmt = CMSampleBufferGetFormatDescription(sb) {
            var psCount = 0
            CMVideoFormatDescriptionGetH264ParameterSetAtIndex(fmt, parameterSetIndex: 0, parameterSetPointerOut: nil, parameterSetSizeOut: nil, parameterSetCountOut: &psCount, nalUnitHeaderLengthOut: nil)
            for i in 0..<psCount {
                var ptr: UnsafePointer<UInt8>?
                var len = 0
                if CMVideoFormatDescriptionGetH264ParameterSetAtIndex(fmt, parameterSetIndex: i, parameterSetPointerOut: &ptr, parameterSetSizeOut: &len, parameterSetCountOut: nil, nalUnitHeaderLengthOut: nil) == noErr,
                   let p = ptr, len > 0 {
                    out.append(contentsOf: startCode)
                    out.append(p, count: len)
                }
            }
        }

        guard let block = CMSampleBufferGetDataBuffer(sb) else { return }
        var totalLen = 0
        var dataPtr: UnsafeMutablePointer<Int8>?
        guard CMBlockBufferGetDataPointer(block, atOffset: 0, lengthAtOffsetOut: nil, totalLengthOut: &totalLen, dataPointerOut: &dataPtr) == kCMBlockBufferNoErr,
              let base = dataPtr else { return }

        var offset = 0
        while offset + 4 <= totalLen {
            let b0 = UInt32(UInt8(bitPattern: base[offset]))
            let b1 = UInt32(UInt8(bitPattern: base[offset + 1]))
            let b2 = UInt32(UInt8(bitPattern: base[offset + 2]))
            let b3 = UInt32(UInt8(bitPattern: base[offset + 3]))
            let nalLen = Int((b0 << 24) | (b1 << 16) | (b2 << 8) | b3)
            offset += 4
            if nalLen <= 0 || offset + nalLen > totalLen { break }
            let nalHeader = UInt8(bitPattern: base[offset])
            let nalType = nalHeader & 0x1f
            // Filter out AUD (9) and Filler (12) so noVNC H264Parser stays clean
            if nalType != 9 && nalType != 12 {
                out.append(contentsOf: startCode)
                base.advanced(by: offset).withMemoryRebound(to: UInt8.self, capacity: nalLen) { u8 in
                    out.append(u8, count: nalLen)
                }
            }
            offset += nalLen
        }

        if out.count > 4 {
            sendPacket(type: 2, flags: isKey ? 1 : 0, payload: out)
        }
    }

    func close() {
        if let sess = session {
            VTCompressionSessionInvalidate(sess)
            session = nil
        }
    }
}

// MARK: - Metal JPEG Encoder (Fallback for plain HTTP browsers without WebCodecs)

private final class JpegEncoder {
    private let ciContext = CIContext(options: [.useSoftwareRenderer: false])
    private let colorSpace = CGColorSpaceCreateDeviceRGB()
    private let quality: Double

    init(quality: Int) {
        self.quality = max(0.1, min(1.0, Double(quality) / 100.0))
    }

    func encode(pixelBuffer: CVPixelBuffer, captureMs: UInt16) {
        let startNs = DispatchTime.now().uptimeNanoseconds
        let ciImage = CIImage(cvPixelBuffer: pixelBuffer)
        let opts: [CIImageRepresentationOption: Any] = [
            kCGImageDestinationLossyCompressionQuality as CIImageRepresentationOption: quality,
        ]
        guard let jpeg = ciContext.jpegRepresentation(of: ciImage, colorSpace: colorSpace, options: opts) else { return }
        let encMs = UInt16(min(65535, (DispatchTime.now().uptimeNanoseconds - startNs) / 1_000_000))
        var out = Data(capacity: 4 + jpeg.count)
        out.append(UInt8((captureMs >> 8) & 0xff))
        out.append(UInt8(captureMs & 0xff))
        out.append(UInt8((encMs >> 8) & 0xff))
        out.append(UInt8(encMs & 0xff))
        out.append(jpeg)
        sendPacket(type: 3, flags: 1, payload: out)
    }
}

// MARK: - ScreenCaptureKit Streamer

@available(macOS 12.3, *)
private final class DesktopStreamer: NSObject, SCStreamOutput, SCStreamDelegate {
    private let codec: String
    private let edge: Int
    private let fps: Int
    private let bitrate: Int
    private let jpegQuality: Int
    private let screenIndex: Int
    private let input: InputController

    private var stream: SCStream?
    private var h264: H264Encoder?
    private var jpeg: JpegEncoder?
    private let frameQueue = DispatchQueue(label: "agent-loft.desktop.capture", qos: .userInteractive)
    private let stateLock = NSLock()
    private var lastPixelBuffer: CVPixelBuffer?
    private var lastFrameNs: UInt64 = 0

    init(codec: String, edge: Int, fps: Int, bitrate: Int, jpegQuality: Int, screenIndex: Int, input: InputController) {
        self.codec = codec
        self.edge = edge
        self.fps = fps
        self.bitrate = bitrate
        self.jpegQuality = jpegQuality
        self.screenIndex = screenIndex
        self.input = input
    }

    func start() async throws {
        guard CGPreflightScreenCaptureAccess() else {
            throw NSError(domain: "Desktop", code: 1, userInfo: [
                NSLocalizedDescriptionKey: "未授予「屏幕录制」权限：请在 系统设置 → 隐私与安全性 → 屏幕与系统音频录制 中勾选运行 Agent Loft 的应用，授权后重启生效（或切回 VNC 模式）"
            ])
        }

        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
        guard !content.displays.isEmpty else {
            throw NSError(domain: "Desktop", code: 2, userInfo: [NSLocalizedDescriptionKey: "找不到可用的显示器"])
        }

        let systemScreens = listDisplays()
        let byId = Dictionary(uniqueKeysWithValues: systemScreens.map { ($0.id, $0) })
        let sortedDisplays = content.displays.sorted { a, b in
            if a.frame.origin.x != b.frame.origin.x { return a.frame.origin.x < b.frame.origin.x }
            return a.frame.origin.y < b.frame.origin.y
        }

        let chosen: SCDisplay
        if screenIndex > 0 && screenIndex <= sortedDisplays.count {
            chosen = sortedDisplays[screenIndex - 1]
        } else if let primary = sortedDisplays.first(where: { $0.displayID == CGMainDisplayID() }) {
            chosen = primary
        } else {
            chosen = sortedDisplays[0]
        }

        let info = byId[chosen.displayID]
        let scale = info?.scale ?? 2.0
        let pxW = info?.pxW ?? Int(round(chosen.frame.width * scale))
        let pxH = info?.pxH ?? Int(round(chosen.frame.height * scale))
        let ratio = min(1.0, Double(edge) / Double(max(pxW, pxH, 1)))
        // H.264 4:2:0 requires even width and height
        let outW = max(2, Int(round(Double(pxW) * ratio)) & ~1)
        let outH = max(2, Int(round(Double(pxH) * ratio)) & ~1)

        input.setGeometry(
            originX: chosen.frame.origin.x,
            originY: chosen.frame.origin.y,
            dispW: chosen.frame.width,
            dispH: chosen.frame.height,
            outW: outW,
            outH: outH
        )

        if codec == "h264" {
            guard let enc = H264Encoder(width: outW, height: outH, fps: fps, bitrate: bitrate) else {
                throw NSError(domain: "Desktop", code: 3, userInfo: [NSLocalizedDescriptionKey: "初始化 Apple VideoToolbox 硬件 H.264 编码器失败"])
            }
            h264 = enc
        } else {
            jpeg = JpegEncoder(quality: jpegQuality)
        }

        let filter = SCContentFilter(display: chosen, excludingWindows: [])
        let cfg = SCStreamConfiguration()
        cfg.width = outW
        cfg.height = outH
        cfg.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(max(1, fps)))
        cfg.queueDepth = 3
        cfg.showsCursor = true
        cfg.scalesToFit = true
        cfg.pixelFormat = codec == "h264" ? kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange : kCVPixelFormatType_32BGRA

        let s = SCStream(filter: filter, configuration: cfg, delegate: self)
        try s.addStreamOutput(self, type: .screen, sampleHandlerQueue: frameQueue)
        stream = s

        // Tell Node.js our negotiated dimensions and screen list before first frame arrives
        let readyPayload: [String: Any] = [
            "width": outW,
            "height": outH,
            "srcW": pxW,
            "srcH": pxH,
            "codec": codec,
            "accessibility": AXIsProcessTrusted(),
            "name": info?.name ?? Host.current().localizedName ?? "macOS",
            "screens": sortedDisplays.enumerated().map { idx, d -> [String: Any] in
                let si = byId[d.displayID]
                return [
                    "name": si?.name ?? "屏幕 \(idx + 1)",
                    "w": si?.pxW ?? d.width,
                    "h": si?.pxH ?? d.height,
                ]
            },
        ]
        if let json = try? JSONSerialization.data(withJSONObject: readyPayload) {
            sendPacketSync(type: 1, payload: json)
        }

        lastFrameNs = DispatchTime.now().uptimeNanoseconds
        try await s.startCapture()
        input.startClipboardWatcher()
    }

    func requestIdr() {
        h264?.requestIdr()
        // If screen is static, immediately re-encode the cached frame so the browser gets a fresh frame right away
        frameQueue.async { [weak self] in
            guard let self = self else { return }
            self.stateLock.lock()
            let cached = self.lastPixelBuffer
            self.stateLock.unlock()
            guard let pb = cached else { return }
            if let enc = self.h264 {
                enc.encode(pixelBuffer: pb, captureMs: 0)
            } else if let enc = self.jpeg {
                enc.encode(pixelBuffer: pb, captureMs: 0)
            }
        }
    }

    func stop() {
        input.stopClipboardWatcher()
        if let s = stream {
            stream = nil
            Task { try? await s.stopCapture() }
        }
        h264?.close()
        h264 = nil
        jpeg = nil
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, sampleBuffer.isValid else { return }
        if let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
           let statusRaw = attachments.first?[.status] as? Int,
           let status = SCFrameStatus(rawValue: statusRaw),
           status != .complete {
            return
        }
        guard let pb = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        let nowNs = DispatchTime.now().uptimeNanoseconds
        stateLock.lock()
        lastPixelBuffer = pb
        let prevNs = lastFrameNs
        lastFrameNs = nowNs
        stateLock.unlock()

        // Capture interval capped at 1000ms for display purposes
        let deltaMs = UInt16(min(1000, (nowNs > prevNs ? nowNs - prevNs : 0) / 1_000_000))
        if let enc = h264 {
            enc.encode(pixelBuffer: pb, captureMs: deltaMs)
        } else if let enc = jpeg {
            enc.encode(pixelBuffer: pb, captureMs: deltaMs)
        }
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        sendError("屏幕采集已中断：\(error.localizedDescription)")
        exit(1)
    }
}

// MARK: - CLI Argument Parsing & Entrypoint

private func argValue(_ flag: String, default def: String) -> String {
    let args = CommandLine.arguments
    if let i = args.firstIndex(of: flag), i + 1 < args.count {
        return args[i + 1]
    }
    return def
}

private func runStdinLoop(input: InputController, onIdr: @escaping () -> Void, onStop: @escaping () -> Void) {
    DispatchQueue.global(qos: .userInteractive).async {
        while let line = readLine(strippingNewline: true) {
            if line.isEmpty { continue }
            guard let data = line.data(using: .utf8),
                  let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
                  let t = obj["t"] as? String else { continue }
            switch t {
            case "ptr":
                let x = (obj["x"] as? NSNumber)?.doubleValue ?? 0
                let y = (obj["y"] as? NSNumber)?.doubleValue ?? 0
                let mask = (obj["mask"] as? NSNumber)?.uint32Value ?? 0
                input.handlePointer(x: x, y: y, mask: mask)
            case "key":
                let sym = (obj["sym"] as? NSNumber)?.uint32Value ?? 0
                let down = (obj["down"] as? Bool) ?? false
                input.handleKey(sym: sym, down: down)
            case "clip":
                if let text = obj["text"] as? String {
                    input.setClipboard(text)
                }
            case "idr":
                onIdr()
            case "stop":
                onStop()
                exit(0)
            default:
                break
            }
        }
        onStop()
        exit(0)
    }
}

let args = CommandLine.arguments
if args.contains("--check") {
    printCheckJson(requestPermissions: false)
    exit(0)
}
if args.contains("--request-permissions") {
    printCheckJson(requestPermissions: true)
    exit(0)
}
if args.contains("--stream") {
    guard #available(macOS 12.3, *) else {
        sendError("原生高速桌面需要 macOS 12.3 及以上版本，请在设置中改用 VNC 模式")
        exit(1)
    }
    let codec = argValue("--codec", default: "h264")
    let edge = max(320, Int(argValue("--edge", default: "1920")) ?? 1920)
    let fps = max(1, min(60, Int(argValue("--fps", default: "60")) ?? 60))
    let bitrate = max(300_000, Int(argValue("--bitrate", default: "5000000")) ?? 5_000_000)
    let jpegQuality = max(20, min(95, Int(argValue("--jpeg", default: "72")) ?? 72))
    let screenIndex = max(0, Int(argValue("--screen", default: "0")) ?? 0)

    let input = InputController()
    let streamer = DesktopStreamer(
        codec: codec,
        edge: edge,
        fps: fps,
        bitrate: bitrate,
        jpegQuality: jpegQuality,
        screenIndex: screenIndex,
        input: input
    )

    signal(SIGPIPE, SIG_IGN)
    signal(SIGTERM) { _ in exit(0) }
    signal(SIGINT) { _ in exit(0) }

    runStdinLoop(
        input: input,
        onIdr: { streamer.requestIdr() },
        onStop: { streamer.stop() }
    )

    Task {
        do {
            try await streamer.start()
        } catch {
            sendError(error.localizedDescription)
            exit(1)
        }
    }
    dispatchMain()
}

logErr("Usage: macos-desktop --check | --request-permissions | --stream [--codec h264|jpeg] [--edge 1920] [--fps 60] [--bitrate 5000000] [--jpeg 72] [--screen 0]")
exit(2)
