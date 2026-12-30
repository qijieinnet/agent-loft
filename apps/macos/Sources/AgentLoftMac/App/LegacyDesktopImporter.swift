import Foundation
import LoftKit

/// One server discovered inside the legacy Electron desktop config
/// (`~/Library/Application Support/Agent Loft/config.json`).
struct LegacyServerCandidate: Identifiable, Sendable, Hashable {
    var id: String { legacyId }
    let legacyId: String
    let name: String
    let icon: String
    let url: URL
    let endpointKind: EndpointKind
    let normalizedCertSHA256: String?
    let cfAccessClientId: String?
    let requiresCFSecretReentry: Bool
    let allowInsecureRemoteHTTP: Bool
    let alreadyExists: Bool

    var canonicalOrigin: String {
        ServerEndpoint.originString(for: url)
    }

    /// Converts this legacy Electron server entry into a native `ServerProfile`.
    /// Note: `allowedOrigins` intentionally remains empty if CF Access Client ID was present,
    /// because Electron `safeStorage` secrets cannot be decrypted across apps; user will re-enter secret safely.
    func toServerProfile() -> ServerProfile {
        let endpoint = ServerEndpoint(
            kind: endpointKind,
            url: url,
            label: endpointKind == .local ? (url.host().map { "\($0):\(url.port ?? 8800)" } ?? "本机") : nil
        )
        var pins: [String: String] = [:]
        if let fp = normalizedCertSHA256, let host = url.host()?.lowercased(), !host.isEmpty {
            pins[host] = fp
        }
        return ServerProfile(
            id: "legacy_\(legacyId)",
            name: name.isEmpty ? (url.host() ?? "服务器") : name,
            icon: icon.isEmpty ? (endpointKind == .local ? "💻" : "🖥️") : icon,
            endpoints: [endpoint],
            gateway: GatewayAuthConfig(
                cfAccessClientId: cfAccessClientId,
                allowedOrigins: []
            ),
            trustedTLSCertFingerprints: pins,
            allowInsecureRemoteHTTP: allowInsecureRemoteHTTP
        )
    }
}

struct LegacyDesktopImportPlan: Sendable, Equatable {
    let configURL: URL
    let candidates: [LegacyServerCandidate]
    let legacyLocalWithDesktop: Bool?

    var importableCandidates: [LegacyServerCandidate] {
        candidates.filter { !$0.alreadyExists }
    }

    var hasImportableServers: Bool {
        !importableCandidates.isEmpty
    }
}

/// Discovers and imports server entries from the legacy Electron desktop application's `config.json`.
enum LegacyDesktopImporter {
    private struct RawConfig: Decodable {
        struct RawServiceToken: Decodable {
            let clientId: String?
            let secret: String?
        }

        struct RawServer: Decodable {
            let id: String?
            let name: String?
            let url: String?
            let icon: String?
            let certFingerprint: String?
            let serviceToken: RawServiceToken?
        }

        struct RawPrefs: Decodable {
            let localWithDesktop: Bool?
        }

        let servers: [RawServer]?
        let prefs: RawPrefs?
    }

    /// Standard Electron `app.getPath("userData")` config locations on macOS.
    static func defaultConfigURLs() -> [URL] {
        let appSupport = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Application Support", isDirectory: true)
        return [
            appSupport.appendingPathComponent("Agent Loft/config.json"),
            appSupport.appendingPathComponent("agent-loft/config.json")
        ]
    }

    /// Inspects the legacy Electron config file (if present) and computes a deduplicated import plan
    /// against `existingProfiles`.
    static func inspect(
        existingProfiles: [ServerProfile],
        configURL overrideURL: URL? = nil
    ) -> LegacyDesktopImportPlan? {
        let targetURL: URL?
        if let overrideURL {
            targetURL = FileManager.default.fileExists(atPath: overrideURL.path) ? overrideURL : nil
        } else {
            targetURL = defaultConfigURLs().first { FileManager.default.fileExists(atPath: $0.path) }
        }
        guard let url = targetURL,
              let data = try? Data(contentsOf: url) else {
            return nil
        }
        return parse(data: data, configURL: url, existingProfiles: existingProfiles)
    }

    static func parse(
        data: Data,
        configURL: URL,
        existingProfiles: [ServerProfile]
    ) -> LegacyDesktopImportPlan? {
        guard let raw = try? JSONDecoder().decode(RawConfig.self, from: data) else {
            return nil
        }
        let existingOrigins: Set<String> = Set(
            existingProfiles.flatMap { $0.endpoints.map(\.canonicalOrigin) }
        )

        var seenOrigins: Set<String> = []
        var candidates: [LegacyServerCandidate] = []
        for (idx, item) in (raw.servers ?? []).enumerated() {
            guard let urlText = item.url?.trimmingCharacters(in: .whitespacesAndNewlines),
                  let parsedURL = URL(string: urlText),
                  let scheme = parsedURL.scheme?.lowercased(),
                  (scheme == "http" || scheme == "https"),
                  parsedURL.host() != nil else {
                continue
            }
            let origin = ServerEndpoint.originString(for: parsedURL)
            guard !seenOrigins.contains(origin) else { continue }
            seenOrigins.insert(origin)

            let kind = classifyEndpointKind(for: parsedURL)
            let isHTTPS = scheme == "https"
            let allowInsecure = (kind != .local) && !isHTTPS
            let cfClientId = item.serviceToken?.clientId?.trimmingCharacters(in: .whitespacesAndNewlines)
            let hasCF = !(cfClientId?.isEmpty ?? true)
            let name = item.name?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let icon = item.icon?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let legacyId = (item.id?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { $0.isEmpty ? nil : $0 } ?? "srv_\(idx)"

            candidates.append(
                LegacyServerCandidate(
                    legacyId: legacyId,
                    name: name.isEmpty ? (parsedURL.host() ?? "服务器") : name,
                    icon: icon.isEmpty ? (kind == .local ? "💻" : "🖥️") : icon,
                    url: parsedURL,
                    endpointKind: kind,
                    normalizedCertSHA256: normalizeCertFingerprint(item.certFingerprint),
                    cfAccessClientId: hasCF ? cfClientId : nil,
                    requiresCFSecretReentry: hasCF,
                    allowInsecureRemoteHTTP: allowInsecure,
                    alreadyExists: existingOrigins.contains(origin)
                )
            )
        }

        guard !candidates.isEmpty else { return nil }
        return LegacyDesktopImportPlan(
            configURL: configURL,
            candidates: candidates,
            legacyLocalWithDesktop: raw.prefs?.localWithDesktop
        )
    }

    /// Classifies a URL host into `.local`, `.overlay` (Tailscale / CGNAT), `.lan`, or `.wan`.
    static func classifyEndpointKind(for url: URL) -> EndpointKind {
        guard let host = url.host()?.lowercased(), !host.isEmpty else { return .wan }
        if host == "127.0.0.1" || host == "localhost" || host == "::1" {
            return .local
        }
        if host.hasSuffix(".ts.net") || host.hasSuffix(".tailscale.net") {
            return .overlay
        }
        if host.hasSuffix(".local") || host.hasSuffix(".lan") || host.hasSuffix(".home") {
            return .lan
        }
        let octets = host.split(separator: ".").compactMap { Int($0) }
        if octets.count == 4, octets.allSatisfy({ (0...255).contains($0) }) {
            let a = octets[0], b = octets[1]
            if a == 100 && (64...127).contains(b) {
                return .overlay
            }
            if a == 10 || (a == 192 && b == 168) || (a == 172 && (16...31).contains(b)) {
                return .lan
            }
        }
        return .wan
    }

    /// Converts Electron's `sha256/<base64>` or colon-separated hex SHA-256 into lowercase 64-char hex
    /// matching `TOFUTrustDelegate.leafCertificateSHA256`.
    static func normalizeCertFingerprint(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }

        if trimmed.lowercased().hasPrefix("sha256/") {
            let b64 = String(trimmed.dropFirst("sha256/".count))
            if let bytes = Data(base64Encoded: b64), bytes.count == 32 {
                return bytes.map { String(format: "%02x", $0) }.joined()
            }
        }

        let stripped = trimmed
            .replacingOccurrences(of: "sha256:", with: "", options: .caseInsensitive)
            .replacingOccurrences(of: ":", with: "")
            .replacingOccurrences(of: " ", with: "")
            .lowercased()
        let hexAllowed = CharacterSet(charactersIn: "0123456789abcdef")
        if stripped.count == 64 && stripped.unicodeScalars.allSatisfy({ hexAllowed.contains($0) }) {
            return stripped
        }
        return nil
    }
}
