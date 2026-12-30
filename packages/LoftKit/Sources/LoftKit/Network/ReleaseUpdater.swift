import Foundation

public struct ReleaseUpdateInfo: Sendable, Equatable {
    public let version: String
    public let htmlURL: URL
    public let dmgURL: URL?
    public let zipURL: URL?
    public let zipSHA256: String?
    public let notes: String

    public init(version: String, htmlURL: URL, dmgURL: URL?, zipURL: URL?, zipSHA256: String?, notes: String) {
        self.version = version
        self.htmlURL = htmlURL
        self.dmgURL = dmgURL
        self.zipURL = zipURL
        self.zipSHA256 = zipSHA256
        self.notes = notes
    }
}

private struct GitHubAssetDTO: Decodable {
    let name: String
    let browser_download_url: String
    let digest: String?
}

private struct GitHubReleaseDTO: Decodable {
    let tag_name: String
    let draft: Bool
    let prerelease: Bool
    let html_url: String
    let body: String?
    let assets: [GitHubAssetDTO]?
}

/// Checks GitHub Releases (`desktop-v*` / `macos-v*`) for newer Apple Silicon builds.
public enum ReleaseUpdater {
    public static func isNewer(_ candidate: String, than current: String) -> Bool {
        let a = parseSemver(candidate)
        let b = parseSemver(current)
        for i in 0..<max(a.count, b.count) {
            let av = i < a.count ? a[i] : 0
            let bv = i < b.count ? b[i] : 0
            if av != bv { return av > bv }
        }
        return false
    }

    private static func parseSemver(_ raw: String) -> [Int] {
        let core = raw.split(separator: "-").first.map(String.init) ?? raw
        return core.split(separator: ".").map { Int($0) ?? 0 }
    }

    public static func checkLatest(
        currentVersion: String,
        repo: String = "qijieinnet/agent-loft",
        tagPrefixes: [String] = ["macos-v", "desktop-v"],
        session: URLSession = .shared
    ) async throws -> ReleaseUpdateInfo? {
        guard let url = URL(string: "https://api.github.com/repos/\(repo)/releases?per_page=20") else {
            return nil
        }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: 15)
        request.setValue("application/vnd.github+json", forHTTPHeaderField: "Accept")
        request.setValue("AgentLoftMac/\(currentVersion)", forHTTPHeaderField: "User-Agent")

        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            return nil
        }
        let releases = try JSONDecoder().decode([GitHubReleaseDTO].self, from: data)
        var best: (version: String, dto: GitHubReleaseDTO)?

        for rel in releases where !rel.draft && !rel.prerelease {
            guard let prefix = tagPrefixes.first(where: { rel.tag_name.hasPrefix($0) }) else { continue }
            let version = String(rel.tag_name.dropFirst(prefix.count))
            if version.contains("-") { continue }
            if let existing = best {
                if isNewer(version, than: existing.version) { best = (version, rel) }
            } else {
                best = (version, rel)
            }
        }

        guard let best, isNewer(best.version, than: currentVersion),
              let htmlURL = URL(string: best.dto.html_url) else {
            return nil
        }

        let assets = best.dto.assets ?? []
        let dmg = assets.first { $0.name.hasSuffix(".dmg") && $0.name.contains("arm64") }
        let zip = assets.first { $0.name.hasSuffix(".zip") && $0.name.contains("arm64") }
        let sha256: String?
        if let digest = zip?.digest, digest.hasPrefix("sha256:") {
            sha256 = String(digest.dropFirst("sha256:".count))
        } else {
            sha256 = nil
        }

        return ReleaseUpdateInfo(
            version: best.version,
            htmlURL: htmlURL,
            dmgURL: dmg.flatMap { URL(string: $0.browser_download_url) },
            zipURL: zip.flatMap { URL(string: $0.browser_download_url) },
            zipSHA256: sha256,
            notes: String((best.dto.body ?? "").prefix(2000))
        )
    }
}
