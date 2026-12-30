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
    /// Standard SemVer 2.0.0 precedence comparison (arbitrary-precision numeric core & prerelease identifiers, release > prerelease).
    public static func isNewer(_ candidate: String, than current: String) -> Bool {
        let a = parseSemver(candidate)
        let b = parseSemver(current)
        for i in 0..<max(a.core.count, b.core.count) {
            let av = i < a.core.count ? a.core[i] : "0"
            let bv = i < b.core.count ? b.core[i] : "0"
            let cmp = compareUnsignedDecimalStrings(av, bv)
            if cmp != 0 { return cmp > 0 }
        }
        // Core versions are equal: stable release outranks prerelease
        switch (a.prerelease.isEmpty, b.prerelease.isEmpty) {
        case (true, true): return false
        case (true, false): return true
        case (false, true): return false
        case (false, false):
            let count = min(a.prerelease.count, b.prerelease.count)
            for i in 0..<count {
                let pa = a.prerelease[i]
                let pb = b.prerelease[i]
                if pa == pb { continue }
                let aNum = isAllASCIIUnsignedDigits(pa)
                let bNum = isAllASCIIUnsignedDigits(pb)
                switch (aNum, bNum) {
                case (true, true):
                    let cmp = compareUnsignedDecimalStrings(pa, pb)
                    if cmp != 0 { return cmp > 0 }
                case (true, false): return false // numeric < alphanumeric per SemVer 2.0.0
                case (false, true): return true
                case (false, false): return pa > pb
                }
            }
            return a.prerelease.count > b.prerelease.count
        }
    }

    private static func isAllASCIIUnsignedDigits(_ s: String) -> Bool {
        !s.isEmpty && s.unicodeScalars.allSatisfy { $0.value >= 48 && $0.value <= 57 }
    }

    /// Arbitrary-precision comparison of unsigned decimal strings (handles > Int64.max identifiers).
    private static func compareUnsignedDecimalStrings(_ a: String, _ b: String) -> Int {
        let sa = String(a.drop { $0 == "0" })
        let sb = String(b.drop { $0 == "0" })
        if sa.count != sb.count { return sa.count > sb.count ? 1 : -1 }
        if sa == sb { return 0 }
        return sa > sb ? 1 : -1
    }

    private static func parseSemver(_ raw: String) -> (core: [String], prerelease: [String]) {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let withoutBuild = trimmed.split(separator: "+", maxSplits: 1).first.map(String.init) ?? trimmed
        let parts = withoutBuild.split(separator: "-", maxSplits: 1)
        let coreStr = parts.first.map(String.init) ?? withoutBuild
        let core = coreStr.split(separator: ".").map { seg -> String in
            let s = String(seg)
            return isAllASCIIUnsignedDigits(s) ? s : "0"
        }
        let pre = parts.count > 1 ? parts[1].split(separator: ".").map(String.init) : []
        return (core, pre)
    }

    public static func checkLatest(
        currentVersion: String,
        repo: String = "qijieinnet/agent-loft",
        tagPrefixes: [String] = ["macos-v"],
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
