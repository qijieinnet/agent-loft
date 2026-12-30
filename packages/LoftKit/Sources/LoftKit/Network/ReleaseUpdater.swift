import CryptoKit
import Foundation

public enum ReleaseUpdateError: Error, LocalizedError, Sendable {
    case noDownloadURL
    case downloadFailed(Int)
    case checksumMismatch(expected: String, actual: String)

    public var errorDescription: String? {
        switch self {
        case .noDownloadURL:
            return "该发布版本未包含 Apple Silicon (.zip) 更新包"
        case .downloadFailed(let code):
            return "下载更新包失败（HTTP \(code)）"
        case .checksumMismatch(let expected, let actual):
            return "更新包 SHA-256 校验失败（期望 \(expected.prefix(12))…，实际 \(actual.prefix(12))…）"
        }
    }
}

public struct ReleaseUpdateInfo: Sendable, Equatable {
    public let version: String
    public let htmlURL: URL
    public let dmgURL: URL?
    public let zipURL: URL?
    public let zipName: String?
    public let zipSHA256: String?
    public let checksumsURL: URL?
    public let notes: String

    public init(
        version: String,
        htmlURL: URL,
        dmgURL: URL?,
        zipURL: URL?,
        zipSHA256: String?,
        notes: String,
        zipName: String? = nil,
        checksumsURL: URL? = nil
    ) {
        self.version = version
        self.htmlURL = htmlURL
        self.dmgURL = dmgURL
        self.zipURL = zipURL
        self.zipName = zipName
        self.zipSHA256 = zipSHA256
        self.checksumsURL = checksumsURL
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
        let checksums = assets.first { $0.name.lowercased().contains("sha256") }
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
            notes: String((best.dto.body ?? "").prefix(2000)),
            zipName: zip?.name,
            checksumsURL: checksums.flatMap { URL(string: $0.browser_download_url) }
        )
    }

    /// Computes lowercase SHA-256 hex digest of a local file and optionally verifies it against `expectedHex`.
    public static func verifySHA256(fileURL: URL, expectedHex: String?) throws -> String {
        let handle = try FileHandle(forReadingFrom: fileURL)
        defer { try? handle.close() }
        var hasher = SHA256()
        while true {
            let chunk = try handle.read(upToCount: 65_536) ?? Data()
            if chunk.isEmpty { break }
            hasher.update(data: chunk)
        }
        let actual = hasher.finalize().map { String(format: "%02x", $0) }.joined()
        if let expected = expectedHex?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
           !expected.isEmpty,
           actual != expected {
            throw ReleaseUpdateError.checksumMismatch(expected: expected, actual: actual)
        }
        return actual
    }

    /// Extracts a matching 64-char SHA-256 digest for `fileName` from a standard `shasum -a 256` manifest.
    public static func parseChecksum(fromManifest text: String, fileName: String) -> String? {
        for rawLine in text.split(whereSeparator: \.isNewline) {
            let parts = rawLine.split(maxSplits: 1, omittingEmptySubsequences: true, whereSeparator: \.isWhitespace)
            guard parts.count == 2 else { continue }
            let hash = String(parts[0]).lowercased()
            let path = String(parts[1]).trimmingCharacters(in: CharacterSet(charactersIn: "* "))
            guard hash.count == 64, hash.allSatisfy({ $0.isHexDigit }) else { continue }
            if path == fileName || path.hasSuffix("/\(fileName)") {
                return hash
            }
        }
        return nil
    }

    /// Downloads the release arm64 `.zip` asset to a temporary directory and verifies its SHA-256 checksum when available.
    public static func downloadAndVerifyZip(
        update: ReleaseUpdateInfo,
        session: URLSession = .shared
    ) async throws -> URL {
        guard let zipURL = update.zipURL else {
            throw ReleaseUpdateError.noDownloadURL
        }
        var expectedHex = update.zipSHA256
        if expectedHex == nil, let sumURL = update.checksumsURL, let zipName = update.zipName {
            if let (sumData, sumResp) = try? await session.data(from: sumURL),
               let http = sumResp as? HTTPURLResponse,
               (200..<300).contains(http.statusCode),
               let manifest = String(data: sumData, encoding: .utf8) {
                expectedHex = parseChecksum(fromManifest: manifest, fileName: zipName)
            }
        }

        let (tempURL, response) = try await session.download(from: zipURL)
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            try? FileManager.default.removeItem(at: tempURL)
            throw ReleaseUpdateError.downloadFailed((response as? HTTPURLResponse)?.statusCode ?? 0)
        }

        let destDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("agent-loft-update-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: destDir, withIntermediateDirectories: true)
        let destZip = destDir.appendingPathComponent(update.zipName ?? "Agent-Loft-update.zip")
        try FileManager.default.moveItem(at: tempURL, to: destZip)

        do {
            _ = try verifySHA256(fileURL: destZip, expectedHex: expectedHex)
            return destZip
        } catch {
            try? FileManager.default.removeItem(at: destDir)
            throw error
        }
    }
}
