import AppKit
import SwiftUI

private struct WindowDismissKey: EnvironmentKey {
    static let defaultValue: @MainActor () -> Void = { NSApp.keyWindow?.performClose(nil) }
}

extension EnvironmentValues {
    var closeLoftWindow: @MainActor () -> Void {
        get { self[WindowDismissKey.self] }
        set { self[WindowDismissKey.self] = newValue }
    }
}

/// Workbenches use real, independently focusable document windows. Modal forms keep their Cancel/Save sheets.
@MainActor
final class LoftPanel: NSWindow, NSWindowDelegate {
    private var onClose: (() -> Void)?

    init<Content: View>(title: String, content: Content, onClose: @escaping () -> Void) {
        super.init(contentRect: .zero, styleMask: [.titled, .closable, .miniaturizable, .resizable],
                   backing: .buffered, defer: false)
        isReleasedWhenClosed = false
        self.title = title
        self.onClose = onClose
        delegate = self
        let root = content.tint(SidebarPalette.text).environment(\.closeLoftWindow, { [weak self] in self?.performClose(nil) })
        let host = NSHostingController(rootView: root)
        contentViewController = host
        setContentSize(host.sizeThatFits(in: CGSize(width: 920, height: 640)))
        center()
    }

    override func cancelOperation(_ sender: Any?) { performClose(sender) }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        guard attachedSheet == nil else { return false }
        guard isDocumentEdited else { return true }
        let alert = NSAlert()
        alert.messageText = "有修改还没保存"
        alert.informativeText = "关闭窗口将丢弃未保存的更改。"
        alert.addButton(withTitle: "继续编辑")
        alert.addButton(withTitle: "放弃更改").hasDestructiveAction = true
        alert.beginSheetModal(for: self) { [weak self] choice in
            if choice == .alertSecondButtonReturn { self?.close() }
        }
        return false
    }

    func windowWillClose(_ notification: Notification) {
        let callback = onClose
        onClose = nil
        callback?()
        contentViewController = nil
    }
}

private struct PanelEditing: NSViewRepresentable {
    let dirty: Bool
    func makeNSView(context: Context) -> NSView { NSView() }
    func updateNSView(_ view: NSView, context: Context) { view.window?.isDocumentEdited = dirty }
}

private struct WindowPresentation<Panel: View>: ViewModifier {
    let title: String
    @Binding var presented: Bool
    let onDismiss: (() -> Void)?
    let panel: () -> Panel
    @ViewState private var window: LoftPanel? = nil

    func body(content: Content) -> some View {
        content.onChange(of: presented, initial: true) { _, value in
            if value {
                let newWindow = LoftPanel(title: title, content: panel()) {
                    window = nil
                    presented = false
                    onDismiss?()
                }
                window = newWindow
                newWindow.makeKeyAndOrderFront(nil)
            } else { window?.close() }
        }
    }
}

extension View {
    func loftWindow<Panel: View>(_ title: String, isPresented: Binding<Bool>, onDismiss: (() -> Void)? = nil,
                                 @ViewBuilder content: @escaping () -> Panel) -> some View {
        modifier(WindowPresentation(title: title, presented: isPresented, onDismiss: onDismiss, panel: content))
    }

    func loftWindow<Item: Identifiable, Panel: View>(_ title: String, item: Binding<Item?>,
                                                    @ViewBuilder content: @escaping (Item) -> Panel) -> some View {
        loftWindow(title, isPresented: Binding(get: { item.wrappedValue != nil }, set: { if !$0 { item.wrappedValue = nil } })) {
            if let value = item.wrappedValue { content(value) }
        }
    }

    func panelEdited(_ dirty: Bool) -> some View { background(PanelEditing(dirty: dirty)) }
}
