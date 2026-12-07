package local.memoir.mobile;

import android.Manifest;
import android.content.Intent;
import android.os.Build;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

/**
 * The evening reminder bridge. A local, inexact daily notification: no network, no push service and no
 * exact-alarm permission. The only things it asks Android for are POST_NOTIFICATIONS (Android 13 and up,
 * asked when the person turns the reminder on) and RECEIVE_BOOT_COMPLETED (to set the alarm again after a restart).
 */
@CapacitorPlugin(
    name = "MemoirReminder",
    permissions = {
        @Permission(strings = { Manifest.permission.POST_NOTIFICATIONS }, alias = "notifications")
    }
)
public class MemoirReminderPlugin extends Plugin {
    private static final String EVENT_OPENED = "reminderOpened";

    @PluginMethod
    public void checkPermission(PluginCall call) {
        call.resolve(permissionResult());
    }

    @PluginMethod
    public void requestPermission(PluginCall call) {
        if (MemoirReminderScheduler.notificationsAllowed(getContext())) {
            call.resolve(permissionResult());
            return;
        }
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            // Before Android 13 there is nothing to ask: notifications were switched off in system settings.
            call.resolve(permissionResult());
            return;
        }
        requestPermissionForAlias("notifications", call, "onNotificationPermission");
    }

    @PermissionCallback
    private void onNotificationPermission(PluginCall call) {
        call.resolve(permissionResult());
    }

    @PluginMethod
    public void schedule(PluginCall call) {
        Integer hour = call.getInt("hour");
        Integer minute = call.getInt("minute");
        if (hour == null || minute == null || !MemoirReminderScheduler.isValidTime(hour, minute)) {
            call.reject("native-reminder-invalid-time");
            return;
        }
        try {
            MemoirReminderScheduler.enable(getContext(), hour, minute);
        } catch (RuntimeException error) {
            call.reject("native-reminder-failed");
            return;
        }
        call.resolve();
    }

    @PluginMethod
    public void cancel(PluginCall call) {
        try {
            MemoirReminderScheduler.disable(getContext());
        } catch (RuntimeException error) {
            call.reject("native-reminder-failed");
            return;
        }
        call.resolve();
    }

    /** Runs for the intent that started the app and for every later one, such as a tap on the reminder. */
    @Override
    protected void handleOnNewIntent(Intent intent) {
        super.handleOnNewIntent(intent);
        if (intent == null || !MemoirReminderScheduler.ACTION_OPEN.equals(intent.getAction())) {
            return;
        }
        // The task keeps the intent that started it. When the person returns from Recents after the process
        // was killed, Android hands it back with this flag; that is not a new tap.
        if ((intent.getFlags() & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0) {
            return;
        }
        // Kept until the page is listening, so a tap that starts the app is not lost.
        notifyListeners(EVENT_OPENED, new JSObject(), true);
        // So the same intent is not handled twice if the activity is recreated.
        intent.setAction(Intent.ACTION_MAIN);
    }

    private JSObject permissionResult() {
        JSObject result = new JSObject();
        result.put("granted", MemoirReminderScheduler.notificationsAllowed(getContext()));
        return result;
    }
}
