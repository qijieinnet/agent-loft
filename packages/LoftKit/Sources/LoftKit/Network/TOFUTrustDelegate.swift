import CryptoKit
import Foundation
import Security

/// Supports standard system CA validation plus TOFU (Trust On First Use) SHA-256 pinning
/// for self-signed LAN / NAS HTTPS endpoints.
public final class TOFUTrustDelegate: NSObject, URLSessionDelegate, @unchecked Sendable {
    private let lock = NSLock()
    private var pinnedHostFingerprints: [String: String]

    public init(pinnedHostFingerprints: [String: String] = [:]) {
        self.pinnedHostFingerprints = pinnedHostFingerprints
    }

    public func updatePinnedFingerprint(_ sha256Hex: String, forHost host: String) {
        lock.withLock {
            pinnedHostFingerprints[host.lowercased()] = sha256Hex.lowercased()
        }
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
        let pinned = lock.withLock { pinnedHostFingerprints[host] }
        if let pinned,
           let actual = Self.leafCertificateSHA256(from: serverTrust),
           actual == pinned {
            completionHandler(.useCredential, URLCredential(trust: serverTrust))
            return
        }

        completionHandler(.performDefaultHandling, nil)
    }
}
