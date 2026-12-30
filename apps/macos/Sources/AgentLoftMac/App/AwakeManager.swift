import Foundation
import Observation

/// Prevents macOS idle system sleep while active (native equivalent of Electron `powerSaveBlocker`).
@MainActor
@Observable
final class AwakeManager {
    static let shared = AwakeManager()
    private static let defaultsKey = "agentloft.keepAwake.enabled"

    private(set) var isEnabled: Bool = false
    private var activityToken: NSObjectProtocol?

    private init() {
        if UserDefaults.standard.bool(forKey: Self.defaultsKey) {
            setEnabled(true)
        }
    }

    func toggle() {
        setEnabled(!isEnabled)
    }

    func setEnabled(_ enabled: Bool) {
        if enabled == isEnabled { return }
        if enabled {
            activityToken = ProcessInfo.processInfo.beginActivity(
                options: [.idleSystemSleepDisabled, .automaticTerminationDisabled, .suddenTerminationDisabled],
                reason: "Agent Loft 保持唤醒模式（防止长任务执行期间系统休眠）"
            )
            isEnabled = true
        } else {
            if let token = activityToken {
                ProcessInfo.processInfo.endActivity(token)
                activityToken = nil
            }
            isEnabled = false
        }
        UserDefaults.standard.set(isEnabled, forKey: Self.defaultsKey)
    }
}
