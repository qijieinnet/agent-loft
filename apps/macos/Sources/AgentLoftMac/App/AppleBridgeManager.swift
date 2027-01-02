import AppKit
import CryptoKit
import Foundation
import LoftKit
import Observation
import Security

enum AppleBridgeSigningMode: String, Codable, CaseIterable, Sendable, Identifiable {
    case local
    case adhoc

    var id: String { rawValue }

    var label: String {
        switch self {
        case .local: return "本机证书"
        case .adhoc: return "无证书"
        }
    }
}

enum AppleServiceKind: String, CaseIterable, Identifiable, Sendable {
    case calendars
    case reminders
    case notes
    case contacts
    case photos
    case mail

    var id: String { rawValue }

    var label: String {
        switch self {
        case .calendars: return "日历"
        case .reminders: return "提醒事项"
        case .notes: return "备忘录"
        case .contacts: return "通讯录"
        case .photos: return "照片"
        case .mail: return "邮件"
        }
    }

    var systemImage: String {
        switch self {
        case .calendars: return "calendar"
        case .reminders: return "checklist"
        case .notes: return "note.text"
        case .contacts: return "person.crop.rectangle.stack"
        case .photos: return "photo.on.rectangle"
        case .mail: return "envelope"
        }
    }

    var accentColorName: String {
        switch self {
        case .calendars: return "red"
        case .reminders: return "orange"
        case .notes: return "yellow"
        case .contacts: return "brown"
        case .photos: return "pink"
        case .mail: return "blue"
        }
    }

    var defaultEnabled: Bool {
        switch self {
        case .calendars, .reminders, .notes: return true
        case .contacts, .photos, .mail: return false
        }
    }

    var privacyAnchor: String {
        switch self {
        case .calendars: return "Privacy_Calendars"
        case .reminders: return "Privacy_Reminders"
        case .contacts: return "Privacy_Contacts"
        case .photos: return "Privacy_Photos"
        case .notes, .mail: return "Privacy_Automation"
        }
    }

    static var defaultEnabledMap: [String: Bool] {
        Dictionary(uniqueKeysWithValues: allCases.map { ($0.rawValue, $0.defaultEnabled) })
    }
}

struct AppleBridgeStatusSnapshot: Equatable, Sendable {
    var available: Bool = false
    var installed: Bool = false
    var busy: Bool = false
    var signing: AppleBridgeSigningMode = .local
    var confirmWrites: Bool = true
    var services: [String: Bool] = AppleServiceKind.defaultEnabledMap
    var permissions: [String: String] = [:]
    var version: String? = nil
    var error: String? = nil
}

/// Manages `Agent Loft Bridge.app` lifecycle, persistent local code-signing identity,
/// Keychain-stored `callerKey` (sent via stdin), TCC permission checks/requests, and
/// coordinates the local `AppleMcpServer` — matching Electron `desktop/src/apple.js`.
@MainActor
@Observable
final class AppleBridgeManager {
    static let shared = AppleBridgeManager()

    nonisolated static let bridgeBundleID = "com.agentloft.bridge"
    nonisolated static let bridgeAppName = "Agent Loft Bridge.app"
    private nonisolated static let signingCommonName = "Agent Loft Bridge Local Signer"
    private static let callerKeyAccount = "apple-bridge-caller-key"
    private static let maxConcurrentCalls = 4

    private enum PrefKeys {
        static let signing = "agentLoft.apple.signing"
        static let confirmWrites = "agentLoft.apple.confirmWrites"
        static let services = "agentLoft.apple.services"
        static let fingerprint = "agentLoft.apple.fingerprint"
    }

    private(set) var state = AppleBridgeStatusSnapshot()
    let mcpServer: AppleMcpServer

    private var credentialStore: CredentialStore = KeychainCredentialStore()
    private var cachedCallerKey: String?
    private var activeBridgeCalls = 0
    private var booted = false

    private init() {
        self.mcpServer = AppleMcpServer()
        self.state.signing = AppleBridgeSigningMode(rawValue: UserDefaults.standard.string(forKey: PrefKeys.signing) ?? "") ?? .local
        if UserDefaults.standard.object(forKey: PrefKeys.confirmWrites) != nil {
            self.state.confirmWrites = UserDefaults.standard.bool(forKey: PrefKeys.confirmWrites)
        }
        if let saved = UserDefaults.standard.dictionary(forKey: PrefKeys.services) as? [String: Bool] {
            var merged = AppleServiceKind.defaultEnabledMap
            for (k, v) in saved { merged[k] = v }
            self.state.services = merged
        }
        self.state.available = Self.locateBundledBridge() != nil
        self.state.installed = FileManager.default.fileExists(atPath: Self.installedBridgeExecutableURL().path)
    }

    func startIfNeeded(credentialStore: CredentialStore? = nil) {
        if let credentialStore {
            self.credentialStore = credentialStore
        }
        guard !booted else { return }
        booted = true

        mcpServer.configure(
            credentialStore: self.credentialStore,
            enabledServicesProvider: { [weak self] in
                self?.state.services ?? AppleServiceKind.defaultEnabledMap
            },
            bridgeRunner: { [weak self] args, timeoutMs in
                guard let self else {
                    throw NSError(domain: "AppleBridge", code: -1, userInfo: [NSLocalizedDescriptionKey: "Bridge 未就绪"])
                }
                return try await self.runBridgeFromMcp(args: args, timeoutMs: timeoutMs)
            }
        )

        state.available = Self.locateBundledBridge() != nil
        state.installed = FileManager.default.fileExists(atPath: Self.installedBridgeExecutableURL().path)

        if state.installed {
            Task { [weak self] in
                await self?.upgradeIfNeededAndRefresh()
            }
        }
    }

    func shutdown() {
        mcpServer.stop()
    }

    // MARK: - Paths

    nonisolated static func bridgeSupportDirectory() -> URL {
        let base = (try? FileManager.default.url(
            for: .applicationSupportDirectory,
            in: .userDomainMask,
            appropriateFor: nil,
            create: true
        )) ?? FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support", isDirectory: true)
        return base.appendingPathComponent("AgentLoftMac/apple-bridge", isDirectory: true)
    }

    static func installedBridgeAppURL() -> URL {
        bridgeSupportDirectory().appendingPathComponent(bridgeAppName, isDirectory: true)
    }

    static func installedBridgeExecutableURL() -> URL {
        installedBridgeAppURL().appendingPathComponent("Contents/MacOS/AgentLoftBridge")
    }

    static func bridgeConfigURL() -> URL {
        bridgeSupportDirectory().appendingPathComponent("config.json")
    }

    static func locateBundledBridge() -> URL? {
        let fm = FileManager.default
        if let res = Bundle.main.resourceURL {
            let candidate = res.appendingPathComponent(bridgeAppName, isDirectory: true)
            if fm.fileExists(atPath: candidate.appendingPathComponent("Contents/MacOS/AgentLoftBridge").path) {
                return candidate
            }
        }
        // Development fallbacks when launched from SwiftPM build output
        let cwdCandidate = URL(fileURLWithPath: fm.currentDirectoryPath)
            .appendingPathComponent("desktop/bridge/build/\(bridgeAppName)", isDirectory: true)
        if fm.fileExists(atPath: cwdCandidate.appendingPathComponent("Contents/MacOS/AgentLoftBridge").path) {
            return cwdCandidate
        }
        let execDir = URL(fileURLWithPath: CommandLine.arguments.first ?? "").deletingLastPathComponent()
        var probe = execDir
        for _ in 0..<8 {
            let candidate = probe.appendingPathComponent("desktop/bridge/build/\(bridgeAppName)", isDirectory: true)
            if fm.fileExists(atPath: candidate.appendingPathComponent("Contents/MacOS/AgentLoftBridge").path) {
                return candidate
            }
            let parent = probe.deletingLastPathComponent()
            if parent.path == probe.path { break }
            probe = parent
        }
        return nil
    }

    // MARK: - User Actions

    func enable(signing: AppleBridgeSigningMode? = nil) async {
        guard !state.busy else { return }
        state.busy = true
        state.error = nil
        defer { state.busy = false }

        let targetSigning = signing ?? state.signing
        do {
            guard let source = Self.locateBundledBridge() else {
                throw NSError(domain: "AppleBridge", code: 1, userInfo: [NSLocalizedDescriptionKey: "安装包里未找到 Agent Loft Bridge.app"])
            }
            try await installAndSign(source: source, signing: targetSigning)
            state.signing = targetSigning
            UserDefaults.standard.set(targetSigning.rawValue, forKey: PrefKeys.signing)
            let key = try ensureCallerKey()
            try writeBridgeConfig(callerKey: key)
            state.installed = true
            await refreshStatus()
            await mcpServer.startIfNeeded()
        } catch {
            state.error = error.localizedDescription
        }
    }

    func resign(signing: AppleBridgeSigningMode) async {
        guard state.installed, !state.busy else { return }
        state.busy = true
        state.error = nil
        defer { state.busy = false }

        do {
            guard let source = Self.locateBundledBridge() else {
                throw NSError(domain: "AppleBridge", code: 1, userInfo: [NSLocalizedDescriptionKey: "安装包里未找到 Agent Loft Bridge.app"])
            }
            if signing == .adhoc {
                Self.deleteSigningKeychain()
            }
            try await installAndSign(source: source, signing: signing)
            state.signing = signing
            UserDefaults.standard.set(signing.rawValue, forKey: PrefKeys.signing)
            let key = try ensureCallerKey()
            try writeBridgeConfig(callerKey: key)
            await refreshStatus()
        } catch {
            state.error = error.localizedDescription
        }
    }

    func disable() async {
        guard !state.busy else { return }
        state.busy = true
        state.error = nil
        defer { state.busy = false }

        mcpServer.stop()
        _ = await Self.runProcessAsync("/usr/bin/tccutil", arguments: ["reset", "All", Self.bridgeBundleID])
        try? FileManager.default.removeItem(at: Self.bridgeSupportDirectory())
        try? credentialStore.deleteSecret(account: Self.callerKeyAccount)
        cachedCallerKey = nil
        UserDefaults.standard.removeObject(forKey: PrefKeys.fingerprint)
        state.installed = false
        state.permissions = [:]
        state.version = nil
    }

    func setConfirmWrites(_ on: Bool) {
        state.confirmWrites = on
        UserDefaults.standard.set(on, forKey: PrefKeys.confirmWrites)
        if state.installed, let key = try? ensureCallerKey() {
            try? writeBridgeConfig(callerKey: key)
        }
    }

    func setService(_ kind: AppleServiceKind, enabled: Bool) {
        state.services[kind.rawValue] = enabled
        UserDefaults.standard.set(state.services, forKey: PrefKeys.services)
        if state.installed, let key = try? ensureCallerKey() {
            try? writeBridgeConfig(callerKey: key)
        }
    }

    func requestPermission(_ kind: AppleServiceKind) async {
        guard state.installed else { return }
        state.error = nil
        do {
            _ = try await runBridge(args: ["request", kind.rawValue], timeoutMs: 120_000)
            await refreshStatus()
        } catch {
            state.error = error.localizedDescription
            await refreshStatus()
        }
    }

    func openPrivacySettings(for kind: AppleServiceKind) {
        if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?\(kind.privacyAnchor)") {
            NSWorkspace.shared.open(url)
        }
    }

    func refreshStatus() async {
        state.available = Self.locateBundledBridge() != nil
        let exists = FileManager.default.fileExists(atPath: Self.installedBridgeExecutableURL().path)
        state.installed = exists
        guard exists else {
            state.permissions = [:]
            state.version = nil
            mcpServer.stop()
            return
        }
        do {
            let data = try await runBridge(args: ["status"], timeoutMs: 15_000)
            if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                var perms: [String: String] = [:]
                for kind in AppleServiceKind.allCases {
                    if let v = obj[kind.rawValue] as? String {
                        perms[kind.rawValue] = v
                    }
                }
                state.permissions = perms
                state.version = obj["version"] as? String
                state.error = nil
            }
        } catch {
            state.error = error.localizedDescription
        }
    }

    // MARK: - Upgrade & Execution

    private func upgradeIfNeededAndRefresh() async {
        if let source = Self.locateBundledBridge() {
            let currentFP = Self.bundleFingerprint(source)
            let savedFP = UserDefaults.standard.string(forKey: PrefKeys.fingerprint)
            if currentFP != savedFP {
                try? await installAndSign(source: source, signing: state.signing)
            }
        }
        if let key = try? ensureCallerKey() {
            try? writeBridgeConfig(callerKey: key)
        }
        await refreshStatus()
        if state.installed {
            await mcpServer.startIfNeeded()
        }
    }

    private func runBridgeFromMcp(args: [String], timeoutMs: Int) async throws -> Data {
        guard state.installed else {
            throw NSError(domain: "AppleBridge", code: 2, userInfo: [NSLocalizedDescriptionKey: "苹果应用尚未连接，请在 Agent Loft 设置 → 苹果应用中启用"])
        }
        guard activeBridgeCalls < Self.maxConcurrentCalls else {
            throw NSError(domain: "AppleBridge", code: 429, userInfo: [NSLocalizedDescriptionKey: "苹果应用请求太忙，请稍后重试"])
        }
        activeBridgeCalls += 1
        defer { activeBridgeCalls -= 1 }
        return try await runBridge(args: args, timeoutMs: timeoutMs)
    }

    private func runBridge(args: [String], timeoutMs: Int) async throws -> Data {
        let exe = Self.installedBridgeExecutableURL().path
        guard FileManager.default.isExecutableFile(atPath: exe) else {
            throw NSError(domain: "AppleBridge", code: 2, userInfo: [NSLocalizedDescriptionKey: "未找到 Agent Loft Bridge 可执行文件"])
        }
        let key = try ensureCallerKey()
        if !FileManager.default.fileExists(atPath: Self.bridgeConfigURL().path) {
            try writeBridgeConfig(callerKey: key)
        }

        let res = await Self.runBridgeProcessAsync(executable: exe, args: args, callerKey: key, timeoutMs: timeoutMs)
        if res.timedOut {
            throw NSError(domain: "AppleBridge", code: -1001, userInfo: [NSLocalizedDescriptionKey: "Agent Loft Bridge 执行超时"])
        }
        if res.status != 0 {
            if let errObj = try? JSONSerialization.jsonObject(with: res.stderr) as? [String: Any],
               let msg = errObj["error"] as? String, !msg.isEmpty {
                throw NSError(domain: "AppleBridge", code: Int(res.status), userInfo: [NSLocalizedDescriptionKey: msg])
            }
            let text = String(data: res.stderr, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            throw NSError(domain: "AppleBridge", code: Int(res.status), userInfo: [NSLocalizedDescriptionKey: text.isEmpty ? "Bridge 退出码 \(res.status)" : text])
        }
        return res.stdout
    }

    // MARK: - Config & Keychain

    private func ensureCallerKey() throws -> String {
        if let cachedCallerKey, !cachedCallerKey.isEmpty { return cachedCallerKey }
        if let stored = try? credentialStore.loadSecret(account: Self.callerKeyAccount), !stored.isEmpty {
            cachedCallerKey = stored
            return stored
        }
        let generated = Self.randomHex(bytes: 32)
        try credentialStore.saveSecret(generated, account: Self.callerKeyAccount)
        cachedCallerKey = generated
        return generated
    }

    private func writeBridgeConfig(callerKey: String) throws {
        let dir = Self.bridgeSupportDirectory()
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let hash = SHA256.hash(data: Data(callerKey.utf8)).map { String(format: "%02x", $0) }.joined()
        let obj: [String: Any] = [
            "confirmWrites": state.confirmWrites,
            "keyHash": hash,
            "services": state.services
        ]
        let data = try JSONSerialization.data(withJSONObject: obj, options: [.prettyPrinted, .sortedKeys])
        let target = Self.bridgeConfigURL()
        let tmp = dir.appendingPathComponent("config.json.tmp")
        try data.write(to: tmp, options: .atomic)
        try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: tmp.path)
        _ = try FileManager.default.replaceItemAt(target, withItemAt: tmp)
    }

    // MARK: - Install & Sign Bridge

    private func installAndSign(source: URL, signing: AppleBridgeSigningMode) async throws {
        let destDir = Self.bridgeSupportDirectory()
        let destApp = Self.installedBridgeAppURL()
        let fp = Self.bundleFingerprint(source)

        try await Task.detached(priority: .userInitiated) {
            let fm = FileManager.default
            try fm.createDirectory(at: destDir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
            let staging = destDir.appendingPathComponent("Bridge.staging-\(UUID().uuidString).app", isDirectory: true)
            defer { try? fm.removeItem(at: staging) }

            try fm.copyItem(at: source, to: staging)
            _ = Self.runProcessSync("/usr/bin/xattr", arguments: ["-cr", staging.path])

            switch signing {
            case .adhoc:
                let sign = Self.runProcessSync("/usr/bin/codesign", arguments: ["--force", "--deep", "--sign", "-", staging.path])
                guard sign.status == 0 else {
                    throw NSError(domain: "AppleBridge", code: Int(sign.status), userInfo: [NSLocalizedDescriptionKey: "无证书签名失败：\(sign.errorText)"])
                }
            case .local:
                try Self.signWithLocalKeychain(bundleURL: staging, dir: destDir)
            }

            if fm.fileExists(atPath: destApp.path) {
                try fm.removeItem(at: destApp)
            }
            try fm.moveItem(at: staging, to: destApp)
        }.value

        UserDefaults.standard.set(fp, forKey: PrefKeys.fingerprint)
    }

    private nonisolated static func deleteSigningKeychain() {
        let dir = bridgeSupportDirectory()
        try? FileManager.default.removeItem(at: dir.appendingPathComponent("bridge-signing.keychain-db"))
        try? FileManager.default.removeItem(at: dir.appendingPathComponent("bridge-signing.pass"))
    }

    private nonisolated static func signWithLocalKeychain(bundleURL: URL, dir: URL) throws {
        let fm = FileManager.default
        let kcURL = dir.appendingPathComponent("bridge-signing.keychain-db")
        let passURL = dir.appendingPathComponent("bridge-signing.pass")

        let password: String
        let sha1: String

        if let existingPass = try? String(contentsOf: passURL, encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines),
           !existingPass.isEmpty,
           fm.fileExists(atPath: kcURL.path),
           let existingSHA1 = findSigningSHA1(keychainURL: kcURL) {
            password = existingPass
            sha1 = existingSHA1
        } else {
            try? fm.removeItem(at: kcURL)
            password = randomHex(bytes: 24)
            try password.write(to: passURL, atomically: true, encoding: .utf8)
            try? fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: passURL.path)

            let tmp = fm.temporaryDirectory.appendingPathComponent("loft-bridge-sign-\(UUID().uuidString)", isDirectory: true)
            try fm.createDirectory(at: tmp, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
            defer { try? fm.removeItem(at: tmp) }

            let cnf = tmp.appendingPathComponent("cert.cnf")
            let key = tmp.appendingPathComponent("key.pem")
            let cert = tmp.appendingPathComponent("cert.pem")
            let p12 = tmp.appendingPathComponent("id.p12")
            let p12Pass = randomHex(bytes: 12)

            let cnfBody = """
            [req]
            distinguished_name=dn
            x509_extensions=ext
            prompt=no
            [dn]
            CN=\(signingCommonName)
            [ext]
            basicConstraints=critical,CA:false
            keyUsage=critical,digitalSignature
            extendedKeyUsage=critical,codeSigning
            """
            try cnfBody.write(to: cnf, atomically: true, encoding: .utf8)

            try requireOK("/usr/bin/openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key.path, "-out", cert.path, "-days", "7300", "-config", cnf.path])
            try requireOK("/usr/bin/openssl", ["pkcs12", "-export", "-inkey", key.path, "-in", cert.path, "-out", p12.path, "-passout", "pass:\(p12Pass)"])
            try requireOK("/usr/bin/security", ["create-keychain", "-p", password, kcURL.path])
            try requireOK("/usr/bin/security", ["set-keychain-settings", kcURL.path])
            try requireOK("/usr/bin/security", ["unlock-keychain", "-p", password, kcURL.path])
            try requireOK("/usr/bin/security", ["import", p12.path, "-k", kcURL.path, "-P", p12Pass, "-T", "/usr/bin/codesign"])
            try requireOK("/usr/bin/security", ["set-key-partition-list", "-S", "apple-tool:,apple:,codesign:", "-s", "-k", password, kcURL.path])

            guard let createdSHA1 = findSigningSHA1(keychainURL: kcURL) else {
                throw NSError(domain: "AppleBridge", code: 3, userInfo: [NSLocalizedDescriptionKey: "创建本机签名证书后未找到签名身份"])
            }
            sha1 = createdSHA1
        }

        try requireOK("/usr/bin/security", ["unlock-keychain", "-p", password, kcURL.path])
        let direct = runProcessSync("/usr/bin/codesign", arguments: ["--force", "--timestamp=none", "--keychain", kcURL.path, "--sign", sha1, bundleURL.path])
        if direct.status == 0 { return }

        // Fallback when codesign needs the keychain temporarily in user search list
        let before = userKeychainSearchList()
        let canonical = kcURL.resolvingSymlinksInPath().path
        let needsAdd = !before.contains(canonical)
        if needsAdd {
            _ = runProcessSync("/usr/bin/security", arguments: ["list-keychains", "-d", "user", "-s"] + before + [canonical])
        }
        defer {
            if needsAdd {
                let restored = userKeychainSearchList().filter { $0 != canonical }
                if !restored.isEmpty {
                    _ = runProcessSync("/usr/bin/security", arguments: ["list-keychains", "-d", "user", "-s"] + restored)
                }
            }
        }
        try requireOK("/usr/bin/codesign", ["--force", "--timestamp=none", "--keychain", canonical, "--sign", sha1, bundleURL.path])
    }

    private nonisolated static func findSigningSHA1(keychainURL: URL) -> String? {
        let res = runProcessSync("/usr/bin/security", arguments: ["find-identity", "-p", "codesigning", keychainURL.path])
        let combined = res.stdoutText + "\n" + res.stderrText
        return LocalCodeSigner.parseIdentitySHA1(from: combined, commonName: signingCommonName)
    }

    private nonisolated static func userKeychainSearchList() -> [String] {
        let res = runProcessSync("/usr/bin/security", arguments: ["list-keychains", "-d", "user"])
        guard res.status == 0 else { return [] }
        return res.stdoutText
            .split(separator: "\n")
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines).trimmingCharacters(in: CharacterSet(charactersIn: "\"")) }
            .filter { !$0.isEmpty }
    }

    private nonisolated static func bundleFingerprint(_ appURL: URL) -> String {
        let exe = appURL.appendingPathComponent("Contents/MacOS/AgentLoftBridge")
        let plist = appURL.appendingPathComponent("Contents/Info.plist")
        var hasher = SHA256()
        for url in [exe, plist] {
            if let data = try? Data(contentsOf: url) {
                hasher.update(data: data)
            }
        }
        return hasher.finalize().map { String(format: "%02x", $0) }.joined()
    }

    private nonisolated static func randomHex(bytes count: Int) -> String {
        var buf = [UInt8](repeating: 0, count: count)
        if SecRandomCopyBytes(kSecRandomDefault, count, &buf) != errSecSuccess {
            for i in 0..<count { buf[i] = UInt8.random(in: 0...255) }
        }
        return buf.map { String(format: "%02x", $0) }.joined()
    }

    // MARK: - Subprocess Helpers

    private struct RawProcessResult: Sendable {
        let status: Int32
        let stdout: Data
        let stderr: Data
        let timedOut: Bool

        var stdoutText: String { String(data: stdout, encoding: .utf8) ?? "" }
        var stderrText: String { String(data: stderr, encoding: .utf8) ?? "" }
        var errorText: String {
            let e = stderrText.trimmingCharacters(in: .whitespacesAndNewlines)
            if !e.isEmpty { return e }
            let o = stdoutText.trimmingCharacters(in: .whitespacesAndNewlines)
            return o.isEmpty ? "exit \(status)" : o
        }
    }

    private nonisolated static func runProcessSync(_ path: String, arguments: [String]) -> RawProcessResult {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: path)
        proc.arguments = arguments
        let outPipe = Pipe()
        let errPipe = Pipe()
        proc.standardOutput = outPipe
        proc.standardError = errPipe
        do {
            try proc.run()
        } catch {
            return RawProcessResult(status: -1, stdout: Data(), stderr: Data(error.localizedDescription.utf8), timedOut: false)
        }
        let out = outPipe.fileHandleForReading.readDataToEndOfFile()
        let err = errPipe.fileHandleForReading.readDataToEndOfFile()
        proc.waitUntilExit()
        return RawProcessResult(status: proc.terminationStatus, stdout: out, stderr: err, timedOut: false)
    }

    private nonisolated static func runProcessAsync(_ path: String, arguments: [String]) async -> RawProcessResult {
        await Task.detached(priority: .utility) {
            runProcessSync(path, arguments: arguments)
        }.value
    }

    private nonisolated static func requireOK(_ path: String, _ args: [String]) throws {
        let res = runProcessSync(path, arguments: args)
        guard res.status == 0 else {
            throw NSError(domain: "AppleBridge", code: Int(res.status), userInfo: [NSLocalizedDescriptionKey: "\(URL(fileURLWithPath: path).lastPathComponent) 失败：\(res.errorText)"])
        }
    }

    private nonisolated static func runBridgeProcessSync(
        executable: String,
        args: [String],
        callerKey: String,
        timeoutMs: Int
    ) -> RawProcessResult {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: executable)
        proc.arguments = args
        let inPipe = Pipe()
        let outPipe = Pipe()
        let errPipe = Pipe()
        proc.standardInput = inPipe
        proc.standardOutput = outPipe
        proc.standardError = errPipe

        final class TimeoutFlag: @unchecked Sendable {
            private let lock = NSLock()
            private var value = false
            func mark() { lock.lock(); value = true; lock.unlock() }
            func read() -> Bool { lock.lock(); defer { lock.unlock() }; return value }
        }
        final class DataBox: @unchecked Sendable {
            var data = Data()
        }

        let timeoutFlag = TimeoutFlag()
        let outBox = DataBox()
        let errBox = DataBox()

        do {
            try proc.run()
        } catch {
            return RawProcessResult(status: -1, stdout: Data(), stderr: Data(error.localizedDescription.utf8), timedOut: false)
        }

        if let keyData = "\(callerKey)\n".data(using: .utf8) {
            try? inPipe.fileHandleForWriting.write(contentsOf: keyData)
        }
        try? inPipe.fileHandleForWriting.close()

        let timer = DispatchSource.makeTimerSource(queue: .global(qos: .utility))
        timer.schedule(deadline: .now() + .milliseconds(max(1000, timeoutMs)))
        timer.setEventHandler {
            timeoutFlag.mark()
            if proc.isRunning {
                proc.terminate()
            }
        }
        timer.resume()

        let outGroup = DispatchGroup()
        outGroup.enter()
        DispatchQueue.global(qos: .userInitiated).async {
            outBox.data = outPipe.fileHandleForReading.readDataToEndOfFile()
            outGroup.leave()
        }
        outGroup.enter()
        DispatchQueue.global(qos: .userInitiated).async {
            errBox.data = errPipe.fileHandleForReading.readDataToEndOfFile()
            outGroup.leave()
        }

        proc.waitUntilExit()
        timer.cancel()
        outGroup.wait()

        return RawProcessResult(
            status: proc.terminationStatus,
            stdout: outBox.data,
            stderr: errBox.data,
            timedOut: timeoutFlag.read()
        )
    }

    private nonisolated static func runBridgeProcessAsync(
        executable: String,
        args: [String],
        callerKey: String,
        timeoutMs: Int
    ) async -> RawProcessResult {
        await Task.detached(priority: .userInitiated) {
            runBridgeProcessSync(executable: executable, args: args, callerKey: callerKey, timeoutMs: timeoutMs)
        }.value
    }
}
