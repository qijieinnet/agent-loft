import Foundation

// Never let a gateway redirect carry the instance's headers (including custom headers) elsewhere.
private final class InstanceBackupRedirectPolicy: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest) async -> URLRequest? { nil }
}

extension LoftAPIClient {
    public func downloadInstanceBackup(named name: String, to destination: URL) async throws {
        let base = currentBaseURL()
        guard let url = LoftURLBuilder.buildURL(baseURL: base, segments: ["api", "system", "backup", "download"],
                                                query: [URLQueryItem(name: "name", value: name)]) else {
            throw LoftAPIError.invalidResponse
        }
        func fetch(token: String) async throws -> (URL, HTTPURLResponse) {
            var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: 120)
            for (key, value) in currentGatewayHeaders() { request.setValue(value, forHTTPHeaderField: key) }
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
            let (file, response) = try await session.download(for: request, delegate: InstanceBackupRedirectPolicy())
            guard let http = response as? HTTPURLResponse else {
                try? FileManager.default.removeItem(at: file)
                throw LoftAPIError.invalidResponse
            }
            return (file, http)
        }
        let token = try await validAccessToken()
        var (file, http) = try await fetch(token: token)
        if http.statusCode == 401 {
            try? FileManager.default.removeItem(at: file)
            let refreshed = try await refreshCredentials(failedAccessToken: token)
            (file, http) = try await fetch(token: refreshed.accessToken)
        }
        defer { try? FileManager.default.removeItem(at: file) }
        if Self.isGatewayRedirectResponse(http, baseURL: base) { throw LoftAPIError.gatewayLoginRequired(base) }
        if http.statusCode == 401 { throw LoftAPIError.unauthorized }
        guard http.url == url else { throw LoftAPIError.invalidResponse }
        guard http.statusCode == 200, http.mimeType == "application/octet-stream" else {
            throw LoftAPIError.serverError(statusCode: http.statusCode, message: "备份下载失败，请刷新后重试")
        }
        let manager = FileManager.default
        try manager.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file.path)
        if manager.fileExists(atPath: destination.path) {
            _ = try manager.replaceItemAt(destination, withItemAt: file, options: .usingNewMetadataOnly)
        } else { try manager.moveItem(at: file, to: destination) }
    }
}
