import Foundation

public enum TerminalStreamEvent: Sendable {
    case snapshot(text: String, reset: Bool, total: Int)
    case output(String)
    case exited(code: Int?, reason: String?)
    case disconnected(reason: String, closeCode: Int?)
}

/// Native `/ws/term` client over URLSessionWebSocketTask + Bearer authentication.
public actor LoftTerminalClient {
    private let apiClient: LoftAPIClient
    private let session: URLSession
    private var socketTask: URLSessionWebSocketTask?
    private var receiveTask: Task<Void, Never>?
    private var pingTask: Task<Void, Never>?
    private var pongTimeoutTask: Task<Void, Never>?
    private var activeAccessToken: String?
    private var activeBaseURL: URL?
    private var continuation: AsyncStream<TerminalStreamEvent>.Continuation?

    public init(apiClient: LoftAPIClient, session: URLSession = .shared) {
        self.apiClient = apiClient
        self.session = session
    }

    public func events() -> AsyncStream<TerminalStreamEvent> {
        continuation?.finish()
        return AsyncStream { continuation in
            self.continuation = continuation
        }
    }

    public func attach(terminalId: String, since: Int = -1) async throws {
        tearDownSocketOnly()
        let baseURL = await apiClient.currentBaseURL()
        let token = try await apiClient.validAccessToken()
        let headers = await apiClient.currentGatewayHeaders()
        self.activeAccessToken = token
        self.activeBaseURL = baseURL

        guard var components = URLComponents(url: baseURL, resolvingAgainstBaseURL: false) else {
            throw LoftWSError.notConnected
        }
        components.scheme = (components.scheme == "https") ? "wss" : "ws"
        components.path = "/ws/term"
        components.queryItems = [
            URLQueryItem(name: "id", value: terminalId),
            URLQueryItem(name: "since", value: String(since))
        ]
        guard let wsURL = components.url else { throw LoftWSError.notConnected }

        var request = URLRequest(url: wsURL, timeoutInterval: 15)
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        for (k, v) in headers { request.setValue(v, forHTTPHeaderField: k) }
        LoftURLBuilder.attachGatewayCookies(from: session, for: baseURL, to: &request)

        let task = session.webSocketTask(with: request)
        self.socketTask = task
        task.resume()

        receiveTask = Task { [weak self] in
            while !Task.isCancelled {
                do {
                    let message = try await task.receive()
                    guard let self else { return }
                    await self.markInboundLiveness(for: task)
                    if case .string(let text) = message, let data = text.data(using: .utf8) {
                        await self.handleFrame(data)
                    }
                } catch {
                    let closeCode = task.closeCode.rawValue
                    let httpResp = task.response as? HTTPURLResponse
                    let httpStatus = httpResp?.statusCode
                    let closeReason = task.closeReason.flatMap { String(data: $0, encoding: .utf8) }
                    var resolvedCode: Int? = closeCode == 0 ? nil : closeCode
                    var msg = (closeReason?.isEmpty == false ? closeReason! : error.localizedDescription)
                    if httpStatus == 401 {
                        resolvedCode = 4401
                        msg = "登录凭据已失效"
                    } else if let httpResp, let baseURL = await self?.activeBaseURL,
                              LoftAPIClient.isGatewayRedirectResponse(httpResp, baseURL: baseURL) {
                        resolvedCode = 4403
                        msg = "需要重新完成网关登录"
                    }
                    await self?.handleDisconnect(for: task, reason: msg, closeCode: resolvedCode)
                    return
                }
            }
        }

        pingTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(15))
                guard let self, !Task.isCancelled else { return }
                await self.sendPing(on: task)
            }
        }
    }

    public func lastAccessToken() -> String? {
        activeAccessToken
    }

    private func sendPing(on task: URLSessionWebSocketTask, pongTimeoutSeconds: Double = 10) async {
        guard socketTask === task else { return }
        Task { [weak self] in
            await self?.sendRaw(["t": "ping"])
        }
        pongTimeoutTask?.cancel()
        pongTimeoutTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(pongTimeoutSeconds))
            guard let self, !Task.isCancelled else { return }
            await self.handleDisconnect(for: task, reason: "终端心跳超时", closeCode: nil)
        }
        task.sendPing { [weak self] error in
            Task {
                await self?.handlePingResult(for: task, error: error)
            }
        }
    }

    private func handlePingResult(for task: URLSessionWebSocketTask, error: Error?) {
        guard socketTask === task else { return }
        pongTimeoutTask?.cancel()
        pongTimeoutTask = nil
        if let error {
            handleDisconnect(for: task, reason: error.localizedDescription, closeCode: nil)
        }
    }

    private func markInboundLiveness(for task: URLSessionWebSocketTask) {
        guard socketTask === task else { return }
        pongTimeoutTask?.cancel()
        pongTimeoutTask = nil
    }

    public func sendInput(_ text: String) async {
        await sendRaw(["t": "i", "d": text])
    }

    public func resize(cols: Int, rows: Int) async {
        let c = max(20, min(500, cols))
        let r = max(5, min(200, rows))
        await sendRaw(["t": "r", "c": c, "r": r])
    }

    public func disconnect() {
        tearDownSocketOnly()
        continuation?.finish()
        continuation = nil
    }

    private func tearDownSocketOnly() {
        receiveTask?.cancel()
        receiveTask = nil
        pingTask?.cancel()
        pingTask = nil
        pongTimeoutTask?.cancel()
        pongTimeoutTask = nil
        socketTask?.cancel(with: .goingAway, reason: nil)
        socketTask = nil
    }

    private func handleDisconnect(for task: URLSessionWebSocketTask, reason: String, closeCode: Int?) {
        guard socketTask === task else { return }
        tearDownSocketOnly()
        continuation?.yield(.disconnected(reason: reason, closeCode: closeCode))
        continuation?.finish()
        continuation = nil
    }

    private func sendRaw(_ dict: [String: Any]) async {
        guard let task = socketTask,
              let data = try? JSONSerialization.data(withJSONObject: dict),
              let text = String(data: data, encoding: .utf8) else {
            return
        }
        try? await task.send(.string(text))
    }

    private func handleFrame(_ data: Data) {
        guard let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let type = obj["t"] as? String else {
            return
        }
        switch type {
        case "a":
            let reset = obj["reset"] as? Bool ?? false
            let text = obj["d"] as? String ?? ""
            let total = (obj["total"] as? NSNumber)?.intValue ?? text.utf8.count
            continuation?.yield(.snapshot(text: text, reset: reset, total: total))
        case "o":
            if let text = obj["d"] as? String {
                continuation?.yield(.output(text))
            }
        case "x":
            let code = (obj["code"] as? NSNumber)?.intValue
            let reason = obj["reason"] as? String
            continuation?.yield(.exited(code: code, reason: reason))
        default:
            break
        }
    }
}
