import Foundation

public enum DesktopStreamEvent: Sendable {
    case ready(width: Int, height: Int, name: String)
    case h264Frame(x: Int, y: Int, width: Int, height: Int, nalData: Data, resetAll: Bool)
    case jpegRect(x: Int, y: Int, width: Int, height: Int, jpegData: Data)
    case fillRect(x: Int, y: Int, width: Int, height: Int, r: UInt8, g: UInt8, b: UInt8)
    case rawRect(x: Int, y: Int, width: Int, height: Int, rgbaData: Data)
    case frameComplete
    case resized(width: Int, height: Int)
    case clipboard(String)
    case disconnected(String)
    case authRevoked(failedAccessToken: String?)
    case gatewayAuthRequired(URL)
    case forbidden(String)
}

/// Pure Swift RFB 3.8 WebSocket client for `/ws/desktop` (zero WebView / zero noVNC JS).
/// Supports:
/// - macOS Native High-Speed mode (VideoToolbox H.264 encoding 50 + Metal JPEG)
/// - Transcoded / Raw VNC mode (Tight JPEG 7, Tight Fill, Raw 0)
/// - ContinuousUpdates (-313) for zero-RTT streaming & Fence (-312) for server RTT stats
/// - Bidirectional clipboard (ServerCutText 3 & ClientCutText 6)
public actor LoftDesktopClient {
    private let apiClient: LoftAPIClient
    private let session: URLSession
    private var socketTask: URLSessionWebSocketTask?
    private var receiveTask: Task<Void, Never>?
    private var rfbTask: Task<Void, Never>?
    private var pingTask: Task<Void, Never>?
    private var pingSequence: UInt64 = 0
    private var pingTimeouts: [UInt64: Task<Void, Never>] = [:]
    private var activeAccessToken: String?
    private var activeBaseURL: URL?
    private var continuation: AsyncStream<DesktopStreamEvent>.Continuation?
    private var buffer = Data()
    private var bufferCursor = 0
    private var waiters: [CheckedContinuation<Void, Error>] = []
    private var fbWidth: Int = 0
    private var fbHeight: Int = 0
    private var continuousEnabled = false
    private var closed = false

    public init(apiClient: LoftAPIClient, session: URLSession = .shared) {
        self.apiClient = apiClient
        self.session = session
    }

    public func events() -> AsyncStream<DesktopStreamEvent> {
        continuation?.finish()
        return AsyncStream { continuation in
            self.continuation = continuation
        }
    }

    public func connect(
        mode: String? = nil,
        quality: String = "standard",
        screen: Int = 0,
        preferH264: Bool = true
    ) async throws {
        tearDownSocketOnly()
        closed = false
        continuousEnabled = false
        buffer.removeAll(keepingCapacity: false)
        bufferCursor = 0

        let token = try await apiClient.validAccessToken()
        let ep = await apiClient.currentEndpoint()
        let baseURL = ep.baseURL
        let headers = ep.validatedHeaders(for: baseURL)
        self.activeAccessToken = token
        self.activeBaseURL = baseURL

        guard var components = URLComponents(url: baseURL, resolvingAgainstBaseURL: false) else {
            throw LoftWSError.notConnected
        }
        components.scheme = (components.scheme == "https") ? "wss" : "ws"
        components.percentEncodedPath = "/ws/desktop"
        var items = [
            URLQueryItem(name: "q", value: quality),
            URLQueryItem(name: "screen", value: String(max(0, screen))),
        ]
        if let mode, !mode.isEmpty {
            items.insert(URLQueryItem(name: "mode", value: mode), at: 0)
        }
        components.queryItems = items
        guard let wsURL = components.url else { throw LoftWSError.notConnected }

        var request = URLRequest(url: wsURL, timeoutInterval: 20)
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        for (k, v) in headers { request.setValue(v, forHTTPHeaderField: k) }
        LoftURLBuilder.attachGatewayCookies(from: session, for: baseURL, to: &request)

        let task = session.webSocketTask(with: request)
        self.socketTask = task
        task.resume()

        receiveTask = Task { [weak self] in
            await self?.pumpSocket(task: task)
        }

        pingTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(15))
                guard let self, !Task.isCancelled else { return }
                await self.sendPing(on: task)
            }
        }

        rfbTask = Task { [weak self] in
            await self?.runRFBLoop(task: task, preferH264: preferH264)
        }
    }

    private func sendPing(on task: URLSessionWebSocketTask, pongTimeoutSeconds: Double = 12) {
        guard socketTask === task else { return }
        pingSequence &+= 1
        let seq = pingSequence
        pingTimeouts[seq] = Task { [weak self] in
            try? await Task.sleep(for: .seconds(pongTimeoutSeconds))
            guard let self, !Task.isCancelled else { return }
            await self.handlePongTimeout(for: task, seq: seq)
        }
        task.sendPing { [weak self] error in
            Task {
                await self?.handlePingResult(for: task, seq: seq, error: error)
            }
        }
    }

    private func handlePingResult(for task: URLSessionWebSocketTask, seq: UInt64, error: Error?) {
        guard socketTask === task else { return }
        if let error {
            handleDisconnect(for: task, reason: error.localizedDescription)
        } else {
            for (k, t) in pingTimeouts where k <= seq {
                t.cancel()
                pingTimeouts.removeValue(forKey: k)
            }
        }
    }

    private func handlePongTimeout(for task: URLSessionWebSocketTask, seq: UInt64) {
        guard socketTask === task, pingTimeouts.removeValue(forKey: seq) != nil else { return }
        handleDisconnect(for: task, reason: "远程桌面心跳超时")
    }

    public func disconnect() {
        closed = true
        tearDownSocketOnly()
        continuation?.finish()
        continuation = nil
    }

    public func sendPointerEvent(x: Int, y: Int, buttonMask: UInt8) async {
        guard let task = socketTask, fbWidth > 0, fbHeight > 0 else { return }
        let cx = UInt16(clamping: min(max(0, x), fbWidth - 1))
        let cy = UInt16(clamping: min(max(0, y), fbHeight - 1))
        var pkt = Data(capacity: 6)
        pkt.append(5) // PointerEvent
        pkt.append(buttonMask)
        pkt.append(UInt8((cx >> 8) & 0xff))
        pkt.append(UInt8(cx & 0xff))
        pkt.append(UInt8((cy >> 8) & 0xff))
        pkt.append(UInt8(cy & 0xff))
        try? await task.send(.data(pkt))
    }

    public func sendKeyEvent(keysym: UInt32, down: Bool) async {
        guard let task = socketTask else { return }
        var pkt = Data(capacity: 8)
        pkt.append(4) // KeyEvent
        pkt.append(down ? 1 : 0)
        pkt.append(0)
        pkt.append(0)
        pkt.append(UInt8((keysym >> 24) & 0xff))
        pkt.append(UInt8((keysym >> 16) & 0xff))
        pkt.append(UInt8((keysym >> 8) & 0xff))
        pkt.append(UInt8(keysym & 0xff))
        try? await task.send(.data(pkt))
    }

    public func sendClientCutText(_ text: String) async {
        guard let task = socketTask else { return }
        // RFB ClientCutText is Latin-1; use ISO-8859-1 with UTF-8 fallback when characters fit
        let payload = text.data(using: .isoLatin1) ?? Data(text.utf8)
        let len = UInt32(clamping: min(payload.count, 512 * 1024))
        var pkt = Data(capacity: 8 + Int(len))
        pkt.append(6) // ClientCutText
        pkt.append(contentsOf: [0, 0, 0])
        pkt.append(UInt8((len >> 24) & 0xff))
        pkt.append(UInt8((len >> 16) & 0xff))
        pkt.append(UInt8((len >> 8) & 0xff))
        pkt.append(UInt8(len & 0xff))
        pkt.append(payload.prefix(Int(len)))
        try? await task.send(.data(pkt))
    }

    public func requestFullUpdate() async {
        guard let task = socketTask, fbWidth > 0, fbHeight > 0 else { return }
        try? await sendFramebufferUpdateRequest(incremental: false, on: task)
    }

    // MARK: - Tight Compact Length Decoder (Testable Utility)

    /// Decodes RFB Tight encoding's 1..3 byte compact length prefix.
    public static func decodeTightCompactLength(from bytes: [UInt8]) -> (length: Int, consumed: Int)? {
        guard !bytes.isEmpty else { return nil }
        let b0 = Int(bytes[0])
        var len = b0 & 0x7f
        if (b0 & 0x80) == 0 {
            return (len, 1)
        }
        guard bytes.count >= 2 else { return nil }
        let b1 = Int(bytes[1])
        len |= (b1 & 0x7f) << 7
        if (b1 & 0x80) == 0 {
            return (len, 2)
        }
        guard bytes.count >= 3 else { return nil }
        let b2 = Int(bytes[2])
        len |= b2 << 14
        return (len, 3)
    }

    // MARK: - RFB 3.8 Protocol Machine

    private func pumpSocket(task: URLSessionWebSocketTask) async {
        while !Task.isCancelled && socketTask === task {
            do {
                let msg = try await task.receive()
                for (_, t) in pingTimeouts { t.cancel() }
                pingTimeouts.removeAll()
                switch msg {
                case .data(let data):
                    appendBuffer(data)
                case .string(let text):
                    if let d = text.data(using: .utf8) { appendBuffer(d) }
                @unknown default:
                    break
                }
            } catch {
                let closeCode = task.closeCode.rawValue
                let httpResp = task.response as? HTTPURLResponse
                if let httpResp, let baseURL = activeBaseURL,
                   LoftAPIClient.isGatewayRedirectResponse(httpResp, baseURL: baseURL) {
                    handleGatewayAuthRequired(for: task, url: baseURL)
                    return
                }
                if closeCode == 4401 || httpResp?.statusCode == 401 {
                    handleAuthRevoked(for: task)
                    return
                }
                let reason = task.closeReason.flatMap { String(data: $0, encoding: .utf8) }
                if closeCode == 4403 || httpResp?.statusCode == 403 {
                    handleForbidden(for: task, reason: (reason?.isEmpty == false ? reason! : "当前账号无权使用远程桌面"))
                    return
                }
                handleDisconnect(for: task, reason: (reason?.isEmpty == false ? reason! : error.localizedDescription))
                return
            }
        }
    }

    private func runRFBLoop(task: URLSessionWebSocketTask, preferH264: Bool) async {
        do {
            // 1. Server RFB version (12 bytes: "RFB 003.008\n")
            _ = try await readExact(12)
            try await sendBinary(Data("RFB 003.008\n".utf8), on: task)

            // 2. Security types (RFB 3.8)
            let countByte = try await readExact(1)[0]
            if countByte == 0 {
                let errLen = readUInt32(try await readExact(4))
                let errData = try await readExact(min(Int(errLen), 4096))
                let msg = String(data: errData, encoding: .utf8) ?? "桌面握手失败"
                throw LoftWSError.serverRejected(msg)
            }
            let types = try await readExact(Int(countByte))
            guard types.contains(1) else {
                throw LoftWSError.serverRejected("不支持的远程桌面认证类型（请在服务端配置 VNC 凭证或启用原生高速模式）")
            }
            try await sendBinary(Data([1]), on: task) // Security Type 1 (None - already authenticated)

            // 3. SecurityResult (4 bytes == 0)
            let secResult = readUInt32(try await readExact(4))
            if secResult != 0 {
                var reason = "远程桌面认证失败"
                if let lenData = try? await readExact(4) {
                    let errLen = min(Int(readUInt32(lenData)), 4096)
                    if errLen > 0, let errBytes = try? await readExact(errLen),
                       let decoded = String(data: errBytes, encoding: .utf8), !decoded.isEmpty {
                        reason = decoded
                    }
                }
                throw LoftWSError.serverRejected(reason)
            }

            // 4. ClientInit (shared = 1)
            try await sendBinary(Data([1]), on: task)

            // 5. ServerInit: width(2), height(2), pixelFormat(16), nameLen(4), name
            let initHead = try await readExact(24)
            fbWidth = Int(readUInt16(initHead, at: 0))
            fbHeight = Int(readUInt16(initHead, at: 2))
            let nameLen = Int(readUInt32(initHead, at: 20))
            let nameData = try await readExact(min(nameLen, 1024))
            let desktopName = String(data: nameData, encoding: .utf8) ?? "Remote Desktop"

            // 6. SetPixelFormat: 32bpp RGBX (matches macOS CGImage RGBA/RGBX natively)
            var setPF = Data(capacity: 20)
            setPF.append(contentsOf: [0, 0, 0, 0])
            setPF.append(contentsOf: [32, 24, 0, 1])
            setPF.append(contentsOf: [0, 255, 0, 255, 0, 255])
            setPF.append(contentsOf: [0, 8, 16, 0, 0, 0])
            try await sendBinary(setPF, on: task)

            // 7. SetEncodings: H.264(50)?, Tight(7), Raw(0), DesktopSize(-223), Fence(-312), ContinuousUpdates(-313)
            var encodings: [Int32] = []
            if preferH264 { encodings.append(50) }
            encodings.append(contentsOf: [7, 0, -223, -312, -313])
            var setEnc = Data(capacity: 4 + encodings.count * 4)
            setEnc.append(contentsOf: [2, 0, 0, UInt8(encodings.count)])
            for enc in encodings {
                let u = UInt32(bitPattern: enc)
                setEnc.append(UInt8((u >> 24) & 0xff))
                setEnc.append(UInt8((u >> 16) & 0xff))
                setEnc.append(UInt8((u >> 8) & 0xff))
                setEnc.append(UInt8(u & 0xff))
            }
            try await sendBinary(setEnc, on: task)

            continuation?.yield(.ready(width: fbWidth, height: fbHeight, name: desktopName))

            // 8. Request full initial frame
            try await sendFramebufferUpdateRequest(incremental: false, on: task)

            // 9. Server-to-Client message loop
            while !Task.isCancelled && socketTask === task {
                let msgType = try await readExact(1)[0]
                switch msgType {
                case 0: // FramebufferUpdate
                    let head = try await readExact(3) // 1 pad + 2 numRects
                    let rectCount = Int(readUInt16(head, at: 1))
                    var drewVisual = false
                    for _ in 0..<rectCount {
                        let rHead = try await readExact(12)
                        let rx = Int(readUInt16(rHead, at: 0))
                        let ry = Int(readUInt16(rHead, at: 2))
                        let rw = Int(readUInt16(rHead, at: 4))
                        let rh = Int(readUInt16(rHead, at: 6))
                        let enc = Int32(bitPattern: readUInt32(rHead, at: 8))
                        switch enc {
                        case -223: // DesktopSize
                            fbWidth = rw
                            fbHeight = rh
                            continuation?.yield(.resized(width: rw, height: rh))
                            if continuousEnabled {
                                try await sendEnableContinuousUpdates(enable: true, on: task)
                            }
                        case 50: // H.264 (OpenH264 / VideoToolbox RFB encoding 50)
                            let meta = try await readExact(8)
                            let nalLen = Int(readUInt32(meta, at: 0))
                            let flags = readUInt32(meta, at: 4)
                            let nal = try await readExact(nalLen)
                            continuation?.yield(.h264Frame(x: rx, y: ry, width: rw, height: rh, nalData: nal, resetAll: (flags & 2) != 0))
                            drewVisual = true
                        case 0: // Raw (32bpp RGBX)
                            let rawBytes = try await readExact(rw * rh * 4)
                            continuation?.yield(.rawRect(x: rx, y: ry, width: rw, height: rh, rgbaData: rawBytes))
                            drewVisual = true
                        case 7: // Tight
                            let ctrl = try await readExact(1)[0]
                            let sub = ctrl & 0xf0
                            if sub == 0x90 { // Tight JPEG
                                let jpegLen = try await readTightCompactLength()
                                let jpeg = try await readExact(jpegLen)
                                continuation?.yield(.jpegRect(x: rx, y: ry, width: rw, height: rh, jpegData: jpeg))
                                drewVisual = true
                            } else if sub == 0x80 { // Tight Fill (3 bytes RGB)
                                let rgb = try await readExact(3)
                                continuation?.yield(.fillRect(x: rx, y: ry, width: rw, height: rh, r: rgb[0], g: rgb[1], b: rgb[2]))
                                drewVisual = true
                            } else {
                                // Basic Tight: read compact length and skip safely
                                let len = try await readTightCompactLength()
                                _ = try await readExact(len)
                            }
                        default:
                            throw LoftWSError.serverRejected("不支持的桌面编码 \(enc)")
                        }
                    }
                    if drewVisual {
                        continuation?.yield(.frameComplete)
                    }
                    if !continuousEnabled {
                        try await sendFramebufferUpdateRequest(incremental: true, on: task)
                    }

                case 1: // SetColourMapEntries
                    let head = try await readExact(5)
                    let count = Int(readUInt16(head, at: 3))
                    _ = try await readExact(count * 6)

                case 2: // Bell
                    break

                case 3: // ServerCutText
                    let head = try await readExact(7)
                    let len = Int(readUInt32(head, at: 3))
                    let raw = try await readExact(min(len, 1_048_576))
                    if let text = String(data: raw, encoding: .utf8) ?? String(data: raw, encoding: .isoLatin1), !text.isEmpty {
                        continuation?.yield(.clipboard(text))
                    }

                case 150: // EndOfContinuousUpdates (server announces ContinuousUpdates support)
                    continuousEnabled = true
                    try await sendEnableContinuousUpdates(enable: true, on: task)

                case 248: // Fence
                    let head = try await readExact(8) // 3 pad + 4 flags + 1 len
                    let flags = readUInt32(head, at: 3)
                    let len = Int(head[7])
                    let payload = try await readExact(len)
                    // Echo Fence reply if Request bit (bit 31) is set
                    if (flags & 0x8000_0000) != 0 {
                        var reply = Data(capacity: 9 + payload.count)
                        reply.append(248)
                        reply.append(contentsOf: [0, 0, 0])
                        let replyFlags = flags & ~0x8000_0000
                        reply.append(UInt8((replyFlags >> 24) & 0xff))
                        reply.append(UInt8((replyFlags >> 16) & 0xff))
                        reply.append(UInt8((replyFlags >> 8) & 0xff))
                        reply.append(UInt8(replyFlags & 0xff))
                        reply.append(UInt8(payload.count))
                        reply.append(payload)
                        try await sendBinary(reply, on: task)
                    }

                default:
                    throw LoftWSError.serverRejected("未知 RFB 消息类型 \(msgType)")
                }
            }
        } catch {
            handleDisconnect(for: task, reason: error.localizedDescription)
        }
    }

    private func sendFramebufferUpdateRequest(incremental: Bool, on task: URLSessionWebSocketTask) async throws {
        var pkt = Data(capacity: 10)
        pkt.append(3) // FramebufferUpdateRequest
        pkt.append(incremental ? 1 : 0)
        pkt.append(contentsOf: [0, 0, 0, 0])
        let w = UInt16(clamping: fbWidth)
        let h = UInt16(clamping: fbHeight)
        pkt.append(UInt8((w >> 8) & 0xff))
        pkt.append(UInt8(w & 0xff))
        pkt.append(UInt8((h >> 8) & 0xff))
        pkt.append(UInt8(h & 0xff))
        try await sendBinary(pkt, on: task)
    }

    private func sendEnableContinuousUpdates(enable: Bool, on task: URLSessionWebSocketTask) async throws {
        var pkt = Data(capacity: 10)
        pkt.append(150) // EnableContinuousUpdates
        pkt.append(enable ? 1 : 0)
        pkt.append(contentsOf: [0, 0, 0, 0])
        let w = UInt16(clamping: fbWidth)
        let h = UInt16(clamping: fbHeight)
        pkt.append(UInt8((w >> 8) & 0xff))
        pkt.append(UInt8(w & 0xff))
        pkt.append(UInt8((h >> 8) & 0xff))
        pkt.append(UInt8(h & 0xff))
        try await sendBinary(pkt, on: task)
    }

    private func readTightCompactLength() async throws -> Int {
        let b0 = Int(try await readExact(1)[0])
        var len = b0 & 0x7f
        if (b0 & 0x80) == 0 { return len }
        let b1 = Int(try await readExact(1)[0])
        len |= (b1 & 0x7f) << 7
        if (b1 & 0x80) == 0 { return len }
        let b2 = Int(try await readExact(1)[0])
        len |= b2 << 14
        return len
    }

    private func sendBinary(_ data: Data, on task: URLSessionWebSocketTask) async throws {
        guard socketTask === task else { throw LoftWSError.notConnected }
        try await task.send(.data(data))
    }

    private func appendBuffer(_ data: Data) {
        buffer.append(data)
        let pending = waiters
        waiters.removeAll()
        for w in pending { w.resume() }
    }

    private func readExact(_ count: Int) async throws -> Data {
        guard count > 0 else { return Data() }
        while buffer.count - bufferCursor < count {
            if closed || socketTask == nil {
                throw LoftWSError.notConnected
            }
            try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
                waiters.append(cont)
            }
        }
        let start = buffer.index(buffer.startIndex, offsetBy: bufferCursor)
        let end = buffer.index(start, offsetBy: count)
        let slice = Data(buffer[start..<end])
        bufferCursor += count
        if bufferCursor >= 65_536 && bufferCursor * 2 >= buffer.count {
            buffer.removeSubrange(buffer.startIndex..<buffer.index(buffer.startIndex, offsetBy: bufferCursor))
            bufferCursor = 0
        }
        return slice
    }

    private func tearDownSocketOnly() {
        receiveTask?.cancel()
        receiveTask = nil
        rfbTask?.cancel()
        rfbTask = nil
        pingTask?.cancel()
        pingTask = nil
        for (_, t) in pingTimeouts { t.cancel() }
        pingTimeouts.removeAll()
        socketTask?.cancel(with: .goingAway, reason: nil)
        socketTask = nil
        let pending = waiters
        waiters.removeAll()
        for w in pending { w.resume(throwing: LoftWSError.notConnected) }
    }

    private func handleForbidden(for task: URLSessionWebSocketTask, reason: String) {
        guard socketTask === task else { return }
        closed = true
        tearDownSocketOnly()
        continuation?.yield(.forbidden(reason))
        continuation?.finish()
        continuation = nil
    }

    private func handleAuthRevoked(for task: URLSessionWebSocketTask) {
        guard socketTask === task else { return }
        let usedToken = activeAccessToken
        closed = true
        tearDownSocketOnly()
        continuation?.yield(.authRevoked(failedAccessToken: usedToken))
        continuation?.finish()
        continuation = nil
    }

    private func handleGatewayAuthRequired(for task: URLSessionWebSocketTask, url: URL) {
        guard socketTask === task else { return }
        closed = true
        tearDownSocketOnly()
        continuation?.yield(.gatewayAuthRequired(url))
        continuation?.finish()
        continuation = nil
    }

    private func handleDisconnect(for task: URLSessionWebSocketTask, reason: String) {
        guard socketTask === task else { return }
        closed = true
        tearDownSocketOnly()
        continuation?.yield(.disconnected(reason))
        continuation?.finish()
        continuation = nil
    }

    private func readUInt16(_ d: Data, at offset: Int) -> UInt16 {
        let i = d.index(d.startIndex, offsetBy: offset)
        return (UInt16(d[i]) << 8) | UInt16(d[d.index(after: i)])
    }

    private func readUInt32(_ d: Data, at offset: Int = 0) -> UInt32 {
        let i = d.index(d.startIndex, offsetBy: offset)
        return (UInt32(d[i]) << 24)
            | (UInt32(d[d.index(i, offsetBy: 1)]) << 16)
            | (UInt32(d[d.index(i, offsetBy: 2)]) << 8)
            | UInt32(d[d.index(i, offsetBy: 3)])
    }
}
