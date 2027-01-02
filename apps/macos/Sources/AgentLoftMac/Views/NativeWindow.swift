import AppKit
import SwiftUI

enum LoftWindowStyle: Equatable {
    case standard
    case mediaLightbox
}

private struct WindowDismissKey: EnvironmentKey {
    static let defaultValue: @MainActor () -> Void = { NSApp.keyWindow?.performClose(nil) }
}

private struct WindowStyleKey: EnvironmentKey {
    static let defaultValue: LoftWindowStyle = .standard
}

private struct WindowTitleSetterKey: EnvironmentKey {
    static let defaultValue: @MainActor (String) -> Void = { _ in }
}

extension EnvironmentValues {
    var closeLoftWindow: @MainActor () -> Void {
        get { self[WindowDismissKey.self] }
        set { self[WindowDismissKey.self] = newValue }
    }

    var loftWindowStyle: LoftWindowStyle {
        get { self[WindowStyleKey.self] }
        set { self[WindowStyleKey.self] = newValue }
    }

    var setLoftWindowTitle: @MainActor (String) -> Void {
        get { self[WindowTitleSetterKey.self] }
        set { self[WindowTitleSetterKey.self] = newValue }
    }
}

/// Workbenches use real, independently focusable document windows. Modal forms keep their Cancel/Save sheets.
@MainActor
final class LoftPanel: NSWindow, NSWindowDelegate {
    private var onClose: (() -> Void)?
    private let chromeStyle: LoftWindowStyle
    private var trailingAccessory: NSTitlebarAccessoryViewController?

    init<Content: View>(
        title: String,
        style: LoftWindowStyle = .standard,
        titlebarTrailing: AnyView? = nil,
        content: Content,
        onClose: @escaping () -> Void
    ) {
        self.chromeStyle = style
        let mask: NSWindow.StyleMask = style == .mediaLightbox
            ? [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView]
            : [.titled, .closable, .miniaturizable, .resizable]
        super.init(contentRect: .zero, styleMask: mask, backing: .buffered, defer: false)
        isReleasedWhenClosed = false
        self.title = title
        self.onClose = onClose
        delegate = self

        if style == .mediaLightbox {
            titlebarAppearsTransparent = true
            titleVisibility = .hidden
            appearance = NSAppearance(named: .darkAqua)
            backgroundColor = NSColor(calibratedWhite: 0.08, alpha: 1)
            isMovableByWindowBackground = false
        }

        let host = install(content: content)
        let targetSize: CGSize
        if style == .mediaLightbox {
            let visible = (NSScreen.main ?? NSScreen.screens.first)?.visibleFrame
                ?? CGRect(x: 0, y: 0, width: 1440, height: 900)
            targetSize = CGSize(
                width: max(680, min(1140, (visible.width * 0.78).rounded())),
                height: max(480, min(780, (visible.height * 0.80).rounded()))
            )
        } else {
            targetSize = host.sizeThatFits(in: CGSize(width: 920, height: 640))
        }
        setContentSize(targetSize)
        center()
        if let titlebarTrailing {
            setTitlebarTrailing(titlebarTrailing)
        }
        DispatchQueue.main.async { [weak self] in
            if let self { AppScrollbarCoordinator.shared.apply(in: self) }
        }
    }

    func setTitlebarTrailing(_ view: AnyView?) {
        if let existing = trailingAccessory,
           let idx = titlebarAccessoryViewControllers.firstIndex(of: existing) {
            removeTitlebarAccessoryViewController(at: idx)
            trailingAccessory = nil
        }
        guard let view else { return }
        let controller = NSTitlebarAccessoryViewController()
        controller.layoutAttribute = .trailing
        let hosting = NSHostingView(rootView: view.tint(SidebarPalette.text))
        hosting.sizingOptions = [.intrinsicContentSize]
        hosting.setFrameSize(hosting.fittingSize)
        controller.view = hosting
        addTitlebarAccessoryViewController(controller)
        trailingAccessory = controller
    }

    func updateContent<Content: View>(title: String, content: Content) {
        self.title = title
        _ = install(content: content)
    }

    @discardableResult
    private func install<Content: View>(content: Content) -> NSHostingController<AnyView> {
        let root = AnyView(
            content
                .tint(chromeStyle == .mediaLightbox ? .white : SidebarPalette.text)
                .environment(\.closeLoftWindow, { [weak self] in self?.performClose(nil) })
                .environment(\.loftWindowStyle, chromeStyle)
                .environment(\.setLoftWindowTitle, { [weak self] newTitle in self?.title = newTitle })
        )
        let host = NSHostingController(rootView: root)
        contentViewController = host
        return host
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

private struct WindowPresentation<Panel: View, UpdateKey: Equatable>: ViewModifier {
    let title: String
    let style: LoftWindowStyle
    @Binding var presented: Bool
    let updateKey: UpdateKey
    let onDismiss: (() -> Void)?
    let panel: () -> Panel
    @ViewState private var window: LoftPanel? = nil

    func body(content: Content) -> some View {
        content
            .onChange(of: presented, initial: true) { _, value in
                if value {
                    if let existing = window {
                        existing.updateContent(title: title, content: panel())
                        existing.makeKeyAndOrderFront(nil)
                    } else {
                        let newWindow = LoftPanel(title: title, style: style, content: panel()) {
                            window = nil
                            presented = false
                            onDismiss?()
                        }
                        window = newWindow
                        newWindow.makeKeyAndOrderFront(nil)
                    }
                } else {
                    window?.close()
                }
            }
            .onChange(of: updateKey) { _, _ in
                guard presented, let existing = window else { return }
                existing.updateContent(title: title, content: panel())
                existing.makeKeyAndOrderFront(nil)
            }
            .onDisappear {
                window?.close()
                window = nil
            }
    }
}

extension View {
    func loftWindow<Panel: View>(_ title: String, isPresented: Binding<Bool>, onDismiss: (() -> Void)? = nil,
                                 @ViewBuilder content: @escaping () -> Panel) -> some View {
        modifier(WindowPresentation(title: title, style: .standard, presented: isPresented, updateKey: 0, onDismiss: onDismiss, panel: content))
    }

    func loftWindow<UpdateKey: Equatable, Panel: View>(
        _ title: String,
        isPresented: Binding<Bool>,
        updateKey: UpdateKey,
        onDismiss: (() -> Void)? = nil,
        @ViewBuilder content: @escaping () -> Panel
    ) -> some View {
        modifier(WindowPresentation(title: title, style: .standard, presented: isPresented, updateKey: updateKey, onDismiss: onDismiss, panel: content))
    }

    func loftWindow<Item: Identifiable, Panel: View>(_ title: String, item: Binding<Item?>,
                                                    @ViewBuilder content: @escaping (Item) -> Panel) -> some View {
        loftWindow(
            title,
            isPresented: Binding(get: { item.wrappedValue != nil }, set: { if !$0 { item.wrappedValue = nil } }),
            updateKey: item.wrappedValue?.id
        ) {
            if let value = item.wrappedValue { content(value) }
        }
    }

    /// Full-bleed dark translucent media lightbox window; updates live and brings to front if selection changes while open.
    func loftPhotoWindow<UpdateKey: Equatable, Panel: View>(
        _ title: String,
        isPresented: Binding<Bool>,
        updateKey: UpdateKey,
        onDismiss: (() -> Void)? = nil,
        @ViewBuilder content: @escaping () -> Panel
    ) -> some View {
        modifier(WindowPresentation(title: title, style: .mediaLightbox, presented: isPresented, updateKey: updateKey, onDismiss: onDismiss, panel: content))
    }

    func loftPhotoWindow<Panel: View>(
        _ title: String,
        isPresented: Binding<Bool>,
        onDismiss: (() -> Void)? = nil,
        @ViewBuilder content: @escaping () -> Panel
    ) -> some View {
        modifier(WindowPresentation(title: title, style: .mediaLightbox, presented: isPresented, updateKey: 0, onDismiss: onDismiss, panel: content))
    }

    func panelEdited(_ dirty: Bool) -> some View { background(PanelEditing(dirty: dirty)) }
}
