import AppKit
import SwiftUI

/// Follow size changes only if the viewport was at the old bottom. SwiftUI's deferred
/// scrollTo for this case can land after the user has already scrolled into history.
struct TranscriptViewport: NSViewRepresentable {
    let position: ChatTimelinePosition
    let pinID: String?
    var jumpToBottomToken: Int = 0
    var prependAnchorToken: Int = 0

    func makeNSView(context: Context) -> Probe { Probe() }
    func updateNSView(_ view: Probe, context: Context) {
        view.position = position
        if view.pinID != pinID {
            view.pinID = pinID
            view.following = pinID == nil
        }
        if view.jumpToBottomToken != jumpToBottomToken {
            view.jumpToBottomToken = jumpToBottomToken
            view.scrollToBottomNow()
        }
        if view.prependAnchorToken != prependAnchorToken {
            view.prependAnchorToken = prependAnchorToken
            view.armPrependCompensation()
        }
    }

    final class Probe: NSView {
        weak var position: ChatTimelinePosition?
        var pinID: String?
        var following = true
        var jumpToBottomToken = 0
        var prependAnchorToken = 0
        private var height: CGFloat = 0
        private var pendingPrependCompensation = false

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            let center = NotificationCenter.default
            center.removeObserver(self, name: NSView.frameDidChangeNotification, object: nil)
            center.removeObserver(self, name: NSView.boundsDidChangeNotification, object: nil)
            guard window != nil, let scroll = enclosingScrollView, let doc = scroll.documentView else { return }
            height = doc.frame.height
            doc.postsFrameChangedNotifications = true
            scroll.contentView.postsBoundsChangedNotifications = true
            center.addObserver(self, selector: #selector(resized), name: NSView.frameDidChangeNotification, object: doc)
            center.addObserver(self, selector: #selector(scrolled), name: NSView.boundsDidChangeNotification, object: scroll.contentView)
        }

        func scrollToBottomNow() {
            following = true
            pendingPrependCompensation = false
            position?.mode = .tail
            guard let scroll = enclosingScrollView, let doc = scroll.documentView else { return }
            height = doc.frame.height
            let clip = scroll.contentView
            let targetY = max(0, height - clip.bounds.height)
            clip.scroll(to: NSPoint(x: clip.bounds.minX, y: targetY))
            scroll.reflectScrolledClipView(clip)
        }

        func armPrependCompensation() {
            pendingPrependCompensation = true
            if let doc = enclosingScrollView?.documentView {
                height = doc.frame.height
            }
        }

        @objc private func scrolled() {
            guard let scroll = enclosingScrollView, scroll.documentView?.frame.height == height else { return }
            following = height - scroll.contentView.bounds.maxY < 4
        }

        @objc private func resized() {
            guard let scroll = enclosingScrollView, let doc = scroll.documentView else { return }
            let previous = height
            height = doc.frame.height
            let clip = scroll.contentView
            let delta = height - previous
            if pendingPrependCompensation && delta > 1 {
                pendingPrependCompensation = false
                let targetY = max(0, min(height - clip.bounds.height, clip.bounds.origin.y + delta))
                clip.scroll(to: NSPoint(x: clip.bounds.minX, y: targetY))
                scroll.reflectScrolledClipView(clip)
                return
            }
            guard delta > 0, following, position?.mode == .tail,
                  previous - clip.bounds.maxY < 8, height > clip.bounds.maxY else { return }
            clip.scroll(to: NSPoint(x: clip.bounds.minX, y: height - clip.bounds.height))
            scroll.reflectScrolledClipView(clip)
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
    func moved(_ layout: Layout, pinTop: CGFloat?) {
        let frame = layout.document
        defer { previousLayout = layout }
        let atBottom = frame.maxY - layout.viewportHeight < 4
        if atBottom != bottom { bottom = atBottom }
        guard let previousLayout, previousLayout.viewportHeight == layout.viewportHeight else { return }
        let moved = previousLayout.document.minY != frame.minY
        if mode == .pinned {
            guard let pinTop, abs(frame.minY + pinTop) >= 2 else { return }
        }
        if atBottom && moved {
            mode = .tail
        } else if moved && !atBottom {
            let previous = previousLayout.document
            let scrolledUp = frame.minY > previous.minY && frame.maxY > previous.maxY
            if scrolledUp || (mode == .pinned && frame.height == previous.height) { mode = .reading }
        }
    }
}
