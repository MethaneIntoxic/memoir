import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { nativeBridgeContracts } from '../packages/memoir-core/index.mjs'

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8')

const androidMain = '../mobile/android/app/src/main/'
const javaDirectory = `${androidMain}java/local/memoir/mobile/`

/**
 * Every permission the app's own AndroidManifest.xml may declare. Adding one is a decision, so it is listed here.
 * This reads the source manifest, not the merged one: libraries can add permissions of their own (AndroidX adds a
 * DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION, for instance). The built APK is checked by mobile/scripts/verify-android-apk.mjs,
 * which rejects INTERNET, ACCESS_NETWORK_STATE and both exact-alarm permissions.
 */
const allowedAndroidPermissions = [
  // Voice notes (docs/04): asked when Record is pressed; Capacitor's WebView needs the two audio ones together.
  'android.permission.MODIFY_AUDIO_SETTINGS',
  'android.permission.POST_NOTIFICATIONS',
  'android.permission.RECEIVE_BOOT_COMPLETED',
  'android.permission.RECORD_AUDIO',
]
/** Permissions the app removes from the merged manifest, because a library would otherwise add them. */
const removedAndroidPermissions = [
  'android.permission.ACCESS_NETWORK_STATE',
  'android.permission.INTERNET',
]

function declaredPermissions(manifest) {
  // Comments can mention a permission; only real elements count.
  const withoutComments = manifest.replace(/<!--[\s\S]*?-->/g, '')
  return [...withoutComments.matchAll(/<uses-permission\b[^>]*>/g)].map((match) => {
    const element = match[0]
    return {
      name: element.match(/android:name="([^"]+)"/)?.[1],
      removed: /tools:node="remove"/.test(element),
    }
  })
}

test('the app manifest declares exactly the allowed permissions and removes the network ones', () => {
  const permissions = declaredPermissions(read(`${androidMain}AndroidManifest.xml`))
  const added = permissions.filter((permission) => !permission.removed).map((permission) => permission.name).sort()
  const removed = permissions.filter((permission) => permission.removed).map((permission) => permission.name).sort()

  assert.deepEqual(added, allowedAndroidPermissions)
  assert.deepEqual(removed, removedAndroidPermissions)
})

test('the app manifest asks for no exact alarm, no network and no wake lock, and the APK verifier enforces the forbidden list', () => {
  const manifest = read(`${androidMain}AndroidManifest.xml`).replace(/<!--[\s\S]*?-->/g, '')
  for (const name of ['SCHEDULE_EXACT_ALARM', 'USE_EXACT_ALARM', 'WAKE_LOCK', 'FOREGROUND_SERVICE', 'ACCESS_NETWORK_STATE', 'INTERNET']) {
    const declaration = new RegExp(`<uses-permission\\b(?![^>]*tools:node="remove")[^>]*android\\.permission\\.${name}"`)
    assert.doesNotMatch(manifest, declaration, `${name} must not be requested`)
  }

  const verifier = read('../mobile/scripts/verify-android-apk.mjs')
  for (const name of ['INTERNET', 'ACCESS_NETWORK_STATE', 'SCHEDULE_EXACT_ALARM', 'USE_EXACT_ALARM']) {
    assert.match(verifier, new RegExp(`'android\\.permission\\.${name}'`))
  }

  const scheduler = read(`${javaDirectory}MemoirReminderScheduler.java`)
  assert.match(scheduler, /setAndAllowWhileIdle/)
  assert.doesNotMatch(scheduler, /setExact|setAlarmClock|canScheduleExactAlarms/)
  for (const file of ['MemoirReminderScheduler.java', 'MemoirReminderPlugin.java', 'MemoirReminderReceiver.java']) {
    assert.doesNotMatch(read(`${javaDirectory}${file}`), /java\.net|HttpURLConnection|okhttp|WebView|android\.net\./i, `${file} must not use the network`)
  }
})

test('a voice note needs the microphone usage text on iOS, and the hardware stays optional on Android', () => {
  assert.match(read('../mobile/ios/App/App/Info.plist'), /<key>NSMicrophoneUsageDescription<\/key>\s*<string>[^<]+<\/string>/)
  assert.match(read(`${androidMain}AndroidManifest.xml`), /android\.hardware\.microphone" android:required="false"/)
})

test('the reminder receiver is private and listens only for system events that need the alarm set again', () => {
  const manifest = read(`${androidMain}AndroidManifest.xml`)
  const receiver = manifest.match(/<receiver\b[\s\S]*?<\/receiver>/)?.[0] ?? ''

  assert.match(receiver, /android:name="\.MemoirReminderReceiver"/)
  assert.match(receiver, /android:exported="false"/)
  const actions = [...receiver.matchAll(/<action android:name="([^"]+)"/g)].map((match) => match[1]).sort()
  assert.deepEqual(actions, [
    'android.intent.action.BOOT_COMPLETED',
    'android.intent.action.MY_PACKAGE_REPLACED',
    'android.intent.action.TIMEZONE_CHANGED',
    'android.intent.action.TIME_SET',
  ])
  assert.equal([...manifest.matchAll(/<receiver\b/g)].length, 1)
})

test('android registers the reminder plugin and shows plain text', () => {
  const activity = read(`${javaDirectory}MainActivity.java`)
  const plugin = read(`${javaDirectory}MemoirReminderPlugin.java`)
  const scheduler = read(`${javaDirectory}MemoirReminderScheduler.java`)
  const strings = read(`${androidMain}res/values/strings.xml`)

  assert.match(activity, /registerPlugin\(MemoirReminderPlugin\.class\)/)
  assert.match(plugin, /@CapacitorPlugin\(\s*name = "MemoirReminder"/)
  assert.match(plugin, /Manifest\.permission\.POST_NOTIFICATIONS/)
  for (const method of nativeBridgeContracts.MemoirReminder) {
    assert.match(plugin, new RegExp(`public void ${method}\\(PluginCall call\\)`))
  }
  assert.match(scheduler, /getString\(R\.string\.app_name\)/)
  assert.match(strings, /<string name="app_name">Memoir<\/string>/)
  assert.match(strings, /<string name="reminder_body">Write today down\?<\/string>/)
  assert.match(scheduler, /IMPORTANCE_DEFAULT/)
  assert.match(scheduler, /channel\.setSound\(null, null\)/)
  assert.match(scheduler, /channel\.enableVibration\(false\)/)
  assert.doesNotMatch(scheduler, /IMPORTANCE_LOW/)
  assert.match(plugin, /FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY/)
  assert.match(scheduler, /FLAG_IMMUTABLE/)
})

test('ios registers the reminder plugin with local notifications only', () => {
  const bridge = read('../mobile/ios/App/App/MemoirBridgeViewController.swift')
  const plugin = read('../mobile/ios/App/CapApp-SPM/Sources/CapApp-SPM/MemoirReminderPlugin.swift')
  const packageSwift = read('../mobile/ios/App/CapApp-SPM/Package.swift')
  const info = read('../mobile/ios/App/App/Info.plist')

  assert.match(bridge, /registerPluginInstance\(MemoirReminderPlugin\(\)\)/)
  assert.match(plugin, /public let jsName = "MemoirReminder"/)
  for (const method of nativeBridgeContracts.MemoirReminder) {
    assert.match(plugin, new RegExp(`CAPPluginMethod\\(name: "${method}"`))
  }
  assert.match(plugin, /import UserNotifications/)
  assert.match(plugin, /UNCalendarNotificationTrigger\(dateMatching: time, repeats: true\)/)
  assert.match(plugin, /content\.title = "Memoir"/)
  assert.match(plugin, /content\.body = "Write today down\?"/)
  assert.doesNotMatch(plugin, /URLSession|registerForRemoteNotifications|UIBackgroundModes/)
  assert.doesNotMatch(info, /UIBackgroundModes|remote-notification/)
  // The plugin is built into the existing package: no new package dependency.
  assert.doesNotMatch(packageSwift, /local-notifications|LocalNotifications/)
})

test('the renderer reaches the reminder only inside the phone apps', () => {
  const adapter = read('../app/src/platform/reminder-adapter.ts')
  const settings = read('../app/src/memoir/ui/SettingsScreen.tsx')
  const section = read('../app/src/memoir/ui/ReminderSection.tsx')

  assert.match(adapter, /registerPlugin<NativeReminderPlugin>\('MemoirReminder'\)/)
  assert.match(adapter, /return isNativeRuntimePlatform\(\)/)
  assert.match(adapter, /return isReminderAvailable\(\) \? MemoirReminder : null/)
  assert.match(settings, /reminderBridge \? <ReminderSection/)
  assert.match(section, /<h2 id="settings-reminder-title">Reminder<\/h2>/)
  assert.match(section, /Remind me to write/)
  assert.doesNotMatch(read('../app/package.json'), /local-notifications/)
  assert.doesNotMatch(read('../mobile/package.json'), /local-notifications/)
})
