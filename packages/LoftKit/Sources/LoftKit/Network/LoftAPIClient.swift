import Foundation

public enum LoftAPIError: Error, LocalizedError {
    case unauthorized
    case gatewayLoginRequired(URL)
    case serverError(statusCode: Int, message: String)
    case invalidResponse
    case missingCredentials

    public var errorDescription: String? {
        switch self {
        case .unauthorized:
            return "登录已失效，请重新登录"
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

/// Native OS HTTP client (URLSession-backed, respects macOS system proxies, PAC, VPN, and Keychain).
public actor LoftAPIClient {
    private let profileId: String
    private var baseURL: URL
    private let session: URLSession
    private let credentialStore: CredentialStore
    private var gatewayHeaders: [String: String]
    private var refreshTask: Task<DeviceCredentials, Error>?

    public init(
        profileId: String,
        baseURL: URL,
        credentialStore: CredentialStore,
        gatewayHeaders: [String: String] = [:],
        session: URLSession = .shared
    ) {
        self.profileId = profileId
        self.baseURL = baseURL
        self.credentialStore = credentialStore
        self.gatewayHeaders = gatewayHeaders
        self.session = session
    }

    public func updateBaseURL(_ url: URL) {
        self.baseURL = url
    }

    public func updateGatewayHeaders(_ headers: [String: String]) {
        self.gatewayHeaders = headers
    }

    public func currentBaseURL() -> URL {
        baseURL
    }

    public func currentGatewayHeaders() -> [String: String] {
        gatewayHeaders
    }

    public func fetchIdentity() async throws -> ServerIdentity {
        try await sendJSON(path: "/api/server/identity", method: "GET", authenticated: false)
    }

    public func fetchMe() async throws -> MeResponse {
        try await sendJSON(path: "/api/me", method: "GET", authenticated: false)
    }

    public func deviceLogin(
        name: String?,
        password: String,
        deviceName: String,
        platform: String = "macos",
        deviceId: String? = nil
    ) async throws -> DeviceLoginResponse {
        let payload = DeviceLoginRequest(
            name: name,
            password: password,
            deviceName: deviceName,
            platform: platform,
            deviceId: deviceId
        )
        let response: DeviceLoginResponse = try await sendJSON(
            path: "/api/auth/device/login",
            method: "POST",
            body: payload,
            authenticated: false
        )
        let creds = DeviceCredentials(
            deviceId: response.deviceId,
            accessToken: response.accessToken,
            refreshToken: response.refreshToken,
            expiresAt: response.expiresAt,
            refreshExpiresAt: response.refreshExpiresAt,
            user: response.user
        )
        try credentialStore.saveCredentials(creds, forServerProfileId: profileId)
        return response
    }

    public func logoutDevice() async throws {
        struct Envelope: Decodable { let ok: Bool }
        _ = try? await sendJSON(path: "/api/auth/device/logout", method: "POST", authenticated: true) as Envelope
        try? credentialStore.deleteCredentials(forServerProfileId: profileId)
    }

    public func validAccessToken() async throws -> String {
        guard let creds = try credentialStore.loadCredentials(forServerProfileId: profileId) else {
            throw LoftAPIError.missingCredentials
        }
        if creds.isAccessTokenExpiringSoon() {
            let refreshed = try await refreshCredentials(using: creds)
            return refreshed.accessToken
        }
        return creds.accessToken
    }

    public func fetchBootstrap(recent: Int = 30) async throws -> BootstrapResponse {
        try await sendJSON(
            path: "/api/bootstrap",
            query: [URLQueryItem(name: "recent", value: String(recent))],
            method: "GET",
            authenticated: true
        )
    }

    public func fetchDirectory() async throws -> DirectoryResponse {
        try await sendJSON(path: "/api/servers/directory", method: "GET", authenticated: true)
    }

    public func fetchSyncDelta(convKey: String, afterSeq: Int64, limit: Int = 100) async throws -> SyncDeltaResponse {
        try await sendJSON(
            path: "/api/sync/delta",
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
        let encoded = channelId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? channelId
        var query = [
            URLQueryItem(name: "afterSeq", value: String(afterSeq)),
            URLQueryItem(name: "limit", value: String(limit))
        ]
        if let topicId, !topicId.isEmpty {
            query.append(URLQueryItem(name: "topicId", value: topicId))
        }
        return try await sendJSON(
            path: "/api/sync/channels/\(encoded)/delta",
            query: query,
            method: "GET",
            authenticated: true
        )
    }

    public func sendChannelMessage(
        channelId: String,
        text: String,
        clientMsgId: String,
        topicId: String? = nil,
        targetBotIds: [String] = [],
        uploads: [String] = []
    ) async throws {
        struct Payload: Encodable {
            let text: String
            let clientMsgId: String
            let topicId: String?
            let targetBotIds: [String]?
            let uploads: [String]?
        }
        struct EmptyResponse: Decodable {}
        let encoded = channelId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? channelId
        let _: EmptyResponse = try await sendJSON(
            path: "/api/channels/\(encoded)/messages",
            method: "POST",
            body: Payload(
                text: text,
                clientMsgId: clientMsgId,
                topicId: topicId,
                targetBotIds: targetBotIds.isEmpty ? nil : targetBotIds,
                uploads: uploads.isEmpty ? nil : uploads
            ),
            authenticated: true
        )
    }

    public func stopChannel(channelId: String) async throws {
        struct EmptyResponse: Decodable {}
        let encoded = channelId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? channelId
        let _: EmptyResponse = try await sendJSON(path: "/api/channels/\(encoded)/stop", method: "POST", authenticated: true)
    }

    public func fetchChannelMessagesPage(
        channelId: String,
        topicId: String? = nil,
        beforeSeq: Int64? = nil,
        limit: Int = 50
    ) async throws -> ChannelMessagesPageResponse {
        let encoded = channelId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? channelId
        var query = [URLQueryItem(name: "limit", value: String(limit))]
        if let topicId, !topicId.isEmpty { query.append(URLQueryItem(name: "topicId", value: topicId)) }
        if let beforeSeq, beforeSeq > 0 { query.append(URLQueryItem(name: "beforeSeq", value: String(beforeSeq))) }
        return try await sendJSON(path: "/api/channels/\(encoded)/messages", query: query, method: "GET", authenticated: true)
    }

    public func markChannelRead(channelId: String, topicId: String? = nil) async throws {
        struct Payload: Encodable { let topicId: String? }
        struct EmptyResponse: Decodable {}
        let encoded = channelId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? channelId
        let _: EmptyResponse = try await sendJSON(path: "/api/channels/\(encoded)/read", method: "POST", body: Payload(topicId: topicId), authenticated: true)
    }

    public func renameConversation(convKey: String, title: String) async throws {
        struct Payload: Encodable { let title: String }
        struct EmptyResponse: Decodable {}
        let encoded = convKey.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? convKey
        let _: EmptyResponse = try await sendJSON(path: "/api/conversations/\(encoded)", method: "PATCH", body: Payload(title: title), authenticated: true)
    }

    public func deleteConversation(convKey: String) async throws {
        struct EmptyResponse: Decodable {}
        let encoded = convKey.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? convKey
        let _: EmptyResponse = try await sendJSON(path: "/api/conversations/\(encoded)", method: "DELETE", authenticated: true)
    }

    public func forkConversation(convKey: String) async throws -> BootstrapConversationDTO {
        struct Envelope: Decodable { let info: BootstrapConversationDTO }
        let encoded = convKey.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? convKey
        let res: Envelope = try await sendJSON(path: "/api/conversations/\(encoded)/fork", method: "POST", body: [String: String](), authenticated: true)
        return res.info
    }

    public func fetchConversationModels(convKey: String) async throws -> ConversationModelsResponse {
        let encoded = convKey.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? convKey
        return try await sendJSON(path: "/api/conversations/\(encoded)/models", method: "GET", authenticated: true)
    }

    public func switchEngine(convKey: String, agent: String, model: String? = nil, effort: String? = nil) async throws {
        struct Payload: Encodable {
            let agent: String
            let model: String?
            let effort: String?
        }
        struct EmptyResponse: Decodable {}
        let encoded = convKey.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? convKey
        let _: EmptyResponse = try await sendJSON(
            path: "/api/conversations/\(encoded)/engine",
            method: "POST",
            body: Payload(agent: agent, model: model, effort: effort),
            authenticated: true
        )
    }

    public func performConversationAction(convKey: String, action: String, value: String? = nil) async throws {
        struct Payload: Encodable {
            let action: String
            let value: String?
        }
        struct EmptyResponse: Decodable {}
        let encoded = convKey.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? convKey
        let _: EmptyResponse = try await sendJSON(
            path: "/api/conversations/\(encoded)/action",
            method: "POST",
            body: Payload(action: action, value: value),
            authenticated: true
        )
    }

    public func uploadConversationAttachment(
        convKey: String,
        data: Data,
        filename: String,
        mimeType: String = "application/octet-stream"
    ) async throws -> AttachmentUploadResponse {
        let encoded = convKey.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? convKey
        return try await sendBinaryJSON(
            path: "/api/conversations/\(encoded)/upload",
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
        let encoded = channelId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? channelId
        return try await sendBinaryJSON(
            path: "/api/channels/\(encoded)/upload",
            query: [URLQueryItem(name: "name", value: filename)],
            bodyData: data,
            contentType: mimeType
        )
    }

    public func fetchQuotas() async throws -> QuotaResponse {
        try await sendJSON(path: "/api/quota", method: "GET", authenticated: true)
    }

    public func downloadFileData(path filePath: String) async throws -> Data {
        let token = try await validAccessToken()
        guard var components = URLComponents(url: baseURL, resolvingAgainstBaseURL: false) else {
            throw LoftAPIError.invalidResponse
        }
        components.path = "/api/file"
        components.queryItems = [URLQueryItem(name: "path", value: filePath)]
        guard let url = components.url else { throw LoftAPIError.invalidResponse }

        var request = URLRequest(url: url, cachePolicy: .returnCacheDataElseLoad, timeoutInterval: 30)
        request.httpMethod = "GET"
        for (k, v) in gatewayHeaders { request.setValue(v, forHTTPHeaderField: k) }
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")

        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            let code = (response as? HTTPURLResponse)?.statusCode ?? -1
            throw LoftAPIError.serverError(statusCode: code, message: "附件加载失败")
        }
        return data
    }

    public func listDevices() async throws -> [DeviceSessionInfo] {
        struct Envelope: Decodable { let devices: [DeviceSessionInfo] }
        let res: Envelope = try await sendJSON(path: "/api/auth/devices", method: "GET", authenticated: true)
        return res.devices
    }

    public func revokeDevice(deviceId: String) async throws {
        struct Envelope: Decodable { let ok: Bool }
        let _: Envelope = try await sendJSON(
            path: "/api/auth/devices/\(deviceId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? deviceId)",
            method: "DELETE",
            authenticated: true
        )
    }

    // MARK: - Workspace, Git & Terminals

    public func fetchWorkspaceTree(convKey: String, path subPath: String = "") async throws -> WorkspaceTreeResponse {
        let encoded = convKey.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? convKey
        var query: [URLQueryItem] = []
        if !subPath.isEmpty { query.append(URLQueryItem(name: "path", value: subPath)) }
        return try await sendJSON(path: "/api/conversations/\(encoded)/workspace-tree", query: query, method: "GET", authenticated: true)
    }

    public func fetchWorkspaceText(convKey: String, path filePath: String) async throws -> WorkspaceTextResponse {
        let encoded = convKey.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? convKey
        return try await sendJSON(
            path: "/api/conversations/\(encoded)/workspace-text",
            query: [URLQueryItem(name: "path", value: filePath)],
            method: "GET",
            authenticated: true
        )
    }

    public func fetchGitStatus(convKey: String) async throws -> GitStatusResponse {
        let encoded = convKey.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? convKey
        return try await sendJSON(path: "/api/conversations/\(encoded)/git-status", method: "GET", authenticated: true)
    }

    public func fetchGitDiff(convKey: String, path filePath: String, staged: Bool = false) async throws -> GitDiffResponse {
        let encoded = convKey.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? convKey
        return try await sendJSON(
            path: "/api/conversations/\(encoded)/git-diff",
            query: [
                URLQueryItem(name: "path", value: filePath),
                URLQueryItem(name: "staged", value: staged ? "1" : "0")
            ],
            method: "GET",
            authenticated: true
        )
    }

    public func gitStage(convKey: String, path filePath: String) async throws {
        struct Payload: Encodable { let path: String }
        struct EmptyResponse: Decodable {}
        let encoded = convKey.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? convKey
        let _: EmptyResponse = try await sendJSON(
            path: "/api/conversations/\(encoded)/git-stage",
            method: "POST",
            body: Payload(path: filePath),
            authenticated: true
        )
    }

    public func gitUnstage(convKey: String, path filePath: String) async throws {
        struct Payload: Encodable { let path: String }
        struct EmptyResponse: Decodable {}
        let encoded = convKey.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? convKey
        let _: EmptyResponse = try await sendJSON(
            path: "/api/conversations/\(encoded)/git-unstage",
            method: "POST",
            body: Payload(path: filePath),
            authenticated: true
        )
    }

    public func listTerminals() async throws -> TerminalsListResponse {
        try await sendJSON(path: "/api/terminals", method: "GET", authenticated: true)
    }

    public func createTerminal(cwd: String? = nil, cols: Int = 100, rows: Int = 30) async throws -> TerminalInfo {
        struct Payload: Encodable { let cwd: String?; let cols: Int; let rows: Int }
        return try await sendJSON(path: "/api/terminals", method: "POST", body: Payload(cwd: cwd, cols: cols, rows: rows), authenticated: true)
    }

    public func killTerminal(id: String) async throws {
        struct EmptyResponse: Decodable {}
        let encoded = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id
        let _: EmptyResponse = try await sendJSON(path: "/api/terminals/\(encoded)", method: "DELETE", authenticated: true)
    }

    // MARK: - New Conversations, Memos & Tasks

    public func listDirs(path subPath: String = "") async throws -> WorkspaceDirListing {
        var query: [URLQueryItem] = []
        if !subPath.isEmpty { query.append(URLQueryItem(name: "path", value: subPath)) }
        return try await sendJSON(path: "/api/dirs", query: query, method: "GET", authenticated: true)
    }

    public func createConversation(agent: String, cwd: String? = nil, worktree: Bool = false) async throws -> BootstrapConversationDTO {
        struct Payload: Encodable {
            let agent: String
            let cwd: String?
            let worktree: Bool?
        }
        return try await sendJSON(
            path: "/api/conversations",
            method: "POST",
            body: Payload(agent: agent, cwd: cwd?.isEmpty == true ? nil : cwd, worktree: worktree ? true : nil),
            authenticated: true
        )
    }

    public func listMemoSources() async throws -> [MemoSourceItem] {
        try await sendJSON(path: "/api/memos/sources", method: "GET", authenticated: true)
    }

    public func listMemoTree(sourceId: String, path subPath: String = "") async throws -> MemoTreeResponse {
        var query = [URLQueryItem(name: "source", value: sourceId)]
        if !subPath.isEmpty { query.append(URLQueryItem(name: "path", value: subPath)) }
        return try await sendJSON(path: "/api/memos/tree", query: query, method: "GET", authenticated: true)
    }

    public func readMemoFile(sourceId: String, path filePath: String) async throws -> MemoFileResponse {
        try await sendJSON(
            path: "/api/memos/file",
            query: [
                URLQueryItem(name: "source", value: sourceId),
                URLQueryItem(name: "path", value: filePath)
            ],
            method: "GET",
            authenticated: true
        )
    }

    public func saveMemoFile(sourceId: String, path filePath: String, text: String, version: String?) async throws -> MemoSaveResponse {
        struct Payload: Encodable {
            let text: String
            let version: String?
            func encode(to encoder: Encoder) throws {
                var c = encoder.container(keyedBy: CodingKeys.self)
                try c.encode(text, forKey: .text)
                if let version {
                    try c.encode(version, forKey: .version)
                } else {
                    try c.encodeNil(forKey: .version)
                }
            }
            enum CodingKeys: String, CodingKey { case text, version }
        }
        return try await sendJSON(
            path: "/api/memos/file",
            query: [
                URLQueryItem(name: "source", value: sourceId),
                URLQueryItem(name: "path", value: filePath)
            ],
            method: "PUT",
            body: Payload(text: text, version: version),
            authenticated: true
        )
    }

    public func listTasks() async throws -> TasksListResponse {
        try await sendJSON(path: "/api/tasks", method: "GET", authenticated: true)
    }

    public func runTaskNow(id: String) async throws {
        struct EmptyResponse: Decodable {}
        let encoded = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id
        let _: EmptyResponse = try await sendJSON(path: "/api/tasks/\(encoded)/run", method: "POST", authenticated: true)
    }

    public func setTaskEnabled(id: String, enabled: Bool) async throws {
        struct Payload: Encodable { let enabled: Bool }
        struct EmptyResponse: Decodable {}
        let encoded = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id
        let _: EmptyResponse = try await sendJSON(path: "/api/tasks/\(encoded)", method: "PATCH", body: Payload(enabled: enabled), authenticated: true)
    }

    public func deleteTask(id: String) async throws {
        struct EmptyResponse: Decodable {}
        let encoded = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id
        let _: EmptyResponse = try await sendJSON(path: "/api/tasks/\(encoded)", method: "DELETE", authenticated: true)
    }

    public func fetchMemoryOverview() async throws -> MemoryOverviewResponse {
        try await sendJSON(path: "/api/account/memory", method: "GET", authenticated: true)
    }

    public func addMemoryItem(text: String, kind: String = "fact", tier: String = "active") async throws {
        struct Payload: Encodable { let text: String; let kind: String; let tier: String }
        struct EmptyResponse: Decodable {}
        let _: EmptyResponse = try await sendJSON(path: "/api/account/memory/items", method: "POST", body: Payload(text: text, kind: kind, tier: tier), authenticated: true)
    }

    public func deleteMemoryItem(id: String) async throws {
        struct EmptyResponse: Decodable {}
        let encoded = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id
        let _: EmptyResponse = try await sendJSON(path: "/api/account/memory/items/\(encoded)", method: "DELETE", authenticated: true)
    }

    // MARK: - Internal Request Pipeline

    private func refreshCredentials(using current: DeviceCredentials) async throws -> DeviceCredentials {
        if let existing = refreshTask {
            return try await existing.value
        }
        let task = Task<DeviceCredentials, Error> {
            struct Payload: Encodable { let refreshToken: String }
            let refreshed: DeviceRefreshResponse = try await self.sendRawJSON(
                path: "/api/auth/device/refresh",
                query: [],
                method: "POST",
                bodyData: try JSONEncoder().encode(Payload(refreshToken: current.refreshToken)),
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
            try self.credentialStore.saveCredentials(updated, forServerProfileId: self.profileId)
            return updated
        }
        refreshTask = task
        defer { refreshTask = nil }
        return try await task.value
    }

    private func sendBinaryJSON<Response: Decodable>(
        path: String,
        query: [URLQueryItem],
        bodyData: Data,
        contentType: String
    ) async throws -> Response {
        let token = try await validAccessToken()
        do {
            return try await sendRawJSON(path: path, query: query, method: "POST", bodyData: bodyData, contentType: contentType, bearerToken: token)
        } catch LoftAPIError.unauthorized {
            guard let creds = try credentialStore.loadCredentials(forServerProfileId: profileId) else {
                throw LoftAPIError.unauthorized
            }
            let refreshed = try await refreshCredentials(using: creds)
            return try await sendRawJSON(path: path, query: query, method: "POST", bodyData: bodyData, contentType: contentType, bearerToken: refreshed.accessToken)
        }
    }

    private func sendJSON<Response: Decodable>(
        path: String,
        query: [URLQueryItem] = [],
        method: String,
        authenticated: Bool
    ) async throws -> Response {
        try await sendJSONWithRetry(path: path, query: query, method: method, bodyData: nil, authenticated: authenticated)
    }

    private func sendJSON<Body: Encodable, Response: Decodable>(
        path: String,
        query: [URLQueryItem] = [],
        method: String,
        body: Body,
        authenticated: Bool
    ) async throws -> Response {
        let data = try JSONEncoder().encode(body)
        return try await sendJSONWithRetry(path: path, query: query, method: method, bodyData: data, authenticated: authenticated)
    }

    private func sendJSONWithRetry<Response: Decodable>(
        path: String,
        query: [URLQueryItem],
        method: String,
        bodyData: Data?,
        authenticated: Bool
    ) async throws -> Response {
        let ct = bodyData == nil ? nil : "application/json; charset=utf-8"
        if !authenticated {
            return try await sendRawJSON(path: path, query: query, method: method, bodyData: bodyData, contentType: ct, bearerToken: nil)
        }
        let token = try await validAccessToken()
        do {
            return try await sendRawJSON(path: path, query: query, method: method, bodyData: bodyData, contentType: ct, bearerToken: token)
        } catch LoftAPIError.unauthorized {
            guard let creds = try credentialStore.loadCredentials(forServerProfileId: profileId) else {
                throw LoftAPIError.unauthorized
            }
            let refreshed = try await refreshCredentials(using: creds)
            return try await sendRawJSON(path: path, query: query, method: method, bodyData: bodyData, contentType: ct, bearerToken: refreshed.accessToken)
        }
    }

    private func sendRawJSON<Response: Decodable>(
        path: String,
        query: [URLQueryItem],
        method: String,
        bodyData: Data?,
        contentType: String?,
        bearerToken: String?
    ) async throws -> Response {
        guard var components = URLComponents(url: baseURL, resolvingAgainstBaseURL: false) else {
            throw LoftAPIError.invalidResponse
        }
        components.path = path
        if !query.isEmpty {
            components.queryItems = query
        }
        guard let url = components.url else {
            throw LoftAPIError.invalidResponse
        }

        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: 25)
        request.httpMethod = method
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        for (k, v) in gatewayHeaders {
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
        if let ct = http.value(forHTTPHeaderField: "Content-Type"),
           ct.lowercased().contains("text/html"),
           let finalURL = http.url {
            throw LoftAPIError.gatewayLoginRequired(finalURL)
        }
        if http.statusCode == 401 {
            throw LoftAPIError.unauthorized
        }
        guard (200..<300).contains(http.statusCode) else {
            let envelope = try? JSONDecoder().decode(ServerErrorEnvelope.self, from: data)
            let msg = envelope?.error ?? envelope?.message ?? String(data: data, encoding: .utf8) ?? "HTTP \(http.statusCode)"
            throw LoftAPIError.serverError(statusCode: http.statusCode, message: msg)
        }
        return try JSONDecoder().decode(Response.self, from: data)
    }
}
