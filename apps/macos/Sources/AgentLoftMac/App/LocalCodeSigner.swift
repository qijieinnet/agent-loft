import Foundation
import Security

/// Ensures updated `Agent Loft.app` bundles carry a stable code-signing identity so macOS
/// login Keychain ACLs (and TCC permissions) persist across in-place updates instead of
/// prompting for the user's password on every release.
///
/// Behavior:
/// - If a downloaded `.app` is already signed with a real certificate (e.g., CI Developer ID
///   or a fixed CI self-signed `.p12`), its existing signature is preserved untouched.
/// - If the downloaded `.app` is ad-hoc signed (`cdhash`), it is re-signed locally using a
///   persistent per-Mac self-signed code-signing certificate stored in a private keychain under
///   `~/Library/Application Support/AgentLoftMac/signing/` (never added to the login keychain
///   and never trusted for TLS/SSL).
enum LocalCodeSigner {
    enum SignatureOutcome: Equatable {
        case keptExistingCertificate
        case signedWithLocalCertificate(sha1: String)
        case failed(String)
    }

    static let certificateCommonName = "Agent Loft Local Signer"
    private static let keychainFileName = "signing.keychain-db"
    private static let passwordFileName = "signing.pass"

    static func defaultSigningDirectory() -> URL {
        let base = (try? FileManager.default.url(
            for: .applicationSupportDirectory,
            in: .userDomainMask,
            appropriateFor: nil,
            create: true
        )) ?? FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support", isDirectory: true)
        return base.appendingPathComponent("AgentLoftMac/signing", isDirectory: true)
    }

    /// Parses `codesign -d -r -` output and returns `true` if the bundle is ad-hoc / unsigned
    /// (i.e., has no stable certificate identity).
    static func isAdHocRequirementOutput(_ output: String) -> Bool {
        let normalized = output.lowercased()
        if normalized.contains("certificate leaf") || normalized.contains("anchor apple") {
            return false
        }
        return true
    }

    /// Returns `true` when `appURL` is ad-hoc signed (designated requirement pinned to `cdhash`)
    /// or unsigned, and `false` when it already carries a certificate-backed signature.
    static func isAdHocSigned(appURL: URL) -> Bool {
        let res = runProcess("/usr/bin/codesign", arguments: ["-d", "-r", "-", appURL.path])
        let combined = res.stdout + "\n" + res.stderr
        return isAdHocRequirementOutput(combined)
    }

    /// Preserves existing certificate signatures; re-signs ad-hoc bundles with the persistent
    /// local code-signing identity so Keychain ACLs remain valid across updates.
    @discardableResult
    static func ensureStableSignatureIfNeeded(
        appURL: URL,
        signingDirectory: URL? = nil
    ) -> SignatureOutcome {
        if !isAdHocSigned(appURL: appURL) {
            return .keptExistingCertificate
        }

        let dir = signingDirectory ?? defaultSigningDirectory()
        do {
            let identity = try ensureLocalIdentity(in: dir)
            let unlock = runProcess(
                "/usr/bin/security",
                arguments: ["unlock-keychain", "-p", identity.password, identity.keychainURL.path]
            )
            guard unlock.status == 0 else {
                return .failed("解锁本地签名钥匙串失败：\(unlock.errorMessage)")
            }

            // Sign embedded Bridge bundle first (inside-out) if present.
            let bridgeApp = appURL.appendingPathComponent("Contents/Resources/Agent Loft Bridge.app", isDirectory: true)
            if FileManager.default.fileExists(atPath: bridgeApp.path) {
                try signBundle(bridgeApp, sha1: identity.sha1, keychainURL: identity.keychainURL)
            }
            try signBundle(appURL, sha1: identity.sha1, keychainURL: identity.keychainURL)

            let verify = runProcess("/usr/bin/codesign", arguments: ["--verify", "--strict", appURL.path])
            guard verify.status == 0 else {
                return .failed("本地签名校验失败：\(verify.errorMessage)")
            }
            return .signedWithLocalCertificate(sha1: identity.sha1)
        } catch {
            return .failed(error.localizedDescription)
        }
    }

    // MARK: - Private

    private struct LocalIdentity {
        let sha1: String
        let keychainURL: URL
        let password: String
    }

    private enum SignerError: Error, LocalizedError {
        case commandFailed(String)

        var errorDescription: String? {
            switch self {
            case .commandFailed(let msg): return msg
            }
        }
    }

    private static func ensureLocalIdentity(in dir: URL) throws -> LocalIdentity {
        let fm = FileManager.default
        try fm.createDirectory(at: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let kcURL = dir.appendingPathComponent(keychainFileName)
        let passURL = dir.appendingPathComponent(passwordFileName)

        if let existingPass = try? String(contentsOf: passURL, encoding: .utf8)
            .trimmingCharacters(in: .whitespacesAndNewlines),
           !existingPass.isEmpty,
           fm.fileExists(atPath: kcURL.path),
           let existingSHA1 = findIdentitySHA1(keychainURL: kcURL) {
            return LocalIdentity(sha1: existingSHA1, keychainURL: kcURL, password: existingPass)
        }

        // Create a fresh private keychain + 20-year self-signed code-signing certificate.
        try? fm.removeItem(at: kcURL)
        let password = randomHex(bytes: 24)
        try password.write(to: passURL, atomically: true, encoding: .utf8)
        try? fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: passURL.path)

        let tmpDir = fm.temporaryDirectory.appendingPathComponent("agent-loft-sign-\(UUID().uuidString)", isDirectory: true)
        try fm.createDirectory(at: tmpDir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        defer { try? fm.removeItem(at: tmpDir) }

        let cnfURL = tmpDir.appendingPathComponent("cert.cnf")
        let keyURL = tmpDir.appendingPathComponent("key.pem")
        let certURL = tmpDir.appendingPathComponent("cert.pem")
        let p12URL = tmpDir.appendingPathComponent("identity.p12")
        let p12Pass = randomHex(bytes: 12)

        let cnfContent = """
        [req]
        distinguished_name=dn
        x509_extensions=ext
        prompt=no
        [dn]
        CN=\(certificateCommonName)
        [ext]
        basicConstraints=critical,CA:false
        keyUsage=critical,digitalSignature
        extendedKeyUsage=critical,codeSigning
        """
        try cnfContent.write(to: cnfURL, atomically: true, encoding: .utf8)

        try requireSuccess("/usr/bin/openssl", arguments: [
            "req", "-x509", "-newkey", "rsa:2048", "-nodes",
            "-keyout", keyURL.path, "-out", certURL.path,
            "-days", "7300", "-config", cnfURL.path
        ])
        try requireSuccess("/usr/bin/openssl", arguments: [
            "pkcs12", "-export",
            "-inkey", keyURL.path, "-in", certURL.path,
            "-out", p12URL.path, "-passout", "pass:\(p12Pass)"
        ])
        try requireSuccess("/usr/bin/security", arguments: [
            "create-keychain", "-p", password, kcURL.path
        ])
        // Disable auto-lock on this dedicated signing keychain.
        try requireSuccess("/usr/bin/security", arguments: [
            "set-keychain-settings", kcURL.path
        ])
        try requireSuccess("/usr/bin/security", arguments: [
            "unlock-keychain", "-p", password, kcURL.path
        ])
        try requireSuccess("/usr/bin/security", arguments: [
            "import", p12URL.path, "-k", kcURL.path, "-P", p12Pass, "-T", "/usr/bin/codesign"
        ])
        try requireSuccess("/usr/bin/security", arguments: [
            "set-key-partition-list", "-S", "apple-tool:,apple:,codesign:", "-s", "-k", password, kcURL.path
        ])

        guard let sha1 = findIdentitySHA1(keychainURL: kcURL) else {
            throw SignerError.commandFailed("生成本地签名证书后未找到签名身份")
        }
        return LocalIdentity(sha1: sha1, keychainURL: kcURL, password: password)
    }

    private static func findIdentitySHA1(keychainURL: URL) -> String? {
        let res = runProcess("/usr/bin/security", arguments: ["find-identity", "-p", "codesigning", keychainURL.path])
        let combined = res.stdout + "\n" + res.stderr
        return parseIdentitySHA1(from: combined, commonName: certificateCommonName)
    }

    static func parseIdentitySHA1(from output: String, commonName: String) -> String? {
        let escapedCN = NSRegularExpression.escapedPattern(for: commonName)
        let pattern = #"\b([0-9A-Fa-f]{40})\s+"\#(escapedCN)""#
        guard let regex = try? NSRegularExpression(pattern: pattern) else { return nil }
        let range = NSRange(output.startIndex..<output.endIndex, in: output)
        guard let match = regex.firstMatch(in: output, range: range),
              let shaRange = Range(match.range(at: 1), in: output) else {
            return nil
        }
        return String(output[shaRange]).uppercased()
    }

    private static func signBundle(_ bundleURL: URL, sha1: String, keychainURL: URL) throws {
        let direct = runProcess("/usr/bin/codesign", arguments: [
            "--force", "--timestamp=none", "--keychain", keychainURL.path, "--sign", sha1, bundleURL.path
        ])
        if direct.status == 0 {
            return
        }

        // Fallback for older macOS setups where codesign requires the keychain in the user search list.
        let before = userKeychainSearchList()
        let canonicalKC = keychainURL.resolvingSymlinksInPath().path
        let needsAdd = !before.contains(canonicalKC)
        if needsAdd {
            _ = runProcess("/usr/bin/security", arguments: ["list-keychains", "-d", "user", "-s"] + before + [canonicalKC])
        }
        defer {
            if needsAdd {
                let current = userKeychainSearchList()
                let restored = current.filter { $0 != canonicalKC }
                if !restored.isEmpty {
                    _ = runProcess("/usr/bin/security", arguments: ["list-keychains", "-d", "user", "-s"] + restored)
                }
            }
        }
        try requireSuccess("/usr/bin/codesign", arguments: [
            "--force", "--timestamp=none", "--keychain", canonicalKC, "--sign", sha1, bundleURL.path
        ])
    }

    private static func userKeychainSearchList() -> [String] {
        let res = runProcess("/usr/bin/security", arguments: ["list-keychains", "-d", "user"])
        guard res.status == 0 else { return [] }
        return res.stdout
            .split(separator: "\n")
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines).trimmingCharacters(in: CharacterSet(charactersIn: "\"")) }
            .filter { !$0.isEmpty }
    }

    private static func randomHex(bytes count: Int) -> String {
        var buffer = [UInt8](repeating: 0, count: count)
        let status = SecRandomCopyBytes(kSecRandomDefault, count, &buffer)
        if status != errSecSuccess {
            for idx in 0..<count {
                buffer[idx] = UInt8.random(in: 0...255)
            }
        }
        return buffer.map { String(format: "%02x", $0) }.joined()
    }

    private struct ProcessResult {
        let status: Int32
        let stdout: String
        let stderr: String

        var errorMessage: String {
            let err = stderr.trimmingCharacters(in: .whitespacesAndNewlines)
            if !err.isEmpty { return err }
            let out = stdout.trimmingCharacters(in: .whitespacesAndNewlines)
            return out.isEmpty ? "exit \(status)" : out
        }
    }

    private static func runProcess(_ executable: String, arguments: [String]) -> ProcessResult {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: executable)
        proc.arguments = arguments
        let outPipe = Pipe()
        let errPipe = Pipe()
        proc.standardOutput = outPipe
        proc.standardError = errPipe
        do {
            try proc.run()
        } catch {
            return ProcessResult(status: -1, stdout: "", stderr: error.localizedDescription)
        }
        let outData = outPipe.fileHandleForReading.readDataToEndOfFile()
        let errData = errPipe.fileHandleForReading.readDataToEndOfFile()
        proc.waitUntilExit()
        return ProcessResult(
            status: proc.terminationStatus,
            stdout: String(data: outData, encoding: .utf8) ?? "",
            stderr: String(data: errData, encoding: .utf8) ?? ""
        )
    }

    private static func requireSuccess(_ executable: String, arguments: [String]) throws {
        let res = runProcess(executable, arguments: arguments)
        guard res.status == 0 else {
            throw SignerError.commandFailed("\(URL(fileURLWithPath: executable).lastPathComponent) 失败：\(res.errorMessage)")
        }
    }
}
