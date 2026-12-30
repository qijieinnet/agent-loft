import AppKit
import SwiftUI

/// Use AppKit for IME composition, plain-text paste and Return vs Shift-Return.
struct ChatEditor: NSViewRepresentable {
    @Binding var text: String
    @Binding var height: CGFloat
    let placeholder: String
    let submit: () -> Void
    let navigate: (Int) -> Bool
    let dismissSuggestions: () -> Bool
    let pasteImage: (Data) -> Void
    let addFiles: ([URL]) -> Void
    let focusRequest: Int

    final class Input: NSTextView {
        var owner: ChatEditor?
        var focusRequest = 0

        override func draw(_ dirtyRect: NSRect) {
            super.draw(dirtyRect)
            if string.isEmpty, let owner {
                (owner.placeholder as NSString).draw(at: .zero, withAttributes: [
                    .font: NSFont.systemFont(ofSize: 16), .foregroundColor: NSColor.placeholderTextColor
                ])
            }
        }

        override func paste(_ sender: Any?) {
            let board = NSPasteboard.general
            if let urls = board.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL],
               !urls.isEmpty {
                owner?.addFiles(urls)
            } else if let data = board.data(forType: .png) {
                owner?.pasteImage(data)
            } else if board.string(forType: .string) == nil, let tiff = board.data(forType: .tiff),
                      let data = NSBitmapImageRep(data: tiff)?.representation(using: .png, properties: [:]) {
                owner?.pasteImage(data)
            } else {
                super.pasteAsPlainText(sender)
            }
        }

        override func keyDown(with event: NSEvent) {
            guard !hasMarkedText(), let owner else { super.keyDown(with: event); return }
            let modifiers = event.modifierFlags.intersection([.shift, .option, .command, .control])
            switch event.keyCode {
            case 36, 76:
                if modifiers.isEmpty || modifiers == .command { owner.submit() }
                else { insertNewlineIgnoringFieldEditor(nil) }
            case 125 where modifiers.isEmpty && owner.navigate(1): break
            case 126 where modifiers.isEmpty && owner.navigate(-1): break
            case 53 where owner.dismissSuggestions(): break
            default: super.keyDown(with: event)
            }
        }

        override func didChangeText() {
            super.didChangeText()
            if !hasMarkedText() { owner?.text = string }
            resizeEditor()
        }

        override func setFrameSize(_ newSize: NSSize) {
            let oldWidth = frame.width
            super.setFrameSize(newSize)
            if oldWidth != newSize.width { resizeEditor() }
        }

        func resizeEditor() {
            DispatchQueue.main.async { [weak self] in
                guard let self, let layoutManager, let textContainer, let owner else { return }
                layoutManager.ensureLayout(for: textContainer)
                let size = min(180, max(26, ceil(layoutManager.usedRect(for: textContainer).height) + 3))
                if owner.height != size { owner.height = size }
            }
        }
    }

    func makeNSView(context: Context) -> NSScrollView {
        let scroll = NSScrollView()
        scroll.drawsBackground = false
        scroll.hasVerticalScroller = true
        scroll.autohidesScrollers = true
        let input = Input(frame: .zero)
        input.isRichText = false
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
        input.minSize = NSSize(width: 0, height: 26)
        input.maxSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
        input.setAccessibilityLabel("消息")
        scroll.documentView = input
        return scroll
    }

    func updateNSView(_ scroll: NSScrollView, context: Context) {
        guard let input = scroll.documentView as? Input else { return }
        input.owner = self
        if input.string != text && !input.hasMarkedText() {
            input.string = text
            input.setSelectedRange(NSRange(location: text.utf16.count, length: 0))
            input.undoManager?.removeAllActions(withTarget: input)
            input.resizeEditor()
            input.scrollRangeToVisible(input.selectedRange())
        }
        if input.focusRequest != focusRequest {
            input.focusRequest = focusRequest
            input.window?.makeFirstResponder(input)
        }
    }
}
