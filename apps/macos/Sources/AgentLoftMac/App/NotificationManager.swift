import AppKit
import Foundation
import LoftKit
import UserNotifications

@MainActor
final class NotificationManager: NSObject, UNUserNotificationCenterDelegate {
    static let shared = NotificationManager()

    static let approvalCategoryId = "AGENT_LOFT_APPROVAL"
    static let approvalSessionCategoryId = "AGENT_LOFT_APPROVAL_SESSION"
    static let approveOnceActionId = "APPROVE_ONCE"
    static let approveSessionActionId = "APPROVE_SESSION"
    static let denyActionId = "DENY"

    private var authorizationRequested = false
    private var categoriesRegistered = false
    private weak var fleet: FleetStore?
    private var openMainWindowAction: (() -> Void)?

    private override init() {
        super.init()
    }

    func attach(fleet: FleetStore, openMainWindow: @escaping () -> Void) {
        self.fleet = fleet
        self.openMainWindowAction = openMainWindow
        registerDelegateAndCategoriesIfPossible()
    }

    func requestAuthorizationIfNeeded() {
        guard !authorizationRequested else { return }
        authorizationRequested = true
        guard Bundle.main.bundleIdentifier != nil else { return }
        registerDelegateAndCategoriesIfPossible()
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { _, _ in }
    }

    private func registerDelegateAndCategoriesIfPossible() {
        guard Bundle.main.bundleIdentifier != nil else { return }
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        guard !categoriesRegistered else { return }
        categoriesRegistered = true

        let allowOnce = UNNotificationAction(
            identifier: Self.approveOnceActionId,
            title: "允许一次",
            options: []
        )
        let allowSession = UNNotificationAction(
            identifier: Self.approveSessionActionId,
            title: "本会话全部允许",
            options: []
        )
        let deny = UNNotificationAction(
            identifier: Self.denyActionId,
            title: "拒绝",
            options: [.destructive]
        )

        let basic = UNNotificationCategory(
            identifier: Self.approvalCategoryId,
            actions: [allowOnce, deny],
            intentIdentifiers: [],
            options: [.customDismissAction]
        )
        let withSession = UNNotificationCategory(
            identifier: Self.approvalSessionCategoryId,
            actions: [allowOnce, allowSession, deny],
            intentIdentifiers: [],
            options: [.customDismissAction]
        )
        center.setNotificationCategories([basic, withSession])
    }

    static func hasVisibleMainWindow() -> Bool {
        NSApp.windows.contains { $0.isVisible && !$0.isMiniaturized && $0.canBecomeMain && !($0 is NSPanel) }
    }

    static func approvalNotificationIdentifier(serverProfileId: String, interactionId: String) -> String {
        "loft.approval.\(serverProfileId).\(interactionId)"
    }

    func deliverIfAppropriate(title: String, body: String, threadIdentifier: String, force: Bool = false) {
        guard Bundle.main.bundleIdentifier != nil else { return }
        if !force && NSApp.isActive && Self.hasVisibleMainWindow() {
            return
        }
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        content.sound = .default
        content.threadIdentifier = threadIdentifier

        let request = UNNotificationRequest(
            identifier: "loft.\(threadIdentifier).\(Int(Date().timeIntervalSince1970))",
            content: content,
            trigger: nil
        )
        UNUserNotificationCenter.current().add(request)
    }

    /// Delivers an interactive Notification Center approval banner with quick Approve / Deny buttons.
    func deliverApprovalIfAppropriate(serverProfileId: String, serverName: String?, record: InteractionRecord, force: Bool = false) {
        guard Bundle.main.bundleIdentifier != nil else { return }
        if !force && NSApp.isActive && Self.hasVisibleMainWindow() {
            return
        }
        registerDelegateAndCategoriesIfPossible()

        let content = UNMutableNotificationContent()
        let prefix = (serverName?.isEmpty == false) ? "[\(serverName!)] " : ""
        content.title = "\(prefix)待授权：\(record.spec.title)"
        content.body = record.spec.detail?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
            ? (record.spec.detail ?? "需要你的确认")
            : "需要你的确认"
        content.sound = .default
        content.threadIdentifier = record.convKey
        content.categoryIdentifier = record.spec.allowSession == true
            ? Self.approvalSessionCategoryId
            : Self.approvalCategoryId
        content.userInfo = [
            "kind": "approval",
            "serverProfileId": serverProfileId,
            "interactionId": record.id,
            "convKey": record.convKey,
            "topicId": record.channelTopic ?? ""
        ]

        let request = UNNotificationRequest(
            identifier: Self.approvalNotificationIdentifier(serverProfileId: serverProfileId, interactionId: record.id),
            content: content,
            trigger: nil
        )
        UNUserNotificationCenter.current().add(request)
    }

    func removeDeliveredApproval(serverProfileId: String, id: String) {
        guard Bundle.main.bundleIdentifier != nil else { return }
        let identifier = Self.approvalNotificationIdentifier(serverProfileId: serverProfileId, interactionId: id)
        UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: [identifier])
    }

    func clearAllDelivered() {
        guard Bundle.main.bundleIdentifier != nil else { return }
        UNUserNotificationCenter.current().removeAllDeliveredNotifications()
    }

    // MARK: - UNUserNotificationCenterDelegate

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification
    ) async -> UNNotificationPresentationOptions {
        await MainActor.run {
            if NSApp.isActive && Self.hasVisibleMainWindow() {
                return []
            }
            return [.banner, .sound, .list]
        }
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse
    ) async {
        let actionId = response.actionIdentifier
        let userInfo = response.notification.request.content.userInfo
        let serverProfileId = userInfo["serverProfileId"] as? String
        let interactionId = userInfo["interactionId"] as? String
        let convKey = userInfo["convKey"] as? String
        let topicId = (userInfo["topicId"] as? String).flatMap { $0.isEmpty ? nil : $0 }

        await handleNotificationAction(
            actionId: actionId,
            serverProfileId: serverProfileId,
            interactionId: interactionId,
            convKey: convKey,
            topicId: topicId
        )
    }

    func handleNotificationAction(
        actionId: String,
        serverProfileId: String?,
        interactionId: String?,
        convKey: String?,
        topicId: String?
    ) async {
        guard let fleet else { return }
        if let serverProfileId, let interactionId {
            switch actionId {
            case Self.approveOnceActionId:
                await fleet.submitApproval(serverProfileId: serverProfileId, ids: [interactionId], decision: "allow-once")
                return
            case Self.approveSessionActionId:
                await fleet.submitApproval(serverProfileId: serverProfileId, ids: [interactionId], decision: "allow-session")
                return
            case Self.denyActionId:
                await fleet.submitApproval(serverProfileId: serverProfileId, ids: [interactionId], decision: "deny")
                return
            default:
                break
            }
        }

        guard actionId == UNNotificationDefaultActionIdentifier else { return }
        NSApp.activate(ignoringOtherApps: true)
        if let win = NSApp.windows.first(where: { $0.canBecomeMain && !($0 is NSPanel) }) {
            win.makeKeyAndOrderFront(nil)
        } else {
            openMainWindowAction?()
        }
        guard let serverProfileId, let convKey, !convKey.isEmpty else { return }
        let channelID = convKey.hasPrefix("ch:")
            ? convKey.split(separator: ":").dropFirst().first.map(String.init)
            : convKey.hasPrefix("channel/") ? String(convKey.dropFirst("channel/".count)) : nil
        if let channelID {
            fleet.channelTopicIdByKey["\(serverProfileId)::ch::\(channelID)"] = topicId
            await fleet.openChannel(serverProfileId: serverProfileId, channelId: channelID)
        } else {
            await fleet.openConversation(serverProfileId: serverProfileId, convKey: convKey)
        }
    }
}
