import Foundation

public enum LoftWSEvent: Sendable {
    case connected(epoch: String, seq: Int64, version: String?)
    case disconnected(reason: String, authRevoked: Bool)
    case replay(convKey: String, reset: Bool, latestConvSeq: Int64?, seq: Int64, busy: Bool)
    case streamDelta(convKey: String, text: String)
    case conversationUpdated(convKey: String, title: String?, busy: Bool?)
    case rawFrame(type: String, payload: Data)
}

public enum LoftWSError: Error, LocalizedError {
    case notConnected
    case ackTimeout
    case serverRejected(String)

    public var errorDescription: String? {
        switch self {
        case .notConnected: return "WebSocket 尚未连接"
        case .ackTimeout: return "服务器响应超时"
        case .serverRejected(let msg): return msg
        }
    }
}

/// Native URLSessionWebSocketTask client with Bearer auth, fast ping liveness,
/// idempotent `clientMsgId` send, and NWPathMonitor-driven fast reconnect.
public actor LoftWebSocketClient {
    private let apiClient: LoftAPIClient
    private let session: URLSession
    private var socketTask: URLSessionWebSocketTask?
    private var receiveTask: Task<Void, Never>?
    private var pingTask: Task<Void, Never>?
    private var nextRequestId: Int = 0
    private var waiters: [Int: CheckedContinuation<Void, Error>] = [:]
    private var continuation: AsyncStream<LoftWSEvent>.Continuation?
    private var stopped = false
    public private(set) var currentEpoch: String?

    public init(apiClient: LoftAPIClient, session: URLSession = .shared) {
        self.apiClient = apiClient
        self.session = session
    }

    public func events() -> AsyncStream<LoftWSEvent> {
        AsyncStream { continuation in
            self.continuation = continuation
        }
    }

    public func connect() async throws {
        stopped = false
        tearDownSocketOnly()

        let baseURL = await apiClient.currentBaseURL()
        let token = try await apiClient.validAccessToken()
        let headers = await apiClient.currentGatewayHeaders()

        guard var components = URLComponents(url: baseURL, resolvingAgainstBaseURL: false) else {
            throw LoftWSError.notConnected
        }
        components.scheme = (components.scheme == "https") ? "wss" : "ws"
        components.path = "/ws"
        guard let wsURL = components.url else {
            throw LoftWSError.notConnected
        }

        var request = URLRequest(url: wsURL, timeoutInterval: 15)
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        for (k, v) in headers {
            request.setValue(v, forHTTPHeaderField: k)
        }

        let task = session.webSocketTask(with: request)
        self.socketTask = task
        task.resume()

        startReceiveLoop(for: task)
        startPingLoop(for: task)
    }

    public func disconnect() {
        stopped = true
        tearDownSocketOnly()
    }

    public func subscribe(convKey: String, since: Int64) async throws {
        var frame: [String: Any] = ["t": "sub", "key": convKey, "since": since]
        if let epoch = currentEpoch {
            frame["epoch"] = epoch
        }
        try await sendRequest(frame)
    }

    public func sendMessage(convKey: String, text: String, clientMsgId: String) async throws {
        let frame: [String: Any] = [
            "t": "send",
            "key": convKey,
            "text": text,
            "clientMsgId": clientMsgId
        ]
        try await sendRequest(frame)
    }

    public func sendPresence(visible: Bool, foreground: Bool, viewingKey: String) async {
        let frame: [String: Any] = [
            "t": "presence",
            "visible": visible,
            "foreground": foreground,
            "key": viewingKey
        ]
        await sendRaw(frame)
    }

    // MARK: - Internals

    private func tearDownSocketOnly() {
        receiveTask?.cancel()
        receiveTask = nil
        pingTask?.cancel()
        pingTask = nil
        socketTask?.cancel(with: .goingAway, reason: nil)
        socketTask = nil
        let pending = waiters
        waiters.removeAll()
        for waiter in pending.values {
            waiter.resume(throwing: LoftWSError.notConnected)
        }
    }

    private func startPingLoop(for task: URLSessionWebSocketTask) {
        pingTask?.cancel()
        pingTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(12))
                guard let self, !Task.isCancelled else { return }
                await self.sendPing(on: task)
            }
        }
    }

    private func sendPing(on task: URLSessionWebSocketTask) async {
        guard socketTask === task else { return }
        await sendRaw(["t": "ping"])
        task.sendPing { [weak self] error in
            if let error {
                Task {
                    await self?.handleDisconnect(for: task, reason: error.localizedDescription, authRevoked: false)
                }
            }
        }
    }

    private func startReceiveLoop(for task: URLSessionWebSocketTask) {
        receiveTask?.cancel()
        receiveTask = Task { [weak self] in
            while !Task.isCancelled {
                do {
                    let message = try await task.receive()
                    guard let self else { return }
                    switch message {
                    case .string(let text):
                        if let data = text.data(using: .utf8) {
                            await self.handleTextFrame(data)
                        }
                    case .data(let data):
                        await self.handleTextFrame(data)
                    @unknown default:
                        break
                    }
                } catch {
                    guard let self else { return }
                    let closeCode = task.closeCode.rawValue
                    await self.handleDisconnect(
                        for: task,
                        reason: error.localizedDescription,
                        authRevoked: closeCode == 4401
                    )
                    return
                }
            }
        }
    }

    private func handleDisconnect(for task: URLSessionWebSocketTask, reason: String, authRevoked: Bool) {
        guard socketTask === task else { return }
        tearDownSocketOnly()
        if !stopped {
            continuation?.yield(.disconnected(reason: reason, authRevoked: authRevoked))
        }
    }

    private func handleTextFrame(_ data: Data) {
        guard let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let type = object["t"] as? String else {
            return
        }

        switch type {
        case "hello":
            let epoch = object["epoch"] as? String ?? ""
            let seq = (object["seq"] as? NSNumber)?.int64Value ?? 0
            let version = object["version"] as? String
            self.currentEpoch = epoch
            continuation?.yield(.connected(epoch: epoch, seq: seq, version: version))

        case "ack":
            if let rid = (object["rid"] as? NSNumber)?.intValue,
               let waiter = waiters.removeValue(forKey: rid) {
                let ok = object["ok"] as? Bool ?? false
                if ok {
                    waiter.resume()
                } else {
                    let err = object["error"] as? String ?? "请求被拒绝"
                    waiter.resume(throwing: LoftWSError.serverRejected(err))
                }
            }

        case "replay":
            let convKey = object["key"] as? String ?? ""
            let reset = object["reset"] as? Bool ?? false
            let latestConvSeq = (object["latestConvSeq"] as? NSNumber)?.int64Value
            let seq = (object["seq"] as? NSNumber)?.int64Value ?? 0
            let busy = object["busy"] as? Bool ?? false
            continuation?.yield(.replay(convKey: convKey, reset: reset, latestConvSeq: latestConvSeq, seq: seq, busy: busy))

        case "ev":
            if let convKey = object["key"] as? String,
               let ev = object["ev"] as? [String: Any],
               let evType = ev["type"] as? String,
               evType == "delta",
               let delta = ev["text"] as? String {
                continuation?.yield(.streamDelta(convKey: convKey, text: delta))
            } else {
                continuation?.yield(.rawFrame(type: type, payload: data))
            }

        case "conv":
            if let info = object["info"] as? [String: Any],
               let key = info["key"] as? String {
                continuation?.yield(.conversationUpdated(
                    convKey: key,
                    title: info["title"] as? String,
                    busy: info["busy"] as? Bool
                ))
            }

        default:
            continuation?.yield(.rawFrame(type: type, payload: data))
        }
    }

    private func sendRaw(_ dict: [String: Any]) async {
        guard let task = socketTask,
              let data = try? JSONSerialization.data(withJSONObject: dict),
              let text = String(data: data, encoding: .utf8) else {
            return
        }
        try? await task.send(.string(text))
    }

    private func sendRequest(_ dict: [String: Any], timeoutSeconds: Double = 15) async throws {
        guard let task = socketTask else {
            throw LoftWSError.notConnected
        }
        nextRequestId += 1
        let rid = nextRequestId
        var mutable = dict
        mutable["rid"] = rid

        let data = try JSONSerialization.data(withJSONObject: mutable)
        guard let text = String(data: data, encoding: .utf8) else {
            throw LoftWSError.notConnected
        }

        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            waiters[rid] = continuation
            Task {
                do {
                    try await task.send(.string(text))
                } catch {
                    if let waiter = self.waiters.removeValue(forKey: rid) {
                        waiter.resume(throwing: error)
                    }
                }
            }
            Task {
                try? await Task.sleep(for: .seconds(timeoutSeconds))
                if let waiter = self.waiters.removeValue(forKey: rid) {
                    waiter.resume(throwing: LoftWSError.ackTimeout)
                }
            }
        }
    }
}
