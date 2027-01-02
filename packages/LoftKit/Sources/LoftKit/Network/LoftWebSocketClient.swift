import Foundation

public enum LoftWSEvent: Sendable {
    case connected(epoch: String, seq: Int64, version: String?)
    case disconnected(reason: String, authRevoked: Bool, failedAccessToken: String?)
    case gatewayAuthRequired(URL)
    case forbidden(String)
    case replay(convKey: String, reset: Bool, latestConvSeq: Int64?, seq: Int64, busy: Bool, pending: [InteractionRecord])
    case hubSeq(convKey: String, seq: Int64)
    case streamDelta(convKey: String, text: String)
    case streamText(convKey: String, text: String)
    case streamStep(convKey: String, kind: String, text: String)
    case streamStatus(convKey: String, text: String)
    case streamState(convKey: String, busy: Bool)
    case streamResult(convKey: String, text: String, footer: String?, anchor: String?, at: Int64?, agent: String?, model: String?)
    case streamError(convKey: String, message: String)
    case streamInterrupted(convKey: String, text: String)
    case streamUser(ChatMessage, queued: Bool, supplement: Bool, fromWeb: Bool)
    case queueState(convKey: String, id: String, state: String)
    case userAnchor(convKey: String, id: String, anchor: String)
    case historyReset(convKey: String)
    case conversationUpdated(BootstrapConversationDTO)
    case turnUpdated(convKey: String, turnId: String?, steerId: String? = nil, startedAt: Int64? = nil)
    case interactionUpdated(InteractionRecord)
    case channelMessage(channelId: String, message: ChannelMessage)
    case channelMessageDeleted(channelId: String, messageId: String)
    case channelDelta(channelId: String, messageId: String, botId: String, delta: String, topicId: String?)
    case channelStep(channelId: String, messageId: String, botId: String, kind: String, text: String, topicId: String?)
    case channelSchedule(channelId: String, items: [ChannelScheduleItem], delegations: [SettingValue]?)
    case channelTask(channelId: String, task: SettingValue)
    case channelsChanged(channelId: String?)
    case botsChanged(botId: String?)
    case notice(title: String, body: String, convKey: String)
    case realtimeAudio(Data)
    case realtimeEvent(convKey: String, type: String, role: String?, text: String?)
    case rawFrame(type: String, payload: Data)
}

public struct WSMessageAck: Decodable, Sendable {
    public let reply: String?
    public let info: BootstrapConversationDTO?

    public init(reply: String? = nil, info: BootstrapConversationDTO? = nil) {
        self.reply = reply
        self.info = info
    }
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
/// idempotent `clientMsgId` send, group channels, and batch approval / question interactions.
public actor LoftWebSocketClient {
    private let apiClient: LoftAPIClient
    private let session: URLSession
    private var socketTask: URLSessionWebSocketTask?
    private var receiveTask: Task<Void, Never>?
    private var pingTask: Task<Void, Never>?
    private var pingSequence: UInt64 = 0
    private var pingTimeouts: [UInt64: Task<Void, Never>] = [:]
    private var livenessWaiters: [(seq: UInt64, continuation: CheckedContinuation<Bool, Never>)] = []
    private var helloTimeoutTask: Task<Void, Never>?
    private var nextRequestId: Int = 0
    private var waiters: [Int: CheckedContinuation<Data, Error>] = [:]
    private var continuation: AsyncStream<LoftWSEvent>.Continuation?
    private var pendingEvents: [LoftWSEvent] = []
    private var receivedHello = false
    private var stopped = false
    private var activeAccessToken: String?
    private var activeBaseURL: URL?
    private var deliveredSeq: [String: Int64] = [:]
    public private(set) var currentEpoch: String?

    public init(apiClient: LoftAPIClient, session: URLSession = .shared) {
        self.apiClient = apiClient
        self.session = session
    }

    public func events() -> AsyncStream<LoftWSEvent> {
        continuation?.finish()
        let buffered = pendingEvents
        pendingEvents.removeAll()
        return AsyncStream { continuation in
            self.continuation = continuation
            for event in buffered {
                continuation.yield(event)
            }
        }
    }

    private func emit(_ event: LoftWSEvent) {
        if let continuation {
            continuation.yield(event)
        } else {
            if pendingEvents.count >= 64 {
                pendingEvents.removeFirst()
            }
            pendingEvents.append(event)
        }
    }

    public func connect() async throws {
        stopped = false
        tearDownSocketOnly()

        let token = try await apiClient.validAccessToken()
        let ep = await apiClient.currentEndpoint()
        let baseURL = ep.baseURL
        guard let wsURL = LoftURLBuilder.buildWebSocketURL(baseURL: baseURL, path: "/ws") else {
            throw LoftWSError.notConnected
        }
        let headers = ep.validatedWebSocketHeaders(for: wsURL)
        self.activeAccessToken = token
        self.activeBaseURL = baseURL

        var request = URLRequest(url: wsURL, timeoutInterval: 15)
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        for (k, v) in headers {
            request.setValue(v, forHTTPHeaderField: k)
        }
        // Forward per-server gateway cookies (e.g. Cloudflare Access `CF_Authorization`) explicitly on wss:// upgrade.
        LoftURLBuilder.attachGatewayCookies(from: session, for: wsURL, to: &request)

        let task = session.webSocketTask(with: request)
        self.socketTask = task
        self.receivedHello = false
        task.resume()

        startReceiveLoop(for: task)
        startPingLoop(for: task)
        startHelloWatchdog(for: task)
    }

    public func disconnect() {
        stopped = true
        tearDownSocketOnly()
        pendingEvents.removeAll()
        continuation?.finish()
        continuation = nil
    }

    public func subscribe(convKey: String, since: Int64) async throws {
        var frame: [String: Any] = ["t": "sub", "key": convKey, "since": since]
        if let epoch = currentEpoch {
            frame["epoch"] = epoch
        }
        try await sendRequest(frame)
    }

    public func unsubscribe(convKey: String) async {
        deliveredSeq[convKey] = nil
        await sendRaw(["t": "unsub", "key": convKey])
    }

    public func subscribeChannel(channelId: String) async throws {
        try await sendRequest(["t": "ch-sub", "channelId": channelId])
    }

    public func unsubscribeChannel(channelId: String) async {
        await sendRaw(["t": "ch-unsub", "channelId": channelId])
    }

    @discardableResult
    public func sendMessage(
        convKey: String,
        text: String,
        clientMsgId: String,
        uploads: [String] = [],
        skipCommand: Bool = false
    ) async throws -> WSMessageAck {
        var frame: [String: Any] = [
            "t": "send",
            "key": convKey,
            "text": text,
            "clientMsgId": clientMsgId
        ]
        if !uploads.isEmpty {
            frame["uploads"] = uploads
        }
        if skipCommand {
            frame["skipCommand"] = true
        }
        let ackData = try await sendRequest(frame, timeoutSeconds: 45)
        return (try? JSONDecoder().decode(WSMessageAck.self, from: ackData)) ?? WSMessageAck()
    }

    public func steer(convKey: String, text: String, steerId: String) async throws {
        try await sendRequest(["t": "send", "key": convKey, "text": text, "mode": "steer", "steerId": steerId], timeoutSeconds: 45)
    }

    public func decideInteraction(id: String, decision: String) async throws {
        try await sendRequest([
            "t": "ix",
            "op": "decide",
            "id": id,
            "decision": decision
        ])
    }

    public func decideBatchInteractions(ids: [String], decision: String) async throws {
        try await sendRequest([
            "t": "ix",
            "op": "decide-batch",
            "ids": ids,
            "decision": decision
        ])
    }

    public func selectQuestionOption(id: String, questionIndex: Int, optionIndex: Int, selected: Bool) async throws {
        try await sendRequest([
            "t": "ix",
            "op": "select",
            "id": id,
            "q": questionIndex,
            "o": optionIndex,
            "v": selected
        ])
    }

    public func submitQuestion(id: String) async throws {
        try await sendRequest(["t": "ix", "op": "submit", "id": id])
    }

    public func skipQuestion(id: String) async throws {
        try await sendRequest(["t": "ix", "op": "skip", "id": id])
    }

    public func answerQuestionText(id: String, text: String) async throws {
        try await sendRequest(["t": "ix", "op": "text", "id": id, "text": text])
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

    public func startRealtimeVoice(convKey: String, voice: String? = nil, language: String? = nil) async throws {
        var frame: [String: Any] = ["t": "rt", "op": "start", "key": convKey]
        if let voice, !voice.isEmpty { frame["voice"] = voice }
        if let language, !language.isEmpty { frame["language"] = language }
        try await sendRequest(frame, timeoutSeconds: 20)
    }

    public func stopRealtimeVoice(convKey: String) async throws {
        try await sendRequest(["t": "rt", "op": "stop", "key": convKey], timeoutSeconds: 10)
    }

    public func sendRealtimeAudio(_ pcm24kMonoInt16: Data) async {
        guard let task = socketTask, !pcm24kMonoInt16.isEmpty else { return }
        try? await task.send(.data(pcm24kMonoInt16))
    }

    // MARK: - Internals

    private func tearDownSocketOnly() {
        receiveTask?.cancel()
        receiveTask = nil
        pingTask?.cancel()
        pingTask = nil
        for (_, timeoutTask) in pingTimeouts {
            timeoutTask.cancel()
        }
        pingTimeouts.removeAll()
        let liveness = livenessWaiters
        livenessWaiters.removeAll()
        for waiter in liveness {
            waiter.continuation.resume(returning: false)
        }
        helloTimeoutTask?.cancel()
        helloTimeoutTask = nil
        receivedHello = false
        socketTask?.cancel(with: .goingAway, reason: nil)
        socketTask = nil
        let pending = waiters
        waiters.removeAll()
        for waiter in pending.values {
            waiter.resume(throwing: LoftWSError.notConnected)
        }
    }

    private func startHelloWatchdog(for task: URLSessionWebSocketTask, timeoutSeconds: Double = 12) {
        helloTimeoutTask?.cancel()
        helloTimeoutTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(timeoutSeconds))
            guard let self, !Task.isCancelled else { return }
            await self.handleHelloTimeout(for: task)
        }
    }

    private func handleHelloTimeout(for task: URLSessionWebSocketTask) {
        guard socketTask === task, !receivedHello else { return }
        handleDisconnect(for: task, reason: "WebSocket 握手超时", authRevoked: false)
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

    /// Immediately probes the current socket for liveness (e.g. after macOS wake from sleep)
    /// and awaits the actual pong / inbound-frame confirmation (`true` = alive, `false` = dead/timed out).
    @discardableResult
    public func probeLivenessNow(timeoutSeconds: Double = 6) async -> Bool {
        guard let task = socketTask, !stopped else { return false }
        return await withCheckedContinuation { continuation in
            let seq = sendPing(on: task, pongTimeoutSeconds: timeoutSeconds)
            livenessWaiters.append((seq: seq, continuation: continuation))
        }
    }

    @discardableResult
    private func sendPing(on task: URLSessionWebSocketTask, pongTimeoutSeconds: Double = 10) -> UInt64 {
        guard socketTask === task else { return pingSequence }
        pingSequence &+= 1
        let seq = pingSequence
        // Fire app-level ping without blocking the actor on a stalled send buffer.
        Task { [weak self] in
            await self?.sendRaw(["t": "ping"])
        }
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
        return seq
    }

    private func resolveLivenessWaiters(upTo maxSeq: UInt64?, alive: Bool) {
        if let maxSeq {
            var remaining: [(seq: UInt64, continuation: CheckedContinuation<Bool, Never>)] = []
            for waiter in livenessWaiters {
                if waiter.seq <= maxSeq {
                    waiter.continuation.resume(returning: alive)
                } else {
                    remaining.append(waiter)
                }
            }
            livenessWaiters = remaining
        } else {
            let pending = livenessWaiters
            livenessWaiters.removeAll()
            for waiter in pending {
                waiter.continuation.resume(returning: alive)
            }
        }
    }

    private func clearPingTimeoutsUpTo(_ maxSeq: UInt64?) {
        if let maxSeq {
            for (seq, task) in pingTimeouts where seq <= maxSeq {
                task.cancel()
                pingTimeouts.removeValue(forKey: seq)
            }
        } else {
            for (_, task) in pingTimeouts { task.cancel() }
            pingTimeouts.removeAll()
        }
    }

    private func handlePingResult(for task: URLSessionWebSocketTask, seq: UInt64, error: Error?) {
        guard socketTask === task else { return }
        // Ignore stale callbacks for pings already satisfied by inbound traffic or earlier pongs.
        guard let timeoutTask = pingTimeouts.removeValue(forKey: seq) else { return }
        timeoutTask.cancel()
        if let error {
            clearPingTimeoutsUpTo(nil)
            handleDisconnect(for: task, reason: error.localizedDescription, authRevoked: false)
        } else {
            clearPingTimeoutsUpTo(seq)
            resolveLivenessWaiters(upTo: seq, alive: true)
        }
    }

    private func handlePongTimeout(for task: URLSessionWebSocketTask, seq: UInt64) {
        guard socketTask === task, pingTimeouts.removeValue(forKey: seq) != nil else { return }
        handleDisconnect(for: task, reason: "WebSocket 心跳超时", authRevoked: false)
    }

    private func markInboundLiveness(for task: URLSessionWebSocketTask) {
        guard socketTask === task else { return }
        let confirmedSeq = pingSequence
        clearPingTimeoutsUpTo(confirmedSeq)
        resolveLivenessWaiters(upTo: confirmedSeq, alive: true)
    }

    private func startReceiveLoop(for task: URLSessionWebSocketTask) {
        receiveTask?.cancel()
        receiveTask = Task { [weak self] in
            while !Task.isCancelled {
                do {
                    let message = try await task.receive()
                    guard let self else { return }
                    await self.markInboundLiveness(for: task)
                    switch message {
                    case .string(let text):
                        if let data = text.data(using: .utf8) {
                            await self.handleTextFrame(data)
                        }
                    case .data(let data):
                        await self.handleBinaryFrame(data)
                    @unknown default:
                        break
                    }
                } catch {
                    guard let self else { return }
                    let closeCode = task.closeCode.rawValue
                    let httpResp = task.response as? HTTPURLResponse
                    let httpStatus = httpResp?.statusCode
                    if let httpResp, let baseURL = await self.activeBaseURL,
                       LoftAPIClient.isGatewayRedirectResponse(httpResp, baseURL: baseURL) {
                        await self.handleGatewayAuthRequired(for: task, url: baseURL)
                        return
                    }
                    if closeCode == 4403 || httpStatus == 403 {
                        let closeReason = task.closeReason.flatMap { String(data: $0, encoding: .utf8) }
                        let msg = (closeReason?.isEmpty == false ? closeReason! : "当前账号无访问权限")
                        await self.handleForbidden(for: task, reason: msg)
                        return
                    }
                    await self.handleDisconnect(
                        for: task,
                        reason: error.localizedDescription,
                        authRevoked: closeCode == 4401 || httpStatus == 401
                    )
                    return
                }
            }
        }
    }

    private func handleGatewayAuthRequired(for task: URLSessionWebSocketTask, url: URL) {
        guard socketTask === task else { return }
        tearDownSocketOnly()
        if !stopped {
            emit(.gatewayAuthRequired(url))
        }
    }

    private func handleForbidden(for task: URLSessionWebSocketTask, reason: String) {
        guard socketTask === task else { return }
        tearDownSocketOnly()
        if !stopped {
            emit(.forbidden(reason))
        }
    }

    private func handleDisconnect(for task: URLSessionWebSocketTask, reason: String, authRevoked: Bool) {
        guard socketTask === task else { return }
        let usedToken = activeAccessToken
        tearDownSocketOnly()
        if !stopped {
            emit(.disconnected(reason: reason, authRevoked: authRevoked, failedAccessToken: usedToken))
        }
    }

    private func handleBinaryFrame(_ data: Data) {
        emit(.realtimeAudio(data))
    }

    func handleTextFrame(_ data: Data) {
        guard let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let type = object["t"] as? String else {
            return
        }

        let decoder = JSONDecoder()

        switch type {
        case "hello":
            let epoch = object["epoch"] as? String ?? ""
            let seq = (object["seq"] as? NSNumber)?.int64Value ?? 0
            let version = object["version"] as? String
            deliveredSeq.removeAll()
            self.currentEpoch = epoch
            self.receivedHello = true
            self.helloTimeoutTask?.cancel()
            self.helloTimeoutTask = nil
            emit(.connected(epoch: epoch, seq: seq, version: version))

        case "ack":
            if let rid = (object["rid"] as? NSNumber)?.intValue,
               let waiter = waiters.removeValue(forKey: rid) {
                let ok = object["ok"] as? Bool ?? false
                if ok {
                    waiter.resume(returning: data)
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
            var pendingList: [InteractionRecord] = []
            if let pendingRaw = object["pending"],
               let pData = try? JSONSerialization.data(withJSONObject: pendingRaw),
               let decoded = try? decoder.decode([InteractionRecord].self, from: pData) {
                pendingList = decoded
            }
            // The replay cursor describes the end of the batch, not its beginning.
            if reset {
                deliveredSeq[convKey] = nil
            } else {
                for env in object["events"] as? [[String: Any]] ?? [] {
                    emitEnvelope(env, convKey: convKey, rawData: data)
                }
                deliveredSeq[convKey] = max(deliveredSeq[convKey] ?? 0, seq)
            }
            continuation?.yield(.replay(convKey: convKey, reset: reset, latestConvSeq: latestConvSeq, seq: seq, busy: busy, pending: pendingList))

        case "ev":
            if let convKey = object["key"] as? String {
                emitEnvelope(object, convKey: convKey, rawData: data)
            }

        case "conv":
            struct Frame: Decodable { let info: BootstrapConversationDTO }
            if let frame = try? decoder.decode(Frame.self, from: data) {
                continuation?.yield(.conversationUpdated(frame.info))
            }

        case "pong":
            let confirmedSeq = pingSequence
            clearPingTimeoutsUpTo(confirmedSeq)
            resolveLivenessWaiters(upTo: confirmedSeq, alive: true)

        case "ix", "ch-ix":
            if let ixRaw = object["interaction"],
               let ixData = try? JSONSerialization.data(withJSONObject: ixRaw),
               let record = try? decoder.decode(InteractionRecord.self, from: ixData) {
                emit(.interactionUpdated(record))
            }

        case "ch-msg":
            if let channelId = object["channelId"] as? String,
               let msgRaw = object["message"],
               let msgData = try? JSONSerialization.data(withJSONObject: msgRaw),
               let msg = try? decoder.decode(ChannelMessage.self, from: msgData) {
                continuation?.yield(.channelMessage(channelId: channelId, message: msg))
            }

        case "ch-msg-del":
            if let channelId = object["channelId"] as? String, let messageId = object["messageId"] as? String {
                continuation?.yield(.channelMessageDeleted(channelId: channelId, messageId: messageId))
            }

        case "ch-delta":
            if let channelId = object["channelId"] as? String,
               let messageId = object["messageId"] as? String,
               let botId = object["botId"] as? String,
               let delta = object["delta"] as? String {
                let topicId = object["topicId"] as? String
                continuation?.yield(.channelDelta(channelId: channelId, messageId: messageId, botId: botId, delta: delta, topicId: topicId))
            }

        case "ch-step":
            if let channelId = object["channelId"] as? String,
               let messageId = object["messageId"] as? String,
               let botId = object["botId"] as? String,
               let kind = object["kind"] as? String,
               let text = object["text"] as? String {
                let topicId = object["topicId"] as? String
                continuation?.yield(.channelStep(channelId: channelId, messageId: messageId, botId: botId, kind: kind, text: text, topicId: topicId))
            }

        case "ch-schedule":
            struct Schedule: Decodable {
                let channelId: String
                let schedule: [ChannelScheduleItem]
                let delegations: [SettingValue]?
            }
            if let frame = try? decoder.decode(Schedule.self, from: data) {
                continuation?.yield(.channelSchedule(channelId: frame.channelId, items: frame.schedule, delegations: frame.delegations))
            }
        case "ch-task":
            struct Update: Decodable { let channelId: String; let task: SettingValue }
            if let frame = try? decoder.decode(Update.self, from: data), frame.task["id"].string != nil {
                continuation?.yield(.channelTask(channelId: frame.channelId, task: frame.task))
            }

        case "channels":
            continuation?.yield(.channelsChanged(channelId: object["channelId"] as? String))

        case "bots":
            continuation?.yield(.botsChanged(botId: object["botId"] as? String))

        case "notice":
            if let title = object["title"] as? String,
               let body = object["body"] as? String {
                let key = object["key"] as? String ?? ""
                continuation?.yield(.notice(title: title, body: body, convKey: key))
            }

        case "rt":
            if let convKey = object["key"] as? String,
               let ev = object["ev"] as? [String: Any],
               let evType = ev["type"] as? String {
                let role = ev["role"] as? String
                let text = (ev["delta"] as? String) ?? (ev["text"] as? String) ?? (ev["reason"] as? String) ?? (ev["message"] as? String)
                continuation?.yield(.realtimeEvent(convKey: convKey, type: evType, role: role, text: text))
            }

        default:
            continuation?.yield(.rawFrame(type: type, payload: data))
        }
    }

    private func emitEnvelope(_ envelope: [String: Any], convKey: String, rawData: Data) {
        guard let ev = envelope["ev"] as? [String: Any], let evType = ev["type"] as? String else {
            continuation?.yield(.rawFrame(type: "ev", payload: rawData))
            return
        }
        // A second subscription can overlap in-flight live frames for this conversation.
        let seq = (envelope["seq"] as? NSNumber)?.int64Value
        if let seq, seq <= (deliveredSeq[convKey] ?? 0) { return }
        defer {
            if let seq {
                deliveredSeq[convKey] = seq
                continuation?.yield(.hubSeq(convKey: convKey, seq: seq))
            }
        }
        switch evType {
        case "delta":
            if let delta = ev["text"] as? String {
                continuation?.yield(.streamDelta(convKey: convKey, text: delta))
            }
        case "text":
            if let text = ev["text"] as? String, !text.isEmpty {
                continuation?.yield(.streamText(convKey: convKey, text: text))
            }
        case "step":
            let kind = ev["kind"] as? String ?? "tool"
            let text = ev["text"] as? String ?? ""
            continuation?.yield(.streamStep(convKey: convKey, kind: kind, text: text))
        case "status":
            let text = ev["text"] as? String ?? ""
            continuation?.yield(.streamStatus(convKey: convKey, text: text))
        case "state":
            if let busy = ev["busy"] as? Bool {
                continuation?.yield(.streamState(convKey: convKey, busy: busy))
            }
        case "result":
            let text = ev["text"] as? String ?? ""
            let footer = ev["footer"] as? String
            continuation?.yield(.streamResult(convKey: convKey, text: text, footer: footer, anchor: ev["anchor"] as? String,
                at: (ev["at"] as? NSNumber)?.int64Value, agent: ev["agent"] as? String, model: ev["model"] as? String))
        case "error":
            let msg = ev["message"] as? String ?? ev["text"] as? String ?? "执行出错"
            continuation?.yield(.streamError(convKey: convKey, message: msg))
        case "notice" where ev["interrupted"] as? Bool == true:
            continuation?.yield(.streamInterrupted(convKey: convKey, text: ev["text"] as? String ?? "已中断。"))
        case "user":
            guard let id = ev["id"] as? String else { return }
            let files = (ev["files"] ?? ev["attachments"]).flatMap { try? JSONSerialization.data(withJSONObject: $0) }
                .flatMap { try? JSONDecoder().decode([AttachmentInfo].self, from: $0) } ?? []
            let message = ChatMessage(id: id, convKey: convKey, seq: 0, role: .user,
                text: ev["text"] as? String ?? "", attachments: files, ts: (envelope["ts"] as? NSNumber)?.int64Value ?? 0)
            let origin = ev["origin"] as? [String: Any]
            continuation?.yield(.streamUser(message, queued: ev["queued"] as? Bool == true,
                supplement: ev["supplement"] as? Bool == true, fromWeb: origin?["channel"] as? String == "web"))
        case "user_anchor":
            if let id = ev["id"] as? String, let anchor = ev["anchor"] as? String {
                continuation?.yield(.userAnchor(convKey: convKey, id: id, anchor: anchor))
            }
        case "queue":
            if let id = ev["id"] as? String, let state = ev["state"] as? String {
                continuation?.yield(.queueState(convKey: convKey, id: id, state: state))
            }
        case "history_reset":
            continuation?.yield(.historyReset(convKey: convKey))
        case "turn_start":
            let turnId = (ev["turnId"] as? String) ?? (ev["id"] as? String)
            continuation?.yield(.turnUpdated(convKey: convKey, turnId: turnId, steerId: ev["steerId"] as? String,
                                             startedAt: (envelope["ts"] as? NSNumber)?.int64Value))
        default:
            continuation?.yield(.rawFrame(type: "ev:\(evType)", payload: rawData))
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

    @discardableResult
    private func sendRequest(_ dict: [String: Any], timeoutSeconds: Double = 15) async throws -> Data {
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

        return try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Data, Error>) in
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
