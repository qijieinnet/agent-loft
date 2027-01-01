import AppKit
import LoftKit
import SwiftUI

/// 100% Native SwiftUI Canvas Mermaid diagram renderer (zero WebView / zero JS).
struct MermaidRendererView: View {
    let source: String
    @ViewState private var showSource: Bool = false
    @ViewState private var expanded = false
    @ViewState private var copied: Bool = false

    var body: some View {
        let diagram = MermaidParser.parse(source)

        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Label(diagramBadgeTitle(diagram), systemImage: "point.3.connected.trianglepath.dotted")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(.secondary)
                Spacer()
                if diagram != nil {
                    Picker("", selection: $showSource) {
                        Text("图形").tag(false)
                        Text("源码").tag(true)
                    }
                    .pickerStyle(.segmented)
                    .labelsHidden()
                    .frame(width: 100)
                    .controlSize(.mini)
                    if !showSource {
                        ChatIcon("arrow.up.left.and.arrow.down.right", "放大查看", size: 22) { expanded = true }
                    }
                }
                Button {
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(source, forType: .string)
                    copied = true
                    DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { copied = false }
                } label: {
                    Label(copied ? "已复制" : "复制", systemImage: copied ? "checkmark" : "doc.on.doc")
                        .font(.caption2)
                }
                .buttonStyle(.borderless)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(Color.primary.opacity(0.04))

            Divider()

            if showSource || diagram == nil {
                ScrollView(.horizontal, showsIndicators: true) {
                    Text(source)
                        .font(.system(size: 12, design: .monospaced))
                        .padding(10)
                }
            } else if let diagram {
                ScrollView([.horizontal, .vertical], showsIndicators: true) {
                    Button { expanded = true } label: {
                        canvas(diagram).contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .textSelection(.disabled)
                    .accessibilityLabel("放大查看图形")
                }
                .sheet(isPresented: $expanded) {
                    DiagramViewer(title: diagramBadgeTitle(diagram), fitCanvas: true) {
                        canvas(diagram)
                    }
                }
                .frame(maxHeight: 420)
            }
        }
        .background(RoundedRectangle(cornerRadius: 9).fill(Color.primary.opacity(0.02)))
        .overlay(RoundedRectangle(cornerRadius: 9).strokeBorder(Color.primary.opacity(0.1), lineWidth: 1))
        .clipShape(RoundedRectangle(cornerRadius: 9))
    }

    private func canvas(_ diagram: MermaidDiagram) -> some View {
        Group {
            switch diagram {
            case .flowchart(let direction, let nodes, let edges):
                FlowGraphCanvasView(direction: direction, nodes: nodes, edges: edges)
            case .state(let nodes, let edges):
                FlowGraphCanvasView(direction: .td, nodes: nodes, edges: edges)
            case .sequence(let participants, let messages):
                SequenceDiagramCanvasView(participants: participants, messages: messages)
            }
        }
        .padding(14)
    }

    private func diagramBadgeTitle(_ diagram: MermaidDiagram?) -> String {
        switch diagram {
        case .flowchart(let dir, _, _): return "Mermaid Flowchart (\(dir.rawValue))"
        case .sequence: return "Mermaid Sequence"
        case .state: return "Mermaid State"
        case .none: return "Mermaid"
        }
    }
}

// MARK: - Native Flowchart / State Topological Canvas

private struct FlowGraphCanvasView: View {
    let direction: MermaidDirection
    let nodes: [MermaidFlowNode]
    let edges: [MermaidFlowEdge]

    private struct LayoutResult {
        let frames: [String: CGRect]
        let canvasSize: CGSize
    }

    private func computeLayout() -> LayoutResult {
        // Compute topological layers via BFS from zero-in-degree roots
        var inDegree: [String: Int] = Dictionary(uniqueKeysWithValues: nodes.map { ($0.id, 0) })
        var adj: [String: [String]] = [:]
        for edge in edges {
            adj[edge.from, default: []].append(edge.to)
            inDegree[edge.to, default: 0] += 1
        }

        var rank: [String: Int] = [:]
        var queue = nodes.map(\.id).filter { (inDegree[$0] ?? 0) == 0 }
        if queue.isEmpty, let first = nodes.first?.id {
            queue = [first]
        }
        for id in queue { rank[id] = 0 }

        var head = 0
        var visitedLimit = nodes.count * 4
        while head < queue.count && visitedLimit > 0 {
            visitedLimit -= 1
            let curr = queue[head]
            head += 1
            let currRank = rank[curr] ?? 0
            for next in adj[curr] ?? [] {
                let candidate = currRank + 1
                if candidate > (rank[next] ?? -1) && candidate < nodes.count {
                    rank[next] = candidate
                    queue.append(next)
                }
            }
        }
        for node in nodes where rank[node.id] == nil {
            rank[node.id] = 0
        }

        let maxRank = rank.values.max() ?? 0
        var layers: [[MermaidFlowNode]] = Array(repeating: [], count: maxRank + 1)
        for node in nodes {
            let r = min(max(rank[node.id] ?? 0, 0), maxRank)
            layers[r].append(node)
        }

        let nodeW: CGFloat = 148
        let nodeH: CGFloat = 46
        let hGap: CGFloat = 42
        let vGap: CGFloat = 46
        let pad: CGFloat = 20

        var frames: [String: CGRect] = [:]
        let maxLayerCount = max(1, layers.map(\.count).max() ?? 1)

        if direction.isHorizontal {
            let totalH = CGFloat(maxLayerCount) * nodeH + CGFloat(max(0, maxLayerCount - 1)) * vGap + pad * 2
            let totalW = CGFloat(layers.count) * nodeW + CGFloat(max(0, layers.count - 1)) * hGap + pad * 2
            for (col, layer) in layers.enumerated() {
                let colIndex = (direction == .rl) ? (layers.count - 1 - col) : col
                let layerH = CGFloat(layer.count) * nodeH + CGFloat(max(0, layer.count - 1)) * vGap
                let startY = (totalH - layerH) / 2
                for (row, node) in layer.enumerated() {
                    let x = pad + CGFloat(colIndex) * (nodeW + hGap)
                    let y = startY + CGFloat(row) * (nodeH + vGap)
                    let w: CGFloat = node.shape == .startEnd ? 56 : nodeW
                    let h: CGFloat = node.shape == .startEnd ? 32 : nodeH
                    frames[node.id] = CGRect(x: x + (nodeW - w) / 2, y: y + (nodeH - h) / 2, width: w, height: h)
                }
            }
            return LayoutResult(frames: frames, canvasSize: CGSize(width: max(300, totalW), height: max(120, totalH)))
        } else {
            let totalW = CGFloat(maxLayerCount) * nodeW + CGFloat(max(0, maxLayerCount - 1)) * hGap + pad * 2
            let totalH = CGFloat(layers.count) * nodeH + CGFloat(max(0, layers.count - 1)) * vGap + pad * 2
            for (row, layer) in layers.enumerated() {
                let rowIndex = (direction == .bt) ? (layers.count - 1 - row) : row
                let layerW = CGFloat(layer.count) * nodeW + CGFloat(max(0, layer.count - 1)) * hGap
                let startX = (totalW - layerW) / 2
                for (col, node) in layer.enumerated() {
                    let x = startX + CGFloat(col) * (nodeW + hGap)
                    let y = pad + CGFloat(rowIndex) * (nodeH + vGap)
                    let w: CGFloat = node.shape == .startEnd ? 56 : nodeW
                    let h: CGFloat = node.shape == .startEnd ? 32 : nodeH
                    frames[node.id] = CGRect(x: x + (nodeW - w) / 2, y: y + (nodeH - h) / 2, width: w, height: h)
                }
            }
            return LayoutResult(frames: frames, canvasSize: CGSize(width: max(300, totalW), height: max(120, totalH)))
        }
    }

    var body: some View {
        let layout = computeLayout()
        ZStack(alignment: .topLeading) {
            // Edges + arrowheads
            Canvas { ctx, _ in
                for edge in edges {
                    guard let fromRect = layout.frames[edge.from],
                          let toRect = layout.frames[edge.to] else { continue }
                    let (start, end) = anchorPoints(from: fromRect, to: toRect)
                    var path = Path()
                    path.move(to: start)
                    let mid = CGPoint(x: (start.x + end.x) / 2, y: (start.y + end.y) / 2)
                    if direction.isHorizontal {
                        path.addCurve(to: end, control1: CGPoint(x: mid.x, y: start.y), control2: CGPoint(x: mid.x, y: end.y))
                    } else {
                        path.addCurve(to: end, control1: CGPoint(x: start.x, y: mid.y), control2: CGPoint(x: end.x, y: mid.y))
                    }
                    let style = StrokeStyle(lineWidth: 1.5, dash: edge.dashed ? [5, 4] : [])
                    ctx.stroke(path, with: .color(.secondary.opacity(0.75)), style: style)

                    // Arrowhead
                    let angle = atan2(end.y - start.y, end.x - start.x)
                    let arrowLen: CGFloat = 8
                    let p1 = CGPoint(x: end.x - arrowLen * cos(angle - .pi / 6), y: end.y - arrowLen * sin(angle - .pi / 6))
                    let p2 = CGPoint(x: end.x - arrowLen * cos(angle + .pi / 6), y: end.y - arrowLen * sin(angle + .pi / 6))
                    var head = Path()
                    head.move(to: end)
                    head.addLine(to: p1)
                    head.addLine(to: p2)
                    head.closeSubpath()
                    ctx.fill(head, with: .color(.secondary.opacity(0.85)))
                }
            }
            .frame(width: layout.canvasSize.width, height: layout.canvasSize.height)

            // Edge labels
            ForEach(edges) { edge in
                if let label = edge.label, !label.isEmpty,
                   let fromRect = layout.frames[edge.from],
                   let toRect = layout.frames[edge.to] {
                    let (start, end) = anchorPoints(from: fromRect, to: toRect)
                    Text(label)
                        .font(.system(size: 10))
                        .foregroundStyle(.secondary)
                        .padding(.horizontal, 5)
                        .padding(.vertical, 1)
                        .background(Capsule().fill(.background))
                        .overlay(Capsule().strokeBorder(Color.primary.opacity(0.1), lineWidth: 0.5))
                        .position(x: (start.x + end.x) / 2, y: (start.y + end.y) / 2)
                }
            }

            // Nodes
            ForEach(nodes) { node in
                if let rect = layout.frames[node.id] {
                    nodeView(node, size: rect.size)
                        .position(x: rect.midX, y: rect.midY)
                }
            }
        }
        .frame(width: layout.canvasSize.width, height: layout.canvasSize.height)
    }

    private func anchorPoints(from: CGRect, to: CGRect) -> (CGPoint, CGPoint) {
        if direction.isHorizontal {
            if to.midX >= from.midX {
                return (CGPoint(x: from.maxX, y: from.midY), CGPoint(x: to.minX, y: to.midY))
            } else {
                return (CGPoint(x: from.minX, y: from.midY), CGPoint(x: to.maxX, y: to.midY))
            }
        } else {
            if to.midY >= from.midY {
                return (CGPoint(x: from.midX, y: from.maxY), CGPoint(x: to.midX, y: to.minY))
            } else {
                return (CGPoint(x: from.midX, y: from.minY), CGPoint(x: to.midX, y: to.maxY))
            }
        }
    }

    @ViewBuilder
    private func nodeView(_ node: MermaidFlowNode, size: CGSize) -> some View {
        let cornerRadius: CGFloat = {
            switch node.shape {
            case .stadium, .circle, .startEnd: return size.height / 2
            case .rounded: return 10
            case .diamond: return 6
            case .rect: return 5
            }
        }()
        let fillColor: Color = {
            switch node.shape {
            case .startEnd: return Color.accentColor.opacity(0.22)
            case .diamond: return Color.orange.opacity(0.12)
            default: return Color.accentColor.opacity(0.09)
            }
        }()
        let strokeColor: Color = node.shape == .diamond ? Color.orange.opacity(0.55) : Color.accentColor.opacity(0.45)

        Text(node.label)
            .font(.system(size: 11.5, weight: .medium))
            .multilineTextAlignment(.center)
            .lineLimit(2)
            .padding(.horizontal, 8)
            .frame(width: size.width, height: size.height)
            .background(RoundedRectangle(cornerRadius: cornerRadius).fill(fillColor))
            .overlay(RoundedRectangle(cornerRadius: cornerRadius).strokeBorder(strokeColor, lineWidth: 1.2))
    }
}

// MARK: - Native Sequence Diagram Canvas

private struct SequenceDiagramCanvasView: View {
    let participants: [String]
    let messages: [MermaidSequenceMessage]

    var body: some View {
        let colW: CGFloat = 136
        let headerH: CGFloat = 34
        let rowH: CGFloat = 44
        let pad: CGFloat = 18
        let totalW = max(320, CGFloat(participants.count) * colW + pad * 2)
        let totalH = headerH + CGFloat(max(1, messages.count)) * rowH + pad * 2 + 12

        let xByParticipant: [String: CGFloat] = Dictionary(
            uniqueKeysWithValues: participants.enumerated().map { idx, name in
                (name, pad + CGFloat(idx) * colW + colW / 2)
            }
        )

        ZStack(alignment: .topLeading) {
            // Lifelines + message arrows
            Canvas { ctx, _ in
                for name in participants {
                    guard let x = xByParticipant[name] else { continue }
                    var line = Path()
                    line.move(to: CGPoint(x: x, y: pad + headerH))
                    line.addLine(to: CGPoint(x: x, y: totalH - pad))
                    ctx.stroke(line, with: .color(.secondary.opacity(0.35)), style: StrokeStyle(lineWidth: 1, dash: [4, 4]))
                }

                for (idx, msg) in messages.enumerated() {
                    guard let x1 = xByParticipant[msg.from], let x2 = xByParticipant[msg.to] else { continue }
                    let y = pad + headerH + 26 + CGFloat(idx) * rowH
                    var path = Path()
                    if abs(x1 - x2) < 1 {
                        // Self-call loop
                        path.move(to: CGPoint(x: x1, y: y - 8))
                        path.addLine(to: CGPoint(x: x1 + 32, y: y - 8))
                        path.addLine(to: CGPoint(x: x1 + 32, y: y + 10))
                        path.addLine(to: CGPoint(x: x1, y: y + 10))
                    } else {
                        path.move(to: CGPoint(x: x1, y: y))
                        path.addLine(to: CGPoint(x: x2, y: y))
                    }
                    let style = StrokeStyle(lineWidth: 1.5, dash: msg.dashed ? [5, 4] : [])
                    ctx.stroke(path, with: .color(.accentColor.opacity(0.8)), style: style)

                    let dir: CGFloat = (x2 >= x1) ? 1 : -1
                    let tip = abs(x1 - x2) < 1 ? CGPoint(x: x1, y: y + 10) : CGPoint(x: x2, y: y)
                    let tipDir: CGFloat = abs(x1 - x2) < 1 ? -1 : dir
                    var head = Path()
                    head.move(to: tip)
                    head.addLine(to: CGPoint(x: tip.x - tipDir * 7, y: tip.y - 4))
                    head.addLine(to: CGPoint(x: tip.x - tipDir * 7, y: tip.y + 4))
                    head.closeSubpath()
                    ctx.fill(head, with: .color(.accentColor.opacity(0.9)))
                }
            }
            .frame(width: totalW, height: totalH)

            // Participant headers
            ForEach(participants, id: \.self) { name in
                if let x = xByParticipant[name] {
                    Text(name)
                        .font(.system(size: 11.5, weight: .semibold))
                        .lineLimit(1)
                        .padding(.horizontal, 10)
                        .frame(width: colW - 18, height: headerH)
                        .background(RoundedRectangle(cornerRadius: 7).fill(Color.accentColor.opacity(0.11)))
                        .overlay(RoundedRectangle(cornerRadius: 7).strokeBorder(Color.accentColor.opacity(0.4), lineWidth: 1))
                        .position(x: x, y: pad + headerH / 2)
                }
            }

            // Message labels
            ForEach(Array(messages.enumerated()), id: \.element.id) { idx, msg in
                if let x1 = xByParticipant[msg.from], let x2 = xByParticipant[msg.to], !msg.label.isEmpty {
                    let y = pad + headerH + 14 + CGFloat(idx) * rowH
                    let midX = abs(x1 - x2) < 1 ? x1 + 48 : (x1 + x2) / 2
                    Text(msg.label)
                        .font(.system(size: 10.5))
                        .foregroundStyle(.primary)
                        .lineLimit(1)
                        .padding(.horizontal, 5)
                        .padding(.vertical, 1)
                        .background(Capsule().fill(.background.opacity(0.9)))
                        .position(x: midX, y: y)
                }
            }
        }
        .frame(width: totalW, height: totalH)
    }
}
