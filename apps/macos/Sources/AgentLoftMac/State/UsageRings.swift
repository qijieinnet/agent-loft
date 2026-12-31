import Foundation
import LoftKit

/// Both surfaces use the same percentages. Quotas default to remaining, host resources
/// always show consumption. Missing readings never turn into an apparently full allowance.
struct UsageRing: Identifiable, Equatable, Sendable {
    struct Reading: Equatable, Sendable {
        let label: String
        let percent: Int
        let detail: String?

        var summary: String { "\(label) \(percent)%" }
    }

    let id: String
    let mark: String
    let title: String
    let first: Reading
    let second: Reading?
    var isMetric: Bool { id.hasPrefix("host:") }
    var readings: [Reading] { [first, second].compactMap { $0 } }

    var help: String {
        ([title] + readings.map { [$0.summary, $0.detail].compactMap { $0 }.joined(separator: " · ") })
            .joined(separator: "\n")
    }

    static func quotaRings(_ quotas: [AgentQuotaDTO], used: Bool) -> [Self] {
        var result: [Self] = []
        for quota in quotas {
            let windows = (quota.windows ?? []).filter {
                [$0.percent, $0.usedPercent, $0.remainingPercent].contains { $0?.isFinite == true }
            }
            func reading(_ w: QuotaWindowDTO) -> Reading {
                let percent = Int(w.displayPercentUsed.rounded())
                let reset = w.resetText ?? w.resetsAt.map {
                    Date(timeIntervalSince1970: Double($0) / 1000)
                        .formatted(.dateTime.month().day().hour().minute()) + " 重置"
                }
                return Reading(label: w.label ?? w.short ?? w.name ?? "额度",
                               percent: used ? percent : 100 - percent, detail: reset)
            }
            // Scoped weekly limits (e.g. Opus) must not replace the primary 7d arc.
            func slot(_ w: QuotaWindowDTO) -> String {
                (w.windowID ?? w.short ?? "").lowercased()
            }
            let groups = quota.agent == "agy" ? ["gemini-", "3p-"] : [""]
            var paired = Set<Int>()
            for group in groups {
                let top = windows.indices.first { slot(windows[$0]) == group + "5h" }
                let bottom = windows.indices.first { [group + "7d", group + "weekly"].contains(slot(windows[$0])) }
                let indices = [top, bottom].compactMap { $0 }
                guard let first = indices.first else { continue }
                paired.formUnion(indices)
                result.append(Self(id: "quota:\(quota.agent):\(group)main", mark: quota.agent, title: quota.label,
                                   first: reading(windows[first]), second: indices.dropFirst().first.map { reading(windows[$0]) }))
            }
            for i in windows.indices where !paired.contains(i) {
                result.append(Self(id: "quota:\(quota.agent):\(i)", mark: quota.agent, title: quota.label,
                                   first: reading(windows[i]), second: nil))
            }
        }
        return result
    }

    static func hostRings(_ sample: SystemMetricsDTO) -> [Self] {
        var result: [Self] = []
        func append(_ mark: String, _ title: String, _ value: Double, _ detail: String) {
            guard value.isFinite else { return }
            let reading = Reading(label: "已用", percent: Int(min(100, max(0, value)).rounded()), detail: detail)
            result.append(Self(id: "host:" + mark, mark: mark, title: title, first: reading, second: nil))
        }
        func capacity(_ used: Int64, _ total: Int64) -> String {
            [used, total].map { ByteCountFormatter.string(fromByteCount: $0, countStyle: .memory) }
                .joined(separator: " / ")
        }
        append("cpu", "CPU", sample.cpu.percent, "\(sample.cpu.cores) 核")
        append("mem", "内存", sample.memory.percent, capacity(sample.memory.usedBytes, sample.memory.totalBytes))
        if let disk = sample.disk {
            append("disk", "磁盘", disk.percent, capacity(disk.usedBytes, disk.totalBytes))
        }
        return result
    }

    /// Keep menu width predictable. Extra model-specific windows remain in the details panel.
    static func compact(_ rings: [Self]) -> [Self] {
        var seen = Set<String>()
        let quotas = rings.filter { !$0.isMetric && seen.insert($0.mark).inserted }
        return Array(quotas.prefix(4)) + rings.filter(\.isMetric)
    }
}

extension FleetStore {
    func usageRings(for id: String) -> [UsageRing] {
        guard networkSnapshot.isSatisfied, statuses[id]?.isConnected == true else { return [] }
        var rings = UsageRing.quotaRings(quotasByServer[id] ?? [], used: showUsedQuota)
        if canMonitor(id), let metrics = metricsByServer[id] {
            rings += UsageRing.hostRings(metrics)
        }
        return rings
    }

    var compactUsage: [UsageRing] {
        guard let profile = usageProfile else { return [] }
        return UsageRing.compact(usageRings(for: profile.id))
    }
}
