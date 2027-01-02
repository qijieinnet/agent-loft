import CryptoKit
import Foundation
import Security

/// Strict TLS trust delegate with TOFU (Trust On First Use) SHA-256 certificate pinning
/// and cross-origin redirect credential stripping.
///
/// Security guarantee: if a host has a pinned SHA-256 fingerprint, a mismatched certificate
/// is STRICTLY REJECTED (never falls back to system default trust).
public final class TOFUTrustDelegate: NSObject, URLSessionDelegate, URLSessionTaskDelegate, @unchecked Sendable {
    public enum ObservedTLSIssueKind: String, Sendable, Equatable {
        case untrustedCertificate
        case pinnedFingerprintMismatch
    }

    public struct ObservedTLSIssue: Sendable, Equatable {
        public let host: String
        public let fingerprint: String
        public let kind: ObservedTLSIssueKind

        public init(host: String, fingerprint: String, kind: ObservedTLSIssueKind) {
            self.host = host
            self.fingerprint = fingerprint
            self.kind = kind
        }
    }

    private static let safeCrossOriginHeaders: Set<String> = [
        "accept", "accept-encoding", "accept-language", "user-agent", "range", "if-none-match", "if-modified-since"
    ]

    private let lock = NSLock()
    private var pinnedHostFingerprints: [String: String]
    private var observedIssues: [String: ObservedTLSIssue] = [:]

    public init(pinnedHostFingerprints: [String: String] = [:]) {
        var normalized: [String: String] = [:]
        for (host, fp) in pinnedHostFingerprints {
            normalized[host.lowercased()] = fp.lowercased()
        }
        self.pinnedHostFingerprints = normalized
    }

    public func updatePinnedFingerprint(_ sha256Hex: String, forHost host: String) {
        lock.withLock {
            pinnedHostFingerprints[host.lowercased()] = sha256Hex.lowercased()
        }
    }

    public func clearObservedFingerprints() {
        lock.withLock { observedIssues.removeAll() }
    }

    public func lastObservedIssue(forHost host: String) -> ObservedTLSIssue? {
        lock.withLock { observedIssues[host.lowercased()] }
    }

    public func lastObservedFingerprint(forHost host: String) -> String? {
        lock.withLock { observedIssues[host.lowercased()]?.fingerprint }
    }

    /// Returns true ONLY when `error` represents an actual TLS/certificate trust failure,
    /// preventing HTTP 5xx/4xx/timeout/user-cancel errors from triggering false certificate prompts.
    public static func isTLSCertificateError(_ error: Error) -> Bool {
        let tlsCodes: Set<URLError.Code> = [
            .serverCertificateHasBadDate,
            .serverCertificateUntrusted,
            .serverCertificateHasUnknownRoot,
            .serverCertificateNotYetValid,
            .secureConnectionFailed,
            .clientCertificateRejected,
            .clientCertificateRequired
        ]
        var cursor: Error? = error
        var depth = 0
        while let current = cursor, depth < 8 {
            depth += 1
            if let urlErr = current as? URLError, tlsCodes.contains(urlErr.code) {
                return true
            }
            let nsErr = current as NSError
            if nsErr.domain == NSURLErrorDomain {
                let code = URLError.Code(rawValue: nsErr.code)
                if tlsCodes.contains(code) { return true }
            }
            if nsErr.domain == kCFErrorDomainCFNetwork as String,
               (-1206 ... -1200).contains(nsErr.code) {
                return true
            }
            cursor = nsErr.userInfo[NSUnderlyingErrorKey] as? Error
        }
        return false
    }

    public static func leafCertificateSHA256(from serverTrust: SecTrust) -> String? {
        guard let chain = SecTrustCopyCertificateChain(serverTrust) as? [SecCertificate],
              let leaf = chain.first else {
            return nil
        }
        let data = SecCertificateCopyData(leaf) as Data
        let digest = SHA256.hash(data: data)
        return digest.map { String(format: "%02x", $0) }.joined()
    }

    public func urlSession(
        _ session: URLSession,
        didReceive challenge: URLAuthenticationChallenge,
        completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        guard challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
              let serverTrust = challenge.protectionSpace.serverTrust else {
            completionHandler(.performDefaultHandling, nil)
            return
        }

        let host = challenge.protectionSpace.host.lowercased()
        let actual = Self.leafCertificateSHA256(from: serverTrust)
        let pinned = lock.withLock { pinnedHostFingerprints[host] }

        if let pinned {
            if let actual, actual == pinned {
                lock.withLock { _ = observedIssues.removeValue(forKey: host) }
                completionHandler(.useCredential, URLCredential(trust: serverTrust))
            } else {
                if let actual {
                    lock.withLock {
                        observedIssues[host] = ObservedTLSIssue(
                            host: host,
                            fingerprint: actual,
                            kind: .pinnedFingerprintMismatch
                        )
                    }
                }
                // Strict pin violation: NEVER fall back to default CA validation.
                completionHandler(.cancelAuthenticationChallenge, nil)
            }
            return
        }

        // Only record an untrusted fingerprint when the system trust evaluation actually rejects
        // the certificate. Valid CA-signed certs (e.g. Cloudflare / Let's Encrypt) MUST NOT be
        // recorded as untrusted, otherwise subsequent HTTP 5xx/timeout errors falsely trigger
        // self-signed certificate prompts and pin short-lived CA leaf certificates.
        if SecTrustEvaluateWithError(serverTrust, nil) {
            lock.withLock { _ = observedIssues.removeValue(forKey: host) }
        } else if let actual {
            lock.withLock {
                observedIssues[host] = ObservedTLSIssue(
                    host: host,
                    fingerprint: actual,
                    kind: .untrustedCertificate
                )
            }
        }
        completionHandler(.performDefaultHandling, nil)
    }

    /// Blocks cross-origin redirects for requests carrying sensitive bodies or non-safe HTTP methods
    /// (preventing password / refresh token leakage), and strips auth & custom headers on safe GET/HEAD redirects.
    public func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        guard let oldURL = task.originalRequest?.url, let newURL = request.url else {
            completionHandler(request)
            return
        }
        let oldOrigin = ServerEndpoint.originString(for: oldURL)
        let newOrigin = ServerEndpoint.originString(for: newURL)
        if oldOrigin != newOrigin {
            let origMethod = (task.originalRequest?.httpMethod ?? "GET").uppercased()
            let hasBody = (task.originalRequest?.httpBody?.isEmpty == false)
                || (task.originalRequest?.httpBodyStream != nil)
                || (request.httpBody?.isEmpty == false)
                || (request.httpBodyStream != nil)
            if hasBody || (origMethod != "GET" && origMethod != "HEAD") {
                // Strictly refuse to forward non-safe / body-bearing requests across origins.
                completionHandler(nil)
                return
            }
            var sanitized = request
            // Strip Authorization, Cookie, CF-Access-*, and ANY custom gateway headers so no secret leaks cross-origin.
            if let fields = sanitized.allHTTPHeaderFields {
                for key in fields.keys where !Self.safeCrossOriginHeaders.contains(key.lowercased()) {
                    sanitized.setValue(nil, forHTTPHeaderField: key)
                }
            }
            completionHandler(sanitized)
            return
        }
        completionHandler(request)
    }
}
