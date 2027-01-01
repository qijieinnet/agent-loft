import SwiftUI

/// Keep the original SwiftUI content live so an enlarged chart can still inspect data.
struct DiagramViewer<Content: View>: View {
    let title: String
    var fitCanvas = false
    @ViewBuilder let content: () -> Content
    @Environment(\.dismiss) private var dismiss
    @ViewState private var naturalSize: CGSize = .zero
    @ViewState private var zoom: CGFloat = 1
    @GestureState private var pinch: CGFloat = 1

    private var scale: CGFloat { min(8, max(1, zoom * pinch)) }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 6) {
                Text(title).font(.headline).lineLimit(1).help(title)
                Spacer(minLength: 8)
                HStack(spacing: 0) {
                    ChatIcon("minus", "缩小") { zoom = max(1, scale / 1.5) }
                        .disabled(scale <= 1).keyboardShortcut("-")
                    Button("\(Int((scale * 100).rounded()))%") { zoom = 1 }
                        .font(.callout.monospacedDigit()).frame(width: 50)
                        .buttonStyle(.plain).help("适应窗口").keyboardShortcut("0")
                    ChatIcon("plus", "放大") { zoom = min(8, scale * 1.5) }
                        .disabled(scale >= 8).keyboardShortcut("=")
                }
                .background(.primary.opacity(0.06), in: Capsule())
                ChatIcon("xmark", "关闭") { dismiss() }.keyboardShortcut(.cancelAction)
            }
            .padding(.horizontal, 14).padding(.vertical, 10)
            Divider()
            GeometryReader { viewport in
                let size = viewport.size
                ScrollView([.horizontal, .vertical]) {
                    Group {
                        if fitCanvas {
                            let ratio = min(size.width / max(1, naturalSize.width), size.height / max(1, naturalSize.height)) * scale
                            content().fixedSize()
                                .onGeometryChange(for: CGSize.self) { $0.size } action: { naturalSize = $0 }
                                .scaleEffect(naturalSize == .zero ? 1 : ratio)
                                .frame(width: naturalSize.width * ratio, height: naturalSize.height * ratio)
                        } else {
                            // Reflow Charts at the new size to preserve mark and pointer coordinates.
                            content().frame(width: size.width * scale, height: size.height * scale)
                        }
                    }
                    .frame(minWidth: size.width, minHeight: size.height)
                    .contentShape(Rectangle())
                    .onTapGesture(count: 2) { zoom = zoom > 1 ? 1 : 2 }
                }
                .defaultScrollAnchor(.center)
                .simultaneousGesture(MagnifyGesture()
                    .updating($pinch) { value, state, _ in state = value.magnification }
                    .onEnded { zoom = min(8, max(1, zoom * $0.magnification)) })
            }
        }
        .textSelection(.disabled)
        .frame(minWidth: 900, idealWidth: 980, maxWidth: .infinity,
               minHeight: 560, idealHeight: 680, maxHeight: .infinity)
        .background(.background)
    }
}
