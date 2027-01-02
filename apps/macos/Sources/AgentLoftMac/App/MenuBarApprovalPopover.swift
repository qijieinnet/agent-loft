import AppKit
import LoftKit
import SwiftUI

/// Decides when the macOS menu bar approval popover should auto-present without nagging.
struct MenuBarApprovalPolicy: Equatable {
    private(set) var knownIds: Set<String> = []
    private(set) var dismissedIds: Set<String> = []

    /// Reconciles live pending approval IDs across all servers.
    /// Returns `true` only when a newly arrived approval appears while the main workspace window is not in the foreground.
    mutating func reconcile(
        liveIds: Set<String>,
        appActive: Bool,
        hasVisibleMainWindow: Bool
    ) -> Bool {
        knownIds.formIntersection(liveIds)
        dismissedIds.formIntersection(liveIds)

        let newlyArrived = liveIds.subtracting(knownIds)
        knownIds.formUnion(liveIds)

        guard !newlyArrived.isEmpty else { return false }
        let mainInForeground = appActive && hasVisibleMainWindow
        guard !mainInForeground else { return false }

        return !newlyArrived.subtracting(dismissedIds).isEmpty
    }

    mutating func dismiss(liveIds: Set<String>) {
        dismissedIds.formUnion(liveIds)
    }
}

/// Compact floating approval popover anchored under the macOS menu bar.
/// Reuses `ApprovalSource` & `ApprovalCard` so scopes, batch controls, and high-risk badges match Web and main window.
struct MenuBarApprovalPopoverView: View {
    @Bindable var fleet: FleetStore
    let onOpenSource: (ApprovalSource) -> Void
    let onOpenMainWindow: () -> Void
    let onDismiss: () -> Void
    var onPreferredHeightChange: (() -> Void)? = nil

    @Environment(\.colorScheme) private var scheme

    private var entries: [ApprovalSource] {
        ApprovalSource.pending(in: fleet, includeAllServers: true)
    }

    private var totalCount: Int {
        entries.reduce(0) { $0 + $1.items.count }
    }

    private var signature: [String] {
        entries.map { "\($0.id):\($0.items.count)" }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            header
            Divider()

            if entries.isEmpty {
                HStack(spacing: 8) {
                    Image(systemName: "checkmark.circle.fill")
                        .foregroundStyle(ApprovalPalette.ok)
                    Text("所有待授权请求已处理")
                        .font(.callout)
                        .foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 24)
            } else {
                UsagePanel(maxHeight: 460) {
                    VStack(spacing: 0) {
                        ForEach(entries) { entry in
                            let server = entry.tab.serverProfileId
                            if entry.id != entries.first?.id { Divider() }
                            sourceRow(entry)
                            ApprovalCard(
                                items: entry.items,
                                owner: nil,
                                isAdmin: fleet.currentUserByServer[server]?.role == "admin",
                                trayLimit: 200
                            ) { ids, decision in
                                await fleet.submitApproval(serverProfileId: server, ids: ids, decision: decision)
                            }
                        }
                    }
                }
            }
        }
        .frame(width: 392)
        .foregroundStyle(SidebarPalette.text)
        .onExitCommand { onDismiss() }
        .onChange(of: signature, initial: true) { _, _ in
            onPreferredHeightChange?()
        }
    }

    private var header: some View {
        HStack(spacing: 8) {
            Image(systemName: "shield.lefthalf.filled")
                .font(.system(size: 14, weight: .semibold))
                .foregroundStyle(ApprovalPalette.border(scheme))
            Text("待授权")
                .font(.system(size: 13.5, weight: .semibold))
            if totalCount > 0 {
                Text("\(totalCount)")
                    .font(.system(size: 11.5, weight: .semibold).monospacedDigit())
                    .padding(.horizontal, 6)
                    .frame(minWidth: 20, minHeight: 19)
                    .background(ApprovalPalette.border(scheme).opacity(0.35), in: Capsule())
            }
            Spacer(minLength: 4)
            Button {
                onOpenMainWindow()
            } label: {
                Image(systemName: "macwindow")
                    .font(.system(size: 12.5))
                    .frame(width: 24, height: 24)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .foregroundStyle(.secondary)
            .help("打开 Agent Loft 主窗口")

            Button {
                onDismiss()
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 11.5, weight: .semibold))
                    .frame(width: 24, height: 24)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .foregroundStyle(.secondary)
            .help("收起（可随时点菜单栏铃铛重开）")
        }
        .padding(.horizontal, 13)
        .padding(.vertical, 9)
        .background(ApprovalPalette.background(scheme).opacity(0.85))
    }

    private func sourceRow(_ entry: ApprovalSource) -> some View {
        Button {
            onOpenSource(entry)
        } label: {
            HStack(spacing: 6) {
                Image(systemName: "bubble.left")
                    .font(.system(size: 11.5))
                Text(verbatim: entry.title)
                    .font(.system(size: 12.5, weight: .medium))
                    .lineLimit(1)
                    .truncationMode(.middle)
                Spacer(minLength: 4)
                Image(systemName: "arrow.up.right")
                    .font(.system(size: 10.5, weight: .semibold))
                    .foregroundStyle(.tertiary)
            }
            .foregroundStyle(SidebarPalette.soft)
            .padding(.horizontal, 14)
            .padding(.top, 9)
            .padding(.bottom, 5)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help("在主窗口中打开「\(entry.title)」")
    }
}
