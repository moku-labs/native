// Copyright 2019-2023 Tauri Programme within The Commons Conservancy
// SPDX-License-Identifier: Apache-2.0
// SPDX-License-Identifier: MIT

import Tauri
import UserNotifications

public class NotificationHandler: NSObject, NotificationHandlerProtocol {

  public weak var plugin: Plugin?

  private var notificationsMap = [String: Notification]()

  // The last tap, kept until `take_tap` collects it. didReceive runs on the main thread and the
  // command on a Tauri thread, so both go through tapLock.
  private var heldTap: ReceivedNotification?
  private let tapLock = NSLock()

  /// Returns the held tap and clears it in one step, so two calls never get the same tap.
  internal func takeTap() -> ReceivedNotification? {
    tapLock.lock()
    defer { tapLock.unlock() }
    let tap = heldTap
    heldTap = nil
    return tap
  }

  internal func saveNotification(_ key: String, _ notification: Notification) {
    notificationsMap.updateValue(notification, forKey: key)
  }

  public func requestPermissions(with completion: ((Bool, Error?) -> Void)? = nil) {
    let center = UNUserNotificationCenter.current()
    center.requestAuthorization(options: [.badge, .alert, .sound]) { (granted, error) in
      completion?(granted, error)
    }
  }

  public func checkPermissions(with completion: ((UNAuthorizationStatus) -> Void)? = nil) {
    let center = UNUserNotificationCenter.current()
    center.getNotificationSettings { settings in
      completion?(settings.authorizationStatus)
    }
  }

  public func willPresent(notification: UNNotification) -> UNNotificationPresentationOptions {
    let notificationData = toActiveNotification(notification.request)
    try? self.plugin?.trigger("notification", data: notificationData)

    if let options = notificationsMap[notification.request.identifier] {
      if options.silent ?? false {
        return UNNotificationPresentationOptions.init(rawValue: 0)
      }
    }

    return [
      .badge,
      .sound,
      .alert,
    ]
  }

  public func didReceive(response: UNNotificationResponse) {
    let originalNotificationRequest = response.notification.request
    let actionId = response.actionIdentifier

    var actionIdValue: String
    // We turn the two default actions (open/dismiss) into generic strings
    if actionId == UNNotificationDefaultActionIdentifier {
      actionIdValue = "tap"
    } else if actionId == UNNotificationDismissActionIdentifier {
      actionIdValue = "dismiss"
    } else {
      actionIdValue = actionId
    }

    var inputValue: String? = nil
    // If the type of action was for an input type, get the value
    if let inputType = response as? UNTextInputNotificationResponse {
      inputValue = inputType.userText
    }

    let received = ReceivedNotification(
      actionId: actionIdValue,
      inputValue: inputValue,
      notification: toActiveNotification(originalNotificationRequest)
    )

    // held before the event fires, so a listener that calls `take_tap` already finds it
    tapLock.lock()
    heldTap = received
    tapLock.unlock()

    try? self.plugin?.trigger("actionPerformed", data: received)
  }

  func toActiveNotification(_ request: UNNotificationRequest) -> ActiveNotification {
    // notificationsMap only holds notifications shown by this process. A reminder scheduled by an
    // earlier launch (tapped after a cold start, or arriving while the app is open) has no entry,
    // so the request itself is the source of truth and the map only adds what content cannot
    // carry (#3533).
    let saved = notificationsMap[request.identifier]
    let content = request.content
    var attachments = saved?.attachments
    if attachments == nil && !content.attachments.isEmpty {
      attachments = content.attachments.map {
        NotificationAttachment(id: $0.identifier, url: $0.url.absoluteString, options: nil)
      }
    }
    return ActiveNotification(
      // The identifier is the notification id as a string; -1 when it is not a number, as in
      // toPendingNotification.
      id: saved?.id ?? Int(request.identifier) ?? -1,
      title: content.title,
      body: content.body,
      // UNNotificationSound does not expose its name, so a sound is only known for notifications
      // shown by this process.
      sound: saved?.sound ?? "",
      actionTypeId: content.categoryIdentifier,
      attachments: attachments,
      extra: extraFromUserInfo(content.userInfo)
    )
  }

  func toPendingNotification(_ request: UNNotificationRequest) -> PendingNotification {
    return PendingNotification(
      id: Int(request.identifier) ?? -1,
      title: request.content.title,
      body: request.content.body
    )
  }
}

struct PendingNotification: Encodable {
  let id: Int
  let title: String
  let body: String
}

struct ActiveNotification: Encodable {
  let id: Int
  let title: String
  let body: String
  let sound: String
  let actionTypeId: String
  let attachments: [NotificationAttachment]?
  let extra: [String: JSONValue]?
}

struct ReceivedNotification: Encodable {
  let actionId: String
  let inputValue: String?
  let notification: ActiveNotification
}
