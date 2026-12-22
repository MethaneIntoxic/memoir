# Security and Privacy

## Runtime boundary

- Browser development may send sanitized photos/text to the user-configured local API. A non-local URL expands the trust boundary and is not the supported private default.
- Packaged Electron uses a loopback-only embedded runtime.
- Android/iOS inference is native and fail-closed. Mobile never falls through to HTTP.
- Android’s final merged APK is verified to contain neither `INTERNET` nor `ACCESS_NETWORK_STATE`, and neither exact-alarm permission (`SCHEDULE_EXACT_ALARM`, `USE_EXACT_ALARM`).

## Evening reminder (Android and iOS apps only)

- The reminder is optional and off until the person turns it on in Settings. It is one repeating local notification ("Memoir", "Write today down?") at a time they pick. It contains no memoir content, count or streak.
- It is made by Memoir's own `MemoirReminder` native plugin (Android `AlarmManager`, iOS `UNCalendarNotificationTrigger`). There is no server, push service, account, token, analytics or network call. The chosen time is stored on the device only (app preference `memoir.pref.reminder`, plus the platform's own alarm/notification store).
- Android permissions this feature adds. They are the only permissions the app's own `AndroidManifest.xml` declares (`tests/mobile-reminder-contract.test.mjs` enumerates them; that test reads the source manifest, so libraries can still add permissions of their own, such as AndroidX's internal receiver permission). The built APK is checked by `mobile/scripts/verify-android-apk.mjs`, which fails on `INTERNET`, `ACCESS_NETWORK_STATE`, `SCHEDULE_EXACT_ALARM` and `USE_EXACT_ALARM`:
  - `POST_NOTIFICATIONS`: needed on Android 13 and later to show any notification. It is requested at the moment the person turns the reminder on, never at launch. If they say no, the switch goes back off.
  - `RECEIVE_BOOT_COMPLETED`: lets the app set the next reminder again after the phone restarts, the app is updated, or the clock or time zone changes. The receiver is not exported and does nothing else.
- No exact-alarm permission is used. The alarm is inexact (`setAndAllowWhileIdle`), so a reminder may arrive a few minutes late. Neither permission can open a network connection.
- iOS asks for notification authorization when the person turns the reminder on. No background mode, push entitlement or Info.plist usage string is added.
- Turning the reminder off cancels the alarm and removes any shown reminder. Deleting the app removes it.

## Photo and prompt handling

- The renderer bounds source bytes, decoded pixels, dimensions, image count, and total payload, then re-encodes working copies.
- Mobile native staging accepts only bounded JPEG/PNG/WebP with matching magic bytes.
- ML Kit/Vision generates bounded labels for at most five photos. Native code deletes staged bytes and places only labels plus ordered story data in the text prompt.
- User notes/music/text are treated as quoted data. Model output cannot select paths, URLs, native actions, or share targets.

## Model handling

- Mobile assets are pinned by immutable source revision, exact size, and SHA-256.
- Android copies through a flushed `.part` file, verifies, and activates atomically in app-private storage. Prepare-time rehash repairs same-size corruption.
- iOS verifies the protected bundled resource and excludes local data from backup where configured.
- Both platforms reject unsupported memory class before inference; Android also rejects insufficient copy storage.

## Archive and export

- Saved memoirs live in IndexedDB/WebView app data. This is local but not encrypted-at-rest vault storage.
- Beside them, on the same device: unsaved work, earlier versions of a memoir, and deleted memoirs for 30 days (docs/21). "Delete now" and "Delete all memoirs" remove them; none of it goes into a backup or leaves the device.
- Archive clearing removes the app’s records but is not a forensic secure erase of OS/browser caches or prior exports.
- Export filenames, MIME types, decoded sizes, and canonical destinations are allowlisted. Native exports are written only to bounded app-private temporary directories and shared through scoped platform mechanisms.
- Exported files leave the app-private boundary and become user-managed.

## Input/output hardening

- Portable archive import enforces safe paths, entry counts/sizes, image MIME/magic/pixels, string bounds, and schema validity.
- HTML rendering escapes authored/model text and uses a restrictive preview context.
- Native bridge methods validate job ids, asset ids, tones, strings, model state, and counts before work.
- Diagnostics/smokes avoid raw photos, prompts, generated memoir text, private paths, or native exception detail.

## Claims not made

- No cloud backup, multi-user boundary, secure enclave media vault, forensic deletion, or protection from a compromised/unlocked device.
- No broad mobile privacy/release claim until physical offline traffic evidence and final iOS privacy/compliance review exist.
