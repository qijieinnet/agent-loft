import SwiftUI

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

    /// Growth changes the document size; a reader scroll moves its origin. Only
    /// the latter should detach or re-engage following. In particular the pinned
    /// prompt is initially *also* at the bottom because of the extra space.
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
        } else if moved && previousLayout.document.size == frame.size && (frame.minY > previousLayout.document.minY || mode == .pinned) {
            mode = .reading
        }
        return grew
    }
}
