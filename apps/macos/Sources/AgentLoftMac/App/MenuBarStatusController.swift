import AppKit
import CryptoKit
import Observation
import SwiftUI

/// Manages independent macOS menu bar (`NSStatusItem`) icons so each subscription quota and host
/// resource ring sits as its own natively `⌘`-draggable item with persistent position (`autosaveName`),
/// hover-to-peek floating popover (`NSPanel` with vibrancy), click-to-pin, double-click to show main
/// window, and right-click context menu — matching Electron `desktop/src/tray.js`.
@MainActor
final class MenuBarStatusController: NSObject {
    static let shared = MenuBarStatusController()

    private static let popoverWidth: CGFloat = 344
    private static let peekDelayNs: UInt64 = 150_000_000
    private static let leaveDelayNs: UInt64 = 260_000_000

    @MainActor
    private final class ManagedItem: NSObject {
        let key: String
        let statusItem: NSStatusItem
        var signature: String
        var trackingArea: NSTrackingArea?
        weak var owner: MenuBarStatusController?

        init(key: String, statusItem: NSStatusItem, signature: String, owner: MenuBarStatusController) {
            self.key = key
            self.statusItem = statusItem
            self.signature = signature
            self.owner = owner
            super.init()
            installInteractions()
        }

        private func installInteractions() {
            guard let button = statusItem.button else { return }
            button.target = self
            button.action = #selector(handleButtonAction(_:))
            button.sendAction(on: [.leftMouseDown, .leftMouseUp, .rightMouseUp])
            let area = NSTrackingArea(
                rect: .zero,
                options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect],
                owner: self,
                userInfo: nil
            )
            button.addTrackingArea(area)
            trackingArea = area
        }

        func tearDown() {
            if let area = trackingArea, let button = statusItem.button {
                button.removeTrackingArea(area)
            }
            trackingArea = nil
            NSStatusBar.system.removeStatusItem(statusItem)
        }

        @objc private func handleButtonAction(_ sender: Any?) {
            guard let event = NSApp.currentEvent else {
                owner?.handleClick(item: self, clickCount: 1, commandHeld: false)
                return
            }
            switch event.type {
            case .leftMouseDown:
                if event.modifierFlags.contains(.command) {
                    owner?.handleCommandDragStart()
                }
            case .leftMouseUp:
                owner?.handleClick(
                    item: self,
                    clickCount: event.clickCount,
                    commandHeld: event.modifierFlags.contains(.command)
                )
            case .rightMouseUp:
                owner?.handleRightClick(item: self)
            default:
                break
            }
        }

        @objc func mouseEntered(with event: NSEvent) {
            owner?.handleMouseEntered(item: self)
        }

        @objc func mouseExited(with event: NSEvent) {
            owner?.handleMouseExited()
        }
    }

    private final class FloatingPopoverPanel: NSPanel {
        override var canBecomeKey: Bool { true }
        override var canBecomeMain: Bool { false }
    }

    private final class PanelHoverView: NSVisualEffectView {
        var onEnter: (() -> Void)?
        var onExit: (() -> Void)?
        private var tracking: NSTrackingArea?

        override func updateTrackingAreas() {
            super.updateTrackingAreas()
            if let tracking { removeTrackingArea(tracking) }
            let area = NSTrackingArea(
                rect: .zero,
                options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect],
                owner: self,
                userInfo: nil
            )
            addTrackingArea(area)
            tracking = area
        }

        override func mouseEntered(with event: NSEvent) { onEnter?() }
        override func mouseExited(with event: NSEvent) { onExit?() }
    }

    private weak var fleet: FleetStore?
    private var openMainWindowAction: (() -> Void)?
    private var openSettingsAction: (() -> Void)?

    private var managedItems: [String: ManagedItem] = [:]
    private var defaultItem: ManagedItem?
    private var alertItem: ManagedItem?

    private var panel: FloatingPopoverPanel?
    private var hostingView: NSHostingView<MenuBarView>?
    private weak var activeAnchorItem: ManagedItem?
    private weak var pendingPeekItem: ManagedItem?
    private var isPeeking = false
    private var peekTask: Task<Void, Never>?
    private var leaveTask: Task<Void, Never>?
    private var globalClickMonitor: Any?
    private var localClickMonitor: Any?
    private var isObserving = false
    private var continuity = MenuBarContinuity()
    private var expiryTask: Task<Void, Never>?

    func attach(
        fleet: FleetStore,
        openMainWindow: @escaping () -> Void,
        openSettings: @escaping () -> Void
    ) {
        self.fleet = fleet
        self.openMainWindowAction = openMainWindow
        self.openSettingsAction = openSettings
        reconcileStatusItems()
        if !isObserving {
            isObserving = true
            startObservationLoop()
        }
    }

    /// Stable deterministic autosave key per ring so macOS remembers `⌘`-dragged menu bar positions.
    static func autosaveName(for key: String) -> String {
        let digest = SHA256.hash(data: Data("agent-loft:menubar:\(key)".utf8))
        let hex = digest.prefix(8).map { String(format: "%02x", $0) }.joined()
        return "AgentLoft.Bar.\(hex)"
    }

    private func startObservationLoop() {
        guard fleet != nil else {
            isObserving = false
            return
        }
        withObservationTracking {
            guard let fleet = self.fleet else { return }
            _ = MenuBarContinuity.Selection(fleet)
            _ = fleet.menuBarRingItems
            _ = fleet.totalPendingApprovals
            _ = fleet.showUsedQuota
        } onChange: { [weak self] in
            Task { @MainActor [weak self] in
                guard let self else { return }
                self.reconcileStatusItems()
                self.startObservationLoop()
            }
        }
    }

    func reconcileStatusItems() {
        guard let fleet else { return }
        let items = continuity.resolve(fleet.menuBarRingItems, selection: .init(fleet))
        expiryTask?.cancel()
        if let expiry = continuity.nextUpdate {
            expiryTask = Task { [weak self] in
                do { try await Task.sleep(until: expiry, clock: .continuous) } catch { return }
                self?.reconcileStatusItems()
            }
        }
        let pending = fleet.totalPendingApprovals

        if items.isEmpty {
            // Remove any ring & alert items and show the fallback brand mark.
            for (_, entry) in managedItems { entry.tearDown() }
            managedItems.removeAll()
            alertItem?.tearDown()
            alertItem = nil

            let sig = "default:\(pending > 0 ? 1 : 0)"
            if let existing = defaultItem {
                if existing.signature != sig {
                    existing.statusItem.button?.image = AgentLoftLogoImage.menuBarTemplate(alert: pending > 0)
                    existing.signature = sig
                }
            } else {
                let statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
                statusItem.autosaveName = Self.autosaveName(for: "default")
                statusItem.button?.image = AgentLoftLogoImage.menuBarTemplate(alert: pending > 0)
                statusItem.button?.imagePosition = .imageOnly
                statusItem.button?.toolTip = nil
                defaultItem = ManagedItem(key: "default", statusItem: statusItem, signature: sig, owner: self)
            }
            return
        }

        // Hide fallback default icon once independent ring icons are active.
        if let def = defaultItem {
            def.tearDown()
            defaultItem = nil
        }

        // Reconcile optional pending-approval alert badge as its own status item.
        if pending > 0 {
            let sig = "alert:\(pending)"
            if alertItem == nil {
                let statusItem = NSStatusBar.system.statusItem(withLength: 22)
                statusItem.autosaveName = Self.autosaveName(for: "alert")
                let img = NSImage(systemSymbolName: "bell.badge.fill", accessibilityDescription: "\(pending) 待审批")
                img?.isTemplate = true
                statusItem.button?.image = img
                statusItem.button?.imagePosition = .imageOnly
                alertItem = ManagedItem(key: "alert", statusItem: statusItem, signature: sig, owner: self)
            } else {
                alertItem?.signature = sig
            }
        } else if let existingAlert = alertItem {
            existingAlert.tearDown()
            alertItem = nil
        }

        let wantedKeys = Set(items.map(\.id))
        for (key, entry) in managedItems where !wantedKeys.contains(key) {
            if activeAnchorItem === entry { activeAnchorItem = nil }
            if pendingPeekItem === entry { pendingPeekItem = nil }
            entry.tearDown()
            managedItems.removeValue(forKey: key)
        }

        // Create/update one independent NSStatusItem per ring.
        // Reverse insertion order so default placement reads naturally left-to-right before user `⌘`-drags.
        for item in items.reversed() {
            if let existing = managedItems[item.id] {
                let waiting = continuity.waiting.contains(item.id)
                let signature = waiting ? "waiting" : item.signature
                if existing.signature != signature {
                    let button = existing.statusItem.button
                    button?.image = UsageRingImage.image([item.ring], waiting: waiting)
                    button?.toolTip = waiting ? item.ring.title + " · 等待读数" : nil
                    existing.signature = signature
                }
            } else {
                let statusItem = NSStatusBar.system.statusItem(withLength: 24)
                statusItem.autosaveName = Self.autosaveName(for: item.id)
                statusItem.button?.image = UsageRingImage.image([item.ring])
                statusItem.button?.imagePosition = .imageOnly
                statusItem.button?.toolTip = nil
                managedItems[item.id] = ManagedItem(
                    key: item.id,
                    statusItem: statusItem,
                    signature: item.signature,
                    owner: self
                )
            }
        }

        if let panel, panel.isVisible, activeAnchorItem == nil {
            activeAnchorItem = firstLiveItem()
            positionPanel()
        }
    }

    // MARK: - Pointer & Click Handling

    private func handleMouseEntered(item: ManagedItem) {
        leaveTask?.cancel()
        peekTask?.cancel()
        pendingPeekItem = nil

        if let panel, panel.isVisible {
            if isPeeking && activeAnchorItem !== item {
                activeAnchorItem = item
                positionPanel()
            }
            return
        }

        pendingPeekItem = item
        peekTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: Self.peekDelayNs)
            guard let self, !Task.isCancelled, self.pendingPeekItem === item else { return }
            self.pendingPeekItem = nil
            self.showPopover(anchor: item, peek: true)
        }
    }

    private func handleMouseExited() {
        peekTask?.cancel()
        pendingPeekItem = nil
        guard isPeeking else { return }
        scheduleLeaveCheck()
    }

    private func handleCommandDragStart() {
        peekTask?.cancel()
        leaveTask?.cancel()
        pendingPeekItem = nil
        hidePopover()
    }

    private func handleClick(item: ManagedItem, clickCount: Int, commandHeld: Bool) {
        peekTask?.cancel()
        leaveTask?.cancel()
        pendingPeekItem = nil
        if commandHeld { return }

        if clickCount >= 2 {
            hidePopover()
            openMainWindow()
            return
        }

        if let panel, panel.isVisible && !isPeeking && activeAnchorItem === item {
            hidePopover()
        } else {
            showPopover(anchor: item, peek: false)
        }
    }

    private func handleRightClick(item: ManagedItem) {
        peekTask?.cancel()
        leaveTask?.cancel()
        pendingPeekItem = nil
        hidePopover()

        let menu = NSMenu()
        let openItem = NSMenuItem(title: "打开 Agent Loft", action: #selector(menuOpenMain), keyEquivalent: "")
        openItem.target = self
        menu.addItem(openItem)

        let settingsItem = NSMenuItem(title: "设置…", action: #selector(menuOpenSettings), keyEquivalent: ",")
        settingsItem.target = self
        menu.addItem(settingsItem)

        let refreshItem = NSMenuItem(title: "立即刷新额度与资源", action: #selector(menuRefreshAll), keyEquivalent: "")
        refreshItem.target = self
        menu.addItem(refreshItem)

        menu.addItem(.separator())

        let quitItem = NSMenuItem(title: "退出 Agent Loft", action: #selector(menuQuit), keyEquivalent: "q")
        quitItem.target = self
        menu.addItem(quitItem)

        if let button = item.statusItem.button {
            menu.popUp(positioning: nil, at: NSPoint(x: 0, y: button.bounds.height + 4), in: button)
        }
    }

    @objc private func menuOpenMain() { openMainWindow() }
    @objc private func menuOpenSettings() { openSettingsWindow() }
    @objc private func menuQuit() { NSApp.terminate(nil) }

    @objc private func menuRefreshAll() {
        guard let fleet else { return }
        Task {
            for profile in fleet.profiles where fleet.statuses[profile.id]?.isConnected == true {
                await fleet.refreshQuota(for: profile.id, force: true)
                await fleet.refreshMetrics(for: profile.id)
            }
        }
    }

    private func openMainWindow() {
        NSApp.activate(ignoringOtherApps: true)
        NotificationManager.shared.clearAllDelivered()
        if let win = NSApp.windows.first(where: { $0.canBecomeMain && !($0 is NSPanel) }) {
            win.makeKeyAndOrderFront(nil)
        } else {
            openMainWindowAction?()
        }
    }

    private func openSettingsWindow() {
        NSApp.activate(ignoringOtherApps: true)
        openSettingsAction?()
    }

    // MARK: - Floating Vibrancy Popover Panel

    private func ensurePanel() -> FloatingPopoverPanel? {
        if let panel { return panel }
        guard let fleet else { return nil }

        let panel = FloatingPopoverPanel(
            contentRect: NSRect(x: 0, y: 0, width: Self.popoverWidth, height: 320),
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.level = .statusBar
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient]
        panel.isMovableByWindowBackground = false
        panel.hidesOnDeactivate = false

        let effect = PanelHoverView(frame: NSRect(x: 0, y: 0, width: Self.popoverWidth, height: 320))
        effect.material = .popover
        effect.blendingMode = .behindWindow
        effect.state = .active
        effect.wantsLayer = true
        effect.layer?.cornerRadius = 12
        effect.layer?.masksToBounds = true
        effect.layer?.borderWidth = 0.5
        effect.layer?.borderColor = NSColor.separatorColor.withAlphaComponent(0.35).cgColor
        effect.onEnter = { [weak self] in
            self?.leaveTask?.cancel()
        }
        effect.onExit = { [weak self] in
            guard let self, self.isPeeking else { return }
            self.scheduleLeaveCheck()
        }

        let rootView = MenuBarView(
            fleet: fleet,
            onOpenServer: { [weak self] serverId in
                if let serverId {
                    fleet.switchServer(to: serverId)
                }
                self?.hidePopover()
                self?.openMainWindow()
            },
            onOpenSettings: { [weak self] in
                self?.hidePopover()
                self?.openSettingsWindow()
            },
            onPreferredHeightChange: { [weak self] in
                self?.resizeAndPositionPanel()
            }
        )

        let hosting = NSHostingView(rootView: rootView)
        hosting.translatesAutoresizingMaskIntoConstraints = false
        effect.addSubview(hosting)
        NSLayoutConstraint.activate([
            hosting.leadingAnchor.constraint(equalTo: effect.leadingAnchor),
            hosting.trailingAnchor.constraint(equalTo: effect.trailingAnchor),
            hosting.topAnchor.constraint(equalTo: effect.topAnchor),
            hosting.bottomAnchor.constraint(equalTo: effect.bottomAnchor),
        ])

        panel.contentView = effect
        self.panel = panel
        self.hostingView = hosting
        return panel
    }

    private func showPopover(anchor: ManagedItem, peek: Bool) {
        guard let panel = ensurePanel() else { return }
        activeAnchorItem = anchor
        isPeeking = peek
        resizeAndPositionPanel()

        if peek {
            panel.orderFront(nil)
            removeClickMonitors()
        } else {
            NSApp.activate(ignoringOtherApps: true)
            panel.makeKeyAndOrderFront(nil)
            installClickMonitors()
        }

        if let fleet {
            Task {
                for profile in fleet.profiles where fleet.statuses[profile.id]?.isConnected == true {
                    await fleet.refreshMetrics(for: profile.id)
                    if fleet.quotasByServer[profile.id] == nil {
                        await fleet.refreshQuota(for: profile.id)
                    }
                }
            }
        }
    }

    func hidePopover() {
        peekTask?.cancel()
        leaveTask?.cancel()
        pendingPeekItem = nil
        isPeeking = false
        removeClickMonitors()
        panel?.orderOut(nil)
    }

    private func resizeAndPositionPanel() {
        guard let panel, let hostingView else { return }
        hostingView.layoutSubtreeIfNeeded()
        let fitting = hostingView.fittingSize
        let height = min(560, max(180, ceil(fitting.height)))
        let width = Self.popoverWidth
        panel.setContentSize(NSSize(width: width, height: height))
        positionPanel()
    }

    private func positionPanel() {
        guard let panel else { return }
        let anchor = activeAnchorItem ?? firstLiveItem()
        guard let button = anchor?.statusItem.button,
              let buttonWindow = button.window else { return }
        let buttonRect = buttonWindow.convertToScreen(button.convert(button.bounds, to: nil))
        let screen = buttonWindow.screen ?? NSScreen.main
        let visible = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let size = panel.frame.size
        var x = round(buttonRect.midX - size.width / 2)
        x = max(visible.minX + 8, min(visible.maxX - size.width - 8, x))
        let y = round(buttonRect.minY - size.height - 4)
        panel.setFrameOrigin(NSPoint(x: x, y: max(visible.minY + 8, y)))
    }

    private func scheduleLeaveCheck() {
        leaveTask?.cancel()
        leaveTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: Self.leaveDelayNs)
            guard let self, !Task.isCancelled, self.isPeeking else { return }
            let loc = NSEvent.mouseLocation
            if let panel = self.panel, panel.isVisible, panel.frame.insetBy(dx: -4, dy: -6).contains(loc) {
                return
            }
            if self.isPointInsideAnyStatusItem(loc) {
                return
            }
            self.hidePopover()
        }
    }

    private func isPointInsideAnyStatusItem(_ point: NSPoint) -> Bool {
        var all: [ManagedItem] = Array(managedItems.values)
        if let defaultItem { all.append(defaultItem) }
        if let alertItem { all.append(alertItem) }
        for item in all {
            guard let button = item.statusItem.button, let win = button.window else { continue }
            let rect = win.convertToScreen(button.convert(button.bounds, to: nil)).insetBy(dx: -2, dy: -4)
            if rect.contains(point) { return true }
        }
        return false
    }

    private func firstLiveItem() -> ManagedItem? {
        managedItems.values.first ?? alertItem ?? defaultItem
    }

    private func installClickMonitors() {
        removeClickMonitors()
        globalClickMonitor = NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown]) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self, let panel = self.panel, panel.isVisible else { return }
                let loc = NSEvent.mouseLocation
                if !panel.frame.contains(loc) && !self.isPointInsideAnyStatusItem(loc) {
                    self.hidePopover()
                }
            }
        }
        localClickMonitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown]) { [weak self] event in
            if let self, let panel = self.panel, panel.isVisible,
               event.window !== panel,
               !self.isPointInsideAnyStatusItem(NSEvent.mouseLocation) {
                self.hidePopover()
            }
            return event
        }
    }

    private func removeClickMonitors() {
        if let globalClickMonitor {
            NSEvent.removeMonitor(globalClickMonitor)
            self.globalClickMonitor = nil
        }
        if let localClickMonitor {
            NSEvent.removeMonitor(localClickMonitor)
            self.localClickMonitor = nil
        }
    }
}
