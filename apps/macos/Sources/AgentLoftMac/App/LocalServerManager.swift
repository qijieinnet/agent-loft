import AppKit
import Foundation

struct LocalServerSnapshot: Sendable, Equatable {
    let homeDir: String
    let port: Int
    let url: URL
    let launchAgentInstalled: Bool
    let running: Bool
    let logsDir: String
}

/// Manages the local macOS `agent-loft` service (`~/.agent-loft` + launchd `com.agent-loft`).
enum LocalServerManager {
    private static let label = "com.agent-loft"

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

    static func configuredPort() -> Int {
        let cfgPath = "\(serverHome)/config.json"
        guard let data = try? Data(contentsOf: URL(fileURLWithPath: cfgPath)),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let web = obj["web"] as? [String: Any],
              let port = (web["port"] as? NSNumber)?.intValue,
              port > 0 else {
            return 8800
        }
        return port
    }

    static func inspect() async -> LocalServerSnapshot {
        let home = serverHome
        let port = configuredPort()
        let url = URL(string: "http://127.0.0.1:\(port)")!
        let installed = FileManager.default.fileExists(atPath: launchAgentPath)
        let running = await probeLocal(url: url)
        return LocalServerSnapshot(
            homeDir: home,
            port: port,
            url: url,
            launchAgentInstalled: installed,
            running: running,
            logsDir: "\(home)/logs"
        )
    }

    static func restartService() async -> Bool {
        let uid = getuid()
        if runLaunchctl(["kickstart", "-k", "gui/\(uid)/\(label)"]) {
            return true
        }
        if FileManager.default.fileExists(atPath: launchAgentPath) {
            _ = runLaunchctl(["bootstrap", "gui/\(uid)", launchAgentPath])
            return runLaunchctl(["kickstart", "-k", "gui/\(uid)/\(label)"])
        }
        return false
    }

    static func stopService() async -> Bool {
        let uid = getuid()
        return runLaunchctl(["bootout", "gui/\(uid)/\(label)"])
    }

    @MainActor
    static func openLogsFolder() {
        let dir = URL(fileURLWithPath: "\(serverHome)/logs", isDirectory: true)
        NSWorkspace.shared.open(dir)
    }

    private static func probeLocal(url: URL) async -> Bool {
        var req = URLRequest(url: url.appendingPathComponent("api/me"), timeoutInterval: 2.0)
        req.httpMethod = "GET"
        do {
            let (_, resp) = try await URLSession.shared.data(for: req)
            return (resp as? HTTPURLResponse).map { (200..<500).contains($0.statusCode) } ?? false
        } catch {
            return false
        }
    }

    private static func runLaunchctl(_ args: [String]) -> Bool {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/bin/launchctl")
        proc.arguments = args
        proc.standardOutput = Pipe()
        proc.standardError = Pipe()
        do {
            try proc.run()
            proc.waitUntilExit()
            return proc.terminationStatus == 0
        } catch {
            return false
        }
    }
}
