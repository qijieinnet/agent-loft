import AppKit
import Foundation

enum LocalServerAction: String, Sendable, Equatable {
    case install
    case restart
    case stop
    case uninstall

    var displayLabel: String {
        switch self {
        case .install: return "正在安装本机服务端…"
        case .restart: return "正在启动 / 重启服务…"
        case .stop: return "正在停止服务…"
        case .uninstall: return "正在卸载服务…"
        }
    }
}

enum LocalServerError: Error, LocalizedError, Equatable {
    case launchctlFailed(String)
    case installFailed(String)
    case installTimedOut
    case serverDidNotStart
    case unsupportedAgentLogin(String)
    case terminalLaunchFailed(String)

    var errorDescription: String? {
        switch self {
        case .launchctlFailed(let detail):
            return detail.isEmpty ? "服务操作失败" : detail
        case .installFailed(let detail):
            return detail
        case .installTimedOut:
            return "等待安装超时，请查看终端里的输出，确认安装进程已结束后重试。"
        case .serverDidNotStart:
            return "安装已完成，但服务端未响应，请查看终端输出或服务端日志。"
        case .unsupportedAgentLogin(let agent):
            return "暂不支持在终端一键登录 \(agent)"
        case .terminalLaunchFailed(let detail):
            return "无法打开终端：\(detail)"
        }
    }
}

struct LocalServerSnapshot: Sendable, Equatable {
    let homeDir: String
    let port: Int
    let url: URL
    let launchAgentInstalled: Bool
    let running: Bool
    let needsSetup: Bool
    let hasSetupToken: Bool
    let logsDir: String
    let runWithDesktopOnly: Bool
}

/// Manages the local macOS `agent-loft` service (`~/.agent-loft` + launchd `com.agent-loft`),
/// matching Electron desktop's install / setup-token / desktop-lifecycle / uninstall capabilities.
enum LocalServerManager {
    static let label = "com.agent-loft"
    private static let runWithDesktopKey = "agentLoft.localWithDesktopOnly"

    static var runWithDesktopOnly: Bool {
        get { UserDefaults.standard.bool(forKey: runWithDesktopKey) }
        set { UserDefaults.standard.set(newValue, forKey: runWithDesktopKey) }
    }

    static var serverHome: String {
        if let explicit = ProcessInfo.processInfo.environment["AGENT_LOFT_HOME"]?.trimmingCharacters(in: .whitespacesAndNewlines),
           !explicit.isEmpty {
            return (explicit as NSString).expandingTildeInPath
        }
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        let current = "\(home)/.agent-loft"
        let legacy = "\(home)/.im-agent"
        if !FileManager.default.fileExists(atPath: current), FileManager.default.fileExists(atPath: legacy) {
            return legacy
        }
        return current
    }

    static var launchAgentPath: String {
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        return "\(home)/Library/LaunchAgents/\(label).plist"
    }

    static var launchAgentInstalled: Bool {
        FileManager.default.fileExists(atPath: launchAgentPath)
    }

    static func configuredPort(serverHome home: String = serverHome) -> Int {
        let cfgPath = "\(home)/config.json"
        guard let data = try? Data(contentsOf: URL(fileURLWithPath: cfgPath)),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let web = obj["web"] as? [String: Any],
              let port = (web["port"] as? NSNumber)?.intValue,
              port > 0 else {
            return 8800
        }
        return port
    }

    static func readSetupToken(serverHome home: String = serverHome) -> String? {
        let tokenPath = "\(home)/data/web-setup-token"
        guard let raw = try? String(contentsOfFile: tokenPath, encoding: .utf8) else {
            return nil
        }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    static func inspect() async -> LocalServerSnapshot {
        let home = serverHome
        let port = configuredPort(serverHome: home)
        let url = URL(string: "http://127.0.0.1:\(port)")!
        let installed = launchAgentInstalled
        let probe = await probeLocal(url: url)
        let hasToken = readSetupToken(serverHome: home) != nil
        return LocalServerSnapshot(
            homeDir: home,
            port: port,
            url: url,
            launchAgentInstalled: installed,
            running: probe.running,
            needsSetup: probe.needsSetup,
            hasSetupToken: hasToken,
            logsDir: "\(home)/logs",
            runWithDesktopOnly: runWithDesktopOnly
        )
    }

    // MARK: - Autostart / Desktop-Only Lifecycle

    static func setAutostart(_ enabled: Bool) throws {
        let uid = getuid()
        let action = enabled ? "enable" : "disable"
        let res = runLaunchctl([action, "gui/\(uid)/\(label)"])
        guard res.status == 0 else {
            let msg = res.output.isEmpty ? "无法\(enabled ? "开启" : "取消")开机自启" : res.output
            throw LocalServerError.launchctlFailed(msg)
        }
    }

    static func setRunWithDesktopOnly(_ enabled: Bool) throws {
        if launchAgentInstalled {
            try setAutostart(!enabled)
        }
        runWithDesktopOnly = enabled
    }

    /// Starts the local server when the app launches in "run with desktop only" mode.
    static func startWithDesktopIfNeeded() async {
        guard runWithDesktopOnly, launchAgentInstalled else { return }
        try? setAutostart(false)
        let snap = await inspect()
        if !snap.running {
            try? await restartService(autostart: false)
        }
    }

    /// Synchronously stops the local server on app termination when "run with desktop only" is enabled.
    static func stopWithDesktopSyncIfNeeded() {
        guard runWithDesktopOnly, launchAgentInstalled else { return }
        let uid = getuid()
        _ = runLaunchctl(["bootout", "gui/\(uid)/\(label)"])
    }

    // MARK: - Start / Restart / Stop / Uninstall

    /// Starts or restarts the launchd service. Mirrors Electron `restartLocal`:
    /// if unloaded, re-enables, bootstraps (plist has RunAtLoad+KeepAlive so no immediate kickstart -k),
    /// and restores `disable` when `autostart == false`.
    static func restartService(autostart: Bool? = nil) async throws {
        let keepAutostart = autostart ?? !runWithDesktopOnly
        let uid = getuid()
        let printed = runLaunchctl(["print", "gui/\(uid)/\(label)"])
        if printed.status != 0 {
            guard launchAgentInstalled else {
                throw LocalServerError.launchctlFailed("本机服务尚未安装，请先一键安装。")
            }
            _ = runLaunchctl(["enable", "gui/\(uid)/\(label)"])
            let boot = runLaunchctl(["bootstrap", "gui/\(uid)", launchAgentPath])
            if !keepAutostart {
                _ = runLaunchctl(["disable", "gui/\(uid)/\(label)"])
            }
            guard boot.status == 0 else {
                throw LocalServerError.launchctlFailed("启动失败：\(boot.output.isEmpty ? "bootstrap 返回错误" : boot.output)")
            }
        } else {
            let kick = runLaunchctl(["kickstart", "-k", "gui/\(uid)/\(label)"])
            guard kick.status == 0 else {
                throw LocalServerError.launchctlFailed("重启失败：\(kick.output)")
            }
        }

        let url = URL(string: "http://127.0.0.1:\(configuredPort())")!
        let up = await waitUntilUp(url: url, timeoutSeconds: 60)
        if !up {
            throw LocalServerError.serverDidNotStart
        }
    }

    static func stopService() async throws {
        let uid = getuid()
        let res = runLaunchctl(["bootout", "gui/\(uid)/\(label)"])
        if res.status != 0 {
            let stillLoaded = runLaunchctl(["print", "gui/\(uid)/\(label)"]).status == 0
            if stillLoaded {
                throw LocalServerError.launchctlFailed("停止失败：\(res.output)")
            }
        }
        let url = URL(string: "http://127.0.0.1:\(configuredPort())")!
        let deadline = Date().addingTimeInterval(10)
        while Date() < deadline {
            let probe = await probeLocal(url: url)
            if !probe.running { return }
            try? await Task.sleep(for: .milliseconds(500))
        }
    }

    /// Stops and unregisters the LaunchAgent plist without deleting `~/.agent-loft` user data.
    static func uninstallService() async throws {
        let uid = getuid()
        _ = runLaunchctl(["bootout", "gui/\(uid)/\(label)"])
        if FileManager.default.fileExists(atPath: launchAgentPath) {
            try FileManager.default.removeItem(atPath: launchAgentPath)
        }
        // Clear any stale disabled entry so future `agent-loft service install` bootstrap succeeds cleanly
        _ = runLaunchctl(["enable", "gui/\(uid)/\(label)"])
        let url = URL(string: "http://127.0.0.1:\(configuredPort())")!
        let deadline = Date().addingTimeInterval(8)
        while Date() < deadline {
            let probe = await probeLocal(url: url)
            if !probe.running { return }
            try? await Task.sleep(for: .milliseconds(400))
        }
    }

    // MARK: - One-Click Terminal Installer

    static func shellQuote(_ value: String) -> String {
        "'\(value.replacingOccurrences(of: "'", with: "'\\''"))'"
    }

    /// Pure install script mirroring Electron `localInstallScript("darwin")`:
    /// ensures Node >= 22.13 (auto-installing via Homebrew when present), installs `agent-loft`
    /// into `~/.local`, and runs `agent-loft service install`.
    static func buildInstallScript() -> String {
        """
        need_node() {
          command -v node >/dev/null 2>&1 || return 0
          ! node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 13) ? 0 : 1)'
        }

        if need_node; then
          if command -v brew >/dev/null 2>&1; then
            echo "需要 Node.js 22.13 以上，正在用 Homebrew 安装…"; echo
            brew install node || exit 1
            NODE_PREFIX=$(brew --prefix node) || exit 1
            export PATH="$NODE_PREFIX/bin:$PATH"
          else
            echo "需要 Node.js 22.13 以上。"
            echo "请先安装 Homebrew（https://brew.sh）或前往 https://nodejs.org 下载安装 Node.js，再回到 Agent Loft 点击「一键安装」。"
            exit 1
          fi
        fi

        if need_node; then
          echo "需要 Node.js 22.13 以上。请安装或升级 Node.js 后回到 Agent Loft 重试。"
          exit 1
        fi
        command -v npm >/dev/null 2>&1 || { echo "没有找到 npm，请重新安装 Node.js。"; exit 1; }

        INSTALL_PREFIX="$HOME/.local"
        export PATH="$INSTALL_PREFIX/bin:$PATH"
        echo "正在安装 agent-loft 到 $INSTALL_PREFIX…"; echo
        npm install -g --prefix "$INSTALL_PREFIX" agent-loft || {
          echo
          echo "安装失败，请查看上面的 npm 错误，处理后回到 Agent Loft 重试。"
          exit 1
        }
        echo; echo "正在注册后台服务（LaunchAgent）…"; echo
        "$INSTALL_PREFIX/bin/agent-loft" service install || exit 1
        """
    }

    static func buildTrackedScript(resultFilePath: String, script: String = buildInstallScript()) -> String {
        let report = "printf '%s\\n' \"$?\" > \(shellQuote(resultFilePath))"
        return """
        trap \(shellQuote(report)) EXIT
        trap 'exit 130' HUP INT TERM
        \(script)
        """
    }

    /// Upgrades the local `~/.local` `agent-loft` installation to `@latest` in Terminal and restarts the service.
    static func buildUpgradeScript() -> String {
        """
        INSTALL_PREFIX="$HOME/.local"
        export PATH="$INSTALL_PREFIX/bin:$PATH"
        echo "正在升级 agent-loft 到最新版本…"; echo
        npm install -g --prefix "$INSTALL_PREFIX" agent-loft@latest || {
          echo
          echo "升级失败，请查看上面的 npm 错误。"
          exit 1
        }
        echo; echo "正在重启本机服务…"; echo
        if [ -f "$HOME/Library/LaunchAgents/\(label).plist" ]; then
          launchctl kickstart -k "gui/$(id -u)/\(label)" || "$INSTALL_PREFIX/bin/agent-loft" service install || exit 1
        else
          "$INSTALL_PREFIX/bin/agent-loft" service install || exit 1
        fi
        """
    }

    static func upgradeInTerminal(timeoutSeconds: TimeInterval = 10 * 60) async throws {
        let uid = getuid()
        _ = runLaunchctl(["enable", "gui/\(uid)/\(label)"])

        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("agent-loft-upgrade-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let resultFile = tempDir.appendingPathComponent("result")
        let tracked = buildTrackedScript(resultFilePath: resultFile.path, script: buildUpgradeScript())
        try launchCommandInTerminal(name: "upgrade-server", script: tracked)

        let deadline = Date().addingTimeInterval(timeoutSeconds)
        var exitCode: Int? = nil
        while Date() < deadline {
            try Task.checkCancellation()
            if let raw = try? String(contentsOf: resultFile, encoding: .utf8)
                .trimmingCharacters(in: .whitespacesAndNewlines),
               !raw.isEmpty,
               let parsed = Int(raw) {
                exitCode = parsed
                break
            }
            try await Task.sleep(for: .milliseconds(500))
        }

        guard let code = exitCode else {
            throw LocalServerError.installTimedOut
        }
        guard code == 0 else {
            throw LocalServerError.installFailed("本机服务端升级失败（退出码 \(code)），请查看终端输出后重试。")
        }

        let url = URL(string: "http://127.0.0.1:\(configuredPort())")!
        let up = await waitUntilUp(url: url, timeoutSeconds: 60)
        guard up else {
            throw LocalServerError.serverDidNotStart
        }

        if runWithDesktopOnly {
            try? setAutostart(false)
        }
    }

    /// Launches Terminal.app with the install script, waits for the script exit status (up to 15 min),
    /// then waits up to 60s for the local server HTTP endpoint to respond.
    static func installInTerminal(timeoutSeconds: TimeInterval = 15 * 60) async throws {
        let uid = getuid()
        _ = runLaunchctl(["enable", "gui/\(uid)/\(label)"])

        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("agent-loft-install-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let resultFile = tempDir.appendingPathComponent("result")
        let tracked = buildTrackedScript(resultFilePath: resultFile.path)
        try launchCommandInTerminal(name: "install-server", script: tracked)

        let deadline = Date().addingTimeInterval(timeoutSeconds)
        var exitCode: Int? = nil
        while Date() < deadline {
            try Task.checkCancellation()
            if let raw = try? String(contentsOf: resultFile, encoding: .utf8)
                .trimmingCharacters(in: .whitespacesAndNewlines),
               !raw.isEmpty,
               let parsed = Int(raw) {
                exitCode = parsed
                break
            }
            try await Task.sleep(for: .milliseconds(500))
        }

        guard let code = exitCode else {
            throw LocalServerError.installTimedOut
        }
        guard code == 0 else {
            throw LocalServerError.installFailed("本机服务端安装失败或已中断（退出码 \(code)），请查看终端输出后重试。")
        }

        let url = URL(string: "http://127.0.0.1:\(configuredPort())")!
        let up = await waitUntilUp(url: url, timeoutSeconds: 60)
        guard up else {
            throw LocalServerError.serverDidNotStart
        }

        if runWithDesktopOnly {
            try? setAutostart(false)
        }
    }

    static func openAgentLoginInTerminal(agentId: String) throws {
        let script: String
        switch agentId.lowercased() {
        case "codex":
            script = """
            CODEX=$(command -v codex || ls /opt/homebrew/bin/codex /usr/local/bin/codex 2>/dev/null | head -1)
            echo "接下来会打开浏览器，用 ChatGPT 账号登录 Codex。"; echo
            "${CODEX:-codex}" login
            """
        case "claude":
            script = """
            echo "接下来会打开 Claude Code。"
            echo "进去后输入 /login，按提示在浏览器里登录，完成后输入 /exit。"; echo
            claude
            """
        default:
            throw LocalServerError.unsupportedAgentLogin(agentId)
        }
        try launchCommandInTerminal(name: "login-\(agentId.lowercased())", script: script)
    }

    @MainActor
    static func openLogsFolder() {
        let dir = URL(fileURLWithPath: "\(serverHome)/logs", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        NSWorkspace.shared.open(dir)
    }

    // MARK: - Helpers

    private static func launchCommandInTerminal(name: String, script: String) throws {
        let file = FileManager.default.temporaryDirectory
            .appendingPathComponent("agent-loft-\(name)-\(UUID().uuidString.prefix(8)).command")
        let content = """
        #!/bin/zsh -il
        (
        \(script)
        )
        echo
        echo "完成后回到 Agent Loft。按回车关闭这个窗口。"
        read
        """
        try content.write(to: file, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: file.path)

        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/usr/bin/open")
        proc.arguments = ["-a", "Terminal", file.path]
        let errPipe = Pipe()
        proc.standardError = errPipe
        try proc.run()
        proc.waitUntilExit()
        guard proc.terminationStatus == 0 else {
            let errText = String(data: errPipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
            throw LocalServerError.terminalLaunchFailed(errText.trimmingCharacters(in: .whitespacesAndNewlines))
        }
    }

    static func waitUntilUp(url: URL, timeoutSeconds: TimeInterval = 60) async -> Bool {
        let deadline = Date().addingTimeInterval(timeoutSeconds)
        while Date() < deadline {
            if Task.isCancelled { return false }
            let probe = await probeLocal(url: url)
            if probe.running { return true }
            try? await Task.sleep(for: .seconds(1.5))
        }
        return false
    }

    private static func probeLocal(url: URL) async -> (running: Bool, needsSetup: Bool) {
        var req = URLRequest(
            url: url.appendingPathComponent("api/me"),
            cachePolicy: .reloadIgnoringLocalAndRemoteCacheData,
            timeoutInterval: 2.5
        )
        req.httpMethod = "GET"
        do {
            let (data, resp) = try await URLSession.shared.data(for: req)
            guard let http = resp as? HTTPURLResponse, (200..<500).contains(http.statusCode) else {
                return (false, false)
            }
            if http.statusCode == 200,
               let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
               let needsSetup = obj["needsSetup"] as? Bool {
                return (true, needsSetup)
            }
            return (true, false)
        } catch {
            return (false, false)
        }
    }

    private static func runLaunchctl(_ args: [String]) -> (status: Int32, output: String) {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/bin/launchctl")
        proc.arguments = args
        let outPipe = Pipe()
        let errPipe = Pipe()
        proc.standardOutput = outPipe
        proc.standardError = errPipe
        do {
            try proc.run()
            proc.waitUntilExit()
            let errData = errPipe.fileHandleForReading.readDataToEndOfFile()
            let outData = outPipe.fileHandleForReading.readDataToEndOfFile()
            let errStr = String(data: errData, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let outStr = String(data: outData, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return (proc.terminationStatus, errStr.isEmpty ? outStr : errStr)
        } catch {
            return (-1, error.localizedDescription)
        }
    }
}
