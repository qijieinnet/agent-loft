import AppKit
import CoreGraphics
import Foundation
import LoftKit
import Observation

// MARK: - X11 Keysym Mapper (Testable)

enum DesktopKeyMapper {
    static let shiftL: UInt32   = 0xFFE1
    static let controlL: UInt32 = 0xFFE3
    static let altL: UInt32     = 0xFFE9
    static let superL: UInt32   = 0xFFEB
    static let escape: UInt32   = 0xFF1B
    static let tab: UInt32      = 0xFF09
    static let delete: UInt32   = 0xFFFF
    static let printScr: UInt32 = 0xFF61
    static let f4: UInt32       = 0xFFBE + 3

    static func keysym(keyCode: UInt16, characters: String?, charactersIgnoringModifiers: String?) -> UInt32? {
        switch keyCode {
        case 36, 76: return 0xFF0D // Return / KP_Enter
        case 51:     return 0xFF08 // BackSpace
        case 53:     return 0xFF1B // Escape
        case 48:     return 0xFF09 // Tab
        case 117:    return 0xFFFF // Forward Delete
        case 115:    return 0xFF50 // Home
        case 119:    return 0xFF57 // End
        case 116:    return 0xFF55 // Page_Up
        case 121:    return 0xFF56 // Page_Down
        case 123:    return 0xFF51 // Left
        case 124:    return 0xFF53 // Right
        case 125:    return 0xFF54 // Down
        case 126:    return 0xFF52 // Up
        case 122:    return 0xFFBE // F1
        case 120:    return 0xFFBF // F2
        case 99:     return 0xFFC0 // F3
        case 118:    return 0xFFC1 // F4
        case 96:     return 0xFFC2 // F5
        case 97:     return 0xFFC3 // F6
        case 98:     return 0xFFC4 // F7
        case 100:    return 0xFFC5 // F8
        case 101:    return 0xFFC6 // F9
        case 109:    return 0xFFC7 // F10
        case 103:    return 0xFFC8 // F11
        case 111:    return 0xFFC9 // F12
        case 49:     return 0x0020 // Space
        default:
            // When Ctrl/Cmd is held, `characters` may be a control char (e.g. 0x03); prefer printable char
            let source: String?
            if let ch = characters, let s = ch.unicodeScalars.first, s.value >= 0x20 && s.value != 0x7F {
                source = ch
            } else {
                source = charactersIgnoringModifiers
            }
            guard let scalar = source?.unicodeScalars.first, scalar.value >= 0x20 else { return nil }
            return scalar.value < 0x100 ? scalar.value : (0x0100_0000 | scalar.value)
        }
    }

    static func modifierDiff(
        previous: NSEvent.ModifierFlags,
        current: NSEvent.ModifierFlags
    ) -> [(keysym: UInt32, down: Bool)] {
        let map: [(NSEvent.ModifierFlags, UInt32)] = [
            (.shift, shiftL),
            (.control, controlL),
            (.option, altL),
            (.command, superL),
        ]
        var events: [(UInt32, Bool)] = []
        for (flag, sym) in map {
            let was = previous.contains(flag)
            let now = current.contains(flag)
            if was != now {
                events.append((sym, now))
            }
        }
        return events
    }
}

// MARK: - Remote Desktop Quality & Mode

enum DesktopQualityPreset: String, CaseIterable, Identifiable {
    case smooth, standard, high, original
    var id: String { rawValue }
    var title: String {
        switch self {
        case .smooth: "流畅"
        case .standard: "标准"
        case .high: "高清"
        case .original: "原画"
        }
    }
    var detail: String {
        switch self {
        case .smooth: "长边 1280，省流量"
        case .standard: "长边 1920，均衡推荐"
        case .high: "长边 2560，更清晰"
        case .original: "原生分辨率（建议局域网）"
        }
    }
}

enum DesktopConnectionPhase: Equatable {
    case idle
    case connecting(String)
    case connected
    case error(String)
}

// MARK: - Remote Desktop Store

@MainActor @Observable
final class RemoteDesktopStore {
    let serverProfileId: String
    private let fleet: FleetStore
    private let defaults: UserDefaults
    private let liveID = UUID()

    // Server capabilities
    var nativeAvailable: Bool = false
    var serverSourcePref: String = "auto"
    var serverPlatform: String = ""

    // User preferences
    var preferredMode: String = "" // "" auto, "native", "vnc"
    var quality: DesktopQualityPreset = .standard
    var selectedScreen: Int = 0
    var fitToWindow: Bool = true
    var viewOnly: Bool = false
    var showStats: Bool = false
    var statsExpanded: Bool = false

    // Runtime state
    var phase: DesktopConnectionPhase = .idle
    var activeSource: String = ""
    var accessibilityGranted: Bool? = nil
    var desktopTitle: String = "远程桌面"
    var screens: [DesktopScreenDTO] = []
    var fbWidth: Int = 0
    var fbHeight: Int = 0
    var frameImage: CGImage? = nil
    var frameRevision: UInt64 = 0
    var stats: DesktopStatsSnapshotDTO? = nil
    var remoteClipboard: String = ""
    var toastMessage: String? = nil

    // Internal connection machinery
    @ObservationIgnored private var wantConnected = false
    @ObservationIgnored private var client: LoftDesktopClient? = nil
    @ObservationIgnored private var streamTask: Task<Void, Never>? = nil
    @ObservationIgnored private var retryTask: Task<Void, Never>? = nil
    @ObservationIgnored private var statsTask: Task<Void, Never>? = nil
    @ObservationIgnored private var screenPollTask: Task<Void, Never>? = nil
    @ObservationIgnored private var toastTask: Task<Void, Never>? = nil
    @ObservationIgnored private var backoffMs: UInt64 = 1000
    @ObservationIgnored private var connectGeneration: UInt64 = 0
    @ObservationIgnored private var authRecoveryCount: Int = 0
    @ObservationIgnored private var backingContext: CGContext? = nil
    @ObservationIgnored private var backingDirty = false
    @ObservationIgnored private let h264Decoder = DesktopH264Decoder()

    init(fleet: FleetStore, serverProfileId: String, defaults: UserDefaults = .standard) {
        self.fleet = fleet
        self.serverProfileId = serverProfileId
        self.defaults = defaults

        if let q = defaults.string(forKey: "desk.quality"), let preset = DesktopQualityPreset(rawValue: q) {
            self.quality = preset
        }
        let savedMode = defaults.string(forKey: "desk.mode") ?? ""
        if savedMode == "native" || savedMode == "vnc" {
            self.preferredMode = savedMode
        }
        self.selectedScreen = defaults.integer(forKey: "desk.screen")
        if defaults.object(forKey: "desk.fit") != nil {
            self.fitToWindow = defaults.bool(forKey: "desk.fit")
        }
        self.showStats = defaults.bool(forKey: "desk.stats")
    }

    var effectiveMode: String {
        guard nativeAvailable else { return "vnc" }
        if preferredMode == "native" || preferredMode == "vnc" { return preferredMode }
        return serverSourcePref == "auto" ? "native" : "vnc"
    }

    var isConnected: Bool {
        if case .connected = phase { return true }
        return false
    }

    var isConnecting: Bool {
        if case .connecting = phase { return true }
        return false
    }

    var canSwitchMode: Bool { nativeAvailable }

    func showToast(_ message: String) {
        toastMessage = message
        toastTask?.cancel()
        toastTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 2_500_000_000)
            guard !Task.isCancelled else { return }
            self?.toastMessage = nil
        }
    }

    // MARK: - Settings Mutations

    func setQuality(_ next: DesktopQualityPreset) {
        guard next != quality else { return }
        quality = next
        defaults.set(next.rawValue, forKey: "desk.quality")
        if wantConnected || isConnected { reconnect() }
    }

    func setMode(_ mode: String) {
        preferredMode = mode
        defaults.set(mode, forKey: "desk.mode")
        showToast(mode == "native" ? "已切换为 macOS 原生高速模式（H.264）" : "已切换为 VNC 兼容模式")
        if wantConnected || isConnected || (phase != .idle) { reconnect() }
    }

    func setScreen(_ index: Int) {
        guard index != selectedScreen else { return }
        if effectiveMode == "vnc" && quality == .original && index > 0 {
            showToast("VNC 原画模式不支持单屏裁剪，请先切换为标准或高清画质")
            return
        }
        selectedScreen = index
        defaults.set(index, forKey: "desk.screen")
        if wantConnected || isConnected { reconnect() }
    }

    func toggleFitToWindow() {
        fitToWindow.toggle()
        defaults.set(fitToWindow, forKey: "desk.fit")
    }

    func toggleShowStats() {
        showStats.toggle()
        defaults.set(showStats, forKey: "desk.stats")
        if showStats && isConnected {
            startStatsPolling()
        } else {
            stopStatsPolling()
            stats = nil
        }
    }

    // MARK: - Initialization & Lifecycle

    func initializeAndConnect() async {
        if let api = try? fleet.sessionClient(serverProfileId),
           let status = try? await api.fetchRemoteStatus() {
            nativeAvailable = status.desktop?.nativeAvailable == true
            serverSourcePref = status.desktop?.source ?? "auto"
            serverPlatform = status.desktop?.platform ?? ""
        }
        if let fetchedScreens = try? await fleet.fetchDesktopScreens(serverProfileId: serverProfileId), !fetchedScreens.isEmpty {
            screens = fetchedScreens
        }
        reconnect()
    }

    func reconnect() {
        wantConnected = true
        backoffMs = 1000
        tearDownConnection(keepWant: true)
        Task { await performConnect() }
    }

    func disconnectByUser() {
        wantConnected = false
        tearDownConnection(keepWant: false)
        phase = .idle
        stats = nil
        accessibilityGranted = nil
    }

    func dispose() {
        wantConnected = false
        tearDownConnection(keepWant: false)
        h264Decoder.reset()
        backingContext = nil
        frameImage = nil
    }

    private func tearDownConnection(keepWant: Bool) {
        connectGeneration &+= 1
        retryTask?.cancel()
        retryTask = nil
        streamTask?.cancel()
        streamTask = nil
        screenPollTask?.cancel()
        screenPollTask = nil
        stopStatsPolling()
        fleet.liveRemoteSessions[liveID] = nil
        let existing = client
        client = nil
        Task { await existing?.disconnect() }
        if !keepWant { stats = nil }
    }

    private func performConnect() async {
        guard wantConnected else { return }
        connectGeneration &+= 1
        let gen = connectGeneration
        let mode = effectiveMode
        phase = .connecting(mode == "native" ? "正在启动原生高速桌面…" : "正在准备远程桌面会话…")
        accessibilityGranted = nil

        do {
            let prep = try await fleet.prepareDesktopSession(serverProfileId: serverProfileId, mode: mode)
            guard wantConnected, connectGeneration == gen else { return }
            activeSource = prep.source ?? mode
            accessibilityGranted = prep.accessibility
            if let prepScreens = prep.screens, !prepScreens.isEmpty {
                screens = prepScreens
            }
        } catch let err as LoftAPIError {
            guard connectGeneration == gen else { return }
            fleet.handleRuntimeNetworkError(err, for: serverProfileId)
            let shouldRetry: Bool
            switch err {
            case .unauthorized, .missingCredentials, .gatewayLoginRequired:
                shouldRetry = false
            case .serverError(let code, _) where code == 403 || code == 503:
                shouldRetry = false
            default:
                shouldRetry = true
            }
            handleFailure(err.localizedDescription, allowRetry: shouldRetry)
            return
        } catch {
            guard connectGeneration == gen else { return }
            handleFailure(error.localizedDescription, allowRetry: true)
            return
        }

        guard wantConnected, connectGeneration == gen,
              let desktopClient = fleet.makeDesktopClient(serverProfileId: serverProfileId) else {
            if connectGeneration == gen {
                handleFailure("当前服务器尚未登录", allowRetry: false)
            }
            return
        }

        client = desktopClient
        h264Decoder.reset()
        let stream = await desktopClient.events()

        streamTask = Task { [weak self, weak desktopClient] in
            guard let self else { return }
            for await event in stream {
                if Task.isCancelled || self.connectGeneration != gen || self.client !== desktopClient { break }
                self.handleEvent(event, generation: gen)
            }
        }

        phase = .connecting("正在握手 RFB 3.8…")
        do {
            try await desktopClient.connect(
                mode: nativeAvailable ? mode : nil,
                quality: quality.rawValue,
                screen: selectedScreen,
                preferH264: mode == "native"
            )
        } catch let err as LoftAPIError {
            guard connectGeneration == gen, client === desktopClient else { return }
            client = nil
            fleet.handleRuntimeNetworkError(err, for: serverProfileId)
            let shouldRetry: Bool
            switch err {
            case .unauthorized, .missingCredentials, .gatewayLoginRequired:
                shouldRetry = false
            case .serverError(let code, _) where code == 403 || code == 503:
                shouldRetry = false
            default:
                shouldRetry = true
            }
            handleFailure(err.localizedDescription, allowRetry: shouldRetry)
        } catch {
            guard connectGeneration == gen, client === desktopClient else { return }
            client = nil
            handleFailure(error.localizedDescription, allowRetry: true)
        }
    }

    private func handleEvent(_ event: DesktopStreamEvent, generation: UInt64) {
        switch event {
        case .ready(let w, let h, let name):
            fleet.liveRemoteSessions[liveID] = serverProfileId
            backoffMs = 1000
            authRecoveryCount = 0
            desktopTitle = name.isEmpty ? "远程桌面" : name
            resizeBackingContext(width: w, height: h)
            phase = .connected
            if showStats { startStatsPolling() }
            pollMonitorsIfNeeded()

        case .resized(let w, let h):
            h264Decoder.reset()
            resizeBackingContext(width: w, height: h)

        case .h264Frame(_, _, let w, let h, let nalData, let resetAll):
            if w > 0 && h > 0 && (w != fbWidth || h != fbHeight) {
                fbWidth = w
                fbHeight = h
            }
            if let img = h264Decoder.decode(annexB: nalData, resetAll: resetAll) {
                frameImage = img
                frameRevision &+= 1
            }

        case .jpegRect(let x, let y, let w, let h, let jpegData):
            guard let ctx = backingContext,
                  let nsImg = NSImage(data: jpegData),
                  let cgImg = nsImg.cgImage(forProposedRect: nil, context: nil, hints: nil) else { return }
            let flippedY = fbHeight - y - h
            ctx.draw(cgImg, in: CGRect(x: x, y: flippedY, width: w, height: h))
            backingDirty = true

        case .fillRect(let x, let y, let w, let h, let r, let g, let b):
            guard let ctx = backingContext else { return }
            let flippedY = fbHeight - y - h
            ctx.setFillColor(red: CGFloat(r) / 255, green: CGFloat(g) / 255, blue: CGFloat(b) / 255, alpha: 1)
            ctx.fill(CGRect(x: x, y: flippedY, width: w, height: h))
            backingDirty = true

        case .rawRect(let x, let y, let w, let h, let rgbaData):
            guard let ctx = backingContext, w > 0, h > 0, rgbaData.count >= w * h * 4 else { return }
            let colorSpace = CGColorSpaceCreateDeviceRGB()
            guard let provider = CGDataProvider(data: rgbaData as CFData),
                  let cgImg = CGImage(
                    width: w, height: h, bitsPerComponent: 8, bitsPerPixel: 32,
                    bytesPerRow: w * 4, space: colorSpace,
                    bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.noneSkipLast.rawValue),
                    provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent
                  ) else { return }
            let flippedY = fbHeight - y - h
            ctx.draw(cgImg, in: CGRect(x: x, y: flippedY, width: w, height: h))
            backingDirty = true

        case .frameComplete:
            // Publish backing bitmap ONCE per FramebufferUpdate batch (never clobber H.264 frames!)
            if backingDirty, let ctx = backingContext, let img = ctx.makeImage() {
                backingDirty = false
                frameImage = img
                frameRevision &+= 1
            }

        case .clipboard(let text):
            remoteClipboard = text

        case .disconnected(let reason):
            fleet.liveRemoteSessions[liveID] = nil
            stopStatsPolling()
            client = nil
            if wantConnected {
                handleFailure("连接已断开：\(reason)", allowRetry: true)
            } else {
                phase = .idle
            }

        case .authRevoked(let failedToken):
            fleet.liveRemoteSessions[liveID] = nil
            stopStatsPolling()
            client = nil
            guard wantConnected else {
                phase = .idle
                return
            }
            authRecoveryCount += 1
            if authRecoveryCount > 2 {
                fleet.statuses[serverProfileId] = .authRequired
                handleFailure("登录已失效，请重新登录服务器", allowRetry: false)
                return
            }
            if let api = try? fleet.sessionClient(serverProfileId), let failedToken {
                phase = .connecting("凭据已过期，正在刷新…")
                Task { [weak self] in
                    guard let self else { return }
                    do {
                        _ = try await api.recoverAfterSocketAuthFailure(failedAccessToken: failedToken)
                        guard self.connectGeneration == generation, self.wantConnected else { return }
                        self.backoffMs = 1000
                        await self.performConnect()
                    } catch LoftAPIError.gatewayLoginRequired(let url) {
                        guard self.connectGeneration == generation else { return }
                        self.fleet.statuses[self.serverProfileId] = .gatewayAuthRequired(url)
                        self.handleFailure("需要重新完成网关登录", allowRetry: false)
                    } catch LoftAPIError.unauthorized, LoftAPIError.missingCredentials {
                        guard self.connectGeneration == generation else { return }
                        self.fleet.statuses[self.serverProfileId] = .authRequired
                        self.handleFailure("登录已失效，请重新登录服务器", allowRetry: false)
                    } catch {
                        guard self.connectGeneration == generation else { return }
                        self.handleFailure("刷新凭据失败：\(error.localizedDescription)", allowRetry: true)
                    }
                }
            } else {
                fleet.statuses[serverProfileId] = .authRequired
                handleFailure("登录已失效，请重新登录服务器", allowRetry: false)
            }

        case .gatewayAuthRequired(let url):
            fleet.liveRemoteSessions[liveID] = nil
            stopStatsPolling()
            client = nil
            fleet.statuses[serverProfileId] = .gatewayAuthRequired(url)
            handleFailure("需要重新完成网关登录", allowRetry: false)

        case .forbidden(let reason):
            fleet.liveRemoteSessions[liveID] = nil
            stopStatsPolling()
            client = nil
            handleFailure(reason, allowRetry: false)
        }
    }

    private func handleFailure(_ message: String, allowRetry: Bool) {
        fleet.liveRemoteSessions[liveID] = nil
        stopStatsPolling()
        phase = .error(message)
        guard allowRetry && wantConnected else { return }
        let delay = backoffMs
        backoffMs = min(backoffMs * 2, 30_000)
        retryTask?.cancel()
        retryTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: delay * 1_000_000)
            guard let self, !Task.isCancelled, self.wantConnected else { return }
            await self.performConnect()
        }
    }

    private func resizeBackingContext(width: Int, height: Int) {
        guard width > 0, height > 0 else { return }
        fbWidth = width
        fbHeight = height
        let colorSpace = CGColorSpaceCreateDeviceRGB()
        backingContext = CGContext(
            data: nil,
            width: width,
            height: height,
            bitsPerComponent: 8,
            bytesPerRow: width * 4,
            space: colorSpace,
            bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.noneSkipLast.rawValue).rawValue
        )
    }

    private func pollMonitorsIfNeeded() {
        screenPollTask?.cancel()
        guard screens.count < 2 else { return }
        screenPollTask = Task { [weak self] in
            for _ in 0..<5 {
                try? await Task.sleep(nanoseconds: 1_500_000_000)
                guard let self, !Task.isCancelled, self.isConnected else { return }
                if let list = try? await self.fleet.fetchDesktopScreens(serverProfileId: self.serverProfileId), !list.isEmpty {
                    self.screens = list
                    if list.count >= 2 { return }
                }
            }
        }
    }

    private func startStatsPolling() {
        stopStatsPolling()
        statsTask = Task { [weak self] in
            while !Task.isCancelled {
                guard let self, self.isConnected, self.showStats else { return }
                if let api = try? self.fleet.sessionClient(self.serverProfileId),
                   let resp = try? await api.fetchDesktopStats() {
                    self.stats = resp.stats
                    if let acc = resp.stats?.accessibility {
                        self.accessibilityGranted = acc
                    }
                }
                try? await Task.sleep(nanoseconds: 1_200_000_000)
            }
        }
    }

    private func stopStatsPolling() {
        statsTask?.cancel()
        statsTask = nil
    }

    // MARK: - Input, Shortcuts & Clipboard

    func sendPointer(x: Int, y: Int, mask: UInt8) {
        guard !viewOnly, isConnected, let client else { return }
        Task { await client.sendPointerEvent(x: x, y: y, buttonMask: mask) }
    }

    func sendKey(keysym: UInt32, down: Bool) {
        guard !viewOnly, isConnected, let client else { return }
        Task { await client.sendKeyEvent(keysym: keysym, down: down) }
    }

    func sendKeyCombo(_ keysyms: [UInt32]) {
        guard !viewOnly, isConnected, let client, !keysyms.isEmpty else { return }
        Task {
            for sym in keysyms { await client.sendKeyEvent(keysym: sym, down: true) }
            try? await Task.sleep(nanoseconds: 35_000_000)
            for sym in keysyms.reversed() { await client.sendKeyEvent(keysym: sym, down: false) }
        }
    }

    func sendClipboardToRemote(_ text: String) {
        guard isConnected, let client, !text.isEmpty else { return }
        Task {
            await client.sendClientCutText(text)
            showToast("已发送剪贴板到远程")
        }
    }

    func copyRemoteClipboardToLocal() {
        guard !remoteClipboard.isEmpty else { return }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(remoteClipboard, forType: .string)
        showToast("已复制远程剪贴板到本机")
    }
}
