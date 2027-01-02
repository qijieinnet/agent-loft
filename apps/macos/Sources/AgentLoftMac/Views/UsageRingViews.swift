import LoftKit
import SwiftUI
import UniformTypeIdentifiers

// MARK: - Sidebar Bottom-Left Unified Usage Strip (matches Web `side-bottom-bar.js`)

struct SidebarUsageStrip: View {
    enum PopoverKind: Equatable {
        case quota
        case metric
    }

    @Bindable var fleet: FleetStore
    @ViewState private var hoveredRingId: String? = nil
    @ViewState private var activePopover: PopoverKind? = nil
    @ViewState private var hoveringPopover: Bool = false
    @ViewState private var draggingId: String? = nil
    @ViewState private var dropTargetId: String? = nil
    @ViewState private var dropAfter: Bool = false
    @ViewState private var showTask: Task<Void, Never>? = nil
    @ViewState private var hideTask: Task<Void, Never>? = nil

    var body: some View {
        let profile = fleet.usageProfile
        let rings = fleet.orderedSidebarUsage
        Group {
            if let profile, !rings.isEmpty {
                VStack(spacing: 0) {
                    Divider()
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 4) {
                            ForEach(rings) { ring in
                                chip(ring, profile: profile)
                            }
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .popover(
                        isPresented: Binding(
                            get: { activePopover != nil && draggingId == nil },
                            set: { next in
                                if !next {
                                    activePopover = nil
                                    hoveringPopover = false
                                }
                            }
                        ),
                        arrowEdge: .top
                    ) {
                        popoverContent(profile: profile, kind: activePopover ?? .quota)
                            .onHover { inside in
                                hoveringPopover = inside
                                if inside {
                                    hideTask?.cancel()
                                } else {
                                    scheduleHide()
                                }
                            }
                    }
                }
            }
        }
    }

    private func chip(_ ring: UsageRing, profile: ServerProfile) -> some View {
        let kind: PopoverKind = ring.isMetric ? .metric : .quota
        let isDropBefore = dropTargetId == ring.id && !dropAfter && draggingId != ring.id
        let isDropAfter = dropTargetId == ring.id && dropAfter && draggingId != ring.id

        return Button {
            Task {
                if ring.isMetric {
                    await fleet.refreshMetrics(for: profile.id)
                } else {
                    await fleet.refreshQuota(for: profile.id, force: true)
                }
            }
        } label: {
            UsageIcon(ring: ring, size: 22)
                .frame(width: 28, height: 30)
                .background(
                    hoveredRingId == ring.id ? SidebarPalette.hover : .clear,
                    in: RoundedRectangle(cornerRadius: 7)
                )
                .opacity(draggingId == ring.id ? 0.45 : 1)
                .overlay(alignment: .leading) {
                    if isDropBefore {
                        RoundedRectangle(cornerRadius: 1)
                            .fill(SidebarPalette.text)
                            .frame(width: 2, height: 22)
                    }
                }
                .overlay(alignment: .trailing) {
                    if isDropAfter {
                        RoundedRectangle(cornerRadius: 1)
                            .fill(SidebarPalette.text)
                            .frame(width: 2, height: 22)
                    }
                }
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .foregroundStyle(SidebarPalette.text)
        .onHover { inside in
            if inside {
                hoveredRingId = ring.id
                scheduleShow(kind: kind)
            } else {
                if hoveredRingId == ring.id { hoveredRingId = nil }
                scheduleHide()
            }
        }
        .onDrag {
            showTask?.cancel()
            hideTask?.cancel()
            activePopover = nil
            draggingId = ring.id
            return NSItemProvider(object: ring.id as NSString)
        }
        .onDrop(
            of: [UTType.text],
            delegate: SidebarUsageRingDropDelegate(
                targetId: ring.id,
                chipWidth: 28,
                draggingId: $draggingId,
                dropTargetId: $dropTargetId,
                dropAfter: $dropAfter,
                onMove: { fromId, toId, after in
                    fleet.moveSidebarUsageRing(from: fromId, to: toId, after: after)
                }
            )
        )
        .accessibilityLabel(accessibilityText(profile, ring))
    }

    private func scheduleShow(kind: PopoverKind) {
        hideTask?.cancel()
        showTask?.cancel()
        guard draggingId == nil else { return }
        if activePopover != nil {
            activePopover = kind
            return
        }
        showTask = Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(140))
            guard !Task.isCancelled, draggingId == nil, hoveredRingId != nil else { return }
            activePopover = kind
        }
    }

    private func scheduleHide() {
        showTask?.cancel()
        hideTask?.cancel()
        hideTask = Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(180))
            guard !Task.isCancelled else { return }
            if hoveredRingId == nil && !hoveringPopover {
                activePopover = nil
            }
        }
    }

    @ViewBuilder
    private func popoverContent(profile: ServerProfile, kind: PopoverKind) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 6) {
                Text(kind == .quota ? "订阅额度" : "设备资源")
                    .font(.system(size: 13, weight: .semibold))
                Text(profile.name)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                Spacer()
                Button {
                    Task {
                        if kind == .quota {
                            await fleet.refreshQuota(for: profile.id, force: true)
                        } else {
                            await fleet.refreshMetrics(for: profile.id)
                        }
                    }
                } label: {
                    Image(systemName: "arrow.clockwise")
                        .font(.system(size: 11.5))
                }
                .buttonStyle(.borderless)
                .help(kind == .quota ? "刷新订阅额度" : "刷新设备资源")
            }
            .padding(.horizontal, 14)
            .padding(.top, 12)
            .padding(.bottom, 8)

            Divider()

            UsagePanel {
                Group {
                    if kind == .quota {
                        SidebarQuotaHoverBody(fleet: fleet, profile: profile)
                    } else {
                        SidebarMetricsHoverBody(fleet: fleet, profile: profile)
                    }
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
            }

            Divider()

            HStack {
                Text(footerText(profile: profile, kind: kind))
                    .font(.system(size: 11))
                    .foregroundStyle(.secondary)
                Spacer()
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 7)
        }
        .foregroundStyle(.primary)
        .frame(width: 318)
    }

    private func footerText(profile: ServerProfile, kind: PopoverKind) -> String {
        let updated = kind == .quota ? fleet.quotaUpdatedAtByServer[profile.id] : fleet.metricsUpdatedAtByServer[profile.id]
        let ago = UsageFormatting.relativeUpdateLabel(updated)
        return "\(ago) · 点击刷新 · 拖动图标可排序"
    }

    private func accessibilityText(_ profile: ServerProfile, _ ring: UsageRing) -> String {
        let mode = ring.isMetric ? "" : fleet.showUsedQuota ? " · 已用" : " · 剩余"
        return "\(profile.name) · \(ring.title)\(mode)\n" + ring.readings.map {
            [$0.summary, $0.detail].compactMap { $0 }.joined(separator: " · ")
        }.joined(separator: "\n")
    }
}

private struct SidebarUsageRingDropDelegate: DropDelegate {
    let targetId: String
    let chipWidth: CGFloat
    @Binding var draggingId: String?
    @Binding var dropTargetId: String?
    @Binding var dropAfter: Bool
    let onMove: (String, String, Bool) -> Void

    func dropEntered(info: DropInfo) {
        guard let draggingId, draggingId != targetId else { return }
        dropTargetId = targetId
        dropAfter = info.location.x > chipWidth / 2
    }

    func dropUpdated(info: DropInfo) -> DropProposal? {
        guard let draggingId, draggingId != targetId else { return DropProposal(operation: .move) }
        dropTargetId = targetId
        dropAfter = info.location.x > chipWidth / 2
        return DropProposal(operation: .move)
    }

    func dropExited(info: DropInfo) {
        if dropTargetId == targetId {
            dropTargetId = nil
        }
    }

    func performDrop(info: DropInfo) -> Bool {
        let fromId = draggingId
        let after = info.location.x > chipWidth / 2
        draggingId = nil
        dropTargetId = nil
        if let fromId, fromId != targetId {
            onMove(fromId, targetId, after)
            return true
        }
        return false
    }
}

// MARK: - Sidebar Hover Popover Bodies (Colorful Engine Icons without Ring)

private struct SidebarQuotaHoverBody: View {
    @Bindable var fleet: FleetStore
    let profile: ServerProfile

    var body: some View {
        let quotas = fleet.quotasByServer[profile.id] ?? []
        VStack(alignment: .leading, spacing: 12) {
            if quotas.isEmpty {
                Text("暂无可显示的订阅额度")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            } else {
                ForEach(quotas) { quota in
                    HStack(alignment: .top, spacing: 10) {
                        EngineBrandIcon(agent: quota.agent, size: 20)
                            .frame(width: 22, height: 22)
                            .padding(.top, 1)

                        VStack(alignment: .leading, spacing: 4) {
                            HStack(spacing: 6) {
                                Text(quota.label)
                                    .font(.system(size: 13, weight: .semibold))
                                    .lineLimit(1)
                                Spacer()
                                if let note = quota.plan ?? quota.summary, !note.isEmpty {
                                    Text(note)
                                        .font(.caption2)
                                        .foregroundStyle(.secondary)
                                        .lineLimit(1)
                                }
                            }
                            ForEach(Array((quota.windows ?? []).enumerated()), id: \.offset) { _, w in
                                let usedPct = Int(w.displayPercentUsed.rounded())
                                let shownPct = fleet.showUsedQuota ? usedPct : max(0, 100 - usedPct)
                                HStack(spacing: 6) {
                                    Text(w.label ?? w.short ?? w.name ?? "额度")
                                        .font(.caption)
                                        .lineLimit(1)
                                    Spacer(minLength: 2)
                                    if let reset = UsageRing.resetDescription(for: w) {
                                        Text(reset)
                                            .font(.caption2)
                                            .foregroundStyle(.secondary)
                                            .lineLimit(1)
                                    }
                                    Text("\(shownPct)%")
                                        .font(.caption.monospacedDigit().weight(.medium))
                                        .foregroundStyle(UsageFormatting.usageLevelColor(usedPercent: usedPct))
                                        .frame(width: 36, alignment: .trailing)
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

private struct SidebarMetricsHoverBody: View {
    @Bindable var fleet: FleetStore
    let profile: ServerProfile

    var body: some View {
        if let metrics = fleet.metricsByServer[profile.id] {
            let rings = UsageRing.hostRings(metrics, sidebar: true)
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 6) {
                    Text(metrics.hostname)
                        .font(.caption.weight(.medium))
                        .foregroundStyle(.secondary)
                    Text("·")
                        .foregroundStyle(.tertiary)
                    Text("\(metrics.platform) \(metrics.arch)")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    Spacer()
                }
                ForEach(rings) { ring in
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(spacing: 8) {
                            UsageIcon(ring: ring, size: 18)
                                .frame(width: 20)
                            Text(ring.title)
                                .font(.callout.weight(.medium))
                            Spacer(minLength: 4)
                            if let detail = ring.first.detail {
                                Text(detail)
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                            }
                            Text("\(ring.first.percent)%")
                                .font(.caption.monospacedDigit().weight(.semibold))
                                .foregroundStyle(UsageFormatting.usageLevelColor(usedPercent: ring.first.percent))
                                .frame(width: 36, alignment: .trailing)
                        }
                        UsageProgressBar(percent: ring.first.percent, usedPercent: ring.first.percent, height: 4)
                    }
                }
            }
        } else {
            Text("暂无设备资源数据")
                .font(.caption)
                .foregroundStyle(.secondary)
        }
    }
}

// MARK: - Shared Usage Components (Electron-faithful Progress Bars & Per-Server Resource Footer)

struct UsageIcon: View {
    let ring: UsageRing
    let size: CGFloat

    var body: some View {
        Image(nsImage: UsageRingImage.image([ring]))
            .renderingMode(.template).resizable()
            .frame(width: size, height: size * 22 / 18)
            .accessibilityHidden(true)
    }
}

/// Flush-edge scrollable container so thin overlay scrollbars sit directly against the popover edge.
struct UsagePanel<Content: View>: View {
    var maxHeight: CGFloat = 430
    @ViewBuilder let content: () -> Content

    var body: some View {
        ViewThatFits(in: .vertical) {
            content().fixedSize(horizontal: false, vertical: true)
            ScrollView { content() }
        }
        .frame(maxHeight: maxHeight)
        .fixedSize(horizontal: false, vertical: true)
    }
}

struct UsageModePicker: View {
    @Bindable var fleet: FleetStore

    var body: some View {
        Picker("额度", selection: $fleet.showUsedQuota) {
            Text("剩余").tag(false)
            Text("已用").tag(true)
        }
        .labelsHidden().pickerStyle(.segmented).controlSize(.small).frame(width: 96)
        .help("额度圆环的显示方式，资源圆环始终显示已用率")
    }
}

struct UsageProgressBar: View {
    let percent: Int
    let usedPercent: Int
    var height: CGFloat = 4

    var body: some View {
        let clamped = max(0, min(100, percent))
        let fillFraction: CGFloat = clamped == 0 ? 0 : max(0.02, CGFloat(clamped) / 100.0)
        GeometryReader { geo in
            ZStack(alignment: .leading) {
                Capsule()
                    .fill(Color.primary.opacity(0.10))
                Capsule()
                    .fill(UsageFormatting.barColor(usedPercent: usedPercent))
                    .frame(width: geo.size.width * fillFraction)
            }
        }
        .frame(height: height)
    }
}

/// Electron-faithful subscription quota section inside the MenuBar popover:
/// colorful engine brand icon (NO ring), plan badge, and 2-line rows with progress bars.
struct QuotaAgentProgressSection: View {
    let quota: AgentQuotaDTO
    let showUsed: Bool

    var body: some View {
        let windows = (quota.windows ?? []).filter {
            [$0.percent, $0.usedPercent, $0.remainingPercent].contains { $0?.isFinite == true }
        }
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                EngineBrandIcon(agent: quota.agent, size: 16)
                    .frame(width: 18, height: 18)
                Text(quota.label)
                    .font(.system(size: 12.5, weight: .semibold))
                    .lineLimit(1)
                if let plan = quota.plan ?? quota.summary, !plan.isEmpty {
                    Text(plan)
                        .font(.system(size: 10.5))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
                Spacer(minLength: 2)
                if windows.contains(where: { $0.displayPercentUsed >= 100 }) {
                    Text("已到上限")
                        .font(.system(size: 10, weight: .medium))
                        .foregroundStyle(.red)
                        .padding(.horizontal, 5)
                        .padding(.vertical, 1)
                        .background(Capsule().fill(Color.red.opacity(0.14)))
                }
            }

            ForEach(Array(windows.enumerated()), id: \.offset) { _, w in
                let usedPct = Int(min(100, max(0, w.displayPercentUsed)).rounded())
                let displayPct = showUsed ? usedPct : max(0, 100 - usedPct)
                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                        Text(w.label ?? w.short ?? w.name ?? "额度")
                            .font(.system(size: 11.5))
                            .foregroundStyle(.primary.opacity(0.88))
                            .lineLimit(1)
                        Spacer(minLength: 4)
                        if let reset = UsageRing.resetDescription(for: w) {
                            Text(reset)
                                .font(.system(size: 10.5))
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                        }
                        Text("\(displayPct)%")
                            .font(.system(size: 11.5, weight: .semibold).monospacedDigit())
                            .foregroundStyle(UsageFormatting.usageLevelColor(usedPercent: usedPct))
                            .frame(width: 34, alignment: .trailing)
                    }
                    UsageProgressBar(percent: displayPct, usedPercent: usedPct, height: 4)
                }
            }
        }
    }
}

/// Electron-faithful compact resource footer rendered at the bottom of each server card (`CPU` / `内存` / `磁盘`).
/// Hovering or clicking opens the full resource detail popover (matching Electron `metric-detail.js`).
struct ServerCompactMetricsFooter: View {
    let metrics: SystemMetricsDTO
    var serverName: String? = nil
    var updatedAt: Date? = nil

    @ViewState private var showDetail = false
    @ViewState private var hoveringBar = false
    @ViewState private var hoveringPopover = false
    @ViewState private var hoverTask: Task<Void, Never>? = nil

    var body: some View {
        let rings = UsageRing.hostRings(metrics)
        if !rings.isEmpty {
            Button {
                hoverTask?.cancel()
                showDetail.toggle()
            } label: {
                HStack(spacing: 10) {
                    ForEach(rings) { ring in
                        VStack(alignment: .leading, spacing: 3) {
                            HStack(spacing: 3) {
                                Text(ring.title)
                                    .font(.system(size: 10.5))
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                                Spacer(minLength: 2)
                                Text("\(ring.first.percent)%")
                                    .font(.system(size: 10.5, weight: .semibold).monospacedDigit())
                                    .foregroundStyle(UsageFormatting.usageLevelColor(usedPercent: ring.first.percent))
                            }
                            UsageProgressBar(percent: ring.first.percent, usedPercent: ring.first.percent, height: 3)
                        }
                        .frame(maxWidth: .infinity)
                    }
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 6)
                .background(
                    Color.primary.opacity(hoveringBar || showDetail ? 0.08 : 0.045),
                    in: RoundedRectangle(cornerRadius: 8)
                )
                .contentShape(RoundedRectangle(cornerRadius: 8))
            }
            .buttonStyle(.plain)
            .onHover { inside in
                hoveringBar = inside
                if inside {
                    hoverTask?.cancel()
                    hoverTask = Task { @MainActor in
                        try? await Task.sleep(for: .milliseconds(220))
                        guard !Task.isCancelled, hoveringBar else { return }
                        showDetail = true
                    }
                } else {
                    scheduleHideDetail()
                }
            }
            .popover(isPresented: $showDetail, arrowEdge: .leading) {
                ServerMetricsDetailPopover(
                    metrics: metrics,
                    serverName: serverName,
                    updatedAt: updatedAt
                )
                .onHover { inside in
                    hoveringPopover = inside
                    if inside {
                        hoverTask?.cancel()
                    } else {
                        scheduleHideDetail()
                    }
                }
            }
        }
    }

    private func scheduleHideDetail() {
        hoverTask?.cancel()
        hoverTask = Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(220))
            guard !Task.isCancelled else { return }
            if !hoveringBar && !hoveringPopover {
                showDetail = false
            }
        }
    }
}

/// Full server host & process resource detail popover matching Electron `desktop/src/shell/metric-detail.js`.
struct ServerMetricsDetailPopover: View {
    let metrics: SystemMetricsDTO
    var serverName: String? = nil
    var updatedAt: Date? = nil

    var body: some View {
        let cpuPct = Int(min(100, max(0, metrics.cpu.percent)).rounded())
        let memPct = Int(min(100, max(0, metrics.memory.percent)).rounded())
        let loadText: String? = {
            guard let load = metrics.cpu.loadAvg, load.count == 3, load.allSatisfy(\.isFinite) else { return nil }
            return "负载 " + load.map { String(format: "%.1f", $0) }.joined(separator: " / ")
        }()

        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                Text(serverName ?? metrics.hostname)
                    .font(.system(size: 13, weight: .semibold))
                    .lineLimit(1)
                Spacer(minLength: 4)
                Text(updatedAt.map { UsageFormatting.relativeUpdateLabel($0) } ?? "设备资源")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }

            Divider()

            metricRow(
                label: "CPU",
                percent: metrics.cpu.percent,
                usedPercent: cpuPct,
                leftMeta: "\(metrics.cpu.cores) 核",
                rightMeta: loadText,
                sub: metrics.cpu.model
            )

            metricRow(
                label: "内存",
                percent: metrics.memory.percent,
                usedPercent: memPct,
                leftMeta: "已用 \(fmtBytes(metrics.memory.usedBytes)) / \(fmtBytes(metrics.memory.totalBytes))",
                rightMeta: "可用 \(fmtBytes(metrics.memory.availableBytes))",
                sub: nil
            )

            if let disk = metrics.disk {
                let diskPct = Int(min(100, max(0, disk.percent)).rounded())
                metricRow(
                    label: "磁盘",
                    percent: disk.percent,
                    usedPercent: diskPct,
                    leftMeta: "已用 \(fmtBytes(disk.usedBytes)) / \(fmtBytes(disk.totalBytes))",
                    rightMeta: "可用 \(fmtBytes(disk.availableBytes))",
                    sub: disk.path
                )
            }

            Divider()

            HStack {
                Text("服务进程")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                Spacer()
                Text("RSS \(fmtBytes(metrics.process.rssBytes)) · 堆 \(fmtBytes(metrics.process.heapUsedBytes))")
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(.secondary)
            }
        }
        .padding(12)
        .frame(width: 268)
    }

    private func metricRow(
        label: String,
        percent: Double,
        usedPercent: Int,
        leftMeta: String?,
        rightMeta: String?,
        sub: String?
    ) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text(label)
                    .font(.system(size: 12, weight: .medium))
                Spacer()
                Text(String(format: "%.1f%%", min(100, max(0, percent))))
                    .font(.system(size: 12, weight: .semibold).monospacedDigit())
                    .foregroundStyle(UsageFormatting.usageLevelColor(usedPercent: usedPercent))
            }
            UsageProgressBar(percent: usedPercent, usedPercent: usedPercent, height: 4)
            if leftMeta != nil || rightMeta != nil {
                HStack {
                    Text(leftMeta ?? "")
                    Spacer(minLength: 4)
                    Text(rightMeta ?? "")
                }
                .font(.caption2.monospacedDigit())
                .foregroundStyle(.secondary)
            }
            if let sub, !sub.isEmpty {
                Text(sub)
                    .font(.caption2)
                    .foregroundStyle(.tertiary)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }
        }
    }

    private func fmtBytes(_ bytes: Int64) -> String {
        ByteCountFormatter.string(fromByteCount: bytes, countStyle: .binary)
    }
}

/// Kept for compatibility with any caller wanting a unified detail block.
struct UsageDetailRows: View {
    @Bindable var fleet: FleetStore
    let profile: ServerProfile

    var body: some View {
        let quotas = fleet.quotasByServer[profile.id] ?? []
        VStack(alignment: .leading, spacing: 10) {
            ForEach(quotas) { quota in
                QuotaAgentProgressSection(quota: quota, showUsed: fleet.showUsedQuota)
            }
            if fleet.canMonitor(profile.id), let metrics = fleet.metricsByServer[profile.id] {
                ServerCompactMetricsFooter(metrics: metrics)
            }
        }
        .font(.callout)
    }
}

enum UsageFormatting {
    static func usageLevelColor(usedPercent: Int) -> Color {
        if usedPercent >= 90 { return .red }
        if usedPercent >= 75 { return .orange }
        return .primary
    }

    static func barColor(usedPercent: Int) -> Color {
        if usedPercent >= 90 { return .red }
        if usedPercent >= 75 { return .orange }
        return SidebarPalette.text
    }

    static func relativeUpdateLabel(_ date: Date?) -> String {
        guard let date else { return "等待更新" }
        let sec = max(0, Int(Date().timeIntervalSince(date)))
        if sec < 45 { return "刚刚更新" }
        if sec < 3600 { return "\(sec / 60) 分钟前更新" }
        return "\(sec / 3600) 小时前更新"
    }
}
