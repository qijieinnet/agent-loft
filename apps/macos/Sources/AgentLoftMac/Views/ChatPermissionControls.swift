import AppKit
import LoftKit
import SwiftUI

/// Web-faithful permission level & plan mode rules matching `web/lib/permission.js` and `web/views/topbar.js`.
enum ChatPermissionRule {
    static let order = ["ask", "edit", "auto", "full"]

    static func label(for level: String?) -> String {
        switch level {
        case "ask": return "逐次询问"
        case "edit": return "自动改文件"
        case "auto": return "自动判断"
        case "full": return "完全允许"
        default: return "默认"
        }
    }

    static func description(agent: String, level: String) -> String {
        if agent == "trae" && level == "ask" {
            return "使用只读沙箱，TRAE 请求写入等权限时在 Loft 确认"
        }
        if agent == "omp" && (level == "ask" || level == "edit") {
            return "执行命令等高风险工具在 Loft 弹卡确认，文件读写按 OMP 默认规则处理"
        }
        if agent == "agy" {
            switch level {
            case "ask": return "按 AGY 本机规则询问。已放行的文件操作和命令可直接执行"
            case "edit": return "使用 AGY 的自动改文件模式，其余操作按本机规则处理"
            case "auto": return "使用 AGY 的自动判断模式，需要确认的操作仍会询问"
            case "full": return "自动同意 AGY 发来的工具审批，沙箱和本机拒绝规则仍生效"
            default: break
            }
        }
        switch level {
        case "ask": return "改文件、跑命令都先问你"
        case "edit": return "工作目录内改文件不再询问，其余照常问"
        case "auto": return "Claude 逐个判断安不安全，安全的直接做，拿不准再问你"
        case "full": return "不再询问，可以跑任意命令、改任意文件"
        default: return ""
        }
    }

    /// Only Claude and Antigravity support `auto` ("自动判断").
    static func engineSupports(agent: String, level: String) -> Bool {
        level != "auto" || agent == "claude" || agent == "agy"
    }

    static func permissionsUpTo(max: String, agent: String) -> [String] {
        guard let maxIndex = order.firstIndex(of: max) else {
            return order.filter { engineSupports(agent: agent, level: $0) }
        }
        return order[...maxIndex].filter { engineSupports(agent: agent, level: $0) }
    }

    /// Matches Web `topbar.js:724`: hidden when only `ask` is allowed and plan mode is off.
    static func isVisible(max: String, current: String?, plan: Bool) -> Bool {
        !(max == "ask" && (current == nil || current == "ask") && !plan)
    }

    static func fullWarning(agent: String) -> (title: String, message: String) {
        if agent == "agy" {
            return (
                "切换为「完全允许」？",
                "自动同意 AGY 发来的工具审批，沙箱和本机拒绝规则仍生效。\n\n此会话仍会显示问答卡。配置为调用前询问的 MCP 会跳过加载。"
            )
        }
        return (
            "切换为「完全允许」？",
            "agent 的操作不再询问：可以跑任意命令、改写或删除这台机器上的任意文件。\n\n只在你信任当前任务时使用。提问和标了「调用前询问」的 MCP 仍会询问。"
        )
    }

    /// Matches Web `fmtTokens`: 84321 -> "84k", 1234567 -> "1.2M".
    static func formatTokens(_ count: Int) -> String {
        if count >= 1_000_000 {
            let m = Double(count) / 1_000_000.0
            return count >= 10_000_000 ? String(format: "%.0fM", m) : String(format: "%.1fM", m)
        }
        if count >= 1_000 {
            return "\(Int((Double(count) / 1_000.0).rounded()))k"
        }
        return "\(count)"
    }
}

/// Web-faithful shield permission & plan mode button placed next to `+` in direct/session composers.
struct ComposerPermissionButton: View {
    let conversation: ConversationSummary
    @Bindable var fleet: FleetStore

    @ViewState private var hovered = false
    @ViewState private var showPicker = false
    @ViewState private var showLockedNotice = false
    @ViewState private var pendingFullConfirm = false

    private var maxLevel: String {
        if let max = conversation.permissionMax, !max.isEmpty { return max }
        return fleet.currentUserByServer[conversation.serverProfileId]?.role == "admin" ? "full" : "edit"
    }

    private var currentLevel: String {
        if let perm = conversation.permission, !perm.isEmpty { return perm }
        return "ask"
    }

    private var planEnabled: Bool { conversation.plan }
    private var locked: Bool { conversation.taskId != nil }

    private var shieldColor: Color {
        switch currentLevel {
        case "ask": return Color(nsColor: .systemGreen)
        case "full": return Color(nsColor: .systemRed)
        case "auto": return SidebarPalette.text
        default: return SidebarPalette.soft
        }
    }

    private var tooltipText: String {
        let base = "权限：\(ChatPermissionRule.label(for: currentLevel))\(planEnabled ? "，计划模式已开启" : "")"
        return locked ? "\(base)。定时任务的权限在任务设置里改" : base
    }

    var body: some View {
        if ChatPermissionRule.isVisible(max: maxLevel, current: conversation.permission, plan: planEnabled) {
            Button {
                if locked {
                    showLockedNotice.toggle()
                } else {
                    showPicker.toggle()
                }
            } label: {
                ZStack(alignment: .bottomTrailing) {
                    Image(systemName: "shield")
                        .font(.system(size: 15, weight: .regular))
                        .foregroundStyle(shieldColor)
                    if planEnabled {
                        ZStack {
                            Circle()
                                .fill(ChatColor.input)
                                .frame(width: 12, height: 12)
                            Image(systemName: "list.clipboard")
                                .font(.system(size: 7.5, weight: .semibold))
                                .foregroundStyle(SidebarPalette.text)
                        }
                        .offset(x: 4, y: 3)
                    }
                }
                .frame(width: 32, height: 32)
                .background(
                    (hovered || showPicker || planEnabled) ? SidebarPalette.hover : Color.clear,
                    in: Circle()
                )
                .contentShape(Circle())
            }
            .buttonStyle(.plain)
            .onHover { hovered = $0 }
            .help(tooltipText)
            .accessibilityLabel(tooltipText)
            .popover(isPresented: $showLockedNotice, arrowEdge: .top) {
                Text("这是定时任务的专用对话，权限在任务设置里改")
                    .font(.system(size: 12.5))
                    .foregroundStyle(SidebarPalette.text)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 9)
            }
            .popover(isPresented: $showPicker, arrowEdge: .top) {
                PermissionPickerPopover(
                    agent: conversation.agent,
                    current: currentLevel,
                    maxLevel: maxLevel,
                    plan: planEnabled,
                    onSelectLevel: { level in
                        showPicker = false
                        guard level != currentLevel else { return }
                        if level == "full" {
                            pendingFullConfirm = true
                        } else {
                            Task {
                                await fleet.setConversationPermission(
                                    serverProfileId: conversation.serverProfileId,
                                    convKey: conversation.key,
                                    level: level
                                )
                            }
                        }
                    },
                    onTogglePlan: { next in
                        showPicker = false
                        Task {
                            await fleet.setConversationPlan(
                                serverProfileId: conversation.serverProfileId,
                                convKey: conversation.key,
                                enabled: next
                            )
                        }
                    }
                )
            }
            .alert(
                ChatPermissionRule.fullWarning(agent: conversation.agent).title,
                isPresented: $pendingFullConfirm
            ) {
                Button("取消", role: .cancel) {}
                Button("完全允许", role: .destructive) {
                    Task {
                        await fleet.setConversationPermission(
                            serverProfileId: conversation.serverProfileId,
                            convKey: conversation.key,
                            level: "full"
                        )
                    }
                }
            } message: {
                Text(ChatPermissionRule.fullWarning(agent: conversation.agent).message)
            }
        }
    }
}

private struct PermissionPickerPopover: View {
    let agent: String
    let current: String
    let maxLevel: String
    let plan: Bool
    let onSelectLevel: (String) -> Void
    let onTogglePlan: (Bool) -> Void

    @ViewState private var hoveredRow: String? = nil

    var body: some View {
        let levels = ChatPermissionRule.permissionsUpTo(max: maxLevel, agent: agent)
        VStack(alignment: .leading, spacing: 2) {
            Text("权限")
                .font(.system(size: 11.5, weight: .medium))
                .foregroundStyle(SidebarPalette.faint)
                .padding(.horizontal, 10)
                .padding(.top, 4)
                .padding(.bottom, 2)

            ForEach(levels, id: \.self) { level in
                let selected = level == current
                Button {
                    onSelectLevel(level)
                } label: {
                    HStack(alignment: .center, spacing: 10) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(ChatPermissionRule.label(for: level))
                                .font(.system(size: 13, weight: selected ? .semibold : .medium))
                                .foregroundStyle(level == "full" ? Color(nsColor: .systemRed) : SidebarPalette.text)
                            Text(ChatPermissionRule.description(agent: agent, level: level))
                                .font(.system(size: 11.5))
                                .foregroundStyle(SidebarPalette.soft)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        Spacer(minLength: 8)
                        if selected {
                            Image(systemName: "checkmark")
                                .font(.system(size: 12, weight: .semibold))
                                .foregroundStyle(SidebarPalette.text)
                        }
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 7)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(
                        RoundedRectangle(cornerRadius: 8)
                            .fill((hoveredRow == level || selected) ? SidebarPalette.hover : Color.clear)
                    )
                    .contentShape(RoundedRectangle(cornerRadius: 8))
                }
                .buttonStyle(.plain)
                .onHover { hoveredRow = $0 ? level : (hoveredRow == level ? nil : hoveredRow) }
            }

            Divider()
                .padding(.vertical, 4)

            Button {
                onTogglePlan(!plan)
            } label: {
                HStack(alignment: .center, spacing: 10) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("计划模式")
                            .font(.system(size: 13, weight: .medium))
                            .foregroundStyle(SidebarPalette.text)
                        Text("先只读、出方案，你批准了再按上面的权限动手")
                            .font(.system(size: 11.5))
                            .foregroundStyle(SidebarPalette.soft)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    Spacer(minLength: 8)
                    ZStack(alignment: plan ? .trailing : .leading) {
                        Capsule()
                            .fill(plan ? SidebarPalette.text : SidebarPalette.border)
                            .frame(width: 30, height: 17)
                        Circle()
                            .fill(plan ? ChatColor.background : Color.white)
                            .frame(width: 13, height: 13)
                            .padding(2)
                    }
                    .animation(.easeOut(duration: 0.14), value: plan)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(
                    RoundedRectangle(cornerRadius: 8)
                        .fill(hoveredRow == "plan" ? SidebarPalette.hover : Color.clear)
                )
                .contentShape(RoundedRectangle(cornerRadius: 8))
            }
            .buttonStyle(.plain)
            .onHover { hoveredRow = $0 ? "plan" : (hoveredRow == "plan" ? nil : hoveredRow) }
        }
        .padding(6)
        .frame(width: 288)
    }
}

/// Web-faithful context window circular ring placed immediately before the model button in direct chats.
struct ComposerContextRing: View {
    let context: ContextUsageDTO
    @ViewState private var hovered = false

    private var clampedPercent: Double {
        max(0, min(100, context.percent))
    }

    private var barColor: Color {
        if clampedPercent >= 90 { return Color(nsColor: .systemRed) }
        if clampedPercent >= 75 { return Color(red: 0.96, green: 0.62, blue: 0.0) }
        return SidebarPalette.faint
    }

    private var roundedPercent: Int { Int(clampedPercent.rounded()) }

    private var summaryText: String {
        "上下文窗口：\(roundedPercent)% 已用（剩余 \(max(0, 100 - roundedPercent))%），已用 \(ChatPermissionRule.formatTokens(context.used)) tokens，共 \(ChatPermissionRule.formatTokens(context.window))"
    }

    var body: some View {
        ZStack {
            Circle()
                .stroke(SidebarPalette.faint.opacity(0.28), lineWidth: 2.2)
            Circle()
                .trim(from: 0, to: CGFloat(clampedPercent / 100.0))
                .stroke(barColor, style: StrokeStyle(lineWidth: 2.2, lineCap: .round))
                .rotationEffect(.degrees(-90))
        }
        .frame(width: 13, height: 13)
        .offset(y: 0.5)
        .frame(width: 22, height: 30)
        .contentShape(Rectangle())
        .onHover { hovered = $0 }
        .help(summaryText)
        .accessibilityLabel("上下文已用 \(roundedPercent)%")
        .popover(isPresented: $hovered, arrowEdge: .top) {
            VStack(spacing: 3) {
                Text("上下文窗口")
                    .font(.system(size: 12))
                    .foregroundStyle(SidebarPalette.faint)
                Text("\(roundedPercent)% 已用（剩余 \(max(0, 100 - roundedPercent))%）")
                    .font(.system(size: 12.5, weight: .medium))
                    .foregroundStyle(SidebarPalette.text)
                Text("已用 \(ChatPermissionRule.formatTokens(context.used)) tokens，共 \(ChatPermissionRule.formatTokens(context.window))")
                    .font(.system(size: 12))
                    .foregroundStyle(SidebarPalette.soft)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
        }
    }
}
