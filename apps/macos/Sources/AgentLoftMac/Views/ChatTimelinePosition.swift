import AppKit
import SwiftUI

/// Read the actual viewport when an approval arrives. SwiftUI can defer its geometry
/// callback while the lazy stack is laying out a newly inserted card.
struct TranscriptViewport: NSViewRepresentable {
    let position: ChatTimelinePosition

    func makeNSView(context: Context) -> NSView {
        let view = NSView()
        position.marker = view
        return view
    }
    func updateNSView(_ view: NSView, context: Context) {
        position.marker = view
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
    @ObservationIgnored weak var marker: NSView?

    func canRevealApproval() -> Bool {
        if mode == .tail, let previousLayout, let scroll = marker?.enclosingScrollView,
           scroll.contentView.bounds.minY < -previousLayout.document.minY - 4 {
            mode = .reading
        }
        return mode != .reading
    }

    /// LazyVStack can revise its height estimate during the same layout pass as a scroll.
    /// A move toward older rows that increases the bottom gap detaches following, even
    /// when a newly measured row or an incoming approval also resized the document.
    func moved(_ layout: Layout, pinTop: CGFloat?) -> Bool {
        var frame = layout.document
        if let clip = marker?.enclosingScrollView?.contentView { frame.origin.y = -clip.bounds.minY }
        defer { previousLayout = Layout(document: frame, viewportHeight: layout.viewportHeight) }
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
