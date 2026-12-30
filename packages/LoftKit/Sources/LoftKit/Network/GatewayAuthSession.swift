#if canImport(AuthenticationServices)
import AuthenticationServices
import Foundation

#if os(macOS)
import AppKit

@MainActor
private final class MacWebAuthPresentationAnchor: NSObject, ASWebAuthenticationPresentationContextProviding {
    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        NSApp.keyWindow ?? NSApp.windows.first ?? ASPresentationAnchor()
    }
}

/// Launches the OS-level ASWebAuthenticationSession for Cloudflare Access / reverse-proxy SSO
/// without embedding any browser engine inside the application.
@MainActor
public final class GatewayAuthSession {
    private let anchor = MacWebAuthPresentationAnchor()

    public init() {}

    public func authenticate(url: URL, callbackScheme: String = "agentloft") async throws -> URL {
        try await withCheckedThrowingContinuation { continuation in
            let session = ASWebAuthenticationSession(
                url: url,
                callbackURLScheme: callbackScheme
            ) { callbackURL, error in
                if let error {
                    continuation.resume(throwing: error)
                } else if let callbackURL {
                    continuation.resume(returning: callbackURL)
                } else {
                    continuation.resume(throwing: CancellationError())
                }
            }
            session.presentationContextProvider = anchor
            session.prefersEphemeralWebBrowserSession = false
            session.start()
        }
    }
}
#endif
#endif
