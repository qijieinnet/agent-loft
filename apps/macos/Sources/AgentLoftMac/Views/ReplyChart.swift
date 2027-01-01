import AppKit
import Charts
import SwiftUI

struct ReplyChart: View {
    struct Point: Identifiable {
        let id: String
        let series: String
        let label: String
        let value: Double
    }

    let type: String
    let points: [Point]
    let title: String
    let unit: String
    @ViewState private var expanded = false

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Text(title).font(.caption.weight(.semibold)).lineLimit(2)
                Spacer(minLength: 0)
                if !unit.isEmpty { Text(unit).font(.caption2).foregroundStyle(.secondary) }
                ChatIcon("arrow.up.left.and.arrow.down.right", "放大查看", size: 22) { expanded = true }
            }
            Button { expanded = true } label: {
                plot.frame(height: 180).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("放大查看图表")
        }
        .padding(10)
        .background(RoundedRectangle(cornerRadius: 9).fill(Color.primary.opacity(0.025)))
        .overlay(RoundedRectangle(cornerRadius: 9).strokeBorder(Color.primary.opacity(0.08), lineWidth: 1))
        .textSelection(.disabled)
        .sheet(isPresented: $expanded) {
            DiagramViewer(title: [title.isEmpty ? "图表" : title, unit].filter { !$0.isEmpty }.joined(separator: " · ")) {
                plot.padding(20)
            }
        }
    }

    @ViewBuilder private var plot: some View {
        if type == "pie" {
            Chart(points) { point in
                SectorMark(angle: .value("值", point.value), innerRadius: .ratio(0.45), angularInset: 1.5)
                    .foregroundStyle(by: .value("类别", point.label))
            }
        } else {
            let line = type == "line" || type == "area"
            let groups = Dictionary(grouping: points, by: \.label)
            var seen = Set<String>()
            let labels = points.compactMap { seen.insert($0.label).inserted ? $0.label : nil }
            GeometryReader { size in
                let ticks = Set(Self.ticks(labels, width: size.size.width))
                Chart(points) { point in
                    let x = PlottableValue.value("项", point.label)
                    let y = PlottableValue.value("值", point.value)
                    let series = PlottableValue.value("系列", point.series)
                    if line {
                        if type == "area" {
                            AreaMark(x: x, y: y, stacking: .unstacked)
                                .foregroundStyle(by: series).opacity(0.25)
                        }
                        LineMark(x: x, y: y).foregroundStyle(by: series)
                        PointMark(x: x, y: y).foregroundStyle(by: series)
                    } else {
                        BarMark(x: x, y: y).foregroundStyle(by: series).cornerRadius(4)
                    }
                }
                .chartXScale(range: .plotDimension(padding: labels.count > 10 ? 24 : 0))
                .chartXAxis {
                    AxisMarks { value in
                        if let label = value.as(String.self), ticks.contains(label) {
                            AxisGridLine()
                            AxisValueLabel(centered: false, anchor: label == labels.first ? .topLeading :
                                           label == labels.last ? .topTrailing : .top) {
                                Text(verbatim: label).fixedSize()
                            }
                        }
                    }
                }
                .chartOverlay { proxy in
                    ChartInspection(proxy: proxy, groups: groups, unit: unit, showPoints: line)
                }
            }
        }
    }

    /// Thin only the printed labels. All categories stay in the chart's hit-test domain.
    static func ticks(_ labels: [String], width: CGFloat) -> [String] {
        let longest = labels.map(\.count).max() ?? 0
        let capacity = max(2, Int((width - 40) / max(48, CGFloat(longest) * 8 + 16)))
        guard labels.count > capacity else { return labels }
        return (0..<capacity).map { labels[$0 * (labels.count - 1) / (capacity - 1)] }
    }
}

private struct ChartInspection: View {
    let proxy: ChartProxy
    let groups: [String: [ReplyChart.Point]]
    let unit: String
    let showPoints: Bool
    @ViewState private var selection: String? = nil

    var body: some View {
        GeometryReader { geo in
            if let anchor = proxy.plotFrame {
                let plot = geo[anchor]
                ChartPointer { location in
                    guard let location, plot.contains(location) else { selection = nil; return }
                    let label = proxy.value(atX: location.x - plot.minX, as: String.self)
                    if selection != label { selection = label }
                }
                .overlay(alignment: .topLeading) {
                    if let selection, let rows = groups[selection], let offset = proxy.position(forX: selection) {
                        let visible = geo.bounds(of: .scrollView)?.intersection(plot) ?? plot
                        let x = plot.minX + offset
                        if x >= visible.minX && x <= visible.maxX {
                            let right = x < visible.midX
                            let width = min(320, max(0, (right ? visible.maxX - x : x - visible.minX) - 16))
                            ZStack(alignment: .topLeading) {
                                indicators(rows, x: x, plot: plot)
                                tooltip(selection, rows: rows)
                                    .frame(width: width, alignment: right ? .leading : .trailing)
                                    .offset(x: right ? x + 12 : x - width - 12, y: visible.minY + 6)
                            }
                            .allowsHitTesting(false)
                        }
                    }
                }
            }
        }
    }

    private func color(_ row: ReplyChart.Point) -> AnyShapeStyle {
        proxy.foregroundStyle(for: row.series) ?? AnyShapeStyle(Color.accentColor)
    }

    private func indicators(_ rows: [ReplyChart.Point], x: CGFloat, plot: CGRect) -> some View {
        ZStack {
            Rectangle().fill(.secondary.opacity(0.55))
                .frame(width: 1, height: plot.height).position(x: x, y: plot.midY)
            if showPoints {
                ForEach(rows) { row in
                    if let y = proxy.position(forY: row.value) {
                        Circle().fill(color(row)).frame(width: 11, height: 11)
                            .overlay(Circle().stroke(.background, lineWidth: 2))
                            .position(x: x, y: plot.minY + y)
                    }
                }
            }
        }
    }

    private func tooltip(_ label: String, rows: [ReplyChart.Point]) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(verbatim: label).fontWeight(.semibold)
            ForEach(rows) { row in
                HStack(spacing: 5) {
                    Circle().fill(color(row)).frame(width: 7, height: 7)
                    Text(verbatim: row.series).foregroundStyle(.secondary).lineLimit(1)
                    Text(row.value.formatted(.number.precision(.significantDigits(1...15))) + unit)
                        .monospacedDigit().layoutPriority(1)
                }
            }
        }
        .font(.caption)
        .padding(.horizontal, 10).padding(.vertical, 7)
        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 8))
        .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(.primary.opacity(0.12)))
        .shadow(color: .black.opacity(0.12), radius: 5, y: 2)
    }
}

/// Track the visible part of the plot even when a chat is in a non-key window.
/// Leave clicks, scrolling and magnification to the enclosing SwiftUI views.
private struct ChartPointer: NSViewRepresentable {
    let moved: (CGPoint?) -> Void

    func makeNSView(context: Context) -> Tracker { Tracker() }
    func updateNSView(_ view: Tracker, context: Context) { view.moved = moved }

    final class Tracker: NSView {
        var moved: ((CGPoint?) -> Void)?
        override var isFlipped: Bool { true }
        override func hitTest(_ point: NSPoint) -> NSView? { nil }

        override init(frame: NSRect) {
            super.init(frame: frame)
            identifier = NSUserInterfaceItemIdentifier("ChartPointer")
            addTrackingArea(NSTrackingArea(rect: .zero,
                options: [.inVisibleRect, .mouseEnteredAndExited, .mouseMoved, .activeAlways],
                owner: self, userInfo: nil))
        }

        required init?(coder: NSCoder) { nil }
        override func mouseEntered(with event: NSEvent) { mouseMoved(with: event) }
        override func mouseMoved(with event: NSEvent) { moved?(convert(event.locationInWindow, from: nil)) }
        override func mouseExited(with event: NSEvent) { moved?(nil) }
    }
}
