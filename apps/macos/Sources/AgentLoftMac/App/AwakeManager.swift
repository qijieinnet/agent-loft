import AppKit
import CoreGraphics
import Foundation
import Observation

enum AwakeMode: String, Codable, CaseIterable, Sendable, Identifiable {
    case system
    case always
    case scheduled

    var id: String { rawValue }

    var label: String {
        switch self {
        case .system: return "跟随系统"
        case .always: return "永不休眠"
        case .scheduled: return "定时休眠"
        }
    }
}

struct SleepWindow: Codable, Equatable, Hashable, Identifiable, Sendable {
    var id: String
    /// Minutes from midnight, 0...1439
    var start: Int
    /// Duration in minutes, 30...720
    var length: Int
    /// Sorted unique weekdays where 0 = Sunday ... 6 = Saturday (matching JS `Date.getDay()`)
    var days: [Int]
    var enabled: Bool

    static let maxCount = 10
    static let durationPresets: [Int] = [30, 60, 120, 180, 240, 360, 480, 600, 720]

    static func defaultWindow(id: String = "default") -> SleepWindow {
        SleepWindow(id: id, start: 60, length: 360, days: [0, 1, 2, 3, 4, 5, 6], enabled: true)
    }

    static func normalize(_ list: [SleepWindow]) -> [SleepWindow] {
        var seen = Set<String>()
        var out: [SleepWindow] = []
        for (idx, raw) in list.prefix(maxCount).enumerated() {
            var id = raw.id.trimmingCharacters(in: .whitespacesAndNewlines)
            if id.isEmpty || seen.contains(id) {
                id = "w\(idx + 1)"
                var suffix = 2
                while seen.contains(id) {
                    id = "w\(idx + 1)_\(suffix)"
                    suffix += 1
                }
            }
            seen.insert(id)
            let start = max(0, min(1439, raw.start))
            let length = max(30, min(720, raw.length))
            let days = Array(Set(raw.days.filter { (0...6).contains($0) })).sorted()
            out.append(SleepWindow(id: id, start: start, length: length, days: days, enabled: raw.enabled))
        }
        return out
    }

    /// Returns the occurrence start date if `now` falls inside `[occurrenceStart, occurrenceStart + length)`.
    /// Properly handles windows crossing midnight by checking both today's and yesterday's start.
    func currentDue(at now: Date, calendar: Calendar = .current) -> Date? {
        guard enabled, !days.isEmpty else { return nil }
        let startOfToday = calendar.startOfDay(for: now)
        let lengthSec = TimeInterval(length * 60)

        for dayOffset in [0, -1] {
            guard let baseDay = calendar.date(byAdding: .day, value: dayOffset, to: startOfToday) else { continue }
            // Calendar weekday: 1 = Sunday ... 7 = Saturday -> 0...6
            let weekday = calendar.component(.weekday, from: baseDay) - 1
            guard days.contains(weekday) else { continue }
            let due = baseDay.addingTimeInterval(TimeInterval(start * 60))
            let end = due.addingTimeInterval(lengthSec)
            if now >= due && now < end {
                return due
            }
        }
        return nil
    }

    var startFormatted: String {
        Self.formatMinutes(start)
    }

    var endFormatted: String {
        let end = start + length
        return "\(end >= 1440 ? "次日 " : "")\(Self.formatMinutes(end % 1440))"
    }

    static func formatMinutes(_ totalMinutes: Int) -> String {
        let clamped = ((totalMinutes % 1440) + 1440) % 1440
        let hh = clamped / 60
        let mm = clamped % 60
        return String(format: "%02d:%02d", hh, mm)
    }

    static func formatDuration(_ minutes: Int) -> String {
        if minutes < 60 { return "\(minutes) 分钟" }
        if minutes % 60 == 0 { return "\(minutes / 60) 小时" }
        return "\(minutes / 60) 小时 \(minutes % 60) 分"
    }
}

struct AwakePreferences: Codable, Equatable, Sendable {
    var keepAwakeWhenBusy: Bool = false
    var awakeMode: AwakeMode = .system
    var sleepWindows: [SleepWindow] = [SleepWindow.defaultWindow()]
    var sleepRequireLocked: Bool = true
}

struct AwakeDecision: Equatable, Sendable {
    struct DueWindow: Equatable, Sendable {
        let id: String
        let dueEpochSeconds: Int64
    }

    let shouldKeepAwake: Bool
    let reason: String
    let waiting: String
    let shouldTriggerSleepFor: DueWindow?
}

struct AwakeStatus: Equatable, Sendable {
    var keeping: Bool = false
    var reason: String = ""
    var waiting: String = ""
    var lidGuard: Bool? = nil
    var lidSudo: Bool = false
    var lidBusy: Bool = false
    var lidError: String? = nil

    var summaryLabel: String {
        if keeping {
            return reason.isEmpty ? "防休眠中" : reason
        }
        if !waiting.isEmpty {
            return waiting
        }
        return "跟随系统"
    }
}

/// Full native macOS keep-awake, scheduled sleep, and lid-closed guard manager
/// (1:1 capability parity with Electron `desktop/src/awake.js`).
@MainActor
@Observable
final class AwakeManager {
    static let shared = AwakeManager()

    private enum Keys {
        static let legacyKeepAwake = "agentLoft.keepAwake"
        static let keepAwakeWhenBusy = "agentLoft.awake.keepWhenBusy"
        static let awakeMode = "agentLoft.awake.mode"
        static let sleepWindows = "agentLoft.awake.sleepWindows"
        static let sleepRequireLocked = "agentLoft.awake.requireLocked"
        static let sleepHandled = "agentLoft.awake.sleepHandled"
        static let lidLifted = "agentLoft.awake.lidLifted"
    }

    private nonisolated static let sudoersPath = "/etc/sudoers.d/agent-loft-pmset"
    private nonisolated static let retryInterval: TimeInterval = 5 * 60
    private nonisolated static let liftRestoreTimeout: TimeInterval = 60

    var prefs: AwakePreferences {
        didSet {
            guard prefs != oldValue else { return }
            let normalized = SleepWindow.normalize(prefs.sleepWindows)
            if normalized != prefs.sleepWindows {
                prefs.sleepWindows = normalized
            }
            savePrefs()
            evaluate()
        }
    }

    private(set) var status = AwakeStatus()

    /// Backward-compatible convenience boolean (true whenever wake assertion is actively held).
    var isEnabled: Bool { status.keeping }

    private var activityToken: NSObjectProtocol?
    private weak var fleet: FleetStore?
    private var fleetObserving = false
    private var tickTask: Task<Void, Never>?
    private var liftRestoreTask: Task<Void, Never>?
    private var sleepAttemptTask: Task<Void, Never>?
    private var workspaceObservers: [NSObjectProtocol] = []
    private var distributedObservers: [NSObjectProtocol] = []

    private var screenLocked: Bool = false
    private var sleepHandled: [String: Int64] = [:]
    private var lidLifted: Bool = false
    private var activeSleepAttempt: AwakeDecision.DueWindow?
    private var lastSleepAttemptAt: Date?
    private var lastSleepError: String = ""

    private init() {
        self.prefs = Self.loadPrefs()
        self.sleepHandled = Self.loadHandled()
        self.lidLifted = UserDefaults.standard.bool(forKey: Keys.lidLifted)
        self.screenLocked = Self.queryScreenLocked()
        installObservers()
        startTickLoop()
        Task { [weak self] in
            await self?.bootstrapLidState()
        }
        evaluate()
    }

    func attach(fleet: FleetStore) {
        self.fleet = fleet
        if !fleetObserving {
            fleetObserving = true
            observeFleetLocalActivity()
        }
        evaluate()
    }

    /// Legacy quick toggle: switches between `.always` and `.system`.
    func toggle() {
        if prefs.awakeMode == .always {
            prefs.awakeMode = .system
        } else {
            prefs.awakeMode = .always
        }
    }

    func setEnabled(_ enabled: Bool) {
        prefs.awakeMode = enabled ? .always : .system
    }

    func setMode(_ mode: AwakeMode) {
        prefs.awakeMode = mode
    }

    func setKeepAwakeWhenBusy(_ on: Bool) {
        prefs.keepAwakeWhenBusy = on
    }

    func setSleepRequireLocked(_ on: Bool) {
        prefs.sleepRequireLocked = on
    }

    func updateSleepWindow(_ window: SleepWindow) {
        var list = prefs.sleepWindows
        if let idx = list.firstIndex(where: { $0.id == window.id }) {
            list[idx] = window
        }
        prefs.sleepWindows = SleepWindow.normalize(list)
    }

    func addSleepWindow() {
        guard prefs.sleepWindows.count < SleepWindow.maxCount else { return }
        let next = SleepWindow(
            id: "w\(Int(Date().timeIntervalSince1970 * 1000))",
            start: 60,
            length: 360,
            days: [0, 1, 2, 3, 4, 5, 6],
            enabled: true
        )
        prefs.sleepWindows = SleepWindow.normalize(prefs.sleepWindows + [next])
    }

    func removeSleepWindow(id: String) {
        guard prefs.sleepWindows.count > 1 else { return }
        prefs.sleepWindows = prefs.sleepWindows.filter { $0.id != id }
    }

    // MARK: - Pure Decision Engine (Unit-Testable)

    nonisolated static func evaluatePure(
        prefs: AwakePreferences,
        now: Date,
        localSessionActive: Bool,
        screenLocked: Bool,
        handled: [String: Int64],
        activeSleepAttempt: AwakeDecision.DueWindow?,
        lastSleepAttemptAt: Date?,
        lastSleepError: String,
        calendar: Calendar = .current
    ) -> AwakeDecision {
        // 1. Local session busy always keeps Mac awake when toggle is on.
        if prefs.keepAwakeWhenBusy && localSessionActive {
            let insideWindow = prefs.awakeMode == .scheduled && firstDueWindow(in: prefs.sleepWindows, at: now, calendar: calendar) != nil
            return AwakeDecision(
                shouldKeepAwake: true,
                reason: "本机有会话在跑",
                waiting: insideWindow ? "等本机会话跑完" : "",
                shouldTriggerSleepFor: nil
            )
        }

        // 2. Always awake mode.
        if prefs.awakeMode == .always {
            return AwakeDecision(
                shouldKeepAwake: true,
                reason: "永不休眠",
                waiting: "",
                shouldTriggerSleepFor: nil
            )
        }

        // 3. System default mode.
        if prefs.awakeMode == .system {
            return AwakeDecision(
                shouldKeepAwake: false,
                reason: "",
                waiting: "",
                shouldTriggerSleepFor: nil
            )
        }

        // 4. Scheduled sleep mode: keep awake OUTSIDE enabled sleep windows; sleep ONCE per window occurrence.
        guard let due = firstDueWindow(in: prefs.sleepWindows, at: now, calendar: calendar) else {
            return AwakeDecision(
                shouldKeepAwake: true,
                reason: "休眠时段外",
                waiting: "",
                shouldTriggerSleepFor: nil
            )
        }

        // Already slept during this window occurrence -> user woke the Mac manually, follow system until window ends.
        if handled[due.id] == due.dueEpochSeconds {
            return AwakeDecision(
                shouldKeepAwake: false,
                reason: "",
                waiting: "",
                shouldTriggerSleepFor: nil
            )
        }

        // Sleep attempt currently in flight.
        if activeSleepAttempt == due {
            return AwakeDecision(
                shouldKeepAwake: false,
                reason: "",
                waiting: "正在休眠",
                shouldTriggerSleepFor: nil
            )
        }

        // Waiting for screen lock if configured.
        if prefs.sleepRequireLocked && !screenLocked {
            return AwakeDecision(
                shouldKeepAwake: false,
                reason: "",
                waiting: "等待锁屏",
                shouldTriggerSleepFor: nil
            )
        }

        // Throttle retries if a previous sleep command didn't put the Mac to sleep.
        if let lastAt = lastSleepAttemptAt, now.timeIntervalSince(lastAt) < retryInterval {
            return AwakeDecision(
                shouldKeepAwake: false,
                reason: "",
                waiting: lastSleepError.isEmpty ? "等待重试休眠" : lastSleepError,
                shouldTriggerSleepFor: nil
            )
        }

        return AwakeDecision(
            shouldKeepAwake: false,
            reason: "",
            waiting: "正在休眠",
            shouldTriggerSleepFor: due
        )
    }

    nonisolated static func firstDueWindow(
        in windows: [SleepWindow],
        at now: Date,
        calendar: Calendar = .current
    ) -> AwakeDecision.DueWindow? {
        for window in windows {
            if let due = window.currentDue(at: now, calendar: calendar) {
                return AwakeDecision.DueWindow(id: window.id, dueEpochSeconds: Int64(due.timeIntervalSince1970))
            }
        }
        return nil
    }

    // MARK: - Runtime Evaluation

    func evaluate() {
        screenLocked = Self.queryScreenLocked()
        let busy = isLocalSessionActive()
        let decision = Self.evaluatePure(
            prefs: prefs,
            now: Date(),
            localSessionActive: busy,
            screenLocked: screenLocked,
            handled: sleepHandled,
            activeSleepAttempt: activeSleepAttempt,
            lastSleepAttemptAt: lastSleepAttemptAt,
            lastSleepError: lastSleepError
        )

        applyWakeAssertion(decision.shouldKeepAwake)
        status.keeping = decision.shouldKeepAwake
        status.reason = decision.reason
        status.waiting = decision.waiting

        if let target = decision.shouldTriggerSleepFor {
            triggerScheduledSleep(for: target)
        }
    }

    private func isLocalSessionActive() -> Bool {
        guard let fleet, let localProfile = fleet.localServerProfile else { return false }
        guard fleet.statuses[localProfile.id]?.isConnected == true else { return false }
        let localId = localProfile.id
        if fleet.conversations.contains(where: { $0.serverProfileId == localId && $0.busy }) {
            return true
        }
        if (fleet.channelsByServer[localId] ?? []).contains(where: { $0.busy == true }) {
            return true
        }
        if (fleet.pendingInteractionsByServer[localId] ?? []).contains(where: { $0.settled == nil }) {
            return true
        }
        return false
    }

    private func applyWakeAssertion(_ want: Bool) {
        if want {
            guard activityToken == nil else { return }
            activityToken = ProcessInfo.processInfo.beginActivity(
                options: [.idleSystemSleepDisabled],
                reason: "Agent Loft Keep Awake"
            )
        } else if let token = activityToken {
            ProcessInfo.processInfo.endActivity(token)
            activityToken = nil
        }
    }

    // MARK: - Scheduled Sleep Execution

    private func triggerScheduledSleep(for target: AwakeDecision.DueWindow) {
        guard activeSleepAttempt == nil else { return }
        activeSleepAttempt = target
        lastSleepAttemptAt = Date()
        lastSleepError = ""
        status.waiting = "正在休眠"

        sleepAttemptTask?.cancel()
        sleepAttemptTask = Task { [weak self] in
            guard let self else { return }
            let lidOn = await Self.readLidGuardAsync()
            self.status.lidGuard = lidOn

            // If lid-closed guard (`disablesleep 1`) is enabled, temporarily lift it so `pmset sleepnow` works.
            if lidOn == true {
                let hasSudo = await Self.checkLidSudoAsync()
                self.status.lidSudo = hasSudo
                if !hasSudo {
                    self.activeSleepAttempt = nil
                    self.lastSleepError = "需授权定时休眠接管合盖设置"
                    self.evaluate()
                    return
                }
                let liftRes = await Self.runProcessAsync("/usr/bin/sudo", arguments: ["-n", "/usr/bin/pmset", "-a", "disablesleep", "0"])
                guard liftRes.status == 0 else {
                    self.activeSleepAttempt = nil
                    self.lastSleepError = "临时解除合盖防休眠失败"
                    self.evaluate()
                    return
                }
                self.setLidLifted(true)
                self.scheduleLidLiftSafetyRestore()
            }

            let sleepRes = await Self.runProcessAsync("/usr/bin/pmset", arguments: ["sleepnow"])
            if sleepRes.status != 0 {
                let fallback = await Self.runProcessAsync("/usr/bin/osascript", arguments: ["-e", #"tell application "System Events" to sleep"#])
                if fallback.status != 0 {
                    self.activeSleepAttempt = nil
                    self.lastSleepError = "触发休眠失败"
                    await self.restoreLidIfLifted()
                    self.evaluate()
                    return
                }
            }

            // If macOS didn't actually enter sleep within 15s (e.g. another app asserted sleep prevention),
            // clear in-flight marker so we can retry later.
            try? await Task.sleep(for: .seconds(15))
            guard !Task.isCancelled else { return }
            if self.activeSleepAttempt == target {
                self.activeSleepAttempt = nil
                self.lastSleepError = "系统未进入休眠，稍后重试"
                self.evaluate()
            }
        }
    }

    private func scheduleLidLiftSafetyRestore() {
        liftRestoreTask?.cancel()
        liftRestoreTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(Self.liftRestoreTimeout))
            guard !Task.isCancelled, let self else { return }
            await self.restoreLidIfLifted()
        }
    }

    private func restoreLidIfLifted() async {
        liftRestoreTask?.cancel()
        liftRestoreTask = nil
        guard lidLifted else { return }
        let res = await Self.runProcessAsync("/usr/bin/sudo", arguments: ["-n", "/usr/bin/pmset", "-a", "disablesleep", "1"])
        if res.status == 0 {
            setLidLifted(false)
        }
        await refreshLidStatus()
    }

    private func setLidLifted(_ on: Bool) {
        lidLifted = on
        UserDefaults.standard.set(on, forKey: Keys.lidLifted)
    }

    private func markHandled(_ target: AwakeDecision.DueWindow) {
        sleepHandled[target.id] = target.dueEpochSeconds
        // Prune stale entries older than 30 days
        let cutoff = Int64(Date().timeIntervalSince1970) - 30 * 86400
        sleepHandled = sleepHandled.filter { $0.value >= cutoff }
        if let data = try? JSONEncoder().encode(sleepHandled) {
            UserDefaults.standard.set(data, forKey: Keys.sleepHandled)
        }
    }

    // MARK: - Lid-Closed Keep Awake (`pmset -a disablesleep`)

    private func bootstrapLidState() async {
        await refreshLidStatus()
        // If previous run crashed after lifting `disablesleep` for scheduled sleep, restore it cleanly.
        if lidLifted && status.lidSudo {
            await restoreLidIfLifted()
        }
    }

    func refreshLidStatus() async {
        async let guardState = Self.readLidGuardAsync()
        async let sudoState = Self.checkLidSudoAsync()
        let (g, s) = await (guardState, sudoState)
        status.lidGuard = g
        status.lidSudo = s
    }

    func setLidGuard(_ on: Bool, forceAuthorize: Bool = false) async throws {
        guard !status.lidBusy else { return }
        status.lidBusy = true
        status.lidError = nil
        defer { status.lidBusy = false }

        let targetVal = on ? "1" : "0"
        let canUseSudo: Bool
        if forceAuthorize {
            canUseSudo = false
        } else {
            canUseSudo = await Self.checkLidSudoAsync()
        }
        if canUseSudo {
            let res = await Self.runProcessAsync("/usr/bin/sudo", arguments: ["-n", "/usr/bin/pmset", "-a", "disablesleep", targetVal])
            if res.status == 0 {
                if !on { setLidLifted(false) }
                await refreshLidStatus()
                return
            }
        }

        // Request macOS administrator authorization once, installing a narrow validated sudoers rule
        // exclusively for `/usr/bin/pmset -a disablesleep 0/1`.
        let user = NSUserName()
        guard Self.isValidUnixUsername(user) else {
            let err = NSError(domain: "AwakeManager", code: 1, userInfo: [NSLocalizedDescriptionKey: "当前用户名无法写入免密规则"])
            status.lidError = err.localizedDescription
            throw err
        }

        let rule = "\(user) ALL=(root) NOPASSWD: /usr/bin/pmset -a disablesleep 0, /usr/bin/pmset -a disablesleep 1"
        let shellScript = """
        tmp=$(mktemp /tmp/agent-loft-pmset.XXXXXX)
        printf '%s\\n' '\(rule)' > "$tmp"
        chmod 440 "$tmp"
        chown root:wheel "$tmp"
        /usr/sbin/visudo -cqf "$tmp" && mv -f "$tmp" '\(Self.sudoersPath)' || { rm -f "$tmp"; exit 1; }
        /usr/bin/pmset -a disablesleep \(targetVal)
        """
        let escaped = shellScript
            .replacingOccurrences(of: "\\", with: "\\\\")
            .replacingOccurrences(of: "\"", with: "\\\"")
        let appleScript = #"do shell script "\#(escaped)" with administrator privileges with prompt "Agent Loft 需要管理员权限以设置合盖不休眠（pmset）。""#

        let res = await Self.runProcessAsync("/usr/bin/osascript", arguments: ["-e", appleScript])
        await refreshLidStatus()
        if res.status != 0 {
            let msg = res.stderr.contains("-128") || res.stderr.localizedCaseInsensitiveContains("cancel")
                ? "已取消管理员授权"
                : (res.stderr.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "设置合盖不休眠失败" : res.stderr.trimmingCharacters(in: .whitespacesAndNewlines))
            status.lidError = msg
            throw NSError(domain: "AwakeManager", code: Int(res.status), userInfo: [NSLocalizedDescriptionKey: msg])
        }
        if !on { setLidLifted(false) }
        lastSleepError = ""
        evaluate()
    }

    nonisolated static func isValidUnixUsername(_ user: String) -> Bool {
        !user.isEmpty && user.allSatisfy { $0.isLetter || $0.isNumber || $0 == "_" || $0 == "-" || $0 == "." }
    }

    // MARK: - Observers & Timers

    private func installObservers() {
        let ws = NSWorkspace.shared.notificationCenter
        workspaceObservers.append(
            ws.addObserver(forName: NSWorkspace.willSleepNotification, object: nil, queue: nil) { [weak self] _ in
                Task { @MainActor [weak self] in
                    guard let self else { return }
                    if let target = self.activeSleepAttempt {
                        self.markHandled(target)
                        self.activeSleepAttempt = nil
                    }
                    self.sleepAttemptTask?.cancel()
                    self.liftRestoreTask?.cancel()
                }
            }
        )
        workspaceObservers.append(
            ws.addObserver(forName: NSWorkspace.didWakeNotification, object: nil, queue: nil) { [weak self] _ in
                Task { @MainActor [weak self] in
                    guard let self else { return }
                    if let target = self.activeSleepAttempt {
                        self.markHandled(target)
                        self.activeSleepAttempt = nil
                    }
                    self.lastSleepError = ""
                    await self.restoreLidIfLifted()
                    self.evaluate()
                }
            }
        )

        let dnc = DistributedNotificationCenter.default()
        distributedObservers.append(
            dnc.addObserver(forName: Notification.Name("com.apple.screenIsLocked"), object: nil, queue: nil) { [weak self] _ in
                Task { @MainActor [weak self] in
                    guard let self else { return }
                    self.screenLocked = true
                    self.evaluate()
                }
            }
        )
        distributedObservers.append(
            dnc.addObserver(forName: Notification.Name("com.apple.screenIsUnlocked"), object: nil, queue: nil) { [weak self] _ in
                Task { @MainActor [weak self] in
                    guard let self else { return }
                    self.screenLocked = false
                    self.evaluate()
                }
            }
        )
    }

    private func startTickLoop() {
        tickTask?.cancel()
        tickTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(15))
                guard !Task.isCancelled, let self else { return }
                self.evaluate()
            }
        }
    }

    private func observeFleetLocalActivity() {
        guard fleet != nil else {
            fleetObserving = false
            return
        }
        withObservationTracking {
            guard let fleet = self.fleet else { return }
            _ = fleet.localServerProfile?.id
            _ = fleet.statuses
            _ = fleet.conversations
            _ = fleet.channelsByServer
            _ = fleet.pendingInteractionsByServer
        } onChange: { [weak self] in
            Task { @MainActor [weak self] in
                guard let self else { return }
                self.evaluate()
                self.observeFleetLocalActivity()
            }
        }
    }

    // MARK: - Persistence & System Probes

    private static func loadPrefs() -> AwakePreferences {
        let ud = UserDefaults.standard
        var p = AwakePreferences()
        p.keepAwakeWhenBusy = ud.bool(forKey: Keys.keepAwakeWhenBusy)
        if let rawMode = ud.string(forKey: Keys.awakeMode), let mode = AwakeMode(rawValue: rawMode) {
            p.awakeMode = mode
        } else if ud.bool(forKey: Keys.legacyKeepAwake) {
            p.awakeMode = .always
        }
        if let data = ud.data(forKey: Keys.sleepWindows),
           let decoded = try? JSONDecoder().decode([SleepWindow].self, from: data),
           !decoded.isEmpty {
            p.sleepWindows = SleepWindow.normalize(decoded)
        }
        if ud.object(forKey: Keys.sleepRequireLocked) != nil {
            p.sleepRequireLocked = ud.bool(forKey: Keys.sleepRequireLocked)
        }
        return p
    }

    private func savePrefs() {
        let ud = UserDefaults.standard
        ud.set(prefs.keepAwakeWhenBusy, forKey: Keys.keepAwakeWhenBusy)
        ud.set(prefs.awakeMode.rawValue, forKey: Keys.awakeMode)
        ud.set(prefs.awakeMode == .always, forKey: Keys.legacyKeepAwake)
        if let data = try? JSONEncoder().encode(prefs.sleepWindows) {
            ud.set(data, forKey: Keys.sleepWindows)
        }
        ud.set(prefs.sleepRequireLocked, forKey: Keys.sleepRequireLocked)
    }

    private static func loadHandled() -> [String: Int64] {
        guard let data = UserDefaults.standard.data(forKey: Keys.sleepHandled),
              let dict = try? JSONDecoder().decode([String: Int64].self, from: data) else {
            return [:]
        }
        return dict
    }

    private static func queryScreenLocked() -> Bool {
        guard let dict = CGSessionCopyCurrentDictionary() as? [String: Any] else { return false }
        if let b = dict["CGSSessionScreenIsLocked"] as? Bool { return b }
        if let n = dict["CGSSessionScreenIsLocked"] as? NSNumber { return n.boolValue }
        return false
    }

    private struct ProcessOutput: Sendable {
        let status: Int32
        let stdout: String
        let stderr: String
    }

    private nonisolated static func runProcessSync(_ path: String, arguments: [String]) -> ProcessOutput {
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
            return ProcessOutput(status: -1, stdout: "", stderr: error.localizedDescription)
        }
        let outData = outPipe.fileHandleForReading.readDataToEndOfFile()
        let errData = errPipe.fileHandleForReading.readDataToEndOfFile()
        proc.waitUntilExit()
        return ProcessOutput(
            status: proc.terminationStatus,
            stdout: String(data: outData, encoding: .utf8) ?? "",
            stderr: String(data: errData, encoding: .utf8) ?? ""
        )
    }

    private nonisolated static func runProcessAsync(_ path: String, arguments: [String]) async -> ProcessOutput {
        await Task.detached(priority: .utility) {
            runProcessSync(path, arguments: arguments)
        }.value
    }

    nonisolated static func parsePmsetSleepDisabled(_ stdout: String) -> Bool? {
        guard let regex = try? NSRegularExpression(pattern: #"SleepDisabled\s+(\d)"#) else { return nil }
        let range = NSRange(stdout.startIndex..<stdout.endIndex, in: stdout)
        guard let match = regex.firstMatch(in: stdout, range: range),
              let valueRange = Range(match.range(at: 1), in: stdout) else {
            return nil
        }
        return stdout[valueRange] == "1"
    }

    private nonisolated static func readLidGuardAsync() async -> Bool? {
        let res = await runProcessAsync("/usr/bin/pmset", arguments: ["-g"])
        guard res.status == 0 else { return nil }
        return parsePmsetSleepDisabled(res.stdout)
    }

    private nonisolated static func checkLidSudoAsync() async -> Bool {
        let r0 = await runProcessAsync("/usr/bin/sudo", arguments: ["-n", "-l", "/usr/bin/pmset", "-a", "disablesleep", "0"])
        guard r0.status == 0 else { return false }
        let r1 = await runProcessAsync("/usr/bin/sudo", arguments: ["-n", "-l", "/usr/bin/pmset", "-a", "disablesleep", "1"])
        return r1.status == 0
    }
}
