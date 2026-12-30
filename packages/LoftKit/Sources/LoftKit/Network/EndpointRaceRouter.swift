import Foundation

public enum EndpointProbeError: Error, LocalizedError, Equatable {
    case noEndpointsConfigured
    case allEndpointsFailed([String])
    case serverIdentityMismatch(expected: String, actual: String)
    case fingerprintMismatch(expected: String, actual: String)
    case gatewayLoginRequired(URL)
    case invalidResponse(Int)

    public var errorDescription: String? {
        switch self {
        case .noEndpointsConfigured:
            return "未配置任何服务器地址"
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
        let identityURL = endpoint.url.appendingPathComponent("api/server/identity")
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
           contentType.lowercased().contains("text/html"),
           let finalURL = http.url {
            throw EndpointProbeError.gatewayLoginRequired(finalURL)
        }
        if http.statusCode == 404 {
            // Backward compatibility fallback for servers that haven't upgraded to M0 yet.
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
        let meURL = endpoint.url.appendingPathComponent("api/me")
        var request = URLRequest(url: meURL, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: timeout)
        request.httpMethod = "GET"
        for (k, v) in headers {
            request.setValue(v, forHTTPHeaderField: k)
        }
        let start = ContinuousClock.now
        let (data, response) = try await session.data(for: request)
        let elapsed = ContinuousClock.now - start
        let latencyMs = max(1, Int(elapsed.components.seconds * 1000) + Int(elapsed.components.attoseconds / 1_000_000_000_000_000))
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            let code = (response as? HTTPURLResponse)?.statusCode ?? -1
            throw EndpointProbeError.invalidResponse(code)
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

/// Probes all configured endpoints in parallel, validates host identity + TOFU fingerprint,
/// and chooses the optimal reachable path (priority first, latency tie-breaker).
public struct EndpointRaceRouter: Sendable {
    private let prober: EndpointProber
    private let timeout: TimeInterval

    public init(prober: EndpointProber = URLEndpointProber(), timeout: TimeInterval = 4.0) {
        self.prober = prober
        self.timeout = timeout
    }

    public func resolve(
        profile: ServerProfile,
        gatewayHeaders: [String: String] = [:]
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

        let outcomes: [Outcome] = await withTaskGroup(of: Outcome.self) { group in
            for endpoint in profile.endpoints {
                group.addTask {
                    do {
                        let (identity, latencyMs) = try await prober.probe(
                            endpoint: endpoint,
                            headers: gatewayHeaders,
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
