import Foundation

extension LoftAPIClient {
    // Chat history is streamed as NDJSON and can be considerably larger than memory.
    public func exportPersonalData(history: Bool, to destination: URL, session: URLSession) async throws {
        func fetch(token: String) async throws -> (URL, HTTPURLResponse, LoftEndpointConfig) {
            let ep = currentEndpoint()
            guard let url = LoftURLBuilder.buildURL(baseURL: ep.baseURL, segments: ["api", "account", history ? "history" : "memory", "export"]) else {
                throw LoftAPIError.invalidResponse
            }
            var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: 120)
            for (key, value) in ep.validatedHeaders(for: url) { request.setValue(value, forHTTPHeaderField: key) }
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
            let (file, response) = try await session.download(for: request, delegate: AuthenticatedNoCrossOriginRedirectDelegate())
            guard let http = response as? HTTPURLResponse else {
                try? FileManager.default.removeItem(at: file)
                throw LoftAPIError.invalidResponse
            }
            return (file, http, ep)
        }
        let token = try await validAccessToken()
        var (file, http, ep) = try await fetch(token: token)
        if http.statusCode == 401 {
            try? FileManager.default.removeItem(at: file)
            let refreshed = try await refreshCredentials(failedAccessToken: token)
            (file, http, ep) = try await fetch(token: refreshed.accessToken)
        }
        defer { try? FileManager.default.removeItem(at: file) }
        if Self.isGatewayRedirectResponse(http, baseURL: ep.baseURL) { throw LoftAPIError.gatewayLoginRequired(ep.baseURL) }
        if http.statusCode == 401 { throw LoftAPIError.unauthorized }
        if let finalURL = http.url,
           ServerEndpoint.originString(for: finalURL) != ServerEndpoint.originString(for: ep.baseURL) {
            throw LoftAPIError.gatewayLoginRequired(ep.baseURL)
        }
        guard http.statusCode == 200, http.mimeType == (history ? "application/x-ndjson" : "application/json") else {
            throw LoftAPIError.serverError(statusCode: http.statusCode, message: "未收到有效的导出文件")
        }
        try Task.checkCancellation()
        let manager = FileManager.default
        try manager.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file.path)
        if manager.fileExists(atPath: destination.path) {
            _ = try manager.replaceItemAt(destination, withItemAt: file, options: .usingNewMetadataOnly)
        } else {
            try manager.moveItem(at: file, to: destination)
        }
    }

    public func importPersonalMemory(from url: URL) async throws -> SettingValue {
        let size = try url.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
        guard size <= 50 * 1024 * 1024 else { throw CocoaError(.fileReadTooLarge) }
        let data = try Data(contentsOf: url, options: .mappedIfSafe)
        guard let backup = try? JSONDecoder().decode([String: SettingValue].self, from: data),
              backup["format"] == .string("agent-loft-memory"), case .array? = backup["items"] else {
            throw CocoaError(.fileReadCorruptFile)
        }
        return try await settings(["account", "memory", "import"], method: "POST", body: backup)
    }
}
