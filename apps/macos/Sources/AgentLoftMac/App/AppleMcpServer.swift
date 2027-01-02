import AppKit
import CryptoKit
import Darwin
import Foundation
import LoftKit
import Network
import Observation
import Security

enum AppleMcpScope: String, Codable, CaseIterable, Sendable, Identifiable {
    case local
    case lan

    var id: String { rawValue }

    var label: String {
        switch self {
        case .local: return "仅本机"
        case .lan: return "局域网"
        }
    }
}

enum AppleMcpCopyFormat: String, Sendable {
    case token
    case header
    case claude
    case json
}

struct AppleMcpServerState: Equatable, Sendable {
    var running: Bool = false
    var scope: AppleMcpScope = .local
    var port: Int = 8823
    var localUrl: String = "http://127.0.0.1:8823/mcp"
    var lanUrls: [String] = []
    var error: String? = nil
}

struct AppleMcpHTTPRequest: Sendable {
    let method: String
    let path: String
    let headers: [String: String] // lowercase keys
    let body: Data
    let remoteIP: String
}

struct AppleMcpHTTPResponse: Sendable {
    let statusCode: Int
    let statusText: String
    let headers: [String: String]
    let body: Data

    static func json(_ status: Int, _ statusText: String, object: Any, extraHeaders: [String: String] = [:]) -> AppleMcpHTTPResponse {
        let data = (try? JSONSerialization.data(withJSONObject: object, options: [.withoutEscapingSlashes])) ?? Data("{}".utf8)
        var hdrs = extraHeaders
        hdrs["Content-Type"] = "application/json; charset=utf-8"
        return AppleMcpHTTPResponse(statusCode: status, statusText: statusText, headers: hdrs, body: data)
    }

    static func empty(_ status: Int, _ statusText: String, extraHeaders: [String: String] = [:]) -> AppleMcpHTTPResponse {
        AppleMcpHTTPResponse(statusCode: status, statusText: statusText, headers: extraHeaders, body: Data())
    }

    func serialized() -> Data {
        var lines = ["HTTP/1.1 \(statusCode) \(statusText)"]
        var allHeaders = headers
        allHeaders["Content-Length"] = String(body.count)
        allHeaders["Connection"] = "close"
        for (k, v) in allHeaders.sorted(by: { $0.key < $1.key }) {
            lines.append("\(k): \(v)")
        }
        var data = Data((lines.joined(separator: "\r\n") + "\r\n\r\n").utf8)
        data.append(body)
        return data
    }
}

/// Pure Swift Streamable HTTP MCP server (`POST /mcp`, JSON-RPC 2.0) backed by `Network.framework`.
/// Security & protocol parity with Electron `desktop/src/apple-mcp.js`:
/// - Bearer token (`alb_...`) persisted in Keychain vault, constant-time SHA-256 verification
/// - Browser `Origin` header rejection (DNS rebinding protection)
/// - Per-IP failed auth rate limiting (20 failures / 60s)
/// - 1 MB max body size, `POST /mcp` only
/// - Protocol versions `2025-06-18`, `2025-03-26`, `2024-11-05`
@MainActor
@Observable
final class AppleMcpServer {
    nonisolated static let defaultPort = 8823
    nonisolated static let maxBodyBytes = 1_048_576
    static let supportedProtocols = ["2025-06-18", "2025-03-26", "2024-11-05"]
    static let authFailureLimit = 20
    static let authFailureWindowSeconds: TimeInterval = 60

    private static let tokenAccount = "apple-mcp-token"

    private enum PrefKeys {
        static let scope = "agentLoft.apple.mcp.scope"
        static let port = "agentLoft.apple.mcp.port"
    }

    private(set) var state = AppleMcpServerState()

    private var credentialStore: CredentialStore = KeychainCredentialStore()
    private var enabledServicesProvider: (@MainActor () -> [String: Bool]) = { AppleServiceKind.defaultEnabledMap }
    private var bridgeRunner: (@MainActor ([String], Int) async throws -> Data)?

    private var cachedToken: String?
    private var listener: NWListener?
    private let networkQueue = DispatchQueue(label: "com.qijieinnet.agentloft.apple-mcp", qos: .userInitiated)
    private var authFailuresByIP: [String: [Date]] = [:]

    init() {
        let savedScope = AppleMcpScope(rawValue: UserDefaults.standard.string(forKey: PrefKeys.scope) ?? "") ?? .local
        let savedPort = UserDefaults.standard.integer(forKey: PrefKeys.port)
        let port = (1024...65535).contains(savedPort) ? savedPort : Self.defaultPort
        state.scope = savedScope
        state.port = port
        refreshEndpointURLs()
    }

    func configure(
        credentialStore: CredentialStore,
        enabledServicesProvider: @escaping @MainActor () -> [String: Bool],
        bridgeRunner: @escaping @MainActor ([String], Int) async throws -> Data
    ) {
        self.credentialStore = credentialStore
        self.enabledServicesProvider = enabledServicesProvider
        self.bridgeRunner = bridgeRunner
    }

    // MARK: - Lifecycle & Configuration

    func startIfNeeded() async {
        guard listener == nil else {
            refreshEndpointURLs()
            return
        }
        state.error = nil
        do {
            _ = try ensureToken()
            try startListener(scope: state.scope, port: state.port)
        } catch {
            state.running = false
            state.error = error.localizedDescription
        }
    }

    func stop() {
        listener?.cancel()
        listener = nil
        state.running = false
    }

    func setScope(_ scope: AppleMcpScope) async {
        guard scope != state.scope else { return }
        state.scope = scope
        UserDefaults.standard.set(scope.rawValue, forKey: PrefKeys.scope)
        refreshEndpointURLs()
        if listener != nil || state.error != nil {
            stop()
            await startIfNeeded()
        }
    }

    func setPort(_ rawPort: Int) async throws {
        guard (1024...65535).contains(rawPort) else {
            throw NSError(domain: "AppleMcpServer", code: 1, userInfo: [NSLocalizedDescriptionKey: "端口需在 1024–65535 之间"])
        }
        guard rawPort != state.port else { return }
        state.port = rawPort
        UserDefaults.standard.set(rawPort, forKey: PrefKeys.port)
        refreshEndpointURLs()
        if listener != nil || state.error != nil {
            stop()
            await startIfNeeded()
        }
    }

    @discardableResult
    func regenerateToken() throws -> String {
        let next = Self.generateToken()
        try credentialStore.saveSecret(next, account: Self.tokenAccount)
        cachedToken = next
        authFailuresByIP.removeAll()
        return next
    }

    func currentToken() throws -> String {
        try ensureToken()
    }

    func copyText(format: AppleMcpCopyFormat, targetUrl: String? = nil) throws -> String {
        let token = try ensureToken()
        let allowed = [state.localUrl] + state.lanUrls
        let url = targetUrl.flatMap { allowed.contains($0) ? $0 : nil } ?? state.localUrl
        switch format {
        case .token:
            return token
        case .header:
            return "Bearer \(token)"
        case .claude:
            return #"claude mcp add --transport http apple \#(url) --header "Authorization: Bearer \#(token)""#
        case .json:
            let payload: [String: Any] = [
                "mcpServers": [
                    "apple": [
                        "type": "http",
                        "url": url,
                        "headers": [
                            "Authorization": "Bearer \(token)"
                        ]
                    ]
                ]
            ]
            let data = try JSONSerialization.data(withJSONObject: payload, options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes])
            return String(data: data, encoding: .utf8) ?? ""
        }
    }

    @discardableResult
    func copyToPasteboard(format: AppleMcpCopyFormat, targetUrl: String? = nil) throws -> String {
        let text = try copyText(format: format, targetUrl: targetUrl)
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
        return text
    }

    func refreshEndpointURLs() {
        state.localUrl = "http://127.0.0.1:\(state.port)/mcp"
        if state.scope == .lan {
            state.lanUrls = Self.localIPv4Addresses().map { "http://\($0):\(state.port)/mcp" }
        } else {
            state.lanUrls = []
        }
    }

    // MARK: - Network Listener

    private func startListener(scope: AppleMcpScope, port: Int) throws {
        guard let nwPort = NWEndpoint.Port(rawValue: UInt16(port)) else {
            throw NSError(domain: "AppleMcpServer", code: 1, userInfo: [NSLocalizedDescriptionKey: "无效端口 \(port)"])
        }
        let params = NWParameters.tcp
        params.allowLocalEndpointReuse = true
        if scope == .local {
            params.requiredLocalEndpoint = NWEndpoint.hostPort(host: .ipv4(.loopback), port: nwPort)
        } else {
            params.requiredLocalEndpoint = NWEndpoint.hostPort(host: .ipv4(.any), port: nwPort)
        }

        let newListener = try NWListener(using: params)
        newListener.stateUpdateHandler = { [weak self] newState in
            Task { @MainActor [weak self] in
                guard let self, self.listener === newListener else { return }
                switch newState {
                case .ready:
                    self.state.running = true
                    self.state.error = nil
                    self.refreshEndpointURLs()
                case .failed(let err):
                    self.state.running = false
                    self.state.error = "监听端口 \(port) 失败：\(err.localizedDescription)"
                    self.listener = nil
                case .cancelled:
                    self.state.running = false
                default:
                    break
                }
            }
        }
        newListener.newConnectionHandler = { [weak self] conn in
            self?.acceptConnection(conn)
        }
        listener = newListener
        newListener.start(queue: networkQueue)
    }

    private nonisolated func acceptConnection(_ connection: NWConnection) {
        let remoteIP: String
        switch connection.endpoint {
        case .hostPort(let host, _):
            remoteIP = "\(host)"
        default:
            remoteIP = "unknown"
        }
        connection.start(queue: networkQueue)
        receiveHTTPRequest(connection: connection, buffer: Data(), remoteIP: remoteIP)
    }

    private nonisolated func receiveHTTPRequest(connection: NWConnection, buffer: Data, remoteIP: String) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] data, _, isComplete, error in
            guard let self else {
                connection.cancel()
                return
            }
            if error != nil {
                connection.cancel()
                return
            }
            var next = buffer
            if let data { next.append(data) }

            switch Self.parseHTTPBuffer(next, remoteIP: remoteIP) {
            case .incomplete:
                if isComplete {
                    connection.cancel()
                } else {
                    self.receiveHTTPRequest(connection: connection, buffer: next, remoteIP: remoteIP)
                }
            case .tooLarge:
                let resp = AppleMcpHTTPResponse.json(413, "Payload Too Large", object: ["error": "请求体超过 1 MB 限制"])
                self.sendAndClose(connection, response: resp)
            case .malformed:
                let resp = AppleMcpHTTPResponse.json(400, "Bad Request", object: ["error": "HTTP 请求格式无效"])
                self.sendAndClose(connection, response: resp)
            case .complete(let request):
                Task { @MainActor [weak self] in
                    guard let self else {
                        connection.cancel()
                        return
                    }
                    let response = await self.handleHTTPRequest(request)
                    self.sendAndClose(connection, response: response)
                }
            }
        }
    }

    private nonisolated func sendAndClose(_ connection: NWConnection, response: AppleMcpHTTPResponse) {
        let payload = response.serialized()
        connection.send(content: payload, completion: .contentProcessed { _ in
            connection.cancel()
        })
    }

    // MARK: - HTTP Parsing (Testable)

    enum HTTPParseResult: Sendable {
        case incomplete
        case malformed
        case tooLarge
        case complete(AppleMcpHTTPRequest)
    }

    nonisolated static func parseHTTPBuffer(_ data: Data, remoteIP: String) -> HTTPParseResult {
        let separator = Data("\r\n\r\n".utf8)
        guard let headerRange = data.range(of: separator) else {
            return data.count > 65536 ? .tooLarge : .incomplete
        }
        let headerData = data[..<headerRange.lowerBound]
        guard let headerText = String(data: headerData, encoding: .utf8) else {
            return .malformed
        }
        let lines = headerText.components(separatedBy: "\r\n")
        guard let requestLine = lines.first else { return .malformed }
        let parts = requestLine.split(separator: " ", omittingEmptySubsequences: true)
        guard parts.count >= 2 else { return .malformed }
        let method = String(parts[0]).uppercased()
        let rawTarget = String(parts[1])
        let path = rawTarget.split(separator: "?", maxSplits: 1).first.map(String.init) ?? rawTarget

        var headers: [String: String] = [:]
        for line in lines.dropFirst() {
            guard let colon = line.firstIndex(of: ":") else { continue }
            let key = line[..<colon].trimmingCharacters(in: .whitespaces).lowercased()
            let val = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
            headers[key] = val
        }

        let contentLength = Int(headers["content-length"] ?? "0") ?? 0
        if contentLength < 0 || contentLength > maxBodyBytes {
            return .tooLarge
        }

        let bodyStart = headerRange.upperBound
        let available = data.count - bodyStart
        if available < contentLength {
            return .incomplete
        }
        let body = Data(data[bodyStart..<(bodyStart + contentLength)])
        return .complete(AppleMcpHTTPRequest(method: method, path: path, headers: headers, body: body, remoteIP: remoteIP))
    }

    // MARK: - HTTP + JSON-RPC Request Handler (Directly Unit-Testable)

    func handleHTTPRequest(_ req: AppleMcpHTTPRequest, now: Date = Date()) async -> AppleMcpHTTPResponse {
        // 1. Browser Origin defense (blocks DNS rebinding / cross-site web page requests)
        if let origin = req.headers["origin"], !origin.isEmpty {
            return .json(403, "Forbidden", object: ["error": "禁止来自浏览器的跨域请求"])
        }

        // 2. Path & method routing
        guard req.path == "/mcp" else {
            return .json(404, "Not Found", object: ["error": "仅支持 /mcp"])
        }
        if req.method == "GET" || req.method == "DELETE" {
            return .json(405, "Method Not Allowed", object: ["error": "仅支持 POST /mcp"], extraHeaders: ["Allow": "POST"])
        }
        guard req.method == "POST" else {
            return .json(405, "Method Not Allowed", object: ["error": "仅支持 POST /mcp"], extraHeaders: ["Allow": "POST"])
        }

        // 3. Per-IP auth rate limiting
        if isRateLimited(ip: req.remoteIP, now: now) {
            return .json(429, "Too Many Requests", object: ["error": "认证失败次数过多，请稍后重试"])
        }

        // 4. Bearer token check (constant-time SHA-256)
        guard let token = try? ensureToken() else {
            return .json(500, "Internal Server Error", object: ["error": "MCP token 未初始化"])
        }
        let authHeader = req.headers["authorization"] ?? ""
        guard authHeader.hasPrefix("Bearer "),
              Self.constantTimeTokenEquals(String(authHeader.dropFirst("Bearer ".count)), token) else {
            recordAuthFailure(ip: req.remoteIP, now: now)
            return .json(401, "Unauthorized", object: ["error": "无效或缺少 Bearer Token"], extraHeaders: ["WWW-Authenticate": "Bearer"])
        }

        // 5. Parse JSON-RPC 2.0 body
        guard let parsed = try? JSONSerialization.jsonObject(with: req.body) else {
            return .json(400, "Bad Request", object: jsonRpcError(id: NSNull(), code: -32700, message: "JSON 解析失败"))
        }

        if let batch = parsed as? [Any] {
            var responses: [Any] = []
            for item in batch {
                if let msg = item as? [String: Any], let res = await handleJsonRpcMessage(msg) {
                    responses.append(res)
                }
            }
            if responses.isEmpty {
                return .empty(202, "Accepted")
            }
            return .json(200, "OK", object: responses)
        }

        guard let msg = parsed as? [String: Any] else {
            return .json(400, "Bad Request", object: jsonRpcError(id: NSNull(), code: -32600, message: "无效的 JSON-RPC 请求"))
        }

        if let res = await handleJsonRpcMessage(msg) {
            return .json(200, "OK", object: res)
        }
        return .empty(202, "Accepted")
    }

    private func handleJsonRpcMessage(_ msg: [String: Any]) async -> [String: Any]? {
        let id = msg["id"]
        let isNotification = (id == nil)
        guard let method = msg["method"] as? String else {
            return isNotification ? nil : jsonRpcError(id: id ?? NSNull(), code: -32600, message: "缺少 method")
        }

        if method == "notifications/initialized" || method.hasPrefix("notifications/") {
            return nil
        }

        let rpcId = id ?? NSNull()
        let params = msg["params"] as? [String: Any] ?? [:]

        switch method {
        case "initialize":
            let requested = params["protocolVersion"] as? String
            let negotiated = (requested != nil && Self.supportedProtocols.contains(requested!))
                ? requested!
                : Self.supportedProtocols[0]
            let appVersion = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "dev"
            return jsonRpcResult(id: rpcId, result: [
                "protocolVersion": negotiated,
                "capabilities": [
                    "tools": [:]
                ],
                "serverInfo": [
                    "name": "agent-loft-apple",
                    "version": appVersion
                ]
            ])

        case "ping":
            return jsonRpcResult(id: rpcId, result: [:])

        case "tools/list":
            let enabled = enabledServicesProvider()
            return jsonRpcResult(id: rpcId, result: [
                "tools": AppleMcpTools.toolList(enabledServices: enabled)
            ])

        case "tools/call":
            guard let toolName = params["name"] as? String else {
                return jsonRpcError(id: rpcId, code: -32602, message: "缺少工具名称 name")
            }
            let arguments = params["arguments"] as? [String: Any]

            let resolved: AppleMcpTools.ResolvedCall
            do {
                resolved = try AppleMcpTools.resolveArgs(name: toolName, input: arguments)
            } catch let err as AppleMcpTools.ArgError {
                switch err {
                case .unknownTool:
                    return jsonRpcError(id: rpcId, code: -32602, message: err.localizedDescription)
                case .invalidInput:
                    return jsonRpcResult(id: rpcId, result: toolErrorResult(err.localizedDescription))
                }
            } catch {
                return jsonRpcResult(id: rpcId, result: toolErrorResult(error.localizedDescription))
            }

            if let svc = AppleMcpTools.serviceOf(toolName) {
                let enabled = enabledServicesProvider()
                if enabled[svc] != true {
                    return jsonRpcResult(id: rpcId, result: toolErrorResult("\(svc) 已在 Agent Loft → 设置 → 苹果应用 中关闭，请提示用户开启后再试。"))
                }
            }

            guard let bridgeRunner else {
                return jsonRpcResult(id: rpcId, result: toolErrorResult("Apple Bridge 未初始化"))
            }

            do {
                let stdout = try await bridgeRunner(resolved.args, resolved.timeoutMs)
                let content = Self.formatToolOutput(stdout: stdout, returnsImages: resolved.returnsImages)
                return jsonRpcResult(id: rpcId, result: ["content": content])
            } catch {
                return jsonRpcResult(id: rpcId, result: toolErrorResult(error.localizedDescription))
            }

        default:
            return jsonRpcError(id: rpcId, code: -32601, message: "不支持的方法：\(method)")
        }
    }

    static func formatToolOutput(stdout: Data, returnsImages: Bool) -> [[String: Any]] {
        let text = String(data: stdout, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if returnsImages,
           let obj = try? JSONSerialization.jsonObject(with: stdout) as? [String: Any],
           let thumbs = obj["thumbnails"] as? [[String: Any]] {
            var blocks: [[String: Any]] = []
            var meta: [[String: Any]] = []
            for item in thumbs {
                if let b64 = item["data"] as? String, !b64.isEmpty {
                    blocks.append([
                        "type": "image",
                        "data": b64,
                        "mimeType": (item["mimeType"] as? String) ?? "image/jpeg"
                    ])
                }
                var stripped = item
                stripped.removeValue(forKey: "data")
                meta.append(stripped)
            }
            var summary = obj
            summary["thumbnails"] = meta
            if let metaData = try? JSONSerialization.data(withJSONObject: summary, options: [.sortedKeys, .withoutEscapingSlashes]),
               let metaStr = String(data: metaData, encoding: .utf8) {
                blocks.append(["type": "text", "text": metaStr])
            }
            if !blocks.isEmpty { return blocks }
        }
        return [["type": "text", "text": text]]
    }

    private func toolErrorResult(_ message: String) -> [String: Any] {
        [
            "content": [["type": "text", "text": message]],
            "isError": true
        ]
    }

    private func jsonRpcResult(id: Any, result: Any) -> [String: Any] {
        ["jsonrpc": "2.0", "id": id, "result": result]
    }

    private func jsonRpcError(id: Any, code: Int, message: String) -> [String: Any] {
        ["jsonrpc": "2.0", "id": id, "error": ["code": code, "message": message]]
    }

    // MARK: - Auth & Network Helpers

    private func ensureToken() throws -> String {
        if let cachedToken, !cachedToken.isEmpty { return cachedToken }
        if let stored = try? credentialStore.loadSecret(account: Self.tokenAccount), !stored.isEmpty {
            cachedToken = stored
            return stored
        }
        let fresh = Self.generateToken()
        try credentialStore.saveSecret(fresh, account: Self.tokenAccount)
        cachedToken = fresh
        return fresh
    }

    private static func generateToken() -> String {
        var bytes = [UInt8](repeating: 0, count: 32)
        if SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) != errSecSuccess {
            for i in 0..<bytes.count { bytes[i] = UInt8.random(in: 0...255) }
        }
        let b64 = Data(bytes).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
        return "alb_\(b64)"
    }

    static func constantTimeTokenEquals(_ candidate: String, _ expected: String) -> Bool {
        let h1 = Array(SHA256.hash(data: Data(candidate.utf8)))
        let h2 = Array(SHA256.hash(data: Data(expected.utf8)))
        guard h1.count == h2.count else { return false }
        var diff: UInt8 = 0
        for (a, b) in zip(h1, h2) { diff |= a ^ b }
        return diff == 0
    }

    private func isRateLimited(ip: String, now: Date) -> Bool {
        let cutoff = now.addingTimeInterval(-Self.authFailureWindowSeconds)
        let recent = (authFailuresByIP[ip] ?? []).filter { $0 > cutoff }
        authFailuresByIP[ip] = recent
        return recent.count >= Self.authFailureLimit
    }

    private func recordAuthFailure(ip: String, now: Date) {
        let cutoff = now.addingTimeInterval(-Self.authFailureWindowSeconds)
        var recent = (authFailuresByIP[ip] ?? []).filter { $0 > cutoff }
        recent.append(now)
        authFailuresByIP[ip] = recent
    }

    static func localIPv4Addresses() -> [String] {
        var results: [String] = []
        var ifaddr: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&ifaddr) == 0, let first = ifaddr else { return [] }
        defer { freeifaddrs(ifaddr) }

        var cursor: UnsafeMutablePointer<ifaddrs>? = first
        while let current = cursor {
            let flags = Int32(current.pointee.ifa_flags)
            let isUp = (flags & IFF_UP) != 0
            let isLoopback = (flags & IFF_LOOPBACK) != 0
            if isUp && !isLoopback,
               let addr = current.pointee.ifa_addr,
               addr.pointee.sa_family == UInt8(AF_INET) {
                var hostname = [CChar](repeating: 0, count: Int(NI_MAXHOST))
                if getnameinfo(addr, socklen_t(addr.pointee.sa_len), &hostname, socklen_t(hostname.count), nil, 0, NI_NUMERICHOST) == 0 {
                    let utf8Bytes = hostname.prefix { $0 != 0 }.map { UInt8(bitPattern: $0) }
                    let ip = String(decoding: utf8Bytes, as: UTF8.self)
                    if !ip.hasPrefix("169.254.") && !results.contains(ip) {
                        results.append(ip)
                    }
                }
            }
            cursor = current.pointee.ifa_next
        }
        return results
    }
}
