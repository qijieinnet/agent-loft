import LoftKit
import SwiftUI

/// The service supplies available scopes. Keep order and emphasis in sync with web/views/interaction.js.
struct ApprovalAction: Identifiable, Equatable {
    enum Style { case primary, secondary, danger }
    let id: String
    let title: String
    let style: Style
    let hint: String?

    init(_ decision: String, _ title: String, _ style: Style = .secondary, hint: String? = nil) {
        self.id = decision
        self.title = title
        self.style = style
        self.hint = hint
    }

    static func actions(for items: [InteractionRecord], isAdmin: Bool) -> [Self] {
        guard let first = items.first, first.spec.kind == "approval", first.settled == nil else { return [] }
        let batch = items.count > 1
        guard !batch || items.allSatisfy({ $0.isBatchableApproval && $0.convKey == first.convKey }) else { return [] }
        let spec = first.spec
        let session = items.allSatisfy { $0.spec.allowSession == true }
        let task = items.allSatisfy { $0.spec.allowTask == true }
        let tool = spec.toolKey?.isEmpty == false && items.allSatisfy {
            $0.spec.allowToolSession == true && $0.spec.toolKey == spec.toolKey
        }
        let name = spec.toolLabel ?? spec.toolKey ?? ""
        let scoped = spec.scopedToolTask == true && (tool || task)
        var result: [Self] = []
        if session { result.append(Self("allow-session", "本会话全部允许", .primary)) }
        if tool {
            result.append(Self("allow-tool-session", scoped ? "本会话允许「\(name)」" : "本会话允许此类",
                               scoped ? .primary : .secondary, hint: "仅本会话放行「\(name)」同类操作"))
        }
        let once = Self("allow-once", batch ? "全部允许一次 (\(items.count))" : spec.allowLabel ?? "允许一次",
                        session || scoped ? .secondary : .primary)
        if !scoped { result.append(once) }
        if task {
            let named = scoped && !name.isEmpty
            result.append(Self("allow-task", named ? "本次任务允许「\(name)」" : "本次任务全部允许",
                               scoped ? .primary : .secondary,
                               hint: named ? "仅放行当前任务的「\(name)」操作，任务结束即失效" : "仅放行当前任务的常规操作，任务结束即失效"))
        }
        if scoped { result.append(once) }
        if items.allSatisfy({ $0.spec.allowActorSession == true }) {
            result.append(Self("allow-actor-session", "我的本会话全部允许", hint: "仅放行你在此 Bot 当前会话中发起的常规操作"))
        }
        if !batch, let label = spec.alwaysLabel, !label.isEmpty, spec.alwaysGlobal != true || isAdmin {
            result.append(Self("allow-always", label))
        }
        result.append(Self("deny", batch ? "全部拒绝" : spec.denyLabel ?? "拒绝", spec.denyLabel == nil ? .danger : .secondary))
        return result
    }
}

enum ApprovalPalette {
    static let danger = Color(red: 217/255, green: 63/255, blue: 63/255)
    static let ok = Color(red: 26/255, green: 157/255, blue: 85/255)
    static func background(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color(red: 58/255, green: 47/255, blue: 26/255)
                        : Color(red: 1, green: 247/255, blue: 230/255)
    }
    static func border(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color(red: 138/255, green: 106/255, blue: 42/255)
                        : Color(red: 245/255, green: 194/255, blue: 107/255)
    }
}

struct ApprovalCard: View {
    let items: [InteractionRecord]
    let owner: String?
    let isAdmin: Bool
    var trayLimit: CGFloat? = nil
    let decide: ([String], String) async -> Void

    @Environment(\.colorScheme) private var scheme
    @ViewState private var submitting = Set<String>()

    var body: some View {
        if let first = items.first {
            let batch = items.count > 1
            let spec = first.spec
            let actions = ApprovalAction.actions(for: items, isAdmin: isAdmin)
            VStack(alignment: .leading, spacing: 10) {
                HStack(alignment: .top, spacing: 6) {
                    Text(spec.allowLabel == nil ? "⚠️" : "📋")
                        .accessibilityHidden(true)
                    let prefix = owner.map { "\($0) · " } ?? ""
                    Text(verbatim: batch ? "\(prefix)\(items.count) 项待授权" : spec.title)
                        .fontWeight(.semibold).fixedSize(horizontal: false, vertical: true)
                        .textSelection(.enabled)
                    if !batch, spec.highRisk == true, let risk = spec.riskLabel, !risk.isEmpty {
                        Text(verbatim: risk)
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(ApprovalPalette.danger)
                            .padding(.horizontal, 7).padding(.vertical, 2)
                            .background(ApprovalPalette.danger.opacity(0.08), in: Capsule())
                            .background(ChatColor.background, in: Capsule())
                            .overlay(Capsule().strokeBorder(ApprovalPalette.danger.opacity(0.4)))
                            .fixedSize()
                    }
                }
                .font(.system(size: 15))
                .frame(minHeight: 24, alignment: .leading)
                if batch {
                    VStack(spacing: 6) {
                        ForEach(items) { item in
                            ApprovalRow(item: item, busy: submitting.contains(item.id), trayLimit: trayLimit) { decision in
                                submit([item.id], decision)
                            }
                        }
                    }
                } else if let detail = spec.detail, !detail.isEmpty {
                    ApprovalDetail(text: detail, batch: false, trayLimit: trayLimit)
                }
                actionBar(actions, scoped: spec.scopedToolTask == true)
                    .disabled(!submitting.isEmpty)
            }
            .foregroundStyle(SidebarPalette.text)
            .padding(.horizontal, trayLimit == nil ? 15 : 14)
            .padding(.top, trayLimit == nil ? 13 : 0)
            .padding(.bottom, trayLimit == nil ? 13 : 14)
            .background {
                if trayLimit == nil {
                    RoundedRectangle(cornerRadius: 14).fill(ApprovalPalette.background(scheme))
                        .overlay(RoundedRectangle(cornerRadius: 14).strokeBorder(ApprovalPalette.border(scheme)))
                }
            }
        }
    }

    @ViewBuilder private func actionBar(_ actions: [ApprovalAction], scoped: Bool) -> some View {
        let flow = AttachmentFlow(right: false, spacing: trayLimit == nil ? 8 : 6) {
            ForEach(actions) { action in actionButton(action) }
        }
        if scoped, actions.count == 3, let first = actions.first, first.style == .primary, first.id != "allow-once" {
            ViewThatFits(in: .horizontal) {
                flow.frame(minWidth: 451)
                VStack(spacing: 8) {
                    actionButton(first, stretch: true)
                    HStack(spacing: 8) {
                        ForEach(actions.dropFirst()) { action in actionButton(action, stretch: true) }
                    }
                }
            }
        } else {
            flow
        }
    }

    private func actionButton(_ action: ApprovalAction, stretch: Bool = false) -> some View {
        Button {
            submit(items.map(\.id), action.id)
        } label: {
            Text(verbatim: action.title).font(.system(size: trayLimit == nil ? 14 : 13))
                .multilineTextAlignment(.center)
                .padding(.horizontal, trayLimit == nil ? 15 : 11)
                .padding(.vertical, trayLimit == nil ? 9 : 7)
                .frame(maxWidth: stretch ? .infinity : nil, minHeight: stretch ? 44 : (trayLimit == nil ? 40 : 36))
        }
        .buttonStyle(ApprovalButtonStyle(style: action.style))
        .help(action.hint ?? action.title)
    }

    private func submit(_ ids: [String], _ decision: String) {
        guard submitting.isDisjoint(with: ids) else { return }
        submitting.formUnion(ids)
        Task {
            defer { submitting.subtract(ids) }
            await decide(ids, decision)
        }
    }
}

private struct ApprovalDetail: View {
    let text: String
    let batch: Bool
    let trayLimit: CGFloat?

    private var detail: some View {
        MarkdownBlocksView(text: text, approvalFontSize: batch ? 13 : 14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .fixedSize(horizontal: false, vertical: true)
    }

    var body: some View {
        ViewThatFits(in: .vertical) {
            detail
            ScrollView { detail }.loftScrollbars()
        }
        .frame(maxHeight: trayLimit ?? (batch ? 240 : 340))
        .fixedSize(horizontal: false, vertical: true)
    }
}

private struct ApprovalButtonStyle: ButtonStyle {
    let style: ApprovalAction.Style
    var mini = false
    @Environment(\.isEnabled) private var enabled
    @ViewState private var hovered = false

    func makeBody(configuration: Configuration) -> some View {
        let primary = style == .primary
        let active = enabled && (hovered || configuration.isPressed)
        let accent = style == .danger ? ApprovalPalette.danger : ApprovalPalette.ok
        let ink = mini ? (active ? accent : SidebarPalette.soft) : (style == .danger ? accent : SidebarPalette.text)
        let shape = RoundedRectangle(cornerRadius: mini ? 7 : 10)
        configuration.label
            .foregroundStyle(primary ? ChatColor.background : ink)
            .background(active && !primary ? (mini ? accent.opacity(0.10) : SidebarPalette.hover) : .clear, in: shape)
            .background(primary ? SidebarPalette.text : ChatColor.background, in: shape)
            .overlay {
                shape.strokeBorder(primary ? SidebarPalette.text : (mini && active ? accent.opacity(0.55) : SidebarPalette.border))
                    .allowsHitTesting(false)
            }
            .contentShape(shape)
            .opacity(!enabled ? 0.45 : configuration.isPressed ? 0.68 : primary && active ? 0.85 : 1)
            .onHover { hovered = $0 }
    }
}

private struct ApprovalRow: View {
    let item: InteractionRecord
    let busy: Bool
    let trayLimit: CGFloat?
    let decide: (String) -> Void
    @Environment(\.colorScheme) private var scheme
    @ViewState private var expanded = false

    var body: some View {
        let title = item.spec.title
        let clean = title.hasPrefix("需要授权：") ? String(title.dropFirst("需要授权：".count)) : title
        VStack(spacing: 0) {
            HStack(spacing: 6) {
                Button { expanded.toggle() } label: {
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Image(systemName: "chevron.right")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(SidebarPalette.soft)
                            .rotationEffect(.degrees(expanded ? 90 : 0))
                        Text(verbatim: clean).font(.system(size: 13.5, weight: .medium))
                            .lineLimit(expanded ? nil : 2).multilineTextAlignment(.leading)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.vertical, 2).contentShape(Rectangle())
                }
                .buttonStyle(.plain).help(expanded ? "收起详情" : "展开详情")
                .frame(maxWidth: .infinity, alignment: .leading)
                HStack(spacing: 4) {
                    operation("checkmark", "仅允许「\(clean)」一次", "allow-once")
                    operation("xmark", "仅拒绝「\(clean)」", "deny")
                }.fixedSize().disabled(busy)
            }
            .padding(.leading, 10).padding(.trailing, 8).padding(.vertical, 6)
            if expanded, let detail = item.spec.detail {
                Divider()
                ApprovalDetail(text: detail, batch: true, trayLimit: trayLimit)
                    .padding(10).background(ChatColor.soft.opacity(0.55))
            }
        }
        .background(ChatColor.background.opacity(0.78))
        .clipShape(RoundedRectangle(cornerRadius: 10))
        .overlay {
            RoundedRectangle(cornerRadius: 10).strokeBorder(ApprovalPalette.border(scheme).opacity(0.55))
                .allowsHitTesting(false)
        }
    }

    private func operation(_ symbol: String, _ label: String, _ decision: String) -> some View {
        Button { decide(decision) } label: {
            Image(systemName: symbol).font(.system(size: 13, weight: .medium))
                .frame(width: 28, height: 28)
                .contentShape(Rectangle())
        }
        .buttonStyle(ApprovalButtonStyle(style: decision == "deny" ? .danger : .secondary, mini: true))
        .accessibilityLabel(label).help(label)
    }
}
