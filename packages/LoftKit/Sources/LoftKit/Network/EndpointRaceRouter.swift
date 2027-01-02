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

    /// Returns any TLS challenge issue recorded by this prober's trust delegate for `host`,
    /// allowing the router to distinguish true TLS pin cancellations from plain request cancellations.
    func observedTLSIssue(forHost host: String) -> TOFUTrustDelegate.ObservedTLSIssue?
}

public extension EndpointProber {
    func observedTLSIssue(forHost host: String) -> TOFUTrustDelegate.ObservedTLSIssue? { nil }
}

public final class URLEndpointProber: EndpointProber, Sendable {
    private let session: URLSession

    public init(session: URLSession = .shared) {
        self.session = session
    }

    public func observedTLSIssue(forHost host: String) -> TOFUTrustDelegate.ObservedTLSIssue? {
        (session.delegate as? TOFUTrustDelegate)?.lastObservedIssue(forHost: host)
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
        if LoftAPIClient.isGatewayRedirectResponse(http, baseURL: endpoint.url) {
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
        if LoftAPIClient.isGatewayRedirectResponse(http, baseURL: endpoint.url) {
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

public struct EndpointRaceFailure: Error, LocalizedError, Sendable {
    public let probeError: EndpointProbeError
    public let tlsFailedHosts: Set<String>
    public let tlsIssuesByHost: [String: TOFUTrustDelegate.ObservedTLSIssue]
    public let hasRetryableNonTLSFailure: Bool
    public let gatewayLoginURL: URL?

    public var errorDescription: String? { probeError.errorDescription }

    public init(
        probeError: EndpointProbeError,
        tlsFailedHosts: Set<String>,
        tlsIssuesByHost: [String: TOFUTrustDelegate.ObservedTLSIssue] = [:],
        hasRetryableNonTLSFailure: Bool,
        gatewayLoginURL: URL? = nil
    ) {
        self.probeError = probeError
        self.tlsFailedHosts = tlsFailedHosts
        self.tlsIssuesByHost = tlsIssuesByHost
        self.hasRetryableNonTLSFailure = hasRetryableNonTLSFailure
        self.gatewayLoginURL = gatewayLoginURL
    }
}

/// Probes candidate endpoints in parallel with strict per-endpoint gateway credential scoping,
/// enforces HTTPS for non-loopback endpoints (unless explicitly opted in), verifies host identity
/// and TOFU fingerprint, and chooses the optimal reachable path.
public struct EndpointRaceRouter: Sendable {
    private let prober: EndpointProber
    private let timeout: TimeInterval
    private let higherPriorityGracePeriod: TimeInterval

    public init(
        prober: EndpointProber = URLEndpointProber(),
        timeout: TimeInterval = 4.0,
        higherPriorityGracePeriod: TimeInterval = 0.45
    ) {
        self.prober = prober
        self.timeout = timeout
        self.higherPriorityGracePeriod = higherPriorityGracePeriod
    }

    public func resolve(
        profile: ServerProfile,
        cfAccessClientSecret: String? = nil,
        headersForEndpoint: (@Sendable (ServerEndpoint) -> [String: String])? = nil
    ) async throws -> ResolvedEndpoint {
        do {
            return try await resolveWithDiagnostics(
                profile: profile,
                cfAccessClientSecret: cfAccessClientSecret,
                headersForEndpoint: headersForEndpoint
            )
        } catch let failure as EndpointRaceFailure {
            throw failure.probeError
        }
    }

    public func resolveWithDiagnostics(
        profile: ServerProfile,
        cfAccessClientSecret: String? = nil,
        headersForEndpoint: (@Sendable (ServerEndpoint) -> [String: String])? = nil
    ) async throws -> ResolvedEndpoint {
        try Task.checkCancellation()
        guard !profile.endpoints.isEmpty else {
            throw EndpointProbeError.noEndpointsConfigured
        }

        enum Outcome: Sendable {
            case success(ResolvedEndpoint, priority: Int, order: Int)
            case failure(String, priority: Int, host: String?, tlsIssue: TOFUTrustDelegate.ObservedTLSIssue?, isTLS: Bool, retryable: Bool)
            case gatewayAuth(URL, priority: Int, order: Int)
            case graceExpired
            case cancelled
        }

        let expectedServerId = profile.serverId
        let expectedFingerprint = profile.trustedFingerprint
        let allowInsecureHTTP = profile.allowInsecureRemoteHTTP
        let gateway = profile.runtimeScopedGateway()
        let grace = higherPriorityGracePeriod

        let outcomes: [Outcome] = await withTaskGroup(of: Outcome.self) { group in
            var inFlightPriorities: [Int] = []
            for (orderIndex, endpoint) in profile.endpoints.enumerated() {
                let epPriority = endpoint.effectivePriority
                inFlightPriorities.append(epPriority)
                group.addTask {
                    if Task.isCancelled { return .cancelled }
                    if !endpoint.isLoopback && !endpoint.isHTTPS && !allowInsecureHTTP {
                        return .failure(
                            EndpointProbeError.insecureRemoteEndpointBlocked(endpoint.url.absoluteString).localizedDescription,
                            priority: epPriority,
                            host: endpoint.url.host()?.lowercased(),
                            tlsIssue: nil,
                            isTLS: false,
                            retryable: false
                        )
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
                            return .failure(
                                "\(endpoint.kind.displayLabel): \(EndpointProbeError.serverIdentityMismatch(expected: expectedServerId, actual: identity.serverId).localizedDescription)",
                                priority: epPriority,
                                host: endpoint.url.host()?.lowercased(),
                                tlsIssue: nil,
                                isTLS: false,
                                retryable: false
                            )
                        }
                        if let expectedFingerprint, !expectedFingerprint.isEmpty,
                           expectedFingerprint != "legacy-unverified",
                           identity.fingerprint != expectedFingerprint {
                            return .failure(
                                "\(endpoint.kind.displayLabel): \(EndpointProbeError.fingerprintMismatch(expected: expectedFingerprint, actual: identity.fingerprint).localizedDescription)",
                                priority: epPriority,
                                host: endpoint.url.host()?.lowercased(),
                                tlsIssue: nil,
                                isTLS: false,
                                retryable: false
                            )
                        }
                        return .success(ResolvedEndpoint(endpoint: endpoint, identity: identity, latencyMs: latencyMs), priority: epPriority, order: orderIndex)
                    } catch EndpointProbeError.gatewayLoginRequired(let url) {
                        return .gatewayAuth(url, priority: epPriority, order: orderIndex)
                    } catch is CancellationError {
                        return .cancelled
                    } catch {
                        let host = endpoint.url.host()?.lowercased()
                        let observedIssue = (endpoint.isHTTPS && host != nil) ? prober.observedTLSIssue(forHost: host!) : nil
                        let isTLSErr = TOFUTrustDelegate.isTLSCertificateError(error)
                        let nsErr = error as NSError
                        let isURLCancelled = (error as? URLError)?.code == .cancelled
                            || (nsErr.domain == NSURLErrorDomain && nsErr.code == NSURLErrorCancelled)
                        // Only treat URLSession `.cancelled` as a TLS pin cancellation when the trust delegate
                        // actually recorded a TLS challenge issue for this host.
                        let isPinCancel = isURLCancelled && observedIssue != nil
                        let isTLS = isTLSErr || isPinCancel
                        return .failure(
                            "\(endpoint.kind.displayLabel)(\(endpoint.url.host() ?? endpoint.url.absoluteString)): \(error.localizedDescription)",
                            priority: epPriority,
                            host: host,
                            tlsIssue: isTLS ? observedIssue : nil,
                            isTLS: isTLS,
                            retryable: !isTLS
                        )
                    }
                }
            }

            func removeInFlight(priority: Int) {
                if let idx = inFlightPriorities.firstIndex(of: priority) {
                    inFlightPriorities.remove(at: idx)
                }
            }

            var collected: [Outcome] = []
            var bestSuccess: ResolvedEndpoint? = nil
            var graceScheduled = false

            for await outcome in group {
                switch outcome {
                case .cancelled:
                    continue
                case .graceExpired:
                    if !Task.isCancelled, bestSuccess != nil {
                        group.cancelAll()
                        return collected
                    }
                    continue
                case .success(let resolved, let priority, _):
                    removeInFlight(priority: priority)
                    collected.append(outcome)
                    if let current = bestSuccess {
                        if resolved.endpoint.effectivePriority < current.endpoint.effectivePriority ||
                            (resolved.endpoint.effectivePriority == current.endpoint.effectivePriority && resolved.latencyMs < current.latencyMs) {
                            bestSuccess = resolved
                        }
                    } else {
                        bestSuccess = resolved
                    }
                case .failure(_, let priority, _, _, _, _), .gatewayAuth(_, let priority, _):
                    removeInFlight(priority: priority)
                    collected.append(outcome)
                }

                if inFlightPriorities.isEmpty {
                    group.cancelAll()
                    break
                }

                if let best = bestSuccess {
                    // Short-circuit immediately when no remaining in-flight endpoint can beat or tie the best winner
                    // (e.g., local loopback succeeded, or higher-priority local/LAN already failed and WAN succeeded).
                    if inFlightPriorities.allSatisfy({ $0 > best.endpoint.effectivePriority }) {
                        group.cancelAll()
                        break
                    }
                    // Otherwise a higher/equal-priority endpoint (e.g. LAN when away from home) is still hanging:
                    // wait only a short grace period so healthy LAN still wins without stalling 4s on dead IPs.
                    if !graceScheduled {
                        graceScheduled = true
                        if grace <= 0 {
                            group.cancelAll()
                            break
                        }
                        group.addTask {
                            do {
                                try await Task.sleep(for: .seconds(grace))
                                return Task.isCancelled ? .cancelled : .graceExpired
                            } catch {
                                return .cancelled
                            }
                        }
                    }
                }
            }
            return collected
        }

        try Task.checkCancellation()

        let successes = outcomes.compactMap { outcome -> ResolvedEndpoint? in
            if case .success(let resolved, _, _) = outcome { return resolved }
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

        var failures: [String] = []
        var tlsHosts = Set<String>()
        var tlsIssuesByHost: [String: TOFUTrustDelegate.ObservedTLSIssue] = [:]
        var hasRetryableNonTLS = false
        for outcome in outcomes {
            if case .failure(let message, _, let host, let tlsIssue, let isTLS, let retryable) = outcome {
                failures.append(message)
                if isTLS, let host {
                    tlsHosts.insert(host)
                    if let tlsIssue { tlsIssuesByHost[host] = tlsIssue }
                }
                if retryable { hasRetryableNonTLS = true }
            }
        }

        let gatewayAuths = outcomes.compactMap { outcome -> (url: URL, priority: Int, order: Int)? in
            if case .gatewayAuth(let url, let priority, let order) = outcome { return (url, priority, order) }
            return nil
        }
        if let preferredGateway = gatewayAuths.sorted(by: { lhs, rhs in
            if lhs.priority != rhs.priority { return lhs.priority < rhs.priority }
            return lhs.order < rhs.order
        }).first {
            if hasRetryableNonTLS || !tlsHosts.isEmpty {
                throw EndpointRaceFailure(
                    probeError: .gatewayLoginRequired(preferredGateway.url),
                    tlsFailedHosts: tlsHosts,
                    tlsIssuesByHost: tlsIssuesByHost,
                    hasRetryableNonTLSFailure: hasRetryableNonTLS,
                    gatewayLoginURL: preferredGateway.url
                )
            }
            throw EndpointProbeError.gatewayLoginRequired(preferredGateway.url)
        }

        throw EndpointRaceFailure(
            probeError: .allEndpointsFailed(failures),
            tlsFailedHosts: tlsHosts,
            tlsIssuesByHost: tlsIssuesByHost,
            hasRetryableNonTLSFailure: hasRetryableNonTLS,
            gatewayLoginURL: nil
        )
    }
}
