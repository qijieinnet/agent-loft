import LoftKit
import SwiftUI

struct SidebarUsageStrip: View {
    @Bindable var fleet: FleetStore
    @ViewState private var showingDetails = false
    @ViewState private var hovered: String? = nil

    var body: some View {
        let profile = fleet.usageProfile
        let rings = fleet.compactUsage
        Group {
            if let profile, !rings.isEmpty {
                VStack(spacing: 0) {
                    Divider()
                    HStack(spacing: rings.count > 6 ? 2 : 6) {
                        ForEach(rings) { ring in
                            if ring.isMetric && ring.id == rings.first(where: \.isMetric)?.id && rings.first?.isMetric == false {
                                Divider().frame(height: 16).padding(.horizontal, 2)
                            }
                            Button { showingDetails.toggle() } label: {
                                UsageIcon(ring: ring, size: 22)
                                    .frame(width: 28, height: 32)
                                    .background(hovered == ring.id ? SidebarPalette.hover : .clear, in: RoundedRectangle(cornerRadius: 7))
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .onHover { hovered = $0 ? ring.id : nil }
                            .help(tooltip(profile, ring))
                            .accessibilityLabel(tooltip(profile, ring))
                        }
                    }
                    .foregroundStyle(SidebarPalette.text)
                    .padding(.vertical, 6)
                    .frame(maxWidth: .infinity)
                    .popover(isPresented: $showingDetails, arrowEdge: .top) {
                        VStack(spacing: 12) {
                            HStack {
                                Text(profile.name).font(.headline).lineLimit(1)
                                Spacer()
                                UsageModePicker(fleet: fleet)
                                Button {
                                    Task {
                                        await fleet.refreshMetrics(for: profile.id)
                                        await fleet.refreshQuota(for: profile.id)
                                    }
                                } label: { Image(systemName: "arrow.clockwise") }
                                .buttonStyle(.borderless).help("刷新额度和资源占用")
                            }
                            UsagePanel { UsageDetailRows(fleet: fleet, profile: profile) }
                        }
                        .foregroundStyle(.primary)
                        .padding(16).frame(width: 330)
                    }
                }
            }
        }
    }

    private func tooltip(_ profile: ServerProfile, _ ring: UsageRing) -> String {
        let mode = ring.isMetric ? "" : fleet.showUsedQuota ? " · 已用" : " · 剩余"
        return "\(profile.name) · \(ring.title)\(mode)\n" + ring.readings.map {
            [$0.summary, $0.detail].compactMap { $0 }.joined(separator: " · ")
        }.joined(separator: "\n")
    }
}

private struct UsageIcon: View {
    let ring: UsageRing
    let size: CGFloat

    var body: some View {
        Image(nsImage: UsageRingImage.image([ring]))
            .renderingMode(.template).resizable()
            .frame(width: size, height: size * 22 / 18)
            .accessibilityHidden(true)
    }
}

/// Let a small panel fit its contents without allowing a long list to push the actions off screen.
struct UsagePanel<Content: View>: View {
    @ViewBuilder let content: () -> Content

    var body: some View {
        ViewThatFits(in: .vertical) {
            content().fixedSize(horizontal: false, vertical: true)
            ScrollView { content() }
        }
        .frame(maxHeight: 410)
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

struct UsageDetailRows: View {
    @Bindable var fleet: FleetStore
    let profile: ServerProfile

    var body: some View {
        let rings = fleet.usageRings(for: profile.id)
        let quotas = rings.filter { !$0.isMetric }
        let metrics = rings.filter(\.isMetric)
        VStack(alignment: .leading, spacing: 10) {
            ForEach(quotas) { ring in
                HStack(spacing: 10) {
                    UsageIcon(ring: ring, size: 26)
                    VStack(alignment: .leading, spacing: 3) {
                        HStack {
                            Text(ring.title).fontWeight(.medium).lineLimit(1)
                            Spacer()
                            if let quota = fleet.quotasByServer[profile.id]?.first(where: { $0.agent == ring.mark }),
                               let note = quota.summary ?? quota.plan {
                                Text(note).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                            }
                        }
                        ForEach(Array(ring.readings.enumerated()), id: \.offset) { _, reading in
                            HStack(spacing: 6) {
                                Text(reading.label).lineLimit(1)
                                Spacer(minLength: 2)
                                if let reset = reading.detail {
                                    Text(reset).lineLimit(1).font(.caption2).foregroundStyle(.secondary)
                                }
                                Text("\(reading.percent)%").monospacedDigit().fontWeight(.medium)
                                    .frame(width: 36, alignment: .trailing)
                            }.font(.caption)
                        }
                    }
                }
                .help(ring.help)
            }
            if !metrics.isEmpty {
                if !quotas.isEmpty { Divider() }
                ForEach(metrics) { ring in
                    HStack(spacing: 10) {
                        UsageIcon(ring: ring, size: 20).frame(width: 26)
                        Text(ring.title)
                        Spacer(minLength: 2)
                        if let detail = ring.first.detail {
                            Text(detail).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                        }
                        Text("\(ring.first.percent)%").monospacedDigit().fontWeight(.medium)
                            .frame(width: 36, alignment: .trailing)
                    }
                    .help(ring.help)
                }
            }
        }
        .font(.callout)
    }
}
