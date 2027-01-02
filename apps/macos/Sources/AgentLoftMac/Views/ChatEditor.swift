import AppKit
import SwiftUI

/// Scroll view permanently locked to `.overlay` scroller style so macOS never reverts
/// to `.legacy` (e.g. when an external mouse is attached) and steals horizontal width
/// from the auto-sizing `NSTextView`, which otherwise causes an infinite height-oscillation loop.
final class EditorScrollView: NSScrollView {
    private var isTiling = false

    override var scrollerStyle: NSScroller.Style {
        get { .overlay }
        set { super.scrollerStyle = .overlay }
    }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        super.scrollerStyle = .overlay
        automaticallyAdjustsContentInsets = false
        contentInsets = NSEdgeInsetsZero
    }

    required init?(coder: NSCoder) {
        super.init(coder: coder)
        super.scrollerStyle = .overlay
        automaticallyAdjustsContentInsets = false
        contentInsets = NSEdgeInsetsZero
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        super.scrollerStyle = .overlay
    }

    override func tile() {
        guard !isTiling else { return }
        isTiling = true
        defer { isTiling = false }
        if super.scrollerStyle != .overlay {
            super.scrollerStyle = .overlay
        }
        super.tile()
        if !hasVerticalScroller, contentView.bounds.origin.y != 0 {
            contentView.setBoundsOrigin(.zero)
        }
    }

    override func layout() {
        super.layout()
        if !hasVerticalScroller, contentView.bounds.origin.y != 0 {
            contentView.setBoundsOrigin(.zero)
            reflectScrolledClipView(contentView)
        }
    }
}

/// Use AppKit for IME composition, plain-text paste and Return vs Shift-Return.
struct ChatEditor: NSViewRepresentable {
    static let minEditorHeight: CGFloat = 26
    static let maxEditorHeight: CGFloat = 180

    @Binding var text: String
    @Binding var height: CGFloat
    var isEditable: Bool = true
    let placeholder: String
    let submit: () -> Void
    var acceptSuggestion: () -> Bool = { false }
    let navigate: (Int) -> Bool
    let dismissSuggestions: () -> Bool
    let pasteImage: (Data) -> Void
    let addFiles: ([URL]) -> Void
    let focusRequest: Int
    var desiredCursorUTF16: Int? = nil
    var onSelectionChange: ((Int) -> Void)? = nil

    final class Input: NSTextView {
        var owner: ChatEditor?
        var focusRequest = 0
        private var pendingResize = false
        private(set) var layoutMeasureCount = 0
        private(set) var widthChangeCount = 0

        override func draw(_ dirtyRect: NSRect) {
            super.draw(dirtyRect)
            if string.isEmpty, let owner {
                (owner.placeholder as NSString).draw(at: .zero, withAttributes: [
                    .font: NSFont.systemFont(ofSize: 16), .foregroundColor: NSColor.placeholderTextColor
                ])
            }
        }

        // A plain-text NSTextView otherwise disables Paste for an image-only clipboard
        // and claims Finder drags as text before the enclosing SwiftUI drop target.
        override var readablePasteboardTypes: [NSPasteboard.PasteboardType] {
            ChatTransfer.pasteboardTypes + super.readablePasteboardTypes
        }

        override var acceptableDragTypes: [NSPasteboard.PasteboardType] {
            ChatTransfer.pasteboardTypes + super.acceptableDragTypes
        }

        func receiveAttachments(from board: NSPasteboard) -> Bool {
            guard isEditable, let owner, let items = board.pasteboardItems else { return false }
            return ChatTransfer.receive(items.lazy.compactMap(ChatTransfer.init),
                                        addFiles: owner.addFiles, pasteImage: owner.pasteImage)
        }

        override func paste(_ sender: Any?) {
            if !receiveAttachments(from: .general) { super.pasteAsPlainText(sender) }
        }

        override func performKeyEquivalent(with event: NSEvent) -> Bool {
            if window?.firstResponder === self, event.modifierFlags.intersection([.shift, .option, .command, .control]) == .command,
               event.charactersIgnoringModifiers?.lowercased() == "v", receiveAttachments(from: .general) { return true }
            return super.performKeyEquivalent(with: event)
        }

        override func dragOperation(for dragInfo: any NSDraggingInfo, type: NSPasteboard.PasteboardType) -> NSDragOperation {
            if isEditable, ChatTransfer.pasteboardTypes.contains(type) { return .copy }
            return super.dragOperation(for: dragInfo, type: type)
        }

        override func performDragOperation(_ sender: any NSDraggingInfo) -> Bool {
            receiveAttachments(from: sender.draggingPasteboard) || super.performDragOperation(sender)
        }

        override func keyDown(with event: NSEvent) {
            guard isEditable, !hasMarkedText(), let owner else { super.keyDown(with: event); return }
            let modifiers = event.modifierFlags.intersection([.shift, .option, .command, .control])
            switch event.keyCode {
            case 36, 76:
                if modifiers.isEmpty || modifiers == .command { owner.submit() }
                else { insertNewlineIgnoringFieldEditor(nil) }
            case 48 where modifiers.isEmpty && owner.acceptSuggestion(): break
            case 125 where modifiers.isEmpty && owner.navigate(1): break
            case 126 where modifiers.isEmpty && owner.navigate(-1): break
            case 53 where owner.dismissSuggestions(): break
            default: super.keyDown(with: event)
            }
        }

        override func setSelectedRanges(_ ranges: [NSValue], affinity: NSSelectionAffinity, stillSelecting stillSelectingFlag: Bool) {
            super.setSelectedRanges(ranges, affinity: affinity, stillSelecting: stillSelectingFlag)
            if !hasMarkedText(), let first = ranges.first?.rangeValue {
                owner?.onSelectionChange?(first.location)
            }
        }

        override func didChangeText() {
            super.didChangeText()
            if !hasMarkedText() {
                owner?.text = string
                owner?.onSelectionChange?(selectedRange().location)
            }
            resizeEditor()
        }

        override func setFrameSize(_ newSize: NSSize) {
            let oldWidth = frame.width
            super.setFrameSize(newSize)
            if abs(oldWidth - newSize.width) > 0.5 {
                widthChangeCount += 1
                resizeEditor()
            }
        }

        func resizeEditor() {
            guard !pendingResize else { return }
            pendingResize = true
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                self.pendingResize = false
                self.measureAndUpdateHeight()
            }
        }

        private func measureAndUpdateHeight() {
            guard let layoutManager, let textContainer, let owner else { return }
            guard textContainer.containerSize.width > 1 else { return }
            layoutMeasureCount += 1
            layoutManager.ensureLayout(for: textContainer)
            var usedHeight = layoutManager.usedRect(for: textContainer).height
            let extra = layoutManager.extraLineFragmentRect
            if extra.height > 0 {
                usedHeight = max(usedHeight, extra.maxY)
            }
            let contentHeight = ceil(usedHeight) + 3
            let size = min(ChatEditor.maxEditorHeight, max(ChatEditor.minEditorHeight, contentHeight))
            if let scroll = enclosingScrollView {
                let needsScroll = contentHeight > ChatEditor.maxEditorHeight
                if scroll.hasVerticalScroller != needsScroll {
                    scroll.hasVerticalScroller = needsScroll
                }
                if !needsScroll, scroll.contentView.bounds.origin.y != 0 {
                    scroll.contentView.setBoundsOrigin(.zero)
                    scroll.reflectScrolledClipView(scroll.contentView)
                }
            }
            if abs(owner.height - size) > 0.5 {
                owner.height = size
            }
        }
    }

    func makeNSView(context: Context) -> EditorScrollView {
        let scroll = EditorScrollView()
        scroll.drawsBackground = false
        scroll.hasVerticalScroller = false
        scroll.autohidesScrollers = true
        let input = Input(frame: .zero)
        input.isRichText = false
        input.insertionPointColor = NSColor(SidebarPalette.text)
        input.allowsUndo = true
        input.drawsBackground = false
        input.isAutomaticQuoteSubstitutionEnabled = false
        input.isAutomaticDashSubstitutionEnabled = false
        input.font = .systemFont(ofSize: 16)
        input.textContainerInset = .zero
        input.textContainer?.lineFragmentPadding = 0
        input.textContainer?.widthTracksTextView = true
        input.isHorizontallyResizable = false
        input.isVerticallyResizable = true
        input.autoresizingMask = [.width]
        input.minSize = NSSize(width: 0, height: Self.minEditorHeight)
        input.maxSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
        input.setAccessibilityLabel("消息")
        scroll.documentView = input
        input.setFrameOrigin(.zero)
        return scroll
    }

    func updateNSView(_ scroll: EditorScrollView, context: Context) {
        guard let input = scroll.documentView as? Input else { return }
        input.owner = self
        if input.isEditable != isEditable {
            input.isEditable = isEditable
            input.needsDisplay = true
        }
        if input.string != text && !input.hasMarkedText() {
            input.string = text
            let loc = min(max(0, desiredCursorUTF16 ?? text.utf16.count), text.utf16.count)
            input.setSelectedRange(NSRange(location: loc, length: 0))
            input.undoManager?.removeAllActions(withTarget: input)
            input.resizeEditor()
            if scroll.hasVerticalScroller {
                input.scrollRangeToVisible(input.selectedRange())
            }
            if text.isEmpty {
                input.needsDisplay = true
            }
        }
        if input.focusRequest != focusRequest {
            input.focusRequest = focusRequest
            if isEditable {
                input.window?.makeFirstResponder(input)
            }
        }
    }
}
