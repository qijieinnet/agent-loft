import AppKit
import Foundation
import LoftKit

/// Downloads a verified release `.zip`, extracts `Agent Loft.app`, and performs an in-place swap & relaunch.
/// Because downloads happen inside the app (no browser quarantine attribute), subsequent ad-hoc signed releases
/// open cleanly without repeated Gatekeeper warnings — no Apple Developer account required.
@MainActor
enum AppSelfUpdater {
    enum InstallError: Error, LocalizedError {
        case notRunningFromAppBundle
        case notWritable(String)
        case extractFailed(String)
        case appNotFoundInArchive

        var errorDescription: String? {
            switch self {
            case .notRunningFromAppBundle:
                return "当前并非从 .app 包运行（开发构建请手动更新或使用 DMG）"
            case .notWritable(let path):
                return "无权限替换 \(path)，请将 Agent Loft.app 移至「应用程序」目录后重试"
            case .extractFailed(let msg):
                return "解压更新包失败：\(msg)"
            case .appNotFoundInArchive:
                return "更新包中未找到有效的 Agent Loft.app"
            }
        }
    }

    static func downloadAndInstall(
        update: ReleaseUpdateInfo,
        onProgress: @escaping @MainActor (String) -> Void
    ) async throws {
        let bundleURL = Bundle.main.bundleURL
        guard bundleURL.pathExtension == "app" else {
            throw InstallError.notRunningFromAppBundle
        }
        let parentDir = bundleURL.deletingLastPathComponent()
        guard FileManager.default.isWritableFile(atPath: parentDir.path) else {
            throw InstallError.notWritable(bundleURL.path)
        }

        onProgress("正在下载 v\(update.version) 更新包并校验 SHA-256…")
        let zipURL = try await ReleaseUpdater.downloadAndVerifyZip(update: update)

        onProgress("正在解压更新包…")
        let stagingDir = zipURL.deletingLastPathComponent().appendingPathComponent("extracted", isDirectory: true)
        try FileManager.default.createDirectory(at: stagingDir, withIntermediateDirectories: true)

        let ditto = Process()
        ditto.executableURL = URL(fileURLWithPath: "/usr/bin/ditto")
        ditto.arguments = ["-xk", zipURL.path, stagingDir.path]
        let errPipe = Pipe()
        ditto.standardError = errPipe
        try ditto.run()
        ditto.waitUntilExit()
        guard ditto.terminationStatus == 0 else {
            let errText = String(data: errPipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? "exit \(ditto.terminationStatus)"
            throw InstallError.extractFailed(errText.trimmingCharacters(in: .whitespacesAndNewlines))
        }

        let extractedApp = findAppBundle(in: stagingDir)
        guard let extractedApp,
              FileManager.default.fileExists(atPath: extractedApp.appendingPathComponent("Contents/Info.plist").path) else {
            throw InstallError.appNotFoundInArchive
        }

        // Strip quarantine xattr if any inherited from parent directories
        let xattr = Process()
        xattr.executableURL = URL(fileURLWithPath: "/usr/bin/xattr")
        xattr.arguments = ["-dr", "com.apple.quarantine", extractedApp.path]
        try? xattr.run()
        xattr.waitUntilExit()

        // Ensure a stable certificate-backed signature so macOS Keychain ACLs survive updates.
        // Preserves official CI/Developer ID signatures untouched; re-signs ad-hoc releases with
        // a persistent per-Mac self-signed code-signing certificate.
        onProgress("正在配置稳定代码签名…")
        _ = LocalCodeSigner.ensureStableSignatureIfNeeded(appURL: extractedApp)

        onProgress("准备替换并重启应用…")
        let scriptURL = zipURL.deletingLastPathComponent().appendingPathComponent("apply-update.sh")
        let pid = ProcessInfo.processInfo.processIdentifier
        let script = """
        #!/bin/sh
        PID=\(pid)
        TARGET=\(shellQuote(bundleURL.path))
        SOURCE=\(shellQuote(extractedApp.path))
        BACKUP="${TARGET}.old-update"
        CLEANUP=\(shellQuote(zipURL.deletingLastPathComponent().path))
        i=0
        while kill -0 "$PID" 2>/dev/null && [ $i -lt 50 ]; do
          sleep 0.2
          i=$((i + 1))
        done
        rm -rf "$BACKUP"
        mv "$TARGET" "$BACKUP" || exit 1
        if mv "$SOURCE" "$TARGET"; then
          rm -rf "$BACKUP" "$CLEANUP"
          /usr/bin/open -n "$TARGET"
        else
          mv "$BACKUP" "$TARGET"
        fi
        """
        try script.write(to: scriptURL, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: scriptURL.path)

        let launcher = Process()
        launcher.executableURL = URL(fileURLWithPath: "/bin/sh")
        launcher.arguments = [scriptURL.path]
        launcher.standardOutput = FileHandle.nullDevice
        launcher.standardError = FileHandle.nullDevice
        try launcher.run()

        NSApp.terminate(nil)
    }

    private static func findAppBundle(in dir: URL) -> URL? {
        guard let items = try? FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil) else {
            return nil
        }
        return items.first { $0.pathExtension == "app" }
    }

    private static func shellQuote(_ value: String) -> String {
        "'" + value.replacingOccurrences(of: "'", with: "'\"'\"'") + "'"
    }
}
