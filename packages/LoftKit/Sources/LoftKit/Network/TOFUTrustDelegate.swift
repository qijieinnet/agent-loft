import CryptoKit
import Foundation
import Security

/// Strict TLS trust delegate with TOFU (Trust On First Use) SHA-256 certificate pinning
/// and cross-origin redirect credential stripping.
///
/// Security guarantee: if a host has a pinned SHA-256 fingerprint, a mismatched certificate
/// is STRICTLY REJECTED (never falls back to system default trust).
public final class TOFUTrustDelegate: NSObject, URLSessionDelegate, URLSessionTaskDelegate, @unchecked Sendable {
    private let lock = NSLock()
    private var pinnedHostFingerprints: [String: String]
    private var observedUntrustedFingerprints: [String: String] = [:]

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

    public func lastObservedFingerprint(forHost host: String) -> String? {
        lock.withLock { observedUntrustedFingerprints[host.lowercased()] }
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
                completionHandler(.useCredential, URLCredential(trust: serverTrust))
            } else {
                if let actual {
                    lock.withLock { observedUntrustedFingerprints[host] = actual }
                }
                // Strict pin violation: NEVER fall back to default CA validation.
                completionHandler(.cancelAuthenticationChallenge, nil)
            }
            return
        }

        if let actual {
            lock.withLock { observedUntrustedFingerprints[host] = actual }
        }
        completionHandler(.performDefaultHandling, nil)
    }

    /// Blocks cross-origin redirects for requests carrying sensitive bodies or non-safe HTTP methods
    /// (preventing password / refresh token leakage), and strips auth headers on safe GET/HEAD redirects.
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
            sanitized.setValue(nil, forHTTPHeaderField: "Authorization")
            sanitized.setValue(nil, forHTTPHeaderField: "CF-Access-Client-Id")
            sanitized.setValue(nil, forHTTPHeaderField: "CF-Access-Client-Secret")
            sanitized.setValue(nil, forHTTPHeaderField: "Cookie")
            completionHandler(sanitized)
            return
        }
        completionHandler(request)
    }
}
