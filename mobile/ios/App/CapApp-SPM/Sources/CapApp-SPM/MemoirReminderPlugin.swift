import Capacitor
import Foundation
import UserNotifications

/// The evening reminder: one repeating local notification at a time the person picks.
/// It uses only the system's local notifications (UserNotifications). No network, no push service,
/// no background mode. The person is asked for permission when they turn the reminder on.
@objc(MemoirReminderPlugin)
public final class MemoirReminderPlugin: CAPPlugin, CAPBridgedPlugin, NotificationHandlerProtocol {
    public let identifier = "MemoirReminderPlugin"
    public let jsName = "MemoirReminder"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "checkPermission", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "requestPermission", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "schedule", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "cancel", returnType: CAPPluginReturnPromise)
    ]

    private static let requestIdentifier = "local.memoir.mobile.reminder"
    private static let openedEvent = "reminderOpened"

    override public func load() {
        // Taps on the reminder come through Capacitor's notification router.
        bridge?.notificationRouter.localNotificationHandler = self
    }

    @objc public func checkPermission(_ call: CAPPluginCall) {
        UNUserNotificationCenter.current().getNotificationSettings { settings in
            call.resolve(["granted": Self.allowsAlerts(settings.authorizationStatus)])
        }
    }

    @objc public func requestPermission(_ call: CAPPluginCall) {
        let center = UNUserNotificationCenter.current()
        center.getNotificationSettings { settings in
            switch settings.authorizationStatus {
            case .notDetermined:
                center.requestAuthorization(options: [.alert]) { granted, _ in
                    call.resolve(["granted": granted])
                }
            default:
                // Already answered. The system asks only once, so the answer stands.
                call.resolve(["granted": Self.allowsAlerts(settings.authorizationStatus)])
            }
        }
    }

    @objc public func schedule(_ call: CAPPluginCall) {
        guard let hour = call.getInt("hour"), let minute = call.getInt("minute"),
              (0...23).contains(hour), (0...59).contains(minute) else {
            call.reject("native-reminder-invalid-time")
            return
        }

        let content = UNMutableNotificationContent()
        content.title = "Memoir"
        content.body = "Write today down?"
        content.sound = nil

        // No time zone is set, so the reminder follows the device's local time, including after travel.
        var time = DateComponents()
        time.hour = hour
        time.minute = minute
        let trigger = UNCalendarNotificationTrigger(dateMatching: time, repeats: true)
        let request = UNNotificationRequest(identifier: Self.requestIdentifier, content: content, trigger: trigger)

        let center = UNUserNotificationCenter.current()
        // Adding a request with the same identifier replaces the earlier one, so there is only ever one reminder.
        center.add(request) { error in
            if error != nil {
                call.reject("native-reminder-failed")
            } else {
                call.resolve()
            }
        }
    }

    @objc public func cancel(_ call: CAPPluginCall) {
        let center = UNUserNotificationCenter.current()
        center.removePendingNotificationRequests(withIdentifiers: [Self.requestIdentifier])
        center.removeDeliveredNotifications(withIdentifiers: [Self.requestIdentifier])
        call.resolve()
    }

    // MARK: NotificationHandlerProtocol

    /// While the app is open the reminder stays quiet.
    public func willPresent(notification: UNNotification) -> UNNotificationPresentationOptions {
        []
    }

    public func didReceive(response: UNNotificationResponse) {
        guard response.notification.request.identifier == Self.requestIdentifier,
              response.actionIdentifier == UNNotificationDefaultActionIdentifier else {
            return
        }
        // Kept until the page is listening, so a tap that starts the app is not lost.
        notifyListeners(Self.openedEvent, data: [:], retainUntilConsumed: true)
    }

    private static func allowsAlerts(_ status: UNAuthorizationStatus) -> Bool {
        switch status {
        case .authorized, .provisional, .ephemeral:
            return true
        default:
            return false
        }
    }
}
