import SwiftUI

struct PowerSettingsView: View {
    @Bindable var fleet: FleetStore
    private var awake: AwakeManager { AwakeManager.shared }
    @ViewState private var launchAtLogin: Bool = LaunchAtLoginManager.isEnabled
    @ViewState private var lidErrorMessage: String? = nil

    private let weekdays = ["日", "一", "二", "三", "四", "五", "六"]

    var body: some View {
        Form {
            Section {
                HStack(spacing: 12) {
                    statusOrb
                    VStack(alignment: .leading, spacing: 2) {
                        Text(awake.status.keeping ? "防休眠生效中" : (awake.status.waiting.isEmpty ? "跟随系统休眠" : awake.status.waiting))
                            .font(.system(size: 13.5, weight: .semibold))
                        Text(statusSubtitle)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    Spacer()
                    Picker("", selection: Binding(
                        get: { awake.prefs.awakeMode },
                        set: { awake.setMode($0) }
                    )) {
                        ForEach(AwakeMode.allCases) { mode in
                            Text(mode.label).tag(mode)
                        }
                    }
                    .labelsHidden()
                    .pickerStyle(.segmented)
                    .frame(width: 224)
                }
                .padding(.vertical, 2)
            }

            Section("启动") {
                Toggle(isOn: $launchAtLogin) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("登录时自动启动")
                        Text("静默驻留菜单栏，保持消息与监控在线")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
                .onChange(of: launchAtLogin) { _, next in
                    if !LaunchAtLoginManager.setEnabled(next) {
                        launchAtLogin = LaunchAtLoginManager.isEnabled
                    }
                }
            }

            Section("唤醒策略") {
                Toggle(isOn: Binding(
                    get: { awake.prefs.keepAwakeWhenBusy },
                    set: { awake.setKeepAwakeWhenBusy($0) }
                )) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("本机有会话运行时阻止休眠")
                        Text(fleet.localServerProfile != nil ? "会话与审批结束后自动恢复" : "需先连接本机服务端")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }

                if awake.prefs.awakeMode == .scheduled {
                    SleepScheduleTimeline(windows: awake.prefs.sleepWindows)
                        .padding(.vertical, 4)

                    ForEach(awake.prefs.sleepWindows) { window in
                        sleepWindowRow(window)
                    }

                    if awake.prefs.sleepWindows.count < SleepWindow.maxCount {
                        Button {
                            awake.addSleepWindow()
                        } label: {
                            Label("添加休眠时段", systemImage: "plus")
                                .font(.callout)
                        }
                        .buttonStyle(.borderless)
                    }

                    Toggle(isOn: Binding(
                        get: { awake.prefs.sleepRequireLocked },
                        set: { awake.setSleepRequireLocked($0) }
                    )) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("仅锁屏后进入休眠")
                            Text("屏幕未锁定时不会强制睡眠")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }
                }
            }

            Section("合盖保护") {
                HStack(spacing: 10) {
                    VStack(alignment: .leading, spacing: 2) {
                        HStack(spacing: 6) {
                            Text("合盖不休眠")
                            if awake.status.lidGuard == true {
                                Text("pmset 已开启")
                                    .font(.caption2.weight(.medium))
                                    .foregroundStyle(.green)
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 1.5)
                                    .background(Capsule().fill(Color.green.opacity(0.14)))
                            }
                        }
                        Text(awake.status.lidGuard == nil ? "无法读取 pmset 系统状态" : "合上 MacBook 屏幕后继续保持系统运行")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    Spacer()
                    if awake.status.lidBusy {
                        ProgressView().controlSize(.small)
                    }
                    Toggle("", isOn: Binding(
                        get: { awake.status.lidGuard == true },
                        set: { want in
                            lidErrorMessage = nil
                            Task {
                                do {
                                    try await awake.setLidGuard(want)
                                } catch {
                                    lidErrorMessage = error.localizedDescription
                                }
                            }
                        }
                    ))
                    .labelsHidden()
                    .disabled(awake.status.lidGuard == nil || awake.status.lidBusy)
                }

                if awake.prefs.awakeMode == .scheduled && awake.status.lidGuard == true && !awake.status.lidSudo {
                    HStack(spacing: 10) {
                        Image(systemName: "key.fill")
                            .foregroundStyle(.orange)
                        VStack(alignment: .leading, spacing: 2) {
                            Text("授权定时休眠免密接管")
                                .font(.callout.weight(.medium))
                            Text("到点自动临时放行休眠，唤醒后自动恢复合盖保护")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                        Spacer()
                        Button("立即授权") {
                            lidErrorMessage = nil
                            Task {
                                do {
                                    try await awake.setLidGuard(true, forceAuthorize: true)
                                } catch {
                                    lidErrorMessage = error.localizedDescription
                                }
                            }
                        }
                        .controlSize(.small)
                        .buttonStyle(.borderedProminent)
                        .disabled(awake.status.lidBusy)
                    }
                }

                if let err = lidErrorMessage ?? awake.status.lidError {
                    Text(err)
                        .font(.caption)
                        .foregroundStyle(.red)
                }
            }
        }
        .formStyle(.grouped)
        .task {
            await awake.refreshLidStatus()
            awake.evaluate()
        }
    }

    private var statusOrb: some View {
        let color: Color = awake.status.keeping ? .green : (awake.status.waiting.isEmpty ? .secondary : .orange)
        let symbol: String = awake.status.keeping ? "cup.and.saucer.fill" : (awake.status.waiting.isEmpty ? "moon.zzz" : "clock.badge.exclamationmark")
        return ZStack {
            Circle()
                .fill(color.opacity(0.14))
                .frame(width: 34, height: 34)
            Image(systemName: symbol)
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(color)
        }
    }

    private var statusSubtitle: String {
        if awake.status.keeping {
            if !awake.status.waiting.isEmpty {
                return "\(awake.status.reason) · \(awake.status.waiting)"
            }
            return awake.status.reason.isEmpty ? "已阻止系统空闲休眠" : awake.status.reason
        }
        switch awake.prefs.awakeMode {
        case .system: return "由 macOS 系统节能设置决定"
        case .always: return "持续保持唤醒"
        case .scheduled: return "休眠时段外保持唤醒，进入时段自动休眠"
        }
    }

    private func sleepWindowRow(_ window: SleepWindow) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Toggle("", isOn: Binding(
                    get: { window.enabled },
                    set: { enabled in
                        var next = window
                        next.enabled = enabled
                        awake.updateSleepWindow(next)
                    }
                ))
                .labelsHidden()
                .toggleStyle(.switch)
                .controlSize(.mini)

                DatePicker(
                    "",
                    selection: Binding(
                        get: { Self.dateFromMinutes(window.start) },
                        set: { date in
                            var next = window
                            next.start = Self.minutesFromDate(date)
                            awake.updateSleepWindow(next)
                        }
                    ),
                    displayedComponents: .hourAndMinute
                )
                .labelsHidden()
                .frame(width: 78)

                Text("起")
                    .font(.caption)
                    .foregroundStyle(.secondary)

                Picker("", selection: Binding(
                    get: { window.length },
                    set: { length in
                        var next = window
                        next.length = length
                        awake.updateSleepWindow(next)
                    }
                )) {
                    ForEach(SleepWindow.durationPresets, id: \.self) { mins in
                        Text(SleepWindow.formatDuration(mins)).tag(mins)
                    }
                }
                .labelsHidden()
                .frame(width: 96)

                Text("至 \(window.endFormatted)")
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2.5)
                    .background(Capsule().fill(Color.primary.opacity(0.06)))

                Spacer(minLength: 4)

                if awake.prefs.sleepWindows.count > 1 {
                    Button(role: .destructive) {
                        awake.removeSleepWindow(id: window.id)
                    } label: {
                        Image(systemName: "trash")
                            .font(.caption)
                    }
                    .buttonStyle(.borderless)
                    .help("删除此时段")
                }
            }

            HStack(spacing: 5) {
                ForEach(0..<7, id: \.self) { day in
                    let active = window.days.contains(day)
                    Button {
                        var next = window
                        if active {
                            next.days.removeAll { $0 == day }
                        } else {
                            next.days = (next.days + [day]).sorted()
                        }
                        awake.updateSleepWindow(next)
                    } label: {
                        Text(weekdays[day])
                            .font(.system(size: 11, weight: active ? .semibold : .regular))
                            .frame(width: 24, height: 22)
                            .background(
                                RoundedRectangle(cornerRadius: 6)
                                    .fill(active ? Color.accentColor.opacity(0.18) : Color.primary.opacity(0.05))
                            )
                            .foregroundStyle(active ? Color.accentColor : Color.secondary)
                            .overlay(
                                RoundedRectangle(cornerRadius: 6)
                                    .strokeBorder(active ? Color.accentColor.opacity(0.45) : .clear, lineWidth: 0.75)
                            )
                    }
                    .buttonStyle(.plain)
                }
                Spacer()
            }
            .padding(.leading, 34)
        }
        .opacity(window.enabled ? 1 : 0.55)
        .padding(.vertical, 3)
    }

    private static func dateFromMinutes(_ minutes: Int) -> Date {
        let cal = Calendar.current
        let start = cal.startOfDay(for: Date())
        return start.addingTimeInterval(TimeInterval(minutes * 60))
    }

    private static func minutesFromDate(_ date: Date) -> Int {
        let comps = Calendar.current.dateComponents([.hour, .minute], from: date)
        return (comps.hour ?? 0) * 60 + (comps.minute ?? 0)
    }
}

/// Visual 24-hour sleep timeline showing awake (accent) vs scheduled sleep (indigo) segments at a glance.
private struct SleepScheduleTimeline: View {
    let windows: [SleepWindow]

    private var sleepSegments: [(startFrac: Double, endFrac: Double)] {
        var segs: [(Double, Double)] = []
        for w in windows where w.enabled && !w.days.isEmpty {
            let s = Double(w.start) / 1440.0
            let e = Double(w.start + w.length) / 1440.0
            if e <= 1.0 {
                segs.append((s, e))
            } else {
                segs.append((s, 1.0))
                segs.append((0.0, e - 1.0))
            }
        }
        return segs
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack {
                Label("保持唤醒", systemImage: "sun.max.fill")
                    .font(.caption2)
                    .foregroundStyle(.green)
                Spacer()
                Label("计划休眠", systemImage: "moon.fill")
                    .font(.caption2)
                    .foregroundStyle(.indigo)
            }
            GeometryReader { geo in
                ZStack(alignment: .leading) {
                    Capsule()
                        .fill(Color.green.opacity(0.22))
                    ForEach(Array(sleepSegments.enumerated()), id: \.offset) { _, seg in
                        RoundedRectangle(cornerRadius: 4)
                            .fill(Color.indigo.opacity(0.68))
                            .frame(width: max(4, geo.size.width * (seg.endFrac - seg.startFrac)))
                            .offset(x: geo.size.width * seg.startFrac)
                    }
                }
            }
            .frame(height: 8)
            .clipShape(Capsule())

            HStack {
                Text("00:00")
                Spacer()
                Text("06:00")
                Spacer()
                Text("12:00")
                Spacer()
                Text("18:00")
                Spacer()
                Text("24:00")
            }
            .font(.system(size: 9.5).monospacedDigit())
            .foregroundStyle(.tertiary)
        }
    }
}
