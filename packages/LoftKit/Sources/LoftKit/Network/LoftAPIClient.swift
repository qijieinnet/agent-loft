import Foundation

public enum LoftAPIError: Error, LocalizedError, Equatable {
    case unauthorized
    case conflict(String)
    case gatewayLoginRequired(URL)
    case serverError(statusCode: Int, message: String)
    case invalidResponse
    case missingCredentials

    public var errorDescription: String? {
        switch self {
        case .unauthorized:
            return "登录已失效，请重新登录"
        case .conflict(let message):
            return message.isEmpty ? "版本冲突，请刷新后重试" : message
        case .gatewayLoginRequired(let url):
            return "需先完成网关登录：\(url.absoluteString)"
        case .serverError(let code, let message):
            return "请求失败（\(code)）：\(message)"
        case .invalidResponse:
            return "服务端响应格式无效"
        case .missingCredentials:
            return "尚未登录该服务器"
        }
    }
}

private struct ServerErrorEnvelope: Decodable {
    let error: String?
    let message: String?
}

/// Safe single-pass path segment encoder (RFC 3986 unreserved characters only).
/// Prevents double percent-encoding (`%253A`) when building `URLComponents.percentEncodedPath`.
public enum LoftURLBuilder {
    private static let segmentAllowed: CharacterSet = {
        var set = CharacterSet.alphanumerics
        set.insert(charactersIn: "-._~")
        return set
    }()

    public static func encodeSegment(_ segment: String) -> String {
        segment.addingPercentEncoding(withAllowedCharacters: segmentAllowed) ?? segment
    }

    public static func buildURL(baseURL: URL, segments: [String], query: [URLQueryItem] = []) -> URL? {
        guard var components = URLComponents(url: baseURL, resolvingAgainstBaseURL: false) else {
            return nil
        }
        let encodedPath = "/" + segments.map(encodeSegment).joined(separator: "/")
        components.percentEncodedPath = encodedPath
        if !query.isEmpty {
            components.queryItems = query
            // URLSearchParams on the server interprets a literal + as a space.
            if let encoded = components.percentEncodedQuery, encoded.contains("+") {
                components.percentEncodedQuery = encoded.replacingOccurrences(of: "+", with: "%2B")
            }
        }
        return components.url
    }

    /// Builds a WebSocket URL (`wss://` or `ws://`) from an HTTP/HTTPS `baseURL`, normalizing
    /// case-insensitive URI schemes (RFC 3986 §3.1) and strictly rejecting non-HTTP(S) schemes.
    public static func buildWebSocketURL(
        baseURL: URL,
        path: String,
        query: [URLQueryItem] = []
    ) -> URL? {
        guard var components = URLComponents(url: baseURL, resolvingAgainstBaseURL: false),
              let rawScheme = components.scheme?.lowercased(),
              rawScheme == "https" || rawScheme == "http" else {
            return nil
        }
        components.scheme = (rawScheme == "https") ? "wss" : "ws"
        components.percentEncodedPath = path
        components.queryItems = query.isEmpty ? nil : query
        return components.url
    }

    /// Maps a `wss://` or `ws://` URL back to its canonical HTTP(S) origin URL for cookie/scope verification.
    public static func httpOriginURL(forWebSocketURL wsURL: URL) -> URL? {
        guard var components = URLComponents(url: wsURL, resolvingAgainstBaseURL: false),
              let scheme = components.scheme?.lowercased(),
              scheme == "wss" || scheme == "ws" else {
            return nil
        }
        components.scheme = (scheme == "wss") ? "https" : "http"
        components.path = ""
        components.query = nil
        components.fragment = nil
        return components.url
    }

    /// Forwards per-server gateway cookies (e.g. Cloudflare Access `CF_Authorization`) explicitly
    /// onto `URLRequest` headers — essential for `wss://` upgrade requests on ephemeral `URLSession`s.
    /// Cookie lookup is always derived from the actual WebSocket URL's transport scheme (`wss` -> `https`).
    public static func attachGatewayCookies(from session: URLSession, for targetURL: URL, to request: inout URLRequest) {
        let lookupURL: URL
        if let scheme = targetURL.scheme?.lowercased(), scheme == "wss" || scheme == "ws" {
            guard let mapped = httpOriginURL(forWebSocketURL: targetURL) else { return }
            lookupURL = mapped
        } else {
            lookupURL = targetURL
        }
        guard let cookies = session.configuration.httpCookieStorage?.cookies(for: lookupURL), !cookies.isEmpty else {
            return
        }
        let cookieHeaders = HTTPCookie.requestHeaderFields(with: cookies)
        for (k, v) in cookieHeaders where request.value(forHTTPHeaderField: k) == nil {
            request.setValue(v, forHTTPHeaderField: k)
        }
    }
}

/// Blocks cross-origin redirects on authenticated file downloads and personal data exports so
/// neither Bearer tokens nor custom gateway headers can leak cross-origin and 302 SSO redirects
/// remain directly observable as `gatewayLoginRequired`.
final class AuthenticatedNoCrossOriginRedirectDelegate: NSObject, URLSessionTaskDelegate, Sendable {
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest
    ) async -> URLRequest? {
        guard let oldURL = task.originalRequest?.url, let newURL = request.url else { return nil }
        return ServerEndpoint.originString(for: oldURL) == ServerEndpoint.originString(for: newURL) ? request : nil
    }
}

/// Immutable per-endpoint request configuration so URL and gateway headers can never diverge
/// across actor suspension points (e.g. when a LAN/WAN failover completes mid-refresh).
public struct LoftEndpointConfig: Sendable, Equatable {
    public let baseURL: URL
    public let gatewayHeaders: [String: String]
    public let authorizedOrigin: String?
    public let version: UInt64

    public init(
        baseURL: URL,
        gatewayHeaders: [String: String] = [:],
        authorizedOrigin: String? = nil,
        version: UInt64 = 0
    ) {
        self.baseURL = baseURL
        self.gatewayHeaders = gatewayHeaders
        self.authorizedOrigin = authorizedOrigin?.lowercased()
        self.version = version
    }

    /// Returns `gatewayHeaders` ONLY when `targetURL`'s canonical origin matches the endpoint's
    /// authorized origin (or `baseURL`'s origin when unset).
    public func validatedHeaders(for targetURL: URL) -> [String: String] {
        guard !gatewayHeaders.isEmpty else { return [:] }
        let targetOrigin = ServerEndpoint.originString(for: targetURL)
        let allowed = authorizedOrigin ?? ServerEndpoint.originString(for: baseURL)
        guard targetOrigin == allowed else { return [:] }
        return gatewayHeaders
    }

    /// Returns `gatewayHeaders` for a finalized WebSocket URL ONLY when its scheme is `wss` (if
    /// authorized origin is HTTPS) and its canonical origin matches the authorized origin.
    public func validatedWebSocketHeaders(for wsURL: URL) -> [String: String] {
        guard !gatewayHeaders.isEmpty,
              let scheme = wsURL.scheme?.lowercased(),
              (scheme == "wss" || scheme == "ws"),
              let httpURL = LoftURLBuilder.httpOriginURL(forWebSocketURL: wsURL) else {
            return [:]
        }
        let allowed = authorizedOrigin ?? ServerEndpoint.originString(for: baseURL)
        if allowed.hasPrefix("https://"), scheme != "wss" {
            return [:]
        }
        guard ServerEndpoint.originString(for: httpURL) == allowed else { return [:] }
        return gatewayHeaders
    }
}

/// Native OS HTTP client (URLSession-backed, respects macOS system proxies, PAC, VPN, and Keychain).
public actor LoftAPIClient {
    private let profileId: String
    private var endpoint: LoftEndpointConfig
    let session: URLSession
    private let credentialStore: CredentialStore
    private var refreshTask: Task<DeviceCredentials, Error>?

    public init(
        profileId: String,
        baseURL: URL,
        credentialStore: CredentialStore,
        gatewayHeaders: [String: String] = [:],
        authorizedOrigin: String? = nil,
        session: URLSession = .shared
    ) {
        self.profileId = profileId
        self.endpoint = LoftEndpointConfig(
            baseURL: baseURL,
            gatewayHeaders: gatewayHeaders,
            authorizedOrigin: authorizedOrigin ?? (gatewayHeaders.isEmpty ? nil : ServerEndpoint.originString(for: baseURL)),
            version: 1
        )
        self.credentialStore = credentialStore
        self.session = session
    }

    /// Atomically updates baseURL and gateway headers together so concurrent requests never
    /// observe a half-updated URL/header pair.
    public func updateEndpoint(baseURL: URL, gatewayHeaders: [String: String], authorizedOrigin: String? = nil) {
        let nextVersion = endpoint.version &+ 1
        let origin = authorizedOrigin ?? (gatewayHeaders.isEmpty ? nil : ServerEndpoint.originString(for: baseURL))
        self.endpoint = LoftEndpointConfig(
            baseURL: baseURL,
            gatewayHeaders: gatewayHeaders,
            authorizedOrigin: origin,
            version: nextVersion
        )
    }

    public func updateBaseURL(_ url: URL) {
        let sameOrigin = ServerEndpoint.originString(for: url) == ServerEndpoint.originString(for: endpoint.baseURL)
        updateEndpoint(
            baseURL: url,
            gatewayHeaders: sameOrigin ? endpoint.gatewayHeaders : [:],
            authorizedOrigin: sameOrigin ? endpoint.authorizedOrigin : nil
        )
    }

    public func updateGatewayHeaders(_ headers: [String: String]) {
        updateEndpoint(
            baseURL: endpoint.baseURL,
            gatewayHeaders: headers,
            authorizedOrigin: headers.isEmpty ? nil : ServerEndpoint.originString(for: endpoint.baseURL)
        )
    }

    public func currentEndpoint() -> LoftEndpointConfig {
        endpoint
    }

    public func currentBaseURL() -> URL {
        endpoint.baseURL
    }

    public func currentGatewayHeaders() -> [String: String] {
        endpoint.validatedHeaders(for: endpoint.baseURL)
    }

    public func clearStoredCredentials() {
        try? credentialStore.deleteCredentials(forServerProfileId: profileId)
    }

    public func fetchIdentity() async throws -> ServerIdentity {
        try await sendJSON(segments: ["api", "server", "identity"], method: "GET", authenticated: false)
    }

    public func fetchMe() async throws -> MeResponse {
        try await sendJSON(segments: ["api", "me"], method: "GET", authenticated: false)
    }

    /// Initializes the first administrator password using the local `web-setup-token` when `needsSetup == true`.
    public func setupFirstAdmin(token: String, name: String? = nil, password: String) async throws {
        struct Envelope: Decodable { let ok: Bool }
        let payload = SetupFirstAdminRequest(token: token, name: name, password: password)
        _ = try await sendJSON(
            segments: ["api", "setup"],
            method: "POST",
            body: payload,
            authenticated: false
        ) as Envelope
    }

    /// Logs into a pre-v0.2.273 server via legacy cookie `/api/login` and triggers background self-upgrade
    /// via `POST /api/server/upgrade?background=1` so the server upgrades to v0.2.273+ automatically.
    public func legacyLoginAndTriggerUpgrade(name: String?, password: String) async throws -> String {
        struct LegacyLoginBody: Encodable {
            let name: String?
            let password: String
        }
        struct OkResp: Decodable { let ok: Bool? }
        struct UpgradeStatusResp: Decodable {
            let state: String?
            let upgrading: Bool?
            let error: String?
            let targetVersion: String?
            let to: String?
        }

        _ = try await sendJSON(
            segments: ["api", "login"],
            method: "POST",
            body: LegacyLoginBody(name: (name?.isEmpty == true) ? nil : name, password: password),
            authenticated: false
        ) as OkResp

        let resp: UpgradeStatusResp = try await sendJSON(
            segments: ["api", "server", "upgrade"],
            query: [URLQueryItem(name: "background", value: "1")],
            method: "POST",
            authenticated: false
        )
        if let err = resp.error, !err.isEmpty {
            throw LoftAPIError.serverError(statusCode: 400, message: err)
        }
        return resp.targetVersion ?? resp.to ?? "latest"
    }

    public func fetchAgentsHealth(refresh: Bool = false) async throws -> [AgentHealthItem] {
        let query = refresh ? [URLQueryItem(name: "refresh", value: "1")] : []
        let resp: AgentHealthResponse = try await sendJSON(
            segments: ["api", "agents", "health"],
            query: query,
            method: "GET",
            authenticated: true
        )
        return resp.agents
    }

    public func deviceLogin(
        name: String?,
        password: String,
        deviceName: String,
        platform: String = "macos",
        deviceId: String? = nil,
        persistCredentials: Bool = true
    ) async throws -> DeviceLoginResponse {
        let payload = DeviceLoginRequest(
            name: name,
            password: password,
            deviceName: deviceName,
            platform: platform,
            deviceId: deviceId
        )
        let response: DeviceLoginResponse = try await sendJSON(
            segments: ["api", "auth", "device", "login"],
            method: "POST",
            body: payload,
            authenticated: false
        )
        if persistCredentials {
            let creds = DeviceCredentials(
                deviceId: response.deviceId,
                accessToken: response.accessToken,
                refreshToken: response.refreshToken,
                expiresAt: response.expiresAt,
                refreshExpiresAt: response.refreshExpiresAt,
                user: response.user
            )
            try credentialStore.saveCredentials(creds, forServerProfileId: profileId)
        }
        return response
    }

    public func logoutDevice() async throws {
        struct Envelope: Decodable { let ok: Bool }
        _ = try? await sendJSON(segments: ["api", "auth", "device", "logout"], method: "POST", authenticated: true) as Envelope
        try? credentialStore.deleteCredentials(forServerProfileId: profileId)
    }

    public func validAccessToken() async throws -> String {
        guard let creds = try credentialStore.loadCredentials(forServerProfileId: profileId) else {
            throw LoftAPIError.missingCredentials
        }
        if creds.isAccessTokenExpiringSoon() {
            let refreshed = try await refreshCredentials(failedAccessToken: creds.accessToken)
            return refreshed.accessToken
        }
        return creds.accessToken
    }

    /// Explicitly attempts to recover from a WS 4401 by checking if credentials rotated or refreshing once.
    /// If refresh is rejected (device revoked), deletes stale credentials and throws `.unauthorized`.
    public func recoverAfterSocketAuthFailure(failedAccessToken: String) async throws -> String {
        guard let stored = try credentialStore.loadCredentials(forServerProfileId: profileId) else {
            throw LoftAPIError.unauthorized
        }
        if stored.accessToken != failedAccessToken && !stored.isAccessTokenExpiringSoon() {
            return stored.accessToken
        }
        let refreshed = try await refreshCredentials(failedAccessToken: failedAccessToken)
        return refreshed.accessToken
    }

    public func fetchBootstrap(recent: Int = 30) async throws -> BootstrapResponse {
        try await sendJSON(
            segments: ["api", "bootstrap"],
            query: [URLQueryItem(name: "recent", value: String(recent))],
            method: "GET",
            authenticated: true
        )
    }

    public func saveSidebarNavigation(_ items: [SidebarNavItemDTO]) async throws -> [SidebarNavItemDTO] {
        struct Response: Decodable { let items: [SidebarNavItemDTO] }
        let result: Response = try await sendJSON(
            segments: ["api", "ui", "sidebar-nav"], method: "PUT", body: ["items": items], authenticated: true
        )
        return result.items
    }

    public func saveSidebarOrder(_ order: [String], botItems: Bool) async throws -> [String] {
        struct Response: Decodable { let order: [String] }
        let result: Response = try await sendJSON(
            segments: ["api", "ui", botItems ? "bot-item-order" : "dir-order"],
            method: "PUT", body: ["order": order], authenticated: true
        )
        return result.order
    }

    public func fetchConversationsPage(
        scope: String,
        dir: String? = nil,
        bot: String? = nil,
        user: String? = nil,
        cursor: ConversationCursor? = nil,
        limit: Int = 15
    ) async throws -> ConversationsPageResponse {
        var query = [
            URLQueryItem(name: "scope", value: scope),
            URLQueryItem(name: "limit", value: String(limit))
        ]
        if let dir, !dir.isEmpty { query.append(URLQueryItem(name: "dir", value: dir)) }
        if let bot, !bot.isEmpty { query.append(URLQueryItem(name: "bot", value: bot)) }
        if let cursor {
            query.append(URLQueryItem(name: "at", value: String(cursor.at)))
            query.append(URLQueryItem(name: "key", value: cursor.key))
        }
        if let user, !user.isEmpty { query.append(URLQueryItem(name: "user", value: user)) }
        return try await sendJSON(
            segments: ["api", "conversations", "page"],
            query: query,
            method: "GET",
            authenticated: true
        )
    }

    public func fetchDirectory() async throws -> DirectoryResponse {
        try await sendJSON(segments: ["api", "servers", "directory"], method: "GET", authenticated: true)
    }

    public func fetchSyncDelta(convKey: String, afterSeq: Int64, limit: Int = 100) async throws -> SyncDeltaResponse {
        try await sendJSON(
            segments: ["api", "sync", "delta"],
            query: [
                URLQueryItem(name: "convKey", value: convKey),
                URLQueryItem(name: "afterSeq", value: String(afterSeq)),
                URLQueryItem(name: "limit", value: String(limit))
            ],
            method: "GET",
            authenticated: true
        )
    }

    public func fetchChannelDelta(
        channelId: String,
        afterSeq: Int64,
        topicId: String? = nil,
        limit: Int = 100
    ) async throws -> ChannelDeltaResponse {
        // Explicit `topicId=main` when nil prevents sub-topic messages from leaking into the main timeline.
        let effectiveTopic = (topicId?.isEmpty == false) ? topicId! : "main"
        return try await sendJSON(
            segments: ["api", "sync", "channels", channelId, "delta"],
            query: [
                URLQueryItem(name: "afterSeq", value: String(afterSeq)),
                URLQueryItem(name: "limit", value: String(limit)),
                URLQueryItem(name: "topicId", value: effectiveTopic)
            ],
            method: "GET",
            authenticated: true
        )
    }

    public func fetchChannelMessagesPage(
        channelId: String,
        topicId: String? = nil,
        beforeSeq: Int64? = nil,
        limit: Int = 50
    ) async throws -> ChannelMessagesPageResponse {
        let effectiveTopic = (topicId?.isEmpty == false) ? topicId! : "main"
        var query = [
            URLQueryItem(name: "limit", value: String(limit)),
            URLQueryItem(name: "topicId", value: effectiveTopic)
        ]
        if let beforeSeq, beforeSeq > 0 { query.append(URLQueryItem(name: "beforeSeq", value: String(beforeSeq))) }
        return try await sendJSON(
            segments: ["api", "channels", channelId, "messages"],
            query: query,
            method: "GET",
            authenticated: true
        )
    }

    @discardableResult
    public func sendChannelMessage(
        channelId: String,
        text: String,
        clientMsgId: String,
        topicId: String? = nil,
        targetBotIds: [String] = [],
        uploads: [String] = [],
        replyToId: String? = nil,
        quoteText: String? = nil
    ) async throws -> String? {
        struct Payload: Encodable {
            let text: String
            let clientMsgId: String
            let topicId: String?
            let targetBotIds: [String]?
            let uploads: [String]?
            let replyToId: String?
            let quoteText: String?
        }
        struct Receipt: Decodable {
            struct UserMessage: Decodable { let id: String }
            let userMessage: UserMessage?
        }
        let receipt: Receipt = try await sendJSON(
            segments: ["api", "channels", channelId, "messages"],
            method: "POST",
            body: Payload(
                text: text,
                clientMsgId: clientMsgId,
                topicId: topicId,
                targetBotIds: targetBotIds.isEmpty ? nil : targetBotIds,
                uploads: uploads.isEmpty ? nil : uploads,
                replyToId: replyToId,
                quoteText: quoteText
            ),
            authenticated: true
        )
        return receipt.userMessage?.id
    }

    public func stopChannel(
        channelId: String,
        botId: String? = nil,
        all: Bool = false,
        confirm: String? = nil
    ) async throws {
        struct Payload: Encodable {
            let botId: String?
            let all: Bool?
            let confirm: String?
        }
        struct EmptyResponse: Decodable {}
        let payload = Payload(botId: botId, all: all ? true : nil, confirm: confirm)
        let _: EmptyResponse = try await sendJSON(
            segments: ["api", "channels", channelId, "stop"],
            method: "POST",
            body: payload,
            authenticated: true
        )
    }

    public func markChannelRead(channelId: String, topicId: String? = nil) async throws {
        struct Payload: Encodable { let topicId: String? }
        struct EmptyResponse: Decodable {}
        let _: EmptyResponse = try await sendJSON(
            segments: ["api", "channels", channelId, "read"],
            method: "POST",
            body: Payload(topicId: topicId),
            authenticated: true
        )
    }

    public func renameConversation(convKey: String, title: String) async throws {
        struct Payload: Encodable { let title: String }
        struct EmptyResponse: Decodable {}
        let _: EmptyResponse = try await sendJSON(
            segments: ["api", "conversations", convKey],
            method: "PATCH",
            body: Payload(title: title),
            authenticated: true
        )
    }

    public func deleteConversation(convKey: String, worktree: String? = nil) async throws {
        struct EmptyResponse: Decodable {}
        var query: [URLQueryItem] = []
        if let worktree, !worktree.isEmpty {
            query.append(URLQueryItem(name: "worktree", value: worktree))
        }
        let _: EmptyResponse = try await sendJSON(
            segments: ["api", "conversations", convKey],
            query: query,
            method: "DELETE",
            authenticated: true
        )
    }

    public func fetchAgentCommands(agent: String, convKey: String? = nil) async throws -> [CustomSlashCommand] {
        struct Item: Decodable {
            let name: String
            let description: String?
            let prompt: String?
            let hidden: Bool?
        }
        struct Envelope: Decodable {
            let commands: [Item]?
        }
        var query = [URLQueryItem(name: "channel", value: "web")]
        if let convKey, !convKey.isEmpty {
            query.append(URLQueryItem(name: "key", value: convKey))
        }
        let res: Envelope = try await sendJSON(
            segments: ["api", "agents", agent, "commands"],
            query: query,
            method: "GET",
            authenticated: true
        )
        return (res.commands ?? [])
            .filter { $0.hidden != true && !$0.name.isEmpty }
            .map { CustomSlashCommand(name: $0.name, description: $0.description, prompt: $0.prompt) }
    }

    public func forkConversation(convKey: String, anchor: String? = nil) async throws -> BootstrapConversationDTO {
        struct Envelope: Decodable { let info: BootstrapConversationDTO }
        let res: Envelope = try await sendJSON(
            segments: ["api", "conversations", convKey, "fork"],
            method: "POST",
            body: anchor.map { ["anchor": $0] } ?? [:],
            authenticated: true
        )
        return res.info
    }

    public func fetchConversationModels(convKey: String) async throws -> ConversationModelsResponse {
        try await sendJSON(segments: ["api", "conversations", convKey, "models"], method: "GET", authenticated: true)
    }

    public func fetchAgentCatalogs() async throws -> [AgentCatalogItem] {
        let response: AgentCatalogsResponse = try await sendJSON(
            segments: ["api", "agents", "catalog"], method: "GET", authenticated: true
        )
        return response.agents
    }

    public func fetchAgentModels(agent: String) async throws -> [ConversationModelItem] {
        let response: ConversationModelsResponse = try await sendJSON(
            segments: ["api", "agents", agent, "models"], method: "GET", authenticated: true
        )
        return response.models
    }

    public struct EngineChange: Encodable, Sendable {
        let agent: String
        let model, effort, fastModel, topicId: String?
        let setAsBotDefault: Bool?

        public init(agent: String, model: String? = nil, effort: String? = nil, fastModel: String? = nil,
                    topicId: String? = nil, setAsBotDefault: Bool = false) {
            self.agent = agent
            self.model = model
            self.effort = effort
            self.fastModel = fastModel
            self.topicId = topicId
            self.setAsBotDefault = setAsBotDefault ? true : nil
        }
    }

    public struct EngineResult: Decodable, Sendable {
        public let info: BootstrapConversationDTO?
        public let channel: ChannelSummary?
        public let defaultUpdated, deferred: Bool?
    }

    public func switchChannelEngine(channelId: String, botId: String, change: EngineChange) async throws -> EngineResult {
        try await sendJSON(segments: ["api", "channels", channelId, "bots", botId, "engine"],
                           method: "POST", body: change, authenticated: true)
    }

    public func switchEngine(convKey: String, change: EngineChange) async throws -> EngineResult {
        try await sendJSON(segments: ["api", "conversations", convKey, "engine"],
                           method: "POST", body: change, authenticated: true)
    }

    public func fetchConversationTurnId(convKey: String) async throws -> String? {
        struct TurnEnvelope: Decodable { let turnId: String? }
        let res: TurnEnvelope = try await sendJSON(
            segments: ["api", "conversations", convKey, "history"],
            query: [URLQueryItem(name: "limit", value: "1")],
            method: "GET",
            authenticated: true
        )
        return res.turnId
    }

    public struct ConversationActionResponse: Decodable, Sendable {
        public let info: BootstrapConversationDTO?
        public let text: String?
    }

    @discardableResult
    public func performConversationActionWithInfo(
        convKey: String,
        action: String,
        value: String? = nil,
        expectedTurnId: String? = nil
    ) async throws -> ConversationActionResponse {
        struct Payload: Encodable {
            let action: String
            let value: String?
            let expectedTurnId: String?
        }
        return try await sendJSON(
            segments: ["api", "conversations", convKey, "action"],
            method: "POST",
            body: Payload(action: action, value: value, expectedTurnId: expectedTurnId),
            authenticated: true
        )
    }

    public func performConversationAction(convKey: String, action: String, value: String? = nil, expectedTurnId: String? = nil) async throws {
        _ = try await performConversationActionWithInfo(
            convKey: convKey,
            action: action,
            value: value,
            expectedTurnId: expectedTurnId
        )
    }

    public func uploadConversationAttachment(
        convKey: String,
        data: Data,
        filename: String,
        mimeType: String = "application/octet-stream"
    ) async throws -> AttachmentUploadResponse {
        try await sendBinaryJSON(
            segments: ["api", "conversations", convKey, "upload"],
            query: [URLQueryItem(name: "name", value: filename)],
            bodyData: data,
            contentType: mimeType
        )
    }

    public func uploadChannelAttachment(
        channelId: String,
        data: Data,
        filename: String,
        mimeType: String = "application/octet-stream"
    ) async throws -> AttachmentUploadResponse {
        try await sendBinaryJSON(
            segments: ["api", "channels", channelId, "upload"],
            query: [URLQueryItem(name: "name", value: filename)],
            bodyData: data,
            contentType: mimeType
        )
    }

    public func fetchQuotas(force: Bool = false) async throws -> QuotaResponse {
        let query = force ? [URLQueryItem(name: "refresh", value: "1")] : []
        return try await sendJSON(segments: ["api", "quota"], query: query, method: "GET", authenticated: true)
    }

    /// Detects whether an HTTP response was intercepted by a reverse-proxy/SSO gateway
    /// (HTML login page on non-5xx, or a blocked cross-origin 3xx redirect such as Cloudflare Access
    /// intercepting a POST/PUT request where `TOFUTrustDelegate` refused to follow the redirect).
    public static func isGatewayRedirectResponse(_ http: HTTPURLResponse, baseURL: URL) -> Bool {
        if let ct = http.value(forHTTPHeaderField: "Content-Type"),
           ct.lowercased().contains("text/html"),
           !(500...599).contains(http.statusCode) {
            return true
        }
        if (300..<400).contains(http.statusCode),
           let location = http.value(forHTTPHeaderField: "Location"),
           !location.isEmpty,
           let locURL = URL(string: location, relativeTo: baseURL)?.absoluteURL {
            if ServerEndpoint.originString(for: locURL) != ServerEndpoint.originString(for: baseURL) {
                return true
            }
            if locURL.path.lowercased().contains("/cdn-cgi/access/") {
                return true
            }
        }
        return false
    }

    public func downloadFileData(path filePath: String) async throws -> Data {
        try await downloadData(segments: ["api", "file"], query: [URLQueryItem(name: "path", value: filePath)])
    }

    public func downloadWorkspaceFile(convKey: String, path filePath: String) async throws -> Data {
        try await downloadData(
            segments: ["api", "conversations", convKey, "workspace-file"],
            query: [URLQueryItem(name: "path", value: filePath)],
            cachePolicy: .reloadIgnoringLocalCacheData
        )
    }

    public func downloadReplyFile(convKey: String, path: String) async throws -> Data {
        try await downloadData(segments: ["api", "conversations", convKey, "file"],
                               query: [URLQueryItem(name: "path", value: path)], cachePolicy: .reloadIgnoringLocalCacheData)
    }

    public func expertAvatar(id: String, version: String) async throws -> Data {
        try await downloadData(segments: ["api", "experts", id, "avatar"], query: [URLQueryItem(name: "v", value: version)])
    }

    func downloadData(segments: [String], query: [URLQueryItem],
                      cachePolicy: URLRequest.CachePolicy = .returnCacheDataElseLoad) async throws -> Data {
        func fetch(token: String) async throws -> (Data, HTTPURLResponse, LoftEndpointConfig) {
            let ep = self.endpoint
            guard let url = LoftURLBuilder.buildURL(baseURL: ep.baseURL, segments: segments, query: query) else {
                throw LoftAPIError.invalidResponse
            }
            var request = URLRequest(url: url, cachePolicy: cachePolicy, timeoutInterval: 30)
            request.httpMethod = "GET"
            for (k, v) in ep.validatedHeaders(for: url) { request.setValue(v, forHTTPHeaderField: k) }
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
            let (data, response) = try await session.data(for: request, delegate: AuthenticatedNoCrossOriginRedirectDelegate())
            guard let http = response as? HTTPURLResponse else {
                throw LoftAPIError.invalidResponse
            }
            return (data, http, ep)
        }

        let token = try await validAccessToken()
        var (data, http, ep) = try await fetch(token: token)
        if http.statusCode == 401 {
            let refreshed = try await refreshCredentials(failedAccessToken: token)
            (data, http, ep) = try await fetch(token: refreshed.accessToken)
        }
        if Self.isGatewayRedirectResponse(http, baseURL: ep.baseURL) {
            throw LoftAPIError.gatewayLoginRequired(ep.baseURL)
        }
        if let ct = http.value(forHTTPHeaderField: "Content-Type"),
           ct.lowercased().contains("text/html"),
           (500...599).contains(http.statusCode) {
            throw LoftAPIError.serverError(statusCode: http.statusCode, message: "HTTP \(http.statusCode)")
        }
        if http.statusCode == 401 {
            throw LoftAPIError.unauthorized
        }
        if let finalURL = http.url,
           ServerEndpoint.originString(for: finalURL) != ServerEndpoint.originString(for: ep.baseURL) {
            throw LoftAPIError.gatewayLoginRequired(ep.baseURL)
        }
        guard (200..<300).contains(http.statusCode) else {
            throw LoftAPIError.serverError(statusCode: http.statusCode, message: "附件加载失败")
        }
        return data
    }

    public func listDevices() async throws -> [DeviceSessionInfo] {
        struct Envelope: Decodable { let devices: [DeviceSessionInfo] }
        let res: Envelope = try await sendJSON(segments: ["api", "auth", "devices"], method: "GET", authenticated: true)
        return res.devices
    }

    public func revokeDevice(deviceId: String) async throws {
        struct Envelope: Decodable { let ok: Bool }
        let _: Envelope = try await sendJSON(
            segments: ["api", "auth", "devices", deviceId],
            method: "DELETE",
            authenticated: true
        )
    }

    // MARK: - Workspace, Git & Terminals

    public func fetchWorkspaceTree(convKey: String, path subPath: String = "") async throws -> WorkspaceTreeResponse {
        var query: [URLQueryItem] = []
        if !subPath.isEmpty { query.append(URLQueryItem(name: "path", value: subPath)) }
        return try await sendJSON(segments: ["api", "conversations", convKey, "workspace-tree"], query: query, method: "GET", authenticated: true)
    }

    public func fetchWorkspaceText(convKey: String, path filePath: String) async throws -> WorkspaceTextResponse {
        try await sendJSON(
            segments: ["api", "conversations", convKey, "workspace-text"],
            query: [URLQueryItem(name: "path", value: filePath)],
            method: "GET",
            authenticated: true
        )
    }

    public func saveWorkspaceText(
        convKey: String,
        path filePath: String,
        content: String,
        baseHash: String?,
        force: Bool = false
    ) async throws -> WorkspaceSaveResponse {
        struct Payload: Encodable {
            let path: String
            let content: String
            let baseHash: String?
            let force: Bool?
        }
        return try await sendJSON(
            segments: ["api", "conversations", convKey, "workspace-save"],
            method: "POST",
            body: Payload(path: filePath, content: content, baseHash: baseHash, force: force ? true : nil),
            authenticated: true
        )
    }

    public func createWorkspaceEntry(convKey: String, dir: String, name: String, type: String) async throws -> WorkspaceCreateResponse {
        struct Payload: Encodable {
            let dir: String
            let name: String
            let type: String
        }
        return try await sendJSON(
            segments: ["api", "conversations", convKey, "workspace-new"],
            method: "POST",
            body: Payload(dir: dir, name: name, type: type),
            authenticated: true
        )
    }

    public func renameWorkspaceEntry(convKey: String, path: String, name: String) async throws {
        struct Payload: Encodable { let path: String; let name: String }
        struct EmptyResponse: Decodable {}
        let _: EmptyResponse = try await sendJSON(
            segments: ["api", "conversations", convKey, "workspace-rename"],
            method: "POST",
            body: Payload(path: path, name: name),
            authenticated: true
        )
    }

    public func deleteWorkspaceEntry(convKey: String, path: String) async throws {
        struct Payload: Encodable { let path: String }
        struct EmptyResponse: Decodable {}
        let _: EmptyResponse = try await sendJSON(
            segments: ["api", "conversations", convKey, "workspace-delete"],
            method: "POST",
            body: Payload(path: path),
            authenticated: true
        )
    }

    // MARK: - Channel & Bot Knowledge (Notebook, Memories, Rollover)

    public func fetchChannelDetailKnowledge(channelId: String) async throws -> ChannelDetailKnowledgeDTO {
        try await sendJSON(segments: ["api", "channels", channelId], method: "GET", authenticated: true)
    }

    public func updateChannelNotebook(channelId: String, content: String) async throws -> ChannelNotebookResponse {
        struct Payload: Encodable { let content: String }
        return try await sendJSON(
            segments: ["api", "channels", channelId, "notebook"],
            method: "PUT",
            body: Payload(content: content),
            authenticated: true
        )
    }

    public func fetchChannelMemories(channelId: String) async throws -> ChannelMemoriesResponse {
        try await sendJSON(segments: ["api", "channels", channelId, "memories"], method: "GET", authenticated: true)
    }

    public func addChannelMemory(channelId: String, text: String, tier: String = "core") async throws -> ChannelMemoriesResponse {
        struct Payload: Encodable { let text: String; let tier: String }
        return try await sendJSON(
            segments: ["api", "channels", channelId, "memories"],
            method: "POST",
            body: Payload(text: text, tier: tier),
            authenticated: true
        )
    }

    public func deleteChannelMemory(channelId: String, memoryId: String) async throws {
        struct EmptyResponse: Decodable {}
        let _: EmptyResponse = try await sendJSON(
            segments: ["api", "channels", channelId, "memories", memoryId],
            method: "DELETE",
            authenticated: true
        )
    }

    public func fetchBotNotebook(botId: String) async throws -> BotNotebookResponse {
        try await sendJSON(segments: ["api", "bots", botId, "notebook"], method: "GET", authenticated: true)
    }

    public func updateBotNotebook(botId: String, content: String, rev: Int? = nil) async throws -> BotNotebookResponse {
        struct Payload: Encodable { let content: String; let rev: Int? }
        return try await sendJSON(
            segments: ["api", "bots", botId, "notebook"],
            method: "PUT",
            body: Payload(content: content, rev: rev),
            authenticated: true
        )
    }

    public func fetchBotMemories(botId: String) async throws -> BotMemoriesResponse {
        try await sendJSON(segments: ["api", "bots", botId, "memories"], method: "GET", authenticated: true)
    }

    public func addBotMemory(botId: String, text: String, tier: String = "core") async throws {
        struct Payload: Encodable { let text: String; let tier: String }
        struct EmptyResponse: Decodable {}
        let _: EmptyResponse = try await sendJSON(
            segments: ["api", "bots", botId, "memories"],
            method: "POST",
            body: Payload(text: text, tier: tier),
            authenticated: true
        )
    }

    public func deleteBotMemory(botId: String, memoryId: String) async throws {
        struct EmptyResponse: Decodable {}
        let _: EmptyResponse = try await sendJSON(
            segments: ["api", "bots", botId, "memories", memoryId],
            method: "DELETE",
            authenticated: true
        )
    }

    public func rolloverBotConversation(botId: String, convKey: String, note: String? = nil) async throws -> BotRolloverResponse {
        struct Payload: Encodable { let convKey: String; let note: String? }
        return try await sendJSON(
            segments: ["api", "bots", botId, "rollover"],
            method: "POST",
            body: Payload(convKey: convKey, note: note?.isEmpty == true ? nil : note),
            authenticated: true
        )
    }

    // MARK: - Remote Desktop REST

    public func fetchRemoteStatus() async throws -> RemoteStatusResponse {
        try await sendJSON(segments: ["api", "remote"], method: "GET", authenticated: true)
    }

    public func prepareDesktopSession(mode: String = "vnc") async throws -> DesktopSessionResponse {
        try await sendJSON(
            segments: ["api", "desktop", "session"],
            query: [URLQueryItem(name: "mode", value: mode)],
            method: "POST",
            authenticated: true
        )
    }

    public func fetchDesktopScreens() async throws -> DesktopScreensResponse {
        try await sendJSON(segments: ["api", "desktop", "screens"], method: "GET", authenticated: true)
    }

    public func fetchDesktopStats() async throws -> DesktopStatsResponse {
        try await sendJSON(segments: ["api", "desktop", "stats"], method: "GET", authenticated: true)
    }

    public func fetchDesktopPermissions() async throws -> DesktopPermissionsResponse {
        try await sendJSON(segments: ["api", "desktop", "permissions"], method: "GET", authenticated: true)
    }

    public func requestDesktopPermissions() async throws -> DesktopPermissionsResponse {
        try await sendJSON(segments: ["api", "desktop", "permissions"], method: "POST", body: [String: String](), authenticated: true)
    }

    public func fetchGitStatus(convKey: String) async throws -> GitStatusResponse {
        try await sendJSON(segments: ["api", "conversations", convKey, "git-status"], method: "GET", authenticated: true)
    }

    public func fetchGitDiff(convKey: String, path filePath: String, staged: Bool = false) async throws -> GitDiffResponse {
        try await sendJSON(
            segments: ["api", "conversations", convKey, "git-diff"],
            query: [
                URLQueryItem(name: "path", value: filePath),
                URLQueryItem(name: "staged", value: staged ? "1" : "0")
            ],
            method: "GET",
            authenticated: true
        )
    }

    public func gitStage(convKey: String, paths: [String]) async throws {
        struct Payload: Encodable { let paths: [String] }
        struct EmptyResponse: Decodable {}
        let _: EmptyResponse = try await sendJSON(
            segments: ["api", "conversations", convKey, "git-stage"],
            method: "POST",
            body: Payload(paths: paths),
            authenticated: true
        )
    }

    public func gitUnstage(convKey: String, paths: [String]) async throws {
        struct Payload: Encodable { let paths: [String] }
        struct EmptyResponse: Decodable {}
        let _: EmptyResponse = try await sendJSON(
            segments: ["api", "conversations", convKey, "git-unstage"],
            method: "POST",
            body: Payload(paths: paths),
            authenticated: true
        )
    }

    public func listTerminals() async throws -> TerminalsListResponse {
        try await sendJSON(segments: ["api", "terminals"], method: "GET", authenticated: true)
    }

    public func createTerminal(cwd: String? = nil, cols: Int = 100, rows: Int = 30) async throws -> TerminalInfo {
        struct Payload: Encodable { let cwd: String?; let cols: Int; let rows: Int }
        return try await sendJSON(segments: ["api", "terminals"], method: "POST", body: Payload(cwd: cwd, cols: cols, rows: rows), authenticated: true)
    }

    public func killTerminal(id: String) async throws {
        struct EmptyResponse: Decodable {}
        let _: EmptyResponse = try await sendJSON(segments: ["api", "terminals", id], method: "DELETE", authenticated: true)
    }

    // MARK: - New Conversations, Memos, Tasks & Memory

    public func listDirs(path subPath: String = "") async throws -> WorkspaceDirListing {
        var query: [URLQueryItem] = []
        if !subPath.isEmpty { query.append(URLQueryItem(name: "path", value: subPath)) }
        return try await sendJSON(segments: ["api", "dirs"], query: query, method: "GET", authenticated: true)
    }

    public func createConversation(agent: String, cwd: String? = nil, worktree: Bool = false) async throws -> BootstrapConversationDTO {
        struct Payload: Encodable {
            let agent: String
            let cwd: String?
            let worktree: Bool?
        }
        return try await sendJSON(
            segments: ["api", "conversations"],
            method: "POST",
            body: Payload(agent: agent, cwd: cwd?.isEmpty == true ? nil : cwd, worktree: worktree ? true : nil),
            authenticated: true
        )
    }

    // Memo APIs live in LoftAPIClient+Memos.swift.

    // MARK: - Bots & Group Channels Creation

    public func createBot(
        name: String,
        engine: String,
        description: String? = nil,
        soul: String? = nil,
        cwd: String? = nil
    ) async throws -> BotSummary {
        struct Payload: Encodable {
            let name: String
            let engine: String
            let description: String?
            let soul: String?
            let cwd: String?
        }
        struct Envelope: Decodable { let bot: BotSummary }
        let res: Envelope = try await sendJSON(
            segments: ["api", "bots"],
            method: "POST",
            body: Payload(
                name: name,
                engine: engine,
                description: description?.isEmpty == true ? nil : description,
                soul: soul?.isEmpty == true ? nil : soul,
                cwd: cwd?.isEmpty == true ? nil : cwd
            ),
            authenticated: true
        )
        return res.bot
    }

    public func createChannel(
        name: String,
        botIds: [String],
        leadBotId: String? = nil,
        instructions: String? = nil,
        icon: String? = nil,
        cwd: String? = nil
    ) async throws -> ChannelSummary {
        struct Payload: Encodable {
            let name: String
            let botIds: [String]
            let leadBotId: String?
            let instructions: String?
            let icon: String?
            let cwd: String?
        }
        struct Envelope: Decodable { let channel: ChannelSummary }
        let res: Envelope = try await sendJSON(
            segments: ["api", "channels"],
            method: "POST",
            body: Payload(
                name: name,
                botIds: botIds,
                leadBotId: leadBotId?.isEmpty == true ? nil : leadBotId,
                instructions: instructions?.isEmpty == true ? nil : instructions,
                icon: icon?.isEmpty == true ? nil : icon,
                cwd: cwd?.isEmpty == true ? nil : cwd
            ),
            authenticated: true
        )
        return res.channel
    }

    public func listTasks() async throws -> TasksListResponse {
        try await sendJSON(segments: ["api", "tasks"], method: "GET", authenticated: true)
    }

    public func createTask(payload: [String: SettingValue]) async throws -> ScheduledTaskItem {
        try await sendJSON(segments: ["api", "tasks"], method: "POST", body: payload, authenticated: true)
    }

    public func updateTask(id: String, payload: [String: SettingValue]) async throws -> ScheduledTaskItem {
        try await sendJSON(segments: ["api", "tasks", id], method: "PATCH", body: payload, authenticated: true)
    }

    public func runTaskNowItem(id: String) async throws -> ScheduledTaskItem {
        try await sendJSON(segments: ["api", "tasks", id, "run"], method: "POST", authenticated: true)
    }

    public func runTaskNow(id: String) async throws {
        struct EmptyResponse: Decodable {}
        let _: EmptyResponse = try await sendJSON(segments: ["api", "tasks", id, "run"], method: "POST", authenticated: true)
    }

    public func setTaskEnabledItem(id: String, enabled: Bool) async throws -> ScheduledTaskItem {
        struct Payload: Encodable { let enabled: Bool }
        return try await sendJSON(segments: ["api", "tasks", id], method: "PATCH", body: Payload(enabled: enabled), authenticated: true)
    }

    public func setTaskEnabled(id: String, enabled: Bool) async throws {
        struct Payload: Encodable { let enabled: Bool }
        struct EmptyResponse: Decodable {}
        let _: EmptyResponse = try await sendJSON(segments: ["api", "tasks", id], method: "PATCH", body: Payload(enabled: enabled), authenticated: true)
    }

    public func deleteTask(id: String) async throws {
        struct EmptyResponse: Decodable {}
        let _: EmptyResponse = try await sendJSON(segments: ["api", "tasks", id], method: "DELETE", authenticated: true)
    }

    public func updateTaskTimeZone(_ tz: String) async throws -> String {
        struct Payload: Encodable { let tz: String }
        struct Response: Decodable { let tz: String }
        let res: Response = try await sendJSON(segments: ["api", "tasks", "timezone"], method: "PUT", body: Payload(tz: tz), authenticated: true)
        return res.tz
    }

    public func fetchMemoryOverview() async throws -> MemoryOverviewResponse {
        try await sendJSON(segments: ["api", "account", "memory"], method: "GET", authenticated: true)
    }

    public func addMemoryItem(text: String, kind: String = "fact", tier: String = "active") async throws {
        struct Payload: Encodable { let text: String; let kind: String; let tier: String }
        struct EmptyResponse: Decodable {}
        let _: EmptyResponse = try await sendJSON(segments: ["api", "account", "memory", "items"], method: "POST", body: Payload(text: text, kind: kind, tier: tier), authenticated: true)
    }

    public func deleteMemoryItem(id: String) async throws {
        struct EmptyResponse: Decodable {}
        let _: EmptyResponse = try await sendJSON(segments: ["api", "account", "memory", "items", id], method: "DELETE", authenticated: true)
    }

    // MARK: - Workspace Repo Search

    public func searchRepo(convKey: String, query: String, mode: String = "content") async throws -> RepoSearchResponse {
        try await sendJSON(
            segments: ["api", "conversations", convKey, "git-search"],
            query: [
                URLQueryItem(name: "q", value: query),
                URLQueryItem(name: "mode", value: mode),
            ],
            method: "GET",
            authenticated: true
        )
    }

    // MARK: - Quick Ask SSE Stream (/api/quick-ask)

    public func quickAskStream(
        selectedText: String,
        surroundingText: String = "",
        question: String,
        history: [QuickAskHistoryItem] = [],
        convKey: String? = nil,
        channelId: String? = nil
    ) -> AsyncThrowingStream<QuickAskEvent, Error> {
        AsyncThrowingStream { continuation in
            let task = Task {
                do {
                    struct Payload: Encodable {
                        let selectedText: String
                        let surroundingText: String
                        let question: String
                        let history: [QuickAskHistoryItem]
                        let convKey: String?
                        let channelId: String?
                    }
                    let bodyData = try JSONEncoder().encode(Payload(
                        selectedText: selectedText,
                        surroundingText: surroundingText,
                        question: question,
                        history: history,
                        convKey: convKey,
                        channelId: channelId
                    ))
                    func openStream(token: String) async throws -> (URLSession.AsyncBytes, HTTPURLResponse, LoftEndpointConfig) {
                        let ep = self.currentEndpoint()
                        guard let url = LoftURLBuilder.buildURL(baseURL: ep.baseURL, segments: ["api", "quick-ask"], query: []) else {
                            throw LoftAPIError.invalidResponse
                        }
                        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: 130)
                        request.httpMethod = "POST"
                        request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
                        request.setValue("application/json; charset=utf-8", forHTTPHeaderField: "Content-Type")
                        for (k, v) in ep.validatedHeaders(for: url) {
                            request.setValue(v, forHTTPHeaderField: k)
                        }
                        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
                        request.httpBody = bodyData
                        let (bytes, response) = try await self.session.bytes(for: request)
                        guard let http = response as? HTTPURLResponse else {
                            throw LoftAPIError.invalidResponse
                        }
                        return (bytes, http, ep)
                    }

                    let token = try await self.validAccessToken()
                    var (bytes, http, ep) = try await openStream(token: token)
                    if http.statusCode == 401 {
                        let refreshed = try await self.refreshCredentials(failedAccessToken: token)
                        (bytes, http, ep) = try await openStream(token: refreshed.accessToken)
                    }
                    if Self.isGatewayRedirectResponse(http, baseURL: ep.baseURL) {
                        throw LoftAPIError.gatewayLoginRequired(ep.baseURL)
                    }
                    if http.statusCode == 401 {
                        throw LoftAPIError.unauthorized
                    }
                    guard (200..<300).contains(http.statusCode) else {
                        var errBytes = Data()
                        for try await b in bytes { errBytes.append(b) }
                        let env = try? JSONDecoder().decode(ServerErrorEnvelope.self, from: errBytes)
                        throw LoftAPIError.serverError(statusCode: http.statusCode, message: env?.error ?? env?.message ?? "HTTP \(http.statusCode)")
                    }

                    var currentEvent = ""
                    for try await rawLine in bytes.lines {
                        let line = rawLine.trimmingCharacters(in: CharacterSet.newlines)
                        if line.hasPrefix("event:") {
                            currentEvent = line.dropFirst(6).trimmingCharacters(in: .whitespaces)
                        } else if line.hasPrefix("data:") {
                            let jsonStr = line.dropFirst(5).trimmingCharacters(in: .whitespaces)
                            guard let data = jsonStr.data(using: .utf8),
                                  let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                                continue
                            }
                            switch currentEvent {
                            case "delta":
                                if let delta = obj["delta"] as? String {
                                    continuation.yield(.delta(delta))
                                }
                            case "done":
                                let text = obj["text"] as? String ?? ""
                                let by = obj["by"] as? String
                                continuation.yield(.done(text: text, by: by))
                            case "error":
                                let msg = obj["error"] as? String ?? "快速提问失败"
                                continuation.yield(.error(msg))
                            default:
                                break
                            }
                        }
                    }
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: error)
                }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    // MARK: - Channel Context Management

    @discardableResult
    public func resetChannel(channelId: String) async throws -> ChannelMessage {
        struct Response: Decodable { let divider: ChannelMessage }
        let result: Response = try await sendJSON(segments: ["api", "channels", channelId, "reset"], method: "POST", authenticated: true)
        return result.divider
    }

    @discardableResult
    public func compactChannel(channelId: String) async throws -> Int {
        struct Response: Decodable { let compactedCount: Int }
        let result: Response = try await sendJSON(segments: ["api", "channels", channelId, "compact"], method: "POST", authenticated: true)
        return result.compactedCount
    }

    // MARK: - Bot Management

    public func updateBot(
        id: String,
        name: String? = nil,
        description: String? = nil,
        soul: String? = nil,
        engine: String? = nil,
        cwd: String? = nil
    ) async throws -> BotSummary {
        struct Payload: Encodable {
            let name: String?
            let description: String?
            let soul: String?
            let engine: String?
            let cwd: String?
        }
        let resp: BotUpdateResponse = try await sendJSON(
            segments: ["api", "bots", id],
            method: "PATCH",
            body: Payload(name: name, description: description, soul: soul, engine: engine, cwd: cwd),
            authenticated: true
        )
        return resp.bot
    }

    public func deleteBot(id: String) async throws {
        struct EmptyResponse: Decodable {}
        let _: EmptyResponse = try await sendJSON(segments: ["api", "bots", id], method: "DELETE", authenticated: true)
    }

    // MARK: - Skills Management

    public func fetchSkills() async throws -> SkillsListResponse {
        try await sendJSON(segments: ["api", "skills"], method: "GET", authenticated: true)
    }

    public func setSkillEnabled(id: String, on: Bool) async throws -> SkillItemDTO {
        struct Payload: Encodable { let on: Bool }
        return try await sendJSON(segments: ["api", "skills", id, "enable"], method: "POST", body: Payload(on: on), authenticated: true)
    }

    public func installSkill(id: String, on: Bool) async throws -> SkillItemDTO {
        struct Payload: Encodable { let on: Bool }
        return try await sendJSON(segments: ["api", "skills", id, "install"], method: "POST", body: Payload(on: on), authenticated: true)
    }

    public func deleteSkill(id: String) async throws {
        struct EmptyResponse: Decodable {}
        let _: EmptyResponse = try await sendJSON(segments: ["api", "skills", id], method: "DELETE", authenticated: true)
    }

    // MARK: - MCP Server Management

    public func fetchMcpServers() async throws -> McpListResponse {
        try await sendJSON(segments: ["api", "mcp"], method: "GET", authenticated: true)
    }

    public func createMcpServer(
        name: String,
        type: String,
        url: String,
        description: String = "",
        ask: Bool = false,
        shared: Bool = false
    ) async throws -> McpServerDTO {
        struct Payload: Encodable {
            let name: String
            let type: String
            let url: String
            let description: String
            let ask: Bool
            let shared: Bool
        }
        return try await sendJSON(
            segments: ["api", "mcp"],
            method: "POST",
            body: Payload(name: name, type: type, url: url, description: description, ask: ask, shared: shared),
            authenticated: true
        )
    }

    public func deleteMcpServer(id: String) async throws {
        struct EmptyResponse: Decodable {}
        let _: EmptyResponse = try await sendJSON(segments: ["api", "mcp", id], method: "DELETE", authenticated: true)
    }

    // MARK: - Server System Metrics & Upgrade

    public func fetchSystemMetrics() async throws -> SystemMetricsDTO {
        try await sendJSON(segments: ["api", "system", "metrics"], method: "GET", authenticated: true)
    }

    public func fetchServerVersion(refresh: Bool = false) async throws -> ServerVersionInfoDTO {
        try await sendJSON(
            segments: ["api", "server", "version"],
            query: refresh ? [URLQueryItem(name: "refresh", value: "1")] : [],
            method: "GET",
            authenticated: true
        )
    }

    public func triggerServerUpgrade() async throws -> ServerUpgradeStatusDTO {
        try await sendJSON(
            segments: ["api", "server", "upgrade"],
            query: [URLQueryItem(name: "background", value: "1")],
            method: "POST",
            authenticated: true
        )
    }

    // MARK: - Library & Albums

    public func fetchLibrary(
        kind: String? = nil,
        query: String = "",
        beforeAt: Int64? = nil,
        beforeId: String? = nil,
        limit: Int = 60
    ) async throws -> LibraryListResponse {
        var items: [URLQueryItem] = [URLQueryItem(name: "limit", value: String(limit))]
        if let kind, !kind.isEmpty { items.append(URLQueryItem(name: "kind", value: kind)) }
        if !query.isEmpty { items.append(URLQueryItem(name: "q", value: query)) }
        if let beforeAt, let beforeId {
            items.append(URLQueryItem(name: "beforeAt", value: String(beforeAt)))
            items.append(URLQueryItem(name: "beforeId", value: beforeId))
        }
        return try await sendJSON(segments: ["api", "library"], query: items, method: "GET", authenticated: true)
    }

    public func deleteLibraryFiles(ids: [String]) async throws -> LibraryDeleteResponse {
        struct Payload: Encodable { let ids: [String] }
        return try await sendJSON(segments: ["api", "library", "delete"], method: "POST", body: Payload(ids: ids), authenticated: true)
    }

    public func attachLibraryFiles(convKey: String, ids: [String]) async throws -> [AttachmentUploadResponse] {
        struct Payload: Encodable { let ids: [String] }
        let resp: AttachFromLibraryResponse = try await sendJSON(
            segments: ["api", "conversations", convKey, "attach"],
            method: "POST",
            body: Payload(ids: ids),
            authenticated: true
        )
        return resp.uploads
    }

    // MARK: - Users, Password & Channel Bindings (Feishu / Weixin)

    public func fetchUsers() async throws -> UsersListResponse {
        try await sendJSON(segments: ["api", "users"], method: "GET", authenticated: true)
    }

    public func createUser(name: String, password: String, role: String = "member") async throws -> UserAccountDTO {
        struct Payload: Encodable { let name: String; let password: String; let role: String }
        return try await sendJSON(segments: ["api", "users"], method: "POST", body: Payload(name: name, password: password, role: role), authenticated: true)
    }

    public func updateUser(id: String, role: String? = nil, disabled: Bool? = nil, password: String? = nil) async throws -> UserAccountDTO {
        struct Payload: Encodable { let role: String?; let disabled: Bool?; let password: String? }
        return try await sendJSON(segments: ["api", "users", id], method: "PATCH", body: Payload(role: role, disabled: disabled, password: password), authenticated: true)
    }

    public func deleteUser(id: String) async throws {
        struct EmptyResponse: Decodable {}
        let _: EmptyResponse = try await sendJSON(segments: ["api", "users", id], method: "DELETE", authenticated: true)
    }

    public func changePassword(current: String, next: String) async throws {
        struct Payload: Encodable { let old: String; let password: String }
        struct EmptyResponse: Decodable {}
        let _: EmptyResponse = try await sendJSON(segments: ["api", "password"], method: "POST", body: Payload(old: current, password: next), authenticated: true)
    }

    public func fetchFeishuAccount() async throws -> FeishuAccountResponse {
        try await sendJSON(segments: ["api", "account", "feishu"], method: "GET", authenticated: true)
    }

    public func createFeishuLinkCode() async throws -> FeishuLinkCodeResponse {
        try await sendJSON(segments: ["api", "account", "feishu", "code"], method: "POST", authenticated: true)
    }

    public func unlinkFeishu(botId: String, openId: String) async throws -> FeishuAccountResponse {
        struct Payload: Encodable { let botId: String; let openId: String }
        return try await sendJSON(segments: ["api", "account", "feishu"], method: "DELETE", body: Payload(botId: botId, openId: openId), authenticated: true)
    }

    public func fetchWeixinAccount() async throws -> WeixinAccountResponse {
        try await sendJSON(segments: ["api", "account", "weixin"], method: "GET", authenticated: true)
    }

    public func unlinkWeixin() async throws -> WeixinAccountResponse {
        try await sendJSON(segments: ["api", "account", "weixin"], method: "DELETE", authenticated: true)
    }

    // MARK: - Rewind & Scheduled Send

    public func rewindConversation(convKey: String, id: String? = nil, anchor: String? = nil, sessionId: String? = nil) async throws -> RewindResponse {
        struct Payload: Encodable { let id, anchor, sessionId: String? }
        return try await sendJSON(
            segments: ["api", "conversations", convKey, "rewind"],
            method: "POST",
            body: Payload(id: id, anchor: anchor, sessionId: sessionId),
            authenticated: true
        )
    }

    public func scheduleMessage(convKey: String, text: String, atMs: Int64) async throws -> [ScheduledMessageDTO] {
        struct Payload: Encodable { let text: String; let at: Int64 }
        let info: ConversationScheduledInfoDTO = try await sendJSON(
            segments: ["api", "conversations", convKey, "scheduled"],
            method: "POST",
            body: Payload(text: text, at: atMs),
            authenticated: true
        )
        return info.scheduled ?? []
    }

    public func cancelScheduledMessage(convKey: String, scheduledId: String) async throws -> [ScheduledMessageDTO] {
        let info: ConversationScheduledInfoDTO = try await sendJSON(
            segments: ["api", "conversations", convKey, "scheduled"],
            query: [URLQueryItem(name: "id", value: scheduledId)],
            method: "DELETE",
            authenticated: true
        )
        return info.scheduled ?? []
    }

    // MARK: - Internal Request Pipeline

    /// Single-flight refresh guarded against stale-token double rotation:
    /// if another concurrent request already rotated `failedAccessToken` to a newer token, reuses the stored token.
    func refreshCredentials(failedAccessToken: String) async throws -> DeviceCredentials {
        if let existing = refreshTask {
            return try await existing.value
        }
        guard let current = try credentialStore.loadCredentials(forServerProfileId: profileId) else {
            throw LoftAPIError.unauthorized
        }
        if current.accessToken != failedAccessToken && !current.isAccessTokenExpiringSoon() {
            return current
        }

        let startedDeviceId = current.deviceId
        let startedRefreshToken = current.refreshToken

        let task = Task<DeviceCredentials, Error> {
            struct Payload: Encodable { let refreshToken: String }
            do {
                let refreshed: DeviceRefreshResponse = try await self.sendRawJSON(
                    segments: ["api", "auth", "device", "refresh"],
                    query: [],
                    method: "POST",
                    bodyData: try JSONEncoder().encode(Payload(refreshToken: startedRefreshToken)),
                    contentType: "application/json; charset=utf-8",
                    bearerToken: nil
                )
                let updated = DeviceCredentials(
                    deviceId: refreshed.deviceId,
                    accessToken: refreshed.accessToken,
                    refreshToken: refreshed.refreshToken,
                    expiresAt: refreshed.expiresAt,
                    refreshExpiresAt: refreshed.refreshExpiresAt,
                    user: current.user
                )
                // Guard against a concurrent re-login that already replaced credentials while this refresh was in flight.
                if let latest = try? self.credentialStore.loadCredentials(forServerProfileId: self.profileId),
                   latest.deviceId != startedDeviceId || latest.refreshToken != startedRefreshToken {
                    return latest
                }
                try self.credentialStore.saveCredentials(updated, forServerProfileId: self.profileId)
                return updated
            } catch LoftAPIError.unauthorized {
                // Only purge local credentials if they still match the exact login version we attempted to refresh.
                if let latest = try? self.credentialStore.loadCredentials(forServerProfileId: self.profileId),
                   latest.deviceId == startedDeviceId && latest.refreshToken == startedRefreshToken {
                    try? self.credentialStore.deleteCredentials(forServerProfileId: self.profileId)
                }
                throw LoftAPIError.unauthorized
            }
        }
        refreshTask = task
        defer { refreshTask = nil }
        return try await task.value
    }

    func sendBinaryJSON<Response: Decodable>(
        segments: [String],
        query: [URLQueryItem],
        bodyData: Data,
        contentType: String
    ) async throws -> Response {
        let token = try await validAccessToken()
        do {
            return try await sendRawJSON(segments: segments, query: query, method: "POST", bodyData: bodyData, contentType: contentType, bearerToken: token)
        } catch LoftAPIError.unauthorized {
            let refreshed = try await refreshCredentials(failedAccessToken: token)
            return try await sendRawJSON(segments: segments, query: query, method: "POST", bodyData: bodyData, contentType: contentType, bearerToken: refreshed.accessToken)
        }
    }

    func sendJSON<Response: Decodable>(
        segments: [String],
        query: [URLQueryItem] = [],
        method: String,
        authenticated: Bool
    ) async throws -> Response {
        try await sendJSONWithRetry(segments: segments, query: query, method: method, bodyData: nil, authenticated: authenticated)
    }

    func sendJSON<Body: Encodable, Response: Decodable>(
        segments: [String],
        query: [URLQueryItem] = [],
        method: String,
        body: Body,
        authenticated: Bool
    ) async throws -> Response {
        let data = try JSONEncoder().encode(body)
        return try await sendJSONWithRetry(segments: segments, query: query, method: method, bodyData: data, authenticated: authenticated)
    }

    private func sendJSONWithRetry<Response: Decodable>(
        segments: [String],
        query: [URLQueryItem],
        method: String,
        bodyData: Data?,
        authenticated: Bool
    ) async throws -> Response {
        let ct = bodyData == nil ? nil : "application/json; charset=utf-8"
        if !authenticated {
            return try await sendRawJSON(segments: segments, query: query, method: method, bodyData: bodyData, contentType: ct, bearerToken: nil)
        }
        let token = try await validAccessToken()
        do {
            return try await sendRawJSON(segments: segments, query: query, method: method, bodyData: bodyData, contentType: ct, bearerToken: token)
        } catch LoftAPIError.unauthorized {
            let refreshed = try await refreshCredentials(failedAccessToken: token)
            return try await sendRawJSON(segments: segments, query: query, method: method, bodyData: bodyData, contentType: ct, bearerToken: refreshed.accessToken)
        }
    }

    private func sendRawJSON<Response: Decodable>(
        segments: [String],
        query: [URLQueryItem],
        method: String,
        bodyData: Data?,
        contentType: String?,
        bearerToken: String?
    ) async throws -> Response {
        let ep = self.endpoint
        guard let url = LoftURLBuilder.buildURL(baseURL: ep.baseURL, segments: segments, query: query) else {
            throw LoftAPIError.invalidResponse
        }

        let timeout: TimeInterval
        if method == "POST", segments.starts(with: ["api", "system", "backup"]) {
            timeout = 600
        } else if method == "POST", ["curate", "consolidate", "synthesize", "correct"].contains(segments.last ?? ""),
                  segments.starts(with: ["api", "account", "memory"]) ||
                  (segments.count == 5 && segments.starts(with: ["api", "channels"]) && segments[3] == "memory-profile") {
            timeout = 180
        } else { timeout = 25 }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: timeout)
        request.httpMethod = method
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        for (k, v) in ep.validatedHeaders(for: url) {
            request.setValue(v, forHTTPHeaderField: k)
        }
        if let bearerToken {
            request.setValue("Bearer \(bearerToken)", forHTTPHeaderField: "Authorization")
        }
        if let bodyData {
            request.httpBody = bodyData
            if let contentType {
                request.setValue(contentType, forHTTPHeaderField: "Content-Type")
            }
        }

        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse else {
            throw LoftAPIError.invalidResponse
        }
        if Self.isGatewayRedirectResponse(http, baseURL: ep.baseURL) {
            throw LoftAPIError.gatewayLoginRequired(ep.baseURL)
        }
        if let ct = http.value(forHTTPHeaderField: "Content-Type"),
           ct.lowercased().contains("text/html"),
           (500...599).contains(http.statusCode) {
            throw LoftAPIError.serverError(statusCode: http.statusCode, message: "HTTP \(http.statusCode)")
        }
        if http.statusCode == 401 {
            throw LoftAPIError.unauthorized
        }
        if http.statusCode == 409 {
            let envelope = try? JSONDecoder().decode(ServerErrorEnvelope.self, from: data)
            throw LoftAPIError.conflict(envelope?.error ?? envelope?.message ?? "版本冲突")
        }
        guard (200..<300).contains(http.statusCode) else {
            let envelope = try? JSONDecoder().decode(ServerErrorEnvelope.self, from: data)
            let msg = envelope?.error ?? envelope?.message ?? String(data: data, encoding: .utf8) ?? "HTTP \(http.statusCode)"
            throw LoftAPIError.serverError(statusCode: http.statusCode, message: msg)
        }
        return try JSONDecoder().decode(Response.self, from: data)
    }
}
