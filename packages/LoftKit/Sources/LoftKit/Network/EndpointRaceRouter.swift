import Foundation

public enum EndpointProbeError: Error, LocalizedError, Equatable {
    case noEndpointsConfigured
    case insecureRemoteEndpointBlocked(String)
    case allEndpointsFailed([String])
    case serverIdentityMismatch(expected: String, actual: String)
    case fingerprintMismatch(expected: String, actual: String)
    case gatewayLoginRequired(URL)
    case invalidResponse(Int)

    public var errorDescription: String? {
        switch self {
        case .noEndpointsConfigured:
            return "未配置任何服务器地址"
        case .insecureRemoteEndpointBlocked(let url):
            return "出于安全限制，非本机地址必须使用 HTTPS：\(url)"
        case .allEndpointsFailed(let reasons):
            return "所有地址均不可达：\(reasons.joined(separator: "；"))"
        case .serverIdentityMismatch(let expected, let actual):
            return "服务器身份不匹配（期望 \(expected)，实际 \(actual)）"
        case .fingerprintMismatch(let expected, let actual):
            return "服务器公钥指纹不匹配（期望 \(expected)，实际 \(actual)）"
        case .gatewayLoginRequired(let url):
            return "需要完成网关登录：\(url.absoluteString)"
        case .invalidResponse(let code):
            return "服务端返回异常状态码 \(code)"
        }
    }
}

public protocol EndpointProber: Sendable {
    func probe(
        endpoint: ServerEndpoint,
        headers: [String: String],
        timeout: TimeInterval
    ) async throws -> (identity: ServerIdentity, latencyMs: Int)
}

public final class URLEndpointProber: EndpointProber, Sendable {
    private let session: URLSession

    public init(session: URLSession = .shared) {
        self.session = session
    }

    public func probe(
        endpoint: ServerEndpoint,
        headers: [String: String],
        timeout: TimeInterval
    ) async throws -> (identity: ServerIdentity, latencyMs: Int) {
        guard var components = URLComponents(url: endpoint.url, resolvingAgainstBaseURL: false) else {
            throw EndpointProbeError.invalidResponse(-1)
        }
        components.percentEncodedPath = "/api/server/identity"
        guard let identityURL = components.url else {
            throw EndpointProbeError.invalidResponse(-1)
        }

        var request = URLRequest(url: identityURL, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: timeout)
        request.httpMethod = "GET"
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        for (k, v) in headers {
            request.setValue(v, forHTTPHeaderField: k)
        }

        let start = ContinuousClock.now
        let (data, response) = try await session.data(for: request)
        let elapsed = ContinuousClock.now - start
        let latencyMs = max(1, Int(elapsed.components.seconds * 1000) + Int(elapsed.components.attoseconds / 1_000_000_000_000_000))

        guard let http = response as? HTTPURLResponse else {
            throw EndpointProbeError.invalidResponse(-1)
        }
        if let contentType = http.value(forHTTPHeaderField: "Content-Type"),
           contentType.lowercased().contains("text/html") {
            // Always return the server's own origin URL, NEVER the already-consumed Cloudflare Access
            // redirect URL (`cloudflareaccess.com/cdn-cgi/access/login/...`), which fails with "Invalid login session".
            throw EndpointProbeError.gatewayLoginRequired(endpoint.url)
        }
        // Pre-v0.2.273 servers do not expose `/api/server/identity` and return 401 (unauthenticated catch-all) or 404.
        if http.statusCode == 404 || http.statusCode == 401 {
            return try await probeLegacyMe(endpoint: endpoint, headers: headers, timeout: timeout)
        }
        guard (200..<300).contains(http.statusCode) else {
            throw EndpointProbeError.invalidResponse(http.statusCode)
        }
        let identity = try JSONDecoder().decode(ServerIdentity.self, from: data)
        return (identity, latencyMs)
    }

    private func probeLegacyMe(
        endpoint: ServerEndpoint,
        headers: [String: String],
        timeout: TimeInterval
    ) async throws -> (identity: ServerIdentity, latencyMs: Int) {
        guard var components = URLComponents(url: endpoint.url, resolvingAgainstBaseURL: false) else {
            throw EndpointProbeError.invalidResponse(-1)
        }
        components.percentEncodedPath = "/api/me"
        guard let meURL = components.url else { throw EndpointProbeError.invalidResponse(-1) }
        var request = URLRequest(url: meURL, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: timeout)
        request.httpMethod = "GET"
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        for (k, v) in headers {
            request.setValue(v, forHTTPHeaderField: k)
        }
        let start = ContinuousClock.now
        let (data, response) = try await session.data(for: request)
        let elapsed = ContinuousClock.now - start
        let latencyMs = max(1, Int(elapsed.components.seconds * 1000) + Int(elapsed.components.attoseconds / 1_000_000_000_000_000))
        guard let http = response as? HTTPURLResponse else {
            throw EndpointProbeError.invalidResponse(-1)
        }
        if let contentType = http.value(forHTTPHeaderField: "Content-Type"),
           contentType.lowercased().contains("text/html") {
            throw EndpointProbeError.gatewayLoginRequired(endpoint.url)
        }
        guard (200..<300).contains(http.statusCode) else {
            throw EndpointProbeError.invalidResponse(http.statusCode)
        }
        let me = try JSONDecoder().decode(MeResponse.self, from: data)
        if let id = me.serverIdentity {
            return (id, latencyMs)
        }
        return (
            ServerIdentity(
                serverId: "legacy:\(endpoint.url.host() ?? endpoint.url.absoluteString)",
                fingerprint: "legacy-unverified",
                name: endpoint.label ?? endpoint.url.host(),
                protocolVersion: 0,
                authModes: ["cookie"]
            ),
            latencyMs
        )
    }
}

/// Probes candidate endpoints in parallel with strict per-endpoint gateway credential scoping,
/// enforces HTTPS for non-loopback endpoints (unless explicitly opted in), verifies host identity
/// and TOFU fingerprint, and chooses the optimal reachable path.
public struct EndpointRaceRouter: Sendable {
    private let prober: EndpointProber
    private let timeout: TimeInterval

    public init(prober: EndpointProber = URLEndpointProber(), timeout: TimeInterval = 4.0) {
        self.prober = prober
        self.timeout = timeout
    }

    public func resolve(
        profile: ServerProfile,
        cfAccessClientSecret: String? = nil,
        headersForEndpoint: (@Sendable (ServerEndpoint) -> [String: String])? = nil
    ) async throws -> ResolvedEndpoint {
        guard !profile.endpoints.isEmpty else {
            throw EndpointProbeError.noEndpointsConfigured
        }

        enum Outcome: Sendable {
            case success(ResolvedEndpoint)
            case failure(String)
            case gatewayAuth(URL)
        }

        let expectedServerId = profile.serverId
        let expectedFingerprint = profile.trustedFingerprint
        let allowInsecureHTTP = profile.allowInsecureRemoteHTTP
        let gateway = profile.runtimeScopedGateway()
        let bestPossiblePriority = profile.endpoints.map(\.effectivePriority).min() ?? 0
        let bestPriorityCount = profile.endpoints.filter { $0.effectivePriority == bestPossiblePriority }.count

        let outcomes: [Outcome] = await withTaskGroup(of: Outcome.self) { group in
            for endpoint in profile.endpoints {
                group.addTask {
                    if !endpoint.isLoopback && !endpoint.isHTTPS && !allowInsecureHTTP {
                        return .failure(EndpointProbeError.insecureRemoteEndpointBlocked(endpoint.url.absoluteString).localizedDescription)
                    }

                    let scopedHeaders = headersForEndpoint?(endpoint)
                        ?? gateway.scopedHeaders(for: endpoint, cfAccessClientSecret: cfAccessClientSecret)

                    do {
                        let (identity, latencyMs) = try await prober.probe(
                            endpoint: endpoint,
                            headers: scopedHeaders,
                            timeout: timeout
                        )
                        if let expectedServerId, !expectedServerId.isEmpty, identity.serverId != expectedServerId {
                            return .failure("\(endpoint.kind.displayLabel): \(EndpointProbeError.serverIdentityMismatch(expected: expectedServerId, actual: identity.serverId).localizedDescription)")
                        }
                        if let expectedFingerprint, !expectedFingerprint.isEmpty,
                           expectedFingerprint != "legacy-unverified",
                           identity.fingerprint != expectedFingerprint {
                            return .failure("\(endpoint.kind.displayLabel): \(EndpointProbeError.fingerprintMismatch(expected: expectedFingerprint, actual: identity.fingerprint).localizedDescription)")
                        }
                        return .success(ResolvedEndpoint(endpoint: endpoint, identity: identity, latencyMs: latencyMs))
                    } catch EndpointProbeError.gatewayLoginRequired(let url) {
                        return .gatewayAuth(url)
                    } catch {
                        return .failure("\(endpoint.kind.displayLabel)(\(endpoint.url.host() ?? endpoint.url.absoluteString)): \(error.localizedDescription)")
                    }
                }
            }

            var collected: [Outcome] = []
            for await outcome in group {
                collected.append(outcome)
                // Short-circuit immediately when the sole highest-priority endpoint (e.g. local 127.0.0.1) succeeds,
                // so a slow or unreachable WAN endpoint never blocks local loopback connections.
                if bestPriorityCount == 1,
                   case .success(let resolved) = outcome,
                   resolved.endpoint.effectivePriority == bestPossiblePriority {
                    group.cancelAll()
                    break
                }
            }
            return collected
        }

        let successes = outcomes.compactMap { outcome -> ResolvedEndpoint? in
            if case .success(let resolved) = outcome { return resolved }
            return nil
        }

        if let best = successes.sorted(by: { lhs, rhs in
            if lhs.endpoint.effectivePriority != rhs.endpoint.effectivePriority {
                return lhs.endpoint.effectivePriority < rhs.endpoint.effectivePriority
            }
            return lhs.latencyMs < rhs.latencyMs
        }).first {
            return best
        }

        for outcome in outcomes {
            if case .gatewayAuth(let url) = outcome {
                throw EndpointProbeError.gatewayLoginRequired(url)
            }
        }

        let failures = outcomes.compactMap { outcome -> String? in
            if case .failure(let message) = outcome { return message }
            return nil
        }
        throw EndpointProbeError.allEndpointsFailed(failures)
    }
}
