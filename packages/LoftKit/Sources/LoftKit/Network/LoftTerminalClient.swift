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

        let task = session.webSocketTask(with: request)
        self.socketTask = task
        task.resume()

        receiveTask = Task { [weak self] in
            while !Task.isCancelled {
                do {
                    let message = try await task.receive()
                    guard let self else { return }
                    if case .string(let text) = message, let data = text.data(using: .utf8) {
                        await self.handleFrame(data)
                    }
                } catch {
                    let code = task.closeCode.rawValue
                    let closeReason = task.closeReason.flatMap { String(data: $0, encoding: .utf8) }
                    let msg = (closeReason?.isEmpty == false ? closeReason! : error.localizedDescription)
                    await self?.handleDisconnect(for: task, reason: msg, closeCode: code == 0 ? nil : code)
                    return
                }
            }
        }

        pingTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(15))
                guard let self, !Task.isCancelled else { return }
                await self.sendRaw(["t": "ping"])
            }
        }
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
