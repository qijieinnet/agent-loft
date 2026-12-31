import SwiftUI

extension View {
    /// Read the clip offset directly on macOS 15+. A lazy document's frame can remain
    /// unchanged in a named SwiftUI coordinate space while AppKit scrolls to older rows.
    @ViewBuilder func transcriptScrollView(space: UUID, viewportHeight: CGFloat,
                                           update: @escaping (ChatTimelinePosition.Layout) -> Void) -> some View {
        if #available(macOS 15, *) {
            ScrollView { self }.onScrollGeometryChange(for: ChatTimelinePosition.Layout.self) { geometry in
                let document = CGRect(x: 0, y: -geometry.contentOffset.y, width: geometry.contentSize.width,
                                      height: geometry.contentSize.height)
                return .init(document: document, viewportHeight: geometry.containerSize.height)
            } action: { _, layout in update(layout) }
        } else {
            ScrollView {
                self.onGeometryChange(for: ChatTimelinePosition.Layout.self) {
                    .init(document: $0.frame(in: .named(space)), viewportHeight: viewportHeight)
                } action: { layout in update(layout) }
            }.coordinateSpace(name: space)
        }
    }
}

/// The first scroll materializes a distant lazy row. The second takes place after
/// the document has enough height to put that row at the top. Neither is keyed by
/// the size of the reply, so streaming does not keep scrolling the reader.
enum ChatPinRequest: Equatable {
    case tail
    case reveal(String)
    case align(String)

    init(id: String?, placement: ChatPinPlacement?) {
        guard let id else { self = .tail; return }
        self = placement?.id == id ? .align(id) : .reveal(id)
    }
}

struct ChatPinPlacement: Equatable {
    let id: String
    let top: CGFloat
}

@MainActor @Observable
final class ChatTimelinePosition {
    enum Mode { case tail, pinned, reading }
    var mode: Mode = .tail
    private(set) var bottom = true
    struct Layout: Equatable {
        let document: CGRect
        let viewportHeight: CGFloat
    }
    @ObservationIgnored private var previousLayout: Layout?

    /// LazyVStack can revise its height estimate during the same layout pass as a scroll.
    /// A move toward older rows that increases the bottom gap detaches following, even
    /// when a newly measured row or an incoming approval also resized the document.
    func moved(_ layout: Layout, pinTop: CGFloat?) -> Bool {
        defer { previousLayout = layout }
        let frame = layout.document
        let atBottom = frame.maxY - layout.viewportHeight < 4
        if atBottom != bottom { bottom = atBottom }
        guard let previousLayout, previousLayout.viewportHeight == layout.viewportHeight else { return false }
        let moved = previousLayout.document.minY != frame.minY
        let grew = frame.height > previousLayout.document.height
        if mode == .pinned {
            guard let pinTop, abs(frame.minY + pinTop) >= 2 else { return false }
        }
        if atBottom && moved {
            mode = .tail
        } else if moved && !atBottom {
            let previous = previousLayout.document
            let scrolledUp = frame.minY > previous.minY && frame.maxY > previous.maxY
            if scrolledUp || (mode == .pinned && frame.height == previous.height) { mode = .reading }
        }
        return grew
    }
}
