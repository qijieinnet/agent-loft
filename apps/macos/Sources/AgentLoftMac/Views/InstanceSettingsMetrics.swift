import LoftKit
import SwiftUI

struct InstanceSettingsMetrics: View {
    let scope: InstanceScope
    @Environment(\.scenePhase) private var scenePhase
    @ViewState private var sample: SystemMetricsDTO? = nil
    @ViewState private var loading = false
    @ViewState private var blocked = false
    @ViewState private var loadError: String? = nil
    private var admin: Bool { scope.fleet.currentUserByServer[scope.server]?.role == "admin" }
    private var available: Bool { admin && !blocked && scope.fleet.statuses[scope.server]?.isConnected == true }
    private var polling: Bool { available && scenePhase != .background }

    var body: some View {
        Section("设备资源") {
            HStack {
                if let sample, admin {
                    let platform = ["darwin": "macOS", "linux": "Linux", "win32": "Windows"][sample.platform] ?? sample.platform
                    Text("\(sample.hostname) · \(platform) \(sample.arch)").textSelection(.enabled)
                } else if loading { ProgressView("正在采集设备资源…").controlSize(.small) }
                Spacer()
                if let sample, admin {
                    Text(Date(timeIntervalSince1970: Double(sample.at) / 1000), style: .time)
                        .font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                }
                Button("刷新", systemImage: "arrow.clockwise") { Task { await refresh() } }
                    .disabled(loading || !available)
            }.settingsSection("metrics")
            if let loadError { Text(loadError).foregroundStyle(.red).textSelection(.enabled) }
            if let sample, admin {
                readings(sample)
                LabeledContent("侧栏常驻显示") {
                    HStack(spacing: 6) {
                        preference("cpu", "CPU")
                        preference("mem", "内存")
                        preference("disk", "磁盘").disabled(sample.disk == nil)
                        preference("load", "负载").disabled(sample.cpu.loadAvg == nil)
                        preference("process", "进程")
                    }
                }
                Text("全部取消即可隐藏侧栏资源指标。悬停在任一资源图标上可查看完整明细。")
                    .font(.caption).foregroundStyle(.secondary)
            }
        }
        .task(id: polling) {
            if !polling && available && sample == nil { await refresh() }
            while polling && !Task.isCancelled {
                await refresh()
                do { try await Task.sleep(for: .seconds(3)) } catch { return }
            }
        }
    }

    private func preference(_ metric: String, _ name: String) -> some View {
        Toggle(name, isOn: Binding(
            get: { scope.fleet.sidebarMetricEnabled(server: scope.server, metric: metric) },
            set: { scope.fleet.setSidebarMetric(server: scope.server, metric: metric, enabled: $0) }
        )).toggleStyle(.button).controlSize(.small)
    }

    @ViewBuilder private func readings(_ data: SystemMetricsDTO) -> some View {
        let cpu = data.cpu
        let memory = data.memory
        let load = cpu.loadAvg?.map { String(format: "%.2f", $0) }.joined(separator: " / ") ?? "当前系统不支持"
        let source = ["cgroup": "容器限额", "proc": "MemAvailable", "vm_stat": "vm_stat"][memory.source ?? ""] ?? "系统估算"
        VStack(alignment: .leading, spacing: 5) {
            usage("CPU 使用率", percent: cpu.percent, data: data, cpu: true)
            Text("\(cpu.cores) 核 · 负载（1 / 5 / 15 分钟）\(load)").font(.callout)
            if let model = cpu.model, !model.isEmpty { Text(model).font(.caption).foregroundStyle(.secondary) }
        }
        VStack(alignment: .leading, spacing: 5) {
            usage("内存使用率", percent: memory.percent, data: data, cpu: false)
            Text(capacity(memory.usedBytes, memory.totalBytes, memory.availableBytes)).font(.callout)
            Text("统计口径：\(source)").font(.caption).foregroundStyle(.secondary)
        }
        LabeledContent("agent-loft 进程", value: "RSS \(bytes(data.process.rssBytes)) · 堆 \(bytes(data.process.heapUsedBytes))")
        if let disk = data.disk {
            VStack(alignment: .leading, spacing: 5) {
                LabeledContent("工作区磁盘", value: String(format: "%.1f%%", disk.percent)).foregroundStyle(level(disk.percent))
                Text(capacity(disk.usedBytes, disk.totalBytes, disk.availableBytes)).font(.callout)
                Text(disk.path).font(.caption.monospaced()).foregroundStyle(.secondary).textSelection(.enabled)
            }
        }
    }

    private func bytes(_ value: Int64) -> String {
        ByteCountFormatter.string(fromByteCount: value, countStyle: .memory)
    }

    private func capacity(_ used: Int64, _ total: Int64, _ available: Int64) -> String {
        "已用 \(bytes(used)) / \(bytes(total)) · 可用 \(bytes(available))"
    }

    private func level(_ percent: Double) -> Color {
        percent >= 90 ? .red : (percent >= 75 ? .orange : .accentColor)
    }

    @ViewBuilder private func usage(_ name: String, percent: Double, data: SystemMetricsDTO, cpu: Bool) -> some View {
        let color = level(percent)
        LabeledContent(name) {
            Text(String(format: "%.1f%%", percent)).monospacedDigit().foregroundStyle(color)
        }
        ProgressView(value: min(100, max(0, percent)), total: 100).tint(color).accessibilityLabel(name)
        if let history = data.history, !history.isEmpty {
            Canvas { context, size in
                var path = Path()
                let step = size.width / CGFloat(max(1, history.count - 1))
                for (i, point) in history.enumerated() {
                    let value = cpu ? point.cpuPercent : point.memPercent
                    let y = 2 + (size.height - 4) * (1 - min(100, max(0, value)) / 100)
                    let p = CGPoint(x: CGFloat(i) * step, y: y)
                    if i == 0 { path.move(to: p) } else { path.addLine(to: p) }
                    if history.count == 1 { path.addLine(to: CGPoint(x: size.width, y: y)) }
                }
                context.stroke(path, with: .color(color), lineWidth: 1.5)
                path.addLine(to: CGPoint(x: size.width, y: size.height))
                path.addLine(to: CGPoint(x: 0, y: size.height))
                path.closeSubpath()
                context.fill(path, with: .color(color.opacity(0.12)))
            }.frame(height: 38).accessibilityHidden(true)
        }
    }

    private func refresh() async {
        guard available, !loading else { return }
        loading = true
        defer { loading = false }
        let server = scope.server
        let user = scope.fleet.currentUserByServer[server]?.id
        do {
            let result = try await scope.fleet.fetchSystemMetrics(serverProfileId: server)
            guard !Task.isCancelled, available, scope.fleet.currentUserByServer[server]?.id == user else { return }
            sample = result
            loadError = nil
            scope.fleet.metricsByServer[server] = result
            scope.fleet.metricsUpdatedAtByServer[server] = Date()
        } catch {
            guard !Task.isCancelled, scope.fleet.currentUserByServer[server]?.id == user else { return }
            loadError = error.localizedDescription
            switch error {
            case LoftAPIError.unauthorized, LoftAPIError.serverError(403, _):
                blocked = true
                sample = nil
                scope.fleet.metricsByServer[server] = nil
                scope.fleet.metricsUpdatedAtByServer[server] = nil
            default: break
            }
        }
    }
}
